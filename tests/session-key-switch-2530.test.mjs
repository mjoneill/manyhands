// #2530 item 2, the neighbouring door (found in audit of 664e253b): a session already tied to one seat, sent a request
// with ANOTHER seat's live key, re-tied itself to that seat (logged, never refused), so the second key could act through
// the first seat's session and pull its lane. The rule: such a request is refused before anything is changed or served,
// and the refusal names neither seat. A new key for the SAME seat still works; so does a session's first key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer, startMcpServer, mcpSession, makeBoardFixture, freePort } from './helpers/harness.mjs';

async function boot(t, { mode = 'required' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keysw2530-'));
  const file = (name, obj) => { const p = path.join(dir, name); fs.writeFileSync(p, JSON.stringify(obj)); return p; };
  const tokens = file('seat-tokens.json', { tokens: { 'tok-alpha': { seat: 'alpha' }, 'tok-beta': { seat: 'beta' }, 'tok-beta-2': { seat: 'beta' } } });
  const cfg = file('channel-config.json', { mode: 'off', soft: { minMs: 60000, maxMs: 120000 }, hard: { timeoutMs: 300000 }, tokenRing: { timeoutMs: 90000, bearerSeats: [] } });
  const mcpPort = await freePort();
  const rest = await startRestServer({ channelConfigFile: cfg, board: makeBoardFixture({ cards: [], conversations: [] }), mcpNotifyUrl: `http://127.0.0.1:${mcpPort}/internal/notify`, env: { SCRUM_SEAT_TOKENS: tokens } });
  const mcp = await startMcpServer({ port: mcpPort, restApiBase: rest.baseUrl, env: { SCRUM_SEAT_TOKENS: tokens, SCRUM_CHANNEL_STAGGER: '', SCRUM_AUTH: mode } });
  t.after(async () => { await mcp.stop(); await rest.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  // one request on an existing session, with whatever key the caller sends
  const send = async (sessionId, tok, method, params = {}) => {
    const r = await fetch(mcp.mcpUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'mcp-session-id': sessionId, ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: Math.floor(Math.random() * 1e9), method, params }) });
    return { status: r.status, text: await r.text() };
  };
  const seatOf = async (seat) => (await (await fetch(`${new URL(mcp.mcpUrl).origin}/channel/status`)).json()).seats?.[seat];
  return { mcp, send, seatOf };
}
const ok = (r) => r.status === 200 && !/"error"\s*:/.test(r.text);

test('#2530 item 2 K1 another seat\'s key on a session tied to beta is refused: no replay, and the session stays beta\'s', async (t) => {
  const { mcp, send } = await boot(t);
  const beta = await mcpSession(mcp.mcpUrl, { headers: { Authorization: 'Bearer tok-beta' } });
  assert.ok(ok(await send(beta.sessionId, 'tok-beta', 'tools/list')), 'precondition: beta uses its own session');
  const r = await send(beta.sessionId, 'tok-alpha', 'tools/call', { name: 'replay_pull', arguments: {} });
  assert.ok(!ok(r), `alpha's key on beta's session is refused (${r.status} ${r.text.slice(0, 200)})`);
  assert.ok(r.status >= 400, `refused at the door, before the tool runs (status ${r.status})`);
  assert.ok(!/alpha|beta/i.test(r.text), `the refusal names neither seat (${r.text.slice(0, 200)})`);
  assert.ok(ok(await send(beta.sessionId, 'tok-beta', 'tools/list')), 'beta\'s own key still works on its session afterwards');
});

test('#2530 item 2 K2 a new key for the SAME seat still works on its session', async (t) => {
  const { mcp, send } = await boot(t);
  const beta = await mcpSession(mcp.mcpUrl, { headers: { Authorization: 'Bearer tok-beta' } });
  const r = await send(beta.sessionId, 'tok-beta-2', 'tools/list');
  assert.ok(ok(r), `a rotated key for beta is fine (${r.status} ${r.text.slice(0, 160)})`);
});

test('#2530 item 2 K3 a session that had no key may present its first one (observe mode)', async (t) => {
  const { mcp, send } = await boot(t, { mode: 'observe' });
  const anon = await mcpSession(mcp.mcpUrl);
  const r = await send(anon.sessionId, 'tok-alpha', 'tools/list');
  assert.ok(ok(r), `a first key is fine (${r.status} ${r.text.slice(0, 160)})`);
});

test('#2530 item 2 K4 in observe mode too, another seat\'s key on a tied session is refused', async (t) => {
  const { mcp, send } = await boot(t, { mode: 'observe' });
  const beta = await mcpSession(mcp.mcpUrl, { headers: { Authorization: 'Bearer tok-beta' } });
  const r = await send(beta.sessionId, 'tok-alpha', 'tools/list');
  assert.ok(!ok(r), `refused (${r.status} ${r.text.slice(0, 160)})`);
});

test('#2530 item 2 K5 a refused request writes nothing: not even the lane\'s liveness', async (t) => {
  const http = await import('node:http');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keysw2530-'));
  const file = (name, obj) => { const p = path.join(dir, name); fs.writeFileSync(p, JSON.stringify(obj)); return p; };
  const tokens = file('seat-tokens.json', { tokens: { 'tok-alpha': { seat: 'alpha' }, 'tok-beta': { seat: 'beta' } } });
  const cfg = file('channel-config.json', { mode: 'off', soft: { minMs: 60000, maxMs: 120000 }, hard: { timeoutMs: 300000 }, tokenRing: { timeoutMs: 90000, bearerSeats: [] } });
  const mcpPort = await freePort();
  const rest = await startRestServer({ channelConfigFile: cfg, board: makeBoardFixture({ cards: [], conversations: [] }), mcpNotifyUrl: `http://127.0.0.1:${mcpPort}/internal/notify`, env: { SCRUM_SEAT_TOKENS: tokens } });
  // a proxy in front of REST that records every write the MCP server sends
  const writes = [];
  const target = new URL(rest.baseUrl);
  const proxy = http.createServer((req, res) => {
    if (req.method !== 'GET') writes.push(`${req.method} ${req.url}`);
    const up = http.request({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    req.pipe(up);
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const mcp = await startMcpServer({ port: mcpPort, restApiBase: `http://127.0.0.1:${proxy.address().port}`, env: { SCRUM_SEAT_TOKENS: tokens, SCRUM_CHANNEL_STAGGER: '', SCRUM_AUTH: 'required' } });
  t.after(async () => { await mcp.stop(); await new Promise((r) => proxy.close(r)); await rest.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const beta = await mcpSession(mcp.mcpUrl, { headers: { Authorization: 'Bearer tok-beta' } });
  await beta.rpc('scrum/session/register', { seatId: 'beta' });   // beta's lane exists, so a liveness write has a lane to name
  await new Promise((r) => setTimeout(r, 200));
  writes.length = 0;
  const r = await fetch(mcp.mcpUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'mcp-session-id': beta.sessionId, Authorization: 'Bearer tok-alpha' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} }) });
  await r.text();
  await new Promise((r2) => setTimeout(r2, 300));
  assert.equal(r.status, 403);
  assert.deepEqual(writes, [], `a refused request sent no write to REST (${JSON.stringify(writes)})`);
  // CONTROL: beta's own request does send the liveness write, so the proxy would have seen one
  await beta.listTools();
  await new Promise((r2) => setTimeout(r2, 300));
  assert.ok(writes.some((w) => w.includes('/api/cursors/inbound')), `control: beta's own request is recorded as liveness (${JSON.stringify(writes)})`);
});
