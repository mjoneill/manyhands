/**
 * #2693 — a seat's newest model calls without reading every call it ever made.
 *
 * Measured on the live store 2026-12-26: one guest had 13,545 calls. `GET /api/model-calls?agent=<seat>&limit=10` read all
 * of them (2.4 s) because a read without `page=1` totals the seat's whole spend; and even `page=1&limit=10` took 1.0 s,
 * because `ORDER BY DESC(?at) LIMIT n` sorted every one of the seat's rows with its entity JSON joined. The runner made
 * those reads on its wakes (#2693: 342 slow runs in a day, 312 of them one guest's).
 *
 * The fix: (1) the runner's two reads that never use the total ask for a page; (2) a page sorts on ?c ?at alone in a
 * subquery, then joins the JSON for those rows only; (3) a page tries a recent window first, counted back from `before`
 * (or now), and widens only while it finds too few rows, never past `since`. And the budget check, which reads the total,
 * stops when the total is missing (a page answers `spent: null`).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { modelCallsQuery, modelCallWindows, newestModelCalls } from '../core/unit3-graph.mjs';
import { budgetCheck } from '../core/guest-loop.mjs';
import { WRITE_PROTOCOL, WRITE_PROTOCOL_HEADER } from '../core/graph-client.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const NOW = Date.parse('2026-12-26T16:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const DAY = 86_400_000;

// ── the budget check fails closed on a missing total ──
test('B1 the budget check stops when the ledger answers without a total (a page answers spent: null); a real zero still allows', async () => {
  const agent = { seatKey: 'g', budgetPerDay: 5 };
  for (const s of [{ spent: null, count: 3 }, { count: 3 }, { spent: 'n/a', count: 3 }, null]) {
    const r = await budgetCheck({ agent, spentToday: async () => s });
    assert.equal(r.allowed, false, `allowed on ${JSON.stringify(s)}`);
    assert.match(r.reason, /^budget-unreadable/, `${JSON.stringify(s)} → ${r.reason}`);
  }
  const zero = await budgetCheck({ agent, spentToday: async () => ({ spent: 0, count: 0 }) });
  assert.equal(zero.allowed, true, 'CONTROL: a day with nothing spent is allowed');
});

// ── the windows a page tries ──
test('W1 the windows count back from before (or now) and stop at since; the last one is since itself, or everything', () => {
  const now = () => NOW;
  const plain = modelCallWindows({ now });
  assert.deepEqual(plain, [iso(NOW - 7 * DAY), null], 'one recent window (a week), then everything');
  const before = '2026-01-10T00:00:00.000Z';
  assert.equal(modelCallWindows({ before, now })[0], iso(Date.parse(before) - 7 * DAY), 'counted from before, not now');
  const since = iso(NOW - 30 * DAY);
  assert.deepEqual(modelCallWindows({ since, now }), [iso(NOW - 7 * DAY), since], 'the last window is since, never everything');
  assert.deepEqual(modelCallWindows({ since: iso(NOW - 3 * DAY), now }), [iso(NOW - 3 * DAY)], 'since inside the first window: one read');
});

// ── the walk, against an in-memory ledger ──
function memLedger(rows) {
  const reads = [];
  const query = async ({ agent, since, before, limit }) => {
    reads.push({ since: since ?? null, before: before ?? null, limit });
    const r = rows.filter((x) => (!agent || x.agent === agent) && (!since || x.at >= since) && (!before || x.at < before))
      .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id < b.id ? 1 : -1)).slice(0, limit);
    return { calls: r };
  };
  return { query, reads };
}
const ref = (rows, { agent, since, before, limit }) => rows.filter((x) => x.agent === agent && (!since || x.at >= since) && (!before || x.at < before))
  .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id < b.id ? 1 : -1)).slice(0, limit).map((x) => x.id);

test('W2 the newest N are the same rows in the same order as one read of everything, and a full first window is one read', async () => {
  const rows = [];
  for (let i = 0; i < 6; i++) rows.push({ id: `r${i}`, agent: 'pip', at: iso(NOW - i * 3_600_000) });         // today
  for (let i = 0; i < 6; i++) rows.push({ id: `o${i}`, agent: 'pip', at: iso(NOW - (400 + i) * DAY) });       // a year ago
  rows.push({ id: 'tie-a', agent: 'pip', at: iso(NOW - 2 * DAY) }, { id: 'tie-b', agent: 'pip', at: iso(NOW - 2 * DAY) });
  rows.push({ id: 'x0', agent: 'ada', at: iso(NOW - 1000) });
  const cases = [{ limit: 3 }, { limit: 6 }, { limit: 7 }, { limit: 10 }, { limit: 50 },
    { limit: 3, before: iso(NOW - 5 * 3_600_000) }, { limit: 4, before: iso(NOW - 100 * DAY) },
    { limit: 50, since: iso(NOW - 3 * DAY) }, { limit: 2, since: iso(NOW - 10 * DAY) }];
  for (const c of cases) {
    const m = memLedger(rows);
    const got = await newestModelCalls(m.query, { agent: 'pip', now: () => NOW, ...c });
    assert.deepEqual(got.calls.map((x) => x.id), ref(rows, { agent: 'pip', ...c }), JSON.stringify(c));
  }
  const one = memLedger(rows);
  await newestModelCalls(one.query, { agent: 'pip', limit: 3, now: () => NOW });
  assert.equal(one.reads.length, 1, `a first window with enough rows took ${one.reads.length} reads`);
  const all = memLedger(rows);
  await newestModelCalls(all.query, { agent: 'pip', limit: 50, now: () => NOW });
  assert.equal(all.reads.at(-1).since, null, 'CONTROL: too few rows anywhere widens to everything');
  // never more than two reads, whatever the gap: each read scans the seat's whole history, so a ladder's steps add up
  for (const c of cases) {
    const m = memLedger(rows);
    await newestModelCalls(m.query, { agent: 'pip', now: () => NOW, ...c });
    assert.ok(m.reads.length <= 2, `${JSON.stringify(c)} took ${m.reads.length} reads`);
  }
  const stop = memLedger(rows);
  const since = iso(NOW - 3 * DAY);
  await newestModelCalls(stop.query, { agent: 'pip', limit: 50, since, now: () => NOW });
  assert.ok(stop.reads.every((r) => r.since >= since), `read past since: ${JSON.stringify(stop.reads)}`);
  const down = await newestModelCalls(async () => ({ unavailable: 'down' }), { agent: 'pip', limit: 3, now: () => NOW });
  assert.equal(down.unavailable, 'down', 'an unreadable window is unreadable, not "no calls"');
});

test('Q1 a page sorts in a subquery that picks only rows with their JSON, ties broken on the call, and joins the JSON for those rows', () => {
  const q = modelCallsQuery({ agent: 'pip', since: '2026-12-25T16:00:00.000Z', limit: 10 });
  const inner = q.match(/\{ SELECT \?c \?at WHERE \{(.*?)\} ORDER BY DESC\(\?at\) DESC\(\?c\) LIMIT 10 \}/);
  assert.ok(inner, `no inner sort+limit on ?c ?at:\n${q}`);
  assert.ok(!/\?j\b/.test(inner[1]), 'the inner sort carries the entity JSON');
  assert.match(inner[1], /GRAPH <[^>]+> \{ \?c <[^>]+entityJson> \?ej \}/, 'the inner query picks rows that may have no JSON');
  assert.ok(!/LIMIT/.test(modelCallsQuery({ agent: 'pip' })), 'CONTROL: a read with no limit is unchanged');
});

// ── on a real executor, through REST ──
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(40000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
let rq = 0; const RID = () => `m2693-${process.pid}-${Date.now().toString(36)}-${++rq}`.slice(0, 64);

test('G1 on a real executor: a page answers the same calls, in the same order, as the full read, inside and across windows', { skip: HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)', timeout: 240000 }, async () => {
  const dsid = 'm2693-test';
  const store = tmpStore('m2693-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const rest = await startRestServer({ board: makeBoardFixture({ cards: [] }), env: { SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' } });
  try {
    const now = Date.now();
    const ats = [];
    for (let i = 0; i < 4; i++) ats.push(iso(now - i * 3_600_000));
    for (let i = 0; i < 4; i++) ats.push(iso(now - (40 + i) * DAY));
    for (const at of ats) { const r = await api(rest.baseUrl, 'POST', '/api/model-calls', { by: 'pip', agent: 'pip', model: 'fake', ok: true, at, requestId: RID() }); assert.ok(r.status === 200 || r.status === 201, `${r.status} ${r.text.slice(0, 200)}`); }
    assert.equal((await api(rest.baseUrl, 'POST', '/api/model-calls', { by: 'ada', agent: 'ada', model: 'fake', ok: true, at: iso(now), requestId: RID() })).status, 201);
    const full = (await api(rest.baseUrl, 'GET', '/api/model-calls?agent=pip')).body.calls;
    assert.equal(full.length, 8);
    for (const qs of ['limit=2', 'limit=4', 'limit=6', 'limit=20', `limit=3&before=${encodeURIComponent(ats[1])}`, `limit=20&since=${encodeURIComponent(iso(now - 2 * DAY))}`]) {
      const p = new URLSearchParams(qs);
      const page = await api(rest.baseUrl, 'GET', `/api/model-calls?agent=pip&page=1&${qs}`);
      assert.equal(page.status, 200, page.text.slice(0, 300));
      const want = full.filter((c) => (!p.get('before') || c.at < p.get('before')) && (!p.get('since') || c.at >= p.get('since'))).slice(0, Number(p.get('limit')));
      assert.deepEqual(page.body.calls.map((c) => [c.at, c.id]), want.map((c) => [c.at, c.id]), qs);
      assert.equal(page.body.spent, null, 'a page is not a budget read');
    }
    const bare = await api(rest.baseUrl, 'GET', '/api/model-calls?agent=pip&limit=1');
    assert.equal(bare.body.calls.length, 1, 'a limited read returns at most the limit');
    assert.equal(bare.body.spent, null, 'a limited read is not a budget read, page or not (#2770)');
  } finally { await rest.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
});

test('G2 the server reads a page through the windows: a page whose first window holds enough rows never sends the unwindowed query', { skip: HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)', timeout: 240000 }, async () => {
  const sha16 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
  const dsid = 'm2693-meter';
  const store = tmpStore('m2693-meter-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const rest = await startRestServer({ board: makeBoardFixture({ cards: [] }), env: { SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1', SCRUM_EXECUTOR_METER: '1', SCRUM_EXECUTOR_METER_SLOW_MS: '0' } });
  try {
    const now = Date.now();
    for (let i = 0; i < 3; i++) assert.equal((await api(rest.baseUrl, 'POST', '/api/model-calls', { by: 'pip', agent: 'pip', model: 'fake', ok: true, at: iso(now - i * 60_000), requestId: RID() })).status, 201);
    const mark = rest.stderr().length;
    const page = await api(rest.baseUrl, 'GET', '/api/model-calls?agent=pip&page=1&limit=2');
    assert.equal(page.body.calls.length, 2);
    const bodies = rest.stderr().slice(mark).split('\n').filter((l) => l.includes('executor-meter slow:') && l.includes('model-calls'))
      .map((l) => (l.match(/ body=([0-9a-f]{16}|-)/) || [])[1]).filter(Boolean);
    assert.ok(bodies.length > 0, `CONTROL: the meter logged no query for the page; stderr tail:\n${rest.stderr().slice(-1500)}`);
    assert.ok(!bodies.includes(sha16(modelCallsQuery({ agent: 'pip', limit: 2 }))), 'the page sent the unwindowed query: every one of the seat\'s calls is sorted');
  } finally { await rest.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
});

test('G3 on a real executor: a call with no JSON does not shorten a page, and two calls at the same instant come in a fixed order', { skip: HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)', timeout: 240000 }, async () => {
  const dsid = 'm2693-bare';
  const store = tmpStore('m2693-bare-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const rest = await startRestServer({ board: makeBoardFixture({ cards: [] }), env: { SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' } });
  try {
    const now = Date.now();
    const same = iso(now - 120_000);
    for (const at of [iso(now - 60_000), same, same, iso(now - 180_000)]) assert.equal((await api(rest.baseUrl, 'POST', '/api/model-calls', { by: 'pip', agent: 'pip', model: 'fake', ok: true, at, requestId: RID() })).status, 201);
    // the newest call the store knows has its typed triples and no entity JSON (as a half-written or redacted row could)
    const N = 'https://scrumboard.local/ns#';
    const bare = 'https://scrumboard.local/model-call/bare-2693';
    const up = await fetch(`${exec.baseUrl}/update`, { method: 'POST', headers: { 'x-op-id': `urn:ex:op/m2693-${crypto.randomUUID()}`, 'content-type': 'application/sparql-update', [WRITE_PROTOCOL_HEADER]: WRITE_PROTOCOL },
      body: `INSERT DATA { <${bare}> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <${N}ModelCall> ; <${N}calledAt> "${iso(now)}" ; <${N}agent> "pip" }` });
    assert.equal(up.status, 200, await up.text());
    const seen = await fetch(`${exec.baseUrl}/query`, { method: 'POST', headers: { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' },
      body: `SELECT ?at WHERE { <${bare}> <${N}calledAt> ?at }` });
    assert.equal((await seen.json()).results.bindings.length, 1, 'CONTROL: the bare call is in the store, where the page query looks');
    const page = await api(rest.baseUrl, 'GET', '/api/model-calls?agent=pip&page=1&limit=2');
    assert.equal(page.status, 200, page.text.slice(0, 300));
    assert.equal(page.body.calls.length, 2, 'a call with no JSON took a place in the page and dropped out of the join: the page came back short');
    assert.equal(page.body.calls[0].at, iso(now - 60_000));
    // the tie: both calls at `same`; a page that ends between them picks the same one every time, the higher call id
    const ids = (await api(rest.baseUrl, 'GET', '/api/model-calls?agent=pip')).body.calls.filter((c) => c.at === same).map((c) => c.id).sort();
    assert.equal(ids.length, 2);
    for (let i = 0; i < 3; i++) {
      const tie = await api(rest.baseUrl, 'GET', `/api/model-calls?agent=pip&page=1&limit=1&before=${encodeURIComponent(iso(now - 60_000))}`);
      assert.deepEqual(tie.body.calls.map((c) => c.id), [ids[1]], 'the tie is not broken on the call');
    }
  } finally { await rest.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
});

// ── the real runner asks for pages ──
function recordingProxy(target) {
  const urls = [];
  const srv = http.createServer((req, res) => {
    urls.push(`${req.method} ${req.url}`);
    const up = http.request(new URL(req.url, target), { method: req.method, headers: { ...req.headers, host: new URL(target).host } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on('error', (e) => { res.writeHead(502); res.end(String(e)); });
    req.pipe(up);
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ urls, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}
function fakeOllama(reply) {
  const srv = http.createServer((req, res) => {
    req.resume(); req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ model: 'fake', message: { role: 'assistant', content: reply }, done: true, done_reason: 'stop', prompt_eval_count: 40, eval_count: 9 })); });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}

test('R1 the real runner: every model-call read that is not the budget read asks for a page', { timeout: 120000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const proxy = await recordingProxy(srv.baseUrl);
  const ollama = await fakeOllama('REPLY: here.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm2693-run-'));
  try {
    const c = await api(srv.baseUrl, 'POST', '/api/agents', { by: 'ada', seatKey: 'gizmo', prompt: 'Be brief.', model: { model: 'fake', protocol: 'ollama-native', baseUrl: ollama.baseUrl }, residency: 'resident', budgetPerDay: 5 });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    const chatOn = await api(srv.baseUrl, 'PATCH', '/api/agents/gizmo', { by: 'ada', chatBudgetTokens: 2000 });   // the conversation is set by update (#2653)
    assert.equal(chatOn.status, 200, chatOn.text.slice(0, 300));
    assert.equal((await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '@gizmo hello?' })).status, 201);
    const run = await new Promise((resolve) => {
      const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'gizmo'], { env: { ...process.env, SCRUM_BOARD_URL: proxy.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(dir, 'gizmo.state.json') }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
      p.on('close', (code) => resolve({ code, out }));
    });
    assert.equal(run.code, 0, run.out.slice(-2000));
    const reads = proxy.urls.filter((u) => u.startsWith('GET /api/model-calls'));
    const limited = reads.filter((u) => /[?&]limit=/.test(u));
    assert.ok(limited.some((u) => /limit=10(&|$)/.test(u)), `CONTROL: the runner made its refusal read: ${reads.join(' | ')}`);
    assert.ok(limited.some((u) => /limit=200(&|$)/.test(u)), `CONTROL: the runner made its chat read: ${reads.join(' | ')}`);
    const unpaged = limited.filter((u) => !/[?&]page=1(&|$)/.test(u));
    assert.deepEqual(unpaged, [], 'a limited read without page=1 reads every call the seat ever made');
    assert.ok(reads.some((u) => /since=/.test(u) && !/limit=/.test(u)), `CONTROL: the budget read still asks for the day's total: ${reads.join(' | ')}`);
  } finally { await proxy.stop(); await ollama.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
