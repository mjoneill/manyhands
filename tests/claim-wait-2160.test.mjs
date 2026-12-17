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
import './helpers/isolate-maintenance.mjs';   // #2176: never the live declaration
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

test('#2168 W2b: a card PATCH cannot set or change a wait (why RC0b lists both fields as SERVER_ASSIGNED)', async () => {
  await withServer(async ({ baseUrl }) => {
    const id = await newCard(baseUrl, 'w2b');
    await call(baseUrl, 'POST', `/api/cards/${id}/claim`, { by: 'ada' });
    const read = async () => (await call(baseUrl, 'GET', `/api/cards?claimed=1&fields=claimedBy,waitingOn,waitingUntil`)).json.cards.find((c) => c.shortId === id);
    await call(baseUrl, 'PATCH', `/api/cards/${id}`, { by: 'ada', waitingOn: 'set by PATCH', waitingUntil: inMin(30) });
    let card = await read();
    assert.equal(card.waitingOn ?? null, null, 'a PATCH did not create a wait');
    assert.equal(card.waitingUntil ?? null, null);
    const until = inMin(45);
    assert.equal((await call(baseUrl, 'POST', `/api/cards/${id}/claim/wait`, { by: 'ada', what: 'CI', until })).status, 200);
    await call(baseUrl, 'PATCH', `/api/cards/${id}`, { by: 'ada', waitingOn: 'rewritten by PATCH', waitingUntil: inMin(100) });
    card = await read();
    assert.equal(card.waitingOn, 'CI', 'and a PATCH did not rewrite one');
    assert.equal(card.waitingUntil, until);
    // RC0b's SERVER_ASSIGNED entry also drops these fields from its stored-versus-declared check (review), so the
    // graph mapping of a wait written through its REAL route is pinned here instead.
    const g = await call(baseUrl, 'POST', '/api/graph', { query: `SELECT ?on ?until WHERE { ?c schema:identifier "${id}" ; scrum:waitingOn ?on ; scrum:waitingUntil ?until }` });
    assert.equal(g.status, 200, JSON.stringify(g.json));
    assert.deepEqual(g.json.rows.map((r) => [r.on, String(r.until)]), [['CI', until]], 'the graph carries the wait the route wrote, and only that one');
    assert.equal((await call(baseUrl, 'DELETE', `/api/cards/${id}/claim`, { by: 'ada' })).status, 200);
    const gone = await call(baseUrl, 'POST', '/api/graph', { query: `ASK { ?c schema:identifier "${id}" ; scrum:waitingOn ?on }` });
    assert.equal(gone.status, 200, JSON.stringify(gone.json));
    assert.equal(gone.json.result ?? gone.json.boolean ?? gone.json.ask, false, 'and a release takes it out of the graph');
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

// ---- Through the real watch script, against a stub board (the #717 harness shape) ----
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after } from 'node:test';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'fanout-watch.mjs');
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const tmpDirs = [];
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

/** `claimed` is every claimed card, newest first; the stub pages it by `before` exactly as /api/cards does. `lie` drops a page. */
async function stubBoard({ claimed, lie = false }) {
  const requestAt = ago(52 * MIN);
  const s = { posts: [], cardReads: [], sockets: new Set() };
  s.server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (u.pathname === '/channel/status') return json(200, { receivers: 3, sessions: 3, seats: { alpha: { streams: 1, lastClientRequestAt: requestAt }, beta: { streams: 1, lastClientRequestAt: ago(MIN) }, gamma: { streams: 1, lastClientRequestAt: ago(MIN) } } });
    if (u.pathname === '/api/cards') {
      s.cardReads.push(u.search);
      if (u.searchParams.get('claimed') !== '1') return json(400, { error: 'the watch must ask for claimed=1' });
      const limit = Number(u.searchParams.get('limit'));
      const before = u.searchParams.get('before');
      const pool = [...claimed].sort((a, b) => a.shortId - b.shortId).filter((c) => before == null || c.shortId < Number(before));
      const page = lie && before != null ? [] : pool.slice(Math.max(0, pool.length - limit));
      return json(200, { cards: page, cardsTotal: claimed.length });
    }
    if (u.pathname === '/api/changes') return json(200, { changes: [] });
    if (u.pathname === '/api/conversations' && req.method === 'POST') { req.resume(); return json(201, { id: 'p' }); }
    json(404, {});
  });
  s.server.on('connection', (k) => { s.sockets.add(k); k.on('close', () => s.sockets.delete(k)); });
  await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
  s.base = `http://127.0.0.1:${s.server.address().port}`;
  s.stop = () => new Promise((r) => { for (const k of s.sockets) k.destroy(); s.server.close(() => r()); });
  return s;
}
function tick(stub) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw2160-')); tmpDirs.push(dir);
  return new Promise((resolve) => {
    const env = { ...process.env, SCRUM_STATUS_URL: `${stub.base}/channel/status`, SCRUM_POST_URL: `${stub.base}/api/conversations`, SCRUM_FANOUT_STATE: path.join(dir, 'watch.state'), SCRUM_FANOUT_FLOOR: '3', SCRUM_FANOUT_DRYRUN: '1' };
    delete env.SCRUM_STOPPED_AFTER_MS; delete env.SCRUM_STOPPED_REFIRE_MS;
    const child = spawn(process.execPath, [SCRIPT], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    const t = setTimeout(() => child.kill('SIGKILL'), 40000);
    child.on('close', () => { clearTimeout(t); resolve(out); });
  });
}
const alphaNamed = (out) => /activity unconfirmed — please report/.test(out) && /\balpha\b/.test(out);
const filler = (n, from) => Array.from({ length: n }, (_, i) => ({ shortId: from + i, claimedBy: 'beta' }));

test('#2160 W8: through the watch, a live wait on alpha\'s only claim silences it; the CONTROL with no wait names it', async () => {
  const waited = await stubBoard({ claimed: [{ shortId: 2160, claimedBy: 'alpha', waitingOn: 'PR #297 CI', waitingUntil: new Date(Date.now() + 30 * MIN).toISOString() }] });
  const plain = await stubBoard({ claimed: [{ shortId: 2160, claimedBy: 'alpha' }] });
  try {
    assert.equal(alphaNamed(await tick(waited)), false, 'a live wait explains the silence');
    assert.ok(alphaNamed(await tick(plain)), 'CONTROL: no wait, alpha is named');
  } finally { await waited.stop(); await plain.stop(); }
});

test('#2160 W9 (review on PR #297): every PAGE of claims is read; an unwaited claim on page 2 still names alpha', async () => {
  // 600 claimed cards: alpha's waited #2160 is on the newest page, alpha's unwaited #5 is on the second.
  const claimed = [{ shortId: 5, claimedBy: 'alpha' }, ...filler(598, 1000),
    { shortId: 2160, claimedBy: 'alpha', waitingOn: 'PR #297 CI', waitingUntil: new Date(Date.now() + 30 * MIN).toISOString() }];
  const stub = await stubBoard({ claimed });
  try {
    const out = await tick(stub);
    assert.ok(stub.cardReads.length >= 2, `the watch read a second page (${stub.cardReads.join(' | ')})`);
    assert.ok(alphaNamed(out), `#5 has no wait, so alpha's silence is unexplained:\n${out}`);
  } finally { await stub.stop(); }
});

test('#2160 W10: a claims read that cannot account for every claim is UNREADABLE, and names nobody as stopped', async () => {
  const claimed = [{ shortId: 5, claimedBy: 'alpha' }, ...filler(599, 1000)];
  const stub = await stubBoard({ claimed, lie: true });
  try {
    const out = await tick(stub);
    assert.match(out, /claims unreadable \(read 500 of 600 claimed cards\)/);
    assert.equal(alphaNamed(out), false, 'a partial read is not evidence');
  } finally { await stub.stop(); }
});
