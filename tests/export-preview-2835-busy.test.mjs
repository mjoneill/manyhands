/**
 * #2835 review — busy detection matches a real 503 response, a structured
 * GRAPH_UNAVAILABLE code, or exporter diagnostic wording, never a bare 503 in
 * a stack path or line number. A busy failure still keeps its folded Details
 * when a detail is present, rendered as safe text.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withBrowserServer, makeBoardFixture, chooseIdentity } from './helpers/harness.mjs';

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
const BUSY = 'The board was too busy to check your selection. Nothing was exported. Try again in a minute.';
const DID_NOT_FINISH = 'The check did not finish. Nothing was exported.';
const LAUNCH = { headless: 'new', args: ['--no-sandbox'] };
const waitForPreviewRequests = async (previews, n) => {
  for (let i = 0; i < 80 && previews.length < n; i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(previews.length >= n, `waited for ${n} preview request(s), saw ${previews.length}`);
};
const waitForEnabled = (page) => page.waitForFunction(
  () => !document.getElementById('export-check')?.disabled, { timeout: 5000 });
const panelState = (page) => page.$eval('#export-panel [data-export-preview]', (e) => {
  const d = e.querySelector('details');
  return {
    text: e.textContent,
    details: d ? { open: d.open, text: d.textContent, nodes: d.querySelectorAll('img, script').length } : null,
  };
});

test('#2835 busy detection ignores a stack line, treats answered 503 / GRAPH_UNAVAILABLE / direct 503 as busy, and retains safe folded Details', { timeout: 60000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const previews = [];
    let calls = 0;
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (!isPreview(req)) return req.continue();
      previews.push(req);
      calls++;
      if (calls === 1) return respondJson(req, 500, { error: 'the preview did not run', detail: 'at server.js:1503:20' });
      if (calls === 2) return respondJson(req, 500, { error: 'the preview did not run', detail: '/api/conversations answered 503 — refusing to export commons as empty' });
      if (calls === 3) return respondJson(req, 503, { error: 'the graph could not be read', code: 'GRAPH_UNAVAILABLE' });
      if (calls === 4) return respondJson(req, 503, {
        error: 'the graph could not be read',
        detail: '<img src=x onerror="window.__xss=3"> retry later',
      });
      if (calls === 5) return respondJson(req, 500, { error: 'the graph could not be read', code: 'GRAPH_UNAVAILABLE' });
      return respondJson(req, 200, PASS);
    });
    await page.goto(`${server.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#export-panel [data-export-include] input[type=checkbox]', { timeout: 15000 });
    await chooseIdentity(page, 'ada');

    // 1. A bare 503 inside a stack path/line number is not a busy signal.
    await page.click('#export-check');
    await waitForPreviewRequests(previews, 1);
    await page.waitForFunction((expected) => (document.querySelector('#export-panel [data-export-preview]')?.textContent || '').includes(expected), { timeout: 8000 }, DID_NOT_FINISH);
    await waitForEnabled(page);
    const stackLine = await panelState(page);
    assert.ok(!stackLine.text.includes(BUSY), `server.js:1503:20 is not busy: ${stackLine.text}`);
    assert.match(stackLine.text, /The check did not finish\. Nothing was exported\./);
    assert.ok(stackLine.details, 'the generic failure keeps folded Details');
    assert.equal(stackLine.details.open, false, 'Details is folded');
    assert.match(stackLine.details.text, /server\.js:1503:20/, 'the stack line is retained in Details');

    // 2. Realistic exporter wording in the detail is busy, and the detail stays.
    await page.click('#export-check');
    await waitForPreviewRequests(previews, 2);
    await page.waitForFunction((expected) => (document.querySelector('#export-panel [data-export-preview]')?.textContent || '').includes(expected), { timeout: 8000 }, BUSY);
    await waitForEnabled(page);
    const diagnostic = await panelState(page);
    assert.ok(diagnostic.text.includes(BUSY), `answered 503 shows the busy sentence: ${diagnostic.text}`);
    assert.ok(diagnostic.details, 'busy with a detail retains folded Details');
    assert.equal(diagnostic.details.open, false, 'busy Details is folded');
    assert.match(diagnostic.details.text, /\/api\/conversations answered 503/, 'the exporter diagnostic is kept');

    // 3. A direct HTTP 503 is busy.
    await page.click('#export-check');
    await waitForPreviewRequests(previews, 3);
    await page.waitForFunction((expected) => (document.querySelector('#export-panel [data-export-preview]')?.textContent || '') === expected, { timeout: 8000 }, BUSY);
    await waitForEnabled(page);
    const direct = await panelState(page);
    assert.equal(direct.text, BUSY, 'a direct 503 shows exactly the busy sentence');
    assert.equal(direct.details, null, 'no detail means no Details block');

    // 4. A direct 503 with a detail keeps it, rendered safely as text.
    await page.click('#export-check');
    await waitForPreviewRequests(previews, 4);
    await page.waitForFunction(() => (document.querySelector('#export-panel [data-export-preview]')?.textContent || '').includes('retry later'), { timeout: 8000 });
    await waitForEnabled(page);
    const busyDetail = await panelState(page);
    assert.ok(busyDetail.text.includes(BUSY), 'the busy sentence stays');
    assert.ok(busyDetail.details, 'the busy detail is retained in folded Details');
    assert.equal(busyDetail.details.open, false, 'busy Details is folded');
    assert.equal(busyDetail.details.nodes, 0, 'markup in the busy detail is rendered as text, not elements');
    assert.match(busyDetail.details.text, /<img src=x onerror="window\.__xss=3">/, 'the detail is safe literal text');
    assert.equal(await page.evaluate(() => window.__xss), undefined, 'nothing in the busy detail executed');

    // 5. A structured GRAPH_UNAVAILABLE code is busy even on HTTP 500.
    await page.click('#export-check');
    await waitForPreviewRequests(previews, 5);
    await page.waitForFunction((expected) => (document.querySelector('#export-panel [data-export-preview]')?.textContent || '') === expected, { timeout: 8000 }, BUSY);
    await waitForEnabled(page);
    assert.equal(await page.$eval('#export-panel [data-export-preview]', (e) => e.textContent), BUSY, 'structured GRAPH_UNAVAILABLE code is busy');

    await page.click('#export-check');
    await waitForPreviewRequests(previews, 6);
    await page.waitForFunction(() => /will pass/i.test(document.querySelector('#export-panel [data-export-preview]')?.textContent || ''), { timeout: 8000 });
    await waitForEnabled(page);
    assert.equal(previews.length, 6, 'a later press recovers after busy and generic failures');
  }, { server: { board: makeBoardFixture() }, launch: LAUNCH });
});
