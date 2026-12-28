/**
 * #2770 (first slice) — THE COMPACT TOTALS READ FOR A SEAT'S DAY.
 *
 * A budget read asks only for count and spend, not for every call's entity JSON. The graph question returns each call's
 * IRI, time and raw cost literal; no entityJson, and no SPARQL SUM. The code sums the plain-text costs exactly as the
 * existing full list does. Duplicate cost rows are unreadable (503), never a silently lowered or doubled total.
 *
 * These rows need neither a server nor the executor: oxigraph in this process runs the same compiled writes and both
 * SPARQL reads. Synthetic seats only: seat-a / seat-b are made up.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import oxigraph from 'oxigraph';
import { compile } from '../core/graph-compiler.mjs';
import { BK } from '../core/graph-vocab.mjs';
import {
  modelCallTotalsQuery, modelCallTotalsFromRows, modelCallsQuery, modelCallFromRow,
} from '../core/unit3-graph.mjs';

const Q = 'https://scrumboard.local/ns#';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const callIri = (id) => `https://scrumboard.local/model-call/${id}`;
const AT = (m) => `2026-12-27T10:${String(m).padStart(2, '0')}:00.000Z`;
const SINCE = '2026-12-27T09:00:00.000Z';
let seq = 0;
const op = (tag) => `urn:ex:op/t2770/${tag}/${process.pid}/${++seq}`;

function freshStore() {
  const store = new oxigraph.Store();
  store.add(oxigraph.quad(oxigraph.namedNode('urn:ex:dataset'), oxigraph.namedNode('urn:ex:commitSeq'),
    oxigraph.literal('0', oxigraph.namedNode('http://www.w3.org/2001/XMLSchema#integer')), oxigraph.namedNode('urn:scrum:bookkeeping:executor')));
  return store;
}
function apply(store, intention) { const { sparql } = compile(intention); store.update(sparql); return intention; }
const term = (t) => (t == null ? undefined : { value: t.value, type: t.termType === 'NamedNode' ? 'uri' : (t.termType === 'BlankNode' ? 'bnode' : 'literal') });
const rowsOf = (store, sparql) => store.query(sparql).map((m) => Object.fromEntries([...m].map(([k, t]) => [k, term(t)])));

function callIntention({ id, agent = 'seat-a', at, cost, entityCost = cost }) {
  const entity = {
    '@id': callIri(id), '@type': 'scrum:ModelCall', 'scrum:agent': agent, 'scrum:model': 'm',
    'scrum:calledAt': at, 'scrum:cost': entityCost,
  };
  return {
    kind: 'modelcall.create', opId: op(`call-${id}`), actor: `urn:ex:seat/${agent}`,
    call: {
      iri: callIri(id), agent, model: 'm', calledAt: at, cost: String(cost),
      producedPost: null, postedText: null, requestId: `rq-${id}-aaaaaaaa`,
      entityJson: JSON.stringify(entity),
    },
  };
}

// The full list's own sum, as GET /api/model-calls computes it: wire `cost` from entityJson, then Number(cost) || 0.
const fullSum = (store, { agent, since }) => {
  const rows = rowsOf(store, modelCallsQuery({ agent, since }));
  const calls = rows.map(modelCallFromRow).filter(Boolean);
  return { count: calls.length, spent: calls.reduce((n, c) => n + (Number(c['scrum:cost']) || 0), 0) };
};
const totalsOf = (store, { agent, since }) => {
  const res = modelCallTotalsFromRows(rowsOf(store, modelCallTotalsQuery({ agent, since })));
  assert.ok(!res.unavailable, res.unavailable);
  return res;
};

test('#2770 T1 the totals query asks only for each call, its time and its plain cost — never entityJson and never a SPARQL SUM', () => {
  const q = modelCallTotalsQuery({ agent: 'seat-a', since: SINCE });
  assert.ok(/^SELECT \?c \?at \?cost WHERE/.test(q), q);
  assert.ok(!/entityJson/.test(q), `the compact read must not name the whole-entity JSON: ${q}`);
  assert.ok(!/\bSUM\s*\(/i.test(q), `the total is summed in code, never by SPARQL: ${q}`);
  assert.match(q, /<https:\/\/scrumboard\.local\/ns#cost> \?cost/, 'the cost is the row\'s plain literal triple');
  assert.match(q, /"seat-a"/, 'the seat is a literal filter in the query');
  assert.match(q, /FILTER\(\?at >= "2026-12-27T09:00:00\.000Z"\)/, 'the window is in the query, not a whole-ledger scan');
});

test('#2770 T2 missing cost, zero and high decimal costs total exactly like the full list, one row per call', () => {
  const store = freshStore();
  // a saved call whose cost is a high decimal, stored as the plain text triple the compiler writes
  apply(store, callIntention({ id: 'high', at: AT(1), cost: '12345.678901234' }));
  apply(store, callIntention({ id: 'zero', at: AT(2), cost: '0' }));
  apply(store, callIntention({ id: 'small', at: AT(3), cost: '0.000000123' }));
  // a row written without a cost triple at all: counted, as the full list counts it, at zero
  const bare = callIri('no-cost');
  store.update(`INSERT DATA {
    <${bare}> a <${Q}ModelCall> ; <${Q}agent> "seat-a" ; <${Q}calledAt> "${AT(4)}" .
    GRAPH ${BK} { <${bare}> <${Q}entityJson> ${JSON.stringify(JSON.stringify({
      '@id': bare, '@type': 'scrum:ModelCall', 'scrum:agent': 'seat-a', 'scrum:model': 'm', 'scrum:calledAt': AT(4),
    }))} }
  }`);
  // another seat, and one outside the window: neither belongs in this seat's day
  apply(store, callIntention({ id: 'other', agent: 'seat-b', at: AT(5), cost: '5' }));
  apply(store, callIntention({ id: 'old', at: '2026-12-26T10:00:00.000Z', cost: '9' }));

  const full = fullSum(store, { agent: 'seat-a', since: SINCE });
  const totals = totalsOf(store, { agent: 'seat-a', since: SINCE });
  assert.equal(totals.count, 4, 'four calls in this seat\'s window: high, zero, small, missing-cost');
  assert.equal(full.count, totals.count);
  assert.equal(totals.spent, full.spent, 'the code sum is bit-for-bit the full list\'s sum');
  assert.ok(totals.spent > 12345, `the high decimal is not truncated or clamped: ${totals.spent}`);
});

test('#2770 T3 duplicate cost rows for one call are unreadable, never a lowered or doubled total', () => {
  const store = freshStore();
  apply(store, callIntention({ id: 'dup', at: AT(1), cost: '0.5' }));
  // a second cost triple on the same call: the query returns two rows for one call
  store.update(`INSERT DATA { <${callIri('dup')}> <${Q}cost> "0.25" }`);
  const res = modelCallTotalsFromRows(rowsOf(store, modelCallTotalsQuery({ agent: 'seat-a', since: SINCE })));
  assert.ok(res.unavailable, `two costs for one call must be unavailable, got ${JSON.stringify(res)}`);
  assert.match(res.unavailable, /more than one|duplicate|cost/i);
});

test('#2770 T4 a total row that cannot be attributed is unreadable, not a silent gap', () => {
  const res = modelCallTotalsFromRows([{ cost: { type: 'literal', value: '0.5' } }]);
  assert.ok(res.unavailable, 'a row with no call IRI is not skipped');
  const noTime = modelCallTotalsFromRows([{ c: { type: 'uri', value: 'https://scrumboard.local/model-call/x' }, cost: { type: 'literal', value: '0.5' } }]);
  assert.ok(noTime.unavailable, 'a row with no readable time is not summed');
});
