/**
 * #2531 slice B — data files and folders are private (owner-only).
 * The web server and graph process set umask 077 at start, so files they rewrite/create are 0600 and
 * folders 0700 even when the shell umask is 022. The server prints one line, with the fix command,
 * when the existing data folder is open to other accounts; it never changes that folder itself.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { startExecutor, killExecutor, HAVE_PY } from './helpers/graph-executor-proc.mjs';
import { applyPrivateUmask, dataFolderOpenLine } from '../core/private-mode.mjs';

const mode = (p) => fs.statSync(p).mode & 0o777;

function walk(root) {
  // Read each file's mode at the same moment it is listed: RocksDB may remove a store file while a test is still
  // looking, and a second stat() by path would race it (CI run 51560518945). A vanished entry is skipped; every
  // file still present is checked from the mode captured here.
  const out = [];
  const stack = [root];
  while (stack.length) {
    const p = stack.pop();
    let st; try { st = fs.lstatSync(p); } catch { continue; }
    if (st.isDirectory()) {
      let names; try { names = fs.readdirSync(p); } catch { continue; }
      for (const e of names) stack.push(path.join(p, e));
    } else if (st.isFile()) out.push({ path: p, mode: st.mode & 0o777 });
  }
  return out;
}

test('#2531 B1 applyPrivateUmask makes a newly created file 0600 and folder 0700', () => {
  const old = process.umask();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'private-mode-'));
  try {
    process.umask(0o022);
    applyPrivateUmask();
    const sub = path.join(dir, 'sub'); fs.mkdirSync(sub);
    const f = path.join(sub, 'f'); fs.writeFileSync(f, 'x');
    assert.equal(mode(sub) & 0o077, 0, 'folder has no group/other bits');
    assert.equal(mode(f) & 0o077, 0, 'file has no group/other bits');
    assert.equal(mode(f) & 0o600, 0o600, 'owner can still read and write');
  } finally { process.umask(old); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2531 B2 the startup line names an open folder and the fix command, and is silent for a private one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'private-line-'));
  try {
    fs.chmodSync(dir, 0o755);
    const line = dataFolderOpenLine(dir);
    assert.match(line, /open to other accounts/);
    assert.match(line, /755/);
    assert.ok(line.includes(`chmod -R go-rwx ${dir}`));
    fs.chmodSync(dir, 0o700);
    assert.equal(dataFolderOpenLine(dir), null);
    assert.equal(dataFolderOpenLine(path.join(dir, 'nope')), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2531 B3 a fresh write by the server under umask 022 leaves no data file open to other accounts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'private-server-'));
  const boardFile = path.join(dir, 'board-data.json');
  const old = process.umask(0o022);
  let s;
  try {
    fs.chmodSync(dir, 0o755);   // the existing data folder is open, so the startup line must say so
    const board = makeBoardFixture();
    s = await startRestServer({ board, boardFile, env: { SCRUM_DATA_DIR: dir } });
    process.umask(old);
    assert.match(s.stdout(), /open to other accounts/, 'one startup line names the open data folder');
    assert.ok(s.stdout().includes('chmod -R go-rwx'), 'and gives the command that fixes it');
    const made = await fetch(`${s.baseUrl}/api/cards`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'private data', createdBy: 'ada' }) });
    assert.equal(made.status, 201, `card created (${made.status})`);
    assert.ok(fs.existsSync(boardFile), 'the board file exists after the write');
    const files = walk(dir);
    assert.ok(files.length >= 2, `board and event/log files were written (${files.map((f) => f.path).join(', ')})`);
    for (const f of files) assert.equal(f.mode & 0o077, 0, `${path.relative(dir, f.path)} is owner-only (mode ${f.mode.toString(8)})`);
    for (const d of fs.readdirSync(dir)) {
      const p = path.join(dir, d);
      let st; try { st = fs.statSync(p); } catch { continue; }   // a .tmp file may be renamed away while the server runs
      if (st.isDirectory()) assert.equal(st.mode & 0o077, 0, `${d}/ is owner-only (mode ${(st.mode & 0o777).toString(8)})`);
    }
    assert.equal(mode(dir), 0o755, 'the existing data folder itself is left as it was; only the warning names it');
  } finally {
    process.umask(old);
    if (s) await s.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#2531 B4 the graph process under umask 022 creates a private store', { skip: !HAVE_PY && 'no executor python', timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'private-store-'));
  fs.chmodSync(dir, 0o755);
  const old = process.umask(0o022);
  let x = null;
  try {
    x = await startExecutor({ store: dir, datasetId: 'private-data-test', create: true });
    process.umask(old);
    // Stop the graph process before reading the store: at this point the store is still and every file it left
    // behind is checked (RocksDB compaction cannot remove one mid-walk). The finally still handles the error path.
    await killExecutor(x);
    x = null;
    const files = walk(dir);
    assert.ok(files.length > 0, 'the store wrote files');
    for (const f of files) assert.equal(f.mode & 0o077, 0, `${path.relative(dir, f.path)} is owner-only (mode ${f.mode.toString(8)})`);
  } finally {
    process.umask(old);
    if (x) await killExecutor(x);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
