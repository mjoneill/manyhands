/**
 * #2597 — counting or listing concepts the direct way says 0 or nothing, with no explanation.
 *
 * A concept is a `https://scrumboard.local/concept/…` IRI. Thousands of them are named only inside claims (the
 * subject of an `rdf:reifies` triple term); a few hundred also carry a plain `a schema:DefinedTerm`. None is typed
 * skos:Concept and none has a skos:prefLabel, so the two questions a seat reaches for first both answer nothing:
 * `?c a skos:Concept` (a type the graph never uses) and a COUNT of it, which is one row holding 0 and so was never
 * treated as a zero at all.
 *
 *   C1  a COUNT over `a skos:Concept` is explained: no node has that type, how many concepts the claims name, and a
 *       query that counts them
 *   C2  the type written as rdf:type or as a full IRI is explained the same way
 *   C3  the listing (`a skos:Concept ; skos:prefLabel ?l`) also says no prefLabel is stored and where a name comes from
 *   C4  a real zero stays a plain zero: a valid pattern, or a snapshot that never measured concepts
 *   C5  if anything is typed skos:Concept, the type line is not given
 *   C6  which answers count as a zero: one row, every value 0, a COUNT, no GROUP BY
 *   C7  LIVE: /api/graph puts the why on a count of 0, and not on a count of 0 from a valid pattern
 *   C8  END TO END on a real store: the producer measures the concepts, and the query the why suggests counts them
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { explainZero, isZeroCountAnswer } from '../core/predicate-shapes.mjs';
import { SPARQL_PREFIXES } from '../core/graph-replica.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY, PY } from './helpers/graph-executor-proc.mjs';

const SKOS = 'http://www.w3.org/2004/02/skos/core#';
const SNAP = {
  measuredAt: '2026-12-23T18:00:00+00:00',
  commitSeq: '3:2',
  predicates: {
    'scrum:column': { 'scrum:Card': { triples: 10, kinds: { iri: 10, literal: 0, triple: 0 }, samples: [{ o: 'column/done' }], queryCount: 9 } },
  },
  reifiedPredicates: {},
  concepts: { prefix: 'https://scrumboard.local/concept/', inClaims: 8629, typedPlain: { 'schema:DefinedTerm': 648 }, skosConceptTyped: 0, prefLabel: 0 },
};
const COUNT = 'SELECT (COUNT(?c) AS ?n) WHERE { ?c a skos:Concept }';

test('C1 a count over a skos:Concept type nobody has is explained, with the count the claims hold', () => {
  const why = explainZero(COUNT, SNAP);
  assert.ok(why, 'a why line is given');
  assert.match(why, /no node is typed skos:Concept/);
  assert.match(why, /8629 concepts/);
  assert.match(why, /648 of them also carry a plain a schema:DefinedTerm/);
  assert.match(why, /measured at 2026-12-23T18:00:00\+00:00/, 'the numbers are dated');
  assert.match(why, /COUNT\(DISTINCT \?c\)/, 'it carries the count query');
  assert.match(why, /rdf:reifies/);
});

test('C2 rdf:type and the full IRI are the same question', () => {
  for (const q of [
    'SELECT (COUNT(?c) AS ?n) WHERE { ?c rdf:type skos:Concept }',
    `SELECT (COUNT(?c) AS ?n) WHERE { ?c a <${SKOS}Concept> }`,
    `SELECT ?c WHERE { ?c <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <${SKOS}Concept> }`,
  ]) assert.match(explainZero(q, SNAP) ?? '', /no node is typed skos:Concept/, q);
});

test('C3 the listing says no prefLabel is stored and where a concept\'s name comes from', () => {
  const why = explainZero('SELECT ?c ?l WHERE { ?c a skos:Concept ; skos:prefLabel ?l }', SNAP);
  assert.match(why, /no node is typed skos:Concept/);
  assert.match(why, /no skos:prefLabel is stored/);
  assert.match(why, /end of its IRI/);
  // prefLabel alone, on any subject, is the same proven nothing
  assert.match(explainZero('SELECT ?c ?l WHERE { ?c skos:prefLabel ?l }', SNAP) ?? '', /no skos:prefLabel is stored/);
});

test('C4 a real zero stays a plain zero', () => {
  assert.equal(explainZero('SELECT (COUNT(?c) AS ?n) WHERE { ?c a scrum:Card ; scrum:column ?col . FILTER(?col = "nope") }', SNAP), null,
    'a valid pattern explains nothing');
  const { concepts, ...old } = SNAP;
  assert.equal(explainZero(COUNT, old), null, 'a snapshot that never measured concepts claims nothing about them');
  assert.equal(explainZero('SELECT ?c ?l WHERE { ?c skos:prefLabel ?l }', old), null);
});

test('C5 when something is typed skos:Concept (or labelled), that line is not given', () => {
  const typed = { ...SNAP, concepts: { ...SNAP.concepts, skosConceptTyped: 1, prefLabel: 2 } };
  assert.equal(explainZero(COUNT, typed), null);
  assert.equal(explainZero('SELECT ?c ?l WHERE { ?c skos:prefLabel ?l }', typed), null);
  const none = { ...SNAP, concepts: { ...SNAP.concepts, inClaims: 0 } };
  assert.equal(explainZero(COUNT, none), null, 'with no concepts in claims there is nothing to point at');
});

test('C6 a zero count is one row whose every value is 0, from a COUNT with no GROUP BY', () => {
  const r = (rows) => ({ returned: rows.length, rows });
  assert.equal(isZeroCountAnswer(COUNT, r([{ n: '0' }])), true);
  assert.equal(isZeroCountAnswer(COUNT, r([{ n: 0 }])), true);
  assert.equal(isZeroCountAnswer('select (count(*) as ?n) where { ?c a skos:Concept }', r([{ n: '0' }])), true, 'any case');
  assert.equal(isZeroCountAnswer(COUNT, r([{ n: '3' }])), false, 'a count of 3 is an answer');
  assert.equal(isZeroCountAnswer(COUNT, r([])), false, 'an empty answer is the other path');
  assert.equal(isZeroCountAnswer(COUNT, r([{ n: '0' }, { n: '0' }])), false);
  assert.equal(isZeroCountAnswer('SELECT (COUNT(?x) AS ?n) WHERE { ?c a ?t OPTIONAL { ?c scrum:x ?x } } GROUP BY ?t', r([{ n: '0' }])), false,
    'a grouped 0 is a real count of a group that exists');
  assert.equal(isZeroCountAnswer('SELECT ?n WHERE { ?c scrum:points ?n }', r([{ n: '0' }])), false, 'a stored 0 is not a count');
  assert.equal(isZeroCountAnswer(COUNT, { returned: 1, rows: [{ n: '0' }], ask: false }), false, 'ASK is not a count');
});

async function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz2597-'));
  const snapFile = path.join(dir, 'predicate-profiles.json');
  fs.writeFileSync(snapFile, JSON.stringify(SNAP));
  const srv = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_PREDICATE_PROFILES_FILE: snapFile } });
  return { srv, dir };
}
const post = async (srv, body) => {
  const r = await fetch(`${srv.baseUrl}/api/graph`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

test('C7 LIVE: a count of 0 over skos:Concept carries the why; a count of 0 from a valid pattern does not', async () => {
  const { srv, dir } = await world();
  try {
    const q = await post(srv, { query: COUNT });
    assert.equal(q.status, 200, JSON.stringify(q.body).slice(0, 300));
    assert.equal(q.body.rows.length, 1);
    assert.equal(Number(q.body.rows[0].n), 0, 'the answer itself is unchanged');
    assert.match(q.body.why ?? '', /no node is typed skos:Concept/);
    assert.deepEqual(q.body.whySource, { measuredAt: SNAP.measuredAt, commitSeq: SNAP.commitSeq });

    const real = await post(srv, { query: 'SELECT (COUNT(?c) AS ?n) WHERE { ?c a scrum:Card ; scrum:column ?col . FILTER(?col = "nope") }' });
    assert.equal(Number(real.body.rows[0].n), 0);
    assert.equal(real.body.why, undefined, 'a real zero reads as a plain zero');

    const list = await post(srv, { query: 'SELECT ?c ?l WHERE { ?c a skos:Concept ; skos:prefLabel ?l }' });
    assert.equal(list.body.rows.length, 0);
    assert.match(list.body.why ?? '', /no skos:prefLabel is stored/);
  } finally { await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('C8 end to end: the producer measures the concepts, and the suggested query counts them', { skip: HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz2597e-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'store');
  const out = path.join(dir, 'predicate-profiles.json');
  const ttl = `
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix scrum: <https://scrumboard.local/ns#> .
@prefix skos: <${SKOS}> .
@prefix schema: <https://schema.org/> .
<https://scrumboard.local/concept/sprint> a schema:DefinedTerm ; schema:name "sprint" .
<https://scrumboard.local/assertion/a1> a scrum:Assertion ; scrum:status "machine-consolidated" ;
  rdf:reifies <<( <https://scrumboard.local/concept/sprint> skos:broader <https://scrumboard.local/concept/scrum> )>> .
<https://scrumboard.local/assertion/a2> a scrum:Assertion ; scrum:status "machine-extracted" ;
  rdf:reifies <<( <https://scrumboard.local/concept/sprint> skos:definition "A sprint is a fixed time-box." )>> .
<https://scrumboard.local/assertion/a3> a scrum:Assertion ; scrum:status "machine-extracted" ;
  rdf:reifies <<( <https://scrumboard.local/concept/retro> skos:altLabel "retro" )>> .
<https://scrumboard.local/assertion/a4> a scrum:Assertion ; scrum:status "machine-extracted" ;
  rdf:reifies <<( <https://scrumboard.local/concept/retro> skos:prefLabel "Retrospective" )>> .
<https://scrumboard.local/assertion/w1> a scrum:Assertion ;
  scrum:withdrawnReifies <<( <https://scrumboard.local/concept/gone> skos:altLabel "gone" )>> .
<https://scrumboard.local/card/c1> a scrum:Card .
`;
  execFileSync(PY, ['-c', 'import sys, pyoxigraph as px\ns = px.Store(sys.argv[1])\ns.load(sys.argv[2].encode(), format=px.RdfFormat.TURTLE)\ns.flush()\ndel s', storePath, ttl]);
  execFileSync(PY, [path.join(ROOT, 'scripts', 'predicate-profiles.py'), '--store', storePath, '--query-log', path.join(dir, 'no-log.jsonl'), '--out', out], { env: { ...process.env, SCRUM_DATA_DIR: dir }, stdio: 'pipe' });
  const snap = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.deepEqual(snap.concepts, {
    prefix: 'https://scrumboard.local/concept/', inClaims: 2, typedPlain: { 'schema:DefinedTerm': 1 }, skosConceptTyped: 0, prefLabel: 1,
  }, 'sprint and retro are named in live claims; a withdrawn claim names nothing; one concept is plainly a DefinedTerm; '
    + 'a prefLabel held only in a claim is still a prefLabel');
  const label = explainZero('SELECT ?c ?l WHERE { ?c skos:prefLabel ?l }', snap);
  assert.doesNotMatch(label, /no skos:prefLabel is stored/, 'so the no-prefLabel line is not given');
  assert.match(label, /1 claim held it/, 'the #2577 claims line says where it is instead');

  const why = explainZero(COUNT, snap);
  assert.match(why ?? '', /2 concepts/);
  const suggested = why.match(/SELECT \(COUNT[^`]*\}/)?.[0];
  assert.ok(suggested, `the why carries a runnable count: ${why}`);
  const rows = execFileSync(PY, ['-c', 'import sys, json, pyoxigraph as px\ns = px.Store.read_only(sys.argv[1])\nprint(json.dumps([r["n"].value for r in s.query(sys.argv[2])]))', storePath, `${SPARQL_PREFIXES}\n${suggested}`], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(rows), ['2'], 'the suggested query gives the same number the why line states');
});
