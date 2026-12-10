/**
 * #2322 — THE COMMONS PANEL'S UNREAD BADGE DOES NOT POLL WHILE ITS TAB IS HIDDEN. `mountCommonsPanel` ticked
 * `setInterval(() => { if (!isOpen()) refreshUnread(); }, 15000)` with no visibility check, on every page that mounts the
 * panel (index, wiki, settings). Found by #2321's inventory of browser timers, not by a prod measurement.
 *
 * The page's 15 s interval is scaled by 5 inside the page (as pull-only-waiting-ui-2154 does), so a tick is 3 s.
 *
 *   P1  HIDDEN: after the tab goes hidden, ~7 s (two ticks) pass with no unread read.
 *   P2  VISIBLE AGAIN: becoming visible reads at once, without waiting for the next tick.
 *   CONTROL: while visible the badge does poll (>= 1 read in ~7 s), so P1's zero is not a page that never polls.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withBrowserServer } from './helpers/harness.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The badge's reads: the commit feed (afterCommit) or the time feed (limit=100), never a card's thread.
const isUnreadRead = (u) => u.pathname === '/api/conversations' && !u.searchParams.has('attachedTo');

test('#2322 P1/P2 a hidden tab sends no unread-badge read; becoming visible reads at once', { timeout: 120000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    const hits = [];
    page.on('request', (req) => { if (isUnreadRead(new URL(req.url()))) hits.push(Date.now()); });
    await page.evaluateOnNewDocument(() => {
      window.__vis = 'visible';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__vis });
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__vis === 'hidden' });
      const si = window.setInterval.bind(window);
      window.setInterval = (fn, ms, ...a) => si(fn, ms >= 15000 ? ms / 5 : ms, ...a);
    });
    await page.goto(`${server.baseUrl}/settings.html`, { waitUntil: 'domcontentloaded' });
    for (let i = 0; i < 60 && hits.length === 0; i++) await sleep(250);   // the mount-time read
    assert.ok(hits.length >= 1, 'the panel mounted and read once');
    const mounted = hits.length;
    await sleep(7000);
    assert.ok(hits.length - mounted >= 1, `CONTROL: a visible tab's badge polls (${hits.length - mounted} reads in ~7 s)`);

    await page.evaluate(() => { window.__vis = 'hidden'; document.dispatchEvent(new Event('visibilitychange')); });
    await sleep(500);   // a tick already in flight when the tab hid may land
    const hiddenAt = hits.length;
    await sleep(7000);
    assert.equal(hits.length - hiddenAt, 0, `P1: no unread read while hidden (${hits.length - hiddenAt} sent)`);

    const t0 = Date.now();
    await page.evaluate(() => { window.__vis = 'visible'; document.dispatchEvent(new Event('visibilitychange')); });
    await sleep(2000);
    const after = hits.filter((h) => h >= t0);
    assert.ok(after.length >= 1 && after[0] - t0 < 2000, `P2: becoming visible reads at once (${after.length} within 2 s)`);
  });
});
