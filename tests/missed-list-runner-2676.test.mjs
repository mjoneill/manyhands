/**
 * #2676 — THE RUNNER HANDS missed_list THE WINDOW THE SEAT MISSED.
 *
 *   W1  WHERE THE WINDOW OPENS: where the seat last read the board (`chatReadAt`), however long ago: a gap is not capped
 *       at a day here, unlike the page's "what is new". With no read recorded, the news window's own start.
 *   R1  SEAM: the real runner, a seat granted the tool, its last read recorded hours ago. The model asks for the list; what
 *       comes back to it is the board's real answer for that window: a post written during the gap is in it, and the
 *       window starts at the recorded read, not at the page's day-back cap.
 *
 * Synthetic seats only (ada is human, pip is a guest agent).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { missedSince } from '../core/guest-chat.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

test('W1 the window opens where the seat last read the board, however long ago; with no read, at the news window', () => {
  const fallback = '2026-12-26T15:00:00.000Z';
  assert.equal(missedSince({ state: { chatReadAt: '2026-12-20T08:00:00.000Z' }, fallback }), '2026-12-20T08:00:00.000Z', 'six days back is six days back');
  assert.equal(missedSince({ state: {}, fallback }), fallback);
  assert.equal(missedSince({ state: { chatReadAt: 'not a time' }, fallback }), fallback, 'a broken record is not a time');
  assert.equal(missedSince({ state: null, fallback }), fallback);
});

async function api(base, method, p, body) {
  const r = await fetch(`${base}${p}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: r.status, body: json, text };
}
// a model that asks for missed_list once, then answers
function vendor() {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw); calls.push(body);
      const asked = body.messages.some((m) => m.role === 'tool');
      const message = asked
        ? { role: 'assistant', content: 'PIP-CAUGHT-UP' }
        : { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'missed_list', arguments: '{}' } }] };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message, finish_reason: asked ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 50, completion_tokens: 10 } }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ calls, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}
function runOnce(env, seat) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', seat], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

test('R1 SEAM: the real runner gives a granted missed_list the window from the seat\'s last read, and the board\'s real answer comes back', { timeout: 60000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const v = await vendor();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-runner-2676-'));
  try {
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model, residency: 'resident', contextPolicy: 'artifact-only', by: 'ada' })).status, 201);
    const g = await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { toolGrants: ['missed_list'], by: 'ada' });
    assert.equal(g.status, 200, g.text);
    assert.deepEqual(g.body.toolGrants, ['missed_list']);
    // the seat last read the board well over a day ago (the page's "what is new" would stop at a day back)
    const lastRead = new Date(Date.now() - 30 * 3600_000).toISOString();
    const stateFile = path.join(dir, 'pip.state.json');
    fs.writeFileSync(stateFile, JSON.stringify({ chatReadAt: lastRead }));
    const during = await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: 'DURING-THE-GAP: the room moved on' });
    assert.equal(during.status, 201);
    await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '@pip are you back?' });
    const r = await runOnce({ SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: stateFile }, 'pip');
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(v.calls.length, 2, `the model asked once and then answered: ${r.err.slice(-600)}`);
    assert.deepEqual(v.calls[0].tools.map((t) => t.function.name), ['missed_list'], 'the granted tool, and only it, is offered');
    const result = v.calls[1].messages.find((m) => m.role === 'tool');
    assert.ok(result, 'the tool answered');
    assert.doesNotMatch(result.content, /not wired/i, `the runner wired the window in: ${result.content.slice(0, 300)}`);
    const out = JSON.parse(result.content);
    assert.equal(out.window.since, lastRead, 'the window starts at the recorded read, not at a day back');
    assert.ok(out.items.some((x) => x.id === during.body.id), `the post written during the gap is listed: ${result.content.slice(0, 400)}`);
  } finally { await v.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
