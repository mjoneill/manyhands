/**
 * #2475 — a guest wake that cannot record its outcome, and a wake that ends without one. A REAL board (the REST harness),
 * the real runner (scripts/guest-once.mjs), a fake model, and a proxy in front of the board that refuses chosen writes.
 *
 * K1  (done-when 1, answered half) the seat answers, the outcome write is refused: the outcome is in the state file, the
 *     delivery is still in a turn. The next wake writes it (same requestId), and the seat is NOT woken again for it.
 * K2  while the board keeps refusing, the stale sweep leaves an answered delivery alone: it is not handed out again.
 * K3  (done-when 2, unanswered half) a wake ended without an outcome (its in-flight mark is left): the next wake hands the
 *     delivery out again at once, not after the stale window.
 * K4  the second time: not handed out again. One line in the room names the seat and the post, and a later wake leaves it.
 * K5  CONTROL: a wake whose writes all land leaves nothing kept and no in-flight mark.
 * K7  (review of 014e9924) a post that waited out a hold (`model-held`) and then had ONE wake end on it is handed out
 *     again, not given up: a claim is not a death.
 * K8  the same after a plain failure (a model timeout) and one death.
 * K9  one wake that gave up two posts says so in ONE line naming both.
 * K6  a REAL wake killed mid-turn (the model never answers): it leaves its in-flight mark, and the next wake hands the
 *     delivery out again and answers it.
 * U1  the rules alone: what stays kept (no answer, 429, 5xx) and what leaves (2xx, other 4xx, older than a day); and
 *     isOpenDelivery treats `not-recovered` as final and `runner-ended` as a retry.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { afterWrite, keepOutcomes, KEPT_OUTCOME_MAX_AGE_MS } from '../core/delivery-outcome-keep.mjs';
import { isOpenDelivery } from '../core/delivery.mjs';

const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kept-2475-'));
async function api(base, method, p, body) {
  const r = await fetch(`${base}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  let parsed = null; try { parsed = await r.json(); } catch { /* none */ }
  return { status: r.status, body: parsed };
}
function fakeOllama(reply) {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      calls.push(raw);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ model: 'fake', message: { role: 'assistant', content: reply }, done: true, done_reason: 'stop', prompt_eval_count: 40, eval_count: 9 }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ calls, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}
const TERMINAL = new Set(['published', 'declined', 'failed']);
// In front of the board: while `refuse` names states, a delivery-events write carrying one of them is answered 503 (the
// board busy or restarting) and never reaches the board. Every terminal write's requestId is recorded either way.
function outcomeProxy(target) {
  const ctl = { refuse: new Set(), seen: [] };
  const srv = http.createServer((req, res) => {
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks);
      if (req.method === 'POST' && /^\/api\/deliveries(\/[^/]+)?\/events$/.test(new URL(req.url, 'http://x').pathname)) {
        let body = null; try { body = JSON.parse(raw.toString('utf8')); } catch { /* pass */ }
        const list = Array.isArray(body) ? body : body ? [body] : [];
        for (const e of list) if (TERMINAL.has(e.state)) ctl.seen.push({ id: e.id ?? null, state: e.state, reason: e.reason ?? null, requestId: e.requestId, refused: ctl.refuse.has(e.state) });
        if (list.some((e) => ctl.refuse.has(e.state))) { res.statusCode = 503; res.setHeader('content-type', 'application/json'); res.end('{"error":"timeout: no answer within 3000 ms"}'); return; }
      }
      const r = await fetch(`${target}${req.url}`, { method: req.method, headers: { 'content-type': req.headers['content-type'] ?? 'application/json' }, body: ['GET', 'HEAD'].includes(req.method) ? undefined : raw });
      res.statusCode = r.status; res.setHeader('content-type', r.headers.get('content-type') ?? 'application/json');
      const xt = r.headers.get('x-total-count'); if (xt) res.setHeader('x-total-count', xt);
      res.end(Buffer.from(await r.arrayBuffer()));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ ctl, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}
function runOnce(env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'gizmo'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

async function setup() {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const ollama = await fakeOllama('REPLY: heard.');
  const proxy = await outcomeProxy(srv.baseUrl);
  const dir = tmpdir(); const stateFile = path.join(dir, 'gizmo.state.json');
  assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', {
    seatKey: 'gizmo', prompt: 'Be brief.', model: { model: 'fake', protocol: 'ollama-native', baseUrl: ollama.baseUrl },
    residency: 'resident', contextPolicy: 'artifact-only', by: 'ada', deliveryMode: 'channel',
  })).status, 201);
  const mk = async (body) => {
    const m = (await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body })).body;
    return { ...(await api(srv.baseUrl, 'POST', '/api/deliveries', { to: 'gizmo', conversation: m.id, source: 'fanout', by: 'board' })).body, postId: m.id };
  };
  const ev = (id, body) => api(srv.baseUrl, 'POST', `/api/deliveries/${encodeURIComponent(id)}/events`, { source: 'guest-runner', by: 'gizmo', ...body });
  const record = async (id) => (await api(srv.baseUrl, 'GET', '/api/deliveries?to=gizmo&all=1')).body.deliveries.find((d) => d.id === id);
  const states = async (id) => (await record(id)).events.map((e) => e.state);
  const readState = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {}; } };
  // the sweep may run every tick and the stale window is one second, so K2 would see a sweep if one could happen
  const env = { SCRUM_BOARD_URL: proxy.baseUrl, SCRUM_GUEST_STATE_FILE: stateFile, SCRUM_DELIVERY_STALE_MS: '1000', SCRUM_DELIVERY_SWEEP_MS: '1' };
  const roomPosts = async () => ((await api(srv.baseUrl, 'GET', '/api/conversations?limit=200')).body?.conversations ?? (await api(srv.baseUrl, 'GET', '/api/conversations?limit=200')).body ?? []);
  return { srv, ollama, proxy, stateFile, mk, ev, record, states, readState, env, roomPosts,
    stop: async () => { await proxy.stop(); await ollama.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
const tick = () => new Promise((r) => setTimeout(r, 1200));

test('#2475 K1 the outcome write is refused: it is kept, the next wake writes it with the same requestId, and the seat is not woken again', async () => {
  const s = await setup();
  try {
    const d = await s.mk('a question for gizmo');
    s.proxy.ctl.refuse = new Set(TERMINAL);
    const r1 = await runOnce(s.env);
    assert.equal(r1.code, 0, r1.err + r1.out);
    assert.equal(s.ollama.calls.length, 1, 'the seat answered once');
    assert.deepEqual(await s.states(d.id), ['offered', 'claimed', 'turn-started'], 'the board does not have the outcome yet');
    const kept = s.readState().keptOutcomes ?? [];
    assert.equal(kept.length, 1, `the outcome is kept in the state file: ${JSON.stringify(s.readState())}`);
    assert.equal(kept[0].entry.id, d.id); assert.equal(kept[0].entry.state, 'published');
    s.proxy.ctl.refuse = new Set();
    await tick();
    const r2 = await runOnce(s.env);
    assert.equal(r2.code, 0, r2.err + r2.out);
    assert.deepEqual(await s.states(d.id), ['offered', 'claimed', 'turn-started', 'published'], `written by the next wake — ${r2.err}`);
    assert.equal(s.ollama.calls.length, 1, 'the seat was woken again for a post it had answered');
    assert.equal(s.readState().keptOutcomes, undefined, 'nothing left kept');
    const sends = s.proxy.ctl.seen.filter((x) => x.id === d.id && x.state === 'published');
    assert.equal(sends.length, 2, 'one refused send, one that landed');
    assert.equal(sends[0].requestId, sends[1].requestId, 'the resend reuses the requestId');
  } finally { await s.stop(); }
});

test('#2475 K2 while the board keeps refusing, the stale sweep leaves the answered delivery alone', async () => {
  const s = await setup();
  try {
    const d = await s.mk('answered, but the board is busy');
    s.proxy.ctl.refuse = new Set(['published']);   // the sweep's `failed` would get through, if the sweep sent one
    await runOnce(s.env);
    await tick();
    const r2 = await runOnce(s.env);
    assert.equal(r2.code, 0, r2.err + r2.out);
    assert.deepEqual(await s.states(d.id), ['offered', 'claimed', 'turn-started'], `not swept, not handed out again — ${r2.out}`);
    assert.equal(s.ollama.calls.length, 1, 'woken again for an answered post');
    assert.equal((s.readState().keptOutcomes ?? []).length, 1, 'still kept');
    s.proxy.ctl.refuse = new Set();
    await runOnce(s.env);
    assert.equal((await s.states(d.id)).at(-1), 'published', 'and written once the board takes it');
  } finally { await s.stop(); }
});

test('#2475 K3 a wake that ended without an outcome: the next wake hands the delivery out again at once', async () => {
  const s = await setup();
  try {
    const d = await s.mk('the wake holding this one ended');
    await s.ev(d.id, { state: 'runner-claimed' }); await s.ev(d.id, { state: 'turn-started' });
    fs.writeFileSync(s.stateFile, JSON.stringify({ inFlight: { ids: [d.id], at: new Date().toISOString() }, staleSweepAt: new Date().toISOString() }));
    const r = await runOnce({ ...s.env, SCRUM_DELIVERY_STALE_MS: String(3600_000), SCRUM_DELIVERY_SWEEP_MS: String(3600_000) });   // the sweep cannot help here
    assert.equal(r.code, 0, r.err + r.out);
    const rec = await s.record(d.id);
    assert.deepEqual(rec.events.map((e) => e.state), ['offered', 'claimed', 'turn-started', 'failed', 'claimed', 'turn-started', 'published'], `handed out again and answered — ${r.out}`);
    assert.equal(rec.events[3].reason, 'runner-ended');
    assert.equal(s.ollama.calls.length, 1);
    assert.equal(s.readState().inFlight, undefined, 'the in-flight mark is cleared once the outcome is saved');
  } finally { await s.stop(); }
});

test('#2475 K4 the second time: not handed out again, one line in the room names the seat and the post, and a later wake leaves it', async () => {
  const s = await setup();
  try {
    const d = await s.mk('this one never gets an outcome');
    for (const st of ['runner-claimed', 'turn-started']) await s.ev(d.id, { state: st });
    await s.ev(d.id, { state: 'failed', reason: 'runner-ended' });
    for (const st of ['runner-claimed', 'turn-started']) await s.ev(d.id, { state: st });
    fs.writeFileSync(s.stateFile, JSON.stringify({ inFlight: { ids: [d.id], at: new Date().toISOString() }, staleSweepAt: new Date().toISOString() }));
    const env = { ...s.env, SCRUM_DELIVERY_STALE_MS: String(3600_000), SCRUM_DELIVERY_SWEEP_MS: String(3600_000) };
    const r = await runOnce(env);
    assert.equal(r.code, 0, r.err + r.out);
    const rec = await s.record(d.id);
    assert.equal(rec.events.at(-1).state, 'failed'); assert.equal(rec.events.at(-1).reason, 'not-recovered');
    assert.equal(isOpenDelivery(rec), false, 'final: not open');
    assert.equal(s.ollama.calls.length, 0, 'not handed to the seat a third time');
    const lines = (await s.roomPosts()).filter((m) => m.author === 'gizmo' && /#2475/.test(m.body ?? ''));
    assert.equal(lines.length, 1, `one line in the room: ${JSON.stringify(lines.map((m) => m.body))}`);
    assert.ok(lines[0].body.includes(d.postId), 'it names the post');
    assert.match(lines[0].body, /gizmo/, 'and the seat');
    await runOnce(env);
    assert.equal((await s.record(d.id)).events.length, rec.events.length, 'a later wake leaves it');
    assert.equal((await s.roomPosts()).filter((m) => m.author === 'gizmo' && /#2475/.test(m.body ?? '')).length, 1, 'and says nothing again');
  } finally { await s.stop(); }
});

test('#2475 K5 CONTROL: a wake whose writes land leaves nothing kept and no in-flight mark', async () => {
  const s = await setup();
  try {
    const d = await s.mk('an ordinary message');
    const r = await runOnce(s.env);
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal((await s.states(d.id)).at(-1), 'published');
    const st = s.readState();
    assert.equal(st.keptOutcomes, undefined); assert.equal(st.inFlight, undefined);
  } finally { await s.stop(); }
});

test('#2475 U1 what stays kept and what leaves; not-recovered is final, runner-ended is a retry', () => {
  const now = Date.parse('2026-12-27T14:00:00Z');
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  const { state } = keepOutcomes({ inFlight: { ids } }, ids.map((id) => ({ id, state: 'published' })), now);
  assert.equal(state.inFlight, undefined, 'saving the outcome clears the in-flight mark');
  const w = afterWrite(state, [{ id: 'a', status: 201 }, { id: 'b', status: 0 }, { id: 'c', status: 503 }, { id: 'd', status: 429 }, { id: 'e', status: 409 }], now);
  assert.deepEqual(w.kept.map((k) => k.entry.id), ['b', 'c', 'd', 'f'], 'no answer, 5xx, 429 and not sent stay');
  assert.deepEqual(w.written.map((x) => x.id), ['a']); assert.deepEqual(w.refused.map((x) => x.id), ['e']);
  const old = afterWrite(state, [], now + KEPT_OUTCOME_MAX_AGE_MS + 1);
  assert.equal(old.kept.length, 0); assert.equal(old.expired.length, 6, 'older than a day: dropped');
  const rec = (reason, claims = 1) => ({ state: 'failed', events: [...Array.from({ length: claims }, () => ({ state: 'claimed' })), { state: 'failed', reason }] });
  assert.equal(isOpenDelivery(rec('not-recovered')), false);
  assert.equal(isOpenDelivery(rec('runner-ended')), true);
  assert.equal(isOpenDelivery(rec('runner-ended', 3)), false, 'the cap of three still holds');
});

test('#2475 K6 a real wake killed mid-turn leaves its in-flight mark, and the next wake hands the delivery out again', async () => {
  const s = await setup();
  // a model that never answers, so the wake is in its turn when it is killed
  const hung = http.createServer(() => { /* never answers */ });
  await new Promise((r) => hung.listen(0, '127.0.0.1', r));
  try {
    assert.equal((await api(s.srv.baseUrl, 'PATCH', '/api/agents/gizmo', { by: 'ada', model: { model: 'fake', protocol: 'ollama-native', baseUrl: `http://127.0.0.1:${hung.address().port}` } })).status, 200);
    const d = await s.mk('the wake answering this is killed');
    const env = { ...s.env, SCRUM_DELIVERY_STALE_MS: String(3600_000), SCRUM_DELIVERY_SWEEP_MS: String(3600_000) };
    const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'gizmo'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    const t0 = Date.now();
    while (Date.now() - t0 < 20000 && (await s.states(d.id)).at(-1) !== 'turn-started') await new Promise((r) => setTimeout(r, 100));
    assert.equal((await s.states(d.id)).at(-1), 'turn-started', 'the wake reached its turn');
    await new Promise((r) => setTimeout(r, 300));
    const exited = new Promise((r) => p.on('close', r)); p.kill('SIGKILL'); await exited;
    assert.deepEqual(s.readState().inFlight?.ids, [d.id], `the killed wake left its in-flight mark: ${JSON.stringify(s.readState())}`);
    fs.rmSync(`${s.stateFile}.lock`, { recursive: true, force: true });   // SIGKILL skips the exit handler; a stale lock is #1237's, not this card's
    assert.equal((await api(s.srv.baseUrl, 'PATCH', '/api/agents/gizmo', { by: 'ada', model: { model: 'fake', protocol: 'ollama-native', baseUrl: s.ollama.baseUrl } })).status, 200);
    const r = await runOnce(env);
    assert.equal(r.code, 0, r.err + r.out);
    assert.deepEqual((await s.states(d.id)).slice(-4), ['failed', 'claimed', 'turn-started', 'published'], `handed out again on the next wake — ${r.out}`);
    assert.equal(s.ollama.calls.length, 1);
  } finally { await new Promise((r) => hung.close(r)); await s.stop(); }
});

// a delivery with these steps already on it, left in a turn by a wake that ended (its in-flight mark is in the state file)
async function leftInTurn(s, label, before) {
  const d = await s.mk(label);
  for (const st of before) await s.ev(d.id, typeof st === 'string' ? { state: st } : st);
  for (const st of ['runner-claimed', 'turn-started']) await s.ev(d.id, { state: st });
  return d;
}
const quietEnv = (s) => ({ ...s.env, SCRUM_DELIVERY_STALE_MS: String(3600_000), SCRUM_DELIVERY_SWEEP_MS: String(3600_000) });
const marks = (s, ids) => fs.writeFileSync(s.stateFile, JSON.stringify({ inFlight: { ids, at: new Date().toISOString() }, staleSweepAt: new Date().toISOString() }));
const lines2475 = async (s) => (await s.roomPosts()).filter((m) => m.author === 'gizmo' && /#2475/.test(m.body ?? ''));

for (const [row, label, before] of [
  ['K7', 'a hold, then one dead wake', ['runner-claimed', 'turn-started', { state: 'failed', reason: 'model-held' }]],
  ['K8', 'a model timeout, then one dead wake', ['runner-claimed', 'turn-started', { state: 'failed', note: 'model-failed' }]],
]) {
  test(`#2475 ${row} ${label}: handed out again, not given up`, async () => {
    const s = await setup();
    try {
      const d = await leftInTurn(s, label, before);
      marks(s, [d.id]);
      const r = await runOnce(quietEnv(s));
      assert.equal(r.code, 0, r.err + r.out);
      const ev = (await s.record(d.id)).events;
      assert.ok(ev.some((e) => e.state === 'failed' && e.reason === 'runner-ended'), `handed out again as runner-ended: ${JSON.stringify(ev.map((e) => [e.state, e.reason]))}`);
      assert.ok(!ev.some((e) => e.reason === 'not-recovered'), 'given up after one death');
      assert.equal(ev.at(-1).state, 'published', 'and answered');
      assert.equal((await lines2475(s)).length, 0, 'nothing said in the room');
    } finally { await s.stop(); }
  });
}

test('#2475 K9 one wake that gives up two posts says so in ONE line naming both', async () => {
  const s = await setup();
  try {
    const died = ['runner-claimed', 'turn-started', { state: 'failed', reason: 'runner-ended' }];
    const a = await leftInTurn(s, 'first of a batch', died);
    const b = await leftInTurn(s, 'second of a batch', died);
    marks(s, [a.id, b.id]);
    const r = await runOnce(quietEnv(s));
    assert.equal(r.code, 0, r.err + r.out);
    for (const d of [a, b]) assert.equal((await s.record(d.id)).events.at(-1).reason, 'not-recovered');
    const lines = await lines2475(s);
    assert.equal(lines.length, 1, `one line for the wake: ${JSON.stringify(lines.map((m) => m.body))}`);
    assert.ok(lines[0].body.includes(a.postId) && lines[0].body.includes(b.postId), 'naming both posts');
    assert.match(lines[0].body, /posts .* them again/, 'in the plural');
  } finally { await s.stop(); }
});
