/**
 * #2154 — a pull-only seat (roster `opensWhen: asked`, #2077) reads the board only when a human tells it to. A post
 * addressed to it waits silently, and the human who is its only way in cannot see how many are waiting.
 *
 * What clears a post from "waiting" is RECEIPT, never activity: #1902's `retrieved` mark on the seat's delivery row,
 * written for exactly the posts its session was handed. The MCP host trims a room list to a byte budget AFTER REST
 * answers (capConversations), so only the host knows what reached the seat: it reports those ids, with the seat's own
 * key, to POST /api/seats/:seat/fetched. A card read, a status read or a REST list the host trimmed clears nothing.
 *
 * ROWS (executor-backed; invented seats: ada writes, olwen is pull-only, kit is an ordinary keyed seat)
 *   W1  the report counts olwen's waiting posts since a stated boundary; her own key reporting one post clears that one
 *   W2  CONTROL: her key reading a card, the seat states and a REST room list clears NOTHING (the false zero)
 *   W3  the endpoint writes only the caller's own rows: another seat's key, no key, or a malformed body is refused
 *   W4  an ordinary seat has no `waiting` block: the count is for pull-only seats
 *   W5  #2711: ?only=waiting answers those blocks alone, the same as the whole report's, and asks the graph for nothing
 *       else; an unknown `only`, or a parameter the route does not know, is refused by name
 *   W6  #2711: each shape keeps its own answer for a while, and a new mark makes the next one fresh
 *   M1  end to end through the MCP host: three posts name olwen, the byte budget trims two away, and only the one that
 *       reached her session is cleared
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { startRestServer, makeBoardFixture, startMcpServer, mcpSession } from './helpers/harness.mjs';
import { HAVE_PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { mintToken, hashToken } from '../core/credentials.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const T = { skip: SKIP, timeout: 240000 };
const DSID = 'pull-only-2154';
const KEYED = ['ada', 'olwen', 'kit'];
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'po-2154-'));
const DATA = path.join(TMP, 'data'); fs.mkdirSync(DATA);
const ROSTER = path.join(TMP, 'roster.json');
fs.writeFileSync(ROSTER, JSON.stringify({ seats: {
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' },
  olwen: { name: 'Olwen', glyph: 'o', color: '#c4a07c', reachesBy: 'a desktop chat', opensWhen: 'asked' },
  kit: { name: 'Kit', glyph: 'k', color: '#a07cc4' },
  board: { name: 'Board', glyph: 'b', color: '#8899aa', kind: 'system' },
} }));
const TOK = Object.fromEntries(KEYED.map((s) => [s, mintToken()]));
const TOKENS = path.join(TMP, 'seat-tokens.json');
{
  const at = (h) => new Date(Date.now() + h * 3600_000).toISOString();
  fs.writeFileSync(TOKENS, JSON.stringify({ seats: Object.fromEntries(KEYED.map((s) => [s, { credentials: [{ tokenHash: hashToken(TOK[s]), scope: 'act', issuedAt: at(-1), expiresAt: at(24), issuedBy: 'test', revokedAt: null, note: null }] }])) }));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 20000, what = 'the condition') {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; assert.ok(Date.now() < end, `${what} held within ${ms} ms`); await sleep(150); }
}

let exec, rest;
const EXEC_STORE = SKIP ? null : tmpStore('po-2154-store-');
before(async () => {
  if (SKIP) return;
  exec = await startExecutor({ store: EXEC_STORE, datasetId: DSID, create: true });
  rest = await startRestServer({ board: makeBoardFixture(), env: {
    SCRUM_ROSTER_FILE: ROSTER, SCRUM_SEAT_TOKENS: TOKENS, SCRUM_AUTH: '', SCRUM_DATA_DIR: DATA,
    SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl,
    SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1', SCRUM_GRAPH_UNIT_LOGBORN: '1',
    SCRUM_SEAT_INBOX_TICK_MS: '300', SCRUM_ATTENTION_MIN_MS: '0',
  } });
});
after(async () => {
  if (rest) await rest.stop();
  if (exec) await killExecutor(exec);
  for (const d of [TMP, EXEC_STORE]) if (d) fs.rmSync(d, { recursive: true, force: true });
});

const call = async (method, route, payload, seat = null) => {
  const headers = { ...(seat ? { authorization: `Bearer ${TOK[seat]}` } : {}), ...(payload !== undefined ? { 'content-type': 'application/json' } : {}) };
  const r = await fetch(`${rest.baseUrl}${route}`, { method, headers, ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}), signal: AbortSignal.timeout(60000) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, text, json };
};
const say = async (author, body) => { const r = await call('POST', '/api/conversations', { author, body }, author); assert.equal(r.status, 201, r.text); return r.json; };
const rowOf = async (seat, postId) => ((await call('GET', `/api/deliveries?conversation=${encodeURIComponent(postId)}`)).json?.deliveries ?? []).find((d) => d.to === seat) ?? null;
const attention = async () => { const r = await call('GET', '/api/seats/attention'); assert.equal(r.status, 200, r.text); return r.json; };
/** three posts naming olwen, each with its row made (the reconciler has passed them) */
async function threeFor(seat = 'olwen') {
  const ps = [];
  for (let i = 0; i < 3; i++) ps.push(await say('ada', `${seat}, question ${i} ${crypto.randomUUID()}`));
  for (const p of ps) await until(() => rowOf(seat, p.id), 20000, `the row for ${p.id}`);
  return ps;
}
const waitingOf = async (seat) => (await attention()).seats[seat].waiting;

test('#2154 W1 the report counts a pull-only seat\'s waiting posts since a stated boundary; her own key reporting one clears exactly that one', T, async () => {
  const before0 = (await waitingOf('olwen')).count;
  const ps = await threeFor();
  const w = await until(async () => { const x = await waitingOf('olwen'); return x.count === before0 + 3 ? x : null; }, 20000, 'three more waiting');
  assert.equal(typeof w.since, 'string', 'the boundary is stated');
  assert.ok(Date.parse(w.since) <= Date.parse(ps[0].createdAt), 'the boundary is not after the posts it counts');
  assert.match(w.means, /delivered|handed/i, 'the payload says what clears a post');
  const r = await call('POST', '/api/seats/olwen/fetched', { posts: [ps[1].id] }, 'olwen');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.marked, 1);
  const after1 = await until(async () => { const x = await waitingOf('olwen'); return x.count === before0 + 2 ? x : null; }, 20000, 'one cleared');
  assert.equal(typeof after1.lastFetchedAt, 'string', 'last fetched is the newest mark: durable, from the rows');
  assert.ok((await rowOf('olwen', ps[1].id)).retrieved, 'the reported post is marked');
  assert.equal((await rowOf('olwen', ps[0].id)).retrieved ?? null, null, 'an unreported one is not');
  assert.equal((await rowOf('olwen', ps[2].id)).retrieved ?? null, null);
  // a repeat is harmless: the row is already marked, nothing more is written
  const again = await call('POST', '/api/seats/olwen/fetched', { posts: [ps[1].id] }, 'olwen');
  assert.equal(again.status, 200); assert.equal(again.json.marked, 0);
});

test('#2154 W2 CONTROL activity is not receipt: a card read, the seat states and a REST room list clear nothing', T, async () => {
  await threeFor();
  const n0 = await until(async () => { const x = await waitingOf('olwen'); return x.count > 0 ? x.count : null; }, 20000, 'something waiting');
  for (const route of ['/api/cards', '/api/seats/state', '/api/conversations?limit=200', '/api/conversations?attachedTo=null&limit=40']) {
    const r = await call('GET', route, undefined, 'olwen');
    assert.equal(r.status, 200, `${route}: ${r.text.slice(0, 200)}`);
  }
  await sleep(1500);   // any write a read could have started has landed
  assert.equal((await waitingOf('olwen')).count, n0, 'nothing she was not handed is cleared');
});

test('#2154 W3 the endpoint writes only the caller\'s own rows', T, async () => {
  const [p] = await threeFor();
  assert.equal((await call('POST', '/api/seats/olwen/fetched', { posts: [p.id] }, 'kit')).status, 403, 'another seat\'s key');
  assert.equal((await call('POST', '/api/seats/olwen/fetched', { posts: [p.id] })).status, 401, 'no key');
  assert.equal((await call('POST', '/api/seats/olwen/fetched', { posts: 'nope' }, 'olwen')).status, 400, 'posts must be a list');
  assert.equal((await call('POST', '/api/seats/olwen/fetched', { posts: Array.from({ length: 201 }, (_, i) => `p${i}`) }, 'olwen')).status, 400, 'bounded');
  assert.equal((await rowOf('olwen', p.id)).retrieved ?? null, null, 'none of the refused calls marked anything');
});

test('#2154 W4 an ordinary seat has no waiting block', T, async () => {
  const a = await attention();
  assert.equal(a.seats.kit.waiting, undefined);
  assert.ok(a.seats.olwen.waiting, 'CONTROL: the pull-only seat has one');
});

test('#2711 W5 ?only=waiting is the whole report\'s waiting blocks and nothing else; a mistyped request is refused', T, async () => {
  await threeFor();
  await until(async () => (await waitingOf('olwen')).count >= 3, 20000, 'something waiting');
  const only = await call('GET', '/api/seats/attention?only=waiting');
  assert.equal(only.status, 200, only.text);
  const all = await attention();
  assert.deepEqual(Object.keys(only.json.seats), ['olwen'], 'the pull-only seat, and no other');
  assert.deepEqual(only.json.seats.olwen, { name: 'Olwen', waiting: all.seats.olwen.waiting }, 'the same block, in the same place');
  assert.equal('room' in only.json, false, 'the rest of the report was not made');
  for (const [qs, says] of [['only=wating', /waiting/], ['only=', /waiting/], ['onyl=waiting', /onyl/]]) {
    const r = await call('GET', `/api/seats/attention?${qs}`);
    assert.equal(r.status, 400, `${qs}: ${r.text.slice(0, 120)}`);
    assert.match(r.json.error, says, 'it names what it knows, or what it does not');
  }
});

test('#2711 W6 each shape of the report keeps its own answer, and a new mark makes the next one fresh', T, async () => {
  const [p] = await threeFor();
  const n = (await waitingOf('olwen')).count;
  const dir = fs.mkdtempSync(path.join(TMP, 'kept-'));
  const kept = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: ROSTER, SCRUM_SEAT_TOKENS: TOKENS, SCRUM_AUTH: '', SCRUM_DATA_DIR: dir, SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl,
    SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1', SCRUM_GRAPH_UNIT_LOGBORN: '1', SCRUM_SEAT_INBOX: '0', SCRUM_ATTENTION_MIN_MS: '60000' } });
  try {
    const ask = async (qs) => (await (await fetch(`${kept.baseUrl}/api/seats/attention${qs}`)).json());
    const first = await ask('?only=waiting');
    assert.equal(first.seats.olwen.waiting.count, n); assert.equal(first.cached, undefined);
    assert.equal((await ask('?only=waiting')).cached, true, 'CONTROL: the answer is kept');
    const all = await ask('');
    assert.equal(all.cached, undefined, 'the whole report is not answered from the other shape'); assert.ok(all.room);
    const r = await fetch(`${kept.baseUrl}/api/seats/olwen/fetched`, { method: 'POST', headers: { authorization: `Bearer ${TOK.olwen}`, 'content-type': 'application/json' }, body: JSON.stringify({ posts: [p.id] }) });
    assert.equal((await r.json()).marked, 1);
    for (const qs of ['?only=waiting', '']) {
      const next = await ask(qs);
      assert.equal(next.cached, undefined, `${qs || 'the whole report'}: made again`);
      assert.equal(next.seats.olwen.waiting.count, n - 1, 'and it has the mark');
    }
  } finally { await kept.stop(); }
});

test('#2154 M1 end to end through the MCP host: of three posts naming her, the byte budget trims two away, and only the one she was handed is cleared', T, async () => {
  const old = await threeFor();
  const [m1, m2] = old;
  for (let i = 0; i < 12; i++) await say('ada', `filler ${i} ${'x'.repeat(400)}`);
  const m3 = await say('ada', `olwen, the newest question ${crypto.randomUUID()}`);
  await until(() => rowOf('olwen', m3.id), 20000, 'the newest row');
  const mcp = await startMcpServer({ restApiBase: rest.baseUrl, env: { SCRUM_SEAT_TOKENS: TOKENS, SCRUM_CONV_LIST_BUDGET: '3000', MCP_ROSTER_REFRESH_MS: '200' } });
  try {
    await sleep(600);   // the roster (with opensWhen) has been read
    const s = await mcpSession(mcp.mcpUrl, { headers: { Authorization: `Bearer ${TOK.olwen}` } });
    const res = await s.callTool('conversation_list', {});
    const text = JSON.stringify(res);
    assert.ok(text.includes(m3.id), 'PRECONDITION: the newest post reached her');
    assert.ok(!text.includes(m1.id) && !text.includes(m2.id), 'PRECONDITION: the budget trimmed the older two away');
    await until(async () => (await rowOf('olwen', m3.id)).retrieved, 20000, 'the delivered post marked');
    await sleep(1000);
    assert.equal((await rowOf('olwen', m1.id)).retrieved ?? null, null, 'a trimmed post is NOT cleared');
    assert.equal((await rowOf('olwen', m2.id)).retrieved ?? null, null, 'a trimmed post is NOT cleared');
  } finally { await mcp.stop(); }
});
