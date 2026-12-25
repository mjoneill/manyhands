/**
 * #1835: a stale node_modules must fail LOUDLY before any test runs, not as a code red.
 *
 * Measured 2026-11-08: the shared dev tree that most worktrees symlink dated from 08-04 and held no @langchain/*,
 * so the LangGraph saver files failed to load on every one of them, and the red read as a code failure.
 * scripts/run-tests.sh now compares the installed tree with the checkout's lockfile, dev packages included, and
 * refuses on drift. These rows cross that seam: a fixture repo with its own lockfile and node_modules, run
 * through the real run-tests.sh, with a marker file that proves whether the test file ran at all.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkInstalled } from '../scripts/deploy-deps-check.mjs';

const run = promisify(execFile);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// One temp root for the whole file, removed in after(): the suite's tmp-leak guard counts anything left behind.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'deps1835-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const SCRATCH_LEDGER = path.join(TMP, 'ledger.jsonl');
const SCRATCH_LOCK = path.join(TMP, 'suite-lock');
const LOAD_PROBE = path.join(TMP, 'load');
fs.writeFileSync(LOAD_PROBE, '0');   // #1588: host guard is on for full fixtures; deterministic quiet host
const HOURS = path.join(TMP, 'test-hours.json');
fs.writeFileSync(HOURS, JSON.stringify({ weekdays: { start: '21:00', end: '07:00' }, weekends: 'any' }));

// The inner `node --test` must not inherit the outer runner's context (see run-tests-helper.test.mjs).
function cleanEnv() {
  const env = {
    ...process.env, SCRUM_VERDICT_LEDGER: SCRATCH_LEDGER,
    RUN_TESTS_SUITE_LOCK_DIR: SCRATCH_LOCK,
    RUN_TESTS_NOW: '2026-12-19T12:00:00',
    RUN_TESTS_HOURS_FILE: HOURS,
    RUN_TESTS_LOAD_PROBE: LOAD_PROBE,
    RUN_TESTS_LOAD_CEILING: '100',
  };
  for (const k of Object.keys(env)) if (k.startsWith('NODE_TEST')) delete env[k];
  delete env.NODE_OPTIONS;
  delete env.RUN_TESTS_SUITE_LOCK_RUN_ID;
  delete env.RUN_TESTS_SUITE_LOCK_TOKEN;
  delete env.RUN_TESTS_SUITE_TOKEN;
  delete env.RUN_TESTS_FORCE_HOURS;
  delete env.RUN_TESTS_HOURS_FILE;
  env.RUN_TESTS_HOURS_FILE = HOURS;
  return env;
}

const LOCK = {
  name: 'fx', lockfileVersion: 3, requires: true,
  packages: {
    '': { name: 'fx' },
    'node_modules/prodpkg': { version: '1.0.0' },
    'node_modules/devpkg': { version: '2.0.0', dev: true },
  },
};

function fixture(name, { lock = LOCK, installed = { prodpkg: '1.0.0', devpkg: '2.0.0' } } = {}) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  // the same runner universe run-tests-helper.test.mjs copies, plus the checker this card wires in
  for (const f of ['run-tests.sh', 'run-test-files.mjs', 'verdict-ledger.mjs', 'suite-tmp.mjs', 'proc-env-owned.py',
    'host-guard.mjs', 'suite-lock.mjs', 'deploy-deps-check.mjs']) {
    const src = path.join(ROOT, 'scripts', f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dir, 'scripts', f));
  }
  fs.mkdirSync(path.join(dir, 'core'), { recursive: true }); fs.copyFileSync(path.join(ROOT, 'core', 'is-main.mjs'), path.join(dir, 'core', 'is-main.mjs'));   // #1588 — suite-lock.mjs imports it (#2539)
  if (lock) fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock));
  for (const [pkg, version] of Object.entries(installed)) {
    if (version === null) continue;
    fs.mkdirSync(path.join(dir, 'node_modules', pkg), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', pkg, 'package.json'), JSON.stringify({ name: pkg, version }));
  }
  const marker = path.join(dir, 'RAN');
  fs.writeFileSync(path.join(dir, 'tests', 'only.test.mjs'), `
    import { test } from 'node:test';
    import fs from 'node:fs';
    test('green', () => { fs.writeFileSync(${JSON.stringify(marker)}, 'yes'); });
  `);
  return { dir, marker };
}

async function runTests(dir) {
  try {
    const { stdout } = await run('sh', [path.join(dir, 'scripts', 'run-tests.sh')], { env: cleanEnv() });
    return { code: 0, out: stdout };
  } catch (e) {
    return { code: e.code, out: String(e.stdout) + String(e.stderr) };
  }
}

test('checkInstalled: a dev-only drift is ignored by default (the deploy contract) and caught with includeDev', () => {
  const { dir } = fixture('unit', { installed: { prodpkg: '1.0.0', devpkg: '1.9.0' } });
  const prod = checkInstalled(dir);
  assert.deepEqual(prod.mismatches, [], 'production never loads dev packages, so the deploy check stays as it was');
  assert.equal(prod.checked, 1);
  const all = checkInstalled(dir, undefined, { includeDev: true });
  assert.equal(all.checked, 2);
  assert.deepEqual(all.mismatches.map((m) => [m.name, m.want, m.have]), [['devpkg', '2.0.0', '1.9.0']]);
});

test('run-tests.sh REFUSES on drift, names the package, and runs no test', async () => {
  const { dir, marker } = fixture('drift', { installed: { prodpkg: '1.0.0', devpkg: '1.9.0' } });
  const r = await runTests(dir);
  assert.equal(r.code, 2, `a drifted tree must refuse, not run: ${r.out.slice(0, 400)}`);
  assert.match(r.out, /REFUSED: node_modules does not match package-lock\.json/);
  assert.match(r.out, /MISMATCH devpkg: lockfile 2\.0\.0, installed 1\.9\.0/, 'the drift is named');
  assert.equal(fs.existsSync(marker), false, 'no test file ran against the stale tree');
});

test('run-tests.sh REFUSES when a locked package is absent (the 11-08 specimen: no @langchain at all)', async () => {
  const { dir, marker } = fixture('absent', { installed: { prodpkg: null, devpkg: '2.0.0' } });
  const r = await runTests(dir);
  assert.equal(r.code, 2);
  assert.match(r.out, /MISMATCH prodpkg: lockfile 1\.0\.0, installed absent/);
  assert.equal(fs.existsSync(marker), false);
});

test('the refusal names the SAFE fix: a linked (shared) tree gets its own install, never a rebuild of the shared one', async () => {
  // An older branch whose lockfile differs from the shared tree is refused. If the message said "rebuild it", following
  // it would rebuild the SHARED tree from that branch's lockfile and break every other tree linking it.
  const shared = fixture('shared-src', { installed: { prodpkg: '1.0.0', devpkg: '1.9.0' } });
  const { dir: linked, marker } = fixture('linked', { installed: {} });
  fs.symlinkSync(path.join(shared.dir, 'node_modules'), path.join(linked, 'node_modules'));
  const r = await runTests(linked);
  assert.equal(r.code, 2);
  assert.match(r.out, /LINK to a shared tree\. Do NOT rebuild the shared tree for one branch/);
  assert.match(r.out, /rm node_modules \(removes the link only\) && npm ci/);
  assert.equal(fs.existsSync(marker), false);

  const own = await runTests(shared.dir);
  assert.equal(own.code, 2);
  assert.doesNotMatch(own.out, /LINK to a shared tree/, 'a tree the checkout owns is not told it is shared');
  assert.match(own.out, /fix: npm ci in .*shared-src \(this checkout's own tree\)/);
});

test('#2543 with the package store in the checkout, a linked tree\'s refusal names the deps-link command and whether a copy exists', async () => {
  const shared = fixture('shared-src-2543', { installed: { prodpkg: '1.0.0', devpkg: '1.9.0' } });
  const { dir: linked, marker } = fixture('linked-2543', { installed: {} });
  for (const f of ['scripts/deps-link.mjs', 'core/deps-store.mjs']) fs.copyFileSync(path.join(ROOT, f), path.join(linked, f));
  fs.writeFileSync(path.join(linked, 'package.json'), '{"name":"fx"}');
  fs.symlinkSync(path.join(shared.dir, 'node_modules'), path.join(linked, 'node_modules'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'deps-store-2543-'));
  const env = { ...cleanEnv(), MANYHANDS_DEPS_STORE: store };
  let r;
  try { const { stdout } = await run('sh', [path.join(linked, 'scripts', 'run-tests.sh')], { env }); r = { code: 0, out: stdout }; } catch (e) { r = { code: e.code, out: String(e.stdout) + String(e.stderr) }; }
  assert.equal(r.code, 2);
  assert.match(r.out, /fix: no copy for this lockfile yet \([0-9a-f]{16}\); make and link it with: node scripts\/deps-link\.mjs --make \(#2543\)/);
  assert.doesNotMatch(r.out, /rebuild it beside and swap/, 'the old hand rebuild is no longer the advice');
  assert.equal(fs.existsSync(marker), false);
  fs.rmSync(store, { recursive: true, force: true });
});

test('fail-closed: a checker that exits 0 WITHOUT its verdict line is refused, not read as an all-clear', async () => {
  // The header's claim is "an unchecked tree must not read as an all-clear". A checker that crashed quietly, or a
  // future one that returns early, can exit 0 having printed nothing. Without the verdict-line clause that would run.
  const { dir, marker } = fixture('silent-checker');
  fs.writeFileSync(path.join(dir, 'scripts', 'deploy-deps-check.mjs'), 'process.exit(0);\n');
  const r = await runTests(dir);
  assert.equal(r.code, 2, `a silent exit 0 must refuse: ${r.out.slice(0, 400)}`);
  assert.match(r.out, /REFUSED/);
  assert.equal(fs.existsSync(marker), false, 'no test ran on an unchecked tree');
});

test('run-tests.sh runs as before when the tree matches the lockfile', async () => {
  const { dir, marker } = fixture('instep');
  const r = await runTests(dir);
  assert.equal(r.code, 0, r.out.slice(0, 400));
  assert.doesNotMatch(r.out, /REFUSED/);
  assert.equal(fs.existsSync(marker), true, 'the test file ran');
});

test('a tree with no lockfile is not checked, says so, and still runs (the harness fixtures copy run-tests.sh alone)', async () => {
  const { dir, marker } = fixture('nolock', { lock: null });
  const r = await runTests(dir);
  assert.equal(r.code, 0, r.out.slice(0, 400));
  assert.match(r.out, /deps: not checked/);
  assert.equal(fs.existsSync(marker), true);
});
