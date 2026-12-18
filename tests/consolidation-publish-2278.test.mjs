/**
 * #2278 write slice, steps 2–3: the concept pass writes its output the way extraction does. Every link, definition and alias is
 * a scrum:Assertion that REIFIES a quoted SKOS triple (never a bare fact), status "machine-consolidated", of one run.
 * Withdraw MOVES each quoted triple from rdf:reifies to scrum:withdrawnReifies, so a raw SPARQL query (the read path the
 * owner and the seats use) stops matching while nothing leaves the store; restore moves it back (PO, 2026-12-07).
 *
 * The graph is REAL: a scratch executor (pyoxigraph) through core/graph-client.mjs.
 *
 *   C1  publish: each assertion reifies its quoted SKOS triple, the bare triple is NOT asserted, status machine-consolidated,
 *       ofRun, assertedBy, expressedIn + anchorText when given; an alias may carry no passage; one ConsolidationReport
 *   C2  canonicalization refuses: a predicate outside the four SKOS terms written; a literal on a relation or an IRI on a
 *       definition; an unknown assertion type; an empty publish; a relation with no passage (an alias needs none); a report
 *       whose published count is not the number of assertions written
 *   C3  withdraw: the raw query finds the link before and returns 0 rows after; the node is still there with
 *       withdrawnReifies, status "withdrawn", and the run stamped withdrawnAt/withdrawnBy
 *   C4  restore: the same raw query finds the link again; withdrawnReifies and the run's withdraw stamps are gone
 *   C5  withdraw is guarded: an assertion of ANOTHER run, or a triple it does not reify, fails the precondition and moves
 *       nothing
 *   C6  a run's assertions are listed by a query that projects the quoted triple's parts (SUBJECT/PREDICATE/OBJECT), and
 *       that list withdraws and restores the run without touching another; a count query agrees with the listing and
 *       reads 0 on the side a finished move left; a literal survives the round trip
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createGraphClient, WRITE_PROTOCOL, WRITE_PROTOCOL_HEADER } from '../core/graph-client.mjs';
import { canonicalize, RECORD_KINDS } from '../core/graph-compiler.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RS = 'https://scrumboard.local/ns#';
const SKOS = 'http://www.w3.org/2004/02/skos/core#';
const E = 'https://scrumboard.local/';
const ACTOR = `${E}person/ada`;
const uuid = () => crypto.randomUUID();
const op = () => `urn:ex:op/${uuid()}`;
const C = (slug) => `${E}concept/${slug}`;
const PASSAGE = `${E}source/abc/passage/3`;

let exec, client, storeDir;
before(async () => {
  if (SKIP) return;
  storeDir = tmpStore('cx-2278-');
  exec = await startExecutor({ store: storeDir, datasetId: 'cx-2278', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'cx-2278', timeoutMs: 30000 });
});
after(async () => {
  await killExecutor(exec);
  if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true });
});
const q = async (sparql) => { const r = await client.query(sparql); assert.ok(r.ok, `query failed: ${r.reason}`); return r.rows; };
const ask = async (sparql) => { const r = await client.ask(sparql); assert.ok(r.ok, `ask failed: ${r.reason}`); return r.boolean; };

const relation = (a, p, b, extra = {}) => ({ iri: `${E}assertion/${uuid()}`, type: 'relation', triple: { subject: C(a), predicate: `${SKOS}${p}`, object: C(b) },
  passage: PASSAGE, span: `a ${a} is a kind of ${b}`, ...extra });
const definition = (a, text) => ({ iri: `${E}assertion/${uuid()}`, type: 'definition', triple: { subject: C(a), predicate: `${SKOS}definition`, literal: text },
  passage: PASSAGE, span: text });
const alias = (variant, canonical) => ({ iri: `${E}assertion/${uuid()}`, type: 'alias', triple: { subject: C(variant), predicate: `${SKOS}exactMatch`, object: C(canonical) } });
const publish = (run, assertions) => ({ kind: 'consolidation.publish', opId: op(), actor: ACTOR, run, assertions,
  report: { iri: `${run}/consolidation`, published: assertions.length, at: '2026-12-07T20:00:00.000Z' } });
const withdraw = (run, assertions, direction = 'withdraw') => ({ kind: 'consolidation.withdraw', opId: op(), actor: ACTOR, run, direction,
  assertions: assertions.map((a) => ({ iri: a.iri, triple: a.triple })), at: '2026-12-07T21:00:00.000Z' });
const RAW = (a, p, b) => `SELECT ?x WHERE { ?x <${RDF}reifies> <<( <${C(a)}> <${SKOS}${p}> <${C(b)}> )>> }`;

test('#2278 C0 both kinds are record kinds', () => {
  assert.ok(RECORD_KINDS.includes('consolidation.publish'));
  assert.ok(RECORD_KINDS.includes('consolidation.withdraw'));
});

test('#2278 C1 publish writes reifiers of quoted SKOS triples, never the bare triple', { skip: SKIP }, async () => {
  const run = `${E}run/${uuid()}`;
  const r1 = relation('beam-search', 'broader', 'search'); const d1 = definition('beam-search', 'Beam search keeps the k best partial answers at each step.');
  const a1 = alias('agents', 'agent');
  const res = await client.update(publish(run, [r1, d1, a1]));
  assert.equal(res.outcome, 'APPLIED', JSON.stringify(res));
  assert.equal((await q(RAW('beam-search', 'broader', 'search'))).length, 1);
  assert.equal(await ask(`ASK { <${C('beam-search')}> <${SKOS}broader> <${C('search')}> }`), false, 'the quoted triple is not a fact');
  // the quoted triple is read with ASK/patterns above: the executor cannot serialize a triple term as a SELECT value
  const props = await q(`SELECT ?p ?o WHERE { <${r1.iri}> ?p ?o FILTER(?p != <${RDF}reifies>) }`);
  const has = (p, o) => props.some((x) => x.p.value === p && x.o.value === o);
  assert.ok(has(`${RDF}type`, `${RS}Assertion`)); assert.ok(has(`${RS}status`, 'machine-consolidated')); assert.ok(has(`${RS}ofRun`, run));
  assert.ok(has(`${RS}assertedBy`, ACTOR)); assert.ok(has(`${RS}expressedIn`, PASSAGE)); assert.ok(has(`${RS}anchorText`, r1.span));
  assert.ok(has(`${RS}assertionType`, 'relation'));
  assert.equal((await q(`SELECT ?x WHERE { ?x <${RDF}reifies> <<( <${C('beam-search')}> <${SKOS}definition> "${d1.triple.literal}" )>> }`)).length, 1);
  assert.equal((await q(RAW('agents', 'exactMatch', 'agent'))).length, 1, 'an alias with no passage lands');
  assert.equal(await ask(`ASK { <${run}/consolidation> a <${RS}ConsolidationReport> ; <${RS}ofRun> <${run}> ; <${RS}publishedCount> "3" }`), true);
});

test('#2278 C2 canonicalization refuses a foreign predicate, a mis-typed object, an unknown type, an empty publish', () => {
  const run = `${E}run/${uuid()}`;
  const bad = (a, re) => assert.throws(() => canonicalize(publish(run, [a])), re);
  bad({ ...relation('a', 'broader', 'b'), triple: { subject: C('a'), predicate: `${RS}relatedTo`, object: C('b') } }, /skos/);
  bad({ ...relation('a', 'broader', 'b'), triple: { subject: C('a'), predicate: `${SKOS}related`, object: C('b') } }, /skos/);
  bad({ ...relation('a', 'broader', 'b'), triple: { subject: C('a'), predicate: `${SKOS}broader`, literal: 'b' } }, /object/);
  bad({ ...definition('a', 'A thing.'), triple: { subject: C('a'), predicate: `${SKOS}definition`, object: C('b') } }, /literal/);
  bad({ ...relation('a', 'broader', 'b'), type: 'guess' }, /type/);
  bad({ ...definition('a', 'A thing.'), triple: { subject: C('a'), predicate: `${SKOS}definition`, literal: 'A thing.', object: C('b') } }, /never an object/);
  bad({ ...relation('a', 'broader', 'b'), triple: { subject: C('a'), predicate: `${SKOS}broader`, object: C('b'), literal: 'b' } }, /never a literal/);
  assert.throws(() => canonicalize(publish(run, [])), /at least one/);
  bad({ ...relation('a', 'broader', 'b'), passage: undefined }, /passage/);
  assert.doesNotThrow(() => canonicalize(publish(run, [alias('as', 'a')])), 'an alias needs no passage');
  assert.throws(() => canonicalize({ ...publish(run, [relation('a', 'broader', 'b')]), report: { iri: `${run}/consolidation`, published: 5, at: 'x' } }), /published/);
});

test('#2278 C3 withdraw: the raw query finds the link before and nothing after; the node stays, the quoted triple moved', { skip: SKIP }, async () => {
  const run = `${E}run/${uuid()}`;
  const r1 = relation('tree-search', 'broader', 'search-x');
  assert.equal((await client.update(publish(run, [r1]))).outcome, 'APPLIED');
  assert.equal((await q(RAW('tree-search', 'broader', 'search-x'))).length, 1, 'before: found');
  const res = await client.update(withdraw(run, [r1]));
  assert.equal(res.outcome, 'APPLIED', JSON.stringify(res));
  assert.equal((await q(RAW('tree-search', 'broader', 'search-x'))).length, 0, 'after: the read path no longer answers with it');
  assert.equal(await ask(`ASK { <${r1.iri}> a <${RS}Assertion> ; <${RS}status> "withdrawn" ; <${RS}anchorText> ?t ;
    <${RS}withdrawnReifies> <<( <${C('tree-search')}> <${SKOS}broader> <${C('search-x')}> )>> }`), true, 'still in the store');
  assert.equal(await ask(`ASK { <${run}> <${RS}withdrawnAt> ?at ; <${RS}withdrawnBy> <${ACTOR}> }`), true);
});

test('#2278 C4 restore moves the quoted triple back: the same raw query finds it again', { skip: SKIP }, async () => {
  const run = `${E}run/${uuid()}`;
  const r1 = relation('graph-search', 'narrower', 'search-y');
  assert.equal((await client.update(publish(run, [r1]))).outcome, 'APPLIED');
  assert.equal((await client.update(withdraw(run, [r1]))).outcome, 'APPLIED');
  assert.equal((await q(RAW('graph-search', 'narrower', 'search-y'))).length, 0);
  assert.equal((await client.update(withdraw(run, [r1], 'restore'))).outcome, 'APPLIED');
  assert.equal((await q(RAW('graph-search', 'narrower', 'search-y'))).length, 1, 'found again');
  assert.equal(await ask(`ASK { <${r1.iri}> <${RS}withdrawnReifies> ?t }`), false);
  assert.equal(await ask(`ASK { <${r1.iri}> <${RS}status> "machine-consolidated" }`), true);
  assert.equal(await ask(`ASK { <${run}> <${RS}withdrawnAt> ?at }`), false);
});

test('#2278 C5 withdraw is guarded: another run\'s assertion, or a triple it does not reify, moves nothing', { skip: SKIP }, async () => {
  const runA = `${E}run/${uuid()}`; const runB = `${E}run/${uuid()}`;
  const ra = relation('a-term', 'broader', 'b-term'); const rb = relation('c-term', 'broader', 'd-term');
  assert.equal((await client.update(publish(runA, [ra]))).outcome, 'APPLIED');
  assert.equal((await client.update(publish(runB, [rb]))).outcome, 'APPLIED');
  const cross = await client.update(withdraw(runA, [ra, rb]));
  assert.equal(cross.outcome, 'PRECONDITION_FAILED', JSON.stringify(cross));
  const wrongTriple = await client.update(withdraw(runA, [{ ...ra, triple: { ...ra.triple, object: C('zzz') } }]));
  assert.equal(wrongTriple.outcome, 'PRECONDITION_FAILED');
  assert.equal((await q(RAW('a-term', 'broader', 'b-term'))).length, 1, 'nothing moved');
  assert.equal((await q(RAW('c-term', 'broader', 'd-term'))).length, 1);
});

test('#2278 C6 a run\'s assertions can be LISTED and withdrawn from the list (the executor cannot print a triple term, #1846)', { skip: SKIP }, async () => {
  const { runAssertionsQuery, runAssertionsCountQuery, withdrawFromRows } = await import('../core/concept-publish.mjs');
  const count = async (side) => Number((await q(runAssertionsCountQuery(run, side)))[0].n.value);
  const run = `${E}run/${uuid()}`;
  const r1 = relation('list-a', 'broader', 'list-b'); const d1 = definition('list-a', 'List A is the first of two.'); const other = relation('list-c', 'broader', 'list-d');
  assert.equal((await client.update(publish(run, [r1, d1]))).outcome, 'APPLIED');
  assert.equal((await client.update(publish(`${E}run/${uuid()}`, [other]))).outcome, 'APPLIED');
  const rows = await q(runAssertionsQuery(run, 'reifies'));
  assert.equal(rows.length, 2, 'this run only');
  assert.equal(await count('reifies'), 2, 'the count agrees with the listing');
  const w = withdrawFromRows({ run, rows, actor: ACTOR, direction: 'withdraw', at: '2026-12-07T21:30:00.000Z', opId: op() });
  assert.equal((await client.update(w)).outcome, 'APPLIED');
  assert.equal((await q(RAW('list-a', 'broader', 'list-b'))).length, 0);
  assert.equal((await q(RAW('list-c', 'broader', 'list-d'))).length, 1, 'another run untouched');
  assert.equal(await count('reifies'), 0, 'a finished withdraw leaves nothing on reifies');
  const back = await q(runAssertionsQuery(run, 'withdrawnReifies'));
  assert.equal(back.length, 2);
  assert.equal((await client.update(withdrawFromRows({ run, rows: back, actor: ACTOR, direction: 'restore', at: '2026-12-07T21:40:00.000Z', opId: op() }))).outcome, 'APPLIED');
  assert.equal((await q(RAW('list-a', 'broader', 'list-b'))).length, 1);
  assert.equal((await q(`SELECT ?x WHERE { ?x <${RDF}reifies> <<( <${C('list-a')}> <${SKOS}definition> "List A is the first of two." )>> }`)).length, 1, 'the literal round-trips');
});

test('#2409 C7 withdraw and restore are refused for a run that is not a consolidation run: an extraction run\'s claims stay where they are, with their own status', { skip: SKIP }, async () => {
  // an extraction run, written raw in the shape the extractor leaves: Assertions of the run quoting a triple, labelled
  // machine-extracted, and an ExtractionReport, never a ConsolidationReport. One claim on reifies, one already on withdrawnReifies.
  const run = `${E}activity/run-${uuid()}`;
  const on = relation('ex-a', 'broader', 'ex-b'); const off = relation('ex-c', 'broader', 'ex-d');
  const q3 = (t) => `<<( <${t.subject}> <${t.predicate}> <${t.object}> )>>`;
  const body = `INSERT DATA { <${on.iri}> <${RDF}type> <${RS}Assertion> ; <${RS}ofRun> <${run}> ; <${RS}status> "machine-extracted" ; <${RDF}reifies> ${q3(on.triple)} .
    <${off.iri}> <${RDF}type> <${RS}Assertion> ; <${RS}ofRun> <${run}> ; <${RS}status> "machine-extracted" ; <${RS}withdrawnReifies> ${q3(off.triple)} .
    <${run}/extraction> <${RDF}type> <${RS}ExtractionReport> ; <${RS}ofRun> <${run}> . }`;
  const ins = await fetch(`${exec.baseUrl}/update`, { method: 'POST', body, headers: { 'x-op-id': `urn:ex:op/raw-${uuid()}`, 'content-type': 'application/sparql-update', [WRITE_PROTOCOL_HEADER]: WRITE_PROTOCOL } });
  assert.ok(ins.ok, `raw insert: ${ins.status}`);

  const w = await client.update(withdraw(run, [on]));
  assert.equal(w.outcome, 'PRECONDITION_FAILED', `withdraw of an extraction run is refused (${JSON.stringify(w)})`);
  const r = await client.update(withdraw(run, [off], 'restore'));
  assert.equal(r.outcome, 'PRECONDITION_FAILED', `restore of an extraction run is refused (${JSON.stringify(r)})`);

  assert.equal((await q(RAW('ex-a', 'broader', 'ex-b'))).length, 1, 'the claim on reifies did not move');
  assert.equal(await ask(`ASK { <${off.iri}> <${RS}withdrawnReifies> ${q3(off.triple)} }`), true, 'the withdrawn one did not move back');
  assert.equal(await ask(`ASK { ?x <${RS}ofRun> <${run}> ; <${RS}status> ?s FILTER(?s != "machine-extracted") }`), false, 'no claim relabelled machine-consolidated or withdrawn');
  assert.equal(await ask(`ASK { <${run}> <${RS}withdrawnAt> ?at }`), false, 'the run is not marked withdrawn');

  // the control: a consolidation run still withdraws (C3 holds the whole behaviour; this pins it in the same store state)
  const crun = `${E}run/${uuid()}`; const c1 = relation('cx-a', 'broader', 'cx-b');
  assert.equal((await client.update(publish(crun, [c1]))).outcome, 'APPLIED');
  assert.equal((await client.update(withdraw(crun, [c1]))).outcome, 'APPLIED');
});
