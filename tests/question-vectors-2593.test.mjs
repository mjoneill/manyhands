/**
 * #2593 — question vectors: one embedder call for the same question asked at the same time, a bounded in-memory
 * cache for repeats, failures never kept, and a model change emptying it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQuestionVectors } from '../core/question-vectors.mjs';
import { askDoor, buildDoor, READ_FIRST, READ_FIRST_WORDS_ONLY } from '../core/graph-door.mjs';

const vecOf = (t) => [String(t).length, 1];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('Q1 concurrent asks of the same question share one embedder request', async () => {
  const calls = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const qv = createQuestionVectors({ embed: async (texts) => { calls.push(texts.slice()); await gate; return texts.map(vecOf); }, model: 'm1' });
  const a = qv.get('what is scrum');
  const b = qv.get('what is scrum');
  const c = qv.get('what is a sprint');   // a different question is its own request
  await sleep(10);
  assert.equal(calls.length, 2, 'one request for the repeated question, one for the other');
  release();
  const [va, vb, vc] = await Promise.all([a, b, c]);
  assert.deepEqual([...va], [13, 1]);
  assert.deepEqual([...vb], [13, 1]);
  assert.deepEqual([...vc], [16, 1]);
});

test('Q2 a repeated question after it is stored costs no embedder call', async () => {
  let calls = 0;
  const qv = createQuestionVectors({ embed: async (texts) => { calls++; return texts.map(vecOf); }, model: 'm1' });
  await qv.get('what is scrum');
  await qv.get('what is scrum');
  await qv.get('what is scrum');
  assert.equal(calls, 1);
  assert.equal(qv.size(), 1);
});

test('Q3 the store is bounded and the oldest (least recently used) leaves first', async () => {
  let calls = 0;
  const qv = createQuestionVectors({ embed: async (texts) => { calls++; return texts.map(vecOf); }, model: 'm1', max: 2 });
  await qv.get('one');
  await qv.get('two');
  await qv.get('one');   // one is used again: two is now the oldest
  await qv.get('three'); // evicts two
  assert.equal(qv.size(), 2);
  assert.equal(calls, 3);
  await qv.get('one');   // still stored
  assert.equal(calls, 3);
  await qv.get('two');   // evicted: a new call
  assert.equal(calls, 4);
});

test('Q4 a failed embedding is never kept; the next ask tries again', async () => {
  let calls = 0; let fail = true;
  const qv = createQuestionVectors({ embed: async (texts) => { calls++; if (fail) throw new Error('embedder answered 500'); return texts.map(vecOf); }, model: 'm1' });
  await assert.rejects(qv.get('what is scrum'), /embedder answered 500/);
  assert.equal(qv.size(), 0, 'nothing stored from the failure');
  fail = false;
  const v = await qv.get('what is scrum');
  assert.deepEqual([...v], [13, 1]);
  assert.equal(calls, 2, 'the second ask called the embedder again');
  await qv.get('what is scrum');
  assert.equal(calls, 2, 'and then it was kept');
});

test('Q5 a change of model empties the store', async () => {
  let model = 'm1'; let calls = 0;
  const qv = createQuestionVectors({ embed: async (texts) => { calls++; return texts.map(vecOf); }, model: () => model });
  await qv.get('what is scrum');
  await qv.get('what is scrum');
  assert.equal(calls, 1);
  model = 'm2';
  await qv.get('what is scrum');
  assert.equal(calls, 2, 'a new model embeds the question again');
  assert.equal(qv.size(), 1);
});

test('Q6 a caller that gives up does not cancel the shared request; the answer still fills the store', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const qv = createQuestionVectors({ embed: async (texts) => { calls++; await gate; return texts.map(vecOf); }, model: 'm1' });
  const early = qv.get('what is scrum', { timeoutMs: 20 });
  const patient = qv.get('what is scrum', { timeoutMs: 500 });
  await assert.rejects(early, /embedder timed out after 20 ms/);
  release();
  const v = await patient;
  assert.deepEqual([...v], [13, 1]);
  assert.equal(calls, 1);
  await qv.get('what is scrum');
  assert.equal(calls, 1, 'the stored vector answers the next ask');
});

// ── #2593 slice A — read_first says words-only when meaning was unavailable ────────────────────────────────────────────
const SK = 'http://www.w3.org/2004/02/skos/core#';
const GUIDE = 'https://scrumboard.local/source/guide';
let n = 0;
const claim = (s, p, o, x) => ({ a: `https://scrumboard.local/assertion/q-${++n}`, s: `https://scrumboard.local/concept/${s}`, p, o, src: GUIDE, x, st: 'machine-extracted' });
const rows = [claim('sprint-cancellation', `${SK}definition`, 'Only the Product Owner has the authority to cancel the Sprint.', 'Only the Product Owner has the authority to cancel the Sprint.')];
const door = () => buildDoor({ claims: rows, vectorOf: () => null, titles: new Map([[GUIDE, 'The Scrum Guide']]) });
const WHICH = 'the embedder did not answer within 5000 ms';

test('Q7 meaning unavailable: read_first opens by saying words only, in both answer lengths', () => {
  for (const short of [false, true]) {
    const r = askDoor(door(), { q: 'who can cancel a sprint', qv: null, meaningUnavailable: WHICH, short });
    assert.ok(r.read_first, `read_first present (short=${short})`);
    assert.equal(r.read_first, READ_FIRST_WORDS_ONLY);
    assert.match(r.read_first, /words only/i);
    assert.match(r.read_first, /ask the same question again/i);
    assert.match(r.read_first, /may be missing/i);
    assert.equal(Object.keys(r)[0], 'read_first', 'it is still the first key');
  }
});

test('Q8 meaning available: read_first is the usual text, in both answer lengths', () => {
  for (const short of [false, true]) {
    const r = askDoor(door(), { q: 'who can cancel a sprint', qv: null, short });
    assert.equal(r.read_first, READ_FIRST, `short=${short}`);
  }
});
