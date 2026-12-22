/**
 * #2539 — a script started THROUGH A SYMLINK does its work.
 *
 * Production runs scripts through `manyhands-serve`, a symlink to a release folder (#2438). Scripts compared
 * process.argv[1] with import.meta.url as plain paths, so through the link each one loaded, did nothing and exited 0:
 * no database backup and no alarm from 12-19 to 12-22. Exit 0 is what hid it, so every row here looks at OUTPUT or at
 * a file on disk, and each has the resolved path as its control.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMain } from '../core/is-main.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { spawnExecutor } from './helpers/graph-executor-proc.mjs';

const ROOT = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ismain-')));
const SERVE = path.join(TMP, 'serve'); fs.symlinkSync(ROOT, SERVE);
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const PY = process.env.GRAPH_EXECUTOR_PYTHON || path.join(ROOT, 'graph-executor', '.venv', 'bin', 'python');
const HAVE_PY = fs.existsSync(PY) && spawnSync(PY, ['-c', 'import pyoxigraph'], { stdio: 'ignore' }).status === 0;

test('#2539 isMain: true by the real path and through a symlink; false for an import, no script, or a missing file', () => {
  const url = pathToFileURL(path.join(ROOT, 'core', 'is-main.mjs')).href;
  assert.equal(isMain(url, path.join(ROOT, 'core', 'is-main.mjs')), true);
  assert.equal(isMain(url, path.join(SERVE, 'core', 'is-main.mjs')), true);
  assert.equal(isMain(url, path.join(ROOT, 'server.js')), false);
  assert.equal(isMain(url, ''), false);
  assert.equal(isMain(url, path.join(ROOT, 'no-such-file.mjs')), false);
});

// Every script a launchd job, the deploy or the build launcher starts through the serve folder. An unknown flag is the
// probe: a script that runs refuses it out loud and touches nothing; one that thinks it was imported says nothing.
const STARTED = ['graph-store-backup-schedule', 'graph-store-backup-monitor', 'graph-store-backup-alert', 'graph-store-backup-watch',
  'graph-store-backup', 'graph-executor-healthcheck', 'announce-publisher', 'builder-egress-proxy', 'builder-sandbox'];
for (const name of STARTED) {
  test(`#2539 ${name} runs when started through a symlink, exactly as by its real path`, () => {
    const run = (root) => spawnSync(process.execPath, [path.join(root, 'scripts', `${name}.mjs`), '--no-such-flag'], { encoding: 'utf8', timeout: 20_000 });
    const real = run(ROOT); const linked = run(SERVE);
    assert.notEqual(real.status, 0, 'control: the real path refuses the flag');
    assert.match(real.stdout + real.stderr, /--no-such-flag/, 'control: and names it');
    assert.equal(linked.status, real.status);
    assert.match(linked.stdout + linked.stderr, /--no-such-flag/);
  });
}

test('#2539 the sandbox generator writes a real profile through a symlink (an empty one stops every build)', () => {
  const r = spawnSync(process.execPath, [path.join(SERVE, 'scripts', 'builder-sandbox.mjs'), '--worktree', TMP, '--tmp', TMP], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\(version 1\)/);
});

test('#2539 the scheduled backup, started through a symlink, leaves a NEW verified copy on disk',
  { skip: HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}` }, async () => {
    const store = path.join(TMP, 'store'); const ckpt = path.join(TMP, 'ckpt'); const dest = path.join(TMP, 'dest'); fs.mkdirSync(dest);
    fs.mkdirSync(store);
    const e = await spawnExecutor(['--store', store, '--port', '0', '--dataset-id', 'ismain', '--create', '--checkpoint-dir', ckpt]);
    try {
      const op = { kind: 'rule', opId: 'urn:ex:op/ismain-1', actor: 'urn:ex:admin', rule: { iri: 'urn:ex:R/ismain-1' } };
      assert.equal((await createGraphClient({ baseUrl: e.baseUrl }).update(op)).outcome, 'APPLIED');
      for (const [root, want] of [[SERVE, 1], [ROOT, 2]]) {
        const before = Date.now();
        const r = await new Promise((resolve) => {
          const p = spawn(process.execPath, [path.join(root, 'scripts', 'graph-store-backup-schedule.mjs'),
            '--url', e.baseUrl, '--dest', dest, '--checkpoint-dir', ckpt, '--store', store, '--python', PY], { stdio: ['ignore', 'pipe', 'pipe'] });
          let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
          p.on('exit', (status) => resolve({ status, out }));
        });
        assert.equal(r.status, 0, r.out);
        const copies = fs.readdirSync(dest).filter((n) => /^graph-store-\d{8}T\d{6}Z$/.test(n));
        assert.equal(copies.length, want, `a new copy by ${root === SERVE ? 'the symlink' : 'the real path'}: ${r.out}`);
        const newest = path.join(dest, copies.sort().at(-1), 'backup-manifest.json');
        assert.ok(Date.parse(JSON.parse(fs.readFileSync(newest, 'utf8')).takenAt) >= before - 1000, 'taken by THIS run');
        await new Promise((ok) => setTimeout(ok, 1100));   // copy names are to the second
      }
    } finally { e.proc.kill('SIGKILL'); }
  });

test('#2539 no script or tool compares process.argv[1] with import.meta.url as plain paths', () => {
  const bad = [];
  for (const dir of ['scripts', 'tools', '.']) for (const f of fs.readdirSync(path.join(ROOT, dir)).filter((n) => /\.(mjs|js)$/.test(n))) {
    const src = fs.readFileSync(path.join(ROOT, dir, f), 'utf8');
    for (const line of src.split('\n')) {
      if (/^\s*(\/\/|\*)/.test(line) || !/import\.meta\.url/.test(line) || !/argv\[1\]/.test(line)) continue;
      if (!/realpathSync\(process\.argv\[1\]\)|\breal\(process\.argv\[1\]\)/.test(line)) bad.push(`${path.join(dir, f)}: ${line.trim().slice(0, 120)}`);
    }
  }
  assert.deepEqual(bad, [], 'use isMain(import.meta.url) from core/is-main.mjs');
});
