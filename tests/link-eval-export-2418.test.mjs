/**
 * #2418 — turn a stored reading (GET /api/readings/:runId) into what the scorer reads, without breaking the blind.
 *
 *   E1  the proposer's run file: full claim IRIs, every machine proposal shown (any status: a later decision does not
 *       change what was shown), and a person's attached link (no score) is NOT the proposer's output
 *   E2  the key template lists every claim with [] and its gist and quote for the keyer, and carries NO proposal at all
 *   E3  the claims file feeds BM25: one entry per claim, text = gist + quote
 *   E4  a card without a shortId is refused, never written as null
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readingToEvalInputs, freezeCandidates } from '../core/link-eval-export.mjs';
import { mergeKeys, scoreRun } from '../core/link-scoring.mjs';

const SRC = 'https://scrumboard.local/source/bbbb';
const A = 'https://scrumboard.local/assertion/';
const reading = {
  run: { id: 'run-00000000-0000-4000-8000-000000000001', outcome: 'succeeded' },
  source: { iri: SRC, title: 'A source', url: 'https://example.test/a' },
  claims: [
    { id: 'c1', gist: 'deploys restart the wrong tree', quote: 'the serve tree defaults to the clone', links: [
      { id: 'l1', status: 'proposed', score: 0.61, card: { shortId: 2286, title: 't' } },
      { id: 'l2', status: 'dismissed', score: 0.52, card: { shortId: 1851, title: 't' } },
      { id: 'l3', status: 'confirmed', score: null, card: { shortId: 77, title: 't' } } ] },
    { id: 'c2', gist: 'nothing here', quote: 'plain words', links: [] },
  ],
};

test('#2418 E1 the run file: claim IRIs, every machine proposal of any status, no human-attached link', () => {
  const { run } = readingToEvalInputs(reading);
  assert.equal(run.source, SRC); assert.equal(run.system, 'proposer'); assert.equal(run.reading, reading.run.id);
  assert.deepEqual(run.claims, [`${A}c1`, `${A}c2`]);
  assert.deepEqual(run.shown, [{ claim: `${A}c1`, card: 2286, score: 0.61 }, { claim: `${A}c1`, card: 1851, score: 0.52 }]);
});

test('#2418 E2 the key template carries every claim, its text, and no proposal', () => {
  const { keyTemplate } = readingToEvalInputs(reading);
  assert.equal(keyTemplate.source, SRC); assert.equal(keyTemplate.keyer, '');
  assert.deepEqual(keyTemplate.claims, { [`${A}c1`]: [], [`${A}c2`]: [] });
  assert.deepEqual(keyTemplate.read[`${A}c1`], { gist: 'deploys restart the wrong tree', quote: 'the serve tree defaults to the clone' });
  const text = JSON.stringify(keyTemplate);
  for (const leak of ['2286', '1851', '0.61', 'score', 'links', 'proposed']) assert.ok(!text.includes(leak), `the template leaks "${leak}"`);
  // and it is a valid key once filled: the scorer takes it
  const filled = { ...keyTemplate, keyer: 'k', claims: { [`${A}c1`]: [2286], [`${A}c2`]: [] } };
  const s = scoreRun(readingToEvalInputs(reading).run, mergeKeys(filled, filled, { pool: [{ claim: `${A}c1`, card: 1851, verdict: 'no-link' }] }));
  assert.equal(s.precision.correct, 1); assert.equal(s.precision.shown, 2);
});

test('#2418 E3 the claims file for BM25: one entry per claim, text = gist + quote', () => {
  const { claims } = readingToEvalInputs(reading);
  assert.deepEqual(claims, { source: SRC, claims: [{ claim: `${A}c1`, text: 'deploys restart the wrong tree\nthe serve tree defaults to the clone' }, { claim: `${A}c2`, text: 'nothing here\nplain words' }] });
});

test('#2418 E4 a link whose card has no shortId is refused', () => {
  const bad = { ...reading, claims: [{ id: 'c1', gist: 'g', quote: 'q', links: [{ id: 'l', status: 'proposed', score: 0.5, card: { shortId: null } }] }] };
  assert.throws(() => readingToEvalInputs(bad), /shortId/);
});

test('#2418 E5 D3 (review 12-20): freezing the candidates puts their sha256 in the key template and NOT one candidate card', () => {
  const { keyTemplate } = readingToEvalInputs(reading);
  const candidates = { source: SRC, n: 10, rule: 'BM25 top-10', claims: { [`${A}c1`]: [4401, 4402], [`${A}c2`]: [4403] } };
  const { template, bytes, sha256 } = freezeCandidates(keyTemplate, candidates);
  assert.equal(sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(JSON.parse(bytes), candidates);
  assert.equal(template.candidatesSha256, sha256);
  const text = JSON.stringify(template);
  for (const leak of ['4401', '4402', '4403', 'BM25']) assert.ok(!text.includes(leak), `the template leaks "${leak}"`);
  assert.throws(() => freezeCandidates(keyTemplate, { ...candidates, source: 'https://scrumboard.local/source/zzzz' }), /source/);
});
