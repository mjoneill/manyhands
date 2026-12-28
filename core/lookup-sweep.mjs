/**
 * #2657 — THE KEEP-PERIOD SWEEP. A guest seat's lookup text is kept for that seat's own number of days (`scrum:keepDays`
 * on its agent record, core/lookup-results.mjs); this removes what is older, with `lookuptext.remove`, which takes the text
 * and leaves the node marked `expired`, so a page can still say which lookup it was.
 *
 *   - each seat is swept by its own number, read at every sweep, so a shorter number takes effect at the next one;
 *     a seat whose text is kept but that has no record (it was removed since) is swept at the default;
 *   - age is the call's `calledAt`; 0 days removes all of the seat's text;
 *   - one op per result (its id derived from the result), so a sweep that dies half way and runs again is the same write;
 *   - a read that fails is reported (`ok: false`), never counted as "nothing to remove".
 *
 * The sweep is not the only guard: the page and the hand-back filter by the same age when they read (lookupTextQuery), so
 * text the sweep has not reached yet, after a restore from a backup for example, is never shown.
 */
import { createHash } from 'node:crypto';
import { DEFAULT_KEEP_DAYS } from './lookup-results.mjs';

const NS = 'https://scrumboard.local/ns#';
const PT = 'urn:scrum:private-text';
const XSD_DT = 'http://www.w3.org/2001/XMLSchema#dateTime';
const DAY_MS = 86_400_000;
const PAGE = 500;
export const MAX_REMOVALS_PER_SWEEP = 5000;

/** The instant before which a seat's text is overdue, or null when nothing is kept (0 days: all of it is overdue). */
export function keptSince(keepDays, now) {
  return keepDays > 0 ? new Date(now - keepDays * DAY_MS).toISOString() : null;
}

const lit = (s) => JSON.stringify(String(s));
const seatsWithTextQuery = () => `SELECT DISTINCT ?a WHERE { ?r a <${NS}LookupResult> ; <${NS}resultOf> ?c . ?c <${NS}agent> ?a . GRAPH <${PT}> { ?r <${NS}resultText> ?x } }`;
const overdueQuery = (seat, since) => `SELECT ?r WHERE { ?r a <${NS}LookupResult> ; <${NS}resultOf> ?c . ?c <${NS}agent> ${lit(seat)} ; <${NS}calledAt> ?t . `
  + `GRAPH <${PT}> { ?r <${NS}resultText> ?x } ${since ? `FILTER(<${XSD_DT}>(?t) < ${lit(since)}^^<${XSD_DT}>)` : ''} } ORDER BY ?r LIMIT ${PAGE}`;

export const removalOpId = (resultIri) => `urn:ex:op/lookuptext/remove/${createHash('sha256').update(resultIri).digest('hex')}`;

/**
 * `client`: a graph client ({query, update}); `agents`: [{seat, keepDays}] for the seats with a record; `now`: ms.
 * Returns {ok, removed, seats: {seat: {keepDays, removed}}, errors}.
 */
export async function sweepLookupText({ client, agents = [], now = Date.now(), actor = 'https://scrumboard.local/person/board' }) {
  const errors = []; let removed = 0; const seats = {};
  const days = new Map(agents.map((a) => [a.seat, a.keepDays]));
  const found = await client.query(seatsWithTextQuery()).catch((e) => ({ ok: false, reason: e?.message ?? String(e) }));
  if (!found.ok) return { ok: false, removed, seats, errors: [`the seats with kept text could not be read: ${found.reason ?? 'unreadable'}`] };
  for (const b of found.rows) {
    const seat = b?.a?.value;
    if (typeof seat !== 'string' || !seat) continue;
    const keepDays = days.has(seat) ? days.get(seat) : DEFAULT_KEEP_DAYS;
    const since = keptSince(keepDays, now);
    seats[seat] = { keepDays, removed: 0 };
    for (;;) {
      if (removed >= MAX_REMOVALS_PER_SWEEP) { errors.push(`stopped at ${MAX_REMOVALS_PER_SWEEP} removals; the next sweep goes on`); break; }
      const q = await client.query(overdueQuery(seat, since)).catch((e) => ({ ok: false, reason: e?.message ?? String(e) }));
      if (!q.ok) { errors.push(`${seat}: the overdue text could not be read: ${q.reason ?? 'unreadable'}`); break; }
      if (!q.rows.length) break;
      let progressed = false;
      for (const row of q.rows) {
        const iri = row?.r?.value;
        if (!iri) continue;
        const r = await client.update({ kind: 'lookuptext.remove', opId: removalOpId(iri), actor, result: { iri }, because: 'expired' })
          .catch((e) => ({ outcome: 'ERROR', reason: e?.message ?? String(e) }));
        if (r.outcome === 'APPLIED') { removed += 1; seats[seat].removed += 1; progressed = true; }
        else if (r.outcome !== 'PRECONDITION_FAILED') errors.push(`${seat}: ${iri} was not removed: ${r.outcome}${r.reason ? ` (${r.reason})` : ''}`);
      }
      if (!progressed) break;   // nothing this page could be removed: never loop on the same rows
    }
    if (removed >= MAX_REMOVALS_PER_SWEEP) break;
  }
  return { ok: errors.length === 0, removed, seats, errors };
}

/**
 * #2657 — THE ONE READ of a seat's kept lookups, for its chat page and its next wake. Newest call first, at most `limit`
 * results, calls at or after `since` when given. The AGE FILTER IS HERE, not only in the sweep: text older than the seat's
 * keep days reads as removed ('expired') even when the sweep has not reached it, so a restored backup, or a sweep that
 * has not run yet, never shows it. Returns {ok, results:[{call, requestId, calledAt, index, hopId, bytes, posts, text,
 * removed:{at, because}|null}]}.
 */
export async function readLookups({ client, seat, keepDays, now = Date.now(), since = null, limit = 200 }) {
  const cutoff = keptSince(keepDays, now);
  const sparql = `SELECT ?r ?c ?rid ?t ?ix ?hop ?b ?x ?rmAt ?rmWhy (GROUP_CONCAT(DISTINCT STR(?p); SEPARATOR=" ") AS ?posts)
      (GROUP_CONCAT(DISTINCT STR(?ch); SEPARATOR=" ") AS ?chats) (SAMPLE(?chg) AS ?chGone) WHERE {
    ?c a <${NS}ModelCall> ; <${NS}agent> ${lit(seat)} ; <${NS}calledAt> ?t ; <${NS}requestId> ?rid .
    ?r a <${NS}LookupResult> ; <${NS}resultOf> ?c ; <${NS}hopIndex> ?ix ; <${NS}resultBytes> ?b .
    ${since ? `FILTER(<${XSD_DT}>(?t) >= ${lit(since)}^^<${XSD_DT}>)` : ''}
    OPTIONAL { ?r <${NS}hopId> ?hop } OPTIONAL { ?r <${NS}resultHasPost> ?p }
    OPTIONAL { ?r <${NS}resultHasChat> ?ch OPTIONAL { ?ch a <${NS}RedactedChatMessage> BIND(?ch AS ?chg) } }
    OPTIONAL { ?r <${NS}textRemovedAt> ?rmAt } OPTIONAL { ?r <${NS}textRemovedBecause> ?rmWhy }
    OPTIONAL { GRAPH <${PT}> { ?r <${NS}resultText> ?x } }
  } GROUP BY ?r ?c ?rid ?t ?ix ?hop ?b ?x ?rmAt ?rmWhy ORDER BY DESC(?t) ?c ?ix LIMIT ${Math.max(1, Math.min(500, limit | 0))}`;
  const q = await client.query(sparql).catch((e) => ({ ok: false, reason: e?.message ?? String(e) }));
  if (!q.ok) return { ok: false, reason: q.reason ?? 'unreadable', results: [] };
  const v = (row, k) => row?.[k]?.value ?? null;
  const results = q.rows.map((row) => {
    const calledAt = v(row, 't');
    const overdue = cutoff === null || !(Date.parse(calledAt) >= Date.parse(cutoff));
    const text = v(row, 'x');
    const removed = v(row, 'rmAt') ? { at: v(row, 'rmAt'), because: v(row, 'rmWhy') }
      : (text != null && overdue) ? { at: null, because: 'expired' }
        // a post or a private chat message it held was taken out (before it was kept, or since)
        : text == null ? { at: null, because: v(row, 'chGone') ? 'message-taken-out' : 'post-taken-out' } : null;
    return { call: v(row, 'c'), requestId: v(row, 'rid'), calledAt, index: Number(v(row, 'ix')), hopId: v(row, 'hop'), bytes: Number(v(row, 'b')),
      posts: (v(row, 'posts') || '').split(' ').filter(Boolean), chats: (v(row, 'chats') || '').split(' ').filter(Boolean), text: removed ? null : text, removed };
  });
  return { ok: true, results };
}

/**
 * #2657 — WHAT A KEEP NUMBER WOULD REMOVE, before anyone sets it: of the seat's results whose text is still kept, how many
 * (and how many bytes) the next sweep would remove at `keepDays`, and how much is kept in all. The settings page shows it
 * before a shorter number is saved; the total is also how the space is measured.
 */
export async function previewRemoval({ client, seat, keepDays, now = Date.now() }) {
  const cutoff = keptSince(keepDays, now);
  const sparql = `SELECT (COUNT(?r) AS ?n) (SUM(?b) AS ?bytes) (SUM(?gone) AS ?goneN) (SUM(IF(?gone = 1, ?b, 0)) AS ?goneBytes) WHERE {
    ?c a <${NS}ModelCall> ; <${NS}agent> ${lit(seat)} ; <${NS}calledAt> ?t .
    ?r a <${NS}LookupResult> ; <${NS}resultOf> ?c ; <${NS}resultBytes> ?bs .
    GRAPH <${PT}> { ?r <${NS}resultText> ?x }
    BIND(xsd:integer(?bs) AS ?b)
    BIND(IF(${cutoff ? `<${XSD_DT}>(?t) < ${lit(cutoff)}^^<${XSD_DT}>` : 'true'}, 1, 0) AS ?gone)
  }`.replace('xsd:integer', '<http://www.w3.org/2001/XMLSchema#integer>');
  const q = await client.query(sparql).catch((e) => ({ ok: false, reason: e?.message ?? String(e) }));
  if (!q.ok) return { ok: false, reason: q.reason ?? 'unreadable' };
  const v = (k) => Number(q.rows[0]?.[k]?.value ?? 0) || 0;
  return { ok: true, keepDays, kept: { results: v('n'), bytes: v('bytes') }, wouldRemove: { results: v('goneN'), bytes: v('goneBytes') } };
}
