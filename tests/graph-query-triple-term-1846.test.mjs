/**
 * #1846 — a query whose result column holds an RDF 1.2 TRIPLE TERM failed with HTTP 400
 * "'pyoxigraph.Triple' object has no attribute 'value'". The data was fine: the executor's result writer
 * (term_json in graph-executor/executor.py) had no form for a triple term, so it read `.value` off it.
 *
 * It mattered more than a p3 because one such object breaks every read that SELECTs ?o across predicates:
 * on 2026-12-13 `GET /api/predicates?shapes=1` answered that 400 for EVERY predicate, so the
 * shapes census the vocabulary work (#2362) builds on was down.
 *
 * Pinned here, against a real executor:
 *   1. the executor answers SPARQL 1.2 JSON for a triple term: {type:'triple', value:{subject,predicate,object}}
 *   2. queryGraphExecutor (graph_query's executor path) prints it as `<<( s p o )>>`, IRIs shortened as everywhere else
 *   3. with `terms: true` it is termType 'Triple', not mislabelled a Literal
 *   4. a nested triple term and a literal object print too; plain rows are unchanged
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { queryGraphExecutor } from '../core/graph-replica.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const S = 'https://scrumboard.local/ns#';
const E = 'https://scrumboard.local/entity/';
const REIFIES = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies';
let ex;
let store;   // removed in after(): the runner fails a run on a NEW tmp leak, and this store is 0.5 MB

before(async () => {
  if (SKIP) return;
  store = tmpStore('tt1846-');
  const first = await startExecutor({ store, datasetId: 'tt1846', create: true });   // the executor initialises its own store
  await killExecutor(first);
  // then the triple-term data goes into the DEFAULT graph directly, the shape the extractor writes (an Assertion reifies a claim)
  const seed = spawnSync(PY, ['-c', `import pyoxigraph as px
s = px.Store(${JSON.stringify(store)})
s.update('''INSERT DATA {
  <${E}a1> <${REIFIES}> <<( <${E}card1> <${S}relatedTo> <${E}card2> )>> .
  <${E}a2> <${REIFIES}> <<( <${E}card1> <${S}label> "x y" )>> .
  <${E}a3> <${REIFIES}> <<( <${E}a1> <${S}gist> <<( <${E}card1> <${S}relatedTo> <${E}card2> )>> )>> .
  <${E}a1> <${S}gist> "plain" .
}''')
s.flush()`], { encoding: 'utf8' });
  assert.equal(seed.status, 0, seed.stderr);
  ex = await startExecutor({ store, datasetId: 'tt1846' });
});
after(async () => { if (ex) await killExecutor(ex); if (store) fs.rmSync(store, { recursive: true, force: true }); });

const raw = async (sparql) => {
  const r = await fetch(`${ex.baseUrl}/query?dataset=public`, { method: 'POST', body: sparql });
  return { status: r.status, j: JSON.parse(await r.text()) };
};

test('the executor answers a triple-term binding in SPARQL 1.2 JSON form, not a 400', { skip: SKIP }, async () => {
  const { status, j } = await raw(`SELECT ?o WHERE { <${E}a1> <${REIFIES}> ?o }`);
  assert.equal(status, 200, JSON.stringify(j));
  assert.deepEqual(j.results.bindings, [{ o: { type: 'triple', value: {
    subject: { type: 'uri', value: `${E}card1` }, predicate: { type: 'uri', value: `${S}relatedTo` }, object: { type: 'uri', value: `${E}card2` },
  } } }]);
});

test('graph_query on the executor prints a triple term as <<( s p o )>>, IRIs shortened', { skip: SKIP }, async () => {
  const out = await queryGraphExecutor(ex.baseUrl, `SELECT ?a ?o WHERE { ?a <${REIFIES}> ?o } ORDER BY ?a`);
  assert.deepEqual(out.rows, [
    { a: 'entity:a1', o: '<<( entity:card1 scrum:relatedTo entity:card2 )>>' },
    { a: 'entity:a2', o: '<<( entity:card1 scrum:label "x y" )>>' },
    { a: 'entity:a3', o: '<<( entity:a1 scrum:gist <<( entity:card1 scrum:relatedTo entity:card2 )>> )>>' },
  ]);
});

test('with terms:true a triple term is termType Triple, never mislabelled a Literal', { skip: SKIP }, async () => {
  const out = await queryGraphExecutor(ex.baseUrl, `SELECT ?o WHERE { <${E}a1> <${REIFIES}> ?o }`, { terms: true });
  assert.deepEqual(out.rows, [{ o: { value: '<<( entity:card1 scrum:relatedTo entity:card2 )>>', termType: 'Triple', datatype: null } }]);
});

test('the #1846 shape — every predicate and object of one node — answers, and plain rows are unchanged', { skip: SKIP }, async () => {
  const out = await queryGraphExecutor(ex.baseUrl, `SELECT ?p ?o WHERE { <${E}a1> ?p ?o } ORDER BY ?p`);
  assert.deepEqual(out.rows, [
    { p: 'rdf:reifies', o: '<<( entity:card1 scrum:relatedTo entity:card2 )>>' },
    { p: 'scrum:gist', o: 'plain' },
  ].sort((x, y) => (x.p < y.p ? -1 : 1)));
});

// ── the shapes census (#1244/#1645), the read #2362 builds on: a triple-term object is its OWN shape ──
import { SHAPE_QUERY, shapeOf, withObjectShapes } from '../core/predicate-shapes.mjs';

test('shapeOf: a predicate whose objects are all triple terms is `triple`, not `literal` (isIRI is false for a triple)', () => {
  assert.equal(shapeOf({ n: 4, iris: 0, triples: 4 }), 'triple');
  assert.equal(shapeOf({ n: 4, iris: 0, triples: 2 }), 'mixed');
  assert.equal(shapeOf({ n: 4, iris: 2, triples: 2 }), 'mixed');
  assert.equal(shapeOf({ n: 4, iris: 0, triples: 0 }), 'literal');
  assert.equal(shapeOf({ n: 4, iris: 0 }), 'literal', 'a row without a triples count reads as none, as before');
});

test('the live shapes census answers over a store holding triple terms, and names rdf:reifies `triple`', { skip: SKIP }, async () => {
  const sampled = await queryGraphExecutor(ex.baseUrl, SHAPE_QUERY, { limit: 5000 });
  const [reifies] = withObjectShapes([{ name: 'rdf:reifies' }], sampled.rows);
  assert.equal(reifies.objectShape.shape, 'triple');
  assert.equal(reifies.objectShape.observed, 3);
  assert.match(reifies.objectShape.sample, /^<<\( entity:/);
  assert.match(reifies.objectShape.means, /triple term/);
  const [gist] = withObjectShapes([{ name: 'scrum:gist' }], sampled.rows);
  assert.equal(gist.objectShape.shape, 'literal', 'a plain literal predicate is unchanged');
});
