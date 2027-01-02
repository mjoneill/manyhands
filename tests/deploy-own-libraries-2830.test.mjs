/**
 * #2830 — each release owns its libraries.
 *
 * deploy.sh copies the finished package set for the exported lockfile from the deps store into the release folder; if
 * there is no stored set it copies the clone's own node_modules. Nothing is linked, installed or downloaded, and the
 * checkout's node_modules is left alone. The copied tree is checked against the exported lockfile (dev included) before
 * the swap; a mismatch removes the staging folder and refuses with the advice to make the missing set using
 * `node scripts/deps-link.mjs --make --no-link <clone>`.
 *
 * Rows cover the card's seven:
 *   1  store has the right set, clone folder is stale → release goes ahead; served node_modules is a real folder
 *   2  no stored set, clone matches → copies from the clone
 *   3  neither matches → refuses, served release unchanged, no staging left, new advice (no bootout)
 *   4  a test-only library at the wrong version → refused
 *   5  two lockfiles one after another, then the first again → each served release has its own libraries
 *   6  changing the store or clone afterwards does not change the release's copy
 *   7  `--make --no-link` leaves the checkout's node_modules as it was; --no-link without --make is a usage error
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as D from '../core/deps-store.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DEPLOY = path.join(ROOT, 'scripts', 'deploy.sh');
const DEPS_CHECK = path.join(ROOT, 'scripts', 'deploy-deps-check.mjs');
const DEPS_STORE = path.join(ROOT, 'core', 'deps-store.mjs');
const DEPS_LINK = path.join(ROOT, 'scripts', 'deps-link.mjs');

const ROOT_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'own-deps-2830-'));
after(() => {
  spawnSync('chmod', ['-R', 'u+w', ROOT_TMP]);
  fs.rmSync(ROOT_TMP, { recursive: true, force: true });
});

const LOCK_SPEC = (spec) => (typeof spec === 'string' ? { version: spec } : spec);
function lockfile(specs) {
  const packages = { '': { name: 'fx' } };
  for (const [name, spec] of Object.entries(specs)) {
    const s = LOCK_SPEC(spec);
    const entry = { version: s.version };
    if (s.dev) entry.dev = true;
    packages[`node_modules/${name}`] = entry;
  }
  return JSON.stringify({ name: 'fx', lockfileVersion: 3, packages });
}
function writeInstall(dir, specs) {
  const nm = path.join(dir, 'node_modules');
  fs.rmSync(nm, { recursive: true, force: true });
  fs.mkdirSync(nm, { recursive: true });
  for (const [name, spec] of Object.entries(specs)) {
    const p = path.join(nm, name);
    fs.mkdirSync(p, { recursive: true });
    fs.writeFileSync(path.join(p, 'package.json'), JSON.stringify({ name, version: LOCK_SPEC(spec).version }));
  }
}
const versionIn = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', name, 'package.json'), 'utf8')).version;

function git(dir, ...args) { return spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' }); }
function commitAll(dir, message) {
  const a = git(dir, 'add', '-A');
  assert.equal(a.status, 0, a.stderr);
  const c = git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message);
  assert.equal(c.status, 0, c.stderr);
}

function fixture({ specs = { a: '1.0.0' }, installed = specs } = {}) {
  const dir = fs.mkdtempSync(path.join(ROOT_TMP, 'fx-'));
  const clone = path.join(dir, 'clone');
  const serve = path.join(dir, 'serve');
  for (const d of ['tools', 'scripts', 'core']) fs.mkdirSync(path.join(clone, d), { recursive: true });
  fs.writeFileSync(path.join(clone, 'tools', 'ci-verdict.mjs'), 'process.exit(0);\n');
  fs.copyFileSync(DEPS_CHECK, path.join(clone, 'scripts', 'deploy-deps-check.mjs'));
  fs.copyFileSync(DEPS_LINK, path.join(clone, 'scripts', 'deps-link.mjs'));
  fs.copyFileSync(DEPS_STORE, path.join(clone, 'core', 'deps-store.mjs'));
  // Stand-in for the yes gate: these rows test the export/copy, not the yes.
  fs.writeFileSync(path.join(clone, 'scripts', 'deploy-yes-gate.mjs'), "if (process.argv[2] === 'claim') process.stdout.write('https://scrumboard.local/activity/run-' + '0'.repeat(40) + '\\n');\n");
  fs.writeFileSync(path.join(clone, 'package.json'), '{"name":"fx"}\n');
  fs.writeFileSync(path.join(clone, 'package-lock.json'), lockfile(specs));
  writeInstall(clone, installed);
  fs.writeFileSync(path.join(clone, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(path.join(clone, 'release.txt'), '0\n');
  git(clone, 'init', '-q');
  commitAll(clone, 'fixture');
  return { clone, serve, dir, store: path.join(dir, 'store') };
}

function deploy(fx, { store = fx.store } = {}) {
  return spawnSync('sh', [DEPLOY, 'export', '--yes', '1', '--as', 'deployer'], {
    env: { PATH: process.env.PATH, DEPLOY_CLONE: fx.clone, DEPLOY_SERVE: fx.serve, MANYHANDS_DEPS_STORE: store },
    encoding: 'utf8', timeout: 30000,
  });
}

/** Put a finished set for the clone's current lockfile into `store`, with the packages `specs` names. */
function storeSet(store, clone, specs) {
  const dir = D.copyDir(store, clone);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(clone, 'package.json'), path.join(dir, 'package.json'));
  fs.copyFileSync(path.join(clone, 'package-lock.json'), path.join(dir, 'package-lock.json'));
  writeInstall(dir, specs);
  return dir;
}
function newCommit(fx, { specs, installed, message }) {
  fs.writeFileSync(path.join(fx.clone, 'package-lock.json'), lockfile(specs));
  if (installed) writeInstall(fx.clone, installed);
  fs.writeFileSync(path.join(fx.clone, 'release.txt'), `${message}\n`);
  commitAll(fx.clone, message);
}
const releaseDir = (fx) => fs.realpathSync(fx.serve);
function stagingLeft(fx) {
  const parentEntries = fs.readdirSync(path.dirname(fx.serve));
  const releases = `${fx.serve}.releases`;
  const relEntries = fs.existsSync(releases) ? fs.readdirSync(releases) : [];
  return parentEntries.some((n) => n.includes('.staging')) || relEntries.some((n) => n.startsWith('.staging'));
}

test('#2830 ROW 1 store has the right set and the clone is stale: deploy copies the stored set into a real release folder', () => {
  const specs = { prod: '2.0.0', devonly: { version: '3.0.0', dev: true } };
  const fx = fixture({ specs, installed: { prod: '1.0.0', devonly: { version: '0.1.0', dev: true } } });
  storeSet(fx.store, fx.clone, specs);
  const r = deploy(fx);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /deps: 2 packages match the lockfile/);
  const rel = releaseDir(fx);
  const nm = path.join(rel, 'node_modules');
  const st = fs.lstatSync(nm);
  assert.ok(st.isDirectory() && !st.isSymbolicLink(), 'the served node_modules is a real folder, not a symlink');
  assert.equal(versionIn(rel, 'prod'), '2.0.0');
  assert.equal(versionIn(rel, 'devonly'), '3.0.0', 'dev packages come too and match the lockfile');
  assert.equal(versionIn(fx.clone, 'prod'), '1.0.0', 'the clone node_modules was left alone');
});

test('#2830 ROW 2 no set in the store and the clone matches: the release copies the clone node_modules', () => {
  const fx = fixture({ specs: { a: '1.0.0' } });
  const r = deploy(fx);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const rel = releaseDir(fx);
  const st = fs.lstatSync(path.join(rel, 'node_modules'));
  assert.ok(st.isDirectory() && !st.isSymbolicLink(), 'a real folder copied from the clone');
  assert.equal(versionIn(rel, 'a'), '1.0.0');
});

test('#2830 ROW 3 neither the store nor the clone matches: refuses, serves nothing new, leaves no staging, gives the new advice', () => {
  const fx = fixture({ specs: { a: '1.0.0' } });
  const first = deploy(fx);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const servedTarget = fs.readlinkSync(fx.serve);
  const servedSha = fs.readFileSync(path.join(fx.serve, 'DEPLOYED-SHA'), 'utf8');
  newCommit(fx, { specs: { a: '2.0.0' }, installed: { a: '1.0.0' }, message: 'new lock, stale clone' });
  const r = deploy(fx);
  assert.notEqual(r.status, 0, 'a stale set must be refused');
  assert.match(r.stderr, /MISMATCH a: lockfile 2\.0\.0, installed 1\.0\.0/);
  assert.match(r.stderr, /production untouched/);
  assert.match(r.stderr, /node scripts\/deps-link\.mjs --make --no-link/);
  assert.doesNotMatch(r.stderr, /bootout/);
  assert.doesNotMatch(r.stderr, /npm ci/);
  assert.equal(fs.readlinkSync(fx.serve), servedTarget, 'the served release link is unchanged');
  assert.equal(fs.readFileSync(path.join(fx.serve, 'DEPLOYED-SHA'), 'utf8'), servedSha, 'production is untouched');
  assert.equal(stagingLeft(fx), false, 'no staging folder is left behind');
});

test('#2830 ROW 4 a test-only library at the wrong version is refused', () => {
  const specs = { prod: '1.0.0', testonly: { version: '2.0.0', dev: true } };
  const fx = fixture({ specs, installed: { prod: '1.0.0', testonly: { version: '1.0.0', dev: true } } });
  const r = deploy(fx);
  assert.notEqual(r.status, 0, 'a dev mismatch must refuse the release');
  assert.match(r.stderr, /MISMATCH testonly: lockfile 2\.0\.0, installed 1\.0\.0/);
  assert.equal(fs.existsSync(fx.serve), false, 'nothing was served');
  assert.equal(stagingLeft(fx), false);
});

test('#2830 ROW 5 two lockfiles one after another, then the first again: each served release has its own libraries', () => {
  const specs1 = { lib: '1.0.0' };
  const specs2 = { lib: '2.0.0' };
  const fx = fixture({ specs: specs1, installed: { lib: '0.0.1' } });
  storeSet(fx.store, fx.clone, specs1);
  let r = deploy(fx);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const rel1 = releaseDir(fx);
  assert.equal(versionIn(rel1, 'lib'), '1.0.0');

  newCommit(fx, { specs: specs2, installed: { lib: '9.9.9' }, message: 'second lock' });
  storeSet(fx.store, fx.clone, specs2);
  r = deploy(fx);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const rel2 = releaseDir(fx);
  assert.notEqual(rel2, rel1);
  assert.equal(versionIn(rel2, 'lib'), '2.0.0');

  newCommit(fx, { specs: specs1, installed: { lib: '8.8.8' }, message: 'first lock again' });
  r = deploy(fx);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const rel3 = releaseDir(fx);
  assert.notEqual(rel3, rel2);
  assert.equal(versionIn(rel3, 'lib'), '1.0.0', 'the first lockfile gets its own 1.0.0 copy, not the latest');
});

test('#2830 ROW 6 changing a file in the store or clone afterwards does not change the release copy', () => {
  // Served from the clone (no stored set).
  const fx = fixture({ specs: { lib: '1.0.0' } });
  let r = deploy(fx);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  let rel = releaseDir(fx);
  fs.writeFileSync(path.join(fx.clone, 'node_modules', 'lib', 'package.json'), JSON.stringify({ name: 'lib', version: '9.9.9' }));
  fs.writeFileSync(path.join(fx.clone, 'node_modules', 'lib', 'marker.txt'), 'changed\n');
  assert.equal(versionIn(rel, 'lib'), '1.0.0', 'the release copy is independent of the clone');
  assert.equal(fs.existsSync(path.join(rel, 'node_modules', 'lib', 'marker.txt')), false);

  // Served from the deps store.
  const specs = { lib: '2.0.0' };
  const fx2 = fixture({ specs, installed: { lib: '0.0.0' } });
  const set = storeSet(fx2.store, fx2.clone, specs);
  r = deploy(fx2);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  rel = releaseDir(fx2);
  fs.writeFileSync(path.join(set, 'node_modules', 'lib', 'package.json'), JSON.stringify({ name: 'lib', version: '9.9.9' }));
  fs.writeFileSync(path.join(set, 'node_modules', 'lib', 'marker.txt'), 'changed\n');
  assert.equal(versionIn(rel, 'lib'), '2.0.0', 'the release copy is independent of the store');
  assert.equal(fs.existsSync(path.join(rel, 'node_modules', 'lib', 'marker.txt')), false);
});

test('#2830 ROW 7 --make --no-link makes the set and leaves the checkout node_modules as it was; alone is a usage error', () => {
  const dir = fs.mkdtempSync(path.join(ROOT_TMP, 'make-'));
  const checkout = path.join(dir, 'checkout');
  const shared = path.join(dir, 'shared');
  const store = path.join(dir, 'store');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(checkout); fs.mkdirSync(shared); fs.mkdirSync(bin);
  const specs = { lib: '1.0.0' };
  fs.writeFileSync(path.join(checkout, 'package.json'), '{"name":"fx"}\n');
  fs.writeFileSync(path.join(checkout, 'package-lock.json'), lockfile(specs));
  writeInstall(shared, { lib: '0.9.0' });
  fs.symlinkSync(path.join(shared, 'node_modules'), path.join(checkout, 'node_modules'));
  // A fake `npm ci` that materialises the packages named by the work dir's lockfile.
  const fakeNpm = path.join(bin, 'npm');
  fs.writeFileSync(fakeNpm, [
    '#!/usr/bin/env node',
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));',
    'for (const [rel, e] of Object.entries(lock.packages)) {',
    '  if (!rel.startsWith("node_modules/")) continue;',
    '  fs.mkdirSync(rel, { recursive: true });',
    '  fs.writeFileSync(path.join(rel, "package.json"), JSON.stringify({ version: e.version }));',
    '}',
    '',
  ].join('\n'));
  fs.chmodSync(fakeNpm, 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, MANYHANDS_DEPS_STORE: store };

  const run = spawnSync(process.execPath, [DEPS_LINK, '--make', '--no-link', checkout], { env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /made /);
  const setDir = D.copyDir(store, checkout);
  assert.equal(versionIn(setDir, 'lib'), '1.0.0', 'the set was made in the store');
  assert.ok(fs.lstatSync(path.join(checkout, 'node_modules')).isSymbolicLink(), 'the checkout link was not replaced');
  assert.equal(fs.readlinkSync(path.join(checkout, 'node_modules')), path.join(shared, 'node_modules'));
  assert.equal(versionIn(checkout, 'lib'), '0.9.0', 'the checkout node_modules is exactly as it was');

  const alone = spawnSync(process.execPath, [DEPS_LINK, '--no-link', checkout], { env, encoding: 'utf8' });
  assert.equal(alone.status, 2, alone.stdout + alone.stderr);
  assert.match(alone.stderr, /usage: deps-link\.mjs/);
  const notWithMake = spawnSync(process.execPath, [DEPS_LINK, '--no-link', '--list', checkout], { env, encoding: 'utf8' });
  assert.equal(notWithMake.status, 2, notWithMake.stdout + notWithMake.stderr);
});

test('#2830 clone node_modules links to a stored set for another lockfile: refused, advises making the missing set, no mv advice for the healthy set', () => {
  const specs = { lib: '1.0.0' };
  const other = { lib: '2.0.0' };
  const fx = fixture({ specs, installed: other });
  // Make a finished set for an ANOTHER lockfile in the store.
  const lockNow = fs.readFileSync(path.join(fx.clone, 'package-lock.json'));
  fs.writeFileSync(path.join(fx.clone, 'package-lock.json'), lockfile(other));
  const otherSet = fs.realpathSync(storeSet(fx.store, fx.clone, other));
  fs.writeFileSync(path.join(fx.clone, 'package-lock.json'), lockNow);
  // The clone's node_modules links into that other lockfile's stored set; there is no set for this lockfile.
  fs.rmSync(path.join(fx.clone, 'node_modules'), { recursive: true, force: true });
  fs.symlinkSync(path.join(otherSet, 'node_modules'), path.join(fx.clone, 'node_modules'));

  const r = deploy(fx);
  assert.notEqual(r.status, 0, 'a set for another lockfile must be refused');
  assert.match(r.stderr, /MISMATCH lib: lockfile 1\.0\.0, installed 2\.0\.0/);
  assert.ok(r.stderr.includes(`node scripts/deps-link.mjs --make --no-link ${fx.clone}`), 'the refusal advises making the missing set');
  assert.doesNotMatch(r.stderr, /Move that set aside/, 'the healthy set for another lockfile is not called damaged');
  assert.doesNotMatch(r.stderr, /\.damaged/, 'no mv advice for the healthy set');
  assert.doesNotMatch(r.stderr, /deps store's set for this lockfile/);
  assert.ok(!r.stderr.includes(`mv ${otherSet}`), 'does not tell anyone to move the other lockfile\'s set');
  assert.match(r.stderr, /production untouched/);
  assert.equal(fs.existsSync(fx.serve), false, 'nothing was served');
  assert.equal(stagingLeft(fx), false, 'no staging folder is left behind');
});

test('#2830 a stored set with one library at the wrong version is refused, names the set and how to move it aside; following the advice makes a new set and the deploy copies it', () => {
  const specs = { good: '1.0.0', bad: '2.0.0' };
  const fx = fixture({ specs, installed: { good: '0.0.1', bad: '0.0.1' } });
  const setDir = storeSet(fx.store, fx.clone, specs);
  const realSet = fs.realpathSync(setDir);
  fs.writeFileSync(path.join(setDir, 'node_modules', 'bad', 'package.json'), JSON.stringify({ name: 'bad', version: '0.0.1' }));

  const refused = deploy(fx);
  assert.notEqual(refused.status, 0, 'a stored set with a wrong version must be refused');
  assert.match(refused.stderr, /MISMATCH bad: lockfile 2\.0\.0, installed 0\.0\.1/);
  assert.ok(refused.stderr.includes(realSet), 'the refusal names the stored set path');
  assert.ok(refused.stderr.includes(`mv ${realSet} ${realSet}.damaged`), 'the refusal says to move the set aside');
  assert.ok(refused.stderr.includes(`node scripts/deps-link.mjs --make --no-link ${fx.clone}`), 'the refusal gives the make command');
  assert.match(refused.stderr, /production untouched/);
  assert.equal(fs.existsSync(fx.serve), false, 'nothing was served');
  assert.equal(stagingLeft(fx), false, 'no staging folder is left behind');

  // Follow the advice: move the damaged set aside, then make the set again with a stub npm ci.
  assert.equal(spawnSync('mv', [realSet, `${realSet}.damaged`]).status, 0);
  assert.equal(fs.existsSync(realSet), false);
  assert.equal(fs.existsSync(`${realSet}.damaged`), true);
  const bin = path.join(fx.dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const fakeNpm = path.join(bin, 'npm');
  fs.writeFileSync(fakeNpm, [
    '#!/usr/bin/env node',
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));',
    'for (const [rel, e] of Object.entries(lock.packages)) {',
    '  if (!rel.startsWith("node_modules/")) continue;',
    '  fs.mkdirSync(rel, { recursive: true });',
    '  fs.writeFileSync(path.join(rel, "package.json"), JSON.stringify({ version: e.version }));',
    '}',
    '',
  ].join('\n'));
  fs.chmodSync(fakeNpm, 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, MANYHANDS_DEPS_STORE: fx.store };
  const made = spawnSync(process.execPath, [path.join(fx.clone, 'scripts', 'deps-link.mjs'), '--make', '--no-link', fx.clone], { cwd: fx.clone, env, encoding: 'utf8' });
  assert.equal(made.status, 0, made.stdout + made.stderr);
  assert.match(made.stdout, /made /);
  assert.equal(versionIn(D.copyDir(fx.store, fx.clone), 'bad'), '2.0.0', 'the new set matches the lockfile');

  const again = deploy(fx);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.ok(again.stdout.includes(`copied from ${realSet}/node_modules`), 'the success output names the folder copied from');
  const rel = releaseDir(fx);
  assert.ok(fs.lstatSync(path.join(rel, 'node_modules')).isDirectory(), 'the new release owns a real node_modules folder');
  assert.equal(versionIn(rel, 'bad'), '2.0.0');
  assert.equal(versionIn(rel, 'good'), '1.0.0');
});
