/**
 * #2256 — a HARD limit on model calls per run, counting every call: windows, span repairs and the closing synopsis call.
 * Windowing made cost scale with text, so the limit, not a dollar estimate, is the bound on what one share can spend.
 * Past it the run stops sending, publishes what it read, and is `partial`, saying "stopped at the call limit (N)".
 *
 * ROWS
 *   L1  a source needing 120 windows makes exactly 100 calls; the run is partial and says it stopped at the limit; what it
 *       read is published; the windows it never sent are counted
 *   L2  the limit counts repairs and the closing call too: windows that fit leave no room for a repair, and the item that
 *       needed one is rejected, not repaired past the limit
 *   L3  CONTROL: a run under the limit makes the same calls as before and says nothing about a limit
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createGraphClient } from '../core/graph-client.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { ingestSource, createExtractor, MAX_CALLS } from '../core/knowledge-extraction.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
const REGISTRY = new Set(['scrum:relatedTo']);
const line = (i) => `Paragraph ${i} says that the harness keeps state number ${i} between the model and the world it acts on.`;
const longText = (n) => Array.from({ length: n }, (_, i) => line(i)).join('\n');

/** One claim per window, anchored to the window's last block; `badSpan` makes that claim's span wrong (it needs a repair). */
function model({ badSpan = false } = {}) {
  const calls = [];
  return {
    calls,
    async send(body) {
      const text = body.messages[1].content; calls.push(text);
      if (/^This source was read in \d+ windows/.test(text)) return { status: 200, finished: true, json: { title: 'WHOLE', synopsis: 'all of it', items: [] } };
      if (/^Block \[\d+\]:/.test(text)) return { status: 200, finished: true, json: { items: [] } };   // a repair that does not help
      const last = text.split('\n').at(-1).match(/^\[(\d+)\] (.*)$/);
      return { status: 200, finished: true, json: { title: 't', synopsis: 's', items: [{ block: Number(last[1]), type: 'empirical',
        span: badSpan ? 'words that are not in the block' : last[2], subject: `s${last[1]}`, predicate: 'scrum:relatedTo', object: 'harness' }] } };
    },
  };
}
const runs = () => ({ async ensureProcedureVersion() { return 'https://scrumboard.local/procedure-version/pv1'; },
  async createRun() { return `https://scrumboard.local/activity/run-${crypto.randomUUID()}`; }, async generated() {} });

let exec, client, storeDir;
before(async () => {
  if (SKIP) return;
  storeDir = tmpStore('kx-calls-');
  exec = await startExecutor({ store: storeDir, datasetId: 'kx-calls', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-calls', timeoutMs: 30000 });
});
after(async () => { await killExecutor(exec); if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true }); });

// one ~100-char line per window: windowChars just over one numbered line, so N lines are N windows
const ONE_LINE = 130;
const runOn = (m, text, opts = {}) => createExtractor({ graphClient: client, runs: runs(), model: m, registry: REGISTRY, actor: 'extractor', windowChars: ONE_LINE, ...opts })
  .run({ source: ingestSource({ text, url: `https://example.test/long/${crypto.randomUUID()}` }), modelKey: 'fake', prompt: 'p' });

test('#2256 L1 a source needing 120 windows makes exactly 100 calls, publishes what it read, and is partial at the limit', { skip: SKIP }, async () => {
  assert.equal(MAX_CALLS, 100);
  const m = model();
  const r = await runOn(m, longText(120));
  assert.equal(m.calls.length, 100, 'exactly the limit, the closing call included in the count');
  assert.equal(r.outcome, 'partial');
  assert.equal(r.calls.made, 100);
  assert.equal(r.calls.limit, 100);
  assert.equal(r.calls.stopped, 'stopped at the call limit (100)');
  assert.equal(r.calls.unreadWindows, 20);
  assert.equal(r.published.length, 100, 'every window that was read is published');
});

test('#2256 L2 repairs and the closing call count: no call is made past the limit', { skip: SKIP }, async () => {
  const m = model({ badSpan: true });
  const r = await runOn(m, longText(3), { maxCalls: 4 });
  assert.equal(m.calls.length, 4, '3 windows + 1 repair; the other 2 repairs and the closing call are not sent');
  assert.equal(r.calls.stopped, 'stopped at the call limit (4)');
  assert.equal(r.calls.unreadWindows, 0);
  assert.equal(r.outcome, 'failed', 'every claim needed a repair it did not get: nothing usable, so failed, as ever');
});

test('#2256 L3 CONTROL: under the limit, the same calls as before and no limit line', { skip: SKIP }, async () => {
  const m = model();
  const r = await runOn(m, longText(5));
  assert.equal(m.calls.length, 6, '5 windows + the closing call');
  assert.equal(r.outcome, 'complete');
  assert.equal(r.calls.made, 6);
  assert.equal(r.calls.stopped, null);
});
