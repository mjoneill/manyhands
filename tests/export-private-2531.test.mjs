/**
 * #2531 slice C — exports use a new private folder (never overwrite), the
 * server resolves a real parent before containment, refusal logs redact reason
 * and response, and the misses log stops at its cap.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { startRestServer, makeBoardFixture, PROJECT_DIR } from './helpers/harness.mjs';

const EXPORTER = path.join(PROJECT_DIR, 'export-board.mjs');
const mode = (p) => fs.statSync(p).mode & 0o777;
const walk = (root) => fs.readdirSync(root, { recursive: true }).map((n) => path.join(root, String(n))).filter((p) => { try { return fs.lstatSync(p).isFile(); } catch { return false; } });

const board = makeBoardFixture({ cards: [{ id: 'c1', shortId: 1, title: 'a card', column: 'backlog', createdAt: '2026-06-24T00:00:00.000Z', updatedAt: '2026-06-24T00:00:00.000Z' }], nextShortId: 2 });

test('#2531 C1 an export creates a new private folder, refuses an existing one, and leaves it unchanged', async () => {
  const s = await startRestServer({ board, staticDir: PROJECT_DIR });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'export-private-'));
  const out = path.join(root, 'out');
  try {
    const first = spawnSync(process.execPath, [EXPORTER, '--out', out, '--base', s.baseUrl, '--raw', '--spaces', 'cards'], { encoding: 'utf8' });
    assert.equal(first.status, 0, `first export: ${first.stderr.slice(0, 300)}`);
    assert.equal(mode(out) & 0o077, 0, 'the export folder is private (no group/other bits)');
    const files = walk(out);
    assert.ok(files.some((f) => f.endsWith('00-INDEX.md')), 'the index exists');
    for (const f of files) assert.equal(mode(f) & 0o077, 0, `${path.relative(out, f)} is private`);
    const before = new Map(files.map((f) => [f, fs.readFileSync(f, 'utf8')]));

    const second = spawnSync(process.execPath, [EXPORTER, '--out', out, '--base', s.baseUrl, '--raw', '--spaces', 'cards'], { encoding: 'utf8' });
    assert.notEqual(second.status, 0, 'an export into an existing folder refuses');
    assert.match(second.stderr + second.stdout, /already exists/);
    assert.deepEqual(walk(out).sort(), [...before.keys()].sort(), 'no file added on the refused run');
    for (const [f, bytes] of before) assert.equal(fs.readFileSync(f, 'utf8'), bytes, `${path.basename(f)} unchanged`);
  } finally {
    await s.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('#2531 C2 the default export folder name carries the date and time, so two same-day exports get two folders', async () => {
  const s = await startRestServer({ board, staticDir: PROJECT_DIR });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'export-cwd-'));
  try {
    const run = () => spawnSync(process.execPath, [EXPORTER, '--base', s.baseUrl, '--raw', '--spaces', 'cards'], { encoding: 'utf8', cwd });
    const a = run(); assert.equal(a.status, 0, a.stderr.slice(0, 300));
    await new Promise((r) => setTimeout(r, 1100));
    const b = run(); assert.equal(b.status, 0, b.stderr.slice(0, 300));
    const dirs = fs.readdirSync(cwd).filter((n) => n.startsWith('board-export-'));
    assert.equal(dirs.length, 2, `two same-day exports made two folders (${dirs.join(', ')})`);
    for (const d of dirs) assert.match(d, /^board-export-\d{8}-\d{6}$/, `folder name has date and time: ${d}`);
  } finally {
    await s.stop();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('#2531 C3 the server checks a real parent folder before export containment, so a link inside the root cannot escape', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'export-root-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'export-outside-'));
  fs.symlinkSync(outside, path.join(root, 'link'));
  const s = await startRestServer({ board, env: { SCRUM_EXPORT_ROOT: root, SCRUM_EXPORT_SCRIPT: path.join(PROJECT_DIR, 'export-board.mjs') } });
  try {
    const r = await fetch(`${s.baseUrl}/api/export`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ by: 'ada', out: path.join(root, 'link', 'new-export') }) });
    const body = await r.json();
    assert.equal(r.status, 400, `must refuse a linked parent outside the root (${r.status}: ${JSON.stringify(body)})`);
    assert.match(String(body.error), /out must be inside/);
    assert.equal(fs.existsSync(path.join(outside, 'new-export')), false, 'nothing was written through the link');
  } finally {
    await s.stop();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('#2531 C4 a refusal log entry redacts a token in reason and response (and request)', async () => {
  const s = await startRestServer({ board, staticDir: PROJECT_DIR });
  const dir = path.dirname(s.boardFile);
  const token = `mh_${'A'.repeat(43)}`;
  try {
    const r = await fetch(`${s.baseUrl}/api/cards/1`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ column: token, by: 'ada' }) });
    assert.equal(r.status, 400, 'an unknown column is refused');
    const files = walk(dir);
    let saw = '';
    for (const f of files) { let t = ''; try { t = fs.readFileSync(f, 'utf8'); } catch { /* */ } if (t.includes('mh_[REDACTED]')) saw = t; assert.ok(!t.includes(token), `${path.basename(f)} leaked the token`); }
    assert.ok(saw.includes('mh_[REDACTED]'), 'the redaction marker is present in the refusal record');
  } finally {
    await s.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#2531 C5 the misses log stops at its cap', async () => {
  const s = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_MISS_LOG_MAX_BYTES: '600' } });
  const file = s.boardFile.replace(/\.json$/, '') + '-misses.jsonl';
  try {
    for (let i = 0; i < 20; i++) await fetch(`${s.baseUrl}/api/cards?sortBy=title&as=ada`);
    assert.ok(fs.existsSync(file), 'misses were recorded');
    const size1 = fs.statSync(file).size;
    assert.ok(size1 > 0 && size1 <= 600, `miss log size ${size1} stays under the 600-byte cap`);
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    assert.ok(lines.length >= 1 && lines.length < 20, `it stopped before all 20 entries (${lines.length})`);
    for (let i = 0; i < 5; i++) await fetch(`${s.baseUrl}/api/cards?sortBy=title&as=ada`);
    assert.equal(fs.statSync(file).size, size1, 'further misses do not grow the capped file');
    const m = await (await fetch(`${s.baseUrl}/api/misses`)).json();
    assert.equal(m.capped, true, '/api/misses says the log is capped');
    assert.equal(m.capBytes, 600, 'and names the cap');
    await s.waitForStderr(/miss log cap reached/, 5000);
    assert.match(s.stderr(), /miss log cap reached/, 'one stderr line says the cap was reached');
    assert.equal(typeof m.bytes, 'number', 'the payload reports the bytes on disk too');
    const saved = s.boardFile;
    await s.stop();
    // A fresh server reading the same full log must report capped before it sees any new miss.
    const s2 = await startRestServer({ boardFile: saved, env: { SCRUM_MISS_LOG_MAX_BYTES: '600' } });
    try {
      const fresh = await (await fetch(`${s2.baseUrl}/api/misses`)).json();
      assert.equal(fresh.capped, true, 'a restarted server reports capped from the file itself');
      assert.equal(fresh.capBytes, 600);
    } finally {
      await s2.stop();
      fs.rmSync(path.dirname(saved), { recursive: true, force: true });
    }
  } finally {
    if (s.proc && s.proc.exitCode === null) await s.stop();
  }
});
