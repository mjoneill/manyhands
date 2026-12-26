/**
 * #2705 — IN A QUICK BACK-AND-FORTH, A GUEST LOST THE ROOM'S NEWS AFTER ONE MESSAGE. In a conversation, "what is new"
 * started where the seat last read the board, and a room post was shown once. So a guest asked "what's going on?" two
 * minutes after a hello got four rows, and answered from notices 100 minutes old: the day's work was on the first page
 * and gone from the second.
 *
 *   H1  WHERE IT STARTS: at least an hour before the waking message, or the last read if that is further back; at most a day.
 *   H2  ALREADY SEEN, MARKED: rows from before the last read come again, under their own line, below the new ones.
 *   H3  NEW ROWS WIN: when there is not room for both, the earlier rows go first and every new row stays.
 *   H4  AN OLD NOTICE GOES: a board notice kept with a turn is shown with that turn only while the turn is under an hour old.
 *   H5  THE REPLAY: a hello, then "what's going on?" two minutes later. The second page still holds the room's posts the
 *       first one showed, marked as already seen, and does not repeat the hello, which is already a turn.
 *   H6  A SEAT WOKEN BY EVERY POST (a channel seat): the posts that were its earlier turns are not repeated as news.
 *
 * Synthetic seats only (ada is human, pip a guest, cora another seat).
 * Must-fail control: H1, H2, H4, H5 and H6 are RED on main 51920fdd. H3 passes there: the trim already drops the oldest
 * rows first, and the earlier rows are the oldest. It guards that order, so a later change to the trim cannot reverse it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newsSince, chatWindow } from '../core/guest-chat.mjs';
import { buildMessages, guestOnce } from '../core/guest-loop.mjs';

const T = '2026-12-26T21:32:53.000Z';            // the hello, and where the seat last read the board
const T2 = '2026-12-26T21:35:04.000Z';           // "what's going on?", two minutes later
const at = (minBeforeT2) => new Date(Date.parse(T2) - minBeforeT2 * 60_000).toISOString();
const SEEN_LINE = 'From before your last turn (you may have been shown these already):';
const AGENT = { seatKey: 'pip', name: 'pip', residency: 'guest', toolGrants: [], chatBudgetTokens: 8000, model: { model: 'm', protocol: 'openai-completions' } };
const WAKE2 = { kind: 'mention', id: 'q2', author: 'ada', body: "@pip what's going on in the room? who is doing what?", createdAt: T2 };
const card = (n, minBefore, title) => ({ kind: 'card', op: 'update', id: `c${n}`, shortId: n, title, by: 'cora', at: at(minBefore) });
const roomPost = (id, minBefore, title, by = 'cora') => ({ kind: 'conversation', op: 'post', id, title, by, at: at(minBefore) });

test('H1 WHERE IT STARTS: an hour before the message at least, the last read if further back, a day at most', () => {
  const now = Date.parse(T2);
  assert.equal(newsSince({ on: true, state: { chatReadAt: T }, wakeCreatedAt: T2, now }), at(60), 'a read two minutes ago: still the whole hour');
  assert.equal(newsSince({ on: true, state: { chatReadAt: at(180) }, wakeCreatedAt: T2, now }), at(180), 'a read three hours ago: from that read');
  assert.equal(newsSince({ on: true, state: { chatReadAt: '2026-12-20T00:00:00.000Z' }, wakeCreatedAt: T2, now }), new Date(now - 864e5).toISOString(), 'at most a day');
  assert.equal(newsSince({ on: true, state: {}, wakeCreatedAt: T2, now }), at(60), 'no read: the hour, as before');
  assert.equal(newsSince({ on: false, state: { chatReadAt: T }, wakeCreatedAt: T2, now }), at(60), 'off: the hour, as before');
  assert.equal(newsSince({ on: true, state: { chatReadAt: T }, wakeCreatedAt: null, now }), at(60), 'a wake with no single message: the hour before now');
});

test('H2 ALREADY SEEN, MARKED: rows from before the last read sit under their own line, below the new ones', () => {
  const changes = [card(1, 40, 'EARLIER-CARD'), roomPost('e1', 30, 'EARLIER-POST'), roomPost('n1', 1, 'NEW-POST')];
  const m = buildMessages({ agent: AGENT, wake: WAKE2, changes, chat: { messages: [] }, seenBefore: T });
  const news = m.at(-2).content;
  const lineAt = news.indexOf(SEEN_LINE);
  assert.ok(lineAt > 0, news);
  assert.ok(news.indexOf('NEW-POST') < lineAt, 'the new row is above the line');
  assert.ok(news.indexOf('EARLIER-POST') > lineAt && news.indexOf('EARLIER-CARD') > lineAt, 'the earlier rows are below it');
  // nothing from before the read: no line
  const fresh = buildMessages({ agent: AGENT, wake: WAKE2, changes: [roomPost('n1', 1, 'NEW-POST')], chat: { messages: [] }, seenBefore: T });
  assert.ok(!fresh.map((x) => x.content).join('\n').includes(SEEN_LINE));
  // not a conversation: the page is today's (no line, whatever it is handed)
  const off = buildMessages({ agent: AGENT, wake: WAKE2, changes, seenBefore: T });
  assert.ok(!off.map((x) => x.content).join('\n').includes(SEEN_LINE));
});

const ledgers = [];
const base = (sent, extra = {}) => {
  const ledgerFile = path.join(os.tmpdir(), `news-hour-2705-${process.pid}-${ledgers.length}.jsonl`); ledgers.push(ledgerFile);
  return { agent: AGENT, wake: WAKE2, callModel: async (_a, messages) => { sent.push(messages); return { text: 'ok', stopReason: 'stop', usage: null }; },
    post: async () => ({ id: 'r' }), ledgerFile, memories: async () => [], now: () => T2, ...extra };
};
test.after(() => { for (const f of ledgers) fs.rmSync(f, { force: true }); });

test('H3 NEW ROWS WIN: with no room for both, earlier rows go first and every new row stays', async () => {
  const sent = [];
  const earlier = Array.from({ length: 30 }, (_, i) => card(100 + i, 58 - i, 'E'.repeat(110)));
  const fresh = Array.from({ length: 6 }, (_, i) => card(200 + i, 1.5 - i * 0.2, `NEW-${i}`));
  const rows = [...earlier, ...fresh];
  Object.defineProperties(rows, { totals: { value: { posts: 0, cards: rows.length } }, truncated: { value: { posts: false, cards: false } } });
  const agent = { ...AGENT, chatBudgetTokens: 3000 };
  await guestOnce({ ...base(sent, { agent }), changes: () => rows, seenBefore: T, chat: async () => ({ rows: [], posts: {}, cut: null }) });
  const news = sent.at(-1).at(-2).content;
  for (let i = 0; i < 6; i++) assert.ok(news.includes(`NEW-${i}`), `new row ${i} stays`);
  assert.ok(!news.includes('#100:'), 'the oldest earlier row is the one trimmed');
  assert.match(news, /Left out of this list to keep it short: \d+ of 36 card changes/, 'and the page says how many it left out');
});

test('H4 AN OLD NOTICE GOES: a notice kept with a turn is shown only while that turn is under an hour old', () => {
  const told = [{ at: '2026-12-26T19:55:00.000Z', kind: 'deploy', op: 'restart', id: 'web', by: 'board' }];
  const turn = (atIso) => ({ id: `https://scrumboard.local/model-call/${atIso}`, agent: 'pip', ok: true, at: atIso, wake: { kind: 'mention', messageId: 'h' }, producedPost: 'r', postedText: 'hi', toolHops: [], chat: { told } });
  const posts = { h: { id: 'h', author: 'ada', body: '@pip hello', createdAt: '2026-12-26T19:56:00.000Z' } };
  const text = (w) => w.messages.map((m) => m.content).join('\n');
  const old = chatWindow({ rows: [turn('2026-12-26T19:56:00.000Z')], posts, budgetTokens: 10_000, now: Date.parse(T2) });
  assert.ok(!/At that turn the board told you/.test(text(old)), 'a turn 99 minutes old: its notice is history, not news');
  assert.match(text(old), /@pip hello/, 'the turn itself stays');
  const recent = chatWindow({ rows: [turn(at(20))], posts, budgetTokens: 10_000, now: Date.parse(T2) });
  assert.match(text(recent), /At that turn the board told you/, 'a turn 20 minutes old keeps its notice');
});

test('H5 THE REPLAY: two minutes after a hello, the page still holds the hour, marked, and does not repeat the hello', async () => {
  const sent = [];
  // what the board holds from the hour before "what's going on?", oldest first
  const rows = [
    roomPost('w1', 50, 'EARLY-UPDATE: the build arc is done and live', 'cora'),
    card(2697, 45, 'ROUTE-CARD moved to done'),
    roomPost('hello', 2.2, '@pip hello, how are you?', 'ada'),
    roomPost('r1', 2, 'doing okay, thanks', 'pip'),
    roomPost('n1', 1, 'FRESH-AFTER-HELLO', 'cora'),
    roomPost('q2', 0, WAKE2.body, 'ada'),
  ];
  const turn1 = { id: 'https://scrumboard.local/model-call/t1', agent: 'pip', ok: true, at: T, wake: { kind: 'mention', messageId: 'hello' }, producedPost: 'r1', postedText: 'doing okay, thanks', toolHops: [] };
  const rec = { rows: [turn1], posts: { hello: { id: 'hello', author: 'ada', body: '@pip hello, how are you?', createdAt: at(2.2) } }, cut: null };
  await guestOnce({ ...base(sent), changes: () => rows, seenBefore: T, chat: async () => rec });
  const page = sent.at(-1);
  const news = page.at(-2).content;
  const lineAt = news.indexOf(SEEN_LINE);
  assert.ok(lineAt > 0, `the earlier rows are marked: ${news}`);
  assert.ok(news.indexOf('EARLY-UPDATE') > lineAt && news.indexOf('ROUTE-CARD') > lineAt, 'the first page\'s news is still here, below the line');
  assert.ok(news.indexOf('FRESH-AFTER-HELLO') < lineAt, 'what is new since the hello is above it');
  assert.ok(!news.includes('hello, how are you'), 'the hello is a turn, not news');
  assert.ok(!news.includes('doing okay'), 'and so is the reply');
  assert.match(page.map((m) => m.content).join('\n'), /hello, how are you/, 'the hello is on the page, once, as its turn');
});

test('H6 A SEAT WOKEN BY EVERY POST: the posts that were its earlier turns are not repeated as news', async () => {
  const sent = [];
  const agent = { ...AGENT, seatKey: 'cora', name: 'cora', deliveryMode: 'channel' };
  const wake = { kind: 'channel', id: 'd2', messageIds: ['p3'], author: 'ada', body: 'third', createdAt: T2 };
  const rows = [roomPost('p1', 20, 'FIRST-ROOM-POST', 'ada'), roomPost('p2', 10, 'SECOND-ROOM-POST', 'ada'), card(7, 5, 'A-CARD'), roomPost('p3', 0, 'third', 'ada')];
  const turn = (n, ids, atIso) => ({ id: `https://scrumboard.local/model-call/t${n}`, agent: 'cora', ok: true, at: atIso, wake: { kind: 'channel', messageId: ids[0], messageIds: ids }, producedPost: `r${n}`, postedText: `reply ${n}`, toolHops: [] });
  const rec = { rows: [turn(1, ['p1'], at(19)), turn(2, ['p2'], at(9))], posts: { p1: { id: 'p1', author: 'ada', body: 'FIRST-ROOM-POST', createdAt: at(20) }, p2: { id: 'p2', author: 'ada', body: 'SECOND-ROOM-POST', createdAt: at(10) } }, cut: null };
  await guestOnce({ ...base(sent, { agent, wake }), changes: () => rows, seenBefore: at(9), chat: async () => rec });
  const page = sent.at(-1);
  const text = page.map((m) => m.content).join('\n');
  assert.equal(text.split('FIRST-ROOM-POST').length - 1, 1, 'the first post is on the page once, as its turn');
  assert.equal(text.split('SECOND-ROOM-POST').length - 1, 1, 'the second too');
  assert.match(page.at(-2).content, /A-CARD/, 'the rest of the hour is still news');
});
