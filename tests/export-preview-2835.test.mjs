/**
 * #2835 — checking the scrub before export is on demand, never automatic.
 *
 * A preview reads the whole room, so opening Settings or changing the identity,
 * kinds or raw selection must not POST /api/export/preview. Only pressing
 * "Check this selection" starts one; the warning sits beside the button. A
 * change invalidates the prior answer and keeps an older in-flight answer from
 * overwriting the newer state. A failed check explains why, what to do, keeps
 * safe response detail, and says nothing was exported.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withBrowserServer, makeBoardFixture, chooseIdentity } from './helpers/harness.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isPreview = (req) => {
  try {
    const u = new URL(req.url());
    return req.method() === 'POST' && u.pathname === '/api/export/preview';
  } catch { return false; }
};
const respondJson = (req, status, body) => req.respond({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});
const PASS = { mode: 'scrub', empty: false, wouldPass: true, residue: 0, byKind: {} };
const REFUSE = { mode: 'scrub', empty: false, wouldPass: false, residue: 4, byKind: { commons: 4 }, samples: [] };
const LAUNCH = { headless: 'new', args: ['--no-sandbox'] };
const previewText = (page) => page.$eval('#export-panel [data-export-preview]', (e) => e.textContent);
const waitForPreviewRequests = async (previews, n) => {
  for (let i = 0; i < 80 && previews.length < n; i++) await sleep(50);
  assert.ok(previews.length >= n, `waited for ${n} preview request(s), saw ${previews.length}`);
};

test('#2835 opening Settings and changing identity, kinds or raw sends no preview; one press sends one', { timeout: 60000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const previews = [];
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (!isPreview(req)) return req.continue();
      previews.push(req);
      return respondJson(req, 200, PASS);
    });
    await page.goto(`${server.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#export-panel [data-export-include] input[type=checkbox]', { timeout: 15000 });

    const button = await page.$eval('#export-check', (e) => e.textContent.trim());
    assert.equal(button, 'Check this selection');
    const warning = await page.$eval('#export-panel [data-export-check-warn]', (e) => e.textContent);
    assert.match(warning, /reads the whole room/i, `the warning says what it reads: ${warning}`);
    assert.match(warning, /may slow the board for a few seconds/i, `the warning says what it may do: ${warning}`);

    await chooseIdentity(page, 'ada');
    await page.$eval('#export-panel [data-export-include] input[value=cards]', (b) => b.click());
    await page.$eval('#export-raw', (b) => b.click());
    await page.waitForSelector('#export-raw-confirm:not([hidden])', { timeout: 5000 });
    await page.$eval('#export-raw', (b) => b.click());
    await sleep(600);
    assert.equal(previews.length, 0, 'opening, identity, kind and raw changes must never POST /api/export/preview');

    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('#export-panel [data-export-include] input[type=checkbox]', { timeout: 15000 });
    assert.equal(await page.$eval('#settings-by', (e) => e.value), 'ada');
    await sleep(600);
    assert.equal(previews.length, 0, 'reopening Settings with a remembered identity must not auto-check the preview');

    await page.click('#export-check');
    await page.waitForFunction(() => /will pass/i.test(document.querySelector('#export-panel [data-export-preview]')?.textContent || ''), { timeout: 8000 });
    await sleep(500);
    assert.equal(previews.length, 1, 'one press sends exactly one preview');
    const body = JSON.parse(previews[0].postData() || '{}');
    assert.equal(body.by, 'ada');
    assert.ok(Array.isArray(body.spaces) && body.spaces.length > 0, 'the check carries the live selection');
    assert.equal(body.raw, false);
  }, { server: { board: makeBoardFixture() }, launch: LAUNCH });
});

test('#2835 changing identity, selection or raw mode invalidates the prior check without sending a preview', { timeout: 60000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const previews = [];
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (!isPreview(req)) return req.continue();
      previews.push(req);
      return respondJson(req, 200, PASS);
    });
    await page.goto(`${server.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#export-panel [data-export-include] input[type=checkbox]', { timeout: 15000 });
    await chooseIdentity(page, 'ada');

    const checkForPass = async () => {
      const before = previews.length;
      await page.click('#export-check');
      await page.waitForFunction(() => /will pass/i.test(document.querySelector('#export-panel [data-export-preview]')?.textContent || ''), { timeout: 8000 });
      assert.equal(previews.length, before + 1, 'the press sends one preview');
    };
    const assertInvalidated = async (what) => {
      await sleep(300);
      const text = await previewText(page);
      assert.doesNotMatch(text, /will pass|REFUSE/i, `${what} change clears the old result: ${text}`);
      assert.match(text, /Check this selection/i, `${what} change asks for a fresh check: ${text}`);
      assert.equal(await page.$eval('#export-panel [data-export-preview]', (e) => e.className), 'export-preview');
    };

    await checkForPass();
    const afterCheck = previews.length;
    await chooseIdentity(page, 'bo');
    await assertInvalidated('identity');
    assert.equal(previews.length, afterCheck, 'changing identity sends no preview');

    await checkForPass();
    const afterSecond = previews.length;
    await page.$eval('#export-panel [data-export-include] input[value=cards]', (b) => b.click());
    await assertInvalidated('selection');
    assert.equal(previews.length, afterSecond, 'changing selection sends no preview');

    await checkForPass();
    const afterThird = previews.length;
    await page.$eval('#export-raw', (b) => b.click());
    await assertInvalidated('raw');
    assert.equal(previews.length, afterThird, 'changing raw mode sends no preview');
  }, { server: { board: makeBoardFixture() }, launch: LAUNCH });
});

test('#2835 a pending old preview answer cannot overwrite a newer selection check', { timeout: 60000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const previews = [];
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (!isPreview(req)) return req.continue();
      previews.push(req);
      if (previews.length === 1) return;   // hold the first answer until the selection changes
      return respondJson(req, 200, REFUSE);
    });
    await page.goto(`${server.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#export-panel [data-export-include] input[type=checkbox]', { timeout: 15000 });
    await chooseIdentity(page, 'ada');

    await page.click('#export-check');
    await waitForPreviewRequests(previews, 1);
    await page.$eval('#export-panel [data-export-include] input[value=cards]', (b) => b.click());
    await sleep(150);
    assert.equal(previews.length, 1, 'changing selection while checking sends no second preview');
    const changed = await previewText(page);
    assert.doesNotMatch(changed, /checking|will pass|REFUSE/i, `the pending check is no longer presented as current: ${changed}`);
    assert.match(changed, /Check this selection/i);

    // The older request finally answers with a stale "will pass". It must not appear,
    // and must finish before a second check can start (single-flight).
    await respondJson(previews[0], 200, PASS);
    await page.waitForFunction(() => !document.getElementById('export-check')?.disabled, { timeout: 8000 });
    const stale = await previewText(page);
    assert.doesNotMatch(stale, /will pass|REFUSE/i, `the stale answer never appears: ${stale}`);
    assert.match(stale, /Check this selection/i);
    assert.equal(previews.length, 1, 'the stale answer does not start another preview');

    await page.click('#export-check');
    await waitForPreviewRequests(previews, 2);
    await page.waitForFunction(() => /REFUSE/i.test(document.querySelector('#export-panel [data-export-preview]')?.textContent || ''), { timeout: 8000 });
    const fresh = await previewText(page);
    assert.match(fresh, /REFUSE/i);
    assert.match(fresh, /\b4\b/);

    await sleep(350);
    const final = await previewText(page);
    assert.match(final, /REFUSE/i, `the newer result stays on screen: ${final}`);
    assert.doesNotMatch(final, /will pass/i, 'the stale answer never appears');
  }, { server: { board: makeBoardFixture() }, launch: LAUNCH });
});

test('#2835 a failed check gives a plain reason, what to do, safe response detail and "nothing was exported"', { timeout: 60000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    let calls = 0;
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (!isPreview(req)) return req.continue();
      calls++;
      if (calls === 1) return respondJson(req, 500, {
        error: 'the preview did not run',
        detail: 'permission denied reading /tmp/export-check',
      });
      return req.respond({ status: 502, contentType: 'text/html', body: '<h1>Bad gateway</h1>' });
    });
    await page.goto(`${server.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#export-panel [data-export-include] input[type=checkbox]', { timeout: 15000 });
    await chooseIdentity(page, 'ada');

    await page.click('#export-check');
    await page.waitForFunction(() => /could not check/i.test(document.querySelector('#export-panel [data-export-preview]')?.textContent || ''), { timeout: 8000 });
    const first = await previewText(page);
    assert.match(first, /could not check/i);
    assert.match(first, /the preview did not run/i, 'the existing response reason is shown in plain words');
    assert.match(first, /permission denied reading \/tmp\/export-check/i, 'safe response detail is kept');
    assert.match(first, /nothing was exported/i, 'the person is told the failed check exported nothing');
    assert.match(first, /Press Check this selection to try again|tick fewer kinds|when the board is quiet/i, 'the message says what to do');

    await page.click('#export-check');
    await page.waitForFunction(() => /the board answered 502/i.test(document.querySelector('#export-panel [data-export-preview]')?.textContent || ''), { timeout: 8000 });
    const second = await previewText(page);
    assert.match(second, /could not check/i);
    assert.match(second, /the board answered 502/i, 'a non-JSON failure still gives a plain reason');
    assert.match(second, /nothing was exported/i);
    assert.match(second, /try again/i);
  }, { server: { board: makeBoardFixture() }, launch: LAUNCH });
});
