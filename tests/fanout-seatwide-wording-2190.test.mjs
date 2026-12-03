/**
 * #2190 — "no MCP request since X" read as one session, but X is the newest request across EVERY stream the seat has bound
 * right now (`/channel/status` seats[seat].lastClientRequestAt is a max). So X jumped 13:00Z ⇄ 23:03Z as a fourth stream
 * bound and unbound (2026-12-02), and the room read the jump as a session waking.
 *
 *   W1  a seat with N > 1 bound streams: the ⛔ says the time is the newest across its N bound streams, and that the claim
 *       belongs to the seat, not to one stream
 *   W2  the same on the degraded ⚠ (UNREADABLE) line, which the 12-02 afternoon posted most
 *   W3  CONTROL — a seat with ONE bound stream reads exactly as before (no "across", no seat-vs-session clause), so W1/W2
 *       are a property of the stream count, not a sentence added to every alarm
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, stoppedSeats } from '../scripts/fanout-decide.mjs';

const MIN = 60_000;
const T0 = 1_757_060_000_000;
const iso = (ms) => new Date(ms).toISOString();
const base = { floor: 3, cooldownMs: 6 * 3600 * 1000, now: T0, receivers: 3, sessions: 4 };
const healthy = () => ({ r: 3, s: 4, pendingFrom: null, warned: false, sigTimes: {}, hist: [3, 3, 3, 3, 3, 3] });
const status = (streams) => ({
  binding: 'active', receivers: 3, sessions: 4, unbound: 0,
  seats: { alpha: { streams, sessions: streams, lastBeatAt: iso(T0 - 5_000), lastBeatOk: true, lastClientRequestAt: iso(T0 - 3 * 60 * MIN) } },
  staleSessions: [],
});
const CLAIMS = { alpha: [717] };
const stalled = (streams) => stoppedSeats(status(streams), { now: T0, staleMs: 20 * MIN, claimsBySeat: CLAIMS });

test('#2190 W1 — a seat with 4 bound streams: the ⛔ says the time is the newest across 4 streams, and the claim is the seat\'s', () => {
  const s = stalled(4);
  assert.equal(s.length, 1, 'PRECONDITION: alpha is named');
  const { warnBody } = decide({ ...base, state: healthy(), stoppedSeats: s });
  assert.match(warnBody, /activity unconfirmed/, 'PRECONDITION: it is the ⛔');
  assert.match(warnBody, /newest request across its 4 bound streams/);
  assert.match(warnBody, /a claim belongs to the seat, not to one stream/);
});

test('#2190 W2 — the degraded ⚠ line for a 4-stream seat says the same', () => {
  const { warnBody } = decide({ ...base, state: healthy(), unconfirmedSeats: stalled(4), writesUnreadableReason: 'HTTP 503' });
  assert.match(warnBody, /UNREADABLE/, 'PRECONDITION: it is the ⚠');
  assert.match(warnBody, /newest request across its 4 bound streams/);
  assert.match(warnBody, /a claim belongs to the seat, not to one stream/);
});

test('#2190 W3 CONTROL — a seat with ONE bound stream reads as before, on both lines', () => {
  const s = stalled(1);
  const stop = decide({ ...base, state: healthy(), stoppedSeats: s }).warnBody;
  const deg = decide({ ...base, state: healthy(), unconfirmedSeats: s, writesUnreadableReason: 'HTTP 503' }).warnBody;
  for (const body of [stop, deg]) {
    assert.match(body, /\balpha\b/, 'PRECONDITION: alpha is named');
    assert.match(body, /no (MCP )?request since/);
    assert.doesNotMatch(body, /across its|belongs to the seat/);
  }
});
