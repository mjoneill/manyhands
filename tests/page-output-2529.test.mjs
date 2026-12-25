/**
 * #2529 — four places where a value a seat can store reached a page as markup.
 * Each row stores a payload through the same door a real writer would use (REST,
 * or a board file for a field REST now refuses), loads the real page in a real
 * browser, and asserts that nothing broke out and no injected handler ran.
 *
 * The render must be safe ON ITS OWN: a value that reached the store before the
 * server refused it (an old record, a direct file edit) must still render inert.
 *
 * Puppeteer against an isolated server (own port + temp board), never the live one.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withBrowserServer } from './helpers/harness.mjs';

const ts = '2026-05-01T00:00:00.000Z';
// Breaks out of a "…"-quoted attribute AND works as bare markup in text, so one
// payload tests both contexts. data-pwn names the field that broke out.
const PWN = (field) => `x"><img data-pwn="${field}" src=q onerror="window.__pwned=(window.__pwned||0)+1">`;

const post = (base, p, body) => fetch(`${base}${p}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

const card = (shortId, title, extra = {}) => ({
  id: `c${shortId}`, shortId, title, description: '', type: 'task',
  assignees: ['unassigned'], labels: [], for: '', priority: null,
  column: 'backlog', order: shortId, createdAt: ts, updatedAt: ts,
  relationships: { relatedTo: [], blockedBy: [] }, ...extra,
});

/** Load a page, let any onerror fire, and report what broke out. */
async function breakouts(browser, url, settle) {
  const page = await browser.newPage();
  await page.goto(url, { waitUntil: 'networkidle0' });
  if (settle) await settle(page);
  await new Promise((r) => setTimeout(r, 300));
  const injected = await page.$$eval('[data-pwn]', (els) => els.map((e) => e.getAttribute('data-pwn')));
  const pwned = await page.evaluate(() => window.__pwned || 0);
  return { page, injected, pwned };
}

test('#2529 F1 an agent name and emoji render as text in the assignee picker on load', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    // The agent is written the way an agent would write it: REST create. The
    // payloads are stored directly as a board record too, below, so the render
    // is tested even once the server refuses markup on create.
    const r = await post(server.baseUrl, '/api/agents', {
      by: 'tester', seatKey: 'helper', prompt: 'p', name: PWN('agent-name'), emoji: PWN('agent-emoji'),
      model: { model: 'm', protocol: 'openai' },
    });
    const created = r.status === 201;
    const { page, injected, pwned } = await breakouts(browser, `${server.baseUrl}/`);
    if (created) {
      assert.deepEqual(injected, [], `agent fields broke out on the board page: ${injected.join(', ')}`);
      assert.equal(pwned, 0, 'no injected handler ran');
      const label = await page.$$eval('#card-assignees-group label', (els) => els.map((e) => e.textContent).join('\n'));
      assert.ok(label.includes(PWN('agent-name')), 'the name shows as its literal text');
    } else {
      // Refused at the door: the name must not be stored as markup at all.
      assert.equal(r.status, 400, `markup in a name is refused, got ${r.status}`);
    }
  }, { launch: { headless: 'new' } });
});

test('#2529 F1b an old agent record holding markup still renders inert', async () => {
  const board = {
    cards: [card(1, 'Anchor')],
    columns: [{ id: 'backlog', name: 'Backlog', order: 0 }, { id: 'done', name: 'Done', order: 1 }],
    conversations: [], nextShortId: 2,
    agents: [{
      '@id': 'https://scrumboard.local/agent/helper', '@type': 'scrum:Agent', 'scrum:seatKey': 'helper',
      name: PWN('old-agent-name'), 'scrum:emoji': PWN('old-agent-emoji'),
      'scrum:model': 'm', 'scrum:modelSpec': { model: 'm', protocol: 'openai' },
      'scrum:contextPolicy': 'thread', 'scrum:toolGrant': [], 'scrum:residency': 'guest', 'scrum:state': 'invited',
      'scrum:importedAt': ts,
    }],
  };
  await withBrowserServer(async ({ server, browser }) => {
    const { injected, pwned } = await breakouts(browser, `${server.baseUrl}/`);
    assert.deepEqual(injected, [], `a stored agent record broke out: ${injected.join(', ')}`);
    assert.equal(pwned, 0, 'no injected handler ran');
  }, { server: { board }, launch: { headless: 'new' } });
});

test('#2529 F3 a column id renders only inside attributes, never as markup', async () => {
  const board = {
    cards: [card(1, 'Anchor', { column: PWN('column-id') })],
    columns: [
      { id: 'backlog', name: 'Backlog', order: 0 },
      { id: PWN('column-id'), name: 'Odd', order: 1 },
    ],
    conversations: [], nextShortId: 2,
  };
  await withBrowserServer(async ({ server, browser }) => {
    const { injected, pwned } = await breakouts(browser, `${server.baseUrl}/`,
      (page) => page.waitForSelector('.column-header', { timeout: 5000 }));
    assert.deepEqual(injected, [], `a column id broke out: ${injected.join(', ')}`);
    assert.equal(pwned, 0, 'no injected handler ran');
  }, { server: { board }, launch: { headless: 'new' } });
});

test('#2529 F4 a card title inside the blocked and blocking badges stays inside the attribute', async () => {
  const board = {
    cards: [
      card(1, PWN('blocker-title')),
      // Each badge names the OTHER card, so both titles carry a payload.
      card(2, PWN('waiting-title'), { relationships: { relatedTo: [], blockedBy: [1] } }),
    ],
    columns: [{ id: 'backlog', name: 'Backlog', order: 0 }, { id: 'done', name: 'Done', order: 1 }],
    conversations: [], nextShortId: 3,
  };
  await withBrowserServer(async ({ server, browser }) => {
    const { page, injected, pwned } = await breakouts(browser, `${server.baseUrl}/`,
      (p) => p.waitForSelector('.card', { timeout: 5000 }));
    assert.deepEqual(injected, [], `a title broke out of a badge attribute: ${injected.join(', ')}`);
    assert.equal(pwned, 0, 'no injected handler ran');
    // Both badges exist and carry the full title as their literal attribute text.
    const titles = await page.$$eval('.relationship-badge-blocked, .relationship-badge-blocking', (els) => els.map((e) => e.getAttribute('title')));
    assert.equal(titles.length, 2, 'one blocked badge and one blocking badge render');
    assert.ok(titles.some((t) => t.includes(PWN('blocker-title'))), `the blocked badge holds the raw title: ${titles}`);
    assert.ok(titles.some((t) => t.includes(PWN('waiting-title'))), `the blocking badge holds the raw title: ${titles}`);
  }, { server: { board }, launch: { headless: 'new' } });
});

test('#2529 F2 a stored sampling value renders as a value in Settings, never as markup', async () => {
  const board = {
    cards: [card(1, 'Anchor')],
    columns: [{ id: 'backlog', name: 'Backlog', order: 0 }, { id: 'done', name: 'Done', order: 1 }],
    conversations: [], nextShortId: 2,
    agents: [{
      '@id': 'https://scrumboard.local/agent/helper', '@type': 'scrum:Agent', 'scrum:seatKey': 'helper',
      name: 'Helper', 'scrum:emoji': null,
      'scrum:model': 'm',
      'scrum:modelSpec': { model: 'm', protocol: 'openai', sampling: { temperature: PWN('temperature'), maxTokens: PWN('max-tokens') } },
      'scrum:contextPolicy': 'thread', 'scrum:toolGrant': [], 'scrum:residency': 'guest', 'scrum:state': 'invited',
      'scrum:importedAt': ts,
    }],
  };
  await withBrowserServer(async ({ server, browser }) => {
    const { injected, pwned } = await breakouts(browser, `${server.baseUrl}/settings.html`,
      (p) => p.waitForSelector('[data-agent-temperature]', { timeout: 8000 }));
    assert.deepEqual(injected, [], `a sampling value broke out in Settings: ${injected.join(', ')}`);
    assert.equal(pwned, 0, 'no injected handler ran');
  }, { server: { board }, launch: { headless: 'new' } });
});

// ── The door: the server refuses to STORE markup where a page shows the value ──
import { startRestServer } from './helpers/harness.mjs';

const patch = (base, p, body) => fetch(`${base}${p}`, {
  method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const agentBody = (extra) => ({ by: 'tester', seatKey: 'helper', prompt: 'p', model: { model: 'm', protocol: 'openai' }, ...extra });

test('#2529 S1 an agent name or emoji carrying markup is refused on create and on PATCH; plain ones are kept', async () => {
  const s = await startRestServer();
  try {
    for (const bad of [{ name: 'a<b' }, { name: 'x" onmouseover="y' }, { emoji: '<img src=q>' }, { emoji: '">' }]) {
      const r = await post(s.baseUrl, '/api/agents', agentBody({ seatKey: 'bad', ...bad }));
      assert.equal(r.status, 400, `create refuses ${JSON.stringify(bad)}`);
    }
    const ok = await post(s.baseUrl, '/api/agents', agentBody({ name: "Robin's helper — 2nd", emoji: '🦊' }));
    assert.equal(ok.status, 201, 'a plain name with an apostrophe and a dash, and a real emoji, are accepted');
    for (const bad of [{ name: '</label><b>' }, { emoji: 'a>b' }]) {
      const r = await patch(s.baseUrl, '/api/agents/helper', { by: 'tester', ...bad });
      assert.equal(r.status, 400, `PATCH refuses ${JSON.stringify(bad)}`);
    }
    const list = await (await fetch(`${s.baseUrl}/api/agents`)).json();
    const back = (Array.isArray(list) ? list : list.agents).find((x) => (x.seatKey || x.seat) === 'helper');
    assert.equal(back && back.name, "Robin's helper — 2nd", 'the refused PATCH left the name unchanged');
  } finally { await s.stop(); }
});

test('#2529 S2 sampling inside an inline model spec is checked on create and on PATCH, not only the top-level field', async () => {
  const s = await startRestServer();
  try {
    const bad = await post(s.baseUrl, '/api/agents', agentBody({ model: { model: 'm', protocol: 'openai', sampling: { temperature: '<b>' } } }));
    assert.equal(bad.status, 400, 'a non-number temperature in model.sampling is refused on create');
    const good = await post(s.baseUrl, '/api/agents', agentBody({ model: { model: 'm', protocol: 'openai', sampling: { temperature: 0.7, maxTokens: 512 } } }));
    assert.equal(good.status, 201, 'numeric sampling is accepted');
    const badPatch = await patch(s.baseUrl, '/api/agents/helper', { by: 'tester', model: { model: 'm', protocol: 'openai', sampling: { maxTokens: '"><b>' } } });
    assert.equal(badPatch.status, 400, 'a non-number maxTokens in a replacement model spec is refused');
  } finally { await s.stop(); }
});

test('#2529 S3 a column id outside letters, digits, - and _ is refused; a normal one is kept', async () => {
  const s = await startRestServer();
  try {
    for (const id of ['a"b', 'x><img', 'has space', '']) {
      const r = await post(s.baseUrl, '/api/columns', { id, name: 'X' });
      assert.equal(r.status, 400, `column id ${JSON.stringify(id)} is refused`);
    }
    const ok = await post(s.baseUrl, '/api/columns', { id: 'review_2-b', name: 'Review' });
    assert.equal(ok.status, 201, 'a column id of letters, digits, - and _ is accepted');
    const auto = await post(s.baseUrl, '/api/columns', { name: 'No id given' });
    assert.equal(auto.status, 201, 'a column with no id still gets a generated one');
  } finally { await s.stop(); }
});

test('#2529 L1 a column already saved with an odd id keeps showing and keeps its cards', async () => {
  const legacy = 'old col';
  const board = {
    cards: [card(1, 'Lives in the old column', { column: legacy })],
    columns: [{ id: 'backlog', name: 'Backlog', order: 0 }, { id: legacy, name: 'Old column', order: 1 }],
    conversations: [], nextShortId: 2,
  };
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    await page.goto(`${server.baseUrl}/`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.column-header', { timeout: 5000 });
    const shown = await page.$$eval('.column-header', (hs) => hs.map((h) => ({ id: h.dataset.columnId, text: h.textContent })));
    const col = shown.find((h) => h.id === legacy);
    assert.ok(col, `the legacy column renders, found by its id (${JSON.stringify(shown.map((h) => h.id))})`);
    assert.ok(col.text.includes('Old column'), 'with its name');
    const titles = await page.$$eval('.card .card-title', (els) => els.map((e) => e.textContent));
    assert.ok(titles.includes('Lives in the old column'), 'and the card saved in it still shows');
  }, { server: { board }, launch: { headless: 'new' } });
});

// The name-edit half of the legacy-id row (#2529 review). It fails today for a reason older
// than #2529: /api/columns/:id never decodes the URL segment, so an id with a space
// answers 404 (#2562). Kept as a TODO row so it turns green when #2562 lands.
test('#2529 L1b a column already saved with an odd id takes a name edit through REST', { todo: '#2562: the column route does not decode its id' }, async () => {
  const legacy = 'old col';
  const board = {
    cards: [card(1, 'Anchor', { column: legacy })],
    columns: [{ id: 'backlog', name: 'Backlog', order: 0 }, { id: legacy, name: 'Old column', order: 1 }],
    conversations: [], nextShortId: 2,
  };
  const s = await startRestServer({ board });
  try {
    const r = await patch(s.baseUrl, `/api/columns/${encodeURIComponent(legacy)}`, { name: 'Renamed old column', by: 'tester' });
    assert.equal(r.status, 200, `a name edit on a legacy-id column is accepted (${r.status})`);
  } finally { await s.stop(); }
});

// ── The page policy (fix 3): the browser runs only scripts the server wrote ──
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PROJECT_DIR } from './helpers/harness.mjs';

const PAGES = ['/', '/commons.html', '/insights.html', '/reading.html', '/retreat.html', '/settings.html', '/wiki.html', '/seat-chat.html'];   // #2656 joins
const plainBoard = () => ({
  cards: [card(1, 'Anchor')],
  columns: [{ id: 'backlog', name: 'Backlog', order: 0 }, { id: 'done', name: 'Done', order: 1 }],
  conversations: [], nextShortId: 2,
});
const directives = (h) => Object.fromEntries(String(h || '').split(';').map((d) => d.trim()).filter(Boolean)
  .map((d) => { const [k, ...v] = d.split(/\s+/); return [k, v]; }));

/** Record every policy refusal the page sees, from before its first script runs. */
async function watchedPage(browser) {
  const page = await browser.newPage();
  const refused = [];
  page.on('console', (m) => { if (/Content Security Policy|Refused to (execute|run|load)/i.test(m.text())) refused.push(m.text()); });
  await page.evaluateOnNewDocument(() => {
    window.__violations = [];
    document.addEventListener('securitypolicyviolation', (e) => window.__violations.push(`${e.violatedDirective} ${e.blockedURI || 'inline'}`));
  });
  return { page, refused };
}

test('#2529 P1 every page answers with the policy: scripts by hash only, no inline allowance, not frameable', async () => {
  const s = await startRestServer({ board: plainBoard() });
  try {
    for (const p of PAGES) {
      const r = await fetch(`${s.baseUrl}${p}`);
      assert.equal(r.status, 200, `${p} serves`);
      const h = r.headers.get('content-security-policy');
      assert.ok(h, `${p} carries a Content-Security-Policy header`);
      const d = directives(h);
      assert.ok(d['script-src'], `${p}: script-src is set`);
      assert.ok(!d['script-src'].includes("'unsafe-inline'") && !d['script-src'].includes("'unsafe-eval'"), `${p}: no unsafe-inline or unsafe-eval (${d['script-src'].join(' ')})`);
      assert.ok(d['script-src'].some((x) => x.startsWith("'sha256-")), `${p}: its inline scripts are allowed by hash`);
      assert.deepEqual(d['frame-ancestors'], ["'none'"], `${p}: frame-ancestors 'none'`);
      assert.deepEqual(d['object-src'], ["'none'"], `${p}: object-src 'none'`);
      assert.deepEqual(d['base-uri'], ["'none'"], `${p}: base-uri 'none'`);
      assert.deepEqual(d['connect-src'], ["'self'"], `${p}: connect-src 'self'`);
      assert.deepEqual(d['form-action'], ["'self'"], `${p}: form-action 'self'`);
    }
    const api = await fetch(`${s.baseUrl}/api/cards`);
    assert.equal(api.headers.get('content-security-policy'), null, 'CONTROL: a JSON route carries no page policy, so the check reads pages, not every response');
  } finally { await s.stop(); }
});

test('#2529 P2 a normal load of every page runs its own scripts and the policy refuses nothing', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    for (const p of PAGES) {
      const { page, refused } = await watchedPage(browser);
      await page.goto(`${server.baseUrl}${p}`, { waitUntil: 'networkidle0' });
      await new Promise((r) => setTimeout(r, 300));
      const ran = await page.evaluate(() => typeof globalThis.__SCRUM_ROSTER__ === 'object');
      assert.ok(ran, `${p}: the server's injected roster script ran (CONTROL: the policy is not blocking the page's own scripts)`);
      const v = await page.evaluate(() => window.__violations);
      assert.deepEqual([...v, ...refused], [], `${p}: no policy refusals on a normal load`);
      await page.close();
    }
  }, { server: { board: plainBoard() }, launch: { headless: 'new' } });
});

test('#2529 P3 with no escaping at all, the policy alone stops an injected <img onerror>', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const { page } = await watchedPage(browser);
    await page.goto(`${server.baseUrl}/`, { waitUntil: 'networkidle0' });
    // Stands in for a render site that forgot to escape: raw markup straight into the page.
    await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<img data-pwn="raw" src=q onerror="window.__pwned=(window.__pwned||0)+1">'));
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(await page.$$eval('img[data-pwn="raw"]', (e) => e.length), 1, 'CONTROL: the markup really is in the page');
    assert.equal(await page.evaluate(() => window.__pwned || 0), 0, 'its inline handler did not run');
    const v = await page.evaluate(() => window.__violations);
    assert.ok(v.some((x) => /script-src/.test(x)), `the browser reports refusing it under script-src (${JSON.stringify(v)})`);
  }, { server: { board: plainBoard() }, launch: { headless: 'new' } });
});

/** A scratch copy of this tree with ONE line of server.js changed, for P4. */
function brokenEscapeTree() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p4-2529-'));
  const files = execFileSync('git', ['ls-files'], { cwd: PROJECT_DIR, encoding: 'utf8' }).split('\n').filter((f) => f && !f.startsWith('tests/'));
  for (const f of files) {
    const from = path.join(PROJECT_DIR, f); if (!fs.existsSync(from)) continue;
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.copyFileSync(from, path.join(dir, f));
  }
  fs.symlinkSync(path.join(PROJECT_DIR, 'node_modules'), path.join(dir, 'node_modules'));
  const file = path.join(dir, 'server.js'); const src = fs.readFileSync(file, 'utf8');
  const escape = ".replace(/</g, '\\\\u003c')";
  assert.ok(src.includes(`JSON.stringify(currentRoster())${escape}`), 'precondition: the roster escape is where the mutation expects it (a mutation that never applies proves nothing)');
  fs.writeFileSync(file, src.replace(`JSON.stringify(currentRoster())${escape}`, 'JSON.stringify(currentRoster())'));
  return dir;
}

test('#2529 P4 when the roster escape is broken, the stray script it lets into the page is refused', async () => {
  const dir = brokenEscapeTree();
  const board = { ...plainBoard(), agents: [{
    '@id': 'https://scrumboard.local/agent/helper', '@type': 'scrum:Agent', 'scrum:seatKey': 'helper',
    name: 'x</script><script>window.__pwned=(window.__pwned||0)+1</script>', 'scrum:emoji': null,
    'scrum:model': 'm', 'scrum:modelSpec': { model: 'm', protocol: 'openai' },
    'scrum:contextPolicy': 'thread', 'scrum:toolGrant': [], 'scrum:residency': 'guest', 'scrum:state': 'invited', 'scrum:importedAt': ts,
  }] };
  try {
    await withBrowserServer(async ({ server, browser }) => {
      const html = await (await fetch(`${server.baseUrl}/`)).text();
      assert.ok(html.includes('<script>window.__pwned=(window.__pwned||0)+1</script>'), 'CONTROL: with the escape broken, a stray script block really is in the served page');
      const { page } = await watchedPage(browser);
      await page.goto(`${server.baseUrl}/`, { waitUntil: 'networkidle0' });
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(await page.evaluate(() => window.__pwned || 0), 0, 'the stray block did not run');
      const v = await page.evaluate(() => window.__violations);
      assert.ok(v.some((x) => /script-src/.test(x)), `the browser reports refusing it (${JSON.stringify(v)})`);
    }, { server: { board, projectDir: dir }, launch: { headless: 'new' } });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2529 L2 a card moves into and out of a column already saved with an odd id', async () => {
  const legacy = 'old col';
  const board = {
    cards: [card(1, 'Mover')],
    columns: [{ id: 'backlog', name: 'Backlog', order: 0 }, { id: legacy, name: 'Old column', order: 1 }, { id: 'done', name: 'Done', order: 2 }],
    conversations: [], nextShortId: 2,
  };
  const s = await startRestServer({ board });
  try {
    const into = await patch(s.baseUrl, '/api/cards/c1', { column: legacy, by: 'tester' });
    assert.equal(into.status, 200, `moving the card INTO the legacy column is accepted (${into.status})`);
    assert.equal((await (await fetch(`${s.baseUrl}/api/cards/c1`)).json()).column, legacy, 'and it reads back in that column');
    const out = await patch(s.baseUrl, '/api/cards/c1', { column: 'backlog', by: 'tester' });
    assert.equal(out.status, 200, `moving it back OUT is accepted (${out.status})`);
    assert.equal((await (await fetch(`${s.baseUrl}/api/cards/c1`)).json()).column, 'backlog', 'and it reads back in backlog');
  } finally { await s.stop(); }
});

test('#2529 P5 a page checked out with Windows line endings still runs its own scripts', async () => {
  // Git for Windows converts LF to CRLF on checkout by default. A browser turns CRLF
  // (and a lone CR) into LF before hashing a script, so a hash of the raw bytes on
  // disk would never match and every page would be dead.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p5-2529-'));
  try {
    for (const f of ['index.html', 'settings.html']) {
      const lf = fs.readFileSync(path.join(PROJECT_DIR, f), 'utf8');
      fs.writeFileSync(path.join(dir, f), lf.replace(/\r?\n/g, '\r\n'));
    }
    assert.ok(fs.readFileSync(path.join(dir, 'index.html'), 'utf8').includes('\r\n'), 'precondition: the copy really has CRLF endings');
    await withBrowserServer(async ({ server, browser }) => {
      for (const p of ['/', '/settings.html']) {
        const { page, refused } = await watchedPage(browser);
        await page.goto(`${server.baseUrl}${p}`, { waitUntil: 'networkidle0' });
        await new Promise((r) => setTimeout(r, 300));
        const v = await page.evaluate(() => window.__violations);
        assert.deepEqual([...v, ...refused], [], `${p} (CRLF): no policy refusals`);
        // A name each page's OWN file declares (not one the server injects), so this proves the on-disk script ran.
        const own = p === '/' ? 'ROSTER' : 'esc';
        assert.ok(await page.evaluate((n) => { try { return typeof (0, eval)(n) !== 'undefined'; } catch { return false; } }, own), `${p} (CRLF): the page's own script ran (${own} is defined)`);
        await page.close();
      }
    }, { server: { board: plainBoard(), staticDir: dir }, launch: { headless: 'new' } });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2529 S4 the roster save refuses markup in a seat name or glyph; a roster file that already holds one still loads', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4-2529-'));
  const file = path.join(dir, 'roster.json');
  const odd = 'Old <b>seat</b>';
  fs.writeFileSync(file, JSON.stringify({ seats: { ada: { name: 'Ada', color: '#7cc4a0' }, old: { name: odd, glyph: '"', color: '#336699' } } }, null, 2));
  const s = await startRestServer({ board: plainBoard(), env: { SCRUM_ROSTER_FILE: file } });
  const post = (seats) => fetch(`${s.baseUrl}/api/roster`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seats }) });
  try {
    const loaded = (await (await fetch(`${s.baseUrl}/api/roster`)).json()).seats || {};
    assert.equal(loaded.old?.name, odd, 'an existing roster file holding markup in a name still loads, unchanged');
    for (const [label, seat] of [['name', { name: 'a<b', color: '#7cc4a0' }], ['name quote', { name: 'say "hi"', color: '#7cc4a0' }], ['glyph', { name: 'Ada', glyph: '<', color: '#7cc4a0' }], ['glyph backtick', { name: 'Ada', glyph: '`', color: '#7cc4a0' }]]) {
      const r = await post({ ada: seat });
      assert.equal(r.status, 400, `a save with markup in the ${label} is refused (${r.status})`);
    }
    const ok = await post({ ada: { name: "Robin's helper — 2nd", glyph: '🦊', color: '#7cc4a0' } });
    assert.equal(ok.status, 200, `CONTROL: a plain name with an apostrophe, a dash and an emoji glyph is saved (${ok.status})`);
    assert.equal((await (await fetch(`${s.baseUrl}/api/roster`)).json()).seats?.ada?.name, "Robin's helper — 2nd", 'and reads back');
  } finally { await s.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
