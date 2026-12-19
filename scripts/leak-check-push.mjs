#!/usr/bin/env node
/**
 * leak-check-push.mjs — #2434: run the temp-leak detector on the test files a push ADDS or MODIFIES, before it is pushed.
 *
 *   node scripts/leak-check-push.mjs [<target>] [--upstream <ref>] [--repo <dir>] [--json]
 *        (defaults: target HEAD, upstream refs/remotes/origin/main)
 *
 * 12-19 (#2362): 7721 tests, 0 fail, and the suite still exited 1, because a new test file left 4 entries in its TMPDIR
 * and the suite wrapper refuses a leak that is not on scripts/tmp-leak-baseline.json. A leak is not a whole-tree census
 * (#2401 cannot see one): it shows only when the leaking file runs. The one-file detector (#1672) found it in 0.8 s.
 *
 * Each test file in `git diff --diff-filter=AM <upstream>..<target>` that the suite would run (tests/*.test.mjs) runs
 * alone under the TARGET tree's own copy of scripts/tmp-leak-check-1672.mjs, in an extracted copy of that tree (the
 * extraction #2401 uses). A file on the tree's leak baseline is exempt. A file passes only if its rows ran (at least one
 * pass) and it left nothing; a file in which nothing ran is NOT MEASURED and refuses, because "nothing ran" also leaves
 * nothing. A file that ran and also skipped rows is measured: its skips are reported, not refused. Executor-backed files
 * get GRAPH_EXECUTOR_PYTHON from the environment, else local git config `manyhands.graphExecutorPython` (#2436),
 * else the repo's own graph-executor/.venv.
 *
 * #2435 closes two silent passes:
 *   - An executor-backed file (one listed in the tree's scripts/suite-watch-required.json, the manifest #1637 T14 holds
 *     equal to discovery) is refused as "no executor" when no executor is found. Its executor rows would only skip, and
 *     a file whose executor path never ran is not measured. The receipt names the executor either way.
 *   - A push whose range ADDS a baseline entry for a test file the same range changes is refused as "self-exempted". A
 *     baseline entry needs its own card and a reviewer other than its author; an entry for an untouched file is that
 *     rule's business, not this check's.
 * A clean green measures an environment as well as the code: the check needs the tree's own installed modules and, for
 * executor-backed files, an executor. Expect "could not run (4)" from a tree with no install of its own.
 *
 * Known limits:
 *   1. The cost is the changed files' own run time, which has no upper bound: one heavy file adds minutes.
 *   2. It misses a leak that comes in through a changed helper used by a test file the push did not touch.
 *   3. Like the detector, it misses leaks that happen only when a test fails or only under suite load.
 *
 * Exit: 0 no new leak (or no test file changed) · 2 a new leak, or a changed file not measured · 4 the check could not run.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractTree } from './inventory-check.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DETECTOR = 'scripts/tmp-leak-check-1672.mjs';
const BASELINE = 'scripts/tmp-leak-baseline.json';
const EXECUTOR_MANIFEST = 'scripts/suite-watch-required.json';
const readJsonList = (text) => { try { const v = JSON.parse(text); return Array.isArray(v) ? v : []; } catch { return []; } };
const SUITE_FILE = /^tests\/[^/]+\.test\.mjs$/;   // what the suite runs
const short = (s) => (s ? s.slice(0, 8) : s);
const secs = (ms) => `${(ms / 1000).toFixed(2)}s`;

function gitOut(repo, ...args) {
  try { return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
}

/** The detector's report for one file: its counts, the entries it left, and whether it says it could not measure. */
export function parseDetector(text, file) {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => l.startsWith(`${file}: `));
  if (i < 0) return null;
  const m = /: (\d+) entr(?:y|ies) left, (\d+) bytes .*; exit (\S+); pass (\S+) fail (\S+) skipped (\S+); peak/.exec(lines[i]);
  if (!m) return null;
  const left = [];
  let timeout = false;
  for (let j = i + 1; j < lines.length && lines[j].startsWith('  '); j++) {
    if (/^ {2}NOT MEASURED: .*did not end/.test(lines[j])) timeout = true;
    else if (!/^ {2}NOT MEASURED:/.test(lines[j])) left.push(lines[j].trim());
  }
  return { entries: Number(m[1]), bytes: Number(m[2]), exit: m[3], pass: Number(m[4]), fail: Number(m[5]), skipped: Number(m[6]), left, timeout: timeout || m[3] === 'TIMEOUT' };
}

export function runLeakCheck({ repo, target = 'HEAD', upstream = 'refs/remotes/origin/main', boundMs = 600000 }) {
  const res = { ok: false, code: 4, target, upstream, files: [], ms: 0, why: '', executor: null };
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const venv = path.join(repo, 'graph-executor', '.venv', 'bin', 'python');
  // #2436: the env var, then local git config (never committed; worktrees share it, so it is set once per host), then
  // the repo's own venv. Each counts only if it names a file that exists.
  const named = env.GRAPH_EXECUTOR_PYTHON;
  const configured = gitOut(repo, 'config', '--get', 'manyhands.graphExecutorPython');
  res.executor = [named, configured, venv].find((p) => p && existsSync(p)) || null;
  if (res.executor) env.GRAPH_EXECUTOR_PYTHON = res.executor;
  const sha = gitOut(repo, 'rev-parse', '--verify', '--quiet', `${target}^{commit}`);
  const up = gitOut(repo, 'rev-parse', '--verify', '--quiet', `${upstream}^{commit}`);
  if (!sha) return { ...res, why: `${target} does not resolve to a commit in ${repo}` };
  if (!up) return { ...res, why: `${upstream} does not resolve to a commit in ${repo}` };
  res.target = sha;
  res.upstream = up;
  const changed = gitOut(repo, 'diff', '--name-only', '--diff-filter=AM', up, sha);
  if (changed === null) return { ...res, why: `could not list the files changed in ${short(up)}..${short(sha)}` };
  const files = changed.split('\n').filter((f) => SUITE_FILE.test(f));
  if (!files.length) return { ...res, ok: true, code: 0 };

  const started = Date.now();
  const x = extractTree(repo, sha);
  try {
    if (!x.ok) return { ...res, why: x.why };
    if (!existsSync(path.join(x.tree, DETECTOR))) return { ...res, why: `${DETECTOR} is not in ${short(sha)}'s tree, so no leak was measured` };
    const read = (f) => { try { return readFileSync(path.join(x.tree, f), 'utf8'); } catch { return ''; } };
    const baseline = readJsonList(read(BASELINE));
    const before = new Set(readJsonList(gitOut(repo, 'show', `${up}:${BASELINE}`) || ''));
    const executorBacked = new Set(readJsonList(read(EXECUTOR_MANIFEST)));
    for (const file of files) {
      if (baseline.includes(file) && !before.has(file)) { res.files.push({ file, status: 'self-exempted', ms: 0, left: [] }); continue; }
      if (baseline.includes(file)) { res.files.push({ file, status: 'baseline', ms: 0, left: [] }); continue; }
      if (executorBacked.has(file) && !res.executor) { res.files.push({ file, status: 'no executor', ms: 0, left: [] }); continue; }
      const t0 = Date.now();
      const r = spawnSync(process.execPath, [DETECTOR, '--bound-ms', String(boundMs), file],
        { cwd: x.tree, env, encoding: 'utf8', timeout: boundMs + 30000, maxBuffer: 16 * 1024 * 1024 });
      const ms = Date.now() - t0;
      const d = parseDetector(r.stdout || '', file);
      if (!d) return { ...res, why: `the detector gave no report for ${file}: ${`${r.stdout || ''}${r.stderr || ''}`.trim().split('\n').slice(-3).join(' | ')}` };
      const status = d.timeout || !(d.pass >= 1) ? 'not measured' : d.entries > 0 ? 'leak' : 'clean';
      res.files.push({ file, status, ms, left: d.left, entries: d.entries, bytes: d.bytes, pass: d.pass, fail: d.fail, skipped: d.skipped });
    }
  } finally {
    res.ms = Date.now() - started;
    rmSync(x.tree, { recursive: true, force: true });
  }
  const bad = res.files.filter((f) => REFUSES.has(f.status));
  if (bad.length) {
    res.code = 2;
    res.why = bad.map((b) => {
      if (b.status === 'leak') return `${b.file} left ${b.entries} entr${b.entries === 1 ? 'y' : 'ies'}, ${b.bytes} bytes (not on ${BASELINE}): ${b.left.join(', ')}`;
      if (b.status === 'self-exempted') return `${b.file}: this push adds it to ${BASELINE} while changing it. A baseline entry needs its own card and a reviewer other than its author; land the entry separately`;
      if (b.status === 'no executor') return `${b.file} is executor-backed (${EXECUTOR_MANIFEST}) and no executor was found, so its executor rows would only skip: point GRAPH_EXECUTOR_PYTHON, or once per host 'git config manyhands.graphExecutorPython <path>', at the host's graph-executor python (the same one the server uses) and push again; on a seat host, the board memory tagged graph-executor ("Host graph-executor python for pushes") says where it is`;
      return `${b.file}: not measured (pass ${b.pass}, skipped ${b.skipped}${b.ms ? `, ${secs(b.ms)}` : ''}): nothing ran, so "left nothing" proves nothing`;
    }).join('\n');
    return res;
  }
  return { ...res, ok: true, code: 0 };
}

const REFUSES = new Set(['leak', 'not measured', 'self-exempted', 'no executor']);

/** One line for push-main's receipt. It names the executor either way (#2435). */
export function summaryLine(r) {
  const executor = `executor: ${r.executor || 'NOT SET'}`;
  if (r.code === 0 && !r.files.length) return `no test file added or modified in ${short(r.upstream)}..${short(r.target)}; ${executor}`;
  const run = r.files.filter((f) => f.status !== 'baseline').length;
  return `${run} changed test file${run === 1 ? '' : 's'} checked${r.ok ? ', no new leak' : ', refused'} (${secs(r.ms)}); ${executor}`;
}

export function humanReport(r) {
  if (r.code === 4) return `leak-check could not run (4): ${r.why}`;
  const lines = r.files.map((f) => `  ${REFUSES.has(f.status) ? '✘' : '✔'} ${secs(f.ms).padStart(6)}  ${f.file}  ${f.status}${f.left.length ? `: ${f.left.join(', ')}` : ''}${f.skipped ? ` (${f.skipped} skipped)` : ''}`);
  return [...lines, `leaks: ${summaryLine(r)}`, ...(r.ok ? [] : [`refused (2):\n  ${r.why.replace(/\n/g, '\n  ')}`])].join('\n');
}

function parseArgs(argv) {
  const o = { json: false, repo: path.resolve(HERE, '..'), target: 'HEAD', upstream: 'refs/remotes/origin/main' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--repo') o.repo = path.resolve(argv[++i]);
    else if (a === '--upstream') o.upstream = argv[++i];
    else o.target = a;
  }
  return o;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const o = parseArgs(process.argv.slice(2));
  const r = runLeakCheck(o);
  process.stdout.write((o.json ? JSON.stringify(r) : humanReport(r)) + '\n');
  process.exit(r.code);
}
