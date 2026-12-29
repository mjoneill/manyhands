/**
 * ⛔ WHEN TO RUN THIS, on a quiet Mac: before any change to the /update size limit or the request threads' stack
 * (graph-executor/executor.py), to how the executor reads an update, or to pyoxigraph's version
 * (graph-executor/requirements.txt). CI skips it and it takes minutes, so nobody runs it by habit:
 *   sh scripts/run-tests.sh tests/graph-executor-near-limit-2397.test.mjs
 * It took 229 s of the runner's 300 s with the Mac's load between 3.6 and 5.3 (2026-12-29). On a busier Mac it can still run
 * past 300 s and be stopped: the runner then names this file, and that says the Mac was busy, not that the executor broke.
 *
 * #2397 B4b, in a file of its own (#2760): a publish close to the executor's /update limit is applied, and the executor
 * survives it. It takes minutes (the executor's time grows with the square of the assertions), so beside the other #2397
 * rows it ran their file past the runner's 300 s per-file cap. The rest are in tests/graph-executor-body-limit-2397.test.mjs.
 *
 *   B4b ONE near-limit publish of this fixture (its compiled update between 90% and 100% of updateBodyLimitBytes; the
 *       count is stepped down by 25 from an estimate, so it is near the fixture's maximum, not proven to be it) is
 *       applied and the executor survives. It is evidence for this fixture near the limit, not a proof that every
 *       publish under the limit fits the stack: a real publish whose items are shorter than the fixture's packs more
 *       assertions per byte, and a different shape deeper per byte is unmeasured (both named on #2397).
 *       PLATFORM-ONLY (#1690 manifest): B4b runs on macOS only. The stack ceiling it guards is macOS's, where production runs,
 *       and on CI's runner B4 alone took 105 s (31 s on the Mac), so B4b would outrun the 300 s per-file cap by itself.
 *       RED EVIDENCE: see the other file. It cannot be shown red without crashing a process.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { HAVE_PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { publishSparql, appliesAndSurvives } from './helpers/deep-publish-2397.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const DSID = 'near-limit-2397';
// #1690 platform-only (tests/platform-only-manifest.json): skipped off macOS, run by the Mac leg by name.
const B4B_SKIP = SKIP || (process.platform !== 'darwin' ? "UNAVAILABLE: the request-thread stack it proves is macOS's, where production runs, and at CI speed the row alone outruns the 300 s per-file cap (a skip is not a pass)" : false);

let exec, store;
before(async () => {
  if (B4B_SKIP) return;
  store = tmpStore('near-limit-2397-');
  exec = await startExecutor({ store, datasetId: DSID, create: true });
});
after(async () => { if (exec) await killExecutor(exec); if (store) fs.rmSync(store, { recursive: true, force: true }); });

test('#2397 B4b — a near-limit extraction.publish (90–100% of the limit) is applied and the executor survives', { skip: B4B_SKIP, timeout: 280000 }, async (t) => {
  const limit = (await (await fetch(`${exec.baseUrl}/health`)).json()).updateBodyLimitBytes;
  const probe = await publishSparql(exec, DSID, 100);
  const per = Buffer.byteLength(probe.sparql) / 100;
  let n = Math.floor(limit / per);
  let built = await publishSparql(exec, DSID, n);
  while (Buffer.byteLength(built.sparql) > limit) { n -= 25; built = await publishSparql(exec, DSID, n); }
  const bytes = Buffer.byteLength(built.sparql);
  assert.ok(bytes <= limit && bytes >= 0.9 * limit, `${n} assertions compile to ${bytes} bytes: under the limit and within 10% of it (${limit})`);
  const t0 = Date.now();
  await appliesAndSurvives(exec, n, built.sparql, built.canonical);
  t.diagnostic(`B4b: ${n} assertions, ${bytes} bytes of ${limit}, applied in ${Date.now() - t0} ms`);
});
