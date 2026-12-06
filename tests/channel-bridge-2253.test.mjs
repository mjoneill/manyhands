/**
 * #2253 stage 1 — the board's channel as a local plugin. Claude Code runs a plugin's channel as a stdio subprocess
 * ("Claude Code spawns it as a subprocess and communicates over stdio", channels-reference), and the board's MCP is
 * HTTP on :3001. So the plugin ships a BRIDGE: newline-delimited JSON-RPC on stdin/stdout one side, the board's
 * Streamable HTTP MCP the other. It is a transport bridge, not an MCP server of its own: the board's initialize answer
 * (its `claude/channel` capability included) passes through untouched, so the board stays the only implementation.
 *
 * ROWS (a real REST + MCP pair; the bridge spawned exactly as the plugin's .mcp.json spawns it)
 *   B1  initialize through the bridge returns the BOARD's answer: experimental['claude/channel'] present; tools/list lists conversation_post
 *   B2  a room post reaches the bridge's stdout as notifications/claude/channel
 *   B3  given SCRUM_SEAT_TOKEN_FILE the session binds to that seat; without it, it does not (CONTROL)
 *   B4  after an MCP restart on the same port, a post reaches the bridge with NO call from the client (today's seats need one, #624),
 *       and a tools/call answers too
 *   B6  FAIL CLOSED: no key file and no SCRUM_BRIDGE_ANONYMOUS → it exits non-zero at once, naming the variable
 *   B7  a key the board refuses (401 under `required`) → it exits non-zero, it does not retry forever
 *   B5  the plugin's files agree: plugin.json channels[].server names a key in .mcp.json; marketplace.json lists the plugin by the same name
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startPair, startMcpServer, makeBoardFixture, PROJECT_DIR } from './helpers/harness.mjs';

const ROOT = path.join(PROJECT_DIR, 'channel-plugin');
const PLUGIN = path.join(ROOT, 'manyhands-channel');
const BRIDGE = path.join(PLUGIN, 'bridge.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-2253-'));
const TOKENS = path.join(TMP, 'tokens.json');
fs.writeFileSync(TOKENS, JSON.stringify({ tokens: { 'tok-ada': { seat: 'ada', heartbeat_s: 60 } } }));
const KEY_FILE = path.join(TMP, 'ada.key');
fs.writeFileSync(KEY_FILE, 'tok-ada\n', { mode: 0o600 });
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

/** The bridge as Claude Code runs it: a child speaking newline-delimited JSON-RPC on stdio. */
function startBridge(mcpUrl, { keyFile, anonymous = false } = {}) {
  const env = { ...process.env, SCRUM_MCP_URL: mcpUrl, SCRUM_BRIDGE_RETRY_MAX_MS: '500' };
  delete env.SCRUM_SEAT_TOKEN_FILE; delete env.SCRUM_BRIDGE_ANONYMOUS;
  if (keyFile) env.SCRUM_SEAT_TOKEN_FILE = keyFile;
  if (anonymous) env.SCRUM_BRIDGE_ANONYMOUS = '1';
  const child = spawn(process.execPath, [BRIDGE], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const msgs = []; const waiters = []; let buf = ''; let err = '';
  child.stderr.on('data', (d) => { err += d; });
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);   // every stdout line MUST be one JSON-RPC message, or Claude Code drops the server
      msgs.push(m);
      for (let k = waiters.length - 1; k >= 0; k--) if (waiters[k].pred(m)) { waiters[k].resolve(m); waiters.splice(k, 1); }
    }
  });
  const waitFor = (pred, ms = 8000, what = 'message') => {
    const hit = msgs.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve };
      const t = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); reject(new Error(`timed out waiting for ${what}; stderr:\n${err.slice(-1500)}`)); }, ms);
      w.resolve = (m) => { clearTimeout(t); resolve(m); };
      waiters.push(w);
    });
  };
  const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
  let nextId = 1;
  const request = async (method, params = {}) => { const id = nextId++; send({ jsonrpc: '2.0', id, method, params }); return waitFor((m) => m.id === id, 8000, `${method} reply`); };
  const init = async () => {
    const r = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bridge-test', version: '1' } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return r;
  };
  const channel = (re, ms) => waitFor((m) => m.method === 'notifications/claude/channel' && re.test(String(m.params?.content ?? '')), ms, `channel post ${re}`);
  const exited = (ms) => new Promise((r) => { if (child.exitCode !== null) return r(child.exitCode); const t = setTimeout(() => r(null), ms); child.once('exit', (c) => { clearTimeout(t); r(c); }); });
  return { child, msgs, exited, send, request, init, channel, stderr: () => err, stop: () => new Promise((r) => { if (child.exitCode !== null || child.signalCode !== null) return r(); child.once('exit', r); child.stdin.end(); setTimeout(() => child.kill('SIGKILL'), 2000); }) };
}
const post = (rest, body) => fetch(`${rest.baseUrl}/api/conversations`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ author: 'bo', body }) });
const seatsBound = async (mcp) => (await (await fetch(`${mcp.baseUrl}/channel/status`)).json()).seats ?? {};

test('#2253 B1–B3 the bridge carries the board\'s own MCP: its capability, its tools, its pushes, its seat binding', async () => {
  const { rest, mcp, stop } = await startPair({ board: makeBoardFixture({ cards: [], conversations: [] }), mcpEnv: { SCRUM_SEAT_TOKENS: TOKENS } });
  const keyed = startBridge(mcp.mcpUrl, { keyFile: KEY_FILE });
  try {
    const r = await keyed.init();
    assert.ok(r.result, `initialize answered: ${JSON.stringify(r)}`);
    assert.deepEqual(r.result.capabilities?.experimental?.['claude/channel'], {}, 'B1: the board\'s channel capability passes through');
    const tools = await keyed.request('tools/list');
    assert.ok(tools.result.tools.some((t) => t.name === 'conversation_post'), 'B1: the board\'s tools are listed');

    await new Promise((res) => setTimeout(res, 300));   // the event stream opens after initialized
    await post(rest, 'bridge B2 hello');
    await keyed.channel(/bridge B2 hello/);              // B2

    assert.ok((await seatsBound(mcp)).ada, 'B3: the key binds the session to its seat');
  } finally { await keyed.stop(); await stop(); }

  // B3 CONTROL: no key, no binding
  const pair2 = await startPair({ board: makeBoardFixture({ cards: [], conversations: [] }), mcpEnv: { SCRUM_SEAT_TOKENS: TOKENS } });
  const bare = startBridge(pair2.mcp.mcpUrl, { anonymous: true });   // anonymous only when asked for by name
  try {
    await bare.init();
    await new Promise((res) => setTimeout(res, 300));
    assert.equal((await seatsBound(pair2.mcp)).ada, undefined, 'B3 control: no key file, no seat');
  } finally { await bare.stop(); await pair2.stop(); }
});

test('#2253 B4 after an MCP restart the bridge hears the room again with no call from the client', async () => {
  const { rest, mcp, stop } = await startPair({ board: makeBoardFixture({ cards: [], conversations: [] }), mcpEnv: { SCRUM_SEAT_TOKENS: TOKENS } });
  const port = Number(new URL(mcp.baseUrl).port);
  const b = startBridge(mcp.mcpUrl, { keyFile: KEY_FILE });
  let mcp2 = null;
  try {
    await b.init();
    await new Promise((res) => setTimeout(res, 300));
    await post(rest, 'before restart');
    await b.channel(/before restart/);

    await mcp.stop();
    mcp2 = await startMcpServer({ restApiBase: rest.baseUrl, port, env: { SCRUM_SEAT_TOKENS: TOKENS } });
    // No request from the client. The bridge must notice the reaped session, re-handshake and reopen its stream.
    const deadline = Date.now() + 15000;
    let heard = false;
    while (!heard && Date.now() < deadline) {
      await post(rest, `after restart ${Date.now()}`);
      heard = await b.channel(/after restart/, 1500).then(() => true, () => false);
    }
    assert.ok(heard, `B4: a post after the restart arrived with no client call; stderr:\n${b.stderr().slice(-1500)}`);
    const t = await b.request('tools/list');
    assert.ok(t.result?.tools?.length, 'B4: and a call answers on the new session');
    assert.ok((await seatsBound(mcp2)).ada, 'B4: still bound to its seat on the new server');
    // Nothing on stdout but JSON-RPC, and no reply the client never asked for (the replayed initialize is swallowed).
    const strayInits = b.msgs.filter((m) => m.result?.serverInfo && m.id !== 1);
    assert.equal(strayInits.length, 0, 'the re-handshake\'s reply is not forwarded to the client');
  } finally { await b.stop(); if (mcp2) await mcp2.stop(); await stop(); }
});

test('#2253 B5 the plugin\'s files agree with each other', () => {
  const plugin = JSON.parse(fs.readFileSync(path.join(PLUGIN, '.claude-plugin', 'plugin.json'), 'utf8'));
  const mcpCfg = JSON.parse(fs.readFileSync(path.join(PLUGIN, '.mcp.json'), 'utf8'));
  const market = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'marketplace.json'), 'utf8'));
  assert.ok(Array.isArray(plugin.channels) && plugin.channels.length === 1);
  for (const c of plugin.channels) {
    assert.ok(mcpCfg.mcpServers[c.server], `channels[].server "${c.server}" is a key in .mcp.json`);
    assert.deepEqual(Object.keys(c).filter((k) => !['server', 'displayName', 'userConfig'].includes(k)), [], 'a channel entry is a strict object');
  }
  const entry = market.plugins.find((p) => p.name === plugin.name);
  assert.ok(entry, 'the marketplace lists the plugin by its manifest name');
  assert.equal(path.resolve(ROOT, entry.source), PLUGIN);
  assert.ok(market.name && market.owner?.name, 'a marketplace needs a name and an owner');
  const srv = mcpCfg.mcpServers[plugin.channels[0].server];
  assert.ok(srv.args.some((a) => a.includes('${CLAUDE_PLUGIN_ROOT}/bridge.mjs')), 'it runs the bridge from the installed plugin root');
});

test('#2253 B6 with no key and no explicit anonymous opt-in, the bridge refuses to start', async () => {
  const b = startBridge('http://127.0.0.1:9/mcp');
  try {
    const code = await b.exited(5000);
    assert.ok(code !== null && code !== 0, `it exits non-zero (got ${code})`);
    assert.match(b.stderr(), /SCRUM_SEAT_TOKEN_FILE/, 'and names the variable');
    assert.equal(b.msgs.length, 0, 'nothing on stdout');
  } finally { await b.stop(); }
});

test('#2253 B7 a key the board refuses ends the bridge instead of a silent retry loop', async () => {
  const { mcp, stop } = await startPair({ board: makeBoardFixture({ cards: [], conversations: [] }), mcpEnv: { SCRUM_SEAT_TOKENS: TOKENS, SCRUM_AUTH: 'required' } });
  const nobody = path.join(TMP, 'nobody.key'); fs.writeFileSync(nobody, 'tok-nobody\n', { mode: 0o600 });
  const b = startBridge(mcp.mcpUrl, { keyFile: nobody });
  try {
    b.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bridge-test', version: '1' } } });
    const code = await b.exited(8000);
    assert.ok(code !== null && code !== 0, `it exits non-zero within 8 s (got ${code}); stderr:\n${b.stderr().slice(-800)}`);
    assert.match(b.stderr(), /refused|401/i);
    const err = b.msgs.find((m) => m.id === 1);
    assert.ok(err?.error, 'the client gets an error reply for its initialize, not silence');
  } finally { await b.stop(); await stop(); }
});

/** A stub board: session s1 at birth, its stream held open and silent; a call on s1 gets the board's own 404 frame
 *  (mcp-server.mjs jsonRpcError: {jsonrpc, error, id: null}); a fresh initialize gets s2, where calls are answered. */
async function stubBoard() {
  const http = await import('node:http');
  const st = { inits: 0, holds: [] };
  st.server = http.createServer((req, res) => {
    const sid = req.headers['mcp-session-id'];
    if (req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); st.holds.push(res); return; }
    if (req.method === 'DELETE') { res.writeHead(200); return res.end(); }
    let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => {
      const m = JSON.parse(body);
      const json = (code, obj, h = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...h }); res.end(JSON.stringify(obj)); };
      if (m.method === 'initialize') { st.inits++; return json(200, { jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { experimental: { 'claude/channel': {} } }, serverInfo: { name: 'stub', version: '1' } } }, { 'mcp-session-id': `s${st.inits}` }); }
      if (m.id === undefined) { res.writeHead(202); return res.end(); }
      if (sid === 's1') return json(404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found — re-initialize' }, id: null });
      return json(200, { jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'conversation_post' }] } });
    });
  });
  await new Promise((r) => st.server.listen(0, '127.0.0.1', r));
  st.url = `http://127.0.0.1:${st.server.address().port}/mcp`;
  st.stop = () => new Promise((r) => { for (const h of st.holds) h.destroy(); st.server.close(() => r()); });
  return st;
}

test('#2253 B8 a call that lands on a reaped session gets its real answer, and the board\'s 404 frame (id null) never reaches the client', async () => {
  const st = await stubBoard();
  const b = startBridge(st.url, { keyFile: KEY_FILE });
  try {
    await b.init();
    const t = await b.request('tools/list');
    assert.ok(t.result?.tools?.length, `the call is answered on a fresh session: ${JSON.stringify(t).slice(0, 300)}`);
    assert.equal(st.inits, 2, 'anti-vacuity: the call really did land on the reaped session and force a re-handshake');
    const bad = b.msgs.filter((m) => m.id === null || (m.error && m.id === undefined && !m.method));
    assert.deepEqual(bad, [], 'no JSON-RPC frame with a null id is forwarded: Claude Code drops the connection on it');
  } finally { await b.stop(); await st.stop(); }
});
