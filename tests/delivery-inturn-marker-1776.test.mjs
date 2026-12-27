/**
 * #1776, STAGE A — THE IN-TURN MARKER IS WRITTEN WITH EVERY DELIVERY WRITE. Readers do not use it yet (stage B switches them).
 *
 * A delivery node carries `scrum:inTurnFor "<seat>"` exactly while its latest step is in a turn (IN_TURN_STATES:
 * claimed, runner-claimed, turn-started), written in the SAME guarded update as the step, so it cannot drift from the step.
 * Why: `GET /api/deliveries?to=<seat>&inTurn=1` (MCP's resident counts and the runner's stale sweep, on every tick) joins
 * every delivery of the seat to its latest step: 1.5-1.6 s per call on the live board (2026-12-27 07:58Z), the read
 * #2380 stage B already removed for `open=1` with `scrum:openFor`.
 *
 *   T1  a create writes no in-turn marker (an offered delivery is not in a turn)
 *   T2  the marker follows each step: runner-claimed on · turn-started on · failed off · claimed on · published off
 *   T3  CONTROL: inTurn=1 (still the latest-step rule in stage A) lists exactly the marked deliveries
 *   T4  an IMPORTED delivery carries the marker its last step earns
 *   T5  a step that does not say whether it is in a turn is REFUSED; a verdict that disagrees with the step's state is
 *       REFUSED both ways; saying it right applies
 *   T6  a step's verdict can only name the delivery's own seat; another seat's writes nothing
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
const ROSTER_FILE = path.join(os.tmpdir(), `itm-roster-${process.pid}.json`);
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
let rq = 0; const RID = (tag) => `itm-${tag}-${process.pid}-${Date.now().toString(36)}-${++rq}`.slice(0, 64);
const step = (base, id, state, extra = {}) => api(base, 'POST', `/api/deliveries/${encodeURIComponent(id)}/events`, { by: 'gizmo', source: 'guest-runner', state, requestId: RID(state), ...extra });
const create = (base, conv) => api(base, 'POST', '/api/deliveries', { to: 'gizmo', conversation: conv, source: 'fanout', by: 'board' });
/** The in-turn marker as the graph holds it: every `scrum:inTurnFor` value on the delivery node. */
async function markers(base, id) {
  const r = await api(base, 'POST', '/api/graph', { query: `SELECT ?seat WHERE { <${id}> <https://scrumboard.local/ns#inTurnFor> ?seat }` });
  assert.equal(r.status, 200, `the marker read answers (${r.status} ${r.text.slice(0, 200)})`);
  return r.body.rows.map((x) => String(x.seat));
}

async function unitOn(n, body) {
  const dsid = `itm-${process.pid}-${++rq}`;
  const store = tmpStore('itm-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const rest = await startRestServer({ board: board(n), env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1', SCRUM_GRAPH_QUERY_SOURCE: 'executor' } });
  try {
    const ids = [];
    for (let i = 1; i <= n; i++) { const d = await create(rest.baseUrl, `p${i}`); assert.equal(d.status, 201, `CONTROL setup: the create answers 201 (${d.status} ${d.text.slice(0, 160)})`); ids.push(d.body.id); }
    return await body({ base: rest.baseUrl, ids });
  } finally { await rest.stop(); await killExecutor(exec); rmStore(store); }
}
const must = async (p, what) => { const r = await p; assert.equal(r.status, 201, `${what}: ${r.status} ${r.text.slice(0, 200)}`); return r; };


test('T1 a create writes no in-turn marker', { skip: SKIP, timeout: 240000 }, async () => {
  await unitOn(1, async ({ base, ids }) => {
    assert.deepEqual(await markers(base, ids[0]), [], 'offered is not in a turn');
  });
});

test('T2 the marker follows each step: claimed on, turn-started on, failed off, claimed on, published off', { skip: SKIP, timeout: 240000 }, async () => {
  await unitOn(1, async ({ base, ids }) => {
    const [d] = ids;
    await must(step(base, d, 'runner-claimed'), 'claim');
    assert.deepEqual(await markers(base, d), ['gizmo'], 'a claimed delivery is in a turn');
    await must(step(base, d, 'turn-started'), 'turn-started');
    assert.deepEqual(await markers(base, d), ['gizmo'], 'a started turn is in a turn');
    await must(step(base, d, 'failed', { note: 'model timeout' }), 'failed');
    assert.deepEqual(await markers(base, d), [], 'a failed delivery is out of its turn');
    await must(step(base, d, 'runner-claimed'), 'reclaim');
    assert.deepEqual(await markers(base, d), ['gizmo'], 'reclaimed: in a turn again');
    await must(step(base, d, 'turn-started'), 'turn-started 2');
    await must(step(base, d, 'published'), 'published');
    assert.deepEqual(await markers(base, d), [], 'a published delivery is closed');
  });
});

test('T3 CONTROL: inTurn=1 lists exactly the marked deliveries (stage A still answers it by the latest-step rule)', { skip: SKIP, timeout: 240000 }, async () => {
  await unitOn(4, async ({ base, ids }) => {
    await must(step(base, ids[1], 'runner-claimed'), 'claim the second');
    await must(step(base, ids[2], 'runner-claimed'), 'claim the third');
    await must(step(base, ids[2], 'turn-started'), 'start the third');
    await must(step(base, ids[3], 'runner-claimed'), 'claim the fourth');
    await must(step(base, ids[3], 'failed'), 'fail the fourth');
    const inTurn = (await api(base, 'GET', '/api/deliveries?to=gizmo&inTurn=1')).body.deliveries.map((x) => x.id).sort();
    assert.deepEqual(inTurn, [ids[1], ids[2]].sort(), 'the claimed and the started, by the latest-step rule');
    const marked = [];
    for (const d of ids) if ((await markers(base, d)).length) marked.push(d);
    assert.deepEqual(marked.sort(), inTurn, 'the marker agrees with the reader on the same deliveries');
  });
});

const RSN = 'https://scrumboard.local/ns#';
async function bareExecutor(body) {
  const dsid = `itm-x-${process.pid}-${++rq}`;
  const store = tmpStore('itm-x-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  try { return await body(createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: dsid, timeoutMs: 30000 })); }
  finally { await killExecutor(exec); rmStore(store); }
}
const importOf = (n, states) => {
  const iri = `https://scrumboard.local/delivery/itm-import-${n}`;
  return { iri, intention: { kind: 'delivery.import', opId: `urn:ex:op/delivery/itm-import-${n}/import`, actor: 'https://scrumboard.local/person/board',
    delivery: { iri, deliveredTo: 'gizmo', ofConversation: `https://scrumboard.local/entity/p${n}`, source: 'fanout', offeredAt: iso(9),
      steps: states.map(([state, reason], k) => ({ iri: `${iri}/step/${k + 1}`, index: String(k + 1), state, at: iso(9 - k), source: 'fanout', ...(reason ? { reason } : {}) })) } } };
};
const markOf = async (g, iri) => { const q = await g.query(`SELECT ?s WHERE { <${iri}> <${RSN}inTurnFor> ?s }`); assert.ok(q.ok, q.reason); return q.rows.map((r) => r.s.value); };

test('T4 an IMPORTED delivery carries the marker its last step earns', { skip: SKIP, timeout: 240000 }, async () => {
  await bareExecutor(async (g) => {
    const cases = [
      [1, [['offered']], []],
      [2, [['offered'], ['runner-claimed']], ['gizmo']],
      [3, [['offered'], ['runner-claimed'], ['turn-started']], ['gizmo']],
      [4, [['offered'], ['runner-claimed'], ['turn-started'], ['published']], []],
      [5, [['offered'], ['claimed'], ['failed']], []],
    ];
    for (const [n, states, want] of cases) {
      const { iri, intention } = importOf(n, states);
      const r = await g.update(intention);
      assert.equal(r.outcome, 'APPLIED', `import ${n}: ${JSON.stringify(r)}`);
      assert.deepEqual(await markOf(g, iri), want, `import ${n}: ${states.map((x) => x.join(':')).join(' → ')}`);
    }
  });
});

test('T5 a step must say whether it is in a turn, and say it truly: silent or contradicting is REFUSED', { skip: SKIP, timeout: 240000 }, async () => {
  await bareExecutor(async (g) => {
    const { iri, intention } = importOf(6, [['offered']]);
    assert.equal((await g.update(intention)).outcome, 'APPLIED');
    const stepOf = (target, state = 'runner-claimed') => ({ kind: 'delivery.step', opId: `urn:ex:op/delivery/itm-import-6/req/s-${++rq}`, actor: 'https://scrumboard.local/person/gizmo',
      target, step: { iri: `${iri}/step/2`, index: '2', state, at: iso(1), source: 'guest-runner', creator: 'gizmo' } });
    const silent = await g.update(stepOf({ iri, expectedVersion: '1', openFor: null }));
    assert.equal(silent.outcome, 'REJECTED', `no inTurnFor: refused (${JSON.stringify(silent)})`);
    assert.match(String(silent.reason), /inTurnFor/, 'and the refusal names the field');
    const denies = await g.update(stepOf({ iri, expectedVersion: '1', openFor: null, inTurnFor: null }));
    assert.equal(denies.outcome, 'REJECTED', `a claim that says "not in a turn" is refused (${JSON.stringify(denies)})`);
    const claimsTurn = await g.update(stepOf({ iri, expectedVersion: '1', openFor: null, inTurnFor: 'gizmo' }, 'published'));
    assert.equal(claimsTurn.outcome, 'REJECTED', `a published step that says "in a turn" is refused (${JSON.stringify(claimsTurn)})`);
    assert.deepEqual(await markOf(g, iri), [], 'nothing was written');
    const said = await g.update(stepOf({ iri, expectedVersion: '1', openFor: null, inTurnFor: 'gizmo' }));
    assert.equal(said.outcome, 'APPLIED', `CONTROL: the claim saying "in a turn, gizmo" applies (${JSON.stringify(said)})`);
    assert.deepEqual(await markOf(g, iri), ['gizmo']);
  });
});

test('T6 a step can only mark the delivery in a turn for ITS OWN seat: another seat\'s verdict writes nothing', { skip: SKIP, timeout: 240000 }, async () => {
  await bareExecutor(async (g) => {
    const { iri, intention } = importOf(7, [['offered']]);
    assert.equal((await g.update(intention)).outcome, 'APPLIED');
    const stepWith = (inTurnFor) => ({ kind: 'delivery.step', opId: `urn:ex:op/delivery/itm-import-7/req/s-${++rq}`, actor: 'https://scrumboard.local/person/gizmo',
      target: { iri, expectedVersion: '1', openFor: null, inTurnFor }, step: { iri: `${iri}/step/2`, index: '2', state: 'runner-claimed', at: iso(1), source: 'guest-runner', creator: 'gizmo' } });
    const wrong = await g.update(stepWith('ada'));
    assert.notEqual(wrong.outcome, 'APPLIED', `a marker for another seat is never written (${JSON.stringify(wrong)})`);
    assert.deepEqual(await markOf(g, iri), []);
    const right = await g.update(stepWith('gizmo'));
    assert.equal(right.outcome, 'APPLIED', `CONTROL: the same step naming its own seat applies (${JSON.stringify(right)})`);
  });
});
