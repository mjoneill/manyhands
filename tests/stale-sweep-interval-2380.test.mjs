/**
 * #2380 — the channel-mode wake runs the STALE SWEEP at most once per interval, not on every tick.
 *
 * The sweep reads the seat's whole 24 h delivery list, which for a seat with a long history costs the executor
 * seconds (measured 2026-12-15: 8.2 s for one seat's list, on top of 7.1 s for its `open` list, against REST's 10 s
 * limit), on every tick. It only matters when a runner died mid-turn, so once per interval is enough.
 *
 * S1  a sweep recorded inside the interval: a stale delivery is left alone this tick, and the open drain still runs.
 * S2  the interval elapsed: the stale delivery is swept (failed, reason: stale) and the state records when.
 * S3  no sweep recorded yet (a fresh state file): the first tick sweeps.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-2380-'));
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
  const dir = tmpdir(); const stateFile = path.join(dir, 'gizmo.state.json');
  assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', {
    seatKey: 'gizmo', prompt: 'Be brief.', model: { model: 'fake', protocol: 'ollama-native', baseUrl: ollama.baseUrl },
    residency: 'resident', contextPolicy: 'artifact-only', by: 'ada', deliveryMode: 'channel',
  })).status, 201);
  const mk = async (body) => {
    const m = (await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body })).body;
    return (await api(srv.baseUrl, 'POST', '/api/deliveries', { to: 'gizmo', conversation: m.id, source: 'fanout', by: 'board' })).body;
  };
  const ev = (id, body) => api(srv.baseUrl, 'POST', `/api/deliveries/${encodeURIComponent(id)}/events`, { source: 'guest-runner', by: 'gizmo', ...body });
  // The crash shape: claimed, turn started, then the runner died. A one-second stale window, so the test need not wait.
  const dead = await mk('answered by a runner that died');
  await ev(dead.id, { state: 'runner-claimed' }); await ev(dead.id, { state: 'turn-started' });
  await new Promise((r) => setTimeout(r, 1200));
  const states = async (id) => (await api(srv.baseUrl, 'GET', '/api/deliveries?to=gizmo')).body.deliveries.find((d) => d.id === id).events.map((e) => e.state);
  const env = { SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: stateFile, SCRUM_DELIVERY_STALE_MS: '1000' };
  return { srv, ollama, stateFile, mk, dead, states, env, stop: async () => { await ollama.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('#2380 S1 — a sweep recorded inside the interval: the stale delivery is left alone, and the open drain still runs', async () => {
  const s = await setup();
  try {
    fs.writeFileSync(s.stateFile, JSON.stringify({ staleSweepAt: new Date().toISOString() }));
    const open = await s.mk('a fresh message');
    const r = await runOnce({ ...s.env, SCRUM_DELIVERY_SWEEP_MS: String(3600_000) });
    assert.equal(r.code, 0, r.err + r.out);
    assert.deepEqual(await s.states(s.dead.id), ['offered', 'claimed', 'turn-started'], 'not swept: the last sweep is inside the interval');
    assert.deepEqual(await s.states(open.id), ['offered', 'claimed', 'turn-started', 'published'], 'the open delivery is still drained');
    assert.equal(s.ollama.calls.length, 1);
  } finally { await s.stop(); }
});

test('#2380 S2 — the interval elapsed: the stale delivery is swept, and the state records when', async () => {
  const s = await setup();
  try {
    const before = new Date(Date.now() - 5000).toISOString();
    fs.writeFileSync(s.stateFile, JSON.stringify({ staleSweepAt: before }));
    const r = await runOnce({ ...s.env, SCRUM_DELIVERY_SWEEP_MS: '1000' });
    assert.equal(r.code, 0, r.err + r.out);
    assert.deepEqual(await s.states(s.dead.id), ['offered', 'claimed', 'turn-started', 'failed', 'claimed', 'turn-started', 'published'], 'swept, then drained again');
    const after = JSON.parse(fs.readFileSync(s.stateFile, 'utf8')).staleSweepAt;
    assert.ok(Date.parse(after) > Date.parse(before), `the sweep time moved forward: ${before} -> ${after}`);
  } finally { await s.stop(); }
});

test('#2380 S3 — no sweep recorded yet: the first tick sweeps', async () => {
  const s = await setup();
  try {
    const r = await runOnce({ ...s.env, SCRUM_DELIVERY_SWEEP_MS: String(3600_000) });
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal((await s.states(s.dead.id))[3], 'failed', 'swept on the first tick');
    assert.ok(JSON.parse(fs.readFileSync(s.stateFile, 'utf8')).staleSweepAt, 'and recorded');
  } finally { await s.stop(); }
});

// A proxy in front of the board that refuses the sweep's 24 h list (GET /api/deliveries?to=… without open=1) with a 503,
// the way the live board did, and passes everything else through.
function refusingSweepProxy(target) {
  const refused = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (req.method === 'GET' && u.pathname === '/api/deliveries' && u.searchParams.get('to') && !u.searchParams.get('open')) {
      refused.push(req.url); res.statusCode = 503; res.setHeader('content-type', 'application/json'); res.end('{"error":"graph unavailable"}'); return;
    }
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const r = await fetch(`${target}${req.url}`, { method: req.method, headers: { 'content-type': req.headers['content-type'] ?? 'application/json' }, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) });
      res.statusCode = r.status; res.setHeader('content-type', r.headers.get('content-type') ?? 'application/json'); res.end(Buffer.from(await r.arrayBuffer()));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ refused, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}

test('#2380 S4 — the sweep read fails: the open drain still runs, and the failed sweep waits out the interval instead of retrying every tick', async () => {
  const s = await setup();
  const proxy = await refusingSweepProxy(s.srv.baseUrl);
  try {
    const open = await s.mk('a message that should still be answered');
    const env = { ...s.env, SCRUM_BOARD_URL: proxy.baseUrl, SCRUM_DELIVERY_SWEEP_MS: String(3600_000) };
    const r = await runOnce(env);
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(proxy.refused.length, 1, 'the sweep read was attempted and refused');
    assert.deepEqual(await s.states(open.id), ['offered', 'claimed', 'turn-started', 'published'], `the drain ran despite the failed sweep — ${r.err}`);
    assert.match(r.err + r.out, /sweep/i, 'the failed sweep is logged');
    assert.ok(JSON.parse(fs.readFileSync(s.stateFile, 'utf8')).staleSweepAt, 'the attempt is recorded');
    await runOnce(env);
    assert.equal(proxy.refused.length, 1, 'the next tick, inside the interval, does not retry the refused read');
  } finally { await proxy.stop(); await s.stop(); }
});
