/**
 * #2853 — THE BOARD KEEPS THE OWNER'S SWITCH AND THE OUTAGE, and hands a runner the backup's details only while it says yes.
 * The world is the live board's shape: sign-in is only observed (SCRUM_AUTH empty), so each route checks for itself who is
 * asking. `hu` and `hal` are people, `hu` owns the board; `pip` is the agent, `pop` another one. Nothing here calls a model.
 *
 * The pair (a private own model, a backup outside) is made the way it can arise today: chosen while both were private, then
 * the backup's registered address moved.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { mintToken, hashToken } from '../core/credentials.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const T = { timeout: 120000 };
const FIX = fs.mkdtempSync(path.join(os.tmpdir(), 'switch-2853-'));
after(() => fs.rmSync(FIX, { recursive: true, force: true }));
const ROSTER = path.join(FIX, 'roster.json');
const person = (name, kind) => ({ name, glyph: name[0], color: '#c4a07c', ...(kind ? { kind } : {}) });
fs.writeFileSync(ROSTER, JSON.stringify({ seats: { hu: person('Hu', 'human'), hal: person('Hal', 'human'), pip: person('Pip'), pop: person('Pop') } }));
const KEY = { hu: mintToken(), pip: mintToken(), pop: mintToken() };
const TOKENS = path.join(FIX, 'seat-tokens.json');
{ const at = (h) => new Date(Date.now() + h * 3600_000).toISOString();
  fs.writeFileSync(TOKENS, JSON.stringify({ seats: Object.fromEntries(Object.entries(KEY).map(([s, t]) => [s, { credentials: [{ tokenHash: hashToken(t), scope: 'act', issuedAt: at(-1), expiresAt: at(24), issuedBy: 'test', revokedAt: null, note: null }] }])) }), { mode: 0o600 }); }

const start = (x = {}, rest = {}) => startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), ...rest, env: { SCRUM_ROSTER_FILE: ROSTER, SCRUM_SEAT_TOKENS: TOKENS, SCRUM_AUTH: '', SCRUM_BOARD_OWNER: 'hu', ...x } });
/** One request as: nobody, a seat's key (`key`), or a signed-in browser (`cookie`). */
async function call(srv, method, route, body, { key, cookie } = {}) {
  const r = await fetch(`${srv.baseUrl}${route}`, { method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'content-type': 'application/json', origin: srv.baseUrl, ...(key ? { authorization: `Bearer ${key}` } : {}), ...(cookie ? { cookie: `mh_session=${cookie}` } : {}) } });
  return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
}
async function signIn(srv, seat) {
  const store = path.join(path.dirname(srv.boardFile), 'browser-sessions.json');
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'browser-signin-code.mjs'), '--seat', seat, '--file', store, '--roster', ROSTER], { encoding: 'utf8', env: { ...process.env, SCRUM_BROWSER_SESSIONS: '', SCRUM_DATA_DIR: '', SCRUM_ROSTER_FILE: '' } });
  assert.equal(r.status, 0, r.stderr);
  const s = await call(srv, 'POST', '/api/session', { code: r.stdout.trim() });
  assert.equal(s.status, 201, JSON.stringify(s.body));
  return s.headers.getSetCookie().find((c) => c.startsWith('mh_session=')).slice('mh_session='.length).split(';')[0];
}
const backupOf = async (srv) => (await call(srv, 'GET', '/api/agents?seatKey=pip')).body.find((a) => a.seatKey === 'pip').backupModel;
const FAR = 'https://models.example/v1';
async function world(srv) {
  const ok = async (p, want) => { const r = await p; assert.equal(r.status, want, JSON.stringify(r.body)); };
  await ok(call(srv, 'POST', '/api/models', { by: 'hu', key: 'near', model: 'near-model', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:9/v1' }), 201);
  await ok(call(srv, 'POST', '/api/models', { by: 'hu', key: 'far', model: 'far-model', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:10/v1' }), 201);
  await ok(call(srv, 'POST', '/api/agents', { by: 'hu', seatKey: 'pip', name: 'Pip', modelKey: 'near', backupModelKey: 'far', residency: 'guest', prompt: 'you are pip' }), 201);
  await ok(call(srv, 'PATCH', '/api/models/far', { by: 'hu', baseUrl: FAR }), 200);
}
const ownerSays = (srv, body, who) => call(srv, 'PUT', '/api/agents/pip/backup-owner-answer', body, who);
const outage = (srv, body, who = { key: KEY.pip }) => call(srv, 'PUT', '/api/agents/pip/model-outage', body, who);

test('W1 the details are handed over only while the owner\'s switch says yes', T, async () => {
  const srv = await start();
  try {
    await world(srv);
    let b = await backupOf(srv);
    assert.equal(b.spec, undefined, 'nobody has answered'); assert.match(b.refused, /private address/);
    assert.deepEqual([b.asks.on, b.asks.owner, b.asks.outage, b.asks.ownerSeat], [false, 'unanswered', null, 'hu']);
    const { pair } = b.asks;
    const hu = await signIn(srv, 'hu');
    assert.equal((await ownerSays(srv, { answer: 'always', pair }, { cookie: hu })).status, 200);
    b = await backupOf(srv);
    assert.equal(b.spec?.baseUrl, FAR, 'yes: the details are there'); assert.equal(b.refused, undefined); assert.equal(b.asks.on, true);
    for (let i = 0; i < 2; i += 1) {   // changed back, and back again: where it stands is what counts
      assert.equal((await ownerSays(srv, { answer: 'no', pair }, { cookie: hu })).status, 200); assert.equal((await backupOf(srv)).spec, undefined);
      assert.equal((await ownerSays(srv, { answer: 'always', pair }, { cookie: hu })).status, 200); assert.equal((await backupOf(srv)).spec?.baseUrl, FAR);
    }
    assert.equal((await call(srv, 'PATCH', '/api/models/far', { by: 'hu', baseUrl: 'https://elsewhere.example/v1' })).status, 200);
    b = await backupOf(srv);
    assert.equal(b.spec, undefined, 'the backup moved: the yes was for another pair'); assert.equal(b.asks.owner, 'unanswered');
    assert.equal((await ownerSays(srv, { answer: 'always', pair }, { cookie: hu })).body.code, 'BACKUP_PAIR_CHANGED');
  } finally { await srv.stop(); }
});

test('W2 only the signed-in owner can answer, and only the agent\'s own key can say how its model is', T, async () => {
  const srv = await start();
  try {
    await world(srv);
    const { pair } = (await backupOf(srv)).asks;
    const hu = await signIn(srv, 'hu'), hal = await signIn(srv, 'hal');
    const refused = async (r, status, code) => { const x = await r; assert.deepEqual([x.status, x.body?.code], [status, code], JSON.stringify(x.body)); };
    const always = { answer: 'always', pair };
    await refused(ownerSays(srv, always), 401, 'OWNER_NOT_SIGNED_IN');
    await refused(ownerSays(srv, { ...always, by: 'hu' }), 401, 'OWNER_NOT_SIGNED_IN');
    await refused(ownerSays(srv, always, { key: KEY.hu }), 401, 'OWNER_NOT_SIGNED_IN');   // the owner's own key is not a person at a browser
    await refused(ownerSays(srv, always, { key: KEY.pip }), 401, 'OWNER_NOT_SIGNED_IN');
    await refused(ownerSays(srv, always, { cookie: hal }), 403, 'NOT_THE_OWNER');
    await refused(outage(srv, { open: true }, {}), 401, 'AUTH_REQUIRED');
    await refused(outage(srv, { open: true, by: 'pip' }, {}), 401, 'AUTH_REQUIRED');
    await refused(outage(srv, { open: true }, { cookie: hu }), 401, 'AUTH_REQUIRED');
    await refused(outage(srv, { open: true }, { key: KEY.pop }), 403, 'SEAT_NOT_SELF');
    const b = await backupOf(srv);
    assert.deepEqual([b.asks.owner, b.asks.outage], ['unanswered', null], 'nothing was written');
    const field = await call(srv, 'PATCH', '/api/agents/pip', { by: 'hu', backupOwnerAnswer: { answer: 'always', pair, by: 'hu' } });
    assert.equal(field.status, 400, 'nor through the agent\'s ordinary settings');
    // control: the same bodies from the right ones are taken
    assert.equal((await ownerSays(srv, always, { cookie: hu })).status, 200); assert.equal((await outage(srv, { open: true })).status, 200);
    assert.equal((await backupOf(srv)).asks.on, true);
  } finally { await srv.stop(); }
});

test('W3 the owner is the one the board is told of, never guessed: unset, unknown or not a person means nobody can answer', T, async () => {
  for (const [name, why] of [['', /no owner/i], ['nobody', /not a person/i], ['pop', /not a person/i]]) {
    const srv = await start({ SCRUM_BOARD_OWNER: name });
    try {
      await world(srv);
      const b = await backupOf(srv);
      assert.equal(b.asks.ownerSeat, null); assert.match(b.asks.ownerProblem, why);
      const r = await ownerSays(srv, { answer: 'always', pair: b.asks.pair }, { cookie: await signIn(srv, 'hu') });
      assert.deepEqual([r.status, r.body.code], [409, 'NO_BOARD_OWNER'], JSON.stringify(r.body));
      assert.match(r.body.error, why);
    } finally { await srv.stop(); }
  }
});

test('W4 "until it is back" ends with its outage, is refused when late, and survives a restart while the outage is open', T, async () => {
  const first = await start();
  const { boardFile } = first;
  let srv = first;
  try {
    await world(srv);
    const { pair } = (await backupOf(srv)).asks;
    let hu = await signIn(srv, 'hu');
    const since = new Date(Date.now() - 20 * 60_000).toISOString();
    const first = await outage(srv, { open: true, since });
    assert.equal(first.status, 200, JSON.stringify(first.body)); assert.equal(first.body.outage.since, since);
    const again = await outage(srv, { open: true, since: new Date().toISOString() });
    assert.deepEqual(again.body.outage, first.body.outage, 'said twice, it is one outage with its first start');
    const until = { answer: 'until-back', pair, outage: first.body.outage.id };
    assert.equal((await ownerSays(srv, until, { cookie: hu })).status, 200);
    assert.equal((await backupOf(srv)).spec?.baseUrl, FAR);
    await srv.kill();   // the board dies in the middle of the outage
    srv = await start({}, { board: undefined, boardFile });
    let b = await backupOf(srv);
    assert.equal(b.spec?.baseUrl, FAR, 'after a restart the answer and its outage are still there'); assert.equal(b.asks.outage.id, first.body.outage.id);
    assert.deepEqual((await outage(srv, { open: false })).body, { outage: null });
    b = await backupOf(srv);
    assert.equal(b.spec, undefined, 'the model is back: nothing may leave'); assert.equal(b.asks.owner, 'unanswered');
    hu = await signIn(srv, 'hu');
    const late = await ownerSays(srv, until, { cookie: hu });
    assert.deepEqual([late.status, late.body.code], [409, 'OUTAGE_OVER'], 'the same yes, arriving late');
    const second = await outage(srv, { open: true, since });
    assert.notEqual(second.body.outage.id, first.body.outage.id);
    assert.equal((await backupOf(srv)).spec, undefined, 'the next outage asks again, even with the same start');
  } finally { await srv.stop(); if (srv !== first) await first.stop(); }
});

test('W5 the record of an answer holds no address, and nothing is kept for a pair that does not ask', T, async () => {
  const srv = await start();
  try {
    await world(srv);
    const { pair } = (await backupOf(srv)).asks;
    const hu = await signIn(srv, 'hu');
    await ownerSays(srv, { answer: 'always', pair, note: 'SECRET-WORDS' }, { cookie: hu });
    await outage(srv, { open: true, note: 'SECRET-WORDS' });
    assert.equal((await backupOf(srv)).asks.on, true, 'PRECONDITION: they were kept');
    const e = JSON.parse(fs.readFileSync(srv.boardFile, 'utf8'));
    const rec = JSON.stringify((e['@graph'] ?? e.agents ?? []).concat(e.agents ?? []).filter((x) => x?.['scrum:seatKey'] === 'pip').map((x) => Object.fromEntries(Object.entries(x).filter(([k]) => /backup.*Answer|modelOutage/.test(k)))));
    assert.match(rec, /always/, `PRECONDITION: the answers are in the file: ${rec}`);
    assert.doesNotMatch(rec, /SECRET|example|127\.0\.0\.1/);
    assert.equal((await call(srv, 'PATCH', '/api/models/far', { by: 'hu', baseUrl: 'http://127.0.0.1:10/v1' })).status, 200);
    const b = await backupOf(srv);
    assert.equal(b.asks, undefined, 'both private: nothing to ask'); assert.equal(b.spec?.baseUrl, 'http://127.0.0.1:10/v1');
    assert.equal((await ownerSays(srv, { answer: 'always', pair }, { cookie: hu })).body.code, 'BACKUP_PAIR_CHANGED');
    assert.equal((await outage(srv, { open: true })).body.outage, null, 'an outage is kept only where it is asked about');
  } finally { await srv.stop(); }
});

/** What the record of `seat` keeps of its switch and outage, as the board's file has it. */
function kept(srv, seat) {
  const e = JSON.parse(fs.readFileSync(srv.boardFile, 'utf8'));
  const a = [...(e['@graph'] ?? []), ...(e.agents ?? [])].find((x) => x?.['scrum:seatKey'] === seat && 'scrum:backupModel' in x);
  assert.ok(a, `PRECONDITION: ${seat} is in the file`);
  return ['scrum:backupOwnerAnswer', 'scrum:modelOutage'].filter((f) => a[f]);
}
test('W6 the write that changes the pair clears the answer and the outage, for every agent it touches: the same pair back asks again', T, async () => {
  const srv = await start();
  try {
    await world(srv);
    const ok = async (method, p, body) => { const r = await call(srv, method, p, { by: 'hu', ...body }); assert.ok(r.status < 300, `${p} ${JSON.stringify(r.body)}`); };
    const far = (baseUrl) => ok('PATCH', '/api/models/far', { baseUrl });
    const HERE = 'http://127.0.0.1:10/v1';
    await far(HERE);
    await ok('POST', '/api/agents', { seatKey: 'pop', name: 'Pop', modelKey: 'near', backupModelKey: 'far', residency: 'guest', prompt: 'you are pop' });
    await far(FAR);
    const hu = await signIn(srv, 'hu');
    const asksOf = async (seat) => (await call(srv, 'GET', '/api/agents')).body.find((a) => a.seatKey === seat).backupModel?.asks;
    const allOn = async () => { for (const seat of ['pip', 'pop']) {
      const { pair } = await asksOf(seat); const put = async (what, body, who) => { const r = await call(srv, 'PUT', `/api/agents/${seat}/${what}`, body, who); assert.equal(r.status, 200, JSON.stringify(r.body)); };
      await put('model-outage', { open: true }, { key: KEY[seat] }); await put('backup-owner-answer', { answer: 'always', pair }, { cookie: hu });
      assert.equal((await asksOf(seat)).on, true, 'PRECONDITION: on'); assert.equal(kept(srv, seat).length, 2);
    } };
    const asksAgain = async (seat, how) => { const a = await asksOf(seat); assert.deepEqual([a.on, a.owner, a.outage], [false, 'unanswered', null], `${seat}, ${how}`); };

    await allOn();
    await ok('PATCH', '/api/agents/pip', { chatBox: true }); await ok('PATCH', '/api/models/far', { timeoutMs: 30000 });
    assert.equal((await asksOf('pip')).on, true, 'control: a write that leaves the pair alone leaves the switch alone');

    await ok('PATCH', '/api/agents/pip', { backupModelKey: null });
    assert.deepEqual(kept(srv, 'pip'), [], 'the backup taken away: cleared in that write'); assert.equal(kept(srv, 'pop').length, 2, 'another agent keeps its own');
    await far(HERE);
    assert.deepEqual(kept(srv, 'pop'), [], 'the address moved: cleared in that write');
    await ok('PATCH', '/api/agents/pip', { backupModelKey: 'far' }); await far(FAR);
    await asksAgain('pip', 'the backup chosen again'); await asksAgain('pop', 'the address moved back');

    await allOn();   // the address of the model both agents run on
    await ok('PATCH', '/api/models/near', { baseUrl: 'http://127.0.0.1:11/v1' });
    assert.deepEqual([kept(srv, 'pip'), kept(srv, 'pop')], [[], []]);
    await ok('PATCH', '/api/models/near', { baseUrl: 'http://127.0.0.1:9/v1' });
    await asksAgain('pip', 'its own model moved and moved back'); await asksAgain('pop', 'its own model moved and moved back');
  } finally { await srv.stop(); }
});
