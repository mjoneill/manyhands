/**
 * #2332 — `shipped <sha>`: one call answers "is this commit on main, and is it live?"
 *
 * Every hand check this replaces had a step that could be skipped or run against a stale ref: `origin/main` is a
 * LOCAL ref until fetched, and a rebased commit ships under another sha. So each row below builds a real git
 * fixture (a bare remote, a pushing clone, and the clone under test) plus a real HTTP version stub, and runs the
 * CLI as a user would. The rows that matter most are the UNKNOWN ones: a fetch that fails or a version server that
 * is down must say "unknown", never "no", because "no" for something unmeasured is the original failure.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'shipped.mjs');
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

// A bare remote, a "pusher" clone that lands work on main, and the "local" clone under test, which is
// deliberately left UNFETCHED after the pusher lands, so a tool that skips the fetch answers wrong.
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'shipped-2332-'));
  roots.push(root);
  const remote = path.join(root, 'remote.git'), pusher = path.join(root, 'pusher'), local = path.join(root, 'local');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'clone', '-q', remote, pusher);
  git(pusher, 'checkout', '-q', '-b', 'main');
  const base = commit(pusher, 'a.txt', 'one\n', 'base');
  git(pusher, 'push', '-q', 'origin', 'main');
  git(root, 'clone', '-q', remote, local);
  return { root, remote, pusher, local, base };
}

function versionServer(body) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      if (req.url !== '/api/version') { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body));
    });
    srv.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${srv.address().port}/api/version`, close: () => srv.close() }));
  });
}

// ASYNC on purpose: the version stub lives in this process, so a spawnSync would block the loop that answers it.
function cli(args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { env: ENV });
    let stdout = '', stderr = '';
    p.stdout.on('data', (d) => { stdout += d; }); p.stderr.on('data', (d) => { stderr += d; });
    p.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
async function run(repo, sha, versionUrl) {
  const r = await cli([sha, '--repo', repo, '--version-url', versionUrl, '--json']);
  let json = null; try { json = JSON.parse(r.stdout); } catch { /* asserted below */ }
  return { ...r, json };
}

test('#2332 a commit on main and live → onMain yes, inLive yes, exit 0, even though the local clone never fetched it', async () => {
  const f = fixture();
  const sha = commit(f.pusher, 'b.txt', 'two\n', 'feature');
  git(f.pusher, 'push', '-q', 'origin', 'main');
  // The commit object reaches `local` only through the tool's own fetch.
  const v = await versionServer({ sha });
  try {
    const r = await run(f.local, sha, v.url);
    assert.equal(r.json?.onMain, 'yes', r.stdout + r.stderr);
    assert.equal(r.json.inLive, 'yes');
    assert.equal(r.json.live, sha);
    assert.ok(r.json.fetchedAt, 'says when it fetched');
    assert.equal(r.code, 0);
  } finally { v.close(); }
});

test('#2332 on main, not yet deployed → inLive no, exit 1', async () => {
  const f = fixture();
  const sha = commit(f.pusher, 'b.txt', 'two\n', 'feature');
  git(f.pusher, 'push', '-q', 'origin', 'main');
  const v = await versionServer({ sha: f.base });
  try {
    const r = await run(f.local, sha, v.url);
    assert.equal(r.json?.onMain, 'yes', r.stdout + r.stderr);
    assert.equal(r.json.inLive, 'no');
    assert.equal(r.code, 1);
  } finally { v.close(); }
});

test('#2332 a commit that shipped under another sha after a rebase → as:<sha>, matched by patch content', async () => {
  const f = fixture();
  // The author's branch commit, never pushed to main as-is.
  git(f.local, 'checkout', '-q', '-b', 'topic');
  const mine = commit(f.local, 'c.txt', 'mine\n', 'my change');
  // Meanwhile main moves, and the same patch lands on top of it under a new sha.
  commit(f.pusher, 'b.txt', 'other\n', 'someone else');
  writeFileSync(path.join(f.pusher, 'c.txt'), 'mine\n');
  git(f.pusher, 'add', 'c.txt'); git(f.pusher, 'commit', '-q', '-m', 'my change (rebased)');
  const landed = git(f.pusher, 'rev-parse', 'HEAD');
  git(f.pusher, 'push', '-q', 'origin', 'main');
  const v = await versionServer({ sha: landed });
  try {
    const r = await run(f.local, mine, v.url);
    assert.equal(r.json?.onMain, `as:${landed}`, r.stdout + r.stderr);
    assert.equal(r.json.inLive, `as:${landed}`);
    assert.equal(r.code, 0, 'shipped under another sha IS shipped');
  } finally { v.close(); }
});

test('#2332 an unpushed commit → onMain no, exit 2 (and a different patch on main is not mistaken for it)', async () => {
  const f = fixture();
  git(f.local, 'checkout', '-q', '-b', 'topic');
  const mine = commit(f.local, 'c.txt', 'mine\n', 'my change');
  commit(f.pusher, 'c.txt', 'theirs\n', 'a different change to the same file');
  git(f.pusher, 'push', '-q', 'origin', 'main');
  const v = await versionServer({ sha: f.base });
  try {
    const r = await run(f.local, mine, v.url);
    assert.equal(r.json?.onMain, 'no', r.stdout + r.stderr);
    assert.equal(r.code, 2);
    // A "no" says what it ruled out: a change that landed MODIFIED (a conflict fix, a squash) has another patch-id
    // and reads as no, so the reader must see that only an ancestor and an identical patch were checked.
    const human = await cli([mine, '--repo', f.local, '--version-url', v.url]);
    assert.match(human.stdout, /NOT on main \(no ancestor, no identical patch\)/);
  } finally { v.close(); }
});

test('#2332 the fetch fails → onMain unknown (never "no"), exit 3, even when the stale local ref would have said no', async () => {
  const f = fixture();
  const sha = commit(f.pusher, 'b.txt', 'two\n', 'feature');
  git(f.pusher, 'push', '-q', 'origin', 'main');
  git(f.local, 'fetch', '-q');                       // local now HAS the object …
  git(f.local, 'update-ref', 'refs/remotes/origin/main', f.base); // … but a stale ref that says "not on main"
  git(f.local, 'remote', 'set-url', 'origin', path.join(f.root, 'gone.git'));
  const v = await versionServer({ sha });
  try {
    const r = await run(f.local, sha, v.url);
    assert.equal(r.json?.onMain, 'unknown', r.stdout + r.stderr);
    assert.match(r.json.why ?? '', /fetch/i, 'names what it could not measure');
    assert.equal(r.code, 3);
  } finally { v.close(); }
});

test('#2332 the version server is down → live and inLive unknown, exit 3', async () => {
  const f = fixture();
  const sha = commit(f.pusher, 'b.txt', 'two\n', 'feature');
  git(f.pusher, 'push', '-q', 'origin', 'main');
  const v = await versionServer({ sha });
  const url = v.url; v.close();
  await new Promise((r) => setTimeout(r, 50));
  const r = await run(f.local, sha, url);
  assert.equal(r.json?.onMain, 'yes', r.stdout + r.stderr);
  assert.equal(r.json.live, 'unknown');
  assert.equal(r.json.inLive, 'unknown');
  assert.equal(r.code, 3);
});

test('#2332 without --json it prints one human line that names both answers', async () => {
  const f = fixture();
  const sha = commit(f.pusher, 'b.txt', 'two\n', 'feature');
  git(f.pusher, 'push', '-q', 'origin', 'main');
  const v = await versionServer({ sha: f.base });
  try {
    const r = await cli([sha, '--repo', f.local, '--version-url', v.url]);
    const lines = r.stdout.trim().split('\n');
    assert.equal(lines.length, 1, r.stdout);
    assert.match(lines[0], /on main/i);
    assert.match(lines[0], /not live/i);
    assert.equal(r.code, 1);
  } finally { v.close(); }
});
