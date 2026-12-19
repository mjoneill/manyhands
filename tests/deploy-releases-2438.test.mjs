/**
 * #2438 — RELEASES IN THEIR OWN FOLDERS, so a deploy never refuses on a release a job still uses.
 *
 * The `.previous` layout (#1831) renames the live tree aside and the NEXT deploy must delete it; a job the deploy
 * did not restart (an `mcp=0` deploy leaves MCP) still runs from it, so that next deploy refuses after the export.
 * Seen 3 times on 12-18/19. In the releases layout `DEPLOY_SERVE` is a SYMLINK to `<serve>.releases/<sha>`: a deploy
 * builds a new release, repoints the link atomically, and deletes only older releases NO process uses. A job left on
 * an older release keeps running there (launchd resolves the link at spawn: measured 12-19) and blocks nothing.
 * The real-directory layout is unchanged (#1831's tests); `deploy.sh adopt-releases` converts one to the other.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync, lstatSync, mkdtempSync, mkdirSync, writeFileSync, existsSync, copyFileSync, readFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DEPLOY = fileURLToPath(new URL('../scripts/deploy.sh', import.meta.url));
const CHECK = fileURLToPath(new URL('../scripts/deploy-deps-check.mjs', import.meta.url));

// #1672: one temp root, made writable (deploy.sh locks the served tree read-only) and removed after.
const ROOT_TMP = mkdtempSync(join(tmpdir(), 'rel-2438-'));
const children = [];
after(() => {
  for (const c of children) { try { c.kill('SIGKILL'); } catch {} }
  spawnSync('chmod', ['-R', 'u+w', ROOT_TMP]);
  rmSync(ROOT_TMP, { recursive: true, force: true });
});

function fixtureClone() {
  const dir = mkdtempSync(join(ROOT_TMP, 'seam-'));
  const clone = join(dir, 'clone'); const serve = join(dir, 'serve');
  mkdirSync(join(clone, 'tools'), { recursive: true }); mkdirSync(join(clone, 'scripts'), { recursive: true });
  writeFileSync(join(clone, 'tools', 'ci-verdict.mjs'), 'process.exit(0);\n');
  copyFileSync(CHECK, join(clone, 'scripts', 'deploy-deps-check.mjs'));
  writeFileSync(join(clone, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/a': { version: '1.0.0' } } }));
  writeFileSync(join(clone, '.gitignore'), 'node_modules/\n');
  mkdirSync(join(clone, 'node_modules', 'a'), { recursive: true });
  writeFileSync(join(clone, 'node_modules', 'a', 'package.json'), JSON.stringify({ name: 'a', version: '1.0.0' }));
  // #2246 (c) — a STAND-IN for the yes gate: this file tests the export, not the yes (deploy-yes-*-2246 test that), so the
  // fixture's gate answers a claim for any second export with a new HEAD, and the export passes --yes.
  writeFileSync(join(clone, 'scripts', 'deploy-yes-gate.mjs'), "if (process.argv[2] === 'claim') process.stdout.write('https://scrumboard.local/activity/run-' + '0'.repeat(40) + '\\n');\n");
  writeFileSync(join(clone, 'release.txt'), '0\n');
  git(clone, 'init', '-q'); git(clone, 'add', '-A'); commit(clone, 'fixture');
  return { clone, serve, previous: `${serve}.previous`, dir };
}
function git(clone, ...a) { return spawnSync('git', ['-C', clone, ...a], { encoding: 'utf8' }); }
function commit(clone, msg) { git(clone, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', msg); }
function head(clone) { return git(clone, 'rev-parse', 'HEAD').stdout.trim(); }

/** A new commit, then `deploy.sh export`. `pathPrefix` puts a fake tool first on PATH. */
function deploy(fx, n, pathPrefix) {
  writeFileSync(join(fx.clone, 'release.txt'), `${n}\n`); commit(fx.clone, `release ${n}`);
  const PATH = pathPrefix ? `${pathPrefix}:${process.env.PATH}` : process.env.PATH;
  return spawnSync('sh', [DEPLOY, 'export', '--yes', '1', '--as', 'zed'], { env: { PATH, DEPLOY_CLONE: fx.clone, DEPLOY_SERVE: fx.serve }, encoding: 'utf8', timeout: 30000 });
}
const servedSha = (dir) => readFileSync(join(dir, 'DEPLOYED-SHA'), 'utf8').trim();

/** Start a long-lived process and wait until lsof can see it holding `inside`. */
async function hold(command, args, cwd, inside) {
  const c = spawn(command, args, { cwd, stdio: 'ignore' });
  children.push(c);
  for (let i = 0; i < 50; i++) {
    const r = spawnSync('lsof', ['-nP', '-p', String(c.pid), '-F', 'n'], { encoding: 'utf8' });
    if (r.stdout.includes(inside)) return c;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error(`fixture: pid ${c.pid} never showed as holding ${inside}`);
}

/** A fixture clone after deploy 1 (served, no `.previous` yet). Each row runs deploy 2 itself, so it can start a holder first. */
function firstDeploy() {
  const fx = fixtureClone();
  const r1 = deploy(fx, 1); assert.equal(r1.status, 0, r1.stderr);
  return fx;
}


const releasesOf = (fx) => `${fx.serve}.releases`;
const linkTarget = (fx) => spawnSync('readlink', [fx.serve], { encoding: 'utf8' }).stdout.trim();
function adopt(fx, pathPrefix) {
  const PATH = pathPrefix ? `${pathPrefix}:${process.env.PATH}` : process.env.PATH;
  return spawnSync('sh', [DEPLOY, 'adopt-releases'], { env: { PATH, DEPLOY_CLONE: fx.clone, DEPLOY_SERVE: fx.serve }, encoding: 'utf8', timeout: 30000 });
}
/** A fixture after deploy 1 and `adopt-releases`: the served path is a symlink to `<serve>.releases/<sha1>`. */
function adopted() {
  const fx = realDirServed();
  const r = adopt(fx); assert.equal(r.status, 0, r.stderr + r.stdout);
  return fx;
}

/** A fixture whose served path is a REAL directory, as production is before the cutover. */
function realDirServed() {
  const fx = fixtureClone();
  mkdirSync(fx.serve); writeFileSync(join(fx.serve, 'DEPLOYED-SHA'), `${head(fx.clone)}\n`); writeFileSync(join(fx.serve, 'release.txt'), '0\n');
  return fx;
}

test('#2438 BOOTSTRAP — nothing served yet: the first export starts in the releases layout', () => {
  const fx = firstDeploy();
  assert.ok(lstatSync(fx.serve).isSymbolicLink(), 'the served path is a link');
  assert.equal(linkTarget(fx), join(releasesOf(fx), head(fx.clone)));
});

test('#2438 ⛔ a REAL served directory is REFUSED before any export, names the cutover, and is left untouched', () => {
  const fx = realDirServed();
  const before = readFileSync(join(fx.serve, 'DEPLOYED-SHA'), 'utf8');
  const r = deploy(fx, 1);
  assert.notEqual(r.status, 0, 'the new deploy.sh does not export into a real directory');
  assert.match(r.stderr, /is a real directory/);
  assert.match(r.stderr, /deploy\.sh adopt-releases/, 'it names the cutover command');
  assert.ok(!lstatSync(fx.serve).isSymbolicLink(), 'still a real directory');
  assert.equal(readFileSync(join(fx.serve, 'DEPLOYED-SHA'), 'utf8'), before, 'production untouched');
  assert.ok(!existsSync(releasesOf(fx)), 'no release was even staged');
});

test('#2438 ADOPT — a real served directory becomes a symlink to its own release; a process inside it keeps running there', async () => {
  const fx = realDirServed();
  const sha1 = servedSha(fx.serve);
  const c = await hold('sleep', ['300'], fx.serve, fx.serve);
  const r = adopt(fx); assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(linkTarget(fx), join(releasesOf(fx), sha1), 'the served path now points at releases/<sha1>');
  assert.equal(servedSha(fx.serve), sha1, 'it still serves the same tree');
  const cwd = spawnSync('lsof', ['-a', '-p', String(c.pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8' }).stdout;
  assert.ok(cwd.split('\n').includes(`n${realpathSync(join(releasesOf(fx), sha1))}`), `the running process followed the rename: ${cwd}`);
  assert.ok(existsSync(join(fx.serve, 'release.txt')));
});

test('#2438 ADOPT is refused when the served path is already a symlink (nothing to adopt)', () => {
  const fx = adopted();
  const r = adopt(fx);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /already a symlink/);
});

test('#2438 SEAM — a job still on an OLDER release neither refuses the next deploy nor gets its release deleted', async () => {
  const fx = adopted();
  const rel1 = linkTarget(fx);
  const c = await hold('sleep', ['300'], fx.serve, rel1);          // a service started on release 1 (like MCP)
  const r2 = deploy(fx, 2); assert.equal(r2.status, 0, r2.stderr + r2.stdout);   // an mcp=0 deploy: the job stays on release 1
  const r3 = deploy(fx, 3);
  assert.equal(r3.status, 0, 'the deploy that #1831 refused now goes through: ' + r3.stderr + r3.stdout);
  assert.equal(servedSha(fx.serve), head(fx.clone), 'production is deploy 3');
  assert.ok(existsSync(join(rel1, 'DEPLOYED-SHA')), 'the release the job runs from was NOT deleted');
  assert.match(r3.stdout, new RegExp(`kept .*${rel1.split('/').pop()}.*in use`), 'the deploy says it kept it and why');
  assert.ok(c.exitCode === null, 'the job is still running');
});

test('#2438 CONTROL — an older release NOTHING uses is deleted', () => {
  const fx = adopted();
  const rel1 = linkTarget(fx);
  const r2 = deploy(fx, 2); assert.equal(r2.status, 0, r2.stderr + r2.stdout);
  const rel2 = linkTarget(fx);
  assert.notEqual(rel2, rel1);
  assert.ok(!existsSync(rel1), 'release 1 was unused, so deploy 2 deleted it');
  assert.ok(existsSync(join(rel2, 'DEPLOYED-SHA')));
  assert.equal(servedSha(fx.serve), head(fx.clone));
});

test('#2438 an `lsof` that cannot run deletes NOTHING, and still deploys (an unknown holder is kept, never guessed away)', () => {
  const fx = adopted();
  const rel1 = linkTarget(fx);
  const bin = join(fx.dir, 'bin'); mkdirSync(bin);
  writeFileSync(join(bin, 'lsof'), '#!/bin/sh\necho "lsof: broken" >&2\nexit 3\n'); chmodSync(join(bin, 'lsof'), 0o755);
  const r2 = deploy(fx, 2, bin);
  assert.equal(r2.status, 0, r2.stderr + r2.stdout);
  assert.equal(servedSha(fx.serve), head(fx.clone));
  assert.ok(existsSync(join(rel1, 'DEPLOYED-SHA')), 'could not look, so it kept release 1');
  assert.match(r2.stdout + r2.stderr, /could not check .*kept/i);
});

test('#2438 the served release is locked read-only, through the link', () => {
  const fx = adopted();
  const r2 = deploy(fx, 2); assert.equal(r2.status, 0, r2.stderr + r2.stdout);
  const w = spawnSync('sh', ['-c', `echo x > "${join(fx.serve, 'release.txt')}"`], { encoding: 'utf8' });
  assert.notEqual(w.status, 0, 'writing into the served release is refused');
});

// serve-cwd-check's verdicts in the releases layout. `previous` stays the word for "on a tree the deploy did not
// restart" so deploy.sh's report and restart-stale read it unchanged; in this layout it means an OLDER RELEASE.
import { classify } from '../scripts/serve-cwd-check.mjs';
const REL = { serveInode: 20, previousInode: null, serveReal: '/x/serve.releases/bbb', previousReal: null, releasesReal: '/x/serve.releases' };
test('#2438 serve-cwd-check — a job on an OLDER release is `previous` (stale), its subfolder too; the current release is `serve`', () => {
  assert.equal(classify({ pid: 1, cwdInode: 10, nameInode: 10, nameReal: '/x/serve.releases/aaa' }, REL), 'previous');
  assert.equal(classify({ pid: 1, cwdInode: 11, nameInode: 11, nameReal: '/x/serve.releases/aaa/graph-executor' }, REL), 'previous');
  assert.equal(classify({ pid: 1, cwdInode: 20, nameInode: 20, nameReal: '/x/serve.releases/bbb' }, REL), 'serve', 'CONTROL: the current release');
  assert.equal(classify({ pid: 1, cwdInode: 21, nameInode: 21, nameReal: '/x/serve.releases/bbb/graph-executor' }, REL), 'serve');
  assert.equal(classify({ pid: 1, cwdInode: 30, nameInode: 30, nameReal: '/elsewhere' }, REL), 'other', 'CONTROL: outside the releases');
  assert.equal(classify({ pid: 1, cwdInode: 10, nameInode: null, nameReal: null }, REL), 'GONE', 'a deleted release is GONE, as before');
  assert.equal(classify({ pid: 1, cwdInode: 40, nameInode: 40, nameReal: '/x/serve.releases-other/aaa' }, REL), 'other', 'the trailing slash: a sibling folder is not a release');
});

test('#2438 `deploy.sh unlock` unlocks the RELEASE through the link (BSD chmod -R does not follow a link operand)', () => {
  const fx = adopted();
  const r2 = deploy(fx, 2); assert.equal(r2.status, 0, r2.stderr + r2.stdout);
  const u = spawnSync('sh', [DEPLOY, 'unlock'], { env: { PATH: process.env.PATH, DEPLOY_CLONE: fx.clone, DEPLOY_SERVE: fx.serve }, encoding: 'utf8' });
  assert.equal(u.status, 0, u.stderr);
  const w = spawnSync('sh', ['-c', `echo x > "${join(fx.serve, 'release.txt')}"`], { encoding: 'utf8' });
  assert.equal(w.status, 0, 'after unlock, the served release is writable: ' + w.stderr);
});

test('#2438 PORTABLE — the swap and adopt work with an `mv` that has no `-h` (GNU mv, as on CI\'s ubuntu)', () => {
  const fx = realDirServed();
  const bin = join(fx.dir, 'gnu-mv'); mkdirSync(bin);
  writeFileSync(join(bin, 'mv'), '#!/bin/sh\nfor a in "$@"; do [ "$a" = "-h" ] && { echo "mv: invalid option -- \'h\'" >&2; exit 1; }; done\nexec /bin/mv "$@"\n');
  chmodSync(join(bin, 'mv'), 0o755);
  const a = adopt(fx, bin); assert.equal(a.status, 0, a.stderr + a.stdout);
  assert.ok(lstatSync(fx.serve).isSymbolicLink(), 'adopted');
  const r2 = deploy(fx, 2, bin); assert.equal(r2.status, 0, r2.stderr + r2.stdout);
  assert.ok(lstatSync(fx.serve).isSymbolicLink(), 'still a link after the swap');
  assert.equal(servedSha(fx.serve), head(fx.clone));
});
