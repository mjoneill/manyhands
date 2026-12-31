/**
 * #2670 — IN A GUEST'S CONVERSATION, EVERY ROOM MESSAGE IT IS HANDED SHOWS ITS ID, AND SO DO ITS OWN EARLIER POSTS. With the
 * conversation on (#2653), "what changed" leaves out the waking messages and the seat's own posts, because both are shown
 * elsewhere on the page; but where they were shown there was no id, so the seat could not react to (reaction_add) or cite
 * a message it had just been handed, or its own earlier post.
 *
 *   I1  THE MESSAGES TO ANSWER (channel and mention) show `(post <id>)`, in the same shape as an earlier turn's line.
 *   I2  THE SEAT'S OWN EARLIER POST: its id is in a line the BOARD writes, in the user role, never inside the seat's own
 *       words (so it does not learn to write one).
 *   I3  A CHAT MESSAGE shows no id: no tool takes one (a reaction needs a room post in the graph; the chat route answers
 *       404 NO_SUCH_POST), so an id there is noise the seat cannot use.
 *   I4  CONVERSATION OFF: the page is unchanged, byte for byte (hashes taken at e380cf53, before this card).
 *   I5  PARITY: every post id on the old page (conversation off) is on the new page (conversation on), from one input.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildMessages } from '../core/guest-loop.mjs';
import { chatWindow, newsRows } from '../core/guest-chat.mjs';
import { pageLessNewLine } from './helpers/page-less-line-2802.mjs';
import { AGENT, CHANNEL, MENTION, CHANGES } from './helpers/conversation-ids-2670-fixture.mjs';

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const all = (msgs) => msgs.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
const ids = (msgs) => new Set(all(msgs).match(UUID) || []);
const OWN = 'b2222222-0000-4000-8000-000000000009';
const EARLIER = 'c3333333-0000-4000-8000-000000000007';
// one earlier room turn: a question, and the seat's own reply, posted as OWN
const rows = [{ id: 'call-1', at: '2026-12-26T01:50:00.000Z', ok: true, wake: { kind: 'mention', messageId: EARLIER }, producedPost: OWN, postedText: 'my earlier reply' }];
const posts = { [EARLIER]: { id: EARLIER, author: 'ada', body: '@pip an earlier question', createdAt: '2026-12-26T01:49:00.000Z' } };
const conv = (wake) => buildMessages({ agent: { ...AGENT, chatBudgetTokens: 20000 }, wake, changes: newsRows(CHANGES, wake, 'pip'), chat: chatWindow({ rows, posts, budgetTokens: 20000 }) });

test('I1 the messages to answer show their ids, in the same shape as an earlier turn', () => {
  for (const wake of [CHANNEL, MENTION]) {
    const last = conv(wake).at(-1).content;
    for (const p of wake.posts ?? [wake]) assert.ok(last.includes(`[${p.createdAt}] ${p.author} (post ${p.id}): ${p.body}`), `${wake.kind}: ${p.id}\n${last}`);
  }
  // the same shape as the history's line for an earlier question
  assert.ok(all(conv(MENTION)).includes(`[2026-12-26T01:49:00.000Z] ada (post ${EARLIER}): @pip an earlier question`));
});

test('I2 the seat\'s own earlier post: its id is in a board line in the user role, never in the seat\'s own words', () => {
  const m = conv(MENTION);
  const reply = m.find((x) => x.role === 'assistant' && x.content === 'my earlier reply');
  assert.ok(reply, 'the reply is exactly as posted');
  const board = m.find((x) => x.role === 'user' && x.content.includes(`(The board: your reply to this was posted as post ${OWN}.)`));
  assert.ok(board, all(m));
  assert.ok(!m.some((x) => x.role === 'assistant' && String(x.content).includes(OWN)), 'not inside the seat\'s words');
});

test('I3 a chat message shows no id: nothing the seat holds can use one', () => {
  const chatRows = [{ id: 'call-2', at: '2026-12-26T01:55:00.000Z', ok: true, wake: { kind: 'chat', messageIds: ['chat-m1'] }, producedPost: 'chat-r1', postedText: 'a chat reply' }];
  const w = chatWindow({ rows: chatRows, posts: { 'chat-m1': { id: 'chat-m1', author: 'ada', body: 'hi in the chat', createdAt: 't1', chatState: 'replied' } }, budgetTokens: 20000 });
  const t = all(w.messages);
  assert.match(t, /hi in the chat/);
  assert.ok(!t.includes('chat-m1') && !t.includes('chat-r1'), t);
});

test('I4 with the conversation off the page is unchanged, byte for byte', () => {
  // #2655 added the recall sentence; the conversation-off page is otherwise unchanged.
  const hash = (wake) => createHash('sha256').update(pageLessNewLine(buildMessages({ agent: AGENT, wake, changes: CHANGES }))).digest('hex');
  assert.equal(hash(CHANNEL), 'ab5da83d82c517b03194ee5baf029cb21efc1916df4a0fd3ab8b1b64a0069414');
  assert.equal(hash(MENTION), '0a77d227f6c55b7d2037ca28f716866fbd1ad99770ccb29dfd3071dee594d6b7');
});

test('I5 every post id on the old page is on the new page, from the same inputs', () => {
  for (const wake of [CHANNEL, MENTION]) {
    const old = ids(buildMessages({ agent: AGENT, wake, changes: CHANGES }));
    const now = ids(conv(wake));
    assert.ok(old.size >= 2, `CONTROL: the old page names ids (${[...old]})`);
    const missing = [...old].filter((id) => !now.has(id));
    assert.deepEqual(missing, [], `${wake.kind}: missing on the new page`);
  }
});
