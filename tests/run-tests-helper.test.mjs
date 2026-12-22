/**
 * #670 — the verdict pipeline's own controls.
 *
 * A test of a rail needs a positive control (the morning's lesson, applied
 * one level up): a runner that always exits zero is indistinguishable from a
 * green suite until it swallows a red one. So: deliberate-fail fixture must
 * produce nonzero; a green subset must produce zero WITH the exclusion
 * banner; the banner is what makes a subset-green unreportable as a green.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const HELPER = path.join(ROOT, 'scripts', 'run-tests.sh');
const FILE_RUNNER = path.join(ROOT, 'scripts', 'run-test-files.mjs');
const LEDGER = path.join(ROOT, 'scripts', 'verdict-ledger.mjs');

// #746 — every fixture run in this file goes to a scratch ledger, never the
// real one. This file's whole job is running the helper against DELIBERATELY RED
// fixtures, and one of its tests invokes it with NO ARGS — a full run by the
// pipeline's own definition, which is exactly what opts a run into recording.
// Without this redirect the suite's own harness would file `deliberate-red` and
// `only.test.mjs` as failing files in the live ledger every time it ran, and the
// first thing the flake counter ever said would be a libel of a file doing its
// job. Set at the ENV level so it covers every invocation here, including ones
// nobody has written yet.
const SCRATCH_670_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger670-'));
const SCRATCH_LEDGER = path.join(SCRATCH_670_DIR, 'ledger.jsonl');
const SCRATCH_LOCK_DIR = path.join(SCRATCH_670_DIR, 'suite-lock');
const SCRATCH_LOAD = path.join(SCRATCH_670_DIR, 'load');
fs.writeFileSync(SCRATCH_LOAD, '0');   // #1588: host guard is on for full fixtures; keep it quiet and deterministic
const SCRATCH_HOURS = path.join(SCRATCH_670_DIR, 'test-hours.json');
fs.writeFileSync(SCRATCH_HOURS, JSON.stringify({ weekdays: { start: '21:00', end: '07:00' }, weekends: 'any' }));

// The inner `node --test` must not inherit the OUTER runner's context, or it
// reports to our runner instead of exiting on its own verdict — the harness
// itself would mask the exit code, which is this card's entire subject.
function cleanEnv() {
  const env = {
    ...process.env, SCRUM_VERDICT_LEDGER: SCRATCH_LEDGER,
    // #1588 slice 1 — every fixture gets its own scratch lock, a fixed allowed launch clock and
    // a quiet host probe; never inherit an ancestor run's lock or hit the real host lock.
    RUN_TESTS_SUITE_LOCK_DIR: SCRATCH_LOCK_DIR,
    RUN_TESTS_NOW: '2026-12-19T12:00:00',
    RUN_TESTS_HOURS_FILE: SCRATCH_HOURS,
    RUN_TESTS_LOAD_PROBE: SCRATCH_LOAD,
    RUN_TESTS_LOAD_CEILING: '100',
  };
  for (const k of Object.keys(env)) if (k.startsWith('NODE_TEST')) delete env[k];
  delete env.NODE_OPTIONS;
  delete env.RUN_TESTS_SUITE_LOCK_RUN_ID;
  delete env.RUN_TESTS_SUITE_LOCK_TOKEN;
  delete env.RUN_TESTS_SUITE_TOKEN;
  delete env.RUN_TESTS_FORCE_HOURS;
  delete env.RUN_TESTS_HOURS_FILE;
  env.RUN_TESTS_HOURS_FILE = SCRATCH_HOURS;
  return env;
}

async function helper(...args) {
  try {
    const { stdout } = await run('sh', [HELPER, ...args], { env: cleanEnv() });
    return { code: 0, out: stdout };
  } catch (e) {
    return { code: e.code, out: String(e.stdout) + String(e.stderr) };
  }
}

async function waitFor(check, message, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(message);
}

// #998 — SIGTERM FIRST, then SIGKILL. This is not politeness; it is the only
// way the runner can reap its own children.
//
// The helper spawns each test file `detached`, so every file is its own
// process-group leader. Our `kill(-child.pid)` reaches the helper's group and
// CANNOT reach theirs — only the runner knows those pgids. SIGKILL is
// unhandleable, so a straight SIGKILL here left every file's group orphaned to
// pid 1, forever, once per run. Measured 2026-08-23: 11 such groups alive,
// oldest 7h40m, while this file's tests reported 8/8 green.
//
// SIGTERM gives run-test-files.mjs its one chance to reap. The SIGKILL below is
// the backstop for a runner that ignores or outlives the grace period.
async function stopTree(child, graceMs = 750) {
  if (!child || child.exitCode !== null) return;
  try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && child.exitCode === null && !child.killed) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (child.exitCode !== null) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
}

function summaryValues(out, name) {
  return [...out.matchAll(new RegExp(`^# ${name} (\\d+)$`, 'gm'))].map((match) => Number(match[1]));
}

function copyHelper(dir) {
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.copyFileSync(HELPER, path.join(dir, 'scripts', 'run-tests.sh'));
  if (fs.existsSync(FILE_RUNNER)) fs.copyFileSync(FILE_RUNNER, path.join(dir, 'scripts', 'run-test-files.mjs'));
  // run-test-files.mjs imports the ledger; a fixture universe missing it would
  // fail to start the runner at all, which reads as "the pipeline is broken"
  // rather than "the fixture is incomplete".
  if (fs.existsSync(LEDGER)) fs.copyFileSync(LEDGER, path.join(dir, 'scripts', 'verdict-ledger.mjs'));
  // #1672 — run-test-files.mjs imports the suite's temp owner too
  const SUITE_TMP = path.join(ROOT, 'scripts', 'suite-tmp.mjs');
  if (fs.existsSync(SUITE_TMP)) fs.copyFileSync(SUITE_TMP, path.join(dir, 'scripts', 'suite-tmp.mjs'));
  // ...and suite-tmp.mjs runs proc-env-owned.py on macOS to decide which processes are the run's
  const PROC_ENV = path.join(ROOT, 'scripts', 'proc-env-owned.py');
  if (fs.existsSync(PROC_ENV)) fs.copyFileSync(PROC_ENV, path.join(dir, 'scripts', 'proc-env-owned.py'));
  // #1588 — and the host-preservation guard it consults before and during a full suite, plus the launch gate
  const HOST_GUARD = path.join(ROOT, 'scripts', 'host-guard.mjs');
  if (fs.existsSync(HOST_GUARD)) fs.copyFileSync(HOST_GUARD, path.join(dir, 'scripts', 'host-guard.mjs'));
  const SUITE_LOCK = path.join(ROOT, 'scripts', 'suite-lock.mjs');
  if (fs.existsSync(SUITE_LOCK)) fs.copyFileSync(SUITE_LOCK, path.join(dir, 'scripts', 'suite-lock.mjs'));
  fs.mkdirSync(path.join(dir, 'core'), { recursive: true }); fs.copyFileSync(path.join(ROOT, 'core', 'is-main.mjs'), path.join(dir, 'core', 'is-main.mjs'));   // #1588 — suite-lock.mjs imports it (#2539)
}

test('positive control: a deliberately failing fixture exits nonzero and shows the failure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt670-'));
  const bad = path.join(dir, 'deliberate-red.test.mjs');
  fs.writeFileSync(bad, `
    import { test } from 'node:test';
    import assert from 'node:assert/strict';
    test('deliberately red', () => { assert.equal(1, 2, 'the control failure'); });
  `);
  const r = await helper(bad);
  assert.notEqual(r.code, 0, 'a red fixture must produce a nonzero exit');
  assert.match(r.out, /not ok/, 'the failure is shown, not just counted');
  assert.match(r.out, /SUBSET/, 'a named file is a subset and says so');
});

test('a green subset exits zero but carries the exclusion banner', async () => {
  const r = await helper('tests/cards-query.test.mjs');
  assert.equal(r.code, 0, `known-green subset should pass: ${r.out.slice(0, 300)}`);
  assert.match(r.out, /SUBSET: 1 of \d+ files — NOT a full-suite verdict/,
    'the banner names the narrowing');
  assert.match(r.out, /subset green ≠ suite green/,
    'a green subset explicitly refuses to be read as a suite verdict');
});

test('the no-args invocation declares itself the full suite', async () => {
  // Not running the whole suite inside a suite (recursion, minutes); assert the
  // declaration logic only, via a dry parse of the helper's banner on a
  // single-file "full" universe: point it at a temp repo shaped like ours.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt670full-'));
  fs.mkdirSync(path.join(dir, 'tests'));
  copyHelper(dir);
  fs.writeFileSync(path.join(dir, 'tests', 'only.test.mjs'), `
    import { test } from 'node:test';
    test('green', () => {});
  `);
  const { stdout } = await run('sh', [path.join(dir, 'scripts', 'run-tests.sh')], { env: cleanEnv() });
  assert.match(stdout, /FULL SUITE \(1 files\)/, 'no-args = full suite, declared');
  assert.doesNotMatch(stdout, /SUBSET/, 'a full run carries no subset banner');
});

test('#735 multiple files produce one combined TAP summary', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt735-summary-'));
  const first = path.join(dir, 'a-two.test.mjs');
  const second = path.join(dir, 'b-one.test.mjs');
  fs.writeFileSync(first, `
    import { test } from 'node:test';
    test('a one', () => {});
    test('a two', () => {});
  `);
  fs.writeFileSync(second, 'import { test } from "node:test"; test("b one", () => {});\n');

  const result = await helper(first, second);
  assert.equal(result.code, 0, result.out);
  assert.deepEqual(summaryValues(result.out, 'tests'), [3], `one combined tests total required:\n${result.out}`);
  assert.deepEqual(summaryValues(result.out, 'pass'), [3], `one combined pass total required:\n${result.out}`);
  assert.deepEqual(summaryValues(result.out, 'fail'), [0], `one combined fail total required:\n${result.out}`);
});

test('#735 aggregate failure retains its file location and one verdict', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt735-failure-'));
  const failing = path.join(dir, 'a-failing.test.mjs');
  const passing = path.join(dir, 'b-passing.test.mjs');
  fs.writeFileSync(failing, `
    import assert from 'node:assert/strict';
    import { test } from 'node:test';
    test('intentional failure', () => assert.equal(1, 2));
  `);
  fs.writeFileSync(passing, 'import { test } from "node:test"; test("later pass", () => {});\n');

  const result = await helper(failing, passing);
  assert.notEqual(result.code, 0, 'a failure in any completed file is the aggregate verdict');
  assert.match(result.out, new RegExp(`location: '.*${path.basename(failing)}:`),
    `the watcher needs the failing file location:\n${result.out}`);
  assert.deepEqual(summaryValues(result.out, 'tests'), [2], `one aggregate verdict required:\n${result.out}`);
  assert.deepEqual(summaryValues(result.out, 'pass'), [1], `combined passing total required:\n${result.out}`);
  assert.deepEqual(summaryValues(result.out, 'fail'), [1], `combined failing total required:\n${result.out}`);
});

// ── #735 — the runner must EMIT as it goes, not only at the end ───────────
//
// The 2026-08-08 09:45Z suite watch fired `RED (summary unparsed)` and the log
// held no diagnostics. The run had produced 1,555 lines of perfectly good TAP;
// they were thrown away. `run-tests.sh` buffered everything into a mktemp file
// and printed greps of it only AFTER `node --test` returned, so a run killed by
// the watcher's deadline emitted nothing at all — and the alarm reported the
// blankness as "unparsed", which reads as "the output was garbled" and sends
// the reader hunting a broken parser instead of the hang.
//
// Measured before the fix: killed run → 0 bytes captured, 158,338 bytes of real
// TAP left in the temp file nobody reads.
//
test('#735 a later fast file is visible while an earlier file hangs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt735-'));
  fs.writeFileSync(path.join(dir, 'a-hang.test.mjs'),
    'import { test } from "node:test";\n'
    + 'test("hangs forever", () => new Promise(() => { setInterval(() => {}, 1000); }));\n');
  fs.writeFileSync(path.join(dir, 'b-fast.test.mjs'),
    'import { test } from "node:test"; test("LAYER_2_FAST_COMPLETE", () => {});\n');

  const child = spawn('sh', [HELPER, path.join(dir, 'a-hang.test.mjs'), path.join(dir, 'b-fast.test.mjs')],
    { env: { ...cleanEnv(), RUN_TESTS_CONCURRENCY: '2' }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });

  let seen = '';
  child.stdout.on('data', (d) => { seen += d.toString(); });
  child.stderr.on('data', (d) => { seen += d.toString(); });

  await new Promise((r) => setTimeout(r, 3000));
  const streamedBeforeKill = seen;
  const runningBeforeKill = child.exitCode === null && !child.killed;

  await stopTree(child);
  await new Promise((r) => setTimeout(r, 500));

  assert.match(streamedBeforeKill, /LAYER_2_FAST_COMPLETE/,
    'a later completed file must be visible before the earlier hanging file is killed; got '
    + `${Buffer.byteLength(streamedBeforeKill)} bytes: ${JSON.stringify(streamedBeforeKill.slice(0, 200))}`);
  assert.match(streamedBeforeKill, /# file: .*b-fast\.test\.mjs complete/,
    `progress must name the completed later file:\n${streamedBeforeKill}`);

  // Anti-vacuity: prove the hang was real, i.e. this run genuinely did not
  // finish. If it had completed, "output was emitted" would be trivially true
  // and would say nothing about streaming.
  assert.ok(runningBeforeKill,
    'the run must NOT have completed — otherwise this asserts nothing about streaming');
});

test('#735 the layer-2 probe observes early output from a fast control', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt735-probe-'));
  const fast = path.join(dir, 'fast-control.test.mjs');
  fs.writeFileSync(fast,
    'import { test } from "node:test"; test("PROBE_FAST_CONTROL", () => {});\n');

  const child = spawn('sh', [HELPER, fast], {
    env: cleanEnv(), detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let seen = '';
  child.stdout.on('data', (chunk) => { seen += chunk; });
  child.stderr.on('data', (chunk) => { seen += chunk; });
  try {
    await waitFor(() => /PROBE_FAST_CONTROL/.test(seen), `the output probe saw no fast control:\n${seen}`);
  } finally {
    await stopTree(child);
  }
});

test('#735 file execution is concurrently greater than one and bounded', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt735-concurrency-'));
  const gate = path.join(dir, 'release');
  const started = (name) => path.join(dir, `${name}.started`);
  for (const name of ['a', 'b', 'c']) {
    fs.writeFileSync(path.join(dir, `${name}.test.mjs`), `
      import fs from 'node:fs';
      import { test } from 'node:test';
      const gate = ${JSON.stringify(gate)};
      const started = ${JSON.stringify(started(name))};
      test('${name} blocks at the concurrency gate', async () => {
        fs.writeFileSync(started, 'started');
        while (!fs.existsSync(gate)) await new Promise((resolve) => setTimeout(resolve, 20));
      });
    `);
  }

  const child = spawn('sh', [HELPER,
    path.join(dir, 'a.test.mjs'), path.join(dir, 'b.test.mjs'), path.join(dir, 'c.test.mjs')], {
    env: { ...cleanEnv(), RUN_TESTS_CONCURRENCY: '2' }, detached: true, stdio: 'ignore',
  });
  try {
    await waitFor(() => fs.existsSync(started('a')) && fs.existsSync(started('b')),
      'two independent files must start before the gate opens');
    assert.equal(fs.existsSync(started('c')), false,
      'the third file must wait while the bounded two-worker pool is full');
    fs.writeFileSync(gate, 'release');
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 0, 'the released bounded run should finish green');
    assert.equal(fs.existsSync(started('c')), true, 'the queued file must run after capacity opens');
  } finally {
    await stopTree(child);
  }
});

// #998 — THE GUARD THIS FIX SHIPPED WITHOUT.
//
// The first attempt at this test passed three times WITH THE FIX REMOVED, so it
// was pulled rather than shipped: a guard that cannot fail is worse than none,
// because it reads as coverage. Two causes, both worth naming — `waitFor(async
// () => …)` tests a PROMISE for truthiness and a promise is ALWAYS truthy, so
// the positive control returned on its first tick; and nothing asserted the
// grandchild had ever been alive, so a fixture that never started read green.
//
// This version was proven by paired A/B before landing: 4 runs against the real
// runner (all REAPED) and 4 against a copy with only the signal handlers
// stripped (all LEAKED). It discriminates 8/8.
test('#998 the runner reaps its detached children when SIGTERMed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt998-'));
  const pidFile = path.join(dir, 'grandchild.pid');

  // The shape #998 describes: a file that spawns a long-lived process INSIDE
  // its own group and then hangs. The grandchild is not detached, so it lives
  // in the child's process group — which only the runner knows about.
  fs.writeFileSync(path.join(dir, 'leaky.test.mjs'),
    'import { test } from "node:test";\n'
    + 'import { spawn } from "node:child_process";\n'
    + 'import fs from "node:fs";\n'
    + 'test("spawns a grandchild then hangs", () => {\n'
    + '  const gc = spawn("sleep", ["300"], { stdio: "ignore" });\n'
    + `  fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));\n`
    + '  return new Promise(() => { setInterval(() => {}, 1000); });\n'
    + '});\n');

  const runner = spawn(process.execPath, [FILE_RUNNER, path.join(dir, 'leaky.test.mjs')],
    { stdio: 'ignore', detached: true, env: cleanEnv() });

  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  // Note the sync predicate: waitFor takes a PLAIN function here. An async one
  // would hand it a promise, which is always truthy — the bug that made the
  // first version of this test unable to fail.
  await waitFor(() => fs.existsSync(pidFile), 'the fixture must spawn its grandchild', 10_000);
  const gcPid = Number(fs.readFileSync(pidFile, 'utf8'));

  // ANTI-VACUITY: if the grandchild was never alive, "it is dead now" is
  // trivially true and this test asserts nothing about reaping.
  const aliveBeforeSignal = alive(gcPid);

  // SIGTERM reaches the RUNNER's process group ONLY. The children were spawned
  // detached, so each leads its own group and this signal cannot touch them —
  // if they die, it is because the runner reaped them on its way out.
  try { process.kill(-runner.pid, 'SIGTERM'); } catch { runner.kill('SIGTERM'); }
  await waitFor(() => !alive(gcPid), 'the grandchild must be reaped', 3000).catch(() => {});
  const aliveAfterSignal = alive(gcPid);

  if (aliveAfterSignal) { try { process.kill(gcPid, 'SIGKILL'); } catch { /* gone */ } }
  await stopTree(runner);
  fs.rmSync(dir, { recursive: true, force: true });

  assert.ok(aliveBeforeSignal,
    `the grandchild (pid ${gcPid}) must be running before the signal — otherwise this test asserts nothing`);
  assert.equal(aliveAfterSignal, false,
    `SIGTERM to the runner must reap its children's process groups; grandchild pid ${gcPid} survived. `
    + 'This is the leak #998 fixed: one orphaned group per run, oldest specimen measured at 7h40m.');
});

test('#2458 rows skipped for a missing graph executor are COUNTED in the banner; other skips are not', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt2458-'));
  try {
    fs.mkdirSync(path.join(dir, 'tests'));
    copyHelper(dir);
    fs.writeFileSync(path.join(dir, 'tests', 'exec.test.mjs'), `
      import { test } from 'node:test';
      test('needs the executor A', { skip: 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)' }, () => {});
      test('needs the executor B', { skip: 'UNAVAILABLE: no python with pyoxigraph at /x/graph-executor/.venv/bin/python' }, () => {});
      test('needs the executor C', { skip: 'no executor python' }, () => {});
      test('skipped for another reason', { skip: 'platform: linux only' }, () => {});
      test('green', () => {});
    `);
    const { stdout } = await run('sh', [path.join(dir, 'scripts', 'run-tests.sh')], { env: cleanEnv() });
    assert.match(stdout, /── ⚠️ 3 rows SKIPPED for a missing graph executor/, 'the three executor skips are counted, the platform skip is not');
    assert.match(stdout, /worktree\.sh executor/, 'and the banner names the fix');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2458 CONTROL: a run with no executor skips prints no executor banner', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt2458c-'));
  try {
    fs.mkdirSync(path.join(dir, 'tests'));
    copyHelper(dir);
    fs.writeFileSync(path.join(dir, 'tests', 'plain.test.mjs'), `
      import { test } from 'node:test';
      test('skipped for another reason', { skip: 'platform: linux only' }, () => {});
      test('green', () => {});
    `);
    const { stdout } = await run('sh', [path.join(dir, 'scripts', 'run-tests.sh')], { env: cleanEnv() });
    assert.match(stdout, /FULL SUITE/);
    assert.doesNotMatch(stdout, /missing graph executor/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
