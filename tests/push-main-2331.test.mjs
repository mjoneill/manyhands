/**
 * #2331 — `push-main <target>`: one command does the manyhands push, and refuses the two ways a hand push went wrong
 * on 2026-12-10.
 *
 * What it does NOT do is repeat the pre-push gate (names, attribution, credentials): the gate is the authority and
 * runs on every push. These rows cover only what the gate cannot see:
 *   - a PARTIAL range: pushing the first commit of a series while the rest sits unpushed on a branch (the real miss:
 *     a red test reached main for ~30 s without its fix);
 *   - a refspec the gate cannot scan: the push goes through a NAMED temporary branch, which the hook receives as
 *     refs/heads/push-main/<short>, never as HEAD or a bare sha;
 *   - local main moving before the remote accepted: on a refused push, local main must be exactly where it was.
 * Every row builds a real git fixture: a bare remote, a "pusher" clone that lands other work, and the clone under test.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { humanLine, lockfileChanged } from '../scripts/push-main.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'push-main.mjs');
const roots = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const ENV = { ...process.env, GIT_AUTHOR_NAME: 'ada', GIT_AUTHOR_EMAIL: 'ada@example.test', GIT_COMMITTER_NAME: 'ada',
  GIT_COMMITTER_EMAIL: 'ada@example.test', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim();

function commit(cwd, file, text, msg) {
  writeFileSync(path.join(cwd, file), text);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', msg);
  return git(cwd, 'rev-parse', 'HEAD');
}

// The clone under test has main checked out (it is the "shared checkout") and a feature branch `feat` with a
// two-commit series on it: `first` (a test) then `second` (its fix).
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'push-main-2331-'));
  roots.push(root);
  const remote = path.join(root, 'remote.git'), pusher = path.join(root, 'pusher'), local = path.join(root, 'local');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'clone', '-q', remote, pusher);
  git(pusher, 'checkout', '-q', '-b', 'main');
  // #2401: push-main runs the census rows in scripts/inventory-tests.json before pushing, so the base carries one that passes.
  mkdirSync(path.join(pusher, 'scripts'), { recursive: true });
  mkdirSync(path.join(pusher, 'tests'), { recursive: true });
  writeFileSync(path.join(pusher, 'tests', 'census.test.mjs'), "import { test } from 'node:test';\ntest('C1 the census', () => {});\n");
  writeFileSync(path.join(pusher, 'scripts', 'inventory-tests.json'), JSON.stringify({ rows: [{ file: 'tests/census.test.mjs', rows: ['C1'] }] }));
  git(pusher, 'add', 'scripts', 'tests');
  const base = commit(pusher, 'a.txt', 'one\n', 'base');
  git(pusher, 'push', '-q', 'origin', 'main');
  git(root, 'clone', '-q', remote, local);
  git(local, 'checkout', '-q', '-b', 'feat');
  const first = commit(local, 'b.txt', 'test\n', 'first: the failing test');
  const second = commit(local, 'c.txt', 'fix\n', 'second: the fix');
  git(local, 'checkout', '-q', 'main');
  return { root, remote, pusher, local, base, first, second };
}

const remoteMain = (f) => git(f.remote, 'rev-parse', 'refs/heads/main');
const localMain = (f) => git(f.local, 'rev-parse', 'refs/heads/main');
const tempBranches = (f) => git(f.local, 'for-each-ref', '--format=%(refname)', 'refs/heads/push-main/');

function run(f, args) {
  const r = spawnSync(process.execPath, [CLI, ...args, '--repo', f.local, '--json'], { env: ENV, encoding: 'utf8' });
  let json = null; try { json = JSON.parse(r.stdout); } catch { /* asserted by the caller */ }
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

test('#2331 P1 pushing a series tip lands the whole range, fast-forwards local main, and reads it back', () => {
  const f = fixture();
  const r = run(f, [f.second]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(remoteMain(f), f.second);
  assert.equal(localMain(f), f.second, 'the shared checkout\'s main is fast-forwarded after the push');
  assert.equal(r.json.count, 2);
  assert.equal(r.json.onMain, 'yes', 'read back against the fetched remote');
  assert.equal(tempBranches(f), '', 'the temporary branch is deleted');
});

test('#2331 P2 pushing the FIRST commit of a series while the rest sits on a branch is refused, and nothing moves', () => {
  const f = fixture();
  const before = { remote: remoteMain(f), local: localMain(f) };
  const r = run(f, [f.first]);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.match(r.json.why, /feat/, 'names the branch that continues past the target');
  assert.match(r.json.why, /1 more commit/, 'says how much of the series would be left behind');
  assert.equal(remoteMain(f), before.remote);
  assert.equal(localMain(f), before.local);
  assert.equal(tempBranches(f), '');
});

test('#2331 P2b --partial pushes exactly the named commit when that is what you mean', () => {
  const f = fixture();
  const r = run(f, [f.first, '--partial']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(remoteMain(f), f.first);
  assert.equal(r.json.count, 1);
});

test('#2331 P3 a target that is not on top of the REMOTE main is refused, even when the local ref is stale', () => {
  const f = fixture();
  git(f.pusher, 'pull', '-q', 'origin', 'main');
  const moved = commit(f.pusher, 'd.txt', 'other\n', 'someone else landed first');
  git(f.pusher, 'push', '-q', 'origin', 'main');
  const r = run(f, [f.second]);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.match(r.json.why, /rebase/);
  assert.equal(remoteMain(f), moved, 'the remote is untouched: no force, ever');
});

test('#2331 P4 when the pre-push gate refuses, local main does not move, the gate\'s words are shown, and the gate saw a NAMED branch', () => {
  const f = fixture();
  const seen = path.join(f.root, 'hook-stdin.txt');
  const hook = path.join(f.local, '.git', 'hooks', 'pre-push');
  writeFileSync(hook, `#!/bin/sh\ncat > "${seen}"\necho "GATE SAYS: attribution finding in 1 commit" >&2\nexit 1\n`);
  chmodSync(hook, 0o755);
  const before = { remote: remoteMain(f), local: localMain(f) };
  const r = run(f, [f.second]);
  assert.equal(r.code, 3, r.stdout + r.stderr);
  assert.match(r.json.why, /GATE SAYS: attribution finding/);
  assert.equal(remoteMain(f), before.remote);
  assert.equal(localMain(f), before.local, 'local main stays where it was when the push is refused');
  assert.equal(tempBranches(f), '', 'the temporary branch is deleted even on refusal');
  const line = readFileSync(seen, 'utf8').trim().split(/\s+/);
  assert.match(line[0], /^refs\/heads\/push-main\//, `the gate must receive a named branch ref, got ${line[0]}`);
  assert.equal(line[2], 'refs/heads/main');
});

test('#2331 P5 a target already on the remote main pushes nothing and says so', () => {
  const f = fixture();
  const r = run(f, [f.base]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.count, 0);
  assert.equal(r.json.pushed, false);
  assert.ok(!existsSync(path.join(f.local, '.git', 'refs', 'heads', 'push-main')) || tempBranches(f) === '');
});

test('#2331 P7 local main holding an unpushed commit is never moved past it, with or without a worktree on main', () => {
  for (const withWorktree of [false, true]) {
    const f = fixture();
    const own = commit(f.local, 'z.txt', 'mine\n', 'local-only work on main');
    if (!withWorktree) git(f.local, 'checkout', '-q', 'feat');   // now no worktree has main checked out
    const r = run(f, [f.second]);
    assert.equal(r.code, 0, `withWorktree=${withWorktree}: ${r.stdout}${r.stderr}`);
    assert.equal(remoteMain(f), f.second, 'the push itself still lands');
    assert.equal(localMain(f), own, `withWorktree=${withWorktree}: local main keeps its unpushed commit`);
    assert.match(r.json.why, /local main has 1 commit not in what was pushed/);
  }
});

test('#2331 P8 on SUCCESS the receipt carries the pre-push gate\'s own last words, so a witness reads its verdict directly', () => {
  const f = fixture();
  const hook = path.join(f.local, '.git', 'hooks', 'pre-push');
  writeFileSync(hook, '#!/bin/sh\ncat >/dev/null\necho "  ✔ history gate: 1 ref(s) scanned, nothing new to refuse" >&2\nexit 0\n');
  chmodSync(hook, 0o755);
  const r = run(f, [f.second]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.json.gate, /✔ history gate: 1 ref\(s\) scanned, nothing new to refuse/);
  const g = fixture();
  const hook2 = path.join(g.local, '.git', 'hooks', 'pre-push');
  writeFileSync(hook2, '#!/bin/sh\ncat >/dev/null\necho "  ✔ history gate: 1 ref(s) scanned, nothing new to refuse" >&2\nexit 0\n');
  chmodSync(hook2, 0o755);
  const human = spawnSync(process.execPath, [CLI, g.second, '--repo', g.local], { env: ENV, encoding: 'utf8' });
  assert.equal(human.status, 0, human.stdout + human.stderr);
  assert.match(human.stdout, /\n\s*gate: .*history gate: 1 ref\(s\) scanned/, 'the human receipt shows the gate line on its own line');
});

test('#2331 P6 without --json it prints one human receipt naming the range and the new main', () => {
  const f = fixture();
  const r = spawnSync(process.execPath, [CLI, f.second, '--repo', f.local], { env: ENV, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`pushed 2 commits?.*${f.second.slice(0, 8)}`));
  assert.match(r.stdout, /on main/);
});

test('#2543 a push that changes package-lock.json names the command that makes its package copy; one that doesn\'t, doesn\'t', () => {
  const f = fixture();
  const quiet = spawnSync(process.execPath, [CLI, f.second, '--repo', f.local], { env: ENV, encoding: 'utf8' });
  assert.equal(quiet.status, 0, quiet.stdout + quiet.stderr);
  assert.doesNotMatch(quiet.stdout, /deps-link/, 'CONTROL: no lockfile in the range, no line');
  git(f.local, 'checkout', '-q', 'feat');
  const lock = commit(f.local, 'package-lock.json', '{"lockfileVersion":3,"packages":{}}\n', 'deps: a lockfile change');
  git(f.local, 'checkout', '-q', 'main');
  const r = run(f, [lock]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.lockfileChanged, true);
  assert.match(humanLine(r.json), /package-lock\.json changed: make its package copy now: node scripts\/deps-link\.mjs --make \(#2543\)/);
  assert.equal(quiet.stdout.includes('package-lock'), false);
});

test('#2543 review: "the lockfile changed" is true only when git says it differs; a compare git could not make is null, and the receipt says so', () => {
  const f = fixture();
  assert.equal(lockfileChanged(f.local, f.base, f.second), false);
  assert.equal(lockfileChanged(f.local, f.base, 'deadbeef'.repeat(5)), null, 'an unknown commit: could not compare, not "changed"');
  const line = humanLine({ code: 0, pushed: true, count: 1, range: [f.second], target: f.second, newMain: f.second, onMain: 'yes', gate: 'g', lockfileChanged: null });
  assert.match(line, /package-lock\.json: could not tell whether this push changed it/);
  assert.doesNotMatch(line, /make its package copy now/);
});
