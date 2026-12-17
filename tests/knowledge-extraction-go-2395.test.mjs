/**
 * #2395 — the extractor's provider call takes its headers and provider from the MODEL RECORD, so it can run on
 * OpenCode Go. Go refuses any request without an x-opencode-session header (measured: 400 MissingSessionID), and the
 * adapter used to send only content-type and Authorization, and wrote provider 'openrouter' on every ledger row.
 *
 *   G1  a Go record: every call carries x-opencode-session (the SAME value across calls of one adapter) and the
 *       bearer; every ledger row, refused ones included, says provider opencode-go
 *   G2  no record, or an OpenRouter record: no session header, and the ledger still says openrouter
 *   G3  a record whose protocol is not openai-completions is refused when the adapter is built, before any call
 *   G4  the key's variable: OPENROUTER_API_KEY by default, SCRUM_EXTRACT_API_KEY_ENV names another; a name that is
 *       not an env-var name is refused
 *   G5  a key variable that is not the record's apiKeyRef is refused, naming both VARIABLES and no value: one
 *       provider's key must never travel to another provider's host
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOpenRouterModel, extractApiKeyEnv, checkKeyForRecord } from '../core/knowledge-extraction-adapters.mjs';

const GO = { key: 'go-flash', model: 'deepseek-v4.1-flash', provider: 'opencode-go', protocol: 'openai-completions', baseUrl: 'https://go.invalid/v1', apiKeyRef: 'OPENCODE_GO_API_KEY', headers: null };
const OR = { key: 'or-flash', model: 'deepseek/deepseek-v4-flash-0731', provider: 'openrouter', protocol: 'openai-completions', baseUrl: 'https://openrouter.invalid/api/v1', apiKeyRef: 'OPENROUTER_API_KEY', headers: null };

/** A provider that answers like Go: 400 MissingSessionID without the header, a finished answer with it. */
function goLike() {
  const wire = [];
  const fetchImpl = async (url, opts = {}) => {
    const h = Object.fromEntries(Object.entries(opts.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    wire.push({ url: String(url), headers: h });
    if (!h['x-opencode-session']) return new Response(JSON.stringify({ error: { message: 'Request is missing x-opencode-session' } }), { status: 400, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"items":[]}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { wire, fetchImpl };
}

test('#2395 G1 — a Go record: each call carries one stable x-opencode-session and the bearer; the ledger says opencode-go', async () => {
  const { wire, fetchImpl } = goLike();
  const rows = [];
  const m = createOpenRouterModel({ apiKey: 'go-test-not-a-real-key', baseUrl: GO.baseUrl, modelId: GO.model, record: GO, fetchImpl, ledger: { recordModelCall: async (r) => rows.push(r) }, by: 'gizmo' });
  const a = await m.send({ messages: [] });
  const b = await m.send({ messages: [] });
  assert.equal(a.status, 200, 'Go answered: the session header was there');
  assert.equal(b.status, 200);
  assert.equal(wire.length, 2);
  assert.match(wire[0].headers['x-opencode-session'] ?? '', /^manyhands-[0-9a-f]{32}$/, 'the session header is sent');
  assert.equal(wire[1].headers['x-opencode-session'], wire[0].headers['x-opencode-session'], 'and is the same on every call of one adapter');
  assert.equal(wire[0].headers.authorization, 'Bearer go-test-not-a-real-key', 'the key travels in the header');
  assert.equal(rows.length, 2);
  for (const r of rows) { assert.equal(r.provider, 'opencode-go', 'the ledger names the provider from the record'); assert.equal(r.ok, true); }
  assert.ok(!JSON.stringify(rows).includes('go-test-not-a-real-key'), 'the key is never on a ledger row');
});

test('#2395 G1 — a refused Go call (a record that names Go but the provider still says 400) is ledgered as opencode-go too', async () => {
  const rows = [];
  const fetchImpl = async () => new Response(JSON.stringify({ error: { message: 'nope' } }), { status: 400 });
  const m = createOpenRouterModel({ apiKey: 'k', baseUrl: GO.baseUrl, modelId: GO.model, record: GO, fetchImpl, ledger: { recordModelCall: async (r) => rows.push(r) } });
  const r = await m.send({ messages: [] });
  assert.equal(r.status, 400);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider, 'opencode-go');
  assert.equal(rows[0].ok, false);
});

test('#2395 G2 — no record, or an OpenRouter record: no session header, and the ledger still says openrouter', async () => {
  for (const record of [undefined, OR]) {
    const wire = [], rows = [];
    const fetchImpl = async (url, opts = {}) => {
      wire.push(Object.fromEntries(Object.entries(opts.headers || {}).map(([k, v]) => [k.toLowerCase(), v])));
      return new Response(JSON.stringify({ choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] }), { status: 200 });
    };
    const m = createOpenRouterModel({ apiKey: 'sk-or-test-not-a-real-key', baseUrl: OR.baseUrl, modelId: OR.model, record, fetchImpl, ledger: { recordModelCall: async (r) => rows.push(r) } });
    await m.send({ messages: [] });
    assert.equal(wire[0]['x-opencode-session'], undefined, `no session header (record: ${record ? record.key : 'none'})`);
    assert.equal(wire[0].authorization, 'Bearer sk-or-test-not-a-real-key');
    assert.equal(wire[0]['content-type'], 'application/json');
    assert.equal(rows[0].provider, 'openrouter');
  }
});

test('#2395 G3 — a record whose protocol is not openai-completions is refused before any call', () => {
  let called = false;
  const fetchImpl = async () => { called = true; return new Response('{}'); };
  assert.throws(() => createOpenRouterModel({ apiKey: 'k', baseUrl: 'http://localhost:11434', modelId: 'x:1b', record: { key: 'local', provider: 'ollama', protocol: 'ollama-native' }, fetchImpl }), /ollama-native/);
  assert.equal(called, false);
});

test('#2395 G4 — the key variable: OPENROUTER_API_KEY by default; SCRUM_EXTRACT_API_KEY_ENV names another; a malformed name is refused', () => {
  assert.equal(extractApiKeyEnv({}), 'OPENROUTER_API_KEY');
  assert.equal(extractApiKeyEnv({ SCRUM_EXTRACT_API_KEY_ENV: '' }), 'OPENROUTER_API_KEY');
  assert.equal(extractApiKeyEnv({ SCRUM_EXTRACT_API_KEY_ENV: 'OPENCODE_GO_API_KEY' }), 'OPENCODE_GO_API_KEY');
  assert.throws(() => extractApiKeyEnv({ SCRUM_EXTRACT_API_KEY_ENV: 'sk-or-v1-abc' }), /SCRUM_EXTRACT_API_KEY_ENV/);
  assert.throws(() => extractApiKeyEnv({ SCRUM_EXTRACT_API_KEY_ENV: 'A B' }), /SCRUM_EXTRACT_API_KEY_ENV/);
});

test('#2395 G5 — a key variable that is not the record\'s apiKeyRef is refused, naming both variables and no value', () => {
  assert.doesNotThrow(() => checkKeyForRecord('OPENCODE_GO_API_KEY', GO));
  assert.doesNotThrow(() => checkKeyForRecord('OPENROUTER_API_KEY', OR));
  assert.doesNotThrow(() => checkKeyForRecord('OPENROUTER_API_KEY', { ...OR, apiKeyRef: null }), 'a record that names no key variable keeps the old behaviour');
  assert.throws(() => checkKeyForRecord('OPENROUTER_API_KEY', GO), (e) => /OPENROUTER_API_KEY/.test(e.message) && /OPENCODE_GO_API_KEY/.test(e.message) && /go-flash/.test(e.message));
});
