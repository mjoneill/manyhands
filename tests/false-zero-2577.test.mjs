/**
 * #2577 (released repairs) — the misleading zero, and `skos:` as a prefix.
 *
 * A concept's definition is stored only as a CLAIM: an Assertion whose rdf:reifies object is the RDF 1.2 triple term
 * <<( concept:x skos:definition "..." )>>. The plain triple is never asserted, so the direct question
 * `concept:x skos:definition ?d` answers zero while a claim holds the answer. That zero cost a seat its whole wake.
 *
 *   Z1  a zero whose pattern names a predicate held ONLY inside claims says so: how many claims, and the query that
 *       reaches them, with the caller's own subject in it
 *   Z2  the same for the predicate written as a full IRI
 *   Z3  a predicate no claim holds still answers a plain zero, with no why (a real nothing reads as nothing)
 *   Z4  a predicate that is ALSO stated plainly gets no claims line (the plain zero may be the true answer)
 *   Z5  an OPTIONAL pattern is never judged
 *   Z6  skos: is pre-declared: accepted by the query checks, and listed in the prefixes every query carries
 *   Z7  END TO END on a real store: the producer counts the claims into the snapshot, and the query the why line
 *       suggests returns the definition from that same store
 *   Z8  a withdrawn claim (scrum:withdrawnReifies) is not counted as holding anything
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { explainZero } from '../core/predicate-shapes.mjs';
import { prepareGraphQuery, SPARQL_PREFIXES, IRI } from '../core/graph-replica.mjs';

const SKOS = 'http://www.w3.org/2004/02/skos/core#';
const SNAP = {
  measuredAt: '2026-12-23T12:00:00+00:00',
  commitSeq: '3:1',
  predicates: {
    'schema:name': { 'schema:DefinedTerm': { triples: 4, kinds: { iri: 0, literal: 4, triple: 0 }, samples: [{ o: 'product owner' }], queryCount: 1 } },
  },
  reifiedPredicates: {
    'skos:definition': { iri: `${SKOS}definition`, claims: 479, plainTriples: 0 },
    'scrum:status': { iri: 'https://scrumboard.local/ns#status', claims: 3, plainTriples: 9 },
  },
};

test('Z1 a direct definition question that hits zero names the claims and the query that reaches them', () => {
  const why = explainZero('SELECT ?d WHERE { concept:product-owner skos:definition ?d }', SNAP);
  assert.ok(why, 'a why line is given');
  assert.match(why, /479 claims held it/);
  assert.match(why, /rdf:reifies/);
  assert.match(why, /measured at 2026-12-23T12:00:00\+00:00 found no plain triple/, 'the count is dated, not stated as current');
  assert.match(why, /FILTER\(SUBJECT\(\?t\) = concept:product-owner\)/, 'the caller\'s own subject is in the suggested query');
  assert.match(why, /FILTER\(PREDICATE\(\?t\) = skos:definition\)/);
});

test('Z2 the full-IRI spelling is explained the same way', () => {
  const why = explainZero(`SELECT ?s ?d WHERE { ?s <${SKOS}definition> ?d }`, SNAP);
  assert.match(why, /479 claims held it/);
  assert.match(why, new RegExp(`PREDICATE\\(\\?t\\) = <${SKOS.replace(/[.#/]/g, '\\$&')}definition>`), 'suggested in the form the caller typed');
  assert.doesNotMatch(why, /FILTER\(SUBJECT/, 'a variable subject adds no subject filter');
});

test('Z3 a predicate no claim holds still answers a plain zero', () => {
  assert.equal(explainZero('SELECT ?l WHERE { ?c skos:prefLabel ?l }', SNAP), null);
});

test('Z4 a predicate also stated plainly gets no claims line', () => {
  assert.equal(explainZero('SELECT ?c WHERE { ?c scrum:status ?s }', SNAP), null);
});

test('Z5 an OPTIONAL definition pattern is never judged', () => {
  assert.equal(explainZero('SELECT ?c WHERE { ?c schema:name ?n . OPTIONAL { ?c skos:definition ?d } }', SNAP), null);
});

test('Z5b a definition pattern joined to a valid one is still explained (the conjunction cannot match)', () => {
  const why = explainZero('SELECT ?c ?d WHERE { ?c schema:name ?n ; skos:definition ?d }', SNAP);
  assert.match(why, /479 claims held it/);
});

test('Z6 skos: is pre-declared and accepted', () => {
  assert.equal(IRI.skos, SKOS);
  assert.ok(SPARQL_PREFIXES.includes(`PREFIX skos: <${SKOS}>`));
  assert.doesNotThrow(() => prepareGraphQuery('SELECT ?d WHERE { ?c skos:definition ?d }'));
});

// ── review of 5d9b00a3 (audit + independent read): one row per change ──
const BROADER = { iri: `${SKOS}broader`, claims: 145, plainTriples: 0 };
const SNAP2 = { ...SNAP, reifiedPredicates: { ...SNAP.reifiedPredicates, 'skos:broader': BROADER } };

test('R1 an inverse path (^p) filters on the named node as the OBJECT of the claim', () => {
  const why = explainZero('SELECT ?x WHERE { concept:scrum ^skos:broader ?x }', SNAP2);
  assert.match(why, /FILTER\(OBJECT\(\?t\) = concept:scrum\)/);
  assert.doesNotMatch(why, /FILTER\(SUBJECT\(\?t\) = concept:scrum\)/);
});

test('R2 a named object is kept in the suggested filter', () => {
  const why = explainZero('SELECT ?x WHERE { ?x skos:broader concept:scrum }', SNAP2);
  assert.match(why, /FILTER\(OBJECT\(\?t\) = concept:scrum\)/);
});

test('R3 the suggested query returns the claim and its status, and the line calls them claims', () => {
  const why = explainZero('SELECT ?d WHERE { concept:product-owner skos:definition ?d }', SNAP);
  assert.match(why, /SELECT \?claim \?status \?s \?o WHERE/);
  assert.match(why, /OPTIONAL \{ \?claim scrum:status \?status \}/);
  assert.match(why, /claims, not confirmed facts/);
});

test('R4 a pattern under any negation form is never judged', () => {
  for (const q of [
    'SELECT ?c WHERE { ?c schema:name ?n . FILTER(NOT EXISTS { ?c skos:definition ?d }) }',
    'SELECT ?c WHERE { ?c schema:name ?n FILTER NOT EXISTS { ?c skos:definition ?d } }',
    'SELECT ?c WHERE { ?c schema:name ?n MINUS { ?c skos:definition ?d } }',
    'SELECT ?c WHERE { ?c schema:name ?n . FILTER (!EXISTS { ?c skos:definition ?d }) }',
    'SELECT ?c WHERE { ?c schema:name ?n OPTIONAL { ?c skos:definition ?d } }',
  ]) assert.equal(explainZero(q, SNAP), null, q);
});

test('R6 a one-or-more path (p+) is explained as one step only; other path forms are not judged', () => {
  const why = explainZero('SELECT ?x WHERE { ?x skos:broader+ concept:scrum }', SNAP2);
  assert.match(why, /one step only/);
  for (const q of ['SELECT ?x WHERE { ?x skos:broader* concept:scrum }', 'SELECT ?x WHERE { ?x skos:broader? concept:scrum }',
    'SELECT ?x WHERE { ?x skos:broader/skos:broader concept:scrum }', 'SELECT ?x WHERE { ?x skos:broader|skos:exactMatch concept:scrum }']) {
    assert.equal(explainZero(q, SNAP2), null, q);
  }
});

// ── Z7/Z8: the real producer over a real pyoxigraph store ──
const PY = process.env.GRAPH_EXECUTOR_PYTHON || 'python3';
const hasPyoxigraph = (() => { try { execFileSync(PY, ['-c', 'import pyoxigraph'], { stdio: 'pipe' }); return true; } catch { return false; } })();
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('Z7/Z8 end to end: the producer counts live claims only, and the suggested query returns the definition', { skip: hasPyoxigraph ? false : 'no python with pyoxigraph (set GRAPH_EXECUTOR_PYTHON)' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fz2577-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'store');
  const out = path.join(dir, 'predicate-profiles.json');
  const ttl = `
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix scrum: <https://scrumboard.local/ns#> .
@prefix skos: <${SKOS}> .
@prefix schema: <https://schema.org/> .
<https://scrumboard.local/concept/product-owner> a schema:DefinedTerm ; schema:name "product owner" .
<https://scrumboard.local/assertion/a1> a scrum:Assertion ; scrum:assertionType "definition" ;
  rdf:reifies <<( <https://scrumboard.local/concept/product-owner> skos:definition "The Product Owner is accountable." )>> .
<https://scrumboard.local/assertion/b1> a scrum:Assertion ; scrum:status "machine-consolidated" ;
  rdf:reifies <<( <https://scrumboard.local/concept/sprint> skos:broader <https://scrumboard.local/concept/scrum> )>> .
<https://scrumboard.local/assertion/b2> a scrum:Assertion ; scrum:status "machine-consolidated" ;
  rdf:reifies <<( <https://scrumboard.local/concept/scrum> skos:broader <https://scrumboard.local/concept/framework> )>> .
<https://scrumboard.local/assertion/a2> a scrum:Assertion ; scrum:assertionType "definition" ;
  scrum:withdrawnReifies <<( <https://scrumboard.local/concept/sprint> skos:scopeNote "withdrawn text" )>> .
`;
  execFileSync(PY, ['-c', 'import sys, pyoxigraph as px\ns = px.Store(sys.argv[1])\ns.load(sys.argv[2].encode(), format=px.RdfFormat.TURTLE)\ns.flush()\ndel s', storePath, ttl]);
  execFileSync(PY, [path.join(ROOT, 'scripts', 'predicate-profiles.py'), '--store', storePath, '--query-log', path.join(dir, 'no-log.jsonl'), '--out', out], { env: { ...process.env, SCRUM_DATA_DIR: dir }, stdio: 'pipe' });
  const snap = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.deepEqual(snap.reifiedPredicates['skos:definition'], { iri: `${SKOS}definition`, claims: 1, plainTriples: 0 });
  assert.equal(snap.reifiedPredicates['skos:scopeNote'], undefined, 'Z8: a withdrawn claim holds nothing');

  const why = explainZero('SELECT ?d WHERE { concept:product-owner skos:definition ?d }', snap);
  assert.match(why, /1 claim held it/);
  const suggested = why.match(/SELECT[^`]*\}/)?.[0];
  assert.ok(suggested, `the why carries a runnable query: ${why}`);
  // run it exactly as the board would: its own prefixes first
  const rows = execFileSync(PY, ['-c', 'import sys, json, pyoxigraph as px\ns = px.Store.read_only(sys.argv[1])\nprint(json.dumps([{k: r[k].value for k in ("s", "o")} for r in s.query(sys.argv[2])]))', storePath, `${SPARQL_PREFIXES}\n${suggested}`], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(rows), [{ s: 'https://scrumboard.local/concept/product-owner', o: 'The Product Owner is accountable.' }]);

  // R1/R2 on the same store: "what sits under scrum", asked both ways, is sent to the one claim that answers it
  for (const q of ['SELECT ?x WHERE { concept:scrum ^skos:broader ?x }', 'SELECT ?x WHERE { ?x skos:broader concept:scrum }']) {
    const w = explainZero(q, snap);
    const text = w.match(/SELECT[^`]*\}/)?.[0];
    const got = JSON.parse(execFileSync(PY, ['-c', 'import sys, json, pyoxigraph as px\ns = px.Store.read_only(sys.argv[1])\nprint(json.dumps([{k: r[k].value for k in ("claim", "status", "s", "o")} for r in s.query(sys.argv[2])]))', storePath, `${SPARQL_PREFIXES}\n${text}`], { encoding: 'utf8' }));
    assert.deepEqual(got, [{ claim: 'https://scrumboard.local/assertion/b1', status: 'machine-consolidated', s: 'https://scrumboard.local/concept/sprint', o: 'https://scrumboard.local/concept/scrum' }], q);
  }
});
