/**
 * #2784 — on the room page, "Show card posts in full" and "Talk with…" were the browser's own white buttons on a dark page: their
 * class had no style anywhere. So were the fields and buttons of the form that "Talk with…" opens, and of the talk page.
 *
 *   B1  no button or field on the room page, with the talk form open, or on a talk's own page, is left in the browser's
 *       colors; and the talk page's link, the line under its title and its error text can be read on a dark page
 *   B2  at the top of the room the buttons match each other, and one reached by keyboard still shows it has the focus
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withBrowserServer, chooseIdentity } from './helpers/harness.mjs';

const board = { cards: [], columns: [{ id: 'backlog', name: 'Backlog', order: 0 }], conversations: [], nextShortId: 1 };
// every control on screen whose background is light: the page is dark, so a light one is the browser's own
const pale = (page) => page.evaluate(() => [...document.querySelectorAll('button, input:not([type=checkbox]):not([type=file]), select, textarea')]
  .filter((e) => e.getClientRects().length)
  .map((e) => ({ what: e.id || e.className || e.textContent.trim().slice(0, 30), bg: getComputedStyle(e).backgroundColor }))
  .filter(({ bg }) => { const [r, g, b, a = 1] = bg.match(/[\d.]+/g).map(Number); return a > 0.5 && (r + g + b) / 3 > 170; }));
const open = async (browser, url, width) => {
  const page = await browser.newPage(); await page.setViewport({ width, height: 800 });
  await page.goto(url, { waitUntil: 'networkidle0' }); return page;
};

test('B1 NO CONTROL IS LEFT IN THE BROWSER\'S COLORS: the room, its talk form, and a talk\'s own page', { timeout: 90000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    for (const width of [320, 390, 1100]) {
      const page = await open(browser, `${server.baseUrl}/commons.html`, width);
      await page.waitForSelector('#talk-toggle', { visible: true, timeout: 8000 });
      await page.waitForSelector('#full-posts-toggle', { visible: true, timeout: 8000 });
      assert.deepEqual(await pale(page), [], `the room at ${width}px`);
      await page.click('#talk-toggle');
      await page.waitForSelector('#talk-title', { visible: true, timeout: 4000 });
      assert.deepEqual(await pale(page), [], `the talk form at ${width}px`);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `the form fits at ${width}px`);
      await page.addStyleTag({ content: '.talk-form { font-size: 18px !important; }' });   // larger text, as many people set on a phone
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `with larger text it still fits at ${width}px`);
      await page.close();
    }
    const page = await open(browser, `${server.baseUrl}/commons.html`, 1100);
    await page.waitForSelector('#talk-toggle', { visible: true, timeout: 8000 }); await chooseIdentity(page, 'ada'); await page.click('#talk-toggle');
    await page.waitForFunction(() => document.querySelector('#talk-with')?.options.length > 0, { timeout: 8000 });
    await page.type('#talk-title', 'the harbor'); await page.click('#talk-form button[type=submit]');
    await page.waitForSelector('.talk-actions button', { visible: true, timeout: 15000 });
    await page.waitForSelector('.talk-meta a', { visible: true, timeout: 15000 });   // drawn with the posts, so it can come after the buttons (#2816)
    assert.deepEqual(await pale(page), [], 'a talk\'s own page');
    // brightness of each color, 0 to 255. The link was the browser's dark blue (17), the error a dark red (40), the line near white (221)
    const c = await page.evaluate(() => {
      const bright = (v) => { const [r, g, b] = v.match(/[\d.]+/g).map(Number); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      const err = document.querySelector('#talk-head-error');
      return { link: bright(getComputedStyle(document.querySelector('.talk-meta a')).color), error: bright(getComputedStyle(err).color), line: bright(getComputedStyle(document.querySelector('.talk-head')).borderBottomColor) };
    });
    assert.ok(c.link > 90 && c.error > 90 && c.line < 90, JSON.stringify(c));
  }, { server: { board } });
});

test('B2 THE ROOM\'S BUTTONS MATCH, and the keyboard focus can be seen', { timeout: 60000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await open(browser, `${server.baseUrl}/commons.html`, 1100);
    await page.waitForSelector('#full-posts-toggle', { visible: true, timeout: 8000 });
    const look = (sel) => page.$eval(sel, (e) => { const s = getComputedStyle(e); return [s.backgroundColor, s.color, s.borderTopColor, s.borderTopLeftRadius, s.fontSize, e.getBoundingClientRect().height]; });
    const raised = await look('#blocked-toggle');
    for (const sel of ['#full-posts-toggle', '#talk-toggle']) assert.deepEqual(await look(sel), raised, sel);
    await page.focus('#blocked-toggle'); await page.keyboard.press('Tab');
    const f = await page.evaluate(() => { const e = document.activeElement; const s = getComputedStyle(e); return { id: e.id, style: s.outlineStyle, width: parseFloat(s.outlineWidth) }; });
    assert.equal(f.id, 'full-posts-toggle'); assert.ok(f.style !== 'none' && f.width >= 1, JSON.stringify(f));
  }, { server: { board } });
});
