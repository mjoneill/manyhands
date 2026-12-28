/**
 * #1438 — THE ONE READ of a guest seat's cuts. Its chat page reads it to show the entries block, and the runner reads it to
 * decide whether to call the writer, so the two can never disagree about a cut.
 *
 * Each cut has exactly one state:
 *   'taken-out'  a post or chat message the cut carried is gone (the entry's text went with it, or was never written)
 *   'expired'    the cut is older than the seat's keep days, read as gone even before the sweep reaches it
 *   'skipped'    the runner recorded that it skipped the writer for this cut, and why
 *   'written'    the entry's text is kept
 *   'pending'    no entry yet: the only state the writer may act on (writable)
 */
import { keptSince } from './lookup-sweep.mjs';

const NS = 'https://scrumboard.local/ns#';
const PT = 'urn:scrum:private-text';
const PERSON = 'https://scrumboard.local/person/';
const lit = (s) => JSON.stringify(String(s));
const XSD_DT = 'http://www.w3.org/2001/XMLSchema#dateTime';

export const CUT_STATES = Object.freeze(['taken-out', 'expired', 'skipped', 'written', 'pending']);

/** True only for a cut the writer may write: one with no entry, nothing it carried gone, not expired, not skipped. */
export const writable = (cut) => cut?.state === 'pending';

/**
 * Returns {ok, total, cuts:[{iri, from, to, turns, at, state, text, writtenAt, skipped:{at, because}|null,
 * removed:{at, because}|null, posts?, chats?}]}: of the cuts inside the seat's keep days, the NEWEST `limit`, oldest of
 * them first, and `total`, how many there are inside the keep days (so "N older entries stay on the board" is a count, never the length of a cut-off list). Each
 * state is worked out with EXISTS, one row per cut; the posts and chat messages a cut carried are read only with
 * `links` (the page doesn't need them, and joining them multiplies the rows).
 */
export async function readCuts({ client, seat, keepDays, now = Date.now(), limit = 200, links = false }) {
  const cutoff = keptSince(keepDays, now);
  // nothing is kept (keep days 0): every cut would read as expired, so there is nothing to read
  if (cutoff === null) return { ok: true, total: 0, cuts: [] };
  const who = `<${PERSON}${encodeURIComponent(seat)}>`;
  // ONLY CUTS INSIDE THE KEEP DAYS. A cut's node stays for good (only its text is swept), so the list grows by about
  // 1,300 a month at the counted rate; an older cut always reads as expired, so the page and the runner lose nothing.
  const inside = `FILTER(<${XSD_DT}>(?at) >= ${lit(cutoff)}^^<${XSD_DT}>)`;
  const n = Math.max(1, Math.min(2000, limit | 0));
  const sparql = `SELECT ?c ?from ?to ?n ?at ?x ?wAt ?sAt ?sWhy ?rmAt ?rmWhy ?gone WHERE {
    ?c a <${NS}CutEntry> ; <${NS}cutOf> ${who} ; <${NS}cutFrom> ?from ; <${NS}cutTo> ?to ; <${NS}cutTurns> ?n ; <${NS}cutAt> ?at .
    ${inside}
    BIND(EXISTS { { ?c <${NS}cutHasPost> ?gp . ?gp a <${NS}RedactedPost> } UNION { ?c <${NS}cutHasChat> ?gc . ?gc a <${NS}RedactedChatMessage> } } AS ?gone)
    OPTIONAL { ?c <${NS}entryWrittenAt> ?wAt }
    OPTIONAL { ?c <${NS}entrySkippedAt> ?sAt } OPTIONAL { ?c <${NS}entrySkippedBecause> ?sWhy }
    OPTIONAL { ?c <${NS}textRemovedAt> ?rmAt } OPTIONAL { ?c <${NS}textRemovedBecause> ?rmWhy }
    OPTIONAL { GRAPH <${PT}> { ?c <${NS}entryText> ?x } }
  } ORDER BY DESC(?at) DESC(?c) LIMIT ${n}`;
  const total = `SELECT (COUNT(?c) AS ?k) WHERE { ?c a <${NS}CutEntry> ; <${NS}cutOf> ${who} ; <${NS}cutAt> ?at . ${inside} }`;
  const fail = (e) => ({ ok: false, reason: e?.message ?? String(e) });
  const [q, t] = await Promise.all([client.query(sparql).catch(fail), client.query(total).catch(fail)]);
  if (!q.ok || !t.ok) return { ok: false, reason: (q.ok ? t : q).reason ?? 'unreadable', cuts: [] };
  const v = (row, k) => row?.[k]?.value ?? null;
  const cuts = q.rows.reverse().map((row) => {
    const at = v(row, 'at');
    const text = v(row, 'x');
    const overdue = cutoff === null || !(Date.parse(at) >= Date.parse(cutoff));
    const gone = v(row, 'gone') === 'true';
    const removed = v(row, 'rmAt') ? { at: v(row, 'rmAt'), because: v(row, 'rmWhy') } : null;
    const skipped = v(row, 'sAt') ? { at: v(row, 'sAt'), because: v(row, 'sWhy') } : null;
    const state = gone ? 'taken-out'
      : (overdue || removed?.because === 'expired') ? 'expired'
        : skipped ? 'skipped'
          : text != null ? 'written'
            : removed ? 'taken-out'
              : 'pending';
    return { iri: v(row, 'c'), from: v(row, 'from'), to: v(row, 'to'), turns: Number(v(row, 'n')), at,
      state, text: state === 'written' ? text : null, writtenAt: v(row, 'wAt'), skipped, removed };
  });
  if (links && cuts.length) {
    const l = await client.query(`SELECT ?c ?p ?k WHERE { VALUES ?c { ${cuts.map((c) => `<${c.iri}>`).join(' ')} }
      { ?c <${NS}cutHasPost> ?p BIND("post" AS ?k) } UNION { ?c <${NS}cutHasChat> ?p BIND("chat" AS ?k) } }`).catch(fail);
    if (!l.ok) return { ok: false, reason: l.reason ?? 'unreadable', cuts: [] };
    const by = new Map(cuts.map((c) => [c.iri, Object.assign(c, { posts: [], chats: [] })]));
    for (const r of l.rows) { const c = by.get(v(r, 'c')); if (c) (v(r, 'k') === 'post' ? c.posts : c.chats).push(v(r, 'p')); }
    for (const c of cuts) { c.posts.sort(); c.chats.sort(); }
  }
  return { ok: true, total: Number(v(t.rows[0], 'k') ?? 0), cuts };
}
