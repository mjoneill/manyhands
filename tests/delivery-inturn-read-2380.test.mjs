/**
 * #2380 (2) — THE STALE SWEEP READS ONLY WHAT IT CAN ACT ON. The sweep marks a delivery failed (reason: stale) only when
 * its latest step is IN A TURN (claimed / runner-claimed / turn-started) past the stale window. It used to read the seat's
 * whole default list: every ACTIVE delivery (latest step not published or declined) plus 24 h. "Active" counts closed
 * failures forever, so a seat whose model keeps refusing grows a pile it re-reads every sweep: measured on the live store
 * 2026-12-16T14:40Z, 656 deliveries / 624,591 B / 7.19 s at REST, all 656 closed `failed`, none in a turn, against REST's
 * 10 s budget (one 503 at 14:26:05Z). `?inTurn=1` keeps only deliveries whose latest step is in a turn.
 *
 *   I1  REST `?to=<seat>&inTurn=1` lists exactly the in-turn deliveries, on the graph store AND the JSON store, and on the
 *       graph the SPARQL selector itself does the narrowing (REST's after-read filter alone would also pass the REST half);
 *       CONTROL: the plain list of the same seat holds the offered, failed and published ones too
 *   I2  the runner's sweep asks for `inTurn=1`, never the plain list (read at the HTTP boundary through a recording
 *       proxy), and still sweeps a dead turn; CONTROL: the open drain's read is still made
 *
 * Synthetic content. I1's graph half needs pyoxigraph: SKIPPED without it, and a skip is NOT a pass.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { deliveryPageQuery } from '../core/unit3-graph.mjs';

const SKIP_GRAPH = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const ROSTER_FILE = path.join(os.tmpdir(), `itr-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
process.once('exit', () => { try { fs.rmSync(ROSTER_FILE, { force: true }); } catch { /* best effort */ } });
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(60000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const iso = (ageMin) => new Date(Date.now() - ageMin * 60000).toISOString();
const post = (id, seq) => ({ id, body: `delivered post ${id}`, author: 'ada', attachedTo: null, attachments: [], mentions: [], postSeq: seq, createdAt: iso(5) });

// Five deliveries to one seat, one per shape the sweep must tell apart. Returns { name: id }.
async function seed(base) {
  // [name, steps]. `turn` and `claimed` are in a turn (the sweep's business); `offered` is open (the drain's); `published`
  // is finished; `failed` is the closed-failure pile the old read kept forever.
  const shapes = [
    ['turn', ['runner-claimed', 'turn-started']],
    ['claimed', ['runner-claimed']],
    ['offered', []],
    ['published', ['runner-claimed', 'turn-started', 'published']],
    ['failed', ['runner-claimed', 'failed']],
  ];
  const ids = {};
  for (const [name, steps] of shapes) {
    const d = await api(base, 'POST', '/api/deliveries', { to: 'gizmo', conversation: `p-${name}`, source: 'fanout', by: 'board' });
    let k = 0;
    assert.equal(d.status, 201, `create ${name}: ${d.text}`);
    for (const state of steps) {
      const r = await api(base, 'POST', `/api/deliveries/${encodeURIComponent(d.body.id)}/events`, { state, source: 'guest-runner', by: 'gizmo', requestId: `itr-${name}-${++k}`, ...(state === 'failed' ? { reason: 'fail-fast', note: 'refused' } : {}) });
      assert.equal(r.status, 201, `${name} → ${state}: ${r.text}`);
    }
    ids[name] = d.body.id;
  }
  return ids;
}
const board = () => makeBoardFixture({ conversations: ['turn', 'claimed', 'offered', 'published', 'failed'].map((n, i) => post(`p-${n}`, i + 1)), postSeqEpoch: '61111111-2222-4333-8444-555555555555', nextPostSeq: 6 });

async function checkInTurn(base) {
  const ids = await seed(base);
  const inTurn = await api(base, 'GET', '/api/deliveries?to=gizmo&inTurn=1');
  assert.equal(inTurn.status, 200, inTurn.text);
  assert.deepEqual(inTurn.body.deliveries.map((x) => x.id).sort(), [ids.turn, ids.claimed].sort(), 'only the two in-turn deliveries');
  const plain = (await api(base, 'GET', '/api/deliveries?to=gizmo')).body.deliveries.map((x) => x.id);
  for (const n of ['offered', 'failed', 'published']) assert.ok(plain.includes(ids[n]), `CONTROL: the plain list holds the ${n} one`);
  return ids;
}

test('I1a (JSON store) ?inTurn=1 lists exactly the in-turn deliveries; CONTROL: the plain list holds the rest', async () => {
  const rest = await startRestServer({ board: board(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try { await checkInTurn(rest.baseUrl); } finally { await rest.stop(); }
});

test('I1b (graph store) ?inTurn=1 lists exactly the in-turn deliveries; CONTROL: the plain list holds the rest', { skip: SKIP_GRAPH, timeout: 300000 }, async () => {
  const dsid = `itr-${process.pid}`;
  const store = tmpStore('itr-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const rest = await startRestServer({ board: board(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' } });
  try {
    const ids = await checkInTurn(rest.baseUrl);
    // The narrowing is IN THE QUERY, not only in REST's after-read filter: the selector alone picks the two.
    const g = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: dsid, timeoutMs: 60000 });
    const q = await g.query(deliveryPageQuery({ to: 'gizmo', inTurn: true, limit: 100 }));
    assert.ok(q.ok, q.reason);
    assert.deepEqual(q.rows.map((r) => r.d.value).sort(), [ids.turn, ids.claimed].sort(), 'the SPARQL selector itself keeps only the in-turn deliveries');
  } finally { await rest.stop(); await killExecutor(exec); try { fs.rmSync(store, { recursive: true, force: true }); } catch { /* best effort */ } }
});

// ── I2: what the runner asks for ────────────────────────────────────────────
function recordingProxy(target) {
  const urls = [];
  const t = new URL(target);
  const srv = http.createServer((req, res) => {
    if (req.method === 'GET') urls.push(req.url);
    const up = http.request({ hostname: t.hostname, port: t.port, path: req.url, method: req.method, headers: { ...req.headers, host: t.host } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on('error', (e) => { res.writeHead(502); res.end(e.message); });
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
function runOnce(env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'gizmo'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

test('I2 the sweep asks for inTurn=1, never the plain list, and still sweeps a dead turn; CONTROL: the open read is made', async () => {
  const rest = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const ollama = await fakeOllama('REPLY: heard.');
  const proxy = await recordingProxy(rest.baseUrl);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'itr-2380-'));
  try {
    assert.equal((await api(rest.baseUrl, 'POST', '/api/agents', {
      seatKey: 'gizmo', prompt: 'Be brief.', model: { model: 'fake', protocol: 'ollama-native', baseUrl: ollama.baseUrl },
      residency: 'resident', contextPolicy: 'artifact-only', by: 'ada', deliveryMode: 'channel',
    })).status, 201);
    const m = (await api(rest.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: 'answered by a runner that died' })).body;
    const dead = (await api(rest.baseUrl, 'POST', '/api/deliveries', { to: 'gizmo', conversation: m.id, source: 'fanout', by: 'board' })).body;
    for (const state of ['runner-claimed', 'turn-started']) assert.equal((await api(rest.baseUrl, 'POST', `/api/deliveries/${encodeURIComponent(dead.id)}/events`, { state, source: 'guest-runner', by: 'gizmo' })).status, 201);
    await new Promise((r) => setTimeout(r, 1200));
    const r = await runOnce({ SCRUM_BOARD_URL: proxy.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(dir, 'gizmo.state.json'), SCRUM_DELIVERY_STALE_MS: '1000' });
    assert.equal(r.code, 0, r.err + r.out);
    const lists = proxy.urls.filter((u) => u.startsWith('/api/deliveries?'));
    const params = lists.map((u) => new URLSearchParams(u.split('?')[1]));
    assert.ok(params.some((p) => p.get('to') === 'gizmo' && p.get('inTurn') === '1'), `the sweep read asks for inTurn=1: ${JSON.stringify(lists)}`);
    assert.ok(!params.some((p) => p.get('to') === 'gizmo' && !p.has('open') && !p.has('inTurn') && !p.has('conversation')), `no plain list read: ${JSON.stringify(lists)}`);
    assert.ok(params.some((p) => p.get('to') === 'gizmo' && p.get('open') === '1'), `CONTROL: the open drain's read is still made: ${JSON.stringify(lists)}`);
    const d = (await api(rest.baseUrl, 'GET', `/api/deliveries?conversation=${encodeURIComponent(m.id)}`)).body.deliveries[0];
    const swept = d.events.find((e) => e.state === 'failed' && e.reason === 'stale');
    assert.ok(swept, `the dead turn was swept: ${JSON.stringify(d.events.map((e) => [e.state, e.reason]))}`);
  } finally { await proxy.stop(); await ollama.stop(); await rest.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
