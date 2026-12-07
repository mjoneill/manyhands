/**
 * #2276 — a failed window's ONE retry runs with the model's reasoning turned OFF, and the reasoning of every other call
 * can be set by SCRUM_EXTRACT_REASONING (default: unchanged).
 *
 * Measured 2026-12-07 (runs of the live adapter on the A2A post's windows, raw responses read): both calls that
 * failed spent EVERY output token on reasoning and wrote 0 answer chars (65,536 → "length"; 55,991 → provider 502). The
 * reasoning had become a checklist that never closes ("Need maybe "span" for block N ... Good.", 3,192 of 3,506 lines).
 * Both came from #2264's retry sampling (seed 2264, temperature 0.7). Reasoning-off calls on the same window: 4 of 4
 * finished "stop" in 17–26 s, but with about half the spans valid (53–57% in 3 of 4), against 79–83% with reasoning.
 * So OFF is the retry (a lost window is worth more as half-anchored claims than as 0), and the first call stays as it is
 * unless the switch says otherwise. The output cap and the deadline stay on every call: reasoning-off is not a bound.
 *
 * ROWS
 *   R1  a window whose first call loops to "length" is retried ONCE with reasoning off, no seed or temperature, the same
 *       window and the same output cap; its answer publishes
 *   R2  a 503 is retried the same way (the retry is the same whatever the failure, a timeout excepted, #2264 K5)
 *   R3  CONTROL: with no reasoning option, no call carries a `reasoning` field (window, span repair and closing call)
 *   R4  reasoning {max_tokens: 8000}: every call carries it except a failed window's retry, which carries reasoning off
 *   R5  reasoning off: every call carries {enabled: false}
 *   R6  createExtractor refuses a reasoning option that is not one of the two shapes
 *   R7  SCRUM_EXTRACT_REASONING: unset/empty/default → null, off → {enabled:false}, budget:<n> → {max_tokens:n}; anything
 *       else is refused naming the variable
 *   R8  the adapter forwards `reasoning` to the provider and records it in the ledger row's sampling
 *   R9  extract-once and extract-file both pass the switch to the extractor
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createGraphClient } from '../core/graph-client.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { ingestSource, createExtractor, WINDOW_MAX_TOKENS, RETRY_REASONING } from '../core/knowledge-extraction.mjs';
import { createOpenRouterModel, extractReasoning } from '../core/knowledge-extraction-adapters.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
const REGISTRY = new Set(['scrum:relatedTo']);
const OFF = { enabled: false };
const line = (i) => `Paragraph ${i} says that the harness keeps state number ${i} between the model and the world it acts on.`;
const text = (n) => Array.from({ length: n }, (_, i) => line(i)).join('\n');
const isSummary = (b) => /^This source was read in \d+ windows/.test(b.messages[1].content);
const isRepair = (b) => /^Block \[\d+\]:/.test(b.messages[1].content);
/** One claim on the window's last line; `badSpan` makes its span a paraphrase, so the extractor asks for a repair. */
const answer = (body, { badSpan = false } = {}) => {
  const last = body.messages[1].content.split('\n').at(-1).match(/^\[(\d+)\] (.*)$/);
  return { status: 200, stopReason: 'stop', finished: true, json: { title: 't', synopsis: 's',
    items: [{ block: Number(last[1]), type: 'empirical', span: badSpan ? 'a paraphrase that is not in the block' : last[2], subject: `state-${last[1]}`, predicate: 'scrum:relatedTo', object: 'harness' }] } };
};
/** `script(k)` answers the k-th WINDOW call: 'ok', 'bad' (a span to repair), 'loop', '503'. Repairs and the closing call answer ok. */
function scripted(script) {
  const all = []; const windows = [];
  return { all, windows, async send(body) {
    all.push(body);
    if (isSummary(body)) return { status: 200, stopReason: 'stop', finished: true, json: { title: 'W', synopsis: 'w', items: [] } };
    if (isRepair(body)) { const b = body.messages[1].content.match(/^Block \[(\d+)\]:\n(.*)$/m); return { status: 200, stopReason: 'stop', finished: true, json: { items: [{ span: b[2] }] } }; }
    const k = windows.length; windows.push(body);
    const s = script(k);
    if (s === 'loop') return { status: 200, stopReason: 'length', finished: false, json: null };
    if (s === '503') return { status: 503, json: null };
    return answer(body, { badSpan: s === 'bad' });
  } };
}
const runs = () => ({ async ensureProcedureVersion() { return 'https://scrumboard.local/procedure-version/pv1'; },
  async createRun() { return `https://scrumboard.local/activity/run-${crypto.randomUUID()}`; }, async generated() {} });
let exec, client, storeDir;
before(async () => {
  if (SKIP) return;
  storeDir = tmpStore('kx-2276-');
  exec = await startExecutor({ store: storeDir, datasetId: 'kx-2276', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-2276', timeoutMs: 30000 });
});
after(async () => { await killExecutor(exec); if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true }); });
const runOn = (model, n, opts = {}) => createExtractor({ graphClient: client, runs: runs(), model, registry: REGISTRY, actor: 'extractor', windowChars: 2000, ...opts })
  .run({ source: ingestSource({ text: text(n), url: `https://example.test/r/${crypto.randomUUID()}` }), modelKey: 'fake', prompt: 'p' });

test('#2276 R1 a window that loops is retried once with reasoning off, same window, same cap, and publishes', { skip: SKIP }, async () => {
  assert.deepEqual(RETRY_REASONING, { reasoning: OFF });
  const m = scripted((k) => (k === 1 ? 'loop' : 'ok'));
  const r = await runOn(m, 60);
  const retries = m.windows.filter((b) => b.reasoning?.enabled === false);
  assert.equal(retries.length, 1, 'exactly one retry');
  const [retry] = retries;
  assert.equal(retry.messages[1].content, m.windows[1].messages[1].content, 'the retry re-reads the window that failed');
  assert.ok(!('seed' in retry) && !('temperature' in retry), 'the retry no longer changes the sampling');
  assert.equal(retry.max_tokens, WINDOW_MAX_TOKENS, 'the output cap stays on the retry');
  assert.equal(r.outcome, 'complete');
  assert.equal(r.windows.retried, 1);
  assert.equal(r.published.length, m.windows.length - 1, 'every window published, the retried one included');
});

test('#2276 R2 a 503 is retried with reasoning off too', { skip: SKIP }, async () => {
  const m = scripted((k) => (k === 0 ? '503' : 'ok'));
  const r = await runOn(m, 5);
  assert.equal(m.windows.length, 2);
  assert.deepEqual(m.windows[1].reasoning, OFF);
  assert.equal(r.outcome, 'complete');
});

test('#2276 R3 CONTROL: with no reasoning option, no call carries a reasoning field', { skip: SKIP }, async () => {
  const m = scripted((k) => (k === 0 ? 'bad' : 'ok'));
  await runOn(m, 60);
  assert.ok(m.all.some(isRepair), 'a span repair was asked');
  assert.ok(m.all.some(isSummary), 'the closing call was made');
  for (const b of m.all) assert.ok(!('reasoning' in b), 'nothing sent about reasoning');
});

test('#2276 R4 a reasoning budget rides every call except a failed window\'s retry, which turns reasoning off', { skip: SKIP }, async () => {
  const m = scripted((k) => (k === 0 ? 'bad' : k === 1 ? 'loop' : 'ok'));
  await runOn(m, 60, { reasoning: { max_tokens: 8000 } });
  assert.ok(m.all.some(isRepair) && m.all.some(isSummary));
  const off = m.all.filter((b) => b.reasoning?.enabled === false);
  assert.equal(off.length, 1, 'only the retry turns reasoning off');
  assert.equal(off[0].messages[1].content, m.windows[1].messages[1].content);
  for (const b of m.all.filter((x) => x !== off[0])) assert.deepEqual(b.reasoning, { max_tokens: 8000 });
});

test('#2276 R5 reasoning off rides every call', { skip: SKIP }, async () => {
  const m = scripted((k) => (k === 0 ? 'bad' : 'ok'));
  await runOn(m, 60, { reasoning: OFF });
  assert.ok(m.all.some(isRepair) && m.all.some(isSummary));
  for (const b of m.all) assert.deepEqual(b.reasoning, OFF);
});

test('#2276 R6 createExtractor refuses a reasoning option that is not one of the two shapes', () => {
  const base = { graphClient: {}, runs: {}, model: {}, registry: REGISTRY };
  for (const bad of ['off', { enabled: true }, { max_tokens: 0 }, { max_tokens: 1.5 }, { max_tokens: 8000, enabled: false }, { effort: 'low' }, []]) {
    assert.throws(() => createExtractor({ ...base, reasoning: bad }), /reasoning/, JSON.stringify(bad));
  }
  for (const good of [null, undefined, { enabled: false }, { max_tokens: 8000 }]) assert.doesNotThrow(() => createExtractor({ ...base, reasoning: good }));
});

test('#2276 R7 SCRUM_EXTRACT_REASONING parses to the extractor option, or is refused naming the variable', () => {
  for (const raw of [undefined, '', 'default']) assert.equal(extractReasoning({ SCRUM_EXTRACT_REASONING: raw }), null, String(raw));
  assert.equal(extractReasoning({}), null);
  assert.deepEqual(extractReasoning({ SCRUM_EXTRACT_REASONING: 'off' }), OFF);
  assert.deepEqual(extractReasoning({ SCRUM_EXTRACT_REASONING: 'budget:8000' }), { max_tokens: 8000 });
  for (const raw of ['on', 'budget:', 'budget:0', 'budget:-5', 'budget:1.5', 'budget:8k', 'OFF ', 'low']) {
    assert.throws(() => extractReasoning({ SCRUM_EXTRACT_REASONING: raw }), /SCRUM_EXTRACT_REASONING/, raw);
  }
});

test('#2276 R8 the adapter forwards reasoning to the provider and records it in the ledger row', async () => {
  const rows = []; let sent = null;
  const fetchImpl = async (_url, init) => { sent = JSON.parse(init.body); return { status: 200, text: async () => JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"title":"t","synopsis":"s","items":[]}' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }) }; };
  const model = createOpenRouterModel({ apiKey: 'test-key', modelId: 'test/model', fetchImpl, ledger: { recordModelCall: async (r) => rows.push(r) } });
  await model.send({ messages: [{ role: 'user', content: 'x' }], max_tokens: WINDOW_MAX_TOKENS, reasoning: OFF });
  assert.deepEqual(sent.reasoning, OFF);
  assert.deepEqual(rows[0].sampling, { maxTokens: WINDOW_MAX_TOKENS, reasoning: OFF });
  await model.send({ messages: [{ role: 'user', content: 'x' }], max_tokens: WINDOW_MAX_TOKENS });
  assert.deepEqual(rows[1].sampling, { maxTokens: WINDOW_MAX_TOKENS }, 'nothing recorded when nothing was sent');
});

test('#2276 R9 extract-once and extract-file both pass the switch to the extractor', () => {
  for (const f of ['scripts/extract-once.mjs', 'scripts/extract-file.mjs']) {
    const s = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.match(s, /import \{[^}]*\bextractReasoning\b[^}]*\} from '\.\.\/core\/knowledge-extraction-adapters\.mjs'/, `${f} imports it`);
    assert.match(s, /createExtractor\(\{[^\n]*\breasoning: extractReasoning\(\) \}\)/, `${f} passes it`);
  }
});
