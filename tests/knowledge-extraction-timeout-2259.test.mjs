/**
 * #2259 — the extractor's provider call has a DEADLINE. createOpenRouterModel().send() called fetch with no signal, so a
 * provider connection that never answered (or answered headers and never finished the body) held the call forever: the
 * paid bench sat at 0% CPU on one ESTABLISHED connection for 24 min, twice on the same PDF, and the production extractor
 * runs the same code. A call that passes its deadline now rejects, is written to the ledger as a timeout with the size of
 * the request it was sending (so a stall can be told from an oversized request), and the extractor counts it as a failed
 * provider call under its existing rules.
 *
 *   T1  a fetch that never answers, and ignores the abort signal: send() rejects within the deadline, and the ledger row
 *       says timeout, the deadline and the request size
 *   T2  headers arrive and the BODY never finishes: the deadline covers reading the body too
 *   T3  a call that answers inside the deadline is unchanged (control)
 *   T4  the default deadline is above the slowest successful extractor call measured (683 s on 2026-11-17), and an explicit
 *       value or SCRUM_EXTRACT_TIMEOUT_MS sets it; a value that is not a positive whole number is refused
 *   T5  through the extractor: a timed-out window is a failed provider call (a failure the run reports), never a hang
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createOpenRouterModel, EXTRACT_TIMEOUT_DEFAULT_MS, extractTimeoutMs } from '../core/knowledge-extraction-adapters.mjs';
import { createExtractor, ingestSource } from '../core/knowledge-extraction.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';

const never = () => new Promise(() => {});
const okBody = { choices: [{ message: { content: JSON.stringify({ title: 't', synopsis: 's', items: [] }) }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 4 } };
function ledger() { const rows = []; return { rows, recordModelCall: async (r) => { rows.push(r); } }; }
const BODY = { messages: [{ role: 'user', content: 'x'.repeat(5000) }] };

async function settlesWithin(p, ms) {
  let timer;
  const out = await Promise.race([p.then((v) => ({ v }), (e) => ({ e })), new Promise((r) => { timer = setTimeout(() => r({ hung: true }), ms); })]);
  clearTimeout(timer);
  return out;
}

test('T1 a fetch that never answers (and ignores the abort): send() rejects within the deadline; the ledger says timeout and the request size', async () => {
  const l = ledger();
  const m = createOpenRouterModel({ apiKey: 'k', modelId: 'm', fetchImpl: () => never(), ledger: l, timeoutMs: 150 });
  const r = await settlesWithin(m.send(BODY), 3000);
  assert.ok(!r.hung, 'send() still hanging 3 s after a 150 ms deadline');
  assert.ok(r.e, 'send() resolved instead of rejecting');
  assert.match(String(r.e.message), /timed out after 150 ms/);
  assert.equal(l.rows.length, 1);
  assert.equal(l.rows[0].ok, false);
  assert.match(l.rows[0].error, /^transport: timed out after 150 ms/);
  assert.match(l.rows[0].error, /request \d+ bytes/, 'the row does not say how big the request was');
});

test('T2 headers arrive and the body never finishes: the deadline covers reading the body', async () => {
  const l = ledger();
  const fetchImpl = async () => ({ status: 200, text: () => never() });
  const m = createOpenRouterModel({ apiKey: 'k', modelId: 'm', fetchImpl, ledger: l, timeoutMs: 150 });
  const r = await settlesWithin(m.send(BODY), 3000);
  assert.ok(!r.hung, 'send() hung reading the body');
  assert.match(String(r.e?.message), /timed out after 150 ms/);
  assert.match(l.rows[0].error, /^transport: timed out/);
});

test('T3 control: a call that answers inside the deadline is unchanged, and its signal reaches fetch', async () => {
  const l = ledger();
  let sawSignal = false;
  const fetchImpl = async (_u, init) => { sawSignal = init?.signal instanceof AbortSignal; return { status: 200, text: async () => JSON.stringify(okBody) }; };
  const m = createOpenRouterModel({ apiKey: 'k', modelId: 'm', fetchImpl, ledger: l, timeoutMs: 5000 });
  const r = await m.send(BODY);
  assert.equal(r.status, 200);
  assert.equal(r.finished, true);
  assert.deepEqual(r.json, { title: 't', synopsis: 's', items: [] });
  assert.equal(l.rows[0].ok, true);
  assert.ok(sawSignal, 'fetch was not given an abort signal, so a real socket would stay open after the deadline');
});

test('T4 the default deadline is above the slowest successful call measured; an explicit value or the env sets it; a bad value is refused', () => {
  assert.ok(EXTRACT_TIMEOUT_DEFAULT_MS > 683_000, `default ${EXTRACT_TIMEOUT_DEFAULT_MS} ms would have failed a 683 s call that succeeded`);
  assert.equal(extractTimeoutMs({}), EXTRACT_TIMEOUT_DEFAULT_MS);
  assert.equal(extractTimeoutMs({ SCRUM_EXTRACT_TIMEOUT_MS: '1200000' }), 1_200_000);
  assert.throws(() => extractTimeoutMs({ SCRUM_EXTRACT_TIMEOUT_MS: 'soon' }), /SCRUM_EXTRACT_TIMEOUT_MS/);
  assert.throws(() => extractTimeoutMs({ SCRUM_EXTRACT_TIMEOUT_MS: '0' }), /SCRUM_EXTRACT_TIMEOUT_MS/);
  assert.throws(() => createOpenRouterModel({ apiKey: 'k', modelId: 'm', timeoutMs: -5 }), /timeoutMs/);
});

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY} (a skip is not a pass)`;
let exec, client, STORE;
before(async () => {
  if (SKIP) return;
  STORE = tmpStore('kx-timeout-');
  exec = await startExecutor({ store: STORE, datasetId: 'kx-timeout', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-timeout', timeoutMs: 30000 });
});
after(async () => { await killExecutor(exec); if (STORE) fs.rmSync(STORE, { recursive: true, force: true }); });

test('T5 through the extractor on a throwaway graph: a timed-out window is a failed provider call, and the run finishes', { skip: SKIP }, async () => {
  const l = ledger();
  const model = createOpenRouterModel({ apiKey: 'k', modelId: 'm', fetchImpl: () => never(), ledger: l, timeoutMs: 100 });
  const runs = { ensureProcedureVersion: async () => 'https://scrumboard.local/procedure-version/t5', createRun: async () => `https://scrumboard.local/activity/t5-${crypto.randomUUID()}`, generated: async () => {} };
  const extractor = createExtractor({ graphClient: client, runs, model, registry: new Set(['scrum:relatedTo']), actor: 'extractor', maxCalls: 3 });
  const text = Array.from({ length: 30 }, (_, i) => `Line ${i} of a document that is long enough to be read as real text by the extractor.`).join('\n');
  const source = ingestSource({ text, url: 'https://example.test/t5', encodingFormat: 'text/plain', retrievedAt: new Date().toISOString() });
  const r = await settlesWithin(extractor.run({ source, modelKey: 'm', prompt: 'p' }), 10000);
  assert.ok(!r.hung, 'the extractor run hung on a provider call that never answered');
  assert.ok(!r.e, `the run threw: ${r.e?.message}`);
  assert.ok(l.rows.length >= 1 && l.rows.every((x) => /^transport: timed out/.test(x.error)), JSON.stringify(l.rows.map((x) => x.error)));
  assert.notEqual(r.v.outcome, 'complete', `a run whose every call timed out reported ${r.v.outcome}`);
});
