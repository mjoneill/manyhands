/**
 * #2070 — the Raised-hands panel must never present "could not load" as "nothing is waiting".
 *
 * On 2026-12-09 at 18:42Z the panel's first real user opened it and saw it blank. Its boot read is the whole-corpus
 * GET /api/conversations (#1795), and when that read fails or is still running the toggle kept the page's static
 * "🚧 Raised hands · 0" and the list stayed empty. A count of 0 is a claim about the world; the page had measured nothing.
 *
 *   L1  the boot read answers 503 → the toggle does NOT say "· 0", and the panel says it couldn't load and will retry
 *   L2  the boot read hangs → while it is outstanding the toggle does not say "· 0" and the panel says it is loading
 *   L3  CONTROL: a healthy boot → the real count and the ordinary empty state ("No open asks right now"), no load notice
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withBrowserServer } from './helpers/harness.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isFull = (u) => u.pathname === '/api/conversations' && ![...u.searchParams.keys()].length;
const board = { cards: [], columns: [{ id: 'backlog', name: 'Backlog', order: 0 }], conversations: [{ id: 'm1', author: 'bo', body: 'hello room', createdAt: '2026-12-09T18:00:00.000Z', attachedTo: null }], nextShortId: 10 };

const panelState = (page) => page.evaluate(() => ({
  toggle: document.getElementById('blocked-toggle').textContent,
  list: document.getElementById('blocked-list').textContent,
}));

test('#2070 L1 a FAILED boot read is shown as "couldn\'t load", never as "· 0"', { timeout: 60000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const u = new URL(req.url());
      if (isFull(u)) return req.respond({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'the graph could not be read', code: 'GRAPH_UNAVAILABLE' }) });
      req.continue();
    });
    await page.goto(`${server.baseUrl}/commons.html`, { waitUntil: 'domcontentloaded' });
    await sleep(3000);
    const s = await panelState(page);
    assert.doesNotMatch(s.toggle, /·\s*0\b/, `the toggle must not claim zero after a failed read — got "${s.toggle}"`);
    assert.match(s.toggle, /·\s*\?/, `the toggle says the count is unknown — got "${s.toggle}"`);
    assert.match(s.list, /couldn.t load/i, `the panel says it couldn't load — got "${s.list}"`);
    assert.match(s.list, /retry/i, 'and that it will retry');
    assert.match(s.list, /503/, 'naming what the board answered');
    assert.doesNotMatch(s.list, /No open asks/i, 'and never the empty-state claim');
  }, { server: { board }, launch: { headless: 'new' } });
});

test('#2070 L2 while the boot read is still running, the panel says it is loading, never "· 0"', { timeout: 60000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const u = new URL(req.url());
      if (isFull(u)) return;   // never answered: the 13 s whole-corpus read, frozen
      req.continue();
    });
    await page.goto(`${server.baseUrl}/commons.html`, { waitUntil: 'domcontentloaded' });
    await sleep(2000);
    const s = await panelState(page);
    assert.doesNotMatch(s.toggle, /·\s*0\b/, `the toggle must not claim zero before anything loaded — got "${s.toggle}"`);
    assert.match(s.list, /loading/i, `the panel says it is loading — got "${s.list}"`);
    assert.doesNotMatch(s.list, /No open asks/i);
  }, { server: { board }, launch: { headless: 'new' } });
});

test('#2070 L3 CONTROL a healthy boot shows the real count and the ordinary empty state', { timeout: 60000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    await page.goto(`${server.baseUrl}/commons.html`, { waitUntil: 'domcontentloaded' });
    await sleep(3000);
    const s = await panelState(page);
    assert.match(s.toggle, /·\s*0\b/, `a measured zero is shown as zero — got "${s.toggle}"`);
    assert.match(s.list, /No open asks right now/);
    assert.doesNotMatch(s.list, /couldn.t load|loading/i);
  }, { server: { board }, launch: { headless: 'new' } });
});
