// #2530 item 2, the neighbouring door (found in audit of 664e253b): a session already tied to one seat, sent a request
// with ANOTHER seat's live key, re-tied itself to that seat (logged, never refused), so the second key could act through
// the first seat's session and pull its lane. The rule: such a request is refused before anything is changed or served,
// and the refusal names neither seat. A new key for the SAME seat still works; so does a session's first key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer, startMcpServer, mcpSession, makeBoardFixture, freePort, retryOnPortContention } from './helpers/harness.mjs';

// #2746 — `_beforeMcp(port, attempt)` runs after REST is up and before MCP starts on the port chosen for it: a seam for the
// row that takes that port first (K6). Unset in every other row.
async function boot(t, { mode = 'required', _beforeMcp = null, _attempts = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keysw2530-'));
  const file = (name, obj) => { const p = path.join(dir, name); fs.writeFileSync(p, JSON.stringify(obj)); return p; };
  const tokens = file('seat-tokens.json', { tokens: { 'tok-alpha': { seat: 'alpha' }, 'tok-beta': { seat: 'beta' }, 'tok-beta-2': { seat: 'beta' } } });
  const cfg = file('channel-config.json', { mode: 'off', soft: { minMs: 60000, maxMs: 120000 }, hard: { timeoutMs: 300000 }, tokenRing: { timeoutMs: 90000, bearerSeats: [] } });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // #2746 — REST needs MCP's notify URL before MCP exists, so MCP's port is chosen up front and another test's server can
  // take it while REST boots (CI run 52150551681: K3 lost exactly that race, and its REST was left running). The whole
  // start is one attempt: fresh port, REST, MCP; an attempt that loses stops its own REST before the next.
  const { rest, mcp } = await retryOnPortContention(async (attempt) => {
    _attempts?.push(attempt);
    const mcpPort = await freePort();
    const r = await startRestServer({ channelConfigFile: cfg, board: makeBoardFixture({ cards: [], conversations: [] }), mcpNotifyUrl: `http://127.0.0.1:${mcpPort}/internal/notify`, env: { SCRUM_SEAT_TOKENS: tokens } });
    try {
      if (_beforeMcp) await _beforeMcp(mcpPort, attempt, r);
      return { rest: r, mcp: await startMcpServer({ port: mcpPort, restApiBase: r.baseUrl, env: { SCRUM_SEAT_TOKENS: tokens, SCRUM_CHANNEL_STAGGER: '', SCRUM_AUTH: mode } }) };
    } catch (e) { await r.stop(); throw e; }
  });
  t.after(async () => { await mcp.stop(); await rest.stop(); });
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
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // a proxy in front of REST that records every write the MCP server sends
  const writes = [];
  // #2746 — one attempt: fresh MCP port, REST, its proxy, MCP; an attempt that loses the port stops what it started
  const { rest, proxy, mcp } = await retryOnPortContention(async () => {
    const mcpPort = await freePort();
    const r = await startRestServer({ channelConfigFile: cfg, board: makeBoardFixture({ cards: [], conversations: [] }), mcpNotifyUrl: `http://127.0.0.1:${mcpPort}/internal/notify`, env: { SCRUM_SEAT_TOKENS: tokens } });
    const target = new URL(r.baseUrl);
    const px = http.createServer((req, res) => {
      if (req.method !== 'GET') writes.push(`${req.method} ${req.url}`);
      const up = http.request({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: req.headers }, (u) => { res.writeHead(u.statusCode, u.headers); u.pipe(res); });
      req.pipe(up);
    });
    try {
      await new Promise((ok2) => px.listen(0, '127.0.0.1', ok2));
      return { rest: r, proxy: px, mcp: await startMcpServer({ port: mcpPort, restApiBase: `http://127.0.0.1:${px.address().port}`, env: { SCRUM_SEAT_TOKENS: tokens, SCRUM_CHANNEL_STAGGER: '', SCRUM_AUTH: 'required' } }) };
    } catch (e) { await new Promise((ok2) => px.close(() => ok2())); await r.stop(); throw e; }
  });
  t.after(async () => { await mcp.stop(); await new Promise((r) => proxy.close(r)); await rest.stop(); });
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

// #2746 done-when 2 — the race itself, forced: after REST is up, something else takes the port chosen for MCP. The start is
// retried on a fresh port, the losing attempt's REST is stopped, and the row works on the second attempt.
test('#2530 item 2 K6 (#2746) a port taken before MCP binds it: the start is retried on a fresh port and the loser leaves nothing running', async (t) => {
  const http = await import('node:http');
  const attempts = []; const taken = []; let loserRest = null; let loser = null;
  t.after(() => loser?.stop());   // if the start left the loser running, this row fails AND stops it, so the file does not hang
  // another test's server: it answers, as a real one would (a silent socket would only make the ready probe wait)
  const squatter = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"stranger":true}'); });
  t.after(() => new Promise((r) => squatter.close(() => r())));
  const { mcp, send } = await boot(t, { _attempts: attempts, _beforeMcp: async (port, attempt, rest) => {
    if (attempt !== 1) return;
    loserRest = rest.baseUrl; loser = rest;
    await new Promise((ok2, no) => { squatter.once('error', no); squatter.listen(port, '127.0.0.1', ok2); });
    taken.push(port);
  } });
  assert.deepEqual(attempts, [1, 2], 'the start ran twice: once losing the port, once on a fresh one');
  assert.equal(taken.length, 1, 'CONTROL: the first attempt\'s port was really taken');
  assert.notEqual(Number(new URL(mcp.mcpUrl).port), taken[0], 'MCP runs on a fresh port, not the taken one');
  const alive = await fetch(`${loserRest}/api/version`, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false);
  assert.equal(alive, false, 'the losing attempt\'s REST server is still running');
  const a = await mcpSession(mcp.mcpUrl, { headers: { Authorization: 'Bearer tok-alpha' } });
  assert.ok((await send(a.sessionId, 'tok-alpha', 'tools/list')).status === 200, 'and the row works on the second attempt');
});
