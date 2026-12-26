/**
 * #2660 — THE BOX ON A GUEST'S CHAT PAGE. Someone types at the bottom of the seat's page, presses Enter, and the line is in
 * the chat at once, waiting for the seat; the seat's answer appears under it through the page's own refresh.
 *
 *   B1  THE WORDS (pure): a waiting line says it waits (and how many tries it has had); a chosen silence reads "read, no
 *       reply"; a closed line reads "couldn't be answered, tried 3 times"; a chat wake the seat declined reads "read, no
 *       reply", never the token; a taken-out chat message reads as taken out, never its text.
 *   B2  THE PAGE: the box says who can read the chat and how a message is taken out; Enter sends; the line shows at once as
 *       waiting and is stored with the chosen writer as its author; hostile text in it is inert; when the seat answers, the
 *       turn shows the line and the reply, and nothing is waiting.
 *   B3  OFF: a seat whose box is not turned on says so, and there is no box to type in.
 *   B4  A SEND THAT FAILS says it was not sent and keeps the text in the box.
 *
 * Without a python with pyoxigraph the page rows are SKIPPED (the chat lives in the graph), and a skip is NOT a pass.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chatTurn, chatLineLabel, chatPost } from '../core/seat-chat-view.mjs';
import { withBrowserServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const ROSTER_FILE = path.join(os.tmpdir(), `b2660-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human' }, pip: { name: 'Pip', glyph: 'p', color: '#c4a07c' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
after(() => { try { fs.unlinkSync(ROSTER_FILE); } catch { /* gone */ } });
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(40000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};

test('B1 THE WORDS: waiting, tries, read with no reply, closed, declined, taken out', () => {
  assert.equal(chatLineLabel({ state: 'waiting', tries: 0 }, 'Pip'), 'waiting for Pip');
  assert.equal(chatLineLabel({ state: 'waiting', tries: 1 }, 'Pip'), 'waiting for Pip · tried once');
  assert.equal(chatLineLabel({ state: 'waiting', tries: 2 }, 'Pip'), 'waiting for Pip · tried 2 times');
  assert.equal(chatLineLabel({ state: 'silent', tries: 0 }, 'Pip'), 'read, no reply');
  assert.equal(chatLineLabel({ state: 'closed', tries: 3 }, 'Pip'), "couldn't be answered, tried 3 times");
  assert.equal(chatLineLabel({ state: 'replied', tries: 0 }, 'Pip'), null, 'an answered line needs no label: its reply is under it');
  const declined = chatTurn({ id: 'c1', at: 't', ok: true, withheldReason: 'standalone-no-reply', wake: { kind: 'chat', messageIds: ['m1'] } }, { m1: { id: 'm1', author: 'ada', body: 'hi', createdAt: 't', chat: true } });
  assert.equal(declined.none, 'read, no reply', 'a chat wake the seat declined reads as read, never as its token');
  const failed = chatTurn({ id: 'c2', at: 't', ok: false, error: 'empty reply', wake: { kind: 'chat', messageIds: ['m1'] } }, {});
  assert.match(failed.none, /not answered this time: empty reply/);
  const room = chatTurn({ id: 'c3', at: 't', ok: true, withheldReason: 'standalone-no-reply', wake: { kind: 'mention', messageId: 'p1' } }, {});
  assert.equal(room.none, 'no reply: standalone-no-reply', 'a room wake keeps its own wording (#2661 owns that)');
  assert.equal(chatPost('m2', { m2: { id: 'm2', redacted: true, chat: true, body: null } }).text, 'This message was taken out.');
});

async function withChatPage(body) {
  const dsid = `b2660-${process.pid}-${Date.now()}`; const store = tmpStore('b2660-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  try {
    await withBrowserServer(async ({ server, browser }) => {
      const base = server.baseUrl;
      assert.equal((await api(base, 'POST', '/api/agents', { by: 'ada', seatKey: 'pip', prompt: 'You are pip.', name: 'Pip', model: { model: 'm', protocol: 'openai-completions' }, residency: 'guest' })).status, 201);
      await body({ base, browser });
    }, { launch: { headless: 'new' }, server: { env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' } } });
  } finally { await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
}
const PWN = 'x"><img data-pwn="1" src=q onerror="window.__pwned=(window.__pwned||0)+1">';

test('B2 THE PAGE: the box, Enter sends, the line waits at once, and the answer appears under it', { skip: SKIP, timeout: 180000 }, () => withChatPage(async ({ base, browser }) => {
  assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', chatBox: true })).status, 200);
  const page = await browser.newPage();
  const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`${base}/seat-chat.html?seat=pip`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('#say', { timeout: 8000 });
  const note = await page.$eval('#boxnote', (n) => n.textContent);
  assert.match(note, /who can read/i); assert.match(note, /never shown in the room/i); assert.match(note, /taken out/i);
  assert.equal(await page.$eval('#writeas', (s) => s.value), 'ada', 'the writer defaults to a person on the roster, not the seat');
  await page.type('#say', `hello pip **BOLD** ${PWN}`);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => /waiting for Pip/.test(document.getElementById('waiting').textContent), { timeout: 8000 });
  assert.equal(await page.$eval('#say', (n) => n.value), '', 'the box is cleared once it is sent');
  assert.equal(await page.evaluate(() => window.__pwned || 0), 0, 'no injected handler ran');
  assert.equal(await page.$$eval('[data-pwn]', (n) => n.length), 0, 'no injected element exists');
  const chat = (await api(base, 'GET', '/api/seats/pip/chat')).body.messages;
  assert.equal(chat.length, 1); assert.equal(chat[0].author, 'ada'); assert.match(chat[0].body, /hello pip/);
  // the seat answers (as its runner does: the reply names the line, the call row names the reply)
  const reply = await api(base, 'POST', '/api/seats/pip/chat', { by: 'pip', body: 'PIP-ANSWERS', answers: [chat[0].id] });
  assert.equal(reply.status, 201);
  assert.equal((await api(base, 'POST', '/api/model-calls', { by: 'pip', agent: 'pip', model: 'fake', ok: true, at: new Date().toISOString(), requestId: `rq-b2-${Date.now()}`,
    wake: { kind: 'chat', messageId: `chat:${chat[0].id}`, messageIds: [chat[0].id] }, producedPost: reply.body.id, postedText: 'PIP-ANSWERS' })).status, 201);
  await page.waitForFunction(() => document.getElementById('turns').textContent.includes('PIP-ANSWERS'), { timeout: 20000 });
  const turns = await page.$eval('#turns', (n) => n.textContent);
  assert.match(turns, /hello pip/, 'the turn shows the line');
  assert.equal(await page.$eval('#turns strong', (n) => n.textContent), 'BOLD', 'in the room\'s own renderer');
  await page.waitForFunction(() => !/waiting for Pip/.test(document.getElementById('waiting').textContent), { timeout: 20000 });
  assert.deepEqual(errors, []);
}));

test('B3 OFF: the page says the box is not turned on, and there is nothing to type in', { skip: SKIP, timeout: 180000 }, () => withChatPage(async ({ base, browser }) => {
  const page = await browser.newPage();
  await page.goto(`${base}/seat-chat.html?seat=pip`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => /isn't turned on/.test(document.getElementById('boxnote').textContent), { timeout: 8000 });
  assert.equal(await page.$eval('#say', (n) => n.offsetParent === null), true, 'no box to type in');
  assert.equal(await page.$eval('#send', (f) => f.hidden), true);
}));

test('B4 A SEND THAT FAILS says so, and keeps the text', { skip: SKIP, timeout: 180000 }, () => withChatPage(async ({ base, browser }) => {
  assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', chatBox: true })).status, 200);
  const page = await browser.newPage();
  await page.goto(`${base}/seat-chat.html?seat=pip`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('#say', { timeout: 8000 });
  await page.setRequestInterception(true);
  page.on('request', (r) => (r.method() === 'POST' && r.url().includes('/chat') ? r.respond({ status: 503, contentType: 'application/json', body: '{"error":"the graph could not be written"}' }) : r.continue()));
  await page.type('#say', 'this will not go');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => /not sent/i.test(document.getElementById('senderr').textContent), { timeout: 8000 });
  assert.equal(await page.$eval('#say', (n) => n.value), 'this will not go', 'the text is kept');
  assert.equal((await api(base, 'GET', '/api/seats/pip/chat')).body.messages.length, 0);
}));

test('B5 ENTER TWICE FAST SENDS ONCE: a second Enter while the first is on its way sends nothing', { skip: SKIP, timeout: 180000 }, () => withChatPage(async ({ base, browser }) => {
  assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', chatBox: true })).status, 200);
  const page = await browser.newPage();
  await page.goto(`${base}/seat-chat.html?seat=pip`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('#say', { timeout: 8000 });
  // the send is held a moment on its way, as a slow board would hold it
  await page.setRequestInterception(true);
  page.on('request', (r) => (r.method() === 'POST' && r.url().includes('/chat') ? setTimeout(() => r.continue(), 600) : r.continue()));
  await page.type('#say', 'only once, please');
  await page.keyboard.press('Enter'); await page.keyboard.press('Enter');
  await page.waitForFunction(() => /waiting for Pip/.test(document.getElementById('waiting').textContent), { timeout: 8000 });
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal((await api(base, 'GET', '/api/seats/pip/chat')).body.messages.length, 1);
}));

test('B6 AN OPEN PAGE SEES A LINE CLOSE without a reload', { skip: SKIP, timeout: 180000 }, () => withChatPage(async ({ base, browser }) => {
  assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', chatBox: true })).status, 200);
  const id = (await api(base, 'POST', '/api/seats/pip/chat', { by: 'ada', body: 'a line that will close' })).body.id;
  const page = await browser.newPage();
  await page.goto(`${base}/seat-chat.html?seat=pip`, { waitUntil: 'networkidle0' });
  for (let k = 1; k <= 3; k++) {
    assert.equal((await api(base, 'POST', '/api/model-calls', { by: 'pip', agent: 'pip', model: 'fake', ok: false, error: 'empty reply', at: new Date(Date.now() + k).toISOString(), requestId: `rq-b6-${k}-${Date.now()}`, wake: { kind: 'chat', messageId: `chat:${id}`, messageIds: [id] } })).status, 201);
    assert.equal((await api(base, 'POST', '/api/seats/pip/chat/outcomes', { by: 'pip', answers: [id], outcome: 'failed', reason: 'empty-reply' })).status, 201);
    await page.waitForFunction((n) => document.querySelectorAll('.sc-turn').length === n, { timeout: 20000 }, k);
  }
  await page.waitForFunction(() => /couldn't be answered, tried 3 times/.test(document.getElementById('turns').textContent), { timeout: 20000 });
  assert.equal(await page.evaluate(() => performance.getEntriesByType('navigation').length), 1, 'no reload');
}));
