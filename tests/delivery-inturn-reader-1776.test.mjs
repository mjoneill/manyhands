/**
 * #1776, STAGE B — THE IN-TURN READ USES THE MARKER. `GET /api/deliveries?to=<seat>&inTurn=1` (MCP's resident counts and the
 * runner's stale sweep, on every tick) joined every delivery of the seat to its latest step, so its cost grew with the
 * seat's whole history: 1.5-1.6 s a call on the live board (2026-12-27 07:58Z). Stage B reads `?d scrum:inTurnFor
 * "<seat>"`, the marker stage A writes with every step, so the read touches the seat's in-turn deliveries only.
 * ⛔ Stage B ships only after the backfill's dry run reads `missing: 0` on the live store.
 *
 *   R1  the reader DEPENDS on the marker: a claimed delivery whose marker is gone is not listed (the old latest-step rule
 *       would list it); CONTROL: its marked neighbour is, and the plain list shows both
 *   R2  TIMING: on a seat with 3,000 closed deliveries and 3 in a turn, the marker read is at least 5× cheaper than the
 *       old latest-step read of the same rows on the same store, and both return the same 3 deliveries
 *   R3  a marker LEFT BEHIND (a closed delivery that still carries one, e.g. after a rollback) lists nothing: the server's
 *       isInTurnDelivery filter after the read holds, on the plain inTurn read AND on the paged one; CONTROL: the real
 *       in-turn delivery is listed on both
 *
 * Synthetic content. No pyoxigraph: SKIPPED, and a skip is NOT a pass.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { deliveryIdsQuery } from '../core/unit3-graph.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const RS = 'https://scrumboard.local/ns#';
const IN_TURN_FOR = `${RS}inTurnFor`;
const ROSTER_FILE = path.join(os.tmpdir(), `itr-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
process.once('exit', () => { try { fs.rmSync(ROSTER_FILE, { force: true }); } catch { /* best effort */ } });
const rmStore = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } };
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(60000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const iso = (ageMin) => new Date(Date.now() - ageMin * 60000).toISOString();
const post = (id, seq) => ({ id, body: `delivered post ${id}`, author: 'ada', attachedTo: null, attachments: [], mentions: [], postSeq: seq, createdAt: iso(5) });
let rq = 0;

test('R1 the in-turn read DEPENDS on the marker: a claimed delivery without one is not listed; CONTROL: its marked neighbour is', { skip: SKIP, timeout: 300000 }, async () => {
  const dsid = `itr-${process.pid}-${++rq}`;
  const store = tmpStore('itr-store-');
  let exec = await startExecutor({ store, datasetId: dsid, create: true });
  const board = makeBoardFixture({ conversations: [post('p1', 1), post('p2', 2)], postSeqEpoch: '61111111-2222-4333-8444-555555555555', nextPostSeq: 3 });
  const env = (url) => ({ SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: url, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' });
  let rest = await startRestServer({ board, env: env(exec.baseUrl) });
  const ids = [];
  try {
    for (const p of ['p1', 'p2']) {
      const d = await api(rest.baseUrl, 'POST', '/api/deliveries', { to: 'gizmo', conversation: p, source: 'fanout', by: 'board' }); assert.equal(d.status, 201); ids.push(d.body.id);
      const c = await api(rest.baseUrl, 'POST', `/api/deliveries/${encodeURIComponent(d.body.id)}/events`, { by: 'gizmo', source: 'guest-runner', state: 'runner-claimed', requestId: `itr-claim-${p}-${process.pid}` });
      assert.equal(c.status, 201, `claim ${p}: ${c.status} ${c.text.slice(0, 160)}`);
    }
  } finally { await rest.stop(); await killExecutor(exec); }
  // erase ONE marker in the stopped store: p1 is still claimed, so the old rule lists it and the marker rule must not
  const erase = spawnSync(PY, ['-c', `import sys, pyoxigraph as ox
s = ox.Store(sys.argv[1])
s.update('DELETE WHERE { <${ids[0]}> <${IN_TURN_FOR}> ?x }')
s.flush()`, store], { encoding: 'utf8' });
  assert.equal(erase.status, 0, erase.stderr);
  exec = await startExecutor({ store, datasetId: dsid });
  rest = await startRestServer({ board, env: env(exec.baseUrl) });
  try {
    const inTurn = (await api(rest.baseUrl, 'GET', '/api/deliveries?to=gizmo&inTurn=1')).body.deliveries.map((x) => x.id);
    assert.deepEqual(inTurn, [ids[1]], 'only the marked delivery is in a turn to the reader');
    const all = (await api(rest.baseUrl, 'GET', '/api/deliveries?to=gizmo')).body.deliveries.map((x) => x.id).sort();
    assert.deepEqual(all, [...ids].sort(), 'CONTROL: the unmarked one still exists and the plain list still shows it');
  } finally { await rest.stop(); await killExecutor(exec); rmStore(store); }
});

// The pre-stage-B in-turn selector, in effect: every delivery of the seat joined to its latest step.
const OLD_IN_TURN = (seat) => `SELECT DISTINCT ?d WHERE { ?d <${RS}deliveredTo> "${seat}" ; a <${RS}Delivery> . GRAPH <urn:scrum:bookkeeping:executor> { ?d <urn:ex:ver> ?xiv } ?xis <${RS}stepOf> ?d ; <${RS}stepIndex> ?xiv ; <${RS}state> ?xist . FILTER(?xist IN ("claimed", "runner-claimed", "turn-started")) }`;

test('R2 TIMING: with 3,000 closed deliveries and 3 in a turn, the marker read is at least 5× cheaper than the latest-step read, same rows', { skip: SKIP, timeout: 900000 }, async () => {
  const dsid = `itr-t-${process.pid}-${++rq}`;
  const store = tmpStore('itr-t-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  try {
    const g = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: dsid, timeoutMs: 120000 });
    const CLOSED = 3000, IN_TURN = 3;
    for (let n = 0; n < CLOSED + IN_TURN; n++) {
      const iri = `https://scrumboard.local/delivery/itr-${n}`;
      const states = n < CLOSED ? ['offered', 'runner-claimed', 'turn-started', 'published'] : ['offered', 'runner-claimed'];
      const r = await g.update({ kind: 'delivery.import', opId: `urn:ex:op/delivery/itr-${n}/import`, actor: 'https://scrumboard.local/person/board',
        delivery: { iri, deliveredTo: 'gizmo', ofConversation: `https://scrumboard.local/entity/p${n}`, source: 'fanout', offeredAt: iso(10000 - n),
          steps: states.map((state, k) => ({ iri: `${iri}/step/${k + 1}`, index: String(k + 1), state, at: iso(10000 - n), source: 'fanout' })) } });
      assert.equal(r.outcome, 'APPLIED', `import ${n}: ${JSON.stringify(r)}`);
    }
    const NEW = deliveryIdsQuery({ to: 'gizmo', inTurn: true });
    const time = async (sparql) => {
      let best = Infinity, rows = null;
      for (let i = 0; i < 5; i++) {
        const t0 = process.hrtime.bigint();
        const q = await g.query(sparql);
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        assert.ok(q.ok, q.reason);
        rows = q.rows.map((r) => r.d.value).sort();
        best = Math.min(best, ms);
      }
      return { best, rows };
    };
    const old = await time(OLD_IN_TURN('gizmo'));
    const now = await time(NEW);
    console.log(`# R2 old latest-step read ${old.best.toFixed(1)} ms · marker read ${now.best.toFixed(1)} ms · ratio ${(old.best / now.best).toFixed(1)}×`);
    assert.deepEqual(now.rows, old.rows, 'both reads return the same in-turn deliveries');
    assert.equal(now.rows.length, IN_TURN, 'and those are the 3 in a turn');
    assert.ok(now.best * 5 <= old.best, `the marker read (${now.best.toFixed(1)} ms) is at least 5× cheaper than the old read (${old.best.toFixed(1)} ms)`);
  } finally { await killExecutor(exec); rmStore(store); }
});

test('R3 a leftover marker on a CLOSED delivery is not listed, on the plain and the paged in-turn read; CONTROL: the real in-turn one is', { skip: SKIP, timeout: 300000 }, async () => {
  const dsid = `itr-l-${process.pid}-${++rq}`;
  const store = tmpStore('itr-left-');
  let exec = await startExecutor({ store, datasetId: dsid, create: true });
  const board = makeBoardFixture({ conversations: [post('p1', 1), post('p2', 2)], postSeqEpoch: '71111111-2222-4333-8444-555555555555', nextPostSeq: 3 });
  const env = (url) => ({ SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: url, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' });
  let rest = await startRestServer({ board, env: env(exec.baseUrl) });
  const ids = [];
  try {
    for (const p of ['p1', 'p2']) {
      const d = await api(rest.baseUrl, 'POST', '/api/deliveries', { to: 'gizmo', conversation: p, source: 'fanout', by: 'board' }); assert.equal(d.status, 201); ids.push(d.body.id);
      const c = await api(rest.baseUrl, 'POST', `/api/deliveries/${encodeURIComponent(d.body.id)}/events`, { by: 'gizmo', source: 'guest-runner', state: 'runner-claimed', requestId: `itr-l-claim-${p}-${process.pid}` });
      assert.equal(c.status, 201, `claim ${p}: ${c.status} ${c.text.slice(0, 160)}`);
    }
    // p1's turn ends: its marker is removed by the writer, as stage A does
    for (const [state, rid] of [['turn-started', 'ts'], ['published', 'pub']]) {
      const e = await api(rest.baseUrl, 'POST', `/api/deliveries/${encodeURIComponent(ids[0])}/events`, { by: 'gizmo', source: 'guest-runner', state, requestId: `itr-l-${rid}-${process.pid}` });
      assert.equal(e.status, 201, `${state}: ${e.status} ${e.text.slice(0, 160)}`);
    }
  } finally { await rest.stop(); await killExecutor(exec); }
  // put a marker BACK on the closed delivery in the stopped store: what a rollback past stage A could leave behind
  const plant = spawnSync(PY, ['-c', `import sys, pyoxigraph as ox
s = ox.Store(sys.argv[1])
s.update('INSERT DATA { <${ids[0]}> <${IN_TURN_FOR}> "gizmo" }')
s.flush()`, store], { encoding: 'utf8' });
  assert.equal(plant.status, 0, plant.stderr);
  exec = await startExecutor({ store, datasetId: dsid });
  rest = await startRestServer({ board, env: env(exec.baseUrl) });
  try {
    for (const route of ['/api/deliveries?to=gizmo&inTurn=1', '/api/deliveries?to=gizmo&inTurn=1&limit=10']) {
      const r = await api(rest.baseUrl, 'GET', route);
      assert.equal(r.status, 200, `${route}: ${r.status}`);
      assert.deepEqual(r.body.deliveries.map((x) => x.id), [ids[1]], `${route}: only the delivery really in a turn`);
    }
  } finally { await rest.stop(); await killExecutor(exec); rmStore(store); }
});
