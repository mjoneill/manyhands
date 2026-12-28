/**
 * #2656 — A GUEST SEAT'S CHAT PAGE, from what the board already holds.
 *
 *   S1  CAN SEE BACK TO: the line goes above the oldest turn the newest wake was shown (its record's `chat.shown`, counted
 *       by the window's own turn rule), and says the time; with not enough loaded it says so, never marks the wrong turn.
 *   S2  HOW FULL: one model call → the model's own prompt count against the budget; a wake that looked things up (its
 *       tokensIn summed over every call) → the runner's page estimate, said to be an estimate.
 *   S3  REDACTED SHOWS NO TEXT: a redacted question shows "redacted" and none of its words; a reply whose text the record
 *       no longer holds says so, and is not shown as "no reply".
 *   S4  SHOWN, NEVER RUN: hostile text in a post, a reply and a lookup's arguments reaches the page only as textContent.
 *   S5  UNREADABLE IS SAID: a post that could not be read, and a wake whose earlier turns could not be read.
 *   S6  OFF: a seat with the conversation off gets the page, and it says each wake starts from a blank page.
 *   S7  THE RECORD: a call's `chat` summary is stored bounded (counts, the cut's id and time, never text), read back;
 *       `before` pages strictly older; `page=1` is not a budget read (spent null); a bad `before` is a 400.
 *   S8  THE GRAPH READ PAGES IN THE QUERY: with model calls in the graph, `page=1&limit=N&before=` returns the N newest
 *       rows before that time, read with ORDER BY + LIMIT, not the seat's whole ledger.
 *   S9  THE RUNNER RECORDS IT: a real guestOnce wake with the conversation on leaves `chat` on its ledger row, pageTokens included.
 *
 * Synthetic seats only (ada is human, pip is a resident agent).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { chatView, viewLine, chatTurn, seatStatus } from '../core/seat-chat-view.mjs';
import { renderTurn, renderGauge } from '../core/seat-chat-render.mjs';
import { modelCallsQuery } from '../core/unit3-graph.mjs';
import { guestOnce } from '../core/guest-loop.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const AGENT = { seatKey: 'pip', name: 'pip', chatBudgetTokens: 8000, maxHops: 4 };
const at = (m) => `2026-12-25T10:${String(m).padStart(2, '0')}:00.000Z`;
const row = (n, extra = {}) => ({
  id: `https://scrumboard.local/model-call/call-${n}`, agent: 'pip', ok: true, at: at(n),
  wake: { kind: 'mention', messageId: `p${n}` }, producedPost: `r${n}`, postedText: `reply ${n}`, toolHops: [], ...extra,
});
const posts = (ns) => Object.fromEntries(ns.map((n) => [`p${n}`, { id: `p${n}`, author: 'ada', body: `question ${n}`, createdAt: at(n) }]));

test('S1 CAN SEE BACK TO: the line sits above the oldest turn the newest wake was shown, by the window\'s own rule', () => {
  // five earlier wakes; 3 posted a reply but answered no message (a tick), so by the window's rule it is not a turn,
  // and 5 failed; then the newest wake, which was shown 2
  const rows = [row(1), row(2), row(3, { wake: { kind: 'tick', messageId: null } }), row(4), row(5, { ok: false, producedPost: null, postedText: null }), row(6, { chat: { state: 'read', shown: 2, dropped: 0, tokens: 300, historyBudget: 3000 } })];
  const v = chatView({ rows: [...rows].reverse(), posts: posts([1, 2, 3, 4, 5, 6]), agent: AGENT });
  assert.equal(v.view.fromTurnId, row(2).id, 'the two newest earlier TURNS are 2 and 4 (3 answered nothing, 5 failed), so the view begins at 2');
  assert.equal(viewLine('pip', v.view, v.mode), `pip can see back to ${at(2)}: 2 earlier turns.`);
  // only one earlier turn loaded so far, but the wake was shown 2: say so, never mark the loaded one as the start
  const thin = chatView({ rows: [row(5), row(6, { chat: { state: 'read', shown: 2, dropped: 0, tokens: 300, historyBudget: 3000 } })], posts: posts([5, 6]), agent: AGENT });
  assert.equal(thin.view.fromTurnId, null);
  assert.match(viewLine('pip', thin.view, thin.mode), /older than this page has loaded/);
  const none = chatView({ rows: [row(5), row(6, { chat: { state: 'read', shown: 0, dropped: 3, tokens: 0, historyBudget: 3000 } })], posts: posts([5, 6]), agent: AGENT });
  assert.match(viewLine('pip', none.view, none.mode), /could see none of its earlier turns/);
});

test('S2 HOW FULL: one call is the model\'s count; a tool loop\'s summed tokensIn is not the page, so the estimate is used and said', () => {
  const one = chatView({ rows: [row(1, { tokensIn: 6000, modelCalls: 1, chat: { state: 'read', shown: 0, dropped: 0, tokens: 0, historyBudget: 3000, pageTokens: 5800 } })], posts: posts([1]), agent: AGENT });
  assert.deepEqual([one.fullness.pageTokens, one.fullness.pct, one.fullness.estimated], [6000, 75, false]);
  const loop = chatView({ rows: [row(1, { tokensIn: 19_500, modelCalls: 3, chat: { state: 'read', shown: 0, dropped: 0, tokens: 0, historyBudget: 3000, pageTokens: 6100 } })], posts: posts([1]), agent: AGENT });
  assert.deepEqual([loop.fullness.pageTokens, loop.fullness.pct, loop.fullness.estimated], [6100, 76, true], 'not 19,500 of 8,000 (244%)');
  const g = renderGauge(fakeDoc(), loop, { name: 'pip' });
  assert.match(textOf(g), /about 6,100 tokens, estimated; the page is built to about 8,000/);
  const blind = chatView({ rows: [row(1, { tokensIn: 19_500, modelCalls: 3 })], posts: posts([1]), agent: AGENT });
  assert.equal(blind.fullness.pageTokens, null, 'no estimate on the record and several calls: not recorded, never the sum');
});

test('S3 REDACTED SHOWS NO TEXT: the question is "redacted", and a reply whose text is gone says so', () => {
  const tomb = { p1: { id: 'p1', postSeq: 9, redacted: true, body: null } };
  const t = chatTurn(row(1, { postedText: null }), tomb, AGENT);
  assert.equal(t.asked[0].redacted, true);
  const text = textOf(renderTurn(fakeDoc(), t, { name: 'pip' }));
  assert.match(text, /This post was redacted\./);
  assert.ok(!/question 1/.test(text), 'none of its words');
  assert.match(text, /a reply was posted; its text isn't on the record/);
  assert.ok(!/no reply was posted/.test(text), 'a removed reply is not "no reply"');
});

test('S4 SHOWN, NEVER RUN: hostile text in a post, a reply and a lookup argument reaches the page as text only', () => {
  const evil = '<img src=x onerror="globalThis.PWNED=1"><script>globalThis.PWNED=2</script>';
  const p = { p1: { id: 'p1', author: '<b>ada</b>', body: evil, createdAt: at(1) } };
  const t = chatTurn(row(1, { postedText: evil, toolHops: [{ id: 'h', name: '<i>card_get</i>', arguments: { id: evil }, ok: true, rowCount: 1 }] }), p, AGENT);
  const doc = fakeDoc();
  const node = renderTurn(doc, t, { name: '<u>pip</u>' });
  assert.equal(doc.htmlWrites, 0, 'nothing was ever written as HTML');
  const texts = allText(node);
  assert.ok(texts.includes(evil), 'the post and the reply are shown exactly, as text');
  assert.ok(texts.includes(`id: ${evil}`), 'the lookup argument is shown exactly, as text');
  assert.ok(texts.includes('<i>card_get</i>') && texts.includes('<b>ada</b>'), 'names too');
});

test('S5 UNREADABLE IS SAID: a post that could not be read, and a wake whose earlier turns could not be read', () => {
  const t = chatTurn(row(1), {}, AGENT);
  assert.equal(t.asked[0].unreadable, true);
  assert.match(textOf(renderTurn(fakeDoc(), t)), /could not be read/);
  const v = chatView({ rows: [row(1, { chat: { state: 'unreadable', shown: 0, dropped: 0, tokens: 0, cut: null } })], posts: posts([1]), agent: AGENT });
  assert.match(viewLine('pip', v.view, v.mode), /earlier turns could not be read, so pip saw none of them/);
});

test('S11 WAITING: a message waiting for the seat says when, in the page’s own time format, and a turn in progress says so', () => {
  const t = seatStatus({ mentions: [{ createdAt: '2026-12-25T10:05:00.000Z' }], newestAt: at(1), fmt: (x) => `<${x}>` });
  assert.deepEqual([t.state, t.text], ['waiting', '1 message waiting since <2026-12-25T10:05:00.000Z>']);
  assert.equal(seatStatus({ deliveries: [{ state: 'turn-started' }], mentions: [] }).state, 'working');
  assert.equal(seatStatus({ mentions: [{ createdAt: at(0) }], newestAt: at(1) }).state, 'idle', 'a mention older than the newest wake was answered');
});

test('S6 OFF: the page works for a seat with the conversation off and says each wake starts blank', () => {
  const v = chatView({ rows: [row(1)], posts: posts([1]), agent: { seatKey: 'pip' } });
  assert.equal(v.mode, 'fresh-page');
  assert.equal(v.turns.length, 1, 'its wakes are still shown');
  assert.equal(viewLine('pip', v.view, v.mode), 'pip has no conversation: each wake starts from a blank page.');
});

const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(40000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const CHAT_IN = { state: 'read', shown: 3, dropped: 2, tokens: 812, historyBudget: 4100, pageTokens: 7012, cut: { id: 'https://scrumboard.local/model-call/c-9', at: '2026-12-25T09:00:00.000Z' },
  messages: [{ role: 'user', content: 'SECRET-TEXT-NEVER-STORED' }] };
const CHAT_OUT = { state: 'read', shown: 3, dropped: 2, tokens: 812, historyBudget: 4100, pageTokens: 7012, cut: { id: 'https://scrumboard.local/model-call/c-9', at: '2026-12-25T09:00:00.000Z' } };
let rq = 0; const RID = () => `s2656-${process.pid}-${Date.now().toString(36)}-${++rq}`.slice(0, 64);
const seed = (base, n, extra = {}) => api(base, 'POST', '/api/model-calls', { by: 'pip', agent: 'pip', model: 'fake', ok: true, at: at(n), requestId: RID(), ...extra });

async function recordChecks(base) {
  for (const n of [1, 2, 3, 4]) { const r = await seed(base, n, n === 4 ? { chat: CHAT_IN } : {}); assert.ok(r.status === 200 || r.status === 201, `${r.status} ${r.text.slice(0, 200)}`); }
  const page = await api(base, 'GET', '/api/model-calls?agent=pip&page=1&limit=2');
  assert.equal(page.status, 200, page.text.slice(0, 200));
  assert.deepEqual(page.body.calls.map((c) => c.at), [at(4), at(3)], 'the two newest, newest first');
  assert.equal(page.body.spent, null, 'a page is not a budget read');
  assert.deepEqual(page.body.calls[0].chat, CHAT_OUT, 'the summary reads back bounded: counts, the cut, no text');
  assert.ok(!page.text.includes('SECRET-TEXT-NEVER-STORED'), 'text sent inside chat is not stored');
  const older = await api(base, 'GET', `/api/model-calls?agent=pip&page=1&limit=2&before=${encodeURIComponent(at(3))}`);
  assert.deepEqual(older.body.calls.map((c) => c.at), [at(2), at(1)], 'strictly before');
  const budget = await api(base, 'GET', '/api/model-calls?agent=pip&limit=1');
  assert.equal(budget.body.calls.length, 1, 'a limited read returns at most the limit');
  assert.equal(budget.body.spent, null, 'a limited read is not a budget read, page or not (#2770)');
  assert.equal((await api(base, 'GET', '/api/model-calls?agent=pip&before=not%20a%20time')).status, 400);
}

test('S7 THE RECORD (document store): bounded chat summary, before, page=1', { timeout: 60000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  try { await recordChecks(srv.baseUrl); } finally { await srv.stop(); }
});

const ROSTER_FILE = path.join(os.tmpdir(), `s2656-roster-${process.pid}.json`);
test.after(() => fs.rmSync(ROSTER_FILE, { force: true }));
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, pip: { name: 'Pip', glyph: 'p', color: '#c4a07c' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
test('S8 THE GRAPH READ PAGES IN THE QUERY: same answers with model calls in the graph, and the query carries ORDER BY + LIMIT', { skip: HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)', timeout: 240000 }, async () => {
  const q = modelCallsQuery({ agent: 'pip', before: at(3), limit: 2 });
  assert.match(q, /FILTER\(\?at < "2026-12-25T10:03:00\.000Z"\)/);
  assert.match(q, /ORDER BY DESC\(\?at\) DESC\(\?c\) LIMIT 2 \}/);   // #2693: the limit is in the inner sort, on ?c ?at
  assert.ok(!/LIMIT/.test(modelCallsQuery({ agent: 'pip' })), 'CONTROL: a read with no limit is unchanged');
  const dsid = 's2656-test';
  const store = tmpStore('s2656-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const rest = await startRestServer({ board: makeBoardFixture({ cards: [] }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' } });
  try { await recordChecks(rest.baseUrl); } finally { await rest.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
});

test('S9 THE RUNNER RECORDS IT: a wake with the conversation on leaves its window, page size included, on the ledger row', async () => {
  const ledger = [];
  const ledgerFile = path.join(os.tmpdir(), `s9-${process.pid}.jsonl`);
  const callModel = async () => ({ text: 'hello back', stopReason: 'stop', usage: { promptTokens: 900, completionTokens: 3 } });
  const r = await guestOnce({
    agent: { seatKey: 'pip', name: 'pip', residency: 'resident', model: { model: 'fake', protocol: 'openai-completions' }, prompt: 'You are pip.', chatBudgetTokens: 8000, toolGrants: [] },
    wake: { kind: 'mention', id: 'pNEW', author: 'ada', body: '@pip hi', createdAt: at(9) },
    callModel, post: async () => ({ id: 'rNEW' }), ledgerFile, ledgerSink: async (x) => { ledger.push(x); }, memories: async () => [],
    chat: async () => ({ rows: [row(1)], posts: posts([1]), cut: null }),
  });
  fs.rmSync(ledgerFile, { force: true });
  const rec = (r?.ledger ?? ledger.at(-1))?.chat;
  assert.ok(rec, `the row carries chat (${JSON.stringify(Object.keys(r?.ledger ?? ledger.at(-1) ?? {}))})`);
  assert.equal(rec.shown, 1);
  assert.ok(Number.isInteger(rec.pageTokens) && rec.pageTokens > 0, `pageTokens recorded (${rec.pageTokens})`);
  assert.ok(rec.pageTokens <= 8000 && rec.historyBudget < 8000);
});

// ---- a document that refuses HTML: every write must be textContent ----
function fakeDoc() {
  const doc = { htmlWrites: 0 };
  doc.createElement = (tag) => {
    const n = { tagName: tag, children: [], className: '', dataset: {}, style: {}, _text: '' };
    Object.defineProperty(n, 'textContent', { get() { return n._text + n.children.map((c) => c.textContent).join(''); }, set(v) { n._text = String(v); n.children = []; } });
    Object.defineProperty(n, 'innerHTML', { get() { return ''; }, set() { doc.htmlWrites++; throw new Error('innerHTML written'); } });
    n.insertAdjacentHTML = () => { doc.htmlWrites++; throw new Error('insertAdjacentHTML'); };
    n.append = (...cs) => { n.children.push(...cs); };
    n.setAttribute = () => {};
    return n;
  };
  return doc;
}
const textOf = (n) => n.textContent;
const allText = (n) => [n._text, ...n.children.flatMap(allText)].filter(Boolean);

// S10 — THE REAL PAGE, in a real browser, on an isolated server: a hostile post renders inert, a new call appears with
// no refresh (reply included), and an unreadable record is said, never shown as an empty chat.
import { withBrowserServer } from './helpers/harness.mjs';
const PWN = 'x"><img data-pwn="1" src=q onerror="window.__pwned=(window.__pwned||0)+1">';
test('S10 THE PAGE: hostile text is inert, a new turn appears without a refresh, and an unreadable record is said', { timeout: 120000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const base = server.baseUrl;
    assert.equal((await api(base, 'POST', '/api/agents', { by: 'ada', seatKey: 'pip', prompt: 'You are pip.', name: 'Pip', model: { model: 'm', protocol: 'openai-completions' }, residency: 'guest' })).status, 201);
    const q1 = await api(base, 'POST', '/api/conversations', { author: 'ada', body: `@pip **BOLDWORD** ${PWN}` });
    assert.equal(q1.status, 201, q1.text.slice(0, 200));
    const r1 = await api(base, 'POST', '/api/conversations', { author: 'pip', body: `first reply ${PWN}` });
    assert.equal((await seed(base, 1, { at: new Date(Date.now() - 60000).toISOString(), wake: { kind: 'mention', messageId: q1.body.id }, producedPost: r1.body.id, postedText: `first reply ${PWN}`,
      toolHops: [{ id: 'h1', name: 'card_get', arguments: { id: PWN }, ok: true, rowCount: 1 }] })).status, 201);
    const page = await browser.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(`${base}/seat-chat.html?seat=pip`, { waitUntil: 'networkidle0' });
    page.on('console', (m) => errors.push('console: ' + m.text()));
    try { await page.waitForSelector('.sc-turn', { timeout: 8000 }); } catch (e) { throw new Error('no turns: ' + JSON.stringify({ err: await page.$eval('#err', (n) => n.textContent), status: await page.$eval('#status', (n) => n.textContent), turns: await page.$eval('#turns', (n) => n.textContent), errors })); }
    assert.equal(await page.evaluate(() => window.__pwned || 0), 0, 'no injected handler ran');
    assert.equal(await page.$$eval('[data-pwn]', (n) => n.length), 0, 'no injected element exists');
    const body = await page.$eval('#turns', (n) => n.textContent);
    assert.ok(body.includes(PWN), 'the hostile text is shown, as text');
    assert.equal(await page.$eval('#turns strong', (n) => n.textContent), 'BOLDWORD', 'bold reads as it does in the room (the room\'s escape-first renderer)');
    await page.$eval('.sc-turn details', (d) => { d.open = true; d.closest('.sc-turn').__sameNode = true; });
    await page.setViewport({ width: 400, height: 500 });
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    const top = await page.$eval('#top', (n) => { const r = n.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, title: n.textContent }; });
    assert.ok(top.top >= 0 && top.top < 5 && top.bottom > 0, `the top stays in view at the bottom of the page (${JSON.stringify(top)})`);
    assert.match(top.title, /Pip/);
    // a new mention answered while the page is open
    const q2 = await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@pip SECOND-QUESTION' });
    const r2 = await api(base, 'POST', '/api/conversations', { author: 'pip', body: 'SECOND-REPLY' });
    assert.equal((await seed(base, 2, { at: new Date().toISOString(), wake: { kind: 'mention', messageId: q2.body.id }, producedPost: r2.body.id, postedText: 'SECOND-REPLY' })).status, 201);
    await page.waitForFunction(() => document.querySelectorAll('.sc-turn').length === 2 && document.getElementById('turns').textContent.includes('SECOND-REPLY'), { timeout: 20000 });
    assert.ok((await page.$eval('#turns', (n) => n.textContent)).includes('SECOND-QUESTION'), 'the question that woke it, too');
    assert.equal(await page.$eval('.sc-turn details', (d) => d.open), true, 'the details a reader opened are still open');
    assert.equal(await page.$eval('.sc-turn', (n) => n.__sameNode === true), true, 'and it is the same element: a new turn redraws nothing already drawn');
    assert.equal(await page.evaluate(() => performance.getEntriesByType('navigation').length), 1, 'no reload happened');
    assert.deepEqual(errors, []);
    // unreadable: the record answers an error; the page says so and keeps what it had, never an empty chat
    await page.setRequestInterception(true);
    page.on('request', (r) => (r.url().includes('/api/model-calls') ? r.respond({ status: 503, contentType: 'application/json', body: '{"error":"down"}' }) : r.continue()));
    await page.waitForFunction(() => /record could not be read/.test(document.getElementById('err').textContent), { timeout: 20000 });
    assert.equal(await page.$$eval('.sc-turn', (n) => n.length), 2, 'the turns it had are still shown');
    const fresh = await browser.newPage();
    await fresh.setRequestInterception(true);
    fresh.on('request', (r) => (r.url().includes('/api/model-calls') ? r.respond({ status: 503, contentType: 'application/json', body: '{"error":"down"}' }) : r.continue()));
    await fresh.goto(`${base}/seat-chat.html?seat=pip`, { waitUntil: 'networkidle0' });
    assert.match(await fresh.$eval('#err', (n) => n.textContent), /record could not be read/);
    assert.ok(!/There are no wakes on the record/.test(await fresh.$eval('#turns', (n) => n.textContent)), 'never "no wakes" when it could not read');
  }, { launch: { headless: 'new' } });
});

// S12 — CATCH UP, NEVER SKIP (review of 27067223): more than a page of new wakes between two ticks (a hidden tab, a busy
// hour) all appear, oldest to newest, with none missing from the middle.
test('S12 CATCH UP: 45 wakes landing between two ticks all appear, none skipped from the middle', { timeout: 120000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const base = server.baseUrl;
    assert.equal((await api(base, 'POST', '/api/agents', { by: 'ada', seatKey: 'pip', prompt: 'You are pip.', name: 'Pip', model: { model: 'm', protocol: 'openai-completions' }, residency: 'guest' })).status, 201);
    const t0 = Date.now() - 3_600_000;
    const iso = (k) => new Date(t0 + k * 1000).toISOString();
    assert.equal((await seed(base, 0, { at: iso(0), postedText: 'TURN-000' })).status, 201);
    const page = await browser.newPage();
    await page.goto(`${base}/seat-chat.html?seat=pip`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.sc-turn');
    // 45 new wakes, more than two pages of 20, all at once
    for (let k = 1; k <= 45; k++) assert.equal((await seed(base, k, { at: iso(k), postedText: `TURN-${String(k).padStart(3, '0')}` })).status, 201);
    await page.waitForFunction(() => document.querySelectorAll('.sc-turn').length === 46, { timeout: 30000 }).catch(() => {});
    const shown = await page.$$eval('.sc-turn .sc-reply .sc-body', (ns) => ns.map((n) => n.textContent.trim()));
    const want = Array.from({ length: 46 }, (_, k) => `TURN-${String(k).padStart(3, '0')}`);
    assert.deepEqual(shown, want, 'every wake, in order, none missing from the middle');
  }, { launch: { headless: 'new' } });
});

// S13 — A FAILED PAGE KEEPS ITS PLACE (audit of 85bdef3b): the catch-up's second page answers 503 once; the gap is
// still recorded, and the next tick fills it. All 46 appear.
test('S13 A FAILED PAGE KEEPS ITS PLACE: the second catch-up page fails once, and every wake still appears', { timeout: 120000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const base = server.baseUrl;
    assert.equal((await api(base, 'POST', '/api/agents', { by: 'ada', seatKey: 'pip', prompt: 'You are pip.', name: 'Pip', model: { model: 'm', protocol: 'openai-completions' }, residency: 'guest' })).status, 201);
    const t0 = Date.now() - 3_600_000;
    const iso = (k) => new Date(t0 + k * 1000).toISOString();
    assert.equal((await seed(base, 0, { at: iso(0), postedText: 'TURN-000' })).status, 201);
    const page = await browser.newPage();
    await page.goto(`${base}/seat-chat.html?seat=pip`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.sc-turn');
    let failed = 0;
    await page.setRequestInterception(true);
    page.on('request', (r) => {
      const u = r.url();
      // the first catch-up page that pages back through the gap (it carries both since and before) fails once
      if (u.includes('/api/model-calls') && u.includes('since=') && u.includes('before=') && failed === 0) { failed++; return r.respond({ status: 503, contentType: 'application/json', body: '{"error":"briefly away"}' }); }
      return r.continue();
    });
    for (let k = 1; k <= 45; k++) assert.equal((await seed(base, k, { at: iso(k), postedText: `TURN-${String(k).padStart(3, '0')}` })).status, 201);
    await page.waitForFunction(() => document.querySelectorAll('.sc-turn').length === 46, { timeout: 30000 }).catch(() => {});
    assert.equal(failed, 1, 'CONTROL: the failure really happened, on a page inside the gap');
    const shown = await page.$$eval('.sc-turn .sc-reply .sc-body', (ns) => ns.map((n) => n.textContent.trim()));
    assert.deepEqual(shown, Array.from({ length: 46 }, (_, k) => `TURN-${String(k).padStart(3, '0')}`), 'every wake, in order, after the next tick');
  }, { launch: { headless: 'new' } });
});
