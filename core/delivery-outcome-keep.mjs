/**
 * #2475 — A GUEST'S OUTCOME IS KEPT UNTIL THE BOARD HAS IT, AND A WAKE THAT ENDED WITHOUT ONE IS NOTICED ON THE NEXT WAKE.
 *
 * 2026-12-19: a deploy restarted REST while a guest wake was running. The seat answered, the two outcome writes failed
 * ("fetch failed"), and the deliveries sat in a turn with no outcome. 2026-12-26: two outcome writes timed out under load;
 * sixteen minutes later the stale sweep handed both posts back, and the seat was woken for posts it had answered.
 *
 * The product owner's rule (2026-12-27, on the card):
 *   - the outcome goes into the runner's own state file BEFORE the write to the board; if the write fails, the next wake
 *     writes the saved outcome, and the seat is not woken again for it;
 *   - in a turn, with no outcome on the board and none saved (the wake ended without one): hand it out again on the next wake;
 *   - still no outcome after that second time: do not loop. Say so once in the room, naming the seat and the post.
 *
 * Pure functions over the state object and the board's answers; scripts/guest-once.mjs does the reading and writing.
 */
import crypto from 'node:crypto';

/** A saved outcome older than this is dropped with a log line: the stale sweep then treats the delivery as any other. */
export const KEPT_OUTCOME_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** The failure reason for a delivery handed out again after its wake ended without an outcome: open again (a retry). */
export const ENDED_REASON = 'runner-ended';
/** The failure reason for one whose wake ended without an outcome twice: final, never handed out again (isOpenDelivery). */
export const NOT_RECOVERED_REASON = 'not-recovered';

/** Worth sending again: the board did not answer (0), or answered that it could not take it now (429, 5xx). */
export const retryable = (status) => !Number.isInteger(status) || status === 0 || status === 429 || status >= 500;

/**
 * Save the outcome entries before they are written. Each keeps ONE requestId for all its sends, so a write that landed but
 * whose answer was lost is not recorded twice (#1582: a resend of the same step reuses its id). Returns the new state and
 * the entries to send (with their ids). The in-flight mark is cleared: this wake has an outcome for what it claimed.
 */
export function keepOutcomes(state, entries, now = Date.now()) {
  const at = new Date(now).toISOString();
  const withIds = entries.map((e) => ({ requestId: crypto.randomUUID(), ...e }));
  const others = (state.keptOutcomes ?? []).filter((k) => !withIds.some((e) => e.id === k.entry.id));
  const { inFlight: _done, ...rest } = state;
  return { state: { ...rest, keptOutcomes: [...others, ...withIds.map((entry) => ({ entry, savedAt: at }))] }, entries: withIds };
}

/**
 * After a write: an outcome the board took (2xx) or refused for good (another 4xx: it is no longer this runner's to write,
 * e.g. the record already moved on) leaves the file; one the board could not take now stays for the next wake. Too old:
 * dropped. Returns `{ state, kept, written, refused, expired }`, the last three as `{ id, status }` lists for the log.
 */
export function afterWrite(state, results, now = Date.now()) {
  const byId = new Map((results ?? []).map((r) => [r.id, r]));
  const kept = []; const written = []; const refused = []; const expired = [];
  for (const k of state.keptOutcomes ?? []) {
    const r = byId.get(k.entry.id);
    if (r && !retryable(r.status)) { (r.status >= 200 && r.status < 300 ? written : refused).push({ id: k.entry.id, status: r.status }); continue; }
    if (now - (Date.parse(k.savedAt) || now) > KEPT_OUTCOME_MAX_AGE_MS) { expired.push({ id: k.entry.id, status: r?.status ?? null }); continue; }
    kept.push(k);
  }
  const { keptOutcomes: _old, ...rest } = state;
  return { state: kept.length ? { ...rest, keptOutcomes: kept } : rest, kept, written, refused, expired };
}

/** The ids with an outcome waiting to be written: the stale sweep leaves these alone, the seat has answered them. */
export const keptIds = (state) => new Set((state.keptOutcomes ?? []).map((k) => k.entry.id));

/** Mark what this wake claimed, once its turn has started: a wake that ends without an outcome leaves this behind. */
export const markInFlight = (state, ids, now = Date.now()) => ({ ...state, inFlight: { ids: [...ids], at: new Date(now).toISOString() } });

// Review of 014e9924: a claim is not a death. A post that waited out a hold (one claim an hour) or had a model time out
// was given up after ONE dead wake. What counts is an earlier wake that ended without an outcome: a `runner-ended` failure.
const deathsOf = (d) => (Array.isArray(d?.events) ? d.events : []).filter((e) => e?.state === 'failed' && e?.reason === ENDED_REASON).length;

/**
 * The previous wake left an in-flight mark, so it ended without an outcome for those deliveries. Over the seat's in-turn
 * list: each one still in a turn, with no outcome saved, is handed out again if no earlier wake ended on it (`again`), and
 * given up if one already did (`giveUp`): this is the second wake to end on it. One no longer in a turn has an outcome.
 */
export function recoverInFlight(state, inTurn) {
  const ids = new Set(state.inFlight?.ids ?? []);
  const saved = keptIds(state);
  const again = []; const giveUp = [];
  for (const d of inTurn ?? []) {
    if (!ids.has(d?.id) || saved.has(d.id)) continue;
    (deathsOf(d) >= 1 ? giveUp : again).push(d);
  }
  return { again, giveUp };
}

/**
 * The ONE line in the room for what one wake gave up: the seat and every post, the same words for one or several (review of
 * 014e9924: a dead wake can hold a whole batch, and a line per post would fill the room).
 */
export const notRecoveredLine = (seat, postIds) =>
  `⚠️ ${seat}: two of my wakes ended without an answer being recorded for ${postIds.length === 1 ? 'post' : 'posts'} ${postIds.join(', ')}, so I won't be handed ${postIds.length === 1 ? 'it' : 'them'} again. If you needed me, please ask again. (#2475)`;
