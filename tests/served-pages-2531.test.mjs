/**
 * #2531 slice A — all seven pages load with their imports and styles served,
 * on the repo layout and with the static root pointed at a deployed-style copy.
 * A card deep link and a reading page are included.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeBoardFixture, PROJECT_DIR, withBrowserServer } from './helpers/harness.mjs';
import { PAGES } from '../scripts/build-served-files.mjs';

const board = makeBoardFixture({
  cards: [{ id: 'c1', shortId: 1, title: 'a card', column: 'backlog', createdAt: '2026-06-24T00:00:00.000Z', updatedAt: '2026-06-24T00:00:00.000Z' }],
  nextShortId: 2,
});

const ROUTES = ['/', ...PAGES.map((p) => `/${p}`), '/?card=1'];
// The deployed shape is a symlink at a fixed name (the serve dir), not the real release folder.
const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'served-layout-2531-'));
fs.symlinkSync(PROJECT_DIR, path.join(linkDir, 'serve'));

for (const [label, staticDir] of [['repo layout', PROJECT_DIR], ['served symlink layout', path.join(linkDir, 'serve')]]) {
  test(`#2531 P1 all pages load with no static 404s (${label})`, async () => {
    const misses = [];
    await withBrowserServer(async ({ server, browser }) => {
      for (const route of new Set(ROUTES)) {
        const page = await browser.newPage();
        page.on('response', (r) => {
          const u = new URL(r.url());
          if (r.status() === 404 && !u.pathname.startsWith('/api/')) misses.push(`${route} → ${u.pathname}`);
        });
        await page.goto(`${server.baseUrl}${route}`, { waitUntil: 'networkidle0' });
        await page.close();
      }
    }, { server: { board, staticDir }, launch: { headless: 'new', args: ['--no-sandbox'] } });
    assert.deepEqual(misses, [], 'no static 404s on any page');
  });
}

test.after(() => fs.rmSync(linkDir, { recursive: true, force: true }));
