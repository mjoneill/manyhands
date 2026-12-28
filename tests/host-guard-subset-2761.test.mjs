/**
 * #2761 — THE HOST GUARD COUNTS THE LOAD, NOT THE LIST. #1588's guard (scripts/host-guard.mjs) was on only for a full
 * suite, so a subset of 77 files, or 111 run one at a time, started and kept going at any load. Now every local run
 * through the runner is guarded at the same ceiling; a run started INSIDE another run leaves it to the outer one.
 *
 * The host's load is the test seam RUN_TESTS_LOAD_PROBE (a file whose number stands in for the 1-minute load), as in
 * tests/host-guard-1588.test.mjs, so no row needs an overloaded machine. No row sets RUN_TESTS_LEDGER: every run here is
 * a subset.
 *
 *   S1  ONE FILE over the ceiling is refused (exit 75, REFUSED, nothing ran, and the line says how to go on); under it, it runs and says the guard is on
 *   S2  TWENTY FILES ONE AT A TIME: refused over the ceiling, all twenty run under it
 *   S3  A SEQUENTIAL SUBSET that crosses the ceiling mid-run self-aborts; the files queued after it never run; the line says
 *       how many files had finished and which were running
 *   S4  A RUN INSIDE A RUN (RUN_TESTS_GUARDED_BY names one of its ancestors) does not guard, and says the outer run does: it
 *       runs at a probe of 50
 *   S7  A LEFTOVER MARKER (a live pid that is NOT an ancestor) does not switch the guard off, and the run says it ignored it
 *   S5  THE RUNNER MARKS ITS CHILDREN: a test file it starts sees RUN_TESTS_GUARDED_BY = the runner's pid
 *   S6  RUN_TESTS_HOST_GUARD=off still turns it off for a subset, and says so
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNNER = path.join(ROOT, 'scripts', 'run-test-files.mjs');
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function world(n = 1) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hg2761-')); dirs.push(d);
  const probe = path.join(d, 'load'); const marker = path.join(d, 'ran');
  const quick = Array.from({ length: n }, (_, i) => {
    const f = path.join(d, `quick-${i}.test.mjs`);
    fs.writeFileSync(f, `import { test } from 'node:test';\nimport fs from 'node:fs';\ntest('quick ${i}', () => { fs.appendFileSync(${JSON.stringify(marker)}, 'q\\n'); });\n`);
    return f;
  });
  const slow = path.join(d, 'slow.test.mjs');
  fs.writeFileSync(slow, `import { test } from 'node:test';\nimport fs from 'node:fs';\ntest('slow', async () => { fs.appendFileSync(${JSON.stringify(marker)}, 's\\n'); fs.writeFileSync(${JSON.stringify(probe)}, process.env.HG_RAISE_TO ?? '1'); await new Promise((r) => setTimeout(r, 4000)); });\n`);
  const child = path.join(d, 'child.test.mjs');
  fs.writeFileSync(child, `import { test } from 'node:test';\nimport fs from 'node:fs';\ntest('child', () => { fs.writeFileSync(${JSON.stringify(path.join(d, 'guarded-by'))}, String(process.env.RUN_TESTS_GUARDED_BY ?? '')); });\n`);
  fs.writeFileSync(probe, '1');
  return { d, probe, marker, quick, slow, child };
}
const run = (files, env) => new Promise((resolve) => {
  const base = { ...process.env };
  for (const k of ['NODE_TEST_CONTEXT', 'CI', 'RUN_TESTS_LEDGER', 'RUN_TESTS_HOST_GUARD', 'RUN_TESTS_LOAD_CEILING', 'RUN_TESTS_LOAD_PROBE', 'RUN_TESTS_LOAD_INTERVAL_MS', 'RUN_TESTS_PIDFILE', 'RUN_TESTS_GUARDED_BY']) delete base[k];
  const p = spawn(process.execPath, [RUNNER, ...files], { cwd: ROOT, env: { ...base, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = ''; p.stdout.on('data', (b) => { out += b; }); p.stderr.on('data', (b) => { err += b; });
  const timer = setTimeout(() => p.kill('SIGTERM'), 90000);
  p.on('close', (status) => { clearTimeout(timer); resolve({ status, out, err, pid: p.pid }); });
});
const subset = (w, extra = {}) => ({ RUN_TESTS_LOAD_PROBE: w.probe, RUN_TESTS_LOAD_CEILING: '4', RUN_TESTS_LOAD_INTERVAL_MS: '100', ...extra });
const ran = (w) => (fs.existsSync(w.marker) ? fs.readFileSync(w.marker, 'utf8').split('\n').filter(Boolean).length : 0);
const tail = (r) => (r.out + r.err).slice(-400);

test('#2761 S1 ONE FILE over the ceiling is refused; under it, it runs and says the guard is on', async () => {
  const w = world(1); fs.writeFileSync(w.probe, '9.5');
  const r = await run(w.quick, subset(w));
  assert.equal(r.status, 75, tail(r));
  assert.match(r.out, /# host guard: REFUSED to start: load 9\.50 is over the ceiling 4/);
  // the refusal says how to go on: wait, raise the ceiling, or turn the guard off
  assert.match(r.out, /Try again when it's quieter, raise RUN_TESTS_LOAD_CEILING, or set RUN_TESTS_HOST_GUARD=off\./);
  assert.equal(ran(w), 0, 'nothing ran');
  const w2 = world(1);
  const ok = await run(w2.quick, subset(w2));
  assert.equal(ok.status, 0, tail(ok));
  assert.match(ok.out, /# host guard: on, load 1\.00, ceiling 4/);
  assert.equal(ran(w2), 1);
});

test('#2761 S2 TWENTY FILES ONE AT A TIME: refused over the ceiling, all twenty run under it', async () => {
  const w = world(20); fs.writeFileSync(w.probe, '9.5');
  const r = await run(w.quick, subset(w, { RUN_TESTS_CONCURRENCY: '1' }));
  assert.equal(r.status, 75, tail(r)); assert.equal(ran(w), 0);
  const w2 = world(20);
  const ok = await run(w2.quick, subset(w2, { RUN_TESTS_CONCURRENCY: '1' }));
  assert.equal(ok.status, 0, tail(ok)); assert.equal(ran(w2), 20);
});

test('#2761 S3 A SEQUENTIAL SUBSET that crosses the ceiling mid-run self-aborts; what was queued after never runs', async () => {
  const w = world(3);
  const r = await run([w.slow, ...w.quick], subset(w, { HG_RAISE_TO: '12', RUN_TESTS_CONCURRENCY: '1' }));
  assert.equal(r.status, 75, tail(r));
  assert.match(r.out, /# self-aborted: load crossed 12\.00 at \S+ \(ceiling 4\)/);
  // where it stopped: files finished of the list, and the one running then (the spike's likeliest source)
  assert.match(r.out, new RegExp(`Files: 0 of 4 finished; running then: ${w.slow.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}\\.`));
  assert.equal(fs.readFileSync(w.marker, 'utf8').includes('q'), false, 'the files queued after the abort never ran');
});

test('#2761 S4 A RUN INSIDE A RUN does not guard, and says the outer run does', async () => {
  const w = world(1); fs.writeFileSync(w.probe, '50');
  // this test process is the runner's parent: a real ancestor, as the outer runner is to a run started inside one of its files
  const r = await run(w.quick, subset(w, { RUN_TESTS_GUARDED_BY: String(process.pid) }));
  assert.equal(r.status, 0, tail(r));
  assert.match(r.out, new RegExp(`# host guard: the outer run guards \\(pid ${process.pid}\\)`));
  assert.doesNotMatch(r.out, /REFUSED|self-aborted/);
  assert.equal(ran(w), 1);
});

test('#2761 S5 THE RUNNER MARKS ITS CHILDREN with its own pid', async () => {
  const w = world(0);
  const r = await run([w.child], subset(w));
  assert.equal(r.status, 0, tail(r));
  assert.equal(fs.readFileSync(path.join(w.d, 'guarded-by'), 'utf8'), String(r.pid), 'a run inside this one will leave the guarding to it');
});

test('#2761 S6 RUN_TESTS_HOST_GUARD=off still turns it off for a subset, and says so', async () => {
  const w = world(1); fs.writeFileSync(w.probe, '50');
  const r = await run(w.quick, subset(w, { RUN_TESTS_HOST_GUARD: 'off' }));
  assert.equal(r.status, 0, tail(r));
  assert.match(r.out, /# host guard: OFF \(RUN_TESTS_HOST_GUARD=off\)/);
  assert.equal(ran(w), 1);
});

test('#2761 S7 A LEFTOVER MARKER naming a live process that is not an ancestor does not switch the guard off', async () => {
  const w = world(1); fs.writeFileSync(w.probe, '9.5');
  const bystander = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  try {
    const r = await run(w.quick, subset(w, { RUN_TESTS_GUARDED_BY: String(bystander.pid) }));
    assert.equal(r.status, 75, tail(r));
    assert.match(r.out, new RegExp(`# host guard: ignored RUN_TESTS_GUARDED_BY=${bystander.pid}: not one of this run's parents`));
    assert.match(r.out, /# host guard: REFUSED to start: load 9\.50/);
    assert.equal(ran(w), 0);
  } finally { bystander.kill(); }
});
