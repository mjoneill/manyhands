/**
 * #1417 — the nightly suite-watch exited 1 every night for two reasons of its
 * own: cleanup died EACCES inside the deploy fixture's read-only serve/ dir
 * (after the verdict), and the launchd PATH had no /usr/sbin so #884's tests
 * could not find `lsof` and read false-red for four nights.
 *
 * Sabotage: rmTreeForce without the chmod walk ⇒ the read-only fixture test
 * throws EACCES (the control proves the fixture really is undeletable by a
 * plain rmSync); the PATH prepend removed ⇒ the served run's suite cannot
 * see /usr/sbin and its probe test fails.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTreeForce, withSystemBins, SYSTEM_BIN_DIRS } from '../scripts/watch-env.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WATCH = path.join(ROOT, 'scripts', 'suite-watch.mjs');

// The shape scripts/deploy.sh leaves behind: a read-only directory holding read-only files.
function readOnlyFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ro-1417-'));
  const serve = path.join(dir, 'tree', '.scratch-tests', 'deploy-x', 'serve');
  fs.mkdirSync(serve, { recursive: true });
  fs.writeFileSync(path.join(serve, 'DEPLOYED-SHA'), 'abc\n');
  fs.writeFileSync(path.join(serve, 'DO-NOT-EDIT-HERE.md'), 'prod\n');
  fs.chmodSync(path.join(serve, 'DEPLOYED-SHA'), 0o444);
  fs.chmodSync(path.join(serve, 'DO-NOT-EDIT-HERE.md'), 0o444);
  fs.chmodSync(serve, 0o555);
  return { dir, serve };
}

// #1886 — the control measures "undeletable", not one platform's spelling of it. Node 22 reports
// EACCES/EPERM here; Node 24+ on macOS reports ENOTEMPTY for the same fixture (measured 10-09 and
// 11-12). Pinning the code made the control fail on a tree where the fixture was still undeletable.
// Still honest: a fixture that is NOT read-only is removed whole, so the throw does not happen and
// the row fails; and if a throw ever left nothing behind, the survival check fails it.
test('#1417 CONTROL — a plain rmSync cannot remove the read-only deploy fixture, which is the nightly crash', () => {
  const { dir, serve } = readOnlyFixture();
  try {
    let code = null;
    assert.throws(() => fs.rmSync(dir, { recursive: true, force: true }), (e) => { code = e.code; return true; },
      'the fixture is genuinely undeletable the old way');
    assert.ok(fs.existsSync(path.join(serve, 'DEPLOYED-SHA')), `the read-only file survived the plain rmSync (it threw ${code})`);
  } finally { try { rmTreeForce(dir); } catch { /* the feature test below covers it */ } }
});

test('#1417 rmTreeForce removes the read-only deploy fixture whole, and is a no-op on a path that does not exist', () => {
  const { dir } = readOnlyFixture();
  rmTreeForce(dir);
  assert.equal(fs.existsSync(dir), false, 'the tree is gone');
  rmTreeForce(dir);   // idempotent
  rmTreeForce(null);
});

test('#1417 withSystemBins puts /usr/sbin and /sbin on a PATH that lacks them, once, and leaves a PATH that has them alone', () => {
  const plist = '/opt/homebrew/opt/node@22/bin:/opt/homebrew/bin:/usr/bin:/bin';   // the launchd plist's PATH, verbatim
  const fixed = withSystemBins(plist);
  for (const d of SYSTEM_BIN_DIRS) assert.ok(fixed.split(':').includes(d), `${d} on the PATH`);
  assert.ok(fixed.startsWith(plist), 'the launcher\'s order is kept; the system dirs are appended');
  assert.equal(withSystemBins(fixed), fixed, 'idempotent');
  assert.equal(withSystemBins(''), SYSTEM_BIN_DIRS.join(':'), 'an empty PATH still finds them');
});

// Served: the WATCHER itself, over a fixture universe whose one test asserts the
// thing #884's tests needed — that `lsof` is findable. Run with the plist's PATH.
test('#1417 the suite the watcher spawns can find lsof — the plist PATH without /usr/sbin is repaired in the watcher, not the plist', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw1417-'));
  fs.mkdirSync(path.join(dir, 'tests')); fs.mkdirSync(path.join(dir, 'scripts'));
  for (const f of ['run-tests.sh', 'run-test-files.mjs', 'verdict-ledger.mjs', 'suite-tmp.mjs', 'proc-env-owned.py', 'host-guard.mjs', 'suite-lock.mjs']) {   // #1672/#1588 — the runner imports suite-tmp, host-guard and the launch gate
    const src = path.join(ROOT, 'scripts', f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dir, 'scripts', f));
  }
  fs.mkdirSync(path.join(dir, 'core'), { recursive: true }); fs.copyFileSync(path.join(ROOT, 'core', 'is-main.mjs'), path.join(dir, 'core', 'is-main.mjs'));   // #1588 — suite-lock.mjs imports it (#2539)
  fs.chmodSync(path.join(dir, 'scripts', 'run-tests.sh'), 0o755);
  // #1637 — the watch fails closed without a required-coverage manifest; this universe is about the PATH, so it states an explicit empty list
  fs.writeFileSync(path.join(dir, 'scripts', 'suite-watch-required.json'), '[]\n');
  fs.writeFileSync(path.join(dir, 'tests', 'lsof.test.mjs'),
    'import { test } from "node:test"; import a from "node:assert/strict"; import { execSync } from "node:child_process";\n'
    + 'test("lsof resolves on this PATH", () => { a.doesNotThrow(() => execSync("lsof -v", { stdio: "pipe" }), "lsof must be findable"); a.ok(process.env.PATH.split(":").includes("/usr/sbin"), process.env.PATH); });\n');
  const state = path.join(dir, 'watch.state');
  const env = { ...process.env, PATH: [path.dirname(process.execPath), '/opt/homebrew/bin', '/usr/bin', '/bin'].join(':'),   // the RUNNING node's dir, not a mac-only path: the runner has no /opt/homebrew
    SUITE_WATCH_REPO: dir, SUITE_WATCH_STATE: state, SUITE_WATCH_DRYRUN: '1', SUITE_WATCH_NO_CLONE: '1',
    SUITE_WATCH_ARTIFACTS: fs.mkdtempSync(path.join(os.tmpdir(), 'art1417-')), SCRUM_VERDICT_LEDGER: path.join(dir, 'ledger.jsonl'),
    RUN_TESTS_SUITE_LOCK_DIR: path.join(dir, 'suite-lock'), RUN_TESTS_NOW: '2026-12-19T12:00:00',
    RUN_TESTS_LOAD_PROBE: path.join(dir, 'load'), RUN_TESTS_LOAD_CEILING: '100' };
  fs.writeFileSync(path.join(dir, 'load'), '0');
  for (const k of Object.keys(env)) if (k.startsWith('NODE_TEST')) delete env[k];
  delete env.NODE_OPTIONS;
  delete env.RUN_TESTS_SUITE_LOCK_RUN_ID; delete env.RUN_TESTS_SUITE_LOCK_TOKEN; delete env.RUN_TESTS_SUITE_TOKEN; delete env.RUN_TESTS_FORCE_HOURS;
  const out = await new Promise((resolve) => {
    const p = spawn(process.execPath, [WATCH], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let o = ''; p.stdout.on('data', (c) => { o += c; }); p.stderr.on('data', (c) => { o += c; });
    p.on('close', (code) => resolve({ code, o }));
  });
  assert.equal(out.code, 0, out.o);
  assert.doesNotMatch(out.o, /DRYRUN would post/, `a green universe posts nothing — the lsof probe passed:\n${out.o.slice(-1500)}`);
  fs.rmSync(dir, { recursive: true, force: true });
});
