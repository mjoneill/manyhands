/**
 * #2418 — D7's baseline: plain BM25 over the board's cards, top-1 per claim, abstaining below a threshold, written as a
 * run file the scorer reads. The proposer has to beat THIS, so it has to be ordinary, deterministic BM25 and nothing more.
 *
 *   B1  the card sharing the claim's rare words ranks first; a common word everywhere does not decide it (IDF)
 *   B2  top-1 only, and a claim whose best score is under the threshold shows nothing (the abstention rule)
 *   B3  a longer card with the same matches scores lower (length normalisation, b)
 *   B4  ties break on the lower shortId, so the same inputs give the same run
 *   B5  the output is a run file: same source and claims as given, system "bm25", and it scores with scoreRun
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bm25Run, bm25Scores, bm25Candidates } from '../core/link-baseline.mjs';
import { mergeKeys, scoreRun } from '../core/link-scoring.mjs';

const SRC = 'https://scrumboard.local/source/aaaa';
const cards = [
  { shortId: 1, text: 'the extractor drops claims from the middle of long sources' },
  { shortId: 2, text: 'the deploy script prints a restart command for the serve tree' },
  { shortId: 3, text: 'the board renders cards and the board stores cards' },
];

test('#2418 B1 the card sharing the rare words ranks first; a word on every card does not decide it', () => {
  const s = bm25Scores('the deploy restart command', cards);
  assert.equal(s[0].shortId, 2, JSON.stringify(s));
  const common = bm25Scores('the', cards);
  assert.ok(common.every((x) => x.score <= s[0].score / 4), 'a word on every card carries almost no weight');
});

test('#2418 B2 top-1 per claim, and nothing shown under the threshold', () => {
  const claims = [{ claim: 'urn:ex:claim/1', text: 'long sources lose their middle claims in the extractor' }, { claim: 'urn:ex:claim/2', text: 'a sentence about weather' }];
  // the weather claim still scores 0.94 on card 2, through "a" ("prints a restart"): abstention is what keeps it silent
  const r = bm25Run({ source: SRC, claims, cards, minScore: 1 });
  assert.deepEqual(r.shown.map((x) => [x.claim, x.card]), [['urn:ex:claim/1', 1]]);
  const none = bm25Run({ source: SRC, claims, cards, minScore: 1e9 });
  assert.deepEqual(none.shown, []);
});

test('#2418 B3 a longer card with the same matches scores lower', () => {
  const s = bm25Scores('restart command', [{ shortId: 1, text: 'restart command' }, { shortId: 2, text: `restart command ${'filler words here '.repeat(20)}` }, { shortId: 3, text: 'unrelated' }]);
  const by = Object.fromEntries(s.map((x) => [x.shortId, x.score]));
  assert.ok(by[1] > by[2], JSON.stringify(by));
});

test('#2418 B4 a tie breaks on the lower shortId', () => {
  const twins = [{ shortId: 9, text: 'restart command' }, { shortId: 4, text: 'restart command' }, { shortId: 5, text: 'other text' }];
  const r = bm25Run({ source: SRC, claims: [{ claim: 'urn:ex:claim/1', text: 'restart command' }], cards: twins, minScore: 0 });
  assert.equal(r.shown[0].card, 4);
});

test('#2418 B5 the result is a run file the scorer reads', () => {
  const claims = [{ claim: 'urn:ex:claim/1', text: 'the deploy restart command' }, { claim: 'urn:ex:claim/2', text: 'nothing matches here at all' }];
  const r = bm25Run({ source: SRC, claims, cards, minScore: 0.5 });
  assert.equal(r.source, SRC); assert.equal(r.system, 'bm25'); assert.deepEqual(r.claims, ['urn:ex:claim/1', 'urn:ex:claim/2']);
  const key = { source: SRC, keyer: 'a', claims: { 'urn:ex:claim/1': [2], 'urn:ex:claim/2': [] } };
  const s = scoreRun(r, mergeKeys(key, key));
  assert.equal(s.precision.correct, 1); assert.equal(s.silence.silent, 1);
});

test('#2418 B6 D3 (review 12-20): the frozen candidate set is each claim\'s BM25 top-N, best first, ties on the lower shortId, and no card that shares no word', () => {
  const claims = [{ claim: 'urn:c/1', text: 'restart command serve tree' }, { claim: 'urn:c/2', text: 'zzz qqq' }];
  const set = bm25Candidates({ source: SRC, claims, cards, n: 2 });
  assert.equal(set.source, SRC); assert.equal(set.n, 2); assert.match(set.rule, /BM25/);
  assert.deepEqual(set.claims['urn:c/1'], bm25Scores(claims[0].text, cards).filter((x) => x.score > 0).slice(0, 2).map((x) => x.shortId));
  assert.equal(set.claims['urn:c/1'][0], 2);
  assert.deepEqual(set.claims['urn:c/2'], [], 'a claim sharing no word with any card gets no candidates, not the lowest shortIds');
  assert.deepEqual(Object.keys(set.claims), ['urn:c/1', 'urn:c/2']);
});
