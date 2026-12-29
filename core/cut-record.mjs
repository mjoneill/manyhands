/**
 * #1438 — BUILD ONE CUT from the calls it dropped. The runner names only the calls; what the cut carried is read here, from
 * what the board holds about them, so it is never the runner's word:
 *   - what reached each turn (the wake's message ids, in the call's stored record), and the board's posts the turn
 *     was told about (its chat.told), which are on that turn's page too,
 *   - the reply it produced,
 *   - what its lookups returned (each kept result's posts and chat messages).
 * Each id is linked as what it is, a room post or a private chat message. When that can't be checked, it's linked as
 * both, the same rule as #2657's kept lookups: a link to nothing harms nothing, and one too few would let a removal miss.
 */
import { createHash } from 'node:crypto';
import { BK, MAX_CUT_LINKS } from './graph-vocab.mjs';

const NS = 'https://scrumboard.local/ns#';
const ENTITY = 'https://scrumboard.local/entity/';
const CHAT = 'https://scrumboard.local/chat/';
const CALL = 'https://scrumboard.local/model-call/';
export const CUT_PREFIX = 'https://scrumboard.local/cut/';
export const MAX_CUT_CALLS = 500;
const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const lit = (s) => JSON.stringify(String(s));

/** The cut's address: the seat and its calls, in any order. The same calls always make the same cut. */
export const cutIriOf = (seat, calls) => `${CUT_PREFIX}${encodeURIComponent(seat)}/${createHash('sha256').update([...new Set(calls)].sort().join('\n')).digest('hex').slice(0, 32)}`;

/** The ids a call's stored record says reached it: `woke`, the messages it was woken for, and `ids`, those and what it was told. */
function wakeIds(entityJson) {
  let e = null; try { e = JSON.parse(entityJson); } catch { return { woke: [], ids: [] }; }
  // the call record's own fields (server.js modelCallEntityFrom): every message the wake held, and the one it was for
  const many = Array.isArray(e?.['scrum:wakeMessages']) ? e['scrum:wakeMessages'] : [];
  // and the board's posts the turn was told about (#2672 chat.told), which are on that turn's page for the writer too
  const told = Array.isArray(e?.['scrum:chatWindow']?.told) ? e['scrum:chatWindow'].told.map((x) => x?.post).filter(Boolean) : [];
  const good = (list) => [...new Set(list.filter((x) => typeof x === 'string' && ID_RE.test(x)))];
  const woke = good([...many, ...(e?.['scrum:wakeMessage'] ? [e['scrum:wakeMessage']] : [])]);
  return { woke, ids: good([...woke, ...told]) };
}

/**
 * Returns {ok:true, cut} ready for cut.record, or {ok:false, status, error, code}. `now` is when the cut was made.
 */
export async function buildCut({ client, seat, calls, now = new Date().toISOString() }) {
  if (!Array.isArray(calls) || !calls.length) return { ok: false, status: 400, code: 'NO_CALLS', error: 'calls must name the calls the cut dropped, at least one' };
  const list = [...new Set(calls)];
  if (list.length > MAX_CUT_CALLS) return { ok: false, status: 400, code: 'TOO_MANY_CALLS', error: `a cut names at most ${MAX_CUT_CALLS} calls` };
  const bad = list.find((c) => typeof c !== 'string' || !c.startsWith(CALL) || !ID_RE.test(c.slice(CALL.length)));
  if (bad !== undefined) return { ok: false, status: 400, code: 'NOT_A_CALL', error: `${JSON.stringify(bad)} is not a call's address (${CALL}…)` };
  const values = list.map((c) => `<${c}>`).join(' ');
  const q1 = await client.query(`SELECT ?c ?t ?ej ?pp WHERE { VALUES ?c { ${values} } ?c a <${NS}ModelCall> ; <${NS}agent> ${lit(seat)} ; <${NS}calledAt> ?t .
    OPTIONAL { GRAPH ${BK} { ?c <${NS}entityJson> ?ej } } OPTIONAL { ?c <${NS}producedPost> ?pp } }`).catch((e) => ({ ok: false, reason: e?.message }));
  if (!q1.ok) return { ok: false, status: 503, code: 'GRAPH_UNAVAILABLE', error: `the graph could not be read: ${q1.reason ?? 'unreadable'}` };
  const found = new Map();
  for (const r of q1.rows) {
    const c = r.c.value;
    const f = found.get(c) ?? { at: r.t.value, ids: new Set(), woke: new Set(), links: new Set() };
    if (r.ej) { const w = wakeIds(r.ej.value); for (const id of w.ids) f.ids.add(id); for (const id of w.woke) f.woke.add(id); }
    if (r.pp) f.links.add(r.pp.value);
    found.set(c, f);
  }
  const missing = list.filter((c) => !found.has(c));
  if (missing.length) return { ok: false, status: 400, code: 'NOT_THIS_SEATS_CALL', error: `${missing.length} of the calls are not ${seat}'s calls on this board, so nothing was recorded: ${missing.slice(0, 3).join(', ')}` };
  const q2 = await client.query(`SELECT ?l WHERE { VALUES ?c { ${values} } ?r a <${NS}LookupResult> ; <${NS}resultOf> ?c .
    { ?r <${NS}resultHasPost> ?l } UNION { ?r <${NS}resultHasChat> ?l } }`).catch((e) => ({ ok: false, reason: e?.message }));
  if (!q2.ok) return { ok: false, status: 503, code: 'GRAPH_UNAVAILABLE', error: `the graph could not be read: ${q2.reason ?? 'unreadable'}` };
  const links = new Set([...found.values()].flatMap((f) => [...f.links]));
  for (const r of q2.rows) links.add(r.l.value);
  // What reached each turn: a room post or a private chat message, checked; both when the check can't run
  const ids = [...new Set([...found.values()].flatMap((f) => [...f.ids]))];
  if (ids.length) {
    const q3 = await client.query(`SELECT ?p WHERE { VALUES ?p { ${ids.map((id) => `<${ENTITY}${id}> <${CHAT}${id}>`).join(' ')} } ?p a ?t .
      FILTER(?t IN (<https://schema.org/Comment>, <${NS}RedactedPost>, <${NS}ChatMessage>, <${NS}RedactedChatMessage>)) }`).catch(() => ({ ok: false }));
    if (q3.ok) for (const r of q3.rows) links.add(r.p.value);
    else for (const id of ids) { links.add(`${ENTITY}${id}`); links.add(`${CHAT}${id}`); }
  }
  const times = [...found.values()].map((f) => f.at).sort((a, b) => Date.parse(a) - Date.parse(b));
  const all = [...links];
  // #2787 — which room post woke which call: the page copies what a person said, and "it reached a turn" must not be read
  // from the cut's own links, which also hold every post those turns only looked up. Past the limit the newest are kept.
  const woke = [...found.entries()].sort((a, b) => Date.parse(a[1].at) - Date.parse(b[1].at))
    .flatMap(([call, f]) => [...f.woke].map((id) => ({ call, post: `${ENTITY}${id}` }))).filter((w) => links.has(w.post)).slice(-MAX_CUT_LINKS);
  return { ok: true, cut: {
    iri: cutIriOf(seat, list), seat, from: times[0], to: times.at(-1), turns: String(list.length), at: now,
    posts: all.filter((l) => l.startsWith(ENTITY)).sort(),
    chats: all.filter((l) => l.startsWith(CHAT) && !l.startsWith(`${CHAT}outcome/`)).sort(), woke,
  } };
}

/** #1438 — how many unrecorded cuts a runner keeps to try again; past it the oldest go (each one is said when kept). */
export const MAX_PENDING_CUTS = 20;

/**
 * #1438 — TRY AGAIN the cuts a wake could not record. Each pending entry is the list of calls one cut dropped. A recorded
 * one goes; one the board refused for good (`permanent`: a 4xx other than 429, which no retry can fix) goes and is said;
 * one that failed for now (5xx, 429, the board unreachable) stays. `add` is this wake's own unrecorded cut. Returns what
 * is still pending, oldest first, at most MAX_PENDING_CUTS (the newest kept). Past `budgetMs` it stops trying: the rest
 * stay, untried, for the next wake.
 */
export async function retryPendingCuts({ seat, pending = [], add = null, recordCut, onError = () => {}, budgetMs = 30_000, now = () => Date.now() }) {
  const left = [];
  const stopAt = now() + budgetMs;   // a wake spends at most this long on the board; what's left waits for the next one
  for (const calls of Array.isArray(pending) ? pending : []) {
    if (!Array.isArray(calls) || !calls.length) continue;
    if (now() >= stopAt) { left.push(calls); continue; }
    try { await recordCut(seat, calls); }
    catch (e) {
      if (e?.noCutsKept) { /* this board keeps no cuts: nothing to say */ }
      else if (e?.permanent) onError(`[#1438] ${seat}: a cut of ${calls.length} turn(s) was refused by the board (${e?.message ?? e}); dropped, not tried again`);
      else left.push(calls);
    }
  }
  if (Array.isArray(add) && add.length) left.push(add);
  return trimPending(left, seat, onError);
}

/**
 * #1438 — keep at most MAX_PENDING_CUTS, the newest. Nothing goes away without saying so: the oldest past the limit are
 * said, with how many, and the returned list carries `lost` (that count) for the runner to add to its state's cutsLost.
 */
export function trimPending(list, seat, onError = () => {}) {
  const lost = Math.max(0, list.length - MAX_PENDING_CUTS);
  const kept = list.slice(-MAX_PENDING_CUTS);
  if (lost) onError(`[#1438] ${seat}: ${lost} unrecorded cut(s) dropped, the oldest past the limit of ${MAX_PENDING_CUTS} kept to try again; their turns have no entry and none will be written`);
  kept.lost = lost;
  return kept;
}
