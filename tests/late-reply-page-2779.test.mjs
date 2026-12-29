/**
 * #2779 — THE LATE-REPLY LINE ON THE REAL PAGE, in a real browser against a real graph.
 *
 *   B1  IT ARRIVES BY ITSELF: the reply is posted first and its turn recorded after; the line appears without a reload, on
 *       the late reply only, and its words are the whole sentence.
 *   B2  A CLICK LANDS on the message it answers: on screen, marked, and holding the keyboard.
 *   B3  THE KEYBOARD: Tab reaches the line, and it shows that it has focus.
 *   B4  A NARROW WINDOW: the line goes under the name, whole; the name and the time stay where they were, and nothing runs
 *       off the side.
 *
 * Synthetic seats only. Without a python with pyoxigraph these rows are SKIPPED, and a skip is not a pass.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeBoardFixture, withBrowserServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const DSID = 'lr-2779-page';
const ROSTER_FILE = path.join(os.tmpdir(), `lr2779-page-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, bo: { name: 'Bo', glyph: 'b', color: '#a07cc4' }, pip: { name: 'Pip', glyph: 'p', color: '#c4a07c' } } }));
process.on('exit', () => { try { fs.rmSync(ROSTER_FILE, { force: true }); } catch { /* gone */ } });

test('B1–B4 the line arrives, its click lands, Tab reaches it, and a narrow window wraps it', { skip: SKIP, timeout: 180000 }, async () => {
  const store = tmpStore('lr2779-page-');
  const exec = await startExecutor({ store, datasetId: DSID, create: true });
  try {
    await withBrowserServer(async ({ server, browser }) => {
      const base = server.baseUrl;
      const send = async (route, body) => { const r = await fetch(`${base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); const t = await r.text(); assert.equal(r.status, 201, t); return JSON.parse(t); };
      const say = (author, body) => send('/api/conversations', { author, body });
      const q = await say('ada', '@pip a short shanty about the harbor, please'); await say('ada', '@pip and who is on patrol?');
      for (let i = 0; i < 14; i++) await say('bo', `a long talk about soup, part ${i}\n\n`.repeat(3));
      const late = await say('pip', 'Heave away for the harbor light'); const inTime = await say('pip', 'and good night');
      const page = await browser.newPage(); await page.setViewport({ width: 1100, height: 600 });
      await page.goto(`${base}/commons.html`, { waitUntil: 'domcontentloaded' });
      const msg = `.cv-msg[data-id="${late.id}"]`; const line = `${msg} .cv-late`;
      await page.waitForSelector(`${msg} .cv-msg-ts`, { timeout: 30000 });
      assert.equal(await page.$(line), null, 'CONTROL: the turn is not recorded yet, so there is no line');
      await send('/api/model-calls', { by: 'pip', agent: 'pip', model: 'lr-model', cost: 0, ok: true, at: new Date().toISOString(), requestId: `lr2779-page-${process.pid}`, wake: { kind: 'mention', messageId: q.id }, producedPost: late.id });
      await page.waitForSelector(line, { timeout: 30000 });
      assert.match(await page.$eval(line, (a) => a.textContent), /^answers Ada's message from \d{1,2}:\d\d\s[AP]M$/);
      assert.equal(await page.$$eval('.cv-late', (l) => l.length), 1, 'the late reply only'); assert.ok(await page.$(`.cv-msg[data-id="${inTime.id}"]`));

      // B4 before anything scrolls: the header's own places, wide and narrow
      const places = () => page.$eval(msg, (m) => { const r = (s) => { const b = m.querySelector(s).getBoundingClientRect(); return { left: Math.round(b.left), right: Math.round(b.right), top: Math.round(b.top), bottom: Math.round(b.bottom) }; };
        const l = m.querySelector('.cv-late'); const feed = m.closest('.cv-feed'); const over = () => feed.scrollWidth - feed.clientWidth;
        // what the LINE adds to the width of the box the messages scroll in. Not the page: that box holds the line, so the line
        // can't widen the page, and other parts of the page run over at 300 px by themselves, by as much as the fonts make them
        const shown = over(); l.style.display = 'none'; const without = over(); l.style.display = '';
        return { name: r('.cv-msg-author'), ts: r('.cv-msg-ts'), late: r('.cv-late'), msg: { right: Math.round(m.getBoundingClientRect().right) }, cut: l.scrollWidth > l.clientWidth && getComputedStyle(l).overflow !== 'visible', adds: shown - without }; });
      const wide = await places();
      assert.ok(Math.abs((wide.late.top + wide.late.bottom) - (wide.ts.top + wide.ts.bottom)) <= 4 && wide.late.left > wide.ts.right, `wide: beside the time ${JSON.stringify(wide)}`);
      await page.setViewport({ width: 300, height: 600 });
      const narrow = await places();
      assert.ok(Math.abs((narrow.name.top + narrow.name.bottom) - (narrow.ts.top + narrow.ts.bottom)) <= 6 && narrow.ts.left > narrow.name.right, `narrow: the time stays beside the name ${JSON.stringify(narrow)}`);
      assert.ok(narrow.late.top >= narrow.ts.bottom - 2, `narrow: the line is under them ${JSON.stringify(narrow)}`);
      assert.ok(narrow.late.right <= narrow.msg.right && narrow.ts.right <= narrow.msg.right && !narrow.cut && narrow.adds <= 0, `nothing is cut or runs off the side ${JSON.stringify(narrow)}`);
      await page.setViewport({ width: 1100, height: 600 });

      // B3 — from the link before it, one Tab
      await page.$eval(`${msg} .cv-msg-body`, () => document.activeElement?.blur?.());
      await page.evaluate((sel) => { const a = document.querySelector(sel); const before = document.createElement('button'); before.id = 'before'; a.before(before); before.focus(); }, line);
      await page.keyboard.press('Tab');
      const focus = await page.evaluate(() => { const e = document.activeElement; const c = getComputedStyle(e); return { cls: e.className, style: c.outlineStyle, width: parseFloat(c.outlineWidth) }; });
      assert.equal(focus.cls, 'cv-late'); assert.ok(focus.style !== 'none' && focus.width >= 1, `it shows its focus ${JSON.stringify(focus)}`);
      await page.evaluate(() => document.getElementById('before').remove());

      // B2 — Enter is a click
      const seen = () => page.$eval(`.cv-msg[data-id="${q.id}"]`, (m) => { const b = m.getBoundingClientRect(); const f = m.closest('.cv-feed').getBoundingClientRect(); return { on: b.top >= f.top - 1 && b.bottom <= Math.min(f.bottom, innerHeight) + 1, mark: m.classList.contains('cv-msg-arrived'), focus: document.activeElement === m }; });
      assert.equal((await seen()).on, false, 'CONTROL: the message is off the screen before the click');
      await page.keyboard.press('Enter');
      await page.waitForFunction((id) => document.querySelector(`.cv-msg[data-id="${id}"]`).classList.contains('cv-msg-arrived'), { timeout: 10000 }, q.id);
      assert.deepEqual(await seen(), { on: true, mark: true, focus: true });
      assert.equal(new URL(page.url()).search, '', 'without leaving the page');
    }, { server: { board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1' } } });
  } finally { await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
});
