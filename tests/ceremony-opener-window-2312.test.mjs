/**
 * #2312 — the ceremony bell writes the miss when its named opener has not opened by slot + 45 min (decision 845f5f5c).
 *
 * The bell already checks its OWN post at slot + 5 min (#1815). This is a second, separate check: did the seat the bell
 * named post anything in the commons after the bell post and by slot + OPENER_WINDOW_MS? If not, the bell posts an
 * incident flag and stores the outcome, at the moment of the miss, where nobody has to go looking for it.
 *
 * Rows:
 *   O1  the named opener posted inside the window → `opened-in-window`, openedAt stored, no flag
 *   O2  nothing from the named opener by slot + 45 → one incident flag naming the seat, the slot and the window
 *   O3  the named opener posted only AFTER the window → still a miss (a late open is the incident)
 *   O4  another seat opened inside the window → still a miss for the named opener ("whoever opens")
 *   O5  checked once: a later tick neither asks again nor flags twice
 *   O6  before slot + 45 the check does not run at all
 *   O7  no seat was named (no role holder) → `no-named-opener`, recorded, no flag
 *   O8  the post read fails → `opener-unreadable`, a flag that says it could NOT check (never read as a miss or a pass)
 *   O9  the read is asked for exactly: the named seat, after the bell post, up to slot + window
 *   O10 the window is 45 minutes
 *   O11 restOpenerPosts asks REST for the seat's commons posts in the window and answers the earliest
 *   O12 the three new state fields are known to the REST bell store and to the graph vocabulary
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ceremonyBellTick, fileBellStore, restOpenerPosts, OPENER_WINDOW_MS } from '../core/ceremony-bell.mjs';
import { unknownBellFields, bellEntity, bellValue } from '../core/ceremony-bell-graph.mjs';
import { GRAPH_VOCABULARY } from '../core/graph-replica.mjs';

const made = [];
const dir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bell2312-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

// 2026-11-11 is a Wednesday (UTC weekday 3).
const W = (h, m = 0, s = 0) =>
  `2026-11-11T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.000Z`;
const REVIEW = { kind: 'review', weekday: 3, time: '16:00' };
const SEATS = { seats: [{ seat: 'gizmo', role: 'scrum-master', expired: false, expiresAt: '2026-11-20T00:00:00Z' }] };
const NO_HOLDER = { seats: [{ seat: 'bex', role: null, expired: false }] };

/** A bell harness whose post read is a list of {author, createdAt} the test controls. */
function harness({ seatState = SEATS, commons = [], readFails = false } = {}) {
  const posts = [], events = [], asks = [];
  const store = fileBellStore(path.join(dir(), 'bell-state.json'));
  const openerPosts = async (q) => {
    asks.push(q);
    if (readFails) throw new Error('GET /api/conversations: 503');
    const hits = commons.filter((p) => p.author === q.seat && p.createdAt > q.after && p.createdAt <= q.before);
    return hits.length ? hits.map((p) => p.createdAt).sort()[0] : null;
  };
  const tick = (now) => ceremonyBellTick({
    now, schedule: [REVIEW], seatState: () => seatState, store,
    post: async (body) => { posts.push({ ...body, createdAt: now }); return { id: `p${posts.length}`, createdAt: now }; },
    record: (e) => events.push(e),
    openerPosts,
  });
  return { posts, events, asks, store, tick };
}
const flags = (h) => h.posts.filter((p) => p.kind === 'flag');
const openerEvents = (h) => h.events.filter((e) => e.type === 'opener-check');
const KEY = `review@${W(16)}`;

/** Ring the bell at 16:00:30, run its own +5 check at 16:06, then whatever the row needs. */
async function rung(h) { await h.tick(W(16, 0, 30)); await h.tick(W(16, 6)); }

test('O1: the named opener posted inside the window → opened-in-window, openedAt stored, no flag', async () => {
  const h = harness({ commons: [{ author: 'gizmo', createdAt: W(16, 25, 6) }] });
  await rung(h);
  await h.tick(W(16, 46));
  assert.equal(flags(h).length, 0);
  const ev = openerEvents(h);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].outcome, 'opened-in-window');
  assert.equal(ev[0].opener, 'gizmo');
  const s = await h.store.get(KEY);
  assert.equal(s.openerOutcome, 'opened-in-window');
  assert.equal(s.openedAt, W(16, 25, 6));
  assert.equal(s.openerCheckedAt, W(16, 46));
  assert.equal(s.checkOutcome, 'landed-on-time', 'the bell-post check is untouched');
});

test('O2: nothing from the named opener by slot + 45 → one incident flag naming the seat, slot and window', async () => {
  const h = harness();
  await rung(h);
  await h.tick(W(16, 46));
  const f = flags(h);
  assert.equal(f.length, 1, 'exactly one flag: the incident');
  assert.match(f[0].body, /incident/i);
  assert.match(f[0].body, /review/);
  assert.match(f[0].body, /16:00Z/);
  assert.match(f[0].body, /16:45Z/);
  assert.match(f[0].body, /`gizmo`/, 'the seat is named in backticks, so the flag does not wake it');
  assert.doesNotMatch(f[0].body.replace(/`[^`]*`/g, ''), /@\w/, 'no bare handle outside code');
  assert.match(f[0].body, /845f5f5c/);
  assert.equal(openerEvents(h)[0].outcome, 'opener-missed');
  assert.equal((await h.store.get(KEY)).openerOutcome, 'opener-missed');
});

test('O3: the named opener posted only after the window → still a miss', async () => {
  const h = harness({ commons: [{ author: 'gizmo', createdAt: W(16, 50) }] });
  await rung(h);
  await h.tick(W(16, 46));
  assert.equal(openerEvents(h)[0].outcome, 'opener-missed');
  assert.equal(flags(h).length, 1);
});

test('O4: another seat opened inside the window → still a miss for the named opener', async () => {
  const h = harness({ commons: [{ author: 'bex', createdAt: W(16, 10) }] });
  await rung(h);
  await h.tick(W(16, 46));
  assert.equal(openerEvents(h)[0].outcome, 'opener-missed');
});

test('O5: checked once — a later tick neither asks again nor flags twice', async () => {
  const h = harness();
  await rung(h);
  await h.tick(W(16, 46));
  await h.tick(W(16, 50));
  await h.tick(W(17, 30));
  assert.equal(h.asks.length, 1);
  assert.equal(flags(h).length, 1);
  assert.equal(openerEvents(h).length, 1);
});

test('O6: before slot + 45 the check does not run', async () => {
  const h = harness();
  await rung(h);
  await h.tick(W(16, 30));
  await h.tick(W(16, 44, 59));
  assert.equal(h.asks.length, 0);
  assert.equal(openerEvents(h).length, 0);
  assert.equal((await h.store.get(KEY)).openerOutcome, undefined);
});

test('O7: no seat was named → no-named-opener, recorded, nothing asked, no flag', async () => {
  const h = harness({ seatState: NO_HOLDER });
  await rung(h);
  const before = flags(h).length;
  await h.tick(W(16, 46));
  assert.equal(h.asks.length, 0);
  assert.equal(flags(h).length, before);
  assert.equal(openerEvents(h)[0].outcome, 'no-named-opener');
  assert.equal((await h.store.get(KEY)).openerOutcome, 'no-named-opener');
});

test('O8: the post read fails → opener-unreadable, and the flag says it could NOT check', async () => {
  const h = harness({ readFails: true });
  await rung(h);
  await h.tick(W(16, 46));
  const ev = openerEvents(h)[0];
  assert.equal(ev.outcome, 'opener-unreadable');
  assert.match(ev.error, /503/);
  const f = flags(h);
  assert.equal(f.length, 1);
  assert.match(f[0].body, /could not/i);
  assert.doesNotMatch(f[0].body, /incident/i, 'an unread is never reported as a miss');
  assert.equal((await h.store.get(KEY)).openerOutcome, 'opener-unreadable');
});

test('O9: the read is asked for the named seat, after the bell post, up to slot + window', async () => {
  const h = harness();
  await rung(h);
  await h.tick(W(16, 46));
  assert.deepEqual(h.asks, [{ seat: 'gizmo', after: W(16, 0, 30), before: W(16, 45) }]);
});

test('O10: the window is 45 minutes', () => {
  assert.equal(OPENER_WINDOW_MS, 45 * 60 * 1000);
});

test('O11: restOpenerPosts asks REST for the seat\'s commons posts in the window and answers the earliest', async () => {
  const urls = [];
  const f = async (url) => {
    urls.push(String(url));
    return { status: 200, ok: true, json: async () => [
      { author: 'gizmo', createdAt: '2026-11-11T16:30:00.000Z' },
      { author: 'gizmo', createdAt: '2026-11-11T16:25:06.181653Z' },
      { author: 'gizmo', createdAt: '2026-11-11T16:00:30.000Z' },   // the bell post's own instant: not after it
      { author: 'gizmo', createdAt: '2026-11-11T16:46:00.000Z' },   // past the window
    ] };
  };
  const read = restOpenerPosts({ base: 'http://x:1', fetch: f });
  const got = await read({ seat: 'gizmo', after: '2026-11-11T16:00:30.000Z', before: '2026-11-11T16:45:00.000Z' });
  assert.equal(got, '2026-11-11T16:25:06.181653Z');
  const u = new URL(urls[0]);
  assert.equal(u.pathname, '/api/conversations');
  assert.equal(u.searchParams.get('author'), 'gizmo');
  assert.equal(u.searchParams.get('attachedTo'), 'null', 'commons posts only');
  assert.equal(u.searchParams.get('since'), '2026-11-11T16:00:30.000Z');
  assert.equal(u.searchParams.get('before'), '2026-11-11T16:45:00.000Z');

  const none = restOpenerPosts({ base: 'http://x:1', fetch: async () => ({ status: 200, ok: true, json: async () => [] }) });
  assert.equal(await none({ seat: 'gizmo', after: 'a', before: 'b' }), null);

  const down = restOpenerPosts({ base: 'http://x:1', fetch: async () => ({ status: 503, ok: false, json: async () => ({}) }) });
  await assert.rejects(down({ seat: 'gizmo', after: 'a', before: 'b' }), /503/);
});

test('O12: the new state fields are known to the REST bell store and the graph vocabulary', () => {
  const v = { openerOutcome: 'opener-missed', openerCheckedAt: W(16, 46), openedAt: W(16, 25) };
  assert.deepEqual(unknownBellFields(v), []);
  assert.deepEqual(bellValue(bellEntity(KEY, v, W(16, 0, 30))), v, 'round-trips through the entity');
  for (const p of ['scrum:openerOutcome', 'scrum:openerCheckedAt', 'scrum:openedAt']) assert.ok(GRAPH_VOCABULARY.has(p), p);
});
