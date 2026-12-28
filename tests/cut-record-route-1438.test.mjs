/**
 * #1438 — A CUT RECORDED THROUGH THE REAL ROUTES. The runner names only the calls its cut dropped; the board builds the cut
 * from what it holds about them, so what a cut carried is never the runner's word.
 *
 *   K1  POST /api/seats/:seat/cuts {calls} records ONE cut: from the first call's time to the last, how many turns, and
 *       every post those turns carried (what reached the seat, its reply, what its lookups returned). GET reads it back
 *       as pending, with no text.
 *   K2  THE SAME CUT TWICE is one cut: a retry is 200 and records nothing new.
 *   K3  A CALL THAT IS NOT THE SEAT'S (another seat's, or none) refuses the whole cut, and nothing is recorded.
 *   K4  TAKING OUT A POST the cut carried reads the cut as taken-out.
 *   K5  A SEAT THE BOARD DOES NOT RUN has no cuts route (404), as for lookups.
 *   K6  WHAT THE BOARD TOLD A TURN (its `chat.told` posts, which the writer reads on that turn's page) is carried by the
 *       cut too, so taking one of those posts out takes the entry.
 *   K7  A PENDING CUT SAYS SINCE WHEN AND WHAT IT WAITS FOR: `pendingSince` is the cut's own time; `waiting` is 'no-writer'
 *       while the seat keeps no entries (no `entriesSince`, or the cut is older than it), else 'turn'. A cut that is not
 *       pending carries neither.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { waitingFor, dayStart, ENTRY_DAY_CAP } from '../core/cut-entries-read.mjs';
import { cutEntryCallsIn } from '../core/unit3-graph.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const ENTITY = 'https://scrumboard.local/entity/';
const ROSTER_FILE = path.join(os.tmpdir(), `k1438-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
after(() => { try { fs.unlinkSync(ROSTER_FILE); } catch { /* gone */ } });
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(40000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const agent = (base, seatKey) => api(base, 'POST', '/api/agents', { by: 'ada', seatKey, prompt: `You are ${seatKey}.`, name: seatKey, model: { model: 'm', protocol: 'openai-completions' }, residency: 'guest' });
let n = 0;
const call = (seat, at, extra = {}) => ({ by: seat, agent: seat, model: 'm', protocol: 'openai-completions', at, ok: true, cost: 0,
  requestId: `rq-${seat}-${process.pid}-${++n}-${Math.random().toString(36).slice(2, 8)}`, ...extra });

async function world(body) {
  const dsid = `k1438-${process.pid}-${Date.now().toString(36)}`;
  const store = tmpStore('k1438-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const rest = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl,
    SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' } });
  const base = rest.baseUrl;
  const post = async (b) => { const r = await api(base, 'POST', '/api/conversations', { author: 'ada', body: b }); assert.equal(r.status, 201, r.text); return r.body.id; };
  const record = async (c) => { const r = await api(base, 'POST', '/api/model-calls', c); assert.ok([200, 201].includes(r.status), r.text); return r.body.id; };
  // a post is taken out on the host, through the graph (post.redact), as the other route tests do
  const gc = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: dsid });
  const redact = (id) => gc.update({ kind: 'post.redact', opId: `urn:ex:op/redact/${id}`, actor: 'https://scrumboard.local/person/ada', post: { id }, authorityRef: 'test', occurredAt: new Date().toISOString() });
  try { return await body({ base, post, record, redact }); }
  finally { await rest.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
}

/** Two turns of pip's: the first reached by one post and with a lookup that returned another, the second replying. */
async function twoTurns(w) {
  const asked = await w.post('a question for pip');
  const found = await w.post('a post pip looked up');
  const reply = await w.post('pip answers');
  const c1 = await w.record(call('pip', '2026-12-28T01:00:00.000Z', { wake: { kind: 'mention', messageId: asked }, lookupResults: [{ index: 0, hopId: 'h0', text: `found ${found}` }] }));
  const c2 = await w.record(call('pip', '2026-12-28T01:05:00.000Z', { wake: { kind: 'mention', messageId: asked }, producedPost: reply }));
  return { asked, found, reply, c1, c2 };
}

test('K1 + K2 ONE CUT from the calls it dropped, with what they carried; the same cut twice is one', { skip: SKIP, timeout: 180000 }, async () => {
  await world(async (w) => {
    assert.equal((await agent(w.base, 'pip')).status, 201);
    const t = await twoTurns(w);
    const r = await api(w.base, 'POST', '/api/seats/pip/cuts', { calls: [t.c2, t.c1] });
    assert.equal(r.status, 201, r.text);
    const g = await api(w.base, 'GET', '/api/seats/pip/cuts?links=1');
    assert.equal(g.status, 200, g.text);
    assert.equal(g.body.total, 1);
    assert.equal(g.body.cuts.length, 1);
    const c = g.body.cuts[0];
    assert.equal(c.state, 'pending'); assert.equal(c.text, null); assert.equal(c.turns, 2);
    assert.equal(c.from, '2026-12-28T01:00:00.000Z'); assert.equal(c.to, '2026-12-28T01:05:00.000Z');
    assert.deepEqual([...c.posts].sort(), [t.asked, t.found, t.reply].map((id) => `${ENTITY}${id}`).sort(), `what reached it, what its lookup returned, and its reply: ${JSON.stringify({ asked: t.asked, found: t.found, reply: t.reply })}`);
    const again = await api(w.base, 'POST', '/api/seats/pip/cuts', { calls: [t.c1, t.c2] });
    assert.equal(again.status, 200, again.text);
    assert.equal(again.body.iri, r.body.iri, 'the same cut, whatever the order');
    assert.equal((await api(w.base, 'GET', '/api/seats/pip/cuts')).body.cuts.length, 1);
  });
});

test('K3 A CALL THAT IS NOT THE SEAT\'S refuses the whole cut', { skip: SKIP, timeout: 180000 }, async () => {
  await world(async (w) => {
    assert.equal((await agent(w.base, 'pip')).status, 201);
    assert.equal((await agent(w.base, 'kit')).status, 201);
    const t = await twoTurns(w);
    const theirs = await w.record(call('kit', '2026-12-28T01:02:00.000Z', { wake: { kind: 'mention', messageId: t.asked } }));
    for (const calls of [[t.c1, theirs], [t.c1, 'https://scrumboard.local/model-call/00000000-0000-5000-8000-000000000000'], [], ['not-a-call']]) {
      const r = await api(w.base, 'POST', '/api/seats/pip/cuts', { calls });
      assert.equal(r.status, 400, `${JSON.stringify(calls)}: ${r.text}`);
    }
    assert.equal((await api(w.base, 'GET', '/api/seats/pip/cuts')).body.cuts.length, 0);
  });
});

test('K4 TAKING OUT A POST the cut carried reads the cut as taken-out', { skip: SKIP, timeout: 180000 }, async () => {
  await world(async (w) => {
    assert.equal((await agent(w.base, 'pip')).status, 201);
    const t = await twoTurns(w);
    assert.equal((await api(w.base, 'POST', '/api/seats/pip/cuts', { calls: [t.c1, t.c2] })).status, 201);
    assert.equal((await api(w.base, 'GET', '/api/seats/pip/cuts')).body.cuts[0].state, 'pending', 'CONTROL: pending before');
    assert.equal((await w.redact(t.found)).outcome, 'APPLIED');
    assert.equal((await api(w.base, 'GET', '/api/seats/pip/cuts')).body.cuts[0].state, 'taken-out');
  });
});

test('K5 A SEAT THE BOARD DOES NOT RUN has no cuts route', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    // the route's own refusal, not a missing route: a bare 404 passes before the route exists
    for (const r of [await api(w.base, 'GET', '/api/seats/nobody/cuts'), await api(w.base, 'POST', '/api/seats/nobody/cuts', { calls: [] })]) {
      assert.equal(r.status, 404, r.text); assert.equal(r.body?.code, 'NOT_A_CHAT_SEAT', r.text);
    }
  });
});

test('K6 THE POSTS THE BOARD TOLD A TURN are carried by its cut, and taking one out takes the cut', { skip: SKIP, timeout: 180000 }, async () => {
  await world(async (w) => {
    assert.equal((await agent(w.base, 'pip')).status, 201);
    const asked = await w.post('a question for pip');
    const notice = await w.post('MAINTENANCE: a notice the board told pip about');
    const c1 = await w.record(call('pip', '2026-12-28T01:00:00.000Z', { wake: { kind: 'mention', messageId: asked }, chat: { told: [{ post: notice }] } }));
    assert.equal((await api(w.base, 'POST', '/api/seats/pip/cuts', { calls: [c1] })).status, 201);
    const c = (await api(w.base, 'GET', '/api/seats/pip/cuts?links=1')).body.cuts[0];
    assert.ok(c.posts.includes(`${ENTITY}${notice}`), JSON.stringify(c.posts));
    assert.equal((await w.redact(notice)).outcome, 'APPLIED');
    assert.equal((await api(w.base, 'GET', '/api/seats/pip/cuts')).body.cuts[0].state, 'taken-out');
  });
});

test('K7 A PENDING CUT SAYS SINCE WHEN AND WHAT IT WAITS FOR: no-writer, then turn; a written cut carries neither', { skip: SKIP, timeout: 180000 }, async () => {
  await world(async (w) => {
    assert.equal((await agent(w.base, 'pip')).status, 201);
    const t = await twoTurns(w);
    assert.equal((await api(w.base, 'POST', '/api/seats/pip/cuts', { calls: [t.c1, t.c2] })).status, 201);
    const read = async () => (await api(w.base, 'GET', '/api/seats/pip/cuts')).body.cuts[0];
    let c = await read();
    assert.equal(c.state, 'pending');
    assert.equal(c.pendingSince, c.at, 'since the cut was made');
    assert.equal(c.waiting, 'no-writer', 'a seat that keeps no entries');
    // the writer switched on AFTER the cut: still no writer for this one
    assert.equal((await api(w.base, 'PATCH', '/api/agents/pip', { by: 'ada', entriesSince: '2099-01-01T00:00:00.000Z' })).status, 200);
    assert.equal((await read()).waiting, 'no-writer', 'a cut older than entriesSince is never written');
    assert.equal((await api(w.base, 'PATCH', '/api/agents/pip', { by: 'ada', entriesSince: '2026-01-01T00:00:00.000Z' })).status, 200);
    c = await read();
    assert.equal(c.waiting, 'turn'); assert.equal(c.pendingSince, c.at);
    assert.equal((await api(w.base, 'POST', '/api/seats/pip/cuts/entry', { by: 'pip', cut: c.iri, text: '- pip answered (turn 2)' })).status, 201);
    c = await read();
    assert.equal(c.state, 'written');
    assert.equal(c.pendingSince, undefined); assert.equal(c.waiting, undefined);
  });
});

test('K8 THE DAY\'S CAP: the board counts today\'s summary calls, and at 60 a covered cut waits on day-cap', { skip: SKIP, timeout: 240000 }, async () => {
  await world(async (w) => {
    assert.equal((await agent(w.base, 'pip')).status, 201);
    assert.equal((await api(w.base, 'PATCH', '/api/agents/pip', { by: 'ada', entriesSince: '2026-01-01T00:00:00.000Z' })).status, 200);
    const t = await twoTurns(w);
    assert.equal((await api(w.base, 'POST', '/api/seats/pip/cuts', { calls: [t.c1, t.c2] })).status, 201);
    const read = async () => (await api(w.base, 'GET', '/api/seats/pip/cuts')).body;
    const day = Date.parse(dayStart());
    const at = (ms) => new Date(day + ms).toISOString();
    const entryCall = (seat, when) => w.record(call(seat, when, { wake: { kind: 'cut-entry', messageId: null } }));
    // none of these is one of pip's summary calls of today
    await entryCall('pip', at(-1)); await entryCall('quill', at(1));
    await w.record(call('pip', at(2), { wake: { kind: 'mention', messageId: t.asked }, postedText: 'I said "cut-entry" in a reply' }));
    let r = await read();
    assert.equal(r.entryCallsToday, 0); assert.equal(r.entryDayCap, 60); assert.equal(r.cuts[0].waiting, 'turn');
    for (let i = 0; i < 59; i++) await entryCall('pip', at(10 + i));
    r = await read();
    assert.equal(r.entryCallsToday, 59); assert.equal(r.cuts[0].waiting, 'turn', 'one under the cap: goes');
    await entryCall('pip', at(100));
    r = await read();
    assert.equal(r.entryCallsToday, 60); assert.equal(r.cuts[0].waiting, 'day-cap');
    assert.equal(r.cuts[0].state, 'pending', 'it waits; nothing is recorded against it');
  });
});

test('K9 WHAT A CUT WAITS FOR, the rule alone: a count nobody could read is never room, and the day is midnight UTC', () => {
  const cut = { at: '2026-12-28T05:00:00.000Z' }; const on = '2026-12-28T00:00:00.000Z';
  assert.equal(waitingFor({ cut, entriesSince: null, callsToday: 0 }), 'no-writer');
  assert.equal(waitingFor({ cut, entriesSince: '2026-12-28T05:00:00.001Z', callsToday: 0 }), 'no-writer');
  assert.equal(waitingFor({ cut, entriesSince: on, callsToday: ENTRY_DAY_CAP - 1 }), 'turn');
  assert.equal(waitingFor({ cut, entriesSince: on, callsToday: ENTRY_DAY_CAP }), 'day-cap');
  for (const unread of [null, undefined, NaN, '3']) assert.equal(waitingFor({ cut, entriesSince: on, callsToday: unread }), 'day-count-unread', String(unread));
  assert.equal(ENTRY_DAY_CAP, 60);
  assert.equal(dayStart(Date.parse('2026-12-28T23:59:59.999Z')), '2026-12-28T00:00:00.000Z');
  assert.equal(dayStart(Date.parse('2026-12-29T00:00:00.000Z')), '2026-12-29T00:00:00.000Z', 'the next day starts a new count');
});

test('K10 COUNTING THE ROWS: only the call\'s own kind counts, each call once, and a record that cannot be read counts', () => {
  const r = (c, j) => ({ c: { value: c }, j: { value: typeof j === 'string' ? j : JSON.stringify(j) } });
  assert.equal(cutEntryCallsIn([r('a', { 'scrum:wakeKind': 'cut-entry' }), r('a', { 'scrum:wakeKind': 'cut-entry' }), r('b', { 'scrum:wakeKind': 'mention', text: 'cut-entry' })]), 1);
  assert.equal(cutEntryCallsIn([r('c', '{"scrum:wakeKind":"cut-entry"')]), 1, 'the cap never reads high as low');
  assert.equal(cutEntryCallsIn([]), 0);
});
