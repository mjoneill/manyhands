/**
 * #2600 slice 3, first part — a document counts as having its questions only when its question load FINISHED.
 *
 * One question used to be enough to count a document as covered, so a load stopped between two writes would switch the
 * question list on with part of a document done. Now the last write of a load records how many questions the load wrote
 * and for which document (its report's scrum:questionTotal and scrum:questionSource). The door counts a document as
 * covered only when that record exists and equals the load's LIVE question claims, counted before any question is set
 * aside for a sentence that is not shown (one withdrawn sentence must not switch the list off for everyone).
 *
 *   F1  every document's load finished, with matching counts: the list is on
 *   F2  a load with no finished record (stopped between writes): off, and questionsOff names it
 *   F3  a finished record whose count does not match the live claims: off
 *   F4  a question whose sentence is not shown still counts toward its load: the list stays on
 *   F5  the writer puts the record on the LAST write only, and the compiler refuses it on a write that is not all questions
 *   F6  REAL EXECUTOR: a load stopped between its two writes keeps the list off; finishing it turns it on; withdrawing one
 *       question afterwards turns it off again
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { buildDoor, askDoor, ANSWERS_QUESTION, QUESTION_DIMS, doorClaimsQuery, doorClaimsOfRows, doorQuestionLoadsQuery, doorQuestionLoadsOfRows } from '../core/graph-door.mjs';
import { prepareQuestions, applyQuestions, readParents } from '../core/question-reading.mjs';
import { prepareConsolidation, applyConsolidation, sourceIriForText } from '../core/consolidation-reading.mjs';
import { canonicalize } from '../core/graph-compiler.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY} (a skip is not a pass)`;
const E = 'https://scrumboard.local/';
const SK = 'http://www.w3.org/2004/02/skos/core#';
const RS = 'https://scrumboard.local/ns#';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const ACTOR = `${E}person/ada`;
const AT = '2026-12-23T12:00:00.000Z';
const A = (n) => `${E}assertion/${n}`;
const SA = `${E}source/doc-a`; const SB = `${E}source/doc-b`;
const RA = `${E}run/qa`; const RB = `${E}run/qb`;
const qvec = () => { const v = new Float32Array(QUESTION_DIMS); v[0] = 1; return v; };
const st = (a, text, src) => ({ a, s: `${E}concept/c-${a.slice(-2)}`, p: `${SK}note`, o: text, src, x: text, st: 'machine-consolidated' });
const qc = (a, parent, q, der, run) => ({ a, s: parent, p: ANSWERS_QUESTION, o: q, der, run, st: 'machine-suggested' });
const SENTS = [st(A('a1'), 'Alpha sentence one is here.', SA), st(A('a2'), 'Alpha sentence two is here.', SA), st(A('b1'), 'Beta sentence one is here.', SB)];
const QS = [qc(A('qa1'), A('a1'), 'What is alpha one?', SA, RA), qc(A('qa2'), A('a2'), 'What is alpha two?', SA, RA), qc(A('qb1'), A('b1'), 'What is beta one?', SB, RB)];
const door = (claims, loads) => buildDoor({ claims, questionLoads: loads, questionVectorOf: () => qvec() });
const OFF = (d) => askDoor(d, { q: 'alpha', qv: (() => { const v = new Float32Array(QUESTION_DIMS + 8); v[0] = 1; return v; })() }).searched;

test('F1 every load finished with matching counts: on', () => {
  const d = door([...SENTS, ...QS], [{ run: RA, total: 2, src: SA }, { run: RB, total: 1, src: SB }]);
  assert.equal(d.questionsOn, true, d.questionsOff);
  assert.equal(OFF(d).byQuestions, true);
});

test('F2 a load with no finished record: off, and said', () => {
  const d = door([...SENTS, ...QS], [{ run: RA, total: 2, src: SA }]);
  assert.equal(d.questionsOn, false);
  assert.match(d.questionsOff, /1 of 2 documents has an unfinished question load/);
  assert.equal(OFF(d).byQuestions, false);
  assert.equal(door([...SENTS, ...QS], undefined).questionsOn, false, 'no records read at all: off');
});

test('F3 a finished record whose count does not match the live claims: off', () => {
  const d = door([...SENTS, ...QS], [{ run: RA, total: 3, src: SA }, { run: RB, total: 1, src: SB }]);
  assert.equal(d.questionsOn, false);
  assert.match(d.questionsOff, /unfinished question load/);
  const extra = door([...SENTS, ...QS, qc(A('qa9'), A('a1'), 'A late extra?', SA, `${E}run/qa-other`)], [{ run: RA, total: 2, src: SA }, { run: RB, total: 1, src: SB }]);
  assert.equal(extra.questionsOn, false, 'a second, unfinished load for the same document also holds it off');
});

test('F4 a question whose sentence is not shown still counts toward its load', () => {
  const withoutA2 = SENTS.filter((s) => s.a !== A('a2'));
  const d = door([...withoutA2, ...QS], [{ run: RA, total: 2, src: SA }, { run: RB, total: 1, src: SB }]);
  assert.equal(d.questionsOn, true, d.questionsOff);
  assert.equal(d.questions.has(A('a2')), false, 'still not held');
});

test('F5 the record rides the last write only; the compiler refuses it on a write that is not all questions', () => {
  const parents = new Map([[A('a1'), { type: 'statement', predicate: `${SK}note`, sentence: 'Alpha sentence one is here.', source: SA }],
    [A('a2'), { type: 'statement', predicate: `${SK}note`, sentence: 'Alpha sentence two is here.', source: SA }]]);
  const p = prepareQuestions({ input: { source: SA, questions: [{ parent: A('a1'), ask: ['What is alpha one?'] }, { parent: A('a2'), ask: ['What is alpha two?'] }] },
    parents, run: RA, actor: ACTOR, at: AT, chunk: 1 });
  assert.equal(p.intentions.length, 2);
  assert.equal(p.intentions[0].report.questionTotal, undefined, 'not on the first write');
  assert.deepEqual([p.intentions[1].report.questionTotal, p.intentions[1].report.questionSource], [2, SA], 'on the last');
  for (const i of p.intentions) canonicalize(i);
  const mixed = { ...p.intentions[1], assertions: [{ iri: A('d1'), type: 'everydayName', triple: { subject: `${E}concept/x`, predicate: `${SK}altLabel`, object: null, literal: 'x' }, source: SA }],
    report: { ...p.intentions[1].report, published: 1 } };
  assert.throws(() => canonicalize(mixed), /only a write of questions/);
});

// ── REAL EXECUTOR ───────────────────────────────────────────────────────────
let exec, client, storeDir;
before(async () => {
  if (SKIP) return;
  storeDir = tmpStore('cx-2600-s3-');
  exec = await startExecutor({ store: storeDir, datasetId: 'cx-2600-s3', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'cx-2600-s3', timeoutMs: 30000 });
});
after(async () => { if (SKIP) return; await killExecutor(exec); if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true }); });
const q = async (sparql) => { const r = await client.query(sparql); assert.equal(r.ok, true, r.reason); return r.rows; };
const doorNow = async () => buildDoor({ claims: doorClaimsOfRows(await q(doorClaimsQuery())), questionLoads: doorQuestionLoadsOfRows(await q(doorQuestionLoadsQuery())), questionVectorOf: () => qvec() });

test('F6 real executor: stopped between writes keeps it off; finishing turns it on; one question withdrawn turns it off', { skip: SKIP }, async () => {
  const lines = ['Gamma one is a sentence here.', 'Gamma two is a sentence here.'];
  const source = lines.join('\n');
  const sentRun = `${E}run/${crypto.randomUUID()}`;
  const sp = prepareConsolidation({ reading: { concepts: [{ name: `gamma-${crypto.randomUUID().slice(0, 6)}`, says: lines }] }, source, run: sentRun, actor: ACTOR, at: AT });
  assert.equal((await applyConsolidation({ client, prepared: sp, at: AT })).ok, true);
  const sents = sp.assertions.filter((a) => a.type === 'statement');
  const parents = await readParents({ client, parents: sents.map((s) => s.iri) });
  const qRun = `${E}run/${crypto.randomUUID()}`;
  const p = prepareQuestions({ input: { source: sourceIriForText(source), questions: sents.map((s, i) => ({ parent: s.iri, ask: [`Question ${i} about gamma?`] })) },
    parents, run: qRun, actor: ACTOR, at: AT, chunk: 1 });
  // stopped between writes: the second write never lands, and neither does the rollback
  let n = 0;
  const stopped = { ...client, async update(i, o) { if (i.kind === 'consolidation.publish' && ++n === 2) throw new Error('injected: the loader died'); if (i.kind === 'consolidation.withdraw') throw new Error('injected: and so did its rollback'); return client.update(i, o); } };
  await applyQuestions({ client: stopped, prepared: p, at: AT, chunk: 1 }).catch(() => {});
  assert.equal((await q(`SELECT ?a WHERE { ?a <${RS}ofRun> <${qRun}> ; <${RDF}reifies> ?t }`)).length, 1, 'half the load is live');
  let d = await doorNow();
  assert.equal(d.questionsOn, false);
  assert.match(d.questionsOff, /unfinished question load/);

  assert.equal((await applyQuestions({ client, prepared: p, at: AT, chunk: 1 })).ok, true, 'finish it');
  d = await doorNow();
  assert.equal(d.questionsOn, true, d.questionsOff);

  const one = p.assertions[0];
  const w = await client.update({ kind: 'consolidation.withdraw', opId: `urn:ex:op/f6-${crypto.randomUUID()}`, actor: ACTOR, run: qRun, direction: 'withdraw', assertions: [{ iri: one.iri, triple: one.triple }], at: AT });
  assert.equal(w.outcome, 'APPLIED', JSON.stringify(w));
  d = await doorNow();
  assert.equal(d.questionsOn, false, 'one question withdrawn from a finished load: the count no longer matches');
});
