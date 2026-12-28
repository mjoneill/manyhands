/**
 * #2657 — THE REAL RUNNER HANDS A KEPT LOOKUP BACK AT THE NEXT WAKE (scripts/guest-once.mjs, a real server with call rows in
 * the graph, a fake model that records what it was sent).
 *
 *   E1  an earlier wake's lookup, kept for the seat, reaches the next wake's model inside the earlier turn's tool message;
 *       with the seat's keep set to 0 afterwards (and the sweep run), the same turn says the text is gone, and the text does
 *       not reach the model.
 *   E2  THE SHARE, through the real runner: an earlier wake with six 12.5 KB searches on a 12,000 page is over the page by
 *       itself; it still reaches the model, each search cut to its part of a quarter of the page and saying so.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { sweepLookupText } from '../core/lookup-sweep.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(40000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
function recordingOllama(reply) {
  const bodies = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { bodies.push(b); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ model: 'fake', message: { role: 'assistant', content: reply }, done: true, done_reason: 'stop', prompt_eval_count: 40, eval_count: 9 })); });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ bodies, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}
const runOnce = (base, dir) => new Promise((resolve) => {
  const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'gizmo'], { env: { ...process.env, SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(dir, 'gizmo.state.json') }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
  p.on('close', (code) => resolve({ code, out }));
});

test('E1 a kept lookup reaches the next wake; after the seat keeps none, the turn says it is gone', { skip: SKIP, timeout: 300000 }, async () => {
  const dsid = `e2657-${process.pid}`;
  const store = tmpStore('e2657-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const rest = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl,
    SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1', SCRUM_LOOKUP_SWEEP_EVERY_MS: 'off' } });
  const model = await recordingOllama('REPLY: here.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2657-run-'));
  const M = `godwit-${process.pid}-${Date.now().toString(36)}`;
  try {
    const base = rest.baseUrl;
    assert.equal((await api(base, 'POST', '/api/agents', { by: 'ada', seatKey: 'gizmo', prompt: 'Be brief.', model: { model: 'fake', protocol: 'ollama-native', baseUrl: model.baseUrl }, residency: 'resident' })).status, 201);
    assert.equal((await api(base, 'PATCH', '/api/agents/gizmo', { by: 'ada', chatBudgetTokens: 8000 })).status, 200);
    // the earlier wake: a question, the seat's reply, and its call row with one lookup whose text was kept
    const q1 = await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@gizmo what is on card 7?' });
    const a1 = await api(base, 'POST', '/api/conversations', { author: 'gizmo', body: 'Card 7 is the plover one.' });
    const at = new Date(Date.now() - 3_600_000).toISOString();
    const row = await api(base, 'POST', '/api/model-calls', { by: 'gizmo', agent: 'gizmo', model: 'fake', protocol: 'ollama-native', at, ok: true, cost: 0, requestId: crypto.randomUUID(),
      wake: { kind: 'mention', messageId: q1.body.id, messageIds: [q1.body.id] }, producedPost: a1.body.id, postedText: 'Card 7 is the plover one.',
      toolHops: [{ id: 'k1', name: 'card_get', arguments: { id: 7 }, ok: true, rowCount: 1 }], modelCalls: 2,
      lookupResults: [{ index: 0, hopId: 'k1', text: `{"rows":[{"id":7,"title":"${M}"}]}` }] });
    assert.equal(row.status, 201, row.text);
    assert.match((await api(base, 'GET', '/api/seats/gizmo/lookups')).text, new RegExp(M), 'CONTROL: the lookup was kept');
    // the next wake
    assert.equal((await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@gizmo and the title again?' })).status, 201);
    const run = await runOnce(base, dir);
    assert.equal(run.code, 0, run.out.slice(-2000));
    assert.ok(model.bodies.length >= 1, 'CONTROL: the model was called');
    const sent = JSON.parse(model.bodies.at(-1)).messages;
    assert.ok(sent.some((m) => m.role === 'tool'), `CONTROL: the earlier turn was handed back with its lookup: ${JSON.stringify(sent.map((m) => m.role))}`);
    const tool = sent.find((m) => m.role === 'tool');
    assert.match(tool.content, new RegExp(M), 'the kept text reached the model');
    assert.match(tool.content, /what the lookup returned then/);
    // the seat keeps none now, and the sweep runs: the same turn says it is gone
    assert.equal((await api(base, 'PATCH', '/api/agents/gizmo', { by: 'ada', keepDays: 0 })).status, 200);
    const sw = await sweepLookupText({ client: createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: dsid }), agents: [{ seat: 'gizmo', keepDays: 0 }] });
    assert.equal(sw.removed, 1, JSON.stringify(sw));
    assert.equal((await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@gizmo once more?' })).status, 201);
    const n = model.bodies.length;
    const run2 = await runOnce(base, dir);
    assert.equal(run2.code, 0, run2.out.slice(-2000));
    assert.ok(model.bodies.length > n, 'CONTROL: the model was called again');
    const sent2 = JSON.parse(model.bodies.at(-1)).messages;
    assert.ok(!JSON.stringify(sent2).includes(M), 'the removed text does not reach the model');
    const tool2 = sent2.find((m) => m.role === 'tool' && m.tool_call_id === 'k1');
    assert.ok(tool2, 'CONTROL: the earlier turn is still handed back');
    assert.match(tool2.content, /The text of this lookup is gone/);
  } finally { await model.stop(); await rest.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('E2 a wake of big lookups is handed back inside a quarter of the page, each cut one saying so', { skip: SKIP, timeout: 300000 }, async () => {
  const dsid = `e2657b-${process.pid}`;
  const store = tmpStore('e2657b-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const rest = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl,
    SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1', SCRUM_LOOKUP_SWEEP_EVERY_MS: 'off' } });
  const model = await recordingOllama('REPLY: here.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2657b-run-'));
  try {
    const base = rest.baseUrl;
    assert.equal((await api(base, 'POST', '/api/agents', { by: 'ada', seatKey: 'gizmo', prompt: 'Be brief.', model: { model: 'fake', protocol: 'ollama-native', baseUrl: model.baseUrl }, residency: 'resident' })).status, 201);
    assert.equal((await api(base, 'PATCH', '/api/agents/gizmo', { by: 'ada', chatBudgetTokens: 12000 })).status, 200);
    const q1 = await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@gizmo look everything up' });
    const a1 = await api(base, 'POST', '/api/conversations', { author: 'gizmo', body: 'Done looking.' });
    const big = (i) => `{"results":[${'{"id":"x","title":"a long row of text"},'.repeat(300)}{"n":${i}}]}`;
    const hops = Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, name: 'search_all', arguments: { q: `q${i}` }, ok: true, rowCount: 300 }));
    const row = await api(base, 'POST', '/api/model-calls', { by: 'gizmo', agent: 'gizmo', model: 'fake', protocol: 'ollama-native', at: new Date(Date.now() - 3_600_000).toISOString(), ok: true, cost: 0,
      requestId: crypto.randomUUID(), wake: { kind: 'mention', messageId: q1.body.id, messageIds: [q1.body.id] }, producedPost: a1.body.id, postedText: 'Done looking.', toolHops: hops, modelCalls: 7,
      lookupResults: hops.map((h, i) => ({ index: i, hopId: h.id, text: big(i) })) });
    assert.equal(row.status, 201, row.text);
    assert.equal((await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@gizmo what did you find?' })).status, 201);
    const run = await runOnce(base, dir);
    assert.equal(run.code, 0, run.out.slice(-2000));
    const sent = JSON.parse(model.bodies.at(-1)).messages;
    const tools = sent.filter((m) => m.role === 'tool');
    assert.equal(tools.length, 6, `the big wake reached the model: ${JSON.stringify(sent.map((m) => m.role))}`);
    for (const t of tools) assert.match(t.content, /cut to fit your page: .* Look it up again if you need the rest/);
    const handed = tools.reduce((n, t) => n + t.content.length, 0);
    assert.ok(handed <= 3000 * 4 + 6 * 300, `inside a quarter of the 12,000 page (notes aside): ${handed} characters`);
  } finally { await model.stop(); await rest.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true }); }
});
