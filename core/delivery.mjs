/**
 * #1346 — the one place the delivery record's TIME RULE lives, shared by the
 * runner (which sweeps) and the MCP status page (which counts), so the two
 * cannot disagree about what "stuck" means.
 *
 * A delivery at `claimed` (née `runner-claimed`, #1373) or `turn-started` is somebody's turn in
 * progress — until it is older than the stale window, after which the runner
 * that held it is presumed dead (SIGKILL, host reboot: the crash leaves the
 * record not open, not terminal, not claimable, and no producer can move it).
 * The window defaults to the wake lock's own (10 min); SCRUM_DELIVERY_STALE_MS
 * overrides it, mainly so a test need not wait ten minutes.
 */
export const DELIVERY_STALE_MS_DEFAULT = 10 * 60_000;
export function deliveryStaleMs(env = process.env) {
  const n = Number(env.SCRUM_DELIVERY_STALE_MS);
  return Number.isFinite(n) && n > 0 ? n : DELIVERY_STALE_MS_DEFAULT;
}
// #1373 — the old spelling reads as the new. #2380 — exported so the graph's `inTurn` read and this rule share ONE list.
export const IN_TURN_STATES = Object.freeze(['claimed', 'runner-claimed', 'turn-started']);
const IN_TURN = new Set(IN_TURN_STATES);
/** #2380 — the stale sweep's population: a WIRE record whose latest step is in a turn (stale or not). */
export const isInTurnDelivery = (d) => IN_TURN.has(d?.state);
const OPEN = new Set(['offered', 'queued']);
/**
 * The retry budget: a failed delivery is open while it has tries left, capped
 * at this many claims. One constant, imported by the server's `open=1` and
 * used by the counter below, so the status page and the drain query cannot
 * disagree by one on a delivery's third failure.
 */
export const DELIVERY_MAX_ATTEMPTS = 3;
const claims = (d) => (Array.isArray(d?.events) ? d.events : []).filter((e) => e?.state === 'claimed' || e?.state === 'runner-claimed').length;
// #2688, #2854 — a try made while the plan is used up or the model is down (the seat was put on hold) is not a try: the record waits.
const heldTries = (d) => (Array.isArray(d?.events) ? d.events : []).filter((e) => e?.state === 'failed' && e?.reason === 'model-held').length;
/** #2169, #2475 — the failures that are never handed out again, whatever tries are left. */
export const FINAL_FAILURE_REASONS = new Set(['fail-fast', 'not-recovered']);
/** The drain rule on a WIRE record: never claimed, or failed with tries left. */
export function isOpenDelivery(d) {
  if (OPEN.has(d?.state)) return true;
  // #2169 — a `fail-fast` failure (a refusal the provider will repeat, e.g. a 402) is final: retrying it only repeats the refusal.
  // #2475 — `not-recovered` (a delivery whose wake ended twice without an outcome) is final too: the room is told instead.
  return d?.state === 'failed' && !FINAL_FAILURE_REASONS.has(d?.events?.at?.(-1)?.reason) && claims(d) - heldTries(d) < DELIVERY_MAX_ATTEMPTS;
}
const latestAt = (d) => Date.parse(d?.events?.at(-1)?.at ?? d?.offeredAt ?? 0) || 0;

/** True when the record is in a turn that has outlived the window. */
export function isStaleDelivery(d, { now = Date.now(), staleMs = DELIVERY_STALE_MS_DEFAULT } = {}) {
  return IN_TURN.has(d?.state) && now - latestAt(d) > staleMs;
}

/** {open, inTurn, stuck} over a seat's wire records — what /channel/status shows. */
export function classifyDeliveries(list, opts = {}) {
  const out = { open: 0, inTurn: 0, stuck: 0 };
  for (const d of Array.isArray(list) ? list : []) {
    if (isOpenDelivery(d)) out.open++;
    else if (IN_TURN.has(d?.state)) { if (isStaleDelivery(d, opts)) out.stuck++; else out.inTurn++; }
  }
  return out;
}

/**
 * A BOUNDED read with a remembered answer, for /channel/status. The status
 * page is read by the deploy's seat check in the seconds after a restart —
 * exactly when the board's REST is blocked on its graph sync (5.8 s measured
 * on the first call after the slice-4 deploy, 6 ms on the next). An instrument
 * that waits on that is unmeasured at the one moment it is read. So: race the
 * read against `timeoutMs`; on a miss answer with the last good reading and
 * SAY it is stale (when, and why). No reading yet ⇒ an error field, never an
 * empty map pretending to be zero.
 */
export function boundedResidentReader({ timeoutMs = 1500, minIntervalMs = 0, abandonAfterMs = timeoutMs * 10, now = Date.now } = {}) {
  let last = null;     // { residents, at, atMs, startedMs } — the last GOOD reading
  let flight = null;   // { promise, startedMs } — #1874: the one read in flight
  let failed = null;   // { atMs, error } — #2320: the last read that FAILED, since the last good one
  const stamp = () => { const ms = now(); return { ms, iso: new Date(ms).toISOString() }; };
  function start(fn) {
    const startedMs = now();
    const promise = Promise.resolve().then(fn).then((residents) => {
      // #1874 — RECORDED whenever it lands, even after every caller stopped waiting: a read slower than the bound
      // used to be thrown away, so `last` was never set and the status read "unreadable" for as long as the board was slow.
      // #1875 — but only if this read STARTED no earlier than the one already recorded: a read abandoned as hung that
      // lands after a newer one would otherwise put OLDER counts under a NEWER stamp, and the status cannot show that.
      if (last && startedMs < last.startedMs) return { residents, superseded: true };
      const s = stamp(); last = { residents, at: s.iso, atMs: s.ms, startedMs }; failed = null; return { residents };
    }, (e) => {
      // #2320 — a failure starts the floor too. Before, only a GOOD read set it, so while the board answered 503s every
      // status call started a new read: the cap let through the most reads exactly when the executor was most overloaded.
      const error = e?.message ?? String(e);
      if (!last || startedMs >= last.startedMs) failed = { atMs: now(), error };
      return { error };
    }).finally(() => { if (flight?.promise === promise) flight = null; });
    flight = { promise, startedMs };
    return promise;
  }
  return async function read(fn) {
    // #1874 — a reading younger than minIntervalMs is answered without a new read (the commons tab polls every 4 s).
    if (last && minIntervalMs > 0 && now() - last.atMs < minIntervalMs) {
      return { residents: last.residents, read: { at: last.at, fresh: false, reason: `cached: younger than ${minIntervalMs}ms` } };
    }
    // #2320 — a read that FAILED less than minIntervalMs ago is not retried yet: answer as a failed read would.
    if (failed && !flight && minIntervalMs > 0 && now() - failed.atMs < minIntervalMs) {
      const reason = `${failed.error} (failed ${now() - failed.atMs}ms ago; not retried inside ${minIntervalMs}ms)`;
      if (last) return { residents: last.residents, read: { at: last.at, fresh: false, reason } };
      return { residents: { error: `resident inboxes unreadable: ${failed.error}` }, read: { at: null, fresh: false, reason } };
    }
    // #1874 — SINGLE-FLIGHT: a read still running is joined, not duplicated. One that has run past abandonAfterMs is
    // presumed hung and a new one starts, so a single stuck request cannot freeze the reading for good.
    const p = flight && now() - flight.startedMs < abandonAfterMs ? flight.promise : start(fn);
    let timer;
    const bound = new Promise((resolve) => { timer = setTimeout(() => resolve({ timeout: true }), timeoutMs); });
    try {
      const r = await Promise.race([p, bound]);
      if (r.residents && !r.superseded) return { residents: r.residents, read: { at: last.at, fresh: true } };
      if (r.superseded) return { residents: last.residents, read: { at: last.at, fresh: false, reason: 'a read that started later landed first' } };
      const reason = r.timeout ? `timeout after ${timeoutMs}ms` : r.error;
      if (last) return { residents: last.residents, read: { at: last.at, fresh: false, reason } };
      return { residents: { error: `resident inboxes unreadable: ${reason}` }, read: { at: null, fresh: false, reason } };
    } finally { clearTimeout(timer); }
  };
}
