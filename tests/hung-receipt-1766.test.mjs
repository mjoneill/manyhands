/**
 * #1766 — a file killed past the runner's per-file bound must leave a receipt that names it.
 *
 * The runner keeps its existing `# ⛔ HUNG:` notice where the kill happens, and also prints, after the summary,
 * a `# ⛔ FILE HUNG, killed at <ms>ms: <file> (<n> rows had finished; the counts above leave this file out)` line.
 * The CI checker reads those lines (anchored at line start) and adds `HUNG: <file> killed at <ms>ms; <n> rows had
 * finished` right after the suite's exit problem, so a hung file can never read as a clean receipt just because
 * its rows all passed before the process was pinned open.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILE_RUNNER = path.join(REPO, 'scripts', 'run-test-files.mjs');
const CHECK = path.join(REPO, 'scripts', 'check-platform-skips.mjs');
const HANG_TIMEOUT_MS = 8000;
const HEALTHY_TIMEOUT_MS = 60_000;

const dirs = [];
const mk = (tag) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `hung1766-${tag}-`)); dirs.push(d); return d; };
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

const LEDGER = path.join(mk('ledger'), 'ledger.jsonl');   // in a folder of its own, so it goes when the file ends
function cleanEnv() {
  const env = { ...process.env, SCRUM_VERDICT_LEDGER: LEDGER };
  for (const k of Object.keys(env)) if (k.startsWith('NODE_TEST')) delete env[k];
  delete env.NODE_OPTIONS;
  return env;
}
async function exec(script, args, opts = {}) {
  try {
    const { stdout, stderr } = await run(process.execPath, [script, ...args], { cwd: REPO, timeout: 120000, ...opts, env: { ...cleanEnv(), ...(opts.env ?? {}) } });
    return { code: 0, stdout, out: `${stdout}\n${stderr}` };
  } catch (e) {
    return { code: typeof e.code === 'number' ? e.code : -1, stdout: e.stdout ?? '', out: `${e.stdout ?? ''}\n${e.stderr ?? ''}` };
  }
}

function runRunner(files, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [FILE_RUNNER, ...files], {
      cwd: REPO,
      env: { ...cleanEnv(), RUN_TESTS_HOST_GUARD: 'off', TMPDIR: mk('tmp'), ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    let killedByGuard = false;
    const guard = setTimeout(() => {
      killedByGuard = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }, 60_000);
    child.on('close', (code) => {
      clearTimeout(guard);
      resolve({ code, out, killedByGuard });
    });
  });
}

const TWO_PASS_THEN_HANG = 'import { test } from "node:test";\n'
  + 'test("ROW_ONE", () => {});\n'
  + 'test("ROW_TWO", () => {});\n'
  + 'test("ROW_HANGS", () => new Promise(() => { setInterval(() => {}, 1000); }));\n';
const ALL_PASS_THEN_HANG = 'import { test } from "node:test";\n'
  + 'test("ROW_ONE", () => {});\n'
  + 'test("ROW_TWO", () => {});\n'
  + 'setInterval(() => {}, 1000);\n';
const FAST_FILE = 'import { test } from "node:test";\n'
  + 'test("FAST_ROW", () => {});\n'
  + 'test("PLATFORM_ONLY_ROW", { skip: "UNAVAILABLE: fixture platform skip" }, () => {});\n';

const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, encoding: 'utf8',
  env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
}).trim();

const PLATFORM = [{ file: 'tests/x.test.mjs', name: 'PLATFORM_ONLY_ROW', reason: 'UNAVAILABLE: fixture platform skip' }];
const L1_TAP = ['TAP version 13',
  '# L1 idle: load1=2.00  in-process n=40 p50=80 p95=120 ms | executor n=40 p50=150 p95=210 ms (ratio 1.75)',
  '# L1 loaded (6 CPU burners): load1=9.00  in-process n=40 p50=200 p95=300 ms | executor n=40 p50=380 p95=520 ms (ratio 1.73)',
  '# Subtest: L1 LATENCY on a production-sized board: executor p95 <= 1.0 s AND <= 2x the in-process p95, idle and under CPU load',
  'ok 1 - L1 LATENCY on a production-sized board: executor p95 <= 1.0 s AND <= 2x the in-process p95, idle and under CPU load',
  '# tests 1', '# pass 1', ''].join('\n');

async function checkOutput(tapText, suiteExit) {
  const d = mk('check');
  const repo = path.join(d, 'repo');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'one\n');
  git(repo, 'init', '-q');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'fixture');
  const head = git(repo, 'rev-parse', 'HEAD');
  const tapPath = path.join(d, 'out.tap');
  const manPath = path.join(d, 'manifest.json');
  const l1Path = path.join(d, 'l1.tap');
  const receiptPath = path.join(d, 'ci-receipt.json');
  fs.writeFileSync(tapPath, tapText);
  fs.writeFileSync(manPath, JSON.stringify(PLATFORM));
  fs.writeFileSync(l1Path, L1_TAP);
  const r = await exec(CHECK, [
    tapPath, '--manifest', manPath, '--root', repo, '--sha', head, '--suite-exit', String(suiteExit),
    '--l1-tap', l1Path, '--l1-exit', '0', '--receipt', receiptPath,
  ]);
  const marker = r.stdout.split('\n').find((l) => l.startsWith('PLATFORM-RECEIPT '));
  const receipt = marker ? JSON.parse(marker.slice('PLATFORM-RECEIPT '.length)) : null;
  return { ...r, receipt };
}

const FILE_HUNG_LINE = /^# ⛔ FILE HUNG, killed at \d+ms: .+ \(\d+ rows had finished; the counts above leave this file out\)$/m;

let hangingRun;
function runHangingFile() {
  if (!hangingRun) {
    hangingRun = (async () => {
      const dir = mk('hang');
      const hang = path.join(dir, 'two-rows-then-hang.test.mjs');
      fs.writeFileSync(hang, TWO_PASS_THEN_HANG);
      const result = await runRunner([hang], { RUN_TESTS_FILE_TIMEOUT_MS: String(HANG_TIMEOUT_MS) });
      return { ...result, hang };
    })();
  }
  return hangingRun;
}

test('#1766 (a) the real runner names a hung file with its finished row count and exits 1', async () => {
  const { code, out, killedByGuard, hang } = await runHangingFile();
  assert.equal(killedByGuard, false, 'the runner bounded the hang itself');
  assert.equal(code, 1, `a run with a hung file exits 1:\n${out.slice(-1200)}`);
  const line = out.split('\n').find((l) => l.startsWith('# ⛔ FILE HUNG,'));
  assert.ok(line, `the FILE HUNG receipt line is printed:\n${out.slice(-1200)}`);
  assert.match(line, FILE_HUNG_LINE);
  assert.ok(line.includes(path.basename(hang)), `the line names the file: ${line}`);
  assert.ok(line.includes(`killed at ${HANG_TIMEOUT_MS}ms`), `the line names the bound: ${line}`);
  assert.match(line, /\(2 rows had finished;/);
  assert.match(out, /# ⛔ HUNG: /, 'the existing HUNG notice stays where the kill happens');
});

test('#1766 (b) feeding that real output to the checker yields ok:false with the file named in problems', async () => {
  const runResult = await runHangingFile();
  const { hang } = runResult;
  const chk = await checkOutput(runResult.out, runResult.code);
  assert.equal(chk.code, 1, chk.out);
  assert.ok(chk.receipt, `the checker prints its receipt:\n${chk.out}`);
  assert.equal(chk.receipt.ok, false);
  const base = path.basename(hang);
  assert.ok(chk.receipt.problems.some((p) => p.includes(base) && p.includes('HUNG:')),
    `problems name the hung file: ${JSON.stringify(chk.receipt.problems)}`);
  assert.ok(chk.receipt.problems.some((p) => p === `HUNG: ${hang} killed at ${HANG_TIMEOUT_MS}ms; 2 rows had finished`),
    `the HUNG problem names the bound and finished rows: ${JSON.stringify(chk.receipt.problems)}`);
  const exitIndex = chk.receipt.problems.findIndex((p) => p.startsWith('the suite exited '));
  const hungIndex = chk.receipt.problems.findIndex((p) => p.startsWith('HUNG: '));
  assert.equal(hungIndex, exitIndex + 1, 'the HUNG problem follows the suite exit problem');
});

test('#1766 (c) a file that finishes in time gives neither line', async () => {
  const dir = mk('fast');
  const fast = path.join(dir, 'fast.test.mjs');
  fs.writeFileSync(fast, FAST_FILE);
  const { code, out, killedByGuard } = await runRunner([fast], { RUN_TESTS_FILE_TIMEOUT_MS: String(HEALTHY_TIMEOUT_MS) });
  assert.equal(killedByGuard, false);
  assert.equal(code, 0, out.slice(-1200));
  assert.doesNotMatch(out, /# ⛔ FILE HUNG,/, 'no FILE HUNG line for a file that exited in time');
  assert.doesNotMatch(out, /# ⛔ HUNG:/, 'no HUNG notice for a file that exited in time');
  const chk = await checkOutput(out, code);
  assert.equal(chk.code, 0, chk.out);
  assert.equal(chk.receipt?.ok, true);
  assert.ok(!chk.receipt.problems.some((p) => p.startsWith('HUNG: ')), `no HUNG problem: ${JSON.stringify(chk.receipt.problems)}`);
});

test('#1766 (d) a file whose rows all pass and which then hangs is never a clean receipt', async () => {
  const dir = mk('all-pass');
  const hang = path.join(dir, 'all-pass-then-hang.test.mjs');
  fs.writeFileSync(hang, ALL_PASS_THEN_HANG);
  const { code, out, killedByGuard } = await runRunner([hang], { RUN_TESTS_FILE_TIMEOUT_MS: String(HANG_TIMEOUT_MS) });
  assert.equal(killedByGuard, false);
  assert.equal(code, 1, `a hung file still exits 1 even when its rows passed:\n${out.slice(-1200)}`);
  assert.match(out, /# ⛔ FILE HUNG, killed at \d+ms: .*all-pass-then-hang\.test\.mjs \(2 rows had finished;/);
  const chk = await checkOutput(out, code);
  assert.equal(chk.code, 1, chk.out);
  assert.ok(chk.receipt, `the checker prints its receipt:\n${chk.out}`);
  assert.equal(chk.receipt.ok, false, 'a hung file is never a clean receipt');
  assert.ok(chk.receipt.problems.some((p) => p.startsWith('HUNG: ') && p.includes('all-pass-then-hang.test.mjs')),
    `the HUNG problem names the file: ${JSON.stringify(chk.receipt.problems)}`);
});

test('#2760 the runner prints a hung file\'s line again in its FAILURES section: the checker still counts that file once, and two files twice', async () => {
  const line = (f) => `# ⛔ FILE HUNG, killed at 300000ms: tests/${f}.test.mjs (2 rows had finished; the counts above leave this file out)`;
  const tap = ['TAP version 13', 'ok 1 - FAST_ROW', 'ok 2 - PLATFORM_ONLY_ROW # SKIP UNAVAILABLE: fixture platform skip', '# tests 2', '# fail 0', line('one'), line('two'), '── FAILURES ──', line('one'), line('two'), ''].join('\n');
  const { receipt } = await checkOutput(tap, 1);
  assert.deepEqual(receipt.problems.filter((p) => p.startsWith('HUNG: ')), ['one', 'two'].map((f) => `HUNG: tests/${f}.test.mjs killed at 300000ms; 2 rows had finished`));
});
