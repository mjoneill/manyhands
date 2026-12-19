/**
 * #2273 — a long source's windows are independent extractions, so they run with BOUNDED concurrency. Profiled before
 * building (model-call ledger, agent=extractor, 2026-12-07 04:01–06:03Z, 176 serial calls): 98.4% of the wall time was
 * inside model calls (median 23.5 s, mean 42.1 s); the gap between one call's end and the next's start was 0.08 s. So the
 * time is model latency, not page pacing or graph writes, and overlapping calls is the lever.
 *
 *   C1  N windows at concurrency 4: up to 4 calls are in flight at once (never more), the MODEL is busy for a fraction
 *       of the serial run's model time (#2433: not the whole run, whose graph writes concurrency does not overlap),
 *       and what is published is identical, in the same order, to a run at concurrency 1
 *   C2  CONTROL: concurrency 1 (the default) never overlaps, as today
 *   C3  the call limit still bounds the run: at concurrency 4, no more calls than the limit are made
 *   C4  a 429 from the provider halves the concurrency and waits before that window's ONE retry; the retry publishes
 *   C5  span repairs run under the same bound, and their results land on the right items
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createGraphClient } from '../core/graph-client.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { ingestSource, createExtractor } from '../core/knowledge-extraction.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
const REGISTRY = new Set(['scrum:relatedTo']);
const line = (i) => `Paragraph ${i} says that the harness keeps state number ${i} between the model and the world it acts on.`;
const text = (n) => Array.from({ length: n }, (_, i) => line(i)).join('\n');
const isSummary = (b) => /^This source was read in \d+ windows/.test(b.messages[1].content);
const isRepair = (b) => /^Block \[\d+\]:/.test(b.messages[1].content);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** A model that takes `delayMs` per call and answers each window with one claim on its last line. Counts what is in flight. */
function slowModel({ delayMs = 120, answer = null } = {}) {
  const m = { calls: 0, inFlight: 0, maxInFlight: 0, starts: [], spans: [], async send(body) {
    if (isSummary(body)) return { status: 200, stopReason: 'stop', finished: true, json: { title: 'W', synopsis: 'w', items: [] } };
    m.calls += 1; m.inFlight += 1; m.maxInFlight = Math.max(m.maxInFlight, m.inFlight); const startedAt = Date.now(); m.starts.push({ at: startedAt, inFlight: m.inFlight, body });
    try {
      await sleep(delayMs);
      if (answer) { const a = answer(body, m); if (a) return a; }
      const last = body.messages[1].content.split('\n').at(-1).match(/^\[(\d+)\] (.*)$/);
      return { status: 200, stopReason: 'stop', finished: true, json: { title: 't', synopsis: 's',
        items: [{ block: Number(last[1]), type: 'empirical', span: last[2], subject: `state-${last[1]}`, predicate: 'scrum:relatedTo', object: 'harness' }] } };
    } finally { m.inFlight -= 1; m.spans.push([startedAt, Date.now()]); }
  } };
  return m;
}
const runs = () => ({ async ensureProcedureVersion() { return 'https://scrumboard.local/procedure-version/pv1'; },
  async createRun() { return `https://scrumboard.local/activity/run-${crypto.randomUUID()}`; }, async generated() {} });
let exec, client, storeDir;
before(async () => {
  if (SKIP) return;
  storeDir = tmpStore('kx-2273-');
  exec = await startExecutor({ store: storeDir, datasetId: 'kx-2273', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-2273', timeoutMs: 30000 });
});
after(async () => { await killExecutor(exec); if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true }); });
/** windowChars 300 puts about two lines in a window, so 16 lines are about 8 windows. */
const runOn = (model, n, opts = {}) => createExtractor({ graphClient: client, runs: runs(), model, registry: REGISTRY, actor: 'extractor', windowChars: 300, ...opts })
  .run({ source: ingestSource({ text: text(n), url: `https://example.test/c/${crypto.randomUUID()}` }), modelKey: 'fake', prompt: 'p' });
const blocksOf = (r) => r.published.map((a) => a.block);
/** #2433 — the time the MODEL was busy: the union of the calls' [start, end] intervals. Graph writes happen in the gaps
 *  between calls, so they are not in it; a whole-run clock counted them and failed on a slow host (3 CI sightings). */
const modelBusyMs = (m) => {
  const xs = [...m.spans].sort((a, b) => a[0] - b[0]); let total = 0; let cur = null;
  for (const [s0, e0] of xs) { if (!cur || s0 > cur[1]) { if (cur) total += cur[1] - cur[0]; cur = [s0, e0]; } else cur[1] = Math.max(cur[1], e0); }
  return cur ? total + cur[1] - cur[0] : 0;
};

test('#2273 C1 windows overlap up to the bound, faster, and publish exactly what a serial run does, in order', { skip: SKIP }, async () => {
  const serial = slowModel();
  const a = await runOn(serial, 16, { windowConcurrency: 1 });
  const par = slowModel();
  const b = await runOn(par, 16, { windowConcurrency: 4 });
  assert.ok(par.calls >= 8, `enough windows to overlap (${par.calls})`);
  assert.equal(par.maxInFlight, 4, 'four in flight at once, never more');
  assert.deepEqual(blocksOf(b), blocksOf(a), 'the same claims as a serial run');
  assert.deepEqual(blocksOf(b), [...blocksOf(b)].sort((x, y) => x - y), 'in window order, whichever call finished first');
  assert.equal(b.outcome, a.outcome);
  // #2433 — "faster" is measured where concurrency acts: model busy time, not the whole run (which includes graph writes).
  const parBusy = modelBusyMs(par); const serialBusy = modelBusyMs(serial);
  assert.ok(parBusy < serialBusy * 0.6, `the model was busy ${parBusy} ms at concurrency 4 against ${serialBusy} ms serial`);
});

test('#2273 C2 CONTROL: the default is one window at a time, as today', { skip: SKIP }, async () => {
  const m = slowModel({ delayMs: 20 });
  await runOn(m, 12);
  assert.equal(m.maxInFlight, 1);
});

test('#2273 C3 the call limit still bounds a concurrent run', { skip: SKIP }, async () => {
  const m = slowModel({ delayMs: 20 });
  const r = await runOn(m, 16, { windowConcurrency: 4, maxCalls: 5 });
  assert.ok(m.calls <= 5, `made ${m.calls} calls with a limit of 5`);
  assert.equal(r.calls.made, m.calls);
  assert.ok(r.calls.unreadWindows > 0); assert.equal(r.outcome, 'partial');
});

test('#2273 C4 a 429 halves the concurrency and waits before the window\'s one retry, which publishes', { skip: SKIP }, async () => {
  let refused = false; let refusedAt = 0;
  const m = slowModel({ delayMs: 60, answer: (body, mm) => {
    if (!refused && /^\[0\] /.test(body.messages[1].content)) { refused = true; refusedAt = Date.now(); return { status: 429, json: null }; }
    return null;
  } });
  const r = await runOn(m, 48, { windowConcurrency: 4, backoffMs: 150 });   // enough windows that work is still queued after the wait
  const retry = m.starts.find((s) => s.at > refusedAt && /^\[0\] /.test(s.body.messages[1].content));
  assert.ok(retry, 'window 0 was retried');
  assert.ok(retry.at - refusedAt >= 140, `the retry waited ${retry.at - refusedAt} ms after the 429`);
  const after429 = m.starts.filter((s) => s.at >= refusedAt + 150);
  assert.ok(after429.length > 0 && after429.every((s) => s.inFlight <= 2), `at most 2 in flight after the 429: ${after429.map((s) => s.inFlight)}`);
  assert.ok(blocksOf(r).includes(1), 'the retried window published');
  assert.equal(r.windows.retried, 1);
});

test('#2273 C5 span repairs run under the same bound and land on the right items', { skip: SKIP }, async () => {
  const m = slowModel({ delayMs: 40, answer: (body) => {
    const c = body.messages[1].content;
    if (/^Block \[(\d+)\]:/.test(c)) {   // the repair: answer with the block's real text as the span
      const n = Number(c.match(/^Block \[(\d+)\]:/)[1]);
      return { status: 200, stopReason: 'stop', finished: true, json: { items: [{ block: n, type: 'empirical', span: line(n), subject: 'x', predicate: 'scrum:relatedTo', object: 'y' }] } };
    }
    const last = c.split('\n').at(-1).match(/^\[(\d+)\] /);
    return { status: 200, stopReason: 'stop', finished: true, json: { title: 't', synopsis: 's',   // a span that is NOT in the block: needs a repair
      items: [{ block: Number(last[1]), type: 'empirical', span: 'invented words', subject: `state-${last[1]}`, predicate: 'scrum:relatedTo', object: 'harness' }] } };
  } });
  const r = await runOn(m, 16, { windowConcurrency: 4 });
  const repairs = m.starts.filter((s) => isRepair(s.body));
  assert.ok(repairs.length >= 4, `repairs were made (${repairs.length})`);
  assert.ok(m.maxInFlight <= 4);
  assert.ok(repairs.some((s) => s.inFlight > 1), 'repairs overlap');
  // a repaired span is validated against ITS item's block, so a repair landing on the wrong item would be rejected
  assert.equal(r.outcome, 'complete', 'every repair landed on its own item');
  assert.equal(r.published.length, repairs.length, 'one published claim per repaired window');
  assert.equal(r.repairs.asked, repairs.length);   // #2297: { asked, fixed, notAsked }
  assert.equal(r.repairs.fixed, repairs.length);
  assert.deepEqual(blocksOf(r), [...blocksOf(r)].sort((x, y) => x - y), 'still in block order');
});

test('#2273 C6 the scripts run windows 4 at a time by default, and SCRUM_EXTRACT_WINDOW_CONCURRENCY sets it', async () => {
  const { extractWindowConcurrency } = await import('../core/knowledge-extraction-adapters.mjs');
  assert.equal(extractWindowConcurrency({}), 4);
  assert.equal(extractWindowConcurrency({ SCRUM_EXTRACT_WINDOW_CONCURRENCY: '' }), 4);
  assert.equal(extractWindowConcurrency({ SCRUM_EXTRACT_WINDOW_CONCURRENCY: '1' }), 1);
  for (const bad of ['0', '-2', '2.5', 'four']) assert.throws(() => extractWindowConcurrency({ SCRUM_EXTRACT_WINDOW_CONCURRENCY: bad }), /SCRUM_EXTRACT_WINDOW_CONCURRENCY/);
  for (const f of ['scripts/extract-once.mjs', 'scripts/extract-file.mjs']) {
    const src = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.match(src, /createExtractor\(\{[^)]*windowConcurrency: extractWindowConcurrency\(\)/, `${f} passes the knob to the extractor`);
  }
});
