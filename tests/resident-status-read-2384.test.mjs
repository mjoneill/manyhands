/**
 * #2384 — /channel/status' RESIDENT COUNT READS ONLY WHAT IT COUNTS. `residentInboxes()` shows {open, inTurn, stuck} per
 * channel-mode resident. It used to read the seat's whole default list (every active delivery plus 24 h), then count
 * only the open and in-turn rows. Measured on the live store 2026-12-16T22:47Z: 7.3–7.9 s and 670,782 B per read, under
 * a 1,500 ms bound, so the reading was always stale and the executor still paid the slow query at most every 30 s.
 * The route already answers both halves narrowly (#2380: `open=1` ~4 ms, `inTurn=1` ~1.1 s).
 *
 *   R1  the status read asks REST only for `open=1` and `inTurn=1`, never the plain list (read at the HTTP boundary
 *       through a recording proxy between MCP and REST)
 *   R2  the counts are unchanged: open, in-turn and stuck equal classifyDeliveries over the seat's FULL list, read
 *       straight from REST (the control a narrowed read could silently fail: a stuck turn, a published one, a
 *       final failure and a retryable failure are all present)
 *
 * Synthetic content, JSON store (the route's graph half is pinned by #2380's tests).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { makeBoardFixture, startRestServer, startMcpServer } from './helpers/harness.mjs';
import { classifyDeliveries } from '../core/delivery.mjs';

const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(60000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('R1+R2 the resident count asks for open=1 and inTurn=1 only, and its counts equal the full list classified', async () => {
  const rest = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const proxy = await recordingProxy(rest.baseUrl);
  const STALE_MS = 1500;
  const mcp = await startMcpServer({ restApiBase: proxy.baseUrl, env: { SCRUM_STATUS_RESIDENTS_MIN_INTERVAL_MS: '0', SCRUM_STATUS_RESIDENTS_TIMEOUT_MS: '20000', SCRUM_DELIVERY_STALE_MS: String(STALE_MS) } });
  try {
    const r = rest.baseUrl;
    assert.equal((await api(r, 'POST', '/api/agents', { seatKey: 'gizmo', deliveryMode: 'channel', prompt: 'p', residency: 'resident', by: 'ada', model: { model: 'fake', protocol: 'ollama-native', baseUrl: 'http://127.0.0.1:1' } })).status, 201);
    let k = 0;
    const mk = async () => {
      const m = (await api(r, 'POST', '/api/conversations', { author: 'ada', body: `post ${++k}` })).body;
      const d = await api(r, 'POST', '/api/deliveries', { to: 'gizmo', conversation: m.id, source: 'fanout', by: 'board' });
      assert.equal(d.status, 201, d.text);
      return d.body;
    };
    const ev = async (id, body) => { const e = await api(r, 'POST', `/api/deliveries/${encodeURIComponent(id)}/events`, { source: 'guest-runner', by: 'gizmo', ...body }); assert.ok(e.status < 300, e.text); };
    const stuck = await mk(); await ev(stuck.id, { state: 'runner-claimed' }); await ev(stuck.id, { state: 'turn-started' });
    await sleep(STALE_MS + 300);   // the first turn outlives the stale window; everything below is fresh
    await mk(); await mk();   // two offered
    const live = await mk(); await ev(live.id, { state: 'runner-claimed' });
    const done = await mk(); await ev(done.id, { state: 'runner-claimed' }); await ev(done.id, { state: 'published' });
    const final = await mk(); await ev(final.id, { state: 'runner-claimed' }); await ev(final.id, { state: 'failed', reason: 'fail-fast' });
    const retry = await mk(); await ev(retry.id, { state: 'runner-claimed' }); await ev(retry.id, { state: 'failed', reason: 'model-error' });

    proxy.urls.length = 0;
    const s = await (await fetch(`${mcp.baseUrl}/channel/status`)).json();
    const lists = proxy.urls.filter((u) => u.startsWith('/api/deliveries?'));
    // R1
    assert.ok(lists.length > 0, `the status read reached REST's delivery list at all: ${JSON.stringify(proxy.urls)}`);
    for (const u of lists) {
      const q = new URL(u, 'http://x').searchParams;
      assert.ok(q.get('open') === '1' || q.get('inTurn') === '1', `a status read asked for an unfiltered list: ${u}`);
    }
    assert.ok(lists.some((u) => /[?&]open=1/.test(u)) && lists.some((u) => /[?&]inTurn=1/.test(u)), `both halves are read: ${JSON.stringify(lists)}`);
    // R2 — the control: the seat's full list straight from REST, classified with the same window
    const full = (await api(r, 'GET', '/api/deliveries?to=gizmo')).body.deliveries;
    assert.equal(full.length, 7, `the plain list holds every seeded delivery: ${JSON.stringify(full.map((d) => d.state))}`);
    const want = classifyDeliveries(full, { staleMs: STALE_MS });
    assert.deepEqual(want, { open: 3, inTurn: 1, stuck: 1 }, 'the seed is what this test means it to be');
    assert.deepEqual(s.residents?.gizmo, { deliveryMode: 'channel', ...want }, `status=${JSON.stringify(s.residents)} read=${JSON.stringify(s.residentsRead)}`);
  } finally { await mcp.stop(); await proxy.stop(); await rest.stop(); }
});
