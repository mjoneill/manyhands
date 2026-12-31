/**
 * #2811 — what an agent seat is doing right now, as its runner reports it: core/seat-now.mjs decides what the room may see
 * and what the seat's own page shows; core/seat-now-view.mjs puts it in words. No server here, and a clock the test moves.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSeatNow, LOST_MS, SILENT_MS, STUCK_MS } from '../core/seat-now.mjs';
import { nowWords, pageStatus, nowTime } from '../core/seat-now-view.mjs';

const T0 = Date.parse('2026-01-05T11:00:00.000Z');
/** One board and one runner. `check`, `turn` and `end` send what a runner sends, each with its run and the next number. */
function board() {
  let t = T0;
  const s = createSeatNow({ now: () => t });
  const iso = (ms = 0) => new Date(t + ms).toISOString();
  let run = T0; const n = { room: 0, private: 0 };
  const send = (origin, body) => s.report('pip', { run, n: ++n[origin], origin, ...body });
  const kept = (r) => { assert.equal(r.kept, true, JSON.stringify(r)); return r; };
  return {
    s, iso, at: () => t, wait: (ms) => { t += ms; },
    newRun: () => { run = t; n.room = 0; n.private = 0; return run; },
    check: (extra = {}) => kept(send('room', { state: 'checked', seenTo: iso(), waiting: [], ...extra })),
    turn: (startedAt, extra = {}) => kept(send(extra.origin ?? 'room', { state: 'working', startedAt, ...extra })),
    end: (origin = 'room', extra = {}) => kept(send(origin, { state: 'ended', ...extra })),
    room: () => s.room().seats.pip, page: () => s.seat('pip'),
  };
}

test('#2811 N1 a turn from the room shows as working, with the time it started, in the room and on the page', () => {
  const b = board(); b.check(); const start = b.iso();
  b.turn(start); b.wait(20_000); b.turn(start);
  assert.equal(b.room().state, 'working'); assert.equal(b.room().since, start);
  assert.deepEqual(b.page(), b.room(), 'the page and the room say the same about a turn from the room');
});

test('#2811 N2 a turn that ends says so at once, and a quiet seat has nothing waiting', () => {
  const b = board(); b.check(); b.turn(b.iso()); b.end();
  assert.equal(b.room().state, 'quiet'); assert.equal(b.page().state, 'quiet'); assert.equal(b.room().waiting, 0);
});

test('#2811 N3 a turn that dies stops saying working once its reports stop, and says it does not know: never quiet', () => {
  const b = board(); b.check(); b.turn(b.iso()); const last = b.iso();
  b.wait(LOST_MS); assert.equal(b.room().state, 'working', 'one report may be late');
  b.wait(1); assert.equal(b.room().state, 'lost'); assert.equal(b.room().since, last);
  assert.ok(LOST_MS <= 30_000, 'within 30 seconds of the last report');
});

test('#2811 N4 a turn that is stuck but still reporting says it may be stuck, with its start', () => {
  const b = board(); b.check(); const start = b.iso();
  while (b.at() - T0 < STUCK_MS) { b.turn(start); b.wait(10_000); }
  b.turn(start); assert.equal(b.room().state, 'working', 'exactly ten minutes is not yet stuck');
  b.wait(1); assert.equal(b.room().state, 'stuck'); assert.equal(b.room().since, start); assert.equal(b.room().doing, 'working');
});

test('#2811 N5 a report from an older run changes nothing: not its turn, not its end, not its check', () => {
  const b = board(); b.check(); const old = T0;
  b.wait(5_000); const run = b.newRun(); const start = b.iso(); b.check(); b.turn(start);
  for (const body of [{ state: 'ended' }, { state: 'working', startedAt: b.iso(-5000) }, { state: 'checked', seenTo: b.iso(), waiting: [], hold: 'stopped' }]) {
    assert.equal(b.s.report('pip', { run: old, n: 99, origin: 'room', ...body }).kept, false, body.state);
    assert.equal(b.room().state, 'working'); assert.equal(b.room().since, start);
  }
  b.end();
  assert.equal(b.s.report('pip', { run, n: 2, origin: 'room', state: 'working', startedAt: start }).kept, false, 'a report that arrives after its own end');
  assert.equal(b.room().state, 'quiet');
});

test('#2811 N6 a report that arrives late, with a lower number, does not make a dead turn look alive', () => {
  const b = board(); b.check(); const start = b.iso(); b.turn(start); b.turn(start);
  b.wait(LOST_MS - 1000); assert.equal(b.s.report('pip', { run: T0, n: 2, origin: 'room', state: 'working', startedAt: start }).kept, false);
  b.wait(2000); assert.equal(b.room().state, 'lost');
});

test('#2811 N7 a check from the same run does not end its turn; a check from the next run does, because the last run is over', () => {
  const b = board(); b.check(); b.turn(b.iso());
  b.wait(1000); b.check(); assert.equal(b.room().state, 'working');
  b.wait(LOST_MS + 1); b.check(); assert.equal(b.room().state, 'lost', 'its own check is no proof that the turn is alive, or over');
  b.newRun(); b.check(); assert.equal(b.room().state, 'quiet');
});

test('#2811 N8 a message in the room is waiting the moment it lands, before the runner has looked', () => {
  const b = board(); b.check(); b.wait(3000); const sent = b.iso();
  b.s.heard('pip', sent);
  assert.deepEqual({ state: b.room().state, waiting: b.room().waiting, since: b.room().since }, { state: 'waiting', waiting: 1, since: sent });
});

test('#2811 N9 the runner\'s own count replaces what the board heard, and only for what the runner had read', () => {
  const b = board(); b.check(); b.wait(1000); const first = b.iso(); b.s.heard('pip', first); const read = b.iso();
  b.wait(1000); const second = b.iso(); b.s.heard('pip', second);
  b.turn(b.iso(), { seenTo: read, waiting: [] });   // it takes the first message and has not read the second yet
  assert.equal(b.room().state, 'working'); assert.equal(b.room().waiting, 1); assert.equal(b.room().waitingSince, second);
  b.end('room', { seenTo: read, waiting: [] });
  assert.equal(b.room().state, 'waiting'); assert.equal(b.room().since, second);
  b.wait(1000); b.check({ waiting: [second] });
  assert.equal(b.room().waiting, 1, 'the same message is never counted twice');
});

test('#2811 N10 an older reading of the room never replaces a newer one', () => {
  const b = board(); const old = b.iso(); b.wait(5000);
  b.check({ waiting: [b.iso(-1000)] }); b.check({ seenTo: old, waiting: [] });
  assert.equal(b.room().waiting, 1);
});

test('#2811 N11 no check for a while: it says so, and never that nothing is waiting', () => {
  const b = board(); b.check(); const last = b.iso();
  b.wait(SILENT_MS); assert.equal(b.room().state, 'quiet');
  b.wait(1); assert.equal(b.room().state, 'lost'); assert.equal(b.room().since, last);
});

test('#2811 N12 on hold and stopped say so, keep the message count, and end with the next check that has no hold', () => {
  const b = board(); b.check(); const until = b.iso(3600_000);
  b.wait(10); b.check({ hold: 'on-hold', until, seenTo: undefined, waiting: undefined }); b.s.heard('pip', b.iso());
  assert.equal(b.room().state, 'on-hold'); assert.equal(b.room().until, until); assert.equal(b.room().waiting, 1);
  b.wait(10); b.check({ hold: 'stopped' }); assert.equal(b.room().state, 'stopped'); assert.equal(b.room().waiting, 0);
  b.wait(10); b.check(); assert.equal(b.room().state, 'quiet');
});

test('#2811 N13 notes are their own state, and a message that lands meanwhile is counted', () => {
  const b = board(); b.check(); b.turn(b.iso(), { state: 'notes' }); b.wait(5); b.s.heard('pip', b.iso());
  assert.equal(b.room().state, 'notes'); assert.equal(b.room().waiting, 1);
});

test('#2811 N20 which message: a turn may name it by its time, and nothing else keeps it', () => {
  const b = board(); b.check(); const about = b.iso(-60_000); b.turn(b.iso(), { about });
  assert.equal(b.room().about, about); assert.deepEqual(b.page(), b.room());
  b.wait(STUCK_MS + 1); b.turn(b.iso(-STUCK_MS - 1), { about }); assert.equal(b.room().state, 'stuck'); assert.equal(b.room().about, about);
  b.wait(LOST_MS + 1); assert.equal(b.room().state, 'lost'); assert.equal('about' in b.room(), false);
  b.newRun(); b.check(); assert.equal('about' in b.room(), false);
});

test('#2811 N21 after a turn that failed it says when, until the next turn in the room starts; a message that waits comes first', () => {
  const b = board(); b.check(); b.turn(b.iso()); b.wait(5000); const failedAt = b.iso(); b.end('room', { failedAt });
  assert.equal(b.room().state, 'failed'); assert.equal(b.room().since, failedAt); assert.equal(b.page().state, 'failed');
  b.newRun(); b.check({ failedAt }); assert.equal(b.room().state, 'failed', 'the next run says it again');
  b.wait(10); b.s.heard('pip', b.iso()); assert.equal(b.room().state, 'waiting');
  b.turn(b.iso(), { seenTo: b.iso(), waiting: [] }); assert.equal(b.room().state, 'working'); b.end(); assert.equal(b.room().state, 'quiet');
});

test('#2811 N14 a seat that has not said what it read is not known, never quiet', () => {
  const b = board(); assert.deepEqual(b.s.room().seats, {}); assert.equal(b.page(), null);
  b.check({ seenTo: undefined, waiting: undefined });
  assert.equal(b.room(), undefined, 'it is alive, and nobody knows whether something waits');
});

test('#2811 N22 the first message after a restart waits from the moment it lands, before the seat has checked in', () => {
  const b = board(); b.wait(5000); const at = b.iso(); b.s.heard('pip', at);
  assert.deepEqual(b.room(), { state: 'waiting', since: at, waiting: 1, waitingSince: at }); assert.deepEqual(b.page(), b.room());
  b.wait(30_000); b.check({ seenTo: b.iso(-10_000), waiting: [at] }); assert.equal(b.room().state, 'waiting'); assert.equal(b.room().waiting, 1, 'counted once');
  b.turn(b.iso(), { seenTo: b.iso(), waiting: [] }); assert.equal(b.room().state, 'working'); assert.equal(b.room().waiting, 0);
});

test('#2811 N23 a seat that never checks in: after three minutes it says so, with no count; its own post says it is there', () => {
  const b = board(); const born = b.iso(); b.wait(600_000); b.s.heard('pip', b.iso());
  assert.equal(b.room().state, 'waiting'); b.wait(SILENT_MS); assert.equal(b.room().state, 'waiting');
  b.wait(1); assert.deepEqual(b.room(), { state: 'lost', since: born, waiting: null, waitingSince: null });
  b.s.spoke('pip'); assert.equal(b.room(), undefined, 'it answers and does not report: not known, and no old count');
  b.check(); b.s.heard('pip', b.iso(1)); b.s.spoke('pip'); assert.equal(b.room().waiting, 1, 'a seat that reports is believed about its own count');
});

// ── the private boundary ────────────────────────────────────────────────────────────────────────────────────────────────
test('#2811 N15 private work changes NOTHING in the room\'s answer, at any moment, times and counts included', () => {
  // two boards with the same room events on the same clock. One seat is idle; the other is in a private chat for eleven
  // minutes, long enough to be working, stuck and writing notes on its own page. Both check in once a minute.
  const idle = board(); const busy = board(); const seen = new Set(); const pages = new Set();
  const both = (f) => { f(idle); f(busy); };
  const same = (why) => {
    assert.equal(JSON.stringify(busy.s.room()), JSON.stringify(idle.s.room()), why);
    if (idle.room()) seen.add(idle.room().state);
    pages.add(busy.page().state);
  };
  busy.turn(busy.iso(), { origin: 'private' }); same('a private report before any check: the room has not heard of the seat');
  both((b) => b.check()); same('the first check');
  const start = busy.iso(); let heard = null; const failedAt = idle.iso();   // an earlier answer in the room failed: both say so
  for (let i = 1; i <= 70; i++) {
    if (i === 20) { heard = idle.iso(); both((b) => b.s.heard('pip', heard)); same('a message lands'); }
    if (i % 6 === 0) both((b) => b.check({ waiting: heard ? [heard] : [], failedAt }));
    if (i < 66) busy.turn(start, { origin: 'private' }); else busy.turn(start, { origin: 'private', state: 'notes' });
    same(`report ${i}`); both((b) => b.wait(10_000)); same(`ten seconds after report ${i}`);
  }
  busy.end('private'); same('its end');
  both((b) => b.wait(SILENT_MS + 1)); same('both gone quiet');
  // the controls: the room did have something to say, and the page did show the private work
  for (const st of ['quiet', 'failed', 'waiting', 'lost']) assert.ok(seen.has(st), `the room said ${st}`);
  for (const st of ['working', 'stuck']) assert.ok(pages.has(st), `the page said ${st}`);
});

test('#2811 N16 the seat\'s own page shows a private turn, and one that died is lost there, never idle', () => {
  const b = board(); b.check(); const start = b.iso(); b.turn(start, { origin: 'private' });
  assert.equal(b.page().state, 'working'); assert.equal(b.page().since, start); assert.equal(b.room().state, 'quiet');
  b.wait(5); b.check(); b.wait(LOST_MS + 1);
  assert.equal(b.page().state, 'lost'); assert.equal(b.room().state, 'quiet');
  b.newRun(); b.check(); assert.equal(b.page().state, 'quiet', 'the next run is proof that the last one is over');
});

test('#2811 N17 a private report may not carry anything about the room', () => {
  const b = board(); b.check(); const base = { run: T0, n: 1, origin: 'private', startedAt: b.iso() };
  for (const x of [{ state: 'working', seenTo: b.iso() }, { state: 'working', waiting: [] }, { state: 'working', hold: 'on-hold' }, { state: 'working', about: b.iso() }, { state: 'ended', startedAt: undefined, failedAt: b.iso() }, { state: 'checked' }]) {
    assert.equal(b.s.report('pip', { ...base, ...x }).code, 'SEAT_NOW_INVALID', JSON.stringify(x));
  }
  assert.equal(b.s.report('pip', { ...base, state: 'working' }).kept, true);   // the control
});

test('#2811 N18 only the listed fields are taken, so no words can ride along', () => {
  const b = board(); const good = { run: T0, n: 1, origin: 'room', state: 'working', startedAt: b.iso() };
  const bad = [{ text: 'hello' }, { postId: 'x' }, { by: 'pip' }, { state: 'thinking about you' }, { state: undefined }, { run: 'one' }, { run: T0 + 120_000 }, { run: undefined }, { n: -1 }, { n: 1.5 },
    { origin: 'chat' }, { origin: undefined }, { startedAt: 'soon' }, { startedAt: undefined }, { startedAt: b.iso(120_000) }, { waiting: ['hello'], seenTo: b.iso() }, { waiting: Array(51).fill(b.iso()), seenTo: b.iso() },
    { seenTo: 'hello', waiting: [] }, { seenTo: b.iso() }, { waiting: [] }, { hold: 'on-hold' }, { about: 'your question' }, { failedAt: b.iso() }];
  for (const x of bad) assert.equal(b.s.report('pip', { ...good, ...x }).code, 'SEAT_NOW_INVALID', JSON.stringify(x).slice(0, 60));
  for (const x of [{ hold: 'x' }, { until: b.iso() }, { hold: 'on-hold', until: 'x' }, { failedAt: 'x' }, { about: b.iso() }, { startedAt: b.iso() }]) assert.equal(b.s.report('pip', { run: T0, n: 1, origin: 'room', state: 'checked', ...x }).code, 'SEAT_NOW_INVALID', JSON.stringify(x));
  for (const x of [null, [], 'x', {}]) assert.equal(b.s.report('pip', x).code, 'SEAT_NOW_INVALID');
  assert.equal(b.s.report('pip', good).kept, true);   // the control
});

test('#2811 N19 a flood of messages or names keeps the memory small', () => {
  const b = board(); b.check();
  for (let i = 1; i <= 5000; i++) b.s.heard('pip', b.iso(i));
  assert.equal(b.room().waiting, 200, 'it stops counting at 200');
  for (let i = 0; i < 1000; i++) b.s.heard(`nobody${i}`, b.iso());
  assert.equal(Object.keys(b.s.room().seats).length, 100, 'and names stop at 100');
});

// ── the words ───────────────────────────────────────────────────────────────────────────────────────────────────────────
test('#2811 V1 the words, for every state, in the room and on the page', () => {
  const fmt = (t) => new Date(t).toISOString().slice(11, 16); const since = '2026-01-05T11:12:00.000Z';
  const w = (v, place = 'room') => nowWords(v, { fmt, place });
  assert.equal(w({ state: 'working', since, waiting: 0 }), 'working since 11:12');
  assert.equal(w({ state: 'working', since, about: '2026-01-05T11:11:00.000Z', waiting: 1 }), 'working since 11:12 on the message from 11:11, 1 more message waiting');
  assert.equal(w({ state: 'stuck', doing: 'working', since, about: '2026-01-05T11:11:00.000Z', waiting: 0 }), 'working since 11:12 on the message from 11:11, may be stuck');
  assert.equal(w({ state: 'failed', since, waiting: 0 }), 'the last answer failed at 11:12, ask again');
  assert.equal(w({ state: 'notes', since, waiting: 1 }), 'writing notes since 11:12, 1 more message waiting');
  assert.equal(w({ state: 'stuck', doing: 'working', since, waiting: 2 }), 'working since 11:12, may be stuck, 2 more messages waiting');
  assert.equal(w({ state: 'stuck', doing: 'notes', since, waiting: 0 }), 'writing notes since 11:12, may be stuck');
  assert.equal(w({ state: 'waiting', since, waiting: 1 }), '1 message waiting since 11:12');
  assert.equal(w({ state: 'waiting', since, waiting: 3 }), '3 messages waiting since 11:12');
  assert.equal(w({ state: 'waiting', since, waiting: 200 }), '200 or more messages waiting since 11:12');
  assert.equal(w({ state: 'lost', since, waiting: 1 }), 'hasn\'t checked in since 11:12, 1 message waiting');
  assert.equal(w({ state: 'on-hold', until: since, waiting: 0 }), 'on hold until about 11:12');
  assert.equal(w({ state: 'on-hold', until: null, waiting: 1 }), 'on hold, 1 message waiting');
  assert.equal(w({ state: 'stopped', until: since, waiting: 1 }), 'stopped until about 11:12, today\'s budget is used up, 1 message waiting');
  assert.equal(w({ state: 'stopped', until: null, waiting: 0 }), 'stopped, its spending can\'t be read');
  assert.equal(w({ state: 'quiet', waiting: 0 }), 'nothing waiting in the room');
  assert.equal(w({ state: 'quiet', waiting: 0 }, 'page'), 'idle');
  assert.equal(w(null), 'not known yet');
  assert.equal(w({ state: 'something new' }), 'not known yet', 'a state this page does not know is never shown as quiet');
});

test('#2811 V2 the seat\'s page: the longer words for a hold stay, and without a report it says what it said before', () => {
  const fmt = (t) => new Date(t).toISOString().slice(11, 16); const since = '2026-01-05T11:12:00.000Z';
  const old = { state: 'waiting', text: '1 message waiting since 11:10' }; const hold = { state: 'on-hold', text: 'On hold until around 13:00: the model plan is used up.' };
  assert.deepEqual(pageStatus(null, old, { fmt }), old);
  assert.deepEqual(pageStatus({ state: 'on-hold', until: null, waiting: 0 }, hold, { fmt }), hold);
  assert.deepEqual(pageStatus({ state: 'on-hold', until: null, waiting: 0 }, old, { fmt }), { state: 'on-hold', text: 'on hold' });
  assert.deepEqual(pageStatus({ state: 'working', since, waiting: 0 }, hold, { fmt }), { state: 'working', text: 'working since 11:12' });
  assert.deepEqual(pageStatus({ state: 'quiet', waiting: 0 }, old, { fmt }), { state: 'quiet', text: 'idle' });
});

test('#2811 V3 a time today is a time; another day says which', () => {
  const now = new Date(2026, 0, 5, 12, 0).getTime();
  assert.match(nowTime(new Date(2026, 0, 5, 9, 5).toISOString(), now), /^9:05\sAM$/);
  assert.match(nowTime(new Date(2026, 0, 4, 23, 50).toISOString(), now), /^Sun 11:50\sPM$/);
  assert.equal(nowTime('nonsense', now), 'an unknown time');
});
