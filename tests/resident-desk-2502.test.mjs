/**
 * #2502 — A RESIDENT HAS A DESK SHE CAN REWRITE.
 *
 * A resident's only durable writing surface was the memory store, and memory_update can only APPEND to a body. A note
 * she kept current could only grow: one commitment line grew past her whole wake budget, so it could never load.
 * The design (the owner's, recorded on the card): her desk is a CARD she rewrites, read whole and first on every wake,
 * outside the memory budget. Card history keeps every version.
 *
 *   D1  THE SURFACE: `desk_rewrite` takes only `body` (no card, seat or by), and no grant means no tool.
 *   D2  REFUSED BEFORE THE WIRE: no desk bound to the seat; an empty body; a body past the hard cap, saying by how much.
 *   D3  THE WRITE: one PATCH to the bound card's description, `by` bound, a smuggled card or by dropped; past the soft
 *       cap it still writes and says so.
 *   D4  THE PROMPT: the desk leads her context, ahead of her memories, with its bytes; past the soft cap she is told;
 *       an unreadable desk is said to be unreadable, never empty; the tool is named only to a seat granted it.
 *   D5  memory_update's own description stops saying the wake ignores priority.
 *   D6  THE AGENT FIELD: deskCard is set by PATCH (a card number or null), read back, and in the graph.
 *   D7  SEAM: the real runner hands her the desk before her memories, the row records which desk and how many bytes,
 *       and a rewrite through the executor against a real board replaces the card body.
 *
 * Synthetic seats only (ada is human, pip is a resident agent).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { BOARD_TOOLS, toolsFor, makeExecutor, DESK_SOFT_BYTES, DESK_HARD_BYTES } from '../core/board-tools.mjs';
import { buildMessages } from '../core/guest-loop.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

function recorder() {
  const calls = [];
  return {
    calls,
    get: async (p) => { calls.push(['GET', p]); return { shortId: 9, version: 4 }; },
    post: async (p, body) => { calls.push(['POST', p, body]); return {}; },
    patch: async (p, body) => { calls.push(['PATCH', p, body]); return { shortId: 9, version: 2 }; },
  };
}

test('D1 THE SURFACE: on the list, body only, and no grant means no tool', () => {
  const t = BOARD_TOOLS.find((x) => x.function.name === 'desk_rewrite');
  assert.ok(t, 'desk_rewrite is on the surface');
  assert.deepEqual(Object.keys(t.function.parameters.properties), ['body'], 'no card, seat or by parameter');
  assert.match(t.function.description, /replaces/i, 'it says it replaces, not appends');
  assert.ok(!toolsFor({ toolGrants: ['card_get', 'memory_update'] }).some((x) => x.function.name === 'desk_rewrite'), 'ungranted, absent');
  assert.deepEqual(toolsFor({ toolGrants: ['desk_rewrite'] }).map((x) => x.function.name), ['desk_rewrite']);
  assert.equal(DESK_SOFT_BYTES, 2048);
  assert.equal(DESK_HARD_BYTES, 8000);
});

test('D2 REFUSED BEFORE THE WIRE, in a sentence the model can act on', async () => {
  const none = recorder();
  await assert.rejects(makeExecutor({ ...none, by: 'pip' })('desk_rewrite', { body: 'x' }), /no desk/i);
  const r = recorder();
  const ex = makeExecutor({ ...r, by: 'pip', desk: 9 });
  await assert.rejects(ex('desk_rewrite', {}), /needs a body/i);
  await assert.rejects(ex('desk_rewrite', { body: '   ' }), /needs a body/i);
  const over = 'é'.repeat(4001);   // 8,002 bytes in UTF-8, 4,001 characters: the cap is BYTES
  await assert.rejects(ex('desk_rewrite', { body: over }), (e) => /8,?002 bytes/.test(e.message) && /2 bytes over/.test(e.message));
  assert.equal(none.calls.length + r.calls.length, 0, 'nothing reached the wire');
});

test('D3 THE WRITE: one PATCH to the bound card, by bound, smuggled fields dropped; past the soft cap it writes and says so', async () => {
  const r = recorder();
  const ex = makeExecutor({ ...r, by: 'pip', desk: 9 });
  const out = await ex('desk_rewrite', { body: 'my desk', card: 1, by: 'ada', seat: 'ada' });
  assert.deepEqual(r.calls, [['GET', '/api/cards/9'], ['PATCH', '/api/cards/9', { description: 'my desk', ifVersion: 4, by: 'pip' }]], 'it writes against the version it read (#534)');
  assert.equal(out.card, 9); assert.equal(out.bytes, 7); assert.equal(out.warning, undefined);
  const big = await ex('desk_rewrite', { body: 'x'.repeat(3000) });
  assert.equal(big.bytes, 3000);
  assert.match(big.warning, /2,?048/, 'past the soft cap the answer says so');
});

const WAKE = { kind: 'mention', id: 'w1', author: 'ada', body: 'hi', createdAt: '2026-12-20T00:00:00Z' };
const text = (m) => m.map((x) => (typeof x.content === 'string' ? x.content : JSON.stringify(x.content))).join('\n');
const sys = (m) => m.filter((x) => x.role === 'system').map((x) => x.content).join('\n');
const AGENT = { seatKey: 'pip', name: 'pip', residency: 'resident', toolGrants: ['desk_rewrite', 'memory_update'], deskCard: 9, memoryBudgetBytes: 2048 };
const ASSEMBLY = { assembled: true, budgetBytes: 2048, bytes: 40, text: '## a lesson (m1 · p0)\nMEMORY-TEXT\n', included: ['m1'], omitted: [] };

test('D4 THE PROMPT: the desk leads, with its bytes; soft cap told; unreadable is not empty; named only when granted', () => {
  const m = buildMessages({ agent: AGENT, wake: WAKE, memories: ASSEMBLY, desk: { card: 9, body: 'DESK-TEXT', bytes: 9 } });
  const all = text(m);
  assert.match(all, /DESK-TEXT/);
  assert.ok(all.indexOf('DESK-TEXT') < all.indexOf('MEMORY-TEXT'), 'the desk comes before the memories');
  assert.match(all, /#9/); assert.match(all, /9 bytes of 8,?000/);
  assert.match(sys(m), /desk_rewrite/, 'a granted seat is told how to rewrite it');
  const big = buildMessages({ agent: AGENT, wake: WAKE, memories: ASSEMBLY, desk: { card: 9, body: 'x'.repeat(2100), bytes: 2100 } });
  assert.match(text(big), /past 2,?048/i);
  const bad = buildMessages({ agent: AGENT, wake: WAKE, memories: ASSEMBLY, desk: { card: 9, unreadable: true } });
  assert.match(text(bad), /could not be read/i);
  assert.doesNotMatch(text(bad), /desk is empty/i);
  const empty = buildMessages({ agent: AGENT, wake: WAKE, memories: ASSEMBLY, desk: { card: 9, body: '', bytes: 0 } });
  assert.match(text(empty), /empty/i, 'a readable empty desk says so, and says how to write it');
  const ungranted = buildMessages({ agent: { ...AGENT, toolGrants: [] }, wake: WAKE, memories: ASSEMBLY, desk: { card: 9, body: 'DESK-TEXT', bytes: 9 } });
  assert.doesNotMatch(sys(ungranted), /desk_rewrite/, 'an ungranted tool is never named');
  const noDesk = buildMessages({ agent: { ...AGENT, deskCard: null }, wake: WAKE, memories: ASSEMBLY });
  assert.doesNotMatch(text(noDesk), /your desk/i, 'a seat with no desk is told nothing about one');
});

test('D5 memory_update no longer says the wake ignores priority', () => {
  const t = BOARD_TOOLS.find((x) => x.function.name === 'memory_update');
  assert.doesNotMatch(t.function.description, /does not yet read by it/);
  assert.doesNotMatch(t.function.description, /newest ten memories, whatever their priority/);
  assert.match(t.function.description, /priority first/i);
});

async function api(base, method, p, body) {
  const r = await fetch(`${base}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
}

test('D6 deskCard is set by PATCH, read back on the agent, visible in the graph, and a bad value is refused', async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  try {
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:1' };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model, residency: 'resident', by: 'ada' })).status, 201);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { deskCard: 'mine', by: 'ada' })).status, 400);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { deskCard: 0, by: 'ada' })).status, 400);
    const ok = await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { deskCard: 42, toolGrants: ['desk_rewrite'], by: 'ada' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const pip = (await api(srv.baseUrl, 'GET', '/api/agents')).body.find((a) => a.seatKey === 'pip');
    assert.equal(pip.deskCard, 42);
    assert.deepEqual(pip.toolGrants, ['desk_rewrite'], 'the tool is grantable by name');
    const g = await api(srv.baseUrl, 'POST', '/api/graph', { query: 'SELECT ?d WHERE { ?a scrum:seatKey "pip" ; scrum:deskCard ?d }' });
    assert.equal(g.status, 200, JSON.stringify(g.body));
    assert.equal(Number(g.body.rows[0].d), 42, 'the room can ask the graph which card is a seat\'s desk');
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { deskCard: null, by: 'ada' })).status, 200);
    assert.equal((await api(srv.baseUrl, 'GET', '/api/agents')).body.find((a) => a.seatKey === 'pip').deskCard, null, 'null clears it');
  } finally { await srv.stop(); }
});

function vendor() {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      calls.push(JSON.parse(raw));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'here' }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ calls, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}
function runOnce(env, seat) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', seat], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

test('D7 SEAM: the real runner hands her the desk first and the row records it; a rewrite replaces the card body', { timeout: 60000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const v = await vendor();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-2502-'));
  try {
    const deskCard = await api(srv.baseUrl, 'POST', '/api/cards', { title: "pip's desk", description: 'THE-DESK-V1', createdBy: 'ada', by: 'ada' });
    assert.equal(deskCard.status, 201, JSON.stringify(deskCard.body));
    const n = deskCard.body.shortId;
    assert.equal((await api(srv.baseUrl, 'POST', '/api/memories', { title: 'm', body: 'A-MEMORY', owner: 'pip', by: 'pip', tags: ['agent-memory', 'pip'], priority: 'p0' })).status, 201);
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model, residency: 'resident', contextPolicy: 'artifact-only', by: 'ada' })).status, 201);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { memoryBudgetBytes: 2000, deskCard: n, by: 'ada' })).status, 200);
    const env = { SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
    await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '@pip one' });
    const r = await runOnce(env, 'pip'); assert.equal(r.code, 0, r.err + r.out);
    const msgs = (v.calls[v.calls.length - 1].messages || []).map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
    assert.match(msgs, /THE-DESK-V1/, 'the desk is in her wake');
    assert.ok(msgs.indexOf('THE-DESK-V1') < msgs.indexOf('A-MEMORY'), 'ahead of her memories');
    const rows = (await api(srv.baseUrl, 'GET', '/api/model-calls?agent=pip')).body;
    const list = Array.isArray(rows) ? rows : (rows.calls || rows.rows || []);
    const desk = list.map((x) => x.memory?.desk).find(Boolean);
    assert.deepEqual(desk, { card: n, bytes: 11, state: 'read' }, 'the row records which desk she woke with: ' + JSON.stringify(list.map((x) => x.memory)));

    // the rewrite, through the executor, against the real board
    const ex = makeExecutor({
      get: async (p) => (await api(srv.baseUrl, 'GET', p)).body,
      post: async (p, b) => (await api(srv.baseUrl, 'POST', p, b)).body,
      patch: async (p, b) => { const x = await api(srv.baseUrl, 'PATCH', p, b); if (x.status >= 400) throw new Error(JSON.stringify(x.body)); return x.body; },
      by: 'pip', desk: n,
    });
    const before = (await api(srv.baseUrl, 'GET', `/api/cards/${n}`)).body;
    const out = await ex('desk_rewrite', { body: 'THE-DESK-V2' });
    const after = (await api(srv.baseUrl, 'GET', `/api/cards/${n}`)).body;
    assert.equal(after.description, 'THE-DESK-V2', 'replaced, not appended');
    assert.ok(after.version > before.version, 'a new version, so the old text stays in history');
    assert.equal(out.card, n);
  } finally { await v.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
