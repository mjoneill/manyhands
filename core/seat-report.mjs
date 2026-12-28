/**
 * #2711 — the reads behind GET /api/seats/attention that used to sort or list everything to answer one number. `sel` runs a
 * SELECT and gives its rows, or throws; a row's cell is { value }.
 */
import { classifyDeliveries } from './delivery.mjs';

const NS = 'https://scrumboard.local/ns#';
const S = 'https://schema.org/';
const TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const v = (row, k) => row?.[k]?.value ?? null;
const POST = `?p <${NS}postSeq> ?ps ; <${S}dateCreated> ?at`;

/** How many of the newest post numbers are looked up at once. */
export const NEWEST_POSTS_WINDOW = 400;

/**
 * The room's newest post (on no card) and each person's last post anywhere: { room, lastOf }, `lastOf` in the order of
 * `people` (their IRIs), each a row { p, ps, at } or null.
 *
 * A post's number can be looked up directly: 35 ms for the newest 400 on the live board (2026-12-28), where sorting every
 * room post to take one cost over a second and sorting a busy seat's posts nearly two. What the window does not hold is
 * read the old way. Those are the people who have not posted lately, with little to sort.
 */
export async function newestPosts({ sel, people, window = NEWEST_POSTS_WINDOW }) {
  const top = Number(v((await sel(`SELECT (MAX(?ps) AS ?m) WHERE { ?p <${NS}postSeq> ?ps }`))[0], 'm'));
  let room = null; const last = new Map();
  if (Number.isSafeInteger(top) && top > 0) {
    const numbers = Array.from({ length: Math.min(window, top) }, (_, i) => top - i);
    const rows = await sel(`SELECT ?p ?ps ?at ?a ?room WHERE { VALUES ?ps { ${numbers.join(' ')} } ${POST} . OPTIONAL { ?p <${S}author> ?a } `
      + `BIND((EXISTS { ?p <${TYPE}> <${S}Comment> } && !EXISTS { ?p <${S}about> ?card }) AS ?room) }`);
    for (const x of [...rows].sort((a, b) => Number(v(b, 'ps')) - Number(v(a, 'ps')))) {
      if (!room && v(x, 'room') === 'true') room = x;
      const a = v(x, 'a');
      if (a && !last.has(a)) last.set(a, x);
    }
  }
  const newest = (where) => sel(`SELECT ?p ?ps ?at WHERE { ${where} } ORDER BY DESC(?ps) LIMIT 1`).then((rows) => rows[0] ?? null);
  const [roomRow, ...lastOf] = await Promise.all([
    room ?? newest(`?p <${TYPE}> <${S}Comment> . ${POST} . FILTER NOT EXISTS { ?p <${S}about> ?card }`),
    ...people.map((who) => last.get(who) ?? newest(`?p <${S}author> <${who}> . ${POST}`)),
  ]);
  return { room: roomRow, lastOf };
}

/**
 * A channel resident's open, in-turn and stuck deliveries: { open, inTurn, stuck }, or { observable: false, why }.
 *
 * The open ones are COUNTED, by the marker every step keeps (#2380: `openFor` is there exactly while isOpenDelivery holds).
 * Only the ones in a turn are listed, to tell a stuck one from a working one. Listing every row of the last day to count
 * them took 8 to 19 s for a busy seat, and failed at its 10 s limit.
 * `listInTurn` answers as GET /api/deliveries?inTurn=1 does: { status, wire: { deliveries } | { error } }.
 */
export async function runnerCounts({ sel, seat, listInTurn, now = Date.now() }) {
  const [open, turns] = await Promise.all([
    sel(`SELECT (COUNT(DISTINCT ?d) AS ?n) WHERE { ?d <${NS}openFor> ${JSON.stringify(seat)} }`).then((rows) => Number(v(rows[0], 'n')), (e) => ({ failed: e?.message ?? String(e) })),
    listInTurn(),
  ]);
  if (open.failed) return { observable: false, why: `the open rows could not be counted: ${open.failed}` };
  if (turns.status !== 200) return { observable: false, why: turns.wire?.error ?? `the rows in a turn could not be read (${turns.status})` };
  const { inTurn, stuck } = classifyDeliveries(turns.wire.deliveries, { now });
  return { open, inTurn, stuck };
}
