/**
 * #2811 — THE REAL RUNNER SAYS WHAT ITS SEAT IS DOING. A real board (real graph, real seat keys), the real
 * scripts/guest-once.mjs, and a fake model the test holds open, so the room can be read while a turn runs.
 *
 *   J1 waiting → working (with a second message waiting) → that message still waiting → answered → nothing waiting
 *   J2 a turn that fails ends too: the model call dies, "working" goes with it, and the room says the last answer failed
 *   J3 a runner that is killed: "working" goes within 30 seconds of its last report, it is "lost" and never quiet, and the
 *      next run clears it
 *   J4 a private chat: the room's answer is the same bytes before, during and after; the seat's page says working
 *   J5 a board that never answers a report: the seat's answer is posted all the same, without waiting for it
 *   J6 no key, or a board without the route: the runner works as it did
 *   J7 a seat that gets every room post (channel mode): working, then nothing waiting; and its private chat stays private
 *   J8 on hold, and stopped on its budget
 *   J10 writing notes: said in the room after a room turn; after a private turn only the seat's page says it
 *   J9 a private turn that fails: the room's answer is the same bytes
 *   J11 to J13 (#1228) a model behind a gate that holds the call: waiting for the model, then working; a private wait is
 *      only on the seat's page; notes that wait say so; and a gate that never answers holds nothing up
 *   J15, J16 (#1228) a model that never answers ends in the run's own time; notes that don't fit in it wait for a later run
 *   J17, J18 (#1228) a board that stops answering: the run ends itself, before its lock can be taken; and a run that is still
 *      there keeps its lock, however old
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { mintToken, hashToken } from '../core/credentials.mjs';
import { LOST_MS } from '../core/seat-now.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const T = { skip: SKIP, timeout: 300_000 };
const RUNNER = new URL('../scripts/guest-once.mjs', import.meta.url).pathname;
const ISO = (h) => new Date(Date.now() + h * 3600_000).toISOString();

function listen(handler) {
  const srv = http.createServer(handler);
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ base: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }) })));
}
const until = async (what, f, ms = 60_000) => {
  const end = Date.now() + ms; let last;
  while (Date.now() < end) { last = await f(); if (last) return last; await new Promise((r) => setTimeout(r, 100)); }
  assert.fail(`never happened: ${what}`);
};

async function withBoard({ agent = {}, chatBox = false, patch = {}, gate = false } = {}, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nowr-2811-')); const store = tmpStore('nowr-2811-store-');
  const tok = { ada: mintToken(), pip: mintToken() };
  const file = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text, { mode: 0o600 }); return f; };
  const roster = file('roster.json', JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, pip: { name: 'Pip', glyph: 'p', color: '#c4a07c' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
  const tokens = file('seat-tokens.json', JSON.stringify({ seats: Object.fromEntries(Object.entries(tok).map(([s, t]) => [s, { credentials: [{ tokenHash: hashToken(t), scope: s === 'ada' ? 'admin' : 'act', issuedAt: ISO(-1), expiresAt: ISO(24), issuedBy: 'test' }] }])) }));
  const dsid = `nowr-2811-${process.pid}-${Date.now()}`; const kids = new Set();
  let exec, rest, model, px;
  const held = []; const ctl = { hold: false, holdNotes: false, long: false, now: 'pass', reports: [], queue: { running: null, queue: [] }, asked: 0 }; const notes = [];
  try {
    exec = await startExecutor({ store, datasetId: dsid, create: true });
    rest = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_ROSTER_FILE: roster, SCRUM_SEAT_TOKENS: tokens, SCRUM_AUTH: '', SCRUM_DATA_DIR: fs.mkdtempSync(path.join(dir, 'data-')),
      SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1', SCRUM_GRAPH_UNIT_LOGBORN: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1' } });
    model = await listen((req, res) => {
      if (req.url === '/gate/health') { ctl.asked++; if (ctl.queue === 'hang') return; res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(ctl.queue)); }
      const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => {
        const writer = /You are writing one short entry/.test(String(JSON.parse(Buffer.concat(chunks)).messages?.[0]?.content ?? ''));
        const content = writer ? '- ada asked and was answered (turn 1)' : ctl.long ? `REPLY: here ${'y'.repeat(2400)}` : 'REPLY: here';
        const answer = () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } })); };
        if (writer && ctl.holdNotes) notes.push(answer); else if (ctl.hold) held.push({ answer, die: () => req.socket.destroy() }); else answer();
      });
    });
    // the runner's board: its status reports are recorded, and can be left without an answer or without a route
    px = await listen((req, res) => {
      const chunks = []; req.on('data', (c) => chunks.push(c));
      if (ctl.stuck && req.url.startsWith('/api/conversations')) { ctl.stuck++; return; }   // a board that takes the read and never answers
      req.on('end', async () => {
        const data = chunks.length ? Buffer.concat(chunks) : undefined;
        if (req.method === 'POST' && req.url === '/api/seats/pip/now') {
          ctl.reports.push(JSON.parse(data));
          if (ctl.now === 'hang') return;
          if (ctl.now === 'missing') { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{"error":"no such route"}'); }
        }
        const h = Object.fromEntries(['content-type', 'authorization', 'user-agent'].filter((k) => req.headers[k]).map((k) => [k, req.headers[k]]));
        try {
          const r = await fetch(new URL(req.url, rest.baseUrl), { method: req.method, headers: h, body: data });
          const out = Buffer.from(await r.arrayBuffer()); const total = r.headers.get('x-total-count');
          res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json', ...(total ? { 'x-total-count': total } : {}) }); res.end(out);
        } catch { res.destroy(); }
      });
    });
    const api = async (method, p, payload, seat = 'ada') => {
      const r = await fetch(`${rest.baseUrl}${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${tok[seat]}` }, body: payload === undefined ? undefined : JSON.stringify(payload), signal: AbortSignal.timeout(40_000) });
      const text = await r.text(); return { status: r.status, text, body: text ? JSON.parse(text) : null };
    };
    const made = await api('POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model: { model: 'fake', protocol: 'openai-completions', baseUrl: gate ? `${model.base}/pip/v1` : model.base }, residency: 'guest', by: 'ada', ...agent });
    assert.equal(made.status, 201, made.text);
    if (chatBox) { const x = await api('PATCH', '/api/agents/pip', { by: 'ada', chatBox: true, ...patch }); assert.equal(x.status, 200, x.text); }
    const stateFile = path.join(dir, 'pip.state.json');
    const env = { SCRUM_BOARD_URL: px.base, SCRUM_GUEST_STATE_FILE: stateFile, SCRUM_SEAT_TOKEN_FILE: file('pip.token', tok.pip),
      ...(gate ? { SCRUM_MODEL_ADDRESSES_FILE: file('models.json', JSON.stringify({ addresses: [{ url: model.base, queueAt: '/gate/health' }] })) } : {}) };
    const start = (more = {}) => {
      const p = spawn(process.execPath, [RUNNER, '--seat', 'pip'], { env: { ...process.env, ...env, ...more }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { out += c; }); kids.add(p);
      const done = new Promise((r) => p.on('close', (code) => { kids.delete(p); r({ code, out }); }));
      return { p, done };
    };
    const run = async (more) => { const r = await start(more).done; assert.equal(r.code, 0, r.out); return r; };
    return await body({ lock: `${stateFile}.lock`,
      ctl, held, notes, start, run, stateFile, api,
      roomText: async () => (await api('GET', '/api/seats/now')).text,
      room: async () => (await api('GET', '/api/seats/now')).body.seats.pip ?? null,
      page: async () => (await api('GET', '/api/seats/pip/now')).body.now,
      say: async (text) => { const r = await api('POST', '/api/conversations', { author: 'ada', body: text }); assert.equal(r.status, 201, r.text); return r.body; },
      line: async (text) => { const r = await api('POST', '/api/seats/pip/chat', { by: 'ada', body: text }); assert.equal(r.status, 201, r.text); return r.body; },
      replies: async () => (await api('GET', '/api/conversations?author=pip&limit=50')).body.filter((m) => m.body === 'here').length,
    });
  } finally {
    for (const p of kids) p.kill('SIGKILL');
    if (px) await px.stop(); if (model) await model.stop(); if (rest) await rest.stop(); if (exec) await killExecutor(exec);
    for (const d of [dir, store]) fs.rmSync(d, { recursive: true, force: true });
  }
}

test('#2811 J1 waiting, working, one more waiting, answered', T, () => withBoard({}, async (b) => {
  await b.run(); assert.equal((await b.room()).state, 'quiet', 'an idle run says there is nothing');
  const first = await b.say('hello @pip');
  let v = await b.room(); assert.equal(v.state, 'waiting'); assert.equal(v.since, first.createdAt);
  b.ctl.hold = true; const r = b.start();
  v = await until('working', async () => { const x = await b.room(); return x.state === 'working' ? x : null; });
  assert.equal(v.waiting, 0, 'the message it is answering no longer waits'); assert.ok(Date.parse(v.since) >= Date.parse(first.createdAt) - 1000);
  assert.equal(v.about, first.createdAt, 'which message'); assert.deepEqual(await b.page(), await b.room());
  const second = await b.say('and another @pip');
  v = await b.room(); assert.equal(v.state, 'working'); assert.equal(v.waiting, 1); assert.equal(v.waitingSince, second.createdAt);
  await until('the model is asked', () => b.held.length); b.held.shift().answer(); assert.equal((await r.done).code, 0);
  v = await b.room(); assert.equal(v.state, 'waiting'); assert.equal(v.since, second.createdAt);
  b.ctl.hold = false; await b.run(); assert.equal(await b.replies(), 2);
  assert.equal((await b.room()).state, 'quiet');
}));

test('#2811 J2 a turn whose model call dies is over too, and the room says the last answer failed', T, () => withBoard({ chatBox: true }, async (b) => {
  let v;
  await b.run(); await b.say('hello @pip'); b.ctl.hold = true; const r = b.start();
  await until('working', async () => (await b.room()).state === 'working'); await until('the model is asked', () => b.held.length);
  while (!r.over) { const h = b.held.shift(); if (h) h.die(); r.over = await Promise.race([r.done.then(() => true), new Promise((x) => setTimeout(() => x(false), 100))]); }
  assert.equal(await b.replies(), 0, 'the control: it did not answer');
  v = await b.room(); assert.equal(v.state, 'failed'); assert.ok(Math.abs(Date.now() - Date.parse(v.since)) < 60_000); assert.equal((await b.page()).state, 'failed');
  await b.run(); assert.equal((await b.room()).state, 'failed', 'the next idle run says it still');
  await b.line('a private line'); b.ctl.hold = false; await b.run(); assert.equal((await b.room()).state, 'failed', 'a private turn does not take it away');
  await b.say('again @pip'); await b.run(); assert.equal(await b.replies(), 1); assert.equal((await b.room()).state, 'quiet');
}));

test('#2811 J3 a runner that is killed: not working, not quiet, and the next run clears it', T, () => withBoard({}, async (b) => {
  await b.run(); await b.say('hello @pip'); b.ctl.hold = true; const r = b.start();
  await until('a beat after the first report', () => b.ctl.reports.filter((x) => x.state === 'working').length >= 2, 40_000);
  r.p.kill('SIGKILL'); const killed = Date.now(); await r.done;
  assert.equal((await b.room()).state, 'working', 'the board cannot know yet');
  const v = await until('it stops saying working', async () => { const x = await b.room(); return x.state !== 'working' ? x : null; }, LOST_MS + 5000);
  assert.equal(v.state, 'lost'); assert.ok(Date.now() - killed <= LOST_MS + 5000); assert.equal((await b.page()).state, 'lost');
  // a killed run leaves its lock, and the next one starts when that is ten minutes old: here it is taken away
  fs.rmSync(`${b.stateFile}.lock`, { recursive: true, force: true }); b.ctl.hold = false; await b.run();
  assert.equal((await b.room()).state, 'quiet'); assert.equal(await b.replies(), 1);
}));

async function privateTurn(b) {
  await b.run(); const was = await b.roomText(); assert.match(was, /"quiet"/);
  await b.line('a quiet question'); assert.equal(await b.roomText(), was, 'a private line is no room message');
  b.ctl.hold = true; b.ctl.reports.length = 0; const r = b.start();
  await until('the page says working', async () => (await b.page()).state === 'working'); await until('the model is asked', () => b.held.length);
  await until('a beat', () => b.ctl.reports.filter((x) => x.origin === 'private').length >= 2, 40_000);
  assert.equal(await b.roomText(), was, 'during the private turn');
  b.held.shift().answer(); assert.equal((await r.done).code, 0);
  assert.equal(await b.roomText(), was, 'after it'); assert.equal((await b.page()).state, 'quiet'); assert.equal(await b.replies(), 0, 'the control: the room got no reply');
}
test('#2811 J4 a private chat changes nothing in the room\'s answer', T, () => withBoard({ chatBox: true }, privateTurn));

test('#2811 J5 a board that never answers a report does not hold the seat\'s answer up', T, () => withBoard({}, async (b) => {
  await b.run(); await b.say('hello @pip'); b.ctl.now = 'hang'; b.ctl.hold = true; const r = b.start();
  await until('the model is asked', () => b.held.length); assert.ok(b.ctl.reports.length >= 2, 'the control: a report is open');
  b.held.shift().answer(); await until('the reply is posted', async () => (await b.replies()) === 1, 2500);
  assert.equal((await r.done).code, 0);
}));

test('#2811 J6 no key, or a board without the route: it answers as before, and says so at most once', T, () => withBoard({}, async (b) => {
  await b.say('hello @pip'); await b.run({ SCRUM_SEAT_TOKEN_FILE: '' }); assert.equal(await b.replies(), 1); assert.equal(b.ctl.reports.length, 0);
  b.ctl.now = 'missing'; await b.say('again @pip'); const r = await b.run(); assert.equal(await b.replies(), 2); assert.equal(b.ctl.reports.length, 1);
  assert.equal(r.out.split('#2811').length - 1, 1);
}));

test('#2811 J7 a seat that gets every room post, and its private chat', T, () => withBoard({ agent: { deliveryMode: 'channel' }, chatBox: true }, async (b) => {
  await privateTurn(b); b.ctl.hold = false;
  const p = await b.say('hello @pip'); assert.equal((await b.room()).state, 'waiting');
  const offered = await b.api('POST', '/api/deliveries', { to: 'pip', conversation: p.id, source: 'fanout', by: 'board' }); assert.ok([200, 201].includes(offered.status), offered.text);
  b.ctl.hold = true; b.held.length = 0; const r = b.start();
  await until('working', async () => (await b.room()).state === 'working'); assert.equal((await b.room()).waiting, 0);
  await until('the model is asked', () => b.held.length); b.held.shift().answer(); assert.equal((await r.done).code, 0);
  assert.equal(await b.replies(), 1); assert.equal((await b.room()).state, 'quiet');
}));

test('#2811 J9 a private turn that fails: the page says so by going idle, and the room\'s answer is the same bytes', T, () => withBoard({ chatBox: true }, async (b) => {
  await b.run(); const was = await b.roomText(); await b.line('a quiet question'); b.ctl.hold = true; const r = b.start();
  await until('the page says working', async () => (await b.page()).state === 'working'); await until('the model is asked', () => b.held.length);
  while (!r.over) { const h = b.held.shift(); if (h) h.die(); assert.equal(await b.roomText(), was); r.over = await Promise.race([r.done.then(() => true), new Promise((x) => setTimeout(() => x(false), 100))]); }
  assert.equal(await b.roomText(), was); assert.equal((await b.page()).state, 'quiet'); b.ctl.hold = false; await b.run(); assert.equal(await b.roomText(), was);
}));

test('#2811 J8 on hold, and stopped on its budget, with the message still waiting', T, () => withBoard({ agent: { budgetPerDay: 1 } }, async (b) => {
  await b.run(); const st = JSON.parse(fs.readFileSync(b.stateFile, 'utf8')); const resets = ISO(2);
  await b.say('hello @pip');
  fs.writeFileSync(b.stateFile, JSON.stringify({ ...st, failureEpisode: { holdUntil: ISO(0.5), resetAround: resets, holdKind: 'plan' } })); await b.run();
  let v = await b.room(); assert.equal(v.state, 'on-hold'); assert.equal(v.until, resets); assert.equal(v.waiting, 1);
  const { failureEpisode: _f, ...rest } = JSON.parse(fs.readFileSync(b.stateFile, 'utf8')); fs.writeFileSync(b.stateFile, JSON.stringify(rest));
  const spent = await b.api('POST', '/api/model-calls', { agent: 'pip', model: 'fake', ok: true, at: new Date().toISOString(), cost: 5, requestId: `nowr-2811-${process.pid}-spend`, by: 'pip' }, 'pip'); assert.equal(spent.status, 201, spent.text);
  await b.run(); v = await b.room();
  assert.equal(v.state, 'stopped', JSON.stringify(v)); assert.equal(v.waiting, 1); assert.equal(new Date(v.until).getUTCHours(), 0, 'midnight UTC, when the day starts again');
  assert.equal(await b.replies(), 0);
}));

test('#2811 J10 writing notes: the room is told after a room turn, and only the seat\'s page after a private one', T, () => withBoard({ chatBox: true, agent: { contextPolicy: 'artifact-only' }, patch: { chatBudgetTokens: 4000, entriesSince: '2026-01-01T00:00:00.000Z' } }, async (b) => {
  // long answers fill the seat's chat, and then the wake that answered writes its notes: `ask` until one does
  const untilNotes = async (ask, during = async () => {}) => {
    b.ctl.long = true; b.ctl.holdNotes = true;
    for (let i = 1; i <= 12; i++) {
      await ask(i); const r = b.start(); let over = false; r.done.then(() => { over = true; });
      await until('the wake ends or writes its notes', async () => { await during(); return over || b.notes.length; });
      if (b.notes.length) return async () => { b.ctl.holdNotes = false; b.notes.shift()(); assert.equal((await r.done).code, 0); };
    }
    assert.fail('no notes were ever due');
  };
  await b.run();
  let finish = await untilNotes((i) => b.say(`@pip question ${i}`));
  let v = await until('the room says notes', async () => { const x = await b.room(); return x.state === 'notes' ? x : null; }); assert.equal(v.waiting, 0);
  const next = await b.say('and one more @pip'); v = await b.room();
  assert.equal(v.state, 'notes', 'why the message is not picked up yet'); assert.equal(v.waiting, 1); assert.equal(v.waitingSince, next.createdAt);
  await finish(); assert.equal((await b.room()).state, 'waiting');
  while ((await b.room()).state !== 'quiet') await b.run();

  const was = await b.roomText(); const same = async () => assert.equal(await b.roomText(), was);
  finish = await untilNotes((i) => b.line(`a quiet question ${i}`), same);
  await until('the page says notes', async () => (await b.page()).state === 'notes'); await same();
  await finish(); await same();
}));

const held = (s) => ({ running: null, queue: [{ job: 'pip', waiting_s: s }] }); const RUNNING = { running: 'pip', queue: [] };
test('#1228 J11 the model is busy with something else: the room and the page say so, and then that it works', T, () => withBoard({ gate: true }, async (b) => {
  await b.run(); assert.equal(b.ctl.asked, 0, 'no call, no question to the gate');
  const first = await b.say('hello @pip'); b.ctl.hold = true; b.ctl.queue = held(0); const r = b.start();
  await until('the model is asked', () => b.held.length); const asked = Date.now();
  let v = await until('waiting for the model', async () => { const x = await b.room(); return x.state === 'model' ? x : null; }, 30_000);
  assert.ok(Date.now() - asked < 30_000); assert.ok(Math.abs(Date.parse(v.since) - asked) < 30_000);
  assert.equal(v.about, first.createdAt); assert.equal(v.doing, 'working'); assert.deepEqual(await b.page(), await b.room());
  b.ctl.queue = RUNNING; v = await until('working', async () => { const x = await b.room(); return x.state === 'working' ? x : null; }, 30_000);
  b.held.shift().answer(); assert.equal((await r.done).code, 0); assert.equal(await b.replies(), 1); assert.equal((await b.room()).state, 'quiet');
}));

test('#1228 J12 a private wait is on the seat\'s page only: the room\'s answer is the same bytes', T, () => withBoard({ gate: true, chatBox: true }, async (b) => {
  await b.run(); const before = await b.roomText();
  await b.line('between us'); b.ctl.hold = true; b.ctl.queue = held(0); const r = b.start();
  await until('the page says it waits for the model', async () => { assert.equal(await b.roomText(), before); return (await b.page()).state === 'model'; }, 30_000);
  b.ctl.queue = RUNNING; await until('the page says working', async () => { assert.equal(await b.roomText(), before); return (await b.page()).state === 'working'; }, 30_000);
  b.held.shift().answer(); assert.equal((await r.done).code, 0); assert.equal(await b.roomText(), before); assert.equal((await b.page()).state, 'quiet');
}));

test('#1228 J13 a gate that never answers: the answer is posted all the same, and nothing is claimed', T, () => withBoard({ gate: true }, async (b) => {
  await b.run(); await b.say('hello @pip'); b.ctl.hold = true; b.ctl.queue = 'hang'; const r = b.start();
  await until('the gate is asked', () => b.ctl.asked > 0); assert.equal((await b.room()).state, 'working');
  b.held.shift().answer(); await until('the reply is posted', async () => (await b.replies()) === 1, 10_000);
  assert.equal((await r.done).code, 0); assert.ok(b.ctl.reports.every((x) => x.modelSince === undefined));
}));

test('#1228 J14 notes that wait for the model say so', T, () => withBoard({ gate: true, agent: { contextPolicy: 'artifact-only' }, patch: { chatBudgetTokens: 4000, entriesSince: '2026-01-01T00:00:00.000Z' }, chatBox: true }, async (b) => {
  await b.run(); b.ctl.long = true; b.ctl.holdNotes = true; b.ctl.queue = RUNNING; let r;
  for (let i = 1; i <= 12 && !b.notes.length; i++) {   // long answers fill the seat's chat, and then a wake writes its notes
    await b.say(`@pip question ${i}`); r = b.start(); let over = false; r.done.then(() => { over = true; });
    await until('the wake ends or writes its notes', () => over || b.notes.length);
  }
  assert.equal(b.notes.length, 1, 'the control: notes were due'); b.ctl.queue = held(0);
  const v = await until('the notes wait for the model', async () => { const x = await b.room(); return x.state === 'model' ? x : null; }, 30_000); assert.equal(v.doing, 'notes');
  b.ctl.queue = RUNNING; await until('the notes are being written', async () => (await b.room()).state === 'notes', 30_000);
  b.ctl.holdNotes = false; b.notes.shift()(); assert.equal((await r.done).code, 0); assert.equal((await b.room()).state, 'quiet');
}));

test('#1228 J15 a model that never answers: the run ends in its own time, and the room is told how long it waited', T, () => withBoard({ gate: true }, async (b) => {
  await b.run(); await b.say('hello @pip'); b.ctl.hold = true; const r = await b.start({ SCRUM_GUEST_RUN_MS: '70000' }).done;   // ten seconds for the model
  assert.equal(r.code, 0, r.out); assert.equal(b.held.length, 1, 'the control: it was asked'); assert.equal(await b.replies(), 0);
  const line = (await b.api('GET', '/api/conversations?author=pip&limit=50')).body.map((m) => m.body).find((x) => /model call failed/.test(x)) ?? '';
  assert.match(line, /no answer from the model after \d+ s, its waiting included \(limit \d+ s\)/); assert.equal((await b.room()).state, 'failed');
}));

test('#1228 J16 notes that might not end before the run must are left for a later run', T, () => withBoard({ gate: true, agent: { contextPolicy: 'artifact-only' }, patch: { chatBudgetTokens: 4000, entriesSince: '2026-01-01T00:00:00.000Z' }, chatBox: true }, async (b) => {
  await b.run(); b.ctl.long = true; b.ctl.holdNotes = true; let out = '';
  for (let i = 1; i <= 12 && !/no-time-left/.test(out); i++) {
    await b.say(`@pip question ${i}`); const r = await b.start({ SCRUM_GUEST_RUN_MS: '330000' }).done; assert.equal(r.code, 0, r.out); out = r.out;   // 270 s, and notes may take 290
  }
  assert.match(out, /no-time-left/); assert.equal(b.notes.length, 0, 'the model was not asked for them');
  b.ctl.holdNotes = false; await b.say('@pip one more'); const next = await b.run(); assert.doesNotMatch(next.out, /no-time-left/);
}));

test('#1228 J17 a board that never answers: the run ends itself, its lock goes, and the next run answers', T, () => withBoard({}, async (b) => {
  await b.run(); await b.say('hello @pip'); b.ctl.stuck = 1;
  const r = await b.start({ SCRUM_GUEST_RUN_MS: '13000' }).done; assert.ok(b.ctl.stuck > 1, 'the control: a read was left without an answer'); b.ctl.stuck = 0;
  assert.equal(r.code, 1, r.out); assert.match(r.out, /did not finish in \d+ s and ended itself/); assert.equal(fs.existsSync(b.lock), false);
  assert.equal(await b.replies(), 0); assert.equal((await b.run()).code, 0); assert.equal(await b.replies(), 1);
}));

test('#1228 J18 a run that is still there keeps its lock however old it is, and removes no other run\'s', T, () => withBoard({}, async (b) => {
  await b.run(); await b.say('hello @pip'); b.ctl.hold = true; const first = b.start(); await until('the model is asked', () => b.held.length === 1);
  const file = `${b.lock}/holder.json`; const mine = JSON.parse(fs.readFileSync(file, 'utf8')); const old = new Date(Date.now() - 11 * 60_000).toISOString();
  fs.writeFileSync(file, JSON.stringify({ ...mine, at: old })); const second = await b.run();
  assert.match(second.out, /lock held by another run/); assert.equal(b.held.length, 1, 'the message was not taken up a second time');
  fs.writeFileSync(file, JSON.stringify({ pid: 1, at: old, id: 'another run' })); b.held[0].answer(); assert.equal((await first.done).code, 0); assert.equal(await b.replies(), 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).id, 'another run');
}));
