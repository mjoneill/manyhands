/**
 * #2380 (1), STAGE B — THE OPEN READ USES THE MARKER. `GET /api/deliveries?open=1` used to join every delivery of the seat
 * to its latest step (the bookkeeping version, then the step at that index), so its cost grew with the seat's whole
 * history: ~7 s at the executor for a seat with ~36,000 deliveries (measured 2026-12-15). Stage B reads
 * `?d scrum:openFor "<seat>"`, the marker stage A writes with every step, so the read is the seat's OPEN deliveries only.
 * Stage B ships only after the backfill's --dry-run reads `missing: 0` on the live store.
 *
 *   R1  the reader DEPENDS on the marker: an offered delivery whose marker is gone is not listed (it would be, by the old
 *       latest-step rule); CONTROL: its marked neighbour is
 *   R2  TIMING: on a seat with 3,000 closed deliveries and 3 open ones, the marker read is at least 5× cheaper than the
 *       old latest-step read of the same rows on the same store, and both return the same 3 deliveries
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
import { deliveryPageQuery } from '../core/unit3-graph.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const RS = 'https://scrumboard.local/ns#';
const OPEN_FOR = `${RS}openFor`;
const ROSTER_FILE = path.join(os.tmpdir(), `omr-roster-${process.pid}.json`);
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

test('R1 the open read DEPENDS on the marker: an offered delivery without one is not listed; CONTROL: its marked neighbour is', { skip: SKIP, timeout: 300000 }, async () => {
  const dsid = `omr-${process.pid}-${++rq}`;
  const store = tmpStore('omr-store-');
  let exec = await startExecutor({ store, datasetId: dsid, create: true });
  const board = makeBoardFixture({ conversations: [post('p1', 1), post('p2', 2)], postSeqEpoch: '51111111-2222-4333-8444-555555555555', nextPostSeq: 3 });
  const env = (url) => ({ SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: url, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' });
  let rest = await startRestServer({ board, env: env(exec.baseUrl) });
  const ids = [];
  try {
    for (const p of ['p1', 'p2']) { const d = await api(rest.baseUrl, 'POST', '/api/deliveries', { to: 'gizmo', conversation: p, source: 'fanout', by: 'board' }); assert.equal(d.status, 201); ids.push(d.body.id); }
  } finally { await rest.stop(); await killExecutor(exec); }
  // erase ONE marker in the stopped store: p1 is still offered, so the old rule lists it and the marker rule must not
  const erase = spawnSync(PY, ['-c', `import sys, pyoxigraph as ox
s = ox.Store(sys.argv[1])
s.update('DELETE WHERE { <${ids[0]}> <${OPEN_FOR}> ?x }')
s.flush()`, store], { encoding: 'utf8' });
  assert.equal(erase.status, 0, erase.stderr);
  exec = await startExecutor({ store, datasetId: dsid });
  rest = await startRestServer({ board, env: env(exec.baseUrl) });
  try {
    const open = (await api(rest.baseUrl, 'GET', '/api/deliveries?to=gizmo&open=1')).body.deliveries.map((x) => x.id);
    assert.deepEqual(open, [ids[1]], 'only the marked delivery is open to the reader');
    const all = (await api(rest.baseUrl, 'GET', '/api/deliveries?to=gizmo')).body.deliveries.map((x) => x.id).sort();
    assert.deepEqual(all, [...ids].sort(), 'CONTROL: the unmarked one still exists and the plain list still shows it');
  } finally { await rest.stop(); await killExecutor(exec); rmStore(store); }
});

// The pre-stage-B open selector, verbatim in effect: every delivery of the seat joined to its latest step.
const OLD_OPEN = (seat) => `SELECT ?d ?oa WHERE { ?d <${RS}deliveredTo> "${seat}" ; a <${RS}Delivery> . GRAPH <urn:scrum:bookkeeping:executor> { ?d <urn:ex:ver> ?xv } ?xls <${RS}stepOf> ?d ; <${RS}stepIndex> ?xv ; <${RS}state> ?xst . FILTER(?xst IN ("offered", "queued", "failed")) ?d <${RS}offeredAt> ?oa . } ORDER BY ?oa STR(?d) LIMIT 1001`;

test('R2 TIMING: with 3,000 closed deliveries and 3 open, the marker read is at least 5× cheaper than the latest-step read, same rows', { skip: SKIP, timeout: 900000 }, async () => {
  const dsid = `omr-t-${process.pid}-${++rq}`;
  const store = tmpStore('omr-t-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  try {
    const g = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: dsid, timeoutMs: 120000 });
    const CLOSED = 3000, OPEN = 3;
    for (let n = 0; n < CLOSED + OPEN; n++) {
      const iri = `https://scrumboard.local/delivery/omr-${n}`;
      const states = n < CLOSED ? ['offered', 'runner-claimed', 'turn-started', 'published'] : ['offered'];
      const r = await g.update({ kind: 'delivery.import', opId: `urn:ex:op/delivery/omr-${n}/import`, actor: 'https://scrumboard.local/person/board',
        delivery: { iri, deliveredTo: 'gizmo', ofConversation: `https://scrumboard.local/entity/p${n}`, source: 'fanout', offeredAt: iso(10000 - n),
          steps: states.map((state, k) => ({ iri: `${iri}/step/${k + 1}`, index: String(k + 1), state, at: iso(10000 - n), source: 'fanout' })) } });
      assert.equal(r.outcome, 'APPLIED', `import ${n}: ${JSON.stringify(r)}`);
    }
    const NEW = deliveryPageQuery({ to: 'gizmo', open: true, limit: 1000 });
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
    const old = await time(OLD_OPEN('gizmo'));
    const now = await time(NEW);
    console.log(`# R2 old latest-step read ${old.best.toFixed(1)} ms · marker read ${now.best.toFixed(1)} ms · ratio ${(old.best / now.best).toFixed(1)}×`);
    assert.deepEqual(now.rows, old.rows, 'both reads return the same open deliveries');
    assert.equal(now.rows.length, OPEN, 'and those are the 3 open ones');
    assert.ok(now.best * 5 <= old.best, `the marker read (${now.best.toFixed(1)} ms) is at least 5× cheaper than the old read (${old.best.toFixed(1)} ms)`);
  } finally { await killExecutor(exec); rmStore(store); }
});
