/**
 * #2676 — THE TURN RECORDS WHICH ASKS IT LISTED, so a later page does not list them again (the PO's rule: an ask that
 * got its line is done; one that did not fit stays open).
 *
 *   L1  ROUND TRIP, document: a model call posted with `wake.asksListed` reads back with exactly those ids, and a call
 *       without it reads back with none (not an empty list invented for it).
 *   L2  ROUND TRIP, graph (the live mode): the same through the executor, on the paged read the lookup uses
 *       (`page=1`, `before`).
 *   L3  MALFORMED IS DROPPED, never stored: a non-string id, an over-long one, and more than 200 are cut.
 *
 * Synthetic seats only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const ROSTER_FILE = path.join(os.tmpdir(), `al2676-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, pip: { name: 'Pip', glyph: 'p', color: '#c4a07c' } } }));
process.on('exit', () => { try { fs.rmSync(ROSTER_FILE, { force: true }); } catch { /* gone */ } });
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(40000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
let rq = 0; const RID = () => `al2676-${process.pid}-${Date.now().toString(36)}-${++rq}`.slice(0, 64);
const row = (wake, at) => ({ by: 'pip', agent: 'pip', model: 'al-unregistered-model', cost: 0, ok: true, at, requestId: RID(), wake });

async function roundTrip(base) {
  const t1 = new Date(Date.now() - 120000).toISOString();
  const t2 = new Date(Date.now() - 60000).toISOString();
  const a = await api(base, 'POST', '/api/model-calls', row({ kind: 'mention', messageId: 'w1', asksListed: ['ask-1', 'ask-2'] }, t1));
  assert.equal(a.status, 201, a.text);
  const b = await api(base, 'POST', '/api/model-calls', row({ kind: 'mention', messageId: 'w2' }, t2));
  assert.equal(b.status, 201, b.text);
  const since = new Date(Date.now() - 3600000).toISOString();
  const page1 = await api(base, 'GET', `/api/model-calls?agent=pip&since=${encodeURIComponent(since)}&page=1&limit=1`);
  assert.equal(page1.status, 200, page1.text);
  assert.equal(page1.body.calls.length, 1);
  assert.equal(page1.body.calls[0].wake.messageId, 'w2', 'newest first');
  assert.ok(!('asksListed' in page1.body.calls[0].wake), 'a call that listed nothing reads back with no list');
  const page2 = await api(base, 'GET', `/api/model-calls?agent=pip&since=${encodeURIComponent(since)}&page=1&limit=1&before=${encodeURIComponent(page1.body.calls[0].at)}`);
  assert.equal(page2.status, 200, page2.text);
  assert.equal(page2.body.calls[0].wake.messageId, 'w1', 'the older page');
  assert.deepEqual(page2.body.calls[0].wake.asksListed, ['ask-1', 'ask-2'], 'the ids the turn listed, exactly');
}

test('L1 round trip, document: asksListed reads back exactly; a call without it has none', async () => {
  const rest = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try { await roundTrip(rest.baseUrl); } finally { await rest.stop(); }
});

test('L2 round trip, graph (live mode): the same on the paged read the lookup uses', { skip: SKIP }, async () => {
  const dsid = 'al2676-test';
  const store = tmpStore('al2676-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const rest = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' } });
  try { await roundTrip(rest.baseUrl); } finally { await rest.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
});

test('L3 malformed ids are dropped, never stored', async () => {
  const rest = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try {
    const many = Array.from({ length: 250 }, (_, i) => `id-${i}`);
    const r = await api(rest.baseUrl, 'POST', '/api/model-calls', row({ kind: 'mention', messageId: 'w3', asksListed: [7, 'x'.repeat(201), ...many] }, new Date().toISOString()));
    assert.equal(r.status, 201, r.text);
    const back = await api(rest.baseUrl, 'GET', `/api/model-calls?agent=pip&since=${encodeURIComponent(new Date(Date.now() - 3600000).toISOString())}`);
    const got = back.body.calls.find((c) => c.wake.messageId === 'w3').wake.asksListed;
    assert.equal(got.length, 200); assert.equal(got[0], 'id-0'); assert.ok(got.every((x) => typeof x === 'string' && x.length <= 200));
  } finally { await rest.stop(); }
});
