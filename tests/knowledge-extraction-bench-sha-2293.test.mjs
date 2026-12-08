/**
 * #2293 — a bench result names the code it measured. Tonight a full bench (0.886) ran on code older than a fix it was
 * read as measuring, and nothing in the file said so; a paired bench needed hand forensics to say which tree was which.
 *
 *   V1  a clean checkout: sha is its HEAD, dirty is false
 *   V2  a tracked file changed (unstaged, then staged): dirty is true, sha still HEAD
 *   V3  an UNTRACKED non-code file only (bench output): dirty stays false; output beside the code is not a change to it
 *   V5  an UNTRACKED code file (.mjs .js .cjs .py): dirty is true; a new module the code imports changes what runs
 *   V4  not a git checkout: sha and dirty are null, with why, never a guessed value
 *   E1  the script end to end (--dry-run, a stand-in board): --out carries sha and dirty for THIS tree, and the summary
 *       line prints both
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { codeVersion } from '../core/knowledge-extraction-bench.mjs';
import { HAVE_PY, PY } from './helpers/graph-executor-proc.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } });
  assert.equal(r.status, 0, `PRECONDITION: git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
function withRepo(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kxb-sha-'));
  try {
    git(dir, 'init', '-q'); fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n'); git(dir, 'add', 'a.txt'); git(dir, 'commit', '-q', '-m', 'c');
    return fn(dir, git(dir, 'rev-parse', 'HEAD'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('#2293 V1 a clean checkout: sha is HEAD, dirty is false', () => withRepo((dir, head) => {
  assert.match(head, /^[0-9a-f]{40}$/);
  assert.deepEqual({ sha: codeVersion(dir).sha, dirty: codeVersion(dir).dirty }, { sha: head, dirty: false });
}));

test('#2293 V2 a changed tracked file is dirty, unstaged or staged', () => withRepo((dir, head) => {
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  assert.deepEqual({ sha: codeVersion(dir).sha, dirty: codeVersion(dir).dirty }, { sha: head, dirty: true }, 'unstaged');
  git(dir, 'add', 'a.txt');
  assert.equal(codeVersion(dir).dirty, true, 'staged');
}));

test('#2293 V3 an untracked file alone does not make the tree dirty', () => withRepo((dir) => {
  fs.writeFileSync(path.join(dir, 'bench-out.json'), '{}\n');
  assert.equal(codeVersion(dir).dirty, false);
}));

test('#2293 V5 an untracked CODE file makes the tree dirty: a new module the code imports changes what runs', () => withRepo((dir) => {
  for (const rel of ['core/new-module.mjs', 'scripts/x.js', 'graph-executor/y.py', 'z.cjs']) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), '');
    assert.equal(codeVersion(dir).dirty, true, `untracked ${rel}`);
    fs.rmSync(path.join(dir, rel));
  }
  assert.equal(codeVersion(dir).dirty, false, 'PRECONDITION: clean again once removed');
}));

test('#2293 V4 not a checkout: null sha and dirty, with a reason', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kxb-nogit-'));
  try {
    const v = codeVersion(dir, { env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(dir) } });
    assert.equal(v.sha, null); assert.equal(v.dirty, null); assert.ok(typeof v.why === 'string' && v.why.length > 0, JSON.stringify(v));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2293 E1 the script stamps --out and its summary line with this tree\'s sha and dirty', { skip: SKIP, timeout: 120_000 }, async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/api/predicates') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify([{ name: 'scrum:relatedTo' }])); return; }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kxb-e1-'));
  const out = path.join(dir, 'out.json');
  try {
    // the rule, read independently: a tracked change, or an untracked (not ignored) code file
    const untrackedCode = git(ROOT, 'ls-files', '--others', '--exclude-standard').split('\n').filter((p) => /\.(mjs|js|cjs|py)$/.test(p));
    const expected = { sha: git(ROOT, 'rev-parse', 'HEAD'), dirty: git(ROOT, 'status', '--porcelain', '--untracked-files=no') !== '' || untrackedCode.length > 0 };
    const r = await new Promise((res) => execFile(process.execPath, [path.join(ROOT, 'scripts', 'extract-bench.mjs'), '--dry-run', '--only', 'http://127.0.0.1:1/nothing-here', '--out', out],
      { env: { ...process.env, SCRUM_BOARD_URL: `http://127.0.0.1:${srv.address().port}`, GRAPH_EXECUTOR_PYTHON: PY, SCRUM_SEAT_TOKEN_FILE: '' }, timeout: 100_000 },
      (err, stdout, stderr) => res({ code: err ? err.code : 0, stdout, stderr })));
    assert.equal(r.code, 0, `the dry run exits 0: ${r.stderr.slice(-600)}`);
    const j = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.deepEqual({ sha: j.sha, dirty: j.dirty }, expected, '--out names the tree the bench ran from');
    const summary = r.stdout.trim().split('\n').at(-1);
    assert.ok(summary.includes(expected.sha.slice(0, 8)), `the summary line names the sha: ${summary}`);
    assert.ok(summary.includes(expected.dirty ? 'dirty' : 'clean'), `and whether the tree was dirty: ${summary}`);
  } finally { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
