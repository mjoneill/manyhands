/**
 * #1831 — a deploy must not delete the folder a running service lives in.
 *
 * deploy.sh renames the live tree to `<serve>.previous` and the NEXT deploy
 * `rm -rf`s it. A service the deploy did not restart keeps its working directory
 * (and every path it resolved) inside that folder, so the second deploy deleted
 * it out from under the process. Measured 2026-11-07: three live services had
 * their cwd in `.previous` after a deploy that restarted only one of them.
 *
 * ⇒ #2438 (2026-12-19) KEEPS THIS PROPERTY AND DROPS THE REFUSAL. The served path is now a link into
 * `<serve>.releases/`, and a deploy deletes only releases NO process references; one still in use is KEPT and
 * named, so the deploy goes through instead of refusing after its export (seen 3× on 12-18/19). The rows below are
 * #1831's rows on that layout: the same holders (a cwd, an open file, a broken lsof), with "kept" for "refused".
 *
 * THE SEAM (pre-#2438 wording), on a fixture clone: deploy, start a process inside the served tree,
 * deploy again (the tree becomes `.previous` with the process still in it), then
 * deploy a third time — which must STOP, name the process, and leave `.previous`
 * and production as they were. Plus: an open file counts, not only a cwd; the
 * negative control (nothing holds it → it is removed as before); and an `lsof`
 * that cannot run refuses rather than reading as "nothing there".
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync, mkdtempSync, mkdirSync, writeFileSync, existsSync, copyFileSync, readFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DEPLOY = fileURLToPath(new URL('../scripts/deploy.sh', import.meta.url));
const CHECK = fileURLToPath(new URL('../scripts/deploy-deps-check.mjs', import.meta.url));

// #1672: one temp root, made writable (deploy.sh locks the served tree read-only) and removed after.
const ROOT_TMP = mkdtempSync(join(tmpdir(), 'prev-1831-'));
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

const release = (fx) => realpathSync(fx.serve);

test('#1831 SEAM (on #2438\'s layout) — a process whose WORKING DIRECTORY is in an older release: the next deploys go through and that release is KEPT', async () => {
  const fx = firstDeploy();
  const rel1 = release(fx);
  const c = await hold('sleep', ['300'], fx.serve, rel1);
  const r2 = deploy(fx, 2); assert.equal(r2.status, 0, r2.stderr + r2.stdout);
  const r3 = deploy(fx, 3);
  assert.equal(r3.status, 0, 'a live process on an old release no longer stops a deploy: ' + r3.stderr + r3.stdout);
  assert.ok(existsSync(join(rel1, 'DEPLOYED-SHA')), 'its release was not deleted');
  assert.match(r3.stdout, new RegExp(`kept ${basename(rel1)}: in use \\(pid ${c.pid} sleep`), 'the deploy names the holder');
  assert.equal(servedSha(fx.serve), head(fx.clone), 'production is deploy 3');
});

test('#1831 SEAM (on #2438\'s layout) — an OPEN FILE in an older release counts too, not only a working directory', async () => {
  const fx = firstDeploy();
  const rel1 = release(fx);
  const c = await hold('tail', ['-f', join(rel1, 'release.txt')], fx.dir, join(rel1, 'release.txt'));
  const r2 = deploy(fx, 2); assert.equal(r2.status, 0, r2.stderr + r2.stdout);
  assert.ok(existsSync(join(rel1, 'DEPLOYED-SHA')), 'kept for the open file');
  assert.match(r2.stdout, new RegExp(`pid ${c.pid} tail`));
});

test('#1831 NEGATIVE CONTROL (on #2438\'s layout) — nothing references the older release: it is removed, and the deploy succeeds', () => {
  const fx = firstDeploy();
  const rel1 = release(fx);
  const r2 = deploy(fx, 2); assert.equal(r2.status, 0, r2.stderr);
  const rel2 = release(fx);
  const r3 = deploy(fx, 3);
  assert.equal(r3.status, 0, r3.stderr + r3.stdout);
  assert.ok(!existsSync(rel1) && !existsSync(rel2), 'both unused older releases are gone');
  assert.equal(servedSha(fx.serve), head(fx.clone), 'production is deploy 3');
});

test('#1831 ⛔ (on #2438\'s layout) an `lsof` that cannot run deletes NOTHING: "could not look" must not read as "nothing there"', () => {
  const fx = firstDeploy();
  const rel1 = release(fx);
  const bin = join(fx.dir, 'bin'); mkdirSync(bin);
  writeFileSync(join(bin, 'lsof'), '#!/bin/sh\necho "lsof: broken" >&2\nexit 3\n'); chmodSync(join(bin, 'lsof'), 0o755);
  const r2 = deploy(fx, 2, bin);
  assert.equal(r2.status, 0, r2.stderr + r2.stdout);
  assert.match(r2.stdout, /could not check whether .* is in use \(lsof rc=3\) — kept it/);
  assert.doesNotMatch(r2.stdout, /removed/, 'a check that could not run removes nothing');
  assert.ok(existsSync(join(rel1, 'DEPLOYED-SHA')));
});
