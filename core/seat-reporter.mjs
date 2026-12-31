/**
 * core/seat-reporter.mjs — the runner tells the board what its seat is doing (#2811; the board's side is core/seat-now.mjs).
 *
 * REPORTING NEVER COSTS THE SEAT ITS ANSWER. Nothing here is awaited by a turn, nothing throws, one request is open at a
 * time, and a beat that falls due while the board is slow is dropped, not queued. A board without the route, or one that
 * refuses the key, is told once and then left alone.
 *
 * A turn that began in the seat's private chat is reported apart (`origin: 'private'`), with nothing about the room in it.
 * Meanwhile the ordinary check goes on once a minute, as it would from an idle runner, so the room sees no difference.
 */
import { deliveryOutcome, shouldMarkAnswered } from './guest-loop.mjs';
import { isOpenDelivery } from './delivery.mjs';

export const BEAT_MS = 10_000;
export const CHECKS_EVERY = 6;   // beats: a check a minute during a private turn, as an idle runner makes

const everyMs = (fn, ms) => { const t = setInterval(fn, ms); t.unref?.(); return () => clearInterval(t); };
const within = (p, ms) => { let t; return Promise.race([p, new Promise((_r, no) => { t = setTimeout(() => no(new Error('timed out')), ms); })]).finally(() => clearTimeout(t)); };

/**
 * How a turn in the room ended, for whoever waits on it: 'answered' (or the seat chose not to), 'again' (the runner will try
 * again by itself, so the message still waits), or 'failed' (it will not: ask again). `asked` = a message named the seat;
 * without one nobody waits for this turn. `deliveries` are a channel wake's records as they were before it took them.
 */
export function turnEnding(r, { kind, asked, deliveries = [] }) {
  if (!asked || r?.posted === true || r?.declined === true || r?.reason === 'memory-only') return 'answered';
  if (kind !== 'channel') return shouldMarkAnswered(r) ? 'failed' : 'again';
  const outcome = deliveryOutcome(r, deliveries);
  const after = (d) => ({ ...d, state: outcome.state, events: [...(d?.events ?? []), { state: 'runner-claimed' }, { state: outcome.state, reason: outcome.reason }] });
  return deliveries.some((d) => isOpenDelivery(after(d))) ? 'again' : 'failed';
}

/**
 * `send(body)` posts one report and resolves to { status }; it brings its own time limit. `reread()` reads the room again
 * once a minute in a turn, and resolves to { seenTo, waiting }.
 */
export function createSeatReporter({ send, run = Date.now(), now = () => Date.now(), every = everyMs, reread = null, rereadMs = 5_000, log = () => {} }) {
  const n = { room: 0, private: 0 };
  let off = false; let tail = Promise.resolve(); let open = 0;
  let turn = null; let stopBeat = null; let beats = 0; let looking = false;
  let last = {};   // the last reading of the room: { seenTo, waiting }
  let failedAt = null;   // the last answer in the room failed, and when

  const reading = (x) => (x && typeof x.seenTo === 'string' && Array.isArray(x.waiting) ? { seenTo: x.seenTo, waiting: x.waiting.slice(0, 50) } : null);
  const failed = () => (failedAt ? { failedAt } : {});
  const quit = () => { stopBeat?.(); stopBeat = null; };

  function put(origin, body) {
    if (off) return;
    open++;
    tail = tail.then(async () => {
      if (off) return;
      try {
        const r = await send({ run, n: ++n[origin], origin, ...body });
        if ([401, 403, 404].includes(r?.status)) { off = true; quit(); log(`[#2811] the board does not take status reports from this seat (${r.status}); none are sent this run`); }
      } catch { /* the next beat says it again */ }
    }).finally(() => { open--; });
  }
  const say = () => put(turn.origin, { state: turn.state, startedAt: turn.startedAt, ...(turn.modelSince ? { modelSince: turn.modelSince } : {}), ...(turn.origin === 'room' ? { ...last, ...(turn.about ? { about: turn.about } : {}) } : {}) });

  function beat() {
    if (!turn) return;
    beats++;
    if (beats % CHECKS_EVERY === 0) look();
    if (!open) say();
  }
  // once a minute in a turn the room is read again, so the count is true even after the board restarted. A turn in the room
  // says it on its next beat; a private turn sends the check an idle run would
  async function look() {
    if (looking) return;
    looking = true;
    try { last = reading(reread ? await within(Promise.resolve().then(reread), rereadMs) : null) ?? last; } catch { /* the last reading stands */ }
    looking = false;
    if (turn?.origin === 'room') return;
    put('room', { state: 'checked', ...last, ...failed() });
  }

  return {
    /** One look at the room: how far it read and what waits, a hold ('on-hold' | 'stopped') with its end when known, and when
     *  the last answer failed. */
    check({ hold, until, ...read } = {}) {
      last = reading(read) ?? last; failedAt = read.failedAt ?? null;
      put('room', { state: 'checked', ...(reading(read) ?? {}), ...failed(), ...(hold ? { hold, ...(until ? { until } : {}) } : {}) });
    },
    /** A turn ('working') or a summary ('notes') starts. Reported now and on every beat, until `end`. */
    start(origin, state, read) {
      if (off) return;
      last = reading(read) ?? last;
      turn = { origin, state, startedAt: new Date(now()).toISOString(), about: state === 'working' ? read?.about ?? null : null };
      if (origin === 'room' && state === 'working') failedAt = null;
      beats = 0; quit();
      say();
      stopBeat = every(beat, BEAT_MS);
    },
    /** The turn's model call waits its turn since `since`; null when it doesn't (core/model-wait.mjs, #1228). Said at once,
     *  or on the next beat when a report is still on its way. */
    modelWait(since) {
      if (!turn) return;
      turn.modelSince = since;
      if (!open) say();
    },
    end(read) {
      if (!turn) return;
      last = reading(read) ?? last;
      const { origin } = turn; turn = null; quit();
      if (origin === 'room' && read?.failedAt) failedAt = read.failedAt;
      put(origin, { state: 'ended', ...(origin === 'room' ? { ...last, ...failed() } : {}) });
    },
    /** Before the runner exits: what is on its way may land, for at most `ms`. */
    async flush(ms = 2_000) { try { await within(tail, ms); } catch { /* the board is slow; the next run says it */ } },
  };
}
