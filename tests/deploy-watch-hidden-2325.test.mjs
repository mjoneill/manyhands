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
  });
}
