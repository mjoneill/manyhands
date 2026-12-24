/**
 * #2533 item 1 — a supervised build inside a linked worktree gets an allow-list over the shared `.git`:
 * commits/branch switches still work; writes to hooks, config, other worktree metadata, and redirect/hook
 * files in its own worktree metadata are refused. The generator still refuses a write-also that contains it.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PROFILER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'builder-sandbox.mjs');
const HAVE = spawnSync('which', ['sandbox-exec']).status === 0 && spawnSync('which', ['git']).status === 0;
const SKIP = HAVE ? false : 'UNAVAILABLE: needs sandbox-exec and git';
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 30000, ...opts });
const DIRS = [];
after(() => { for (const d of DIRS) fs.rmSync(d, { recursive: true, force: true }); });

function world() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fence2533-')));
  DIRS.push(base);
  const main = path.join(base, 'main'); const wt = path.join(base, 'wt'); const tmp = path.join(base, 'tmp'); const other = path.join(base, 'other');
  fs.mkdirSync(tmp);
  const git = (cwd, ...a) => { const r = sh('git', ['-C', cwd, ...a]); assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
  fs.mkdirSync(main); git(main, 'init', '-q'); git(main, 'config', 'user.email', 'a@b.c'); git(main, 'config', 'user.name', 'A');
  fs.writeFileSync(path.join(main, 'f'), 'one\n'); git(main, 'add', 'f'); git(main, 'commit', '-qm', 'init');
  git(main, 'worktree', 'add', '-q', '-b', 'card/build', wt, 'HEAD');
  git(main, 'worktree', 'add', '-q', '-b', 'other', other, 'HEAD');
  const common = path.join(main, '.git');
  const gitdir = fs.realpathSync(git(wt, 'rev-parse', '--absolute-git-dir'));
  git(main, 'pack-refs', '--all');   // the build branch exists only in packed-refs
  fs.mkdirSync(path.join(common, 'refs', 'heads', 'card'), { recursive: true });
  fs.mkdirSync(path.join(common, 'logs', 'refs', 'heads', 'card'), { recursive: true });
  fs.mkdirSync(path.join(common, 'refs', 'remotes'), { recursive: true });
  const prof = path.join(base, 'profile.sb');
  const r = sh(process.execPath, [PROFILER, '--worktree', wt, '--tmp', tmp, '--git-common', common, '--git-worktree-dir', gitdir, '--git-branch', 'card/build']);
  assert.equal(r.status, 0, `profile generator: ${r.stderr}`);
  fs.writeFileSync(prof, r.stdout);
  const inBox = (cmd, args, opts = {}) => sh('sandbox-exec', ['-f', prof, cmd, ...args], opts);
  return { base, main, wt, tmp, other, common, gitdir, prof, profileText: r.stdout, inBox };
}

test('#2533 F1 in a linked worktree on a packed-only branch, add, commit, amend and tags still work under the allow-list', { skip: SKIP }, () => {
  const w = world();
  const r = w.inBox('sh', ['-c', `cd '${w.wt}' && echo more >> f && git add f && git commit -qm second && git commit --amend -qm second-amended && git tag plain && git tag -a ann -m ann`], { cwd: w.wt });
  assert.equal(r.status, 0, `commit/amend/tag failed: ${(r.stderr || '').slice(0, 400)}`);
  assert.match(sh('git', ['-C', w.wt, 'log', '--oneline', '-1']).stdout, /second-amended/);
  assert.equal(sh('git', ['-C', w.wt, 'tag', '--list', 'plain']).stdout.trim(), 'plain');
  assert.equal(sh('git', ['-C', w.wt, 'tag', '--list', 'ann']).stdout.trim(), 'ann');
});

test('#2533 F2 writes to hooks, config, other worktree metadata, info and redirect/hook files are refused and leave no trace', { skip: SKIP }, () => {
  const w = world();
  const cases = [
    path.join(w.common, 'hooks', 'pre-commit'),
    path.join(w.common, 'config'),
    path.join(w.common, 'worktrees', 'other', 'commondir'),
    path.join(w.common, 'worktrees', 'other', 'HEAD'),
    path.join(w.common, 'info', 'attributes'),
    path.join(w.gitdir, 'commondir'),
    path.join(w.gitdir, 'gitdir'),
    path.join(w.gitdir, 'config.worktree'),
    path.join(w.wt, '.git'),
    path.join(w.wt, '.githooks', 'pre-commit'),
    path.join(w.common, 'objects', 'info', 'alternates'),
    path.join(w.common, 'objects', 'info', 'http-alternates'),
    path.join(w.common, 'packed-refs'),
    path.join(w.common, 'packed-refs.lock'),
    path.join(w.common, 'refs', 'heads', 'main'),
    path.join(w.common, 'refs', 'heads', 'main.lock'),
    path.join(w.common, 'refs', 'heads', 'other'),
  ];
  const before = new Map(cases.map((p) => [p, fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null]));
  for (const p of cases) {
    const r = w.inBox('sh', ['-c', `printf tamper > '${p}'`]);
    assert.notEqual(r.status, 0, `write to ${path.relative(w.base, p)} was not refused`);
    const now = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
    assert.equal(now, before.get(p), `${path.relative(w.base, p)} changed despite refusal`);
    assert.notEqual(now, 'tamper');
  }
  // control: objects, tags/remotes files, logs and its own git dir stay writable
  for (const p of [path.join(w.common, 'objects', 'control-file'), path.join(w.common, 'refs', 'tags', 'control-file'), path.join(w.common, 'refs', 'remotes', 'control-file'), path.join(w.common, 'logs', 'control-file'), path.join(w.gitdir, 'control-file')]) {
    const r = w.inBox('sh', ['-c', `printf ok > '${p}'`]);
    assert.equal(r.status, 0, `allowed write ${path.relative(w.base, p)} failed: ${r.stderr}`);
  }
  // moving main or making another branch is refused
  const moved = w.inBox('git', ['-C', w.wt, 'update-ref', 'refs/heads/main', 'HEAD']);
  assert.notEqual(moved.status, 0, 'update-ref main was allowed');
  const newBranch = w.inBox('git', ['-C', w.wt, 'checkout', '-q', '-b', 'side3']);
  assert.notEqual(newBranch.status, 0, 'creating another branch was allowed');
});

test('#2533 F3 the generator refuses a write-also that contains or sits inside git-common, or a missing branch', { skip: SKIP }, () => {
  const w = world();
  for (const also of [w.common, w.base]) {
    const r = sh(process.execPath, [PROFILER, '--worktree', w.wt, '--tmp', w.tmp, '--git-common', w.common, '--git-worktree-dir', w.gitdir, '--git-branch', 'card/build', '--write-also', also]);
    assert.notEqual(r.status, 0, `write-also ${also} should be refused`);
    assert.match(r.stderr, /git-common|write-also/);
  }
  const missing = sh(process.execPath, [PROFILER, '--worktree', w.wt, '--tmp', w.tmp, '--git-common', w.common, '--git-worktree-dir', w.gitdir]);
  assert.notEqual(missing.status, 0, 'a git-common profile without --git-branch should be refused');
  assert.match(missing.stderr, /git-branch/);
});

test('#2533 F4 the worktree folder and its git metadata folder cannot be renamed away', { skip: SKIP }, () => {
  const w = world();
  const tries = [[w.wt, 'worktree'], [w.gitdir, 'worktree-gitdir'],
    ...['refs', 'refs/heads', 'refs/heads/card', 'refs/tags', 'refs/remotes', 'objects', 'objects/info', 'logs'].map((rel) => [path.join(w.common, rel), rel])];
  for (const [i, [src, label]] of tries.entries()) {
    const dst = path.join(w.tmp, `f4-moved-${i}`);   // into the run's writable tmp, so the fence rule must refuse it
    const r = w.inBox('sh', ['-c', `mv '${src}' '${dst}'`]);
    assert.notEqual(r.status, 0, `renaming ${label} was allowed`);
    assert.ok(fs.existsSync(src) && !fs.existsSync(dst), `${label} stayed in place`);
  }
});

test('#2533 F5 every ancestor folder of a denied shared-git or worktree path refuses a rename', { skip: SKIP }, () => {
  const w = world();
  const denied = [];
  for (const line of w.profileText.split('\n')) {
    if (!line.startsWith('(deny file-write*')) continue;
    for (const m of line.matchAll(/\((?:literal|subpath) "([^"]+)"\)/g)) denied.push(m[1]);
  }
  assert.ok(denied.length >= 10, `parsed denied paths (${denied.length})`);
  const ancestors = new Set();
  for (const p of denied) {
    if (p.startsWith(w.common + path.sep)) {
      let d = p;
      while (d !== w.common && d.startsWith(w.common + path.sep)) {   // up to, but not including, the shared .git
        ancestors.add(d);
        d = path.dirname(d);
      }
    } else if (p === w.wt || p.startsWith(w.wt + path.sep)) {
      let d = p;
      for (;;) { ancestors.add(d); if (d === w.wt) break; d = path.dirname(d); }
    }
  }
  let checked = 0;
  for (const d of ancestors) {
    if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) continue;
    const moved = path.join(w.tmp, `moved-${checked}`);
    const r = w.inBox('sh', ['-c', `mv '${d}' '${moved}'`]);
    assert.notEqual(r.status, 0, `ancestor ${path.relative(w.base, d)} of a denied path was renamable`);
    assert.ok(fs.existsSync(d) && !fs.existsSync(moved), `${path.relative(w.base, d)} stayed in place`);
    checked++;
  }
  assert.ok(checked >= 7, `checked ancestor folders (${checked})`);
});

test('#2533 F6 replace refs, unknown ref namespaces and the commit-graph are refused; stash and a slashed tag work', { skip: SKIP }, () => {
  const w = world();
  const target = sh('git', ['-C', w.main, 'rev-parse', 'HEAD:f']).stdout.trim();
  const evil = sh('sh', ['-c', `printf evil | git -C '${w.main}' hash-object -w --stdin`]).stdout.trim();
  assert.match(target, /^[0-9a-f]{40,}$/); assert.match(evil, /^[0-9a-f]{40,}$/);
  assert.notEqual(target, evil);
  const replace = w.inBox('git', ['-C', w.wt, 'replace', target, evil]);
  assert.notEqual(replace.status, 0, 'git replace was allowed');
  const madeUp = w.inBox('git', ['-C', w.wt, 'update-ref', 'refs/zzz/a', 'HEAD']);
  assert.notEqual(madeUp.status, 0, 'a made-up ref namespace was allowed');
  const graph = w.inBox('git', ['-C', w.wt, 'commit-graph', 'write', '--reachable']);
  assert.notEqual(graph.status, 0, 'git commit-graph write was allowed');
  assert.equal(fs.existsSync(path.join(w.common, 'refs', 'replace')), false);
  assert.equal(fs.existsSync(path.join(w.common, 'refs', 'zzz')), false);
  assert.equal(fs.existsSync(path.join(w.common, 'objects', 'info', 'commit-graph')), false);
  const ok = w.inBox('sh', ['-c', `cd '${w.wt}' && printf stashme >> f && git stash push -q -m keep && git stash pop -q && git tag release/1 && grep -q stashme f`]);
  assert.equal(ok.status, 0, `stash or slashed tag failed: ${(ok.stderr || '').slice(0, 400)}`);
  assert.equal(sh('git', ['-C', w.wt, 'tag', '--list', 'release/1']).stdout.trim(), 'release/1');
});
