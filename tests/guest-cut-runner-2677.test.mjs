/**
 * #2677 — THE CUT NOTE, IN THE REAL GUEST PROGRAM. `guestOnce` decides the note, but scripts/guest-once.mjs hands it over,
 * keeps it in the seat's state file and must not wipe it. Here the real runner works against a real board on a real
 * executor, with a stand-in model that cuts an answer on demand.
 *
 *   R1  cut twice: one plain notice in the room, the note on the next room page, once; the cut text is kept nowhere.
 *   R2  a private chat in between neither shows the note nor uses it up.
 *   R3  cut, then an empty second try: told. Cut, then a whole second answer: not told.
 *
 * Synthetic seats only (ada is human, pip a guest).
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

const CUT_TEXT = 'THE-CUT-TEXT-NOBODY-KEEPS';
const NOTE = /Your last answer (was cut off|ran out of time)/;

async function api(base, method, p, body) {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch { /* none */ }
  return { status: r.status, body: j, text };
}
/** A stand-in model: each call takes the next of `next` ('cut' | 'empty'), or answers. */
function vendor() {
  const calls = []; const next = [];
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      calls.push(JSON.parse(raw)); const how = next.shift();
      const content = how === 'cut' ? CUT_TEXT : how === 'empty' ? '' : `PIP-REPLY-${calls.length}`;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: how === 'cut' ? 'length' : 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ calls, next, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}
function runOnce(env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { out += c; });
    p.on('close', (code) => resolve({ code, out }));
  });
}
const pageText = (call) => call.messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');

const skip = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
test('#2677 THE REAL RUNNER: a cut answer is told once on the next room page, a private chat does not use the note up, and a whole second answer needs none', { timeout: 180000, skip }, async () => {
  const dsid = `c2677-${process.pid}-${Date.now()}`; const store = tmpStore('c2677-store-');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cut-runner-2677-'));
  let exec = null; let srv = null; const v = await vendor();
  try {
    exec = await startExecutor({ store, datasetId: dsid, create: true });
    srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' } });
    const base = srv.baseUrl; const stateFile = path.join(dir, 'pip.state.json');
    const env = { SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: stateFile };
    assert.equal((await api(base, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model: { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl }, residency: 'guest', by: 'ada' })).status, 201);
    assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', chatBox: true })).status, 200);
    const room = async (text) => assert.equal((await api(base, 'POST', '/api/conversations', { author: 'ada', body: `@pip ${text}` })).status, 201);
    const chat = async (text) => assert.equal((await api(base, 'POST', '/api/seats/pip/chat', { by: 'ada', body: text })).status, 201);
    /** one run: how the model behaves, how many calls it must get; returns the first page it was given */
    const run = async (how, calls, label) => {
      const before = v.calls.length; v.next.push(...how);
      const r = await runOnce(env);
      assert.equal(r.code, 0, `${label}: ${r.out}`);
      assert.equal(v.calls.length - before, calls, `${label}: calls to the model; ${r.out}`);
      assert.ok(!r.out.includes(CUT_TEXT), `${label}: the cut text is not in the log`);
      assert.ok(!fs.readFileSync(stateFile, 'utf8').includes(CUT_TEXT), `${label}: nor in the state file`);
      return pageText(v.calls[before]);
    };

    // R1
    await room('ONE'); await run(['cut', 'cut'], 2, 'cut twice');
    const posts = (await api(base, 'GET', '/api/conversations?limit=50')).body.filter((p) => p.author === 'pip');
    assert.equal(posts.length, 1, JSON.stringify(posts.map((p) => p.body)));
    assert.match(posts[0].body, /my answer ran too long, so nothing was posted/);
    assert.ok(!posts[0].body.includes(CUT_TEXT));
    // R2
    await chat('A-PRIVATE-QUESTION');
    const chatPage = await run([], 1, 'a private chat');
    assert.ok(chatPage.includes('A-PRIVATE-QUESTION'), 'this run answered the chat');
    assert.doesNotMatch(chatPage, NOTE, 'the chat page does not carry the room\'s note');
    await room('TWO');
    assert.match(await run([], 1, 'the next room message'), NOTE, 'the note waited for the room');
    await room('THREE');
    assert.doesNotMatch(await run([], 1, 'the one after'), NOTE, 'told once');
    // R3
    await room('FOUR'); await run(['cut', 'empty'], 2, 'cut, then an empty second try');
    await room('FIVE');
    assert.match(await run([], 1, 'after the empty second try'), NOTE, 'nobody saw that answer either');
    await room('SIX'); await run(['cut'], 2, 'cut, then a whole second answer');
    await room('SEVEN');
    assert.doesNotMatch(await run([], 1, 'after the whole second answer'), NOTE, 'that one was seen');
  } finally {
    await v.stop(); if (srv) await srv.stop(); if (exec) await killExecutor(exec);
    fs.rmSync(store, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true });
  }
});
