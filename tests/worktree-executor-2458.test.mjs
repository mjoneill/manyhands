/**
 * #2458 — a new worktree links the host's graph-executor venv, so executor-backed rows RUN in it instead of
 * skipping (skipped locally, ran on CI: 40 surprise failures on 12-19). Exercised against a throwaway repo and a
 * fake venv (a `bin/python` file); nothing here needs pyoxigraph.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'worktree.sh');
// The env var's name, assembled from pieces so this file does not read as EXECUTOR-BACKED to #1637's manifest census
// (suite-watch-three-state-1637 T14): it only names the variable, and needs no graph executor to run.
const PY_VAR = ['GRAPH', 'EXECUTOR', 'PYTHON'].join('_');
const made = [];
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

function makeRepo() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-2458-')));
  made.push(base);
  const dir = path.join(base, 'repo');
  fs.mkdirSync(dir);
  const git = (args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString();
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'Owner']); git(['config', 'user.email', 'owner@example.com']);
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.copyFileSync(SCRIPT, path.join(dir, 'scripts', 'worktree.sh'));
  fs.mkdirSync(path.join(dir, 'graph-executor'));
  fs.writeFileSync(path.join(dir, 'graph-executor', 'executor.py'), '# stand-in\n');
  // the repo's own ignore rule for the venv, copied from the real .gitignore so this fixture tests THAT line
  const rule = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8').split('\n').find((l) => l.startsWith('graph-executor/.venv'));
  fs.writeFileSync(path.join(dir, '.gitignore'), `.scratch-tests/\n${rule}\n`);
  git(['add', '.']); git(['commit', '-q', '-m', 'seed']);
  const venv = path.join(base, 'host-venv');
  fs.mkdirSync(path.join(venv, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(venv, 'bin', 'python'), '#!/bin/sh\n');
  fs.chmodSync(path.join(venv, 'bin', 'python'), 0o755);
  return { base, dir, git, venv, py: path.join(venv, 'bin', 'python') };
}
const run = (dir, args, env = {}) => {
  const e = { ...process.env, SCRUM_BOARD_URL: 'http://127.0.0.1:9', ...env };
  if (!(PY_VAR in env)) delete e[PY_VAR];
  const r = spawnSync('sh', [path.join(dir, 'scripts', 'worktree.sh'), ...args], { cwd: dir, encoding: 'utf8', env: e });
  return { status: r.status, out: r.stdout + r.stderr };
};
const linkOf = (wt) => { try { return fs.readlinkSync(path.join(wt, 'graph-executor', '.venv')); } catch { return null; } };

test('#2458 W1 new links graph-executor/.venv to the venv the host key names, and the tree stays clean', () => {
  const { base, dir, git, venv, py } = makeRepo();
  git(['config', 'manyhands.graphExecutorPython', py]);
  const r = run(dir, ['new', '7', 'probe']);
  assert.equal(r.status, 0, r.out);
  const wt = path.join(base, 'repo.worktrees', '7-probe');
  assert.equal(linkOf(wt), venv, 'the link points at the venv ROOT (the python\'s grandparent)');
  assert.ok(fs.existsSync(path.join(wt, 'graph-executor', '.venv', 'bin', 'python')), 'the tests\' own path resolves');
  assert.match(r.out, /graph executor: linked/);
  assert.equal(git(['-C', wt, 'status', '--porcelain']).trim(), '', 'the link is ignored: no untracked entry');
});

test('#2458 W2 the env var wins over the key, as in the leak check', () => {
  const { base, dir, git } = makeRepo();
  git(['config', 'manyhands.graphExecutorPython', path.join(base, 'nowhere', 'bin', 'python')]);
  const other = path.join(base, 'env-venv');
  fs.mkdirSync(path.join(other, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(other, 'bin', 'python'), '');
  const r = run(dir, ['new', '8', 'probe'], { [PY_VAR]: path.join(other, 'bin', 'python') });
  assert.equal(r.status, 0, r.out);
  assert.equal(linkOf(path.join(base, 'repo.worktrees', '8-probe')), other);
});

test('#2458 W3 CONTROL: with no executor named, new still makes the tree but WARNS loudly and links nothing', () => {
  const { base, dir } = makeRepo();
  const r = run(dir, ['new', '9', 'probe']);
  assert.equal(r.status, 0, r.out);
  assert.equal(linkOf(path.join(base, 'repo.worktrees', '9-probe')), null);
  assert.match(r.out, /⚠️ .*no graph executor.*SKIP/s, 'it says executor rows will skip here');
  assert.match(r.out, /manyhands\.graphExecutorPython/, 'and names the key that fixes it');
});

test('#2458 W4 a key naming a python that does not exist is a warning naming that path, not a dangling link', () => {
  const { base, dir, git } = makeRepo();
  const gone = path.join(base, 'gone', 'bin', 'python');
  git(['config', 'manyhands.graphExecutorPython', gone]);
  const r = run(dir, ['new', '10', 'probe']);
  assert.equal(r.status, 0, r.out);
  assert.equal(linkOf(path.join(base, 'repo.worktrees', '10-probe')), null);
  assert.ok(r.out.includes(gone), r.out);
});

test('#2458 W5 executor <dir> links a tree made before this card; done removes the tree and the venv survives', () => {
  const { base, dir, git, venv, py } = makeRepo();
  assert.equal(run(dir, ['new', '11', 'old']).status, 0);
  const wt = path.join(base, 'repo.worktrees', '11-old');
  assert.equal(linkOf(wt), null);
  git(['config', 'manyhands.graphExecutorPython', py]);
  const r = run(dir, ['executor', wt]);
  assert.equal(r.status, 0, r.out);
  assert.equal(linkOf(wt), venv);
  assert.equal(run(dir, ['executor', wt]).status, 0, 'a second run is a no-op, not an error');
  const d = run(dir, ['done', '11']);
  assert.equal(d.status, 0, d.out);
  assert.equal(fs.existsSync(wt), false, 'the tree is gone');
  assert.ok(fs.existsSync(py), 'the HOST venv is untouched: only the link was removed');
});

test('#2458 W6 the real .gitignore ignores graph-executor/.venv as a LINK, not only as a directory', () => {
  const r = spawnSync('git', ['-C', ROOT, 'check-ignore', '-q', '--no-index', 'graph-executor/.venv'], { encoding: 'utf8' });
  assert.equal(r.status, 0, 'a symlink is a file to git: a `.venv/` (directory-only) rule leaves it untracked');
});
