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

// ── #2593 review — shared request lifetime, independent caller timeouts, model-change and clear guards ───────────────
/** An injected embedder that really honors the timeout it is supplied (and can be made to fail). */
function honoringEmbed({ delay = 0, fail = false } = {}) {
  const calls = [];
  const st = { fail };
  const embed = (texts, { timeoutMs } = {}) => {
    calls.push({ texts: texts.slice(), timeoutMs });
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let work = null;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (work) clearTimeout(work);
        fn(value);
      };
      if (Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => finish(reject, new Error(`injected embedder timed out after ${timeoutMs} ms`)), Math.max(1, timeoutMs));
      }
      work = setTimeout(() => {
        if (st.fail) finish(reject, new Error('embedder answered 500'));
        else finish(resolve, texts.map(vecOf));
      }, delay);
    });
  };
  return { embed, calls, st };
}
function deferredEmbed() {
  const calls = [];
  const embed = (texts, { timeoutMs } = {}) => new Promise((resolve, reject) => {
    calls.push({ texts: texts.slice(), timeoutMs, resolve, reject });
  });
  return { embed, calls };
}

test('Q9 the shared request does not inherit the first short timeout; a slower caller succeeds', async () => {
  const { embed, calls } = honoringEmbed({ delay: 120 });
  const qv = createQuestionVectors({ embed, model: 'm1' });
  const early = qv.get('what is scrum', { timeoutMs: 25 });
  const patient = qv.get('what is scrum', { timeoutMs: 1000 });
  await assert.rejects(early, /embedder timed out after 25 ms/);
  const v = await patient;
  assert.deepEqual([...v], [13, 1]);
  assert.equal(calls.length, 1, 'one shared embedder request');
  assert.ok(Number.isFinite(calls[0].timeoutMs), 'the shared request has a finite bounded lifetime');
  assert.ok(calls[0].timeoutMs >= 1000, `shared lifetime outlives the short caller: ${calls[0].timeoutMs}`);
  assert.equal(qv.size(), 1);
});

test('Q10 opposite order: a patient caller starts the request and a later short caller times out without failing it', async () => {
  const { embed, calls } = honoringEmbed({ delay: 120 });
  const qv = createQuestionVectors({ embed, model: 'm1' });
  const patient = qv.get('what is scrum', { timeoutMs: 1000 });
  const early = qv.get('what is scrum', { timeoutMs: 25 });
  await assert.rejects(early, /embedder timed out after 25 ms/);
  const v = await patient;
  assert.deepEqual([...v], [13, 1]);
  assert.equal(calls.length, 1);
  assert.ok(Number.isFinite(calls[0].timeoutMs) && calls[0].timeoutMs >= 1000);
  assert.equal(qv.size(), 1);
});

test('Q11 a shared request that fails after one caller timed out is cleaned up; the next ask retries', async () => {
  const { embed, calls, st } = honoringEmbed({ delay: 80, fail: true });
  const qv = createQuestionVectors({ embed, model: 'm1' });
  const early = qv.get('what is scrum', { timeoutMs: 20 });
  const patient = qv.get('what is scrum', { timeoutMs: 1000 });
  await assert.rejects(early, /embedder timed out after 20 ms/);
  await assert.rejects(patient, /embedder answered 500/);
  assert.equal(calls.length, 1);
  assert.equal(qv.size(), 0, 'a failed embedding is never kept');
  st.fail = false;
  const v = await qv.get('what is scrum', { timeoutMs: 1000 });
  assert.deepEqual([...v], [13, 1]);
  assert.equal(calls.length, 2, 'the failed request was cleaned up and the next ask called again');
  assert.equal(qv.size(), 1);
});

test('Q12 an abandoned request (every caller timed out) is detached and its late vector is not stored', async () => {
  const calls = [];
  let releaseOld;
  const embed = (texts) => {
    calls.push(texts.slice());
    if (calls.length === 1) return new Promise((resolve) => { releaseOld = () => resolve(texts.map(vecOf)); });
    return Promise.resolve(texts.map(vecOf));
  };
  const qv = createQuestionVectors({ embed, model: 'm1' });
  await assert.rejects(qv.get('what is scrum', { timeoutMs: 20 }), /embedder timed out after 20 ms/);
  assert.equal(calls.length, 1);
  releaseOld();
  await sleep(0);
  assert.equal(qv.size(), 0, 'the late vector of an abandoned request is not kept');
  const v = await qv.get('what is scrum', { timeoutMs: 1000 });
  assert.deepEqual([...v], [13, 1]);
  assert.equal(calls.length, 2);
  assert.equal(qv.size(), 1);
});

test('Q13 an old model in-flight vector is not stored after a model change, even when the new request finishes first', async () => {
  let model = 'm1';
  const { embed, calls } = deferredEmbed();
  const qv = createQuestionVectors({ embed, model: () => model });
  const oldP = qv.get('what is scrum', { timeoutMs: 1000 });
  await sleep(0);
  assert.equal(calls.length, 1);
  model = 'm2';
  const newP = qv.get('what is scrum', { timeoutMs: 1000 });
  await sleep(0);
  assert.equal(calls.length, 2, 'a changed model starts a fresh request');
  calls[1].resolve([[2, 0]]);   // the new model answers first
  assert.deepEqual([...(await newP)], [2, 0]);
  assert.equal(qv.size(), 1);
  calls[0].resolve([[1, 0]]);   // the old model answers later (out of order)
  assert.deepEqual([...(await oldP)], [1, 0]);
  await sleep(0);
  assert.equal(qv.size(), 1);
  const again = await qv.get('what is scrum', { timeoutMs: 1000 });
  assert.deepEqual([...again], [2, 0], 'the store still holds the new model vector');
  assert.equal(calls.length, 2, 'the stored new model vector answers without another embedder call');
});

test('Q14 an old model vector is not stored while the new model request is still pending', async () => {
  let model = 'm1';
  const { embed, calls } = deferredEmbed();
  const qv = createQuestionVectors({ embed, model: () => model });
  const oldP = qv.get('what is scrum', { timeoutMs: 1000 });
  await sleep(0);
  model = 'm2';
  const newP = qv.get('what is scrum', { timeoutMs: 1000 });
  await sleep(0);
  assert.equal(calls.length, 2);
  calls[0].resolve([[1, 0]]);   // old model finishes first
  await oldP;
  await sleep(0);
  assert.equal(qv.size(), 0, 'the old model vector was not stored under the new model');
  calls[1].resolve([[2, 0]]);
  assert.deepEqual([...(await newP)], [2, 0]);
  const again = await qv.get('what is scrum', { timeoutMs: 1000 });
  assert.deepEqual([...again], [2, 0]);
  assert.equal(calls.length, 2);
});

test('Q15 explicit clear empties the cache and invalidates an in-flight request', async () => {
  let calls = 0;
  let releaseFirst;
  const embed = (texts) => {
    calls++;
    if (calls === 1) return new Promise((resolve) => { releaseFirst = () => resolve(texts.map(() => [1, 0])); });
    return Promise.resolve(texts.map(() => [2, 0]));
  };
  const qv = createQuestionVectors({ embed, model: 'm1' });
  const pending = qv.get('what is scrum', { timeoutMs: 1000 });
  await sleep(0);
  assert.equal(calls, 1);
  qv.clear();
  releaseFirst();
  assert.deepEqual([...(await pending)], [1, 0]);
  await sleep(0);
  assert.equal(qv.size(), 0, 'a result in flight at clear time is not stored');
  const fresh = await qv.get('what is scrum', { timeoutMs: 1000 });
  assert.deepEqual([...fresh], [2, 0]);
  assert.equal(calls, 2);
  assert.equal(qv.size(), 1);
  qv.clear();
  assert.equal(qv.size(), 0, 'clear empties stored vectors');
  const again = await qv.get('what is scrum', { timeoutMs: 1000 });
  assert.deepEqual([...again], [2, 0]);
  assert.equal(calls, 3, 'after clear the question is embedded again');
});

test('Q16 a caller timing out on a request that never settles does not leak the in-flight slot', async () => {
  let calls = 0;
  const embed = (texts) => {
    calls++;
    if (calls === 1) return new Promise(() => {});   // first request never settles
    return Promise.resolve(texts.map(vecOf));
  };
  const qv = createQuestionVectors({ embed, model: 'm1' });
  await assert.rejects(qv.get('what is scrum', { timeoutMs: 20 }), /embedder timed out after 20 ms/);
  const v = await qv.get('what is scrum', { timeoutMs: 1000 });
  assert.deepEqual([...v], [13, 1]);
  assert.equal(calls, 2, 'the abandoned request did not hold the slot; the next ask started a fresh request');
  assert.equal(qv.size(), 1);
});
