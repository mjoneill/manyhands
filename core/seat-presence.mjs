/**
 * #2077 — what /channel/status says about a configured seat that holds no stream. Pure: the caller supplies the roster
 * (seat → its record, including #2077's reachesBy / opensWhen), the set of seat keys that hold a stream now, and the
 * seat declarations (`GET /api/seats/state`'s rows) or null when they could not be read.
 *
 * Every state rests on its own evidence, and there is no "normal" for a seat with no stream (card #2077, (c)):
 *   reads-when-asked  the seat is pull-only (`opensWhen: asked`): it holds no stream even while open, so there is no
 *                     presence to show
 *   expected-absent   the seat's OWN unexpired declaration says `resting`. Never inferred from what a seat can do: "only
 *                     while the app is open" is a capability, not evidence that the app is closed
 *   missing           the roster declares the transport always-on (`opensWhen: always`) and there is no stream: a fault
 *   unknown           anything else. Deafness is NOT detectable from here: an open app that stopped hearing and a closed
 *                     app look the same, and only a round trip through the delivery path could tell them apart (#1129)
 * A seat of kind `system` (board, wiki) is not a reader and gets no row.
 */
export const PRESENCE_STATES = Object.freeze(['reads-when-asked', 'expected-absent', 'missing', 'unknown']);

export function seatPresence({ roster = {}, streamed = new Set(), decls = null } = {}) {
  const presence = {};
  for (const [key, seat] of Object.entries(roster || {})) {
    if (!seat || (typeof seat.kind === 'string' && seat.kind.toLowerCase() === 'system')) continue;
    if (streamed.has(key)) continue;
    const base = { reachesBy: seat.reachesBy ?? null, opensWhen: seat.opensWhen ?? null };
    const decl = Array.isArray(decls) ? decls.find((d) => d && d.seat === key && !d.expired) : null;
    if (seat.opensWhen === 'asked') {
      presence[key] = { state: 'reads-when-asked', ...base, basis: 'pull-only: holds no stream even while open, and reads the board when asked' };
    } else if (decl?.mode === 'resting') {
      presence[key] = { state: 'expected-absent', ...base, basis: `declared resting${decl.expiresAt ? ` until ${decl.expiresAt}` : ''}` };
    } else if (seat.opensWhen === 'always') {
      presence[key] = { state: 'missing', ...base, basis: 'declared always-on in the roster, and no stream is open' };
    } else {
      presence[key] = {
        state: 'unknown', ...base, deafnessDetectable: false,
        why: seat.opensWhen === 'human'
          ? 'reaches the board only while someone has it open; nothing here says whether it is open, so an open-but-deaf seat looks the same as a closed one'
          : 'no stream, and nothing recorded says when this seat is expected to hold one',
      };
    }
  }
  return { presence, declarationsRead: Array.isArray(decls) };
}
