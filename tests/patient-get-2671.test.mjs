/**
 * #2671 — A GET WAITS OUT A BRIEF 503 (OR NO ANSWER), ONCE PER RUN, AND AN UNREADABLE CONVERSATION RECORD KEEPS THE
 * SEAT'S OWN POSTS IN "WHAT IS NEW".
 *
 *   R1 503 twice then success waits 2 and 5 seconds.
 *   R2 four 503s wait 2, 5, 10 and throw status 503.
 *   R3 after one read exhausts, the next read fails on its first 503 with no wait; a successful read still works.
 *   R4 a 404 fails at once with status 404; a failed connection is retried and finally carries status null.
 *   R5 an unreadable conversation record shows the seat's own post (as when the conversation is off) but still leaves
 *      out the message that woke it; a readable page is unchanged.
 *   R6 SEAM: the real runner against a test board that 503s notes once still hands the notes to the model.
 *   R7 SEAM: the real runner's early sweep read is refused once and asked only once, while its later notes read (a page
 *      read) gets the same 503 and retries; sleeps are injected by a preload so the test never waits on a timer.
 *   R8 a first-try success logs nothing; a second-try success logs its path, try 2 and the 2s wait, never the body.
 *   R9 a third-try success logs its path, try 3 and the total wait (2s + 5s = 7s), never the body.
 *   R10 `delaysMs` replaces the retry waits (and their count); the default stays 2, 5 and 10 seconds.
 *   R11 a `TimeoutError` or `AbortError` from fetch is never retried: it throws at once as "no answer" and does not
 *       exhaust the run (a later 503 still retries).
 *
 * Synthetic seats only (juniper, pip, mira). Sleep and log are handed to makePatientGet in R1-R4 and R8-R11; R6-R7 use
 * the preload seam for sleep: no test here measures or waits on a real timer.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { buildMessages, guestOnce } from '../core/guest-loop.mjs';
import { newsRows } from '../core/guest-chat.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const response = (status, body = {}) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const scriptedFetch = (answers) => {
  const calls = [];
  const fetch = async (p) => {
    calls.push(p);
    const next = answers[calls.length - 1];
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetch, calls };
};
const recorder = () => { const waits = []; return { waits, sleep: async (ms) => { waits.push(ms); } }; };

test('R1 503 twice then success waits 2 and 5 seconds', async () => {
  const { makePatientGet } = await import('../core/patient-get.mjs');
  const { fetch, calls } = scriptedFetch([response(503), response(503), response(200, { notes: ['kept'] })]);
  const { waits, sleep } = recorder();
  const get = makePatientGet({ fetch, sleep });
  assert.deepEqual(await get('/api/memories?owner=juniper'), { notes: ['kept'] });
  assert.deepEqual(waits, [2_000, 5_000]);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((p) => p === '/api/memories?owner=juniper'));
});

test('R2 four 503s wait 2, 5, 10 seconds and throw status 503', async () => {
  const { makePatientGet } = await import('../core/patient-get.mjs');
  const { fetch, calls } = scriptedFetch([response(503), response(503), response(503), response(503)]);
  const { waits, sleep } = recorder();
  const get = makePatientGet({ fetch, sleep });
  await assert.rejects(() => get('/api/notes'), (e) => {
    assert.equal(e.message, 'GET /api/notes → 503');
    assert.equal(e.status, 503);
    return true;
  });
  assert.deepEqual(waits, [2_000, 5_000, 10_000]);
  assert.equal(calls.length, 4);
});

test('R3 after a read exhausts, the next 503 fails with no wait and a success still works', async () => {
  const { makePatientGet } = await import('../core/patient-get.mjs');
  const { fetch, calls } = scriptedFetch([
    response(503), response(503), response(503), response(503),
    response(503),
    response(200, { ok: 'still here' }),
  ]);
  const { waits, sleep } = recorder();
  const get = makePatientGet({ fetch, sleep });
  await assert.rejects(() => get('/api/first'), (e) => e.status === 503);
  assert.deepEqual(waits, [2_000, 5_000, 10_000]);

  waits.length = 0;
  await assert.rejects(() => get('/api/second'), (e) => e.status === 503 && e.message === 'GET /api/second → 503');
  assert.deepEqual(waits, [], 'the next read did not wait after the run had exhausted its tries');
  assert.equal(calls.length, 5);

  assert.deepEqual(await get('/api/third'), { ok: 'still here' });
  assert.deepEqual(waits, []);
  assert.equal(calls.length, 6);
});

test('R4 404 fails at once with status 404; a failed connection is retried and ends status null', async () => {
  const { makePatientGet } = await import('../core/patient-get.mjs');
  const { fetch, calls } = scriptedFetch([response(404), response(200, { fine: true })]);
  const { waits, sleep } = recorder();
  const get = makePatientGet({ fetch, sleep });
  await assert.rejects(() => get('/api/missing'), (e) => {
    assert.equal(e.message, 'GET /api/missing → 404');
    assert.equal(e.status, 404);
    return true;
  });
  assert.deepEqual(waits, []);
  assert.deepEqual(await get('/api/after-404'), { fine: true });
  assert.equal(calls.length, 2);

  const down = recorder();
  let attempts = 0;
  const offline = makePatientGet({
    fetch: async () => { attempts += 1; throw new Error('connect ECONNREFUSED'); },
    sleep: down.sleep,
  });
  await assert.rejects(() => offline('/api/down'), (e) => {
    assert.equal(e.message, 'GET /api/down → no answer');
    assert.equal(e.status, null);
    return true;
  });
  assert.equal(attempts, 4);
  assert.deepEqual(down.waits, [2_000, 5_000, 10_000]);
});

test('R8 first-try success logs nothing; second-try success logs path, try 2 and the 2s wait, never the body', async () => {
  const { makePatientGet } = await import('../core/patient-get.mjs');
  const secret = 'SECRET-RESPONSE-BODY-2671';
  const logs = [];
  const log = (line) => logs.push(line);

  const first = recorder();
  const once = makePatientGet({
    fetch: async () => response(200, { notes: [secret] }),
    sleep: first.sleep,
    log,
  });
  assert.deepEqual(await once('/api/first-try'), { notes: [secret] });
  assert.deepEqual(first.waits, []);
  assert.deepEqual(logs, [], 'a first-try success is not logged');

  const { fetch, calls } = scriptedFetch([response(503), response(200, { notes: [secret] })]);
  const second = recorder();
  const get = makePatientGet({ fetch, sleep: second.sleep, log });
  assert.deepEqual(await get('/api/notes?owner=juniper'), { notes: [secret] });
  assert.deepEqual(second.waits, [2_000]);
  assert.equal(calls.length, 2);
  assert.deepEqual(logs, ['[#2671] GET /api/notes?owner=juniper: try 2 succeeded after waiting 2000ms']);
  assert.ok(logs.every((line) => !line.includes(secret)), 'the returned body text is never in the log');
});

test('R9 third-try success logs path, try 3 and the total 7s wait, never the body', async () => {
  const { makePatientGet } = await import('../core/patient-get.mjs');
  const secret = 'SECRET-THIRD-TRY-BODY-2671';
  const { fetch, calls } = scriptedFetch([
    response(503),
    response(503),
    response(200, { notes: [secret] }),
  ]);
  const { waits, sleep } = recorder();
  const logs = [];
  const get = makePatientGet({ fetch, sleep, log: (line) => logs.push(line) });
  assert.deepEqual(await get('/api/memories?owner=pip'), { notes: [secret] });
  assert.deepEqual(waits, [2_000, 5_000]);
  assert.equal(calls.length, 3);
  assert.deepEqual(logs, ['[#2671] GET /api/memories?owner=pip: try 3 succeeded after waiting 7000ms']);
  assert.ok(logs.every((line) => !line.includes(secret)), 'the returned body text is never in the log');
});

test('R10 delaysMs sets the retry waits and their count; the default stays 2, 5 and 10 seconds', async () => {
  const { makePatientGet, PATIENT_GET_DELAYS_MS } = await import('../core/patient-get.mjs');
  assert.deepEqual(PATIENT_GET_DELAYS_MS, [2_000, 5_000, 10_000]);

  const { fetch, calls } = scriptedFetch([
    response(503),
    response(503),
    response(200, { ok: 'custom waits' }),
  ]);
  const { waits, sleep } = recorder();
  const logs = [];
  const get = makePatientGet({ fetch, sleep, delaysMs: [10, 25], log: (line) => logs.push(line) });
  assert.deepEqual(await get('/api/custom'), { ok: 'custom waits' });
  assert.deepEqual(waits, [10, 25]);
  assert.equal(calls.length, 3);
  assert.deepEqual(logs, ['[#2671] GET /api/custom: try 3 succeeded after waiting 35ms']);

  const { fetch: exhaustedFetch, calls: exhaustedCalls } = scriptedFetch([
    response(503),
    response(503),
    response(503),
  ]);
  const down = recorder();
  const custom = makePatientGet({ fetch: exhaustedFetch, sleep: down.sleep, delaysMs: [7, 11] });
  await assert.rejects(() => custom('/api/custom'), (e) => {
    assert.equal(e.message, 'GET /api/custom → 503');
    assert.equal(e.status, 503);
    return true;
  });
  assert.deepEqual(down.waits, [7, 11]);
  assert.equal(exhaustedCalls.length, 3);
});

test('R11 TimeoutError and AbortError are not retried, throw no answer at once, and do not exhaust the run', async () => {
  const { makePatientGet } = await import('../core/patient-get.mjs');
  for (const name of ['TimeoutError', 'AbortError']) {
    const failure = Object.assign(new Error(`${name} from fetch`), { name });
    const { fetch, calls } = scriptedFetch([
      failure,
      response(503),
      response(200, { ok: name }),
    ]);
    const { waits, sleep } = recorder();
    const logs = [];
    const get = makePatientGet({ fetch, sleep, log: (line) => logs.push(line) });

    await assert.rejects(() => get('/api/slow'), (e) => {
      assert.equal(e.message, 'GET /api/slow → no answer');
      assert.equal(e.status, null);
      assert.equal(e.cause, failure);
      return true;
    });
    assert.equal(calls.length, 1, `${name} is asked once, never retried`);
    assert.deepEqual(waits, [], `${name} waits for nothing`);
    assert.deepEqual(logs, []);

    assert.deepEqual(await get('/api/after'), { ok: name });
    assert.deepEqual(waits, [2_000], `${name} did not exhaust the run: the next read still retried its 503`);
    assert.equal(calls.length, 3);
    assert.deepEqual(logs, [`[#2671] GET /api/after: try 2 succeeded after waiting 2000ms`]);
  }
});

// ── R5: an unreadable conversation record keeps the seat's own posts in "what is new" ────────────────────────────────
const SEAT = 'juniper';
const HUMAN = 'mira';
const WAKE = { kind: 'mention', id: 'wake-msg-1', author: HUMAN, body: '@juniper what is new?', createdAt: '2026-12-26T10:00:00.000Z' };
const OWN = 'own-post-1';
const WAKE_ROW = 'wake-row-title-never-in-news';
const OTHER = 'other-post-1';
const CHANGES = [
  { kind: 'conversation', op: 'post', id: OWN, title: 'JUNIPER-OWN-POST', by: SEAT, at: '2026-12-26T09:00:00.000Z' },
  { kind: 'conversation', op: 'post', id: WAKE.id, title: WAKE_ROW, by: HUMAN, at: WAKE.createdAt },
  { kind: 'conversation', op: 'post', id: OTHER, title: 'OTHER-ROOM-POST', by: HUMAN, at: '2026-12-26T09:30:00.000Z' },
];
const AGENT = { seatKey: SEAT, name: 'Juniper', residency: 'guest', toolGrants: [], chatBudgetTokens: 20000, model: { model: 'm', protocol: 'openai-completions' } };

async function pageFromRunner(chat) {
  const sent = [];
  const ledgerFile = path.join(os.tmpdir(), `patient-get-r5-${process.pid}-${Math.random().toString(36).slice(2)}.jsonl`);
  try {
    await guestOnce({
      agent: AGENT,
      wake: WAKE,
      changes: () => CHANGES,
      memories: async () => [],
      post: async () => ({ id: 'reply-post-1' }),
      callModel: async (_a, messages) => { sent.push(messages); return { text: 'NO_REPLY', stopReason: 'stop', usage: null }; },
      ledgerFile,
      chat,
    });
    return sent[0].map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
  } finally { fs.rmSync(ledgerFile, { force: true }); }
}

test('R5 unreadable conversation shows the seat\'s own post, still excludes the waking message; readable page unchanged', async () => {
  const readableNews = newsRows(CHANGES, WAKE, SEAT);
  assert.ok(!readableNews.some((c) => c.id === OWN), 'CONTROL: readable news drops the seat\'s own post');
  assert.ok(!readableNews.some((c) => c.id === WAKE.id), 'CONTROL: readable news drops the waking message');
  assert.ok(readableNews.some((c) => c.id === OTHER));
  const unreadable = await pageFromRunner(async () => { throw new Error('record unavailable'); });
  assert.match(unreadable, /earlier turns could not be read/);
  assert.match(unreadable, /JUNIPER-OWN-POST/, 'the seat\'s own post is kept when the conversation cannot be read');
  assert.match(unreadable, /OTHER-ROOM-POST/);
  assert.ok(!unreadable.includes(WAKE_ROW), 'the message that woke the seat is still excluded from what is new');

  const keptNews = newsRows(CHANGES, WAKE, SEAT, { keepOwn: true });
  assert.ok(keptNews.some((c) => c.id === OWN), 'with keepOwn the seat\'s own post stays');
  assert.ok(!keptNews.some((c) => c.id === WAKE.id), 'the waking message still stays out with keepOwn');
  assert.ok(keptNews.some((c) => c.id === OTHER));

  const readable = await pageFromRunner(async () => ({ rows: [], posts: {} }));
  assert.doesNotMatch(readable, /earlier turns could not be read/);
  assert.ok(!readable.includes('JUNIPER-OWN-POST'), 'readable page still drops the seat\'s own post (its turn would show it)');
  assert.match(readable, /OTHER-ROOM-POST/);
  assert.ok(!readable.includes(WAKE_ROW), 'readable page still drops the waking message from what is new');
  // the readable page is byte-identical to buildMessages with the same readable conversation inputs
  const direct = buildMessages({ agent: AGENT, wake: WAKE, changes: CHANGES, chat: { messages: [] } });
  assert.equal(readable, direct.map((m) => m.content).join('\n'));
});

// ── R6: the real runner against a board whose notes read 503s once ───────────────────────────────────────────────────
function listen(handler) {
  const srv = http.createServer(handler);
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({
    srv, base: `http://127.0.0.1:${srv.address().port}`,
    stop: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }),
  })));
}
async function vendor() {
  const calls = [];
  const v = await listen((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      calls.push(JSON.parse(raw));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'REPLY: noted' }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } }));
    });
  });
  return { ...v, calls };
}
async function notesFailOnce(target, state) {
  return listen((req, res) => {
    if (state.left > 0 && req.method === 'GET' && req.url.startsWith('/api/memories')) {
      state.left -= 1; state.hits += 1;
      res.writeHead(503, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'notes momentarily unavailable', code: 'GRAPH_EXECUTOR_UNAVAILABLE' }));
    }
    if (req.method === 'GET' && req.url.startsWith('/api/memories')) state.hits += 1;
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const r = await fetch(new URL(req.url, target), { method: req.method, headers: { 'content-type': req.headers['content-type'] || 'application/json' }, body });
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json' });
      res.end(Buffer.from(await r.arrayBuffer()));
    });
  });
}
const api = async (base, method, p, body) => {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const SLEEP_STAND_IN = new URL('./helpers/patient-sleep-stand-in.mjs', import.meta.url).pathname;
const runOnce = (env, seat) => new Promise((resolve) => {
  const p = spawn(process.execPath, ['--import', SLEEP_STAND_IN, new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', seat], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { out += c; });
  p.on('close', (code) => resolve({ code, out }));
});
async function refusingSweepAndNotesOnce(target, state) {
  return listen((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (req.method === 'GET' && u.pathname === '/api/deliveries' && u.searchParams.get('to') && !u.searchParams.get('open')) {
      state.sweepHits += 1;
      res.writeHead(503, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'graph unavailable', code: 'GRAPH_EXECUTOR_UNAVAILABLE' }));
    }
    if (req.method === 'GET' && u.pathname.startsWith('/api/memories')) {
      state.notesHits += 1;
      if (state.notesLeft > 0) {
        state.notesLeft -= 1;
        res.writeHead(503, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'notes momentarily unavailable', code: 'GRAPH_EXECUTOR_UNAVAILABLE' }));
      }
    }
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const r = await fetch(new URL(req.url, target), { method: req.method, headers: { 'content-type': req.headers['content-type'] || 'application/json' }, body });
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json' });
      res.end(Buffer.from(await r.arrayBuffer()));
    });
  });
}

test('R6 the real runner gets its notes after one 503', { timeout: 60000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const v = await vendor();
  const notes = { left: 1, hits: 0 };
  const px = await notesFailOnce(srv.baseUrl, notes);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patient-get-r6-'));
  try {
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.base };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', {
      seatKey: 'pip', prompt: 'You are pip.', model, residency: 'resident', contextPolicy: 'artifact-only', toolGrants: [], by: HUMAN,
    })).status, 201);
    assert.equal((await api(srv.baseUrl, 'POST', '/api/memories', {
      title: 'Pip note', body: 'PIP-NOTE-2671-END', owner: 'pip', by: HUMAN, tags: ['agent-memory'],
    })).status, 201);
    await api(srv.baseUrl, 'POST', '/api/conversations', { author: HUMAN, body: '@pip please wake' });
    const sleepLog = path.join(dir, 'sleep.log');
    const env = { SCRUM_BOARD_URL: px.base, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json'), SCRUM_TEST_SLEEP_LOG: sleepLog };
    const r = await runOnce(env, 'pip');
    assert.equal(r.code, 0, r.out);
    assert.ok(v.calls.length >= 1, 'the model was called: ' + r.out);
    const page = v.calls.at(-1).messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
    assert.match(page, /PIP-NOTE-2671-END/, 'the notes read was retried and the note reached the page');
    assert.ok(notes.hits >= 2, `the notes route was read again after its 503 (hits ${notes.hits})`);
    assert.deepEqual(fs.readFileSync(sleepLog, 'utf8').trim().split('\n'), ['2000'], 'the retry wait went through the injected sleep');
  } finally {
    await px.stop(); await v.stop(); await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R7 the real runner asks a refused sweep once, and still retries its notes page read after a 503', { timeout: 60000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const v = await vendor();
  const state = { sweepHits: 0, notesLeft: 1, notesHits: 0 };
  const px = await refusingSweepAndNotesOnce(srv.baseUrl, state);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patient-get-r7-'));
  try {
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.base };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', {
      seatKey: 'gizmo', prompt: 'You are gizmo.', model, residency: 'resident', contextPolicy: 'artifact-only', toolGrants: [], deliveryMode: 'channel', by: HUMAN,
    })).status, 201);
    assert.equal((await api(srv.baseUrl, 'POST', '/api/memories', {
      title: 'Gizmo note', body: 'GIZMO-NOTE-2671-R7', owner: 'gizmo', by: HUMAN, tags: ['agent-memory'],
    })).status, 201);
    const posted = await api(srv.baseUrl, 'POST', '/api/conversations', { author: HUMAN, body: 'a channel line for gizmo' });
    const delivered = await api(srv.baseUrl, 'POST', '/api/deliveries', { to: 'gizmo', conversation: posted.body.id, source: 'fanout', by: 'board' });
    assert.ok(delivered.status >= 200 && delivered.status < 300, `delivery created: ${delivered.status}`);
    const sleepLog = path.join(dir, 'sleep.log');
    const env = {
      SCRUM_BOARD_URL: px.base, SCRUM_GUEST_STATE_FILE: path.join(dir, 'gizmo.state.json'),
      SCRUM_DELIVERY_SWEEP_MS: String(3600_000), SCRUM_TEST_SLEEP_LOG: sleepLog,
    };
    const r = await runOnce(env, 'gizmo');
    assert.equal(r.code, 0, r.out);
    assert.equal(state.sweepHits, 1, 'the early sweep read is plain get: a refusal is asked once, never retried');
    assert.ok(state.notesHits >= 2, `the page notes read was retried after its 503 (hits ${state.notesHits})`);
    assert.deepEqual(fs.readFileSync(sleepLog, 'utf8').trim().split('\n'), ['2000'], 'the page retry waited 2s via the injected sleep');
    assert.ok(r.out.includes('[#2671] GET /api/memories?owner=gizmo&limit=50&tag=agent-memory: try 2 succeeded after waiting 2000ms'),
      'the retry success is logged with try, total wait and path only');
    assert.ok(!r.out.includes('GIZMO-NOTE-2671-R7'), 'the returned note body is never logged');
    assert.ok(v.calls.length >= 1, 'the model was called: ' + r.out);
    const page = v.calls.at(-1).messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
    assert.match(page, /GIZMO-NOTE-2671-R7/, 'the notes reached the page after the retry');
  } finally {
    await px.stop(); await v.stop(); await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
