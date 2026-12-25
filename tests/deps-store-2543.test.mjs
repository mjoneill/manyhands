/**
 * #2543 — one package copy per lockfile. Most worktrees linked ONE shared node_modules, and every lockfile change on main
 * (about every two weeks, each a security fix) left it behind until someone rebuilt it by hand: the runner then refused
 * (#1835), and rebuilding it for main broke any review pinned to the older lockfile.
 *
 *   S1  a copy is named by its lockfile's hash: two lockfiles, two folders; the same lockfile, the same folder
 *   S2  make: installs beside, checks the result against the lockfile, and only then publishes it (an install that fails,
 *       or leaves a tree that doesn't match, publishes nothing); making an existing copy again installs nothing
 *   S3  link: a worktree with no node_modules, or a LINK, is pointed at its own lockfile's copy; a real folder is never
 *       touched; no copy yet → refused, naming the command that makes one
 *   S4  two worktrees with different lockfiles each link their own copy, so a refresh for one leaves the other as it was
 *   S5  list: every copy, which worktrees link it, and the ones nothing links (listed, never removed)
 *   S6  status: what the runner's refusal prints — the copy that would fix this tree, or that none exists yet
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as D from '../core/deps-store.mjs';

const roots = [];
after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });
const tmp = () => { const r = fs.mkdtempSync(path.join(os.tmpdir(), 'deps-2543-')); roots.push(r); return r; };
const lock = (pkgs) => JSON.stringify({ name: 'x', lockfileVersion: 3, packages: { '': { name: 'x' }, ...Object.fromEntries(Object.entries(pkgs).map(([n, v]) => [`node_modules/${n}`, { version: v }])) } });
function worktree(root, name, pkgs) {
  const w = path.join(root, name); fs.mkdirSync(w);
  fs.writeFileSync(path.join(w, 'package.json'), '{"name":"x"}');
  fs.writeFileSync(path.join(w, 'package-lock.json'), lock(pkgs));
  return w;
}
// a fake `npm ci`: writes the packages the lockfile in `dir` names, at the versions it names (or wrong ones)
const fakeCi = ({ wrong = false, fail = false, calls = [] } = {}) => async (dir) => {
  calls.push(dir);
  if (fail) throw new Error('npm ci exited 1');
  const l = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
  for (const [rel, e] of Object.entries(l.packages)) {
    if (!rel) continue;
    fs.mkdirSync(path.join(dir, rel), { recursive: true });
    fs.writeFileSync(path.join(dir, rel, 'package.json'), JSON.stringify({ version: wrong ? '0.0.0' : e.version }));
  }
};

test('S1 a copy is named by the hash of its lockfile', () => {
  const r = tmp(); const store = path.join(r, 'store');
  const a = worktree(r, 'a', { p: '1.0.0' }); const b = worktree(r, 'b', { p: '1.0.1' }); const a2 = worktree(r, 'a2', { p: '1.0.0' });
  assert.notEqual(D.copyDir(store, a), D.copyDir(store, b));
  assert.equal(D.copyDir(store, a), D.copyDir(store, a2));
  assert.match(path.basename(D.copyDir(store, a)), /^[0-9a-f]{16}$/);
});

test('S2 make installs beside, checks, then publishes; a failed or wrong install publishes nothing; a second make installs nothing', async () => {
  const r = tmp(); const store = path.join(r, 'store'); const a = worktree(r, 'a', { p: '1.0.0', q: '2.0.0' });
  await assert.rejects(D.make({ store, worktree: a, npmCi: fakeCi({ fail: true }) }), /npm ci exited 1/);
  assert.equal(fs.existsSync(D.copyDir(store, a)), false);
  await assert.rejects(D.make({ store, worktree: a, npmCi: fakeCi({ wrong: true }) }), /does not match/);
  assert.equal(fs.existsSync(D.copyDir(store, a)), false);
  assert.deepEqual(fs.readdirSync(store).filter((n) => !n.startsWith('.')), [], 'no half-made copy is left under a copy name');
  const calls = [];
  const made = await D.make({ store, worktree: a, npmCi: fakeCi({ calls }) });
  assert.equal(made.made, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(D.copyDir(store, a), 'node_modules', 'q', 'package.json'), 'utf8')).version, '2.0.0');
  const again = await D.make({ store, worktree: a, npmCi: fakeCi({ calls }) });
  assert.equal(again.made, false);
  assert.equal(calls.length, 1);
});

test('S3 link points a linked or empty worktree at its copy; a real folder is left alone; no copy yet is refused with the command', async () => {
  const r = tmp(); const store = path.join(r, 'store'); const a = worktree(r, 'a', { p: '1.0.0' });
  assert.throws(() => D.link({ store, worktree: a }), /no copy for this lockfile yet.*deps-link\.mjs --make/s);
  await D.make({ store, worktree: a, npmCi: fakeCi() });
  // absent → linked
  assert.equal(D.link({ store, worktree: a }).linked, true);
  assert.equal(fs.realpathSync(path.join(a, 'node_modules')), fs.realpathSync(path.join(D.copyDir(store, a), 'node_modules')));
  // a link elsewhere → relinked
  const other = path.join(r, 'elsewhere'); fs.mkdirSync(other);
  fs.rmSync(path.join(a, 'node_modules')); fs.symlinkSync(other, path.join(a, 'node_modules'));
  D.link({ store, worktree: a });
  assert.equal(fs.realpathSync(path.join(a, 'node_modules')), fs.realpathSync(path.join(D.copyDir(store, a), 'node_modules')));
  assert.ok(fs.existsSync(other), 'only the link was replaced, never what it pointed at');
  // a real folder → refused, untouched
  const own = worktree(r, 'own', { p: '1.0.0' }); fs.mkdirSync(path.join(own, 'node_modules')); fs.writeFileSync(path.join(own, 'node_modules', 'mine'), 'x');
  assert.throws(() => D.link({ store, worktree: own }), /its own node_modules folder/);
  assert.ok(fs.existsSync(path.join(own, 'node_modules', 'mine')));
});

test('S4 two lockfiles, two copies: making the newer one leaves the older worktree on its own copy', async () => {
  const r = tmp(); const store = path.join(r, 'store');
  const old = worktree(r, 'old', { p: '1.0.0' }); const neu = worktree(r, 'new', { p: '1.0.1' });
  await D.make({ store, worktree: old, npmCi: fakeCi() }); D.link({ store, worktree: old });
  const before = fs.realpathSync(path.join(old, 'node_modules'));
  await D.make({ store, worktree: neu, npmCi: fakeCi() }); D.link({ store, worktree: neu });
  assert.equal(fs.realpathSync(path.join(old, 'node_modules')), before);
  assert.notEqual(fs.realpathSync(path.join(neu, 'node_modules')), before);
  for (const [w, v] of [[old, '1.0.0'], [neu, '1.0.1']]) assert.equal(JSON.parse(fs.readFileSync(path.join(w, 'node_modules', 'p', 'package.json'), 'utf8')).version, v);
});

test('S5 list names each copy, who links it, and the unlinked ones; it removes nothing', async () => {
  const r = tmp(); const store = path.join(r, 'store');
  const a = worktree(r, 'a', { p: '1.0.0' }); const b = worktree(r, 'b', { p: '2.0.0' });
  await D.make({ store, worktree: a, npmCi: fakeCi() }); await D.make({ store, worktree: b, npmCi: fakeCi() });
  D.link({ store, worktree: a });
  const rows = D.list({ store, worktrees: [a, b] });
  const byHash = Object.fromEntries(rows.map((x) => [x.hash, x]));
  assert.deepEqual(byHash[path.basename(D.copyDir(store, a))].linkedBy, [a]);
  assert.deepEqual(byHash[path.basename(D.copyDir(store, b))].linkedBy, []);
  assert.equal(rows.length, 2);
  assert.ok(fs.existsSync(D.copyDir(store, b)));
});

test('S6 status says which copy would fix this tree, or that none exists yet', async () => {
  const r = tmp(); const store = path.join(r, 'store'); const a = worktree(r, 'a', { p: '1.0.0' });
  assert.match(D.statusLine({ store, worktree: a }), /no copy for this lockfile yet.*--make/);
  await D.make({ store, worktree: a, npmCi: fakeCi() });
  assert.match(D.statusLine({ store, worktree: a }), /a copy for this lockfile exists.*deps-link\.mjs/);
});

test('S7 an interrupted make leaves a .making-* folder: it is listed as unfinished, never as a copy, and never removed', async () => {
  const r = tmp(); const store = path.join(r, 'store'); const a = worktree(r, 'a', { p: '1.0.0' });
  fs.mkdirSync(path.join(store, `.making-${path.basename(D.copyDir(store, a))}-123-456`), { recursive: true });
  assert.deepEqual(D.list({ store, worktrees: [a] }), [], 'not a copy');
  const left = D.unfinished({ store });
  assert.equal(left.length, 1);
  assert.match(left[0].name, /^\.making-[0-9a-f]{16}-123-456$/);
  assert.ok(fs.existsSync(left[0].dir), 'listed, not removed');
  assert.deepEqual(D.unfinished({ store: path.join(r, 'no-store') }), []);
});

test('S8 audit of 9dc2c8b1: when the worktrees could not be listed, list refuses rather than calling every copy unused', async () => {
  const r = tmp(); const store = path.join(r, 'store'); const a = worktree(r, 'a', { p: '1.0.0' });
  await D.make({ store, worktree: a, npmCi: fakeCi() });
  assert.throws(() => D.list({ store, worktrees: null }), /could not list this repo's worktrees.*run it from inside the repo/s);
  // the CLI, run from a folder that is not a repo: exit 1, and no "can be trashed" line
  const { spawnSync } = await import('node:child_process');
  const cli = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'scripts', 'deps-link.mjs');
  // GIT_CEILING_DIRECTORIES: git must not walk up from the temp folder into a repo that happens to hold it (a TMPDIR
  // inside a checkout made this row find a parent repo; review of f879ecf7)
  const out = spawnSync(process.execPath, [cli, '--list'], { cwd: r, encoding: 'utf8', env: { ...process.env, MANYHANDS_DEPS_STORE: store, GIT_CEILING_DIRECTORIES: path.dirname(r) } });
  assert.equal(out.status, 1, out.stdout + out.stderr);
  assert.doesNotMatch(out.stdout + out.stderr, /can be trashed/);
});

test('S9 audit of 9dc2c8b1: a .making-* folder whose process is alive is in progress, not "never finished"; an unused copy is "no worktree of this repo links it"', async () => {
  const r = tmp(); const store = path.join(r, 'store'); fs.mkdirSync(store);
  fs.mkdirSync(path.join(store, `.making-0123456789abcdef-${process.pid}-1`));
  fs.mkdirSync(path.join(store, '.making-0123456789abcdef-2147483646-1'));   // no such process
  const byName = Object.fromEntries(D.unfinished({ store }).map((u) => [u.name, u]));
  assert.equal(byName[`.making-0123456789abcdef-${process.pid}-1`].inProgress, true);
  assert.equal(byName['.making-0123456789abcdef-2147483646-1'].inProgress, false);
  const { spawnSync } = await import('node:child_process');
  const cli = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'scripts', 'deps-link.mjs');
  const a = worktree(r, 'a', { p: '1.0.0' });
  await D.make({ store, worktree: a, npmCi: fakeCi() });
  const repo = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
  const out = spawnSync(process.execPath, [cli, '--list', repo], { encoding: 'utf8', env: { ...process.env, MANYHANDS_DEPS_STORE: store } });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /no worktree of this repo links it \(can be trashed\)/);
  assert.match(out.stdout, new RegExp(`\\.making-0123456789abcdef-${process.pid}-1  an install still in progress`));
  assert.match(out.stdout, /\.making-0123456789abcdef-2147483646-1  an install that never finished \(can be trashed\)/);
});
