/**
 * #2853 — THE REAL RUNNER SENDS NOTHING OUTSIDE WITHOUT THE OWNER'S YES. A real board (real graph, real keys, a signed-in owner),
 * the real scripts/guest-once.mjs, an own model on this machine that can be taken down, and a backup "outside": a dotted
 * public-looking name over https that only the runner resolves to this machine, so a call that should not be made WOULD arrive.
 * Every "nothing was sent" row starts from X1's world, in which the message does go to the backup.
 *
 *   X1 yes: the backup answers, and the message is really with it
 *   X2 the owner says no; has not answered; the backup moved: nothing is sent, and the message waits
 *   X3 a switch turned off after the run began, before the call; between two steps of one turn; between two tries of one call
 *   X4 a board that can't be read at that moment: nothing is sent
 *   X5 "until it is back": sent during the outage; the own model answers one message; down again: nothing is sent
 *   X6 the board never heard that the outage ended: nothing is sent until it has
 *   X7 a private chat line: the outage is recorded, the line waits, and the room hears nothing
 *   X8 while the backup answers, the own model is tried again after five minutes, not an hour
 *   X9 "always" needs no outage on record    X13 one answered step of a turn does not end the outage
 *   X11 a 502 or a 504 is an outage too; a busy minute is not    X12 a caller without the door is refused
 *   X14 a reply that is empty, cut or runaway ends the outage too: the model is there
 *   X10 a summary of earlier conversation goes to the backup only while the owner says yes
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { mintToken, hashToken } from '../core/credentials.mjs';
import { placeOf } from '../core/backup-model.mjs';
import { guestOnce } from '../core/guest-loop.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const T = { skip: SKIP, timeout: 300_000 };
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STAND_IN = 'far-stand-in.example';
const ISO = (h) => new Date(Date.now() + h * 3600_000).toISOString();

const SHARED = fs.mkdtempSync(path.join(os.tmpdir(), 'switch-run-2853-'));
after(() => fs.rmSync(SHARED, { recursive: true, force: true }));
const CERT = path.join(SHARED, 'cert.pem'), CERT_KEY = path.join(SHARED, 'key.pem');
execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', `/CN=${STAND_IN}`,
  '-addext', `subjectAltName=DNS:${STAND_IN}`, '-keyout', CERT_KEY, '-out', CERT], { stdio: 'ignore' });

function listen(handler, tls = null) {
  const srv = tls ? https.createServer(tls, handler) : http.createServer(handler);
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, stop: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }) })));
}
const readAll = (req) => new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c))); });
const said = (content, extra = {}) => [200, { choices: [{ message: { role: 'assistant', content, ...extra }, finish_reason: extra.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 5 } }];
const DOWN = [503, { error: { message: 'model is loading' } }];

/** One world: the board, both models, and the owner's "always" unless told otherwise. */
async function world(body, { owner = 'always', more = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(SHARED, 'w-')); const store = tmpStore('switch-run-2853-store-');
  const file = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text, { mode: 0o600 }); return f; };
  const tok = { ada: mintToken(), pip: mintToken() };
  const roster = file('roster.json', JSON.stringify({ seats: { hu: { name: 'Hu', glyph: 'h', color: '#7cc4a0', kind: 'human' }, ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, pip: { name: 'Pip', glyph: 'p', color: '#c4a07c' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
  const tokens = file('seat-tokens.json', JSON.stringify({ seats: Object.fromEntries(Object.entries(tok).map(([s, t]) => [s, { credentials: [{ tokenHash: hashToken(t), scope: s === 'ada' ? 'admin' : 'act', issuedAt: ISO(-1), expiresAt: ISO(24), issuedBy: 'test', revokedAt: null, note: null }] }])) }));
  const ctl = { own: () => DOWN, far: () => said('REPLY: from far'), agentsRead: 'pass', outageSaid: 'pass' };
  const hits = { own: [], far: [], outage: [] };
  const dsid = `switch-run-2853-${process.pid}-${Date.now()}-${Math.round(performance.now())}`;
  let exec, rest, own, far, px;
  const model = (name) => async (req, res) => {
    const text = (await readAll(req)).toString(); hits[name].push(text);
    const [st, out] = await ctl[name](hits[name].length); res.statusCode = st; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(out));
  };
  try {
    exec = await startExecutor({ store, datasetId: dsid, create: true });
    const data = fs.mkdtempSync(path.join(dir, 'data-')); const sessions = path.join(data, 'browser-sessions.json');
    rest = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_ROSTER_FILE: roster, SCRUM_SEAT_TOKENS: tokens, SCRUM_AUTH: '', SCRUM_DATA_DIR: data, SCRUM_BROWSER_SESSIONS: sessions, SCRUM_BOARD_OWNER: 'hu',
      SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1', SCRUM_GRAPH_UNIT_LOGBORN: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1' } });
    own = await listen(model('own')); far = await listen(model('far'), { cert: fs.readFileSync(CERT), key: fs.readFileSync(CERT_KEY) });
    // the runner's board: what it reads of its own record, and what it says of its outage, can each fail
    px = await listen(async (req, res) => {
      const sent = await readAll(req);
      if (req.url.startsWith('/api/agents?') && ctl.agentsRead !== 'pass' && ctl.agentsRead() === 'fail') { res.writeHead(503, { 'content-type': 'application/json' }); return res.end('{"error":"busy"}'); }
      if (req.url.endsWith('/model-outage')) { hits.outage.push(JSON.parse(sent.toString()).open); if (ctl.outageSaid === 'fail') { res.writeHead(503, { 'content-type': 'application/json' }); return res.end('{"error":"busy"}'); } }
      const h = Object.fromEntries(['content-type', 'authorization', 'user-agent'].filter((k) => req.headers[k]).map((k) => [k, req.headers[k]]));
      try {
        const r = await fetch(new URL(req.url, rest.baseUrl), { method: req.method, headers: h, body: sent.length ? sent : undefined });
        const out = Buffer.from(await r.arrayBuffer()); const total = r.headers.get('x-total-count');
        res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json', ...(total ? { 'x-total-count': total } : {}) }); res.end(out);
      } catch { res.destroy(); }
    });
    const call = async (method, p, payload, headers) => {
      const r = await fetch(`${rest.baseUrl}${p}`, { method, headers: { 'content-type': 'application/json', origin: rest.baseUrl, ...headers }, body: payload === undefined ? undefined : JSON.stringify(payload) });
      const text = await r.text(); return { status: r.status, text, body: text ? JSON.parse(text) : null, headers: r.headers };
    };
    const api = async (method, p, payload, seat = 'ada') => { const r = await call(method, p, payload, { authorization: `Bearer ${tok[seat]}` }); assert.ok(r.status < 300, `${method} ${p}: ${r.status} ${r.text}`); return r.body; };
    const minted = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'browser-signin-code.mjs'), '--seat', 'hu', '--file', sessions, '--roster', roster], { encoding: 'utf8', env: { ...process.env, SCRUM_BROWSER_SESSIONS: '', SCRUM_DATA_DIR: '', SCRUM_ROSTER_FILE: '' } });
    const signed = await call('POST', '/api/session', { code: minted.stdout.trim() }, {});
    const cookie = signed.headers.getSetCookie().find((c) => c.startsWith('mh_session=')).split(';')[0];
    const FAR = `https://${STAND_IN}:${far.port}/v1`;
    assert.equal(placeOf({ protocol: 'openai-completions', baseUrl: FAR }), 'outside', 'PRECONDITION: the stand-in counts as outside');
    await api('POST', '/api/models', { by: 'ada', key: 'near', model: 'near-model', protocol: 'openai-completions', baseUrl: `http://127.0.0.1:${own.port}/v1` });
    await api('POST', '/api/models', { by: 'ada', key: 'far', model: 'far-model', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:9/v1' });
    await api('POST', '/api/agents', { by: 'ada', seatKey: 'pip', name: 'Pip', prompt: 'You are pip.', modelKey: 'near', backupModelKey: 'far', residency: 'guest', ...more });
    await api('PATCH', '/api/agents/pip', { by: 'ada', chatBox: true });
    await api('PATCH', '/api/models/far', { by: 'ada', baseUrl: FAR });
    const asks = async () => (await api('GET', '/api/agents?seat=pip'))[0].backupModel.asks;
    const { pair } = await asks();
    const ownerSays = async (answer, outage) => call('PUT', '/api/agents/pip/backup-owner-answer', { answer, pair, outage }, { cookie });
    if (owner) assert.equal((await ownerSays(owner)).status, 200);
    const stateFile = path.join(dir, 'pip.state.json');
    const list = file('model-addresses.json', JSON.stringify({ addresses: [{ url: `http://127.0.0.1:${own.port}` }, { url: `https://${STAND_IN}:${far.port}` }] }));
    const env = { ...process.env, SCRUM_BOARD_URL: `http://127.0.0.1:${px.port}`, SCRUM_GUEST_STATE_FILE: stateFile, SCRUM_SEAT_TOKEN_FILE: file('pip.token', tok.pip), SCRUM_MODEL_ADDRESSES_FILE: list, STAND_IN_HOSTS: STAND_IN, NODE_EXTRA_CA_CERTS: CERT };
    const run = async (x = {}) => {
      const p = spawn(process.execPath, ['--import', path.join(ROOT, 'tests/helpers/dns-stand-in.mjs'), path.join(ROOT, 'scripts/guest-once.mjs'), '--seat', 'pip'], { env: { ...env, ...x }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { out += c; });
      const code = await new Promise((r) => p.on('close', r)); assert.equal(code, 0, out); return out;
    };
    const posts = async () => { const j = await api('GET', '/api/conversations?limit=100'); return (Array.isArray(j) ? j : j.conversations).filter((c) => c.author === 'pip').map((c) => c.body); };
    const state = (change) => { const s = JSON.parse(fs.readFileSync(stateFile, 'utf8')); if (!change) return s; fs.writeFileSync(stateFile, JSON.stringify(change(s))); return null; };
    /** The own model's hold, and the hourly or five-minute wait, are over: as if `min` minutes had passed. */
    const later = (min) => state((s) => {
      const back = (t) => (typeof t === 'string' && Number.isFinite(Date.parse(t)) ? new Date(Date.parse(t) - min * 60_000).toISOString() : t);
      const shift = (o) => (o ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, back(v)])) : o);
      return { ...s, ...(s.failureEpisode ? { failureEpisode: shift(s.failureEpisode) } : {}), ...(s.backupEpisode ? { backupEpisode: shift(s.backupEpisode) } : {}) };
    });
    const ask = (text, seat = 'ada') => api('POST', '/api/conversations', { author: seat, body: `@pip ${text}` }, seat);
    return await body({ ctl, hits, api, call, asks, ownerSays, run, posts, state, later, ask });
  } finally {
    for (const s of [px, own, far]) if (s) await s.stop();
    if (rest) await rest.stop(); if (exec) killExecutor(exec);
    fs.rmSync(store, { recursive: true, force: true });
  }
}
/** guestOnce as another program might call it: the board said yes when the record was read, and nothing asks again. */
async function guestOnceWithoutDoor() {
  const own = { model: 'near-model', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:9/v1' }, spec = { model: 'far-model', protocol: 'openai-completions', baseUrl: 'https://models.example/v1' };
  const called = [];
  const go = (backup, asks) => guestOnce({ agent: { seatKey: 'pip', name: 'Pip', residency: 'guest', contextPolicy: 'artifact-only', model: own, backupModel: { key: 'b', spec: backup, ...(asks ? { asks } : {}) } },
    wake: { kind: 'mention', id: 'w1', author: 'ada', body: '@pip hello', createdAt: ISO(0) }, post: async () => ({ id: 'p1' }), ledgerSink: async () => {},
    callModel: async (m) => { called.push(m.model); if (m.model === own.model) throw Object.assign(new Error('down'), { code: 'REFUSED', status: 503 }); return { text: 'REPLY: hi', stopReason: 'stop', usage: null }; } });
  await go(spec, { on: true, pair: 'x' });
  assert.deepEqual(called, ['near-model']);
  called.length = 0; await go({ ...spec, baseUrl: 'http://127.0.0.1:10/v1' });
  assert.deepEqual(called, ['near-model', 'far-model'], 'control: a backup that stays here needs no door');
}
const farWith = (hits, word) => hits.far.filter((t) => t.includes(word)).length;
const answered = (list) => list.filter((b) => /from (far|near)/.test(b));

test('X1 yes: the backup answers, and the message is really with it', T, () => world(async (w) => {
  await w.ask('MARIGOLD please');
  const out = await w.run();
  assert.equal(farWith(w.hits, 'MARIGOLD'), 1, out);
  assert.deepEqual(answered(await w.posts()), ['from far'], out);
  const o = (await w.asks()).outage; assert.ok(o?.id, 'and the board knows its own model stopped answering');
}));

test('X11 every failure a backup answers is an outage here too; a busy minute is not', T, async () => {
  for (const status of [502, 504]) await world(async (w) => {
    w.ctl.own = () => [status, { error: { message: 'bad gateway' } }];
    await w.ask('MARIGOLD please'); const out = await w.run();
    assert.equal(farWith(w.hits, 'MARIGOLD'), 1, `${status}: ${out}`);
    assert.ok((await w.asks()).outage?.id, `${status}: the board knows of the outage`);
  });
  // a busy model is not down, so there is no outage and nothing to ask about; the second in a row is the backup's (#2844) only under "always"
  for (const [owner, sent] of [[null, 0], ['always', 1]]) await world(async (w) => {
    w.ctl.own = () => [429, { error: { message: 'busy, try again in 20 seconds' } }];
    await w.ask('MARIGOLD please'); await w.run(); const out = await w.run();
    assert.equal(w.hits.far.length, sent, `${owner}: ${out}`); assert.equal((await w.asks()).outage, null, 'busy is not down');
  }, { owner });
});

test('X12 a caller with no door of its own is refused', () => guestOnceWithoutDoor());

test('X2 without the yes: nothing is sent, and the message waits', T, async () => {
  const cases = [['the owner said no', { owner: 'no' }], ['the owner has not answered', { owner: null }],
    ['the backup moved', {}, async (w) => w.api('PATCH', '/api/models/far', { by: 'ada', model: 'far-model-2' })]];
  for (const [name, how, then] of cases) await world(async (w) => {
    if (then) await then(w);
    await w.ask('MARIGOLD please');
    const out = await w.run();
    assert.equal(w.hits.far.length, 0, `${name}: ${out}`); assert.ok(w.hits.own.length, 'its own model was asked');
    const said2 = await w.posts(); assert.ok(said2.length === 1 && /^⏸/.test(said2[0]), `${name}: only the line that it waits: ${JSON.stringify(said2)}`);
    w.ctl.own = () => said('REPLY: from near'); w.later(6); await w.run();
    assert.deepEqual(answered(await w.posts()), ['from near'], `${name}: the message was still there`);
    assert.equal(w.hits.far.length, 0, name);
  }, how);
});

test('X3 a switch turned off in the middle stops the very next send', T, async () => {
  await world(async (w) => {   // after the run read its record, before the backup is called
    await w.ask('MARIGOLD please');
    w.ctl.own = async () => { await w.ownerSays('no'); return DOWN; };
    const out = await w.run();
    assert.equal(w.hits.far.length, 0, out); assert.deepEqual(answered(await w.posts()), []);
    w.ctl.own = () => said('REPLY: from near'); w.later(6); await w.run();
    assert.deepEqual(answered(await w.posts()), ['from near'], 'the message waited');
  });
  await world(async (w) => {   // between two steps of one turn
    await w.ask('MARIGOLD please');
    w.ctl.far = async () => { await w.ownerSays('no'); return said('', { tool_calls: [{ id: 't1', type: 'function', function: { name: 'card_get', arguments: '{"id":1}' } }] }); };
    const out = await w.run();
    assert.equal(w.hits.far.length, 1, `one step went out, the next did not: ${out}`); assert.deepEqual(answered(await w.posts()), []);
    w.ctl.own = () => said('REPLY: from near'); w.later(6); await w.run();
    assert.deepEqual(answered(await w.posts()), ['from near'], 'the message waited');
  }, { more: { toolGrants: ['card_get'] } });
  await world(async (w) => {   // between two tries of one call
    await w.ask('MARIGOLD please');
    w.ctl.far = async () => { await w.ownerSays('no'); return DOWN; };
    const out = await w.run();
    assert.equal(w.hits.far.length, 1, `it was not sent a second time: ${out}`);
    // the same once the outage is long enough for a hold: what holds the message is its own model being down, not the
    // backup, so once the backup is allowed again the very next run sends it
    w.later(6); assert.equal((await w.ownerSays('always')).status, 200); await w.run();
    assert.equal(w.hits.far.length, 2); assert.ok(Date.parse(w.state().failureEpisode.holdUntil) > Date.now(), 'PRECONDITION: a hold is on');
    assert.equal((await w.ownerSays('always')).status, 200); w.ctl.far = () => said('REPLY: from far');
    const next = await w.run(); assert.deepEqual(answered(await w.posts()), ['from far'], next);
  });
});

test('X4 the board can\'t be read at that moment: nothing is sent', T, () => world(async (w) => {
  await w.ask('MARIGOLD please');
  w.ctl.own = () => { w.ctl.agentsRead = () => 'fail'; return DOWN; };
  const out = await w.run();
  assert.equal(w.hits.far.length, 0, out); assert.deepEqual(answered(await w.posts()), []);
  w.ctl.agentsRead = 'pass'; w.ctl.own = () => DOWN; w.later(6);
  await w.run();
  assert.equal(farWith(w.hits, 'MARIGOLD'), 1, 'control: readable again, and it goes');
}));

test('X5 "until it is back": its own model answers once, and nothing is sent in the next outage', T, () => world(async (w) => {
  await w.ask('MARIGOLD please'); await w.run();
  assert.equal(w.hits.far.length, 0, 'the owner has not answered');
  const o = (await w.asks()).outage; assert.ok(o?.id);
  assert.equal((await w.ownerSays('until-back', o.id)).status, 200);
  await w.run();   // the hold is the own model's: with the backup allowed it is passed over at once
  assert.equal(farWith(w.hits, 'MARIGOLD'), 1, 'sent in the outage it was allowed in');
  w.ctl.own = () => said('REPLY: from near'); w.later(6);
  await w.ask('TEASEL please'); await w.run();
  assert.equal(farWith(w.hits, 'TEASEL'), 0); assert.equal((await w.asks()).outage, null, 'its own model answered: the outage is over');
  const late = await w.ownerSays('until-back', o.id); assert.equal(late.body.code, 'OUTAGE_OVER', 'the same yes, late');
  w.ctl.own = () => DOWN; w.later(6);
  await w.ask('FENNEL please'); const out = await w.run();
  assert.equal(farWith(w.hits, 'FENNEL'), 0, out);
  const next = (await w.asks()).outage; assert.ok(next?.id && next.id !== o.id, 'a new outage, which asks again');
}, { owner: null }));

test('X13 one step of a turn is not an answer: "until it is back" still stands when the next step fails', T, () => world(async (w) => {
  await w.ask('MARIGOLD please'); await w.run();
  const o = (await w.asks()).outage; assert.equal((await w.ownerSays('until-back', o.id)).status, 200);
  const before = w.hits.own.length; w.later(6);
  w.ctl.own = (n) => (n === before + 1 ? said('', { tool_calls: [{ id: 't1', type: 'function', function: { name: 'card_get', arguments: '{"id":1}' } }] }) : DOWN);
  let out = await w.run(); assert.ok(w.hits.own.length >= before + 2, `PRECONDITION: one step answered, the next did not: ${out}`);
  if (!farWith(w.hits, 'MARIGOLD')) out += await w.run();   // a turn already under way is finished by the backup on the next run
  assert.equal((await w.asks()).outage?.id, o.id, 'the same outage'); assert.ok(farWith(w.hits, 'MARIGOLD') >= 1, out);
}, { owner: null, more: { toolGrants: ['card_get'] } }));

test('X14 a reply to a message ends the outage even when it is empty, cut or runaway: an old "until it is back" is over', T, () => world(async (w) => {
  const as = (text, finish, tokens) => { const [s, b] = said(text); return [s, { ...b, choices: [{ ...b.choices[0], finish_reason: finish }], usage: { ...b.usage, completion_tokens: tokens } }]; };
  let last = null;
  for (const [name, reply] of [['empty', as('', 'stop', 5)], ['cut', as('REPLY: from ne', 'length', 5)], ['runaway', as('REPLY: on and on', 'stop', 900_000)]]) {
    w.ctl.own = () => DOWN; if (last) w.later(6); await w.ask(`MARIGOLD ${name}`); let out = await w.run();
    const o = (await w.asks()).outage; assert.ok(o?.id && o.id !== last, `${name}: a new outage: ${out}`); last = o.id;
    assert.equal(w.hits.far.length, 0, `${name}: the yes for an earlier outage sends nothing: ${out}`);
    assert.equal((await w.ownerSays('until-back', o.id)).status, 200); assert.equal((await w.asks()).on, true, 'PRECONDITION: the yes stands');
    let before = w.hits.own.length; w.ctl.own = () => [400, { error: { message: 'no' } }]; w.later(6); out = await w.run();
    assert.ok(w.hits.own.length > before, `PRECONDITION: its own model was asked: ${out}`);
    assert.equal((await w.asks()).outage?.id, o.id, `a failure that produced nothing ends nothing: ${out}`);
    before = w.hits.own.length; w.ctl.own = () => reply; w.later(6); await w.ask(`TEASEL ${name}`); out = await w.run();
    assert.ok(w.hits.own.length > before, `PRECONDITION: its own model was asked: ${out}`);
    const now = await w.asks(); assert.equal(now.outage, null, `${name}: its own model is there again: ${out}`); assert.equal(now.on, false, `${name}: and the yes is over`);
  }
  assert.equal(w.hits.far.length, 0);
}, { owner: null }));

test('X6 the board never heard that the outage ended: nothing is sent until it has', T, () => world(async (w) => {
  await w.ask('MARIGOLD please'); await w.run();
  const o = (await w.asks()).outage;
  assert.equal((await w.ownerSays('until-back', o.id)).status, 200);
  w.ctl.own = () => said('REPLY: from near'); w.ctl.outageSaid = 'fail'; w.later(6);
  await w.run();
  assert.deepEqual(answered(await w.posts()), ['from near'], 'the answer is not held up');
  assert.equal((await w.asks()).on, true, 'PRECONDITION: by the board\'s record the old yes still stands');
  w.ctl.own = () => DOWN;
  await w.ask('TEASEL please'); const out = await w.run();
  assert.equal(w.hits.far.length, 0, out);
  w.ctl.outageSaid = 'pass'; w.later(6); await w.run();
  assert.equal(w.hits.far.length, 0, 'told now: the old yes is over');
  assert.notEqual((await w.asks()).outage.id, o.id);
}, { owner: null }));

test('X7 a private chat line: the outage is recorded, the line waits, and the room hears nothing', T, () => world(async (w) => {
  await w.api('POST', '/api/seats/pip/chat', { by: 'ada', body: 'MARIGOLD, just us' });
  const before = (await w.posts()).length;
  const out = await w.run();
  assert.equal(w.hits.far.length, 0, out); assert.ok(w.hits.own.length);
  assert.ok((await w.asks()).outage?.id, 'the board knows');
  assert.equal((await w.posts()).length, before, 'the room was told nothing');
  assert.equal((await w.ownerSays('always')).status, 200); await w.run(); const second = await w.run();   // after a private try that used none, the room goes first for one run (#2660)
  assert.equal(farWith(w.hits, 'MARIGOLD'), 1, `allowed: the line was still waiting, and is answered: ${second}`);
}, { owner: null }));

test('X8 while the backup answers, the own model is tried again after five minutes, not an hour', T, () => world(async (w) => {
  await w.ask('MARIGOLD please'); await w.run();
  const tried = w.hits.own.length; assert.ok(tried);
  await w.ask('TEASEL please'); await w.run();
  assert.equal(w.hits.own.length, tried, 'a moment later it is not'); assert.equal(farWith(w.hits, 'TEASEL'), 1);
  w.ctl.own = () => said('REPLY: from near'); w.later(6);
  await w.ask('FENNEL please'); await w.run();
  assert.equal(w.hits.own.length, tried + 1); assert.equal(farWith(w.hits, 'FENNEL'), 0);
}));

test('X9 "always" is enough, and no outage on record is needed', T, () => world(async (w) => {
  await w.ask('MARIGOLD please');
  const out = await w.run({ SCRUM_SEAT_TOKEN_FILE: '' });   // without its own key it can't tell the board of the outage
  assert.equal((await w.asks()).outage, null, 'PRECONDITION: no outage on record');
  assert.equal(farWith(w.hits, 'MARIGOLD'), 1, out);
}));

test('X10 a summary goes to the backup only while the owner says yes', T, async () => {
  const SUMMARY = /You are writing one short entry/;
  // long answers from its own model fill the page until a summary is due; the own model is down only for the summary
  const untilDue = async (w, meanwhile = async () => {}, answer = DOWN) => {
    await w.api('PATCH', '/api/agents/pip', { by: 'ada', chatBudgetTokens: 4000, entriesSince: '2026-01-01T00:00:00.000Z' });
    const due = () => w.hits.own.some((t) => SUMMARY.test(t));
    w.ctl.own = async (n) => { if (!SUMMARY.test(w.hits.own[n - 1])) return said(`REPLY: from near ${'y'.repeat(2400)}`); await meanwhile(); return answer; };
    w.ctl.far = () => said('- ada asked and was answered (turn 1)');
    let out = '';
    for (let i = 1; i <= 14 && !due(); i += 1) { await w.ask(`question ${i}`); out = await w.run(); }
    assert.ok(due(), `PRECONDITION: a summary was due: ${out}`);
    return out;
  };
  const more = { contextPolicy: 'artifact-only' };
  await world(async (w) => { const out = await untilDue(w); assert.equal(w.hits.far.filter((t) => SUMMARY.test(t)).length, 1, `yes: the backup wrote it: ${out}`); }, { more });
  await world(async (w) => { const out = await untilDue(w); assert.equal(w.hits.far.length, 0, out); }, { more, owner: 'no' });
  await world(async (w) => {   // turned off while the own model was being asked for it
    const out = await untilDue(w, () => w.ownerSays('no')); assert.equal(w.hits.far.length, 0, out);
  }, { more });
  // its own model answers, and only has no room for a summary: no outage, so nobody is asked, and "always" is what counts
  const NO_ROOM = [400, { error: { message: "This model's maximum context length is 8192 tokens" } }];
  await world(async (w) => {
    const out = await untilDue(w, undefined, NO_ROOM); assert.equal((await w.asks()).outage, null);
    assert.equal(w.hits.far.filter((t) => SUMMARY.test(t)).length, 1, `always: the backup wrote it: ${out}`);
  }, { more });
  await world(async (w) => { const out = await untilDue(w, undefined, NO_ROOM); assert.equal(w.hits.far.length, 0, out); assert.equal((await w.asks()).outage, null); }, { more, owner: null });
});
