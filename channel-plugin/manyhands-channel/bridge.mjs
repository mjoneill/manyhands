#!/usr/bin/env node
/**
 * #2253 — the board's channel as a stdio MCP server, for a Claude Code plugin.
 *
 * Claude Code runs a plugin's channel as a subprocess over stdio (channels-reference: "Claude Code spawns it as a
 * subprocess and communicates over stdio"). The board's MCP is Streamable HTTP. This file is the BRIDGE between them,
 * and only a transport: every JSON-RPC message from stdin is POSTed to the board, every message the board sends back
 * (in a reply or on its event stream) is written to stdout. It does not implement MCP itself, so the board's
 * initialize answer, tools and `claude/channel` capability arrive exactly as the board sends them.
 *
 * What it adds:
 *   - the seat's key: SCRUM_SEAT_TOKEN_FILE names a file holding one bearer (the same contract as the board's posters)
 *   - the event stream: a GET held open on the session, reopened when it drops, so channel pushes keep arriving
 *   - fail closed: a 401 or 403 from the board (an unknown, expired or revoked key) is logged once and the bridge EXITS,
 *     so Claude Code shows the server as failed, instead of a seat that looks connected and hears nothing
 *   - recovery: when the board answers 404 for the session (an MCP restart reaped it), the bridge replays the client's
 *     own initialize and initialized ON ITS OWN, swallows that reply, and carries on. The client never sees it.
 *
 * No dependencies beyond Node: a plugin is copied to a cache without node_modules.
 *
 * Env:
 *   SCRUM_MCP_URL             default http://127.0.0.1:3001/mcp
 *   SCRUM_SEAT_TOKEN_FILE     the seat's key. Unset, the bridge REFUSES TO START: an unkeyed seat would pass as an
 *                             anonymous session today and be refused the day the board enforces keys (#310)
 *   SCRUM_BRIDGE_ANONYMOUS=1  run with no key anyway, by name (tests, or a deliberate read-only probe)
 *   SCRUM_BRIDGE_RETRY_MAX_MS backoff ceiling for reopening the stream (default 10000)
 * stdout carries JSON-RPC only. Diagnostics go to stderr.
 */
import fs from 'node:fs';
import readline from 'node:readline';

const URL_ = process.env.SCRUM_MCP_URL || 'http://127.0.0.1:3001/mcp';
const RETRY_MAX = Number(process.env.SCRUM_BRIDGE_RETRY_MAX_MS || 10000);
const log = (...a) => process.stderr.write(`[manyhands-bridge] ${a.join(' ')}\n`);

function bearer() {
  const f = process.env.SCRUM_SEAT_TOKEN_FILE;
  if (!f) {
    if (process.env.SCRUM_BRIDGE_ANONYMOUS === '1') { log('no key: running anonymous because SCRUM_BRIDGE_ANONYMOUS=1'); return null; }
    log('SCRUM_SEAT_TOKEN_FILE is not set; refusing to start (set it to the seat\'s key file, or SCRUM_BRIDGE_ANONYMOUS=1 to run unkeyed on purpose)');
    process.exit(2);
  }
  let t;
  try { t = fs.readFileSync(f, 'utf8').trim(); } catch (e) { log(`SCRUM_SEAT_TOKEN_FILE is set but cannot be read (${e.code || 'error'}); exiting`); process.exit(2); }
  if (!t || /\s/.test(t)) { log('SCRUM_SEAT_TOKEN_FILE must hold exactly one token; exiting'); process.exit(2); }
  return t;
}
const TOKEN = bearer();

let sessionId = null;
let protocolVersion = null;
let initRequest = null;      // the client's own initialize, kept to replay after a reaped session
let initialized = false;     // the client sent notifications/initialized
let reinit = null;           // a Promise while a re-handshake is in flight
let streamAbort = null;
let closing = false;
let internalSeq = 0;

const out = (msg) => {
  // A frame with a null id and no method answers nothing the client sent. Claude Code fails its schema check and drops the
  // connection, so it never goes out: it is logged here instead.
  if (msg && msg.id === null && !msg.method) { log(`withheld a frame with a null id: ${JSON.stringify(msg).slice(0, 200)}`); return; }
  if (!protocolVersion && msg?.result?.protocolVersion && msg.result.serverInfo) protocolVersion = msg.result.protocolVersion;   // the board's initialize answer, passing through
  process.stdout.write(`${JSON.stringify(msg)}\n`);
};

function headers(extra = {}) {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
    ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    ...(protocolVersion ? { 'mcp-protocol-version': protocolVersion } : {}),
    ...extra,
  };
}

/** Read an SSE body, calling onMessage for each `data:` JSON payload. Resolves when the body ends. */
async function readSse(body, onMessage) {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
      const event = buf.slice(0, i);
      buf = buf.slice(buf[i] === '\r' ? i + 4 : i + 2);
      const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
      if (!data) continue;
      try { onMessage(JSON.parse(data)); } catch { /* a keepalive or partial event */ }
    }
  }
}

/** The board refused our key: say so once and stop, so the failure is visible where the seat is launched. */
function refused(status, where) {
  log(`the board refused this key (HTTP ${status}, ${where}); exiting. Check the key in SCRUM_SEAT_TOKEN_FILE: unknown, expired or revoked.`);
  closing = true;
  setTimeout(() => process.exit(3), 50);   // let any error reply already written reach the client
}

/** POST one message. Messages the board returns go through `deliver`. Returns the HTTP status. */
async function postRaw(msg, deliver) {
  const res = await fetch(URL_, { method: 'POST', headers: headers(), body: JSON.stringify(msg) });
  if (res.status === 401 || res.status === 403) {
    const text = await res.text().catch(() => '');
    let j = null; try { j = JSON.parse(text); } catch { /* not JSON */ }
    if (msg.id !== undefined && !String(msg.id).startsWith('bridge-')) deliver(j?.error ? { ...j, id: msg.id } : { jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: `board MCP refused this key: HTTP ${res.status}` } });
    refused(res.status, msg.method || 'reply');
    return res.status;
  }
  const sid = res.headers.get('mcp-session-id');
  if (sid) sessionId = sid;
  if (res.status === 202 || res.status === 204) { await res.body?.cancel(); return res.status; }
  // A 404 on a session we hold means the board reaped it. That is a signal to re-handshake (forward() does), not a
  // reply: its body is the board's {error, id: null} and must not reach the client.
  if (res.status === 404 && sessionId && msg.method !== 'initialize') { await res.body?.cancel(); return res.status; }
  // Any other error frame the board sends with a null id answers THIS request: give it the request's id.
  const own = (m) => deliver(m && m.id === null && m.error && msg.id !== undefined ? { ...m, id: msg.id } : m);
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('text/event-stream')) await readSse(res.body, own);
  else {
    const text = await res.text();
    if (text.trim()) { try { const j = JSON.parse(text); (Array.isArray(j) ? j : [j]).forEach(own); } catch { log(`unparsable reply HTTP ${res.status}: ${text.slice(0, 200)}`); } }
  }
  return res.status;
}

/** Re-handshake after the board lost our session: the client's own initialize, replayed under an internal id. */
function rehandshake() {
  if (reinit) return reinit;
  reinit = (async () => {
    const backoff = { ms: 250 };
    for (;;) {
      if (closing) return;
      sessionId = null; protocolVersion = null;
      try {
        const id = `bridge-reinit-${++internalSeq}`;
        let ok = false;
        const status = await postRaw({ ...initRequest, id }, (m) => {
          if (m.id === id) { ok = !!m.result; if (m.result?.protocolVersion) protocolVersion = m.result.protocolVersion; }   // swallowed: the client never asked
          else out(m);
        });
        if (ok && sessionId) {
          if (initialized) await postRaw({ jsonrpc: '2.0', method: 'notifications/initialized' }, out);
          log(`re-handshake ok (HTTP ${status}), new session`);
          return;
        }
        if (status === 401 || status === 403) return;   // refused() has logged and is exiting
        log(`re-handshake not accepted (HTTP ${status}); retrying`);
      } catch (e) { log(`re-handshake failed: ${e.cause?.code || e.message}`); }
      await new Promise((r) => setTimeout(r, backoff.ms));
      backoff.ms = Math.min(backoff.ms * 2, RETRY_MAX);
    }
  })().finally(() => { reinit = null; openStream(); });
  return reinit;
}

/** Forward one client message, recovering once from a reaped session. */
async function forward(msg) {
  if (reinit) await reinit;
  try {
    const status = await postRaw(msg, out);
    if (status === 404 && sessionId && initRequest && msg.method !== 'initialize') {
      log('session reaped (404); re-handshaking, then resending');
      await rehandshake();
      const again = await postRaw(msg, out);
      if (again === 404 && msg.id !== undefined) out({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'board MCP lost the session again after a re-handshake' } });
    }
  } catch (e) {
    log(`board unreachable: ${e.cause?.code || e.message}`);
    if (msg.id !== undefined) out({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: `board MCP unreachable at ${URL_}: ${e.cause?.code || e.message}` } });
    if (initRequest && msg.method !== 'initialize') rehandshake();
  }
}

/** Hold the board's event stream open; reopen it when it drops, re-handshaking when the session is gone. */
let streamLoop = null;
function openStream() {
  if (streamLoop || closing || !sessionId || !initialized) return;
  streamLoop = (async () => {
    let wait = 250;
    while (!closing && sessionId && !reinit) {
      const ac = new AbortController(); streamAbort = ac;
      try {
        const res = await fetch(URL_, { method: 'GET', headers: { ...headers(), Accept: 'text/event-stream' }, signal: ac.signal });
        if (res.status === 401 || res.status === 403) { await res.body?.cancel(); refused(res.status, 'event stream'); return; }
        if (res.status === 404 || res.status === 400) { await res.body?.cancel(); log(`stream: session gone (HTTP ${res.status})`); rehandshake(); return; }
        if (res.status !== 200) { await res.body?.cancel(); log(`stream: HTTP ${res.status}`); }
        else { wait = 250; await readSse(res.body, out); log('stream ended; reopening'); }
      } catch (e) { if (closing) return; log(`stream error: ${e.cause?.code || e.message}`); }
      await new Promise((r) => setTimeout(r, wait));
      wait = Math.min(wait * 2, RETRY_MAX);
      // a session the board no longer knows is only discovered by asking: the next GET answers 404
    }
  })().finally(() => { streamLoop = null; });
}

// stdin: one JSON-RPC message per line, in order
let chain = Promise.resolve();
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { log('dropped a non-JSON line on stdin'); return; }
  chain = chain.then(async () => {
    if (msg.method === 'initialize') { initRequest = { jsonrpc: '2.0', method: 'initialize', params: msg.params }; sessionId = null; protocolVersion = null; }
    await forward(msg);
    if (msg.method === 'notifications/initialized') { initialized = true; openStream(); }
  });
}).on('close', async () => {
  closing = true;
  streamAbort?.abort();
  await chain.catch(() => {});
  if (sessionId) { try { await fetch(URL_, { method: 'DELETE', headers: headers() }); } catch { /* board gone */ } }
  process.exit(0);
});
