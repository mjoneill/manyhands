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
// #2070 — the boot read: no parameters (before #2070) or only `q` (the bounded 🚧 read). Either way, the read a failing board refuses.
const isFull = (u) => u.pathname === '/api/conversations' && [...u.searchParams.keys()].every((k) => k === 'q');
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

// ── #2070 slice 2: the boot read is bounded ──────────────────────────────────────────────────────────────────────────────
// The boot read was GET /api/conversations with no parameters: every post ever made (82.9 MB, 12.9 s on prod 12-09). The
// panel only keeps 🚧 raises and ✅ resolves attached to a card (#1392), and a resolve only matters on a card that has a
// raise. So the boot asks for 🚧 posts (`q`), then reads the posts of just the cards those raises sit on.
//
//   L4  the boot never asks for the unbounded list, and still counts the open raise and drops the resolved one
//   L5  a raise on a card that no longer exists (its per-card read answers 404) does not fail the boot

const ts5 = (n) => new Date(Date.UTC(2026, 11, 9, 18, n, 0)).toISOString();
const card5 = (id, shortId, title) => ({
  id, shortId, title, description: '', type: 'task', assignees: [], labels: [], for: '', priority: null,
  column: 'backlog', order: 0, createdAt: ts5(1), updatedAt: ts5(1), version: 1, relationships: { relatedTo: [], blockedBy: [] },
});
function raisedBoard(extra = []) {
  const conversations = [
    { id: 'r-open', author: 'bo', body: '🚧 still stuck on the widget', createdAt: ts5(2), attachedTo: 'open-card' },
    { id: 'r-done', author: 'bo', body: '🚧 stuck on the gizmo', createdAt: ts5(3), attachedTo: 'done-card' },
    { id: 'r-fix', author: 'bo', body: '✅ unstuck, thanks', createdAt: ts5(4), attachedTo: 'done-card' },
    ...extra,
  ];
  for (let i = 0; i < 200; i++) conversations.push({ id: `c${i}`, author: 'bo', body: `chatter ${i}`, createdAt: ts5(5), attachedTo: null });
  return { cards: [card5('open-card', 11, 'still stuck'), card5('done-card', 12, 'was stuck')], columns: [{ id: 'backlog', name: 'Backlog', order: 0 }], conversations, nextShortId: 20 };
}
const convReads = (page) => {
  const reads = [];
  page.on('request', (req) => { const u = new URL(req.url()); if (u.pathname === '/api/conversations') reads.push(Object.fromEntries(u.searchParams)); });
  return reads;
};

test('#2070 L4 the boot never reads every post, and still finds the open raise and drops the resolved one', { timeout: 60000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    const reads = convReads(page);
    await page.goto(`${server.baseUrl}/commons.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => /· \d+$/.test(document.getElementById('blocked-toggle').textContent.trim()), { timeout: 15000, polling: 250 });
    const s = await panelState(page);
    assert.match(s.toggle, /· 1$/, `one open raise (the resolved one is dropped) — got "${s.toggle}"`);
    const unbounded = reads.filter((q) => Object.keys(q).length === 0);
    assert.equal(unbounded.length, 0, `no unbounded /api/conversations read — saw ${JSON.stringify(reads)}`);
    assert.ok(reads.some((q) => q.q === '🚧'), `the boot asks for 🚧 posts — saw ${JSON.stringify(reads)}`);
    const perCard = reads.filter((q) => q.attachedTo).map((q) => q.attachedTo).sort();
    assert.deepEqual([...new Set(perCard)], ['done-card', 'open-card'], 'and reads only the cards that carry a raise');
  }, { server: { board: raisedBoard() }, launch: { headless: 'new' } });
});

test('#2070 L5 a raise on a card that no longer exists does not fail the boot', { timeout: 60000 }, async () => {
  const gone = { id: 'r-gone', author: 'bo', body: '🚧 on a deleted card', createdAt: ts5(6), attachedTo: 'gone-card' };
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    await page.goto(`${server.baseUrl}/commons.html`, { waitUntil: 'domcontentloaded' });
    await sleep(4000);
    const s = await panelState(page);
    assert.doesNotMatch(s.toggle, /·\s*[?…]/, `the boot completed — got "${s.toggle}"`);
    assert.doesNotMatch(s.list, /couldn.t load/i);
  }, { server: { board: raisedBoard([gone]) }, launch: { headless: 'new' } });
});
