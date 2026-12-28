/**
 * #2770 (first slice) — THE TOTALS=1 READ THROUGH REST AND A REAL EXECUTOR.
 *
 * GET /api/model-calls?agent=<seat>&since=<time>&totals=1 answers { calls: [], count, spent, totals: true } from one
 * compact graph question: call, time and cost only, never entityJson and never a SPARQL SUM. The counts and spend match
 * the full list for missing, zero and high decimal costs; duplicate costs and an unreadable graph answer 503 and never a
 * lower total. The query is recorded at the executor so the absence of entityJson is observed, not assumed.
 *
 * Executor-backed, so without a python with pyoxigraph these rows SKIP (a skip is not a pass). Synthetic seats only:
 * probe-a and probe-b are made up.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { WRITE_PROTOCOL, WRITE_PROTOCOL_HEADER } from '../core/graph-client.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const T = { skip: SKIP, timeout: 240000 };
const NS = 'https://scrumboard.local/ns#';
const BK_IRI = 'urn:scrum:bookkeeping:executor';
const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();
let rq = 0;
const RID = () => `t2770-${process.pid}-${Date.now().toString(36)}-${++rq}`.slice(0, 64);

const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, {
    method, headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(40000),
  });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};

/** A proxy in front of the executor that records every /query body and can stop answering (graph read failure). */
async function recordingExecutorProxy(execUrl) {
  const queries = [];
  const p = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    if (req.method === 'POST' && req.url === '/query') queries.push(body.toString('utf8'));
    try {
      const fwd = { ...req.headers }; delete fwd.host; delete fwd['content-length']; delete fwd.connection;
      const r = await fetch(`${execUrl}${req.url}`, { method: req.method, headers: fwd, ...(req.method === 'POST' ? { body } : {}), signal: AbortSignal.timeout(40000) });
      const t = await r.text(); res.statusCode = r.status; res.end(t);
    } catch (e) { try { res.writeHead(502); res.end(String(e)); } catch { /* gone */ } }
  });
  await new Promise((resolve) => p.listen(0, '127.0.0.1', resolve));
  return { queries, url: `http://127.0.0.1:${p.address().port}`, stop: () => new Promise((r) => p.close(r)) };
}

async function rawInsert(execUrl, id, { agent, at, costs = [], entityCost, extra = '' }) {
  const iri = `https://scrumboard.local/model-call/${id}`;
  const entity = { '@id': iri, '@type': 'scrum:ModelCall', 'scrum:agent': agent, 'scrum:model': 'm', 'scrum:calledAt': at };
  if (entityCost !== undefined) entity['scrum:cost'] = entityCost;
  const costTriples = costs.map((c) => ` ; <${NS}cost> ${JSON.stringify(String(c))}`).join('');
  const up = await fetch(`${execUrl}/update`, {
    method: 'POST',
    headers: { 'x-op-id': `urn:ex:op/t2770/${id}/${crypto.randomUUID()}`, 'content-type': 'application/sparql-update', [WRITE_PROTOCOL_HEADER]: WRITE_PROTOCOL },
    body: `INSERT DATA {
      <${iri}> a <${NS}ModelCall> ; <${NS}agent> ${JSON.stringify(agent)} ; <${NS}calledAt> ${JSON.stringify(at)}${costTriples} .
      GRAPH <${BK_IRI}> { <${iri}> <${NS}entityJson> ${JSON.stringify(JSON.stringify(entity))} }
      ${extra}
    }`,
  });
  assert.equal(up.status, 200, await up.text());
  return iri;
}

test('#2770 A1 totals=1 records a query without entityJson and no SUM, and matches the full list for missing, zero and high decimal costs', T, async () => {
  const dsid = 't2770-api';
  const store = tmpStore('t2770-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const proxy = await recordingExecutorProxy(exec.baseUrl);
  const rest = await startRestServer({
    board: makeBoardFixture({ cards: [] }),
    env: { SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: proxy.url, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' },
  });
  try {
    const now = Date.now();
    const since = iso(now - DAY);
    const post = (agent, at, extra = {}) => api(rest.baseUrl, 'POST', '/api/model-calls', {
      by: agent, agent, model: 'unregistered-model', ok: true, at: iso(now - at), requestId: RID(), ...extra,
    });
    // high decimal cost, zero cost, and a costed call outside the window
    assert.equal((await post('probe-a', 4 * 3_600_000, { cost: 12345.678901234 })).status, 201);
    assert.equal((await post('probe-a', 3 * 3_600_000, { cost: 0 })).status, 201);
    assert.equal((await post('probe-a', 2 * 3_600_000, { cost: 0.000000123 })).status, 201);
    assert.equal((await post('probe-a', 2 * DAY, { cost: 99 })).status, 201);
    // another seat never enters probe-a's day
    assert.equal((await post('probe-b', 3 * 3_600_000, { cost: 5 })).status, 201);
    // a call with no cost triple at all, but a readable entity JSON: the full list counts it at zero, so must totals
    await rawInsert(exec.baseUrl, `missing-${process.pid}`, { agent: 'probe-a', at: iso(now - 60_000) });

    const full = await api(rest.baseUrl, 'GET', `/api/model-calls?agent=probe-a&since=${encodeURIComponent(since)}`);
    assert.equal(full.status, 200, full.text.slice(0, 300));
    assert.equal(full.body.calls.length, 4, 'CONTROL: full list has the three costed calls and the missing-cost call');
    assert.equal(typeof full.body.spent, 'number');

    const mark = proxy.queries.length;
    const tot = await api(rest.baseUrl, 'GET', `/api/model-calls?agent=probe-a&since=${encodeURIComponent(since)}&totals=1`);
    assert.equal(tot.status, 200, tot.text.slice(0, 300));
    assert.deepEqual(Object.keys(tot.body).sort(), ['calls', 'count', 'spent', 'totals'].sort());
    assert.deepEqual(tot.body.calls, [], 'the compact answer carries no rows');
    assert.equal(tot.body.totals, true);
    assert.equal(tot.body.count, full.body.count);
    assert.equal(tot.body.spent, full.body.spent, 'the totals spend is exactly the full list spend');

    const sent = proxy.queries.slice(mark);
    assert.ok(sent.length >= 1, 'CONTROL: the totals read reached the executor');
    assert.ok(sent.some((q) => /<https:\/\/scrumboard\.local\/ns#cost> \?cost/.test(q)), `the totals question asks for the cost triple: ${sent.join('\n').slice(0, 800)}`);
    for (const q of sent) {
      assert.ok(!/entityJson/.test(q), `the totals question read the whole entity JSON: ${q}`);
      assert.ok(!/\bSUM\s*\(/i.test(q), `the totals question summed in SPARQL: ${q}`);
    }
  } finally {
    await rest.stop(); await proxy.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true });
  }
});

test('#2770 A2 duplicate costs answer 503, never a lower or doubled total', T, async () => {
  const dsid = 't2770-dup';
  const store = tmpStore('t2770-dup-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const rest = await startRestServer({
    board: makeBoardFixture({ cards: [] }),
    env: { SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' },
  });
  try {
    const now = Date.now();
    const since = iso(now - DAY);
    await rawInsert(exec.baseUrl, `dup-${process.pid}`, {
      agent: 'probe-a', at: iso(now - 60_000), costs: ['0.5', '0.25'], entityCost: 0.5,
    });
    const tot = await api(rest.baseUrl, 'GET', `/api/model-calls?agent=probe-a&since=${encodeURIComponent(since)}&totals=1`);
    assert.equal(tot.status, 503, `two costs for one call must be 503, not a chosen total: ${tot.status} ${tot.text.slice(0, 300)}`);
    assert.equal(tot.body?.code, 'GRAPH_UNAVAILABLE');
    assert.equal(tot.body?.spent, undefined, 'a 503 carries no spend');
  } finally {
    await rest.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true });
  }
});

test('#2770 A3 a graph read failure answers 503, never 0 spent', T, async () => {
  const dsid = 't2770-down';
  const store = tmpStore('t2770-down-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const rest = await startRestServer({
    board: makeBoardFixture({ cards: [] }),
    env: { SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' },
  });
  try {
    const now = Date.now();
    assert.equal((await api(rest.baseUrl, 'POST', '/api/model-calls', { by: 'probe-a', agent: 'probe-a', model: 'm', ok: true, cost: 1, at: iso(now - 60_000), requestId: RID() })).status, 201);
    const before = await api(rest.baseUrl, 'GET', `/api/model-calls?agent=probe-a&since=${encodeURIComponent(iso(now - DAY))}&totals=1`);
    assert.equal(before.status, 200, before.text.slice(0, 300));
    assert.equal(before.body.totals, true, 'CONTROL: totals answers before the failure');
    assert.deepEqual(before.body.calls, []);
    assert.equal(before.body.spent, 1);
    await killExecutor(exec);
    const tot = await api(rest.baseUrl, 'GET', `/api/model-calls?agent=probe-a&since=${encodeURIComponent(iso(now - DAY))}&totals=1`);
    assert.equal(tot.status, 503, `an unreadable graph must not answer 0 spent: ${tot.status} ${tot.text.slice(0, 300)}`);
    assert.equal(tot.body?.code, 'GRAPH_UNAVAILABLE');
    assert.equal(tot.body?.spent, undefined);
  } finally {
    await rest.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true });
  }
});
