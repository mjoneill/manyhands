/**
 * #2811 — THE LINE ON THE REAL PAGES, in a real browser against a real board and graph. The runner is played by the test: it
 * sends what a runner sends, with the seat's own key.
 *
 *   B1  a seat silent for hours is folded into "+N quiet", and comes out of it when a message waits for it
 *   B2  the room and the seat's own page say the same through a turn; both change by themselves
 *   B3  private work: the page says it, the room's words do not change
 *   B4  a new state redraws only its own words: the keyboard stays where it was
 *   B5  a phone: the guest and the whole line fit on the screen, and the page does not slide sideways (the line is in the
 *       popup since #2819, and tests/guest-ring-2819.test.mjs has the rest of it)
 *   B6  a page that is not looked at asks nothing, and asks once when it is looked at again
 *   B7  a board that cannot be read is "not known", never "nothing waiting"
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeBoardFixture, withBrowserServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { mintToken, hashToken } from '../core/credentials.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const ISO = (ms = 0) => new Date(Date.now() + ms).toISOString();

test('#2811 B1–B7 the line beside the name, in the room and on the seat\'s page', { skip: SKIP, timeout: 240_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nowp-2811-')); const store = tmpStore('nowp-2811-store-'); const dsid = `nowp-2811-${process.pid}`;
  const roster = path.join(dir, 'roster.json'); const tokens = path.join(dir, 'tokens.json'); const key = mintToken();
  fs.writeFileSync(roster, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
  fs.writeFileSync(tokens, JSON.stringify({ seats: { pip: { credentials: [{ tokenHash: hashToken(key), scope: 'act', issuedAt: ISO(-3600_000), expiresAt: ISO(86400_000), issuedBy: 'test' }] } } }));
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  try {
    await withBrowserServer(async ({ server, browser }) => {
      const base = server.baseUrl; const run = Date.now(); const n = { room: 0, private: 0 };
      const send = async (route, body, auth = {}) => { const r = await fetch(`${base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth }, body: JSON.stringify(body) }); const t = await r.text(); assert.ok(r.ok, `${route} ${r.status} ${t}`); return JSON.parse(t); };
      const report = (body, origin = 'room') => send('/api/seats/pip/now', { run, n: ++n[origin], origin, ...body }, { authorization: `Bearer ${key}` });
      const check = (x = {}) => report({ state: 'checked', seenTo: ISO(), waiting: [], ...x });
      await send('/api/agents', { seatKey: 'pip', name: 'Pip', prompt: 'You are pip.', model: { model: 'fake', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:9' }, residency: 'guest', by: 'ada' });
      await send('/api/conversations', { author: 'ada', body: 'good morning' });
      await check();

      const room = await browser.newPage(); await room.setViewport({ width: 1100, height: 700 });
      const asked = []; const ownPage = []; room.on('request', (r) => { if (/^\/api\/seats\/[^/]+\/(now|chat)$/.test(new URL(r.url()).pathname)) ownPage.push(r.url()); if (new URL(r.url()).pathname === '/api/seats/now') asked.push(Date.now()); });
      await room.goto(`${base}/commons.html`, { waitUntil: 'domcontentloaded' });
      const LINE = '.mind[data-seat="pip"] .mind-now';
      // a tab behind another is hidden and asks nothing (B6), so the one being read comes to the front
      const says = async (page, sel, re) => { await page.bringToFront(); return page.waitForFunction((s, src) => new RegExp(src).test(document.querySelector(s)?.textContent ?? ''), { timeout: 15_000, polling: 200 }, sel, re.source).then(() => page.$eval(sel, (e) => e.textContent)); };
      // B1
      await room.waitForFunction(() => /quiet/.test(document.querySelector('.constellation-quiet')?.textContent ?? ''), { timeout: 30_000, polling: 200 });
      await new Promise((r) => setTimeout(r, 6000)); assert.equal(await room.$(LINE), null, 'nothing waits: still folded');
      await room.$eval('.constellation-quiet', (e) => e.click()); assert.equal(await says(room, LINE, /./), 'nothing waiting in the room'); await room.$eval('.constellation-quiet', (e) => e.click());
      const m = await send('/api/conversations', { author: 'ada', body: 'hello @pip' });
      assert.match(await says(room, LINE, /waiting since/), /^1 message waiting since \d{1,2}:\d\d\s[AP]M$/);
      assert.ok(await room.$eval('.mind[data-seat="pip"]', (e) => Number(getComputedStyle(e).opacity) >= 0.8), 'and it can be read');

      // B2
      const chat = await browser.newPage(); await chat.goto(`${base}/seat-chat.html?seat=pip`, { waitUntil: 'domcontentloaded' });
      const startedAt = ISO(); const turn = (x = {}) => report({ state: 'working', startedAt, about: m.createdAt, seenTo: ISO(), waiting: [], ...x });
      await turn();
      const inRoom = await says(room, LINE, /^working since/); assert.match(inRoom, /^working since \d{1,2}:\d\d\s[AP]M on the message from \d{1,2}:\d\d\s[AP]M$/);
      assert.equal(await says(chat, '#status', /^working since/), inRoom, 'the same words');

      // B4 — while the words change, the chat link keeps the keyboard
      await room.bringToFront(); await room.$eval('.mind[data-seat="pip"] .mind-chat', (e) => e.focus());
      await turn({ waiting: [ISO(-1000)] }); await says(room, LINE, /1 more message waiting$/);
      assert.equal(await room.evaluate(() => document.activeElement?.className), 'mind-chat');

      // B5
      await room.setViewport({ width: 340, height: 700 });
      await room.hover('.mind[data-seat="pip"] .mind-name'); await room.waitForSelector('#seat-now-popup:not([hidden])', { timeout: 5000 });
      const box = await room.$eval('#seat-now-popup', (e) => { const b = e.getBoundingClientRect(); const c = document.querySelector('.mind[data-seat="pip"]').getBoundingClientRect(); return { text: e.textContent, left: b.left, right: b.right, top: b.top, chip: c.right, under: c.bottom, cut: e.scrollWidth > e.clientWidth + 1, wide: innerWidth }; });
      assert.match(box.text, /1 more message waiting$/); assert.ok(box.left >= 0 && box.right <= box.wide && box.chip <= box.wide && !box.cut && box.top >= box.under, JSON.stringify(box));
      const adds = await room.$eval('#seat-now-popup', (e) => { const w = () => document.documentElement.scrollWidth; const a = w(); e.style.display = 'none'; const b = w(); e.style.display = ''; return a - b; }); assert.ok(adds <= 0, `it widens the page by ${adds}`);
      await room.setViewport({ width: 1100, height: 700 });

      // B3
      await report({ state: 'ended', seenTo: ISO(), waiting: [] }); await check();
      await room.waitForFunction((s) => !document.querySelector(s), { timeout: 15_000, polling: 200 }, LINE);
      await report({ state: 'working', startedAt: ISO() }, 'private');
      await says(chat, '#status', /^working since/);
      await room.bringToFront(); await new Promise((r) => setTimeout(r, 6000)); assert.equal(await room.$(LINE), null, 'the room is not told');
      await report({ state: 'ended' }, 'private'); assert.equal(await says(chat, '#status', /^idle$/), 'idle');

      // B6 — the test plays the hidden page, so nothing else about the tab changes
      await room.bringToFront();
      const setVisible = (v) => room.evaluate((x) => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => x }); document.dispatchEvent(new Event('visibilitychange')); }, v);
      await setVisible('hidden'); await new Promise((r) => setTimeout(r, 500)); const was = asked.length; await new Promise((r) => setTimeout(r, 7000)); assert.equal(asked.length, was);
      await setVisible('visible'); await new Promise((r) => setTimeout(r, 1500)); assert.ok(asked.length > was, 'it asks as soon as it is looked at');

      assert.deepEqual(ownPage, [], 'the room never asks for what only a seat\'s own page shows');

      // B7
      await send('/api/conversations', { author: 'ada', body: 'one more @pip' }); await says(room, LINE, /waiting since/);
      await room.setRequestInterception(true); room.on('request', (r) => { if (new URL(r.url()).pathname === '/api/seats/now') r.abort(); else r.continue(); });
      assert.equal(await says(room, LINE, /known/), 'not known yet');
    }, { server: { board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: roster, SCRUM_SEAT_TOKENS: tokens, SCRUM_AUTH: '', SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl,
      SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1', SCRUM_GRAPH_UNIT_LOGBORN: '1' } } });
  } finally { await killExecutor(exec); for (const d of [dir, store]) fs.rmSync(d, { recursive: true, force: true }); }
});
