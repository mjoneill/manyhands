/**
 * #2531 slice A — the web server hands out only the files the pages load.
 * The checked-in served-files.json is rebuilt from the seven pages' imports and
 * stylesheets; every other path is 404, whatever its name or the request's key.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { startRestServer, makeBoardFixture, PROJECT_DIR } from './helpers/harness.mjs';
import { buildServedFiles, PAGES, EXTRA } from '../scripts/build-served-files.mjs';
import { mintToken, hashToken } from '../core/credentials.mjs';

function rawGet(baseUrl, rawPath, headers = {}) {
  const u = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, method: 'GET', path: rawPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('#2531 S1 served-files.json is exactly what the page walk rebuilds — a new import cannot be forgotten', () => {
  const built = buildServedFiles(PROJECT_DIR);
  const onDisk = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'served-files.json'), 'utf8'));
  assert.deepEqual(onDisk, built, 'run node scripts/build-served-files.mjs');
  assert.equal(new Set(onDisk).size, onDisk.length, 'no duplicate entries');
  for (const page of PAGES) assert.ok(built.includes(`/${page}`), `${page} is on the list`);
  for (const extra of EXTRA) assert.ok(built.includes(`/${extra}`), `${extra} is on the list`);
  const coreFiles = built.filter((p) => p.startsWith('/core/'));
  // #2696: seat-chat.html loads budget-stop.mjs (why a seat is stopped on its budget)
  // #2656: seat-chat.html adds itself and three core files (its view, its render, and guest-chat.mjs, which the view imports)
  // #2688: and plan-hold.mjs, which the view imports to say the seat is on hold
  // #2706: and solo-note.mjs, which the room page imports to say who gets a message sent from a solo, and wake-rules.mjs, which it imports
  // #2729 slice 2: seat-chat.html loads guest-counts.mjs (the counts), and the chat view imports call-count.mjs (the shared note rule)
  // #2779: and late-reply-view.mjs, which the conversation view imports to say what came in while an answer was being written
  assert.equal(coreFiles.length, 40, 'the walk finds the 40 core files the pages load, not all of core/');
  assert.equal(built.length, 50, '8 pages + 40 core files + tests.js + robots.txt');
  assert.ok(built.includes('/robots.txt'), '#588 crawler control stays served as a named extra');
});

test('#2531 S2 every listed file is served, and / is index.html', async () => {
  const list = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'served-files.json'), 'utf8'));
  const s = await startRestServer({ board: makeBoardFixture() });
  try {
    const root = await fetch(`${s.baseUrl}/`);
    assert.equal(root.status, 200, '/ serves index.html');
    assert.match(await root.text(), /<html/i);
    for (const p of list) {
      const r = await fetch(`${s.baseUrl}${p}`);
      assert.equal(r.status, 200, `${p} must serve (got ${r.status})`);
      const body = await r.arrayBuffer();
      assert.ok(body.byteLength > 0, `${p} is non-empty`);
    }
    const favicon = await fetch(`${s.baseUrl}/favicon.ico`);
    assert.equal(favicon.status, 204, 'favicon keeps its empty answer');
  } finally {
    await s.stop();
  }
});

function tokensFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'served-files-tokens-'));
  const file = path.join(dir, 'seat-tokens.json');
  const token = mintToken();
  const future = new Date(Date.now() + 24 * 3600_000).toISOString();
  fs.writeFileSync(file, JSON.stringify({ seats: { probe: { credentials: [{ tokenHash: hashToken(token), scope: 'read', issuedAt: new Date().toISOString(), expiresAt: future, issuedBy: 'test', revokedAt: null, note: null }] } } }));
  return { dir, file, token };
}

test('#2531 S3 data, export, source and server-only files answer 404 even with a valid key; variants do too', async () => {
  const secrets = {
    'board-data.json': 'BOARD SECRET',
    'seat-tokens.json': 'TOKEN SECRET',
    'browser-sessions.json': 'SESSION SECRET',
    '.env': 'ENV SECRET',
    'server.js': 'SOURCE SECRET',
    'README.md': 'README SECRET',
    'core/knowledge-extraction.mjs': 'SERVER-ONLY SECRET',
    'core/graph-snapshot.mjs': 'SERVER-ONLY SECRET',
    'core/withheld-log.mjs': 'SERVER-ONLY SECRET',
    'scripts/build-served-files.mjs': 'SCRIPT SECRET',
    'board-data-events/events.jsonl': 'EVENT SECRET',
    'attachments/att-1': 'ATTACHMENT SECRET',
    'backups/x.json': 'BACKUP SECRET',
    'node_modules/pkg/index.js': 'NODE MODULES SECRET',
    'board-export-2026-12-22/index.html': 'EXPORT SECRET',
    'graph-store/current/LOG': 'GRAPH SECRET',
    'model-ledger.jsonl': 'LEDGER SECRET',
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'served-files-neg-'));
  for (const [rel, body] of Object.entries(secrets)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  const { dir: tdir, file: tfile, token } = tokensFile();
  const s = await startRestServer({ board: makeBoardFixture(), staticDir: dir, env: { SCRUM_AUTH: 'required', SCRUM_SEAT_TOKENS: tfile } });
  try {
    const auth = { Authorization: `Bearer ${token}` };
    const denied = [
      ...Object.keys(secrets),
      '//board-data.json', '/./board-data.json', '/BOARD-DATA.json', '/core/./theme.css', '/core/../server.js',
      '/CORE/theme.css', '/core/theme.css/', '/index.html/', '/scripts/../server.js', '/%2e%2e/server.js',
    ];
    for (const p of denied) {
      const r = await rawGet(s.baseUrl, p.startsWith('/') ? p : `/${p}`, auth);
      assert.equal(r.status, 404, `${p} must be 404 (got ${r.status})`);
      for (const secret of [...Object.values(secrets), 'SOURCE SECRET', 'BOARD SECRET']) {
        assert.ok(!r.body.includes(secret), `${p} leaked ${JSON.stringify(secret)}`);
      }
    }
    // CONTROL: the same key and server still serve a listed page from the same static root.
    fs.writeFileSync(path.join(dir, 'index.html'), 'LEGITIMATE PAGE');
    const ok = await rawGet(s.baseUrl, '/index.html', auth);
    assert.equal(ok.status, 200, `a listed page still serves (${ok.status})`);
    assert.ok(ok.body.includes('LEGITIMATE PAGE'));
  } finally {
    await s.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(tdir, { recursive: true, force: true });
  }
});


function tinyRoot(pageHtml) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'served-files-walk-'));
  for (const name of PAGES) fs.writeFileSync(path.join(dir, name), name === 'index.html' ? pageHtml : '<html></html>');
  fs.writeFileSync(path.join(dir, 'tests.js'), '');
  fs.writeFileSync(path.join(dir, 'robots.txt'), 'User-agent: *\nDisallow: /\n');
  return dir;
}

test('#2531 S5 the import walk crosses line breaks in an import statement', () => {
  const dir = tinyRoot('<html><script type="module">\nimport {\n  a,\n  b,\n} from "./core/multi.mjs";\n</script></html>');
  try {
    fs.mkdirSync(path.join(dir, 'core'));
    fs.writeFileSync(path.join(dir, 'core', 'multi.mjs'), 'export const a = 1;\nexport const b = 2;\n');
    assert.ok(buildServedFiles(dir).includes('/core/multi.mjs'), 'a multi-line import is on the list');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#2531 S6 the import walk fails loudly when a page or module names a file that does not exist', () => {
  const dir = tinyRoot('<html><script type="module">import x from "./core/nope.mjs";</script></html>');
  try {
    assert.throws(() => buildServedFiles(dir), /nope\.mjs.*not a file/, 'a missing import cannot silently fall out of the list');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#2531 S7 an import-looking phrase inside a comment does not enter the list or stop the build', () => {
  const dir = tinyRoot('<html><script type="module">\n// we export the list, as copied from "the old board"\n</script></html>');
  try {
    assert.doesNotThrow(() => buildServedFiles(dir), 'a comment naming a quoted phrase is not an import');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#2531 S8 two imports on one line are both found', () => {
  const dir = tinyRoot('<html><script type="module">import a from "./core/a.mjs"; import b from "./core/b.mjs";</script></html>');
  try {
    fs.mkdirSync(path.join(dir, 'core'));
    fs.writeFileSync(path.join(dir, 'core', 'a.mjs'), 'export default 1;\n');
    fs.writeFileSync(path.join(dir, 'core', 'b.mjs'), 'export default 2;\n');
    const list = buildServedFiles(dir);
    assert.ok(list.includes('/core/a.mjs'), 'the first import is listed');
    assert.ok(list.includes('/core/b.mjs'), 'the second import on the same line is listed too');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
