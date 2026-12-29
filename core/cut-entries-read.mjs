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

/**
 * THE DAY'S CAP on summary calls, per guest: every call recorded as 'cut-entry' since midnight UTC (the budget check's day),
 * whatever came of it. It is the stop that works on a plan with no price per call, where the dollar share never moves. The
 * busiest day counted before it was set had 43 cuts.
 */
export const ENTRY_DAY_CAP = 60;
/** The start of the budget check's day, as calls are dated. */
export const dayStart = (now = Date.now()) => { const d = new Date(now); d.setUTCHours(0, 0, 0, 0); return d.toISOString(); };
/**
 * What a pending cut waits for: 'no-writer' (the seat keeps no entries for it), 'day-cap' (the day's calls are used: it is
 * written on a later day, oldest first), 'day-count-unread' (nobody could count them, so nothing is paid for), else 'turn'.
 * `callsToday` is a whole number, or null when it could not be read.
 */
export function waitingFor({ cut, entriesSince = null, callsToday = null }) {
  const since = typeof entriesSince === 'string' ? Date.parse(entriesSince) : NaN;
  if (!Number.isFinite(since) || !(Date.parse(cut?.at) >= since)) return 'no-writer';
  if (!Number.isInteger(callsToday)) return 'day-count-unread';
  return callsToday >= ENTRY_DAY_CAP ? 'day-cap' : 'turn';
}

/** True only for a cut the writer may write: one with no entry, nothing it carried gone, not expired, not skipped. */
export const writable = (cut) => cut?.state === 'pending';

/**
 * Returns {ok, total, cuts:[{iri, from, to, turns, at, keptWakes (#2787: does it say which posts woke its turns), state, text, writtenAt, skipped:{at, because, size?:{tokens, words, lines, cited}, fault?:{code, line, lines, bad, words, turn, turns}}|null,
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
  const sparql = `SELECT ?c ?from ?to ?n ?at ?kw ?x ?wAt ?sAt ?sWhy ?zT ?zW ?zL ?zC ?fC ?fL ?fN ?fB ?fW ?fT ?fU ?rmAt ?rmWhy ?gone WHERE {
    ?c a <${NS}CutEntry> ; <${NS}cutOf> ${who} ; <${NS}cutFrom> ?from ; <${NS}cutTo> ?to ; <${NS}cutTurns> ?n ; <${NS}cutAt> ?at .
    ${inside}
    BIND(EXISTS { { ?c <${NS}cutHasPost> ?gp . ?gp a <${NS}RedactedPost> } UNION { ?c <${NS}cutHasChat> ?gc . ?gc a <${NS}RedactedChatMessage> } } AS ?gone)
    BIND(EXISTS { ?c <${NS}cutKeptWakes> ?kept } AS ?kw)
    OPTIONAL { ?c <${NS}entryWrittenAt> ?wAt }
    OPTIONAL { ?c <${NS}entrySkippedAt> ?sAt } OPTIONAL { ?c <${NS}entrySkippedBecause> ?sWhy }
    OPTIONAL { ?c <${NS}refusedEntryTokens> ?zT } OPTIONAL { ?c <${NS}refusedEntryWords> ?zW } OPTIONAL { ?c <${NS}refusedEntryLines> ?zL } OPTIONAL { ?c <${NS}refusedEntryCited> ?zC }
    OPTIONAL { ?c <${NS}refusedEntryFault> ?fC
      OPTIONAL { ?c <${NS}refusedEntryFaultLine> ?fL } OPTIONAL { ?c <${NS}refusedEntryFaultLines> ?fN } OPTIONAL { ?c <${NS}refusedEntryFaultCount> ?fB }
      OPTIONAL { ?c <${NS}refusedEntryFaultWords> ?fW } OPTIONAL { ?c <${NS}refusedEntryFaultTurn> ?fT } OPTIONAL { ?c <${NS}refusedEntryFaultTurns> ?fU } }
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
    const num = (k) => (v(row, k) === null ? null : Number(v(row, k)));
    // a too-long refusal's numbers, when they were recorded
    const size = v(row, 'zT') === null ? {} : { size: { tokens: num('zT'), words: num('zW'), lines: num('zL'), cited: num('zC') } };
    // which rule another refused entry broke, when it was recorded
    const fault = v(row, 'fC') === null ? {} : { fault: { code: v(row, 'fC'), line: num('fL'), lines: num('fN'), bad: num('fB'), words: num('fW'), turn: num('fT'), turns: num('fU') } };
    const skipped = v(row, 'sAt') ? { at: v(row, 'sAt'), because: v(row, 'sWhy'), ...size, ...fault } : null;
    const state = gone ? 'taken-out'
      : (overdue || removed?.because === 'expired') ? 'expired'
        : skipped ? 'skipped'
          : text != null ? 'written'
            : removed ? 'taken-out'
              : 'pending';
    return { iri: v(row, 'c'), from: v(row, 'from'), to: v(row, 'to'), turns: Number(v(row, 'n')), at, keptWakes: v(row, 'kw') === 'true',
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

/** #2787 — how many of a seat's newest posts by people one read returns; `total` counts them all. */
export const PEOPLE_POSTS_READ = 100;
/**
 * #2787 — WHAT PEOPLE SAID TO THIS SEAT IN TURNS THAT WERE CUT: the room posts by `people` ([{key, name}]) that woke a turn
 * the board has recorded in a cut, newest first. The link is written with the cut (scrum:wakeMessage), so a post a turn only
 * looked up is never one, nor is a cut from before the link. A post that was taken out has no words, so it has no row.
 * Returns {ok, total, posts: [{post, by, name, at, text (its first `chars` characters), chars, calls: [{id, at}]}]}.
 */
export async function readPersonWords({ client, seat, people = [], keepDays, now = Date.now(), chars = 801, limit = PEOPLE_POSTS_READ }) {
  const cutoff = keptSince(keepDays, now);
  const names = new Map(people.map((p) => [`${PERSON}${encodeURIComponent(p.key)}`, p]));
  if (cutoff === null || !names.size) return { ok: true, total: 0, posts: [] };
  const where = `?m <${NS}wakeMessage> ?p ; <${NS}agent> ${lit(seat)} ; <${NS}calledAt> ?t . FILTER(STR(?t) >= ${lit(cutoff)})
    ?p <https://schema.org/author> ?who ; <https://schema.org/dateCreated> ?at ; <https://schema.org/text> ?x . VALUES ?who { ${[...names.keys()].map((k) => `<${k}>`).join(' ')} }`;
  const fail = (e) => ({ ok: false, reason: e?.message ?? String(e) });
  const [q, t] = await Promise.all([
    client.query(`SELECT ?p ?who ?at (SUBSTR(STR(?x), 1, ${chars | 0}) AS ?w) (STRLEN(STR(?x)) AS ?n) (GROUP_CONCAT(CONCAT(STR(?m), " ", STR(?t)); separator="\\n") AS ?ms)
      WHERE { ${where} } GROUP BY ?p ?who ?at ?x ORDER BY DESC(?at) DESC(?p) LIMIT ${limit | 0}`).catch(fail),
    client.query(`SELECT (COUNT(DISTINCT ?p) AS ?k) WHERE { ${where} }`).catch(fail)]);
  if (!q.ok || !t.ok) return { ok: false, reason: (q.ok ? t : q).reason ?? 'unreadable', total: 0, posts: [] };
  return { ok: true, total: Number(t.rows[0]?.k?.value ?? 0), posts: q.rows.map((r) => {
    const who = names.get(r.who.value);
    return { post: r.p.value.split('/').pop(), by: who.key, name: who.name ?? who.key, at: r.at.value, text: r.w.value, chars: Number(r.n.value),
      calls: r.ms.value.split('\n').map((x) => { const [id, at] = x.split(' '); return { id, at }; }).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)) };
  }) };
}
