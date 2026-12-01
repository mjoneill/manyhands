/**
 * #2166 — THE HOURLY STALE-CLAIM ASK IGNORED A CLAIM'S DECLARED WAIT.
 *
 * Measured 2026-12-01: a seat held a card with waitingOn/waitingUntil 05:00Z
 * (#2160's claim_wait). The fanout activity watch honoured it and stayed quiet
 * on six ticks; the stale-claim ask fired on the same hold at 05:12Z, "what
 * happened? … nothing for 1 h". Two watches, one seat, one hold; only one read
 * the wait.
 *
 * Rows:
 *   W1  a live declared wait: no row, though the holder has been silent > N h
 *   W2  the wait has passed: the row carries it, and the ask names it
 *   C1  control: no wait → the row and the ask are exactly as before
 *   C2  control: a waitingUntil with no waitingOn still suppresses while live,
 *       and after it lapses the ask does not invent a "wait for undefined"
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { staleClaims } from '../core/stale-claims.mjs';
import { renderAsk, unasked, episodeKey } from '../core/stale-claim-ask.mjs';

const NOW = '2026-12-01T05:12:00.000Z';
const card = (extra = {}) => ({
  id: 'c-1', shortId: 1, title: 'a held card', claimedBy: 'alpha',
  claimedAt: '2026-12-01T01:00:00.000Z', ...extra,
});
const run = (c, now = NOW) => staleClaims({ cards: [c], conversations: [], events: () => [], now });

test('W1: a live declared wait suppresses the ask', () => {
  const rows = run(card({ waitingOn: 'CI on the PR', waitingUntil: '2026-12-01T06:00:00.000Z' }));
  assert.deepEqual(rows, []);
});

test('W2: after the wait passes, the ask fires and names the wait', () => {
  const rows = run(card({ waitingOn: 'CI on the PR', waitingUntil: '2026-12-01T05:00:00.000Z' }));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].waitingOn, 'CI on the PR');
  assert.equal(rows[0].waitingUntil, '2026-12-01T05:00:00.000Z');
  assert.match(renderAsk(rows[0]), /It declared a wait for "CI on the PR" until 2026-12-01T05:00:00\.000Z, which has passed\. /);
});

test('C1: control — no wait, the row and the ask are as before', () => {
  const rows = run(card());
  assert.equal(rows.length, 1);
  assert.equal('waitingOn' in rows[0], false);
  assert.equal('waitingUntil' in rows[0], false);
  assert.doesNotMatch(renderAsk(rows[0]), /declared a wait/);
  assert.match(renderAsk(rows[0]), /^🕰 #1 «a held card» — alpha, what happened\?/);
});

test('C2: a bare waitingUntil suppresses while live, and never renders "undefined"', () => {
  assert.deepEqual(run(card({ waitingUntil: '2026-12-01T06:00:00.000Z' })), []);
  const rows = run(card({ waitingUntil: '2026-12-01T05:00:00.000Z' }));
  assert.equal(rows.length, 1);
  assert.doesNotMatch(renderAsk(rows[0]), /undefined|declared a wait/);
});

test('W3: a wait declared after the ask and lapsed between ticks re-asks', () => {
  const [first] = run(card());                                   // tick 1: asked
  const asked = { [episodeKey(first)]: NOW };
  const later = '2026-12-01T06:12:00.000Z';                      // tick 2: the 05:30 wait has passed
  const rows = run(card({ waitingOn: 'CI on the PR', waitingUntil: '2026-12-01T05:30:00.000Z' }), later);
  const { fresh } = unasked(rows, asked);
  assert.equal(fresh.length, 1);
  assert.match(renderAsk(fresh[0]), /declared a wait for "CI on the PR" until 2026-12-01T05:30:00\.000Z/);
});

test('C3: control — no wait declared, the next tick is the same episode and stays quiet', () => {
  const [first] = run(card());
  const asked = { [episodeKey(first)]: NOW };
  const { fresh } = unasked(run(card(), '2026-12-01T06:12:00.000Z'), asked);
  assert.equal(fresh.length, 0);
});

test('C4: a pre-#2166 stored key still matches a no-wait row (no repeat on deploy)', () => {
  const [row] = run(card());
  const preDeployKey = `${row.id}|${row.claimedAt}|${row.lastHolderWriteAt}|${row.quietUntil || ''}`;   // the old formula, verbatim
  assert.equal(episodeKey(row), preDeployKey);
  assert.equal(unasked([row], { [preDeployKey]: NOW }).fresh.length, 0);
});
