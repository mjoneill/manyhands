/**
 * #1588 slice 1 — the local full-suite launch lock and launch-hours gate.
 *
 * Every row is a tiny fixture suite over a scratch lock dir under this test's own TMPDIR:
 * no real host lock, no real heavy suite, no board/network. What is pinned:
 *
 *   L1  simultaneous full fixture runs from distinct roots: exactly one winner; the loser is refused by
 *       name/since and ran nothing; both release/clear correctly.
 *   L2  explicit subsets and CI are unchanged: they run despite a held lock and outside launch hours.
 *   L3  launch-hours boundaries (weekday [21:00, 07:00), weekends anytime), force bypasses hours ONLY
 *       and says so; the browser-lane entrypoint obeys the same local gate; refusal is one clear line.
 *   L4  status/refusal identify the owner (run id, canonical cwd, commit, pid + start identity, since)
 *       and status is read-only and credential-free; PID reuse is not mistaken for the same run.
 *   L5  stale recovery: a dead owner is named; live owned leftovers block takeover (fail-closed, no
 *       process killed); release verifies owned descendants (including a browser-like child) and
 *       refuses while one remains; after it is gone release and named next-run recovery succeed.
 *   L6  success, failure, graceful SIGTERM and per-file timeout release the lock after ordered cleanup
 *       so the next run can start; SIGKILL leaves a stale lock that next run refuses while owned
 *       descendants live and recovers once they are gone.
 *   L7  suite-watch reports a lock/hours refusal as its own launch-refusal state, never RED and never
 *       a host-guard abort.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  launchHours, acquireSuiteLock, releaseSuiteLock, statusSuiteLock, defaultLockPath,
  probeProcess, SUITE_GATE_EXIT,
} from '../scripts/suite-lock.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'sl1588-'));
after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));

const GIT = fs.existsSync('/usr/bin/git') ? '/usr/bin/git' : 'git';
const ALLOWED_NOW = '2026-12-19T12:00:00';   // Saturday local: weekends anytime
const REFUSED_NOW = '2026-12-22T12:00:00';   // Tuesday local: weekday daytime, outside 21:00–07:00
const GREEN = 'import { test } from "node:test";\nimport fs from "node:fs";\ntest("GREEN_MARK", () => { const m = process.env.SL_MARKER; if (m) fs.appendFileSync(m, "ran\\n"); });\n';
const RED = 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport fs from "node:fs";\ntest("RED_MARK", () => { const m = process.env.SL_MARKER; if (m) fs.appendFileSync(m, "ran\\n"); assert.equal(1, 2, "fixture red"); });\n';
const SLOW = 'import { test } from "node:test";\nimport fs from "node:fs";\ntest("SLOW_MARK", async () => { const m = process.env.SL_MARKER; if (m) fs.appendFileSync(m, "ran\\n"); await new Promise((r) => setTimeout(r, 1200)); });\n';
const HANG = 'import { test } from "node:test";\ntest("HANG_MARK", async () => { await new Promise(() => { setInterval(() => {}, 1000); }); });\n';
// A descendant that stays alive until the test writes SL_STOP (or a bounded scratch lifetime expires),
// so the positive control is deterministic instead of racing a short timeout.
const KILL_LIFETIME_MS = 30000;
const KILL = `import { test } from "node:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
const lifetime = ${KILL_LIFETIME_MS};
test("KILL_MARK", async () => {
  const child = \`
    const fs = require("node:fs");
    const stop = process.env.SL_STOP;
    const until = Date.now() + \${lifetime};
    const timer = setInterval(() => {
      if (Date.now() >= until || (stop && fs.existsSync(stop))) clearInterval(timer);
    }, 25);
  \`;
  const cp = spawn(process.execPath, ["-e", child], { stdio: "ignore" });
  if (process.env.SL_TEST_PID) fs.writeFileSync(process.env.SL_TEST_PID, String(process.pid));
  if (process.env.SL_CHILD_PID) fs.writeFileSync(process.env.SL_CHILD_PID, String(cp.pid));
  await new Promise((r) => cp.on("close", r));
});
`;
const OWNED_CHILD = 'const fs = require("node:fs"); if (process.env.SL_READY) fs.writeFileSync(process.env.SL_READY, String(process.pid)); setInterval(() => {}, 1000);\n';
const ISOLATION_NONE = spawnSync(process.execPath, ['--test-isolation=none', '-e', '0']).status === 0 ? '--test-isolation=none' : null;

let seq = 0;
function makeFixture(tag, body = GREEN, { git = false } = {}) {
  const base = path.join(SCRATCH, `${tag}-${++seq}`);
  const dir = path.join(base, 'tree');
  const lockDir = path.join(base, 'lock');
  const tmpDir = path.join(base, 'tmp');
  const loadProbe = path.join(base, 'load');
  const hours = path.join(base, 'test-hours.json');
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.mkdirSync(lockDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(loadProbe, '0');
  fs.writeFileSync(hours, JSON.stringify({ weekdays: { start: '21:00', end: '07:00' }, weekends: 'any' }));
  for (const f of ['run-tests.sh', 'run-test-files.mjs', 'verdict-ledger.mjs', 'suite-tmp.mjs', 'proc-env-owned.py', 'host-guard.mjs', 'suite-lock.mjs']) {
    fs.copyFileSync(path.join(ROOT, 'scripts', f), path.join(dir, 'scripts', f));
  }
  fs.mkdirSync(path.join(dir, 'core'), { recursive: true }); fs.copyFileSync(path.join(ROOT, 'core', 'is-main.mjs'), path.join(dir, 'core', 'is-main.mjs'));   // #1588 — suite-lock.mjs imports it (#2539)
  fs.chmodSync(path.join(dir, 'scripts', 'run-tests.sh'), 0o755);
  fs.writeFileSync(path.join(dir, 'tests', 'one.test.mjs'), body);
  let commit = 'unknown';
  if (git) {
    const g = (...args) => spawnSync(GIT, ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8' });
    assert.equal(g('init', '-q').status, 0, 'fixture git init');
    assert.equal(g('add', 'tests/one.test.mjs').status, 0, 'fixture git add');
    const c = g('-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
    assert.equal(c.status, 0, `fixture git commit: ${c.stderr || c.stdout}`);
    commit = g('rev-parse', 'HEAD').stdout.trim();
  }
  return { base, dir, lockDir, tmpDir, loadProbe, hours, ledger: path.join(base, 'ledger.jsonl'), commit };
}

function cleanEnv(f, extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith('NODE_TEST') || k === 'NODE_OPTIONS' || k === 'CI' || k === 'RUN_TESTS_LEDGER'
      || k === 'RUN_TESTS_RUN_ID' || k === 'RUN_TESTS_PARENT_RUN_ID' || k === 'RUN_TESTS_HOST_GUARD'
      || k.startsWith('RUN_TESTS_LOAD_') || k.startsWith('RUN_TESTS_SUITE_LOCK') || k === 'RUN_TESTS_SUITE_TOKEN'
      || k === 'RUN_TESTS_FORCE_HOURS' || k === 'RUN_TESTS_HOURS_FILE' || k === 'RUN_TESTS_RCFILE'
      || k === 'RUN_TESTS_PIDFILE') delete env[k];
  }
  return {
    ...env,
    RUN_TESTS_NOW: ALLOWED_NOW,
    RUN_TESTS_HOURS_FILE: f.hours,
    RUN_TESTS_SUITE_LOCK_DIR: f.lockDir,
    RUN_TESTS_LOAD_PROBE: f.loadProbe,
    RUN_TESTS_LOAD_CEILING: '100',
    SCRUM_VERDICT_LEDGER: f.ledger,
    TMPDIR: f.tmpDir,
    ...(ISOLATION_NONE ? { NODE_OPTIONS: ISOLATION_NONE } : {}),
    ...extra,
  };
}

const statusOf = (f) => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'suite-lock.mjs'), 'status'], {
    env: cleanEnv(f), encoding: 'utf8',
  });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
};

const runFull = (f, extra = {}) => spawnSync('sh', [path.join(f.dir, 'scripts', 'run-tests.sh')], {
  cwd: f.dir, env: cleanEnv(f, extra), encoding: 'utf8', timeout: 60000,
});
const runSubset = (f, extra = {}) => spawnSync('sh', [path.join(f.dir, 'scripts', 'run-tests.sh'), 'tests/one.test.mjs'], {
  cwd: f.dir, env: cleanEnv(f, extra), encoding: 'utf8', timeout: 60000,
});

function waitFor(check, message, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    spawnSync('sleep', ['0.03']);
  }
  assert.fail(message);
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const waitGone = (pids, timeout = 5000) => waitFor(() => pids.every((p) => !alive(p)), `pids still alive: ${pids.join(',')}`, timeout);

function spawnFull(f, extra = {}) {
  const child = spawn('sh', [path.join(f.dir, 'scripts', 'run-tests.sh')], {
    cwd: f.dir, env: cleanEnv(f, extra), stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  const done = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal, out })));
  return { child, done, exited, out: () => out };
}

// ── L1: simultaneous distinct roots, exactly one winner ─────────────────────────────────────
test('#1588 L1 — two simultaneous FULL fixture runs from distinct roots: exactly one winner, loser refused by owner/since and runs nothing', async () => {
  const lockDir = path.join(SCRATCH, `l1-lock-${++seq}`);
  const a = makeFixture('l1-a', SLOW);
  const b = makeFixture('l1-b', SLOW);
  const markerA = path.join(a.base, 'ran'); const markerB = path.join(b.base, 'ran');
  const envA = cleanEnv(a, { SL_MARKER: markerA }); const envB = cleanEnv(b, { SL_MARKER: markerB });
  for (const env of [envA, envB]) { env.RUN_TESTS_SUITE_LOCK_DIR = lockDir; }
  const run = (f, env) => new Promise((resolve) => {
    const p = spawn('sh', [path.join(f.dir, 'scripts', 'run-tests.sh')], { cwd: f.dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ code, out }));
  });
  const [ra, rb] = await Promise.all([run(a, envA), run(b, envB)]);
  const results = [{ ...ra, name: 'a', marker: markerA }, { ...rb, name: 'b', marker: markerB }];
  const winners = results.filter((r) => r.code === 0);
  const losers = results.filter((r) => r.code === SUITE_GATE_EXIT);
  assert.equal(winners.length, 1, `exactly one winner expected:\nA(${ra.code}) ${ra.out.slice(0, 400)}\nB(${rb.code}) ${rb.out.slice(0, 400)}`);
  assert.equal(losers.length, 1, `exactly one refusal expected:\nA(${ra.code}) ${ra.out.slice(0, 400)}\nB(${rb.code}) ${rb.out.slice(0, 400)}`);
  const w = winners[0]; const l = losers[0];
  const acquired = /# suite lock: ACQUIRED run (\S+) · cwd (\S+) · commit \S+ · pid \d+ \(start \S+\) since \S+ · lock \S+/.exec(w.out);
  assert.ok(acquired, `winner announces prelaunch with run id, cwd, commit, pid+start, since:\n${w.out.slice(0, 600)}`);
  assert.match(w.out, /# suite lock: released run \S+ — cleanup verified/);
  assert.equal(fs.existsSync(w.marker), true, 'winner test ran');
  assert.equal(fs.existsSync(l.marker), false, 'loser test never ran');
  assert.match(l.out, /# suite lock: REFUSED — held by run \S+ · cwd \S+ · commit \S+ · pid \d+ \(start \S+\) since \S+/, 'refusal names the owner and since');
  assert.ok(l.out.includes(acquired[1]), 'refusal names the winning run id');
  assert.ok(l.out.includes(acquired[2]), 'refusal names the winner canonical cwd');
  assert.match(statusOf(a).out, /suite lock: FREE/);
  assert.match(statusOf(a).out, /#1588|suite lock/i);
  // status in a fixture with a fresh lock dir is free too (same lockDir path now empty)
  assert.equal(fs.existsSync(path.join(lockDir, 'manyhands-full-suite.lock')), false, 'winner released the lock');
});

// ── L2: subsets and CI unchanged ────────────────────────────────────────────────────────────
test('#1588 L2 — explicit subset and CI bypass the local full-suite gate (even with a held lock and outside hours); force never bypasses the lock', () => {
  const f = makeFixture('l2');
  const marker = path.join(f.base, 'ran');
  const lockEnv = cleanEnv(f);
  const held = acquireSuiteLock({ cwd: f.dir, pid: process.pid, runId: 'held-l2-owner', processToken: `tok-l2-${seq}`, env: lockEnv, now: new Date('2026-12-19T12:00:00') });
  assert.equal(held.acquired, true, JSON.stringify(held.lines));
  try {
    const sub = runSubset(f, { SL_MARKER: marker, RUN_TESTS_NOW: REFUSED_NOW });
    assert.equal(sub.status, 0, `subset must ignore hours and lock:\n${sub.stdout}${sub.stderr}`);
    assert.match(sub.stdout, /SUBSET:/);
    assert.doesNotMatch(sub.stdout, /# suite (lock|hours):/);
    assert.equal(fs.existsSync(marker), true, 'subset test ran');

    fs.rmSync(marker, { force: true });
    const ci = runFull(f, { SL_MARKER: marker, CI: 'true', RUN_TESTS_NOW: REFUSED_NOW });
    assert.equal(ci.status, 0, `CI full must ignore hours and lock:\n${ci.stdout}${ci.stderr}`);
    assert.doesNotMatch(ci.stdout, /# suite (lock|hours):/);
    assert.equal(fs.existsSync(marker), true, 'CI test ran');

    fs.rmSync(marker, { force: true });
    const forced = runFull(f, { SL_MARKER: marker, RUN_TESTS_NOW: REFUSED_NOW, RUN_TESTS_FORCE_HOURS: '1' });
    assert.equal(forced.status, SUITE_GATE_EXIT, 'force bypasses hours but NOT the lock');
    assert.match(forced.stdout, /# suite hours: FORCED by RUN_TESTS_FORCE_HOURS=1/);
    assert.match(forced.stdout, /bypasses launch hours ONLY.*the suite lock and host guard still apply/);
    assert.match(forced.stdout, /# suite lock: REFUSED — held by run held-l2-owner/);
    assert.equal(fs.existsSync(marker), false, 'forced run was still locked out; nothing ran');
  } finally {
    const rel = releaseSuiteLock({ runId: held.runId, pid: process.pid, env: lockEnv });
    assert.equal(rel.released, true, JSON.stringify(rel.lines));
  }
});

// ── L3: launch hours boundaries, weekend, forced, browser entrypoint ───────────────────────
test('#1588 L3 — launch hours: weekday allowed [21:00, 07:00), weekends anytime; outside refuses one clear line (exit 75); force says so', () => {
  const hf = path.join(SCRATCH, `hours-l3-${++seq}.json`);
  fs.writeFileSync(hf, JSON.stringify({ weekdays: { start: '21:00', end: '07:00' }, weekends: 'any' }));
  const hours = (y, m, d, hh, mm, ss, env = {}) => launchHours(new Date(y, m - 1, d, hh, mm, ss), { RUN_TESTS_HOURS_FILE: hf, ...env });
  assert.equal(hours(2026, 12, 21, 20, 59, 59).allowed, false, 'Monday 20:59:59 refused');
  assert.equal(hours(2026, 12, 21, 21, 0, 0).allowed, true, 'Monday 21:00:00 allowed');
  assert.equal(hours(2026, 12, 22, 6, 59, 59).allowed, true, 'Tuesday 06:59:59 allowed');
  assert.equal(hours(2026, 12, 22, 7, 0, 0).allowed, false, 'Tuesday 07:00:00 refused (launch only, no kill deadline)');
  assert.equal(hours(2026, 12, 19, 3, 0, 0).weekend, true, 'Saturday is weekend');
  assert.equal(hours(2026, 12, 19, 12, 0, 0).allowed, true, 'Saturday noon allowed');
  assert.equal(hours(2026, 12, 20, 23, 59, 59).allowed, true, 'Sunday 23:59 allowed');
  assert.equal(hours(2026, 12, 21, 0, 0, 0).allowed, true, 'Monday 00:00 is inside weekday night window');
  assert.equal(hours(2026, 12, 21, 12, 0, 0).line, hours(2026, 12, 21, 12, 0, 0).line);
  assert.match(hours(2026, 12, 21, 12, 0, 0).line, /^# suite hours: REFUSED .*set RUN_TESTS_FORCE_HOURS=1 to bypass launch hours only/);
  const forced = hours(2026, 12, 21, 12, 0, 0, { RUN_TESTS_FORCE_HOURS: '1' });
  assert.equal(forced.allowed, true);
  assert.equal(forced.forced, true);
  assert.match(forced.line, /# suite hours: FORCED by RUN_TESTS_FORCE_HOURS=1.*bypasses launch hours ONLY.*the suite lock and host guard still apply/);

  const f = makeFixture('l3');
  const marker = path.join(f.base, 'ran');
  const refused = runFull(f, { SL_MARKER: marker, RUN_TESTS_NOW: REFUSED_NOW });
  assert.equal(refused.status, SUITE_GATE_EXIT, 'outside hours exits 75');
  assert.equal(`${refused.stdout}${refused.stderr}`.trim().split('\n').length, 1, 'outside hours is ONE clear line');
  assert.match(refused.stdout, /^# suite hours: REFUSED to launch a local full suite/);
  assert.equal(fs.existsSync(marker), false, 'nothing ran outside hours');

  const ok = runFull(f, { SL_MARKER: marker });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /# suite lock: ACQUIRED/);
  assert.match(ok.stdout, /# suite lock: released/);
  assert.equal(fs.existsSync(marker), true);

  // The local browser-lane entrypoint obeys the same gate before launching Chromium.
  fs.rmSync(marker, { force: true });
  const browserRefused = spawnSync(process.execPath, [path.join(ROOT, 'run-tests.js')], {
    cwd: ROOT, env: cleanEnv(f, { RUN_TESTS_NOW: REFUSED_NOW }), encoding: 'utf8', timeout: 30000,
  });
  assert.equal(browserRefused.status, SUITE_GATE_EXIT, `browser lane outside hours refuses before launching:\n${browserRefused.stdout}${browserRefused.stderr}`);
  assert.match(browserRefused.stdout, /^# suite hours: REFUSED/);
  assert.doesNotMatch(`${browserRefused.stdout}${browserRefused.stderr}`, /Runner\/page error|puppeteer|Chrome/i, 'no browser launch was attempted');
  assert.equal(fs.existsSync(path.join(f.lockDir, 'manyhands-full-suite.lock')), false, 'no lock left behind by hours refusal');

  const f2 = makeFixture('l3b');
  const heldEnv = cleanEnv(f2);
  const held = acquireSuiteLock({ cwd: f2.dir, pid: process.pid, runId: 'held-l3b', processToken: `tok-l3b-${seq}`, env: heldEnv, now: new Date(ALLOWED_NOW) });
  assert.equal(held.acquired, true);
  try {
    const browserLocked = spawnSync(process.execPath, [path.join(ROOT, 'run-tests.js')], {
      cwd: ROOT, env: cleanEnv(f2), encoding: 'utf8', timeout: 30000,
    });
    assert.equal(browserLocked.status, SUITE_GATE_EXIT, `browser lane obeys held lock:\n${browserLocked.stdout}${browserLocked.stderr}`);
    assert.match(browserLocked.stdout, /# suite lock: REFUSED — held by run held-l3b/);
  } finally {
    assert.equal(releaseSuiteLock({ runId: held.runId, pid: process.pid, env: heldEnv }).released, true);
  }
});

// ── L3b: hours are a machine setting: no file = no rule; invalid/unreadable refuses and names it
test('#1588 L3b — missing hours file: launches and says so in one line; malformed/unreadable/schema-invalid names the file and runs nothing', () => {
  const f = makeFixture('l3c');
  const marker = path.join(f.base, 'ran');
  const missing = path.join(SCRATCH, `no-such-hours-${++seq}.json`);
  const nofile = runFull(f, { SL_MARKER: marker, RUN_TESTS_NOW: REFUSED_NOW, RUN_TESTS_HOURS_FILE: missing });
  assert.equal(nofile.status, 0, `no hours file means no hours rule:\n${nofile.stdout}${nofile.stderr}`);
  assert.match(nofile.stdout, new RegExp(`# suite hours: no rule — ${missing} was not found, so local full suites may launch at any time on this machine\\.`));
  assert.equal(nofile.stdout.split('\n').filter((l) => l.startsWith('# suite hours:')).length, 1, 'no-file says so in one line');
  assert.equal(fs.existsSync(marker), true, 'with no file the fixture ran');

  fs.rmSync(marker, { force: true });
  const badJson = path.join(f.base, 'bad-hours.json');
  fs.writeFileSync(badJson, '{ not json');
  const bad = runFull(f, { SL_MARKER: marker, RUN_TESTS_NOW: REFUSED_NOW, RUN_TESTS_HOURS_FILE: badJson });
  assert.equal(bad.status, SUITE_GATE_EXIT, 'unparseable hours file refuses');
  assert.match(bad.stdout, /^# suite hours: REFUSED — cannot use launch-hours file /);
  assert.ok(bad.stdout.includes(badJson), `refusal names the file:\n${bad.stdout}`);
  assert.equal(fs.existsSync(marker), false, 'nothing ran with an unparseable hours file');

  const badSchema = path.join(f.base, 'bad-schema-hours.json');
  fs.writeFileSync(badSchema, JSON.stringify({ weekdays: { start: '21:00', end: '7:00' }, weekends: 'any' }));
  const bad2 = runFull(f, { SL_MARKER: marker, RUN_TESTS_NOW: REFUSED_NOW, RUN_TESTS_HOURS_FILE: badSchema });
  assert.equal(bad2.status, SUITE_GATE_EXIT);
  assert.match(bad2.stdout, /is not a valid HH:MM time/);
  assert.ok(bad2.stdout.includes(badSchema), 'schema refusal names the file');

  const unreadable = fs.mkdtempSync(path.join(SCRATCH, 'hours-dir-'));
  const bad3 = runFull(f, { SL_MARKER: marker, RUN_TESTS_NOW: REFUSED_NOW, RUN_TESTS_HOURS_FILE: unreadable });
  assert.equal(bad3.status, SUITE_GATE_EXIT);
  assert.match(bad3.stdout, /cannot use launch-hours file/);
  assert.ok(bad3.stdout.includes(unreadable), 'unreadable refusal names the path');

  const weekendsOnly = path.join(f.base, 'weekends-hours.json');
  fs.writeFileSync(weekendsOnly, JSON.stringify({ weekdays: 'any', weekends: { start: '12:00', end: '13:00' } }));
  assert.equal(launchHours(new Date(2026, 11, 19, 12, 30, 0), { RUN_TESTS_HOURS_FILE: weekendsOnly }).allowed, true, 'custom weekend window inside');
  assert.equal(launchHours(new Date(2026, 11, 19, 14, 0, 0), { RUN_TESTS_HOURS_FILE: weekendsOnly }).allowed, false, 'custom weekend window outside');
});

// ── L4: status/refusal identify owner; status read-only; PID reuse differs ──────────────────
test('#1588 L4 — status is read-only/credential-free and displays holder; refusal names owner/since; PID reuse is not the same run', () => {
  const f = makeFixture('l4', GREEN, { git: true });
  const marker = path.join(f.base, 'ran');
  const lockEnv = cleanEnv(f);
  const since = new Date('2026-12-19T18:00:00Z');
  const held = acquireSuiteLock({ cwd: f.dir, pid: process.pid, runId: 'owner-l4-run', processToken: `secret-ish-token-l4-${seq}`, env: lockEnv, now: since });
  assert.equal(held.acquired, true, JSON.stringify(held.lines));
  try {
    const lockPath = defaultLockPath(lockEnv);
    const before = fs.readFileSync(lockPath, 'utf8');
    const s = statusOf(f);
    assert.equal(s.code, 0, s.out);
    assert.match(s.out, /suite lock: HELD by run owner-l4-run/);
    assert.ok(s.out.includes(fs.realpathSync(f.dir)), `status names canonical cwd: ${s.out}`);
    assert.ok(s.out.includes(f.commit), `status names commit ${f.commit}: ${s.out}`);
    assert.ok(s.out.includes(`pid ${process.pid}`), 'status names holder pid');
    const ownStart = probeProcess(process.pid).start;   // macOS: seconds.micros; Linux: boot id:ticks
    assert.ok(ownStart, 'this host reports a process start');
    assert.ok(s.out.includes(`process start ${ownStart} `), `status names the holder's start identity ${ownStart}: ${s.out}`);
    assert.ok(s.out.includes(since.toISOString()), 'status names since');
    assert.match(s.out, /owner process alive/);
    assert.doesNotMatch(s.out, new RegExp(held.owner.runToken), 'status never prints the internal ownership token');
    // Through a symlinked folder, as the live serve folder is (#2438/#2539): it must answer, never exit 0 in silence.
    const linked = path.join(f.base, 'linked-tree'); fs.symlinkSync(f.dir, linked);
    const viaLink = spawnSync(process.execPath, [path.join(linked, 'scripts', 'suite-lock.mjs'), 'status'], { encoding: 'utf8', env: lockEnv });
    assert.match(viaLink.stdout, /suite lock: HELD by run owner-l4-run/, 'status answers when started through a symlink');
    assert.equal(fs.readFileSync(lockPath, 'utf8'), before, 'status is read-only');
    assert.equal(fs.existsSync(f.ledger), false, 'status touches no ledger/state');

    const refused = runFull(f, { SL_MARKER: marker });
    assert.equal(refused.status, SUITE_GATE_EXIT, refused.stdout);
    assert.match(refused.stdout, /# suite lock: REFUSED — held by run owner-l4-run/);
    assert.ok(refused.stdout.includes(fs.realpathSync(f.dir)));
    assert.ok(refused.stdout.includes(f.commit));
    assert.ok(refused.stdout.includes(since.toISOString()), 'refusal names since');
    assert.match(refused.stdout, /Nothing was run\./);
    assert.equal(fs.existsSync(marker), false, 'refused run launched no test');
  } finally {
    assert.equal(releaseSuiteLock({ runId: held.runId, pid: process.pid, env: lockEnv }).released, true);
  }
  const free = statusOf(f);
  assert.equal(free.code, 0);
  assert.match(free.out, /suite lock: FREE/);
  const lockPath = defaultLockPath(lockEnv);
  assert.equal(fs.existsSync(lockPath), false, 'status on free lock creates nothing');

  // PID reuse: same live pid, different process start identity => dead old owner, named and recovered.
  const stale = {
    schema: 1, runId: 'reused-pid-run', pid: process.pid, processStart: '1999-01-01 00:00:00.000000',
    cwd: fs.realpathSync(f.dir), commit: f.commit, runToken: `reuse-tok-${seq}`,
    acquiredAt: '2026-01-01T00:00:00.000Z',
  };
  fs.writeFileSync(lockPath, `${JSON.stringify(stale)}\n`);
  const gate = acquireSuiteLock({ cwd: f.dir, pid: process.pid, runId: 'reused-new-run', processToken: `new-tok-${seq}`, env: lockEnv, now: since });
  assert.equal(gate.acquired, true, JSON.stringify(gate.lines));
  assert.match(gate.lines.join('\n'), /recovered stale lock from dead owner run reused-pid-run/);
  assert.match(gate.lines.join('\n'), /owner PID was reused by a different process \(start identity differs\)/);
  assert.equal(releaseSuiteLock({ runId: gate.runId, pid: process.pid, env: lockEnv }).released, true);
});

// ── L5: stale recovery, leftovers fail closed, release verifies owned descendants ───────────
test('#1588 L5 — dead owner recovery is named; live owned leftovers block takeover without killing; release refuses while a browser-like owned child lives, then succeeds', async () => {
  const f = makeFixture('l5', GREEN);
  const lockEnv = cleanEnv(f);
  const lockPath = defaultLockPath(lockEnv);

  // A dead holder process pid (spawned and waited) with a token no live process carries.
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
  const deadPid = dead.pid;
  assert.ok(Number.isInteger(deadPid) && deadPid > 1);
  const old = {
    schema: 1, runId: 'dead-owner-l5', pid: deadPid, processStart: '2001-02-03 04:05:06.000001',
    cwd: fs.realpathSync(f.dir), commit: 'unknown', runToken: `dead-tok-l5-${seq}`,
    acquiredAt: '2026-02-03T04:05:06.000Z',
  };
  fs.writeFileSync(lockPath, `${JSON.stringify(old)}\n`);
  const oldRaw = fs.readFileSync(lockPath, 'utf8');

  // Live owned child with the dead owner's exact token: fail closed, nothing killed, lock untouched.
  const leftoverReady = path.join(f.base, 'leftover.ready');
  const child = spawn(process.execPath, ['-e', OWNED_CHILD], {
    env: { ...process.env, MANYHANDS_SUITE_RUN: old.runToken, SL_READY: leftoverReady }, stdio: 'ignore',
  });
  try {
    waitFor(() => fs.existsSync(leftoverReady), 'owned leftover child did not start');
    assert.equal(Number(fs.readFileSync(leftoverReady, 'utf8')), child.pid);
    const blocked = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'suite-lock.mjs'), 'acquire', '--pid', String(process.pid), '--cwd', f.dir], {
      env: lockEnv, encoding: 'utf8',
    });
    assert.equal(blocked.status, SUITE_GATE_EXIT, blocked.stdout + blocked.stderr);
    assert.match(blocked.stdout, /# suite lock: REFUSED — lock owner run dead-owner-l5 .* is dead .* but live owned process\(es\) \d+ still alive — cleanup unverified, not taking over; lock retained/);
    assert.match(blocked.stdout, /since 2026-02-03T04:05:06\.000Z/);
    assert.equal(alive(child.pid), true, 'recovery did not kill the leftover owned process');
    assert.equal(fs.readFileSync(lockPath, 'utf8'), oldRaw, 'failed recovery left the stale lock untouched');
  } finally {
    child.kill('SIGKILL');
    await new Promise((r) => child.on('close', r));
  }
  await waitGone([child.pid], 3000);

  // Leftover gone: the next acquire recovers, explicitly naming the dead owner.
  const recovered = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'suite-lock.mjs'), 'acquire', '--pid', String(process.pid), '--cwd', f.dir], {
    env: lockEnv, encoding: 'utf8',
  });
  assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
  assert.match(recovered.stdout, /# suite lock: recovered stale lock from dead owner run dead-owner-l5 .* — owner process is gone; no owned processes remained/);
  assert.match(recovered.stdout, /# suite lock: ACQUIRED run /);
  const nowOwner = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.notEqual(nowOwner.runId, old.runId);

  // Release refuses while an owned descendant (a browser-like child inheriting the token) is alive.
  const ownedReady = path.join(f.base, 'owned.ready');
  const owned = spawn(process.execPath, ['-e', OWNED_CHILD], {
    env: { ...process.env, MANYHANDS_SUITE_RUN: nowOwner.runToken, SL_READY: ownedReady }, stdio: 'ignore',
  });
  try {
    waitFor(() => fs.existsSync(ownedReady), 'owned release child did not start');
    assert.equal(Number(fs.readFileSync(ownedReady, 'utf8')), owned.pid);
    const refused = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'suite-lock.mjs'), 'release', '--pid', String(process.pid), '--run-id', nowOwner.runId], {
      env: lockEnv, encoding: 'utf8',
    });
    assert.notEqual(refused.status, 0, 'release must refuse unverified cleanup');
    assert.match(refused.stdout, /# suite lock: RELEASE REFUSED — cleanup not verified: .*live owned process\(es\) \d+ remain .*lock retained/);
    assert.equal(fs.existsSync(lockPath), true, 'lock retained while owned descendant lives');
    assert.equal(alive(owned.pid), true, 'release did not kill unrelated/owned process itself');
  } finally {
    owned.kill('SIGKILL');
    await new Promise((r) => owned.on('close', r));
  }
  await waitGone([owned.pid], 3000);
  const released = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'suite-lock.mjs'), 'release', '--pid', String(process.pid), '--run-id', nowOwner.runId], {
    env: lockEnv, encoding: 'utf8',
  });
  assert.equal(released.status, 0, released.stdout + released.stderr);
  assert.match(released.stdout, /# suite lock: released run .* — cleanup verified: no owned processes remain/);
  assert.equal(fs.existsSync(lockPath), false);
});

// ── L6: success / failure / graceful SIGTERM / timeout / SIGKILL then reacquire ─────────────
test('#1588 L6a — success, failure, graceful SIGTERM and file timeout release after ordered cleanup; next run starts', async () => {
  const lockDir = path.join(SCRATCH, `l6a-lock-${++seq}`);
  const green = makeFixture('l6a-green');
  const marker = path.join(green.base, 'ran');
  const env = (extra) => cleanEnv(green, { RUN_TESTS_SUITE_LOCK_DIR: lockDir, SL_MARKER: marker, ...extra });

  const ok1 = runFull(green, { RUN_TESTS_SUITE_LOCK_DIR: lockDir, SL_MARKER: marker });
  assert.equal(ok1.status, 0, ok1.stdout + ok1.stderr);
  assert.match(ok1.stdout, /# suite lock: ACQUIRED/);
  assert.match(ok1.stdout, /# suite lock: released .* cleanup verified: no owned processes remain/);
  assert.equal(fs.existsSync(marker), true);
  const sFree = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'suite-lock.mjs'), 'status'], { env: env(), encoding: 'utf8' });
  assert.match(sFree.stdout, /suite lock: FREE/);

  // Failure: exit 1 (test failure distinction) still releases.
  fs.writeFileSync(path.join(green.dir, 'tests', 'one.test.mjs'), RED);
  const bad = runFull(green, { RUN_TESTS_SUITE_LOCK_DIR: lockDir, SL_MARKER: marker });
  assert.equal(bad.status, 1, `test failure is exit 1, not the gate's 75:\n${bad.stdout.slice(-500)}`);
  assert.match(bad.stdout, /# suite lock: released/);
  assert.match(spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'suite-lock.mjs'), 'status'], { env: env(), encoding: 'utf8' }).stdout, /suite lock: FREE/);

  // Graceful SIGTERM: runner ordered teardown, then release; next run starts.
  fs.writeFileSync(path.join(green.dir, 'tests', 'one.test.mjs'),
    'import { test } from "node:test";\nimport fs from "node:fs";\ntest("WAIT_FOREVER", async () => { if (process.env.SL_STARTED) fs.writeFileSync(process.env.SL_STARTED, "started"); await new Promise(() => { setInterval(() => {}, 1000); }); });\n');
  const started = path.join(green.base, 'started');
  const term = spawnFull(green, { RUN_TESTS_SUITE_LOCK_DIR: lockDir, SL_STARTED: started });
  waitFor(() => fs.existsSync(started), 'hanging test did not start');
  process.kill(term.child.pid, 'SIGTERM');
  const termRes = await term.done;
  assert.equal(termRes.code, 143, `TERM path exits 143, got ${termRes.code}: ${termRes.out.slice(-400)}`);
  assert.match(termRes.out, /# suite lock: released/);
  assert.match(spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'suite-lock.mjs'), 'status'], { env: env(), encoding: 'utf8' }).stdout, /suite lock: FREE/);

  // Timeout (per-file bound): kills the hung file's group, releases, next run starts and cleans owned child.
  fs.writeFileSync(path.join(green.dir, 'tests', 'one.test.mjs'), HANG);
  const childPidFile = path.join(green.base, 'hung-child.pid');
  const timed = runFull(green, { RUN_TESTS_SUITE_LOCK_DIR: lockDir, RUN_TESTS_FILE_TIMEOUT_MS: '1200', SL_CHILD_PID: childPidFile });
  assert.notEqual(timed.status, 0);
  assert.notEqual(timed.status, SUITE_GATE_EXIT, 'a test timeout is not a launch-gate refusal');
  assert.match(timed.stdout, /# ⛔ HUNG: .* exceeded 1200ms/);
  assert.match(timed.stdout, /# suite lock: released .* cleanup verified/);
  assert.match(spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'suite-lock.mjs'), 'status'], { env: env(), encoding: 'utf8' }).stdout, /suite lock: FREE/);
  if (fs.existsSync(childPidFile)) {
    const hungChild = Number(fs.readFileSync(childPidFile, 'utf8'));
    assert.equal(alive(hungChild), false, `owned child ${hungChild} from the timed-out file was cleaned up`);
  }

  fs.writeFileSync(path.join(green.dir, 'tests', 'one.test.mjs'), GREEN);
  const afterAll = runFull(green, { RUN_TESTS_SUITE_LOCK_DIR: lockDir, SL_MARKER: marker });
  assert.equal(afterAll.status, 0, `next run starts after success/failure/kill/timeout:\n${afterAll.stdout}${afterAll.stderr}`);
});

test('#1588 L6b — SIGKILL cannot be trapped: next run refuses while owned descendants live, then recovers by name once they are gone', async () => {
  const f = makeFixture('l6b', KILL);
  const lockDir = path.join(SCRATCH, `l6b-lock-${++seq}`);
  const lockPath = path.join(lockDir, 'manyhands-full-suite.lock');
  const testPidFile = path.join(f.base, 'test.pid');
  const childPidFile = path.join(f.base, 'child.pid');
  const stopFile = path.join(f.base, 'release-descendants');
  const run = spawnFull(f, {
    RUN_TESTS_SUITE_LOCK_DIR: lockDir, SL_TEST_PID: testPidFile, SL_CHILD_PID: childPidFile, SL_STOP: stopFile,
  });
  let owner;
  let testPid;
  let childPid;
  let testStart;
  let childStart;
  let blocked = null;
  try {
    waitFor(() => fs.existsSync(childPidFile) && Number(fs.readFileSync(childPidFile, 'utf8')) > 0, 'KILL fixture test did not start its child');
    testPid = Number(fs.readFileSync(testPidFile, 'utf8'));
    childPid = Number(fs.readFileSync(childPidFile, 'utf8'));
    const testProc = probeProcess(testPid);
    const childProc = probeProcess(childPid);
    assert.equal(testProc.state, 'alive', 'fixture test process is alive');
    assert.equal(childProc.state, 'alive', 'fixture descendant is alive');
    testStart = testProc.start;
    childStart = childProc.start;
    assert.ok(testStart && childStart, 'fixture process start identities captured');
    const stillOwned = (pid, start, label) => {
      const p = probeProcess(pid);
      assert.equal(p.state, 'alive', `${label} is still alive`);
      assert.equal(p.start, start, `${label} is the same process, not PID reuse`);
    };

    owner = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    assert.equal(owner.pid, run.child.pid, 'lock holder is the fixture shell this test signals');
    assert.equal(owner.processStart, probeProcess(owner.pid).start, 'lock holder start identity matches the live shell');

    // SIGKILL the lock-holder shell only: no trap can run, and the runner/test/child are still alive.
    process.kill(run.child.pid, 'SIGKILL');
    const killed = await run.exited;
    assert.equal(killed.signal, 'SIGKILL', 'holder shell died by SIGKILL');
    await waitFor(() => {
      const p = probeProcess(owner.pid);
      return p.state === 'gone' || (p.state === 'alive' && p.start !== owner.processStart);
    }, 'holder shell must be gone');
    stillOwned(testPid, testStart, 'CONTROL: fixture test process');
    stillOwned(childPid, childStart, 'CONTROL: an owned descendant');

    blocked = runFull(f, { RUN_TESTS_SUITE_LOCK_DIR: lockDir, SL_TEST_PID: path.join(f.base, 'test2.pid'), SL_CHILD_PID: path.join(f.base, 'child2.pid') });
    assert.equal(blocked.status, SUITE_GATE_EXIT, `SIGKILL leftovers fail closed:\n${blocked.stdout}${blocked.stderr}`);
    assert.match(blocked.stdout, /# suite lock: REFUSED — lock owner run \S+ .* is dead .* but live owned process\(es\) [\d, ]+ still alive — cleanup unverified, not taking over; lock retained/);
    assert.match(blocked.stdout, new RegExp(`live owned process\\(es\\) [\\d, ]*\\b${childPid}\\b[\\d, ]* still alive`), 'refusal names the live owned descendant');
    assert.ok(blocked.stdout.includes(owner.runId), 'refusal names the dead owner run');
    stillOwned(testPid, testStart, 'refusal left the fixture test process');
    stillOwned(childPid, childStart, 'refusal left the owned descendant');
    assert.equal(fs.existsSync(lockPath), true, 'lock retained while owned descendants live');
  } finally {
    // Release the fixture deterministically (bounded by KILL_LIFETIME_MS if this never runs), then
    // verify the exact fixture processes are gone before the named recovery run.
    fs.writeFileSync(stopFile, 'release');
    try {
      if (Number.isInteger(testPid) && Number.isInteger(childPid) && testStart && childStart) {
        await waitFor(() => {
          const t = probeProcess(testPid);
          const c = probeProcess(childPid);
          return (t.state !== 'alive' || t.start !== testStart) && (c.state !== 'alive' || c.start !== childStart);
        }, 'fixture descendants did not exit after release', 10000);
      }
    } finally {
      await run.done;
    }
  }
  fs.writeFileSync(path.join(f.dir, 'tests', 'one.test.mjs'), GREEN);
  const marker = path.join(f.base, 'ran');
  const next = runFull(f, { RUN_TESTS_SUITE_LOCK_DIR: lockDir, SL_MARKER: marker });
  assert.equal(next.status, 0, `next run recovers dead owner once no owned child remains:\n${next.stdout}${next.stderr}`);
  assert.match(next.stdout, new RegExp(`# suite lock: recovered stale lock from dead owner run ${owner.runId} `));
  assert.match(next.stdout, /— owner process is gone; no owned processes remained/);
  assert.match(next.stdout, /# suite lock: ACQUIRED run /);
  assert.match(next.stdout, /# suite lock: released/);
  assert.equal(fs.existsSync(marker), true);
  assert.equal(fs.existsSync(lockPath), false);
});

// ── L8: a hard-killed runner exits nonzero; a nested pass cannot write the outer exit code ──
test('#1588 L8 — a SIGKILLed runner exits nonzero (one file and full); a nested passing run cannot steal the outer exit code', async () => {
  const FIND_RUNNER = [
    'import { execFileSync } from "node:child_process";',
    'function findRunner() {',
    '  let pid = process.pid;',
    '  for (let i = 0; i < 8; i++) {',
    '    let line;',
    '    try { line = execFileSync("/bin/ps", ["-o", "ppid=,command=", "-p", String(pid)], { encoding: "utf8" }).trim(); } catch { break; }',
    '    const m = /^(\\d+)\\s+(.*)$/.exec(line);',
    '    if (!m) break;',
    '    if (m[2].includes("run-test-files.mjs")) return pid;',
    '    pid = Number(m[1]);',
    '  }',
    '  return 0;',
    '}',
  ].join('\n');

  async function runKilled(f, args, extra, label, { prewritten = false } = {}) {
    const runnerFile = path.join(f.base, `${label}-runner.pid`);
    const testFile = path.join(f.base, `${label}-test.pid`);
    if (!prewritten) {
      fs.writeFileSync(path.join(f.dir, 'tests', 'one.test.mjs'), [
        'import { test } from "node:test";',
        'import fs from "node:fs";',
        FIND_RUNNER,
        'test("WAIT_FOREVER", async () => {',
        '  fs.writeFileSync(process.env.SL_RUNNER_PID, String(findRunner()));',
        '  fs.writeFileSync(process.env.SL_TEST_PID, String(process.pid));',
        '  await new Promise(() => setInterval(() => {}, 1000));',
        '});',
      ].join('\n'));
    }
    const child = spawn('sh', [path.join(f.dir, 'scripts', 'run-tests.sh'), ...args], {
      cwd: f.dir, env: cleanEnv(f, { ...extra, SL_RUNNER_PID: runnerFile, SL_TEST_PID: testFile }),
      stdio: ['ignore', 'pipe', 'pipe'], detached: true,
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const exited = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal, out })));
    let testPid = null;
    try {
      waitFor(() => fs.existsSync(runnerFile) && fs.existsSync(testFile), `${label}: fixture did not start`, 15000);
      const runnerPid = Number(fs.readFileSync(runnerFile, 'utf8'));
      testPid = Number(fs.readFileSync(testFile, 'utf8'));
      assert.ok(Number.isInteger(runnerPid) && runnerPid > 1, `${label}: runner pid captured (${runnerPid})`);
      assert.notEqual(runnerPid, child.pid, `${label}: runner is not the shell`);
      process.kill(runnerPid, 'SIGKILL');
      const res = await Promise.race([
        exited,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`${label}: shell did not exit after runner SIGKILL`)), 15000)),
      ]);
      assert.notEqual(res.code, 0, `${label}: SIGKILLed runner must exit nonzero, got ${res.code} (signal ${res.signal}):\n${res.out.slice(-1000)}`);
      assert.notEqual(res.code, SUITE_GATE_EXIT, `${label}: not a launch-gate refusal`);
      assert.match(res.out, /without a numeric exit code/, `${label}: names the missing exit code`);
      return res;
    } finally {
      if (testPid) {
        try { process.kill(-testPid, 'SIGKILL'); } catch { try { process.kill(testPid, 'SIGKILL'); } catch { /* gone */ } }
      }
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* shell already gone */ }
    }
  }

  const one = makeFixture('l8-one');
  await runKilled(one, ['tests/one.test.mjs'], {}, 'one');

  const full = makeFixture('l8-full');
  await runKilled(full, [], { RUN_TESTS_SUITE_LOCK_DIR: path.join(full.base, 'full-lock') }, 'full');

  // Nested pass first: when the outer runner did not pass its rcfile handoff down, the nested
  // pass exits 0 cleanly and the outer rcfile is still empty when the outer runner is killed.
  const nested = makeFixture('l8-nested');
  fs.writeFileSync(path.join(nested.dir, 'tests', 'nested-pass.test.mjs'), GREEN);
  fs.writeFileSync(path.join(nested.dir, 'tests', 'one.test.mjs'), [
    'import { test } from "node:test";',
    'import fs from "node:fs";',
    'import { spawnSync } from "node:child_process";',
    FIND_RUNNER,
    'test("NESTED_PASS_THEN_HANG", async () => {',
    '  const r = spawnSync(process.execPath, ["scripts/run-test-files.mjs", "tests/nested-pass.test.mjs"], { cwd: process.cwd(), stdio: "ignore" });',
    '  fs.writeFileSync(process.env.SL_NESTED_RC, String(r.status));',
    '  fs.writeFileSync(process.env.SL_RUNNER_PID, String(findRunner()));',
    '  fs.writeFileSync(process.env.SL_TEST_PID, String(process.pid));',
    '  await new Promise(() => setInterval(() => {}, 1000));',
    '});',
  ].join('\n'));
  const nestedRcFile = path.join(nested.base, 'nested-rc');
  await runKilled(nested, ['tests/one.test.mjs'], { SL_NESTED_RC: nestedRcFile }, 'nested', { prewritten: true });
  assert.equal(fs.readFileSync(nestedRcFile, 'utf8'), '0', 'the nested pass itself exited 0');
});

// ── L7: scheduled watch distinguishes launch refusals from RED and host-guard aborts ───────
function watchUniverse(tag) {
  const base = path.join(SCRATCH, `${tag}-${++seq}`);
  const dir = path.join(base, 'repo');
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  const launchMarker = path.join(base, 'launched');
  fs.writeFileSync(path.join(dir, 'scripts', 'run-tests.sh'),
    '#!/bin/sh\nif [ -n "$SL_LAUNCH_MARKER" ]; then echo launched >> "$SL_LAUNCH_MARKER"; fi\n'
    + 'if [ -n "$FAKE_GATE_OUT" ]; then printf "%s\\n" "$FAKE_GATE_OUT"; fi\n'
    + 'if [ -n "$FAKE_TAP" ]; then cat "$FAKE_TAP"; fi\n'
    + 'exit "${FAKE_CODE:-0}"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'scripts', 'run-test-files.mjs'), 'process.exit(0);\n');
  fs.writeFileSync(path.join(dir, 'scripts', 'suite-watch-required.json'), '[]\n');
  fs.writeFileSync(path.join(dir, 'tests', 'green.test.mjs'), 'import { test } from "node:test"; test("g", () => {});\n');
  return { base, dir, launchMarker, state: path.join(base, 'watch.state'), artifacts: path.join(base, 'artifacts'), lockDir: path.join(base, 'lock') };
}

function runWatch(u, fixture, extra = {}) {
  const env = cleanEnv(fixture, {
    SUITE_WATCH_REPO: u.dir, SUITE_WATCH_STATE: u.state, SUITE_WATCH_DRYRUN: '1', SUITE_WATCH_NO_CLONE: '1',
    SUITE_WATCH_ARTIFACTS: u.artifacts, SL_LAUNCH_MARKER: u.launchMarker,
    RUN_TESTS_SUITE_LOCK_DIR: u.lockDir,
    ...extra,
  });
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'suite-watch.mjs')], {
    cwd: ROOT, env, encoding: 'utf8', timeout: 60000,
  });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  const posts = [...out.matchAll(/DRYRUN would post: (.*)/g)].map((m) => m[1]);
  let members = [];
  try { members = Object.keys(JSON.parse(fs.readFileSync(u.state, 'utf8')).sigTimes || {}).sort(); } catch { /* none */ }
  return { code: r.status, out, posts, members };
}

test('#1588 L7 — suite-watch reports lock/hours refusals (watch-level and child-level) as distinct launch refusals, never RED and never a host-guard abort', () => {
  const fixture = makeFixture('l7', GREEN);
  const lockEnv = cleanEnv(fixture);

  // Watch-level lock refusal: held by a live owner; child is never launched.
  const uLock = watchUniverse('l7-lock');
  const held = acquireSuiteLock({ cwd: fixture.dir, pid: process.pid, runId: 'watch-held-l7', processToken: `tok-l7-${seq}`, env: { ...lockEnv, RUN_TESTS_SUITE_LOCK_DIR: uLock.lockDir }, now: new Date(ALLOWED_NOW) });
  assert.equal(held.acquired, true);
  try {
    const r = runWatch(uLock, fixture);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.posts.length, 1, `one launch-refusal post expected:\n${r.out}`);
    assert.match(r.posts[0], /the FULL suite did NOT START/);
    assert.match(r.posts[0], /suite lock refusal at launch/);
    assert.match(r.posts[0], /not a test failure and not a host-guard abort/);
    assert.match(r.posts[0], /watch-held-l7/);
    assert.doesNotMatch(r.posts[0], /\bRED\b/);
    assert.doesNotMatch(r.posts[0], /host unfit/i);
    assert.ok(r.members.includes('inc:suite-lock'), `state member inc:suite-lock, got ${JSON.stringify(r.members)}`);
    assert.ok(!r.members.some((m) => m.startsWith('red:')), 'no red member for a launch refusal');
    assert.equal(fs.existsSync(uLock.launchMarker), false, 'refused watch did not launch the suite');
  } finally {
    assert.equal(releaseSuiteLock({ runId: held.runId, pid: process.pid, env: { ...lockEnv, RUN_TESTS_SUITE_LOCK_DIR: uLock.lockDir } }).released, true);
  }

  // Watch-level hours refusal: outside launch hours, child not launched, distinct member/message.
  const uHours = watchUniverse('l7-hours');
  const rHours = runWatch(uHours, fixture, { RUN_TESTS_NOW: REFUSED_NOW });
  assert.equal(rHours.code, 0, rHours.out);
  assert.equal(rHours.posts.length, 1, `one hours-refusal post expected:\n${rHours.out}`);
  assert.match(rHours.posts[0], /launch hours refusal at launch/);
  assert.match(rHours.posts[0], /not a test failure and not a host-guard abort/);
  assert.doesNotMatch(rHours.posts[0], /\bRED\b/);
  assert.doesNotMatch(rHours.posts[0], /host unfit/i);
  assert.ok(rHours.members.includes('inc:suite-hours'), `state member inc:suite-hours, got ${JSON.stringify(rHours.members)}`);
  assert.equal(fs.existsSync(uHours.launchMarker), false, 'hours-refused watch did not launch the suite');

  // Child-level lock refusal (exit 75 + its own line): still a launch refusal, not RED / not host-guard.
  const uChild = watchUniverse('l7-child');
  const childLine = '# suite lock: REFUSED — held by run child-level-owner · cwd /tmp/x · commit abc · pid 123 (start 1.2) since 2026-12-19T00:00:00.000Z · lock /tmp/l. Nothing was run.';
  const rChild = runWatch(uChild, fixture, { FAKE_GATE_OUT: childLine, FAKE_CODE: String(SUITE_GATE_EXIT) });
  assert.equal(rChild.code, 0, rChild.out);
  assert.equal(rChild.posts.length, 1, `one child lock-refusal post expected:\n${rChild.out}`);
  assert.match(rChild.posts[0], /suite lock refusal at launch/);
  assert.match(rChild.posts[0], /child-level-owner/);
  assert.match(rChild.posts[0], /not a test failure and not a host-guard abort/);
  assert.doesNotMatch(rChild.posts[0], /\bRED\b/);
  assert.doesNotMatch(rChild.posts[0], /host unfit/i);
  assert.ok(rChild.members.includes('inc:suite-lock'), `state member inc:suite-lock, got ${JSON.stringify(rChild.members)}`);
  assert.equal(fs.existsSync(path.join(uChild.lockDir, 'manyhands-full-suite.lock')), false, 'watch released its own lock after child refusal');
});
