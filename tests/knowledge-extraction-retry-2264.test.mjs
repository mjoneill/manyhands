/**
 * #2264 — a window's call is capped to fit the job, and a failed window gets ONE retry with changed sampling.
 *
 * Measured (model-call ledger, agent=extractor, 2026-12-06 18:39Z–23:07Z, 600 calls): 590 finished on "stop" with output
 * p50 1,641 / p90 20,189 / p99 38,259 / max 55,599 tokens. 7 ran to the provider's 131,072-token ceiling (233–362 s each),
 * 2 finished "error", and 1 was refused 503 ("the model is repeating the same chunk"); that one zeroed a one-window page.
 *
 * ROWS
 *   K1  every request carries max_tokens = WINDOW_MAX_TOKENS, which sits above the largest output that ever finished
 *   K2  a window whose first call loops to "length" is retried once, changed from the first call (#2276: reasoning off,
 *       where #2264 sent a seed and temperature); the retry's answer publishes and the run is complete
 *   K3  a one-window source whose first call is refused 503 publishes on the retry, so the page no longer scores 0
 *   K4  a window that fails twice stays failed: exactly two calls, never a third
 *   K5  a TIMEOUT is never retried (#2259)
 *   K6  the retry counts against the call limit: with maxCalls 1, nothing is retried
 *   K7  CONTROL: a window that answers first time makes one call, with nothing changed (#2276: no reasoning field)
 *   K8  the OpenRouter adapter sends max_tokens, seed and temperature, and records them as the ledger row's sampling
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createGraphClient } from '../core/graph-client.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { ingestSource, createExtractor, WINDOW_MAX_TOKENS } from '../core/knowledge-extraction.mjs';
import { createOpenRouterModel } from '../core/knowledge-extraction-adapters.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
const REGISTRY = new Set(['scrum:relatedTo', 'scrum:dependsOn', 'schema:isPartOf']);
const LARGEST_FINISHED_OUTPUT = 55_599;   // the ledger, above

const line = (i) => `Paragraph ${i} says that the harness keeps state number ${i} between the model and the world it acts on.`;
const text = (n) => Array.from({ length: n }, (_, i) => line(i)).join('\n');
const ANSWER = (body) => {
  const last = body.messages[1].content.split('\n').at(-1).match(/^\[(\d+)\] (.*)$/);
  return { status: 200, stopReason: 'stop', finished: true, json: { title: 't', synopsis: 's',
    items: [{ block: Number(last[1]), type: 'empirical', span: last[2], subject: `state-${last[1]}`, predicate: 'scrum:relatedTo', object: 'harness' }] } };
};
const LOOP = { status: 200, stopReason: 'length', finished: false, json: null };
const REFUSED = { status: 503, json: null };
const isSummary = (b) => /^This source was read in \d+ windows/.test(b.messages[1].content);
/** `script(k)` answers the k-th window call (0-based): 'ok', 'loop', '503', 'timeout'. */
function scripted(script) {
  const calls = [];
  return { calls, async send(body) {
    if (isSummary(body)) return { status: 200, stopReason: 'stop', finished: true, json: { title: 'W', synopsis: 'w', items: [] } };
    const k = calls.length; calls.push(body);
    const s = script(k);
    if (s === 'loop') return LOOP;
    if (s === '503') return REFUSED;
    if (s === 'timeout') { const e = new Error('timed out after 900000 ms'); e.code = 'EXTRACT_TIMEOUT'; throw e; }
    return ANSWER(body);
  } };
}
const runs = () => ({ async ensureProcedureVersion() { return 'https://scrumboard.local/procedure-version/pv1'; },
  async createRun() { return `https://scrumboard.local/activity/run-${crypto.randomUUID()}`; }, async generated() {} });

let exec, client, storeDir;
before(async () => {
  if (SKIP) return;
  storeDir = tmpStore('kx-2264-');
  exec = await startExecutor({ store: storeDir, datasetId: 'kx-2264', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-2264', timeoutMs: 30000 });
});
after(async () => { await killExecutor(exec); if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true }); });
const runOn = (model, n, opts = {}) => createExtractor({ graphClient: client, runs: runs(), model, registry: REGISTRY, actor: 'extractor', windowChars: 2000, ...opts })
  .run({ source: ingestSource({ text: text(n), url: `https://example.test/k/${crypto.randomUUID()}` }), modelKey: 'fake', prompt: 'p' });
// #2276: the retry is the call that turns reasoning off (it used to be the call with a seed and temperature)
const sampled = (b) => b.reasoning?.enabled === false;

test('#2264 K1 every request is capped above the largest output that ever finished', { skip: SKIP }, async () => {
  assert.ok(Number.isSafeInteger(WINDOW_MAX_TOKENS) && WINDOW_MAX_TOKENS > LARGEST_FINISHED_OUTPUT && WINDOW_MAX_TOKENS < 131_072);
  const m = scripted(() => 'ok');
  await runOn(m, 60);
  assert.ok(m.calls.length > 1);
  for (const b of m.calls) assert.equal(b.max_tokens, WINDOW_MAX_TOKENS);
});

test('#2264 K2 a window that loops to "length" is retried once, changed, and its answer publishes', { skip: SKIP }, async () => {
  const m = scripted((k) => (k === 1 ? 'loop' : 'ok'));
  const r = await runOn(m, 60);
  const windows = m.calls.filter((b) => !sampled(b)).length;
  assert.equal(m.calls.length, windows + 1, 'one extra call: the retry');
  const retry = m.calls[2];
  assert.ok(sampled(retry), 'the retry turns reasoning off');
  assert.equal(retry.messages[1].content, m.calls[1].messages[1].content, 'the retry re-reads the same window');
  assert.equal(r.outcome, 'complete', 'the retried window published, so nothing is missing');
  assert.equal(r.published.length, windows);
  assert.equal(r.windows.retried, 1);
});

test('#2264 K3 a one-window page refused 503 publishes on the retry instead of scoring 0', { skip: SKIP }, async () => {
  const m = scripted((k) => (k === 0 ? '503' : 'ok'));
  const r = await runOn(m, 5);
  assert.equal(m.calls.length, 2);
  assert.equal(r.outcome, 'complete');
  assert.equal(r.published.length, 1);
});

test('#2264 K4 a window that fails twice stays failed: two calls, never three', { skip: SKIP }, async () => {
  const m = scripted(() => 'loop');
  const r = await runOn(m, 5);
  assert.equal(m.calls.length, 2);
  assert.equal(r.outcome, 'failed');
});

test('#2264 K5 a timeout is never retried', { skip: SKIP }, async () => {
  const m = scripted(() => 'timeout');
  const r = await runOn(m, 5);
  assert.equal(m.calls.length, 1);
  assert.equal(r.outcome, 'failed');
  assert.equal(r.windows.retried, 0);
});

test('#2264 K6 the retry counts against the call limit', { skip: SKIP }, async () => {
  const m = scripted(() => 'loop');
  const r = await runOn(m, 5, { maxCalls: 1 });
  assert.equal(m.calls.length, 1, 'no call past the limit, retry included');
  assert.equal(r.outcome, 'failed');
});

test('#2264 K7 CONTROL: a window that answers first time makes one call, unchanged', { skip: SKIP }, async () => {
  const m = scripted(() => 'ok');
  const r = await runOn(m, 5);
  assert.equal(m.calls.length, 1);
  assert.ok(!sampled(m.calls[0]) && !('reasoning' in m.calls[0]) && !('seed' in m.calls[0]));
  assert.equal(r.outcome, 'complete');
  assert.equal(r.windows.retried, 0);
});

test('#2264 K8 the adapter sends the cap and sampling, and records them as the ledger row\'s sampling', async () => {
  const rows = []; let sent = null;
  const fetchImpl = async (_url, init) => { sent = JSON.parse(init.body); return { status: 200, text: async () => JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"title":"t","synopsis":"s","items":[]}' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }) }; };
  const model = createOpenRouterModel({ apiKey: 'test-key', modelId: 'test/model', fetchImpl, ledger: { recordModelCall: async (r) => rows.push(r) } });
  await model.send({ messages: [{ role: 'user', content: 'x' }], max_tokens: WINDOW_MAX_TOKENS, seed: 7, temperature: 0.7 });
  assert.equal(sent.max_tokens, WINDOW_MAX_TOKENS);
  assert.equal(sent.seed, 7);
  assert.deepEqual(rows[0].sampling, { maxTokens: WINDOW_MAX_TOKENS, seed: 7, temperature: 0.7 });
  await model.send({ messages: [{ role: 'user', content: 'x' }], max_tokens: WINDOW_MAX_TOKENS });
  assert.deepEqual(rows[1].sampling, { maxTokens: WINDOW_MAX_TOKENS });
});
