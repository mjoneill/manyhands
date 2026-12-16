/**
 * #1776 — THE DELIVERY SELECTOR NAMES ITS MOST SELECTIVE TRIPLE FIRST.
 *
 * Measured 2026-12-01 on a copy of the live store (pyoxigraph 0.5.11, read-only, no other load): the engine joins the
 * selector's triples in the order they are written. With `?d a Delivery` first, a one-post lookup
 * (`?to=<seat>&conversation=<post>`) scanned every delivery on the board: 351–488 ms. With the post first: 0–2 ms, same rows.
 * A seat's 24 h read went from 374–1,251 ms to ~375 ms. The per-post shape is the one a channel plugin calls for every post.
 *
 * Rows:
 *   S1  ORDER: in every UNION branch, ofConversation precedes deliveredTo, which precedes the type triple
 *   S2  ORDER, seat only: deliveredTo precedes the type triple
 *   S3  CONTROL: no filter leaves the type triple as the whole selector
 *   S4  SAME ROWS (pyoxigraph): for each filter shape, the query as built returns exactly the rows the type-first form
 *       returns, on fabricated deliveries for three seats (open, recentSince, ids and conversation-only included)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { deliveriesForQuery, deliveryIriOf, stepIri, ENTITY_PREFIX } from '../core/unit3-graph.mjs';
import { BK } from '../core/graph-vocab.mjs';
import { PY, HAVE_PY } from './helpers/graph-executor-proc.mjs';

const RS = 'https://scrumboard.local/ns#';
const TYPE = `<http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <${RS}Delivery>`;
const SEAT = (s) => `<${RS}deliveredTo> ${JSON.stringify(s)}`;
const POST = (p) => `<${RS}ofConversation> <${ENTITY_PREFIX}${p}>`;
const branches = (q) => q.split(' UNION ');

test('S1: with a post and a seat, every branch names the post, then the seat, then the type', () => {
  const q = deliveriesForQuery({ to: 'alpha', conversation: 'p-1' });
  assert.equal(branches(q).length, 3);
  for (const b of branches(q)) {
    const [c, s, ty] = [b.indexOf(POST('p-1')), b.indexOf(SEAT('alpha')), b.indexOf(TYPE)];
    assert.ok(c >= 0 && s >= 0 && ty >= 0, `all three triples are present: ${b.slice(0, 200)}`);
    assert.ok(c < s && s < ty, `post < seat < type, got ${c}, ${s}, ${ty}`);
  }
});

test('S2: with a seat only, every branch names the seat before the type', () => {
  for (const b of branches(deliveriesForQuery({ to: 'alpha', recentSince: '2026-12-01T00:00:00.000Z' }))) {
    assert.ok(b.indexOf(SEAT('alpha')) >= 0 && b.indexOf(SEAT('alpha')) < b.indexOf(TYPE));
  }
});

test('S3: control: with no filter the selector is the type triple alone', () => {
  const q = deliveriesForQuery({});
  assert.ok(q.includes(`?d ${TYPE} .`));
  assert.ok(!q.includes('deliveredTo') && !q.includes('ofConversation'));
});

// ---- S4: the reorder changes no answer -------------------------------------------------------------------------------

/** The type-first form this card replaced, rebuilt from the query as built: same triples, old order. */
function typeFirst(q, { to, conversation, open }) {
  // #2380 stage B — an open read narrows by the seat's open marker, not by deliveredTo; the order question is the same
  const seat = (x) => (open ? `<${RS}openFor> ${JSON.stringify(x)}` : SEAT(x));
  const now = [...(conversation ? [POST(conversation)] : []), ...(to ? [seat(to)] : []), TYPE].join(' ; ');
  const old = [TYPE, ...(to ? [seat(to)] : []), ...(conversation ? [POST(conversation)] : [])].join(' ; ');
  assert.ok(q.includes(`?d ${now} .`), 'the selector is where this test expects it');
  return q.split(`?d ${now} .`).join(`?d ${old} .`);
}

/** Fabricated deliveries: three seats, four posts each, latest steps across the states, offered over two days. */
function fixture() {
  const quads = [];
  const lit = (s) => JSON.stringify(String(s));
  const seats = ['alpha', 'beta', 'gamma'];
  const states = ['offered', 'published', 'declined', 'failed'];
  for (const [si, seat] of seats.entries()) {
    for (let pi = 0; pi < 4; pi++) {
      const post = `p-${pi}`;
      const d = deliveryIriOf(seat, post);
      const offeredAt = new Date(Date.UTC(2026, 10, 30, 12) + (si * 4 + pi) * 3 * 3600_000).toISOString();
      const steps = pi === 0 ? ['offered'] : ['offered', states[(pi + si) % 4]];
      quads.push(`<${d}> ${TYPE} .`, `<${d}> ${SEAT(seat)} .`, `<${d}> ${POST(post)} .`, `<${d}> <${RS}offeredAt> ${lit(offeredAt)} .`);
      // #2380 — the open marker as the live writer leaves it: offered, or failed with tries left (no claims in this fixture)
      if (['offered', 'failed'].includes(steps.at(-1))) quads.push(`<${d}> <${RS}openFor> ${lit(seat)} .`);
      quads.push(`${BK} { <${d}> <urn:ex:ver> ${lit(steps.length)}^^<http://www.w3.org/2001/XMLSchema#integer> }`);
      for (const [i, state] of steps.entries()) {
        const s = stepIri(d, i + 1);
        quads.push(`<${s}> <${RS}stepOf> <${d}> .`, `<${s}> <${RS}stepIndex> ${i + 1} .`, `<${s}> <${RS}state> ${lit(state)} .`);
      }
    }
  }
  return quads.join('\n');
}

const PYSRC = `
import sys, json, pyoxigraph as ox
req = json.load(sys.stdin)
st = ox.Store()
st.load(req["trig"].encode(), ox.RdfFormat.TRIG)
out = []
for q in req["queries"]:
    rows = sorted(json.dumps([str(sol[v]) if sol[v] is not None else None for v in ("d", "s", "p", "o")]) for sol in st.query(q))
    out.append(rows)
print(json.dumps(out))
`;

test('S4: for every filter shape, the reordered selector returns exactly the type-first rows', { skip: HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)' }, () => {
  const shapes = [
    { to: 'alpha', conversation: 'p-1' },
    { to: 'beta' },
    { conversation: 'p-2' },
    { to: 'gamma', open: true },
    { to: 'alpha', recentSince: '2026-12-01T06:00:00.000Z' },
    { to: 'beta', ids: [deliveryIriOf('beta', 'p-0'), deliveryIriOf('beta', 'p-3')] },
    { to: 'alpha', conversation: 'p-9' },   // no such delivery: both forms answer nothing
  ];
  const queries = shapes.flatMap((sh) => { const q = deliveriesForQuery(sh); return [q, typeFirst(q, sh)]; });
  const r = spawnSync(PY, ['-I', '-c', PYSRC], { input: JSON.stringify({ trig: fixture(), queries }), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const results = JSON.parse(r.stdout);
  for (const [i, sh] of shapes.entries()) {
    const [now, old] = [results[2 * i], results[2 * i + 1]];
    assert.deepEqual(now, old, `same rows for ${JSON.stringify(sh)}`);
    if (sh.conversation !== 'p-9') assert.ok(now.length > 0, `the fixture exercises ${JSON.stringify(sh)}`);
  }
  assert.equal(results.at(-1).length, 0, 'control: an absent post has no rows in either form');
});
