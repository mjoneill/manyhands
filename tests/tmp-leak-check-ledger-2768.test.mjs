/**
 * #2768 — the temp-leak detector runs every child as a full-ledger writer with its own private verdict ledger.
 *
 * A child sees RUN_TESTS_LEDGER=full, so a leak that only happens on the full-ledger path is measured. Its
 * SCRUM_VERDICT_LEDGER is a private file beside the measured TMPDIR, removed after the child exits; the real ledger is
 * never touched. A child that writes to that private ledger leaves nothing in TMPDIR, while a child whose leak is
 * gated by RUN_TESTS_LEDGER=full is reported as a leak.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHECKER = path.join(ROOT, 'scripts', 'tmp-leak-check-1672.mjs');
const workspaces = [];
after(() => { for (const w of workspaces) fs.rmSync(w, { recursive: true, force: true }); });

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leak-ledger-2768-'));
  workspaces.push(dir);
  return dir;
}

function fixture(dir, name, source) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, source);
  return file;
}

function checkerEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const k of Object.keys(env)) if (k.startsWith('NODE_TEST')) delete env[k];
  delete env.RUN_TESTS_LEDGER;
  delete env.SCRUM_VERDICT_LEDGER;
  return env;
}

function runChecker(file, { env = {}, boundMs = 30000 } = {}) {
  const r = spawnSync(process.execPath, [CHECKER, '--bound-ms', String(boundMs), file], {
    cwd: ROOT, env: checkerEnv(env), encoding: 'utf8', timeout: 60000,
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

const FULL_ONLY_LEAK = `import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
test('leaves a file only in a full-ledger run', () => {
  if (process.env.RUN_TESTS_LEDGER !== 'full') return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-gated-'));
  fs.writeFileSync(path.join(dir, 'left'), 'x');
});
`;

const ORDINARY_LEDGER_WRITER = `import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
test('writes its private verdict ledger', () => {
  const ledger = process.env.SCRUM_VERDICT_LEDGER;
  if (!ledger) throw new Error('CONTROL: SCRUM_VERDICT_LEDGER is not set');
  if (process.env.RUN_TESTS_LEDGER !== 'full') throw new Error('CONTROL: RUN_TESTS_LEDGER is not full');
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  fs.appendFileSync(ledger, '{"written":true}\\n');
  fs.writeFileSync(process.env.LEDGER_PROBE, JSON.stringify({ ledger, tmp: process.env.TMPDIR, contents: fs.readFileSync(ledger, 'utf8') }));
});
`;

const SKIPPED = `import { test } from 'node:test';
test('skips', { skip: 'UNAVAILABLE: fixture skip' }, () => {});
`;

test('#2768 a fixture that leaves a file only when RUN_TESTS_LEDGER=full is reported as a leak, nonzero', () => {
  const ws = workspace();
  const file = fixture(ws, 'full-only-leak.test.mjs', FULL_ONLY_LEAK);
  const r = runChecker(file);
  assert.equal(r.code, 1, `the checker exits nonzero for a full-ledger leak:\n${r.out}`);
  assert.match(r.out, /: 1 entry left, \d+ bytes/);
  assert.match(r.out, /pass 1 fail 0 skipped 0/);
  assert.match(r.out, /ledger-gated-/);
});

test('#2768 an ordinary ledger-writing fixture reports zero leftovers outside TMPDIR and writes no ledger under HOME', () => {
  const ws = workspace();
  const file = fixture(ws, 'ordinary.test.mjs', ORDINARY_LEDGER_WRITER);
  const probeFile = path.join(ws, 'probe.json');
  const fakeHome = path.join(ws, 'home');
  fs.mkdirSync(fakeHome);
  const r = runChecker(file, { env: { LEDGER_PROBE: probeFile, HOME: fakeHome } });
  assert.equal(r.code, 0, `a fixture that only writes its private ledger leaves nothing:\n${r.out}`);
  assert.match(r.out, /: 0 entries left, 0 bytes/);
  assert.match(r.out, /pass 1 fail 0 skipped 0/);
  const probe = JSON.parse(fs.readFileSync(probeFile, 'utf8'));
  const measured = path.resolve(probe.tmp);
  const privateLedger = path.resolve(probe.ledger);
  assert.match(probe.contents, /"written":true/, 'the fixture did write its private ledger');
  assert.notEqual(privateLedger, measured);
  assert.equal(privateLedger.startsWith(`${measured}${path.sep}`), false,
    `private ledger ${privateLedger} is outside the measured TMPDIR ${measured}`);
  assert.equal(fs.existsSync(path.join(fakeHome, '.claude', 'scrum-verdict-ledger.jsonl')), false,
    'no verdict ledger appeared under the made-up HOME');
  assert.equal(fs.existsSync(privateLedger), false, 'the private ledger is removed after the child exits');
  assert.equal(fs.existsSync(probe.tmp), false, 'the measured TMPDIR is removed after the child exits');
});

test('#2768 a child that does not really run is still NOT MEASURED and nonzero', () => {
  const ws = workspace();
  const file = fixture(ws, 'skipped.test.mjs', SKIPPED);
  const r = runChecker(file);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /NOT MEASURED: the file did not really run/);
});
