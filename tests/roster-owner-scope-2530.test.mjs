/**
 * #2530 slice C — replacing the roster is an owner's switch. The roster decides who counts as human (browser sign-in,
 * questions for a person, /goal), so with keys required an ordinary key may read it but not replace it.
 *
 *   C1  the rule: a roster write needs `admin`, a read needs `read` (unchanged), and the other owner switches keep theirs
 *   C2  a real server with keys required: an `act` key's save is refused 403 SCOPE_INSUFFICIENT and the roster is
 *       unchanged; CONTROL: the `admin` key's save of the same body is applied and reads back
 *   (a signed-in browser carries `act` — core/browser-sessions.mjs — so with keys required the Settings people editor
 *   gets the same 403 the roles and config editors already get; nothing here changes that)
 *   C4  with keys only observed (the default) nothing is refused, and the would-refuse record names the roster save
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { needFor, authDecision, hashToken } from '../core/credentials.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

test('#2530 C1 — a roster save needs the owner scope; reading it does not; the other owner switches are unchanged', () => {
  assert.equal(needFor('POST', '/api/roster'), 'admin');
  assert.equal(needFor('GET', '/api/roster'), 'read');
  for (const p of ['/api/roles', '/api/agents', '/api/config', '/api/credentials']) assert.equal(needFor('POST', p), 'admin', p);
  assert.equal(needFor('POST', '/api/rosterish'), 'act', 'the rule names the route, not a prefix of it');
  assert.equal(needFor('POST', '/api/cards'), 'act', 'CONTROL: an ordinary write stays act');
  const act = { seat: 'ada', scope: 'act' };
  assert.equal(authDecision({ binding: act, mode: 'required', need: needFor('POST', '/api/roster') }).code, 'SCOPE_INSUFFICIENT');
  assert.equal(authDecision({ binding: { seat: 'ada', scope: 'admin' }, mode: 'required', need: needFor('POST', '/api/roster') }).ok, true);
});

const SEATS = { ada: { name: 'Ada', color: '#7cc4a0' }, bo: { name: 'Bo', color: '#c47c7c' } };
const ROSTER_FILES = new Map();
function tokens(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'roster2530-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const at = (h) => new Date(Date.now() + h * 3600_000).toISOString();
  const row = (tok, scope) => ({ tokenHash: hashToken(tok), scope, issuedAt: at(-1), expiresAt: at(24), issuedBy: 'test', revokedAt: null, note: null });
  ROSTER_FILES.set(t, path.join(d, 'roster.json'));   // never the checkout's own roster.json
  const f = path.join(d, 'seat-tokens.json');
  fs.writeFileSync(f, JSON.stringify({ seats: { ada: { credentials: [row('tok-owner-2530', 'admin')] }, bo: { credentials: [row('tok-act-2530', 'act')] } } }));
  return f;
}
const post = (base, tok, body) => fetch(`${base}/api/roster`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: `Bearer ${tok}` } : {}) }, body: JSON.stringify(body) })
  .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const seatsOf = async (base, tok) => Object.keys((await (await fetch(`${base}/api/roster`, { headers: { Authorization: `Bearer ${tok}` } })).json()).seats || {});

test('#2530 C2 — keys required: an ordinary key cannot replace the roster; the owner key can (CONTROL)', async (t) => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_AUTH: 'required', SCRUM_SEAT_TOKENS: tokens(t), SCRUM_ROSTER_FILE: ROSTER_FILES.get(t) } });
  t.after(() => srv.stop());
  const before = await seatsOf(srv.baseUrl, 'tok-act-2530');
  const takeover = { seats: { bo: { name: 'Bo', color: '#c47c7c' } }, by: 'bo' };
  const r = await post(srv.baseUrl, 'tok-act-2530', takeover);
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.equal(r.body.code, 'SCOPE_INSUFFICIENT');
  assert.deepEqual(await seatsOf(srv.baseUrl, 'tok-act-2530'), before, 'the roster is unchanged');
  const ok = await post(srv.baseUrl, 'tok-owner-2530', { seats: SEATS, by: 'ada' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const after = await seatsOf(srv.baseUrl, 'tok-act-2530');
  for (const k of Object.keys(SEATS)) assert.ok(after.includes(k), `the owner's save is applied: ${k}`);
  assert.equal((await post(srv.baseUrl, null, takeover)).status, 401, 'no key at all is still 401');
});

test('#2530 C4 — keys observed (the default): nothing is refused, and the would-refuse record names the roster save', async (t) => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_SEAT_TOKENS: tokens(t), SCRUM_ROSTER_FILE: ROSTER_FILES.get(t) } });
  t.after(() => srv.stop());
  const r = await post(srv.baseUrl, 'tok-act-2530', { seats: SEATS, by: 'bo' });
  assert.equal(r.status, 200, 'observe refuses nothing');
  const wr = await (await fetch(`${srv.baseUrl}/api/auth/would-refuse`)).json();
  assert.equal(wr.mode, 'observe');
  const row = wr.rows.find((x) => x.method === 'POST' && x.route === '/api/roster');
  assert.ok(row, `the record names the roster save: ${JSON.stringify(wr.rows)}`);
  assert.equal(row.code, 'SCOPE_INSUFFICIENT');
});
