/**
 * #2439 — the tree the census (#2401) and the push leak check (#2434) run tests in must carry git HISTORY.
 *
 * `extractTree` built it with `git archive | tar`, so the tree had no .git: a test that runs `git merge-base` or
 * clones from its own repo (deploy-bootstrap-2246) failed every row there, and the leak check read "nothing ran".
 * The tree is now a `--shared` clone checked out detached at the sha: real history, through alternates, so an
 * UNPUSHED commit (no ref anywhere) still resolves, and removing the tree never touches the source repo's objects.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { extractTree } from '../scripts/inventory-check.mjs';

const ROOT = mkdtempSync(path.join(tmpdir(), 'extract-2439-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const git = (cwd, ...a) => spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });

/** A repo with two commits on main, plus a third that NO ref points at (as an unpushed commit under review is). */
function fixture() {
  const repo = mkdtempSync(path.join(ROOT, 'repo-'));
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, 'a.txt'), '1\n'); git(repo, 'add', 'a.txt'); git(repo, 'commit', '-qm', 'one');
  const one = git(repo, 'rev-parse', 'HEAD').stdout.trim();
  writeFileSync(path.join(repo, 'a.txt'), '2\n'); git(repo, 'commit', '-qam', 'two');
  const two = git(repo, 'rev-parse', 'HEAD').stdout.trim();
  const tree = git(repo, 'write-tree').stdout.trim();
  const loose = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit-tree', tree, '-p', two, '-m', 'unreferenced'], { encoding: 'utf8' }).stdout.trim();
  return { repo, one, two, loose };
}

test('#2439 E1 the extracted tree has HISTORY: HEAD is the sha, and merge-base reaches its parent', () => {
  const f = fixture();
  const x = extractTree(f.repo, f.two);
  try {
    assert.ok(x.ok, x.why);
    assert.equal(readFileSync(path.join(x.tree, 'a.txt'), 'utf8'), '2\n', 'the files are the sha\'s');
    assert.equal(git(x.tree, 'rev-parse', 'HEAD').stdout.trim(), f.two, 'git works inside the tree, at the sha');
    assert.equal(git(x.tree, 'merge-base', f.one, 'HEAD').stdout.trim(), f.one, 'and reaches older history');
  } finally { rmSync(x.tree, { recursive: true, force: true }); }
});

test('#2439 E2 an UNREFERENCED commit (no branch or tag names it) still extracts, as an unpushed commit under review must', () => {
  const f = fixture();
  const x = extractTree(f.repo, f.loose);
  try {
    assert.ok(x.ok, x.why);
    assert.equal(git(x.tree, 'rev-parse', 'HEAD').stdout.trim(), f.loose);
  } finally { rmSync(x.tree, { recursive: true, force: true }); }
});

test('#2439 E3 removing the tree leaves the SOURCE repo whole (a shared clone holds only alternates)', () => {
  const f = fixture();
  const x = extractTree(f.repo, f.two);
  assert.ok(x.ok, x.why);
  rmSync(x.tree, { recursive: true, force: true });
  assert.ok(!existsSync(x.tree));
  const fsck = git(f.repo, 'fsck', '--no-dangling');
  assert.equal(fsck.status, 0, fsck.stderr);
  assert.equal(git(f.repo, 'cat-file', '-t', f.loose).stdout.trim(), 'commit', 'even the unreferenced commit survives');
});

test('#2439 E4 CONTROL: a sha that is not in the repo is refused, not extracted as an empty tree', () => {
  const f = fixture();
  const x = extractTree(f.repo, 'deadbeef'.repeat(5));
  try { assert.equal(x.ok, false); assert.match(x.why, /could not extract/); }
  finally { rmSync(x.tree, { recursive: true, force: true }); }
});
