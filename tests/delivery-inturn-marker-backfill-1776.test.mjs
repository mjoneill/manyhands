/**
 * #1776 — THE IN-TURN BACKFILL: deliveries written before stage A carry no `scrum:inTurnFor`. The script marks every one
 * whose latest step is in a turn, and its dry run counts them (the drift instrument stage B waits on). It ONLY ADDS, each
 * mark guarded on the delivery's version, that version's step being in a turn and no marker yet.
 *
 *   B1  --dry-run counts what it would add and writes nothing
 *   B2  --apply marks exactly the claimed and the started deliveries; offered and published stay unmarked
 *   B3  a second --apply finds nothing missing and adds nothing (idempotent)
 *   B4  a mark written against a stale version is PRECONDITION_FAILED and adds no marker; at the current version it applies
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
const IN_TURN_FOR = 'https://scrumboard.local/ns#inTurnFor';
const SCRIPT = path.join(ROOT, 'scripts', 'backfill-inturn-marker-1776.mjs');
const ROSTER_FILE = path.join(os.tmpdir(), `itb-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
process.once('exit', () => { try { fs.rmSync(ROSTER_FILE, { force: true }); } catch { /* best effort */ } });
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(40000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const post = (id, seq) => ({ id, body: `delivered post ${id}`, author: 'ada', attachedTo: null, attachments: [], mentions: [], postSeq: seq, createdAt: new Date().toISOString() });
let rq = 0; const RID = (tag) => `itb-${tag}-${process.pid}-${Date.now().toString(36)}-${++rq}`.slice(0, 64);
const step = (base, id, state) => api(base, 'POST', `/api/deliveries/${encodeURIComponent(id)}/events`, { by: 'gizmo', source: 'guest-runner', state, requestId: RID(state) });
const runScript = (args) => new Promise((resolve) => {
  const p = spawn(process.execPath, [SCRIPT, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
  p.on('close', (status) => resolve({ status, out, err, report: (() => { try { return JSON.parse(out.trim().split('\n').at(-1)); } catch { return null; } })() }));
});

/** Build history with stage A, then erase its markers, so the store looks as it did before stage A shipped. */
async function preStageA() {
  const dsid = `itb-${process.pid}-${++rq}`;
  const store = tmpStore('itb-store-');
  let exec = await startExecutor({ store, datasetId: dsid, create: true });
  const board = makeBoardFixture({ conversations: [1, 2, 3, 4].map((n) => post(`p${n}`, n)), postSeqEpoch: '41111111-2222-4333-8444-555555555555', nextPostSeq: 5 });
  const rest = await startRestServer({ board, env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' } });
  const ids = {};
  try {
    for (const n of [1, 2, 3, 4]) {
      const d = await api(rest.baseUrl, 'POST', '/api/deliveries', { to: 'gizmo', conversation: `p${n}`, source: 'fanout', by: 'board' });
      assert.equal(d.status, 201, `CONTROL setup: create p${n} (${d.status} ${d.text.slice(0, 160)})`); ids[`p${n}`] = d.body.id;
    }
    const must = async (id, state) => { const r = await step(rest.baseUrl, id, state); assert.equal(r.status, 201, `${state}: ${r.status} ${r.text.slice(0, 160)}`); };
    await must(ids.p2, 'runner-claimed');                                                                // claimed: in a turn
    for (const s of ['runner-claimed', 'turn-started', 'published']) await must(ids.p3, s);              // published
    for (const s of ['runner-claimed', 'turn-started']) await must(ids.p4, s);                           // started: in a turn
  } finally { await rest.stop(); await killExecutor(exec); }
  const erase = spawnSync(PY, ['-c', `import sys, pyoxigraph as ox
s = ox.Store(sys.argv[1])
s.update('DELETE WHERE { ?d <${IN_TURN_FOR}> ?x }')
print(len(list(s.quads_for_pattern(None, ox.NamedNode('${IN_TURN_FOR}'), None))))
s.flush()`, store], { encoding: 'utf8' });
  assert.equal(erase.status, 0, `the markers could be erased from the stopped store: ${erase.stderr}`);
  assert.equal(erase.stdout.trim(), '0', 'CONTROL: no marker is left, so this store looks like pre-stage-A history');
  exec = await startExecutor({ store, datasetId: dsid });
  const g = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: dsid, timeoutMs: 30000 });
  const marked = async () => {
    const q = await g.query(`SELECT ?d WHERE { ?d <${IN_TURN_FOR}> "gizmo" }`);
    assert.ok(q.ok, `the marker read answers: ${q.reason}`);
    return q.rows.map((r) => r.d.value).sort();
  };
  return { exec, dsid, ids, g, marked, args: ['--executor', exec.baseUrl, '--dataset', dsid],
    stop: async () => { await killExecutor(exec); try { fs.rmSync(store, { recursive: true, force: true }); } catch { /* best effort */ } } };
}


test('B1–B3 the backfill: --dry-run counts and writes nothing; --apply marks claimed and started only; a re-run adds nothing', { skip: SKIP, timeout: 300000 }, async () => {
  const w = await preStageA();
  try {
    const dry = await runScript(w.args);
    assert.equal(dry.status, 0, `dry run exits 0: ${dry.err}`);
    assert.equal(dry.report?.mode, 'dry-run', dry.out);
    assert.equal(dry.report?.missing, 2, `B1 the claimed one and the started one are missing a marker: ${dry.out}`);
    assert.deepEqual(await w.marked(), [], 'B1 and a dry run wrote nothing');

    const run = await runScript([...w.args, '--apply']);
    assert.equal(run.status, 0, `apply exits 0: ${run.err}`);
    assert.equal(run.report?.added, 2, `B2 two markers added: ${run.out}`);
    assert.deepEqual(await w.marked(), [w.ids.p2, w.ids.p4].sort(), 'B2 exactly the claimed and the started delivery carry the marker');

    const again = await runScript([...w.args, '--apply']);
    assert.equal(again.status, 0, `re-run exits 0: ${again.err}`);
    assert.deepEqual({ missing: again.report?.missing, added: again.report?.added }, { missing: 0, added: 0 }, `B3 idempotent: ${again.out}`);
  } finally { await w.stop(); }
});

test('B4 a mark written against a stale version is PRECONDITION_FAILED and adds no marker', { skip: SKIP, timeout: 300000 }, async () => {
  const w = await preStageA();
  try {
    // p4 was claimed at version 2 and started at version 3: a mark computed from the version-2 read is stale
    const s4 = w.ids.p4.split('/').pop();
    const stale = await w.g.update({ kind: 'delivery.markInTurn', opId: `urn:ex:op/delivery/${s4}/mark-in-turn/2`, actor: 'https://scrumboard.local/person/board',
      target: w.ids.p4, seat: 'gizmo', version: '2' });
    assert.equal(stale.outcome, 'PRECONDITION_FAILED', `a step landed since that read: ${JSON.stringify(stale)}`);
    assert.deepEqual(await w.marked(), [], 'and no marker was added');
    // an offered delivery is not in a turn: the mark's guard refuses it at its own version too
    const s1 = w.ids.p1.split('/').pop();
    const offered = await w.g.update({ kind: 'delivery.markInTurn', opId: `urn:ex:op/delivery/${s1}/mark-in-turn/1`, actor: 'https://scrumboard.local/person/board',
      target: w.ids.p1, seat: 'gizmo', version: '1' });
    assert.equal(offered.outcome, 'PRECONDITION_FAILED', `an offered delivery is never marked in a turn: ${JSON.stringify(offered)}`);
    // CONTROL: the same write for the started delivery at its current version applies
    const ok = await w.g.update({ kind: 'delivery.markInTurn', opId: `urn:ex:op/delivery/${s4}/mark-in-turn/3`, actor: 'https://scrumboard.local/person/board',
      target: w.ids.p4, seat: 'gizmo', version: '3' });
    assert.equal(ok.outcome, 'APPLIED', `CONTROL: a started delivery at its current version is marked: ${JSON.stringify(ok)}`);
    assert.deepEqual(await w.marked(), [w.ids.p4]);
  } finally { await w.stop(); }
});
