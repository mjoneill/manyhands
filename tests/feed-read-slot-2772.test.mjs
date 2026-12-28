/**
 * A SLOW FEED READ IS NOT A LOST ONE (#2772). The feed reads (`/api/changes`, and the inbound check of a listening agent) take a slot of the shared read gate, and the gate's contract is that nothing
 * underneath it gives up on a timer: a slot is held until the graph answers. They were asked through a client that stopped waiting after 5 s, so every feed read slower than that was counted as a
 * broken connection and its slot was lost until a restart. A check of which store is behind the address runs before each of them; when that check timed out, a slot was lost for a question that had
 * never been sent.
 *
 *   F1 SLOW     The graph takes 7 s to answer: the feed answers 200, the slot was held meanwhile, and none is lost.
 *   F2 SLOWER   It takes longer than the caller waits (10 s): the caller is refused, the slot stays held until the graph answers, and then it is free. None is lost.
 *   F3 CHECK    The check before the question takes too long: the caller is refused, no question is sent, no slot is held or lost.
 *   F4 BROKEN   The connection breaks after the question was sent: that slot IS lost (the control: this is what the gate is for).
 *   F5 ANY CLIENT  A client built with a short limit of its own is not held to it under the gate: the gate says how long each read may take, so a new route can't bring this back. Outside the gate
 *               the same client still gives up (the control).
 *
 * F1 to F4 need a python with pyoxigraph; without one it is SKIPPED, and a skip is NOT a pass.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createReadGate } from '../core/read-admission.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('F5 a client with a short limit of its own does not lose slots under the gate', async () => {
  const slow = (_url, { signal }) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(new Response('{"head":{"vars":["n"]},"results":{"bindings":[]}}')), 300);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); });
  });
  const client = createGraphClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 50, fetchImpl: slow });
  const q = 'SELECT ?n WHERE { ?n ?p ?o }';
  assert.equal((await client.query(q)).ok, false, 'control: on its own it gives up after 50 ms');
  const gate = createReadGate({ max: 2, queueMax: 4 });
  const r = await gate.reader(client, 5000).query(q);
  assert.deepEqual([r.ok, gate.stats().lost, gate.stats().running], [true, 0, 0], r.reason);
});

/** Forwards to the graph. `hold[path]` ms pass before a request to that path is forwarded, whether or not its caller is still there; `cut` closes a question's connection once it has arrived. */
async function startSlowProxy(execUrl) {
  const p = { hold: {}, cut: false, asked: 0 };
  p.server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    if (req.url === '/query') p.asked++;
    if (p.cut && req.url === '/query') { req.socket.destroy(); return; }
    if (p.hold[req.url]) await sleep(p.hold[req.url]);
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

test('a slow feed read keeps its slot until the graph answers and never loses it; a broken one does', { skip: SKIP, timeout: 180000 }, async (t) => {
  const roster = path.join(os.tmpdir(), `frs-roster-${process.pid}.json`);
  fs.writeFileSync(roster, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' } } }));
  const store = tmpStore('frs-');
  const exec = await startExecutor({ store, datasetId: 'frs-test', create: true });
  const proxy = await startSlowProxy(exec.baseUrl);
  const rest = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: roster, SCRUM_GRAPH_DATASET_ID: 'frs-test', SCRUM_GRAPH_EXECUTOR_URL: proxy.url, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_LOGBORN: '1' } });
  const since = encodeURIComponent(new Date().toISOString());
  const changes = async () => { const t0 = performance.now(); const r = await fetch(`${rest.baseUrl}/api/changes?since=${since}`, { signal: AbortSignal.timeout(40000) }); const text = await r.text(); return { status: r.status, text: text.slice(0, 200), ms: performance.now() - t0 }; };
  const gate = async () => { const { running, lost } = (await (await fetch(`${rest.baseUrl}/api/health`)).json()).readGate; return { running, lost }; };
  const until = async (ok, ms) => { const end = Date.now() + ms; let g = await gate(); while (!ok(g) && Date.now() < end) { await sleep(200); g = await gate(); } return g; };
  try {
    const first = await changes();
    assert.equal(first.status, 200, `control: the feed answers: ${first.text}`);
    assert.deepEqual(await gate(), { running: 0, lost: 0 });
    const askedByOne = proxy.asked; assert.ok(askedByOne > 0, 'control: the feed asks the graph through this proxy');

    await t.test('F1 slow', async () => {
      proxy.hold = { '/query': 7000 };
      const read = changes();
      await sleep(6000);
      assert.deepEqual(await gate(), { running: 1, lost: 0 }, 'six seconds in, the slot is held');
      proxy.hold = {};   // only the first question was held
      const r = await read;
      assert.equal(r.status, 200, `answered: ${r.text}`); assert.ok(r.ms >= 6900, `after the wait: ${r.ms}`);
      assert.deepEqual(await gate(), { running: 0, lost: 0 });
    });

    await t.test('F2 slower than the caller waits', async () => {
      proxy.hold = { '/query': 13000 };
      const r = await changes(); proxy.hold = {};
      assert.equal(r.status, 503, `refused: ${r.text}`); assert.ok(r.ms >= 9900 && r.ms < 12500, `at the caller's own limit: ${r.ms}`);
      assert.deepEqual(await gate(), { running: 1, lost: 0 }, 'the graph is still working, so the slot is held');
      assert.deepEqual(await until((g) => g.running === 0, 8000), { running: 0, lost: 0 }, 'and free once it answered');
    });

    await t.test('F3 the check before the question takes too long', async () => {
      proxy.hold = { '/health': 7000 }; const before = proxy.asked;
      const r = await changes(); proxy.hold = {};
      assert.equal(r.status, 503, `refused: ${r.text}`);
      assert.equal(proxy.asked, before, 'no question was sent');
      assert.deepEqual(await until((g) => g.running === 0, 3000), { running: 0, lost: 0 });
      assert.equal((await changes()).status, 200, 'and the next read works');
    });

    await t.test('F4 a connection that broke after sending is lost', async () => {
      proxy.cut = true; const r = await changes(); proxy.cut = false;
      assert.equal(r.status, 503, `refused: ${r.text}`);
      assert.deepEqual(await gate(), { running: 1, lost: 1 });
    });
  } finally { await rest.stop(); await proxy.stop(); await killExecutor(exec); fs.rmSync(roster, { force: true }); fs.rmSync(store, { recursive: true, force: true }); }
});
