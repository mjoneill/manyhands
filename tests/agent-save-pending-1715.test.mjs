/**
 * #1715 — the agent editor never says "Saved" for a save that has not landed.
 *
 * After a first save, the row re-renders with "Saved …" (class `ok`). A second save used to leave that message on screen
 * for the whole request, so the page asserted success before the new PATCH had answered. A person saving twice could
 * not tell, and the #1258 browser test read the API on the STALE `ok` and failed CI (2026-11-30, run 46432316177).
 *
 * ROW: save once and wait for "Saved"; then hold the SECOND save's PATCH in flight (request interception) and read the
 * message while it is held. It must not be `ok`, and it must say a save is pending. Release it: the message becomes
 * `ok` again, and only then does the API hold the second save's value (the CONTROL that the held PATCH really was the
 * second save).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withBrowserServer, chooseIdentity } from './helpers/harness.mjs';

const j = (r) => r.json();
const post = (base, p, body) => fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

async function seed(base) {
  const m = await post(base, '/api/models', { key: 'shared-engine', model: 'gemma3:12b', protocol: 'ollama-native', baseUrl: 'http://localhost:11434', maxOutputTokens: 800, by: 'ada' });
  assert.equal(m.status, 201, await m.text());
  const a = await post(base, '/api/agents', { seatKey: 'warm', name: 'Warm', prompt: 'Answer warmly.', by: 'ada', modelKey: 'shared-engine', residency: 'resident', contextPolicy: 'artifact-only', toolGrants: ['card_get'] });
  assert.equal(a.status, 201, await a.text());
}

test('#1715 a second Save shows a pending state while its PATCH is in flight, never the first save\'s "Saved"', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    await seed(server.baseUrl);
    const page = await browser.newPage();
    await page.goto(`${server.baseUrl}/settings.html#agent-warm`, { waitUntil: 'networkidle0' });
    await chooseIdentity(page, 'sage');   // #2724 — a save records a person; pick one first
    const row = '.agent-row[data-agent-seat="warm"]';
    const msg = `${row} [data-agent-msg]`;
    await page.waitForSelector(`${row} [data-agent-temperature]`, { timeout: 5000 });

    // first save, landed
    await page.$eval(`${row} [data-agent-temperature]`, (i) => { i.value = '0.3'; });
    await page.click(`${row} [data-agent-save]`);
    await page.waitForFunction((sel) => document.querySelector(sel)?.classList.contains('ok'), { timeout: 5000 }, msg);

    // second save, held in flight
    let release;
    const held = new Promise((r) => { release = r; });
    let sawPatch = false;
    await page.setRequestInterception(true);
    page.on('request', async (req) => {
      if (req.method() === 'PATCH' && req.url().includes('/api/agents/warm')) { sawPatch = true; await held; }
      req.continue();
    });
    await page.$eval(`${row} [data-agent-editor]`, (d) => { d.open = true; });
    await page.$eval(`${row} [data-agent-temperature]`, (i) => { i.value = '0.7'; });
    await page.click(`${row} [data-agent-save]`);
    const deadline = Date.now() + 5000;
    while (!sawPatch && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.ok(sawPatch, 'PRECONDITION: the second save sent its PATCH and it is being held');
    const during = await page.$eval(msg, (el) => ({ cls: el.className, text: el.textContent }));
    assert.ok(!/\bok\b/.test(during.cls), `while the save is in flight the message is not "ok": ${JSON.stringify(during)}`);
    assert.match(during.text, /Saving/, `the message says a save is pending: ${JSON.stringify(during)}`);
    const mid = (await j(await fetch(`${server.baseUrl}/api/agents`))).find((x) => x.seatKey === 'warm');
    assert.equal(mid.model.sampling.temperature, 0.3, 'CONTROL: the server still holds the first save, so "Saved" now would be false');

    release();
    await page.waitForFunction((sel) => document.querySelector(sel)?.classList.contains('ok'), { timeout: 5000 }, msg);
    const after = (await j(await fetch(`${server.baseUrl}/api/agents`))).find((x) => x.seatKey === 'warm');
    assert.equal(after.model.sampling.temperature, 0.7, 'once "Saved" shows again, the second save has landed');
  });
});
