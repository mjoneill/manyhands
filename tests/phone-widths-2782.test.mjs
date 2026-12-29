/**
 * #2782, #1896 — on a phone, neither the room nor the wiki may be wider than the screen, or the whole page slides sideways.
 * The room: a long "waiting" line could not wrap. The wiki: the page list and the text sat side by side with desktop margins.
 *
 *   W1  the room, with a long waiting line: no wider than the window at each phone width; the line is all there, and its
 *       close button is on screen and works
 *   W2  the wiki, with a page open: no wider than the window; the list and the page are both on screen, and the text has room
 *   W3  CONTROL on a wide window both look as they did: the waiting line is one line, the wiki's list is beside the page
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withBrowserServer } from './helpers/harness.mjs';

const PHONES = [320, 375, 390, 430];   // 320 is also zoomed-in text, or a narrow split window
const ts = '2026-05-01T00:00:00.000Z';
const card = (n, title, description) => ({ id: `c${n}`, shortId: n, title, description, type: 'reference', assignees: ['sage'], labels: [], for: '', priority: null,
  column: 'backlog', order: n, createdAt: ts, updatedAt: ts, relationships: { relatedTo: [], blockedBy: [] } });
const board = {
  // forty pages: a real wiki's list is longer than a phone, and must not push the page off it
  cards: [card(1, 'A page with a fairly long title about the harbor', `${'Some words about the harbor and its boats. '.repeat(12)}\n\n\`\`\`\n${'a-long-line-of-code '.repeat(12)}\n\`\`\``),
    ...Array.from({ length: 39 }, (_, i) => card(i + 2, `Buoy number ${i + 2} and everything known about where it drifts`, 'a page'))],
  columns: [{ id: 'backlog', name: 'Backlog', order: 0 }], conversations: [], nextShortId: 41,
};
const ROSTER = { olwen: { name: 'Olwen', glyph: 'o', color: '#c4a07c', opensWhen: 'asked' } };
const WAITING = { olwen: { name: 'Olwen', credential: 'issued', unretrieved: { count: 79 }, waiting: { count: 79, since: '2026-11-30T18:00:00.000Z', lastFetchedAt: '2026-11-30T18:00:00.000Z', means: 'handed, not read' } } };

async function room(browser, base, width) {
  const page = await browser.newPage();
  await page.setViewport({ width, height: 800 });
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const json = (o) => req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (req.url().includes('/api/roster')) return json({ seats: ROSTER });
    if (req.url().includes('/api/seats/attention')) return json({ seats: WAITING });
    req.continue();
  });
  await page.goto(`${base}/commons.html`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('#constellation .pull-waiting', { timeout: 8000 });
  return page;
}
async function wiki(browser, base, width) {
  const page = await browser.newPage();
  await page.setViewport({ width, height: 800 });
  await page.goto(`${base}/wiki.html`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('#tree a', { timeout: 8000 });
  await page.click('#tree a');
  await page.waitForFunction(() => /words about the harbor/.test(document.querySelector('#main')?.textContent ?? ''), { timeout: 8000 });
  return page;
}
const widths = (page) => page.evaluate(() => ({ page: document.documentElement.scrollWidth, window: window.innerWidth }));
const box = (page, sel) => page.$eval(sel, (e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; });

test('W1 THE ROOM ON A PHONE: a long waiting line wraps, all of it can be read, and its close button works', { timeout: 120000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    for (const width of PHONES) {
      const page = await room(browser, server.baseUrl, width);
      const w = await widths(page);
      assert.ok(w.page <= w.window, `the room at ${width}px is ${w.page}px wide`);
      const pill = await box(page, '#constellation .pull-waiting'); const x = await box(page, '#constellation .pull-dismiss');
      const clipped = await page.$eval('#constellation .pull-waiting', (e) => e.scrollWidth > e.clientWidth + 1);
      assert.match(await page.$eval('#constellation .pull-waiting', (e) => e.textContent), /olwen: 79 waiting since .* last fetched /i);
      assert.ok(!clipped && pill.left >= 0 && pill.right <= width, `the whole line is on screen at ${width}px: ${JSON.stringify(pill)}`);
      assert.ok(x.left >= 0 && x.right <= width, `the close button is on screen at ${width}px: ${JSON.stringify(x)}`);
      await page.click('#constellation .pull-dismiss');
      await page.waitForSelector('#constellation .pull-waiting-hidden', { timeout: 4000 });
      await page.evaluate(() => localStorage.clear());
      await page.close();
    }
  }, { server: { board } });
});

test('W2 THE WIKI ON A PHONE: no wider than the window, the list and the page both on screen, and the text has room', { timeout: 120000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    for (const width of [...PHONES, 480]) {
      const page = await wiki(browser, server.baseUrl, width);
      const w = await widths(page);
      assert.ok(w.page <= w.window, `the wiki at ${width}px is ${w.page}px wide`);
      const list = await box(page, '#sidebar'); const main = await box(page, '#main');
      for (const [name, b] of [['the page list', list], ['the page', main]]) assert.ok(b.left >= 0 && b.right <= width && b.height >= 150, `${name} is on screen at ${width}px: ${JSON.stringify(b)}`);
      assert.ok(main.top < 800 * 0.65, `the page starts in the upper part of the screen at ${width}px: ${main.top}`);
      const text = await page.evaluate(() => { const p = [...document.querySelectorAll('#main p')].find((e) => /words about the harbor/.test(e.textContent)); return p.getBoundingClientRect().width; });
      assert.ok(text >= width * 0.8, `the text is ${Math.round(text)}px wide at ${width}px`);
      // nor may the text slide sideways under the list, reading or editing (the editor's parent menu is as wide as its longest title)
      const pane = () => page.$eval('#main', (e) => ({ inner: e.scrollWidth, shown: e.clientWidth, past: [...e.querySelectorAll('*')].filter((x) => x.getBoundingClientRect().right > window.innerWidth + 1).map((x) => x.className || x.tagName) }));
      const read = await pane(); assert.ok(read.inner <= read.shown, `reading at ${width}px: ${JSON.stringify(read)}`);
      await page.evaluate(() => [...document.querySelectorAll('#main button')].find((b) => /Edit/.test(b.textContent)).click());
      await page.waitForSelector('#main .edit-parent', { timeout: 4000 });
      const edit = await pane(); assert.ok(edit.inner <= edit.shown, `editing at ${width}px: ${JSON.stringify(edit)}`);
      await page.close();
    }
  }, { server: { board } });
});

test('W3 CONTROL, a wide window: the waiting line is one line, and the wiki keeps its list beside the page', { timeout: 60000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const a = await room(browser, server.baseUrl, 1100);
    assert.ok((await box(a, '#constellation .pull-waiting')).height < 26, 'one line');
    const b = await wiki(browser, server.baseUrl, 1100);
    const list = await box(b, '#sidebar'); const main = await box(b, '#main');
    assert.equal(Math.round(list.width), 300); assert.ok(Math.abs(main.left - list.right) < 2 && Math.abs(main.top - list.top) < 2, 'side by side');
    assert.equal(await b.$eval('#main', (e) => getComputedStyle(e).padding), '52px 60px');
  }, { server: { board } });
});
