/**
 * #2660 — THE DOORS. A guest's chat is "never streamed" (decision f3a1be5a): nobody meets it who did not open the chat on
 * purpose. Each door the room reads through is checked BY NAME for the chat message AND the seat's reply, and every check
 * has a control that the same door DOES carry an ordinary room post written the same way, so an empty answer cannot pass
 * for a private one. The same records are then found through the chat's own address.
 *
 *   D1  THE ROOM'S DOORS: the room list (REST and the MCP conversation_list tool), a direct open (REST and MCP
 *       conversation_get) which says not found, the changes feed, the mentions scan a guest's runner reads, another seat's
 *       deliveries, the room search (POST /api/search/all, its posts surface), memory search, the graph's list of room posts
 *       (a schema:Comment query) and recall offers. A chat line that @-mentions another seat wakes nobody.
 *   D2  THE LIVE PUSH: a room post is pushed to the MCP notify address (control); a chat message and its reply push nothing.
 *
 * NOT A DOOR, by name: POST /api/search (the card search) indexes cards only, never posts or chats. The wake log and the
 * runner's state file are the runner's (guest-chat-box-2660.test.mjs). A graph query that ASKS for the chat (its type or
 * scrum:chatText) finds it: that is opening it on purpose, which f3a1be5a allows, and D1 checks that it does, so the
 * absences are of something a deliberate reader can reach.
 * Without a python with pyoxigraph the rows are SKIPPED, and a skip is NOT a pass.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { makeBoardFixture, startRestServer, startPair, mcpSession } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const ROSTER_FILE = path.join(os.tmpdir(), `c2660d-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
after(() => { try { fs.unlinkSync(ROSTER_FILE); } catch { /* gone */ } });
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(60000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const mark = (t) => `kestrel-quay-${t}-${process.pid}-${Date.now().toString(36)}`;
const env = (dsid, exec) => ({ SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1' });
const has = (r, needle) => r.text.includes(needle);

test('D1 THE ROOM\'S DOORS carry a room post and never a chat message or its reply', { skip: SKIP, timeout: 300000 }, async () => {
  const dsid = 'c2660d-doors'; const store = tmpStore('c2660d-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const p = await startPair({ _startRest: (o) => startRestServer({ ...o, env: { ...(o.env || {}), ...env(dsid, exec) } }) });
  try {
    const base = p.rest.baseUrl;
    const since = new Date(Date.now() - 1000).toISOString();
    assert.equal((await api(base, 'POST', '/api/agents', { by: 'ada', seatKey: 'pip', prompt: 'You are pip.', name: 'Pip', model: { model: 'm', protocol: 'openai-completions' }, residency: 'guest' })).status, 201);
    assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', chatBox: true })).status, 200);
    const C = mark('chat'); const R = mark('reply'); const P = mark('post');
    // the CONTROL: a room post with the same shape (a mention of another seat, a marker) written the ordinary way
    const room = await api(base, 'POST', '/api/conversations', { author: 'ada', body: `@gizmo room ${P}` });
    assert.equal(room.status, 201, room.text);
    const line = await api(base, 'POST', '/api/seats/pip/chat', { by: 'ada', body: `@gizmo private ${C}` });
    assert.equal(line.status, 201, line.text);
    const reply = await api(base, 'POST', '/api/seats/pip/chat', { by: 'pip', body: `pip answers ${R}`, answers: [line.body.id] });
    assert.equal(reply.status, 201, reply.text);
    const doors = [
      ['the room list', () => api(base, 'GET', '/api/conversations?limit=200')],
      ['the room list since', () => api(base, 'GET', `/api/conversations?since=${encodeURIComponent(since)}`)],
      ['the mentions scan a runner reads', () => api(base, 'GET', `/api/conversations?since=${encodeURIComponent(since)}&mentions_me=gizmo`)],
      ['the changes feed', () => api(base, 'GET', `/api/changes?since=${encodeURIComponent(since)}`)],
      ['the room search (posts)', () => api(base, 'POST', '/api/search/all', { q: P.split('-').slice(0, 2).join(' ') + ' ' + C.split('-').slice(0, 2).join(' '), k: 50 })],
      // the executor is where a graph-only board answers graph_query (production runs SCRUM_BOARD_DOCUMENT=off)
      ['the graph\'s room posts', () => api(base, 'POST', '/api/graph', { by: 'ada', source: 'executor', query: 'SELECT ?p ?t WHERE { ?p a <https://schema.org/Comment> ; <https://schema.org/text> ?t }' })],
    ];
    for (const [name, read] of doors) {
      const r = await read();
      assert.equal(r.status, 200, `${name} answered (${r.status}): ${r.text.slice(0, 200)}`);
      if (name !== 'the room search (posts)' || r.body?.posts?.hits?.length) assert.ok(has(r, P) || has(r, room.body.id), `CONTROL: ${name} carries the room post`);
      for (const [what, needle] of [['the chat message', C], ['the reply', R], ['the chat id', line.body.id], ['the reply id', reply.body.id]]) {
        assert.ok(!has(r, needle), `${name} must not carry ${what}`);
      }
    }
    const search = await api(base, 'POST', '/api/search/all', { q: 'kestrel quay', k: 50 });
    assert.ok(search.body.coverage.posts.searched > 0, 'CONTROL: the room search really searched the posts surface');
    assert.ok(!has(search, C) && !has(search, R), 'and found neither chat text');
    for (const id of [line.body.id, reply.body.id]) {
      const open = await api(base, 'GET', `/api/conversations/${id}`);
      assert.equal(open.status, 404, `a direct open of a chat id as a room post says not found (${open.status})`);
      assert.ok(!has(open, C) && !has(open, R));
    }
    const dels = await api(base, 'GET', '/api/deliveries?to=gizmo');
    assert.equal(dels.status, 200, dels.text);
    assert.ok(!has(dels, line.body.id), 'the chat line\'s @gizmo made no delivery for gizmo');
    const mems = await api(base, 'GET', '/api/memories');
    assert.ok(!has(mems, C) && !has(mems, R), 'no memory holds the chat text');
    const offers = await api(base, 'POST', '/api/graph', { by: 'ada', source: 'executor', query: `SELECT ?o WHERE { ?o <https://scrumboard.local/ns#offerOn> ?x FILTER(STRSTARTS(STR(?x), "https://scrumboard.local/chat/")) }` });
    assert.equal(offers.status, 200, offers.text);
    assert.deepEqual(offers.body.rows ?? offers.body.results ?? [], [], 'no recall offer names a chat message');
    // MCP: the tools a seat reads the room with
    const session = await mcpSession(p.mcp.mcpUrl);
    const call = async (name, args) => { const r = await session.callTool(name, args); return r.result?.content?.[0]?.text ?? JSON.stringify(r); };
    const listed = await call('conversation_list', { limit: '100' });
    assert.ok(listed.includes(P) || listed.includes(room.body.id), 'CONTROL: conversation_list carries the room post');
    assert.ok(!listed.includes(C) && !listed.includes(R) && !listed.includes(line.body.id), 'conversation_list never carries the chat');
    const got = await call('conversation_get', { id: line.body.id });
    assert.ok(!got.includes(C), 'conversation_get of a chat id carries none of its text');
    const deliberate = await api(base, 'POST', '/api/graph', { by: 'ada', source: 'executor', query: 'SELECT ?t WHERE { ?m <https://scrumboard.local/ns#chatText> ?t }' });
    assert.ok(has(deliberate, C) && has(deliberate, R), 'a graph query that asks for the chat by name finds it: opened on purpose');
    // THE CHAT'S OWN ADDRESS finds both, so the absences above are of something that exists
    const own = await api(base, 'GET', '/api/seats/pip/chat');
    assert.equal(own.status, 200, own.text);
    assert.ok(has(own, C) && has(own, R), 'the chat\'s own address carries the message and the reply');
  } finally { await p.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
});

test('D2 THE LIVE PUSH: a room post is pushed; a chat message and its reply push nothing', { skip: SKIP, timeout: 180000 }, async () => {
  const dsid = 'c2660d-push'; const store = tmpStore('c2660d-push-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const seen = [];
  const cap = http.createServer(async (req, res) => { const ch = []; for await (const c of req) ch.push(c); seen.push(Buffer.concat(ch).toString('utf8')); res.end('{}'); });
  await new Promise((r) => cap.listen(0, '127.0.0.1', r));
  const rest = await startRestServer({ board: makeBoardFixture(), mcpNotifyUrl: `http://127.0.0.1:${cap.address().port}/internal/notify`, env: env(dsid, exec) });
  try {
    const base = rest.baseUrl;
    assert.equal((await api(base, 'POST', '/api/agents', { by: 'ada', seatKey: 'pip', prompt: 'You are pip.', name: 'Pip', model: { model: 'm', protocol: 'openai-completions' }, residency: 'guest' })).status, 201);
    assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', chatBox: true })).status, 200);
    const room = await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@gizmo a room post' });
    assert.equal(room.status, 201);
    for (let k = 0; k < 50 && !seen.some((s) => s.includes(room.body.id)); k++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(seen.some((s) => s.includes(room.body.id)), 'CONTROL: the room post was pushed to the notify address');
    const before = seen.length;
    const line = await api(base, 'POST', '/api/seats/pip/chat', { by: 'ada', body: '@gizmo a private line' });
    const reply = await api(base, 'POST', '/api/seats/pip/chat', { by: 'pip', body: 'a private answer', answers: [line.body.id] });
    assert.equal(line.status, 201); assert.equal(reply.status, 201);
    await new Promise((r) => setTimeout(r, 1500));
    const after = seen.slice(before);
    assert.ok(!after.some((s) => s.includes(line.body.id) || s.includes(reply.body.id) || s.includes('private')), `nothing about the chat was pushed: ${after.join(' | ').slice(0, 300)}`);
  } finally { await rest.stop(); cap.close(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
});
