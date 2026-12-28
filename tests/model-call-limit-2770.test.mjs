/**
 * #2770 (second slice) — LIMITS ARE BOUNDED READS, NOT FULL READS FOLLOWED BY A SLICE.
 *
 * GET /api/model-calls with a positive integer limit (with or without agent, page or not) asks the graph for at most
 * that many newest rows with a LIMIT in the query, caps at 500, and answers spent: null because a limited answer is no
 * longer the seat's total. Without a limit the same route still reads every matching row and answers the full spend.
 * GET /api/memories honours a positive integer limit after its owner/tag filters while total stays the filtered count.
 *
 * Synthetic seats only: probe-a and probe-b are made up.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { modelCallsQuery } from '../core/unit3-graph.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const T = { skip: SKIP, timeout: 240000 };
let rq = 0;
const RID = () => `l2770-${process.pid}-${Date.now().toString(36)}-${++rq}`.slice(0, 64);

const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, {
    method, headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(40000),
  });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};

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

test('#2770 L1 model-calls: limit=1 is a bounded LIMIT 1 graph read with spent null; no limit is still the full list and spend', T, async () => {
  const dsid = 'l2770-api';
  const store = tmpStore('l2770-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const proxy = await recordingExecutorProxy(exec.baseUrl);
  const rest = await startRestServer({
    board: makeBoardFixture({ cards: [] }),
    env: { SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: proxy.url, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' },
  });
  try {
    const now = Date.now();
    const since = new Date(now - 3_600_000).toISOString();
    const post = (agent, msAgo, cost) => api(rest.baseUrl, 'POST', '/api/model-calls', {
      by: agent, agent, model: 'unregistered-model', ok: true, cost, at: new Date(now - msAgo).toISOString(), requestId: RID(),
    });
    assert.equal((await post('probe-a', 60_000, 1.5)).status, 201);
    assert.equal((await post('probe-a', 120_000, 2.25)).status, 201);
    assert.equal((await post('probe-a', 180_000, 0.25)).status, 201);
    assert.equal((await post('probe-b', 30_000, 10)).status, 201);

    // A request with no limit reads every matching row and answers the full spend.
    const all = await api(rest.baseUrl, 'GET', '/api/model-calls');
    assert.equal(all.status, 200, all.text.slice(0, 300));
    assert.equal(all.body.calls.length, 4, 'no limit: every call on the board');
    assert.equal(all.body.count, 4);
    assert.equal(all.body.spent, 14, 'no limit: the full spend');

    // ?agent=<seat>&since=<time> with no limit is unchanged: filtered rows, full spend.
    const fullSeat = await api(rest.baseUrl, 'GET', `/api/model-calls?agent=probe-a&since=${encodeURIComponent(since)}`);
    assert.equal(fullSeat.status, 200, fullSeat.text.slice(0, 300));
    assert.equal(fullSeat.body.calls.length, 3);
    assert.deepEqual(fullSeat.body.calls.map((c) => c.at), [
      new Date(now - 60_000).toISOString(), new Date(now - 120_000).toISOString(), new Date(now - 180_000).toISOString(),
    ]);
    assert.equal(fullSeat.body.spent, 4, 'the full filtered spend');
    const fullSent = proxy.queries.slice(-20).filter((q) => q.includes('ModelCall'));
    assert.ok(fullSent.some((q) => q === modelCallsQuery({ agent: 'probe-a', since })), 'CONTROL: the unlimited read sent the full-list query');

    // ?limit=1 with no agent: bounded read with LIMIT 1 in the graph query, one newest row, spent null.
    const mark = proxy.queries.length;
    const one = await api(rest.baseUrl, 'GET', '/api/model-calls?limit=1');
    assert.equal(one.status, 200, one.text.slice(0, 300));
    assert.equal(one.body.calls.length, 1, 'at most one row');
    assert.equal(one.body.count, 1, 'count is the number of rows returned');
    assert.equal(one.body.calls[0].agent, 'probe-b', 'newest first across seats');
    assert.equal(one.body.spent, null, 'a limited answer is not the seat total');
    const sentOne = proxy.queries.slice(mark).filter((q) => q.includes('ModelCall'));
    assert.ok(sentOne.length >= 1, 'CONTROL: the limited read reached the executor');
    for (const q of sentOne) {
      assert.match(q, /\bLIMIT 1\b/, `the bounded read must carry LIMIT 1, not read all rows and slice: ${q}`);
      assert.notEqual(q, modelCallsQuery({}), 'the full-list query was sent for a limited request');
    }

    // ?agent=<seat>&since=<time>&limit=2: bounded newest-first read, same rows as the full filtered list's first two.
    const markSeat = proxy.queries.length;
    const seatTwo = await api(rest.baseUrl, 'GET', `/api/model-calls?agent=probe-a&since=${encodeURIComponent(since)}&limit=2`);
    assert.equal(seatTwo.status, 200, seatTwo.text.slice(0, 300));
    assert.deepEqual(seatTwo.body.calls.map((c) => c.at), fullSeat.body.calls.slice(0, 2).map((c) => c.at), 'same newest rows as the full read');
    assert.equal(seatTwo.body.calls.length, 2);
    assert.equal(seatTwo.body.count, 2);
    assert.equal(seatTwo.body.spent, null);
    const sentSeat = proxy.queries.slice(markSeat).filter((q) => q.includes('ModelCall'));
    assert.ok(sentSeat.length >= 1);
    for (const q of sentSeat) {
      assert.match(q, /\bLIMIT 2\b/, `the bounded seat read must carry LIMIT 2: ${q}`);
      assert.match(q, /"probe-a"/, 'the seat filter is in the query');
    }
    assert.ok(!sentSeat.some((q) => q === modelCallsQuery({ agent: 'probe-a', since })), 'the full-list query was not sent');

    // The 500-row cap applies to the limited read like a page.
    const big = await api(rest.baseUrl, 'GET', '/api/model-calls?limit=9999');
    assert.equal(big.status, 200, big.text.slice(0, 300));
    assert.ok(big.body.calls.length <= 500, 'capped at 500 rows');
    const sentBig = proxy.queries.filter((q) => q.includes('ModelCall')).slice(-1)[0];
    assert.match(sentBig, /\bLIMIT 500\b/, 'the cap is in the graph query');
  } finally {
    await rest.stop(); await proxy.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true });
  }
});

test('#2770 L3 model-calls: a present but invalid limit is refused 400 BAD_LIMIT before any graph read', T, async () => {
  const dsid = 'l2770-bad-limit';
  const store = tmpStore('l2770-bad-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const proxy = await recordingExecutorProxy(exec.baseUrl);
  const rest = await startRestServer({
    board: makeBoardFixture({ cards: [] }),
    env: { SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: proxy.url, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' },
  });
  try {
    const now = Date.now();
    const post = await api(rest.baseUrl, 'POST', '/api/model-calls', {
      by: 'probe-a', agent: 'probe-a', model: 'unregistered-model', ok: true, cost: 1,
      at: new Date(now - 1000).toISOString(), requestId: RID(),
    });
    assert.equal(post.status, 201, post.text.slice(0, 300));

    // CONTROL: no limit parameter still answers 200.
    const control = await api(rest.baseUrl, 'GET', '/api/model-calls?agent=probe-a&page=1');
    assert.equal(control.status, 200, control.text.slice(0, 300));
    assert.equal(control.body.calls.length, 1);

    for (const value of ['abc', '0', '-1', '', '10abc']) {
      const before = proxy.queries.length;
      const r = await api(rest.baseUrl, 'GET', `/api/model-calls?agent=probe-a&page=1&limit=${encodeURIComponent(value)}`);
      assert.equal(r.status, 400, `limit=${JSON.stringify(value)} must be refused: ${r.text.slice(0, 300)}`);
      assert.equal(r.body?.code, 'BAD_LIMIT', `limit=${JSON.stringify(value)} code`);
      assert.equal(r.body?.error, 'limit must be a positive whole number', `limit=${JSON.stringify(value)} error`);
      assert.equal(proxy.queries.length, before, `limit=${JSON.stringify(value)} must not ask the graph anything`);
    }
  } finally {
    await rest.stop(); await proxy.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true });
  }
});

test('#2770 L4 memories: a present but invalid limit is refused 400 BAD_LIMIT', async () => {
  const rest = await startRestServer({ board: makeBoardFixture({ cards: [] }) });
  try {
    const made = await api(rest.baseUrl, 'POST', '/api/memories', { owner: 'probe-a', title: 'probe-mem', body: 'probe body', tags: [] });
    assert.equal(made.status, 201, made.text.slice(0, 300));

    // CONTROL: no limit parameter still answers 200.
    const control = await api(rest.baseUrl, 'GET', '/api/memories?owner=probe-a');
    assert.equal(control.status, 200, control.text.slice(0, 300));
    assert.equal(control.body.memories.length, 1);

    for (const value of ['abc', '0', '-1', '', '10abc']) {
      const r = await api(rest.baseUrl, 'GET', `/api/memories?owner=probe-a&limit=${encodeURIComponent(value)}`);
      assert.equal(r.status, 400, `limit=${JSON.stringify(value)} must be refused: ${r.text.slice(0, 300)}`);
      assert.equal(r.body?.code, 'BAD_LIMIT', `limit=${JSON.stringify(value)} code`);
      assert.equal(r.body?.error, 'limit must be a positive whole number', `limit=${JSON.stringify(value)} error`);
    }
  } finally {
    await rest.stop();
  }
});

test('#2770 L2 memories: limit caps memories after filters while total stays the full filtered count', async () => {
  const rest = await startRestServer({ board: makeBoardFixture({ cards: [] }) });
  try {
    const make = (owner, title, tags = []) => api(rest.baseUrl, 'POST', '/api/memories', { owner, title, body: `${title} body`, tags });
    for (const [owner, title, tags] of [
      ['probe-a', 'mem-one', ['keep']],
      ['probe-a', 'mem-two', ['keep']],
      ['probe-a', 'mem-three', ['other']],
      ['probe-b', 'mem-four', ['keep']],
    ]) {
      const r = await make(owner, title, tags);
      assert.equal(r.status, 201, r.text.slice(0, 300));
    }
    const full = await api(rest.baseUrl, 'GET', '/api/memories?owner=probe-a');
    assert.equal(full.status, 200, full.text.slice(0, 300));
    assert.equal(full.body.total, 3, 'CONTROL: three memories for probe-a before a limit');
    assert.equal(full.body.memories.length, 3);
    const legacyRows = full.body.legacyRows;

    const lim = await api(rest.baseUrl, 'GET', '/api/memories?owner=probe-a&limit=2');
    assert.equal(lim.status, 200, lim.text.slice(0, 300));
    assert.equal(lim.body.memories.length, 2, 'at most limit memories');
    assert.equal(lim.body.total, 3, 'total stays the full filtered count, before the limit');
    assert.equal(lim.body.legacyRows, legacyRows, 'legacyRows is unchanged');
    assert.ok(lim.body.memories.every((m) => m.owner === 'probe-a'));

    const tagged = await api(rest.baseUrl, 'GET', '/api/memories?owner=probe-a&tag=keep&limit=1');
    assert.equal(tagged.status, 200, tagged.text.slice(0, 300));
    assert.equal(tagged.body.memories.length, 1, 'limit applies after the tag filter');
    assert.equal(tagged.body.total, 2, 'total is the filtered count before the limit');
    assert.ok(tagged.body.memories[0].tags.includes('keep'));

    const tagOnly = await api(rest.baseUrl, 'GET', '/api/memories?tag=keep&limit=1');
    assert.equal(tagOnly.status, 200, tagOnly.text.slice(0, 300));
    assert.equal(tagOnly.body.memories.length, 1);
    assert.equal(tagOnly.body.total, 3, 'tag=keep matches probe-a twice and probe-b once');
  } finally {
    await rest.stop();
  }
});
