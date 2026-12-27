/**
 * #2380 (1), STAGE A — THE OPEN MARKER IS WRITTEN WITH EVERY DELIVERY WRITE. Readers do not use it yet (stage B switches them).
 *
 * A delivery node carries `scrum:openFor "<seat>"` exactly while the drain would take it (isOpenDelivery on its record),
 * written in the SAME guarded update as the step that changes its state, so the marker cannot drift from the step.
 * Why: `GET /api/deliveries?open=1` joins every delivery of the seat to its latest step; for a seat with a long history
 * that read cost the executor ~7 s (measured 2026-12-15). Stage B reads `?d scrum:openFor "<seat>"` instead.
 *
 *   M1  a create writes the marker for the delivery's seat
 *   M2  the marker follows each step: claimed, gone · turn-started, gone · failed with tries left, back · published, gone
 *   M3  a fail-fast failure leaves no marker; an ordinary failure on the same path does (CONTROL)
 *   M4  the third failed claim (DELIVERY_MAX_ATTEMPTS) leaves no marker
 *   (no 'one marker, never two' row: triples are a SET, so a second identical marker cannot exist — that row could not fail)
 *   M6  CONTROL: open=1 (still the latest-step rule in stage A) and the marker agree on the same deliveries
 *   M7  an IMPORTED delivery (the #1582 migration, the third write site) carries the marker its history earns
 *   M8  a step that does not say whether the delivery stays open is REFUSED; saying null removes the marker
 *   M9  a step's verdict can only name the delivery's own seat; another seat's writes nothing
 *
 * Synthetic content. Without a python with pyoxigraph the rows are SKIPPED, and a skip is NOT a pass.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { createGraphClient } from '../core/graph-client.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const EPOCH_DOC = '21111111-2222-4333-8444-555555555555';
const ROSTER_FILE = path.join(os.tmpdir(), `om-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
process.once('exit', () => { try { fs.rmSync(ROSTER_FILE, { force: true }); } catch { /* best effort */ } });
const rmStore = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } };
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(40000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const iso = (ageMin) => new Date(Date.now() - ageMin * 60000).toISOString();
const post = (id, seq) => ({ id, body: `delivered post ${id}`, author: 'ada', attachedTo: null, attachments: [], mentions: [], postSeq: seq, createdAt: iso(5) });
const board = (n) => makeBoardFixture({ conversations: Array.from({ length: n }, (_, i) => post(`p${i + 1}`, i + 1)), postSeqEpoch: EPOCH_DOC, nextPostSeq: n + 1 });
let rq = 0; const RID = (tag) => `om-${tag}-${process.pid}-${Date.now().toString(36)}-${++rq}`.slice(0, 64);
const step = (base, id, state, extra = {}) => api(base, 'POST', `/api/deliveries/${encodeURIComponent(id)}/events`, { by: 'gizmo', source: 'guest-runner', state, requestId: RID(state), ...extra });
const create = (base, conv) => api(base, 'POST', '/api/deliveries', { to: 'gizmo', conversation: conv, source: 'fanout', by: 'board' });
/** The marker as the graph holds it: every `scrum:openFor` value on the delivery node (zero, one, or — a defect — more). */
async function markers(base, id) {
  const r = await api(base, 'POST', '/api/graph', { query: `SELECT ?seat WHERE { <${id}> <https://scrumboard.local/ns#openFor> ?seat }` });
  assert.equal(r.status, 200, `the marker read answers (${r.status} ${r.text.slice(0, 200)})`);
  return r.body.rows.map((x) => String(x.seat));
}

async function unitOn(n, body) {
  const dsid = `om-${process.pid}-${++rq}`;
  const store = tmpStore('om-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const rest = await startRestServer({ board: board(n), env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1', SCRUM_GRAPH_QUERY_SOURCE: 'executor' } });
  try {
    const ids = [];
    for (let i = 1; i <= n; i++) { const d = await create(rest.baseUrl, `p${i}`); assert.equal(d.status, 201, `CONTROL setup: the create answers 201 (${d.status} ${d.text.slice(0, 160)})`); ids.push(d.body.id); }
    return await body({ base: rest.baseUrl, ids });
  } finally { await rest.stop(); await killExecutor(exec); rmStore(store); }
}
const must = async (p, what) => { const r = await p; assert.equal(r.status, 201, `${what}: ${r.status} ${r.text.slice(0, 200)}`); return r; };

test('M1 a create writes the marker for the delivery\'s seat', { skip: SKIP, timeout: 240000 }, async () => {
  await unitOn(1, async ({ base, ids }) => {
    assert.deepEqual(await markers(base, ids[0]), ['gizmo']);
  });
});

test('M2 the marker follows each step: claimed gone, turn-started gone, failed-with-tries back, published gone', { skip: SKIP, timeout: 240000 }, async () => {
  await unitOn(1, async ({ base, ids }) => {
    const [d] = ids;
    await must(step(base, d, 'runner-claimed'), 'claim');
    assert.deepEqual(await markers(base, d), [], 'a claimed delivery is not open');
    await must(step(base, d, 'turn-started'), 'turn-started');
    assert.deepEqual(await markers(base, d), [], 'a turn in progress is not open');
    await must(step(base, d, 'failed', { note: 'model timeout' }), 'failed');
    assert.deepEqual(await markers(base, d), ['gizmo'], 'a failure with tries left is open again');
    await must(step(base, d, 'runner-claimed'), 'reclaim');
    await must(step(base, d, 'turn-started'), 'turn-started 2');
    await must(step(base, d, 'published'), 'published');
    assert.deepEqual(await markers(base, d), [], 'a published delivery is closed');
  });
});

test('M3 a fail-fast failure leaves no marker; an ordinary failure on the same path does (CONTROL)', { skip: SKIP, timeout: 240000 }, async () => {
  await unitOn(2, async ({ base, ids }) => {
    const [fast, slow] = ids;
    for (const d of ids) { await must(step(base, d, 'runner-claimed'), 'claim'); await must(step(base, d, 'turn-started'), 'turn'); }
    await must(step(base, fast, 'failed', { reason: 'fail-fast' }), 'fail-fast');
    await must(step(base, slow, 'failed'), 'ordinary failure');
    assert.deepEqual(await markers(base, fast), [], 'fail-fast is final: no marker');
    assert.deepEqual(await markers(base, slow), ['gizmo'], 'CONTROL: an ordinary failure keeps its marker');
  });
});

test('M4 the third failed claim (DELIVERY_MAX_ATTEMPTS) leaves no marker', { skip: SKIP, timeout: 240000 }, async () => {
  await unitOn(1, async ({ base, ids }) => {
    const [d] = ids;
    for (let i = 1; i <= 3; i++) {
      await must(step(base, d, 'runner-claimed'), `claim ${i}`);
      await must(step(base, d, 'failed'), `failed ${i}`);
      assert.deepEqual(await markers(base, d), i < 3 ? ['gizmo'] : [], `after failure ${i} of 3`);
    }
  });
});

test('M6 CONTROL: open=1 lists exactly the marked deliveries (stage A still answers it by the latest-step rule)', { skip: SKIP, timeout: 240000 }, async () => {
  await unitOn(3, async ({ base, ids }) => {
    await must(step(base, ids[1], 'runner-claimed'), 'claim the second');
    const open = (await api(base, 'GET', '/api/deliveries?to=gizmo&open=1')).body.deliveries.map((x) => x.id).sort();
    assert.deepEqual(open, [ids[0], ids[2]].sort(), 'the offered ones, by the latest-step rule');
    const marked = [];
    for (const d of ids) if ((await markers(base, d)).length) marked.push(d);
    assert.deepEqual(marked.sort(), open, 'the marker agrees with the reader on the same deliveries');
  });
});

// ── the third write site: delivery.import (scripts/migrate-unit3-1582.mjs), and the step's REQUIRED verdict ──
const RSN = 'https://scrumboard.local/ns#';
async function bareExecutor(body) {
  const dsid = `om-x-${process.pid}-${++rq}`;
  const store = tmpStore('om-x-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  try { return await body(createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: dsid, timeoutMs: 30000 })); }
  finally { await killExecutor(exec); rmStore(store); }
}
const importOf = (n, states) => {
  const iri = `https://scrumboard.local/delivery/om-import-${n}`;
  return { iri, intention: { kind: 'delivery.import', opId: `urn:ex:op/delivery/om-import-${n}/import`, actor: 'https://scrumboard.local/person/board',
    delivery: { iri, deliveredTo: 'gizmo', ofConversation: `https://scrumboard.local/entity/p${n}`, source: 'fanout', offeredAt: iso(9),
      steps: states.map(([state, reason], k) => ({ iri: `${iri}/step/${k + 1}`, index: String(k + 1), state, at: iso(9 - k), source: 'fanout', ...(reason ? { reason } : {}) })) } } };
};
const markOf = async (g, iri) => { const q = await g.query(`SELECT ?s WHERE { <${iri}> <${RSN}openFor> ?s }`); assert.ok(q.ok, q.reason); return q.rows.map((r) => r.s.value); };

test('M7 an IMPORTED delivery carries the marker its history earns, by the same rule as a live one', { skip: SKIP, timeout: 240000 }, async () => {
  await bareExecutor(async (g) => {
    const cases = [
      [1, [['offered']], ['gizmo']],
      [2, [['offered'], ['runner-claimed'], ['turn-started'], ['published']], []],
      [3, [['offered'], ['runner-claimed'], ['failed']], ['gizmo']],
      [4, [['offered'], ['runner-claimed'], ['failed', 'fail-fast']], []],
    ];
    for (const [n, states, want] of cases) {
      const { iri, intention } = importOf(n, states);
      const r = await g.update(intention);
      assert.equal(r.outcome, 'APPLIED', `import ${n}: ${JSON.stringify(r)}`);
      assert.deepEqual(await markOf(g, iri), want, `import ${n}: ${states.map((x) => x.join(':')).join(' → ')}`);
    }
  });
});

test('M8 a step that does not say whether the delivery stays open is REFUSED, never written with the old marker', { skip: SKIP, timeout: 240000 }, async () => {
  await bareExecutor(async (g) => {
    const { iri, intention } = importOf(5, [['offered']]);
    assert.equal((await g.update(intention)).outcome, 'APPLIED');
    // #1776: every step also says whether it is in a turn (a runner-claimed one is, for gizmo)
    const stepOf = (target) => ({ kind: 'delivery.step', opId: `urn:ex:op/delivery/om-import-5/req/claim-${++rq}`, actor: 'https://scrumboard.local/person/gizmo',
      target: { inTurnFor: 'gizmo', ...target }, step: { iri: `${iri}/step/2`, index: '2', state: 'runner-claimed', at: iso(1), source: 'guest-runner', creator: 'gizmo' } });
    const silent = await g.update(stepOf({ iri, expectedVersion: '1' }));
    assert.equal(silent.outcome, 'REJECTED', `no openFor: refused (${JSON.stringify(silent)})`);
    assert.match(String(silent.reason), /openFor/, 'and the refusal names the field');
    assert.deepEqual(await markOf(g, iri), ['gizmo'], 'nothing was written: still offered, still marked');
    const said = await g.update(stepOf({ iri, expectedVersion: '1', openFor: null }));
    assert.equal(said.outcome, 'APPLIED', `CONTROL: the same step saying "closed" applies (${JSON.stringify(said)})`);
    assert.deepEqual(await markOf(g, iri), [], 'and removes the marker');
  });
});

test('M9 a step can only mark the delivery open for ITS OWN seat: a verdict naming another seat writes nothing', { skip: SKIP, timeout: 240000 }, async () => {
  await bareExecutor(async (g) => {
    const { iri, intention } = importOf(6, [['offered'], ['runner-claimed'], ['failed']]);
    assert.equal((await g.update(intention)).outcome, 'APPLIED');
    const stepWith = (openFor) => ({ kind: 'delivery.step', opId: `urn:ex:op/delivery/om-import-6/req/claim-${++rq}`, actor: 'https://scrumboard.local/person/gizmo',
      target: { iri, expectedVersion: '3', openFor, inTurnFor: null }, step: { iri: `${iri}/step/4`, index: '4', state: 'failed', at: iso(1), source: 'guest-runner', creator: 'gizmo' } });
    const wrong = await g.update(stepWith('ada'));
    assert.notEqual(wrong.outcome, 'APPLIED', `a marker for another seat is never written (${JSON.stringify(wrong)})`);
    assert.deepEqual(await markOf(g, iri), ['gizmo'], 'the delivery keeps its own seat\'s marker');
    const right = await g.update(stepWith('gizmo'));
    assert.equal(right.outcome, 'APPLIED', `CONTROL: the same step naming its own seat applies (${JSON.stringify(right)})`);
  });
});
