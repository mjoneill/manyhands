/**
 * #2334 — the test runner runs under the Node major that CI and production run, or refuses.
 *
 * Measured 2026-12-10: the default local `node` became 24 while CI and the live REST server run 22. Node 24.22.1's
 * built-in fetch (undici 7.30.1) throws `setTypeOfService EINVAL` uncaught when a server fetches an executor that was
 * just killed, so graph-slice-routes' stop/start rows failed ~1 run in 2 locally and never on CI: a local red that
 * meant something different from a CI red. These rows run the real scripts/run-tests.sh with a PATH whose `node` is a
 * shim reporting another major, so the selection logic is exercised whatever Node this machine has.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const HELPER = path.join(ROOT, 'scripts', 'run-tests.sh');
const WANT = /node-version:\s*'(\d+)'/.exec(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8'))[1];
const roots = [];
after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

// A bin dir whose `node` claims major 99 and runs nothing, plus the system tools sh needs. No brew on this PATH.
function wrongNodePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodepin-2334-'));
  roots.push(dir);
  fs.writeFileSync(path.join(dir, 'node'), '#!/bin/sh\necho 99\n');
  fs.chmodSync(path.join(dir, 'node'), 0o755);
  return `${dir}:/usr/bin:/bin`;
}
function env(extra) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger2334-'));
  roots.push(scratch);
  const load = path.join(scratch, 'load');
  fs.writeFileSync(load, '0');
  const hours = path.join(scratch, 'test-hours.json');
  fs.writeFileSync(hours, JSON.stringify({ weekdays: { start: '21:00', end: '07:00' }, weekends: 'any' }));
  const e = {
    ...process.env, ...extra,
    SCRUM_VERDICT_LEDGER: path.join(scratch, 'l.jsonl'),
    RUN_TESTS_SUITE_LOCK_DIR: path.join(scratch, 'suite-lock'),
    RUN_TESTS_NOW: '2026-12-19T12:00:00',
    RUN_TESTS_HOURS_FILE: hours,
    RUN_TESTS_LOAD_PROBE: load,
    RUN_TESTS_LOAD_CEILING: '100',
  };
  for (const k of Object.keys(e)) if (k.startsWith('NODE_TEST')) delete e[k];
  delete e.NODE_OPTIONS;
  delete e.RUN_TESTS_SUITE_LOCK_RUN_ID;
  delete e.RUN_TESTS_SUITE_LOCK_TOKEN;
  delete e.RUN_TESTS_SUITE_TOKEN;
  delete e.RUN_TESTS_FORCE_HOURS;
  delete e.RUN_TESTS_HOURS_FILE;
  e.RUN_TESTS_HOURS_FILE = hours;
  return e;
}
const runHelper = (extra) => spawnSync('sh', [HELPER, 'tests/run-tests-node-pin-2334.fixture.mjs'], { cwd: ROOT, env: env(extra), encoding: 'utf8', timeout: 120000 });

test('#2334 N1 a wrong-major node with no pin available REFUSES before any test runs, naming both majors', () => {
  const r = runHelper({ PATH: wrongNodePath(), NODE_FOR_TESTS: '' });
  const out = r.stdout + r.stderr;
  assert.notEqual(r.status, 0, out);
  assert.match(out, /REFUSED: this node is 99/);
  assert.match(out, new RegExp(`this node is 99; CI and production run ${WANT}`));
  assert.doesNotMatch(out, /fixture ran/, 'no test ran');
});

test('#2334 N2 NODE_FOR_TESTS of the right major is used, named in a banner, and is the `node` the tests see', { skip: process.versions.node.split('.')[0] !== WANT && `this runner is node ${process.versions.node}, not ${WANT}` }, () => {
  const r = runHelper({ PATH: wrongNodePath(), NODE_FOR_TESTS: process.execPath });
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 0, out);
  assert.match(out, new RegExp(`node: ${process.execPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} v${WANT}\\.`));
  assert.match(out, new RegExp(`fixture ran under node v${WANT}\\.`), 'a child `node` (as the harness spawns servers) resolves to the pinned one');
});

test('#2334 N3 NODE_FOR_TESTS of the WRONG major is not used: it refuses', () => {
  const p = wrongNodePath();
  const r = runHelper({ PATH: p, NODE_FOR_TESTS: path.join(p.split(':')[0], 'node') });
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /REFUSED: this node is 99/, "refused for the NODE, not by an unrelated check that a shim node happens to break");
});

// A tree holding only run-tests.sh and a ci.yml of the given text. The Node choice is made before anything else the
// runner needs, so the rows read only its first lines: the banner, or the refusal.
function treeWithCi(ciText) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodepin-ci-2334-'));
  roots.push(dir);
  fs.mkdirSync(path.join(dir, 'scripts'));
  for (const f of ['run-tests.sh', 'suite-lock.mjs', 'suite-tmp.mjs', 'proc-env-owned.py', 'host-guard.mjs']) {
    fs.copyFileSync(path.join(ROOT, 'scripts', f), path.join(dir, 'scripts', f));
  }
  fs.mkdirSync(path.join(dir, 'core'), { recursive: true }); fs.copyFileSync(path.join(ROOT, 'core', 'is-main.mjs'), path.join(dir, 'core', 'is-main.mjs'));   // #1588 — suite-lock.mjs imports it (#2539)
  if (ciText != null) { fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true }); fs.writeFileSync(path.join(dir, '.github', 'workflows', 'ci.yml'), ciText); }
  return dir;
}
const runIn = (dir, extra) => spawnSync('sh', [path.join(dir, 'scripts', 'run-tests.sh')], { cwd: dir, env: env(extra), encoding: 'utf8', timeout: 60000 });

test('#2334 N4 the major is read whether ci.yml quotes it singly, doubly, or not at all', { skip: process.versions.node.split('.')[0] !== WANT && `this runner is node ${process.versions.node}, not ${WANT}` }, () => {
  for (const form of [`'${WANT}'`, `"${WANT}"`, `${WANT}`]) {
    const r = runIn(treeWithCi(`jobs:\n  t:\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: ${form}\n`), { PATH: wrongNodePath(), NODE_FOR_TESTS: process.execPath });
    const out = r.stdout + r.stderr;
    assert.match(out, new RegExp(`── node: .* v${WANT}\\.\\S+ \\(CI and production run ${WANT}\\)`), `form ${form}: ${out.slice(0, 400)}`);
    assert.doesNotMatch(out, /REFUSED: (this node|can't read)/, `form ${form}`);
  }
});

test('#2334 N5 a ci.yml with no readable major REFUSES (the guard never switches itself off); no ci.yml at all is skipped', () => {
  const r = runIn(treeWithCi('jobs:\n  t:\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version-file: .nvmrc\n'), { PATH: wrongNodePath() });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /REFUSED: can't read the Node major from \.github\/workflows\/ci\.yml/);
  const none = runIn(treeWithCi(null), { PATH: wrongNodePath() });
  assert.doesNotMatch(none.stdout + none.stderr, /REFUSED: (this node|can't read)|── node:/, 'a tree with no ci.yml makes no Node claim');
});
