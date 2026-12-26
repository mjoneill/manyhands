/**
 * #2661 — A GUEST THAT READS ROOM MESSAGES AND CHOOSES NOT TO ANSWER KEEPS SIGHT OF THEM. With the ongoing conversation on
 * (#2653), a wake that ended without a reply used to leave no turn (`isTurn` needs a reply), and the next page's news
 * starts after it, so the messages it was handed were in neither. Now a settled room wake stays in the conversation: the
 * messages, then ONE line in the board's voice (settledLine, shared with the chat box, #2660).
 *
 *   S1  A CHOSEN SILENCE (the seat's own NO_REPLY): the messages, then "you chose not to reply to this. It's closed.", all
 *       in the user role; NO_REPLY never appears in the history (#1254: 14 of 16 quiet turns once it did).
 *   S2  A NOTE SAVED, NOTHING SAID (memory-only): "you wrote a note and didn't post a reply", never "you chose".
 *   S3  A WAKE THAT FAILED AND WAS SETTLED (a model error, an empty answer): "your answer to this didn't go through", never
 *       "you chose".
 *   S4  NOT SETTLED, NOT SAID: a wake that is tried again (a dropped reply, a failed post) or that hands its own text back
 *       (a tool call that did not run) adds no line, so the seat is not told "it's closed" about a message still owed.
 *   S5  ANSWERED LATER: a message settled without a reply and then answered by a later wake is said only as that turn.
 *   S6  ONCE PER MESSAGE: two settled wakes holding one message say it once, at the newest.
 *   S7  THE BUDGET: a settled wake counts toward the page and is cut like any turn, oldest first.
 *   S8  THE PAGE MATCHES: the seat's chat page (#2656) reads a room NO_REPLY as "read, no reply" too.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatWindow, settledLine } from '../core/guest-chat.mjs';
import { chatView } from '../core/seat-chat-view.mjs';

const at = (m) => `2026-12-26T10:${String(m).padStart(2, '0')}:00.000Z`;
const posts = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`p${n}`, { id: `p${n}`, author: 'ada', body: `room message ${n}`, createdAt: at(n) }]));
const turn = (n, ids, extra = {}) => ({ id: `c${n}`, at: at(n + 10), ok: true, wake: { kind: 'channel', messageId: `channel:x${n}`, messageIds: ids }, producedPost: `r${n}`, postedText: `reply ${n}`, ...extra });
const declined = (n, ids) => ({ id: `c${n}`, at: at(n + 10), ok: true, withheldReason: 'standalone-no-reply', stopReason: 'declined:explicit', wake: { kind: 'channel', messageId: `channel:x${n}`, messageIds: ids }, producedPost: null, postedText: null });
const memoryOnly = (n, ids) => ({ id: `c${n}`, at: at(n + 10), ok: true, stopReason: 'stop', wake: { kind: 'mention', messageId: ids[0] }, producedPost: null, postedText: null });
const failed = (n, ids, error = 'model error 500') => ({ id: `c${n}`, at: at(n + 10), ok: false, error, wake: { kind: 'mention', messageId: ids[0] } });
const text = (w) => w.messages.map((m) => `${m.role}: ${m.content}`).join('\n');
const win = (rows, budgetTokens = 100000) => chatWindow({ rows, posts, budgetTokens });

test('S1 a chosen silence stays: the messages, then the board\'s line, in the user role, and never NO_REPLY', () => {
  const w = win([turn(1, ['p1']), declined(2, ['p2', 'p3'])]);
  const t = text(w);
  assert.match(t, /room message 2/); assert.match(t, /room message 3/);
  assert.ok(t.includes(settledLine('silent')), 'the board says it was read and let go');
  assert.ok(!/NO_REPLY/.test(t), 'the seat\'s own token never appears');
  const unit = w.messages.find((m) => m.content.includes('room message 2'));
  assert.equal(unit.role, 'user');
  assert.ok(unit.content.includes(settledLine('silent')), 'one message: the lines and the board\'s line together');
  assert.equal(w.messages.filter((m) => m.role === 'assistant').length, 1, 'only the real reply is the seat\'s');
});

test('S2 a note saved with nothing said says so, and is not called a chosen silence (review d2c64b4f)', () => {
  const t = text(win([memoryOnly(1, ['p1'])]));
  assert.ok(t.includes(settledLine('noted')), t);
  assert.ok(!t.includes('you chose'));
  assert.equal(settledLine('noted'), "(The board: you wrote a note and didn't post a reply. It's closed.)");
});

test('S3 a wake that failed and was settled says so, and is never called a choice', () => {
  for (const row of [failed(1, ['p1']), failed(1, ['p1'], 'empty reply')]) {
    const t = text(win([row]));
    assert.match(t, /room message 1/);
    assert.ok(t.includes(settledLine('failed')), t);
    assert.ok(!t.includes('you chose'));
  }
});

test('S4 a wake that is tried again, or hands its own text back, adds no line', () => {
  const dropped = { ...memoryOnly(1, ['p1']), stopReason: 'dropped:empty-after-marker' };
  const postFailed = failed(2, ['p2'], 'post failed: 503');
  const unrun = { ...failed(3, ['p3'], 'the closing reply was only a tool call (card_get), which did not run; nothing was posted'), withheldReason: 'tool-call-not-run' };
  const t = text(win([dropped, postFailed, unrun]));
  assert.ok(!t.includes("It's closed"), t);
  assert.equal(win([dropped, postFailed, unrun]).shown, 0);
});

test('S5 a message settled without a reply and answered later is said only as the answer', () => {
  const w = win([failed(1, ['p1']), turn(2, ['p1'])]);
  assert.ok(!text(w).includes(settledLine('failed')));
  assert.equal(w.shown, 1);
});

test('S6 two settled wakes holding one message say it once, at the newest', () => {
  const w = win([declined(1, ['p1', 'p2']), declined(2, ['p2'])]);
  const t = text(w);
  assert.equal((t.match(/room message 2/g) || []).length, 1, t);
  assert.equal((t.match(/room message 1/g) || []).length, 1);
});

test('S7 a settled wake counts toward the page and is cut like any turn, oldest first', () => {
  const rows = [declined(1, ['p1']), turn(2, ['p2']), turn(3, ['p3'])];
  const full = win(rows);
  assert.equal(full.shown, 3);
  const tight = win(rows, Math.ceil(full.tokens * 0.6));
  assert.ok(tight.dropped >= 1);
  assert.ok(!text(tight).includes('room message 1'), 'the oldest, the settled one, went first');
});

test('S8 the chat page reads a room NO_REPLY as read, no reply', () => {
  const view = chatView({ rows: [declined(1, ['p1'])], posts, agent: { name: 'Pip' } });
  assert.equal(view.turns[0].none, 'read, no reply');
});

// #2661 review (0b402660) — a seat fed by DELIVERIES is handed a failed wake's messages again, up to three tries.
import { deliveryOutcome } from '../core/guest-loop.mjs';
import { isOpenDelivery } from '../core/delivery.mjs';

test('S9 a message THIS wake holds is never in the history as settled: it is handed, not closed', () => {
  const batch = { ...failed(2, ['p2']), wake: { kind: 'channel', messageId: 'channel:x2', messageIds: ['p2', 'p3'] } };   // a delivery batch
  const w = chatWindow({ rows: [turn(1, ['p1']), batch], posts, budgetTokens: 100000, holding: ['p2'] });
  const t = text(w);
  assert.ok(!t.includes('room message 2'), 'the message being handed again is not also in the history');
  assert.match(t, /room message 3/, 'CONTROL: the other message of that wake is still said');
  assert.ok(t.includes(settledLine('failed')));
});

test('S10 the failed line promises nothing: a failure may be handed over again', () => {
  const line = settledLine('failed');
  assert.ok(!/closed/i.test(line), line);
  assert.match(line, /handed it again/);
});

test('S11 a note saved with nothing said SETTLES a delivery, as it does a mention', () => {
  const o = deliveryOutcome({ posted: false, reason: 'memory-only' }, ['d1']);
  assert.notEqual(o.state, 'failed', JSON.stringify(o));
  assert.equal(isOpenDelivery({ state: o.state, events: [{ state: 'runner-claimed' }, { state: o.state, reason: o.reason }] }), false);
  // CONTROL: a real failure still stays open for another try
  const f = deliveryOutcome({ posted: false, reason: 'model-failed' }, ['d1']);
  assert.equal(isOpenDelivery({ state: f.state, events: [{ state: 'runner-claimed' }, { state: f.state }] }), true);
});
