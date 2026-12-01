/**
 * #2160 — A CLAIM CAN SAY WHAT IT IS WAITING ON, AND THE ACTIVITY WATCH LISTENS.
 *
 * Measured before this was built: the "activity unconfirmed" watch fired 46
 * times between 11-14 and 11-30, and for 39 of them the named seat posted within
 * ten minutes. It was alive, waiting on CI or a local suite, and a wait leaves no
 * attributed write by its nature.
 *
 * The rows, each written so it can fail:
 *   W1  (a) refusals: no claim, someone else's claim, `until` in the past,
 *       `until` more than 2 h ahead, an empty `what`. A cap the server does not
 *       enforce is a mute button.
 *   W2  (a) the holder's wait is stored, read back through `fields=`, and a
 *       release clears it with the claim.
 *   W3  `claimed=1` returns every claimed card, not the newest 500. The watch read
 *       `?limit=500` and the board passed 2,000 cards, so a claim on an old card
 *       was invisible (measured 2026-12-01: the page held #1658..#2161).
 *   W4  (b) a seat whose every claim carries a live wait is NOT named.
 *       CONTROL: the same seat with no wait IS named, exactly as before.
 *   W5  (b) after `until` passes, the seat is named again.
 *   W6  (c) a seat named after a lapsed wait has the wait in its line.
 *   W7  a wait on ONE of two claims does not silence the seat: the other claim
 *       is still unexplained.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, stoppedSeats } from '../scripts/fanout-decide.mjs';
import { startRestServer } from './helpers/harness.mjs';

const MIN = 60_000;

async function withServer(fn) {
  const rest = await startRestServer({});
  try { return await fn(rest); } finally { await rest.stop(); }
}
const call = (base, method, route, body) => fetch(`${base}${route}`, {
  method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
}).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
const inMin = (m) => new Date(Date.now() + m * MIN).toISOString();

async function newCard(base, title) {
  const r = await call(base, 'POST', '/api/cards', { title, type: 'task', createdBy: 'ada' });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.shortId;
}

test('#2160 W1 (a): the wait is refused without the claim, for someone else, in the past, past the 2 h cap, or with no what', async () => {
  await withServer(async ({ baseUrl }) => {
    const id = await newCard(baseUrl, 'w1');
    let r = await call(baseUrl, 'POST', `/api/cards/${id}/claim/wait`, { by: 'ada', what: 'PR #1 CI', until: inMin(30) });
    assert.equal(r.status, 409, 'no claim: refused');
    assert.equal((await call(baseUrl, 'POST', `/api/cards/${id}/claim`, { by: 'ada' })).status, 200);
    r = await call(baseUrl, 'POST', `/api/cards/${id}/claim/wait`, { by: 'grace', what: 'PR #1 CI', until: inMin(30) });
    assert.equal(r.status, 409, 'not the holder: refused');
    assert.equal(r.json.holder, 'ada');
    r = await call(baseUrl, 'POST', `/api/cards/${id}/claim/wait`, { by: 'ada', what: 'PR #1 CI', until: inMin(-1) });
    assert.equal(r.status, 400, 'until in the past: refused');
    r = await call(baseUrl, 'POST', `/api/cards/${id}/claim/wait`, { by: 'ada', what: 'PR #1 CI', until: inMin(121) });
    assert.equal(r.status, 400, 'more than 2 h ahead: refused');
    assert.match(r.json.error, /2 h/);
    r = await call(baseUrl, 'POST', `/api/cards/${id}/claim/wait`, { by: 'ada', what: '  ', until: inMin(30) });
    assert.equal(r.status, 400, 'no what: refused');
    const card = (await call(baseUrl, 'GET', `/api/cards?claimed=1&fields=waitingOn,waitingUntil`)).json.cards.find((c) => c.shortId === id);
    assert.equal(card.waitingOn ?? null, null, 'nothing refused was stored');
  });
});

test('#2160 W2 (a): the holder sets a wait, reads it back, and a release clears it with the claim', async () => {
  await withServer(async ({ baseUrl }) => {
    const id = await newCard(baseUrl, 'w2');
    await call(baseUrl, 'POST', `/api/cards/${id}/claim`, { by: 'ada' });
    const until = inMin(45);
    const r = await call(baseUrl, 'POST', `/api/cards/${id}/claim/wait`, { by: 'ada', what: 'PR #295 CI', until });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual({ waitingOn: r.json.waitingOn, waitingUntil: r.json.waitingUntil }, { waitingOn: 'PR #295 CI', waitingUntil: until });
    let card = (await call(baseUrl, 'GET', `/api/cards?claimed=1&fields=claimedBy,waitingOn,waitingUntil`)).json.cards.find((c) => c.shortId === id);
    assert.equal(card.waitingOn, 'PR #295 CI');
    assert.equal(card.waitingUntil, until);
    assert.equal((await call(baseUrl, 'DELETE', `/api/cards/${id}/claim`, { by: 'ada' })).status, 200);
    card = (await call(baseUrl, 'GET', `/api/cards?limit=50&fields=claimedBy,waitingOn,waitingUntil`)).json.cards.find((c) => c.shortId === id);
    assert.equal(card.claimedBy ?? null, null);
    assert.equal(card.waitingOn ?? null, null, 'the release cleared the wait');
    assert.equal(card.waitingUntil ?? null, null);
  });
});

test('#2160 W3: claimed=1 returns every claimed card, however old, and only claimed cards', async () => {
  const claimedAt = new Date().toISOString();   // #1696 — never a fixed date in front of a real server
  const cards = Array.from({ length: 600 }, (_, i) => ({
    id: `c${i + 1}`, shortId: i + 1, title: `c${i + 1}`, type: 'task', column: 'backlog', order: i,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    ...(i === 4 ? { claimedBy: 'ada', claimedAt } : {}),
    ...(i === 590 ? { claimedBy: 'grace', claimedAt } : {}),
  }));
  const rest = await startRestServer({ board: { cards, columns: [{ id: 'backlog', name: 'Backlog', order: 0 }], conversations: [], nextShortId: 601, lastUpdated: null } });
  try {
    const newest = (await call(rest.baseUrl, 'GET', '/api/cards?limit=500&fields=claimedBy')).json.cards;
    assert.ok(!newest.some((c) => c.shortId === 5), 'the CONTROL: the old read cannot see #5');
    const r = await call(rest.baseUrl, 'GET', '/api/cards?claimed=1&limit=500&fields=claimedBy');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.cards.map((c) => [c.shortId, c.claimedBy]), [[5, 'ada'], [591, 'grace']]);
  } finally { await rest.stop(); }
});

const T0 = 1_764_550_000_000;
const iso = (ms) => new Date(ms).toISOString();
const STATUS = { seats: { ada: { streams: 1, lastClientRequestAt: iso(T0 - 45 * MIN) } } };
const base = { floor: 1, cooldownMs: 6 * 3600 * 1000, now: T0, receivers: 1, sessions: 1, state: { r: 1, s: 1, pendingFrom: null, warned: false, sigTimes: {}, hist: [1, 1, 1] } };

test('#2160 W4 (b): a seat whose claim carries a live wait is not named; the CONTROL with no wait is', () => {
  const control = stoppedSeats(STATUS, { now: T0, staleMs: 20 * MIN, claimsBySeat: { ada: [2160] } });
  assert.deepEqual(control.map((s) => s.seat), ['ada'], 'CONTROL: no wait, named as today');
  const waiting = stoppedSeats(STATUS, { now: T0, staleMs: 20 * MIN, claimsBySeat: { ada: [2160] },
    waitsByCard: { 2160: { what: 'PR #297 CI', until: iso(T0 + 10 * MIN) } } });
  assert.deepEqual(waiting, [], 'a live wait explains the silence');
});

test('#2160 W5 (b) + W6 (c): after until passes the seat is named again, and its line names the wait', () => {
  const lapsed = stoppedSeats(STATUS, { now: T0, staleMs: 20 * MIN, claimsBySeat: { ada: [2160] },
    waitsByCard: { 2160: { what: 'PR #297 CI', until: iso(T0 - 5 * MIN) } } });
  assert.deepEqual(lapsed.map((s) => s.seat), ['ada'], 'a lapsed wait no longer explains anything');
  assert.deepEqual(lapsed[0].waits, [{ card: 2160, what: 'PR #297 CI', until: iso(T0 - 5 * MIN) }]);
  const { warnBody } = decide({ ...base, stoppedSeats: lapsed });
  assert.match(warnBody, /activity unconfirmed/);
  assert.match(warnBody, /declared a wait on #2160 for "PR #297 CI" until 2025-12-01T00:41:40\.000Z, which has passed/);
  const { warnBody: plain } = decide({ ...base, stoppedSeats: stoppedSeats(STATUS, { now: T0, staleMs: 20 * MIN, claimsBySeat: { ada: [2160] } }) });
  assert.doesNotMatch(plain, /declared a wait/, 'CONTROL: no wait, no wait clause');
});

test('#2160 W7: a wait on one of two claims does not silence the seat', () => {
  const r = stoppedSeats(STATUS, { now: T0, staleMs: 20 * MIN, claimsBySeat: { ada: [2160, 731] },
    waitsByCard: { 2160: { what: 'PR #297 CI', until: iso(T0 + 10 * MIN) } } });
  assert.deepEqual(r.map((s) => s.seat), ['ada'], '#731 has no wait, so the silence is unexplained');
});
