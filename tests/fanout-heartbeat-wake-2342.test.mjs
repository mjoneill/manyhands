/**
 * #2342 — A HEARTBEAT SEAT IS PRESENT BETWEEN WAKES.
 *
 * Replay rows are the card's measured pairs (a seat's recorded wake → the false alarm that followed it, 12-11/12):
 *   16:25:30Z→16:32Z · 18:25:37Z→18:28:58Z · 22:25:25Z→22:27:27Z · (fixture #12) 01:25:36Z→01:38:59Z.
 *
 * Controls, each written so it can fail:
 *   QUIET        a heartbeat seat with a wake inside cadence + slack is not named, with no request and no stream.
 *   SPEAKS       the same seat with NO wake in its window IS named, and the line names the newest wake + the window.
 *   NOT CUT      a heartbeat seat between wakes is not "cut by a server restart", and it counts toward the floor.
 *   INERT        with no heartbeat config, every reading is exactly as before (non-heartbeat seats unchanged).
 *   UNREADABLE   a wake list that could not be read credits nobody (the safe direction is speaking).
 *   FIXTURE #12  a wake recorded under a label no seat has is NOT credited to anyone (there is nothing to tie it
 *                to a seat), and when the alarm fires it says such a wake exists.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, stoppedSeats, listeningSeats, cutSeatsFrom, cutLine, heartbeatSeatsFrom, wakeFactsFrom, presentHeartbeatSeats } from '../scripts/fanout-decide.mjs';

const MIN = 60_000;
const at = (hhmmss, day = '2026-12-11') => Date.parse(`${day}T${hhmmss}Z`);
const iso = (ms) => new Date(ms).toISOString();
const HB = heartbeatSeatsFrom('hourly:60');
const ROSTER = ['hourly', 'alpha', 'beta'];
const base = { floor: 3, cooldownMs: 6 * 3600 * 1000, receivers: 2, sessions: 3 };
const healthy = { r: 3, s: 3, pendingFrom: null, warned: false, sigTimes: {}, hist: [3, 3, 3, 3, 3, 3] };
const CLAIMS = { hourly: [2342] };

// What the watch read all day: the hourly seat's two bound streams, last request 13:00:02Z, no fresh write.
const statusAt = () => ({
  binding: 'active', receivers: 2, sessions: 3,
  seats: {
    hourly: { streams: 2, sessions: 2, lastClientRequestAt: '2026-12-11T13:00:02.014Z' },
    alpha: { streams: 1, sessions: 1, lastClientRequestAt: '2026-12-11T13:00:00.000Z' },
  },
  staleSessions: [],
});

const PAIRS = [
  ['16:25:30', '16:32:00', '2026-12-11', '2026-12-11'],
  ['18:25:37', '18:28:58', '2026-12-11', '2026-12-11'],
  ['22:25:25', '22:27:27', '2026-12-11', '2026-12-11'],
];

test('#2342 config: SCRUM_HEARTBEAT_SEATS parses seat:minutes, ignores junk, unset is empty', () => {
  assert.deepEqual(heartbeatSeatsFrom('a:60, b:30'), { a: { cadenceMs: 60 * MIN }, b: { cadenceMs: 30 * MIN } });
  assert.deepEqual(heartbeatSeatsFrom('a:0,b,c:x, :5'), {});
  assert.deepEqual(heartbeatSeatsFrom(undefined), {});
});

for (const [wake, flag, wd, fd] of PAIRS) {
  test(`#2342 QUIET (replay ${wake}Z → ${flag}Z): a wake inside cadence + slack keeps the seat unnamed`, () => {
    const now = at(flag, fd);
    const facts = wakeFactsFrom([{ seat: 'hourly', at: iso(at(wake, wd)) }], HB, { now, knownSeats: ROSTER });
    assert.equal(facts.seats.hourly.present, true);
    // CONTROL — without the wake reading, this exact tick named the seat (the false alarm the card recorded).
    assert.deepEqual(stoppedSeats(statusAt(), { now, staleMs: 20 * MIN, claimsBySeat: CLAIMS }).map((s) => s.seat), ['hourly']);
    assert.deepEqual(stoppedSeats(statusAt(), { now, staleMs: 20 * MIN, claimsBySeat: CLAIMS, wakeFacts: facts }), []);
  });
}

test('#2342 SPEAKS: no wake inside the window → named, and the line names the newest wake and the window', () => {
  const now = at('20:30:45');
  const facts = wakeFactsFrom([{ seat: 'hourly', at: '2026-12-11T19:15:00.000Z' }], HB, { now, knownSeats: ROSTER });
  assert.equal(facts.seats.hourly.present, false, '75 min > 60 + 10');
  const stopped = stoppedSeats(statusAt(), { now, staleMs: 20 * MIN, claimsBySeat: CLAIMS, wakeFacts: facts });
  assert.deepEqual(stopped.map((s) => s.seat), ['hourly']);
  const { warnBody } = decide({ ...base, now, state: healthy, stoppedSeats: stopped });
  assert.match(warnBody, /activity unconfirmed — please report/);
  assert.match(warnBody, /newest recorded wake is 2026-12-11T19:15:00\.000Z, outside the 70-min window checked \(its cadence \+ slack\)/);
  assert.doesNotMatch(warnBody, /no request since 2026-12-11T13:00:02/, 'the stale request stamp no longer leads a heartbeat seat\'s line');
});

test('#2342 SPEAKS: a heartbeat seat that never woke is named as "absent (none on record)"', () => {
  const now = at('20:30:45');
  const facts = wakeFactsFrom([], HB, { now, knownSeats: ROSTER });
  const stopped = stoppedSeats(statusAt(), { now, staleMs: 20 * MIN, claimsBySeat: CLAIMS, wakeFacts: facts });
  const { warnBody } = decide({ ...base, now, state: healthy, stoppedSeats: stopped });
  assert.match(warnBody, /newest recorded wake is absent \(none on record\)/);
});

test('#2342 NOT CUT: a heartbeat seat between wakes counts toward the floor and is not "cut by a server restart"', () => {
  const now = at('09:01:00');
  const status = {
    binding: 'active', receivers: 2, sessions: 2,
    seats: { alpha: { streams: 1 }, beta: { streams: 1 } },
    staleSessions: [{ seat: 'hourly', firstAt: '2026-12-10T14:21:00.000Z' }],
  };
  const facts = wakeFactsFrom([{ seat: 'hourly', at: '2026-12-11T08:26:10.000Z' }], HB, { now, knownSeats: ROSTER });
  const present = presentHeartbeatSeats(facts);
  // CONTROL — today's reading: 2 listening, and the hourly seat named as cut.
  assert.equal(listeningSeats(status), 2);
  assert.match(cutLine(cutSeatsFrom(status)), /Cut by a server restart and not back: hourly/);
  // With the wake: 3 listening, nobody cut, and the floor (3) is met — no floor alarm at all.
  assert.equal(listeningSeats(status, { present }), 3);
  assert.deepEqual(cutSeatsFrom(status, { heartbeatPresent: present }), []);
  const { warnBody } = decide({ ...base, now, state: healthy, listening: listeningSeats(status, { present }), cutSeats: cutSeatsFrom(status, { heartbeatPresent: present }) });
  assert.equal(warnBody ?? null, null);
});

test('#2342 INERT: no heartbeat config → the same readings as before, for every seat', () => {
  const now = at('16:32:00');
  const none = wakeFactsFrom([{ seat: 'hourly', at: iso(at('16:25:30')) }], heartbeatSeatsFrom(''), { now, knownSeats: ROSTER });
  assert.deepEqual(none.seats, {});
  assert.deepEqual(presentHeartbeatSeats(none), new Set());
  assert.deepEqual(stoppedSeats(statusAt(), { now, staleMs: 20 * MIN, claimsBySeat: CLAIMS, wakeFacts: none }).map((s) => s.seat), ['hourly']);
  const status = { binding: 'active', seats: { alpha: { streams: 1 } }, staleSessions: [{ seat: 'gamma', firstAt: '2026-12-01T04:06:12.000Z' }] };
  assert.equal(listeningSeats(status, { present: presentHeartbeatSeats(none) }), listeningSeats(status));
  assert.deepEqual(cutSeatsFrom(status, { heartbeatPresent: presentHeartbeatSeats(none) }), cutSeatsFrom(status));
});

test('#2342 INERT: a NON-heartbeat seat with a recent wake is still named (a wake is not proof a terminal is working)', () => {
  const now = at('16:32:00');
  const status = { binding: 'active', seats: { alpha: { streams: 1, lastClientRequestAt: '2026-12-11T13:00:00.000Z' } } };
  const facts = wakeFactsFrom([{ seat: 'alpha', at: iso(at('16:25:30')) }], HB, { now, knownSeats: ROSTER });
  assert.deepEqual(stoppedSeats(status, { now, staleMs: 20 * MIN, claimsBySeat: { alpha: [1] }, wakeFacts: facts }).map((s) => s.seat), ['alpha']);
});

test('#2342 UNREADABLE: a wake list that could not be read credits nobody', () => {
  const now = at('16:32:00');
  const facts = wakeFactsFrom(null, HB, { now, knownSeats: ROSTER });
  assert.equal(facts, null);
  assert.deepEqual(presentHeartbeatSeats(facts), new Set());
  assert.deepEqual(stoppedSeats(statusAt(), { now, staleMs: 20 * MIN, claimsBySeat: CLAIMS, wakeFacts: facts }).map((s) => s.seat), ['hourly']);
});

test('#2342 a future-dated wake does not make a seat present', () => {
  const now = at('16:32:00');
  const facts = wakeFactsFrom([{ seat: 'hourly', at: iso(now + 5 * MIN) }], HB, { now, knownSeats: ROSTER });
  assert.equal(facts.seats.hourly.present, false);
});

test('#2342 FIXTURE #12: a wake recorded under a label no seat has is credited to nobody, and the alarm says it exists', () => {
  // Wake 57ccc877, 01:25:36.709Z 12-12: seat field = the note text, note empty. The previous real wake was 00:25:33Z.
  const now = at('01:38:59', '2026-12-12');
  const wakes = [
    { seat: '435th heartbeat -- seat_wake per #2342 v11', at: '2026-12-12T01:25:36.709Z' },
    { seat: 'hourly', at: '2026-12-12T00:25:33.381Z' },
  ];
  const facts = wakeFactsFrom(wakes, HB, { now, knownSeats: ROSTER });
  assert.equal(facts.seats.hourly.lastWakeAt, '2026-12-12T00:25:33.381Z');
  assert.equal(facts.seats.hourly.present, false, '73 min > 70: the mislabeled wake is not silently credited');
  assert.deepEqual(facts.unattributed, [{ seat: '435th heartbeat -- seat_wake per #2342 v11', at: '2026-12-12T01:25:36.709Z' }]);
  const stopped = stoppedSeats(statusAt(), { now, staleMs: 20 * MIN, claimsBySeat: CLAIMS, wakeFacts: facts });
  const { warnBody } = decide({ ...base, now, state: healthy, stoppedSeats: stopped });
  assert.match(warnBody, /newest recorded wake is 2026-12-12T00:25:33\.381Z, outside the 70-min window/);
  assert.match(warnBody, /1 wake in that window was recorded under a name no seat has \("435th heartbeat -- seat_wake per #2342 v11" at 2026-12-12T01:25:36\.709Z\), which the watch cannot credit to anyone/);
});

test('#2342 FIXTURE #12 control: with the roster unread, no wake is called "under no seat\'s name"', () => {
  const now = at('01:38:59', '2026-12-12');
  const facts = wakeFactsFrom([{ seat: '435th heartbeat -- seat_wake per #2342 v11', at: '2026-12-12T01:25:36.709Z' }], HB, { now, knownSeats: null });
  assert.deepEqual(facts.unattributed, []);
});

// ── Review findings (independent review of 28769a8d), each with its control ──────────────────────────────────────
import { staleSeats, answeredSeatsFrom } from '../scripts/fanout-decide.mjs';

test('#2342 review 1: a heartbeat seat between wakes is not named DEAF (#1195) either', () => {
  const now = at('09:01:00');
  const status = { binding: 'active', seats: { alpha: { streams: 1 } }, staleSessions: [{ seat: 'hourly', firstAt: '2026-12-10T14:21:00.000Z', hits: 2 }] };
  const present = presentHeartbeatSeats(wakeFactsFrom([{ seat: 'hourly', at: '2026-12-11T08:26:10.000Z' }], HB, { now, knownSeats: ROSTER }));
  // CONTROL — without the wake reading the #1195 path names her, with the restart wording.
  const before = decide({ ...base, now, state: healthy, staleSeats: staleSeats(status) }).warnBody;
  assert.match(before, /DEAF SEAT NAMED \(#1195\) — hourly/);
  assert.deepEqual(staleSeats(status, { heartbeatPresent: present }), []);
  const after = decide({ ...base, now, state: healthy, staleSeats: staleSeats(status, { heartbeatPresent: present }) }).warnBody;
  assert.doesNotMatch(after ?? '', /DEAF SEAT NAMED/);
});

test('#2342 review 4: a present heartbeat seat is not carried as an "answered" episode either', () => {
  const now = at('16:32:00');
  const facts = wakeFactsFrom([{ seat: 'hourly', at: iso(at('16:25:30')) }], HB, { now, knownSeats: ROSTER });
  const writes = { hourly: '2026-12-11T15:28:00.000Z' };
  // CONTROL — a write newer than the frozen request stamp makes it "answered" without the wake reading.
  assert.deepEqual(answeredSeatsFrom(statusAt(), { now, staleMs: 20 * MIN, claimsBySeat: CLAIMS, lastWriteBySeat: writes }).map((a) => a.seat), ['hourly']);
  assert.deepEqual(answeredSeatsFrom(statusAt(), { now, staleMs: 20 * MIN, claimsBySeat: CLAIMS, lastWriteBySeat: writes, wakeFacts: facts }), []);
});

test('#2342 review 5: the floor headline says which counted seats are between scheduled wakes', () => {
  const now = at('09:01:00');
  const { warnBody } = decide({ ...base, floor: 4, now, state: healthy, listening: 3, cutSeats: [], scheduledPresent: ['hourly'] });
  assert.match(warnBody, /only 3 seats hold an open stream, counting hourly between scheduled wakes/);
  const plain = decide({ ...base, floor: 4, now, state: healthy, listening: 3, cutSeats: [] }).warnBody;
  assert.doesNotMatch(plain, /between scheduled wakes/, 'no scheduled seats ⇒ the old headline, unchanged');
});

test('#2342 review 8: an unattributed wake is cited only inside the named seat\'s own window', () => {
  const hb = heartbeatSeatsFrom('hourly:60,slow:180');
  const now = at('14:00:00');   // after the frozen 13:00:02Z request stamp, so the request reads stale
  const facts = wakeFactsFrom([
    { seat: 'hourly', at: '2026-12-11T11:30:00.000Z' },
    { seat: 'label text', at: '2026-12-11T11:00:00.000Z' },   // inside slow's 190-min window, outside hourly's 70
  ], hb, { now, knownSeats: [...ROSTER, 'slow'] });
  const stopped = stoppedSeats(statusAt(), { now, staleMs: 20 * MIN, claimsBySeat: CLAIMS, wakeFacts: facts });
  assert.equal(facts.unattributed.length, 1, 'collected over the widest window');
  assert.deepEqual(stopped.map((x) => x.seat), ['hourly']);
  assert.deepEqual(stopped[0].wake.unattributed, [], 'but not cited on a seat whose window it is outside');
});
