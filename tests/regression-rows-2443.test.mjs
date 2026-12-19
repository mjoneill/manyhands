/**
 * #2443 done-when 2 — a proven regression row KEEPS running after Done. CI runs every test file, but a row that is
 * renamed, deleted or skipped just stops running and CI stays green. So proven rows are listed in
 * scripts/regression-rows.json, push-main runs them at the target, and a row REMOVED from the list refuses the push
 * unless a commit in the range says `regression-retired: #<card> <reason>` for that row's card (PO ruling on #2443).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRegressionRows, retiredWithoutTrace } from '../scripts/regression-rows.mjs';

const PUSH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'push-main.mjs');
const roots = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const ENV = { ...process.env, GIT_AUTHOR_NAME: 'ada', GIT_AUTHOR_EMAIL: 'ada@example.test', GIT_COMMITTER_NAME: 'ada',
  GIT_COMMITTER_EMAIL: 'ada@example.test', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim();
const write = (dir, f, t) => { mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); writeFileSync(path.join(dir, f), t); };
const commit = (dir, msg) => { git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', msg); return git(dir, 'rev-parse', 'HEAD'); };

const ROW = '#7 R1 the fixed bug stays fixed';
const TESTS = (broken = false) => `import { test } from 'node:test';
import assert from 'node:assert/strict';
test(${JSON.stringify(ROW)}, () => { assert.equal(${broken ? 1 : 0}, 0, 'the bug came back'); });
test('#7 R2 another row', () => {});
`;
const LIST = (rows = [{ file: 'tests/fix.test.mjs', rows: [ROW], cards: { [ROW]: 7 } }]) => `${JSON.stringify({ rows }, null, 2)}\n`;
// Every fixture also needs a census list, because push-main runs the census first.
const CENSUS = `${JSON.stringify({ rows: [{ file: 'tests/fix.test.mjs', rows: ['#7 R2'] }] })}\n`;

function seed(dir) {
  write(dir, 'tests/fix.test.mjs', TESTS());
  write(dir, 'scripts/regression-rows.json', LIST());
  write(dir, 'scripts/inventory-tests.json', CENSUS);
}
function repo() {
  const root = mkdtempSync(path.join(tmpdir(), 'regression-rows-2443-')); roots.push(root);
  const dir = path.join(root, 'r');
  git(root, 'init', '-q', '-b', 'main', dir);
  seed(dir);
  return { dir, base: commit(dir, 'base: one proven row') };
}

test('#2443 L1 CONTROL: a listed regression row that passes at the target passes', () => {
  const f = repo();
  const r = runRegressionRows({ repo: f.dir, target: f.base });
  assert.equal(r.ok, true, r.why);
  assert.deepEqual(r.files.flatMap((x) => x.rows.map((y) => y.status)), ['ok']);
});

test('#2443 L2 a listed regression row that FAILS at the target refuses, naming the row', () => {
  const f = repo();
  write(f.dir, 'tests/fix.test.mjs', TESTS(true));
  const bad = commit(f.dir, 'the bug comes back');
  const r = runRegressionRows({ repo: f.dir, target: bad });
  assert.equal(r.ok, false);
  assert.equal(r.code, 2);
  assert.match(r.why, /#7 R1/);
});

test('#2443 L3 a listed row that was RENAMED (so it no longer runs) refuses as did-not-run, never as a pass', () => {
  const f = repo();
  write(f.dir, 'tests/fix.test.mjs', TESTS().replace(ROW, '#7 R1 renamed'));
  const renamed = commit(f.dir, 'a rename');
  const r = runRegressionRows({ repo: f.dir, target: renamed });
  assert.equal(r.ok, false);
  assert.match(r.why, /did not run/);
});

test('#2443 L4 a tree with no regression list (none proven yet) passes; deleting the list is caught by L5, not here', () => {
  const f = repo();
  rmSync(path.join(f.dir, 'scripts/regression-rows.json'));
  const gone = commit(f.dir, 'no list');
  assert.equal(runRegressionRows({ repo: f.dir, target: gone }).ok, true);
});

test('#2443 L5 a row REMOVED from the list refuses unless a commit in the range retires it for its card', () => {
  const f = repo();
  write(f.dir, 'scripts/regression-rows.json', LIST([]));
  const quiet = commit(f.dir, 'tidy the list');
  const r = retiredWithoutTrace({ repo: f.dir, upstream: f.base, target: quiet });
  assert.equal(r.ok, false);
  assert.match(r.why, /#7 R1/);
  assert.match(r.why, /regression-retired: #7/, 'the refusal names the line that would explain it');

  git(f.dir, 'reset', '-q', '--hard', f.base);
  rmSync(path.join(f.dir, 'scripts/regression-rows.json'));
  const deleted = commit(f.dir, 'delete the whole list');
  assert.equal(retiredWithoutTrace({ repo: f.dir, upstream: f.base, target: deleted }).ok, false, 'deleting the file removes every row');

  git(f.dir, 'reset', '-q', '--hard', f.base);
  write(f.dir, 'scripts/regression-rows.json', LIST([]));
  const wrongCard = commit(f.dir, 'retire it\n\nregression-retired: #8 the wrong card');
  assert.equal(retiredWithoutTrace({ repo: f.dir, upstream: f.base, target: wrongCard }).ok, false, 'a trace for another card does not count');

  git(f.dir, 'reset', '-q', '--hard', f.base);
  write(f.dir, 'scripts/regression-rows.json', LIST([]));
  const traced = commit(f.dir, 'retire it\n\nregression-retired: #7 the code it guarded was deleted in this commit');
  const ok = retiredWithoutTrace({ repo: f.dir, upstream: f.base, target: traced });
  assert.equal(ok.ok, true, ok.why);
  assert.deepEqual(ok.retired.map((x) => x.card), [7]);
});

test('#2443 L6 push-main runs the regression rows: a returned bug refuses before pushing, and a clean one goes through', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'regression-rows-2443-push-')); roots.push(root);
  const remote = path.join(root, 'remote.git'), local = path.join(root, 'local');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'clone', '-q', remote, local);
  git(local, 'checkout', '-q', '-b', 'main');
  seed(local);
  const base = commit(local, 'base');
  git(local, 'push', '-q', 'origin', 'main');
  const push = (t) => { const r = spawnSync(process.execPath, [PUSH, t, '--repo', local, '--json'], { env: ENV, encoding: 'utf8' }); return { code: r.status, out: r.stdout + r.stderr, json: (() => { try { return JSON.parse(r.stdout); } catch { return null; } })() }; };

  write(local, 'tests/fix.test.mjs', TESTS(true));
  const bad = commit(local, 'the bug comes back');
  const refused = push(bad);
  assert.equal(refused.code, 2, refused.out);
  assert.match(refused.json.why, /regression/i);
  assert.match(refused.json.why, /#7 R1/);
  assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), base, 'nothing reached the remote');

  git(local, 'reset', '-q', '--hard', base);
  write(local, 'b.txt', 'b\n');
  const good = commit(local, 'an unrelated change');
  const went = push(good);
  assert.equal(went.code, 0, went.out);
  assert.equal(went.json.regression.ok, true);
});
