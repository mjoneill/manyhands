/**
 * #310 step 1, measured: in `observe`, the board records every request that `required` WOULD refuse, so the list of
 * callers enforcement breaks is read off the running server, not reconstructed from code (#310's 12-04 list had to be,
 * because observe kept no such record).
 *
 * A row is { code, method, route, who, client, count, firstAt, lastAt }:
 *   route  the path with id-like segments collapsed to :id (a card number, a uuid), so one caller is one row; a named
 *          segment such as a role slug stays as it is
 *   who    the seat when a credential bound one, else `anonymous`, `unknown-credential`, `expired-credential`, `revoked-credential`
 *   client the User-Agent's first product token (`node`, `curl`, `Mozilla`), never the full string
 * Never a token, a hash or a body.
 *
 * ROWS (a real REST server in observe, a seat-tokens file with one `act` seat)
 *   W1  an anonymous write is SERVED (observe still never refuses) and recorded as AUTH_REQUIRED
 *   W2  the same write with the seat's key is not recorded (CONTROL)
 *   W3  an admin route under an `act` key is recorded SCOPE_INSUFFICIENT with the seat's name
 *   W4  two card ids collapse to one row, count 2
 *   W5  /api/health is never recorded; an unknown bearer is recorded as unknown-credential and its value appears nowhere
 *   W6  /api/health reports only the total; the rows are at /api/auth/would-refuse
 *   W7  under `required` nothing is recorded: a real refusal is not a would-refuse
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { mintToken, hashToken } from '../core/credentials.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'would-refuse-310-'));
const TOKENS = path.join(TMP, 'seat-tokens.json');
const KEY = mintToken();
const STRANGER = mintToken();   // well-formed, in no file
{
  const at = (h) => new Date(Date.now() + h * 3600_000).toISOString();
  fs.writeFileSync(TOKENS, JSON.stringify({ seats: { ada: { credentials: [{ tokenHash: hashToken(KEY), scope: 'act', issuedAt: at(-1), expiresAt: at(24), issuedBy: 'test', revokedAt: null, note: null }] } } }));
}
let rest;
before(async () => {
  rest = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_SEAT_TOKENS: TOKENS, SCRUM_AUTH: '' } });
});
after(async () => {
  if (rest) await rest.stop();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const call = async (method, route, { key, body, ua = 'node-test-310' } = {}) => {
  const headers = { 'user-agent': ua, ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) };
  const r = await fetch(`${rest.baseUrl}${route}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, text, json };
};
const report = async () => { const r = await call('GET', '/api/auth/would-refuse', { key: KEY }); assert.equal(r.status, 200, r.text); return r.json; };
const row = (rep, pred) => rep.rows.find(pred) ?? null;

test('#310 W1 an anonymous write is served in observe and recorded as AUTH_REQUIRED', async () => {
  const r = await call('POST', '/api/conversations', { body: { author: 'ada', body: 'would-refuse W1' }, ua: 'curl/8.7.1' });
  assert.equal(r.status, 201, `observe still serves it: ${r.text}`);
  const x = row(await report(), (w) => w.method === 'POST' && w.route === '/api/conversations' && w.who === 'anonymous');
  assert.ok(x, 'recorded');
  assert.equal(x.code, 'AUTH_REQUIRED');
  assert.equal(x.client, 'curl', 'the first product token, not the version or the full string');
  assert.ok(x.count >= 1 && x.firstAt && x.lastAt);
});

test('#310 W2 the same write with the seat\'s key is not recorded (CONTROL)', async () => {
  const before = await report();
  const r = await call('POST', '/api/conversations', { key: KEY, body: { author: 'ada', body: 'would-refuse W2' } });
  assert.equal(r.status, 201, r.text);
  const after = await report();
  assert.equal(row(after, (w) => w.who === 'ada' && w.route === '/api/conversations'), null, 'a keyed act write would pass: no row');
  assert.equal(after.total, before.total, 'nothing new (the report itself is a keyed read, which passes)');
});

test('#310 W3 an admin route under an act key is recorded SCOPE_INSUFFICIENT with the seat', async () => {
  await call('PATCH', '/api/roles/would-refuse-310-no-such-role', { key: KEY, body: { title: 'x' } });
  const x = row(await report(), (w) => w.route === '/api/roles/would-refuse-310-no-such-role' && w.who === 'ada');
  assert.ok(x, 'recorded');
  assert.equal(x.code, 'SCOPE_INSUFFICIENT');
  assert.equal(x.method, 'PATCH');
});

test('#310 W4 id-like segments collapse: two card ids are one row, count 2', async () => {
  const before = row(await report(), (w) => w.method === 'GET' && w.route === '/api/cards/:id' && w.who === 'anonymous')?.count ?? 0;
  await call('GET', '/api/cards/101');
  await call('GET', '/api/cards/0f8b2c1e-1d3c-4c8e-9a51-6b2e3f4a5d6c');
  const x = row(await report(), (w) => w.method === 'GET' && w.route === '/api/cards/:id' && w.who === 'anonymous');
  assert.ok(x, 'one row for both');
  assert.equal(x.count, before + 2);
});

test('#310 W5 /api/health is never recorded; an unknown key is recorded by kind and its value appears nowhere', async () => {
  const before = await report();
  await call('GET', '/api/health');
  assert.equal((await report()).total, before.total, 'the liveness door needs nothing, so it is never a would-refuse');
  await call('GET', '/api/board/status', { key: STRANGER });
  const rep = await report();
  const x = row(rep, (w) => w.route === '/api/board/status' && w.who === 'unknown-credential');
  assert.ok(x, 'recorded as unknown-credential');
  assert.equal(x.code, 'TOKEN_UNKNOWN');
  const raw = JSON.stringify(rep);
  assert.ok(!raw.includes(STRANGER) && !raw.includes(hashToken(STRANGER)) && !raw.includes(KEY) && !raw.includes(hashToken(KEY)), 'no token and no hash in the report');
});

test('#310 W6 health carries only the total; the rows live behind /api/auth/would-refuse', async () => {
  const h = await call('GET', '/api/health');
  assert.equal(h.status, 200);
  assert.equal(typeof h.json.auth.wouldRefuse, 'number', 'a count');
  assert.equal(h.json.auth.wouldRefuse, (await report()).total);
  assert.ok(!JSON.stringify(h.json).includes('would-refuse-310-no-such-role'), 'no rows in health');
});

test('#310 W7 under `required` a real refusal is NOT also recorded as a would-refuse (the list stays observe-only)', async () => {
  const strict = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_SEAT_TOKENS: TOKENS, SCRUM_AUTH: 'required' } });
  try {
    const refusedR = await fetch(`${strict.baseUrl}/api/board/status`);
    assert.equal(refusedR.status, 401, 'anti-vacuity: the request really is refused');
    const rep = await fetch(`${strict.baseUrl}/api/auth/would-refuse`, { headers: { authorization: `Bearer ${KEY}` } });
    assert.equal(rep.status, 200);
    const j = await rep.json();
    assert.equal(j.mode, 'required');
    assert.equal(j.total, 0, 'a refusal that happened is not a refusal that would happen');
  } finally { await strict.stop(); }
});
