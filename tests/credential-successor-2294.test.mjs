/**
 * #2294 — the credential-expiry standing check judged each credential ALONE, so a key renewed correctly (a live
 * successor for the same seat and scope) read as an unannounced lapse: three mornings running (12-06..12-08) the digest's
 * one red item was the superseded extractor key, and on 12-08 it sent a wrong premise to the owner. After the lapse the
 * same key stays `expired` for 7 days.
 *
 * DECIDED (PO, 22007cbb): a live successor — same seat, same scope, unrevoked, outlasting the old key — makes an
 * `expiring` key not a failure. An `expired` key with a live successor is cleared ONLY if the seat has written since the
 * lapse: the store keeps no last-use field, so "a successor exists" cannot tell MINTED from INSTALLED, and a write since
 * the lapse is the evidence the board does hold. No write since → still a row, saying the successor may not be installed.
 *
 * ROWS
 *   U1  expiring + live successor (same seat + scope): no row
 *   U2  expiring + a successor on ANOTHER scope: still `expiring` (exact scope only)
 *   U3  expiring + a REVOKED successor: still `expiring`
 *   U4  expiring + a "successor" that lapses no later than the old key: still `expiring`
 *   U5  expired + live successor + a post by the seat AFTER the lapse: no row
 *   U6  expired + live successor + posts only BEFORE the lapse (and one by another seat after): a row that names the
 *       successor and says it may not be installed
 *   U7  expired + a revoked successor: plain `expired`, as before
 *   U8  expired + a "successor" that has ITSELF lapsed: plain `expired` (a dead key renews nothing)
 *   L1  lapsedCredentialSeats: [{seat, since}] for exactly the expired keys that have a live successor, `since` = lapse in UTC
 *   E1  SERVED, unit off: /api/checks credential-expiry reads the seat's posts — a renewed seat that has posted since its
 *       old key lapsed is not a row; one that has not is; an expiring key with a successor is not
 *   E2  SERVED, graph conversations unit ON with a real executor (production's post path): the seat's post lives ONLY in
 *       the graph and still clears its lapsed key. Skipped without a python with pyoxigraph — a skip is not a pass.
 *
 * NOT COVERED, by name: production's exact pass (SCRUM_GRAPH_CHECKS_SOURCE=executor, log-born). The posts there come from
 * the same graph read as E2; checked LIVE after deploy instead (#2294 done-when 3: the old extractor key, lapsed 13:40Z).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hashToken, mintToken, loadCredentials, credentialExpiryRows, lapsedCredentialSeats } from '../core/credentials.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const H = 3600_000;
const NOW = '2026-12-08T12:00:00.000Z';
const at = (h) => new Date(Date.parse(NOW) + h * H).toISOString();
const inH = (h) => new Date(Date.now() + h * H).toISOString();
const cred = (over = {}) => ({ tokenHash: hashToken(mintToken()), scope: 'act', issuedAt: at(-24 * 30), expiresAt: at(24 * 30), issuedBy: 'test', revokedAt: null, note: null, ...over });
// the SERVED rows (E1, E2) run against a real-clock server: every date in them is relative to the real clock, never to NOW (#1696)
const credLive = (over = {}) => ({ tokenHash: hashToken(mintToken()), scope: 'act', issuedAt: inH(-24 * 30), expiresAt: inH(24 * 30), issuedBy: 'test', revokedAt: null, note: null, ...over });

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const tokens = (seats) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cred2294-'));
  dirs.push(dir);
  const p = path.join(dir, 'seat-tokens.json');
  fs.writeFileSync(p, JSON.stringify({ seats }, null, 2));
  return p;
};
const rowsFor = (seats, conversations = []) => credentialExpiryRows({ credentials: loadCredentials(tokens(seats)), now: NOW, conversations });
const states = (rows) => rows.map((r) => [r.seat, r.state]).sort();

test('#2294 U1 an expiring key with a live successor on the same seat and scope is not a row', () => {
  const rows = rowsFor({ ex: { credentials: [cred({ expiresAt: at(10) }), cred({ issuedAt: at(-60), expiresAt: at(24 * 27) })] } });
  assert.deepEqual(rows, []);
});

test('#2294 U2 a successor on another scope does not count: the key is still expiring', () => {
  const rows = rowsFor({ ex: { credentials: [cred({ expiresAt: at(10) }), cred({ scope: 'admin', expiresAt: at(24 * 27) })] } });
  assert.deepEqual(states(rows), [['ex', 'expiring']]);
});

test('#2294 U3 a revoked successor does not count: the key is still expiring', () => {
  const rows = rowsFor({ ex: { credentials: [cred({ expiresAt: at(10) }), cred({ expiresAt: at(24 * 27), revokedAt: at(-1) })] } });
  assert.deepEqual(states(rows), [['ex', 'expiring']]);
});

test('#2294 U4 a "successor" that lapses no later than the old key does not count', () => {
  const rows = rowsFor({ ex: { credentials: [cred({ expiresAt: at(10) }), cred({ expiresAt: at(10) })] } });
  assert.deepEqual(states(rows), [['ex', 'expiring'], ['ex', 'expiring']], 'two keys lapsing at the same instant: neither outlasts the other');
});

test('#2294 U5 an expired key with a live successor is cleared by a post from the seat after the lapse', () => {
  const rows = rowsFor({ ex: { credentials: [cred({ expiresAt: at(-30) }), cred({ issuedAt: at(-80), expiresAt: at(24 * 27) })] } },
    [{ author: 'ex', createdAt: at(-29) }]);
  assert.deepEqual(rows, []);
});

test('#2294 U6 an expired key with a live successor and NO write since the lapse stays a row, naming the successor', () => {
  const rows = rowsFor({ ex: { credentials: [cred({ expiresAt: at(-30) }), cred({ issuedAt: at(-80), expiresAt: at(24 * 27) })] } },
    [{ author: 'ex', createdAt: at(-31) }, { author: 'someone-else', createdAt: at(-1) }]);
  assert.equal(rows.length, 1);
  const r = rows[0];
  assert.equal(r.seat, 'ex');
  assert.equal(r.state, 'expired-successor-unconfirmed');
  assert.equal(r.successorExpiresAt, at(24 * 27));
  assert.equal(r.lapsedHours, 30);
  assert.match(r.why, /no write by ex since the lapse; the successor may not be installed/);
  assert.equal(JSON.stringify(rows).includes('tokenHash'), false, 'a row never carries a hash');
});

test('#2294 U7 an expired key whose only successor is revoked is plain expired, as before', () => {
  const rows = rowsFor({ ex: { credentials: [cred({ expiresAt: at(-30) }), cred({ expiresAt: at(24 * 27), revokedAt: at(-50) })] } },
    [{ author: 'ex', createdAt: at(-1) }]);
  assert.deepEqual(states(rows), [['ex', 'expired']]);
});

test('#2294 U8 a successor that has itself lapsed renews nothing: plain expired', () => {
  const rows = rowsFor({ ex: { credentials: [cred({ expiresAt: at(-30) }), cred({ expiresAt: at(-5) })] } },
    [{ author: 'ex', createdAt: at(-1) }]);
  assert.deepEqual(states(rows), [['ex', 'expired'], ['ex', 'expired']]);
});

test('#2294 L1 lapsedCredentialSeats names exactly the lapsed keys with a live successor, with the lapse as `since`', () => {
  const credentials = loadCredentials(tokens({
    renewed: { credentials: [cred({ expiresAt: at(-30) }), cred({ expiresAt: at(24 * 27) })] },
    alone: { credentials: [cred({ expiresAt: at(-30) })] },
    soon: { credentials: [cred({ expiresAt: at(10) }), cred({ expiresAt: at(24 * 27) })] },
    old: { credentials: [cred({ expiresAt: at(-24 * 9) }), cred({ expiresAt: at(24 * 27) })] },
  }));
  assert.deepEqual(lapsedCredentialSeats(credentials, NOW), [{ seat: 'renewed', since: at(-30) }]);
});

test('#2294 E1 SERVED: /api/checks reads the seat\'s posts — renewed and posting is not a row; renewed and silent is', async () => {
  const file = tokens({
    posting: { credentials: [credLive({ expiresAt: inH(-2) }), credLive({ expiresAt: inH(24 * 27) })] },
    silent: { credentials: [credLive({ expiresAt: inH(-2) }), credLive({ expiresAt: inH(24 * 27) })] },
    soon: { credentials: [credLive({ expiresAt: inH(10) }), credLive({ expiresAt: inH(24 * 27) })] },
  });
  const srv = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_SEAT_TOKENS: file } });
  try {
    const post = await fetch(`${srv.baseUrl}/api/conversations`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ author: 'posting', body: 'still here on the new key' }) });
    assert.equal(post.status, 201);
    const checks = await (await fetch(`${srv.baseUrl}/api/checks`)).json();
    const row = checks.standing.find((s) => s.id === 'credential-expiry');
    assert.ok(row, 'the standing row exists');
    assert.equal(row.error, undefined, JSON.stringify(row));
    assert.deepEqual(states(row.rows), [['silent', 'expired-successor-unconfirmed']], JSON.stringify(row.rows));
  } finally { await srv.stop(); }
});

test('#2294 E2 SERVED, unit ON: a post that lives only in the graph clears the renewed seat\'s lapsed key', { skip: HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)' }, async () => {
  const file = tokens({
    posting: { credentials: [credLive({ expiresAt: inH(-2) }), credLive({ expiresAt: inH(24 * 27) })] },
    silent: { credentials: [credLive({ expiresAt: inH(-2) }), credLive({ expiresAt: inH(24 * 27) })] },
  });
  const DSID = 'c2294-test';
  const store = tmpStore('c2294-store-');
  const exec = await startExecutor({ store, datasetId: DSID, create: true });
  let srv = null;
  try {
    srv = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_SEAT_TOKENS: file, SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1' } });
    const post = await fetch(`${srv.baseUrl}/api/conversations`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ author: 'posting', body: 'still here on the new key' }) });
    assert.equal(post.status, 201, await post.text());
    const checks = await (await fetch(`${srv.baseUrl}/api/checks?fresh=1`)).json();
    const row = checks.standing.find((s) => s.id === 'credential-expiry');
    assert.ok(row, 'the standing row exists');
    assert.equal(row.error, undefined, JSON.stringify(row));
    assert.equal(row.disabled, undefined, JSON.stringify(row));
    assert.deepEqual(states(row.rows), [['silent', 'expired-successor-unconfirmed']], JSON.stringify(row.rows));
  } finally {
    if (srv) await srv.stop();
    await killExecutor(exec);
    fs.rmSync(store, { recursive: true, force: true });
  }
});
