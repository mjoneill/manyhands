/**
 * #649 — the command index: one place the owner can look up what he can type, kept current by this file.
 *
 *   K1  DRIFT, code → index: every command-shaped pattern in core/ has an index entry. Adding a command without an
 *       entry fails here.
 *   K2  DRIFT, index → code: every composer or board entry's examples are accepted by the REAL parser. An entry for a
 *       command that was removed, or a form that no longer parses, fails here.
 *   K3  THE PANEL (jsdom): the index renders one section per surface, in order, with each command and its forms.
 *   K4  THE COMPOSER (a real browser on commons.html): the "/" button next to Post opens the index and closes it, and
 *       it never posts anything.
 *
 * NOT covered, by name: index.html's own Commons side panel (a second composer that does not use
 * core/conversation-view.mjs, so neither `/shrug` nor this button reaches it; the index entry says so); the terminal
 * entry's commands (a pointer to the installed tool's help, never a copy of it); a lookup for seats (dropped by the PO
 * at 13:48Z: seats already get their exact MCP tool list each wake, and neither board command can be run by a seat).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { COMMANDS, SURFACES, commandsOn } from '../core/command-index.mjs';
import { renderCommandIndex } from '../core/command-index-view.mjs';
import { expandComposerCommands } from '../core/composer-commands.mjs';
import { parseGoalCommand } from '../core/goal-command.mjs';
import { makeBoardFixture, withBrowserServer, PROJECT_DIR } from './helpers/harness.mjs';

/** A regex literal that starts `/^\/word` and is followed by a group or the end is a COMMAND; one followed by `\/`,
 *  `-` or `\.` is a URL path (`/^\/api\/`, `/^\/abs\/`, `/^\/reading\.html`). */
const COMMAND_SHAPE = /\/\^\\\/([a-z][a-z0-9]*)(?=\(|\$)/gi;

function commandsInCore() {
  const dir = path.join(PROJECT_DIR, 'core');
  const found = new Map();
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.mjs') && n !== 'command-index.mjs')) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const m of src.matchAll(COMMAND_SHAPE)) found.set(`/${m[1].toLowerCase()}`, f);
  }
  return found;
}

test('K1 DRIFT, code → index: every command the code parses is in the index', () => {
  const found = commandsInCore();
  assert.ok(found.has('/goal') && found.has('/shrug'), `the scan finds the two known commands (control): ${[...found.keys()]}`);
  const indexed = new Set(COMMANDS.filter((c) => c.surface !== 'terminal').map((c) => c.name));
  for (const [name, file] of found) assert.ok(indexed.has(name), `${name} is parsed in core/${file} but has no entry in core/command-index.mjs`);
  // The shape must not swallow URL paths, or K1 would demand index entries for routes.
  const paths = ['/^\\/api\\/x/', '/^\\/abs\\/(.+)/', '/^\\/reading\\.html/', '/^\\/whitepaper-([a-z])/'];
  for (const p of paths) assert.equal([...p.matchAll(COMMAND_SHAPE)].length, 0, `a URL path is not a command: ${p}`);
});

test('K2 DRIFT, index → code: each entry\'s examples go through the real parser', () => {
  const roster = { ada: { name: 'Ada', kind: 'human' } };
  for (const c of COMMANDS) {
    assert.ok(SURFACES.some((s) => s.key === c.surface), `${c.name}: a known surface`);
    assert.ok(c.does && c.forms.length > 0, `${c.name}: says what it does, with at least one form`);
    if (c.surface === 'terminal') { assert.equal(c.examples.length, 0, 'a terminal entry is a pointer: nothing of ours to parse'); continue; }
    assert.ok(c.examples.length > 0, `${c.name}: has examples to check`);
    for (const ex of c.examples) {
      if (c.surface === 'composer') assert.notEqual(expandComposerCommands(ex), ex, `${c.name}: the composer changes ${JSON.stringify(ex)}`);
      else if (c.name === '/goal') {
        const r = parseGoalCommand({ author: 'ada', body: ex, roster });
        assert.ok(r && r.kind !== 'note', `${c.name}: ${JSON.stringify(ex)} parses as a command (${JSON.stringify(r)})`);
      } else assert.fail(`${c.name}: a board command with no parser wired into K2; add it`);
    }
  }
});

test('K3 THE PANEL renders every surface in order, each command with its forms', () => {
  const { window } = new JSDOM('<!doctype html><body></body>');
  const el = renderCommandIndex(window.document);
  const sections = [...el.querySelectorAll('[data-surface]')];
  assert.deepEqual(sections.map((s) => s.dataset.surface), SURFACES.map((s) => s.key), 'one section per surface, in index order');
  for (const s of sections) {
    const want = commandsOn(s.dataset.surface);
    const text = s.textContent;
    for (const c of want) {
      for (const f of c.forms) assert.ok(text.includes(f.usage), `${s.dataset.surface}: shows ${f.usage}`);
      if (c.who) assert.ok(text.includes(c.who), `${c.name}: says who may use it`);
    }
  }
  assert.ok(el.textContent.includes('/goal clear [#N] [reason]'), 'a variant is listed under its parent command');
});

const board = () => makeBoardFixture({ cards: [], conversations: [], nextShortId: 1 });

test('K4 THE COMPOSER: the "/" button opens and closes the index, and posts nothing', { timeout: 120000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    const posts = [];
    page.on('request', (r) => { if (r.method() === 'POST' && /\/api\/conversations$/.test(new URL(r.url()).pathname)) posts.push(r.url()); });
    await page.goto(`${server.baseUrl}/commons.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.cv-input', { timeout: 8000 });
    // commons.html folds an empty composer to one line (#536); it opens when you click into it, as a writer would.
    await page.click('.cv-input');
    const btn = await page.waitForSelector('.cv-commands-btn', { visible: true, timeout: 8000 });
    const shown = () => page.evaluate(() => { const p = document.querySelector('.cv-commands'); return !!p && !p.hidden; });
    assert.equal(await shown(), false, 'closed until asked for');
    await btn.click();
    assert.equal(await shown(), true, 'the button opens the index');
    const text = await page.evaluate(() => document.querySelector('.cv-commands').innerText);
    assert.match(text, /\/goal status/, 'it is the real index');
    assert.match(text, /<tool> --help/, 'with the terminal pointer');
    assert.equal(await page.evaluate(() => document.querySelector('.cv-commands-btn').getAttribute('aria-expanded')), 'true');
    await btn.click();
    assert.equal(await shown(), false, 'a second click closes it');
    assert.equal(posts.length, 0, 'opening the index posts nothing');
  }, { server: { board: board() }, launch: { headless: 'new' } });
});

