/**
 * core/check-cadence.mjs — #2633: a check that cannot change in a minute does not run every minute.
 *
 * /api/checks runs every check on every pass, and the MCP tick asks for a fresh pass every 60 s. A check may carry an
 * interval; inside it, a pass reuses that check's last row instead of running it. The rules (PO ruling on #2633):
 *
 *   - ONLY A RESULT THAT HOLDS IS REUSED. A red, stale or errored row is never kept, so it runs again on the next pass
 *     and a fix shows up within a minute. An old red can't pass for today's, and one hiccup can't hide for a day.
 *   - A reused row says so: `reused: true`, its real `evaluatedAt`, its `ageMs`, and `ms: 0` (this pass spent nothing;
 *     the last real run's price is `ranMs`).
 *   - The memory is in-process, so after a restart the first pass runs everything.
 *   - A key the last pass didn't carry is forgotten, so a check that was edited or removed leaves nothing behind. The
 *     caller keys a check by its own text, so an edited check is a new check and runs at once.
 *
 * Pure apart from the clock the caller passes in. One instance per process; the caller brackets each pass with
 * begin() and end(). The checks pass is single-flight (#1404), so passes never overlap.
 */

/** Checks on a Done card: tripwires on finished work. Nothing reads a card-check result faster than a seat asking by hand. */
export const DONE_CARD_CHECK_EVERY_MS = 24 * 60 * 60_000;

/** A card check holds when its claim held: `stale` (the claim is false) and `error` are not reused. */
export const cardCheckHolds = (row) => row?.status === 'holds';
/** A standing check holds when it ran and found nothing: its `rows` are its failures. Errored or disabled never holds. */
export const standingCheckHolds = (row) => !row?.error && !row?.disabled && Array.isArray(row?.rows) && row.rows.length === 0;

export function makeCheckReuse() {
  let prev = new Map();
  let next = new Map();
  return {
    begin() { next = new Map(); },
    /** The reusable row for `key`, marked and aged, or null if it must run. `everyMs` 0 or absent ⇒ always runs. */
    take(key, everyMs, now) {
      if (!(everyMs > 0)) return null;
      const hit = prev.get(key);
      if (!hit || now - hit.at >= everyMs) return null;
      next.set(key, hit);
      return { ...hit.row, ms: 0, ranMs: hit.row.ms, reused: true, evaluatedAt: new Date(hit.at).toISOString(), ageMs: now - hit.at };
    },
    /** Record a row that just RAN. Only a holding row is remembered. */
    keep(key, row, holds, now) {
      if (holds) next.set(key, { row, at: now });
    },
    end() { prev = next; },
  };
}
