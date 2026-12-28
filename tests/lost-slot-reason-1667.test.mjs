/**
 * A LOST READ SLOT SAYS WHY (#1667). A read slot whose connection to the graph breaks after the question was sent is lost until the graph says the question is over (lost-slot-back-1667); with every slot lost each graph read is refused and
 * the room looks empty. Before this the only trace was a number on /api/health: no line said a slot had been lost, or why.
 *
 *   L1 GATE     Each loss is told once, with the reason the read failed, its count, and how long after sending. An answer, a refusal the graph itself sent, and a connection that was never made are
 *               not losses and are not told. A listener that throws changes nothing.
 *   L2 WARNING  Nothing below half of the slots; from half on, a sentence with the count and the way out; at all of them it also says every graph read is refused.
 *   L3 BOARD    A real board whose graph connections are cut one after another: one log line per lost slot, `readGateWarning` on /api/health null at 3 of 8 and a sentence at 4 and at 8, and with the
 *               conversations unit off it is null.
 *   L4 AT THE DOOR   A connection that failed while it was being made carried no question, so its slot is free again and it is told apart; one that broke later is lost. The errors are the ones
 *               node gives: a graph that is not accepting resets every connection past the 128 its queue holds (macOS, measured 2026-12-28), with `syscall: 'connect'`.
 *
 * L3 needs a python with pyoxigraph; without one it is SKIPPED, and a skip is NOT a pass.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createReadGate, lostSlotsWarning } from '../core/read-admission.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const WAY_OUT = /getting its slots back by itself; if this is still here in five minutes, restart the graph, then the board/;

test('L1 each lost slot is told once, with its reason and count; an answer or a connection never made is not a loss', async () => {
  const told = [];
  const gate = createReadGate({ max: 3, queueMax: 4, onLost: (x) => { told.push(x); throw new Error('a listener that breaks'); } });
  const ask = (result) => gate.reader({ query: async () => { await new Promise((r) => setTimeout(r, 30)); return typeof result === 'function' ? result() : result; } }, 5000).query('q');
  await ask({ ok: true, rows: [] });
  await ask({ ok: false, status: 'REFUSED', reason: 'the graph said no' });
  await ask({ ok: false, status: 'UNAVAILABLE', reason: 'transport: ECONNREFUSED' });
  assert.deepEqual(told, [], 'none of these is a loss');
  assert.equal(gate.stats().running, 0);

  assert.equal((await ask({ ok: false, status: 'UNAVAILABLE', reason: 'transport: ECONNRESET' })).reason, 'transport: ECONNRESET', 'the caller still gets its answer');
  assert.equal((await ask(() => { throw new Error('the client threw'); })).ok, false);
  assert.deepEqual(told.map(({ reason, lost, max }) => ({ reason, lost, max })), [{ reason: 'transport: ECONNRESET', lost: 1, max: 3 }, { reason: 'the client threw', lost: 2, max: 3 }]);
  for (const t of told) assert.ok(t.ms >= 25 && t.ms < 4000, `ms is the time since the read was sent: ${t.ms}`);
  assert.deepEqual([gate.stats().lost, gate.stats().running], [2, 2], 'and the slots stay lost');
  assert.equal((await ask({ ok: true, rows: [] })).ok, true, 'the slot that is left still works');
});

test('L2 the warning starts at half of the slots and names the way out', () => {
  assert.equal(lostSlotsWarning({ lost: 0, max: 8 }), null);
  assert.equal(lostSlotsWarning({ lost: 3, max: 8 }), null);
  const half = lostSlotsWarning({ lost: 4, max: 8 });
  assert.match(half, /4 of 8/); assert.match(half, WAY_OUT); assert.doesNotMatch(half, /refused/);
  const all = lostSlotsWarning({ lost: 8, max: 8 });
  assert.match(all, /all 8/); assert.match(all, /every graph read is refused/); assert.match(all, WAY_OUT);
});

test('L4 a connection that was never made gives its slot back; one that broke after sending does not', async () => {
  const lost = [], notSent = []; let cause = null;
  const gate = createReadGate({ max: 2, queueMax: 4, onLost: (x) => lost.push([x.reason, x.during]), onNotSent: (x) => { notSent.push(x.reason); throw new Error('a listener that breaks'); } });
  const client = createGraphClient({ baseUrl: 'http://127.0.0.1:1', fetchImpl: async () => { if (cause) throw Object.assign(new TypeError('fetch failed'), { cause }); return new Response('{"head":{"vars":[]},"results":{"bindings":[]}}'); } });
  const ask = (c) => { cause = c; return gate.reader(client, 5000).query('SELECT ?s WHERE { ?s ?p ?o }'); };
  for (const c of [{ code: 'ECONNRESET', syscall: 'connect' }, { code: 'UND_ERR_CONNECT_TIMEOUT' }, { code: 'ECONNREFUSED', syscall: 'connect' }]) {
    const r = await ask(c);
    assert.deepEqual([r.ok, r.reason], [false, `transport: ${c.code}`], 'the caller is still told it failed');
    assert.deepEqual([gate.stats().running, gate.stats().lost], [0, 0], `${c.code}: the slot is free`);
  }
  assert.deepEqual([notSent, lost], [['transport: ECONNRESET', 'transport: UND_ERR_CONNECT_TIMEOUT', 'transport: ECONNREFUSED'], []]);
  assert.equal((await ask(null)).ok, true);
  await ask({ code: 'ECONNRESET', syscall: 'read' }); await ask({ code: 'UND_ERR_SOCKET' });
  assert.deepEqual([lost, gate.stats().lost, gate.stats().running, notSent.length], [[['transport: ECONNRESET', 'read'], ['transport: UND_ERR_SOCKET', null]], 2, 2, 3], 'the same code after sending is a lost slot, and so is an error that does not say when');
});

/** Forwards to the graph; while `cut` is set, a query's connection is closed instead of answered. */
async function startCuttingProxy(execUrl) {
  const p = { cut: false };
  p.server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    if (p.cut && req.url === '/query') { req.socket.destroy(); return; }
    try {
      const { host, connection, 'content-length': _length, ...headers } = req.headers;
      const f = await fetch(`${execUrl}${req.url}`, { method: req.method, headers, ...(req.method === 'POST' ? { body: Buffer.concat(chunks) } : {}) });
      res.statusCode = f.status; res.end(await f.text());
    } catch { req.socket.destroy(); }
  });
  await new Promise((r) => p.server.listen(0, '127.0.0.1', r));
  p.url = `http://127.0.0.1:${p.server.address().port}`;
  p.stop = () => new Promise((r) => { p.server.closeAllConnections(); p.server.close(r); });
  return p;
}

test('L3 a board that loses its connections says so in its log and on /api/health', { skip: SKIP, timeout: 120000 }, async () => {
  const roster = path.join(os.tmpdir(), `lsr-roster-${process.pid}.json`);
  fs.writeFileSync(roster, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' } } }));
  const store = tmpStore('lsr-');
  const exec = await startExecutor({ store, datasetId: 'lsr-test', create: true });
  const proxy = await startCuttingProxy(exec.baseUrl);
  const rest = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: roster, SCRUM_GRAPH_DATASET_ID: 'lsr-test', SCRUM_GRAPH_EXECUTOR_URL: proxy.url, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1' } });
  const get = async (route) => { const r = await fetch(`${rest.baseUrl}${route}`, { signal: AbortSignal.timeout(20000) }); return { status: r.status, body: await r.json() }; };
  const health = async () => (await get('/api/health')).body;
  const lines = () => rest.stderr().split('\n').filter((l) => /read-gate slot lost/.test(l));
  try {
    const posted = await fetch(`${rest.baseUrl}/api/conversations`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ author: 'ada', body: 'a post' }) });
    assert.equal(posted.status, 201); const { id } = await posted.json();
    assert.equal((await get(`/api/conversations/${id}`)).status, 200, 'control: the post reads before any cut');
    assert.deepEqual([(await health()).readGate.lost, (await health()).readGateWarning, lines().length], [0, null, 0]);

    proxy.cut = true;
    const seen = new Map();   // how many are lost → the warning at that point
    for (let i = 0; i < 30 && !seen.has(8); i++) {
      assert.equal((await get(`/api/conversations/${id}`)).status, 503, 'a cut read is refused');
      const h = await health(); seen.set(h.readGate.lost, h.readGateWarning);
    }
    assert.ok(seen.has(8), `all eight were lost: ${[...seen.keys()]}`);
    for (const [lost, warning] of seen) assert.equal(warning, lostSlotsWarning({ lost, max: 8 }), `the warning at ${lost} lost`);
    assert.ok([...seen.keys()].some((n) => n < 4) && [...seen.values()].some(Boolean), `both sides of half were seen: ${[...seen.keys()]}`);

    const said = lines();
    assert.deepEqual(said.map((l) => Number(/slot lost: (\d+) of 8/.exec(l)[1])), [1, 2, 3, 4, 5, 6, 7, 8], 'one line for each, in order');
    for (const [i, l] of said.entries()) {
      assert.match(l, /after \d+ms reason=transport: \S+ during=\S+ /);
      assert.match(l, /route=GET /, 'and which route asked');
      assert.equal(WAY_OUT.test(l), i + 1 >= 4, `the way out from the fourth on: ${l}`);
    }
  } finally { await rest.stop(); await proxy.stop(); await killExecutor(exec); fs.rmSync(roster, { force: true }); fs.rmSync(store, { recursive: true, force: true }); }

  const off = await startRestServer({ board: makeBoardFixture() });
  try { const h = await (await fetch(`${off.baseUrl}/api/health`)).json(); assert.deepEqual([h.readGate, h.readGateWarning], [null, null]); } finally { await off.stop(); }
});
