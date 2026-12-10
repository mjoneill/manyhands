/**
 * #2321 — ONE HELPER FOR "POLL ONLY WHILE SOMEONE IS LOOKING", AND AN INVENTORY THAT FINDS THE NEXT POLLER THAT FORGETS.
 *
 * conversation-view.mjs polled posts and reactions every 5 s in a hidden tab: about 24 reads a minute from a tab nobody
 * was looking at, measured on prod 12-10 02:16–02:21Z. It is the fourth poller found unguarded one at a time
 * (#1874, #2317, #1650/#1878, this). So the guard lives in one helper, `visibleInterval`, and a test reads every
 * `setInterval(` in the pages the board serves and the core modules they import. Each must be on the allowlist below,
 * with a reason. A new poller that is not fails here instead of in a prod measurement.
 *
 *   H1  the helper: a tick runs `fn` while visible and skips it while hidden; becoming visible runs `onVisible` once
 *       (default `fn`); `stop()` clears the timer and the listener.
 *   C1  the page: a hidden commons tab sends no /api/reactions read in ~12 s; becoming visible reads within 2 s.
 *       CONTROL: a visible tab does read in the same window.
 *   I1  the inventory: every `setInterval(` in served code is allowlisted, and every allowlist entry still matches
 *       (a stale entry is as wrong as a missing one).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { visibleInterval } from '../core/visible-interval.mjs';
import { withBrowserServer } from './helpers/harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeTab() {
  const listeners = new Map();
  const timers = new Map(); let nextId = 1;
  const doc = {
    visibilityState: 'visible',
    addEventListener: (t, f) => { listeners.set(t, [...(listeners.get(t) || []), f]); },
    removeEventListener: (t, f) => { listeners.set(t, (listeners.get(t) || []).filter((g) => g !== f)); },
  };
  const win = {
    setInterval: (f, ms) => { const id = nextId++; timers.set(id, { f, ms }); return id; },
    clearInterval: (id) => { timers.delete(id); },
  };
  return {
    doc, win, timers,
    tick: () => { for (const { f } of [...timers.values()]) f(); },
    show: (state) => { doc.visibilityState = state; for (const f of listeners.get('visibilitychange') || []) f(); },
    listenerCount: () => (listeners.get('visibilitychange') || []).length,
  };
}

test('#2321 H1 visibleInterval — ticks run only while visible; becoming visible runs onVisible once; stop() removes both', () => {
  const tab = fakeTab();
  let ran = 0; let woke = 0;
  const h = visibleInterval(() => { ran += 1; }, 5000, { doc: tab.doc, win: tab.win, onVisible: () => { woke += 1; } });
  assert.equal([...tab.timers.values()][0].ms, 5000, 'the interval is the one asked for');
  tab.tick(); tab.tick();
  assert.equal(ran, 2, 'CONTROL: visible ticks run');
  tab.show('hidden'); tab.tick(); tab.tick();
  assert.equal(ran, 2, 'hidden ticks do not run');
  assert.equal(woke, 0, 'going hidden is not a wake');
  tab.show('visible');
  assert.equal(woke, 1, 'becoming visible runs onVisible at once');
  tab.tick();
  assert.equal(ran, 3);
  h.stop();
  assert.equal(tab.timers.size, 0, 'stop() clears the timer'); assert.equal(tab.listenerCount(), 0, 'and the listener');

  const tab2 = fakeTab(); let n = 0;
  visibleInterval(() => { n += 1; }, 1000, { doc: tab2.doc, win: tab2.win });
  tab2.show('hidden'); tab2.show('visible');
  assert.equal(n, 1, 'onVisible defaults to fn');
});

test('#2321 C1 a hidden commons tab sends no reactions read; becoming visible reads at once', { timeout: 120000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    const hits = [];
    page.on('request', (req) => { if (new URL(req.url()).pathname === '/api/reactions') hits.push(Date.now()); });
    await page.evaluateOnNewDocument(() => {
      window.__vis = 'visible';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__vis });
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__vis === 'hidden' });
    });
    // reactions are read only for posts the view has loaded, so the room needs one
    const seeded = await fetch(`${server.baseUrl}/api/conversations`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ author: 'ada', body: 'a post to react to' }) });
    assert.equal(seeded.status, 201, 'seeded one post');
    await page.goto(`${server.baseUrl}/commons.html`, { waitUntil: 'domcontentloaded' });
    for (let i = 0; i < 60 && hits.length === 0; i++) await sleep(250);   // the first-load reactions read
    assert.ok(hits.length >= 1, 'the view loaded and read reactions once');
    const loaded = hits.length;
    await sleep(12000);
    assert.ok(hits.length - loaded >= 1, `CONTROL: a visible tab's TICK reads reactions (${hits.length - loaded} in ~12 s)`);

    await page.evaluate(() => { window.__vis = 'hidden'; document.dispatchEvent(new Event('visibilitychange')); });
    await sleep(500);   // a tick already in flight when the tab hid may land
    const hiddenAt = hits.length;
    await sleep(12000);
    assert.equal(hits.length - hiddenAt, 0, `C1: no reactions read while hidden (${hits.length - hiddenAt} sent)`);

    const t0 = Date.now();
    await page.evaluate(() => { window.__vis = 'visible'; document.dispatchEvent(new Event('visibilitychange')); });
    await sleep(2000);
    const after = hits.filter((h) => h >= t0);
    assert.ok(after.length >= 1 && after[0] - t0 < 2000, `C1: becoming visible reads at once (${after.length} within 2 s)`);
  });
});

/**
 * Every `setInterval(` the board serves to a browser. `match` is a substring of the line, so an entry names ONE timer
 * and goes stale when that line changes. A reason that says UNGUARDED names the card that owns the fix.
 */
const ALLOWED = [
  { file: 'core/visible-interval.mjs', match: 'win.setInterval(', reason: 'the helper itself' },
  { file: 'commons.html', match: 'updateConstellation(_lastMessages), 30000', reason: 'redraws from messages already loaded; makes no request' },
  { file: 'commons.html', match: "if (document.visibilityState !== 'hidden') loadPullWaiting()", reason: 'guarded inline (#2154); move to the helper when next in this code' },
  { file: 'commons.html', match: "if (document.visibilityState !== 'hidden') refreshBlocked()", reason: 'guarded inline (#2317); move to the helper when next in this code' },
  { file: 'commons.html', match: "if (document.visibilityState !== 'hidden') pollDelivery()", reason: 'guarded inline (#1874); move to the helper when next in this code' },
  { file: 'index.html', match: 'setInterval(pollBoard, BOARD_POLL_INTERVAL_MS)', reason: 'UNGUARDED: polls while hidden; #1650 owns the fix' },
  { file: 'index.html', match: 'setInterval(pollRoster, BOARD_POLL_INTERVAL_MS)', reason: 'UNGUARDED: polls while hidden; #1650 owns the fix' },
  { file: 'index.html', match: 'setInterval(pollConversations, CONVS_POLL_INTERVAL_MS)', reason: 'UNGUARDED: polls while hidden; #1650 owns the fix' },
  { file: 'core/commons-panel.mjs', match: 'if (!isOpen()) refreshUnread()', reason: 'UNGUARDED: the unread badge polls every 15 s while hidden; #2322 owns the fix' },
  { file: 'core/composer-watch.mjs', match: 'setInterval(sample, HOST_SAMPLE_MS)', reason: 'samples the composer in memory; makes no request' },
];

/** The pages at the root, and every ./core module they import, followed transitively. */
function servedFiles() {
  const pages = fs.readdirSync(ROOT).filter((f) => f.endsWith('.html'));
  const seen = new Set(pages);
  const queue = [...pages];
  const importRe = /(?:import\s[^'"]*?from\s*|import\s*\(\s*|import\s+)['"](\.{1,2}\/[^'"]+\.mjs)['"]/g;
  while (queue.length) {
    const rel = queue.shift();
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const m of src.matchAll(importRe)) {
      const target = path.relative(ROOT, path.resolve(path.dirname(path.join(ROOT, rel)), m[1]));
      if (!target.startsWith('..') && fs.existsSync(path.join(ROOT, target)) && !seen.has(target)) { seen.add(target); queue.push(target); }
    }
  }
  return [...seen].sort();
}

test('#2321 I1 every setInterval served to a browser is on the allowlist with a reason, and no entry is stale', () => {
  const files = servedFiles();
  assert.ok(files.includes('commons.html') && files.includes('core/conversation-view.mjs') && files.includes('core/commons-panel.mjs'),
    `CONTROL: the walk reaches the pages and the modules they import: ${files.join(' ')}`);
  const found = [];
  for (const file of files) {
    fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n').forEach((line, i) => {
      const code = line.trim();
      if (code.startsWith('//') || code.startsWith('*') || code.startsWith('/*')) return;
      if (/\bsetInterval\(/.test(line)) found.push({ file, line: i + 1, text: code });
    });
  }
  assert.ok(found.length >= 5, `CONTROL: the scan finds the timers it should (${found.length})`);
  const unlisted = found.filter((f) => !ALLOWED.some((a) => a.file === f.file && f.text.includes(a.match)));
  assert.deepEqual(unlisted.map((u) => `${u.file}:${u.line} ${u.text.slice(0, 120)}`), [],
    'a setInterval in served code that is not on the allowlist: poll through visibleInterval (core/visible-interval.mjs), or add it with a reason');
  const stale = ALLOWED.filter((a) => !found.some((f) => f.file === a.file && f.text.includes(a.match)));
  assert.deepEqual(stale.map((s) => `${s.file}: ${s.match}`), [], 'an allowlist entry that matches nothing: remove it');
  for (const a of ALLOWED) assert.ok(a.reason && a.reason.length > 8, `${a.file}: every entry says why`);
});
