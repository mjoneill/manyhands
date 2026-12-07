/**
 * #2246 (a) — a run can be a CLAIM: created with a `claimKey`, its id derived from that key, so only one run can exist
 * per key, and it carries a state that moves only forward. The deploy gate (c) claims `<card>:<digest>` before it acts.
 *
 * The PO's ruling on card #2246 (2026-12-06), with its review folded in: claim BEFORE
 * the act; exactly one claim under overlapping attempts, verified against the executor's write path; a second process
 * after a restart is refused too; `unknown` is recovered by a person, never retried.
 *
 * ROWS (each script runs with the document, and again with the collections unit on a real executor)
 *   C1  a claim: 201, state `claimed`, the claimKey echoed, and the id derived from the key (stable, not random)
 *   C2  OVERLAPPING claims on one key: exactly one 201 and one 409; the 409 names the existing run, its state and its key;
 *       one run with that key exists after (and, unit on, one subject in the executor's store)
 *   C3  across a REST restart (unit on): the second process refuses the same key with 409
 *   C4  forward only: claimed → succeeded is 200 and stamps who and when; a settled run refuses any further move (409);
 *       claimed → unknown is 200, and unknown → failed needs a person's note; a bad state is 400
 *   C5  CONTROL: a run with no claimKey is created as before (random id, no state), twice is two runs, and it cannot be
 *       moved through states (400)
 *   C6  TWO REST PROCESSES on one executor (unit on), claiming one key at once: each process's write lock is its own, so
 *       only the executor's fresh-subject guard can refuse the twin. Exactly one 201 and one 409; one subject.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const ROSTER_FILE = path.join(os.tmpdir(), `rc2246-roster-${process.pid}.json`);
after(() => fs.rmSync(ROSTER_FILE, { force: true }));
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' } } }));
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(40000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const SHA = () => crypto.randomBytes(20).toString('hex');
const keyOf = (card, sha) => `${card}:deploy:prod@${sha}`;
const claim = (base, claimKey, by = 'ada') => api(base, 'POST', '/api/runs', { op: 'deploy', by, claimKey });
const withKey = async (base, claimKey) => (await api(base, 'GET', '/api/runs')).body.filter((r) => r.claimKey === claimKey);
const patch = (base, id, body) => api(base, 'PATCH', `/api/runs/${encodeURIComponent(id)}`, body);

async function unitOff(body) {
  const rest = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try { return await body({ base: rest.baseUrl }); } finally { await rest.stop(); }
}
function unitEnv(exec, dsid) {
  return { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1' };
}
async function unitOn(body, dsid = `rc2246-${process.pid}`) {
  const store = tmpStore('rc2246-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  let rest = await startRestServer({ board: makeBoardFixture(), env: unitEnv(exec, dsid) });
  const restart = async () => { await rest.stop(); rest = await startRestServer({ board: makeBoardFixture(), env: unitEnv(exec, dsid) }); return rest.baseUrl; };
  try { return await body({ base: rest.baseUrl, exec, restart }); } finally { await rest.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
}
/** How many subjects in the executor's store carry this claimKey literal. */
async function subjectsWithKey(exec, claimKey) {
  const q = `SELECT DISTINCT ?s WHERE { { ?s ?p ${JSON.stringify(claimKey)} } UNION { GRAPH ?g { ?s ?p ${JSON.stringify(claimKey)} } } }`;
  const res = await fetch(`${exec.baseUrl}/query`, { method: 'POST', headers: { 'content-type': 'application/sparql-query' }, body: q, signal: AbortSignal.timeout(30000) });
  assert.equal(res.status, 200);
  return (await res.json()).results.bindings.length;
}

async function c1(base) {
  const k = keyOf(9, SHA());
  const r = await claim(base, k);
  assert.equal(r.status, 201, r.text);
  assert.equal(r.body.state, 'claimed');
  assert.equal(r.body.claimKey, k);
  const id = `https://scrumboard.local/activity/run-${crypto.createHash('sha256').update(k).digest('hex').slice(0, 40)}`;
  assert.equal(r.body.id, id, 'the id is derived from the claim key');
}
async function c2(base, exec) {
  for (let round = 0; round < 5; round++) {
    const k = keyOf(10 + round, SHA());
    const both = await Promise.all([claim(base, k, 'ada'), claim(base, k, 'gizmo')]);
    const statuses = both.map((r) => r.status).sort();
    assert.deepEqual(statuses, [201, 409], `round ${round}: ${both.map((r) => r.text).join(' | ')}`);
    const refused = both.find((r) => r.status === 409).body;
    const won = both.find((r) => r.status === 201).body;
    assert.equal(refused.run?.id, won.id, 'the refusal names the run that holds the claim');
    assert.equal(refused.run?.state, 'claimed');
    assert.equal(refused.run?.claimKey, k);
    assert.match(refused.error, new RegExp(k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the refusal names the key it expected');
    assert.equal((await withKey(base, k)).length, 1, 'one run holds the key');
    if (exec) assert.equal(await subjectsWithKey(exec, k), 1, 'one subject in the executor\'s store');
  }
}
async function c4(base) {
  const k = keyOf(20, SHA());
  const id = (await claim(base, k)).body.id;
  const ok = await patch(base, id, { by: 'ada', state: 'succeeded' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.state, 'succeeded');
  assert.ok(ok.body.endedAt, 'the end is stamped');
  assert.equal(ok.body.settledBy, 'ada');
  for (const state of ['failed', 'claimed', 'unknown', 'succeeded']) {
    assert.equal((await patch(base, id, { by: 'ada', state })).status, 409, `succeeded → ${state} must be refused`);
  }
  const k2 = keyOf(21, SHA());
  const id2 = (await claim(base, k2)).body.id;
  assert.equal((await patch(base, id2, { by: 'ada', state: 'unknown' })).status, 200);
  const noNote = await patch(base, id2, { by: 'gizmo', state: 'failed' });
  assert.equal(noNote.status, 400, 'an unknown outcome is settled only with a person\'s note of what they checked');
  assert.match(noNote.body.error, /note/);
  const settled = await patch(base, id2, { by: 'gizmo', state: 'failed', note: 'checked /api/version: the old sha is still live' });
  assert.equal(settled.status, 200, settled.text);
  assert.equal(settled.body.state, 'failed');
  assert.equal(settled.body.note, 'checked /api/version: the old sha is still live');
  const k3 = keyOf(22, SHA());
  const id3 = (await claim(base, k3)).body.id;
  assert.equal((await patch(base, id3, { by: 'ada', state: 'done' })).status, 400);
  assert.equal((await patch(base, id3, { state: 'succeeded' })).status, 400, 'a move needs `by`');
}
async function c5(base) {
  const a = await api(base, 'POST', '/api/runs', { op: 'research', by: 'ada' });
  const b = await api(base, 'POST', '/api/runs', { op: 'research', by: 'ada' });
  assert.deepEqual([a.status, b.status], [201, 201]);
  assert.notEqual(a.body.id, b.body.id);
  assert.equal(a.body.state ?? null, null);
  assert.equal(a.body.claimKey ?? null, null);
  assert.equal((await patch(base, a.body.id, { by: 'ada', state: 'succeeded' })).status, 400, 'a run that never claimed has no states');
}

test('#2246 C1 a claim is a run whose id is derived from its key (document)', () => unitOff(({ base }) => c1(base)));
test('#2246 C1 a claim is a run whose id is derived from its key (unit on)', { skip: SKIP }, () => unitOn(({ base }) => c1(base)));
test('#2246 C2 overlapping claims on one key: exactly one wins (document)', () => unitOff(({ base }) => c2(base, null)));
test('#2246 C2 overlapping claims on one key: exactly one wins, one subject in the executor (unit on)', { skip: SKIP }, () => unitOn(({ base, exec }) => c2(base, exec)));
test('#2246 C3 a claim survives a REST restart: the new process refuses the same key (unit on)', { skip: SKIP }, () => unitOn(async ({ base, exec, restart }) => {
  const k = keyOf(30, SHA());
  assert.equal((await claim(base, k)).status, 201);
  const base2 = await restart();
  const again = await claim(base2, k, 'gizmo');
  assert.equal(again.status, 409, again.text);
  assert.equal(again.body.run?.claimKey, k);
  assert.equal(await subjectsWithKey(exec, k), 1);
}));
test('#2246 C4 a claim moves only forward, and unknown is settled by a person with a note (document)', () => unitOff(({ base }) => c4(base)));
test('#2246 C4 a claim moves only forward, and unknown is settled by a person with a note (unit on)', { skip: SKIP }, () => unitOn(({ base }) => c4(base)));
test('#2246 C5 CONTROL: a run without a claimKey is unchanged and has no states (document)', () => unitOff(({ base }) => c5(base)));
test('#2246 C5 CONTROL: a run without a claimKey is unchanged and has no states (unit on)', { skip: SKIP }, () => unitOn(({ base }) => c5(base)));
test('#2246 C6 two REST processes on one executor, claiming one key at once: the executor lets exactly one win (unit on)', { skip: SKIP }, async () => {
  const dsid = `rc2246-two-${process.pid}`;
  const store = tmpStore('rc2246-two-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const restA = await startRestServer({ board: makeBoardFixture(), env: unitEnv(exec, dsid) });
  const restB = await startRestServer({ board: makeBoardFixture(), env: unitEnv(exec, dsid) });
  try {
    for (let round = 0; round < 5; round++) {
      const k = keyOf(40 + round, SHA());
      const both = await Promise.all([claim(restA.baseUrl, k, 'ada'), claim(restB.baseUrl, k, 'gizmo')]);
      assert.deepEqual(both.map((r) => r.status).sort(), [201, 409], `round ${round}: ${both.map((r) => r.text).join(' | ')}`);
      assert.equal(both.find((r) => r.status === 409).body.run?.claimKey, k, 'the refusal names the claim it found');
      assert.equal(await subjectsWithKey(exec, k), 1, 'one subject in the executor\'s store');
    }
  } finally { await restA.stop(); await restB.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
});
