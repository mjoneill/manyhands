/**
 * #2811 — the board's three routes for what a seat is doing now, on a real board with real seat keys, in both sign-in modes.
 *
 *   POST /api/seats/:seat/now   the seat's own key only; kept in memory, never written to the graph
 *   GET  /api/seats/now         for the room: no private work, by the board's own answer and not by the page's choice
 *   GET  /api/seats/:seat/now   for the seat's own page
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { mintToken, hashToken } from '../core/credentials.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const T = { skip: SKIP, timeout: 240000 };
const DSID = 'now-2811';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'now-2811-'));
const ROSTER = path.join(TMP, 'roster.json'); const TOKENS = path.join(TMP, 'seat-tokens.json');
fs.writeFileSync(ROSTER, JSON.stringify({ seats: {
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, pip: { name: 'Pip', glyph: 'p', color: '#c4a07c' }, kit: { name: 'Kit', glyph: 'k', color: '#a07cc4' },
  board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' },
} }));
const TOK = Object.fromEntries(['ada', 'pip', 'kit'].map((s) => [s, mintToken()]));
const at = (h) => new Date(Date.now() + h * 3600_000).toISOString();
fs.writeFileSync(TOKENS, JSON.stringify({ seats: Object.fromEntries(Object.keys(TOK).map((s) => [s, { credentials: [{ tokenHash: hashToken(TOK[s]), scope: s === 'ada' ? 'admin' : 'act', issuedAt: at(-1), expiresAt: at(24), issuedBy: 'test' }] }])) }));

const store = SKIP ? null : tmpStore('now-2811-store-');
let exec, gc, open, strict;   // `open` observes sign-in, `strict` requires it: two boards, one graph after the other
const start = (auth) => {
  const dir = fs.mkdtempSync(path.join(TMP, 'data-'));
  return startRestServer({ board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: ROSTER, SCRUM_SEAT_TOKENS: TOKENS, SCRUM_AUTH: auth, SCRUM_DATA_DIR: dir, SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl,
    SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1', SCRUM_GRAPH_UNIT_LOGBORN: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1' } });
};
const call = async (b, method, route, payload, seat = null) => {
  const r = await fetch(`${b.baseUrl}${route}`, { method, headers: { ...(seat ? { authorization: `Bearer ${TOK[seat]}` } : {}), ...(payload ? { 'content-type': 'application/json' } : {}) }, ...(payload ? { body: typeof payload === 'string' ? payload : JSON.stringify(payload) } : {}), signal: AbortSignal.timeout(60000) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text };
};
async function boardWithPip(auth) {
  const b = await start(auth);
  const a = await call(b, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model: { model: 'fake', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:9' }, residency: 'guest', by: 'ada' }, 'ada');
  assert.ok(a.status === 201 || (a.status === 409 && /already exists/.test(a.text)), a.text);   // the boards share one graph, which keeps the seat's record
  return b;
}
before(async () => {
  if (SKIP) return;
  exec = await startExecutor({ store, datasetId: DSID, create: true });
  gc = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: DSID, timeoutMs: 30000, label: 'now-2811-test' });
  open = await boardWithPip('');
});
after(async () => {
  for (const b of [open, strict]) if (b) await b.stop();
  if (exec) await killExecutor(exec);
  for (const d of [TMP, store]) if (d) fs.rmSync(d, { recursive: true, force: true });
});

const RUN = Date.now(); let n = 0;
const report = (b, body, seat = 'pip', to = 'pip') => call(b, 'POST', `/api/seats/${to}/now`, { run: RUN, n: ++n, origin: 'room', ...body }, seat);
const check = (b) => report(b, { state: 'checked', seenTo: new Date().toISOString(), waiting: [] });
const room = async (b) => (await call(b, 'GET', '/api/seats/now', null, 'kit')).json;
const page = async (b, seat = 'kit') => (await call(b, 'GET', '/api/seats/pip/now', null, seat)).json;
const say = async (b, body, author = 'ada') => { const r = await call(b, 'POST', '/api/conversations', { author, body }, author); assert.equal(r.status, 201, r.text); return r.json; };

test('#2811 W1 only the seat\'s own key can report, in both sign-in modes; a refused report changes nothing', T, async () => {
  const both = async (b, mode) => {
    const first = await check(b); assert.equal(first.status, 200, `${mode} ${first.text}`); const was = JSON.stringify(await room(b));
    assert.equal((await room(b)).seats.pip.state, 'quiet');
    const forged = { state: 'working', startedAt: new Date().toISOString() };
    const none = await report(b, forged, null); assert.equal(none.status, 401, `${mode} ${none.text}`); assert.equal(none.json.code, 'AUTH_REQUIRED');
    const other = await report(b, forged, 'kit'); assert.equal(other.status, 403, `${mode} ${other.text}`); assert.equal(other.json.code, 'SEAT_NOT_SELF');
    const admin = await report(b, forged, 'ada'); assert.equal(admin.status, 403, `${mode}: not even an owner's key`);
    const across = await report(b, forged, 'pip', 'kit'); assert.equal(across.status, 403, `${mode}: its own key, for another seat`);
    assert.equal(JSON.stringify(await room(b)), was, mode);
  };
  await both(open, 'observe');
  await open.stop(); open = null;
  strict = await boardWithPip('required');
  await both(strict, 'required');
  assert.equal((await call(strict, 'GET', '/api/seats/now')).status, 401, 'where reads need a key, so does this one');
  await strict.stop(); strict = null; open = await boardWithPip('');
});

test('#2811 W2 a report that is not one is refused by name, and a seat the board does not run cannot report', T, async () => {
  for (const x of [{ state: 'working' }, { state: 'checked', text: 'hello' }, { state: 'dancing' }]) {
    const r = await report(open, x); assert.equal(r.status, 400, r.text); assert.equal(r.json.code, 'SEAT_NOW_INVALID');
  }
  const junk = await call(open, 'POST', '/api/seats/pip/now', '{not json', 'pip'); assert.equal(junk.status, 400); assert.equal(junk.json.code, 'SEAT_NOW_INVALID');
  const big = await call(open, 'POST', '/api/seats/pip/now', { run: RUN, n: ++n, origin: 'room', state: 'checked', pad: 'x'.repeat(20_000) }, 'pip');
  assert.ok([400, 413].includes(big.status), String(big.status));
  const kit = await report(open, { state: 'checked' }, 'kit', 'kit'); assert.equal(kit.status, 404); assert.equal(kit.json.code, 'UNKNOWN_SEAT');
});

test('#2811 W3 a room message that names the seat is waiting before the runner looks; others are not', T, async () => {
  await check(open); assert.equal((await room(open)).seats.pip.waiting, 0);
  await say(open, 'nothing for anyone'); await say(open, '@kit hello'); await say(open, '@pip a note to myself', 'pip');
  assert.equal((await room(open)).seats.pip.state, 'quiet');
  const p = await say(open, 'hello @pip'); const v = (await room(open)).seats.pip;
  assert.equal(v.state, 'waiting'); assert.equal(v.waiting, 1); assert.equal(v.since, p.createdAt);
  await report(open, { state: 'working', startedAt: new Date().toISOString(), seenTo: p.createdAt, waiting: [] });
  assert.equal((await room(open)).seats.pip.state, 'working'); assert.equal((await room(open)).seats.pip.waiting, 0);
  await report(open, { state: 'ended' }); assert.equal((await room(open)).seats.pip.state, 'quiet');
});

test('#2811 W4 private work is on the seat\'s page and nowhere in the room\'s answer', T, async () => {
  await check(open); const was = await call(open, 'GET', '/api/seats/now', null, 'kit');
  const r = await call(open, 'POST', '/api/seats/pip/now', { run: RUN, n: 1, origin: 'private', state: 'working', startedAt: new Date().toISOString() }, 'pip');
  assert.equal(r.status, 200, r.text);
  const mine = await page(open); assert.equal(mine.now.state, 'working');
  assert.deepEqual([Object.keys(mine), Object.keys(mine.now).sort()], [['seat', 'now'], ['since', 'state', 'waiting', 'waitingSince']], 'a state, times and a count: nothing of what is said');
  assert.equal((await call(open, 'GET', '/api/seats/now', null, 'kit')).text, was.text, 'the same bytes');
  await call(open, 'POST', '/api/seats/pip/now', { run: RUN, n: 2, origin: 'private', state: 'ended' }, 'pip');
  assert.equal((await page(open)).now.state, 'quiet');
});

test('#2811 W5 nothing is written to the graph', T, async () => {
  const all = async () => { const r = await gc.query('SELECT ?s ?p WHERE { GRAPH ?g { ?s ?p ?o } }'); assert.ok(r.ok, r.reason); return r.rows.map((x) => `${x.s.value} ${x.p.value}`).sort(); };
  // the posts of the tests above are still being offered to seats: wait until the graph stands still
  let was = await all(); for (let i = 0; i < 60; i++) { await new Promise((r) => setTimeout(r, 1000)); const now = await all(); if (now.length === was.length) break; was = now; }
  assert.ok(was.length > 0, 'the control: the graph can be read');
  for (let i = 0; i < 5; i++) assert.equal((await report(open, { state: 'working', startedAt: new Date().toISOString() })).status, 200);
  await report(open, { state: 'ended' }); await room(open); await page(open);
  assert.deepEqual(await all(), was);
});

test('#2811 W6 after a restart the first message shows at once, before the seat has checked in; then its check is believed', T, async () => {
  await check(open); assert.ok((await room(open)).seats.pip);
  await open.stop(); open = await boardWithPip('');
  assert.deepEqual(await room(open), { seats: {} }, 'nothing is known, and nothing is said'); assert.equal((await page(open)).now, null);
  await say(open, '@kit has no runner'); assert.deepEqual(await room(open), { seats: {} }, 'only a seat the board runs');
  const p = await say(open, 'the first one, @pip'); const v = (await room(open)).seats.pip;
  assert.equal(v.state, 'waiting'); assert.equal(v.waiting, 1); assert.equal(v.since, p.createdAt); assert.deepEqual((await page(open)).now, v);
  await check(open); assert.equal((await room(open)).seats.pip.state, 'quiet');
});

test('#2811 W7 a post in a 1:1 talk counts, because the room can see it; a line in the seat\'s own chat does not', T, async () => {
  const t = await call(open, 'POST', '/api/talks', { by: 'ada', title: 'a small talk', with: 'pip' }, 'ada'); assert.equal(t.status, 201, t.text);
  await check(open); const was = await call(open, 'GET', '/api/seats/now', null, 'kit');
  assert.equal(JSON.parse(was.text).seats.pip.state, 'quiet');
  const on = await call(open, 'PATCH', '/api/agents/pip', { by: 'ada', chatBox: true }, 'ada'); assert.equal(on.status, 200, on.text);
  const line = await call(open, 'POST', '/api/seats/pip/chat', { by: 'ada', body: 'between us, @pip' }, 'ada'); assert.equal(line.status, 201, line.text);
  assert.equal((await call(open, 'GET', '/api/seats/now', null, 'kit')).text, was.text, 'the same bytes');
  const post = await call(open, 'POST', '/api/conversations', { author: 'ada', body: 'and in our talk, @pip', conversation: t.json.id }, 'ada'); assert.equal(post.status, 201, post.text);
  assert.equal((await room(open)).seats.pip.state, 'waiting'); assert.equal((await room(open)).seats.pip.waiting, 1);
});

test('#2811 W8 a board without the graph hears its posts the same way', async () => {
  const b = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: ROSTER, SCRUM_AUTH: '', SCRUM_DATA_DIR: fs.mkdtempSync(path.join(TMP, 'data-')) } });
  try {
    const a = await call(b, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model: { model: 'fake', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:9' }, residency: 'guest', by: 'ada' }); assert.equal(a.status, 201, a.text);
    const now = async () => (await call(b, 'GET', '/api/seats/now')).json.seats.pip;
    const post = async (body, more = {}) => { const r = await call(b, 'POST', '/api/conversations', { author: 'ada', body, ...more }); assert.equal(r.status, 201, r.text); };
    await post('nothing for anyone'); assert.equal(await now(), undefined);
    await post('hello @pip'); assert.equal((await now()).waiting, 1);
    const t = await call(b, 'POST', '/api/talks', { by: 'ada', title: 'a small talk', with: 'pip' }); assert.equal(t.status, 201, t.text);
    await post('in our talk, @pip', { conversation: t.json.id }); assert.equal((await now()).waiting, 2);
    await post('here I am', { author: 'pip' }); assert.equal(await now(), undefined, 'it answered, and it does not report: no old count is kept');
  } finally { await b.stop(); }
});
