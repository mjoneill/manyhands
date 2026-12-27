/**
 * #2169 — during a model outage a guest seat posted one failure notice per failed delivery attempt.
 *
 * 2026-12-14: a seat whose provider answered every call with a 402 (out of credits) posted the same
 * "a room post reached me but my model call failed" line about every 80 s for hours, because
 * `postFailureLine` ran on every failed wake and a 402 that fails in 0 s still had DELIVERY_MAX_ATTEMPTS
 * (3) tries per room post. The notice is right to exist (#1420, #1450); repeated, it buries the room.
 *
 * Done when (the card's own words): the notice posts ONCE per failure episode, keyed by (provider, code)
 * in the seat's guest-state file, again when the code changes, and once on recovery; a fail-fast refusal
 * is not retried three times. Control: a transient failure still uses the retry budget.
 *
 * #2744 changed the 402 itself: no credit left is now a HOLD (the message waits; see plan-hold-2688 and credit-hold-2744).
 * These rows are about the failure episode and fail-fast, so they use a refused key (401), which is still fail-fast.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { guestOnce, deliveryOutcome } from '../core/guest-loop.mjs';
import { ModelRefusedError } from '../core/model-adapter.mjs';
import { isOpenDelivery } from '../core/delivery.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fe2169-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;
const agent = { seatKey: 'gizmo', name: 'Gizmo', systemPrompt: 'answer', model: { model: 'm', protocol: 'openai-completions', baseUrl: 'http://provider.test' } };
const wake = () => ({ kind: 'channel', id: `w${++n}`, author: 'bo', body: 'hello room', createdAt: '2026-12-14T12:00:00Z', deliveries: [`d${n}`] });
const refused = (status) => async () => { throw new ModelRefusedError(status, 'client error', { error: { message: 'needs more credits' } }); };
const timeout = async () => { const e = new Error('fetch failed'); e.code = 'ETIMEDOUT'; throw e; };
const ok = async () => ({ text: 'hi there', stopReason: 'stop', usage: null });

async function run({ callModel, failureEpisode = null }) {
  const posts = []; const episodes = [];
  const r = await guestOnce({
    agent, wake: wake(), callModel, failureEpisode,
    onFailureEpisode: async (ep) => { episodes.push(ep); },
    post: async (p) => { posts.push(p); return { id: `p${posts.length}` }; },
    ledgerFile: path.join(dir, `ledger-${n}.jsonl`),
  });
  return { r, posts, episodes };
}

test('#2169 F1 the first failure of an episode posts its notice and records the episode', async () => {
  const { r, posts, episodes } = await run({ callModel: refused(401) });
  assert.equal(r.reason, 'model-failed');
  assert.equal(posts.length, 1, 'one notice for the first failure');
  assert.match(posts[0].body, /model call failed/);
  assert.match(posts[0].body, /won't repeat this notice/, 'the first notice says the silence that follows is deliberate');
  assert.equal(episodes.length, 1);
  assert.deepEqual({ provider: episodes[0].provider, code: episodes[0].code, withheld: episodes[0].withheld }, { provider: 'http://provider.test', code: '401', withheld: 0 });
});

test('#2169 F2 the same failure again in the same episode posts NOTHING and counts what it withheld', async () => {
  const first = await run({ callModel: refused(401) });
  const again = await run({ callModel: refused(401), failureEpisode: first.episodes[0] });
  assert.equal(again.r.reason, 'model-failed');
  assert.equal(again.posts.length, 0, 'a repeat of the same (provider, code) is not posted');
  assert.equal(again.episodes[0].withheld, 1);
  assert.equal(again.episodes[0].since, first.episodes[0].since, 'the episode keeps its start');
});

test('#2169 F3 a NEW code mid-outage posts once (control: the dedupe is keyed, not a mute)', async () => {
  const first = await run({ callModel: refused(403) });
  const other = await run({ callModel: refused(401), failureEpisode: first.episodes[0] });
  assert.equal(other.posts.length, 1, 'a different code is a new episode');
  assert.equal(other.episodes[0].code, '401');
});

test('#2169 F4 the first success after an episode posts ONE recovery line and clears the episode', async () => {
  const first = await run({ callModel: refused(401) });
  const healed = await run({ callModel: ok, failureEpisode: { ...first.episodes[0], withheld: 7 } });
  const recovery = healed.posts.filter((p) => /work again/.test(p.body));
  assert.equal(recovery.length, 1, 'one recovery line');
  assert.match(recovery[0].body, /401/);
  assert.match(recovery[0].body, /7 repeat/);
  assert.doesNotMatch(recovery[0].body, /@/, 'the line wakes nobody');
  assert.deepEqual(healed.episodes, [null], 'the episode is cleared');
  // control: a success with no episode posts no recovery line
  const plain = await run({ callModel: ok });
  assert.equal(plain.posts.filter((p) => /work again/.test(p.body)).length, 0);
  assert.deepEqual(plain.episodes, []);
});

test('#2169 F5 a fail-fast refusal ends its delivery on the first attempt; a transient failure keeps the retry budget', async () => {
  const fast = await run({ callModel: refused(401) });
  const slow = await run({ callModel: timeout });
  assert.equal(fast.r.failFast, true, 'a refused key is a refusal the provider will repeat');
  assert.equal(slow.r.failFast, false, 'a timeout may pass on the next try');
  const fastOutcome = deliveryOutcome(fast.r, ['d']);
  const slowOutcome = deliveryOutcome(slow.r, ['d']);
  assert.deepEqual({ state: fastOutcome.state, reason: fastOutcome.reason }, { state: 'failed', reason: 'fail-fast' });
  assert.equal(slowOutcome.reason, undefined);
  const wire = (reason) => ({ state: 'failed', events: [{ state: 'offered' }, { state: 'claimed' }, { state: 'failed', ...(reason ? { reason } : {}) }] });
  assert.equal(isOpenDelivery(wire('fail-fast')), false, 'a fail-fast failure is not claimable again');
  assert.equal(isOpenDelivery(wire(undefined)), true, 'CONTROL: an ordinary failure with tries left still is');
});
