/**
 * #2695 — WHEN A GUEST'S MODEL PLAN RUNS OUT, IT USES ITS BACKUP BY ITSELF, AND GOES BACK WHEN THE FIRST ONE WORKS AGAIN.
 *
 *   K1  WHICH FAILURES MOVE IT (pure): a used-up plan or credit, a long stated wait, a busy refusal that names no time, a
 *       provider that is down or unreachable: yes. A wait of ten minutes or less, a bad request, a refused key, not found,
 *       gone, a call that already spent tokens: no.
 *   K2  GOING BACK (pure): the own model is tried at most once an hour, and at once when the provider's stated time passes.
 *   K3  THE RECORD: a guest's record holds a backup chosen from the registered models; not its own; null clears it.
 *       (The board has no route that takes a model out of the registry; a record that names one reads as gone, and K4
 *       shows the runner never calls a gone backup.)
 *   K4  THE WAKE: the refused try and the backup's answer are both on the record, each naming its model; the room hears
 *       once when the seat moves and once when it moves back; an hourly try that is refused says nothing; a refused key
 *       never moves it; no backup changes nothing; a backup that fails too is the ordinary failure.
 *   K5  THE REAL RUNNER: two fake providers, the first answering with a used-up plan. The message is answered by the
 *       backup, the board's call record names the backup, and the episode is in the seat's state file.
 *
 * Synthetic seats only (ada is human, pip a guest).
 * Must-fail control: on main c9295f0a this file does not load (core/backup-model.mjs does not exist there).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { backupDecision, primaryDue, BUSY_LINE_MS, PRIMARY_RETRY_MS } from '../core/backup-model.mjs';
import { ModelRefusedError } from '../core/model-adapter.mjs';
import { guestOnce } from '../core/guest-loop.mjs';
import { chatOutcomeOf } from '../core/guest-chat.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const NOW = Date.parse('2026-12-26T07:12:19Z');
const refused = (status, said) => new ModelRefusedError(status, 'x', JSON.stringify({ error: { message: said } }));
const offline = () => Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });

test('K1 WHICH FAILURES MOVE IT to the backup, and which never do', () => {
  const yes = (e, label) => assert.equal(backupDecision(e, NOW).use, true, label);
  const no = (e, label) => assert.equal(backupDecision(e, NOW).use, false, label);
  yes(refused(429, 'usage limit reached (weekly, resets in 1d 16h)'), 'a used-up plan (12-26\'s own words)');
  yes(refused(402, 'Insufficient credits'), 'a used-up credit');
  yes(refused(429, 'Rate limited. Try again in 30 minutes.'), 'a stated wait longer than ten minutes');
  no(refused(429, 'Rate limited. Try again in 2 minutes.'), 'a stated wait of ten minutes or less is a busy minute');
  no(refused(429, `Rate limited. Retry in ${BUSY_LINE_MS / 1000} seconds.`), 'exactly ten minutes is still a busy minute');
  yes(refused(429, 'Too many requests'), 'busy with no time named, after the adapter\'s own retries');
  yes(refused(503, 'overloaded'), 'a provider that is down');
  yes(offline(), 'a provider that could not be reached');
  for (const s of [400, 401, 403, 404, 410, 500]) no(refused(s, 'nope'), `a ${s} never moves the seat`);
  no(Object.assign(refused(429, 'usage limit reached'), { usage: { completionTokens: 9 } }), 'a call that already spent tokens is not redone');
  assert.match(backupDecision(refused(429, 'usage limit reached (weekly, resets in 1d 16h)'), NOW).why, /plan is used up/);
});

test('K2 GOING BACK: at most once an hour, and at once when the stated time has passed', () => {
  const ep = { since: new Date(NOW).toISOString(), lastPrimaryTryAt: new Date(NOW).toISOString(), resetAround: new Date(NOW + 3 * 3600_000).toISOString() };
  assert.equal(primaryDue(null, NOW), true, 'no episode: the own model, as always');
  assert.equal(primaryDue(ep, NOW + 60_000), false, 'a minute later: the backup');
  assert.equal(primaryDue(ep, NOW + PRIMARY_RETRY_MS - 1), false, 'not yet an hour');
  assert.equal(primaryDue(ep, NOW + PRIMARY_RETRY_MS), true, 'an hour: one try');
  assert.equal(primaryDue({ ...ep, resetAround: new Date(NOW + 20 * 60_000).toISOString() }, NOW + 20 * 60_000), true, 'the stated time passed: at once');
});

async function api(base, method, p, body) {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch { /* none */ }
  return { status: r.status, body: j, text };
}

test('K3 THE RECORD: a backup from the registered models, never the seat\'s own; null clears it', async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  try {
    const base = srv.baseUrl;
    assert.equal((await api(base, 'POST', '/api/models', { by: 'ada', key: 'own-m', model: 'own-model', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:9' })).status, 201);
    assert.equal((await api(base, 'POST', '/api/models', { by: 'ada', key: 'spare-m', model: 'spare-model', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:10' })).status, 201);
    assert.equal((await api(base, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', modelKey: 'own-m', residency: 'guest', by: 'ada' })).status, 201);
    const get = async () => (await api(base, 'GET', '/api/agents?seat=pip')).body[0];
    assert.equal((await get()).backupModel ?? null, null, 'no backup set: none');
    let r = await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', backupModelKey: 'nope' });
    assert.equal(r.status, 400, 'an unregistered model is refused'); assert.match(r.text, /not a registered model/);
    r = await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', backupModelKey: 'own-m' });
    assert.equal(r.status, 400, 'the seat\'s own model is refused'); assert.match(r.text, /own model/);
    assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', backupModelKey: 'spare-m' })).status, 200);
    const a = await get();
    assert.equal(a.backupModel.key, 'spare-m');
    assert.equal(a.backupModel.spec.model, 'spare-model', 'resolved to a spec the runner can call');
    assert.equal(a.model.model, 'own-model', 'and the own model is untouched');
    r = await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', modelKey: 'spare-m' });
    assert.equal(r.status, 400, 'nor the other way round: its backup as its own model (review)'); assert.match(r.text, /backup model/);
    assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', backupModelKey: null })).status, 200);
    assert.equal((await get()).backupModel, null, 'null clears it');
  } finally { await srv.stop(); }
});

// ── K4: the wake ───────────────────────────────────────────────────────────────────────────────────────────────────────
const OWN = { model: 'own-model', protocol: 'openai-completions', modelKey: 'own-m', sampling: { temperature: 0.2 } };
const SPARE = { model: 'spare-model', protocol: 'openai-completions', modelKey: 'spare-m' };
const AGENT = { seatKey: 'pip', name: 'pip', residency: 'guest', toolGrants: [], model: OWN, backupModel: { key: 'spare-m', spec: SPARE } };
const WAKE = { kind: 'mention', id: 'm1', author: 'ada', body: '@pip hello?', createdAt: '2026-12-26T07:12:00Z' };
function harness({ own, agent = AGENT, episode = null, at = NOW } = {}) {
  const calls = []; const rows = []; const posts = []; const eps = [];
  const out = {
    calls, rows, posts, eps, temps: [],
    run: () => guestOnce({
      agent, wake: WAKE, now: () => new Date(at).toISOString(),
      callModel: async (spec, _m, opts) => { calls.push(spec.model); out.temps.push(opts?.temperature); if (spec.model === 'own-model') { const r = own(); if (r instanceof Error) throw r; return r; } return { text: 'SPARE-ANSWER', stopReason: 'stop', usage: { promptTokens: 5, completionTokens: 3 } }; },
      post: async (p) => { posts.push(p); return { id: `p${posts.length}` }; },
      ledgerSink: async (row) => { rows.push(row); return { id: `r${rows.length}` }; }, ledgerFile: path.join(os.tmpdir(), `k4-2695-${process.pid}-${Math.random()}.jsonl`),
      backupEpisode: episode, onBackupEpisode: async (ep) => { eps.push(ep); },
      onFailureEpisode: async () => {},
    }),
  };
  return out;
}
const PLAN_GONE = () => refused(429, 'usage limit reached (weekly, resets in 1d 16h)');
const roomLines = (posts) => posts.filter((p) => /^[🔀↩]/u.test(p.body)).map((p) => p.body);

test('K4 THE WAKE: moved once, answered by the backup, back once; a refused key never moves it', async () => {
  // the plan runs out: the same wake is answered by the backup, both calls on the record, one line
  let h = harness({ own: PLAN_GONE });
  let r = await h.run();
  assert.equal(r.posted, true, 'the message is still answered');
  assert.deepEqual(h.calls, ['own-model', 'spare-model']);
  assert.deepEqual(h.temps, [0.2, 0.2], 'the seat\'s own sampling rides on the backup too (#1258)');
  assert.deepEqual(h.rows.map((x) => [x.model, x.ok]), [['own-model', false], ['spare-model', true]], 'the refused try and the answer, each naming its model');
  assert.ok(h.posts.some((p) => p.body === 'SPARE-ANSWER'));
  assert.equal(roomLines(h.posts).length, 1);
  assert.match(roomLines(h.posts)[0], /own model \(own-m\).*plan is used up.*backup \(spare-m\)/);
  const ep = h.eps.at(-1);
  assert.equal(ep.backupModel, 'spare-m');
  // a minute later: the backup straight away, no line, no try of the own model
  h = harness({ own: () => { throw new Error('must not be called'); }, episode: ep, at: NOW + 60_000 });
  await h.run();
  assert.deepEqual(h.calls, ['spare-model']); assert.equal(roomLines(h.posts).length, 0); assert.equal(h.eps.length, 0, 'nothing to record');
  // an hour later, still refused: one try, the backup answers, nothing said, the next try moves
  h = harness({ own: PLAN_GONE, episode: ep, at: NOW + PRIMARY_RETRY_MS });
  await h.run();
  assert.deepEqual(h.calls, ['own-model', 'spare-model']); assert.equal(roomLines(h.posts).length, 0, 'a refused hourly try says nothing');
  assert.equal(h.eps.at(-1).lastPrimaryTryAt, new Date(NOW + PRIMARY_RETRY_MS).toISOString());
  assert.equal(h.eps.at(-1).since, ep.since, 'the episode keeps when it began');
  // the own model works again: one line back, the episode ends
  h = harness({ own: () => ({ text: 'OWN-ANSWER', stopReason: 'stop', usage: null }), episode: ep, at: NOW + 2 * PRIMARY_RETRY_MS });
  await h.run();
  assert.deepEqual(h.calls, ['own-model']);
  assert.equal(roomLines(h.posts).length, 1); assert.match(roomLines(h.posts)[0], /back on my own model \(own-m\)/);
  assert.equal(h.eps.at(-1), null);
  // a refused key: never the backup
  h = harness({ own: () => refused(401, 'bad key') });
  r = await h.run();
  assert.deepEqual(h.calls, ['own-model']); assert.equal(r.posted, false); assert.equal(roomLines(h.posts).length, 0);
  // no backup set: today's behaviour
  h = harness({ own: PLAN_GONE, agent: { ...AGENT, backupModel: null } });
  r = await h.run();
  assert.deepEqual(h.calls, ['own-model']); assert.equal(r.posted, false);
  // a backup taken out of the registry is never called
  h = harness({ own: PLAN_GONE, agent: { ...AGENT, backupModel: { key: null, gone: true } } });
  await h.run();
  assert.deepEqual(h.calls, ['own-model']);
});

test('K4b A BACKUP THAT FAILS TOO is the ordinary failure: no "moved" line, and #2688\'s hold starts', async () => {
  const calls = []; const posts = []; let failureEp = 'unset';
  const r = await guestOnce({
    agent: AGENT, wake: WAKE, now: () => new Date(NOW).toISOString(),
    callModel: async (spec) => { calls.push(spec.model); throw PLAN_GONE(); },
    post: async (p) => { posts.push(p); return { id: 'x' }; },
    ledgerSink: async () => ({ id: 'r' }), ledgerFile: path.join(os.tmpdir(), `k4b-2695-${process.pid}.jsonl`),
    onBackupEpisode: async () => { throw new Error('no episode when the backup failed'); },
    onFailureEpisode: async (ep) => { failureEp = ep; },
  });
  assert.deepEqual(calls, ['own-model', 'spare-model']);
  assert.equal(r.posted, false);
  assert.equal(roomLines(posts).length, 0);
  assert.equal(r.held, true, 'the hold starts only now');
  assert.ok(failureEp && failureEp.holdUntil);
});

// ── K5: the real runner ────────────────────────────────────────────────────────────────────────────────────────────────
function vendor(answer) {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => { calls.push(JSON.parse(raw)); const [status, body] = answer(); res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ calls, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}
function runOnce(env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

test('K5 THE REAL RUNNER: a used-up plan, and the backup answers the same message; the call record names it', { timeout: 90000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const own = await vendor(() => [429, { error: { message: 'usage limit reached (weekly, resets in 1d 16h)' } }]);
  const spare = await vendor(() => [200, { choices: [{ message: { role: 'assistant', content: 'SPARE-REPLY' }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } }]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-2695-'));
  try {
    const base = srv.baseUrl;
    assert.equal((await api(base, 'POST', '/api/models', { by: 'ada', key: 'own-m', model: 'own-model', protocol: 'openai-completions', baseUrl: own.baseUrl })).status, 201);
    assert.equal((await api(base, 'POST', '/api/models', { by: 'ada', key: 'spare-m', model: 'spare-model', protocol: 'openai-completions', baseUrl: spare.baseUrl })).status, 201);
    assert.equal((await api(base, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', modelKey: 'own-m', residency: 'guest', by: 'ada' })).status, 201);
    assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', backupModelKey: 'spare-m' })).status, 200);
    const env = { SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
    await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@pip ARE-YOU-THERE' });
    const r = await runOnce(env); assert.equal(r.code, 0, r.err + r.out);
    assert.ok(own.calls.length >= 1, 'the own model was tried');
    assert.equal(spare.calls.length, 1, `the backup answered: ${r.out}${r.err}`);
    const posts = (await api(base, 'GET', '/api/conversations?limit=50')).body;
    assert.ok(posts.some((p) => p.author === 'pip' && p.body === 'SPARE-REPLY'), 'the message is answered');
    assert.equal(posts.filter((p) => p.author === 'pip' && /^🔀/u.test(p.body)).length, 1, 'one line in the room');
    const callRows = (await api(base, 'GET', '/api/model-calls?agent=pip')).body?.calls ?? [];
    assert.ok(callRows.some((c) => c.model === 'spare-model' && c.ok !== false), `the call record names the backup: ${JSON.stringify(callRows.map((c) => [c.model, c.ok]))}`);
    assert.ok(callRows.some((c) => c.model === 'own-model' && c.ok === false), 'and the refused try of the own model');
    const st = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
    assert.equal(st.backupEpisode?.backupModel, 'spare-m', 'the episode is in the seat\'s state file');
    assert.ok(!st.failureEpisode?.holdUntil, 'and no hold: the backup answered');
  } finally { await own.stop(); await spare.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('K6 A BACKUP THAT IS GONE (410) is said once and never tried again while the record names it (#838)', async () => {
  let ep = null; const posts = []; const calls = [];
  const once = () => guestOnce({
    agent: AGENT, wake: WAKE, now: () => new Date(NOW).toISOString(),
    callModel: async (spec) => { calls.push(spec.model); if (spec.model === 'own-model') throw PLAN_GONE(); throw new ModelRefusedError(410, 'gone', '{}', { retire: spec.model }); },
    post: async (p) => { posts.push(p); return { id: 'x' }; },
    ledgerSink: async () => ({ id: 'r' }), ledgerFile: path.join(os.tmpdir(), `k6-2695-${process.pid}-${Math.random()}.jsonl`),
    backupEpisode: ep, onBackupEpisode: async (e) => { ep = e; }, onFailureEpisode: async () => {},
  });
  await once();
  assert.deepEqual(calls, ['own-model', 'spare-model']);
  assert.equal(posts.filter((p) => /^⛔ pip: my backup model \(spare-m\) is gone/u.test(p.body)).length, 1);
  assert.deepEqual(ep, { gone: 'spare-model' });
  calls.length = 0; posts.length = 0;
  await once();
  assert.deepEqual(calls, ['own-model'], 'the gone backup is not tried again');
  assert.equal(posts.filter((p) => /is gone/.test(p.body)).length, 0, 'and not said again');
});


// ── review of 95497a7e (12-27) ──────────────────────────────────────────────────────────────────────────────────────────
test('R2 A STATED TIME IS USED ONCE: after it passes and the own model still refuses with no new time, back to once an hour', async () => {
  const ep = { since: new Date(NOW).toISOString(), ownModel: 'own-model', backupModel: 'spare-m', lastPrimaryTryAt: new Date(NOW).toISOString(), resetAround: new Date(NOW + 20 * 60_000).toISOString() };
  let h = harness({ own: () => refused(429, 'Too many requests'), episode: ep, at: NOW + 21 * 60_000 });
  await h.run();
  assert.deepEqual(h.calls, ['own-model', 'spare-model'], 'the time passed: one try');
  const next = h.eps.at(-1);
  assert.equal(next.resetAround, null, 'and the passed time is not kept');
  h = harness({ own: () => { throw new Error('must not be called'); }, episode: next, at: NOW + 22 * 60_000 });
  await h.run();
  assert.deepEqual(h.calls, ['spare-model'], 'a minute later: the backup, not the own model again');
});

test('R3 ONE STORY IN THE ROOM: the backup answering closes an open failure without "works again"', async () => {
  let failureEp = { provider: 'x', code: '429', since: new Date(NOW - 60_000).toISOString(), withheld: 0 };
  const posts = [];
  await guestOnce({
    agent: AGENT, wake: WAKE, now: () => new Date(NOW).toISOString(),
    callModel: async (spec) => { if (spec.model === 'own-model') throw PLAN_GONE(); return { text: 'SPARE-ANSWER', stopReason: 'stop', usage: null }; },
    post: async (p) => { posts.push(p); return { id: 'x' }; },
    ledgerSink: async () => ({ id: 'r' }), ledgerFile: path.join(os.tmpdir(), `r3-2695-${process.pid}.jsonl`),
    failureEpisode: failureEp, onFailureEpisode: async (e) => { failureEp = e; }, onBackupEpisode: async () => {},
  });
  assert.equal(failureEp, null, 'the failure is closed');
  assert.ok(!posts.some((p) => /work again/.test(p.body)), `no "works again": ${posts.map((p) => p.body).join(' | ')}`);
  assert.equal(posts.filter((p) => /^🔀/u.test(p.body)).length, 1);
});

test('R4 ANOTHER OWN MODEL: an episode about a different own model is dropped, silently', async () => {
  const ep = { since: new Date(NOW).toISOString(), ownModel: 'older-model', backupModel: 'spare-m', lastPrimaryTryAt: new Date(NOW).toISOString(), resetAround: null };
  const h = harness({ own: () => ({ text: 'OWN-ANSWER', stopReason: 'stop', usage: null }), episode: ep, at: NOW + 60_000 });
  await h.run();
  assert.deepEqual(h.calls, ['own-model'], 'its own (new) model, at once');
  assert.equal(roomLines(h.posts).length, 0, 'no "back on" a model it never left');
  assert.equal(h.eps.at(-1), null, 'and the episode is dropped');
});

test('R1 A PLAN THAT RUNS OUT PARTWAY THROUGH A TURN: no hold; the next run is answered by the backup (the real runner)', { timeout: 90000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [{ id: '1', shortId: 1, title: 'a card', column: 'backlog' }], nextShortId: 2 }) });
  let ownN = 0;
  const own = await vendor(() => {
    ownN += 1;
    if (ownN === 1) return [200, { choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 't1', type: 'function', function: { name: 'card_get', arguments: '{"id":"1"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 40, completion_tokens: 5 } }];
    return [429, { error: { message: 'usage limit reached (weekly, resets in 1d 16h)' } }];
  });
  const spare = await vendor(() => [200, { choices: [{ message: { role: 'assistant', content: 'SPARE-REPLY' }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } }]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-2695-r1-'));
  try {
    const base = srv.baseUrl;
    assert.equal((await api(base, 'POST', '/api/models', { by: 'ada', key: 'own-m', model: 'own-model', protocol: 'openai-completions', baseUrl: own.baseUrl })).status, 201);
    assert.equal((await api(base, 'POST', '/api/models', { by: 'ada', key: 'spare-m', model: 'spare-model', protocol: 'openai-completions', baseUrl: spare.baseUrl })).status, 201);
    assert.equal((await api(base, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', modelKey: 'own-m', residency: 'guest', toolGrants: ['card_get'], by: 'ada' })).status, 201);
    assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', backupModelKey: 'spare-m' })).status, 200);
    const env = { SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
    await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@pip LOOK-IT-UP' });
    let r = await runOnce(env); assert.equal(r.code, 0, r.err + r.out);
    assert.equal(spare.calls.length, 0, `the backup is not asked to redo a call that had spent tokens: ${r.out}${r.err}`);
    let st = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
    assert.ok(!st.failureEpisode?.holdUntil, 'no hold');
    assert.equal(st.backupEpisode?.backupModel, 'spare-m', 'the episode starts');
    r = await runOnce(env); assert.equal(r.code, 0, r.err + r.out);
    assert.equal(spare.calls.length, 1, `the next run is answered by the backup: ${r.out}${r.err}`);
    const posts = (await api(base, 'GET', '/api/conversations?limit=50')).body;
    assert.ok(posts.some((p) => p.author === 'pip' && p.body === 'SPARE-REPLY'), 'the message is answered');
    assert.equal(posts.filter((p) => p.author === 'pip' && /^🔀/u.test(p.body)).length, 1, 'one line in the room');
    // a hold open from before the backup was set is passed over too
    st = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
    fs.writeFileSync(env.SCRUM_GUEST_STATE_FILE, JSON.stringify({ ...st, failureEpisode: { provider: 'x', code: '429', since: new Date().toISOString(), withheld: 0, holdUntil: new Date(Date.now() + 30 * 60_000).toISOString() } }));
    await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@pip STILL-THERE' });
    r = await runOnce(env); assert.equal(r.code, 0, r.err + r.out);
    assert.equal(spare.calls.length, 2, `an old hold does not stop a seat with a backup: ${r.out}${r.err}`);
  } finally { await own.stop(); await spare.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});


// ── review of 987c807a (12-27) ──────────────────────────────────────────────────────────────────────────────────────────
test('R5 BOTH PLANS USED UP: the hold the backup caused is kept; the second run makes no call (the real runner)', { timeout: 90000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const gone = () => [429, { error: { message: 'usage limit reached (weekly, resets in 1d 16h)' } }];
  const own = await vendor(gone); const spare = await vendor(gone);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-2695-r5-'));
  try {
    const base = srv.baseUrl;
    assert.equal((await api(base, 'POST', '/api/models', { by: 'ada', key: 'own-m', model: 'own-model', protocol: 'openai-completions', baseUrl: own.baseUrl })).status, 201);
    assert.equal((await api(base, 'POST', '/api/models', { by: 'ada', key: 'spare-m', model: 'spare-model', protocol: 'openai-completions', baseUrl: spare.baseUrl })).status, 201);
    assert.equal((await api(base, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', modelKey: 'own-m', residency: 'guest', by: 'ada' })).status, 201);
    assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', backupModelKey: 'spare-m' })).status, 200);
    const env = { SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
    await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@pip ANYONE' });
    let r = await runOnce(env); assert.equal(r.code, 0, r.err + r.out);
    const after1 = { own: own.calls.length, spare: spare.calls.length };
    assert.ok(after1.own > 0 && after1.spare > 0, `run 1 tried both: ${JSON.stringify(after1)}`);
    const st = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
    assert.ok(st.failureEpisode?.holdUntil, 'the hold is written');
    assert.equal(st.failureEpisode?.holdOf, 'backup', 'and says it came from the backup');
    r = await runOnce(env); assert.equal(r.code, 0, r.err + r.out);
    assert.deepEqual({ own: own.calls.length, spare: spare.calls.length }, after1, `run 2 makes no call: ${r.out}${r.err}`);
    // the one-delivery rule holds for it too: an old hold with no mark counts as the own model's, and is passed over
    fs.writeFileSync(env.SCRUM_GUEST_STATE_FILE, JSON.stringify({ ...st, failureEpisode: { ...st.failureEpisode, holdOf: undefined } }));
    r = await runOnce(env); assert.equal(r.code, 0, r.err + r.out);
    assert.ok(own.calls.length + spare.calls.length > after1.own + after1.spare, 'an unmarked hold is the own model\'s: passed over');
  } finally { await own.stop(); await spare.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('R6 A CONNECTION THAT FAILS PARTWAY THROUGH A TURN is still "could not be reached": the seat moves to its backup', async () => {
  const eps = [];
  const failedLate = () => { const e = new Error('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) }); e.usage = { input: 40, output: 5 }; return e; };
  const r = await guestOnce({
    agent: AGENT, wake: WAKE, now: () => new Date(NOW).toISOString(),
    callModel: async (spec) => { if (spec.model === 'own-model') throw failedLate(); throw new Error('the backup is not asked to redo it'); },
    post: async () => ({ id: 'x' }), ledgerSink: async () => ({ id: 'r' }), ledgerFile: path.join(os.tmpdir(), `r6-2695-${process.pid}.jsonl`),
    onBackupEpisode: async (e) => { eps.push(e); }, onFailureEpisode: async () => {},
  });
  assert.equal(r.movedToBackup, true, JSON.stringify({ reason: r.reason, held: r.held }));
  assert.equal(eps.at(-1)?.backupModel, 'spare-m');
});

test('R7 IN A PRIVATE CHAT, a move to the backup uses none of the message\'s three tries (as a hold does not)', () => {
  assert.equal(chatOutcomeOf({ posted: false, reason: 'model-failed', movedToBackup: true }), null);
  assert.equal(chatOutcomeOf({ posted: false, reason: 'model-failed' }), 'failed', 'control: an ordinary failure is a try');
});


test('R5b THE HOURLY TRY UNDER THE BACKUP\'S HOLD takes one delivery, as #2688 does; under the own model\'s hold the backup takes the backlog', { timeout: 120000 }, async () => {
  const gone = () => [429, { error: { message: 'usage limit reached (weekly, resets in 1d 16h)' } }];
  for (const holdOf of ['backup', undefined]) {
    const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
    const own = await vendor(gone); const spare = await vendor(gone);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-2695-r5b-'));
    try {
      const base = srv.baseUrl;
      assert.equal((await api(base, 'POST', '/api/models', { by: 'ada', key: 'own-m', model: 'own-model', protocol: 'openai-completions', baseUrl: own.baseUrl })).status, 201);
      assert.equal((await api(base, 'POST', '/api/models', { by: 'ada', key: 'spare-m', model: 'spare-model', protocol: 'openai-completions', baseUrl: spare.baseUrl })).status, 201);
      assert.equal((await api(base, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', modelKey: 'own-m', residency: 'guest', deliveryMode: 'channel', by: 'ada' })).status, 201);
      assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', backupModelKey: 'spare-m' })).status, 200);
      for (const body of ['ONE', 'TWO', 'THREE']) {
        const m = (await api(base, 'POST', '/api/conversations', { author: 'ada', body })).body;
        await api(base, 'POST', '/api/deliveries', { to: 'pip', conversation: m.id, source: 'fanout', by: 'board' });
      }
      const past = new Date(Date.now() - 60_000).toISOString();
      const env = { SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
      fs.writeFileSync(env.SCRUM_GUEST_STATE_FILE, JSON.stringify({ failureEpisode: { provider: 'x', code: '429', since: past, withheld: 0, holdUntil: past, ...(holdOf ? { holdOf } : {}) } }));
      const r = await runOnce(env); assert.equal(r.code, 0, r.err + r.out);
      const one = /a hold stands — this try takes 1 of 3 open deliveries/.test(r.out + r.err);
      assert.equal(one, holdOf === 'backup', `holdOf=${holdOf}: ${r.out}${r.err}`);
    } finally { await own.stop(); await spare.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
  }
});
