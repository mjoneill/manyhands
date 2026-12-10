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
  const e = { ...process.env, ...extra, SCRUM_VERDICT_LEDGER: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger2334-')), 'l.jsonl') };
  roots.push(path.dirname(e.SCRUM_VERDICT_LEDGER));
  for (const k of Object.keys(e)) if (k.startsWith('NODE_TEST')) delete e[k];
  delete e.NODE_OPTIONS;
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
