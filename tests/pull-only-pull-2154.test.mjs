/**
 * #2154 (PO decision 2026-12-05 05:22Z) — "check the board", for a pull-only seat, means "pull MY waiting posts". A room
 * list hands the newest ~24 KB of the whole room, so a seat whose waiting posts are older than that is never handed them,
 * and its 📬 count cannot fall however often it is asked to look. The tool `my_waiting_posts` hands the CALLER's own
 * unmarked delivery rows, OLDEST first, in a byte-bounded page, and reports exactly the posts it handed. It reads only the
 * caller's rows: the seat is the key's, never an argument.
 *
 * ROWS (executor-backed; invented seats: ada writes, olwen is pull-only, kit is an ordinary keyed seat)
 *   P1  through the MCP host: of olwen's waiting posts the OLDEST are handed first, the page stops at the byte budget, the
 *       count falls by exactly what was handed, and a second call hands the next oldest
 *   P2  the rows are the caller's own: kit's key is handed kit's post and none of olwen's (CONTROL: olwen's stay unmarked)
 *   P3  REST refuses another seat's key (403) and no key (401), and writes nothing either way
 *   P4  a session with no seat key is told so, and nothing is marked
 *   P5  with nothing waiting the answer is empty and says nothing remains
 *   B1  the budget is UTF-8 BYTES: two non-ASCII posts that fit together by .length do not fit by bytes, so one is handed
 *   B2  a post too big for the budget at the head of the queue goes out as a bounded EXCERPT (truncated, its full size,
 *       how to read it whole) and is NOT marked, since an excerpt is not a delivery; the posts behind it are handed and
 *       marked; a whole-post conversation_get with the seat's key clears it, and then nothing is waiting
 *   B3  the budget holds for the result AS SENT (jsonResult pretty-prints): two posts that fit as compact JSON but not
 *       as the sent text are not handed together
 * Every budget assertion is on the tool result's own text, in UTF-8 bytes: the thing the client receives.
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
const DSID = 'pull-only-pull-2154';
const KEYED = ['ada', 'olwen', 'kit'];
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'po-pull-2154-'));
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

let exec, rest, mcp;
const EXEC_STORE = SKIP ? null : tmpStore('po-pull-2154-store-');
// a budget that holds two of the ~1.2 KB posts below, not three
const BUDGET = 3000;
before(async () => {
  if (SKIP) return;
  exec = await startExecutor({ store: EXEC_STORE, datasetId: DSID, create: true });
  rest = await startRestServer({ board: makeBoardFixture(), env: {
    SCRUM_ROSTER_FILE: ROSTER, SCRUM_SEAT_TOKENS: TOKENS, SCRUM_AUTH: '', SCRUM_DATA_DIR: DATA,
    SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl,
    SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1', SCRUM_GRAPH_UNIT_LOGBORN: '1',
    SCRUM_SEAT_INBOX_TICK_MS: '300', SCRUM_ATTENTION_MIN_MS: '0',
  } });
  mcp = await startMcpServer({ restApiBase: rest.baseUrl, env: { SCRUM_SEAT_TOKENS: TOKENS, SCRUM_CONV_LIST_BUDGET: String(BUDGET), MCP_ROSTER_REFRESH_MS: '200' } });
  await sleep(600);   // the roster has been read
});
after(async () => {
  if (mcp) await mcp.stop();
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
const marked = async (seat, postId) => Boolean((await rowOf(seat, postId))?.retrieved);
const waitingCount = async (seat) => { const r = await call('GET', '/api/seats/attention'); assert.equal(r.status, 200, r.text); return r.json.seats[seat].waiting.count; };
/** n posts naming `seat`, each ~`size` bytes of body, oldest first, each with its row made */
async function postsFor(seat, n, size = 800) {
  const ps = [];
  for (let i = 0; i < n; i++) ps.push(await say('ada', `${seat}, question ${i} ${crypto.randomUUID()} ${'q'.repeat(size)}`));
  for (const p of ps) await until(() => rowOf(seat, p.id), 20000, `the row for ${p.id}`);
  return ps;
}
/** every post still unmarked for `seat`, so a row starts from nothing waiting (an excerpted post is read whole to clear) */
async function drain(seat) {
  for (let i = 0; i < 50; i++) {
    const s = await session(seat);
    const r = await pull(s);
    if (!r.posts.length) return;
    for (const p of r.posts.filter((x) => x.truncated)) await s.callTool('conversation_get', { id: p.id });
  }
  assert.fail(`${seat}'s waiting posts drained`);
}
const session = (seat) => mcpSession(mcp.mcpUrl, seat ? { headers: { Authorization: `Bearer ${TOK[seat]}` } } : {});
/** the tool's answer as JSON (it answers one text block); `sentBytes` is that text's own UTF-8 size */
let sentBytes = null;
async function pull(s) {
  const env = await s.callTool('my_waiting_posts', {});
  const res = env.result;
  assert.ok(res && !res.isError, `the tool answered: ${JSON.stringify(env).slice(0, 400)}`);
  assert.equal(res.content.length, 1, 'one text block');
  sentBytes = Buffer.byteLength(res.content[0].text, 'utf8');
  return JSON.parse(res.content[0].text);
}

test('#2154 P1 the oldest waiting posts are handed first, bounded by bytes; the count falls by exactly what was handed; the next call hands the next oldest', T, async () => {
  await drain('olwen');
  const ps = await postsFor('olwen', 3);
  const n0 = await until(async () => { const n = await waitingCount('olwen'); return n === 3 ? n : null; }, 20000, 'three waiting');
  // a newer room post that is NOT hers: a room list would hand this first; her pull must not
  await say('ada', `room chatter ${crypto.randomUUID()}`);

  const first = await pull(await session('olwen'));
  const ids1 = first.posts.map((p) => p.id);
  assert.deepEqual(ids1, [ps[0].id, ps[1].id], 'the two oldest, in order, and the budget stopped the third');
  assert.equal(first.handed, 2, 'it says what it handed');
  assert.equal(first.more, true, 'it says more is waiting');
  assert.ok(sentBytes <= BUDGET, `the result as sent fits the byte budget (${sentBytes})`);
  assert.ok(await marked('olwen', ps[0].id) && await marked('olwen', ps[1].id), 'the handed posts are marked');
  assert.equal(await marked('olwen', ps[2].id), false, 'the one not handed is not');
  assert.equal(await waitingCount('olwen'), n0 - 2, 'the count fell by exactly what was handed');

  const second = await pull(await session('olwen'));
  assert.deepEqual(second.posts.map((p) => p.id), [ps[2].id], 'the next call hands the next oldest');
  assert.equal(second.more, false);
  assert.equal(await waitingCount('olwen'), 0);
});

test('#2154 P2 the rows are the caller\'s own: kit is handed kit\'s post and none of olwen\'s', T, async () => {
  await drain('olwen'); await drain('kit');
  const [o] = await postsFor('olwen', 1);
  const [k] = await postsFor('kit', 1);
  const r = await pull(await session('kit'));
  const ids = r.posts.map((p) => p.id);
  assert.ok(ids.includes(k.id), 'kit is handed kit\'s post');
  assert.ok(!ids.includes(o.id), 'and not olwen\'s');
  assert.equal(await marked('olwen', o.id), false, 'CONTROL: olwen\'s row is untouched');
  assert.equal(await marked('kit', k.id), true);
});

test('#2154 P3 REST answers only the seat\'s own key, and a refused call writes nothing', T, async () => {
  await drain('olwen');
  const [p] = await postsFor('olwen', 1);
  assert.equal((await call('GET', '/api/seats/olwen/waiting', undefined, 'kit')).status, 403, 'another seat\'s key');
  assert.equal((await call('GET', '/api/seats/olwen/waiting')).status, 401, 'no key');
  const own = await call('GET', '/api/seats/olwen/waiting', undefined, 'olwen');
  assert.equal(own.status, 200, own.text);
  assert.ok(own.json.posts.some((x) => x.id === p.id), 'CONTROL: her own key sees it');
  await sleep(1000);
  assert.equal(await marked('olwen', p.id), false, 'reading the list marks nothing: only the host\'s report of what it handed does');
});

test('#2154 P4 a session without a seat key is told so, and nothing is marked', T, async () => {
  await drain('olwen');
  const [p] = await postsFor('olwen', 1);
  const s = await session(null);
  const env = await s.callTool('my_waiting_posts', {});
  assert.equal(env.result?.isError, true, `refused by the tool itself: ${JSON.stringify(env).slice(0, 400)}`);
  assert.match(JSON.stringify(env.result.content), /key/i, 'the refusal names the missing key');
  assert.equal(await marked('olwen', p.id), false);
});

test('#2154 P5 with nothing waiting the answer is empty and says nothing remains', T, async () => {
  await drain('olwen');
  const r = await pull(await session('olwen'));
  assert.deepEqual(r.posts, []);
  assert.equal(r.handed, 0);
  assert.equal(r.more, false);
});

test('#2154 B1 the budget is UTF-8 bytes: two non-ASCII posts that fit together by .length do not fit by bytes', T, async () => {
  await drain('olwen');
  const ps = [];
  for (let i = 0; i < 2; i++) ps.push(await say('ada', `olwen, euro ${i} ${crypto.randomUUID()} ${'€'.repeat(650)}`));
  for (const p of ps) await until(() => rowOf('olwen', p.id), 20000, `the row for ${p.id}`);
  const r = await pull(await session('olwen'));
  const both = JSON.stringify(ps);
  assert.ok(both.length <= BUDGET && Buffer.byteLength(both, 'utf8') > BUDGET, 'PRECONDITION: the two fit by .length, not by bytes');
  assert.deepEqual(r.posts.map((p) => p.id), [ps[0].id], 'only the oldest fits by bytes');
  assert.ok(sentBytes <= BUDGET, `the result as sent is within the byte budget (${sentBytes})`);
  assert.equal(r.more, true);
  assert.equal(await marked('olwen', ps[1].id), false, 'the one not handed is not marked');
});

test('#2154 B2 an oversized post at the head is excerpted and NOT marked; the posts behind it are handed and marked; reading it whole clears it', T, async () => {
  await drain('olwen');
  const big = await say('ada', `olwen, a long one ${crypto.randomUUID()} ${'z'.repeat(6000)}`);
  const small = await say('ada', `olwen, short ${crypto.randomUUID()}`);
  for (const p of [big, small]) await until(() => rowOf('olwen', p.id), 20000, `the row for ${p.id}`);
  await until(async () => (await waitingCount('olwen')) === 2, 20000, 'two waiting');
  const s = await session('olwen');
  const r = await pull(s);
  assert.ok(sentBytes <= BUDGET, `the result as sent is within the byte budget (${sentBytes})`);
  assert.deepEqual(r.posts.map((p) => p.id), [big.id, small.id], 'the excerpt holds its place at the head; the queue continues behind it');
  const ex = r.posts[0];
  assert.equal(ex.truncated, true);
  assert.ok(ex.bytes >= 6000, `its full size is stated (${ex.bytes})`);
  assert.ok(big.body.startsWith(ex.body) && ex.body.length < big.body.length, 'the excerpt is a prefix of the body');
  assert.match(JSON.stringify(ex), /conversation_get/, 'it says how to read it whole');
  assert.equal(r.handed, 1, 'only the whole post counts as handed');
  assert.equal(r.more, true, 'the excerpted post is still waiting');
  assert.equal(await marked('olwen', small.id), true, 'the post behind it is marked');
  await sleep(1000);
  assert.equal(await marked('olwen', big.id), false, 'an excerpt is not a delivery: not marked');
  assert.equal(await waitingCount('olwen'), 1);
  // the continuation that exists: a whole-post read with her key
  const got = await s.callTool('conversation_get', { id: big.id });
  assert.ok(!got.result?.isError, JSON.stringify(got).slice(0, 300));
  assert.equal(JSON.parse(got.result.content[0].text).body, big.body, 'the whole post reached the client, not a capped part of it');
  await until(() => marked('olwen', big.id), 20000, 'the whole read marks it');
  const after = await pull(await session('olwen'));
  assert.deepEqual(after.posts, []);
  assert.equal(after.more, false);
});

test('#2154 B3 the budget holds for the result as sent: two posts that fit as compact JSON but not as the sent text are not handed together', T, async () => {
  await drain('olwen');
  const ps = await postsFor('olwen', 2, 1150);
  const page = await call('GET', '/api/seats/olwen/waiting', undefined, 'olwen');
  const wire = page.json.posts.filter((p) => ps.some((x) => x.id === p.id));
  assert.equal(wire.length, 2, 'PRECONDITION: both are waiting');
  const compact = Buffer.byteLength(JSON.stringify(wire), 'utf8');
  const asSent = Buffer.byteLength(JSON.stringify({ seat: 'olwen', handed: 2, marked: 2, more: false, posts: wire }, null, 2), 'utf8');
  assert.ok(compact <= BUDGET && asSent > BUDGET, `PRECONDITION: the pair fits compact (${compact}) but not as sent (${asSent})`);
  const r = await pull(await session('olwen'));
  assert.ok(sentBytes <= BUDGET, `the result as sent is within the byte budget (${sentBytes})`);
  assert.deepEqual(r.posts.map((p) => p.id), [ps[0].id], 'only the oldest is handed');
  assert.equal(r.more, true);
});
