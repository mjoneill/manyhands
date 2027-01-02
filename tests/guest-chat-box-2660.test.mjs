/**
 * #2660 — THE RUNNER, END TO END: a line written to a guest on its page wakes it with no @mention, and the answer goes
 * back to the chat only. The real scripts/guest-once.mjs, a real board on a real executor, and a fake model.
 *
 *   G1  A LINE WAKES THE SEAT, NO @: the wake says where the reply goes (the chat, not the room), that the room has not seen
 *       it, who can read it, that NO_REPLY works here, and that notes and the desk are open to the room. The reply settles the
 *       line in the chat; the room list carries neither; the call row names the chat reply as what it produced.
 *   G2  THREE QUICK LINES ARE ONE WAKE: all three are handed together, and the one reply settles all three.
 *   G3  NO_REPLY IS A CHOSEN SILENCE: the line reads `silent`, nothing is written to the chat or the room.
 *   G4  AN EMPTY ANSWER IS A FAILED TRY, never a choice: tries 1, still waiting; the third closes it; the room is never told.
 *   G5  A MODEL ERROR IS A TRY; A MODEL THAT IS DOWN IS NOT: a 400 counts, an unreachable model does not.
 *   G6  CHAT COMES FIRST, AND THE ROOM IS NOT STARVED: with a line and a mention waiting, the first run answers the line and
 *       the next answers the mention.
 *   G7  THE NEXT WAKE IS TOLD, IN THE BOARD'S VOICE: in a conversation, a line the seat chose silence on comes back as the
 *       board's user-role line ("you chose not to reply…"), the seat's own NO_REPLY never appears, and the line is not
 *       handed again as new.
 *   G9  A CLOSED LINE IS SAID ONCE, AS NOT A CHOICE: after three failed tries, the next wake's history carries the board's
 *       "couldn't be answered after 3 tries" after the line, never "you chose", and the line is not handed again as new.
 *   G8  NO CHAT TEXT ON THIS MAC'S LOGS: the run's output carries neither the line nor the reply, and a call row the board
 *       refuses is written to the local ledger without the reply text.
 *
 *   G10 A PRIVATE DRAFT STAYS PRIVATE: a chat wake that writes a draft and then NO_REPLY keeps nothing in this Mac's withheld
 *       files, and the next ROOM wake is never handed it to publish.
 *   G11 A CHAT FAILURE IS NOT THE ROOM'S EPISODE: it records no failure notice, so the room's next failure is still said in
 *       the room, and no "works again" is posted for failures the room never heard of.
 *   G12 AFTER A WAKE THAT USED NO TRY, THE ROOM GOES FIRST: a line the model keeps answering 503 to cannot hold the room off.
 *
 * The seat is `resident`, as both live seats are (the review found the resident-only paths the `guest` runs never reach).
 *
 * Without a python with pyoxigraph the rows are SKIPPED, and a skip is NOT a pass.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const ROSTER_FILE = path.join(os.tmpdir(), `g2660-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, pip: { name: 'Pip', glyph: 'p', color: '#c4a07c' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
after(() => { try { fs.unlinkSync(ROSTER_FILE); } catch { /* gone */ } });

async function api(base, method, p, body) {
  const r = await fetch(`${base}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(40000) });
  const text = await r.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: r.status, body: json, text };
}
function listen(handler) {
  const srv = http.createServer(handler);
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, base: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }) })));
}
// The fake model: `say` is the next answer's text, `status` a refusal to send instead.
async function vendor() {
  const calls = []; const ctl = { say: 'REPLY: here', status: 200 };
  const v = await listen((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      calls.push(JSON.parse(raw));
      res.setHeader('content-type', 'application/json');
      if (ctl.status !== 200) { res.statusCode = ctl.status; return res.end(JSON.stringify({ error: { message: 'bad request' } })); }
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: ctl.say }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } }));
    });
  });
  return { ...v, calls, ctl };
}
async function proxy(target, ctl) {
  return listen((req, res) => {
    if (ctl.refuseCalls && req.method === 'POST' && req.url.startsWith('/api/model-calls')) { res.writeHead(503, { 'content-type': 'application/json' }); return res.end('{"error":"refused for the test"}'); }
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const r = await fetch(new URL(req.url, target), { method: req.method, headers: { 'content-type': req.headers['content-type'] || 'application/json' }, body });
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json' });
      res.end(Buffer.from(await r.arrayBuffer()));
    });
  });
}
function runOnce(env, seat) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', seat], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}
const handedText = (call) => (call.messages || []).map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');

async function withBoard(body, { conversation = false, channel = false } = {}) {
  const dsid = `g2660-${process.pid}-${Date.now()}`;
  const store = tmpStore('g2660-store-');
  let exec = null, srv = null, v = null, px = null, dir = null;
  const ctl = { refuseCalls: false };
  try {
    exec = await startExecutor({ store, datasetId: dsid, create: true });
    srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' } });   // call rows in the graph, as in production
    v = await vendor();
    px = await proxy(srv.baseUrl, ctl);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g2660-'));
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.base };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model, residency: 'resident', by: 'ada' })).status, 201);   // #2660 review: the live seats are resident, which has code of its own
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { by: 'ada', chatBox: true, ...(conversation ? { chatBudgetTokens: 4000 } : {}), ...(channel ? { deliveryMode: 'channel' } : {}) })).status, 200);
    const stateFile = path.join(dir, 'pip.state.json');
    const env = { SCRUM_BOARD_URL: px.base, SCRUM_GUEST_STATE_FILE: stateFile };
    const line = async (text) => { const r = await api(srv.baseUrl, 'POST', '/api/seats/pip/chat', { by: 'ada', body: text }); assert.equal(r.status, 201, r.text); return r.body.id; };
    const chat = async () => (await api(srv.baseUrl, 'GET', '/api/seats/pip/chat')).body.messages;
    const state = async (id) => (await chat()).find((m) => m.id === id);
    const run = async () => { const r = await runOnce(env, 'pip'); assert.equal(r.code, 0, r.err + r.out); return r; };
    return await body({ base: srv.baseUrl, v, env, ctl, line, chat, state, run, stateFile, dir });
  } finally {
    if (px) await px.stop(); if (v) await v.stop(); if (srv) await srv.stop(); if (exec) await killExecutor(exec);
    fs.rmSync(store, { recursive: true, force: true }); if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}
const roomHas = async (base, needle) => (await api(base, 'GET', '/api/conversations?limit=200')).text.includes(needle);

test('G1 A LINE WAKES THE SEAT with no @, says where the reply goes, and the reply lands in the chat only', { skip: SKIP, timeout: 240000 }, () => withBoard(async ({ base, v, line, chat, state, run }) => {
  v.ctl.say = 'REPLY: hello from the chat';
  const id = await line('a quiet question for pip');
  await run();
  assert.equal(v.calls.length, 1, 'the line woke the seat: no @mention needed');
  const handed = handedText(v.calls[0]);
  assert.match(handed, /a quiet question for pip/, 'the line is handed');
  assert.match(handed, /reply goes to this chat/i, 'where the reply goes');
  assert.match(handed, /room has not seen/i, 'that the room has not seen it');
  assert.match(handed, /who can read/i, 'who can read it');
  assert.match(handed, /NO_REPLY/, 'that NO_REPLY works here');
  assert.match(handed, /notes you keep and your desk can be read by the room/i, 'that notes and the desk are open to the room');
  const s = await state(id);
  assert.equal(s.state, 'replied', 'the line is settled');
  const reply = (await chat()).find((m) => m.id === s.settledBy);
  assert.equal(reply.body, 'hello from the chat', 'the reply is in the chat, without the marker');
  assert.equal(reply.author, 'pip');
  assert.ok(!(await roomHas(base, 'hello from the chat')) && !(await roomHas(base, 'a quiet question')), 'the room carries neither');
  const calls = (await api(base, 'GET', '/api/model-calls?agent=pip&limit=5')).body.calls;
  assert.equal(calls[0].producedPost, reply.id, 'the call row names the chat reply as what it produced');
  assert.equal(calls[0].wake.kind, 'chat');
}));

test('G2 THREE QUICK LINES ARE ONE WAKE, and one reply settles all three', { skip: SKIP, timeout: 240000 }, () => withBoard(async ({ v, line, state, run }) => {
  const ids = [await line('first line'), await line('second line'), await line('third line')];
  await run();
  assert.equal(v.calls.length, 1, 'one wake');
  const handed = handedText(v.calls[0]);
  for (const t of ['first line', 'second line', 'third line']) assert.match(handed, new RegExp(t));
  const states = await Promise.all(ids.map(state));
  assert.deepEqual(states.map((s) => s.state), ['replied', 'replied', 'replied']);
  assert.equal(new Set(states.map((s) => s.settledBy)).size, 1, 'by the one reply');
  await run();
  assert.equal(v.calls.length, 1, 'nothing is left to wake on');
}));

test('G3 NO_REPLY IS A CHOSEN SILENCE: silent, and nothing written anywhere', { skip: SKIP, timeout: 240000 }, () => withBoard(async ({ base, v, line, chat, state, run }) => {
  v.ctl.say = 'NO_REPLY';
  const id = await line('nothing to say to this');
  await run();
  assert.equal((await state(id)).state, 'silent');
  assert.equal((await chat()).length, 1, 'no reply was written to the chat');
  assert.ok(!(await roomHas(base, 'NO_REPLY')) && !(await roomHas(base, 'nothing to say to this')), 'and nothing in the room');
  await run();
  assert.equal(v.calls.length, 1, 'a settled line is not handed again');
}));

test('G4 AN EMPTY ANSWER IS A FAILED TRY; the third closes it; the room is never told', { skip: SKIP, timeout: 300000 }, () => withBoard(async ({ base, v, line, state, run }) => {
  v.ctl.say = '';
  const id = await line('this one gets nothing back');
  await run();
  let s = await state(id);
  assert.equal(s.state, 'waiting'); assert.equal(s.tries, 1, 'an empty answer is a try, not a choice');
  await run(); await run();
  s = await state(id);
  assert.equal(s.state, 'closed'); assert.equal(s.tries, 3);
  await run();
  assert.equal(v.calls.length, 3, 'a closed line is not handed again');
  const room = (await api(base, 'GET', '/api/conversations?limit=200')).body;
  assert.ok(!JSON.stringify(room).includes('pip'), `the room got no failure line: ${JSON.stringify(room).slice(0, 300)}`);
}));

test('G5 A MODEL ERROR IS A TRY; A MODEL THAT IS DOWN IS NOT', { skip: SKIP, timeout: 300000 }, () => withBoard(async ({ v, line, state, run }) => {
  v.ctl.status = 400;
  const id = await line('the model will refuse this');
  await run();
  assert.equal((await state(id)).tries, 1, 'a refusal the model will repeat is a try');
  await v.stop();   // the model is now unreachable
  await run();
  const s = await state(id);
  assert.equal(s.tries, 1, 'an unreachable model does not use a try');
  assert.equal(s.state, 'waiting');
}));

test('G6 CHAT COMES FIRST, and the room is not starved', { skip: SKIP, timeout: 240000 }, () => withBoard(async ({ base, v, line, state, run }) => {
  const m = await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@pip a room question' });
  assert.equal(m.status, 201);
  const id = await line('a chat question');
  await run();
  assert.match(handedText(v.calls[0]), /a chat question/, 'the first run answers the line');
  assert.equal((await state(id)).state, 'replied');
  await run();
  assert.equal(v.calls.length, 2, 'the next run woke again');
  assert.match(handedText(v.calls[1]), /a room question/, 'and answered the mention');
}));

test('G7 THE NEXT WAKE IS TOLD, in the board\'s voice, and the line is not handed as new', { skip: SKIP, timeout: 300000 }, () => withBoard(async ({ v, line, run }) => {
  v.ctl.say = 'REPLY: first answer';
  await line('an opening line');
  await run();
  v.ctl.say = 'NO_REPLY';
  await line('a line pip lets go');
  await run();
  v.ctl.say = 'REPLY: third';
  await line('a later line');
  await run();
  const last = v.calls[v.calls.length - 1];
  const handed = handedText(last);
  assert.match(handed, /an opening line/, 'the conversation carries the earlier turn');
  assert.match(handed, /a line pip lets go[\s\S]*you chose not to reply to this\. It's closed\./, 'the silenced line comes back with the board\'s line after it');
  const said = last.messages.filter((m) => m.role === 'assistant').map((m) => m.content).join('\n');
  assert.ok(!said.includes('NO_REPLY') && !handed.includes('NO_REPLY\n') , 'the seat\'s own NO_REPLY is never in its history');
  const boardLine = last.messages.find((m) => typeof m.content === 'string' && m.content.includes('you chose not to reply'));
  assert.equal(boardLine.role, 'user', 'the board\'s line is sent with the user role');
  const wakeMsg = last.messages[last.messages.length - 1].content;
  assert.match(wakeMsg, /a later line/);
  assert.doesNotMatch(wakeMsg, /a line pip lets go/, 'the settled line is not handed again as new');
}, { conversation: true }));

test('G8 NO CHAT TEXT ON THIS MAC\'S LOGS, and a refused call row is kept locally without the reply', { skip: SKIP, timeout: 240000 }, () => withBoard(async ({ v, ctl, line, run, stateFile, dir }) => {
  v.ctl.say = 'REPLY: a private answer, bluebird-7';
  ctl.refuseCalls = true;
  await line('a private line, quiet kestrel-3');
  const r = await run();
  const logs = r.out + r.err;
  assert.ok(!logs.includes('kestrel-3') && !logs.includes('bluebird-7'), `the run's output carries neither: ${logs.slice(0, 400)}`);
  const ledger = `${stateFile}.ledger.jsonl`;
  assert.ok(fs.existsSync(ledger), 'CONTROL: the refused row was written to the local ledger');
  const kept = fs.readFileSync(ledger, 'utf8');
  assert.ok(kept.includes('"chat"'), 'CONTROL: it is the chat wake\'s row');
  assert.ok(!kept.includes('bluebird-7') && !kept.includes('kestrel-3'), 'and it holds neither the reply nor the line');
  for (const f of fs.readdirSync(dir)) assert.ok(!fs.readFileSync(path.join(dir, f), 'utf8').includes('bluebird-7'), `${f} holds no reply text once it is sent`);
}));

test('G9 A CLOSED LINE IS SAID ONCE, as not a choice, and is not handed again', { skip: SKIP, timeout: 300000 }, () => withBoard(async ({ v, line, state, run }) => {
  v.ctl.say = '';
  const a = await line('a line that never gets through');
  await run(); await run(); await run();
  assert.equal((await state(a)).state, 'closed');
  v.ctl.say = 'REPLY: back again';
  await line('a fresh line');
  await run();
  const last = v.calls[v.calls.length - 1];
  const handed = handedText(last);
  assert.match(handed, /a line that never gets through[\s\S]*couldn't be answered after 3 tries\. It's closed\./, 'the board says it could not be answered');
  assert.doesNotMatch(handed, /you chose not to reply/, 'a failure is never called a choice');
  assert.equal((handed.match(/couldn't be answered/g) || []).length, 1, 'said once, at the try that closed it');
  assert.doesNotMatch(last.messages[last.messages.length - 1].content, /never gets through/, 'not handed again as new');
}, { conversation: true }));

test('G10 A PRIVATE DRAFT STAYS PRIVATE: nothing in the withheld files, and the next room wake is not handed it', { skip: SKIP, timeout: 240000 }, () => withBoard(async ({ base, v, line, run, dir }) => {
  await line('a private question');
  v.ctl.say = 'a private draft, osprey-3\n\nNO_REPLY';
  await run();
  for (const f of fs.readdirSync(dir)) assert.ok(!fs.readFileSync(path.join(dir, f), 'utf8').includes('osprey-3'), `${f} keeps no chat draft`);
  assert.equal((await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@pip a room question' })).status, 201);
  v.ctl.say = 'REPLY: a room answer';
  await run();
  const roomCall = v.calls.at(-1);
  assert.match(handedText(roomCall), /a room question/, 'CONTROL: this is the room wake');
  assert.ok(!handedText(roomCall).includes('osprey-3'), 'the room wake is never handed the private draft');
}));

test('G11 A CHAT FAILURE IS NOT THE ROOM\'S EPISODE: no notice recorded, and the room\'s own failure is still said', { skip: SKIP, timeout: 240000 }, () => withBoard(async ({ base, v, line, run, stateFile }) => {
  await line('a line that fails');
  v.ctl.status = 400;
  await run();
  const st = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {};
  assert.equal(st.failureEpisode ?? null, null, 'a chat failure opens no failure episode');
  assert.equal((await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@pip a room question' })).status, 201);
  // the chat line comes first; close it (two more failures) so the room wake runs
  await run(); await run();
  const before = (await api(base, 'GET', '/api/conversations?limit=200')).body;
  const mine = (list) => (Array.isArray(list) ? list : list.conversations).filter((m) => m.author === 'pip').length;
  await run();   // the room mention, failing the same way
  const after = (await api(base, 'GET', '/api/conversations?limit=200')).body;
  assert.equal(mine(after), mine(before) + 1, 'the room hears of the room\'s failure');
}));

test('G12 AFTER A CHAT WAKE THAT USED NO TRY, THE ROOM GOES FIRST on the next run', { skip: SKIP, timeout: 300000 }, () => withBoard(async ({ base, v, line, state, run }) => {
  assert.equal((await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@pip a room question' })).status, 201);
  const id = await line('a chat question');
  v.ctl.status = 503;
  await run();
  assert.match(handedText(v.calls.at(-1)), /a chat question/, 'CONTROL: the chat went first');
  assert.equal((await state(id)).tries, 0, 'a 503 used no try');
  v.ctl.status = 200; v.ctl.say = 'REPLY: a room answer';
  await run();
  assert.match(handedText(v.calls.at(-1)), /a room question/, 'the room goes first after a wake that used no try');
  assert.ok(!handedText(v.calls.at(-1)).includes('a chat question'));
  v.ctl.say = 'REPLY: a chat answer';
  await run();
  assert.match(handedText(v.calls.at(-1)), /a chat question/, 'and then the chat again');
  assert.equal((await state(id)).state, 'replied');
}));

// #2661 — the same settled line for ROOM wakes, end to end on the real runner: a room message the seat chose silence on
// stays in its conversation, said in the board's voice, on the next wake.
test('G13 (#2661) A ROOM MESSAGE THE SEAT CHOSE SILENCE ON IS STILL IN ITS CONVERSATION on the next wake, in the board\'s voice', { skip: SKIP, timeout: 240000 }, () => withBoard(async ({ base, v, run }) => {
  assert.equal((await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@pip a room question, heron-8' })).status, 201);
  v.ctl.say = 'NO_REPLY';
  await run();
  assert.match(handedText(v.calls.at(-1)), /heron-8/, 'CONTROL: the first wake was handed the message');
  assert.equal(await roomHas(base, 'NO_REPLY'), false, 'nothing was posted');
  assert.equal((await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@pip a second question' })).status, 201);
  v.ctl.say = 'REPLY: an answer';
  await run();
  const second = v.calls.at(-1);
  const all = handedText(second);
  assert.match(all, /a second question/, 'this is the second wake');
  assert.match(all, /heron-8/, 'the first message is still in sight');
  assert.ok(all.includes("you chose not to reply to this. It's closed."), 'said by the board');
  assert.ok(!(second.messages || []).some((m) => m.role === 'assistant' && /NO_REPLY/.test(String(m.content))), 'the seat\'s own NO_REPLY is never in its history');
}, { conversation: true }));

// #2661 review — a seat fed by deliveries: a failed try is handed over again, and the history must not call it closed.
test('G14 (#2661) A CHANNEL SEAT\'S FAILED TRY IS HANDED AGAIN, never shown as closed in its own history', { skip: SKIP, timeout: 240000 }, () => withBoard(async ({ base, v, run }) => {
  const msg = (await api(base, 'POST', '/api/conversations', { author: 'ada', body: 'a delivered question, robin-7' })).body;
  assert.equal((await api(base, 'POST', '/api/deliveries', { to: 'pip', conversation: msg.id, source: 'fanout', by: 'board' })).status, 201);
  v.ctl.status = 500;
  await run();
  assert.match(handedText(v.calls.at(-1)), /robin-7/, 'CONTROL: the first try was handed the message');
  const d1 = (await api(base, 'GET', `/api/deliveries?conversation=${encodeURIComponent(msg.id)}`)).body.deliveries[0];
  assert.equal(d1.state, 'failed', 'CONTROL: the try failed and the delivery is open again');
  v.ctl.status = 200; v.ctl.say = 'REPLY: answered';
  await run();
  const second = handedText(v.calls.at(-1));
  assert.equal((second.match(/robin-7/g) || []).length, 1, 'handed once, as the message to answer');
  assert.ok(!second.includes("didn't go through"), 'not also in the history as a failure');
  assert.ok(!/It's closed/.test(second));
}, { conversation: true, channel: true }));

test('G15 (#2661) A NOTE SAVED WITH NOTHING SAID SETTLES A DELIVERY: it is not handed over again', { skip: SKIP, timeout: 240000 }, () => withBoard(async ({ base, v, run }) => {
  const msg = (await api(base, 'POST', '/api/conversations', { author: 'ada', body: 'a delivered note, finch-3' })).body;
  assert.equal((await api(base, 'POST', '/api/deliveries', { to: 'pip', conversation: msg.id, source: 'fanout', by: 'board' })).status, 201);
  v.ctl.say = 'REMEMBER: finch-3 noted';
  await run();
  const n = v.calls.length;
  assert.match(handedText(v.calls.at(-1)), /finch-3/, 'CONTROL: the wake was handed the message');
  const d = (await api(base, 'GET', `/api/deliveries?conversation=${encodeURIComponent(msg.id)}`)).body.deliveries[0];
  assert.notEqual(d.state, 'failed', `settled, not failed: ${JSON.stringify(d.state)}`);
  assert.equal((await api(base, 'GET', '/api/deliveries?to=pip&open=1')).body.deliveries.length, 0, 'nothing open');
  await run();
  assert.equal(v.calls.length, n, 'not handed over again');
}, { channel: true }));

test('G16 (#2838) THINKING THAT ARRIVES IN FRONT OF THE ANSWER IS NOT POSTED in the chat, and no log or record holds it', { skip: SKIP, timeout: 240000 }, () => withBoard(async ({ base, v, line, chat, state, run }) => {
  const front = `quoting it in backticks. MUSING about ada.${['<', 'think>'].join('/')}`;   // the end tag is put together, never written out
  v.ctl.say = `${front}\n\nREPLY: only this`;
  const id = await line('a quiet question for pip');
  const r = await run();
  const s = await state(id); assert.equal(s.state, 'replied');
  assert.equal((await chat()).find((m) => m.id === s.settledBy).body, 'only this');
  const calls = await api(base, 'GET', '/api/model-calls?agent=pip&page=1&limit=10');
  assert.deepEqual(calls.body.calls.map((c) => c.anomalies), [[`thinking-cut-from-answer:${front.length}`]]);
  for (const text of [JSON.stringify(await chat()), calls.text, r.out + r.err]) assert.doesNotMatch(text, /MUSING/);
}));
