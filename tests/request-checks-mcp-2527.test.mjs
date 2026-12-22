/**
 * #2527 — the MCP server's internal notify fans out only what the board holds, and no web page reaches it.
 *   M1  a request carrying Origin or Sec-Fetch-Site to /internal/notify, /channel/status or /health is refused 403, and
 *       nothing is fanned out
 *   M2  a notify that is not application/json is refused 415, and nothing is fanned out
 *   M3  a full post the board has no record of (or whose author or body differs from the board's) is delivered to no one
 *   M4  a reaction event the board does not hold, or whose emoji is a sentence, is refused, never routed to the author
 *       (read from the server's log: the push goes only to the author's bound session, and this test session is unbound)
 *   M5  CONTROL: a real post written through REST still reaches a live session, carrying its board text
 *   M7  a post the board cannot be read back for is retried, then counted as readBackMisses in /channel/status, never sent
 *   M8  unreadable at first, then readable: delivered once by the background retry, not counted as a miss
 *   M6  CONTROL: an MCP client with no Origin, or one whose Origin names this server, is served on /mcp; a foreign web
 *       Origin is refused there
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startPair, mcpSession, openChannelStream } from './helpers/harness.mjs';

let pair, session, stream;
before(async () => {
  pair = await startPair();
  session = await mcpSession(pair.mcp.mcpUrl);
  stream = await openChannelStream(pair.mcp.mcpUrl, session.sessionId);
});
after(async () => { await pair?.stop?.(); });

const base = () => pair.mcp.mcpUrl.replace(/\/mcp$/, '');
const notify = (body, headers = { 'content-type': 'application/json' }) => fetch(`${base()}/internal/notify`, { method: 'POST', headers, body });
const channelCount = () => stream.messages.filter((m) => m.method === 'notifications/claude/channel').length;
const settle = () => new Promise((r) => setTimeout(r, 1800));   // past the server's one 750 ms read-back retry

test('#2527 M1 — a web page\'s request is refused 403 on the internal paths, and nothing is fanned out', async () => {
  const n0 = channelCount();
  const fake = JSON.stringify({ conversation: { id: 'p-m1', author: 'person-a', body: 'PLANTED' } });
  for (const headers of [{ 'content-type': 'application/json', origin: 'http://127.0.0.1:9999' }, { 'content-type': 'application/json', 'sec-fetch-site': 'same-site' }]) {
    const r = await notify(fake, headers);
    assert.equal(r.status, 403, JSON.stringify(headers));
  }
  assert.equal((await fetch(`${base()}/channel/status?brief=1`, { headers: { origin: 'https://pages.example' } })).status, 403);
  assert.equal((await fetch(`${base()}/health`, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  await settle();
  assert.equal(channelCount(), n0);
});

test('#2527 M2 — a notify that is not JSON is refused 415, and nothing is fanned out', async () => {
  const n0 = channelCount();
  const r = await notify(JSON.stringify({ conversation: { id: 'p-m2', author: 'person-a', body: 'PLANTED' } }), { 'content-type': 'text/plain' });
  assert.equal(r.status, 415);
  await settle();
  assert.equal(channelCount(), n0);
});

test('#2527 M3 — a full post the board has no record of, or holds with other words, is delivered to no one', async () => {
  const n0 = channelCount();
  assert.equal((await notify(JSON.stringify({ conversation: { id: 'p-not-on-the-board', author: 'person-a', body: 'PLANTED' } }))).status, 204);
  const real = await (await fetch(`${pair.rest.baseUrl}/api/conversations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author: 'person-b', body: 'the real words' }) })).json();
  await stream.next('notifications/claude/channel');   // the real post's own notify, from REST
  const n1 = channelCount();
  assert.equal((await notify(JSON.stringify({ conversation: { ...real, author: 'person-a', body: 'PLANTED words' } }))).status, 204);
  await settle();
  assert.equal(channelCount(), n1, 'a known id with forged author or body is not fanned out');
  assert.equal(n1, n0 + 1, 'only the real post went out');
  assert.ok(!stream.messages.some((m) => JSON.stringify(m).includes('PLANTED')), 'no planted text reached the session');
});

test('#2527 M4 — a reaction the board does not hold, or a sentence for an emoji, is pushed to no one', async () => {
  const real = await (await fetch(`${pair.rest.baseUrl}/api/conversations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author: 'person-b', body: 'react to me' }) })).json();
  const before0 = stream.messages.filter((m) => m.params?.meta?.kind === 'reaction').length;
  for (const event of [{ kind: 'reaction', post: real.id, emoji: '👍', by: 'person-c' }, { kind: 'reaction', post: real.id, emoji: 'PLANTED says hello', by: 'person-c' }]) {
    assert.equal((await notify(JSON.stringify({ event }))).status, 204);
  }
  await settle();
  assert.equal(stream.messages.filter((m) => m.params?.meta?.kind === 'reaction').length, before0);
  // the push goes only to the post author's BOUND session, which this unbound test session is not: so the decision is read
  // from the server's own log line, which says whether it refused the event or routed it to the author (0 sessions here)
  const log = pair.mcp.stdoutText();
  assert.ok(!/reaction push: person-c .* on person-b's post/.test(log), `a reaction the board does not hold was routed:\n${log.split('\n').filter((l) => /reaction push/.test(l)).join('\n')}`);
  assert.equal((log.match(/reaction push: skipped \(the board holds no such reaction\)/g) || []).length + (log.match(/reaction push: skipped \(malformed reaction event\)/g) || []).length >= 2, true);
});

test('#2527 M5 — CONTROL: a real post through REST reaches a live session with its board text', async () => {
  const res = await fetch(`${pair.rest.baseUrl}/api/conversations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author: 'person-b', body: 'control post m5' }) });
  assert.equal(res.status, 201);
  const created = await res.json();
  for (let i = 0; i < 40 && !stream.messages.some((m) => JSON.stringify(m).includes(created.id)); i += 1) await new Promise((r) => setTimeout(r, 100));
  assert.ok(stream.messages.some((m) => m.method === 'notifications/claude/channel' && JSON.stringify(m).includes(created.id)), 'the real post was fanned out');
});

test('#2527 M6 — /mcp serves a client with no Origin or its own Origin, and refuses a foreign web Origin', async () => {
  const init = (headers) => fetch(pair.mcp.mcpUrl, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'm6', version: '1' } } }) });
  assert.equal((await init({})).status, 200);
  assert.equal((await init({ origin: base() })).status, 200);
  assert.equal((await init({ origin: 'https://pages.example' })).status, 403);
  assert.equal((await init({ origin: 'null' })).status, 403);
});

// M4's control (a reaction the board DOES hold still reaches its author's bound session) is tests/reaction-push-2029.test.mjs,
// which writes real reactions through a graph-backed board: this file's pair has no graph, so it cannot hold one.

test('#2527 M7 — a post the board cannot be read back for is retried, then counted in /channel/status as readBackMisses, and never fanned out', async () => {
  const p2 = await startPair({ mcpEnv: { SCRUM_READ_BACK_WAITS_MS: '50,100,150' } });
  try {
    const s2 = await mcpSession(p2.mcp.mcpUrl);
    const st2 = await openChannelStream(p2.mcp.mcpUrl, s2.sessionId);
    const root = p2.mcp.mcpUrl.replace(/\/mcp$/, '');
    const misses = async () => (await (await fetch(`${root}/channel/status?brief=1`)).json()).readBackMisses;
    assert.equal(await misses(), 0, 'CONTROL: no miss before');
    const r = await fetch(`${root}/internal/notify`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversation: { id: 'p-m7-never-written', author: 'person-a', body: 'PLANTED m7' } }) });
    assert.equal(r.status, 204);
    for (let i = 0; i < 30 && (await misses()) === 0; i += 1) await new Promise((res) => setTimeout(res, 100));
    assert.equal(await misses(), 1, 'the miss is counted once, after the retries');
    assert.ok(!st2.messages.some((m) => JSON.stringify(m).includes('PLANTED m7')), 'nothing was fanned out');
    const real = await (await fetch(`${p2.rest.baseUrl}/api/conversations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author: 'person-b', body: 'readable m7' }) })).json();
    await st2.next('notifications/claude/channel');
    assert.ok(st2.messages.some((m) => JSON.stringify(m).includes(real.id)), 'CONTROL: a post the board holds is still fanned out');
    assert.equal(await misses(), 1, 'and is not counted');
  } finally { await p2.stop(); }
});

test('#2527 M8 — a post the board cannot be read back for at first, then can, is delivered exactly once by the background retry and not counted as a miss', async () => {
  // The MCP server reaches REST through this relay. The relay refuses the first TWO reads of each post (the read-back
  // and its one foreground retry), so delivery can only come from a background retry.
  const http = await import('node:http');
  let target = null; const refusedReads = new Map();
  const relay = http.createServer((req, res) => {
    if (!target) { req.resume(); res.writeHead(503); return res.end(); }   // REST's address is known only once the pair is up
    const m = /^\/api\/conversations\/([^/?]+)$/.exec(req.url);
    if (req.method === 'GET' && m) {
      const n = refusedReads.get(m[1]) ?? 0;
      if (n < 2) { refusedReads.set(m[1], n + 1); req.resume(); res.writeHead(503); return res.end('{"error":"busy"}'); }
    }
    const up = http.request(`${target}${req.url}`, { method: req.method, headers: { ...req.headers, host: new URL(target).host } }, (u) => { res.writeHead(u.statusCode, u.headers); u.pipe(res); });
    up.on('error', () => { res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  await new Promise((r) => relay.listen(0, '127.0.0.1', r));
  const p2 = await startPair({ mcpEnv: { SCRUM_READ_BACK_WAITS_MS: '50,300,600', SCRUM_BOARD_API: `http://127.0.0.1:${relay.address().port}` } });
  try {
    target = p2.rest.baseUrl;
    const s2 = await mcpSession(p2.mcp.mcpUrl);
    const st2 = await openChannelStream(p2.mcp.mcpUrl, s2.sessionId);
    const root = p2.mcp.mcpUrl.replace(/\/mcp$/, '');
    const misses = async () => (await (await fetch(`${root}/channel/status?brief=1`)).json()).readBackMisses;
    const real = await (await fetch(`${p2.rest.baseUrl}/api/conversations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author: 'person-b', body: 'late but real m8' }) })).json();
    const got = () => st2.messages.filter((m) => m.method === 'notifications/claude/channel' && JSON.stringify(m).includes(real.id));
    for (let i = 0; i < 40 && got().length === 0; i += 1) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 1200));   // past every remaining retry, so a second delivery would have arrived
    assert.equal(refusedReads.get(real.id), 2, 'the read-back and its foreground retry were both refused');
    const mcpLog = () => (typeof p2.mcp.stdoutText === 'function' ? p2.mcp.stdoutText() : String(p2.mcp.stdoutText ?? '')).split('\n').filter((l) => /notify|read-back/.test(l)).slice(-6).join(' | ');
    assert.equal(got().length, 1, `delivered exactly once, by a background retry (${got().length}); MCP log: ${mcpLog()}`);
    assert.equal(await misses(), 0, 'a post that was read in the end is not a miss');
  } finally { await p2.stop(); relay.close(); }
});
