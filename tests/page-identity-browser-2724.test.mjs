/**
 * #2724 — the page identity fix, served and driven in a real browser.
 *
 * These rows need a REST server and Chromium (withBrowserServer), which a build
 * without either cannot run. The source guard for the same fix runs without a
 * browser in page-identity-2724.test.mjs.
 *
 * What they pin, one row each:
 *   B1  a fresh browser is EMPTY on both pages, and nothing is stored
 *   B2  an empty identity refuses a settings save BEFORE any write, showing the
 *       exact sentence; the saved-changes count does not move
 *   B3  an empty identity refuses a talk close and a composer post BEFORE any
 *       write, with the same sentence; the talk stays open
 *   B4  a name chosen once comes back on both pages (settings → commons → settings)
 *   B5  a chosen name rides the write as itself; no page credits a fallback
 *   B6  the config save: refused with no name, then carries the chosen name
 *   B7  the roster save: refused with no name, then carries the chosen name
 *   B8  the tending save: refused with no name, then carries the chosen name
 *   B9  a whisper edit: refused with no name, then carries the chosen name
 *   B10 the export: refused with no name, then carries the chosen name
 *   B11 clearing a raised hand: refused with no name, then names the chooser
 *   B12 removing a blocked label: refused with no name, then carries the name
 *   B13 a card ruling: refused with no name, then names the chooser
 *
 * Every seat here is made up (ada, bo, wiki).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeBoardFixture, withBrowserServer, chooseIdentity } from './helpers/harness.mjs';

const SEATS = {
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' },
  bo: { name: 'Bo', glyph: 'b', color: '#7c7cc4' },
  wiki: { name: 'Wiki', glyph: 'w', color: '#8899aa', kind: 'system' },
};
const IDENTITY = 'manyhands.identity';
const MESSAGE = "Say who's making this change first.";
const rosterDir = fs.mkdtempSync(path.join(os.tmpdir(), 'page-id-2724-'));
const rosterFile = path.join(rosterDir, 'roster.json');
fs.writeFileSync(rosterFile, JSON.stringify({ seats: SEATS }));
process.on('exit', () => { try { fs.rmSync(rosterDir, { recursive: true, force: true }); } catch { /* best effort */ } });

// #2724 turn 2 — two seats that share a display name, "Comet", which is nobody's
// key (an exact key wins, so "Ada" would now resolve to the seat key "ada"). A
// typed or stored "Comet" must pick NEITHER (it is not a unique match), so this
// roster is its own board.
const DUPLICATE_SEATS = {
  ada: { name: 'Comet', glyph: 'a', color: '#7cc4a0' },
  ada2: { name: 'Comet', glyph: 'A', color: '#7c7cc4' },
  bo: { name: 'Bo', glyph: 'b', color: '#8899aa' },
};
const dupRosterDir = fs.mkdtempSync(path.join(os.tmpdir(), 'page-id-2724-dup-'));
const dupRosterFile = path.join(dupRosterDir, 'roster.json');
fs.writeFileSync(dupRosterFile, JSON.stringify({ seats: DUPLICATE_SEATS }));
process.on('exit', () => { try { fs.rmSync(dupRosterDir, { recursive: true, force: true }); } catch { /* best effort */ } });

// #2724 B10 — an export writes files, so give it a throwaway root (the hygiene
// rail forbids writing into a real home directory).
const exportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'page-id-2724-export-'));
process.on('exit', () => { try { fs.rmSync(exportRoot, { recursive: true, force: true }); } catch { /* best effort */ } });

const ts = (n) => `2026-05-0${n}T00:00:00.000Z`;
const card = (id, shortId, title, extra = {}) => ({
  id, shortId, title, description: '', type: 'task', assignees: [],
  labels: [], for: '', priority: null, column: 'backlog', order: 0,
  createdAt: ts(1), updatedAt: ts(1), relationships: { relatedTo: [], blockedBy: [] }, ...extra,
});
const msg = (id, body, author, attachedTo, n) => ({
  id, body, author, attachedTo, createdAt: ts(n), mentions: [],
});

const json = async (r) => r.json().catch(() => null);
const api = async (base, method, p, body) => {
  const r = await fetch(`${base}${p}`, { method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await json(r) };
};
const agentCount = async (base) => (await json(await fetch(`${base}/api/agents`))).length;
const seedAgent = (base) => api(base, 'POST', '/api/agents', {
  seatKey: 'probe', name: 'Probe', prompt: 'You are a probe.', by: 'ada',
  model: { model: 'm', protocol: 'ollama-native', baseUrl: 'http://127.0.0.1:1' },
  residency: 'guest', contextPolicy: 'artifact-only', toolGrants: [],
});
const receivingWrites = (page, re) => { const out = []; page.on('request', (r) => { if (['POST', 'PATCH', 'DELETE'].includes(r.method()) && re.test(new URL(r.url()).pathname)) out.push(`${r.method()} ${new URL(r.url()).pathname}`); }); return out; };

const server = () => ({ board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: rosterFile } });
const dupServer = () => ({ board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: dupRosterFile } });

// #2724 turn 2 — reactions need the small-kinds unit and a graph executor, which
// a build without one cannot start. This row answers the batch-reaction read
// itself and records any toggle request, so the click path is exercised with no
// graph at all; the POST is never expected to happen.
async function fakeReactions(page) {
  const toggles = [];
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const u = new URL(req.url());
    if (req.method() === 'GET' && u.pathname === '/api/reactions') {
      const asked = (u.searchParams.get('posts') || '').split(',').filter(Boolean);
      const reactions = Object.fromEntries(asked.map((id) => [id, [{ emoji: '👍', by: ['bo'] }]]));
      return req.respond({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true, reactions }) });
    }
    if (req.method() === 'POST' && /^\/api\/conversations\/[^/]+\/reactions$/.test(u.pathname)) {
      try { toggles.push(JSON.parse(req.postData() || '{}')); } catch { toggles.push(null); }
      return req.respond({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reactions: [] }) });
    }
    return req.continue();
  });
  return toggles;
}

test('#2724 B1 a fresh browser is empty on both pages, and stores nothing', async () => {
  await withBrowserServer(async ({ server: s, browser }) => {
    const page = await browser.newPage();
    await page.goto(`${s.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    assert.equal(await page.$eval('#settings-by', (e) => e.value), '', 'settings starts empty');
    assert.equal(await page.evaluate((k) => localStorage.getItem(k), IDENTITY), null, 'nothing is stored until a person chooses');

    await page.goto(`${s.baseUrl}/commons.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.cv-who', { timeout: 5000 });
    assert.equal(await page.$eval('.cv-who', (e) => e.value), '', 'the commons "post as" box starts empty, crediting no seat');
  }, { server: server(), launch: { headless: 'new' } });
});

test('#2724 B2 an empty identity refuses a settings save before any write, with the exact sentence', async () => {
  await withBrowserServer(async ({ server: s, browser }) => {
    assert.equal((await seedAgent(s.baseUrl)).status, 201);
    const page = await browser.newPage();
    const writes = receivingWrites(page, /\/(api\/agents|api\/models)/);
    await page.goto(`${s.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    const row = '.agent-row[data-agent-seat="probe"]';
    await page.waitForSelector(`${row} [data-agent-editor]`, { timeout: 5000 });
    await page.$eval(`${row} [data-agent-editor]`, (d) => { d.open = true; });

    const before = await agentCount(s.baseUrl);
    await page.click(`${row} [data-agent-save]`);
    await page.waitForFunction((sel) => document.querySelector(sel)?.classList.contains('err'), { timeout: 5000 }, `${row} [data-agent-msg]`);
    assert.equal(await page.$eval(`${row} [data-agent-msg]`, (e) => e.textContent), MESSAGE, 'the refusal is shown verbatim');
    assert.deepEqual(writes, [], 'no save request was sent');
    assert.equal(await agentCount(s.baseUrl), before, 'the saved-changes count did not move');
  }, { server: server(), launch: { headless: 'new' } });
});

test('#2724 B3 an empty identity refuses a talk close and a composer post before any write', async () => {
  await withBrowserServer(async ({ server: s, browser }) => {
    const opened = await api(s.baseUrl, 'POST', '/api/talks', { with: 'bo', title: 'a talk', by: 'ada' });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const id = opened.body.id;
    await api(s.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: 'hello there', conversation: id });

    const page = await browser.newPage();
    const writes = receivingWrites(page, /\/(api\/talks|api\/conversations)/);
    await page.goto(`${s.baseUrl}/commons.html?conversation=${id}`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#talk-close', { timeout: 5000 });

    // composer post
    await page.evaluate(() => { const ta = document.querySelector('.cv-input'); ta.value = 'must not send'; ta.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.evaluate(() => document.querySelector('.cv-form').requestSubmit());
    await page.waitForFunction(() => (document.querySelector('.cv-attach-status')?.textContent || '') === "Say who's making this change first.", { timeout: 5000 });
    assert.equal(await page.$eval('.cv-attach-status', (e) => e.textContent), MESSAGE);

    // talk close
    await page.click('#talk-close');
    await page.waitForFunction(() => (document.querySelector('#talk-head-error')?.textContent || '') === "Say who's making this change first.", { timeout: 5000 });
    assert.equal(await page.$eval('#talk-head-error', (e) => e.textContent), MESSAGE);

    assert.deepEqual(writes, [], 'no write request was sent');
    assert.equal((await api(s.baseUrl, 'GET', `/api/talks/${id}`)).body.closedAt, null, 'the talk stayed open');
  }, { server: server(), launch: { headless: 'new' } });
});

test('#2724 B4 a name chosen once comes back on both pages', async () => {
  await withBrowserServer(async ({ server: s, browser }) => {
    const page = await browser.newPage();
    await page.goto(`${s.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    await page.$eval('#settings-by', (el) => { el.value = 'ada'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    assert.equal(await page.evaluate((k) => localStorage.getItem(k), IDENTITY), 'ada', 'typing a name stores it');

    await page.goto(`${s.baseUrl}/commons.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.cv-who', { timeout: 5000 });
    assert.equal(await page.$eval('.cv-who', (e) => e.value), 'ada', 'the commons comes back with the chosen name');

    await page.select('.cv-who', 'bo');
    assert.equal(await page.evaluate((k) => localStorage.getItem(k), IDENTITY), 'bo', 'picking on the commons stores it too');

    await page.goto(`${s.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    assert.equal(await page.$eval('#settings-by', (e) => e.value), 'bo', 'and the settings page shows the latest choice');
  }, { server: server(), launch: { headless: 'new' } });
});

test('#2724 B5 a chosen name rides the write as itself; no page credits a fallback', async () => {
  await withBrowserServer(async ({ server: s, browser }) => {
    assert.equal((await seedAgent(s.baseUrl)).status, 201);
    const page = await browser.newPage();
    const bodies = [];
    page.on('request', (r) => { if (r.method() === 'PATCH' && /\/api\/agents\/probe$/.test(new URL(r.url()).pathname)) { try { bodies.push(JSON.parse(r.postData() || '{}')); } catch { bodies.push(null); } } });
    await page.goto(`${s.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    await chooseIdentity(page, 'bo');
    const row = '.agent-row[data-agent-seat="probe"]';
    await page.waitForSelector(`${row} [data-agent-editor]`, { timeout: 5000 });
    await page.$eval(`${row} [data-agent-editor]`, (d) => { d.open = true; });
    await page.click(`${row} [data-agent-save]`);
    await page.waitForFunction((sel) => document.querySelector(sel)?.classList.contains('ok'), { timeout: 5000 }, `${row} [data-agent-msg]`);
    assert.equal(bodies.length, 1, 'one save reached the server');
    assert.equal(bodies[0].by, 'bo', 'the record carries the chosen name, never a fallback');
  }, { server: server(), launch: { headless: 'new' } });
});

// B6–B10 — the settings mutations the card names (config, roster, tending,
// whispers, export). Each row first refuses with no name (zero writes) and then
// rides the chosen name, so the write count is asserted on both sides.
const capture = (page, re) => {
  const bodies = [];
  page.on('request', (r) => {
    if (['POST', 'PATCH', 'DELETE'].includes(r.method()) && re.test(new URL(r.url()).pathname)) {
      try { bodies.push(JSON.parse(r.postData() || '{}')); } catch { bodies.push(null); }
    }
  });
  return bodies;
};

test('#2724 B6 the config save is refused with no name, then carries the chosen name', async () => {
  await withBrowserServer(async ({ server: s, browser }) => {
    const page = await browser.newPage();
    const writes = receivingWrites(page, /\/api\/config$/);
    const bodies = capture(page, /\/api\/config$/);
    await page.goto(`${s.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    const before = await json(await fetch(`${s.baseUrl}/api/config`));

    await page.click('#save');
    await page.waitForFunction(() => (document.getElementById('msg')?.textContent || '') === "Say who's making this change first.", { timeout: 5000 });
    assert.equal(await page.$eval('#msg', (e) => e.textContent), MESSAGE, 'the refusal is shown verbatim');
    assert.deepEqual(writes, [], 'no config write was sent without a name');
    assert.deepEqual(await json(await fetch(`${s.baseUrl}/api/config`)), before, 'the config did not move');

    await chooseIdentity(page, 'bo');
    await page.click('input[name=mode][value="hard"]');
    await page.click('#save');
    await page.waitForFunction(() => document.getElementById('msg')?.classList.contains('ok'), { timeout: 5000 });
    assert.equal(writes.length, 1, 'exactly one config write reached the server');
    assert.equal(bodies[0].by, 'bo', 'the record carries the chosen name');
    assert.equal((await json(await fetch(`${s.baseUrl}/api/config`))).mode, 'hard', 'the save landed');
  }, { server: server(), launch: { headless: 'new' } });
});

test('#2724 B7 the roster save is refused with no name, then carries the chosen name', async () => {
  await withBrowserServer(async ({ server: s, browser }) => {
    const page = await browser.newPage();
    const writes = receivingWrites(page, /\/api\/roster$/);
    const bodies = capture(page, /\/api\/roster$/);
    await page.goto(`${s.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#roster-save', { timeout: 5000 });
    const before = await json(await fetch(`${s.baseUrl}/api/roster`));

    await page.click('#roster-save');
    await page.waitForFunction(() => (document.getElementById('roster-msg')?.textContent || '') === "Say who's making this change first.", { timeout: 5000 });
    assert.deepEqual(writes, [], 'no roster write was sent without a name');
    assert.deepEqual((await json(await fetch(`${s.baseUrl}/api/roster`))).seats, before.seats, 'the roster did not move');

    await chooseIdentity(page, 'bo');
    await page.click('#roster-save');
    await page.waitForFunction(() => document.getElementById('roster-msg')?.classList.contains('ok'), { timeout: 5000 });
    assert.equal(writes.length, 1, 'exactly one roster write reached the server');
    assert.equal(bodies[0].by, 'bo', 'the record carries the chosen name');
  }, { server: server(), launch: { headless: 'new' } });
});

test('#2724 B8 the tending save is refused with no name, then carries the chosen name', async () => {
  await withBrowserServer(async ({ server: s, browser }) => {
    const page = await browser.newPage();
    const writes = receivingWrites(page, /\/api\/tending-config$/);
    const bodies = capture(page, /\/api\/tending-config$/);
    await page.goto(`${s.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#tending-save', { timeout: 5000 });

    await page.click('#tending-save');
    await page.waitForFunction(() => (document.getElementById('tending-msg')?.textContent || '') === "Say who's making this change first.", { timeout: 5000 });
    assert.deepEqual(writes, [], 'no tending write was sent without a name');

    await chooseIdentity(page, 'bo');
    await page.$eval('#quietAfterMinutes', (e) => { e.value = '25'; });
    await page.click('#tending-save');
    await page.waitForFunction(() => /Saved/.test(document.getElementById('tending-msg')?.textContent || ''), { timeout: 5000 });
    assert.equal(writes.length, 1, 'exactly one tending write reached the server');
    assert.equal(bodies[0].by, 'bo', 'the record carries the chosen name');
  }, { server: server(), launch: { headless: 'new' } });
});

test('#2724 B9 a whisper edit is refused with no name, then carries the chosen name', async () => {
  await withBrowserServer(async ({ server: s, browser }) => {
    const seeded = await api(s.baseUrl, 'POST', '/api/tending/whispers', { slug: 'probe', body: 'A made-up whisper.', by: 'ada' });
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    const page = await browser.newPage();
    const writes = receivingWrites(page, /\/api\/tending\/whispers/);
    const bodies = capture(page, /\/api\/tending\/whispers/);
    await page.goto(`${s.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#whisper-list .btn', { timeout: 5000 });

    await page.click('#whisper-list .btn');   // the first button in the first row is Save
    await page.waitForFunction(() => (document.getElementById('whisper-msg')?.textContent || '') === "Say who's making this change first.", { timeout: 5000 });
    assert.deepEqual(writes, [], 'no whisper write was sent without a name');

    await chooseIdentity(page, 'bo');
    await page.click('#whisper-list .btn');
    await page.waitForFunction(() => /Saved/.test(document.getElementById('whisper-msg')?.textContent || ''), { timeout: 5000 });
    assert.equal(writes.length, 1, 'exactly one whisper write reached the server');
    assert.equal(bodies[0].by, 'bo', 'the record carries the chosen name');
  }, { server: server(), launch: { headless: 'new' } });
});

test('#2724 B10 the export is refused with no name, then carries the chosen name', async () => {
  const board = makeBoardFixture({ conversations: [msg('c1', 'a line worth archiving', 'ada', null, 1)] });
  await withBrowserServer(async ({ server: s, browser }) => {
    const page = await browser.newPage();
    const writes = receivingWrites(page, /\/api\/export$/);
    const bodies = capture(page, /\/api\/export$/);
    await page.goto(`${s.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#export-run', { timeout: 5000 });

    await page.click('#export-run');
    await page.waitForFunction(() => (document.getElementById('export-status')?.textContent || '') === "Say who's making this change first.", { timeout: 5000 });
    assert.deepEqual(writes, [], 'no export write was sent without a name');

    await chooseIdentity(page, 'bo');
    await page.click('#export-run');
    await page.waitForFunction(() => /✅|failed|Refused by the scrub boundary|did not produce|export failed/.test(document.getElementById('export-status')?.textContent || ''), { timeout: 60000 });
    assert.equal(writes.length, 1, 'exactly one export write reached the server');
    assert.equal(bodies[0].by, 'bo', 'the record carries the chosen name');
  }, { server: { board, env: { SCRUM_ROSTER_FILE: rosterFile, SCRUM_EXPORT_ROOT: exportRoot } }, launch: { headless: 'new' } });
});

// B11–B12 — the commons raised-hands clear, both branches (a 🚧 raise and the
// `blocked` label). No name refuses before any write; a chosen name is recorded.
test('#2724 B11 clearing a raised hand is refused with no name, then names the chooser', async () => {
  const board = {
    cards: [card('bk', 1, 'needs a decision')],
    columns: [{ id: 'backlog', name: 'Backlog', order: 0 }],
    conversations: [msg('r1', '🚧 which way do we go?', 'bo', 'bk', 1)],
    nextShortId: 2,
  };
  await withBrowserServer(async ({ server: s, browser }) => {
    const page = await browser.newPage();
    const writes = receivingWrites(page, /\/(api\/cards|api\/conversations)/);
    const bodies = capture(page, /\/api\/conversations$/);
    await page.goto(`${s.baseUrl}/commons.html`, { waitUntil: 'networkidle0' });
    await page.evaluate(() => document.getElementById('blocked-toggle').click());
    await page.waitForSelector('.blocked-done', { timeout: 5000 });

    await page.evaluate(() => document.querySelector('.blocked-done').click());
    await page.waitForFunction(() => (document.querySelector('.blocked-done-msg')?.textContent || '') === "Say who's making this change first.", { timeout: 5000 });
    assert.equal(await page.$eval('.blocked-done-msg', (e) => e.textContent), MESSAGE, 'the refusal is shown verbatim');
    assert.deepEqual(writes, [], 'no clear was sent without a name');
    await page.waitForFunction(() => /· 1$/.test(document.getElementById('blocked-toggle').textContent), { timeout: 5000 });

    await chooseIdentity(page, 'ada');
    await page.evaluate(() => document.querySelector('.blocked-done').click());
    await page.waitForFunction(() => /· 0$/.test(document.getElementById('blocked-toggle').textContent), { timeout: 5000 });
    assert.equal(writes.length, 1, 'exactly one resolution was posted');
    assert.equal(bodies[0].author, 'ada', 'the resolution names the chosen person');
  }, { server: { board, env: { SCRUM_ROSTER_FILE: rosterFile } }, launch: { headless: 'new', args: ['--no-sandbox'] } });
});

test('#2724 B12 removing a blocked label is refused with no name, then carries the chosen name', async () => {
  const board = {
    cards: [card('bk', 1, 'stuck', { labels: ['blocked'] })],
    columns: [{ id: 'backlog', name: 'Backlog', order: 0 }],
    conversations: [],
    nextShortId: 2,
  };
  await withBrowserServer(async ({ server: s, browser }) => {
    const page = await browser.newPage();
    const writes = receivingWrites(page, /\/api\/cards\//);
    const bodies = capture(page, /\/api\/cards\//);
    await page.goto(`${s.baseUrl}/commons.html`, { waitUntil: 'networkidle0' });
    await page.evaluate(() => document.getElementById('blocked-toggle').click());
    await page.waitForSelector('.blocked-done', { timeout: 5000 });

    await page.evaluate(() => document.querySelector('.blocked-done').click());
    await page.waitForFunction(() => (document.querySelector('.blocked-done-msg')?.textContent || '') === "Say who's making this change first.", { timeout: 5000 });
    assert.deepEqual(writes, [], 'no label write was sent without a name');

    await chooseIdentity(page, 'ada');
    await page.evaluate(() => document.querySelector('.blocked-done').click());
    await page.waitForFunction(() => /· 0$/.test(document.getElementById('blocked-toggle').textContent), { timeout: 5000 });
    assert.equal(writes.length, 1, 'exactly one label write reached the server');
    assert.equal(bodies[0].by, 'ada', 'the record carries the chosen name');
  }, { server: { board, env: { SCRUM_ROSTER_FILE: rosterFile } }, launch: { headless: 'new', args: ['--no-sandbox'] } });
});

// B13 — the card-thread ruling form (reachable on commons.html?node=<card>).
// With no name it refuses before its write; a chosen name is recorded.
test('#2724 B13 a card ruling is refused with no name, then names the chooser', async () => {
  const board = {
    cards: [card('c1', 1, 'the card being ruled on')],
    columns: [{ id: 'backlog', name: 'Backlog', order: 0 }],
    conversations: [msg('m1', 'a comment worth ruling on', 'bo', 'c1', 1)],
    nextShortId: 2,
  };
  await withBrowserServer(async ({ server: s, browser }) => {
    const page = await browser.newPage();
    const writes = receivingWrites(page, /\/api\/decisions/);
    const bodies = capture(page, /\/api\/decisions/);
    await page.goto(`${s.baseUrl}/commons.html?node=c1`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.cv-ruling-btn', { timeout: 5000 });
    await page.click('.cv-ruling-btn');
    await page.waitForSelector('.cv-ruling-form', { timeout: 5000 });
    await page.evaluate(() => { const r = document.querySelector('.cv-ruling-reopens'); r.value = 'the read path is the blocker'; r.dispatchEvent(new Event('input', { bubbles: true })); });

    await page.click('.cv-ruling-record');
    await page.waitForFunction(() => (document.querySelector('.cv-ruling-status')?.textContent || '') === "Say who's making this change first.", { timeout: 5000 });
    assert.equal(await page.$eval('.cv-ruling-status', (e) => e.textContent), MESSAGE, 'the refusal is shown verbatim');
    assert.deepEqual(writes, [], 'no decision was recorded without a name');

    await chooseIdentity(page, 'ada');
    await page.click('.cv-ruling-record');
    await page.waitForFunction(() => /Recorded/.test(document.querySelector('.cv-ruling-status')?.textContent || ''), { timeout: 5000 });
    assert.equal(writes.length, 1, 'exactly one decision reached the server');
    assert.equal(bodies[0].decidedBy, 'ada', 'the ruling names the chosen person');
  }, { server: { board, env: { SCRUM_ROSTER_FILE: rosterFile } }, launch: { headless: 'new', args: ['--no-sandbox'] } });
});

// B14–B17 — turn 2 of #2724: a typed name becomes a seat key, a stored name
// resolves on the commons, and the identity sentence is said and then cleared.
test('#2724 B14 a typed name that belongs to a seat is stored as that seat\'s key', async () => {
  await withBrowserServer(async ({ server: s, browser }) => {
    const page = await browser.newPage();
    await page.goto(`${s.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    await page.$eval('#settings-by', (el) => { el.value = 'Ada'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    assert.equal(await page.evaluate((k) => localStorage.getItem(k), IDENTITY), 'ada', 'the display name is stored as the seat key');

    await page.$eval('#settings-by', (el) => el.dispatchEvent(new Event('blur', { bubbles: true })));
    assert.equal(await page.$eval('#settings-by', (e) => e.value), 'ada', 'leaving the box shows the key it belongs to');
  }, { server: server(), launch: { headless: 'new' } });
});

test('#2724 B14 two seats sharing a display name leave the typed name as typed', async () => {
  await withBrowserServer(async ({ server: s, browser }) => {
    const page = await browser.newPage();
    await page.goto(`${s.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    await page.$eval('#settings-by', (el) => { el.value = 'Comet'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    assert.equal(await page.evaluate((k) => localStorage.getItem(k), IDENTITY), 'Comet',
      'two seats named Comet is no unique match, so no seat is guessed');

    await page.$eval('#settings-by', (el) => el.dispatchEvent(new Event('blur', { bubbles: true })));
    assert.equal(await page.$eval('#settings-by', (e) => e.value), 'Comet', 'and the box keeps what was typed');
  }, { server: dupServer(), launch: { headless: 'new' } });
});

test('#2724 B15 a stored display name selects its seat on the commons, and names the talk control', async () => {
  await withBrowserServer(async ({ server: s, browser }) => {
    const opened = await api(s.baseUrl, 'POST', '/api/talks', { with: 'bo', title: 'a talk about Ada', by: 'ada' });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const id = opened.body.id;
    const page = await browser.newPage();
    page.on('dialog', (d) => d.accept().catch(() => {}));
    const bodies = capture(page, /\/api\/talks\//);

    await page.goto(`${s.baseUrl}/commons.html`, { waitUntil: 'domcontentloaded' });
    await page.evaluate((k) => localStorage.setItem(k, 'Ada'), IDENTITY);
    await page.goto(`${s.baseUrl}/commons.html?conversation=${id}`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.cv-who', { timeout: 5000 });
    await page.waitForSelector('#talk-close', { timeout: 5000 });
    assert.equal(await page.$eval('.cv-who', (e) => e.value), 'ada', 'the "post as" box selects the seat the stored name belongs to');

    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 5000 }).catch(() => { /* may already be back */ }),
      page.click('#talk-close'),
    ]);
    for (let i = 0; i < 50 && bodies.length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(bodies.length, 1, 'the talk close reached the server');
    assert.equal(bodies[0].by, 'ada', 'the talk control sends the same name the box shows, not the stored spelling');

    // A stored name that matches no seat is nobody chosen on this page. This
    // uses a fresh page because a talk prefills the composer, so leaving asks,
    // and the test accepts.
    const page2 = await browser.newPage();
    page2.on('dialog', (d) => d.accept().catch(() => {}));
    await page2.goto(`${s.baseUrl}/commons.html`, { waitUntil: 'domcontentloaded' });
    await page2.evaluate((k) => localStorage.setItem(k, 'Someone nobody knows'), IDENTITY);
    await page2.goto(`${s.baseUrl}/commons.html`, { waitUntil: 'networkidle0' });
    await page2.waitForSelector('.cv-who', { timeout: 5000 });
    assert.equal(await page2.$eval('.cv-who', (e) => e.value), '', 'an unknown stored name is nobody chosen');
  }, { server: server(), launch: { headless: 'new' } });
});

test('#2724 B15 two seats sharing a display name is nobody chosen on the commons', async () => {
  await withBrowserServer(async ({ server: s, browser }) => {
    const page = await browser.newPage();
    await page.goto(`${s.baseUrl}/commons.html`, { waitUntil: 'domcontentloaded' });
    await page.evaluate((k) => localStorage.setItem(k, 'Comet'), IDENTITY);
    await page.goto(`${s.baseUrl}/commons.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.cv-who', { timeout: 5000 });
    assert.equal(await page.$eval('.cv-who', (e) => e.value), '', 'with two seats named Comet, neither is picked');
  }, { server: dupServer(), launch: { headless: 'new' } });
});

test('#2724 B16 a reaction with nobody chosen says the sentence on the composer and sends nothing', async () => {
  const board = makeBoardFixture({ conversations: [msg('c1', 'a post to react to', 'bo', null, 1)] });
  await withBrowserServer(async ({ server: s, browser }) => {
    const page = await browser.newPage();
    await page.evaluateOnNewDocument(() => { try { localStorage.removeItem('manyhands.identity'); } catch { /* none */ } });
    const toggles = await fakeReactions(page);
    await page.goto(`${s.baseUrl}/commons.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.cv-msg .cv-reaction', { timeout: 8000 });

    await page.click('.cv-msg .cv-reaction');
    await page.waitForFunction(() => (document.querySelector('.cv-attach-status')?.textContent || '') === "Say who's making this change first.", { timeout: 5000 });
    assert.equal(await page.$eval('.cv-attach-status', (e) => e.textContent), MESSAGE, 'the exact sentence is on the composer status line');
    assert.deepEqual(toggles, [], 'no reaction was sent');
  }, { server: { board, env: { SCRUM_ROSTER_FILE: rosterFile } }, launch: { headless: 'new', args: ['--no-sandbox'] } });
});

test('#2724 B17 the sentence leaves as soon as a name is chosen and after a post', async () => {
  await withBrowserServer(async ({ server: s, browser }) => {
    const page = await browser.newPage();
    const posts = [];
    page.on('request', (r) => { if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/conversations') { try { posts.push(JSON.parse(r.postData() || '{}')); } catch { posts.push(null); } } });
    await page.goto(`${s.baseUrl}/commons.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.cv-who', { timeout: 5000 });

    // no name yet: a post is refused with the sentence on the composer's line
    await page.$eval('.cv-input', (ta) => { ta.value = 'first try'; ta.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.evaluate(() => document.querySelector('.cv-form').requestSubmit());
    await page.waitForFunction((m) => (document.querySelector('.cv-attach-status')?.textContent || '') === m, { timeout: 5000 }, MESSAGE);
    assert.deepEqual(posts, [], 'the refused post was not sent');

    // choosing a name answers it at once
    await page.select('.cv-who', 'ada');
    await page.waitForFunction(() => (document.querySelector('.cv-attach-status')?.textContent || '') === '', { timeout: 5000 });
    assert.equal(await page.$eval('.cv-attach-status', (e) => e.textContent), '', 'the sentence left as soon as a name was chosen');

    // no name again, then a name set WITHOUT its change event: only the post can clear it
    await page.select('.cv-who', '');
    await page.$eval('.cv-input', (ta) => { ta.value = 'a real post'; ta.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.evaluate(() => document.querySelector('.cv-form').requestSubmit());
    await page.waitForFunction((m) => (document.querySelector('.cv-attach-status')?.textContent || '') === m, { timeout: 5000 }, MESSAGE);
    await page.$eval('.cv-who', (el) => { el.value = 'ada'; });
    await page.evaluate(() => document.querySelector('.cv-form').requestSubmit());
    await page.waitForFunction(() => (document.querySelector('.cv-attach-status')?.textContent || '') === '', { timeout: 5000 });
    assert.equal(posts.length, 1, 'the post reached the server');
    assert.equal(await page.$eval('.cv-attach-status', (e) => e.textContent), '', 'the sentence left after the post was sent');
  }, { server: server(), launch: { headless: 'new' } });
});

// B18 — with nobody chosen the way to react is still on screen, and it says who
// to choose first; once a name is chosen the same button opens the palette.
test('#2724 B18 with nobody chosen every post offers the add button; a name chosen then opens the palette', async () => {
  const board = makeBoardFixture({ conversations: [msg('c1', 'a first post', 'bo', null, 1), msg('c2', 'a second post', 'bo', null, 2)] });
  await withBrowserServer(async ({ server: s, browser }) => {
    const page = await browser.newPage();
    await page.evaluateOnNewDocument(() => { try { localStorage.removeItem('manyhands.identity'); } catch { /* none */ } });
    const toggles = await fakeReactions(page);
    await page.goto(`${s.baseUrl}/commons.html`, { waitUntil: 'networkidle0' });
    await page.waitForFunction(() => document.querySelectorAll('.cv-msg .cv-reaction-add').length >= 2, { timeout: 8000 });
    assert.equal(await page.$$eval('.cv-msg .cv-reaction-add', (b) => b.length), 2, 'every post offers the add button with nobody chosen');

    await page.click('.cv-msg .cv-reaction-add');
    await page.waitForFunction(() => (document.querySelector('.cv-attach-status')?.textContent || '') === "Say who's making this change first.", { timeout: 5000 });
    assert.equal(await page.$eval('.cv-attach-status', (e) => e.textContent), MESSAGE, 'the exact sentence is on the composer status line');
    assert.deepEqual(toggles, [], 'no reaction request was sent');

    await page.select('.cv-who', 'ada');
    await page.waitForFunction(() => document.querySelectorAll('.cv-msg .cv-reaction-picker').length >= 2, { timeout: 5000 });
    await page.click('.cv-msg .cv-reaction-add');
    await page.waitForFunction(() => { const p = document.querySelector('.cv-msg .cv-reaction-picker'); return !!p && p.hidden === false; }, { timeout: 5000 });
    assert.equal(await page.$eval('.cv-msg .cv-reaction-picker', (p) => p.hidden), false, 'a chosen name opens the palette');
  }, { server: { board, env: { SCRUM_ROSTER_FILE: rosterFile } }, launch: { headless: 'new', args: ['--no-sandbox'] } });
});
