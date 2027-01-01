/**
 * #2769 — AN UNREADABLE BUDGET IS QUIET IN THE ROOM. When the spending read fails, guestOnce must not post a HALTED line;
 * it reports the halt to the runner (onError), leaves the wake owed, and the runner's own budget-stop state says it in
 * the room once, on the second miss, naming the board as the reason.
 *
 *   U1 A 503 spending read inside guestOnce posts nothing, calls onError once with the #2769 line, and leaves the wake owed.
 *   U2 budgetStopStep stays quiet on the first unreadable miss and posts one line on the second, naming the board.
 *   U3 A used-up limit (budget-breached) still posts once as before.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOnce, shouldMarkAnswered } from '../core/guest-loop.mjs';
import { budgetStopStep } from '../core/budget-stop.mjs';

const AGENT = { seatKey: 'g', model: { model: 'm', protocol: 'openai-completions', baseUrl: 'http://provider.test' }, budgetPerDay: 5 };
const WAKE = { kind: 'mention', id: 'w1', author: 'a', body: '@g hi', createdAt: '2026-12-26T20:00:00Z' };
const UNREAD = { allowed: false, reason: 'budget-unreadable: GET /api/model-calls → 503', spent: null, budget: 5 };
const t = (m) => new Date(Date.parse('2026-12-26T20:00:00Z') + m * 60_000).toISOString();

test('#2769 U1 a 503 spending read halts guestOnce quietly, reports to onError, and leaves the wake owed', async () => {
  const posts = [];
  const errors = [];
  let calls = 0;
  const r = await guestOnce({
    agent: AGENT,
    wake: WAKE,
    spentToday: async () => { throw new Error('GET /api/model-calls → 503'); },
    callModel: async () => { calls += 1; return { text: 'REPLY: never', stopReason: 'stop', usage: null }; },
    post: async (p) => { posts.push(p); return { id: `p${posts.length}` }; },
    onError: (l) => errors.push(l),
    ledgerFile: '/dev/null',
  });
  assert.equal(posts.length, 0, 'nothing is posted in the room');
  assert.deepEqual(errors, ['[#2769] g: halted, nothing said in the room: budget-unreadable: GET /api/model-calls → 503']);
  assert.equal(r.halted, true);
  assert.equal(r.posted, false);
  assert.match(r.reason, /^budget-unreadable/);
  assert.equal(shouldMarkAnswered(r), false, 'the wake is still owed');
  assert.equal(calls, 0, 'no model call was made');
});

test('#2769 U2 budgetStopStep: first unreadable miss is quiet, second posts one line naming the board', () => {
  const first = budgetStopStep({ prior: null, check: UNREAD, nowIso: t(0) });
  assert.equal(first.line, null, 'the first miss says nothing');
  assert.equal(first.next?.said, false);
  const second = budgetStopStep({ prior: first.next, check: UNREAD, nowIso: t(1) });
  assert.equal(typeof second.line, 'string', 'the second miss posts one line');
  assert.match(second.line, /couldn't get today's spending from the board/);
  assert.equal(second.next?.said, true);
});

test('#2769 U3 a used-up limit still posts once as before', async () => {
  const posts = [];
  const errors = [];
  const r = await guestOnce({
    agent: AGENT,
    wake: WAKE,
    spentToday: async () => ({ spent: 5.2, count: 40 }),
    callModel: async () => { throw new Error('must not be called'); },
    post: async (p) => { posts.push(p); return { id: `p${posts.length}` }; },
    onError: (l) => errors.push(l),
    ledgerFile: '/dev/null',
  });
  assert.equal(posts.length, 1, 'one room line');
  assert.equal(posts[0].author, 'g');
  assert.equal(posts[0].body, '⛔ g HALTED (#987): daily budget 5 reached (spent 5.2 over 40 calls today). Not answering; a human raises the budget or waits for tomorrow.');
  assert.deepEqual(errors, []);
  assert.equal(r.halted, true);
  assert.equal(r.posted, false);
  assert.equal(r.reason, 'budget-breached');
});
