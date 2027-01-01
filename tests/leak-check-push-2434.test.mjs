/**
 * #2434 — before a push, run the temp-leak detector on the test files the push ADDS or MODIFIES.
 *
 * 12-19 (#2362): 7721 tests, 0 fail, and the suite still exited 1, because a new test file left 4 entries in its TMPDIR
 * and the suite wrapper refuses a leak not on scripts/tmp-leak-baseline.json. A leak is not a whole-tree census (#2401
 * cannot see it): it only shows when the leaking file runs. The one-file detector (#1672) finds it in under a second.
 *
 * These rows pin: only the files the push adds or modifies run; a new leak refuses and names the file and its entries;
 * a baseline file is exempt; a changed file in which nothing ran is not "no leak"; a push that changes no test file runs
 * nothing; and push-main runs the check before it pushes.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHECK = path.join(HERE, '..', 'scripts', 'leak-check-push.mjs');
const PUSH = path.join(HERE, '..', 'scripts', 'push-main.mjs');
const DETECTOR = readFileSync(path.join(HERE, '..', 'scripts', 'tmp-leak-check-1672.mjs'), 'utf8');
const roots = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const ENV = { ...process.env, GIT_AUTHOR_NAME: 'ada', GIT_AUTHOR_EMAIL: 'ada@example.test', GIT_COMMITTER_NAME: 'ada',
  GIT_COMMITTER_EMAIL: 'ada@example.test', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
// The executor's variable, spelled in pieces as #1637 T14 spells it: this file starts no executor, so T14 must not count it.
const EXEC_VAR = ['GRAPH', 'EXECUTOR', 'PYTHON'].join('_');
delete ENV[EXEC_VAR];
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim();

const HEAD = "import { test } from 'node:test';\nimport fs from 'node:fs';\nimport os from 'node:os';\nimport path from 'node:path';\n";
const CLEAN = `${HEAD}test('#9 clean', () => {});\n`;
const LEAKY = `${HEAD}test('#9 leaks', () => { fs.mkdtempSync(path.join(os.tmpdir(), 'leaky-')); });\n`;
const FIXED = `${HEAD}test('#9 cleans up', () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'leaky-')); fs.rmSync(d, { recursive: true }); });\n`;

function write(dir, file, text) {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
}
function commitAll(dir, msg) {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', msg);
  return git(dir, 'rev-parse', 'HEAD');
}
// The base every push in this file builds on: the real detector, an empty leak baseline, a clean test, a passing
// census for #2401 (push-main runs that first), and a test that leaks but is already upstream.
function seed(dir) {
  write(dir, 'scripts/tmp-leak-check-1672.mjs', DETECTOR);
  write(dir, 'scripts/tmp-leak-baseline.json', '[]\n');
  write(dir, 'scripts/inventory-tests.json', JSON.stringify({ rows: [{ file: 'tests/census.test.mjs', rows: ['C1'] }] }));
  write(dir, 'tests/census.test.mjs', "import { test } from 'node:test';\ntest('C1 the census', () => {});\n");
  write(dir, 'tests/clean.test.mjs', CLEAN);
  write(dir, 'tests/old-leak.test.mjs', LEAKY);
  write(dir, 'tests/exec.test.mjs', CLEAN);
  write(dir, 'scripts/suite-watch-required.json', JSON.stringify(['tests/exec.test.mjs']));   // #2435: the executor-backed list
  write(dir, 'notes.txt', 'one\n');
}
function repo() {
  const root = mkdtempSync(path.join(tmpdir(), 'leak-2434-'));
  roots.push(root);
  const dir = path.join(root, 'r');
  git(root, 'init', '-q', '-b', 'main', dir);
  seed(dir);
  const base = commitAll(dir, 'base');
  return { root, dir, base };
}
function check(f, target, env = ENV) {
  const r = spawnSync(process.execPath, [CHECK, target, '--upstream', f.base, '--repo', f.dir, '--json'], { env, encoding: 'utf8' });
  let json = null; try { json = JSON.parse(r.stdout); } catch { /* asserted by the caller */ }
  return { code: r.status, out: r.stdout + r.stderr, json };
}
const verdicts = (json) => json.files.map((x) => [x.file, x.status]);

test('#2434 K1 a push that ADDS a leaking test is refused, naming the file and what it left, with the file\'s time', () => {
  const f = repo();
  write(f.dir, 'tests/new.test.mjs', LEAKY);
  const t = commitAll(f.dir, 'a test that forgets its temp dir');
  const r = check(f, t);
  assert.equal(r.code, 2, r.out);
  assert.deepEqual(verdicts(r.json), [['tests/new.test.mjs', 'leak']]);
  assert.match(r.json.why, /tests\/new\.test\.mjs/);
  assert.match(r.json.why, /leaky-/, 'the leaked entry is named');
  assert.equal(typeof r.json.files[0].ms, 'number');
});

test('#2434 K2 the same file with the leak fixed passes', () => {
  const f = repo();
  write(f.dir, 'tests/new.test.mjs', FIXED);
  const r = check(f, commitAll(f.dir, 'the test cleans up'));
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(verdicts(r.json), [['tests/new.test.mjs', 'clean']]);
});

test('#2434 K3 CONTROL: a push that changes no test file runs nothing, even with a leaking test already upstream', () => {
  const f = repo();
  write(f.dir, 'notes.txt', 'two\n');
  const r = check(f, commitAll(f.dir, 'docs only'));
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.json.files, [], 'nothing ran');
  const human = spawnSync(process.execPath, [CHECK, 'HEAD', '--upstream', f.base, '--repo', f.dir], { env: ENV, encoding: 'utf8' });
  assert.equal(human.status, 0, human.stdout + human.stderr);
  assert.match(human.stdout, /no test file added or modified/);
});

test('#2434 K4 a MODIFIED test that now leaks is refused', () => {
  const f = repo();
  write(f.dir, 'tests/clean.test.mjs', LEAKY);
  const r = check(f, commitAll(f.dir, 'the clean test starts leaking'));
  assert.equal(r.code, 2, r.out);
  assert.deepEqual(verdicts(r.json), [['tests/clean.test.mjs', 'leak']]);
});

test('#2434 K5 a changed file that is on the leak baseline is exempt, and says so', () => {
  const f = repo();
  write(f.dir, 'scripts/tmp-leak-baseline.json', JSON.stringify(['tests/old-leak.test.mjs']));
  f.base = commitAll(f.dir, 'the baseline entry lands on its own (its own card, another reviewer)');
  write(f.dir, 'tests/old-leak.test.mjs', LEAKY + '// touched\n');
  const r = check(f, commitAll(f.dir, 'touch a known leaker'));
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(verdicts(r.json), [['tests/old-leak.test.mjs', 'baseline']]);
});

test('#2434 K6 a changed file in which nothing ran is refused as NOT MEASURED, never as "no leak"', () => {
  const f = repo();
  write(f.dir, 'tests/new.test.mjs', `${HEAD}import { gone } from './no-such-module.mjs';\ntest('#9 x', () => {});\n`);
  const r = check(f, commitAll(f.dir, 'a test that does not load'));
  assert.equal(r.code, 2, r.out);
  assert.deepEqual(verdicts(r.json), [['tests/new.test.mjs', 'not measured']]);
});

// #2828 — a release test leaves the folder it released read-only, inside the temporary copy. Deleting that copy failed with
// EACCES, so the check crashed and its answer was lost.
test('#2828 K19 a test that leaves a read-only folder in the copy still gets its answer, the copy is deleted, and a folder it only links to is left alone', () => {
  const f = repo();
  const temp = path.join(f.root, 'temp');
  const outside = path.join(f.root, 'outside');
  mkdirSync(temp);
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'keep.txt'), 'kept');
  chmodSync(outside, 0o555);
  write(f.dir, 'tests/new.test.mjs', `${HEAD}test('#9 locks what it made', () => {
  fs.mkdirSync('made/deep', { recursive: true });
  fs.writeFileSync('made/deep/file.txt', 'x');
  fs.symlinkSync(${JSON.stringify(outside)}, 'made/link');
  for (const d of ['made/deep', 'made']) fs.chmodSync(d, 0o555);
});\n`);
  try {
    const r = check(f, commitAll(f.dir, 'a test that locks a folder'), { ...ENV, TMPDIR: temp });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(verdicts(r.json), [['tests/new.test.mjs', 'clean']]);
    assert.deepEqual(readdirSync(temp), [], 'the copy is gone');
    assert.equal(statSync(outside).mode & 0o777, 0o555, 'the linked folder is still read-only');
    assert.equal(readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'kept');
  } finally {
    execFileSync('chmod', ['-R', 'u+w', f.root]);   // so this file's own cleanup works when the check did not
  }
});

test('#2434 K7 a file that runs, skips a row and leaks nothing passes: a skip does not hide the rows that ran', () => {
  const f = repo();
  write(f.dir, 'tests/new.test.mjs', `${HEAD}test('#9 runs', () => {});\ntest('#9 skips', { skip: 'UNAVAILABLE: no tool' }, () => {});\n`);
  const r = check(f, commitAll(f.dir, 'a test with a skip'));
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(verdicts(r.json), [['tests/new.test.mjs', 'clean']]);
  assert.equal(r.json.files[0].skipped, 1, 'the skip is reported');
});

test('#2434 K8 FAILS CLOSED: a changed test file with no detector in the tree is "could not run" (4)', () => {
  const f = repo();
  rmSync(path.join(f.dir, 'scripts', 'tmp-leak-check-1672.mjs'));
  write(f.dir, 'tests/new.test.mjs', CLEAN);
  const r = check(f, commitAll(f.dir, 'no detector'));
  assert.equal(r.code, 4, r.out);
  assert.equal(r.json.ok, false);
});

test('#2434 K9 executor-backed files get the REPO\'s own executor venv when the executor variable is unset', () => {
  const f = repo();
  const py = path.join(f.dir, 'graph-executor', '.venv', 'bin', 'python');
  write(f.dir, 'graph-executor/.venv/bin/python', '#!/bin/sh\n');
  write(f.dir, '.gitignore', 'graph-executor/.venv/\n');
  write(f.dir, 'tests/new.test.mjs', `${HEAD}import assert from 'node:assert/strict';\ntest('#9 sees the venv', () => assert.equal(process.env[${JSON.stringify(EXEC_VAR)}], ${JSON.stringify(py)}));\n`);
  const r = check(f, commitAll(f.dir, 'an executor-backed test'));
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(verdicts(r.json), [['tests/new.test.mjs', 'clean']]);
});

test('#2434 K10 the whole PUSHED RANGE counts: a leak added two commits back, under a docs-only tip, is refused', () => {
  const f = repo();
  write(f.dir, 'tests/new.test.mjs', LEAKY);
  commitAll(f.dir, 'the leak');
  write(f.dir, 'notes.txt', 'two\n');
  const r = check(f, commitAll(f.dir, 'a docs-only tip'));
  assert.equal(r.code, 2, r.out);
  assert.deepEqual(verdicts(r.json), [['tests/new.test.mjs', 'leak']]);
});

test('#2435 K11 an executor-backed file with NO executor is refused, with the remedy, and the receipt says NOT SET', () => {
  const f = repo();
  write(f.dir, 'tests/exec.test.mjs', CLEAN + '// touched\n');
  const r = check(f, commitAll(f.dir, 'touch an executor-backed test'));
  assert.equal(r.code, 2, r.out);
  assert.deepEqual(verdicts(r.json), [['tests/exec.test.mjs', 'no executor']]);
  assert.match(r.json.why, new RegExp(`point ${EXEC_VAR}`), 'the message carries the remedy');
  assert.equal(r.json.executor, null);
  const human = spawnSync(process.execPath, [CHECK, 'HEAD', '--upstream', f.base, '--repo', f.dir], { env: ENV, encoding: 'utf8' });
  assert.match(human.stdout, /executor: NOT SET/);
  const gone = check(f, 'HEAD', { ...ENV, [EXEC_VAR]: path.join(f.root, 'no-such-python') });
  assert.equal(gone.code, 2, 'a variable naming a missing file is not an executor');
  assert.equal(gone.json.executor, null);
});

test('#2435 K12 the same file WITH an executor is measured, and the receipt names it', () => {
  const f = repo();
  const py = path.join(f.root, 'fake-python');
  writeFileSync(py, '#!/bin/sh\n');
  write(f.dir, 'tests/exec.test.mjs', CLEAN + '// touched\n');
  const r = check(f, commitAll(f.dir, 'touch an executor-backed test'), { ...ENV, [EXEC_VAR]: py });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(verdicts(r.json), [['tests/exec.test.mjs', 'clean']]);
  assert.equal(r.json.executor, py);
});

test('#2435 K13 CONTROL: a non-executor file is unaffected by a missing executor, and the receipt still names it', () => {
  const f = repo();
  write(f.dir, 'tests/new.test.mjs', FIXED);
  const r = check(f, commitAll(f.dir, 'a plain test'));
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(verdicts(r.json), [['tests/new.test.mjs', 'clean']]);
  assert.ok('executor' in r.json, 'named either way');
});

test('#2435 K14 a push that adds its OWN changed test file to the leak baseline is refused, naming the entry', () => {
  const f = repo();
  write(f.dir, 'tests/new.test.mjs', LEAKY);
  write(f.dir, 'scripts/tmp-leak-baseline.json', JSON.stringify(['tests/new.test.mjs']));
  const r = check(f, commitAll(f.dir, 'a leak that exempts itself'));
  assert.equal(r.code, 2, r.out);
  assert.deepEqual(verdicts(r.json), [['tests/new.test.mjs', 'self-exempted']]);
  assert.match(r.json.why, /tests\/new\.test\.mjs/);
  assert.match(r.json.why, /baseline/);
});

test('#2435 K15 CONTROL: a baseline entry for a file the push does NOT touch is not this check\'s refusal', () => {
  const f = repo();
  write(f.dir, 'scripts/tmp-leak-baseline.json', JSON.stringify(['tests/old-leak.test.mjs']));
  write(f.dir, 'tests/new.test.mjs', FIXED);
  const r = check(f, commitAll(f.dir, 'an entry for an untouched file, plus an unrelated clean test'));
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(verdicts(r.json), [['tests/new.test.mjs', 'clean']]);
});

test('#2436 K16 with no env var, the local git config key names the executor: the file is measured and the receipt names it', () => {
  const f = repo();
  const py = path.join(f.root, 'config-python');
  writeFileSync(py, '#!/bin/sh\n');
  git(f.dir, 'config', 'manyhands.graphExecutorPython', py);
  write(f.dir, 'tests/exec.test.mjs', CLEAN + '// touched\n');
  const r = check(f, commitAll(f.dir, 'touch an executor-backed test'));
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(verdicts(r.json), [['tests/exec.test.mjs', 'clean']]);
  assert.equal(r.json.executor, py);
});

test('#2436 K17 a config key naming a missing file is not an executor, and the refusal names both remedies', () => {
  const f = repo();
  git(f.dir, 'config', 'manyhands.graphExecutorPython', path.join(f.root, 'no-such-python'));
  write(f.dir, 'tests/exec.test.mjs', CLEAN + '// touched\n');
  const r = check(f, commitAll(f.dir, 'touch an executor-backed test'));
  assert.equal(r.code, 2, r.out);
  assert.deepEqual(verdicts(r.json), [['tests/exec.test.mjs', 'no executor']]);
  assert.match(r.json.why, new RegExp(EXEC_VAR));
  assert.match(r.json.why, /git config manyhands\.graphExecutorPython/);
});

test('#2436 K18 CONTROL: the env var, when set, wins over the config key', () => {
  const f = repo();
  const fromEnv = path.join(f.root, 'env-python'), fromKey = path.join(f.root, 'key-python');
  writeFileSync(fromEnv, '#!/bin/sh\n'); writeFileSync(fromKey, '#!/bin/sh\n');
  git(f.dir, 'config', 'manyhands.graphExecutorPython', fromKey);
  write(f.dir, 'tests/exec.test.mjs', CLEAN + '// touched\n');
  const r = check(f, commitAll(f.dir, 'touch an executor-backed test'), { ...ENV, [EXEC_VAR]: fromEnv });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.json.executor, fromEnv);
});

// push-main runs the check after #2401's census and before it pushes. A bare remote and a clone with main checked out.
function pushFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'leak-2434-push-'));
  roots.push(root);
  const remote = path.join(root, 'remote.git'), local = path.join(root, 'local');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'clone', '-q', remote, local);
  git(local, 'checkout', '-q', '-b', 'main');
  seed(local);
  const base = commitAll(local, 'base');
  git(local, 'push', '-q', 'origin', 'main');
  return { root, remote, local, base };
}
function push(f, target, json = true) {
  const r = spawnSync(process.execPath, [PUSH, target, '--repo', f.local, ...(json ? ['--json'] : [])], { env: ENV, encoding: 'utf8' });
  let parsed = null; try { parsed = JSON.parse(r.stdout); } catch { /* asserted by the caller */ }
  return { code: r.status, out: r.stdout + r.stderr, json: parsed };
}

test('#2434 P1 push-main refuses a push that adds a leaking test: nothing reaches the remote, local main stays', () => {
  const f = pushFixture();
  git(f.local, 'checkout', '-q', '-b', 'feat');
  write(f.local, 'tests/new.test.mjs', LEAKY);
  const bad = commitAll(f.local, 'leaks');
  git(f.local, 'checkout', '-q', 'main');
  const r = push(f, bad);
  assert.equal(r.code, 2, r.out);
  assert.match(r.json.why, /tests\/new\.test\.mjs/);
  assert.match(r.json.why, /leaky-/);
  assert.equal(git(f.remote, 'rev-parse', 'refs/heads/main'), f.base);
  assert.equal(git(f.local, 'rev-parse', 'refs/heads/main'), f.base);
  assert.equal(git(f.local, 'for-each-ref', 'refs/heads/push-main/'), '');
});

test('#2434 P2 CONTROL: a clean push goes through, and the receipt carries a leaks line', () => {
  const f = pushFixture();
  write(f.local, 'tests/new.test.mjs', FIXED);
  const good = commitAll(f.local, 'a test that cleans up');
  const r = push(f, good);
  assert.equal(r.code, 0, r.out);
  assert.equal(git(f.remote, 'rev-parse', 'refs/heads/main'), good);
  assert.equal(r.json.leaks.ok, true);
  write(f.local, 'notes.txt', 'three\n');
  const human = push(f, commitAll(f.local, 'docs'), false);
  assert.equal(human.code, 0, human.out);
  assert.match(human.out, /\n\s*leaks: no test file added or modified/);
});
