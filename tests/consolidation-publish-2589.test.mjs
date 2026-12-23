/**
 * #2589 slice 1 — the concept pass's two new assertion kinds, with synthetic fixtures only.
 *
 *   statement     skos:note literal, resting on a passage and its verbatim span (mandatory)
 *   everydayName  skos:altLabel literal, NO passage and NO span, a mandatory source on
 *                 prov:wasDerivedFrom (never scrum:expressedIn or scrum:anchorText)
 *
 * The old kinds stay strict: relation (broader/narrower/exactMatch to a concept IRI), alias
 * (exactMatch with no passage), definition and scopeNote (literals with passage + span).
 * Withdrawal and restore recover each kind from its quoted triple, and each literal predicate
 * belongs to exactly one kind, so a mixed run round-trips without predicate/type ambiguity.
 *
 * N1  canonicalization accepts both new shapes; old kinds canonicalize unchanged
 * N2  statement requires a passage, a non-empty verbatim span and a skos:note literal;
 *     source is refused on statement and every old kind
 *   N3  everydayName requires a valid source IRI represented as prov:wasDerivedFrom; it
 *     refuses passage, span, object, wrong predicates and a source on old kinds
 *   N4  withdrawal canonicalization accepts note/altLabel literals alongside every old
 *       predicate, and refuses the same predicates with the wrong term shape
 *   N5  real executor: publish writes the reifiers, properties and bare-triple guard for both
 *       new kinds beside old ones; everydayName has no expressedIn/anchorText
 *   N6  real executor: direct withdraw/restore round-trips both new kinds and preserves source
 *   N7  real executor: a mixed run lists, withdraws and restores through withdrawFromRows
 *       with counts agreeing and no state crossing between kinds
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createGraphClient } from '../core/graph-client.mjs';
import { canonicalize, compile } from '../core/graph-compiler.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const PROV = 'http://www.w3.org/ns/prov#';
const RS = 'https://scrumboard.local/ns#';
const SKOS = 'http://www.w3.org/2004/02/skos/core#';
const E = 'https://scrumboard.local/';
const ACTOR = `${E}person/ada`;
const uuid = () => crypto.randomUUID();
const op = () => `urn:ex:op/${uuid()}`;
const C = (slug) => `${E}concept/${slug}`;
const PASSAGE = `${E}source/synthetic-2589/block/3`;
const SOURCE = `${E}source/synthetic-2589`;
const STATEMENT = 'A synthetic statement about a concept.';
const EVERYDAY = 'synthetic everyday name';

const statement = (concept, text = STATEMENT, extra = {}) => ({
  iri: `${E}assertion/${uuid()}`, type: 'statement',
  triple: { subject: C(concept), predicate: `${SKOS}note`, literal: text },
  passage: PASSAGE, span: text, ...extra,
});
const everydayName = (concept, name = EVERYDAY, extra = {}) => ({
  iri: `${E}assertion/${uuid()}`, type: 'everydayName',
  triple: { subject: C(concept), predicate: `${SKOS}altLabel`, literal: name },
  source: SOURCE, ...extra,
});
const relation = (a, predicate, b, extra = {}) => ({
  iri: `${E}assertion/${uuid()}`, type: 'relation',
  triple: { subject: C(a), predicate: `${SKOS}${predicate}`, object: C(b) },
  passage: PASSAGE, span: `a ${a} is a kind of ${b}`, ...extra,
});
const definition = (a, text = 'A synthetic definition.') => ({
  iri: `${E}assertion/${uuid()}`, type: 'definition',
  triple: { subject: C(a), predicate: `${SKOS}definition`, literal: text }, passage: PASSAGE, span: text,
});
const scopeNote = (a, text = 'A synthetic scope note.') => ({
  iri: `${E}assertion/${uuid()}`, type: 'scopeNote',
  triple: { subject: C(a), predicate: `${SKOS}scopeNote`, literal: text }, passage: PASSAGE, span: text,
});
const alias = (variant, canonical) => ({
  iri: `${E}assertion/${uuid()}`, type: 'alias',
  triple: { subject: C(variant), predicate: `${SKOS}exactMatch`, object: C(canonical) },
});
const publish = (run, assertions) => ({
  kind: 'consolidation.publish', opId: op(), actor: ACTOR, run, assertions,
  report: { iri: `${run}/consolidation`, published: assertions.length, at: '2026-12-23T10:00:00.000Z' },
});
const withdraw = (run, assertions, direction = 'withdraw') => ({
  kind: 'consolidation.withdraw', opId: op(), actor: ACTOR, run, direction,
  assertions: assertions.map((a) => ({ iri: a.iri, triple: a.triple })),
  at: '2026-12-23T11:00:00.000Z',
});

test('#2589 N1 canonicalization accepts statement and everydayName; old kinds keep their shape', () => {
  const run = `${E}run/${uuid()}`;
  const s = statement('synthetic-concept');
  const n = everydayName('synthetic-concept');
  const c = canonicalize(publish(run, [s, n]));
  assert.deepEqual(c.record.assertions[0], {
    iri: s.iri, type: 'statement',
    triple: { subject: C('synthetic-concept'), predicate: `${SKOS}note`, object: null, literal: STATEMENT },
    passage: PASSAGE, span: STATEMENT,
  });
  assert.equal(Object.hasOwn(c.record.assertions[0], 'source'), false, 'a statement has no source field');
  assert.deepEqual(c.record.assertions[1], {
    iri: n.iri, type: 'everydayName',
    triple: { subject: C('synthetic-concept'), predicate: `${SKOS}altLabel`, object: null, literal: EVERYDAY },
    passage: null, span: null, source: SOURCE,
  });

  const old = [relation('old-a', 'broader', 'old-b'), definition('old-a'), scopeNote('old-a'), alias('old-as', 'old-a')];
  const cOld = canonicalize(publish(run, old));
  assert.deepEqual(cOld.record.assertions.map((a) => a.type), ['relation', 'definition', 'scopeNote', 'alias']);
  for (const a of cOld.record.assertions) assert.equal(Object.hasOwn(a, 'source'), false, 'old kinds canonicalize without a source');
  const byType = Object.fromEntries(cOld.record.assertions.map((a) => [a.type, a]));
  assert.equal(byType.relation.passage, PASSAGE);
  assert.equal(byType.definition.span, 'A synthetic definition.');
  assert.equal(byType.scopeNote.passage, PASSAGE);
  assert.equal(byType.alias.passage, null);
  assert.equal(byType.alias.span, null);
});

test('#2589 N2 statement requires passage + non-empty verbatim span + skos:note literal; source is refused', () => {
  const run = `${E}run/${uuid()}`;
  const bad = (a, re) => assert.throws(() => canonicalize(publish(run, [a])), re);
  bad(statement('s', STATEMENT, { passage: undefined }), /passage/);
  bad(statement('s', STATEMENT, { passage: null }), /passage/);
  bad(statement('s', STATEMENT, { passage: 'source/not-absolute' }), /passage/);
  bad(statement('s', STATEMENT, { span: undefined }), /span/);
  bad(statement('s', STATEMENT, { span: null }), /span/);
  bad(statement('s', STATEMENT, { span: '' }), /span/);
  bad(statement('s', STATEMENT, { span: '   ' }), /span/);
  bad(statement('s', STATEMENT, { span: 42 }), /span/);
  bad({ ...statement('s'), triple: { subject: C('s'), predicate: `${SKOS}note`, object: C('o') } }, /literal/);
  bad({ ...statement('s'), triple: { subject: C('s'), predicate: `${SKOS}definition`, literal: STATEMENT } }, /skos/);
  bad({ ...statement('s'), triple: { subject: C('s'), predicate: `${RS}note`, literal: STATEMENT } }, /skos/);
  bad(statement('s', STATEMENT, { source: SOURCE }), /source/);
  for (const old of [
    definition('d', 'A definition.'), relation('r', 'broader', 'r2'), alias('a', 'a2'), scopeNote('sn'),
  ]) bad({ ...old, source: SOURCE }, /source/);
});

test('#2589 N2b statement writer holds span to the exact sentence words; cross-passage lastPassage is explicit', () => {
  const run = `${E}run/${uuid()}`;
  const bad = (a, re) => assert.throws(() => canonicalize(publish(run, [a])), re);
  bad(statement('s', STATEMENT, { span: 'A synthetic statement about a concept extra.' }), /span.*same words/);
  bad(statement('s', STATEMENT, { span: 'A synthetic about a concept.' }), /span.*same words/);
  bad(statement('s', STATEMENT, { span: 'A synthetic concept about a statement.' }), /span.*same words/);
  bad(statement('s', 'The rapist met him.', { span: 'The therapist met him.' }), /span.*same words/);
  bad(statement('s', 'cat', { span: 'concatenate' }), /span.*same words/);
  bad(statement('s', STATEMENT, { span: 'Not the statement.' }), /span.*same words/);
  const raw = statement('s', 'A harness routes requests.', {
    span: 'A [harness](https://example.test/h) routes requests!',
  });
  const ok = canonicalize(publish(run, [raw]));
  assert.equal(ok.record.assertions[0].span, 'A [harness](https://example.test/h) routes requests!', 'raw source span preserved');
  assert.equal(Object.hasOwn(ok.record.assertions[0], 'lastPassage'), false, 'single-passage statement has no lastPassage');
  const cross = statement('s', STATEMENT, {
    passage: `${E}source/x/block/2`, lastPassage: `${E}source/x/block/4`,
    span: `A synthetic\nstatement about a\nconcept.`,
  });
  const c = canonicalize(publish(run, [cross]));
  assert.equal(c.record.assertions[0].passage, `${E}source/x/block/2`);
  assert.equal(c.record.assertions[0].lastPassage, `${E}source/x/block/4`);
  const sparql = compile(publish(run, [cross])).sparql;
  assert.ok(sparql.includes(`<${RS}lastPassage>`));
  assert.ok(sparql.includes(`<${E}source/x/block/2>`));
  assert.ok(sparql.includes(`<${E}source/x/block/4>`));
  bad(statement('s', STATEMENT, { lastPassage: PASSAGE }), /lastPassage/);
  bad(statement('s', STATEMENT, { passage: null, lastPassage: `${E}source/x/block/4` }), /lastPassage/);
  bad({ ...definition('d'), lastPassage: `${E}source/x/block/4` }, /lastPassage/);
  bad(everydayName('s', EVERYDAY, { lastPassage: `${E}source/x/block/4` }), /passage|no passage/);
});

test('#2589 N3 everydayName requires a source, forbids passage/span, and quotes skos:altLabel literal', () => {
  const run = `${E}run/${uuid()}`;
  const bad = (a, re) => assert.throws(() => canonicalize(publish(run, [a])), re);
  const noSource = everydayName('s'); delete noSource.source;
  bad(noSource, /source/);
  bad(everydayName('s', EVERYDAY, { source: null }), /source/);
  bad(everydayName('s', EVERYDAY, { source: 'relative/source' }), /source/);
  bad(everydayName('s', EVERYDAY, { source: 17 }), /source/);
  bad(everydayName('s', EVERYDAY, { passage: PASSAGE }), /passage|no passage/);
  bad(everydayName('s', EVERYDAY, { span: STATEMENT }), /span|no span/);
  bad(everydayName('s', EVERYDAY, { passage: PASSAGE, span: STATEMENT }), /passage|span/);
  bad({ ...everydayName('s'), triple: { subject: C('s'), predicate: `${SKOS}altLabel`, object: C('o') } }, /literal/);
  bad({ ...everydayName('s'), triple: { subject: C('s'), predicate: `${SKOS}note`, literal: EVERYDAY } }, /skos/);
  bad({ ...everydayName('s'), triple: { subject: C('s'), predicate: `${SKOS}exactMatch`, literal: EVERYDAY } }, /skos/);
  assert.doesNotThrow(() => canonicalize(publish(run, [everydayName('s', EVERYDAY, { passage: null, span: null })])),
    'null is the absent value, as it is for every optional field');
});

test('#2589 N4 withdrawal canonicalization maps each predicate to one shape; old predicates still work', () => {
  const run = `${E}run/${uuid()}`;
  const good = [
    ['statement', statement('s')], ['everydayName', everydayName('s')],
    ['definition', definition('s')], ['scopeNote', scopeNote('s')],
    ['relation', relation('s', 'broader', 't')], ['alias', alias('s', 't')],
  ];
  assert.doesNotThrow(() => canonicalize(withdraw(run, good.map(([, a]) => a))));
  const badTriple = (triple, re) => assert.throws(() => canonicalize(withdraw(run, [{ iri: `${E}assertion/${uuid()}`, triple }])), re);
  badTriple({ subject: C('s'), predicate: `${SKOS}note`, object: C('o') }, /not one the concept pass writes/);
  badTriple({ subject: C('s'), predicate: `${SKOS}altLabel`, object: C('o') }, /not one the concept pass writes/);
  badTriple({ subject: C('s'), predicate: `${SKOS}definition`, object: C('o') }, /not one the concept pass writes/);
  badTriple({ subject: C('s'), predicate: `${SKOS}broader`, literal: 'x' }, /not one the concept pass writes/);
  badTriple({ subject: C('s'), predicate: `${SKOS}note`, literal: 'x', object: C('o') }, /literal/);
});

test('#2589 N4b compiled publish/withdraw SPARQL carries the right properties for each new kind', () => {
  const run = `${E}run/${uuid()}`;
  const s = statement('compile-statement');
  const n = everydayName('compile-statement');
  const sOut = compile(publish(run, [s]));
  assert.ok(sOut.sparql.includes(`<${SKOS}note>`), 'statement quotes skos:note');
  assert.ok(sOut.sparql.includes(`<${RS}expressedIn>`), 'statement carries expressedIn');
  assert.ok(sOut.sparql.includes(`<${RS}anchorText>`), 'statement carries anchorText');
  assert.equal(sOut.sparql.includes(`<${PROV}wasDerivedFrom>`), false, 'statement never carries a source');
  const nOut = compile(publish(run, [n]));
  assert.ok(nOut.sparql.includes(`<${SKOS}altLabel>`), 'everydayName quotes skos:altLabel');
  assert.ok(nOut.sparql.includes(`<${PROV}wasDerivedFrom>`), 'everydayName carries prov:wasDerivedFrom');
  assert.ok(nOut.sparql.includes(`<${SOURCE}>`), 'everydayName carries the source IRI');
  assert.equal(nOut.sparql.includes(`<${RS}expressedIn>`), false, 'everydayName never emits expressedIn');
  assert.equal(nOut.sparql.includes(`<${RS}anchorText>`), false, 'everydayName never emits anchorText');
  const wOut = compile(withdraw(run, [s, n]));
  assert.ok(wOut.sparql.includes(`<${RS}withdrawnReifies>`), 'withdraw moves both new quoted triples');
  assert.ok(wOut.sparql.includes(`<${SKOS}note>`));
  assert.ok(wOut.sparql.includes(`<${SKOS}altLabel>`));
});

let exec, client, storeDir;
before(async () => {
  if (SKIP) return;
  storeDir = tmpStore('cx-2589-');
  exec = await startExecutor({ store: storeDir, datasetId: 'cx-2589', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'cx-2589', timeoutMs: 30000 });
});
after(async () => {
  await killExecutor(exec);
  if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true });
});
const q = async (sparql) => { const r = await client.query(sparql); assert.ok(r.ok, `query failed: ${r.reason}`); return r.rows; };
const ask = async (sparql) => { const r = await client.ask(sparql); assert.ok(r.ok, `ask failed: ${r.reason}`); return r.boolean; };
const RAW_NOTE = (s, text) => `SELECT ?x WHERE { ?x <${RDF}reifies> <<( <${C(s)}> <${SKOS}note> ${JSON.stringify(text)} )>> }`;
const RAW_ALT = (s, text) => `SELECT ?x WHERE { ?x <${RDF}reifies> <<( <${C(s)}> <${SKOS}altLabel> ${JSON.stringify(text)} )>> }`;

test('#2589 N5 real executor: publish writes both new kinds and leaves every old kind as it was', { skip: SKIP }, async () => {
  const run = `${E}run/${uuid()}`;
  const s = statement('synthetic-statement', STATEMENT);
  const n = everydayName('synthetic-statement', EVERYDAY);
  const d = definition('synthetic-definition');
  const sn = scopeNote('synthetic-scope');
  const r = relation('synthetic-relation', 'broader', 'synthetic-parent');
  const a = alias('synthetic-alias', 'synthetic-alias-canonical');
  const assertions = [s, n, d, sn, r, a];
  const res = await client.update(publish(run, assertions));
  assert.equal(res.outcome, 'APPLIED', JSON.stringify(res));

  assert.equal((await q(RAW_NOTE('synthetic-statement', STATEMENT))).length, 1);
  assert.equal((await q(RAW_ALT('synthetic-statement', EVERYDAY))).length, 1);
  assert.equal(await ask(`ASK { <${C('synthetic-statement')}> <${SKOS}note> ${JSON.stringify(STATEMENT)} }`), false, 'statement is quoted, not asserted');
  assert.equal(await ask(`ASK { <${C('synthetic-statement')}> <${SKOS}altLabel> ${JSON.stringify(EVERYDAY)} }`), false, 'everydayName is quoted, not asserted');

  for (const [a1, type, passage, span] of [[s, 'statement', PASSAGE, STATEMENT], [d, 'definition', PASSAGE, 'A synthetic definition.'], [sn, 'scopeNote', PASSAGE, 'A synthetic scope note.']]) {
    assert.equal(await ask(`ASK { <${a1.iri}> <${RDF}type> <${RS}Assertion> ; <${RS}status> "machine-consolidated" ; <${RS}assertionType> ${JSON.stringify(type)} ; <${RS}expressedIn> <${passage}> ; <${RS}anchorText> ${JSON.stringify(span)} ; <${RS}ofRun> <${run}> }`), true, type);
    assert.equal(await ask(`ASK { <${a1.iri}> <${PROV}wasDerivedFrom> ?src }`), false, `${type} carries no source`);
  }
  assert.equal(await ask(`ASK { <${n.iri}> <${RDF}type> <${RS}Assertion> ; <${RS}status> "machine-consolidated" ; <${RS}assertionType> "everydayName" ; <${PROV}wasDerivedFrom> <${SOURCE}> ; <${RS}ofRun> <${run}> }`), true);
  assert.equal(await ask(`ASK { <${n.iri}> <${RS}expressedIn> ?p }`), false, 'everydayName never has expressedIn');
  assert.equal(await ask(`ASK { <${n.iri}> <${RS}anchorText> ?t }`), false, 'everydayName never has anchorText');
  assert.equal(await ask(`ASK { <${r.iri}> <${RS}assertionType> "relation" ; <${RS}expressedIn> <${PASSAGE}> ; <${RS}anchorText> ${JSON.stringify(r.span)} }`), true);
  assert.equal(await ask(`ASK { <${a.iri}> <${RS}assertionType> "alias" ; <${RS}expressedIn> ?p }`), false, 'alias still has no passage');
  assert.equal(await ask(`ASK { <${a.iri}> <${RS}assertionType> "alias" ; <${RS}anchorText> ?t }`), false, 'alias still has no span');
  assert.equal(await ask(`ASK { <${run}/consolidation> <${RS}publishedCount> "6" }`), true);
});

test('#2589 N6 real executor: direct withdraw and restore round-trip both new kinds and keep source', { skip: SKIP }, async () => {
  const run = `${E}run/${uuid()}`;
  const s = statement('roundtrip-statement', 'Round-trip statement.');
  const n = everydayName('roundtrip-statement', 'round-trip name');
  assert.equal((await client.update(publish(run, [s, n]))).outcome, 'APPLIED');

  assert.equal((await client.update(withdraw(run, [s, n]))).outcome, 'APPLIED');
  assert.equal((await q(RAW_NOTE('roundtrip-statement', s.triple.literal))).length, 0);
  assert.equal((await q(RAW_ALT('roundtrip-statement', n.triple.literal))).length, 0);
  assert.equal(await ask(`ASK { <${s.iri}> <${RS}status> "withdrawn" ; <${RS}withdrawnReifies> <<( <${C('roundtrip-statement')}> <${SKOS}note> ${JSON.stringify(s.triple.literal)} )>> ; <${RS}expressedIn> <${PASSAGE}> ; <${RS}anchorText> ${JSON.stringify(s.span)} }`), true);
  assert.equal(await ask(`ASK { <${n.iri}> <${RS}status> "withdrawn" ; <${RS}withdrawnReifies> <<( <${C('roundtrip-statement')}> <${SKOS}altLabel> ${JSON.stringify(n.triple.literal)} )>> ; <${PROV}wasDerivedFrom> <${SOURCE}> }`), true);
  assert.equal(await ask(`ASK { <${n.iri}> <${RS}expressedIn> ?p }`), false);
  assert.equal(await ask(`ASK { <${n.iri}> <${RS}anchorText> ?t }`), false);

  assert.equal((await client.update(withdraw(run, [s, n], 'restore'))).outcome, 'APPLIED');
  assert.equal((await q(RAW_NOTE('roundtrip-statement', s.triple.literal))).length, 1);
  assert.equal((await q(RAW_ALT('roundtrip-statement', n.triple.literal))).length, 1);
  assert.equal(await ask(`ASK { <${s.iri}> <${RS}status> "machine-consolidated" ; <${RDF}reifies> <<( <${C('roundtrip-statement')}> <${SKOS}note> ${JSON.stringify(s.triple.literal)} )>> ; <${RS}withdrawnReifies> ?t }`), false);
  assert.equal(await ask(`ASK { <${n.iri}> <${RS}status> "machine-consolidated" ; <${RDF}reifies> <<( <${C('roundtrip-statement')}> <${SKOS}altLabel> ${JSON.stringify(n.triple.literal)} )>> ; <${PROV}wasDerivedFrom> <${SOURCE}> ; <${RS}withdrawnReifies> ?t }`), false);
  assert.equal(await ask(`ASK { <${n.iri}> <${RS}expressedIn> ?p }`), false);
  assert.equal(await ask(`ASK { <${n.iri}> <${RS}anchorText> ?t }`), false);
  assert.equal(await ask(`ASK { <${run}> <${RS}withdrawnAt> ?at }`), false);
});

test('#2589 N7 real executor: mixed run withdrawal/restore via rows has no predicate/type ambiguity', { skip: SKIP }, async () => {
  const { runAssertionsQuery, runAssertionsCountQuery, withdrawFromRows } = await import('../core/concept-publish.mjs');
  const count = async (side) => Number((await q(runAssertionsCountQuery(run, side)))[0].n.value);
  const run = `${E}run/${uuid()}`;
  const s = statement('mixed-statement', 'Mixed statement.');
  const n = everydayName('mixed-statement', 'mixed name');
  const assertions = [s, n, definition('mixed-definition', 'Mixed definition.'), scopeNote('mixed-scope', 'Mixed scope.'), relation('mixed-relation', 'broader', 'mixed-parent'), alias('mixed-alias', 'mixed-canonical')];
  assert.equal((await client.update(publish(run, assertions))).outcome, 'APPLIED');
  const rows = await q(runAssertionsQuery(run, 'reifies'));
  assert.equal(rows.length, 6);
  assert.equal(await count('reifies'), 6);
  assert.equal((await client.update(withdrawFromRows({ run, rows, actor: ACTOR, direction: 'withdraw', at: '2026-12-23T11:00:00.000Z', opId: op() }))).outcome, 'APPLIED');
  assert.equal((await q(RAW_NOTE('mixed-statement', s.triple.literal))).length, 0);
  assert.equal((await q(RAW_ALT('mixed-statement', n.triple.literal))).length, 0);
  assert.equal(await count('reifies'), 0);
  assert.equal(await count('withdrawnReifies'), 6);
  assert.equal(await ask(`ASK { <${n.iri}> <${RS}withdrawnReifies> <<( <${C('mixed-statement')}> <${SKOS}altLabel> ${JSON.stringify(n.triple.literal)} )>> ; <${PROV}wasDerivedFrom> <${SOURCE}> ; <${RS}status> "withdrawn" }`), true);
  assert.equal(await ask(`ASK { <${n.iri}> <${RS}expressedIn> ?p }`), false);
  assert.equal(await ask(`ASK { <${n.iri}> <${RS}anchorText> ?t }`), false);
  const back = await q(runAssertionsQuery(run, 'withdrawnReifies'));
  assert.equal(back.length, 6);
  assert.equal((await client.update(withdrawFromRows({ run, rows: back, actor: ACTOR, direction: 'restore', at: '2026-12-23T11:30:00.000Z', opId: op() }))).outcome, 'APPLIED');
  assert.equal((await q(RAW_NOTE('mixed-statement', s.triple.literal))).length, 1);
  assert.equal((await q(RAW_ALT('mixed-statement', n.triple.literal))).length, 1);
  assert.equal(await count('reifies'), 6);
  assert.equal(await count('withdrawnReifies'), 0);
  assert.equal(await ask(`ASK { <${s.iri}> <${RS}status> "machine-consolidated" ; <${RS}expressedIn> <${PASSAGE}> ; <${RS}anchorText> ${JSON.stringify(s.span)} }`), true);
  assert.equal(await ask(`ASK { <${n.iri}> <${RS}status> "machine-consolidated" ; <${PROV}wasDerivedFrom> <${SOURCE}> }`), true);
  assert.equal(await ask(`ASK { <${n.iri}> <${RS}withdrawnReifies> ?t }`), false);
});
