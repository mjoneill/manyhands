/**
 * #2380 (1) — THE BACKFILL: deliveries written before stage A carry no `scrum:openFor` marker. The script marks every one
 * the drain would take (isOpenDelivery on its steps; the SPARQL's offered/queued/failed rule only picks candidates), so the
 * drift count it prints can read 0 once the live writer is closing dead deliveries. It ONLY ADDS: each mark is guarded on the
 * delivery's version, its latest step's state and the absence of a marker, so a step that lands between the read and the
 * write turns that mark into PRECONDITION_FAILED instead of a stale marker.
 *
 *   B1  --dry-run counts what it would add and writes nothing (this count is the drift instrument)
 *   B2  --apply marks exactly the offered and failed deliveries; claimed and published stay unmarked
 *   B3  a second --apply finds nothing missing and adds nothing (idempotent)
 *   B4  a mark written against a stale version is PRECONDITION_FAILED and adds no marker
 *   B5  the count is EXACT (isOpenDelivery): a delivery the new writer closed by fail-fast or out of tries is not "missing"
 *
 * Pre-stage-A history is made the only way it can exist: the executor is stopped and the markers are deleted from its store
 * directly, then it is restarted on the same store. Synthetic content. No pyoxigraph: SKIPPED, and a skip is NOT a pass.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, PY, ROOT, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { createGraphClient } from '../core/graph-client.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const OPEN_FOR = 'https://scrumboard.local/ns#openFor';
const SCRIPT = path.join(ROOT, 'scripts', 'backfill-open-marker-2380.mjs');
const ROSTER_FILE = path.join(os.tmpdir(), `omb-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
process.once('exit', () => { try { fs.rmSync(ROSTER_FILE, { force: true }); } catch { /* best effort */ } });
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(40000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const post = (id, seq) => ({ id, body: `delivered post ${id}`, author: 'ada', attachedTo: null, attachments: [], mentions: [], postSeq: seq, createdAt: new Date().toISOString() });
let rq = 0; const RID = (tag) => `omb-${tag}-${process.pid}-${Date.now().toString(36)}-${++rq}`.slice(0, 64);
const step = (base, id, state) => api(base, 'POST', `/api/deliveries/${encodeURIComponent(id)}/events`, { by: 'gizmo', source: 'guest-runner', state, requestId: RID(state) });
const runScript = (args) => new Promise((resolve) => {
  const p = spawn(process.execPath, [SCRIPT, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
  p.on('close', (status) => resolve({ status, out, err, report: (() => { try { return JSON.parse(out.trim().split('\n').at(-1)); } catch { return null; } })() }));
});

/** Build history with stage A, then erase its markers, so the store looks as it did before stage A shipped. */
async function preStageA() {
  const dsid = `omb-${process.pid}-${++rq}`;
  const store = tmpStore('omb-store-');
  let exec = await startExecutor({ store, datasetId: dsid, create: true });
  const board = makeBoardFixture({ conversations: [1, 2, 3, 4].map((n) => post(`p${n}`, n)), postSeqEpoch: '31111111-2222-4333-8444-555555555555', nextPostSeq: 5 });
  const rest = await startRestServer({ board, env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' } });
  const ids = {};
  try {
    for (const n of [1, 2, 3, 4]) {
      const d = await api(rest.baseUrl, 'POST', '/api/deliveries', { to: 'gizmo', conversation: `p${n}`, source: 'fanout', by: 'board' });
      assert.equal(d.status, 201, `CONTROL setup: create p${n} (${d.status} ${d.text.slice(0, 160)})`); ids[`p${n}`] = d.body.id;
    }
    const must = async (id, state) => { const r = await step(rest.baseUrl, id, state); assert.equal(r.status, 201, `${state}: ${r.status} ${r.text.slice(0, 160)}`); };
    await must(ids.p2, 'runner-claimed');                                                                // claimed
    for (const s of ['runner-claimed', 'turn-started', 'published']) await must(ids.p3, s);              // published
    for (const s of ['runner-claimed', 'failed']) await must(ids.p4, s);                                 // failed, tries left
  } finally { await rest.stop(); await killExecutor(exec); }
  const erase = spawnSync(PY, ['-c', `import sys, pyoxigraph as ox
s = ox.Store(sys.argv[1])
s.update('DELETE WHERE { ?d <${OPEN_FOR}> ?x }')
print(len(list(s.quads_for_pattern(None, ox.NamedNode('${OPEN_FOR}'), None))))
s.flush()`, store], { encoding: 'utf8' });
  assert.equal(erase.status, 0, `the markers could be erased from the stopped store: ${erase.stderr}`);
  assert.equal(erase.stdout.trim(), '0', 'CONTROL: no marker is left, so this store looks like pre-stage-A history');
  exec = await startExecutor({ store, datasetId: dsid });
  const g = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: dsid, timeoutMs: 30000 });
  const marked = async () => {
    const q = await g.query(`SELECT ?d WHERE { ?d <${OPEN_FOR}> "gizmo" }`);
    assert.ok(q.ok, `the marker read answers: ${q.reason}`);
    return q.rows.map((r) => r.d.value).sort();
  };
  return { exec, dsid, ids, g, marked, args: ['--executor', exec.baseUrl, '--dataset', dsid],
    stop: async () => { await killExecutor(exec); try { fs.rmSync(store, { recursive: true, force: true }); } catch { /* best effort */ } } };
}

test('B1–B3 the backfill: --dry-run counts and writes nothing; --apply marks offered and failed only; a re-run adds nothing', { skip: SKIP, timeout: 300000 }, async () => {
  const w = await preStageA();
  try {
    const dry = await runScript(w.args);
    assert.equal(dry.status, 0, `dry run exits 0: ${dry.err}`);
    assert.equal(dry.report?.mode, 'dry-run', dry.out);
    assert.equal(dry.report?.missing, 2, `B1 the offered one and the failed one are missing a marker: ${dry.out}`);
    assert.deepEqual(await w.marked(), [], 'B1 and a dry run wrote nothing');

    const run = await runScript([...w.args, '--apply']);
    assert.equal(run.status, 0, `apply exits 0: ${run.err}`);
    assert.equal(run.report?.added, 2, `B2 two markers added: ${run.out}`);
    assert.deepEqual(await w.marked(), [w.ids.p1, w.ids.p4].sort(), 'B2 exactly the offered and the failed delivery carry the marker');

    const again = await runScript([...w.args, '--apply']);
    assert.equal(again.status, 0, `re-run exits 0: ${again.err}`);
    assert.deepEqual({ missing: again.report?.missing, added: again.report?.added }, { missing: 0, added: 0 }, `B3 idempotent: ${again.out}`);
  } finally { await w.stop(); }
});

test('B4 a mark written against a stale version is PRECONDITION_FAILED and adds no marker', { skip: SKIP, timeout: 300000 }, async () => {
  const w = await preStageA();
  try {
    // p2 was offered at version 1 and claimed at version 2: a mark computed from the version-1 read is stale
    const suffix = w.ids.p2.split('/').pop();
    const stale = await w.g.update({ kind: 'delivery.markOpen', opId: `urn:ex:op/delivery/${suffix}/mark-open/1`, actor: 'https://scrumboard.local/person/board',
      target: w.ids.p2, seat: 'gizmo', version: '1' });
    assert.equal(stale.outcome, 'PRECONDITION_FAILED', `a step landed since that read: ${JSON.stringify(stale)}`);
    assert.deepEqual(await w.marked(), [], 'and no marker was added');
    // CONTROL: the same write for an offered delivery at its current version applies
    const s1 = w.ids.p1.split('/').pop();
    const ok = await w.g.update({ kind: 'delivery.markOpen', opId: `urn:ex:op/delivery/${s1}/mark-open/1`, actor: 'https://scrumboard.local/person/board',
      target: w.ids.p1, seat: 'gizmo', version: '1' });
    assert.equal(ok.outcome, 'APPLIED', `CONTROL: an offered delivery at its current version is marked: ${JSON.stringify(ok)}`);
    assert.deepEqual(await w.marked(), [w.ids.p1]);
  } finally { await w.stop(); }
});

test('B5 the drift count is EXACT: a delivery the NEW writer closed by fail-fast or by its third failed claim is not "missing", and --apply does not mark it', { skip: SKIP, timeout: 300000 }, async () => {
  const dsid = `omb-${process.pid}-${++rq}`;
  const store = tmpStore('omb-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const board = makeBoardFixture({ conversations: [1, 2, 3].map((n) => post(`p${n}`, n)), postSeqEpoch: '41111111-2222-4333-8444-555555555555', nextPostSeq: 4 });
  const rest = await startRestServer({ board, env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' } });
  try {
    const ids = [];
    for (const n of [1, 2, 3]) { const d = await api(rest.baseUrl, 'POST', '/api/deliveries', { to: 'gizmo', conversation: `p${n}`, source: 'fanout', by: 'board' }); assert.equal(d.status, 201); ids.push(d.body.id); }
    const must = async (id, state, extra = {}) => { const r = await api(rest.baseUrl, 'POST', `/api/deliveries/${encodeURIComponent(id)}/events`, { by: 'gizmo', source: 'guest-runner', state, requestId: RID(state), ...extra }); assert.equal(r.status, 201, `${state}: ${r.text.slice(0, 160)}`); };
    await must(ids[0], 'runner-claimed'); await must(ids[0], 'failed', { reason: 'fail-fast' });          // dead: fail-fast
    for (let i = 0; i < 3; i++) { await must(ids[1], 'runner-claimed'); await must(ids[1], 'failed'); }  // dead: out of tries
    await must(ids[2], 'runner-claimed'); await must(ids[2], 'failed');                                   // CONTROL: open, marked by the writer
    const args = ['--executor', exec.baseUrl, '--dataset', dsid];
    const dry = await runScript(args);
    assert.equal(dry.status, 0, dry.err);
    assert.equal(dry.report?.missing, 0, `nothing the drain could take is unmarked, so the drift reads 0: ${dry.out}`);
    const run = await runScript([...args, '--apply']);
    assert.equal(run.report?.added, 0, `and --apply marks neither dead delivery: ${run.out}`);
    const g = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: dsid, timeoutMs: 30000 });
    const q = await g.query(`SELECT ?d WHERE { ?d <${OPEN_FOR}> "gizmo" }`);
    assert.deepEqual(q.rows.map((r) => r.d.value), [ids[2]], 'CONTROL: only the open one carries a marker');
  } finally { await rest.stop(); await killExecutor(exec); try { fs.rmSync(store, { recursive: true, force: true }); } catch { /* best effort */ } }
});
