/**
 * #2317 — THE RAISED-HANDS PANEL DOES NOT POLL WHILE ITS TAB IS HIDDEN. `refreshBlocked` ran every 8 s with no visibility
 * check: two reads a tick (a conversations delta and `/api/cards?updatedSince`), about 15 a minute from a tab nobody is
 * looking at. On 12-09 one browser was ~55 requests a minute, a quarter of all REST traffic; when it closed, the
 * graph-unavailable 503s on other callers fell about fivefold. #1874 already made this choice for `pollDelivery`.
 *
 *   B1  HIDDEN: after the tab goes hidden, ~17 s (two 8 s ticks) pass with no panel delta read.
 *   B2  VISIBLE AGAIN: becoming visible refreshes at once, without waiting for the next tick.
 *   CONTROL: while visible the panel does poll (>= 1 delta read in ~17 s), so B1's zero is not a page that never polls.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withBrowserServer } from './helpers/harness.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The panel's tick reads: the conversations delta (`since`, no `attachedTo`) and the cards delta (`updatedSince`).
const isPanelDelta = (u) =>
  (u.pathname === '/api/conversations' && u.searchParams.has('since') && !u.searchParams.has('attachedTo'))
  || (u.pathname === '/api/cards' && u.searchParams.has('updatedSince'));

test('#2317 B1/B2 a hidden commons tab sends no Raised-hands delta read; becoming visible refreshes at once', { timeout: 120000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    const hits = [];
    page.on('request', (req) => { if (isPanelDelta(new URL(req.url()))) hits.push(Date.now()); });
    await page.evaluateOnNewDocument(() => {
      window.__vis = 'visible';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__vis });
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__vis === 'hidden' });
    });
    await page.goto(`${server.baseUrl}/commons.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => /· \d+$/.test(document.getElementById('blocked-toggle').textContent.trim()), { timeout: 15000, polling: 250 });
    await sleep(17000);
    assert.ok(hits.length >= 1, `CONTROL: a visible tab's panel polls (${hits.length} delta reads in ~17 s)`);

    await page.evaluate(() => { window.__vis = 'hidden'; document.dispatchEvent(new Event('visibilitychange')); });
    await sleep(500);   // a tick already in flight when the tab hid may land
    const hiddenAt = hits.length;
    await sleep(17000);
    assert.equal(hits.length - hiddenAt, 0, `B1: no panel delta read while hidden (${hits.length - hiddenAt} sent)`);

    const t0 = Date.now();
    await page.evaluate(() => { window.__vis = 'visible'; document.dispatchEvent(new Event('visibilitychange')); });
    await sleep(2000);
    const after = hits.filter((h) => h >= t0);
    assert.ok(after.length >= 1 && after[0] - t0 < 2000, `B2: becoming visible refreshes at once (${after.length} within 2 s)`);
  });
});
