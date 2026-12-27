/**
 * #2734 — the mention a page puts in the box is not the person's draft.
 *
 * Opening a talk typed `@<seat> ` into the box, and the page treated those
 * characters as an UNSAVED DRAFT: leaving asked "Leave site?", and the mention
 * was stored under the room's key, so the room's box later opened with `@seat `
 * already in it. The fix has three parts — a talk's draft key is its own
 * (`talk:<id>`), the page hands the watch the text it wrote (`prefill`), and a
 * box holding exactly that text is neither dirty nor stored.
 *
 * These rows drive the SERVED pages. Made-up seats only (ada, bo, cy, pip).
 *
 *   (a) open a talk, type nothing, close it with #talk-close: no dialog, and no
 *       `manyhands.composer.draft` key exists anywhere.
 *   (b) the room's box is then empty.
 *   (c) type real words in a talk and leave: a beforeunload dialog appeared,
 *       the room's box is empty, and coming back restores the words.
 *   (d) two talks keep two separate drafts.
 *   (e) the groom link with nothing typed asks nothing on leaving.
 *
 * Every page records its dialogs and accepts them.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeBoardFixture, withBrowserServer, chooseIdentity } from './helpers/harness.mjs';

const SEATS = {
  ada: { name: 'Ada', color: '#7cc4a0' },
  bo: { name: 'Bo', color: '#7c7cc4' },
  cy: { name: 'Cy', color: '#c4a07c' },
  pip: { name: 'Pip', color: '#c47c7c' },
};
const ROSTER_FILE = path.join(os.tmpdir(), `t2734-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: SEATS, roles: { po: 'cy' } }));
after(() => { try { fs.unlinkSync(ROSTER_FILE); } catch { /* gone */ } });

const ts = '2026-09-14T00:00:00.000Z';
const card = (shortId, title) => ({
  id: `c${shortId}`, shortId, title, description: '', type: 'task', column: 'backlog', order: shortId,
  assignees: ['unassigned'], labels: [], priority: null, createdAt: ts, updatedAt: ts, version: 1,
});
const api = async (base, method, p, body) => {
  const r = await fetch(`${base}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const serverOpts = { board: makeBoardFixture({ cards: [card(1, 'the card')], nextShortId: 2 }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } };

/** A page that records every dialog (type + message) and accepts it. */
async function recordingPage(browser) {
  const page = await browser.newPage();
  const dialogs = [];
  page.on('dialog', async (d) => { dialogs.push({ type: d.type(), message: d.message() }); await d.accept(); });
  return { page, dialogs };
}
const typeInto = async (page, selector, text) => {
  await page.waitForSelector(selector, { timeout: 5000 });
  await page.evaluate((sel, t) => {
    const ta = document.querySelector(sel);
    ta.value = t;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }, selector, text);
};
/** Every stored draft key on the page, so a mention that was wrongly stored shows up here. */
const draftKeys = (page) => page.evaluate(() => {
  const out = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith('manyhands.composer.draft')) out.push(k);
  }
  return out.sort();
});
const openTalk = async (base, withSeat, title) => {
  const opened = await api(base, 'POST', '/api/talks', { with: withSeat, title, by: 'ada' });
  assert.equal(opened.status, 201, JSON.stringify(opened.body));
  return opened.body.id;
};

test('#2734 (a,b) opening a talk leaves no draft key behind, close asks nothing, and the room box is empty', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const { page, dialogs } = await recordingPage(browser);
    const id = await openTalk(server.baseUrl, 'pip', 'a quiet talk');

    await page.goto(`${server.baseUrl}/commons.html?conversation=${id}`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.cv-form .talk-note #talk-close', { timeout: 5000 });
    await chooseIdentity(page, 'ada');
    assert.equal(await page.$eval('.cv-input', (e) => e.value), '@pip ', 'the talk opens addressed to its seat');
    assert.deepEqual(await draftKeys(page), [], 'the mention the page wrote is not stored');

    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('#talk-close')]);
    assert.equal(dialogs.length, 0, 'closing a talk that only holds the mention asked nothing');
    assert.ok(!new URL(page.url()).searchParams.get('conversation'), `close returns to the room: ${page.url()}`);

    await page.waitForSelector('.cv-input', { timeout: 5000 });
    assert.equal(await page.$eval('.cv-input', (e) => e.value), '', "the room's box is empty");
    assert.deepEqual(await draftKeys(page), [], 'and there is still no draft key');
  }, { server: serverOpts, launch: { headless: 'new' } });
});

test('#2734 (c) a real talk draft asks before leaving, stays off the room key, and restores on return', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const { page, dialogs } = await recordingPage(browser);
    const id = await openTalk(server.baseUrl, 'pip', 'the ledger question');
    const words = '@pip what about the ledger, is it blocked?';

    await page.goto(`${server.baseUrl}/commons.html?conversation=${id}`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.cv-form .talk-note #talk-leave', { timeout: 5000 });
    await chooseIdentity(page, 'ada');
    await typeInto(page, '.cv-input', words);

    // Leave the talk. The draft is real, so the browser asks first.
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('#talk-leave')]);
    assert.ok(dialogs.length >= 1, 'leaving with an unsent post in the talk ASKED');
    assert.ok(dialogs.some((d) => d.type === 'beforeunload'), `the ask is the browser's unload dialog: ${JSON.stringify(dialogs)}`);
    assert.ok(!new URL(page.url()).searchParams.get('conversation'), `leave returns to the room: ${page.url()}`);

    // The draft lives under the talk's own key, never the room's: the room box is empty.
    await page.waitForSelector('.cv-input', { timeout: 5000 });
    assert.equal(await page.$eval('.cv-input', (e) => e.value), '', "the room's box is empty — the talk's draft is not the room's");
    assert.deepEqual(await draftKeys(page), [`manyhands.composer.draft.talk:${id}`], "only the talk's key holds the draft");

    // Coming back restores the person's words, not the mention.
    await page.goto(`${server.baseUrl}/commons.html?conversation=${id}`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.cv-input', { timeout: 5000 });
    assert.equal(await page.$eval('.cv-input', (e) => e.value), words, 'the talk restores the real draft over its mention');
  }, { server: serverOpts, launch: { headless: 'new' } });
});

test('#2734 (d) two talks keep two separate drafts', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const { page } = await recordingPage(browser);
    const id1 = await openTalk(server.baseUrl, 'pip', 'first talk');
    const id2 = await openTalk(server.baseUrl, 'bo', 'second talk');

    await page.goto(`${server.baseUrl}/commons.html?conversation=${id1}`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.cv-input', { timeout: 5000 });
    await chooseIdentity(page, 'ada');
    await typeInto(page, '.cv-input', 'only for the first talk');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('#talk-leave')]);

    await page.goto(`${server.baseUrl}/commons.html?conversation=${id2}`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.cv-input', { timeout: 5000 });
    assert.equal(await page.$eval('.cv-input', (e) => e.value), '@bo ', 'the second talk opens on its own mention, not the first draft');
    await typeInto(page, '.cv-input', 'only for the second talk');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('#talk-leave')]);

    await page.goto(`${server.baseUrl}/commons.html?conversation=${id1}`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.cv-input', { timeout: 5000 });
    assert.equal(await page.$eval('.cv-input', (e) => e.value), 'only for the first talk', 'the first talk kept its own draft');
    await page.goto(`${server.baseUrl}/commons.html?conversation=${id2}`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.cv-input', { timeout: 5000 });
    assert.equal(await page.$eval('.cv-input', (e) => e.value), 'only for the second talk', 'and the second kept its own');
  }, { server: serverOpts, launch: { headless: 'new' } });
});

test('#2734 (e) the groom link with nothing typed asks nothing on leaving', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const { page, dialogs } = await recordingPage(browser);
    await page.goto(`${server.baseUrl}/commons.html?node=c1&groom=1`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.cv-form[data-groom="1"] .cv-input', { timeout: 5000 });
    assert.equal(await page.$eval('.cv-input', (e) => e.value), '@cy ', 'the groomed thread opens with the PO mentioned');
    assert.deepEqual(await draftKeys(page), [], 'the PO mention is not stored');

    // Leave without typing: the mention is the page's text, not the person's.
    await page.goto(`${server.baseUrl}/commons.html`, { waitUntil: 'networkidle0' });
    assert.equal(dialogs.length, 0, 'leaving a groomed thread that only holds the mention asked nothing');
    await page.waitForSelector('.cv-input', { timeout: 5000 });
    assert.equal(await page.$eval('.cv-input', (e) => e.value), '', "the room's box is empty");
  }, { server: serverOpts, launch: { headless: 'new' } });
});
