/**
 * #2167 — replay_pull can serve a BRIEF page. A terminal seat's first pull after a deaf night was 922 KB for
 * 200 events (2026-12-01): `state` was 94% of the bytes, and nearly all of it was whole-card snapshots
 * (~107 KB each) and model-call rows. Posts averaged 1.1 KB.
 *
 * The brief view keeps posts whole and serves every other log event as a POINTER: the same seq, kind, op,
 * entity and actor, with `state` dropped. Two things make that honest rather than a skip in a smaller hat:
 *
 *   B1  the brief page and the full page serve the SAME events (seq / graph.opId) and the SAME ack token:
 *       the view is a projection of the page, never a different page
 *   B2  a post arrives whole; a card snapshot arrives as a pointer that names its seq
 *   B3  every pointer is fetchable: eventAt(seq) returns the event exactly as the full page served it
 *   B4  CONTROL: eventAt of a seq that does not exist answers null, never a neighbour
 *   B5  executor-born rows are unchanged: they already carry `state: null` and are pointers by construction
 *   B6  the projection says what the ack then means: receipt of the summary, not of every snapshot
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendEvent } from '../core/event-log.mjs';
import * as svc from '../core/cursor-service.mjs';

let n = 0;
const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `brief2167-${process.pid}-${n++}-`)); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });   // the suite's teardown fails a run that leaves folders behind (#1672)
const T = (s) => `2026-12-01T04:00:${String(s).padStart(2, '0')}.000Z`;
const KEY = 'registry:lane.brief';
const BIG = 'x'.repeat(50_000);
const card = (dir, i) => appendEvent(dir, { op: 'update', entity: { kind: 'card', id: `card-${i}`, shortId: i }, state: { title: `c${i}`, description: BIG }, actor: 'ada' }, { now: T(i) });
const post = (dir, i) => appendEvent(dir, { op: 'create', entity: { kind: 'conversation', id: `post-${i}` }, state: { id: `post-${i}`, author: 'bo', body: `hello ${i}` }, actor: 'bo' }, { now: T(i) });
const key = (e) => (e.graph ? `g:${e.graph.opId}` : `l:${e.seq}`);

function lane() {
  const dir = tmp();
  svc.registerFor(dir, KEY);
  card(dir, 1); post(dir, 2); card(dir, 3); post(dir, 4);
  return dir;
}

test('#2167 B1 the brief page serves the same events and the same ack token as the full page', () => {
  const dir = lane();
  const full = svc.serveFor(dir, KEY);
  const brief = svc.briefPage(svc.serveFor(dir, KEY));
  assert.equal(full.events.length, 4, 'PRECONDITION: four events owed');
  assert.deepEqual(brief.events.map(key), full.events.map(key), 'same events, same order');
  assert.equal(brief.ack_token, full.ack_token, 'the ack names the same high-water');
  assert.ok(JSON.stringify(brief.events).length * 10 < JSON.stringify(full.events).length, 'and it is an order of magnitude smaller');
});

test('#2167 B2 a post arrives whole; a card snapshot arrives as a pointer naming its seq', () => {
  const dir = lane();
  const full = svc.serveFor(dir, KEY);
  const brief = svc.briefPage(svc.serveFor(dir, KEY)).events;
  const fullPost = full.events.find((e) => e.entity.kind === 'conversation');
  assert.deepEqual(brief.find((e) => e.seq === fullPost.seq), fullPost, 'a post is not projected at all');
  const ptr = brief.find((e) => e.entity.kind === 'card');
  assert.equal(ptr.state, null, 'the snapshot is not served');
  assert.equal(ptr.brief, true, 'and the row says it is a pointer, so null state is not read as "no state"');
  assert.equal(typeof ptr.seq, 'number');
  assert.deepEqual(ptr.entity, { kind: 'card', id: 'card-1', shortId: 1 });
  assert.equal(ptr.op, 'update');
  assert.equal(ptr.actor, 'ada');
});

test('#2167 B3 every pointer is fetchable: eventAt returns the event exactly as the full page served it', () => {
  const dir = lane();
  const full = svc.serveFor(dir, KEY).events;
  for (const ev of full) assert.deepEqual(svc.eventAt(dir, ev.seq), ev, `seq ${ev.seq}`);
});

test('#2167 B4 CONTROL eventAt of a seq that does not exist answers null, never a neighbour', () => {
  const dir = lane();
  assert.equal(svc.eventAt(dir, 99), null, 'past the head');
  assert.equal(svc.eventAt(dir, 0), null, 'seq 0 names nothing');
});

test('#2167 B5 executor-born rows pass through unchanged', () => {
  const row = { seq: null, op: 'create', entity: { kind: 'memory', id: 'm1', shortId: null }, state: null, graph: { opId: 'urn:ex:op/1', commitSeq: 1, version: 1 } };
  const page = { events: [row], ack_token: 't', envelope: {} };
  assert.deepEqual(svc.briefPage(page).events, [row]);
});

test('#2167 B6 a brief page says what acking it means', () => {
  const dir = lane();
  const brief = svc.briefPage(svc.serveFor(dir, KEY));
  assert.equal(brief.view, 'brief');
  assert.match(brief.means, /summary/i, 'the ack is receipt of the summary');
  assert.match(brief.means, /seq/i, 'and it names how to fetch what was left out');
});

// ── the wire: GET /api/cursors/pull?view=brief and GET /api/events/:seq (log-only server: no executor) ──
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

async function wire(fn) {
  const eventDir = tmp();
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], conversations: [] }), env: { SCRUM_EVENT_LOG_DIR: eventDir } });
  const call = async (method, p, body) => {
    const r = await fetch(`${srv.baseUrl}${p}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, body: json };
  };
  try { await fn({ srv, call }); } finally { await srv.stop(); }
}

test('#2167 W1 the wire: a brief pull serves the full pull\'s events and ack token, projected', { timeout: 60000 }, async () => {
  await wire(async ({ call }) => {
    assert.equal((await call('POST', '/api/cursors/register', { registrySeatId: 'briefwire.t' })).status, 200);
    const id = encodeURIComponent('registry:briefwire.t');
    assert.equal((await call('POST', '/api/cards', { title: 'big', description: BIG, column: 'backlog' })).status, 201);
    assert.equal((await call('POST', '/api/conversations', { author: 'ada', body: 'a post' })).status, 201);
    const full = await call('GET', `/api/cursors/pull?identity=${id}&via=v1`);
    const brief = await call('GET', `/api/cursors/pull?identity=${id}&via=v1&view=brief`);   // unacked: the same page again
    assert.equal(full.status, 200, JSON.stringify(full.body).slice(0, 300));
    assert.equal(brief.status, 200, JSON.stringify(brief.body).slice(0, 300));
    assert.ok(full.body.events.length >= 2, 'PRECONDITION: a card write and a post are owed');
    assert.deepEqual(brief.body.events.map(key), full.body.events.map(key));
    assert.equal(brief.body.ack_token, full.body.ack_token);
    assert.equal(brief.body.view, 'brief');
    assert.ok(brief.body.events.some((e) => e.brief === true), 'something was projected');
    assert.equal(full.body.view, undefined, 'CONTROL: the default pull is the full view, unchanged');
  });
});

test('#2167 W2 the wire: GET /api/events/:seq returns the event the full pull served; a missing seq is 404, a bad one 400', { timeout: 60000 }, async () => {
  await wire(async ({ call }) => {
    assert.equal((await call('POST', '/api/cursors/register', { registrySeatId: 'evwire.t' })).status, 200);
    assert.equal((await call('POST', '/api/cards', { title: 'big', description: BIG, column: 'backlog' })).status, 201);
    const full = await call('GET', `/api/cursors/pull?identity=${encodeURIComponent('registry:evwire.t')}&via=v1`);
    const ev = full.body.events.find((e) => e.seq != null);
    assert.ok(ev, 'PRECONDITION: a log event was served');
    const one = await call('GET', `/api/events/${ev.seq}`);
    assert.equal(one.status, 200, JSON.stringify(one.body).slice(0, 300));
    assert.deepEqual(one.body.event, ev);
    assert.equal((await call('GET', '/api/events/999999')).status, 404);
    assert.equal((await call('GET', '/api/events/abc')).status, 400);
  });
});

// ── MCP: the surface a terminal seat actually has ──
import { startPair, mcpSession } from './helpers/harness.mjs';

test('#2167 M1 MCP: replay_pull({view:"brief"}) serves pointers and acks; replay_event({seq}) fetches what a pointer left out and acks nothing', { timeout: 60000 }, async () => {
  const pair = await startPair({ board: makeBoardFixture({ cards: [], conversations: [] }) });
  try {
    const s = await mcpSession(pair.mcp.mcpUrl);
    const reg = await s.rpc('scrum/session/register', { seatId: 'briefmcp.t' });
    assert.ok(reg?.result?.ok, JSON.stringify(reg));
    const c = await fetch(`${pair.rest.baseUrl}/api/cards`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'mcp-brief', description: BIG, column: 'backlog' }) });
    assert.equal(c.status, 201);
    const body = JSON.parse((await s.callTool('replay_pull', { view: 'brief' })).result.content[0].text);
    assert.equal(body.view, 'brief', JSON.stringify(body).slice(0, 300));
    const ptr = body.events.find((e) => e.entity?.kind === 'card' && e.brief === true);
    assert.ok(ptr, 'the card write arrived as a pointer');
    assert.ok(!JSON.stringify(body).includes(BIG), 'the snapshot did not ride the page');
    assert.equal(body.ack?.advanced, true, 'a brief page is acked like any other');
    const lanes = async () => (await (await fetch(`${pair.rest.baseUrl}/api/cursors`)).json()).lanes.find((l) => l.identity === 'registry:briefmcp.t');
    const before = (await lanes()).last_acked_seq;
    const one = JSON.parse((await s.callTool('replay_event', { seq: ptr.seq })).result.content[0].text);
    assert.equal(one.event.seq, ptr.seq);
    assert.equal(one.event.state.description, BIG, 'the omitted snapshot, whole');
    assert.equal((await lanes()).last_acked_seq, before, 'fetching an event moves no cursor');
  } finally {
    await pair.stop();
  }
});

test('#2167 B7 CONTROL a seq that retention trimmed answers null, never the oldest survivor', () => {
  const dir = tmp();
  appendEvent(dir, { op: 'create', entity: { kind: 'card', id: 'old' }, state: { title: 'old' }, actor: 'ada' }, { now: '2026-11-01T00:00:00.000Z' });
  appendEvent(dir, { op: 'create', entity: { kind: 'card', id: 'new' }, state: { title: 'new' }, actor: 'ada' }, { now: '2026-12-01T00:00:00.000Z' });
  const segs = fs.readdirSync(dir).filter((f) => f.includes('2026-11-01'));
  assert.equal(segs.length, 1, `PRECONDITION: the old event has its own day segment: ${fs.readdirSync(dir)}`);
  assert.equal(svc.eventAt(dir, 1).entity.id, 'old', 'PRECONDITION: before the trim, seq 1 is the old event');
  fs.rmSync(path.join(dir, segs[0]));   // what retention does to a day past the window
  assert.equal(svc.eventAt(dir, 1), null, 'seq 1 is gone, and nothing stands in for it');
  assert.equal(svc.eventAt(dir, 2).entity.id, 'new', 'CONTROL: the survivor is still served under its own seq');
});
