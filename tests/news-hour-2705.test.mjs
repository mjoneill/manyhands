/**
 * #2705 — IN A QUICK BACK-AND-FORTH, A GUEST LOST THE ROOM'S NEWS AFTER ONE MESSAGE. In a conversation, "what is new"
 * started where the seat last read the board, and a room post was shown once. So a guest asked "what's going on?" two
 * minutes after a hello got four rows, and answered from notices 100 minutes old: the day's work was on the first page
 * and gone from the second.
 *
 *   H1  TWO READS: "what is new" still starts at the last read (a day at most). When that read is inside the hour before the
 *       message, a second read covers the rest of the hour, from its start up to the read.
 *   H2  ALREADY SEEN, MARKED: the second read's rows come under their own line, below the new ones, and are never counted.
 *   H3  NEW ROWS WIN: when there is not room for both, the earlier rows go first and every new row stays.
 *   H7  THE COUNT IS ONLY FOR WHAT IS NEW (review): a seat that read the board 80 s ago, with three new rows and a busy hour
 *       behind them, is not told it was "away" or that posts were left out.
 *   H8  NOTHING NEW IS SAID (review): no new rows, but the earlier hour is there: "nothing new since your last turn".
 *   H9  SEAM: the real runner, twice. A room post from before the first wake is on the second page, under the marked line,
 *       read by the runner's second read; the first question is not repeated as news.
 *   H4  AN OLD NOTICE GOES: a board notice kept with a turn is shown with that turn only while the turn is under an hour old.
 *   H5  THE REPLAY: a hello, then "what's going on?" two minutes later. The second page still holds the room's posts the
 *       first one showed, marked as already seen, and does not repeat the hello, which is already a turn.
 *   H6  A SEAT WOKEN BY EVERY POST (a channel seat): the posts that were its earlier turns are not repeated as news.
 *
 * Synthetic seats only (ada is human, pip a guest, cora another seat).
 * Must-fail control: on main 51920fdd this file does not load (seenWindow and seenRows do not exist there). With this
 * card's guest-chat.mjs and main's guest-loop.mjs, H2, H3, H5, H7 and H8 are RED. H6 passes there, because main shows
 * no earlier rows to repeat. Each mutation below is RED on its own test:
 * - no turn filter: H5, H6;
 * - no "nothing new" line: H8;
 * - no trim of the earlier rows first: H3;
 * - no notice age: H4;
 * - the second window opened even for a read older than the hour: H1;
 * - the runner not passing the second read: H9;
 * - one read of the whole hour (what the first build, 5c6a0ef9, did): H7 ("not told it was away").
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { newsSince, seenWindow, seenRows, chatWindow } from '../core/guest-chat.mjs';
import { buildMessages, guestOnce } from '../core/guest-loop.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const T = '2026-12-26T21:32:53.000Z';            // the hello, and where the seat last read the board
const T2 = '2026-12-26T21:35:04.000Z';           // "what's going on?", two minutes later
const at = (minBeforeT2) => new Date(Date.parse(T2) - minBeforeT2 * 60_000).toISOString();
const SEEN_LINE = 'From before your last turn (you may have been shown these already):';
const AGENT = { seatKey: 'pip', name: 'pip', residency: 'guest', toolGrants: [], chatBudgetTokens: 8000, model: { model: 'm', protocol: 'openai-completions' } };
const WAKE2 = { kind: 'mention', id: 'q2', author: 'ada', body: "@pip what's going on in the room? who is doing what?", createdAt: T2 };
const card = (n, minBefore, title) => ({ kind: 'card', op: 'update', id: `c${n}`, shortId: n, title, by: 'cora', at: at(minBefore) });
const roomPost = (id, minBefore, title, by = 'cora') => ({ kind: 'conversation', op: 'post', id, title, by, at: at(minBefore) });

test('H1 TWO READS: what is new starts at the last read; the rest of the hour is a second read up to it', () => {
  const now = Date.parse(T2);
  assert.equal(newsSince({ on: true, state: { chatReadAt: T }, wakeCreatedAt: T2, now }), T, 'what is new: from the read, as before');
  assert.deepEqual(seenWindow({ on: true, state: { chatReadAt: T }, wakeCreatedAt: T2, now }), { from: at(60), until: T }, 'a read two minutes ago: the earlier part is the rest of the hour');
  assert.equal(seenWindow({ on: true, state: { chatReadAt: at(180) }, wakeCreatedAt: T2, now }), null, 'a read three hours ago: what is new already covers the hour');
  assert.equal(seenWindow({ on: true, state: {}, wakeCreatedAt: T2, now }), null, 'no read: what is new is the hour, as before');
  assert.equal(seenWindow({ on: false, state: { chatReadAt: T }, wakeCreatedAt: T2, now }), null, 'off: nothing');
  assert.deepEqual(seenWindow({ on: true, state: { chatReadAt: T }, wakeCreatedAt: null, now }), { from: at(60), until: T }, 'a wake with no single message: the hour before now');
  // the second read's rows: before the read, and not already among the new rows
  const got = seenRows([card(1, 40, 'a'), roomPost('n1', 1, 'new'), roomPost('dup', 30, 'dup')], { until: T, fresh: [{ id: 'dup' }] });
  assert.deepEqual(got.map((c) => c.id), ['c1']);
});

test('H2 ALREADY SEEN, MARKED: the earlier rows sit under their own line, below the new ones, with no count', () => {
  const seen = [card(1, 40, 'EARLIER-CARD'), roomPost('e1', 30, 'EARLIER-POST')];
  const m = buildMessages({ agent: AGENT, wake: WAKE2, changes: [roomPost('n1', 1, 'NEW-POST')], seen, chat: { messages: [] } });
  const news = m.at(-2).content;
  const lineAt = news.indexOf(SEEN_LINE);
  assert.ok(lineAt > 0, news);
  assert.ok(news.indexOf('NEW-POST') < lineAt, 'the new row is above the line');
  assert.ok(news.indexOf('EARLIER-POST') > lineAt && news.indexOf('EARLIER-CARD') > lineAt, 'the earlier rows are below it');
  assert.ok(!/Left out|of \d+ posts/.test(news), 'and nothing counts them');
  const off = buildMessages({ agent: AGENT, wake: WAKE2, changes: [roomPost('n1', 1, 'NEW-POST')], seen });
  assert.ok(!off.map((x) => x.content).join('\n').includes(SEEN_LINE), 'not a conversation: the page is today\'s');
});

test('H8 NOTHING NEW IS SAID: no new rows, the earlier hour there, and the page says so instead of an empty list', () => {
  const m = buildMessages({ agent: AGENT, wake: WAKE2, changes: [], seen: [card(1, 40, 'EARLIER-CARD')], chat: { messages: [] } });
  const news = m.at(-2).content;
  assert.match(news, /What changed on the board recently: nothing new since your last turn\.\nFrom before your last turn/, news);
  const none = buildMessages({ agent: AGENT, wake: WAKE2, changes: [], seen: [], chat: { messages: [] } });
  assert.ok(!/nothing new since your last turn/.test(none.map((x) => x.content).join('\n')), 'nothing at all: no line, as before');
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
  const earlier = Array.from({ length: 20 }, (_, i) => card(100 + i, 58 - i, 'E'.repeat(110)));
  const fresh = Array.from({ length: 6 }, (_, i) => card(200 + i, 1.5 - i * 0.2, `NEW-${i}`));
  Object.defineProperties(fresh, { totals: { value: { posts: 0, cards: fresh.length } }, truncated: { value: { posts: false, cards: false } } });
  const agent = { ...AGENT, chatBudgetTokens: 2400 };
  await guestOnce({ ...base(sent, { agent }), changes: () => fresh, seen: earlier, chat: async () => ({ rows: [], posts: {}, cut: null }) });
  const news = sent.at(-1).at(-2).content;
  for (let i = 0; i < 6; i++) assert.ok(news.includes(`NEW-${i}`), `new row ${i} stays`);
  assert.ok(!news.includes('#100:'), 'the oldest earlier row is the one trimmed');
  assert.ok(news.includes(SEEN_LINE), 'some of the earlier hour still fits');
  assert.ok(!/Left out/.test(news), 'trimming the earlier hour is not "left out": every new row is shown');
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
  // what the board holds from the hour before "what's going on?": the earlier part (before the read at the hello) is the
  // second read; what is new since the read is the first
  const seen = [
    roomPost('w1', 50, 'EARLY-UPDATE: the build arc is done and live', 'cora'),
    card(2697, 45, 'ROUTE-CARD moved to done'),
    roomPost('hello', 2.2, '@pip hello, how are you?', 'ada'),
  ];
  const rows = [
    roomPost('r1', 2, 'doing okay, thanks', 'pip'),
    roomPost('n1', 1, 'FRESH-AFTER-HELLO', 'cora'),
    roomPost('q2', 0, WAKE2.body, 'ada'),
  ];
  const turn1 = { id: 'https://scrumboard.local/model-call/t1', agent: 'pip', ok: true, at: T, wake: { kind: 'mention', messageId: 'hello' }, producedPost: 'r1', postedText: 'doing okay, thanks', toolHops: [] };
  const rec = { rows: [turn1], posts: { hello: { id: 'hello', author: 'ada', body: '@pip hello, how are you?', createdAt: at(2.2) } }, cut: null };
  await guestOnce({ ...base(sent), changes: () => rows, seen, chat: async () => rec });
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
  const seen = [roomPost('p1', 20, 'FIRST-ROOM-POST', 'ada'), roomPost('p2', 10, 'SECOND-ROOM-POST', 'ada')];
  const rows = [card(7, 5, 'A-CARD'), roomPost('p3', 0, 'third', 'ada')];
  const turn = (n, ids, atIso) => ({ id: `https://scrumboard.local/model-call/t${n}`, agent: 'cora', ok: true, at: atIso, wake: { kind: 'channel', messageId: ids[0], messageIds: ids }, producedPost: `r${n}`, postedText: `reply ${n}`, toolHops: [] });
  const rec = { rows: [turn(1, ['p1'], at(19)), turn(2, ['p2'], at(9))], posts: { p1: { id: 'p1', author: 'ada', body: 'FIRST-ROOM-POST', createdAt: at(20) }, p2: { id: 'p2', author: 'ada', body: 'SECOND-ROOM-POST', createdAt: at(10) } }, cut: null };
  await guestOnce({ ...base(sent, { agent, wake }), changes: () => rows, seen, chat: async () => rec });
  const page = sent.at(-1);
  const text = page.map((m) => m.content).join('\n');
  assert.equal(text.split('FIRST-ROOM-POST').length - 1, 1, 'the first post is on the page once, as its turn');
  assert.equal(text.split('SECOND-ROOM-POST').length - 1, 1, 'the second too');
  assert.match(page.at(-2).content, /A-CARD/, 'the rest of the hour is still news');
});

test('H7 THE COUNT IS ONLY FOR WHAT IS NEW: read 80 s ago, three new rows, a busy hour behind them: not "away", nothing "left out"', async () => {
  const sent = [];
  const agent = { ...AGENT, seatKey: 'cora', name: 'cora', toolGrants: ['missed_list'] };
  const wake = { kind: 'mention', id: 'q9', author: 'ada', body: '@cora a question', createdAt: T2 };
  // the first read (since the last read, 80 s ago): three rows, and the board's totals for that window
  const fresh = [roomPost('f1', 1.2, 'FRESH-1', 'ada'), card(9, 1, 'FRESH-CARD'), roomPost('q9', 0, '@cora a question', 'ada')];
  Object.defineProperties(fresh, { totals: { value: { posts: 2, cards: 1 } }, truncated: { value: { posts: false, cards: false } } });
  // the second read: a busy hour of posts before that read
  const seen = Array.from({ length: 49 }, (_, i) => roomPost(`b${i}`, 59 - i, `busy ${i}`, 'ada'));
  await guestOnce({ ...base(sent, { agent, wake }), changes: () => fresh, seen, asks: async () => ({ items: [], named: { count: 0 } }), chat: async () => ({ rows: [], posts: {}, cut: null }) });
  const news = sent.at(-1).at(-2).content;
  assert.ok(news.includes('FRESH-1') && news.includes('FRESH-CARD'), news);
  assert.ok(!/while you were away/.test(news), 'not told it was away');
  assert.ok(!/Left out|of 49 posts|47 of/.test(news), 'nothing counted as left out');
  assert.ok(news.includes(SEEN_LINE), 'the hour is there, marked');
});

async function api(base, method, p, body) {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  let j = null; try { j = await r.json(); } catch { /* none */ }
  return { status: r.status, body: j };
}
function vendor() {
  const calls = []; let n = 0;
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      calls.push(JSON.parse(raw)); n += 1;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `PIP-REPLY-${n}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ calls, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}
function runOnce(env, seat) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', seat], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

test('H9 SEAM: the real runner, twice: a post from before the first wake is on the second page, marked', { timeout: 60000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const v = await vendor();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'news-hour-2705-'));
  try {
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model, residency: 'guest', by: 'ada' })).status, 201);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { chatBudgetTokens: 6000, by: 'ada' })).status, 200);
    const env = { SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
    await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'cora', body: 'ROOM-NEWS-BEFORE-THE-HELLO' });
    await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '@pip HELLO-QUESTION' });
    let r = await runOnce(env, 'pip'); assert.equal(r.code, 0, r.err + r.out);
    await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'cora', body: 'ROOM-NEWS-AFTER-THE-HELLO' });
    await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: "@pip WHAT'S-GOING-ON" });
    r = await runOnce(env, 'pip'); assert.equal(r.code, 0, r.err + r.out);
    assert.equal(v.calls.length, 2, 'two wakes, two calls');
    const m = v.calls[1].messages;
    const news = m.at(-2).content;
    const lineAt = news.indexOf(SEEN_LINE);
    assert.ok(lineAt > 0, `the second page marks the earlier part of the hour: ${news}`);
    assert.ok(news.indexOf('ROOM-NEWS-BEFORE-THE-HELLO') > lineAt, 'the post from before the first wake is below the line');
    assert.ok(news.indexOf('ROOM-NEWS-AFTER-THE-HELLO') >= 0 && news.indexOf('ROOM-NEWS-AFTER-THE-HELLO') < lineAt, 'what is new since is above it');
    assert.ok(!news.includes('HELLO-QUESTION'), 'the first question is a turn, not news');
    assert.equal(m.filter((x) => /HELLO-QUESTION/.test(String(x.content))).length, 1, 'it is on the page once, as its turn');
  } finally { await v.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

