/**
 * #2660 review — the pure rows behind the audit's fixes. Each names the fix it holds.
 *
 *   R6  A TIMEOUT USES A TRY; A MODEL THAT CANNOT BE REACHED DOES NOT. undici reports both as "fetch failed"; the cause code
 *       tells them apart. A call that ran out its time reached the model, and handing the same line first forever would
 *       starve the room.
 *   R5  WHAT A CHAT WAKE'S RESULT SETTLES: a note saved with nothing said is "read, no reply", never a failed try.
 *   R2  A CHAT TURN IN THE HISTORY IS MARKED AS PRIVATE, on both sides: the line, and a board note that neither it nor the
 *       reply was seen by the room, so the seat cannot mistake it for a room post later.
 *   R8  A CLOSED LINE IS TOLD ONCE, by the try that closed IT: across batches that share lines (r1=[A], r2=[A,B], r3=[A,B],
 *       r4=[B]), A closes at r3 and B at r4, each said once, and no earlier try is shown as the close.
 *   R7  THE PAGE SAYS "couldn't be answered" ON THE TURN THAT CLOSED IT, once, and the earlier tries keep their own words.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isModelDown } from '../core/guest-loop.mjs';
import { chatOutcomeOf, wakeUnit, closedChatTurns, isSilentChatTurn, settledLine, chatWindow } from '../core/guest-chat.mjs';
import { chatView } from '../core/seat-chat-view.mjs';

const fetchFailed = (code, message = code) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(message), { code }) });

test('R6 a timeout uses a try; a model that cannot be reached does not', () => {
  for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']) {
    assert.equal(isModelDown(fetchFailed(code)), true, `${code}: nothing answered, the line waits`);
  }
  assert.equal(isModelDown(fetchFailed('UND_ERR_HEADERS_TIMEOUT', 'Headers Timeout Error')), false, 'five minutes with no answer is a try');
  assert.equal(isModelDown(fetchFailed('UND_ERR_BODY_TIMEOUT', 'Body Timeout Error')), false);
  assert.equal(isModelDown(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })), false, 'our own deadline is a try');
  assert.equal(isModelDown(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })), false);
  assert.equal(isModelDown(fetchFailed('ECONNRESET')), false, 'a reset mid-call reached the model');
  assert.equal(isModelDown(new TypeError('fetch failed')), false, 'a bare "fetch failed" with no cause is a try, never a free pass');
  assert.equal(isModelDown({ code: 'REFUSED', status: 503 }), true, 'a 503 the provider will clear: no try');
  assert.equal(isModelDown({ code: 'REFUSED', status: 400 }), false);
  assert.equal(isModelDown({ code: 'REFUSED', status: 500 }), false, 'a 500 every time is a try, or the line blocks the seat for good');
  assert.equal(isModelDown({ code: 'REFUSED', status: 502 }), false);
  assert.equal(isModelDown({ code: 'REFUSED', status: 429 }), true, 'a rate limit clears: no try');
});

test('R5 what a chat wake settles: a reply nothing, a NO_REPLY silent, a note only silent, a failure failed, a model away nothing', () => {
  assert.equal(chatOutcomeOf({ posted: true }), null);
  assert.equal(chatOutcomeOf({ declined: true }), 'silent');
  assert.equal(chatOutcomeOf({ posted: false, reason: 'memory-only' }), 'silent', '"please remember I like tea" is read, no reply');
  assert.equal(chatOutcomeOf({ posted: false, reason: 'empty-reply' }), 'failed');
  assert.equal(chatOutcomeOf({ posted: false, reason: 'model-failed', modelDown: false }), 'failed');
  assert.equal(chatOutcomeOf({ posted: false, reason: 'model-failed', modelDown: true }), null);
  assert.equal(chatOutcomeOf({ halted: true }), null, 'a spent budget');
});

test('R2 a chat turn in the history says it was private, and that the room saw neither side', () => {
  const posts = { m1: { id: 'm1', author: 'ada', body: 'a private question', createdAt: 't1' } };
  const chatRow = { id: 'c1', at: 't2', ok: true, wake: { kind: 'chat', messageIds: ['m1'] }, producedPost: 'r1', postedText: 'a private answer' };
  const u = wakeUnit(chatRow, posts);
  const user = u.messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
  assert.ok(!/\(post m1\)/.test(user), 'never shaped like a room post');
  assert.match(user, /in your private chat/i);
  assert.equal(u.messages.at(-1).role, 'assistant'); assert.equal(u.messages.at(-1).content, 'a private answer', 'the seat\'s own words are kept as they were');
  const note = u.messages.find((m) => m.role === 'user' && /room hasn't seen (this|it) or your reply/i.test(m.content));
  assert.ok(note, 'a board note says the room saw neither the line nor the reply');
  const silent = wakeUnit({ id: 'c2', at: 't3', ok: true, withheldReason: 'standalone-no-reply', wake: { kind: 'chat', messageIds: ['m1'] } }, posts);
  assert.match(silent.messages[0].content, /in your private chat/i, 'a settled chat line is marked too');
  const room = wakeUnit({ id: 'c3', at: 't4', ok: true, wake: { kind: 'mention', messageId: 'p1' }, producedPost: 'r2', postedText: 'x' }, { p1: { id: 'p1', author: 'ada', body: 'hi', createdAt: 't' } });
  assert.match(room.messages[0].content, /\(post p1\)/, 'a room turn is unchanged');
  assert.ok(!/private chat/i.test(room.messages.map((m) => m.content).join('\n')));
});

test('R7 the page says it could not be answered on the turn that closed it, once', () => {
  const posts = new Map([['m1', { id: 'm1', author: 'ada', body: 'hi', createdAt: 't0', chat: true, state: 'closed', tries: 3 }]]);
  const rows = [1, 2, 3].map((n) => ({ id: `c${n}`, at: `t${n}`, ok: false, error: 'empty reply', wake: { kind: 'chat', messageIds: ['m1'] } }));
  const view = chatView({ rows, posts, agent: { name: 'Pip' } });
  const nones = view.turns.map((t) => t.none);
  assert.equal(nones.filter((s) => /couldn't be answered, tried 3 times/.test(s)).length, 1, nones.join(' | '));
  assert.match(view.turns.at(-1).none, /couldn't be answered, tried 3 times/, 'on the last try');
  assert.match(view.turns[0].none, /not answered this time: empty reply/);
});

test('R8 a closed line is told once, by the try that closed it, across batches that share lines', () => {
  const posts = { A: { id: 'A', author: 'ada', body: 'line A', createdAt: 't0', chatState: 'closed', tries: 3 }, B: { id: 'B', author: 'ada', body: 'line B', createdAt: 't0', chatState: 'closed', tries: 3 } };
  const row = (n, ids) => ({ id: `r${n}`, at: `t${n}`, ok: false, error: 'empty reply', wake: { kind: 'chat', messageIds: ids } });
  const rows = [row(1, ['A']), row(2, ['A', 'B']), row(3, ['A', 'B']), row(4, ['B'])];
  const out = closedChatTurns(rows, posts);
  assert.deepEqual(out.map((r) => [r.id, r.closes]).sort(), [['r3', ['A']], ['r4', ['B']]]);
  const told = out.map((r) => wakeUnit({ ...r, settled: { outcome: 'closed', tries: 3 } }, posts).messages[0].content).join('\n');
  assert.equal((told.match(/line A/g) || []).length, 1, 'A once'); assert.equal((told.match(/line B/g) || []).length, 1, 'B once');
  // and the page: the same two turns say "couldn't be answered", r1 and r2 keep their own words
  const pageposts = new Map(Object.values(posts).map((p) => [p.id, { ...p, chat: true, state: 'closed' }]));
  const turns = chatView({ rows, posts: pageposts, agent: { name: 'Pip' } }).turns;
  assert.deepEqual(turns.map((t) => /couldn't be answered/.test(t.none)), [false, false, true, true]);
});

test('R9 a line settled by a saved note reads as read, no reply, in the history and on the page; a dropped answer does not', () => {
  const asked = { id: 'm1', author: 'ada', body: 'please remember I like tea', createdAt: 't0' };
  const row = { id: 'c1', at: 't1', ok: true, wake: { kind: 'chat', messageIds: ['m1'] }, producedPost: null, postedText: null };
  // the history, which reads the board's chatState
  const u = wakeUnit(row, { m1: { ...asked, chatState: 'silent' } });
  // #2661 review — a saved note says what happened; "you chose not to reply" is only for the seat's own NO_REPLY
  assert.ok(u.messages.map((m) => m.content).join('\n').includes(settledLine('noted')));
  assert.ok(!/you chose/.test(u.messages.map((m) => m.content).join('\n')));
  const declinedRow = { ...row, withheldReason: 'standalone-no-reply' };
  assert.ok(wakeUnit(declinedRow, { m1: { ...asked, chatState: 'silent' } }).messages[0].content.includes(settledLine('silent')), 'CONTROL: a NO_REPLY is a choice');
  const w = chatWindow({ rows: [row], posts: { m1: { ...asked, chatState: 'silent' } }, budgetTokens: 10000 });
  assert.ok(w.messages.map((m) => m.content).join('\n').includes(settledLine('noted')), 'the window says the same');
  assert.equal(u.messages.every((m) => m.role === 'user'), true, 'said in the board\'s voice');
  assert.ok(isSilentChatTurn(row, { m1: { ...asked, chatState: 'silent' } }), 'kept as a turn');
  assert.equal(isSilentChatTurn(row, { m1: { ...asked, chatState: 'waiting' } }), false, 'a dropped answer the board counted as a try is not a choice');
  // the page, which reads the chat's state
  const page = chatView({ rows: [row], posts: new Map([['m1', { ...asked, chat: true, state: 'silent' }]]), agent: { name: 'Pip' } });
  assert.equal(page.turns[0].none, 'read, no reply');
  const waiting = chatView({ rows: [row], posts: new Map([['m1', { ...asked, chat: true, state: 'waiting' }]]), agent: { name: 'Pip' } });
  assert.notEqual(waiting.turns[0].none, 'read, no reply');
});
