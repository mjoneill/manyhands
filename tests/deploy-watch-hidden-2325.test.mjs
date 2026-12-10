/**
 * #2325 — the #1510 deploy watcher is injected into every page by server.js at
 * serve time, so #2321's I1 inventory (which reads the files on disk) cannot see
 * it. This test reads the page AS SERVED and measures the watcher's behavior in
 * a real browser, which is the only place it exists.
 *
 *   W1 CONTROL  a visible page polls /api/version on the watcher's cadence
 *   W2          a hidden page makes NO /api/version calls
 *   W3          becoming visible checks at once (the existing listener)
 *
 * Hidden is emulated by overriding document.visibilityState / document.hidden and
 * dispatching visibilitychange, the same seam #2317 and #2321 use.
 * Written by a non-builder to be RED on main 0cf2863c, where the injected
 * `setInterval(check, …)` has no hidden guard.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withBrowserServer } from './helpers/harness.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const SHA = 'c'.repeat(40);
const WATCH_MS = 200;
const settle = (ms) => new Promise((r) => setTimeout(r, ms));

function staticRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-watch-hidden-'));
  for (const f of ['index.html', 'commons.html']) fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
  fs.writeFileSync(path.join(dir, 'DEPLOYED-SHA'), `${SHA}\n`);
  return dir;
}

const setHidden = (page, hidden) => page.evaluate((h) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
  document.dispatchEvent(new Event('visibilitychange'));
}, hidden);

for (const [name, url] of [['the board page', '/index.html'], ['the commons page', '/commons.html']]) {
  test(`#2325 ${name}: the served deploy watcher stops polling /api/version while hidden, and checks at once when shown`, async () => {
    const dir = staticRoot();
    try {
    await withBrowserServer(async ({ server, browser }) => {
      const page = await browser.newPage();
      const calls = [];
      page.on('request', (r) => { if (new URL(r.url()).pathname === '/api/version') calls.push(Date.now()); });
      await page.goto(`${server.baseUrl}${url}`, { waitUntil: 'load' });

      // the watcher really is in the SERVED page (I1 cannot see it on disk)
      const html = await (await fetch(`${server.baseUrl}${url}`)).text();
      assert.match(html, /fetch\('\/api\/version'/, 'CONTROL: server.js injected the #1510 watcher into the served page');

      // W1 CONTROL: visible, it polls
      calls.length = 0;
      await settle(WATCH_MS * 6);
      assert.ok(calls.length >= 3, `W1 CONTROL: a visible page polls /api/version (saw ${calls.length} in ${WATCH_MS * 6} ms)`);

      // W2: hidden, it does not
      await setHidden(page, true);
      await settle(WATCH_MS * 2);   // let any in-flight tick land
      calls.length = 0;
      await settle(WATCH_MS * 8);
      assert.equal(calls.length, 0, `W2: a hidden page must make no /api/version calls (saw ${calls.length} in ${WATCH_MS * 8} ms)`);

      // W3: shown again, it checks at once
      calls.length = 0;
      const shownAt = Date.now();
      await setHidden(page, false);
      await settle(Math.floor(WATCH_MS / 2));
      assert.ok(calls.some((t) => t - shownAt < WATCH_MS / 2 + 50), 'W3: becoming visible checks immediately, so a hidden skip loses nothing');
    }, { server: { staticDir: dir, env: { SCRUM_DEPLOY_WATCH_MS: String(WATCH_MS) } } });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }   // the runner fails a file that leaves temp entries
  });
}

/**
 * W0 — the inventory half of done-when 1. #2321's I1 reads files on disk; this row
 * reads what the server actually SENDS. Every `setInterval(` the server splices in
 * (the served page minus the same file on disk) must be a known, guarded one. Today
 * that is exactly one: the #1510 deploy watcher, guarded by W2 above. A new
 * server-injected poller makes this row red, so it is reviewed instead of shipped silently.
 */
const INJECTED_ALLOWED = [
  { match: 'setInterval(check,', reason: '#1510 deploy watcher; hidden-guarded, proven by W2/W3 in this file' },
];
const intervalLines = (text) => text.split('\n').map((l) => l.trim()).filter((l) => /\bsetInterval\(/.test(l));

test('#2325 W0 every setInterval the server injects into a served page is on the injected allowlist', async () => {
  const dir = staticRoot();
  try {
  await withBrowserServer(async ({ server }) => {
    for (const f of ['index.html', 'commons.html']) {
      const served = intervalLines(await (await fetch(`${server.baseUrl}/${f}`)).text());
      const onDisk = intervalLines(fs.readFileSync(path.join(ROOT, f), 'utf8'));
      const injected = [...served];
      for (const l of onDisk) { const i = injected.indexOf(l); if (i >= 0) injected.splice(i, 1); }
      assert.ok(injected.length >= 1, `CONTROL ${f}: the served page carries at least the #1510 watcher beyond the file on disk`);
      const unlisted = injected.filter((l) => !INJECTED_ALLOWED.some((a) => l.includes(a.match)));
      assert.deepEqual(unlisted, [], `${f}: a server-injected setInterval is not on INJECTED_ALLOWED: ${unlisted.join(' | ')}`);
    }
  }, { server: { staticDir: dir, env: { SCRUM_DEPLOY_WATCH_MS: String(WATCH_MS) } } });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
