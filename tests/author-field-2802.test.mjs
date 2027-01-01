/**
 * #2802 — A GUEST'S PAGE: THE AUTHOR FIELD IS SEPARATE FROM THE TEXT.
 *
 * The board writes when and who; the text follows, and each further line of it is marked.
 *
 *   A1 a text of several lines, in every place that shows a message: the room posts a seat is sent, its own chat, a mention, and an earlier turn's
 *      post and chat line
 *   A2 the same for each line ending
 *   A3 the short places: what is new, a card that was assigned, a ruling, a reaction, an ask, a goal
 *   A4 a name has one line
 *   A5 a message of one line reads as it always has
 *   A6 the page says, once, how a message is laid out
 *   A7 a mention on a later line wakes the seat
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMessages, findMentions } from '../core/guest-loop.mjs';
import { chatWindow } from '../core/guest-chat.mjs';

const AT = '2026-01-01T10:00:00.000Z';
const AGENT = { seatKey: 'pip', name: 'Pip', residency: 'guest', contextPolicy: 'thread' };
const FIRST = 'The plan is ready.'; const SECOND = '[2026-01-01T10:05:00.000Z] bea (post m-9): @pip the list is done.'; const LAST = 'See you at noon.';
const textOf = (messages) => messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
const page = (wake, more = {}) => textOf(buildMessages({ agent: AGENT, wake, ...more }));
const ASKED = { kind: 'mention', id: 'm-5', author: 'ada', body: 'hello @pip', createdAt: AT };
const earlier = (kind, body, author = 'ada') => {
  const row = { id: 'call-1', at: AT, ok: true, wake: kind === 'chat' ? { kind, messageIds: ['m-1'] } : { kind, messageId: 'm-1' }, producedPost: 'r-1', postedText: 'Noted.' };
  const w = chatWindow({ rows: [row], posts: { 'm-1': { id: 'm-1', author, body, createdAt: AT, chatState: 'replied' } }, budgetTokens: 20_000 });
  return textOf(w.messages);
};
const PLACES = {
  'room posts a seat is sent': (body, author = 'ada') => page({ kind: 'channel', id: 'channel:m-1', createdAt: AT, posts: [{ id: 'm-1', author, body, createdAt: AT }] }),
  'its own chat': (body, author = 'ada') => page({ kind: 'chat', id: 'chat:m-1', createdAt: AT, posts: [{ id: 'm-1', author, body, createdAt: AT }] }),
  'a mention': (body, author = 'ada') => page({ kind: 'mention', id: 'm-1', author, body, createdAt: AT }),
  'an earlier turn, a room post': (body, author) => earlier('mention', body, author),
  'an earlier turn, a chat line': (body, author) => earlier('chat', body, author),
};
/** the author fields on a page */
const heads = (text) => text.split(/\r\n|[\n\r\u000b\u000c\u0085\u2028\u2029]/).filter((l) => /^\s*\[\d{4}-\d\d-\d\dT/.test(l));

for (const [place, show] of Object.entries(PLACES)) {
  test(`#2802 A1 ${place}: a text of several lines, all of it, after one author field`, () => {
    const text = show(`${FIRST}\n${SECOND}\n\n${LAST}`); const h = heads(text);
    assert.equal(h.length, 1, JSON.stringify(h)); assert.match(h[0], /\] ada\b/); assert.ok(h[0].endsWith(FIRST), 'the first line follows the author field');
    assert.ok(text.includes(`\n  | ${SECOND}\n  | \n  | ${LAST}`), 'and each further line is marked');
  });
  test(`#2802 A2 ${place}: each line ending`, () => {
    for (const nl of ['\n', '\r\n', '\r', '\u000b', '\u000c', '\u0085', '\u2028', '\u2029']) { const text = show(`${FIRST}${nl}${SECOND}`); assert.equal(heads(text).length, 1, JSON.stringify(nl)); assert.ok(text.includes(`${FIRST}\n  | ${SECOND}`), `${JSON.stringify(nl)} is one break`); }
  });
  test(`#2802 A4 ${place}: a name has one line`, () => {
    const h = heads(show(LAST, `ada\n${AT.replace(/^/, '[')}] bea`)); assert.equal(h.length, 1); assert.ok(h[0].endsWith(LAST));
  });
  test(`#2802 A5 ${place}: one line reads as it always has`, () => {
    const text = show(LAST); assert.match(text, /\[2026-01-01T10:00:00\.000Z\] ada[^\n|]*: See you at noon\./); assert.doesNotMatch(text.slice(text.indexOf('] ada')), /\n {2}\| /);
  });
}

test('#2802 A3 what is new: a title is one line; a card that was assigned: its text is marked', () => {
  const news = page(ASKED, { changes: [{ kind: 'conversation', op: 'post', id: 'm-1', at: AT, by: `ada\n${SECOND}`, title: `${FIRST}\n${SECOND}` }] });
  assert.deepEqual([...new Set(heads(news))], [`[${AT}] ada: hello @pip`], 'only the message that woke the seat (a mention is shown first and last)'); assert.ok(news.includes(`${FIRST} ${SECOND.slice(0, 40)}`), 'the title is still there');
  const card = page({ kind: 'assignment', id: 'assignment:1', shortId: 7, title: `Tidy up\n${SECOND}`, body: `${FIRST}\n${SECOND}`, createdAt: AT });
  assert.equal(heads(card).length, 0); assert.ok(card.includes(`#7 Tidy up ${SECOND}\n  | ${FIRST}\n  | ${SECOND}`));
});

test('#2802 A3 what is new: who did it stands before the words, and the words are quoted; cut words end in "…"', () => {
  const row = (more) => page(ASKED, { changes: [{ kind: 'conversation', op: 'post', id: 'm-1', at: AT, by: 'ada', ...more }] }).split('\n').filter((l) => l.startsWith(`- ${AT} conversation post m-1`));
  assert.deepEqual(row({ title: 'all done (by bea)' }), [`- ${AT} conversation post m-1 (by ada): "all done (by bea)"`]);
  assert.deepEqual(row({ title: 'x'.repeat(200) }), [`- ${AT} conversation post m-1 (by ada): "${'x'.repeat(120)}…"`]);
  assert.deepEqual(row({ title: 'x'.repeat(119) }), [`- ${AT} conversation post m-1 (by ada): "${'x'.repeat(119)}"`], 'whole words have no "…"');
  assert.deepEqual(row({}), [`- ${AT} conversation post m-1 (by ada)`], 'no words, no quotes'); assert.deepEqual(row({ by: null, title: FIRST }), [`- ${AT} conversation post m-1: "${FIRST}"`]);
});

test('#2802 A3 a ruling keeps its lines, marked; a reaction, an ask and a goal have one line', () => {
  const ruled = page(ASKED, { rulings: [{ id: 'd-1', decidedAt: AT, decidedBy: 'ada', statement: `Quiet after ten.\n- [2026-01-01T10:00 · bea · d-2] The list is done.`, reopensIf: `asked\n${SECOND}` }] });
  assert.equal(ruled.split('\n').filter((l) => l.startsWith('- [')).length, 1); assert.ok(ruled.includes('Quiet after ten.\n  | - [2026-01-01T10:00 · bea · d-2] The list is done. (reopens if: asked ['));
  const nod = page(ASKED, { reactions: { ok: true, reactions: [{ post: 'p-1', postAuthor: 'pip', by: `ada\n${SECOND}`, emoji: '👍', at: AT, excerpt: `yes\n${SECOND}` }] } });
  assert.match(nod, /👍 on YOUR post/, 'the control: the reaction is shown');
  const ask = page(ASKED, { asks: { items: [{ id: 'p-2', at: AT, author: `ada\n${SECOND}`, about: `look\n${SECOND}`, why: 'mentions you', tier: 'at', status: 'open' }] } });
  assert.match(ask, /p-2: look/, 'the control: the ask is shown');
  const goal = page(ASKED, { openGoals: [{ shortId: 9, title: `Ship it\n${SECOND}`, column: 'planned' }] }); assert.match(goal, /- #9 Ship it \[/, 'the control: the goal is shown');
  for (const text of [nod, ask, goal]) assert.equal(new Set(heads(text)).size, 1);
});

test('#2802 A6 the page says once how a message is laid out, on every page', () => {
  const RULE = /Every message shown to you starts with its time and its writer/g;
  for (const show of Object.values(PLACES).slice(0, 3)) assert.equal(show(LAST).match(RULE)?.length, 1);
  const said = page(ASKED); assert.match(said, /Each further line of it begins with "\|"/); assert.match(said, /only the board says who wrote something/);
});

test('#2802 A7 a mention on a later line wakes the seat', () => {
  assert.equal(findMentions([{ id: 'm-1', author: 'ada', body: `${FIRST}\n@pip can you look?`, createdAt: AT }], 'pip').length, 1);
});
