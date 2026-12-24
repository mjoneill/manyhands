/**
 * #2440 — a guest seat's refused board call carries the board's hint, the way an MCP seat's does.
 *
 * The board answers a made-up class with a refusal and a separate `hint` naming the real one ("a post in the commons
 * is schema:Comment, …"). The MCP adapter appends `hint: …` after the error; the guest runner built its message from
 * `error` alone, so a guest asking for schema:Post was told only that the name was unknown.
 *
 *   H1  the real runner, a real board, a fake model: graph_query on schema:Post reaches the model with the error AND
 *       the hint after it, whole
 *   H2  a refusal with no hint (links, on a board with no graph unit) reads exactly as before: no `hint:` line added
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const POST_HINT = 'a post in the commons is schema:Comment, with schema:text, schema:author and schema:dateCreated';

function vendor(script) {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw); calls.push(body);
      const step = script(body);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: step.message, finish_reason: step.finish }], usage: { prompt_tokens: 50, completion_tokens: 10 } }));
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
const toolMsgs = (calls) => calls.flatMap((b) => b.messages || []).filter((m) => m.role === 'tool');

async function oneCall({ seat, grant, tool, args }) {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const v = await vendor((body) => {
    const done = (body.messages || []).some((m) => m.role === 'tool');
    if (!done) return { message: { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] }, finish: 'tool_calls' };
    return { message: { role: 'assistant', content: 'REPLY: done' }, finish: 'stop' };
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-hint-2440-'));
  try {
    const api = async (method, p, body) => { const r = await fetch(`${srv.baseUrl}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl };
    const made = await api('POST', '/api/agents', { seatKey: seat, prompt: `You are ${seat}.`, model, residency: 'guest', contextPolicy: 'artifact-only', toolGrants: [grant], by: 'ada' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal((await api('POST', '/api/conversations', { author: 'ada', body: `@${seat} look that up` })).status, 201);
    const r = await runOnce({ SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(dir, `${seat}.state.json`) }, seat);
    assert.equal(r.code, 0, r.err + r.out);
    const tm = toolMsgs(v.calls);
    assert.ok(tm.length, 'the model got a tool result');
    return String(tm[0].content);
  } finally { await v.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
}

test('#2440 H1 REAL RUNNER: a guest\'s graph_query on schema:Post is refused with the board\'s hint after the error, whole', async () => {
  const content = await oneCall({ seat: 'pip', grant: 'graph_query', tool: 'graph_query', args: { query: 'SELECT ?p WHERE { ?p a schema:Post } LIMIT 5' } });
  assert.match(content, /^error: POST \/api\/graph → 400: /, `still the refusal first: ${content.slice(0, 200)}`);
  assert.ok(content.includes(`\nhint: ${POST_HINT}`), `the hint reached the model, after the error: ${content}`);
  assert.ok(content.indexOf('\nhint: ') > content.indexOf('400: '), 'the hint comes after the error');
});

test('#2440 H2 REAL RUNNER: a refusal with no hint reads exactly as before, with no hint line', async () => {
  const content = await oneCall({ seat: 'quill', grant: 'link_decide', tool: 'link_decide', args: { link: 'a'.repeat(64), verdict: 'dismissed' } });
  assert.match(content, /^error: POST \/api\/links\/a{64}\/decide → 503: .*links live in the graph executor/, `the old shape: ${content.slice(0, 240)}`);
  assert.doesNotMatch(content, /hint:/, 'nothing added when the board sent no hint');
});
