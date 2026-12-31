/**
 * #1228 — WAITING FOR THE MODEL IS SAID AS WAITING. Some models sit behind a gate that takes one call at a time and holds the
 * rest. The gate can be asked who waits; core/model-wait.mjs asks it during a call, core/seat-reporter.mjs passes it on,
 * core/seat-now.mjs keeps it, and core/seat-now-view.mjs puts it in words. No server and no real clock here.
 *
 *   Q1–Q3 which address is asked, from the machine's own list only
 *   L1–L9 what the answers mean: waiting, running, the pause between two tries, a gate that doesn't answer
 *   R1–R4 the runner's reports · B1–B7 the board and the words
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { modelQueueFor, watchModelWait, sayingModelWait, LOOK_MS } from '../core/model-wait.mjs';
import { readModelAddresses, authorizeModelCall } from '../core/model-addresses.mjs';
import { createSeatReporter, BEAT_MS } from '../core/seat-reporter.mjs';
import { createSeatNow, LOST_MS, STUCK_MS } from '../core/seat-now.mjs';
import { nowWords, hasNews } from '../core/seat-now-view.mjs';

const T0 = Date.parse('2026-01-05T11:00:00.000Z');
const iso = (ms) => new Date(T0 + ms).toISOString();
const settle = async () => { for (let i = 0; i < 20; i++) await null; };
function listFile(t, addresses) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-1228-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = path.join(dir, 'list.json'); fs.writeFileSync(f, JSON.stringify({ addresses })); return f;
}

test('#1228 Q1 the gate is asked at the address the list names, for the job in the model\'s own address', (t) => {
  const file = listFile(t, [{ url: 'http://127.0.0.1:9001', queueAt: '/gate/health' }, { url: 'http://127.0.0.1:9002' }]);
  assert.deepEqual(modelQueueFor({ baseUrl: 'http://127.0.0.1:9001/pip/v1' }, { file }), { url: 'http://127.0.0.1:9001/gate/health', job: 'pip' });
  assert.equal(modelQueueFor({ baseUrl: 'http://127.0.0.1:9002/pip/v1' }, { file }), null, 'an address without one is not asked');
  assert.equal(modelQueueFor({ baseUrl: 'http://127.0.0.1:9001' }, { file }), null, 'no job in the address: nothing to look for');
  assert.equal(modelQueueFor({ baseUrl: 'http://127.0.0.1:9001/v1' }, { file }), null, 'the plain address names no job');
});

test('#1228 Q2 only this machine is asked, and never another host by way of the path', (t) => {
  const at = (url, queueAt) => modelQueueFor({ baseUrl: `${url}/pip/v1` }, { file: listFile(t, [{ url, queueAt }]) });
  assert.equal(at('https://models.example', '/queue'), null);
  for (const q of ['//models.example/queue', 'https://models.example/queue', 'queue', '/\\models.example/q', '', 7, null, {}]) assert.equal(at('http://127.0.0.1:9001', q), null, JSON.stringify(q));
});

test('#1228 Q3 a wrong "queueAt" never stops a model call, and neither does a missing list', (t) => {
  const file = listFile(t, [{ url: 'http://127.0.0.1:9001', queueAt: 7 }]);
  assert.equal(readModelAddresses(file).length, 1);
  assert.equal(authorizeModelCall({ baseUrl: 'http://127.0.0.1:9001/pip/v1' }, { file }).origin, 'http://127.0.0.1:9001');
  assert.equal(modelQueueFor({ baseUrl: 'http://127.0.0.1:9001/pip/v1' }, { file: `${file}.absent` }), null);
  assert.equal(modelQueueFor({}, { file }), null); assert.equal(modelQueueFor(null, { file }), null);
});

/** One call being watched. `look(answer)` lets the next look happen and hands it the gate's answer. */
function watching() {
  let t = T0; const said = []; const urls = []; let tick = null; let next = null;
  const stop = watchModelWait({ url: 'http://127.0.0.1:9001/gate/health', job: 'pip' }, {
    say: (since) => said.push(since), now: () => t,
    get: async (url) => { urls.push(url); const a = next; if (a instanceof Error) throw a; return a; },
    later: (fn, ms) => { assert.equal(tick, null, 'one look at a time'); tick = { fn, ms }; return () => { tick = null; }; },
  });
  return { said, urls, stop, pending: () => tick, look: async (answer, after = LOOK_MS) => { t += after; next = answer; const { fn } = tick; tick = null; fn(); await settle(); } };
}
const WAIT = (s, running = null) => ({ running, queue: [{ job: 'other', waiting_s: 400 }, { job: 'pip', waiting_s: s }] });
const RUN = { running: 'pip', queue: [] }; const NEITHER = { running: 'other', queue: [] };

test('#1228 L1 a held call is said within ten seconds of being held, once, with the time it joined', async () => {
  const w = watching(); assert.ok(w.pending().ms <= 2_000 && LOOK_MS <= 5_000);
  await w.look(WAIT(1), 2_000); await w.look(WAIT(6)); await w.look(WAIT(11));
  assert.deepEqual(w.said, [iso(1_000)], 'the others in the line are not this call'); assert.deepEqual([...new Set(w.urls)], ['http://127.0.0.1:9001/gate/health']);
});

test('#1228 L2 the model starts: the wait is over', async () => {
  const w = watching(); await w.look(WAIT(1), 2_000); await w.look(RUN); await w.look(RUN);
  assert.deepEqual(w.said, [iso(1_000), null]);
});

test('#1228 L3 a call that never waits says nothing', async () => {
  const w = watching(); await w.look(RUN, 2_000); await w.look(RUN); await w.look(NEITHER); w.stop();
  assert.deepEqual(w.said, []);
});

test('#1228 L4 turned away and asked again: one wait, from its first moment', async () => {
  const w = watching(); await w.look(WAIT(1), 2_000); await w.look(NEITHER); await w.look(WAIT(2)); await w.look(RUN);
  assert.deepEqual(w.said, [iso(1_000), null]);
});

test('#1228 L5 stopped halfway and put back in the line: a new wait, not from before it ran', async () => {
  const w = watching(); await w.look(RUN, 2_000); await w.look(WAIT(7));   // the gate counts from when the call first came
  assert.deepEqual(w.said, [iso(2_000)], 'it ran until then at the least');
});

test('#1228 L6 a gate that stops answering: after three looks the wait is not claimed any more', async () => {
  const w = watching(); await w.look(WAIT(1), 2_000); await w.look(new Error('refused')); await w.look(null);
  assert.equal(w.said.length, 1); await w.look(new Error('refused')); assert.deepEqual(w.said, [iso(1_000), null]);
  await w.look(WAIT(22)); assert.equal(w.said.length, 3, 'and it is said again when the gate is back');
  await w.look(null); await w.look(null); assert.equal(w.said.length, 3, 'and the count of misses starts over');
});

test('#1228 L7 an answer of another shape is no answer, and nothing throws', async () => {
  const w = watching();
  for (const a of [undefined, 'x', [], {}, { queue: 'pip' }, { queue: [null, { job: 'pip' }] }, { queue: [{ job: 'pip', waiting_s: 'long' }] }, { queue: [{ job: 'pip', waiting_s: -5 }] }]) await w.look(a);
  assert.deepEqual(w.said, []);
});

test('#1228 L8 the call ends: the wait is taken back, and nobody is asked again, even with a look on its way', async () => {
  const w = watching(); await w.look(WAIT(1), 2_000); w.stop(); assert.deepEqual(w.said, [iso(1_000), null]); assert.equal(w.pending(), null);
  let give; const said = []; let tick;
  const stop = watchModelWait({ url: 'http://127.0.0.1:9001/q', job: 'pip' }, { say: (x) => said.push(x), now: () => T0, get: () => new Promise((r) => { give = r; }), later: (fn) => { tick = fn; return () => {}; } });
  tick(); await settle(); stop(); give(WAIT(1)); await settle(); assert.deepEqual(said, []);
});

test('#1228 L9 the watch ends with the call, answered or failed, and a call without a gate is only made', async () => {
  for (const fails of [false, true]) {
    const said = []; let tick = null; let end;
    const how = { say: (x) => said.push(x), now: () => T0, get: async () => WAIT(0), later: (fn) => { tick = fn; return () => { tick = null; }; } };
    const done = sayingModelWait({ url: 'http://127.0.0.1:9001/q', job: 'pip' }, how, () => new Promise((ok, no) => { end = () => (fails ? no(new Error('died')) : ok('here')); }));
    const fn = tick; tick = null; fn(); await settle(); assert.deepEqual(said, [iso(0)]); assert.ok(tick, 'the control: it goes on looking');
    end(); assert.equal(await done.catch((e) => e.message), fails ? 'died' : 'here'); assert.deepEqual(said, [iso(0), null]); assert.equal(tick, null);
  }
  assert.equal(await sayingModelWait(null, {}, async () => 'here'), 'here');
});

function rig(answer = async () => ({ status: 200 })) {
  let t = T0; const sent = []; let tick = null;
  const r = createSeatReporter({ run: T0, now: () => t, send: (b) => { sent.push(structuredClone(b)); return answer(b); }, every: (fn) => { tick = fn; return () => { tick = null; }; } });
  return { r, sent, beat: async () => { t += BEAT_MS; tick?.(); await settle(); } };
}

test('#1228 R1 a wait is reported at once and on every beat, and is gone at once when it ends', async () => {
  const g = rig(); g.r.start('room', 'working'); await settle();
  g.r.modelWait(iso(1_000)); await settle(); await g.beat(); g.r.modelWait(null); await settle(); await g.beat();
  assert.deepEqual(g.sent.map((b) => b.modelSince), [undefined, iso(1_000), iso(1_000), undefined, undefined]);
  assert.deepEqual([...new Set(g.sent.map((b) => b.startedAt))].length, 1);
});

test('#1228 R2 a private turn\'s wait goes to its own place, with nothing in the room\'s reports', async () => {
  const g = rig(); g.r.start('private', 'working'); await settle(); g.r.modelWait(iso(1_000)); await settle();
  for (let i = 0; i < 7; i++) await g.beat();
  assert.ok(g.sent.some((b) => b.origin === 'private' && b.modelSince === iso(1_000)));
  const room = g.sent.filter((b) => b.origin === 'room'); assert.ok(room.length >= 1); assert.ok(room.every((b) => !('modelSince' in b) && b.state === 'checked'));
});

test('#1228 R3 a wait outside a turn is not reported, and the next turn starts without the last one\'s', async () => {
  const g = rig(); g.r.modelWait(iso(1_000)); await settle(); assert.equal(g.sent.length, 0);
  g.r.start('room', 'working'); await settle(); g.r.modelWait(iso(1_000)); await settle(); g.r.end(); g.r.start('room', 'notes'); await settle();
  assert.equal(g.sent.at(-1).state, 'notes'); assert.equal(g.sent.at(-1).modelSince, undefined); assert.equal(g.sent.at(-2).state, 'ended'); assert.equal(g.sent.at(-2).modelSince, undefined);
});

test('#1228 R4 a wait that changes while the board is slow opens no second request, and none is sent late: the next beat says it', async () => {
  const open = []; const g = rig(() => new Promise((r) => open.push(r))); g.r.start('room', 'working'); await settle();
  for (const m of [iso(1_000), null, iso(3_000)]) { g.r.modelWait(m); await settle(); }
  assert.equal(g.sent.length, 1); open.shift()({ status: 200 }); await settle(); assert.equal(g.sent.length, 1, 'nothing was queued');
  await g.beat(); assert.equal(g.sent.length, 2); assert.equal(g.sent[1].modelSince, iso(3_000));
});

function board() {
  let t = T0; const s = createSeatNow({ now: () => t }); const n = { room: 0, private: 0 };
  const send = (origin, body) => s.report('pip', { run: T0, n: ++n[origin], origin, ...body });
  return { s, wait: (ms) => { t += ms; }, now: () => new Date(t).toISOString(), send, room: () => s.room().seats.pip, page: () => s.seat('pip') };
}
const fmt = (x) => new Date(x).toISOString().slice(11, 16);

test('#1228 B1 the board says it is the model that is waited for, since when, and for which message', () => {
  const b = board(); b.wait(60_000); const read = { seenTo: iso(60_000), waiting: [iso(50_000)] };
  assert.equal(b.send('room', { state: 'working', startedAt: iso(30_000), about: iso(0), modelSince: iso(40_000), ...read }).kept, true);
  const v = b.room(); assert.deepEqual(v, { state: 'model', since: iso(40_000), doing: 'working', about: iso(0), waiting: 1, waitingSince: iso(50_000) });
  assert.deepEqual(b.page(), v); assert.equal(hasNews(v), true);
  assert.equal(nowWords(v, { fmt }), 'waiting for the model since 11:00, for the message from 11:00, 1 more message waiting');
});

test('#1228 B2 the model starts: working, since the turn began', () => {
  const b = board(); b.send('room', { state: 'working', startedAt: iso(0), modelSince: iso(0) }); assert.equal(b.room().state, 'model');
  b.wait(5_000); b.send('room', { state: 'working', startedAt: iso(0) }); assert.equal(b.room().state, 'working'); assert.equal(b.room().since, iso(0));
});

test('#1228 B3 a private wait changes nothing in the room: the same bytes, and the page says it', () => {
  const b = board(); b.send('room', { state: 'checked', seenTo: iso(0), waiting: [] }); const before = JSON.stringify(b.s.room());
  assert.equal(b.send('private', { state: 'working', startedAt: iso(0), modelSince: iso(0) }).kept, true);
  assert.equal(JSON.stringify(b.s.room()), before); assert.equal(b.page().state, 'model');
  assert.equal(nowWords(b.page(), { fmt, place: 'page' }), 'waiting for the model since 11:00');
});

test('#1228 B4 notes that wait for the model say so', () => {
  const b = board(); b.send('room', { state: 'notes', startedAt: iso(0), modelSince: iso(0) });
  assert.equal(b.room().doing, 'notes'); assert.equal(nowWords(b.room(), { fmt }), 'waiting for the model to write notes since 11:00');
});

test('#1228 B5 reports that stop: lost, not waiting for the model', () => {
  const b = board(); b.send('room', { state: 'working', startedAt: iso(0), modelSince: iso(0) }); b.wait(LOST_MS + 1);
  assert.equal(b.room().state, 'lost');
});

test('#1228 B6 a long wait that is still reported is a wait, not "may be stuck"', () => {
  const b = board(); b.wait(STUCK_MS + 1_000); b.send('room', { state: 'working', startedAt: iso(0), modelSince: iso(5_000) });
  assert.equal(b.room().state, 'model'); b.send('room', { state: 'working', startedAt: iso(0) }); assert.equal(b.room().state, 'stuck', 'the control');
});

test('#1228 B7 the time is a time, not ahead of now, and only a turn may carry it', () => {
  const b = board(); const bad = (x) => b.send('room', { state: 'working', startedAt: iso(0), ...x }).code;
  for (const m of ['soon', 5, '', '2026-01-05', iso(3_600_000)]) assert.equal(bad({ modelSince: m }), 'SEAT_NOW_INVALID', String(m));
  assert.equal(b.send('room', { state: 'checked', modelSince: iso(0) }).code, 'SEAT_NOW_INVALID'); assert.equal(b.send('room', { state: 'ended', modelSince: iso(0) }).code, 'SEAT_NOW_INVALID');
});
