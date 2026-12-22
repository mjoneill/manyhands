/**
 * #2385 — SCOPED MODEL HEADER SUPPORT.
 *
 *   static User-Agent  on the agent/model record, validated and snapshotted;
 *                      only User-Agent is accepted and secrets are refused.
 *   x-opencode-session stable per wake or conversation, across retries and
 *                      every tool hop — ONLY for an explicitly opted-in
 *                      OpenCode Go model (provider opencode-go, protocol
 *                      openai-completions). Other providers never receive it,
 *                      and Ollama requests get no new headers.
 *
 * Everything here drives a mock provider / stub transport and isolated test
 * board: no live keys, no external network.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  callModel, probeModel, courtesyUnload, parseModelHeaders, modelRequestHeaders,
  opencodeSessionId, isOpencodeGoModel, ModelAssertionError,
} from '../core/model-adapter.mjs';
import { guestOnce } from '../core/guest-loop.mjs';
import { buildGraphStore, queryGraph, invalidModelHeadersSeen } from '../core/graph-replica.mjs';
import { domainToJsonLd } from '../core/jsonld.mjs';
import { startRestServer, startMcpServer, mcpSession, makeBoardFixture } from './helpers/harness.mjs';

const MSGS = [{ role: 'user', content: 'hello' }];
const owned = { dirs: new Set() };
after(() => {
  for (const d of owned.dirs) fs.rmSync(d, { recursive: true, force: true });
});
const tmpLedger = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'headers-2385-'));
  owned.dirs.add(d);
  return path.join(d, 'ledger.jsonl');
};
const openaiOk = (text = 'answer', extra = {}) => ({
  status: 200,
  body: {
    choices: [{ message: { content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 4 },
    ...extra,
  },
  rawBody: '{}',
});
const ollamaOk = (text = 'answer') => ({
  status: 200,
  body: {
    message: { role: 'assistant', content: text },
    done: true,
    done_reason: 'stop',
    prompt_eval_count: 3,
    eval_count: 2,
  },
  rawBody: '{}',
});
const goModel = (model = 'mock', extra = {}) => ({
  model, protocol: 'openai-completions', provider: 'opencode-go', baseUrl: 'http://mock.invalid', ...extra,
});
const api = async (baseUrl, method, p, body) => {
  const r = await fetch(`${baseUrl}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  let parsed = null; try { parsed = await r.json(); } catch { /* none */ }
  return { status: r.status, body: parsed };
};

test('#2385 static User-Agent from the model record and x-opencode-session reach a mock provider for an opted-in Go model', async () => {
  const seen = [];
  const mock = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seen.push({ headers: req.headers });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: 'mocked' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } }));
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${mock.address().port}`;
  try {
    const out = await callModel(
      goModel('mock', { baseUrl: url, headers: { 'User-Agent': 'manyhands-test/2385' } }),
      MSGS,
      { session: 'manyhands-session-test', apiKey: 'SYNTHETIC-2385-NOT-A-REAL-KEY' },
    );
    assert.equal(out.text, 'mocked');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].headers['user-agent'], 'manyhands-test/2385');
    assert.equal(seen[0].headers['x-opencode-session'], 'manyhands-session-test');
    // #2530: a model on this machine is never given a key, not even one the caller hands in (the list decides)
    assert.equal(seen[0].headers.authorization, undefined);
  } finally {
    await new Promise((r) => mock.close(r));
  }
});

test('#2385 probeModel sends the static User-Agent and stable session for an opted-in Go model and never stores a key in headers', async () => {
  const sent = [];
  const transport = async (req) => { sent.push(req); return openaiOk('pong'); };
  const r = await probeModel(
    goModel('mock', { headers: { 'user-agent': 'probe-ua/2385' }, apiKeyRef: 'SYNTHETIC_KEY' }),
    { transport, apiKey: 'SYNTHETIC-PROBE-KEY', session: 'probe-session' },
  );
  assert.equal(r.klass, 'answers');
  assert.equal(sent[0].headers['User-Agent'], 'probe-ua/2385');
  assert.equal(sent[0].headers['x-opencode-session'], 'probe-session');
  assert.equal(sent[0].headers.Authorization, 'Bearer SYNTHETIC-PROBE-KEY');
  assert.ok(!JSON.stringify(r).includes('SYNTHETIC-PROBE-KEY'));

  // A direct probe without an explicit session still sends one for Go (a real
  // probe against Go is rejected MissingSessionID without it), and repeats it.
  const derived = [];
  const probeModelKeyed = goModel('glm-5.4', { modelKey: 'go-glm', baseUrl: 'http://mock.invalid' });
  await probeModel(probeModelKeyed, { transport: async (req) => { derived.push(req); return openaiOk('pong'); } });
  await probeModel(probeModelKeyed, { transport: async (req) => { derived.push(req); return openaiOk('pong'); } });
  assert.match(derived[0].headers['x-opencode-session'], /^manyhands-[0-9a-f]{32}$/);
  assert.equal(derived[0].headers['x-opencode-session'], derived[1].headers['x-opencode-session']);
});

test('#2385 header records refuse secret headers and secret-shaped User-Agent values before any request', async () => {
  const bad = [
    { Authorization: 'Bearer SYNTHETIC-2385-SECRET' },
    { Cookie: 'session=SYNTHETIC-2385-SECRET' },
    { 'X-Api-Key': 'SYNTHETIC-2385-SECRET' },
    { 'User-Agent': 'Bearer SYNTHETIC-2385-SECRET' },
    { 'User-Agent': 'sk-live-2385-secret' },
    { 'User-Agent': 'manyhands token=SYNTHETIC-2385-SECRET' },
    { 'User-Agent': 'manyhands\r\nAuthorization: Bearer SYNTHETIC' },
    { 'User-Agent': 'manyhands-0123456789abcdef0123456789abcdef' },
    { 'User-Agent': 'a'.repeat(257) },
  ];
  for (const headers of bad) {
    const parsed = parseModelHeaders(headers);
    assert.ok(parsed.error, `must reject ${JSON.stringify(headers)}`);
    assert.match(parsed.error, /apiKeyRef|User-Agent|supported/, parsed.error);
    let called = false;
    await assert.rejects(
      () => callModel(
        goModel('m', { headers }),
        MSGS,
        { transport: async () => { called = true; return openaiOk(); } },
      ),
      (e) => e instanceof ModelAssertionError && e.assertion === 'headers',
    );
    assert.equal(called, false, `no provider request may be made with refused headers ${JSON.stringify(headers)}`);
    await assert.rejects(
      () => probeModel(
        goModel('m', { headers }),
        { transport: async () => { called = true; return openaiOk(); } },
      ),
      (e) => e instanceof ModelAssertionError && e.assertion === 'headers',
    );
    assert.equal(called, false, `no probe request may be made with refused headers ${JSON.stringify(headers)}`);
  }
  assert.deepEqual(parseModelHeaders({ 'User-Agent': 'manyhands/2385' }).value, { 'User-Agent': 'manyhands/2385' });
  assert.deepEqual(parseModelHeaders({ 'user-agent': 'manyhands/2385' }).value, { 'User-Agent': 'manyhands/2385' });
  assert.equal(parseModelHeaders(null).value, null);
  assert.equal(parseModelHeaders({}).value, null);
});

test('#2385 model and agent records persist headers, expose them on the wire/graph, and never store secrets', async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const secret = 'SYNTHETIC-2385-NEVER-STORE';
  try {
    const model = await api(srv.baseUrl, 'POST', '/api/models', {
      key: 'mock-2385', model: 'mock:1b', provider: 'opencode-go', protocol: 'openai-completions', baseUrl: 'http://mock.invalid',
      headers: { 'User-Agent': 'manyhands-model/2385' }, apiKeyRef: 'MOCK_2385_KEY', by: 'ada',
    });
    assert.equal(model.status, 201, JSON.stringify(model.body));
    assert.equal(model.body.provider, 'opencode-go');
    assert.deepEqual(model.body.headers, { 'User-Agent': 'manyhands-model/2385' });
    const list = await api(srv.baseUrl, 'GET', '/api/models?key=mock-2385');
    assert.deepEqual(list.body[0].headers, { 'User-Agent': 'manyhands-model/2385' });
    const graph = await api(srv.baseUrl, 'POST', '/api/graph', { query: 'SELECT ?h WHERE { ?m a scrum:Model ; scrum:modelKey "mock-2385" ; scrum:headers ?h }' });
    assert.equal(graph.status, 200, JSON.stringify(graph.body));
    assert.deepEqual(JSON.parse(graph.body.rows[0].h), { 'User-Agent': 'manyhands-model/2385' });

    // rejected header records: credential headers, secret-shaped User-Agent, unknown header names
    for (const [i, headers] of [
      { Authorization: `Bearer ${secret}` },
      { Cookie: `session=${secret}` },
      { 'User-Agent': `Bearer ${secret}` },
      { 'User-Agent': 'sk-live-2385-secret' },
      { 'User-Agent': `password ${secret}` },
      { 'X-Custom': 'safe-looking' },
    ].entries()) {
      const bad = await api(srv.baseUrl, 'POST', '/api/models', {
        key: `bad-2385-${i}`, model: 'mock:1b', protocol: 'openai-completions', baseUrl: 'http://mock.invalid', headers, by: 'ada',
      });
      assert.equal(bad.status, 400, `model headers ${JSON.stringify(headers)} must be refused`);
      assert.ok(!String(bad.body?.error ?? '').includes(secret), 'refusal must not echo the secret');
    }

    // registered model -> agent binding carries provider + static headers onto the agent model spec
    const bound = await api(srv.baseUrl, 'POST', '/api/agents', {
      seatKey: 'bound', prompt: 'You are bound.', modelKey: 'mock-2385', by: 'ada',
    });
    assert.equal(bound.status, 201, JSON.stringify(bound.body));
    assert.equal(bound.body.model.provider, 'opencode-go');
    assert.deepEqual(bound.body.model.headers, { 'User-Agent': 'manyhands-model/2385' });

    // inline model record also accepts and reads back the same validated headers
    const inline = await api(srv.baseUrl, 'POST', '/api/agents', {
      seatKey: 'inliner', prompt: 'You are inline.',
      model: { model: 'mock:1b', protocol: 'openai-completions', provider: 'opencode-go', baseUrl: 'http://mock.invalid', headers: { 'User-Agent': 'inline-ua/2385' } },
      by: 'ada',
    });
    assert.equal(inline.status, 201, JSON.stringify(inline.body));
    assert.deepEqual(inline.body.model.headers, { 'User-Agent': 'inline-ua/2385' });

    const refusedInline = await api(srv.baseUrl, 'POST', '/api/agents', {
      seatKey: 'leaker', prompt: 'No secrets.',
      model: { model: 'mock:1b', protocol: 'openai-completions', headers: { Authorization: `Bearer ${secret}` } },
      by: 'ada',
    });
    assert.equal(refusedInline.status, 400);
    const refusedPatch = await api(srv.baseUrl, 'PATCH', '/api/agents/inliner', {
      by: 'ada', model: { model: 'mock:1b', protocol: 'openai-completions', headers: { 'User-Agent': `Bearer ${secret}` } },
    });
    assert.equal(refusedPatch.status, 400);
    const patchedInline = await api(srv.baseUrl, 'PATCH', '/api/agents/inliner', {
      by: 'ada', model: { model: 'mock:1b', protocol: 'openai-completions', provider: 'opencode-go', headers: { 'user-agent': 'inline-ua-updated/2385' } },
    });
    assert.equal(patchedInline.status, 200, JSON.stringify(patchedInline.body));
    assert.deepEqual(patchedInline.body.model.headers, { 'User-Agent': 'inline-ua-updated/2385' });

    const patchedModel = await api(srv.baseUrl, 'PATCH', '/api/models/mock-2385', {
      by: 'ada', headers: { 'User-Agent': 'manyhands-model-updated/2385' },
    });
    assert.equal(patchedModel.status, 200, JSON.stringify(patchedModel.body));
    assert.deepEqual(patchedModel.body.headers, { 'User-Agent': 'manyhands-model-updated/2385' });
    const refusedModelPatch = await api(srv.baseUrl, 'PATCH', '/api/models/mock-2385', {
      by: 'ada', headers: { Authorization: `Bearer ${secret}` },
    });
    assert.equal(refusedModelPatch.status, 400);
    const clearedModel = await api(srv.baseUrl, 'PATCH', '/api/models/mock-2385', { by: 'ada', headers: null });
    assert.equal(clearedModel.status, 200, JSON.stringify(clearedModel.body));
    assert.equal(clearedModel.body.headers, null);

    const raw = fs.readFileSync(srv.boardFile, 'utf8');
    assert.ok(!raw.includes(secret), 'no rejected secret may enter the snapshotted board file');
    const models = (await api(srv.baseUrl, 'GET', '/api/models')).body.map((m) => m.key);
    assert.deepEqual(models, ['mock-2385']);
    const agents = (await api(srv.baseUrl, 'GET', '/api/agents')).body;
    assert.equal(agents.find((a) => a.seatKey === 'inliner').model.headers['User-Agent'], 'inline-ua-updated/2385');
  } finally { await srv.stop(); }
});

test('#2385 invalid stored headers fail loudly for the affected model, while other records stay usable on listings and graph projection', async () => {
  const secret = 'SYNTHETIC-2385-STORED-SECRET';
  const at = new Date().toISOString();
  const validModel = {
    '@id': 'https://scrumboard.local/model/valid', '@type': 'scrum:Model', 'scrum:modelKey': 'valid',
    name: 'valid', 'scrum:model': 'mock:1b', 'scrum:provider': 'opencode-go', 'scrum:protocol': 'openai-completions',
    'scrum:baseUrl': 'http://mock.invalid', 'scrum:capability': [], 'scrum:headers': { 'User-Agent': 'stored-good/2385' }, 'scrum:importedAt': at,
  };
  const tampered = {
    '@id': 'https://scrumboard.local/model/tampered', '@type': 'scrum:Model', 'scrum:modelKey': 'tampered',
    name: 'tampered', 'scrum:model': 'mock:1b', 'scrum:provider': 'opencode-go', 'scrum:protocol': 'openai-completions',
    'scrum:baseUrl': 'http://mock.invalid', 'scrum:capability': [],
    'scrum:headers': { Authorization: `Bearer ${secret}` }, 'scrum:importedAt': at,
  };
  const goodAgent = {
    '@id': 'https://scrumboard.local/agent/good-seat', '@type': 'scrum:Agent', 'scrum:seatKey': 'good-seat',
    name: 'good-seat', 'scrum:model': 'mock:1b',
    'scrum:modelSpec': { model: 'mock:1b', protocol: 'openai-completions', provider: 'opencode-go', baseUrl: 'http://mock.invalid', headers: { 'User-Agent': 'agent-good/2385' } },
    'scrum:importedAt': at,
  };
  const badAgent = {
    '@id': 'https://scrumboard.local/agent/bad-seat', '@type': 'scrum:Agent', 'scrum:seatKey': 'bad-seat',
    name: 'bad-seat', 'scrum:model': 'mock:1b',
    'scrum:modelSpec': { model: 'mock:1b', protocol: 'openai-completions', baseUrl: 'http://mock.invalid', headers: { Authorization: `Bearer ${secret}` } },
    'scrum:importedAt': at,
  };

  // The replica projection itself must not throw on the tampered record: the
  // model node and the valid model's headers project, the invalid headers are
  // omitted, and the error is recorded against the affected record.
  const before = invalidModelHeadersSeen.count;
  const store = buildGraphStore(domainToJsonLd(makeBoardFixture({ cards: [], nextShortId: 1, models: [validModel, tampered] })));
  const keys = queryGraph(store, 'SELECT ?k WHERE { ?m a scrum:Model ; scrum:modelKey ?k }').rows.map((r) => r.k).sort();
  assert.deepEqual(keys, ['tampered', 'valid'], 'both model nodes still project');
  const goodHeader = queryGraph(store, 'SELECT ?h WHERE { ?m a scrum:Model ; scrum:modelKey "valid" ; scrum:headers ?h }').rows;
  assert.equal(goodHeader.length, 1);
  assert.deepEqual(JSON.parse(goodHeader[0].h), { 'User-Agent': 'stored-good/2385' });
  assert.equal(queryGraph(store, 'SELECT ?h WHERE { ?m a scrum:Model ; scrum:modelKey "tampered" ; scrum:headers ?h }').rows.length, 0, 'invalid stored headers are omitted from the graph');
  assert.ok(invalidModelHeadersSeen.count >= before + 1, 'the record-scoped projection error is counted');
  assert.match(invalidModelHeadersSeen.samples.at(-1), /invalid stored headers for model "tampered"/);
  assert.ok(!JSON.stringify(invalidModelHeadersSeen.samples).includes(secret), 'the projection error never echoes the stored credential');

  // The affected model still fails loudly where its spec is materialised or called...
  const providerSeen = [];
  const provider = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      providerSeen.push({ model: body.model, headers: req.headers });
      if (String(body.model).startsWith('no-such-model-')) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'pong' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1 } }));
    });
  });
  await new Promise((r) => provider.listen(0, '127.0.0.1', r));
  const providerUrl = `http://127.0.0.1:${provider.address().port}`;
  validModel['scrum:baseUrl'] = providerUrl; tampered['scrum:baseUrl'] = providerUrl;
  const srv = await startRestServer({
    board: makeBoardFixture({ cards: [], nextShortId: 1, models: [validModel, tampered], agents: [goodAgent, badAgent] }),
  });
  try {
    // Listings stay 200, include every record, omit invalid headers and carry a record-scoped error.
    const list = await api(srv.baseUrl, 'GET', '/api/models');
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const byKey = Object.fromEntries(list.body.map((m) => [m.key, m]));
    assert.deepEqual(byKey.valid.headers, { 'User-Agent': 'stored-good/2385' });
    assert.equal(byKey.valid.headersError, undefined);
    assert.equal(byKey.tampered.headers, null, 'invalid model headers are omitted from the wire');
    assert.match(byKey.tampered.headersError, /invalid stored headers for model "tampered"/);
    assert.ok(!JSON.stringify(list.body).includes(secret), 'the wire never echoes a stored credential');

    const one = await api(srv.baseUrl, 'GET', '/api/models?key=tampered');
    assert.equal(one.status, 200, JSON.stringify(one.body));
    assert.equal(one.body.length, 1);
    assert.match(one.body[0].headersError, /invalid stored headers/);

    const agents = await api(srv.baseUrl, 'GET', '/api/agents');
    assert.equal(agents.status, 200, JSON.stringify(agents.body));
    const goodSeat = agents.body.find((a) => a.seatKey === 'good-seat');
    const badSeat = agents.body.find((a) => a.seatKey === 'bad-seat');
    assert.deepEqual(goodSeat.model.headers, { 'User-Agent': 'agent-good/2385' });
    assert.equal(goodSeat.headersError, undefined);
    assert.equal(badSeat.model.headers, undefined, 'invalid agent-model headers are omitted from the wire');
    assert.equal('headers' in badSeat.model, false);
    assert.match(badSeat.headersError, /invalid stored headers for agent "bad-seat"/);
    assert.ok(!JSON.stringify(agents.body).includes(secret), 'the agent wire never echoes a stored credential');

    // The affected model's probe/bind calls fail loudly...
    const probeBad = await api(srv.baseUrl, 'POST', '/api/models/tampered/probe', { by: 'ada' });
    assert.equal(probeBad.status, 500);
    assert.match(probeBad.body.error, /invalid stored headers for model "tampered"/);
    assert.ok(!probeBad.body.error.includes(secret), 'loud error must not echo a stored credential');
    const bindBad = await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'tampered-seat', prompt: 'No.', modelKey: 'tampered', by: 'ada' });
    assert.equal(bindBad.status, 500);
    assert.match(bindBad.body.error, /invalid stored headers for model "tampered"/);

    // ...while another record stays fully usable: its probe and bind succeed.
    const probeGood = await api(srv.baseUrl, 'POST', '/api/models/valid/probe', { by: 'ada', timeoutMs: 5000 });
    assert.equal(probeGood.status, 200, JSON.stringify(probeGood.body));
    assert.equal(probeGood.body.real.klass, 'answers');
    const bindGood = await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'valid-seat', prompt: 'Yes.', modelKey: 'valid', by: 'ada' });
    assert.equal(bindGood.status, 201, JSON.stringify(bindGood.body));
    assert.deepEqual(bindGood.body.model.headers, { 'User-Agent': 'stored-good/2385' });
    const realProbe = providerSeen.find((r) => r.model === 'mock:1b');
    assert.ok(realProbe, 'the valid model actually reached its provider');
    assert.equal(realProbe.headers['user-agent'], 'stored-good/2385');

    // Graph query over HTTP also stays up and omits the invalid headers.
    const graph = await api(srv.baseUrl, 'POST', '/api/graph', { query: 'SELECT ?k WHERE { ?m a scrum:Model ; scrum:modelKey ?k }' });
    assert.equal(graph.status, 200, JSON.stringify(graph.body));
    assert.deepEqual(graph.body.rows.map((r) => r.k).sort(), ['tampered', 'valid']);
    const graphHeaders = await api(srv.baseUrl, 'POST', '/api/graph', { query: 'SELECT ?k ?h WHERE { ?m a scrum:Model ; scrum:modelKey ?k ; scrum:headers ?h }' });
    assert.equal(graphHeaders.status, 200, JSON.stringify(graphHeaders.body));
    assert.equal(graphHeaders.body.rows.length, 1);
    assert.equal(graphHeaders.body.rows[0].k, 'valid');
  } finally { await srv.stop(); await new Promise((r) => provider.close(r)); }
});

test('#2385 MCP inline agent_create cannot name a provider (no Go opt-in); a registered modelKey can', async () => {
  const rest = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const mcp = await startMcpServer({ restApiBase: rest.baseUrl });
  try {
    const session = await mcpSession(mcp.mcpUrl);
    const textOf = (r) => r?.result?.content?.[0]?.text ?? r?.content?.[0]?.text ?? '';
    const jsonOf = (r) => { try { return JSON.parse(textOf(r)); } catch { return null; } };

    const reg = await session.callTool('model_register', {
      key: 'mcp-go', model: 'mock:1b', provider: 'opencode-go', protocol: 'openai-completions',
      baseUrl: 'http://mock.invalid', headers: { 'User-Agent': 'mcp-go/2385' }, by: 'ada',
    });
    assert.ok(!reg.error && !reg.result?.isError, JSON.stringify(reg).slice(0, 300));
    assert.equal(jsonOf(reg)?.provider, 'opencode-go');

    // Inline model tries to send provider; the MCP schema has no such field and
    // refuses extra keys, so it cannot opt into Go.
    const inlineRefused = await session.callTool('agent_create', {
      seatKey: 'mcp-inline', prompt: 'Inline.', by: 'ada',
      model: { model: 'mock:1b', protocol: 'openai-completions', baseUrl: 'http://mock.invalid', provider: 'opencode-go', headers: { 'User-Agent': 'inline-mcp/2385' } },
    });
    assert.equal(inlineRefused.result?.isError, true, JSON.stringify(inlineRefused).slice(0, 300));
    assert.match(textOf(inlineRefused), /Unrecognized key: "provider"/);
    const inline = await session.callTool('agent_create', {
      seatKey: 'mcp-inline', prompt: 'Inline.', by: 'ada',
      model: { model: 'mock:1b', protocol: 'openai-completions', baseUrl: 'http://mock.invalid', headers: { 'User-Agent': 'inline-mcp/2385' } },
    });
    assert.ok(!inline.error && !inline.result?.isError, JSON.stringify(inline).slice(0, 300));
    const inlineAgent = jsonOf(inline);
    assert.equal(inlineAgent.model.provider, undefined, 'inline MCP model cannot opt into provider opencode-go');
    assert.equal(isOpencodeGoModel(inlineAgent.model), false);
    assert.deepEqual(inlineAgent.model.headers, { 'User-Agent': 'inline-mcp/2385' });

    // Registered modelKey keeps the provider and opts into Go, with its static headers.
    const bound = await session.callTool('agent_create', { seatKey: 'mcp-bound', prompt: 'Bound.', modelKey: 'mcp-go', by: 'ada' });
    assert.ok(!bound.error && !bound.result?.isError, JSON.stringify(bound).slice(0, 300));
    const boundAgent = jsonOf(bound);
    assert.equal(boundAgent.model.provider, 'opencode-go');
    assert.equal(isOpencodeGoModel(boundAgent.model), true);
    assert.deepEqual(boundAgent.model.headers, { 'User-Agent': 'mcp-go/2385' });
  } finally { await mcp.stop(); await rest.stop(); }
});

test('#2385 a known fake API key is absent from the persisted record, wire model, and every header except Authorization', async () => {
  const fakeKey = 'sk-2385-FAKE-API-KEY-NEVER-PERSIST-9f3a2c7d';
  const seen = [];
  const provider = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      seen.push({ headers: req.headers, model: body.model });
      if (String(body.model).startsWith('no-such-model-')) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end(`model "${body.model}" not found`);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'pong' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1 } }));
    });
  });
  await new Promise((r) => provider.listen(0, '127.0.0.1', r));
  const providerUrl = `http://127.0.0.1:${provider.address().port}`;
  const srv = await startRestServer({
    board: makeBoardFixture({ cards: [], nextShortId: 1 }),
    env: { MOCK_2385_KEY: fakeKey },
  });
  try {
    const created = await api(srv.baseUrl, 'POST', '/api/models', {
      key: 'go-key-test', name: 'Go Key Test', model: 'mock:1b', provider: 'opencode-go',
      protocol: 'openai-completions', baseUrl: providerUrl, apiKeyRef: 'MOCK_2385_KEY',
      headers: { 'User-Agent': 'key-test-ua/2385' }, by: 'ada',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.apiKeyRef, 'MOCK_2385_KEY');
    assert.ok(!JSON.stringify(created.body).includes(fakeKey), 'POST wire model must not carry the key');

    const wire = await api(srv.baseUrl, 'GET', '/api/models?key=go-key-test');
    assert.equal(wire.status, 200);
    assert.ok(!JSON.stringify(wire.body).includes(fakeKey), 'GET wire model must not carry the key');
    const bound = await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'key-bound', prompt: 'Be brief.', modelKey: 'go-key-test', by: 'ada' });
    assert.equal(bound.status, 201, JSON.stringify(bound.body));
    assert.ok(!JSON.stringify(bound.body).includes(fakeKey), 'agent wire model must not carry the key');

    // #2530: the keyed record points at a model on this machine, which is never given a key: refused before any call
    const refusedProbe = await api(srv.baseUrl, 'POST', '/api/models/go-key-test/probe', { by: 'ada', timeoutMs: 5000 });
    assert.equal(refusedProbe.status, 200, JSON.stringify(refusedProbe.body));
    assert.equal(refusedProbe.body.real.code, 'KEY_TO_LOCAL');
    assert.equal(seen.length, 0, 'nothing reached the stand-in');
    assert.ok(!JSON.stringify(refusedProbe.body).includes(fakeKey), 'probe result must not carry the key');
    // the same record without its key: the headers still travel, and no Authorization at all
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/models/go-key-test', { apiKeyRef: null, by: 'ada' })).status, 200);
    const probed = await api(srv.baseUrl, 'POST', '/api/models/go-key-test/probe', { by: 'ada', timeoutMs: 5000 });
    assert.equal(probed.status, 200, JSON.stringify(probed.body));
    assert.equal(probed.body.real.klass, 'answers');
    assert.equal(probed.body.control.klass, 'no-such-id');
    assert.ok(seen.length >= 2, 'real + control probes were sent');
    const real = seen.find((r) => r.model === 'mock:1b');
    const control = seen.find((r) => String(r.model).startsWith('no-such-model-'));
    assert.ok(real && control, 'both a real and a control request reached the mock provider');
    assert.equal(real.headers.authorization, undefined);
    assert.equal(control.headers.authorization, undefined);
    assert.equal(real.headers['user-agent'], 'key-test-ua/2385');
    assert.equal(control.headers['user-agent'], 'key-test-ua/2385');
    assert.match(real.headers['x-opencode-session'], /^manyhands-[0-9a-f]{32}$/);
    assert.equal(real.headers['x-opencode-session'], control.headers['x-opencode-session'], 'real and control probe share one session');
    for (const req of [real, control]) {
      for (const [name, value] of Object.entries(req.headers)) {
        if (name.toLowerCase() === 'authorization') continue;
        assert.ok(!String(value).includes(fakeKey), `header ${name} must not carry the API key`);
      }
    }

    // Direct adapter call with the same fake key: Authorization alone holds it.
    const direct = [];
    await callModel(
      goModel('mock:1b', { baseUrl: providerUrl, apiKeyRef: 'MOCK_2385_KEY', headers: { 'User-Agent': 'key-test-ua/2385' } }),
      MSGS,
      { apiKey: fakeKey, session: 'key-test-session', transport: async (req) => { direct.push(req); return openaiOk('ok'); } },
    );
    assert.equal(direct[0].headers.Authorization, `Bearer ${fakeKey}`);
    for (const [name, value] of Object.entries(direct[0].headers)) {
      if (name === 'Authorization') continue;
      assert.ok(!String(value).includes(fakeKey), `direct header ${name} must not carry the API key`);
    }

    const raw = fs.readFileSync(srv.boardFile, 'utf8');
    assert.ok(!raw.includes(fakeKey), 'the resolved API key must never enter the persisted board record');
    assert.ok(raw.includes('MOCK_2385_KEY'), 'only the env-var reference is persisted');
  } finally { await srv.stop(); await new Promise((r) => provider.close(r)); }
});

function captureCallModel(sent) {
  return (agent, messages, opts) => callModel(agent, messages, {
    ...opts,
    transport: async (req) => { sent.push(req); return openaiOk('REPLY: ok'); },
  });
}

test('#2385 x-opencode-session is stable for a wake and for a conversation, and differs across them', async () => {
  const agent = {
    seatKey: 'gizmo', name: 'Gizmo', systemPrompt: 'Be brief.',
    model: goModel('m', { headers: { 'User-Agent': 'wake-ua/2385' } }),
  };
  const post = async () => ({ id: 'p-1' });
  const wake1 = { id: 'm-1', author: 'ada', body: '@gizmo one', createdAt: '2026-12-16T10:00:00Z' };
  const wake1Again = { ...wake1 };
  const wake2 = { id: 'm-2', author: 'ada', body: '@gizmo two', createdAt: '2026-12-16T10:01:00Z' };
  const talkA1 = { id: 'm-3', conversation: 'talk-a', author: 'ada', body: '@gizmo a1', createdAt: '2026-12-16T10:02:00Z' };
  const talkA2 = { id: 'm-4', conversation: 'talk-a', author: 'ada', body: '@gizmo a2', createdAt: '2026-12-16T10:03:00Z' };
  const talkB = { id: 'm-5', conversation: 'talk-b', author: 'ada', body: '@gizmo b1', createdAt: '2026-12-16T10:04:00Z' };

  const sessionOf = async (wake) => {
    const sent = [];
    const r = await guestOnce({ agent, wake, callModel: captureCallModel(sent), post, ledgerFile: tmpLedger() });
    assert.equal(r.posted, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].headers['User-Agent'], 'wake-ua/2385');
    const s = sent[0].headers['x-opencode-session'];
    assert.match(s, /^manyhands-[0-9a-f]{32}$/);
    return s;
  };

  const s1 = await sessionOf(wake1);
  const s1b = await sessionOf(wake1Again);
  const s2 = await sessionOf(wake2);
  const a1 = await sessionOf(talkA1);
  const a2 = await sessionOf(talkA2);
  const b = await sessionOf(talkB);
  assert.equal(s1, s1b, 'same wake id is stable across separate calls');
  assert.notEqual(s1, s2, 'different wake ids get different sessions');
  assert.equal(a1, a2, 'wakes in the same conversation share one session');
  assert.notEqual(a1, b, 'different conversations get different sessions');
  assert.notEqual(a1, s1, 'a conversation session is distinct from a bare wake session');
  assert.equal(opencodeSessionId({ seatKey: 'gizmo', wake: wake1 }), opencodeSessionId({ seatKey: 'gizmo', wakeId: 'm-1' }));
});

test('#2385 one wake with tool hops carries the SAME x-opencode-session and static User-Agent on every call', async () => {
  const sent = [];
  const responses = [
    {
      status: 200,
      body: { choices: [{ message: { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'card_get', arguments: '{}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 2 } },
      rawBody: '{}',
    },
    openaiOk('REPLY: looked'),
  ];
  const agent = {
    seatKey: 'gizmo', name: 'Gizmo', systemPrompt: 'Be brief.', toolGrants: ['card_get'],
    model: goModel('m', { headers: { 'User-Agent': 'tools-ua/2385' } }),
  };
  const wake = { id: 'm-tools', conversation: 'talk-tools', author: 'ada', body: '@gizmo look', createdAt: '2026-12-16T10:00:00Z' };
  await guestOnce({
    agent, wake,
    callModel: (a, m, o) => callModel(a, m, {
      ...o,
      transport: async (req) => { sent.push(req); return responses.length > 1 ? responses.shift() : responses[0]; },
    }),
    execute: async () => ({ id: 'card-1', title: 'a card' }),
    post: async () => ({ id: 'p-tools' }),
    ledgerFile: tmpLedger(),
  });
  assert.equal(sent.length, 2, 'one tool call plus the final answer');
  assert.equal(sent[0].headers['User-Agent'], 'tools-ua/2385');
  assert.equal(sent[1].headers['User-Agent'], 'tools-ua/2385');
  assert.equal(sent[0].headers['x-opencode-session'], sent[1].headers['x-opencode-session']);
  assert.equal(sent[0].headers['x-opencode-session'], opencodeSessionId({ seatKey: 'gizmo', wake }));
});

test('#2385 session header is Go-only: other providers never receive it, even when a wake or explicit session exists', async () => {
  assert.equal(isOpencodeGoModel(goModel('m')), true);
  assert.equal(isOpencodeGoModel({ model: 'm', protocol: 'openai-completions', provider: 'openrouter' }), false);
  assert.equal(isOpencodeGoModel({ model: 'm', protocol: 'openai-completions' }), false);
  assert.equal(isOpencodeGoModel({ model: 'm', protocol: 'ollama-native', provider: 'opencode-go' }), false);

  const direct = [];
  await callModel(
    { model: 'm', protocol: 'openai-completions', provider: 'openrouter', baseUrl: 'http://mock.invalid', headers: { 'User-Agent': 'other-ua/2385' } },
    MSGS,
    { session: 'explicit-session-must-not-leak', transport: async (req) => { direct.push(req); return openaiOk(); } },
  );
  assert.equal(direct[0].headers['User-Agent'], 'other-ua/2385');
  assert.equal(direct[0].headers['x-opencode-session'], undefined);

  const probed = [];
  await probeModel(
    { model: 'm', protocol: 'openai-completions', provider: 'openrouter', baseUrl: 'http://mock.invalid' },
    { session: 'probe-session-must-not-leak', transport: async (req) => { probed.push(req); return openaiOk('pong'); } },
  );
  assert.equal(probed[0].headers['x-opencode-session'], undefined);

  const sent = [];
  const agent = {
    seatKey: 'gizmo', name: 'Gizmo', systemPrompt: 'Be brief.',
    model: { model: 'm', protocol: 'openai-completions', provider: 'openrouter', baseUrl: 'http://mock.invalid', headers: { 'User-Agent': 'other-wake-ua/2385' } },
  };
  const wake = { id: 'm-other', conversation: 'talk-other', author: 'ada', body: '@gizmo hi', createdAt: '2026-12-16T10:00:00Z' };
  const r = await guestOnce({ agent, wake, callModel: captureCallModel(sent), post: async () => ({ id: 'p-other' }), ledgerFile: tmpLedger() });
  assert.equal(r.posted, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].headers['User-Agent'], 'other-wake-ua/2385');
  assert.equal(sent[0].headers['x-opencode-session'], undefined, 'a non-Go wake must not carry x-opencode-session');
});

test('#2385 Ollama requests get no added headers, including courtesyUnload', async () => {
  const ollama = { model: 'gemma3:12b', protocol: 'ollama-native', provider: 'ollama', baseUrl: 'http://localhost:11434', headers: { 'User-Agent': 'ollama-ua/2385' } };
  const sent = [];
  await callModel(ollama, MSGS, {
    session: 'ollama-session-should-not-send',
    transport: async (req) => { sent.push(req); return ollamaOk('hi'); },
  });
  assert.deepEqual(sent[0].headers, { 'Content-Type': 'application/json' });

  const probed = [];
  await probeModel(ollama, {
    session: 'ollama-probe-session-should-not-send',
    transport: async (req) => { probed.push(req); return ollamaOk('pong'); },
  });
  assert.deepEqual(probed[0].headers, { 'Content-Type': 'application/json' });

  const unloaded = [];
  const out = await courtesyUnload(ollama, {
    transport: async (req) => { unloaded.push(req); return { status: 200, body: { done: true }, rawBody: '{}' }; },
  });
  assert.equal(out.unloaded, true);
  assert.deepEqual(unloaded[0].headers, { 'Content-Type': 'application/json' });
});

test('#2385 negative control: without a wake/conversation or explicit session, no x-opencode-session is invented', async () => {
  const sent = [];
  await callModel(
    { model: 'm', protocol: 'openai-completions', baseUrl: 'http://mock.invalid' },
    MSGS,
    { transport: async (req) => { sent.push(req); return openaiOk(); } },
  );
  assert.equal(sent[0].headers['x-opencode-session'], undefined);
  assert.equal(sent[0].headers['User-Agent'], undefined);
  assert.deepEqual(modelRequestHeaders({ model: 'm', protocol: 'openai-completions' }), { 'Content-Type': 'application/json' });
  assert.deepEqual(modelRequestHeaders({ model: 'm', protocol: 'openai-completions', provider: 'openrouter' }, { session: 'ignored' }), { 'Content-Type': 'application/json' });
});
