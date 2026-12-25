/**
 * #877 — scripts/worktree.sh: the one way to make, list and retire a build
 * worktree. Exercised against a throwaway repo with no board reachable, so
 * `list` must degrade to "(board unreachable)" rather than fail.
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

function makeRepo() {
  // realpath: git resolves the temp dir's symlink (/var → /private/var on macOS)
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-877-')));
  const dir = path.join(base, 'repo');
  fs.mkdirSync(dir);
  const git = (args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString();
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'Owner']); git(['config', 'user.email', 'owner@example.com']);
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.copyFileSync(SCRIPT, path.join(dir, 'scripts', 'worktree.sh'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.scratch-tests/\n');   // as the real repo ignores it
  git(['add', '.']); git(['commit', '-q', '-m', 'seed']);
  return { base, dir, git };
}
const run = (dir, args) => {
  const r = spawnSync('sh', [path.join(dir, 'scripts', 'worktree.sh'), ...args], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, SCRUM_BOARD_URL: 'http://127.0.0.1:9' },
  });
  return { status: r.status, out: r.stdout + r.stderr };
};

test('#877 home is BESIDE the repo, named for it; new/list/done round-trip; done refuses a dirty tree', () => {
  const { base, dir, git } = makeRepo();
  const home = run(dir, ['home']);
  assert.equal(home.status, 0);
  assert.equal(home.out.trim(), path.join(base, 'repo.worktrees'), 'home = <repo>.worktrees beside the repo');

  const made = run(dir, ['new', '42', 'Probe Thing!']);
  assert.equal(made.status, 0, made.out);
  const wt = path.join(base, 'repo.worktrees', '42-Probe-Thing');
  assert.ok(fs.existsSync(path.join(wt, 'a.txt')), 'the worktree is checked out at <home>/<card>-<slug>');
  assert.match(git(['-C', wt, 'branch', '--show-current']), /^card\/42-Probe-Thing/, 'branch card/<card>-<slug>');
  assert.match(made.out, /board unreachable/, 'no board → says so, does not fail');

  const again = run(dir, ['new', '42', 'Probe Thing!']);
  assert.equal(again.status, 1, 'a second worktree for the same card is refused');

  const list = run(dir, ['list']);
  assert.equal(list.status, 0, list.out);
  assert.match(list.out, /PRIMARY\s+\S+repo\s+\[main\]/, 'the primary is named as the shared checkout');
  assert.match(list.out, /^home\s+\S+42-Probe-Thing\s+\[card\/42-Probe-Thing\]/m, 'the worktree is listed as in the home with its card');
  assert.match(list.out, /#42 \(board unreachable\)/);

  fs.writeFileSync(path.join(wt, 'a.txt'), 'changed');
  const dirty = run(dir, ['done', '42']);
  assert.equal(dirty.status, 1, 'done refuses a dirty worktree');
  assert.match(dirty.out, /uncommitted work/);
  assert.ok(fs.existsSync(wt), 'and leaves it in place');

  execFileSync('git', ['-C', wt, 'checkout', '--', 'a.txt']);
  const done = run(dir, ['done', '42']);
  assert.equal(done.status, 0, done.out);
  assert.ok(!fs.existsSync(wt), 'removed');
  assert.match(git(['worktree', 'list']), /^(?!.*42-Probe-Thing)/m, 'registry pruned');
  assert.match(git(['branch', '--list', 'card/42-*']), /card\/42-Probe-Thing/, 'the branch is kept');
});

test('#877 list flags a worktree OUTSIDE the home and a branch naming no card', () => {
  const { base, dir, git } = makeRepo();
  const stray = path.join(base, 'stray');
  git(['worktree', 'add', '-q', '-b', 'feature/no-card', stray]);
  const list = run(dir, ['list']);
  assert.equal(list.status, 0, list.out);
  assert.match(list.out, /OUTSIDE HOME\s+\S+stray\s+\[feature\/no-card\]/, 'outside the home is flagged');
  assert.match(list.out, /NO CARD/, 'a branch naming no card is flagged');
});

test('#877 new refuses a non-numeric card', () => {
  const { dir } = makeRepo();
  const r = run(dir, ['new', 'abc']);
  assert.equal(r.status, 1);
  assert.match(r.out, /card must be a number/);
});

// The property the owner's concern reduces to, stated as a test rather than a
// list of walkers to remember: nothing under the repo root can be a worktree
// home, so no test discovery or tree walk inside the repo can ever see one.
// Test discovery is a flat glob; the home resolves OUTSIDE the root.
test('#877 the worktree home is outside the repo root, and test discovery is a flat glob — no walker can count a worktree', () => {
  const home = execFileSync('sh', [SCRIPT, 'home'], { cwd: ROOT, encoding: 'utf8' }).trim();
  const rel = path.relative(fs.realpathSync(ROOT), fs.realpathSync(path.dirname(home)));
  assert.ok(rel === '..' || rel.startsWith('..' + path.sep) || rel === '', `home ${home} must sit beside the repo, not inside it (relative: ${rel})`);
  assert.ok(!fs.realpathSync(home + '/..').startsWith(fs.realpathSync(ROOT) + path.sep), 'home is not under the repo root');
  const runner = fs.readFileSync(path.join(ROOT, 'scripts', 'run-tests.sh'), 'utf8');
  assert.match(runner, /set -- tests\/\*\.test\.mjs/, 'discovery is the flat tests/*.test.mjs, not a recursive walk');
});

test('#877 adopt moves an OUTSIDE worktree into the home and re-links node_modules absolute; list flags a broken link first', () => {
  const { base, dir, git } = makeRepo();
  // A fake node_modules on the primary, and a worktree outside the home with a
  // RELATIVE link that is correct at sibling depth and wrong one level deeper.
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'node_modules', '.package-lock.json'), '{}');
  const stray = path.join(base, 'stray-7');
  git(['worktree', 'add', '-q', '-b', 'card/7-stray', stray]);
  fs.symlinkSync('../repo/node_modules', path.join(stray, 'node_modules'));
  assert.ok(fs.existsSync(path.join(stray, 'node_modules', '.package-lock.json')), 'precondition: the relative link works at sibling depth');

  const adopted = run(dir, ['adopt', stray, '7', 'stray']);
  assert.equal(adopted.status, 0, adopted.out);
  const dest = path.join(base, 'repo.worktrees', '7-stray');
  assert.ok(fs.existsSync(path.join(dest, 'a.txt')), 'moved into the home');
  assert.ok(!fs.existsSync(stray), 'and gone from outside');
  assert.equal(fs.readlinkSync(path.join(dest, 'node_modules')), path.join(dir, 'node_modules'), 'node_modules re-linked ABSOLUTE');
  assert.ok(fs.existsSync(path.join(dest, 'node_modules', '.package-lock.json')), 'and it resolves one level deeper');

  // A worktree whose link is broken is flagged by list, with the ERROR-not-fail warning.
  const broken = path.join(base, 'repo.worktrees', '8-broken');
  git(['worktree', 'add', '-q', '-b', 'card/8-broken', broken]);
  fs.symlinkSync('../nowhere/node_modules', path.join(broken, 'node_modules'));
  const list = run(dir, ['list']);
  assert.match(list.out, /8-broken.*node_modules does not resolve/, 'broken link flagged');
  assert.doesNotMatch(list.out, /7-stray.*does not resolve/, 'the adopted one is not flagged');
});

test('#877 done removes a worktree that holds a READ-ONLY directory left by a test fixture', () => {
  const { base, dir } = makeRepo();
  const made = run(dir, ['new', '9', 'locked']);
  assert.equal(made.status, 0, made.out);
  const wt = path.join(base, 'repo.worktrees', '9-locked');
  const locked = path.join(wt, '.scratch-tests', 'serve');
  fs.mkdirSync(locked, { recursive: true });
  fs.writeFileSync(path.join(locked, 'x'), 'x');
  fs.chmodSync(locked, 0o555);            // the deploy-drift fixture's lock
  const done = run(dir, ['done', '9']);
  assert.equal(done.status, 0, done.out);
  assert.ok(!fs.existsSync(wt), 'removed despite the read-only directory');
});

/**
 * #1264 — the flag must measure RESOLUTION, not a path.
 *
 * `[ -e "$wt/node_modules" ]` is a filesystem test at ONE location, printed as
 * a claim about node's module resolution — and node walks UP. So a worktree
 * nested inside the repo resolves the repo's node_modules without owning one,
 * and the report called it unable to run its suite while it ran it fine.
 *
 * Measured 2026-09-07 on the live trees it flagged: `require.resolve('oxigraph')`
 * returned the repo's copy and `node --test` passed 7/7 in the tree the report
 * said would ERROR.
 *
 * ⚠️ The false alarm is the expensive direction: its own words — "suite would
 * ERROR, not fail" — name the failure a reader is right to fear, so believing
 * it means abandoning a control arm that works, and abandoning it looks like
 * diligence.
 */
test('#1264 a worktree that RESOLVES node_modules by walking up is not flagged; a broken link still is', () => {
  const { base, dir, git } = makeRepo();
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'node_modules', '.package-lock.json'), '{}');

  // NESTED inside the repo, no node_modules of its own — the shape the report
  // was wrong about. Node resolves it by walking up to <repo>/node_modules.
  const nested = path.join(dir, '.worktrees', 'nested-11');
  git(['worktree', 'add', '-q', '-b', 'card/11-nested', nested]);
  assert.ok(!fs.existsSync(path.join(nested, 'node_modules')),
    'precondition: it owns no node_modules — the old check tested exactly this and stopped there');

  // ⇒ THE CONTROL FOR THE CONTROL, and my first attempt at it was worthless:
  // `spawnSync(...)` always returns an object, so asserting it is truthy proves
  // nothing — a check that cannot fail, guarding a test about a check that
  // could not pass. This one is structural: the repo's node_modules must be a
  // real ANCESTOR of the nested tree, or the assertion below would hold for the
  // wrong reason and this test would pass on a broken fixture forever.
  const ancestor = path.join(nested, '..', '..', 'node_modules', '.package-lock.json');
  assert.ok(fs.existsSync(ancestor),
    `the walk-up target must be a real ancestor of ${nested} — otherwise "not flagged" means nothing`);

  // OUTSIDE the home with a dangling link — nothing to walk up to. Still flagged.
  const broken = path.join(base, 'repo.worktrees', '12-broken');
  git(['worktree', 'add', '-q', '-b', 'card/12-broken', broken]);
  fs.symlinkSync('../nowhere/node_modules', path.join(broken, 'node_modules'));

  const list = run(dir, ['list']);
  assert.equal(list.status, 0, list.out);
  assert.doesNotMatch(list.out, /nested-11.*does not resolve/,
    'a nested worktree resolves by walking up and must NOT be flagged — this is the #1264 regression');
  assert.match(list.out, /12-broken.*node_modules does not resolve/,
    'and the true positive still fires: a dangling link with no ancestor copy cannot resolve');
});

// #877 (2026-09-13) — `new` cuts from ORIGIN's main. Seats push from worktrees
// and nobody pulls the dev checkout, so its local `main` is stale by every push
// since; a fix worktree cut from it patched the wrong tree. With a remote, the
// worktree starts at origin/main even when local main is behind; with none, it
// falls back to local main and SAYS so.
test('#877 new cuts from origin/main when there is a remote, and names the fallback when there is not', () => {
  const { base, dir, git } = makeRepo();
  // A bare "origin" one commit AHEAD of the dev checkout's main.
  const origin = path.join(base, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  git(['remote', 'add', 'origin', origin]);
  git(['push', '-q', 'origin', 'main']);
  const scratch = path.join(base, 'scratch');
  execFileSync('git', ['clone', '-q', origin, scratch]);
  execFileSync('git', ['-C', scratch, 'config', 'user.name', 'Other']); execFileSync('git', ['-C', scratch, 'config', 'user.email', 'other@example.com']);
  fs.writeFileSync(path.join(scratch, 'b.txt'), 'pushed from elsewhere');
  execFileSync('git', ['-C', scratch, 'add', '.']); execFileSync('git', ['-C', scratch, 'commit', '-q', '-m', 'ahead']); execFileSync('git', ['-C', scratch, 'push', '-q', 'origin', 'main']);
  assert.ok(!fs.existsSync(path.join(dir, 'b.txt')), 'the dev checkout is behind origin — the stale-main shape');

  const made = run(dir, ['new', '7', 'fresh']);
  assert.equal(made.status, 0, made.out);
  const wt = path.join(base, 'repo.worktrees', '7-fresh');
  assert.ok(fs.existsSync(path.join(wt, 'b.txt')), 'the worktree starts at origin/main, not the stale local main');
  assert.match(made.out, /from origin\/main @/);

  // No remote: local main, and the line says so.
  git(['remote', 'remove', 'origin']);
  const local = run(dir, ['new', '8', 'offline']);
  assert.equal(local.status, 0, local.out);
  assert.match(local.out, /LOCAL main/, 'the fallback is named, not silent');
});

// #2424 — `list` asked the board about each worktree with its own GET
// /api/cards/:id (~0.28 s each on prod), so a deploy's inventory grew by a
// quarter-second per tree: 542 trees held a deploy for minutes. The list
// endpoint returns 500 projected cards per page in milliseconds, so `list`
// pages through it once and looks every tree up in that. The fake board below
// pages exactly as core/cards-query.mjs does (ascending shortId, `before` is
// exclusive, ceiling 500), and counts which endpoint each request hit.
async function fakeBoard(n) {
  const http = await import('node:http');
  const cards = Array.from({ length: n }, (_, i) => ({
    id: `id-${i + 1}`, shortId: i + 1, title: `Card number ${i + 1}`,
    column: i % 2 ? 'done' : 'in-progress', claimedBy: i % 2 ? null : 'someone',
  }));
  const hits = { list: 0, single: 0 };
  // #2426 — a test can pin columns per shortId instead of the odd/even default.
  const setColumns = (m) => { for (const [k, v] of Object.entries(m)) { const c = cards[Number(k) - 1]; if (c) c.column = v; } };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api/cards') {
      hits.list++;
      const limit = Math.min(Number(u.searchParams.get('limit')) || 50, 500);
      const before = u.searchParams.get('before');
      const end = before ? cards.findIndex((c) => String(c.shortId) === before) : cards.length;
      const page = cards.slice(Math.max(0, end - limit), end);
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ cards: page, cardsTotal: cards.length }));
    }
    if (/^\/api\/cards\/\d+$/.test(u.pathname)) { hits.single++; res.statusCode = 404; return res.end('{}'); }
    res.statusCode = 404; res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, hits, setColumns, close: () => server.close() };
}

test('#2424 list looks up every tree in one paged read of the board, never one request per tree', async () => {
  const { base, dir, git } = makeRepo();
  const board = await fakeBoard(1200);   // 3 pages at the 500 ceiling
  try {
    // Cards on the first, middle and last page, plus one the board doesn't have.
    for (const c of [3, 700, 1199, 5000]) git(['worktree', 'add', '-q', '-b', `card/${c}-t`, path.join(base, 'repo.worktrees', `${c}-t`)]);
    // The dirty count now comes from a parallel pass, so pin it: one modified
    // file + one untracked file = 2, and a node_modules entry is not counted.
    const t3 = path.join(base, 'repo.worktrees', '3-t');
    fs.writeFileSync(path.join(t3, 'a.txt'), 'changed'); fs.writeFileSync(path.join(t3, 'new.txt'), 'n');
    fs.mkdirSync(path.join(t3, 'node_modules'));  fs.writeFileSync(path.join(t3, 'node_modules', 'x'), 'x');
    git(['worktree', 'add', '-q', '--detach', path.join(base, 'repo.worktrees', 'loose')]);
    const { spawn } = await import('node:child_process');
    const list = (env = {}) => new Promise((resolve) => {
      const p = spawn('sh', [path.join(dir, 'scripts', 'worktree.sh'), 'list'], { cwd: dir, env: { ...process.env, SCRUM_BOARD_URL: board.url, ...env } });
      let s = ''; p.stdout.on('data', (d) => (s += d)); p.stderr.on('data', (d) => (s += d));
      p.on('close', (status) => resolve({ status, s }));
    });
    const out = await list();
    assert.equal(out.status, 0, out.s);
    // The 543-row list fired every deploy and nobody read it. One line on top
    // says the size: 5 worktrees besides the primary, 1 on a done card (#700).
    assert.match(out.s.split('\n')[0], /^🌳 5 worktrees · 1 on done cards · ceiling 60$/, 'under the ceiling: the count, no warning');
    const over = await list({ WORKTREE_CEILING: '4' });
    assert.match(over.s.split('\n')[0], /^🌳 5 worktrees · 1 on done cards · ceiling 4 ⚠️ over by 1$/, 'over the ceiling: says by how much');
    board.hits.list = 0; board.hits.single = 0;
    const again = await list();   // the counters below describe ONE run
    assert.match(out.s, /3-t\s.*dirty:2\s+#3 Card number 3 · in-progress · held by someone/, 'a card on the oldest page, and its dirty count');
    assert.match(out.s, /700-t\s.*dirty:0\s/, 'a clean tree reads dirty:0');
    assert.match(out.s, /loose\s+\[\(detached\)\]/, 'a detached tree is labelled, not shown as []');
    assert.match(out.s, /700-t\s.*#700 Card number 700 · done · UNCLAIMED/, 'a card on a middle page');
    assert.match(out.s, /1199-t\s.*#1199 Card number 1199 · in-progress · held by someone/, 'a card on the newest page');
    assert.match(out.s, /5000-t\s.*#5000 \(no such card\)/, 'a card the board does not have still says so');
    assert.equal(board.hits.single, 0, `no per-tree GET /api/cards/:id (got ${board.hits.single})`);
    assert.equal(again.status, 0, again.s);
    assert.ok(board.hits.list <= 3, `the board is read in pages, not per tree (got ${board.hits.list} list requests)`);
  } finally { board.close(); }
});

// #2425 — `done <card>` removes the FIRST <home>/<card>-* folder it finds, so
// with two trees for one card it can remove the wrong one, and a folder with no
// card prefix can't be named at all (77 of each in the home on 2026-12-19).
// `done --path <dir>` removes exactly the named tree, behind the same refusals.
test('#2425 done --path removes exactly the named tree: a sibling on the same card survives, and an unprefixed tree can be named', () => {
  const { base, dir, git } = makeRepo();
  const home = path.join(base, 'repo.worktrees');
  const a = path.join(home, '31-alpha'), b = path.join(home, '31-beta'), loose = path.join(home, 'bench-x');
  git(['worktree', 'add', '-q', '-b', 'card/31-alpha', a]);
  git(['worktree', 'add', '-q', '-b', 'card/31-beta', b]);
  git(['worktree', 'add', '-q', '--detach', loose]);

  const r = run(dir, ['done', '--path', b]);   // 'beta' sorts AFTER 'alpha': `done 31` would take alpha
  assert.equal(r.status, 0, r.out);
  assert.ok(!fs.existsSync(b), 'the named tree is gone');
  assert.ok(fs.existsSync(a), 'its sibling on the same card is untouched');
  assert.doesNotMatch(git(['worktree', 'list', '--porcelain']), /31-beta/, 'and unregistered');
  assert.match(git(['branch', '--list', 'card/31-beta']), /card\/31-beta/, 'the branch is kept');
  assert.match(r.out, /removed .*31-beta.*branch kept: card\/31-beta/, 'it names the branch it kept');

  const r2 = run(dir, ['done', '--path', loose]);
  assert.equal(r2.status, 0, r2.out);
  assert.ok(!fs.existsSync(loose), 'a tree with no card prefix (and no branch) can be removed by path');
});

test('#2425 done --path refuses a dirty tree, a directory that is not a registered worktree, and the primary', () => {
  const { base, dir, git } = makeRepo();
  const dirty = path.join(base, 'repo.worktrees', '32-dirty');
  git(['worktree', 'add', '-q', '-b', 'card/32-dirty', dirty]);
  fs.writeFileSync(path.join(dirty, 'a.txt'), 'changed');
  const r = run(dir, ['done', '--path', dirty]);
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /uncommitted work — not removing/);
  assert.ok(fs.existsSync(path.join(dirty, 'a.txt')), 'the dirty tree is untouched');

  const stray = path.join(base, 'not-a-worktree'); fs.mkdirSync(stray); fs.writeFileSync(path.join(stray, 'keep'), 'k');
  const r2 = run(dir, ['done', '--path', stray]);
  assert.notEqual(r2.status, 0, r2.out);
  assert.match(r2.out, /not a registered worktree/);
  assert.ok(fs.existsSync(path.join(stray, 'keep')), 'an unregistered directory is never touched');

  const r3 = run(dir, ['done', '--path', dir]);
  assert.notEqual(r3.status, 0, r3.out);
  assert.match(r3.out, /primary/);
  assert.ok(fs.existsSync(path.join(dir, 'a.txt')), 'the primary checkout is never removed');
});

test('#2425 done --path removes a tree holding a READ-ONLY directory, and one whose node_modules is a real directory', () => {
  const { base, dir, git } = makeRepo();
  const wt = path.join(base, 'repo.worktrees', 'review-33');
  git(['worktree', 'add', '-q', '--detach', wt]);
  const locked = path.join(wt, '.scratch-tests', 'serve');
  fs.mkdirSync(locked, { recursive: true }); fs.writeFileSync(path.join(locked, 'x'), 'x'); fs.chmodSync(locked, 0o555);
  // A tree that ran its own `npm ci` holds a real node_modules DIRECTORY, not
  // the link `new` makes. `rm -f` on a directory fails, and under `set -e`
  // that stopped `done` before it removed anything.
  fs.mkdirSync(path.join(wt, 'node_modules', 'pkg'), { recursive: true }); fs.writeFileSync(path.join(wt, 'node_modules', 'pkg', 'i.js'), '');
  const r = run(dir, ['done', '--path', wt]);
  assert.equal(r.status, 0, r.out);
  assert.ok(!fs.existsSync(wt), 'removed despite the read-only directory and the real node_modules');
});

// #2426 — worktrees outlived their cards: 545 registered on 2026-12-19, 170 on
// done cards. `sweep` removes a tree only when its card is DONE (read from the
// board by the card in its BRANCH), it is CLEAN, and it is LANDED (`git cherry
// origin/main HEAD` prints no `+`, so a rebased landing counts). Everything else
// is listed, never touched. `--dry-run` touches nothing. A locked worktree is an
// owner's explicit keep. The first refusal stops the run.
async function sweepFixture() {
  const { base, dir, git } = makeRepo();
  const origin = path.join(base, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  git(['remote', 'add', 'origin', origin]); git(['push', '-q', 'origin', 'main']);
  const home = path.join(base, 'repo.worktrees');
  const add = (name, branch) => { const p = path.join(home, name); git(['worktree', 'add', '-q', '-b', branch, p]); return p; };
  const commit = (p, f, msg) => { fs.writeFileSync(path.join(p, f), msg); execFileSync('git', ['-C', p, 'add', f]); execFileSync('git', ['-C', p, '-c', 'user.name=O', '-c', 'user.email=o@example.com', 'commit', '-q', '-m', msg]); };
  const t = {
    landed: add('1-landed', 'card/1-landed'),          // done, clean, pushed as-is      → swept
    rebased: add('2-rebased', 'card/2-rebased'),       // done, clean, landed REBASED    → swept
    unlanded: add('3-unlanded', 'card/3-unlanded'),    // done, clean, commit NOT on main → kept
    dirty: add('4-dirty', 'card/4-dirty'),             // done, landed, uncommitted file → kept
    open: add('5-open', 'card/5-open'),                // card NOT done, landed          → kept
    locked: add('6-locked', 'card/6-locked'),          // done, clean, landed, LOCKED    → kept
    nocard: path.join(home, 'bench-x'),                // detached, no card              → kept
  };
  git(['worktree', 'add', '-q', '--detach', t.nocard]);
  commit(t.landed, 'l.txt', 'landed'); execFileSync('git', ['-C', t.landed, 'push', '-q', 'origin', 'HEAD:main']);
  commit(t.rebased, 'r.txt', 'rebased');
  // The same patch lands on main as a DIFFERENT commit (what a rebase-on-push does).
  const other = path.join(base, 'other'); execFileSync('git', ['clone', '-q', origin, other]);
  fs.writeFileSync(path.join(other, 'r.txt'), 'rebased'); execFileSync('git', ['-C', other, 'add', 'r.txt']);
  execFileSync('git', ['-C', other, '-c', 'user.name=P', '-c', 'user.email=p@example.com', 'commit', '-q', '-m', 'rebased (landed elsewhere)']);
  execFileSync('git', ['-C', other, 'push', '-q', 'origin', 'HEAD:main']);
  commit(t.unlanded, 'u.txt', 'not on main');
  fs.writeFileSync(path.join(t.dirty, 'scratch.txt'), 'uncommitted');
  git(['worktree', 'lock', '--reason', 'kept by its owner', t.locked]);
  git(['fetch', '-q', 'origin']);
  const board = await fakeBoard(10);   // odd shortIds are 'done', even are 'in-progress'
  // Make 1,2,3,4,6 done and 5 open: the fake alternates, so set columns directly.
  return { base, dir, git, t, board };
}
async function sweepRun(dir, args, env = {}) {
  const { spawn } = await import('node:child_process');
  return new Promise((resolve) => {
    const p = spawn('sh', [path.join(dir, 'scripts', 'worktree.sh'), ...args], { cwd: dir, env: { ...process.env, ...env } });
    let s = ''; p.stdout.on('data', (d) => (s += d)); p.stderr.on('data', (d) => (s += d));
    p.on('close', (status) => resolve({ status, out: s }));
  });
}

test('#2426 sweep --dry-run names exactly the done + clean + landed trees (a rebased landing counts) and touches nothing', async () => {
  const f = await sweepFixture();
  try {
    f.board.setColumns({ 1: 'done', 2: 'done', 3: 'done', 4: 'done', 5: 'planned', 6: 'done' });
    const r = await sweepRun(f.dir, ['sweep', '--dry-run'], { SCRUM_BOARD_URL: f.board.url });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /would remove .*1-landed/, 'pushed as-is');
    assert.match(r.out, /would remove .*2-rebased/, 'landed as a different commit: git cherry sees the patch');
    for (const k of ['3-unlanded', '4-dirty', '5-open', '6-locked', 'bench-x']) assert.doesNotMatch(r.out, new RegExp(`would remove .*${k}`), `${k} is not removable`);
    assert.match(r.out, /3-unlanded.*not landed/); assert.match(r.out, /4-dirty.*uncommitted/); assert.match(r.out, /5-open.*card #5 is planned/);
    assert.match(r.out, /6-locked.*locked/); assert.match(r.out, /bench-x.*no card/);
    assert.match(r.out, /🧹 dry run: would remove 2 of 7/);
    for (const p of Object.values(f.t)) assert.ok(fs.existsSync(p), `${p} untouched by a dry run`);
  } finally { f.board.close(); }
});

test('#2426 sweep removes only those trees, keeps their branches, and refuses to sweep at all when the board cannot be read', async () => {
  const f = await sweepFixture();
  try {
    const dead = await sweepRun(f.dir, ['sweep'], { SCRUM_BOARD_URL: 'http://127.0.0.1:9' });
    assert.notEqual(dead.status, 0, dead.out);
    assert.match(dead.out, /board unreachable.*nothing removed/);
    for (const p of Object.values(f.t)) assert.ok(fs.existsSync(p), 'no board, no removal');

    f.board.setColumns({ 1: 'done', 2: 'done', 3: 'done', 4: 'done', 5: 'planned', 6: 'done' });
    const r = await sweepRun(f.dir, ['sweep'], { SCRUM_BOARD_URL: f.board.url });
    assert.equal(r.status, 0, r.out);
    assert.ok(!fs.existsSync(f.t.landed) && !fs.existsSync(f.t.rebased), 'the two eligible trees are gone');
    for (const k of ['unlanded', 'dirty', 'open', 'locked', 'nocard']) assert.ok(fs.existsSync(f.t[k]), `${k} survives`);
    assert.ok(fs.existsSync(path.join(f.t.dirty, 'scratch.txt')), 'the uncommitted file is still there');
    assert.match(f.git(['branch', '--list', 'card/1-landed', 'card/2-rebased']), /card\/1-landed[\s\S]*card\/2-rebased/, 'branches kept');
    assert.match(r.out, /🧹 removed 2 of 7/);
  } finally { f.board.close(); }
});

test('#2426 sweep stops at the first refusal and says which tree and command, leaving the rest', async () => {
  const f = await sweepFixture();
  try {
    f.board.setColumns({ 1: 'done', 2: 'done', 3: 'done', 4: 'done', 5: 'planned', 6: 'done' });
    // Make every removal fail: the home directory itself cannot be written.
    const home = path.dirname(f.t.landed);
    fs.chmodSync(home, 0o555);
    let r;
    try { r = await sweepRun(f.dir, ['sweep'], { SCRUM_BOARD_URL: f.board.url }); } finally { fs.chmodSync(home, 0o755); }
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /⛔ stopped at .*1-landed/, 'the first eligible tree is where it stopped');
    assert.match(r.out, /done --path .*1-landed/, 'and the refused command is printed');
    assert.ok(fs.existsSync(f.t.rebased), 'the next eligible tree survives');
    assert.equal((r.out.match(/⛔ stopped at/g) || []).length, 1, 'exactly one refusal: the run did not go on');
    assert.doesNotMatch(r.out, /2-rebased/, 'the next eligible tree was never even attempted');
    assert.match(r.out, /removed 0 of 7/);
  } finally { f.board.close(); }
});

test('#2426 sweep --deploy is a dry run until the repo switch says live, and says how to switch it', async () => {
  const f = await sweepFixture();
  try {
    f.board.setColumns({ 1: 'done', 2: 'done', 3: 'done', 4: 'done', 5: 'planned', 6: 'done' });
    const off = await sweepRun(f.dir, ['sweep', '--deploy'], { SCRUM_BOARD_URL: f.board.url });
    assert.equal(off.status, 0, off.out);
    assert.match(off.out, /would remove 2 of 7/);
    assert.match(off.out, new RegExp(`git -C ${f.dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} config manyhands\\.worktreeSweep live`), 'the off state names the exact switch, for this repo');
    assert.ok(fs.existsSync(f.t.landed), 'switch off: nothing removed');
    f.git(['config', 'manyhands.worktreeSweep', 'live']);
    const on = await sweepRun(f.dir, ['sweep', '--deploy'], { SCRUM_BOARD_URL: f.board.url });
    assert.equal(on.status, 0, on.out);
    assert.match(on.out, /removed 2 of 7/);
    assert.ok(!fs.existsSync(f.t.landed) && fs.existsSync(f.t.unlanded));
  } finally { f.board.close(); }
});

test('#2426 sweep keeps a tree git cannot read: unknown is never clean, and the reason is not "not landed"', async () => {
  const f = await sweepFixture();
  try {
    f.board.setColumns({ 1: 'done', 2: 'done', 3: 'done', 4: 'done', 5: 'planned', 6: 'done' });
    // Break 1-landed's link to its gitdir (what the tmp reaper did to a real tree, #2192).
    fs.writeFileSync(path.join(f.t.landed, '.git'), 'gitdir: /nonexistent/gone\n');
    const r = await sweepRun(f.dir, ['sweep'], { SCRUM_BOARD_URL: f.board.url });
    assert.equal(r.status, 0, r.out);
    assert.ok(fs.existsSync(f.t.landed), 'the unreadable tree survives');
    assert.match(r.out, /keep .*1-landed .*git can't read this tree/, 'kept for the right reason, before any landing check');
    assert.match(r.out, /removed 1 of 7/, 'only the rebased tree goes');
  } finally { f.board.close(); }
});

// #2430 — a tree whose `.git` link is broken makes `git status --porcelain`
// exit 128 and print NOTHING, which read exactly like "no changes".
test('#2430 done leaves a tree git cannot read (git refuses the removal), and list prints dirty:? for it', async () => {
  const { base, dir, git } = makeRepo();
  const home = path.join(base, 'repo.worktrees');
  const wt = path.join(home, '9-broken');
  git(['worktree', 'add', '-q', '-b', 'card/9-broken', wt]);
  fs.writeFileSync(path.join(wt, 'work.txt'), 'uncommitted work git can no longer see');
  fs.writeFileSync(path.join(wt, '.git'), 'gitdir: /nonexistent/gone\n');
  // done's own porcelain check is fooled; git's validation is the backstop. Pin it.
  const d = run(dir, ['done', '--path', wt]);
  assert.notEqual(d.status, 0, d.out);
  assert.ok(fs.existsSync(path.join(wt, 'work.txt')), 'the uncommitted file survives');
  const board = await fakeBoard(10);
  try {
    const l = await sweepRun(dir, ['list'], { SCRUM_BOARD_URL: board.url });
    assert.match(l.out, /9-broken .*dirty:\? .*⚠️ git can't read this tree/, 'unknown, never dirty:0');
  } finally { board.close(); }
});

// #2431 — removing a tree that another tree's node_modules links INTO leaves
// that link dangling, and the survivor's next suite ERRORs as if the code broke.
test('#2431 sweep keeps a tree another registered tree\'s node_modules links into, and names the linker', async () => {
  const f = await sweepFixture();
  try {
    f.board.setColumns({ 1: 'done', 2: 'done', 3: 'done', 4: 'done', 5: 'planned', 6: 'done' });
    // A real node_modules in 1-landed (done, clean, landed: otherwise swept), and 5-open's link into it.
    fs.mkdirSync(path.join(f.t.landed, 'node_modules', 'x'), { recursive: true });
    fs.symlinkSync(path.join(f.t.landed, 'node_modules'), path.join(f.t.open, 'node_modules'));
    const dry = await sweepRun(f.dir, ['sweep', '--dry-run'], { SCRUM_BOARD_URL: f.board.url });
    assert.equal(dry.status, 0, dry.out);
    assert.match(dry.out, /keep .*1-landed .*linked into by .*5-open/, 'kept, and the linker is named');
    assert.match(dry.out, /would remove 1 of 7/, 'only 2-rebased is still removable');
    const live = await sweepRun(f.dir, ['sweep'], { SCRUM_BOARD_URL: f.board.url });
    assert.equal(live.status, 0, live.out);
    assert.ok(fs.existsSync(path.join(f.t.open, 'node_modules', 'x')), 'the survivor\'s link still resolves');
    assert.ok(!fs.existsSync(f.t.rebased), 'the unlinked eligible tree is still swept');
  } finally { f.board.close(); }
});

test('#2431 a link into a SIBLING whose name merely starts the same (1-landed-x) does not keep 1-landed', async () => {
  const f = await sweepFixture();
  try {
    f.board.setColumns({ 1: 'done', 2: 'done', 3: 'done', 4: 'done', 5: 'planned', 6: 'done' });
    const sib = f.t.landed + '-x';
    fs.mkdirSync(path.join(sib, 'node_modules'), { recursive: true });
    fs.symlinkSync(path.join(sib, 'node_modules'), path.join(f.t.open, 'node_modules'));
    const dry = await sweepRun(f.dir, ['sweep', '--dry-run'], { SCRUM_BOARD_URL: f.board.url });
    assert.equal(dry.status, 0, dry.out);
    assert.match(dry.out, /would remove .*1-landed /, 'a name prefix is not containment');
    assert.match(dry.out, /would remove 2 of 7/);
  } finally { f.board.close(); }
});

test('#2543 new links the package copy for the new tree\'s OWN lockfile when one exists, and says what it did when none does', () => {
  const { base, dir, git } = makeRepo();
  fs.mkdirSync(path.join(dir, 'core'));
  fs.copyFileSync(path.join(ROOT, 'scripts', 'deps-link.mjs'), path.join(dir, 'scripts', 'deps-link.mjs'));
  fs.copyFileSync(path.join(ROOT, 'scripts', 'deploy-deps-check.mjs'), path.join(dir, 'scripts', 'deploy-deps-check.mjs'));
  fs.copyFileSync(path.join(ROOT, 'core', 'deps-store.mjs'), path.join(dir, 'core', 'deps-store.mjs'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"fx"}');
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/p': { version: '1.0.0' } } }));
  fs.mkdirSync(path.join(dir, 'node_modules'));   // the primary's own tree: the old fallback
  git(['add', 'core', 'scripts', 'package.json', 'package-lock.json']); git(['commit', '-q', '-m', 'deps store']);
  const store = path.join(base, 'store');
  const runS = (args) => {
    const r = spawnSync('sh', [path.join(dir, 'scripts', 'worktree.sh'), ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, SCRUM_BOARD_URL: 'http://127.0.0.1:9', MANYHANDS_DEPS_STORE: store } });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  // no copy yet: said, and the old link is made so the tree still resolves
  const first = runS(['new', '51', 'no-copy']);
  assert.equal(first.status, 0, first.out);
  assert.match(first.out, /no copy for this lockfile yet/);
  assert.equal(fs.readlinkSync(path.join(base, 'repo.worktrees', '51-no-copy', 'node_modules')), path.join(dir, 'node_modules'));
  // a copy exists: the new tree links it
  const hash = execFileSync(process.execPath, ['--input-type=module', '-e', `import { lockHash } from ${JSON.stringify(path.join(dir, 'core', 'deps-store.mjs'))}; console.log(lockHash(${JSON.stringify(dir)}))`]).toString().trim();
  fs.mkdirSync(path.join(store, hash, 'node_modules', 'p'), { recursive: true });
  fs.copyFileSync(path.join(dir, 'package-lock.json'), path.join(store, hash, 'package-lock.json'));
  const second = runS(['new', '52', 'with-copy']);
  assert.equal(second.status, 0, second.out);
  assert.equal(fs.realpathSync(path.join(base, 'repo.worktrees', '52-with-copy', 'node_modules')), fs.realpathSync(path.join(store, hash, 'node_modules')));
  assert.match(second.out, /node_modules: linked .*#2543/);
});
