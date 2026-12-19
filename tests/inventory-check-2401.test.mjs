/**
 * #2401 — before a push, run the repo's CENSUS rows against the commit being pushed.
 *
 * A census row checks the whole tree (every literal error code is registered, every executor-backed test is in the
 * manifest), not one file's behaviour. A feature can break one by NOT touching a registry, so nothing it changed points
 * at the row, and a run of the feature's own tests stays green. 12-17 (#2387) and 12-19 (#2362) each went red in CI
 * that way, on a row that runs in well under a second locally.
 *
 * These rows pin: only the LISTED rows run; they run against the TARGET's tree, not the checkout; a listed row that
 * fails, is skipped, or does not run at all refuses; a list that cannot be read never passes; and push-main runs the
 * check before it pushes, so a red census moves nothing.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHECK = path.join(HERE, '..', 'scripts', 'inventory-check.mjs');
const PUSH = path.join(HERE, '..', 'scripts', 'push-main.mjs');
const roots = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const ENV = { ...process.env, GIT_AUTHOR_NAME: 'ada', GIT_AUTHOR_EMAIL: 'ada@example.test', GIT_COMMITTER_NAME: 'ada',
  GIT_COMMITTER_EMAIL: 'ada@example.test', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim();

// A census in miniature: R1 says every code in codes.txt is registered in registry.txt. R2 is a behaviour row that is
// NOT on the list (it fails when break-r2 exists). R3 is listed, and skips when skip-r3 exists.
const CENSUS = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const lines = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8').split('\\n').filter(Boolean);
const probe = (what) => { if (process.env.CENSUS_PROBE) fs.appendFileSync(process.env.CENSUS_PROBE, what + '\\n'); };
test('#9 R1 every code used is registered', () => {
  probe('R1 ran');
  const reg = new Set(lines('registry.txt'));
  const missing = lines('codes.txt').filter((c) => !reg.has(c));
  assert.deepEqual(missing, [], 'register these: ' + missing.join(' '));
});
test('#9 R2 a behaviour row that is not on the list', () => {
  probe('R2 ran');
  if (fs.existsSync(path.join(ROOT, 'break-r2'))) assert.fail('R2 broke');
});
test('#9 R3 a listed row that can skip', { skip: fs.existsSync(path.join(ROOT, 'skip-r3')) ? 'UNAVAILABLE: no tool' : false, todo: fs.existsSync(path.join(ROOT, 'todo-r3')) }, () => {});
`;
const LIST = { rows: [{ file: 'tests/census.test.mjs', rows: ['#9 R1', '#9 R3'] }] };

function write(dir, file, text) {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
}
function commitAll(dir, msg) {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', msg);
  return git(dir, 'rev-parse', 'HEAD');
}
function seed(dir) {
  write(dir, 'tests/census.test.mjs', CENSUS);
  write(dir, 'scripts/inventory-tests.json', JSON.stringify(LIST, null, 2) + '\n');
  write(dir, 'codes.txt', 'A\nB\n');
  write(dir, 'registry.txt', 'A\nB\n');
}
function repo() {
  const root = mkdtempSync(path.join(tmpdir(), 'inventory-2401-'));
  roots.push(root);
  const dir = path.join(root, 'r');
  git(root, 'init', '-q', '-b', 'main', dir);
  seed(dir);
  const good = commitAll(dir, 'base: a clean census');
  return { root, dir, good };
}
function check(dir, args = [], env = ENV) {
  const r = spawnSync(process.execPath, [CHECK, ...args, '--repo', dir, '--json'], { env, encoding: 'utf8' });
  let json = null; try { json = JSON.parse(r.stdout); } catch { /* asserted by the caller */ }
  return { code: r.status, out: r.stdout + r.stderr, json };
}
const rowsOf = (json) => json.files.flatMap((f) => f.rows.map((r) => [f.file, r.row, r.status]));

test('#2401 I1 CONTROL: a clean census passes, every listed row reads ok, and each file reports its own run time', () => {
  const f = repo();
  const r = check(f.dir);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.json.ok, true);
  assert.deepEqual(rowsOf(r.json), [['tests/census.test.mjs', '#9 R1', 'ok'], ['tests/census.test.mjs', '#9 R3', 'ok']]);
  assert.equal(typeof r.json.files[0].ms, 'number', 'the run time is printed per listed file');
  const human = spawnSync(process.execPath, [CHECK, '--repo', f.dir], { env: ENV, encoding: 'utf8' });
  assert.equal(human.status, 0, human.stdout + human.stderr);
  assert.match(human.stdout, /\d+(\.\d+)?\s?s\b.*tests\/census\.test\.mjs/, 'the human output carries each file\'s time');
});

test('#2401 I2 a code used but not registered is refused, naming the row, its file and the assertion\'s own words', () => {
  const f = repo();
  write(f.dir, 'codes.txt', 'A\nB\nNEW_CODE\n');
  commitAll(f.dir, 'a feature that forgot the registry');
  const r = check(f.dir);
  assert.equal(r.code, 2, r.out);
  assert.equal(r.json.ok, false);
  assert.deepEqual(rowsOf(r.json)[0], ['tests/census.test.mjs', '#9 R1', 'fail']);
  assert.match(r.json.why, /tests\/census\.test\.mjs/);
  assert.match(r.json.why, /#9 R1/);
  assert.match(r.json.why, /register these: NEW_CODE/, 'the failing row\'s message is printed, so the fix is readable');
});

test('#2401 I3 it judges the TARGET\'s tree, not the checkout: a bad commit elsewhere refuses, a dirty checkout does not', () => {
  const f = repo();
  git(f.dir, 'checkout', '-q', '-b', 'bad');
  write(f.dir, 'codes.txt', 'A\nB\nNEW_CODE\n');
  const bad = commitAll(f.dir, 'bad');
  git(f.dir, 'checkout', '-q', 'main');
  assert.equal(check(f.dir, [bad]).code, 2, 'the bad commit is refused while main is checked out');
  write(f.dir, 'codes.txt', 'A\nB\nUNCOMMITTED\n');   // a red working tree, never committed
  const r = check(f.dir, ['main']);
  assert.equal(r.code, 0, `uncommitted edits are not what gets pushed: ${r.out}`);
  assert.equal(r.json.target, f.good);
});

test('#2401 I4 a listed row that no longer exists (renamed) refuses as "did not run", never as a pass', () => {
  const f = repo();
  write(f.dir, 'tests/census.test.mjs', CENSUS.replace('#9 R1 every code', '#9 R1x every code'));
  commitAll(f.dir, 'rename the census row');
  const r = check(f.dir);
  assert.equal(r.code, 2, r.out);
  assert.deepEqual(rowsOf(r.json)[0], ['tests/census.test.mjs', '#9 R1', 'did not run']);
  assert.match(r.json.why, /#9 R1.*did not run/);
});

test('#2401 I5 a listed row that SKIPS, or is marked TODO, is not a pass', () => {
  for (const [marker, want] of [['skip-r3', 'skipped'], ['todo-r3', 'todo']]) {
    const f = repo();
    write(f.dir, marker, '');
    commitAll(f.dir, `R3 is ${want} now`);
    const r = check(f.dir);
    assert.equal(r.code, 2, `${marker}: ${r.out}`);
    assert.deepEqual(rowsOf(r.json)[1], ['tests/census.test.mjs', '#9 R3', want]);
  }
});

test('#2401 I6 only the LISTED rows run: an unlisted row failing in the same file does not refuse', () => {
  const f = repo();
  write(f.dir, 'break-r2', '');
  commitAll(f.dir, 'R2 breaks');
  const probe = path.join(f.root, 'probe.txt');
  const r = check(f.dir, [], { ...ENV, CENSUS_PROBE: probe });
  assert.equal(r.code, 0, r.out);
  assert.equal(rowsOf(r.json).length, 2, 'R2 is not reported');
  assert.equal(existsSync(probe) ? readFileSync(probe, 'utf8') : '', 'R1 ran\n', 'the listed row ran and the unlisted one did not');
});

test('#2401 I7 FAILS CLOSED: a missing, unparseable or empty list, or a listed file that is gone, never passes', () => {
  const cases = [
    ['missing list', (d) => rmSync(path.join(d, 'scripts', 'inventory-tests.json')), 4],
    ['unparseable list', (d) => write(d, 'scripts/inventory-tests.json', '{ rows: '), 4],
    ['empty list', (d) => write(d, 'scripts/inventory-tests.json', '{"rows": []}\n'), 4],
    ['listed file gone', (d) => rmSync(path.join(d, 'tests', 'census.test.mjs')), 2],
  ];
  for (const [name, mutate, want] of cases) {
    const f = repo();
    mutate(f.dir);
    commitAll(f.dir, name);
    const r = check(f.dir);
    assert.equal(r.code, want, `${name}: ${r.out}`);
    assert.equal(r.json?.ok, false, `${name} is never ok`);
  }
});

test('#2401 I8 a census file that fails to LOAD refuses every listed row, and the reason is the load error, not a summary line', () => {
  const f = repo();
  write(f.dir, 'tests/census.test.mjs', CENSUS.replace("import fs from 'node:fs';", "import fs from 'node:fs';\nimport { gone } from './no-such-module.mjs';"));
  commitAll(f.dir, 'the census imports a module that is not there');
  const r = check(f.dir);
  assert.equal(r.code, 2, r.out);
  assert.deepEqual(rowsOf(r.json).map((x) => x[2]), ['did not run', 'did not run']);
  assert.match(r.json.why, /no-such-module/, 'the load error names what is missing');
  assert.doesNotMatch(r.json.why, /# duration_ms/, 'not the TAP summary');
});

// push-main runs the check before it pushes. Fixture: a bare remote and a clone with main checked out.
function pushFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'inventory-2401-push-'));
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
const remoteMain = (f) => git(f.remote, 'rev-parse', 'refs/heads/main');
function push(f, target, json = true) {
  const r = spawnSync(process.execPath, [PUSH, target, '--repo', f.local, ...(json ? ['--json'] : [])], { env: ENV, encoding: 'utf8' });
  let parsed = null; try { parsed = JSON.parse(r.stdout); } catch { /* asserted by the caller */ }
  return { code: r.status, out: r.stdout + r.stderr, json: parsed };
}

test('#2401 M1 push-main refuses a commit whose census is red, before pushing: the remote and local main do not move', () => {
  const f = pushFixture();
  git(f.local, 'checkout', '-q', '-b', 'feat');
  write(f.local, 'codes.txt', 'A\nB\nNEW_CODE\n');
  const bad = commitAll(f.local, 'forgot the registry');
  git(f.local, 'checkout', '-q', 'main');   // the shared checkout stays on main at base
  const r = push(f, bad);
  assert.equal(r.code, 2, r.out);
  assert.match(r.json.why, /#9 R1/);
  assert.match(r.json.why, /register these: NEW_CODE/);
  assert.equal(r.json.pushed, false);
  assert.equal(remoteMain(f), f.base, 'nothing reached the remote');
  assert.equal(git(f.local, 'rev-parse', 'refs/heads/main'), f.base, 'local main did not move');
  assert.equal(git(f.local, 'for-each-ref', 'refs/heads/push-main/'), '', 'no temporary branch was made');
});

test('#2401 M2 CONTROL: a clean census goes through, and the receipt carries the per-file run time', () => {
  const f = pushFixture();
  write(f.local, 'codes.txt', 'A\nB\nC\n');
  write(f.local, 'registry.txt', 'A\nB\nC\n');
  const good = commitAll(f.local, 'a feature that registered its code');
  const r = push(f, good);
  assert.equal(r.code, 0, r.out);
  assert.equal(remoteMain(f), good);
  assert.equal(r.json.inventory.ok, true);
  assert.equal(typeof r.json.inventory.files[0].ms, 'number');
  write(f.local, 'd.txt', 'd\n');
  const next = commitAll(f.local, 'another');
  const human = push(f, next, false);
  assert.equal(human.code, 0, human.out);
  assert.match(human.out, /\n\s*inventory: 2 rows .*passed/, 'the human receipt says the census ran and passed');
});
