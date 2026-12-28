/**
 * #2764 — THE TOOLS' READS WAIT OUT A BRIEF 503, ONCE PER RUN, AND NEVER RETRY A WRITE OR A TIMEOUT.
 *
 *   T1  SEAM: the model calls desk_rewrite; the desk card read answers 503 once, is retried after 2s, and the desk is
 *       saved in that same call; the retry success is logged with the path, try and wait only.
 *   T2  SEAM: a 404 from card_get is asked once, not retried, and reaches the model as it does today.
 *   T3  SEAM: the board answers 503 to every tool read; two card_get lookups in one turn wait 2s + 5s once (7s), not
 *       twice, because the tools' instance is exhausted after the first lookup.
 *   T4  SEAM: a write that answers 503 (reaction_add) is sent exactly once and waits for nothing.
 *
 * Synthetic seats only (pip, ada). Sleeps are recorded by the preload seam, never waited on a real timer.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const SLEEP_STAND_IN = new URL('./helpers/patient-sleep-stand-in.mjs', import.meta.url).pathname;

function listen(handler) {
  const srv = http.createServer(handler);
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({
    srv, base: `http://127.0.0.1:${srv.address().port}`,
    stop: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }),
  })));
}

async function boardProxy(target, intercept = () => false) {
  return listen((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (intercept(req, res, u)) { req.resume(); return; }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const r = await fetch(new URL(req.url, target), {
        method: req.method,
        headers: { 'content-type': req.headers['content-type'] || 'application/json' },
        body,
      });
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json' });
      res.end(Buffer.from(await r.arrayBuffer()));
    });
  });
}

const busy = (res, error = 'busy for a moment') => {
  res.writeHead(503, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error, code: 'GRAPH_EXECUTOR_UNAVAILABLE' }));
};

const callTool = (calls) => ({
  role: 'assistant',
  content: null,
  tool_calls: calls.map(([id, name, args]) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })),
});
const final = (content) => ({ role: 'assistant', content });

async function vendor(turns) {
  const calls = [];
  const v = await listen((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      calls.push(body);
      const i = calls.length - 1;
      const message = typeof turns === 'function' ? turns(body, i) : (turns[i] ?? turns.at(-1));
      const hasTools = Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message, finish_reason: hasTools ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } }));
    });
  });
  return { ...v, calls };
}

const api = async (base, method, p, body) => {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: await r.json().catch(() => null) };
};

const readSleeps = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : []);

const runOnce = (env, seat) => new Promise((resolve) => {
  const p = spawn(process.execPath, ['--import', SLEEP_STAND_IN, new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', seat], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (c) => { out += c; });
  p.stderr.on('data', (c) => { out += c; });
  p.on('close', (code) => resolve({ code, out }));
});

test('T1 SEAM: desk_rewrite retries its 503 desk read and saves the desk in the same call', { timeout: 60000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const v = await vendor([
    callTool([['call-desk', 'desk_rewrite', { body: 'THE-DESK-2764' }]]),
    final('DESK-SAVED-2764'),
  ]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patient-tools-t1-'));
  try {
    const card = await api(srv.baseUrl, 'POST', '/api/cards', { title: 'desk card', description: 'THE-DESK-BEFORE-2764', createdBy: 'ada', by: 'ada' });
    assert.equal(card.status, 201, JSON.stringify(card.body));
    const n = card.body.shortId;
    const before = (await api(srv.baseUrl, 'GET', `/api/cards/${n}`)).body;
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.base };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', {
      seatKey: 'pip', prompt: 'You are pip.', model, residency: 'resident', contextPolicy: 'artifact-only', by: 'ada',
    })).status, 201);
    const configured = await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { deskCard: n, toolGrants: ['desk_rewrite'], by: 'ada' });
    assert.equal(configured.status, 200, JSON.stringify(configured.body));

    let cardGets = 0; let cardFailures = 0; let cardPatches = 0;
    const px = await boardProxy(srv.baseUrl, (req, res, u) => {
      if (req.method === 'GET' && u.pathname === `/api/cards/${n}`) {
        cardGets += 1;
        if (cardGets === 2) { cardFailures += 1; busy(res, 'card momentarily unavailable'); return true; }
      }
      if (req.method === 'PATCH' && u.pathname === `/api/cards/${n}`) cardPatches += 1;
      return false;
    });
    try {
      await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '@pip save your desk' });
      const sleepLog = path.join(dir, 'sleep.log');
      const r = await runOnce({ SCRUM_BOARD_URL: px.base, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json'), SCRUM_TEST_SLEEP_LOG: sleepLog }, 'pip');
      assert.equal(r.code, 0, r.out);
      assert.equal(v.calls.length, 2, r.out);
      assert.deepEqual(v.calls[0].tools.map((t) => t.function.name), ['desk_rewrite']);
      const toolMsg = v.calls[1].messages.find((m) => m.role === 'tool');
      assert.ok(toolMsg, 'the desk_rewrite result reached the model');
      const toolOut = JSON.parse(toolMsg.content);
      assert.equal(toolOut.rewritten, true, toolMsg.content);
      assert.equal(toolOut.card, n, toolMsg.content);
      const after = (await api(srv.baseUrl, 'GET', `/api/cards/${n}`)).body;
      assert.equal(after.description, 'THE-DESK-2764', 'the desk was saved in the same call after the retried read');
      assert.ok(after.version > before.version, 'a new version');
      assert.equal(cardFailures, 1, 'the desk read answered 503 once');
      assert.equal(cardGets, 3, 'the wake read once, then desk_rewrite read twice (503 and retry)');
      assert.equal(cardPatches, 1, 'the write was sent once');
      assert.deepEqual(readSleeps(sleepLog), ['2000'], 'the tool retry waited 2s via the injected sleep');
      assert.ok(r.out.includes(`[#2764] tool read: [#2671] GET /api/cards/${n}: try 2 succeeded after waiting 2000ms`), r.out);
    } finally { await px.stop(); }
  } finally {
    await v.stop(); await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T2 SEAM: a 404 from card_get is not retried and reads as it does today', { timeout: 60000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const v = await vendor([
    callTool([['call-card', 'card_get', { shortId: 999999 }]]),
    final('CARD-MISSING-2764'),
  ]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patient-tools-t2-'));
  try {
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.base };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', {
      seatKey: 'pip', prompt: 'You are pip.', model, residency: 'resident', contextPolicy: 'artifact-only', by: 'ada',
    })).status, 201);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { toolGrants: ['card_get'], by: 'ada' })).status, 200);

    let hits = 0;
    const px = await boardProxy(srv.baseUrl, (req, res, u) => {
      if (req.method === 'GET' && u.pathname === '/api/cards/999999') hits += 1;
      return false;
    });
    try {
      await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '@pip read that card' });
      const sleepLog = path.join(dir, 'sleep.log');
      const r = await runOnce({ SCRUM_BOARD_URL: px.base, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json'), SCRUM_TEST_SLEEP_LOG: sleepLog }, 'pip');
      assert.equal(r.code, 0, r.out);
      assert.equal(hits, 1, 'the 404 read was asked once, never retried');
      assert.deepEqual(readSleeps(sleepLog), [], 'a 404 waits for nothing');
      const toolMsg = v.calls[1].messages.find((m) => m.role === 'tool');
      assert.ok(toolMsg);
      assert.equal(toolMsg.content, 'error: GET /api/cards/999999 → 404', 'the model reads the same 404 error as before');
      assert.ok(!r.out.includes('[#2671] GET /api/cards/999999'), 'no retry success line for a 404');
    } finally { await px.stop(); }
  } finally {
    await v.stop(); await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T3 SEAM: two lookups in one turn wait 7 seconds once when every tool read answers 503', { timeout: 60000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const v = await vendor([
    callTool([['call-1', 'card_get', { shortId: 1 }], ['call-2', 'card_get', { shortId: 2 }]]),
    final('BOTH-READS-FAILED-2764'),
  ]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patient-tools-t3-'));
  try {
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.base };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', {
      seatKey: 'pip', prompt: 'You are pip.', model, residency: 'resident', contextPolicy: 'artifact-only', by: 'ada',
    })).status, 201);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { toolGrants: ['card_get'], by: 'ada' })).status, 200);

    let hits = 0;
    const px = await boardProxy(srv.baseUrl, (req, res, u) => {
      if (req.method === 'GET' && /^\/api\/cards\/\d+$/.test(u.pathname)) {
        hits += 1;
        busy(res);
        return true;
      }
      return false;
    });
    try {
      await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '@pip look up two cards' });
      const sleepLog = path.join(dir, 'sleep.log');
      const r = await runOnce({ SCRUM_BOARD_URL: px.base, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json'), SCRUM_TEST_SLEEP_LOG: sleepLog }, 'pip');
      assert.equal(r.code, 0, r.out);
      assert.equal(v.calls.length, 2, r.out);
      const toolMsgs = v.calls[1].messages.filter((m) => m.role === 'tool');
      assert.equal(toolMsgs.length, 2);
      assert.match(toolMsgs[0].content, /^error: GET \/api\/cards\/1 → 503/);
      assert.match(toolMsgs[1].content, /^error: GET \/api\/cards\/2 → 503/);
      assert.equal(hits, 4, 'the first lookup asked three times, the second failed on its first 503 without waiting');
      assert.deepEqual(readSleeps(sleepLog), ['2000', '5000'], '7s waited once, not twice');
    } finally { await px.stop(); }
  } finally {
    await v.stop(); await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T4 SEAM: a write that answers 503 is sent exactly once', { timeout: 60000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patient-tools-t4-'));
  let v = null;
  let px = null;
  try {
    const post = await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: 'a post to react to 2764' });
    assert.equal(post.status, 201, JSON.stringify(post.body));
    const postId = post.body.id;
    v = await vendor([
      callTool([['call-react', 'reaction_add', { id: postId, emoji: '👍' }]]),
      final('REACTION-FAILED-2764'),
    ]);
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.base };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', {
      seatKey: 'pip', prompt: 'You are pip.', model, residency: 'resident', contextPolicy: 'artifact-only', by: 'ada',
    })).status, 201);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { toolGrants: ['reaction_add'], by: 'ada' })).status, 200);

    let writeHits = 0;
    px = await boardProxy(srv.baseUrl, (req, res, u) => {
      if (req.method === 'POST' && u.pathname === `/api/conversations/${postId}/reactions`) {
        writeHits += 1;
        busy(res, 'reactions momentarily unavailable');
        return true;
      }
      return false;
    });
    await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '@pip react to that post' });
    const sleepLog = path.join(dir, 'sleep.log');
    const r = await runOnce({ SCRUM_BOARD_URL: px.base, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json'), SCRUM_TEST_SLEEP_LOG: sleepLog }, 'pip');
    assert.equal(r.code, 0, r.out);
    assert.equal(v.calls.length, 2, r.out);
    const toolMsg = v.calls[1].messages.find((m) => m.role === 'tool');
    assert.ok(toolMsg);
    assert.match(toolMsg.content, new RegExp(`^error: POST /api/conversations/${postId}/reactions → 503`), toolMsg.content);
    assert.equal(writeHits, 1, 'the write was sent exactly once');
    assert.deepEqual(readSleeps(sleepLog), [], 'a write waits for nothing and is not retried');
  } finally {
    if (px) await px.stop();
    if (v) await v.stop();
    await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
