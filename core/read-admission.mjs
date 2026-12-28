/**
 * #1574 A1–A5 — ADMISSION CONTROL ON EXECUTOR WORK, not on HTTP requests.
 *
 * The executor does not cancel a query when its caller goes away. So a read whose HTTP answer has timed out is still WORK at
 * the executor, and must keep its slot until the executor has actually answered. Otherwise abandoned queries and their retries
 * pile up behind a cap that only counts live requests (attempt 1, 2026-10-06: 150–300 % CPU with no client connected).
 *
 *   - At most `max` graph reads are RUNNING at the executor, shared by every reader made from one gate.
 *   - At most `queueMax` more WAIT for a slot; beyond that a read is refused at once (a fast 503 to the caller).
 *   - Each read has a caller DEADLINE. A read still waiting when its deadline passes leaves the queue and is never sent. A read
 *     already running answers {ok:false} at the deadline, but its slot is released only when the executor's own answer arrives.
 *   - The underlying request is never aborted (not by the deadline, not by a timer) and never retried.
 */
// NO abort timer underneath (the contract owner's ruling, 2026-10-06 01:01Z): a timer is not evidence that executor work stopped. A slot is freed only by the
// executor's answer or by the connection actually failing (the executor gone). The client below is built with a timeout so
// long it never fires in practice, and the gate says so again with every read it sends (#2772: one client with a limit of 5 s
// lost a slot for each slower read), so a wrapper around a client must pass the options on; if completion becomes unknowable the capacity stays occupied and the gate fails closed.
import { AsyncResource } from 'node:async_hooks';

export const NO_ABORT_MS = 2147483647;
/** #1667 — what to say about the lost slots: null below half of them, a sentence naming the way out from there on. */
export function lostSlotsWarning({ lost, max }) {
  if (!(lost * 2 >= max)) return null;
  return `${lost >= max ? `all ${max}` : `${lost} of ${max}`} read slots are lost${lost >= max ? ', so every graph read is refused' : ''}: restart the graph executor, then REST`;
}

/** `onLost({ reason, during, ms, lost, max })` is told of each slot as it is lost: why the read failed, what the connection was
 *  doing (null when the error doesn't say), and how long after it was sent.
 *  `onNotSent({ reason, ms })` is told of a read whose connection was never made: it failed, but its slot is free again. */
export function createReadGate({ max = 8, queueMax = 128, onLost = null, onNotSent = null } = {}) {
  let running = 0;
  let lost = 0;   // slots whose query was SENT and whose connection then failed: the executor may still be computing
  const waiting = [];   // { start, cancelled }
  const next = () => {
    while (running < max && waiting.length) {
      const w = waiting.shift();
      if (w.cancelled) continue;
      running++;
      w.start();
    }
  };
  const stats = () => ({ running, lost, waiting: waiting.filter((w) => !w.cancelled).length, max, queueMax });

  const since = (at) => Math.round(performance.now() - at);
  const tell = (listener, what) => { try { listener?.(what); } catch { /* a listener never changes what the gate does */ } };
  const loseSlot = (reason, sentAt, during = null) => { lost++; tell(onLost, { reason, during, ms: since(sentAt), lost, max }); };

  /** A reader over `client` (a graph client created with a timeout of at least hardTimeoutMs) answering within `deadlineMs`. */
  function reader(client, deadlineMs) {
    return {
      async query(sparql) {
        if (running >= max && waiting.filter((w) => !w.cancelled).length >= queueMax) {
          return { ok: false, status: 'UNAVAILABLE', reason: 'overloaded: the graph read queue is full' };
        }
        return new Promise((resolve) => {
          let settled = false;
          const answer = (r) => { if (!settled) { settled = true; resolve(r); } };
          const entry = {
            cancelled: false,
            // #1570 — bound to the CALLER's async context: a queued read is started by whichever read freed its slot, and
            // without this it would run (and be metered) as part of that other request.
            start: AsyncResource.bind(() => {
              // the slot is held until the EXECUTOR answers, whatever the caller's deadline did
              // An ANSWER (ok or a refusal the executor itself sent) proves the work ended: the slot is freed. A failure of the
              // connection AFTER dispatch proves nothing about the executor (attempt 1's BrokenPipe case): the slot stays
              // occupied, counted as lost, until explicit recovery: restart the EXECUTOR (ending the abandoned work), then REST. A REST restart alone forgets the lost slots while the executor may still be computing. With every slot lost the gate fails closed.
              const sentAt = performance.now();
              Promise.resolve(client.query(sparql, { timeoutMs: NO_ABORT_MS })).then((r) => {
                const reason = String((r && r.reason) || '');
                // never dispatched (the executor is down, or #1667: more connections were waiting than it holds, and this one was
                // reset at the door), so nothing can still be running: free the slot
                // a truncated body (premature EOF after the headers) is as ambiguous as a dropped connection: only a COMPLETE
                // response, an error one included, proves the executor finished
                const sent = r && r.ok === false && ((/^transport:/.test(reason) && !r.notSent && !/ECONNREFUSED/.test(reason)) || /not complete JSON/.test(reason));
                answer(r);
                if (sent) { loseSlot(reason, sentAt, r.during); return; }
                if (r?.notSent) tell(onNotSent, { reason, ms: since(sentAt) });
                running--; next();
              }, (e) => { const reason = String(e?.message || e); answer({ ok: false, status: 'UNAVAILABLE', reason }); loseSlot(reason, sentAt); });
            }),
          };
          setTimeout(() => {
            if (settled) return;
            entry.cancelled = true;   // if still waiting, it is never sent; if running, its slot stays held until it finishes
            answer({ ok: false, status: 'UNAVAILABLE', reason: `timeout: no answer within ${deadlineMs} ms` });
          }, deadlineMs).unref?.();
          waiting.push(entry);
          next();
        });
      },
    };
  }
  return { reader, stats, hardTimeoutMs: NO_ABORT_MS };
}
