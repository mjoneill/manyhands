/**
 * #2657 — WHAT IS KEPT OF A LOOKUP, BEFORE IT REACHES THE STORE (core/lookup-results.mjs). Pure functions, no server.
 *
 *   B1  the text is scrubbed of secret shapes BEFORE it is cut and measured: a made-up key does not survive (a safety net,
 *       not a promise: the scrubber knows the shapes it knows);
 *   B2  a long text is cut at the cap on a character boundary, says it was cut, and `bytes` is what is stored;
 *   B3  the posts a result held are the post-id-shaped ids in its text, once each, ALL of them: a post named after the
 *       200th id (cards and decisions count too) used to keep its copy when it was taken out. The text's own cap bounds them;
 *   B4  keep days: a whole number from 0 to 3650 on the agent record, else the default 90; 0 keeps nothing;
 *   B5  results become one record each under the call's IRI, in hop order, capped at the compiler's limit;
 *       a seat with no keep (0) or an empty list gives none.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LOOKUP_TEXT_MAX_BYTES, DEFAULT_KEEP_DAYS, keepDaysOf, candidatePostIds, keptText, lookupResultsFor } from '../core/lookup-results.mjs';
import { MAX_LOOKUP_RESULTS } from '../core/graph-compiler.mjs';

// a made-up key, built from pieces when the test runs so no commit holds one whole
const fakeKey = () => ['sk', 'ant', 'x'.repeat(4) + 'Q7'.repeat(12)].join('-');
const scrub = (t) => t.replace(/\bsk-ant-[A-Za-z0-9_-]{16,}/g, 'sk-ant-[REDACTED]');
const U = (n) => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`;
const CALL = 'https://scrumboard.local/model-call/ada/rq-1';

test('B1 a secret shape is scrubbed before the text is kept', () => {
  const k = fakeKey();
  const t = keptText(`the token is ${k} ok`, scrub);
  assert.ok(!t.text.includes(k), 'the key does not survive');
  assert.match(t.text, /sk-ant-\[REDACTED\]/);
});

test('B2 a long text is cut at the cap on a character boundary, says so, and bytes is what is stored', () => {
  const t = keptText('é'.repeat(LOOKUP_TEXT_MAX_BYTES), (x) => x);
  assert.ok(Buffer.byteLength(t.text) <= LOOKUP_TEXT_MAX_BYTES + 200, 'within the cap and its note');
  assert.ok(!t.text.includes('\uFFFD'), 'no broken character');
  assert.match(t.text, /cut at \d+ of \d+ bytes/);
  assert.equal(t.bytes, Buffer.byteLength(t.text));
  assert.equal(t.cut, true);
  const short = keptText('short', (x) => x);
  assert.deepEqual(short, { text: 'short', bytes: 5, cut: false }, 'CONTROL: a short text is kept whole');
});

test('B3 the posts a result held are its post-id-shaped ids, once each, all of them', () => {
  assert.deepEqual(candidatePostIds(`{"id":"${U(1)}","x":"${U(2)}","again":"${U(1)}"} card 7`), [U(1), U(2)]);
  assert.deepEqual(candidatePostIds('no ids here'), []);
  const many = Array.from({ length: 400 }, (_, i) => U(i)).join(' ');
  assert.equal(candidatePostIds(many).length, 400);
  // the probe that found it: 220 other ids, then the real post's id and its words
  const late = `${Array.from({ length: 220 }, (_, i) => U(1000 + i)).join(' ')} ${U(9999)} the words`;
  assert.ok(candidatePostIds(late).includes(U(9999)), 'a post named after the 200th id is still linked');
});

test('B4 keep days', () => {
  assert.equal(DEFAULT_KEEP_DAYS, 90);
  assert.equal(keepDaysOf({}), 90);
  assert.equal(keepDaysOf({ 'scrum:keepDays': 7 }), 7);
  assert.equal(keepDaysOf({ 'scrum:keepDays': 0 }), 0);
  for (const bad of [-1, 3651, 2.5, '7', null]) assert.equal(keepDaysOf({ 'scrum:keepDays': bad }), 90, `${JSON.stringify(bad)} falls back to the default`);
});

test('B5 one record per result under the call, in hop order, capped; none when nothing is kept', () => {
  const list = [{ index: 1, hopId: 'b', text: `held ${U(5)}` }, { index: 0, hopId: 'a', text: 'first' }];
  const out = lookupResultsFor({ callIri: CALL, list, keepDays: 7, scrub });
  assert.deepEqual(out.map((r) => [r.iri, r.index, r.hopId]), [[`${CALL}/result/0`, '0', 'a'], [`${CALL}/result/1`, '1', 'b']]);
  assert.deepEqual(out[1].postIds, [U(5)]);
  assert.equal(out[0].bytes, '5');
  const big = Array.from({ length: MAX_LOOKUP_RESULTS + 5 }, (_, i) => ({ index: i, hopId: null, text: 'x' }));
  assert.equal(lookupResultsFor({ callIri: CALL, list: big, keepDays: 7, scrub }).length, MAX_LOOKUP_RESULTS);
  assert.deepEqual(lookupResultsFor({ callIri: CALL, list, keepDays: 0, scrub }), [], 'keep 0 keeps nothing');
  assert.deepEqual(lookupResultsFor({ callIri: CALL, list: null, keepDays: 7, scrub }), []);
  assert.deepEqual(lookupResultsFor({ callIri: CALL, list: [{ index: 'x', text: 1 }], keepDays: 7, scrub }), [], 'a malformed entry is dropped');
});
