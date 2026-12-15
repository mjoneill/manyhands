/**
 * #2378 — THE RAISED-HANDS BOOT MUST NOT TURN ONE TAB INTO A PERMANENT LOAD.
 *
 * Measured 2026-12-15 on prod (#1662): one commons tab sent `?q=🚧`, then one
 * `?attachedTo=<id>` read per card carrying a raise, all at once. A bare
 * `?attachedTo=` takes the server's bulk path, which reads every post, so five
 * cards meant five whole-corpus reads in parallel. They ran ~37 s each, the board
 * answered 503, the boot failed, and the backoff retried it every ~320 s for as
 * long as the tab stayed open. #1795 (10-27) was the same loop, fixed by adding
 * that backoff, which slows the loop but never ends it.
 *
 * Two tests, two sabotages that fail differently:
 *   - drop `since=` from the per-card read  → test 1 sees a bare attachedTo read
 *   - drop the failed-boot cap              → test 2 counts more than three boots
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withBrowserServer } from './helpers/harness.mjs';

const ts = (n) => new Date(Date.UTC(2026, 11, 15, 10, n, 0)).toISOString();
const card = (id, shortId, title) => ({
  id, shortId, title, description: '', type: 'task', assignees: [],
  labels: [], for: '', priority: null, column: 'backlog', order: 0,
  createdAt: ts(1), updatedAt: ts(1), version: 1,
  relationships: { relatedTo: [], blockedBy: [] },
});

const board = {
  cards: [card('first', 10, 'a hand is up here'), card('second', 20, 'and here')],
  columns: [{ id: 'backlog', name: 'Backlog', order: 0 }],
  conversations: [
    { id: 'm1', author: 'bo', body: 'hello room', createdAt: ts(2), attachedTo: null },
    { id: 'r1', author: 'bo', body: '🚧 need a decision', createdAt: ts(3), attachedTo: 'first' },
    { id: 'r2', author: 'bo', body: '🚧 need a review', createdAt: ts(4), attachedTo: 'second' },
  ],
  nextShortId: 30,
};

function recordReads(page) {
  const reads = [];
  page.on('request', (req) => {
    const u = new URL(req.url());
    if (u.pathname === '/api/conversations' && req.method() === 'GET') reads.push(Object.fromEntries(u.searchParams));
  });
  return reads;
}

test('#2378 the boot reads each raised card\'s posts through a filtered read, never the bare ?attachedTo= that scans every post', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    const reads = recordReads(page);
    await page.goto(`${server.baseUrl}/commons.html`, { waitUntil: 'networkidle0' });
    await page.waitForFunction(
      () => /· 2$/.test(document.getElementById('blocked-toggle').textContent.trim()),
      { timeout: 10_000, polling: 250 },
    );
    const perCard = reads.filter((q) => 'attachedTo' in q);
    assert.deepEqual(perCard.map((q) => q.attachedTo).sort(), ['first', 'second'],
      `one per-card read for each raised card — saw ${JSON.stringify(perCard)}`);
    for (const q of perCard) {
      assert.ok('since' in q || 'limit' in q,
        `a bare ?attachedTo= takes the server's bulk path (every post) — this read had neither since nor limit: ${JSON.stringify(q)}`);
    }
  }, { server: { board }, launch: { headless: 'new' } });
});

test('#2378 a boot that keeps failing stops after three tries and says so, instead of retrying forever', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    // The backoff is 16 s doubling to 5 min; waiting it out would take most of an hour. Skew the page's clock forward instead,
    // so each wake below lands past the retry time the page itself set. The page's own intervals are untouched.
    await page.evaluateOnNewDocument(() => {
      const real = Date.now.bind(Date);
      window.__skew = 0;
      Date.now = () => real() + window.__skew;
    });
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const u = new URL(req.url());
      if (u.pathname === '/api/conversations' && u.searchParams.has('q')) {
        return req.respond({ status: 503, contentType: 'application/json', body: '{"error":"the graph could not be read: timeout","code":"GRAPH_UNAVAILABLE"}' });
      }
      return req.continue();
    });
    const reads = recordReads(page);
    await page.goto(`${server.baseUrl}/commons.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#blocked-toggle', { timeout: 5000 });

    for (let i = 0; i < 6; i++) {
      await page.evaluate(() => { window.__skew += 400_000; document.dispatchEvent(new Event('visibilitychange')); });
      await new Promise((r) => setTimeout(r, 400));
    }

    const boots = reads.filter((q) => 'q' in q).length;
    assert.equal(boots, 3, `a failing boot is tried three times, then stops — saw ${boots}`);
    const note = await page.$eval('#blocked-list', (el) => el.textContent);
    assert.match(note, /Stopped trying/, `the panel must say it stopped, not promise a retry: "${note}"`);
    assert.doesNotMatch(note, /Retrying in/, `a stopped panel must not claim a retry is coming: "${note}"`);
  }, { server: { board }, launch: { headless: 'new' } });
});
