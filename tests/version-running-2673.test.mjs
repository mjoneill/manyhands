/**
 * #2673 — /api/version SAYS WHICH CODE IS ANSWERING, NOT ONLY WHICH WAS DEPLOYED.
 *
 * `sha` reads the deployed stamp fresh on every call (#1510: an open page learns of a deploy without a restart). A
 * deploy writes that stamp before the server restarts, so for a while `sha` named code no running process had loaded,
 * and a check that took "live" from it ran on the old code (12-26, the e380cf53 deploy: at least 8 seconds early).
 *
 *   V1  ONE PROCESS: `running` is the stamp the answering process read when it started, and it does not move when the
 *       stamp is rewritten; `sha` and `deployed` do; `restartPending` says they differ.
 *   V2  AFTER A RESTART: a process that started on the new stamp reports it as `running`, and nothing is pending.
 *   V3  A TREE WITH NO STAMP: all three are null, and `restartPending` is null: cannot tell is neither "same" nor "differs".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
function root(sha) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2673-static-'));
  const set = (s) => (s === null ? fs.rmSync(path.join(dir, 'DEPLOYED-SHA'), { force: true }) : fs.writeFileSync(path.join(dir, 'DEPLOYED-SHA'), `${s}\n`));
  set(sha);
  return { dir, set };
}
const version = async (srv) => { const r = await fetch(`${srv.baseUrl}/api/version`); assert.equal(r.status, 200); return r.json(); };

test('V1 one process: running stays the stamp it started on while sha and deployed follow the file', async () => {
  const r = root(A);
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [] }), staticDir: r.dir });
  try {
    const before = await version(srv);
    assert.deepEqual([before.sha, before.deployed, before.running, before.restartPending], [A, A, A, false]);
    assert.ok(typeof before.runningSince === 'string' && !Number.isNaN(Date.parse(before.runningSince)), 'when it started');
    r.set(B);   // the deploy writes the new stamp; this process has not restarted
    const after = await version(srv);
    assert.deepEqual([after.sha, after.deployed, after.running, after.restartPending], [B, B, A, true],
      'the stamp says B, the process answering loaded A, and the reply says so');
    assert.equal(after.runningSince, before.runningSince);
  } finally { await srv.stop(); fs.rmSync(r.dir, { recursive: true, force: true }); }
});

test('V2 after a restart, a process that started on the new stamp reports it as running', async () => {
  const r = root(B);
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [] }), staticDir: r.dir });
  try {
    const v = await version(srv);
    assert.deepEqual([v.sha, v.deployed, v.running, v.restartPending], [B, B, B, false]);
  } finally { await srv.stop(); fs.rmSync(r.dir, { recursive: true, force: true }); }
});

test('V3 a tree with no stamp: all null, and whether a restart is pending cannot be told', async () => {
  const r = root(null);
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [] }), staticDir: r.dir });
  try {
    const v = await version(srv);
    assert.deepEqual([v.sha, v.deployed, v.running, v.restartPending], [null, null, null, null]);
    r.set(A);
    const later = await version(srv);
    assert.deepEqual([later.sha, later.running, later.restartPending], [A, null, null], 'a process that started with no stamp cannot say whether it is the new code');
  } finally { await srv.stop(); fs.rmSync(r.dir, { recursive: true, force: true }); }
});
