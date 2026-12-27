/**
 * #2714 — AFTER ONE LONG MESSAGE, A GUEST FORGOT THE WHOLE TURN, ITS OWN ANSWER INCLUDED. 12-27: an essay of 10,866
 * characters was posted to a guest, which reviewed it. A minute later it was asked one more question about it, and its
 * page showed no earlier turn at all (`shown 0, dropped 2`, room for 2,350 tokens): the essay turn was bigger than the
 * room, so chatWindow dropped it whole, review and all. Its answer: "I'd need to see the document in question".
 *
 *   L1  ONE TURN BIGGER THAN THE ROOM is shown, shortened: the long message is cut in place, the guest's own reply is
 *       whole, the page is inside its room, and nothing is recorded as dropped (the cut does not move).
 *   L2  THE NOTE names the post and what was cut, and offers the lookup only when the guest has it; a private chat line,
 *       which that lookup cannot open, is never offered it.
 *   L3  A PAGE WHERE EVERYTHING FITS is unchanged: the same messages as before, with no note.
 *   L4  A REPLY TOO LONG AS WELL is cut after the message, never first, and the page still fits.
 *   L5  A ROOM SMALLER THAN THE NOTES THEMSELVES drops the turn as before, and says the turns were left off.
 *
 * Synthetic seats only (ada is human, pip a guest).
 * Must-fail control: on 99eef6b3 (before this change) L1, L2 and L4 are red: the turn is dropped and nothing is shown.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatWindow, estimateTokens } from '../core/guest-chat.mjs';

const ESSAY = `# An essay\n\n${'Culture is a safety mechanism inside an agent ensemble. '.repeat(194)}`;   // ~10,900 characters
const REVIEW = 'REVIEW: thoughtful and well reasoned; the duration claim is the open question.';
const at = (m) => new Date(Date.parse('2026-12-27T00:00:00Z') + m * 60_000).toISOString();
const turn = (n, { kind = 'mention', reply = REVIEW, id = `p${n}` } = {}) => ({
  id: `call/${n}`, at: at(n), ok: true, wake: { kind, messageId: id }, producedPost: kind === 'chat' ? null : `r${n}`, postedText: reply,
  ...(kind === 'chat' ? { chat: { answers: [id] }, producedPost: `chat-r${n}` } : {}),
});
const POSTS = { p1: { id: 'p1', author: 'ada', body: ESSAY, createdAt: at(1) } };
const text = (w) => w.messages.map((m) => m.content).join('\n');

test('L1 ONE TURN BIGGER THAN THE ROOM is shown, shortened, with the guest\'s own reply whole', () => {
  assert.ok(estimateTokens(ESSAY) > 2350, 'the essay alone is bigger than the room');
  const w = chatWindow({ rows: [turn(1)], posts: POSTS, budgetTokens: 2350 });
  assert.equal(w.shown, 1, `the turn is shown (dropped ${w.dropped})`);
  assert.equal(w.dropped, 0, 'and not recorded as dropped');
  assert.equal(w.cut, null, 'the cut does not move');
  assert.ok(w.tokens <= 2350, `inside the room (${w.tokens})`);
  const t = text(w);
  assert.ok(t.includes(REVIEW), 'the guest\'s own review is on the page, whole');
  assert.ok(t.includes('Culture is a safety mechanism'), 'and the start of the essay');
  assert.ok(t.length < ESSAY.length, 'the essay is cut');
  assert.deepEqual(Object.keys(w.shortened), ['post']);
  assert.equal(w.shortened.post.id, 'p1');
  assert.equal(w.shortened.post.of, ESSAY.length);
});

test('L2 THE NOTE names the post and what was cut, and offers the lookup only when the guest has it', () => {
  const withTool = text(chatWindow({ rows: [turn(1)], posts: POSTS, budgetTokens: 2350, lookup: 'conversation_get' }));
  assert.match(withTool, /\[The board: the rest of this message was cut to fit your page: [\d,]+ of its [\d,]+ characters, post p1\. Open it whole with conversation_get \{"id": "p1"\} if you need it\.\]/);
  const without = text(chatWindow({ rows: [turn(1)], posts: POSTS, budgetTokens: 2350 }));
  assert.match(without, /post p1\. The board still keeps it\.\]/);
  assert.ok(!/conversation_get/.test(without), 'no tool, no offer');
  const chat = chatWindow({ rows: [turn(1, { kind: 'chat' })], posts: POSTS, budgetTokens: 2350, lookup: 'conversation_get' });
  assert.equal(chat.shown, 1);
  assert.ok(!/conversation_get/.test(text(chat)), 'a private chat line is not a room post: the lookup cannot open it, so it is not offered');
});

test('L3 A PAGE WHERE EVERYTHING FITS is unchanged: the same messages, no note', () => {
  const small = { p1: { id: 'p1', author: 'ada', body: 'a short question', createdAt: at(1) }, p2: { id: 'p2', author: 'ada', body: 'another', createdAt: at(2) } };
  const rows = [turn(1, { reply: 'short reply' }), turn(2, { reply: 'second reply' })];
  const a = chatWindow({ rows, posts: small, budgetTokens: 2350 });
  const b = chatWindow({ rows, posts: small, budgetTokens: 2350, lookup: 'conversation_get' });
  assert.deepEqual(a, b, 'the lookup changes nothing when nothing is cut');
  assert.equal(a.shortened, undefined);
  assert.ok(!/\[The board: the rest/.test(text(a)));
  // and two turns over the room still drop the older one whole, as before: only a newest turn standing alone is shortened
  const big = chatWindow({ rows: [turn(1), { ...turn(2, { reply: 'ok' }) }], posts: { ...POSTS, p2: { id: 'p2', author: 'ada', body: 'and?', createdAt: at(2) } }, budgetTokens: 2350 });
  assert.equal(big.shown, 1); assert.equal(big.dropped, 1); assert.equal(big.shortened, undefined);
});

test('L4 A REPLY TOO LONG AS WELL is cut after the message, and the page still fits', () => {
  const longReply = `REVIEW-START ${'and another point about it. '.repeat(400)}`;
  const w = chatWindow({ rows: [turn(1, { reply: longReply })], posts: POSTS, budgetTokens: 2350 });
  assert.equal(w.shown, 1);
  assert.ok(w.tokens <= 2350, `inside the room (${w.tokens})`);
  assert.ok(w.shortened.post && w.shortened.reply, 'both were cut');
  assert.match(text(w), /REVIEW-START/);
  assert.match(text(w), /\[The board: the rest of your reply was cut to fit this page/);
});

test('L5 A ROOM SMALLER THAN THE NOTES drops the turn as before, and says so', () => {
  const w = chatWindow({ rows: [turn(1)], posts: POSTS, budgetTokens: 60 });
  assert.equal(w.shown, 0); assert.equal(w.dropped, 1);
  assert.match(text(w), /oldest turns were left off/);
});
