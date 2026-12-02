/**
 * #731 — THE FLOOR COUNTED STREAMS, SO ONE SEAT'S SECOND STREAM MOVED IT, AND
 * THE ONE SEAT THAT REALLY WAS DEAF WAS MASKED INSIDE THAT NOISE.
 *
 * Measured 2026-12-01, every five-minute tick from 05:43Z to 11:12Z. The floor
 * alarm went below / back above nine times: each "below" read
 * bound=[beta:1, alpha:1] and each "✅ back above" read bound=[beta:2,
 * alpha:1]. That was one seat's background client cycling every 30–35 min.
 * Through all of it, gamma was absent from every bound line. A restart at
 * 04:06Z had cut her session, her client hit the dead id twice (04:06:12–13Z),
 * and no gamma session existed again. The alarm text was identical for the
 * flap and for her.
 *
 * Rows:
 *   F1  tonight's tick sequence: ONE post, no ✅, under the seat count
 *   F1c the same sequence under the old stream count still flaps (the fixture
 *       discriminates; without this row F1 could pass on a fixture that never
 *       flapped at all)
 *   F2  that one post names gamma as cut at 04:06Z
 *   F3  control: a seat that closed cleanly (no stale hit) is NOT named, and a
 *       seat that came back (stale hit AND a session now) is NOT named
 *   F4  binding off → no seat count → the old stream wording, unchanged
 *   F5  an idle seat with an open stream counts (liveStreams is request recency,
 *       not hearing: #1129); a seat with sessions but no stream does not
 *   F6  (review control) a THIRD, unrelated seat lifts the count while the cut
 *       seat is still missing: the ✅ says so, and never reads as "all back"
 *   F7  #1195 names a seat the restart cut ENTIRELY (no row in seats), once per
 *       episode, whatever the floor says
 *   F8  #903 kept: with no seats map, an absent row is unknown and not named
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, listeningSeats, cutSeatsFrom, cutLine, staleSeats, staleFacts } from '../scripts/fanout-decide.mjs';

const MIN = 60 * 1000;
const at = (hhmm) => Date.parse(`2026-12-01T${hhmm}:00.000Z`);
const base = { floor: 3, cooldownMs: 6 * 60 * MIN };
const fresh = { r: 3, pendingFrom: null, warned: false, sigTimes: {}, hist: [3, 3, 3, 3, 3, 3] };

// The ticks at which beta held ONE open stream (the floor alarm's "below"
// posts, as they fired). On every other tick she held two.
const LOW = new Set(['05:48', '06:49', '07:24', '08:05', '08:40', '09:20', '09:56', '10:31', '11:07']);
const STALE = [
  { sid: 'sid-a', seat: 'alpha', hits: 3, firstAt: '2026-12-01T04:06:12.417Z' },
  { sid: 'sid-g', seat: 'gamma', hits: 2, firstAt: '2026-12-01T04:06:12.420Z' },
  { sid: 'sid-b', seat: 'beta', hits: 2, firstAt: '2026-12-01T04:06:12.421Z' },
];

function statusAt(betaStreams) {
  return {
    binding: 'active',
    seats: {
      beta: { streams: betaStreams, liveStreams: betaStreams, sessions: betaStreams },
      alpha: { streams: 1, liveStreams: 1, sessions: 1 },
      healthcheck: { streams: 0, liveStreams: 0, sessions: 5 },
    },
    unbound: 0, unboundSessions: [], staleSessions: STALE,
  };
}

/** Tonight's ticks: the real "below" minutes, plus every 5 min between 05:43 and 11:12. */
function ticks() {
  const out = new Set(LOW);
  for (let t = at('05:43'); t <= at('11:12'); t += 5 * MIN) out.add(new Date(t).toISOString().slice(11, 16));
  return [...out].sort();
}

function replay({ bySeat }) {
  let state = structuredClone(fresh);
  const posts = [];
  for (const hhmm of ticks()) {
    const betaStreams = LOW.has(hhmm) ? 1 : 2;
    const status = statusAt(betaStreams);
    const receivers = betaStreams + 1;
    const out = decide({
      ...base, now: at(hhmm), state, receivers, sessions: 8,
      ...(bySeat ? { listening: listeningSeats(status), cutSeats: cutSeatsFrom(status) } : {}),
    });
    state = out.state;
    if (out.warnBody) posts.push({ hhmm, body: out.warnBody });
  }
  return posts;
}

test('F1: tonight\'s sequence posts ONCE under the seat count, and never a false ✅', () => {
  const posts = replay({ bySeat: true });
  assert.equal(posts.length, 1, posts.map((p) => `${p.hhmm} ${p.body.slice(0, 70)}`).join('\n'));
  assert.match(posts[0].body, /only 2 seats hold an open stream \(floor: 3\)/);
  assert.equal(posts.filter((p) => p.body.startsWith('✅')).length, 0);
});

test('F1c: the same sequence under the stream count still flaps, so the fixture discriminates', () => {
  const posts = replay({ bySeat: false });
  const recoveries = posts.filter((p) => p.body.startsWith('✅'));
  assert.ok(recoveries.length >= 5, `expected the old flap; got ${posts.length} posts, ${recoveries.length} ✅`);
});

test('F2: the post names gamma as cut by the restart, with the time', () => {
  const [post] = replay({ bySeat: true });
  assert.match(post.body, /Cut by a server restart and not back: gamma \(since 04:06Z\)\. /);
  // beta and alpha also hit stale ids at 04:06Z, but both have sessions now.
  assert.doesNotMatch(post.body, /not back:[^.]*\b(beta|alpha)\b/);
});

test('F3: control — a cleanly closed seat and a returned seat are not named', () => {
  const closedCleanly = { ...statusAt(1), staleSessions: STALE.filter((s) => s.seat !== 'gamma') };
  assert.deepEqual(cutSeatsFrom(closedCleanly), []);
  assert.equal(cutLine(cutSeatsFrom(closedCleanly)), '');

  const cameBack = statusAt(1);
  cameBack.seats.gamma = { streams: 1, liveStreams: 1, sessions: 1 };
  assert.deepEqual(cutSeatsFrom(cameBack), []);

  // and with nobody cut, the floor post carries no "Cut by" sentence at all
  const out = decide({ ...base, now: at('05:48'), state: structuredClone(fresh), receivers: 2, sessions: 8,
    listening: listeningSeats(closedCleanly), cutSeats: cutSeatsFrom(closedCleanly) });
  assert.match(out.warnBody, /only 2 seats hold an open stream/);
  assert.doesNotMatch(out.warnBody, /Cut by/);
  // #2175 — the floor line is scoped by cause: after a restart the next tool call recovers a seat (#624, measured)
  assert.match(out.warnBody, /After a server restart, a Claude Code seat recovers on its own next tool call/);
  assert.doesNotMatch(out.warnBody, /No tool call restores a deaf seat's stream/, 'measured wrong after a restart');
});

test('F4: binding off → no seat count → the stream wording is unchanged', () => {
  const off = { ...statusAt(1), binding: 'off' };
  assert.equal(listeningSeats(off), null);
  const out = decide({ ...base, now: at('05:48'), state: structuredClone(fresh), receivers: 2, sessions: 8,
    listening: listeningSeats(off), cutSeats: [] });
  assert.match(out.warnBody, /^⚠️ fanout watch: only 2 of 8 live sessions hold an open stream \(floor: 3\)/);
});

test('F5: an IDLE seat with an open stream is listening; an unbound stream counts too', () => {
  // The real row shape at 11:19Z: both seats receiving every post, both
  // reading liveStreams 0 because neither had made a request lately (#1129).
  const s = statusAt(1);
  s.seats.beta = { streams: 2, liveStreams: 0, staleStreams: 2, sessions: 2 };
  s.seats.alpha = { streams: 1, liveStreams: 0, staleStreams: 1, sessions: 1 };
  assert.equal(listeningSeats(s), 2);
  s.seats.beta = { streams: 0, liveStreams: 0, staleStreams: 0, sessions: 2 }; // sessions, no stream
  assert.equal(listeningSeats(s), 1);
  s.unboundSessions = [{ sid: 'u1', streams: 1 }];
  assert.equal(listeningSeats(s), 2);
});

test('F6: a third seat lifting the count does not read as the cut seat coming back', () => {
  let state = structuredClone(fresh);
  const below = statusAt(1);
  let out = decide({ ...base, now: at('05:48'), state, receivers: 2, sessions: 8,
    listening: listeningSeats(below), cutSeats: cutSeatsFrom(below) });
  state = out.state;
  assert.match(out.warnBody, /only 2 seats hold an open stream/);
  const delta = statusAt(1);
  delta.seats.delta = { streams: 1, liveStreams: 1, sessions: 1 };   // unrelated seat opens a stream
  out = decide({ ...base, now: at('05:53'), state, receivers: 3, sessions: 9,
    listening: listeningSeats(delta), cutSeats: cutSeatsFrom(delta) });
  assert.match(out.warnBody, /^✅ fanout watch: back above the floor — 3 seats hold an open stream/);
  assert.match(out.warnBody, /Still not back: gamma\./);
});

test('F7: #1195 names a seat cut entirely, once per episode, above the floor too', () => {
  const s = statusAt(2);           // 2 listening seats…
  s.seats.delta = { streams: 1, liveStreams: 1, sessions: 1 };   // …plus a third: ABOVE the floor
  assert.equal(listeningSeats(s), 3);
  const stale = staleSeats(s);
  assert.deepEqual(stale.map((x) => [x.seat, x.noSession === true]), [['gamma', true]]);
  let state = structuredClone(fresh);
  const tick = (hhmm) => {
    const out = decide({ ...base, now: at(hhmm), state, receivers: 4, sessions: 9,
      staleSeats: staleSeats(s), staleFacts: staleFacts(s),
      listening: listeningSeats(s), cutSeats: cutSeatsFrom(s) });
    state = out.state; return out.warnBody;
  };
  const first = tick('05:48');
  assert.match(first, /DEAF SEAT NAMED \(#1195\) — gamma was cut by a server restart: its client called with a session id this server had reaped at 2026-12-01T04:06:12\.420Z \(2 hits\), and it holds no session now/);
  assert.doesNotMatch(first, /only \d+ seats? holds? an open stream/);   // the floor is not involved
  assert.equal(tick('05:53'), null);   // same episode: not repeated
});

test('F8: #903 kept — without a seats map an absent row is unknown, not deaf', () => {
  const noMap = { binding: 'active', staleSessions: STALE };
  assert.deepEqual(staleSeats(noMap), []);
  const off = { ...statusAt(1), binding: 'off' };
  assert.deepEqual(staleSeats(off).map((x) => x.seat), []);
  // and the floor's "not back" list never names a seat #1195 would not
  assert.deepEqual(cutSeatsFrom(off), []);
  const on = statusAt(1);
  for (const c of cutSeatsFrom(on)) assert.ok(staleSeats(on).some((x) => x.seat === c.seat), c.seat);
});
