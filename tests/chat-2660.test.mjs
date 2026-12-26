/**
 * #2660 — A GUEST'S PERSONAL CHAT, THE ROUTES. Someone writes to a seat the board runs from its page; the seat's runner reads
 * what is waiting, answers into the chat, or records that it chose silence or failed a try. A chat message is never a room post.
 *
 *   H0  OFF IS A REFUSAL: with the small-kinds unit off, sending answers 400 CHAT_NEEDS_GRAPH, and nothing is kept anywhere.
 *   H1  SEND, THEN READ IT BACK: POST /api/seats/:seat/chat is 201; the seat's chat lists it as waiting; GET /api/chat/:id gives it.
 *   H2  WHO THE BOX CAN WRITE TO: refused for a seat with no agent record, a retired one, and a name nobody has; and for a
 *       missing `by` or an empty body. None of the refusals writes anything.
 *   H3  ONE ANSWER SETTLES THE BATCH: three lines, one reply naming all three: all three read `replied`, none is waiting. Only
 *       the seat answers in its own chat; naming a message that is not in this chat is refused.
 *   H4  OUTCOMES: a silent outcome reads `silent` and is not waiting; two failed tries leave it waiting with tries 2; the third
 *       closes it (`closed`, tries 3) and it is not waiting. Only the seat records an outcome.
 *   H5  FAIL LOUD: with the executor unreachable, sending and reading are 503, never a 201 or an empty chat.
 *   H7  A REPLY TAKEN OUT TAKES THE CALL ROW'S COPY: a call row recorded for a chat wake, whose producedPost is the chat reply,
 *       carries the reply text; after chat.redact on that message (the host action, run here through the executor), the row
 *       keeps its cost and no longer carries the text. Control: a call row for a room post is untouched by it.
 *   H8  NO COPY WHERE NOTHING CAN TAKE IT OUT: on a board that keeps call rows in the document (not production), a chat
 *       wake's row is kept without its reply text; a room wake's row keeps its text (the control).
 *   H6  THE SWITCH: a seat's box is off until it is turned on (chatBox): writing to it is 409 CHAT_BOX_OFF and writes nothing;
 *       turned on, the same write lands; turned off again, the seat can still answer what is already waiting.
 *
 * NOT COVERED, by name: the doors (chat-doors-2660.test.mjs), the runner (guest-chat-box-2660.test.mjs), the page.
 * Without a python with pyoxigraph the unit-on rows are SKIPPED, and a skip is NOT a pass.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { createGraphClient } from '../core/graph-client.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const ROSTER_FILE = path.join(os.tmpdir(), `c2660h-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
after(() => { try { fs.unlinkSync(ROSTER_FILE); } catch { /* gone */ } });
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(40000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const send = (base, seat, by, body, extra = {}) => api(base, 'POST', `/api/seats/${seat}/chat`, { by, body, ...extra });
const chatOf = (base, seat, q = '') => api(base, 'GET', `/api/seats/${seat}/chat${q}`);
const outcome = (base, seat, b) => api(base, 'POST', `/api/seats/${seat}/chat/outcomes`, b);
const agentOff = (base, seatKey) => api(base, 'POST', '/api/agents', { by: 'ada', seatKey, prompt: `You are ${seatKey}.`, name: seatKey, model: { model: 'm', protocol: 'openai-completions' }, residency: 'guest' });
// a seat with its box turned on: the card's "told before it's turned on" is a switch per seat (chatBox), off by default
const agent = async (base, seatKey) => {
  const a = await agentOff(base, seatKey);
  if (a.status !== 201) return a;
  const on = await api(base, 'PATCH', `/api/agents/${seatKey}`, { by: 'ada', chatBox: true });
  assert.equal(on.status, 200, on.text);
  assert.equal(on.body.chatBox, true);
  return a;
};

async function startProxy(execUrl) {
  const p = { down: false };
  p.server = http.createServer(async (req, res) => {
    if (p.off) { req.socket.destroy(); return; }
    const chunks = []; for await (const c of req) chunks.push(c);
    const fwd = { ...req.headers }; delete fwd.host; delete fwd['content-length']; delete fwd.connection;
    try { const f = await fetch(`${execUrl}${req.url}`, { method: req.method, headers: fwd, ...(req.method === 'POST' ? { body: Buffer.concat(chunks) } : {}) }); const t = await f.text(); res.statusCode = f.status; res.end(t); } catch { try { req.socket.destroy(); } catch { /* gone */ } }
  });
  await new Promise((r) => p.server.listen(0, '127.0.0.1', r)); p.url = `http://127.0.0.1:${p.server.address().port}`;
  p.close = () => new Promise((r) => { p.server.closeAllConnections?.(); p.server.close(() => r()); });
  return p;
}
async function unitOn(body, dsid = 'c2660h-test', extraEnv = {}) {
  const store = tmpStore('c2660h-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const proxy = await startProxy(exec.baseUrl);
  const rest = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: proxy.url, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1', ...extraEnv } });
  try { return await body({ base: rest.baseUrl, proxy, exec, dsid }); }
  finally { await rest.stop(); try { await proxy.close(); } catch { /* down */ } await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
}
const byId = (list, id) => list.find((m) => m.id === id);

test('H0 OFF IS A REFUSAL: with the unit off, sending answers 400 CHAT_NEEDS_GRAPH', { timeout: 120000 }, async () => {
  const rest = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try {
    assert.equal((await agent(rest.baseUrl, 'pip')).status, 201);
    const r = await send(rest.baseUrl, 'pip', 'ada', 'hello');
    assert.equal(r.status, 400, r.text);
    assert.equal(r.body?.code, 'CHAT_NEEDS_GRAPH');
    const g = await chatOf(rest.baseUrl, 'pip');
    assert.equal(g.status, 400, 'and reading says the same, never an empty chat');
    assert.equal(g.body?.code, 'CHAT_NEEDS_GRAPH');
  } finally { await rest.stop(); }
});

test('H1 SEND, THEN READ IT BACK: 201, waiting in the seat\'s chat, and readable by its id', { skip: SKIP, timeout: 180000 }, async () => {
  await unitOn(async ({ base }) => {
    assert.equal((await agent(base, 'pip')).status, 201);
    const r = await send(base, 'pip', 'ada', 'how was your day?');
    assert.equal(r.status, 201, r.text);
    assert.match(r.body.id, /^[0-9a-f-]{36}$/);
    assert.equal(r.body.seat, 'pip'); assert.equal(r.body.author, 'ada'); assert.equal(r.body.body, 'how was your day?');
    const list = await chatOf(base, 'pip');
    assert.equal(list.status, 200, list.text);
    const m = byId(list.body.messages, r.body.id);
    assert.ok(m, 'the message is in the seat\'s chat');
    assert.equal(m.state, 'waiting'); assert.equal(m.tries, 0);
    const waiting = await chatOf(base, 'pip', '?unanswered=1');
    assert.deepEqual(waiting.body.messages.map((x) => x.id), [r.body.id], 'and it is what the seat\'s next wake would be handed');
    const one = await api(base, 'GET', `/api/chat/${r.body.id}`);
    assert.equal(one.status, 200, one.text);
    assert.equal(one.body.body, 'how was your day?'); assert.equal(one.body.seat, 'pip');
    assert.equal((await api(base, 'GET', '/api/chat/00000000-0000-4000-8000-000000000000')).status, 404, 'an unknown id is a 404');
  });
});

test('H2 WHO THE BOX CAN WRITE TO: no record, retired, nobody; missing by, empty body; none writes', { skip: SKIP, timeout: 180000 }, async () => {
  await unitOn(async ({ base }) => {
    assert.equal((await agent(base, 'pip')).status, 201);
    assert.equal((await agent(base, 'olde')).status, 201);
    assert.equal((await api(base, 'PATCH', '/api/agents/olde', { by: 'ada', state: 'retired' })).status, 200);
    for (const [seat, why] of [['gizmo', 'a seat with no agent record (one the board does not run)'], ['olde', 'a retired seat'], ['nobody', 'a name nobody has']]) {
      const r = await send(base, seat, 'ada', `to ${seat}`);
      assert.equal(r.status, 404, `${why}: ${r.text}`);
      assert.equal(r.body?.code, 'NOT_A_CHAT_SEAT', why);
      assert.match(r.body.error, /seat/, 'with a plain reason');
    }
    assert.equal((await send(base, 'pip', '', 'no author')).status, 400, 'a missing by');
    assert.equal((await send(base, 'pip', 'ada', '   ')).status, 400, 'an empty body');
    assert.equal((await chatOf(base, 'pip')).body.messages.length, 0, 'none of the refusals wrote anything');
  });
});

test('H3 ONE ANSWER SETTLES THE BATCH; only the seat answers, and only its own chat', { skip: SKIP, timeout: 180000 }, async () => {
  await unitOn(async ({ base }) => {
    assert.equal((await agent(base, 'pip')).status, 201);
    assert.equal((await agent(base, 'mo')).status, 201);
    const ids = [];
    for (const line of ['one', 'two', 'three']) ids.push((await send(base, 'pip', 'ada', line)).body.id);
    const elsewhere = (await send(base, 'mo', 'ada', 'to mo')).body.id;
    const notSeat = await send(base, 'pip', 'ada', 'answering for pip', { answers: ids });
    assert.equal(notSeat.status, 400, `only the seat answers in its chat: ${notSeat.text}`);
    const cross = await send(base, 'pip', 'pip', 'reaching across', { answers: [ids[0], elsewhere] });
    assert.equal(cross.status, 409, `a message that is not in this chat is refused: ${cross.text}`);
    const reply = await send(base, 'pip', 'pip', 'all three, at once', { answers: ids });
    assert.equal(reply.status, 201, reply.text);
    assert.deepEqual([...reply.body.answers].sort(), [...ids].sort());
    const list = (await chatOf(base, 'pip')).body.messages;
    for (const id of ids) { assert.equal(byId(list, id).state, 'replied', `line ${id} is settled`); assert.equal(byId(list, id).settledBy, reply.body.id); }
    assert.equal(byId(list, reply.body.id).state, null, 'the seat\'s own message carries no waiting state');
    assert.deepEqual((await chatOf(base, 'pip', '?unanswered=1')).body.messages, [], 'nothing is waiting');
  });
});

test('H4 OUTCOMES: silent settles; failed counts tries and the third closes it; only the seat records one', { skip: SKIP, timeout: 180000 }, async () => {
  await unitOn(async ({ base }) => {
    assert.equal((await agent(base, 'pip')).status, 201);
    const a = (await send(base, 'pip', 'ada', 'say nothing if you like')).body.id;
    const b = (await send(base, 'pip', 'ada', 'this one keeps failing')).body.id;
    assert.equal((await outcome(base, 'pip', { by: 'ada', answers: [a], outcome: 'silent' })).status, 400, 'only the seat records an outcome');
    const s = await outcome(base, 'pip', { by: 'pip', answers: [a], outcome: 'silent' });
    assert.equal(s.status, 201, s.text);
    assert.equal((await outcome(base, 'pip', { by: 'pip', answers: [b], outcome: 'answered' })).status, 400, 'any other outcome is refused');
    for (let k = 1; k <= 2; k++) assert.equal((await outcome(base, 'pip', { by: 'pip', answers: [b], outcome: 'failed', reason: 'model error' })).status, 201);
    let list = (await chatOf(base, 'pip')).body.messages;
    assert.equal(byId(list, a).state, 'silent');
    assert.equal(byId(list, b).state, 'waiting'); assert.equal(byId(list, b).tries, 2);
    assert.deepEqual((await chatOf(base, 'pip', '?unanswered=1')).body.messages.map((m) => m.id), [b], 'the silent one is not waiting; the failing one still is');
    assert.equal((await outcome(base, 'pip', { by: 'pip', answers: [b], outcome: 'failed', reason: 'model error' })).status, 201);
    list = (await chatOf(base, 'pip')).body.messages;
    assert.equal(byId(list, b).state, 'closed'); assert.equal(byId(list, b).tries, 3);
    assert.deepEqual((await chatOf(base, 'pip', '?unanswered=1')).body.messages, [], 'after three tries it is not handed over again');
  });
});

test('H5 FAIL LOUD: executor away -> sending and reading are 503', { skip: SKIP, timeout: 180000 }, async () => {
  await unitOn(async ({ base, proxy }) => {
    assert.equal((await agent(base, 'pip')).status, 201);
    proxy.off = true;
    const r = await send(base, 'pip', 'ada', 'into the void');
    assert.equal(r.status, 503, r.text);
    const g = await chatOf(base, 'pip');
    assert.equal(g.status, 503, `never an empty chat: ${g.text}`);
    proxy.off = false;
  });
});

test('H6 THE SWITCH: off by default and refused; on, it lands; off again, the seat still answers what waits', { skip: SKIP, timeout: 180000 }, async () => {
  await unitOn(async ({ base }) => {
    assert.equal((await agentOff(base, 'pip')).status, 201);
    const listed = (await api(base, 'GET', '/api/agents?seat=pip')).body[0];
    assert.equal(listed.chatBox, false, 'a new seat\'s box is off');
    const off = await send(base, 'pip', 'ada', 'before it is on');
    assert.equal(off.status, 409, off.text);
    assert.equal(off.body?.code, 'CHAT_BOX_OFF');
    assert.match(off.body.error, /turned on/);
    assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', chatBox: 'yes' })).status, 400, 'the switch is true or false');
    assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', chatBox: true })).status, 200);
    const on = await send(base, 'pip', 'ada', 'now it is on');
    assert.equal(on.status, 201, on.text);
    assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', chatBox: false })).status, 200);
    assert.equal((await send(base, 'pip', 'ada', 'off again')).status, 409, 'off again: a new line is refused');
    const answer = await send(base, 'pip', 'pip', 'answering what was waiting', { answers: [on.body.id] });
    assert.equal(answer.status, 201, `but the seat can still answer what is already waiting: ${answer.text}`);
    assert.deepEqual((await chatOf(base, 'pip')).body.messages.map((m) => m.body), ['now it is on', 'answering what was waiting'], 'the refusals wrote nothing');
  });
});

test('H7 A REPLY TAKEN OUT TAKES THE CALL ROW\'S COPY of its text, and keeps its cost', { skip: SKIP, timeout: 180000 }, async () => {
  await unitOn(async ({ base, exec, dsid }) => {
    assert.equal((await agent(base, 'pip')).status, 201);
    const asked = (await send(base, 'pip', 'ada', 'a line')).body.id;
    const reply = (await send(base, 'pip', 'pip', 'a reply that will be taken out, tern-41', { answers: [asked] })).body;
    const row = (produced, kind, text) => ({ by: 'pip', agent: 'pip', model: 'm', protocol: 'openai-completions', at: new Date().toISOString(), ok: true, cost: 0.01,
      producedPost: produced, postedText: text, wake: { kind, messageId: `${kind}:x`, messageIds: [asked] }, requestId: `rq-${kind}-${Date.now()}` });
    const c = await api(base, 'POST', '/api/model-calls', row(reply.id, 'chat', 'a reply that will be taken out, tern-41'));
    assert.ok(c.status === 201 || c.status === 200, c.text);
    const room = await api(base, 'POST', '/api/conversations', { author: 'pip', body: 'a room reply, gull-9' });
    assert.equal((await api(base, 'POST', '/api/model-calls', row(room.body.id, 'mention', 'a room reply, gull-9'))).status, 201);
    const calls = async () => (await api(base, 'GET', '/api/model-calls?agent=pip&limit=10')).body.calls;
    assert.ok((await calls()).some((x) => x.postedText === 'a reply that will be taken out, tern-41'), 'CONTROL: before, the row carries the reply text');
    const gc = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: dsid });
    const x = await gc.update({ kind: 'chat.redact', opId: `urn:ex:op/h7/${Date.now()}`, actor: 'https://scrumboard.local/person/ada', chat: { iri: `https://scrumboard.local/chat/${reply.id}` }, authorityRef: 'test', occurredAt: new Date().toISOString() });
    assert.equal(x.outcome, 'APPLIED', JSON.stringify(x).slice(0, 300));
    const after = await calls();
    const mine = after.find((r) => r.producedPost === reply.id);
    assert.ok(mine, 'the row is still there');
    assert.equal(mine.postedText ?? null, null, 'and no longer carries the text');
    assert.ok(Number(mine.cost) > 0 || mine.cost === 0.01 || mine.cost != null, 'its cost is kept');
    assert.ok(after.some((r) => r.postedText === 'a room reply, gull-9'), 'the room post\'s row is untouched');
    const one = await api(base, 'GET', `/api/chat/${reply.id}`);
    assert.equal(one.body.redacted, true); assert.equal(one.body.body, null, 'and the message itself reads as taken out');
  }, 'c2660h-h7', { SCRUM_GRAPH_UNIT_DELIVERIES: '1' });   // call rows live in the graph, as in production
});

test('H8 NO COPY WHERE NOTHING CAN TAKE IT OUT: a document-kept chat row has no reply text; a room row keeps its text', { skip: SKIP, timeout: 180000 }, async () => {
  await unitOn(async ({ base }) => {
    const row = (kind, text) => ({ by: 'pip', agent: 'pip', model: 'm', protocol: 'openai-completions', at: new Date().toISOString(), ok: true, cost: 0.01,
      producedPost: '0db1460f-7016-4102-89a7-73715b0dca51', postedText: text, wake: { kind, messageId: `${kind}:x` }, requestId: `rq-${kind}-${Date.now()}` });
    assert.equal((await api(base, 'POST', '/api/model-calls', row('chat', 'a chat reply, plover-2'))).status, 201);
    assert.equal((await api(base, 'POST', '/api/model-calls', row('mention', 'a room reply, plover-3'))).status, 201);
    const calls = (await api(base, 'GET', '/api/model-calls?agent=pip&limit=10'));
    assert.ok(!calls.text.includes('plover-2'), 'the chat row holds no reply text');
    assert.ok(calls.text.includes('plover-3'), 'CONTROL: the room row keeps its text');
  });
});

// ── #2660 review ────────────────────────────────────────────────────────────────────────────────────────────────────────
test('H9 TWENTY CLOSED LINES DO NOT SWITCH THE BOX OFF: a fresh line is still handed over, oldest-first, past them', { skip: SKIP, timeout: 300000 }, async () => {
  await unitOn(async ({ base }) => {
    assert.equal((await agent(base, 'pip')).status, 201);
    const closed = [];
    for (let k = 0; k < 20; k++) closed.push((await send(base, 'pip', 'ada', `old line ${k}`)).body.id);
    for (let t = 0; t < 3; t++) assert.equal((await outcome(base, 'pip', { by: 'pip', answers: closed, outcome: 'failed', reason: 'model error' })).status, 201);
    const fresh = (await send(base, 'pip', 'ada', 'a fresh line')).body.id;
    const open = (await chatOf(base, 'pip', '?unanswered=1&limit=20')).body.messages.map((m) => m.id);
    assert.deepEqual(open, [fresh], 'the closed twenty are not counted against the limit');
    assert.equal(byId((await chatOf(base, 'pip')).body.messages, closed[0]).state, 'closed', 'CONTROL: they are closed');
  });
});

test('H10 A MESSAGE TAKEN OUT IS NOT WAITING: the seat is not woken to answer "(this message was taken out)"', { skip: SKIP, timeout: 180000 }, async () => {
  await unitOn(async ({ base, exec, dsid }) => {
    assert.equal((await agent(base, 'pip')).status, 201);
    const a = (await send(base, 'pip', 'ada', 'a key typed by mistake')).body.id;
    const b = (await send(base, 'pip', 'ada', 'a real question')).body.id;
    assert.deepEqual((await chatOf(base, 'pip', '?unanswered=1')).body.messages.map((m) => m.id), [a, b], 'CONTROL: both wait');
    const gc = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: dsid });
    const x = await gc.update({ kind: 'chat.redact', opId: `urn:ex:op/h10/${Date.now()}`, actor: 'https://scrumboard.local/person/ada', chat: { iri: `https://scrumboard.local/chat/${a}` }, authorityRef: 'test', occurredAt: new Date().toISOString() });
    assert.equal(x.outcome, 'APPLIED', JSON.stringify(x).slice(0, 300));
    assert.deepEqual((await chatOf(base, 'pip', '?unanswered=1')).body.messages.map((m) => m.id), [b], 'only the real one waits');
    assert.equal(byId((await chatOf(base, 'pip')).body.messages, a).redacted, true, 'and the taken-out one still reads as taken out in the chat');
  }, 'c2660h-h10');
});

test('H11 THE SEAT\'S OWN REPLY IS NEVER REFUSED FOR ITS LENGTH: a long answer is delivered; a long line TO the seat is still refused', { skip: SKIP, timeout: 180000 }, async () => {
  await unitOn(async ({ base }) => {
    assert.equal((await agent(base, 'pip')).status, 201);
    const a = (await send(base, 'pip', 'ada', 'tell me everything')).body.id;
    const long = 'word '.repeat(8000);   // 40,000 characters
    assert.equal((await send(base, 'pip', 'ada', long)).status, 400, 'a line written to the seat keeps its cap');
    const r = await send(base, 'pip', 'pip', long, { answers: [a] });
    assert.equal(r.status, 201, r.text.slice(0, 300));
    assert.equal(byId((await chatOf(base, 'pip')).body.messages, a).state, 'replied');
    assert.equal((await api(base, 'GET', `/api/chat/${r.body.id}`)).body.body.length, long.length, 'delivered whole');
  });
});
