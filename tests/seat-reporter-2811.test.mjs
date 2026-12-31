/**
 * #2811 — the runner's side: core/seat-reporter.mjs tells the board what the seat is doing. No board and no clock here: the
 * test holds the timers and the send, so it decides when a beat falls due and what a slow board does.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSeatReporter, turnEnding, BEAT_MS, CHECKS_EVERY } from '../core/seat-reporter.mjs';
import { createSeatNow } from '../core/seat-now.mjs';

const T0 = Date.parse('2026-01-05T11:00:00.000Z');
const settle = async () => { for (let i = 0; i < 20; i++) await null; };
function rig({ answer = async () => ({ status: 200 }), ...opts } = {}) {
  let t = T0; const sent = []; const log = []; let tick = null; let ms = null;
  const r = createSeatReporter({
    run: T0, now: () => t, log: (l) => log.push(l),
    send: (body) => { sent.push(structuredClone(body)); return answer(body, sent.length); },
    every: (fn, n) => { assert.equal(tick, null, 'one beat at a time'); tick = fn; ms = n; return () => { tick = null; }; },
    ...opts,
  });
  return { r, sent, log, beating: () => tick !== null, ms: () => ms, beat: async () => { t += BEAT_MS; tick?.(); await settle(); }, iso: () => new Date(t).toISOString() };
}
const READ = { seenTo: '2026-01-05T10:59:00.000Z', waiting: [] };

test('#2811 P1 a turn is reported at its start, on every beat with one start time, and once at its end', async () => {
  const g = rig(); g.r.check(READ); const start = g.iso(); g.r.start('room', 'working'); await settle();
  await g.beat(); await g.beat(); g.r.end(READ); await settle();
  assert.deepEqual(g.sent.map((b) => b.state), ['checked', 'working', 'working', 'working', 'ended']);
  assert.deepEqual(g.sent.map((b) => b.n), [1, 2, 3, 4, 5]); assert.ok(g.sent.every((b) => b.run === T0 && b.origin === 'room'));
  assert.deepEqual([...new Set(g.sent.filter((b) => b.state === 'working').map((b) => b.startedAt))], [start]);
  assert.equal(g.beating(), false, 'nothing is left running'); assert.ok(g.ms() <= 10_000);
});

test('#2811 P2 a board that never answers holds nothing up: no call waits, and only one request is open', async () => {
  const g = rig({ answer: () => new Promise(() => {}) });
  assert.equal(g.r.check(READ), undefined); assert.equal(g.r.start('room', 'working'), undefined); await settle();
  for (let i = 0; i < 10; i++) await g.beat();
  assert.equal(g.r.end(READ), undefined); assert.equal(g.sent.length, 1);
  let done = false; g.r.flush(20).then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 200)); assert.equal(done, true, 'flush gives up');
});

test('#2811 P3 beats that fell due while the board was slow are not sent late, one by one', async () => {
  const open = []; const g = rig({ answer: () => new Promise((r) => open.push(r)) });
  g.r.start('room', 'working'); await settle();
  for (let i = 0; i < 8; i++) await g.beat();
  open.shift()({ status: 200 }); await settle(); assert.equal(g.sent.length, 1);
  await g.beat(); assert.equal(g.sent.length, 2); assert.equal(g.sent[1].n, 2);
});

test('#2811 P4 a send that fails is not retried and never throws; the next beat goes out', async () => {
  const g = rig({ answer: async (_b, i) => { if (i === 1) throw new Error('down'); return { status: i === 2 ? 503 : 200 }; } });
  g.r.start('room', 'working'); await settle(); await g.beat(); await g.beat();
  assert.equal(g.sent.length, 3);
});

test('#2811 P5 a board that has no such route, or refuses the key, is told once and then left alone', async () => {
  for (const status of [401, 403, 404]) {
    const g = rig({ answer: async () => ({ status }) }); g.r.check(READ); await settle(); g.r.start('room', 'working'); await settle(); await g.beat(); g.r.end(READ); await settle();
    assert.equal(g.sent.length, 1, String(status)); assert.equal(g.log.length, 1); assert.equal(g.beating(), false);
  }
});

test('#2811 P6 a private turn says nothing about the room, and keeps the once-a-minute check going', async () => {
  let reads = 0; const later = { seenTo: '2026-01-05T11:00:30.000Z', waiting: ['2026-01-05T11:00:30.000Z'] };
  const g = rig({ reread: async () => { reads++; return later; } });
  g.r.check(READ); g.r.start('private', 'working', READ); await settle();
  for (let i = 0; i < CHECKS_EVERY; i++) await g.beat();
  g.r.end(READ); await settle();
  const priv = g.sent.filter((b) => b.origin === 'private'); const room = g.sent.filter((b) => b.origin === 'room');
  assert.equal(priv.length, CHECKS_EVERY + 2); assert.ok(priv.every((b) => !('seenTo' in b) && !('waiting' in b)));
  assert.deepEqual(room.map((b) => b.state), ['checked', 'checked']); assert.deepEqual(room.map((b) => b.n), [1, 2], 'its own numbers: they do not count the private ones');
  assert.equal(reads, 1); assert.equal(room[1].seenTo, later.seenTo); assert.deepEqual(room[1].waiting, later.waiting);
  assert.ok(CHECKS_EVERY * BEAT_MS <= 60_000);
});

test('#2811 P10 which message, and a failure: said for a room turn, repeated by a private turn\'s check, never in a private report', async () => {
  const about = '2026-01-05T10:59:00.000Z'; const failedAt = '2026-01-05T10:58:00.000Z';
  const g = rig({ reread: async () => READ }); g.r.check({ ...READ, failedAt }); g.r.start('private', 'working', { ...READ, about }); await settle();
  for (let i = 0; i < CHECKS_EVERY; i++) await g.beat();
  g.r.end({ ...READ, failedAt: g.iso() }); await settle();
  assert.deepEqual(g.sent.filter((b) => b.origin === 'room').map((b) => b.failedAt), [failedAt, failedAt]);
  assert.ok(g.sent.filter((b) => b.origin === 'private').every((b) => !('about' in b) && !('failedAt' in b)));
  g.sent.length = 0; g.r.start('room', 'working', { ...READ, about }); await settle(); await g.beat(); g.r.end({ ...READ, failedAt }); await settle();
  assert.deepEqual(g.sent.map((b) => b.about), [about, about, undefined]); assert.equal(g.sent.at(-1).failedAt, failedAt);
  g.sent.length = 0; g.r.start('room', 'notes'); await settle(); g.r.end(); await settle(); assert.equal(g.sent.at(-1).failedAt, failedAt, 'notes after a failed turn do not hide the failure');
});

test('#2811 P7 a read of the room that fails or hangs in a private turn repeats the last check, and the beats go on', async () => {
  for (const reread of [async () => { throw new Error('down'); }, () => new Promise(() => {})]) {
    const g = rig({ reread, rereadMs: 5 }); g.r.check(READ); g.r.start('private', 'working'); await settle();
    for (let i = 0; i < CHECKS_EVERY; i++) await g.beat();
    await new Promise((r) => setTimeout(r, 50)); await g.beat();
    const room = g.sent.filter((b) => b.origin === 'room'); assert.equal(room.length, 2); assert.equal(room[1].seenTo, READ.seenTo);
    assert.equal(g.sent.at(-1).origin, 'private');
  }
});

test('#2811 P12 a long turn in the room looks at the room once a minute too, so a restarted board learns what waits', async () => {
  const later = { seenTo: '2026-01-05T11:00:30.000Z', waiting: ['2026-01-05T11:00:30.000Z'] }; const about = '2026-01-05T10:59:00.000Z';
  const g = rig({ reread: async () => later }); g.r.start('room', 'working', { ...READ, about }); await settle();
  for (let i = 0; i < CHECKS_EVERY; i++) await g.beat();
  await g.beat(); const last = g.sent.at(-1);
  assert.equal(last.state, 'working'); assert.equal(last.about, about); assert.equal(last.seenTo, later.seenTo); assert.deepEqual(last.waiting, later.waiting);
});

test('#2811 P8 notes after a turn: a new start, and what waited is said again', async () => {
  const g = rig(); g.r.check(READ); g.r.start('room', 'working', READ); g.r.end(READ); await settle(); await g.beat();
  g.r.start('room', 'notes'); await settle(); await g.beat(); g.r.end(); await settle();
  const notes = g.sent.filter((b) => b.state === 'notes'); assert.equal(notes.length, 2); assert.equal(notes[0].seenTo, READ.seenTo);
  assert.equal(g.sent.at(-1).state, 'ended');
});

test('#2811 P9 everything it sends is a report the board takes, in the order it was sent', async () => {
  const s = createSeatNow({ now: () => T0 + 1000 }); const answers = [];
  const g = rig({ answer: async (b) => { const x = s.report('pip', b); answers.push(x); return { status: x.ok ? 200 : 400 }; }, reread: async () => READ });
  g.r.check({}); g.r.check({ hold: 'on-hold', until: '2026-01-05T12:00:00.000Z' }); g.r.check({ ...READ, hold: 'stopped', until: null }); g.r.check(READ);
  await settle(); g.r.start('private', 'working'); await settle(); await g.beat(); g.r.end(); g.r.start('room', 'notes'); await settle(); g.r.end(READ); await settle();
  assert.ok(answers.length >= 8); assert.ok(answers.every((a) => a.ok && a.kept), JSON.stringify(answers)); assert.equal(s.room().seats.pip.state, 'quiet');
});

test('#2811 P11 how a turn ended, for whoever waits on it', () => {
  const m = { kind: 'mention', asked: true };
  assert.equal(turnEnding({ posted: true }, m), 'answered'); assert.equal(turnEnding({ declined: true }, m), 'answered'); assert.equal(turnEnding({ reason: 'memory-only' }, m), 'answered');
  assert.equal(turnEnding({ reason: 'model-failed' }, m), 'failed', 'a mention is not tried again by itself');
  assert.equal(turnEnding({ reason: 'model-failed', held: true }, m), 'again', 'the plan comes back, and then it is'); assert.equal(turnEnding({ halted: true }, m), 'again');
  assert.equal(turnEnding({ reason: 'model-failed' }, { ...m, asked: false }), 'answered', 'nobody asked, so nobody is told to ask again');
  const ev = (n) => Array.from({ length: n }, () => [{ state: 'runner-claimed' }, { state: 'failed' }]).flat();
  const c = (n) => ({ kind: 'channel', asked: true, deliveries: [{ state: n ? 'failed' : 'offered', events: [{ state: 'offered' }, ...ev(n)] }] });
  assert.equal(turnEnding({ reason: 'model-failed' }, c(0)), 'again'); assert.equal(turnEnding({ reason: 'model-failed' }, c(1)), 'again');
  assert.equal(turnEnding({ reason: 'model-failed' }, c(2)), 'failed', 'the third try was the last'); assert.equal(turnEnding({ reason: 'model-failed', failFast: true }, c(0)), 'failed');
});
