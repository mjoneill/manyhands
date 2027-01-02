#!/usr/bin/env node
import os from 'node:os';
import { spawn } from 'node:child_process';
import {
  appendVerdict, ledgerPath, ledgerScope, newRunId, treeState,
} from './verdict-ledger.mjs';
import fs from 'node:fs';
import { createSuiteTmp, fileTmp, teardown, TOKEN_VAR } from './suite-tmp.mjs';
import { hostGuardConfig, launchCheck, startGuard, HOST_GUARD_EXIT, GUARDED_BY_VAR } from './host-guard.mjs';   // #1588, #2761

const files = process.argv.slice(2);
const startedAt = Date.now();
// Sampled before a single test runs, so a tree that moves DURING the run is
// visible as startCommit !== endCommit rather than silently attributed.
const start = treeState();
// #746 — the failing set, taken from each child's own exit code. This is better
// ground truth than anything downstream: suite-watch currently reverse-engineers
// the same list with a `location: '…'` regex over TAP, which depends on the
// reporter's formatting. Here the file and its verdict are both in hand.
const failedFiles = [];
// #1864 — the files whose test process exited non-zero WITHOUT being a hang, with how they ended. A hang and a tmp
// leak print their own lines; a plain non-zero exit used to reach only the ledger, so a CI log could read `# fail 0`,
// exit 1, and name nothing. Printed after the summary by finish().
const exitedFiles = [];
// #1766 — files killed past FILE_TIMEOUT_MS, with how many top-level rows they had printed.
const hungFiles = [];
const requested = Number(process.env.RUN_TESTS_CONCURRENCY);
const workers = Number.isInteger(requested) && requested > 0
  ? requested
  : Math.max(2, Math.min(os.availableParallelism(), 8));
// #730 item 3 — per-file wall bound. 300s is >6× the slowest file ever measured
// here (48.2s, commons-entrance, under this runner's own 8 workers), so it
// cannot fail honest work at today's distribution. Override per run.
const requestedFileTimeout = Number(process.env.RUN_TESTS_FILE_TIMEOUT_MS);
const FILE_TIMEOUT_MS = Number.isFinite(requestedFileTimeout) && requestedFileTimeout > 0
  ? requestedFileTimeout
  : 300_000;
const totals = { tests: 0, pass: 0, fail: 0, suites: 0, cancelled: 0, skipped: 0, todo: 0 };
let next = 0;
let active = 0;
let done = 0;   // #2761 — files that have exited, for the guard's abort line
const runningFiles = new Set();
let failed = false;
let testNumber = 0;

// #998 — every child is spawned `detached`, so each is its OWN process-group
// leader and our parent's group kill cannot reach it. That is deliberate (see
// launch()), but it means WE are the only process that can reap them: nobody
// above us knows their pgids. So we hold them, and we release them on a signal.
//
// ⚠️ SIGKILL cannot be handled. A parent that SIGKILLs us leaves every child
// group orphaned to pid 1 — measured: 11 such groups on this machine, oldest
// 7h40m, one per run of run-tests-helper.test.mjs. The remedy is not on this
// side alone: whoever stops us must send SIGTERM FIRST and allow a grace
// period. This handler is the half we can own.
const live = new Set();

// #1672 — this run owns its temp space: one folder under the outer TMPDIR, one sub-folder per test file, a token on
// every process it starts. teardown() settles the process tree, reports what each file left and removes the folder.
// `run-tests.sh` reads our pid from RUN_TESTS_PIDFILE so a SIGTERM to it reaches us (a shell does not forward signals).
const requestedSuiteToken = process.env.RUN_TESTS_SUITE_TOKEN;
// #1588 — a lock owner passes its process-ownership token to this runner; it owns the process marker
// and must not leak the handoff variable to test children (nested wrappers must mint their own).
delete process.env.RUN_TESTS_SUITE_TOKEN;
// #1588 — the shell wrapper's pipeline makes this runner a DIRECT child of the shell (so a TERM the
// shell forwards reaches it even under restrictive process-signalling sandboxes), and this exit hook
// records the runner's own exit code for the shell instead of a wrapper subshell's echo.
const rcfilePath = process.env.RUN_TESTS_RCFILE;
// #1588 review: once read, do not pass the handoff to test children. A nested runner would
// otherwise write its own exit code (e.g. a passing subset) into the OUTER run's rcfile.
delete process.env.RUN_TESTS_RCFILE;
if (rcfilePath) {
  process.on('exit', (code) => { try { fs.writeFileSync(rcfilePath, String(code ?? 0)); } catch { /* shell falls back to nonzero */ } });
}
const suite = createSuiteTmp(requestedSuiteToken || undefined);
const pidfilePath = process.env.RUN_TESTS_PIDFILE;
delete process.env.RUN_TESTS_PIDFILE;
if (pidfilePath) { try { fs.writeFileSync(pidfilePath, String(process.pid)); } catch { /* the runner then cannot forward a signal; the run itself is unaffected */ } }
let tornDown = false;
function settleTmp() {
  if (tornDown) return false;
  tornDown = true;
  const { failed: tmpFailed, lines } = teardown(suite, { root: process.cwd(), stopped: new Set([...hungFiles.map((h) => h.file), ...runningFiles]) });
  for (const line of lines) process.stdout.write(`${line}\n`);
  return tmpFailed;
}

function reapAll() {
  for (const pid of live) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  live.clear();
}

for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => {
    reapAll();
    settleTmp();   // #1672 — the same ordered teardown on a signal: settle, report, remove
    // Exit non-zero and by signal convention: we did not complete the run.
    process.exit(128 + (sig === 'SIGINT' ? 2 : sig === 'SIGHUP' ? 1 : 15));
  });
}
// A clean exit for any other reason must not strand a group either.
process.on('exit', reapAll);

function count(raw, name) {
  const matches = [...raw.matchAll(new RegExp(`^# ${name} (\\d+)$`, 'gm'))];
  return matches.length ? Number(matches.at(-1)[1]) : 0;
}

function emitCompletedFile(file, raw) {
  for (const name of Object.keys(totals)) totals[name] += count(raw, name);

  // Each child owns a complete TAP document. Keep its test records, but hold
  // back its plan and summary so this coordinator owns the sole final verdict.
  const body = raw
    .replace(/^TAP version 13\r?\n/, '')
    .replace(/\r?\n1\.\.\d+[\s\S]*$/, '')
    .replace(/^(not )?ok \d+ -/gm, (_, not) => `${not || ''}ok ${++testNumber} -`);
  process.stdout.write(`# file: ${file} complete\n${body}`);
  if (body && !body.endsWith('\n')) process.stdout.write('\n');
}

function emitSummary() {
  process.stdout.write(`1..${totals.tests}\n`);
  process.stdout.write(`# tests ${totals.tests}\n`);
  process.stdout.write(`# suites ${totals.suites}\n`);
  process.stdout.write(`# pass ${totals.pass}\n`);
  process.stdout.write(`# fail ${totals.fail}\n`);
  process.stdout.write(`# cancelled ${totals.cancelled}\n`);
  process.stdout.write(`# skipped ${totals.skipped}\n`);
  process.stdout.write(`# todo ${totals.todo}\n`);
}

/**
 * #746 — record the FIRST verdict, here, before any triage can reach it.
 *
 * Opt-in via RUN_TESTS_LEDGER, which `run-tests.sh` sets on the full-suite path
 * and the watcher sets for its isolation rerun. The gate is opt-IN rather than
 * "full runs only" for a reason found while planning: `run-tests-helper.test.mjs`
 * invokes the helper with NO ARGS in a temp repo, which is a full run by the
 * pipeline's own definition — so a full-runs-only gate would have written
 * fixture files into the real ledger. A gate I would have called closed.
 */
function record() {
  const scope = ledgerScope();
  if (!scope) return;
  // Provenance at BOTH boundaries. A verdict about a commit and a verdict about
  // someone's half-applied work are different objects, and nothing in a suite's
  // output distinguishes them: a steward measuring this repo mid-build got 771
  // tests with 11 failures, then 779 with none, minutes apart, and was one
  // sentence from reporting the first as a defect. Sampling only at the start
  // would additionally declare a mid-run mutation clean.
  const end = treeState();
  const written = appendVerdict({
    at: new Date().toISOString(),
    runId: process.env.RUN_TESTS_RUN_ID || newRunId(),
    parentRunId: process.env.RUN_TESTS_PARENT_RUN_ID || null,
    scope,
    verdict: failed || totals.fail > 0 ? 'red' : 'green',
    repo: process.cwd(),
    startCommit: start.commit,
    startDirty: start.dirty,
    endCommit: end.commit,
    endDirty: end.dirty,
    fileCount: files.length,
    // Deduped: a spawn failure fires 'error' AND 'close', so a file can be
    // recorded twice and inflate its own red count in the summary.
    failed: [...new Set(failedFiles)].sort(),
    totals: { ...totals },
    durationMs: Date.now() - startedAt,
  });

  // ⚠️ A failed write must be LOUD without touching the verdict. The first cut
  // swallowed the boolean this already returns: no record, no diagnostic,
  // confident green — which is the exact silence #746 exists to remove, aimed by
  // the ledger at itself. stderr, so it survives the tee into a local terminal
  // and lands in the watcher's captured output on the unattended path; and
  // deliberately NOT an exit-code change, because a suite's verdict must never
  // depend on whether a home directory happened to be writable.
  if (!written) {
    process.stderr.write(
      `# WARNING: verdict ledger write FAILED — this run is NOT recorded (${ledgerPath()}).\n`
      + '# The suite verdict above is unaffected. Flake counts will under-report until this is fixed.\n',
    );
  }
}

function finish() {
  if (settleTmp()) failed = true;   // #1672 — a new leak or a retained folder is part of the verdict
  emitSummary();
  // #1864 — name every file that exited non-zero, after the summary, where a reader of a red log looks.
  for (const { file, code, signal } of exitedFiles) {
    process.stdout.write(`# ⛔ FILE EXITED ${signal ? `by ${signal}` : `with code ${code}`}: ${file}\n`);
  }
  for (const { file, ms, rows } of hungFiles) {
    process.stdout.write(`# ⛔ FILE HUNG, killed at ${ms}ms: ${file} (${rows} rows had finished; the counts above leave this file out)\n`);
  }
  record();
  process.exitCode = failed || totals.fail > 0 ? 1 : 0;
}

function launch() {
  while (active < workers && next < files.length) {
    const file = files[next++];
    active += 1;
    runningFiles.add(file);
    // #730 item 3 — DETACHED so the file gets its OWN process group. A hung
    // file is not alone: it holds spawned servers, and a bare pid kill leaves
    // them bound to their ports (#736's lesson, and the shape of every orphan
    // this repo has measured). `-pid` takes the whole subtree.
    const child = spawn(process.execPath, ['--test', '--test-reporter=tap', file], {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      // #1672 — the file's own TMPDIR inside this run's folder, and the run's token on everything it starts
      // #2761 — a run started inside this file is nested in this one: it leaves the host guard to this run
      env: { ...process.env, TMPDIR: fileTmp(suite, file), [TOKEN_VAR]: suite.token, [GUARDED_BY_VAR]: String(process.pid) },
    });
    live.add(child.pid); // #998 — we are the only process that knows this pgid
    let stdout = '';
    let hung = false;

    // #730 item 3 — BOUND THE RUN, NOT THE TEST.
    //
    // `--test-timeout` bounds a single test's execution. It cannot reach the
    // failure this repo actually suffers: a file whose tests have FINISHED and
    // whose process is pinned open by the live stdio handles of a server child
    // it never stopped. There is no running test left to time out. Measured on
    // a 31-hour specimen — see #730's forensic block.
    //
    // ⚠️ The default is deliberately far above the observed distribution
    // (2026-08-20, 195 files, 8 workers: p50 1.4s · p90 8.6s · p99 38.6s ·
    // max 48.2s), so it cannot fail honest work. A bound that fires on real
    // work is an outage, not a guard.
    const timer = setTimeout(() => {
      hung = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }, FILE_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => { stdout += chunk; });
    // Node's test reporter writes TAP to stdout. Keep other diagnostics visible
    // without allowing them to become another TAP summary.
    child.stderr.on('data', (chunk) => { process.stderr.write(chunk); });
    child.on('error', () => { failed = true; failedFiles.push(file); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      live.delete(child.pid); // #998 — reaped or exited; no longer ours to kill
      if (hung) {
        const rows = (stdout.match(/^(?:not )?ok \d+/gm) || []).length;
        hungFiles.push({ file, ms: FILE_TIMEOUT_MS, rows });
        // Named as HUNG, not merely failed. A hang and a failing assertion need
        // different responses from a reader, and the old behaviour offered
        // neither — the run simply never returned.
        failed = true;
        failedFiles.push(file);
        process.stdout.write(
          `# ⛔ HUNG: ${file} exceeded ${FILE_TIMEOUT_MS}ms and was killed with its process group.\n`
          + '#    This is NOT a failing test — the file never exited. The usual cause is a spawned\n'
          + '#    child (a test server) that was never stopped: its stdio handles keep the file\n'
          + `#    process alive after its tests finish. Raise RUN_TESTS_FILE_TIMEOUT_MS if ${FILE_TIMEOUT_MS}ms\n`
          + '#    is genuinely too short for this file.\n',
        );
      } else if (code !== 0) { failed = true; failedFiles.push(file); exitedFiles.push({ file, code, signal }); }
      emitCompletedFile(file, stdout);
      runningFiles.delete(file); done += 1;
      active -= 1;
      if (next === files.length && active === 0) finish();
      else launch();
    });
  }
}

process.stdout.write('TAP version 13\n');
// #2848 — each argument is a file to run. Anything else handed to `node --test` leaves it without a file, and it then runs
// every test file it can find in the folder. And no file at all is not a pass: a caller whose list came out empty would
// read it as one.
const notFiles = files.filter((f) => !fs.statSync(f, { throwIfNoEntry: false })?.isFile());
if (notFiles.length || !files.length) {
  if (!files.length) process.stdout.write('── REFUSED: no test file was given; no test has run (#2848) ──\n');
  for (const f of notFiles) process.stdout.write(`── REFUSED: ${JSON.stringify(f)} is not an existing file; no test has run (#2848) ──\n`);
  settleTmp();
  process.exit(2);
}
// #1588 — the host-preservation guard: refuse to start into an overloaded host, and self-abort if it becomes one
const guardCfg = hostGuardConfig();
const atLaunch = launchCheck(guardCfg);
if (atLaunch.line) process.stdout.write(`${atLaunch.line}\n`);
if (atLaunch.refuse) {
  settleTmp();
  process.exit(HOST_GUARD_EXIT);
}
startGuard(guardCfg, {
  rowsRun: () => testNumber,
  files: () => ({ done, total: files.length, running: [...runningFiles] }),
  abort(line) {
    process.stdout.write(`${line}\n`);
    reapAll();
    settleTmp();   // the same ordered teardown as a signal: settle, report, remove
    process.exit(HOST_GUARD_EXIT);
  },
});
process.stdout.write(`── starting ${files.length} test file${files.length === 1 ? '' : 's'} ──\n`);   // #2848 — said first, so that a run wider than meant is seen at once
launch();
