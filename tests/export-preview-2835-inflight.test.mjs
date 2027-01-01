/**
 * #2835 follow-up — one check at a time, and honest failure messages.
 *
 * While POST /api/export/preview is in flight the Check button is disabled;
 * double presses and selection changes during the flight start no second
 * request, and the button stays disabled until the original settles (success,
 * error or lost connection). Changing the selection mid-flight says an earlier
 * check is still finishing and invalidates the old result. A 503 /
 * GRAPH_UNAVAILABLE answer shows the exact busy sentence; other failures show
 * "The check did not finish. Nothing was exported." with the reason/detail in
 * a folded Details element as safe text. Every path recovers for another press.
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
const BUSY = 'The board was too busy to check your selection. Nothing was exported. Try again in a minute.';
const DID_NOT_FINISH = 'The check did not finish. Nothing was exported.';
const LAUNCH = { headless: 'new', args: ['--no-sandbox'] };
const previewText = (page) => page.$eval('#export-panel [data-export-preview]', (e) => e.textContent);
const waitForPreviewRequests = async (previews, n) => {
  for (let i = 0; i < 80 && previews.length < n; i++) await sleep(50);
  assert.ok(previews.length >= n, `waited for ${n} preview request(s), saw ${previews.length}`);
};
const waitForEnabled = (page) => page.waitForFunction(
  () => !document.getElementById('export-check')?.disabled, { timeout: 5000 });
const waitForDisabled = (page) => page.waitForFunction(
  () => document.getElementById('export-check')?.disabled === true, { timeout: 5000 });

test('#2835 while a check is in flight the button is disabled, double presses send no second request, and it re-enables after the answer', { timeout: 60000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const previews = [];
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (!isPreview(req)) return req.continue();
      previews.push(req);
      if (previews.length === 1) return;   // hold the first request in flight
      return respondJson(req, 200, PASS);
    });
    await page.goto(`${server.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#export-panel [data-export-include] input[type=checkbox]', { timeout: 15000 });
    await chooseIdentity(page, 'ada');

    await page.click('#export-check');
    await waitForPreviewRequests(previews, 1);
    await waitForDisabled(page);
    assert.equal(await page.$eval('#export-check', (b) => b.disabled), true, 'the button is disabled while the request is in flight');

    // Both a real click and a dispatched click must do nothing while busy.
    await page.evaluate(() => {
      const b = document.getElementById('export-check');
      b.click();
      b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await sleep(250);
    assert.equal(previews.length, 1, 'duplicate presses start no second request');
    assert.equal(await page.$eval('#export-check', (b) => b.disabled), true, 'the button stays disabled until the original settles');

    await respondJson(previews[0], 200, PASS);
    await page.waitForFunction(() => /will pass/i.test(document.querySelector('#export-panel [data-export-preview]')?.textContent || ''), { timeout: 8000 });
    await waitForEnabled(page);
    assert.equal(await page.$eval('#export-check', (b) => b.disabled), false, 'the button re-enables after the answer settles');

    await page.click('#export-check');
    await waitForPreviewRequests(previews, 2);
    await page.waitForFunction(() => /will pass/i.test(document.querySelector('#export-panel [data-export-preview]')?.textContent || ''), { timeout: 8000 });
    await waitForEnabled(page);
    assert.equal(previews.length, 2, 'a later press can start another check');
  }, { server: { board: makeBoardFixture() }, launch: LAUNCH });
});

test('#2835 changing selection while a check is in flight says an earlier check is still finishing, keeps the button disabled, invalidates the old result, and lets the next check run after it settles', { timeout: 60000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const previews = [];
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (!isPreview(req)) return req.continue();
      previews.push(req);
      if (previews.length === 1) return;   // hold the first request in flight
      return respondJson(req, 200, REFUSE);
    });
    await page.goto(`${server.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#export-panel [data-export-include] input[type=checkbox]', { timeout: 15000 });
    await chooseIdentity(page, 'ada');

    await page.click('#export-check');
    await waitForPreviewRequests(previews, 1);
    await waitForDisabled(page);

    await page.$eval('#export-panel [data-export-include] input[value=cards]', (b) => b.click());
    await sleep(150);
    assert.equal(previews.length, 1, 'changing selection while busy sends no second preview');
    assert.equal(await page.$eval('#export-check', (b) => b.disabled), true, 'the button stays disabled while the original is still in flight');
    const changed = await previewText(page);
    assert.match(changed, /earlier check is still finishing/i, `the page says the earlier check is still finishing: ${changed}`);
    assert.match(changed, /Check this selection/i, `the page says they can check after it finishes: ${changed}`);
    assert.doesNotMatch(changed, /checking|will pass|REFUSE/i, `the pending check is no longer presented as current: ${changed}`);
    assert.equal(await page.$eval('#export-panel [data-export-preview]', (e) => e.className), 'export-preview');

    await page.evaluate(() => {
      const b = document.getElementById('export-check');
      b.click();
      b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await sleep(200);
    assert.equal(previews.length, 1, 'pressing again during the in-flight request starts no second preview');

    // The original finally answers with a result for the old selection; it must
    // not overwrite the changed state.
    await respondJson(previews[0], 200, PASS);
    await waitForEnabled(page);
    await sleep(250);
    const afterOld = await previewText(page);
    assert.doesNotMatch(afterOld, /will pass|REFUSE/i, `the old answer is invalidated: ${afterOld}`);
    assert.match(afterOld, /Check this selection/i, `the page asks for a fresh check: ${afterOld}`);

    await page.click('#export-check');
    await waitForPreviewRequests(previews, 2);
    await page.waitForFunction(() => /REFUSE/i.test(document.querySelector('#export-panel [data-export-preview]')?.textContent || ''), { timeout: 8000 });
    const fresh = await previewText(page);
    assert.match(fresh, /REFUSE/i);
    assert.match(fresh, /\b4\b/);
    await waitForEnabled(page);

    const firstSpaces = JSON.parse(previews[0].postData() || '{}').spaces || [];
    const secondSpaces = JSON.parse(previews[1].postData() || '{}').spaces || [];
    assert.notDeepEqual(secondSpaces, firstSpaces, 'the fresh check uses the changed selection');
  }, { server: { board: makeBoardFixture() }, launch: LAUNCH });
});

test('#2835 a 503 or GRAPH_UNAVAILABLE failure shows exactly the busy sentence, re-enables the button, and recovers on a later press', { timeout: 60000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const previews = [];
    let calls = 0;
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (!isPreview(req)) return req.continue();
      previews.push(req);
      calls++;
      if (calls === 1) return respondJson(req, 503, { error: 'the graph could not be read', code: 'GRAPH_UNAVAILABLE' });
      if (calls === 2) return respondJson(req, 500, { error: 'script failed with 503 in the log', detail: 'more text' });
      if (calls === 3) return respondJson(req, 500, { error: 'the preview did not run', detail: 'executor said GRAPH_UNAVAILABLE' });
      return respondJson(req, 200, PASS);
    });
    await page.goto(`${server.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#export-panel [data-export-include] input[type=checkbox]', { timeout: 15000 });
    await chooseIdentity(page, 'ada');

    for (const n of [1, 2, 3]) {
      await page.click('#export-check');
      await waitForPreviewRequests(previews, n);
      await page.waitForFunction((expected) => (document.querySelector('#export-panel [data-export-preview]')?.textContent || '') === expected, { timeout: 8000 }, BUSY);
      assert.equal(await previewText(page), BUSY, `failure ${n} shows exactly the busy sentence`);
      assert.equal(await page.$('#export-panel [data-export-preview] details'), null, 'the busy sentence has no details block');
      await waitForEnabled(page);
    }

    await page.click('#export-check');
    await waitForPreviewRequests(previews, 4);
    await page.waitForFunction(() => /will pass/i.test(document.querySelector('#export-panel [data-export-preview]')?.textContent || ''), { timeout: 8000 });
    await waitForEnabled(page);
    assert.equal(previews.length, 4, 'a later press recovers after busy failures');
  }, { server: { board: makeBoardFixture() }, launch: LAUNCH });
});

test('#2835 another failure shows the did-not-finish sentence, puts the reason and detail in a folded Details element as safe text, and recovers', { timeout: 60000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const previews = [];
    let calls = 0;
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (!isPreview(req)) return req.continue();
      previews.push(req);
      calls++;
      if (calls === 1) return respondJson(req, 500, {
        error: '<img src=x onerror="window.__xss=1"> the preview did not run',
        detail: '<script>window.__xss=2</script> permission denied reading /tmp/export-check',
      });
      return respondJson(req, 200, PASS);
    });
    await page.goto(`${server.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#export-panel [data-export-include] input[type=checkbox]', { timeout: 15000 });
    await chooseIdentity(page, 'ada');

    await page.click('#export-check');
    await waitForPreviewRequests(previews, 1);
    await page.waitForFunction((expected) => (document.querySelector('#export-panel [data-export-preview]')?.textContent || '').includes(expected), { timeout: 8000 }, DID_NOT_FINISH);
    await waitForEnabled(page);

    const panel = await page.$eval('#export-panel [data-export-preview]', (e) => {
      const d = e.querySelector('details');
      return {
        text: e.textContent,
        detailsOpen: d ? d.open : null,
        detailsText: d ? d.textContent : '',
        detailsNodes: d ? d.querySelectorAll('img, script').length : -1,
        tags: [...e.querySelectorAll('*')].map((x) => x.tagName.toLowerCase()),
      };
    });
    assert.match(panel.text, /The check did not finish\. Nothing was exported\./, 'the main message is the did-not-finish sentence');
    assert.equal(panel.detailsOpen, false, 'Details is folded');
    assert.ok(panel.tags.includes('details') && panel.tags.includes('summary'), 'reason and detail sit in a Details element');
    assert.equal(panel.detailsNodes, 0, 'markup in the error is rendered as text, not elements');
    assert.match(panel.detailsText, /the preview did not run/i, 'the reason is kept');
    assert.match(panel.detailsText, /permission denied reading \/tmp\/export-check/i, 'the detail is kept');
    assert.match(panel.detailsText, /<img src=x onerror=/, 'the reason is safe literal text');
    assert.match(panel.detailsText, /<script>window\.__xss=2<\/script>/, 'the detail is safe literal text');
    assert.equal(await page.evaluate(() => window.__xss), undefined, 'nothing in the error executed');

    await page.click('#export-check');
    await waitForPreviewRequests(previews, 2);
    await page.waitForFunction(() => /will pass/i.test(document.querySelector('#export-panel [data-export-preview]')?.textContent || ''), { timeout: 8000 });
    await waitForEnabled(page);
    assert.equal(previews.length, 2, 'a later press recovers after the failure');
  }, { server: { board: makeBoardFixture() }, launch: LAUNCH });
});

test('#2835 a lost connection keeps the button disabled until the request fails, then shows the did-not-finish message and recovers', { timeout: 60000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const previews = [];
    let calls = 0;
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (!isPreview(req)) return req.continue();
      previews.push(req);
      calls++;
      if (calls === 1) return respondJson(req, 500, { error: 'the preview did not run', detail: 'first failure' });
      if (calls === 2) return;   // hold the second request until we lose the connection
      return respondJson(req, 200, PASS);
    });
    await page.goto(`${server.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#export-panel [data-export-include] input[type=checkbox]', { timeout: 15000 });
    await chooseIdentity(page, 'ada');

    await page.click('#export-check');
    await waitForPreviewRequests(previews, 1);
    await page.waitForFunction((expected) => (document.querySelector('#export-panel [data-export-preview]')?.textContent || '').includes(expected), { timeout: 8000 }, DID_NOT_FINISH);
    await waitForEnabled(page);

    await page.click('#export-check');
    await waitForPreviewRequests(previews, 2);
    await waitForDisabled(page);
    assert.equal(await page.$eval('#export-check', (b) => b.disabled), true, 'the button is disabled while the connection is still open');

    await previews[1].abort('connectionreset');
    await page.waitForFunction((expected) => {
      const t = document.querySelector('#export-panel [data-export-preview]')?.textContent || '';
      return t.includes(expected) && !/first failure/.test(t);
    }, { timeout: 8000 }, DID_NOT_FINISH);
    await waitForEnabled(page);

    const failed = await page.$eval('#export-panel [data-export-preview]', (e) => {
      const d = e.querySelector('details');
      return { text: e.textContent, folded: d ? d.open : null, details: d ? d.textContent : '' };
    });
    assert.match(failed.text, /The check did not finish\. Nothing was exported\./);
    assert.equal(failed.folded, false, 'the network failure details are folded');
    assert.match(failed.details, /could not check/i, 'the network error reason is kept in Details');

    await page.click('#export-check');
    await waitForPreviewRequests(previews, 3);
    await page.waitForFunction(() => /will pass/i.test(document.querySelector('#export-panel [data-export-preview]')?.textContent || ''), { timeout: 8000 });
    await waitForEnabled(page);
    assert.equal(previews.length, 3, 'a later press recovers after the lost connection');
  }, { server: { board: makeBoardFixture() }, launch: LAUNCH });
});
