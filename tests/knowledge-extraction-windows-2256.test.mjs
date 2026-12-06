/**
 * #2256 slice 4 — a long source is read in WINDOWS, one model call per window, so the end of a long text is read at all.
 *
 * Before: `extract()` sent the whole source in ONE call, so the claims a source could yield were bounded by one reply. On the
 * board, a 352k-character source gave 18 claims and its last anchor sat at 39% of the text: the rest was never read.
 *
 * ROWS
 *   W1  a source longer than one window: one call per window; every block is sent exactly once, under its GLOBAL index;
 *       the last window's claim is published (so the end of the text is read)
 *   W2  one window's call fails: the other windows' claims are still published, the failure is counted, and the outcome is
 *       `partial`, never `complete` (a reading with a hole is not a whole reading)
 *   W3  CONTROL: a source that fits in one window makes exactly ONE call, carrying the same text as before this change
 *   W4  a single block longer than a window is sent whole, in its own window: never split, never dropped
 *   W5  the result says how many windows there were and how many failed
 *   W6  a long source's title and synopsis are written from the claims of EVERY window, the last included, in one closing
 *       call: not from the first window, which sees only the opening (review a0007e07)
 *   W7  if that closing call fails, the first window's title and synopsis are kept, the run's outcome is untouched, and the
 *       result says which synopsis it has
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createGraphClient } from '../core/graph-client.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { ingestSource, createExtractor } from '../core/knowledge-extraction.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
const REGISTRY = new Set(['scrum:relatedTo', 'scrum:dependsOn', 'schema:isPartOf']);

/** Line i of a long text: unique, about 90 characters, more than three words. */
const line = (i) => `Paragraph ${i} says that the harness keeps state number ${i} between the model and the world it acts on.`;
const longText = (n) => Array.from({ length: n }, (_, i) => line(i)).join('\n');

/** The GLOBAL block indices a request carried: its user message is lines of "[i] text". */
const indicesIn = (body) => [...body.messages[1].content.matchAll(/^\[(\d+)\] /gm)].map((m) => Number(m[1]));

/**
 * A model that answers each window with one claim, anchored to the LAST block it was shown (the whole block as the span).
 * `fail(k)` makes the k-th call (0-based) a provider failure.
 */
const SUMMARY = /^This source was read in \d+ windows/;
const isSummary = (body) => SUMMARY.test(body.messages[1].content);
function windowModel({ fail = () => false, failSummary = false } = {}) {
  const all = []; const bodies = []; const summaries = [];
  return {
    all, bodies, summaries,
    async send(body) {
      all.push(body);
      if (isSummary(body)) {
        summaries.push(body);
        if (failSummary) return { status: 503, json: null };
        return { status: 200, stopReason: 'stop', finished: true, json: { title: 'WHOLE', synopsis: 'written from every window', items: [] } };
      }
      const k = bodies.length; bodies.push(body);
      if (fail(k)) return { status: 503, json: null };
      const lines = body.messages[1].content.split('\n');
      const last = lines[lines.length - 1].match(/^\[(\d+)\] (.*)$/);
      const block = Number(last[1]);
      return { status: 200, stopReason: 'stop', finished: true, json: { title: `t${k}`, synopsis: `s${k}`,
        items: [{ block, type: 'empirical', span: last[2], subject: `state-${block}`, predicate: 'scrum:relatedTo', object: 'harness', gist: `gist of block ${block}` }] } };
    },
  };
}
function fakeRuns() {
  return {
    async ensureProcedureVersion() { return 'https://scrumboard.local/procedure-version/pv1'; },
    async createRun() { return `https://scrumboard.local/activity/run-${crypto.randomUUID()}`; },
    async generated() {},
  };
}

let exec, client, storeDir;
before(async () => {
  if (SKIP) return;
  storeDir = tmpStore('kx-2256-');
  exec = await startExecutor({ store: storeDir, datasetId: 'kx-2256', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-2256', timeoutMs: 30000 });
});
after(async () => {
  await killExecutor(exec);
  if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true });
});

const WINDOW = 2000;   // characters per window for these rows; a line is ~95, so ~20 blocks a window
const extractorWith = (model, opts = {}) => createExtractor({ graphClient: client, runs: fakeRuns(), model, registry: REGISTRY, actor: 'extractor', windowChars: WINDOW, ...opts });
const runOn = (extractor, text) => extractor.run({ source: ingestSource({ text, url: `https://example.test/long/${crypto.randomUUID()}` }), modelKey: 'fake', prompt: 'p' });

test('#2256 W1 a long source is read in windows: one call each, every block sent once under its global index, and the last window\'s claim is published', { skip: SKIP }, async () => {
  const N = 200;
  const model = windowModel();
  const r = await runOn(extractorWith(model), longText(N));
  assert.ok(model.bodies.length > 1, `a ${N}-line source over ${WINDOW}-char windows needs more than one call; it made ${model.bodies.length}`);
  const sent = model.bodies.flatMap(indicesIn);
  assert.deepEqual([...sent].sort((a, b) => a - b), Array.from({ length: N }, (_, i) => i), 'every block is sent exactly once, under its own index');
  for (const b of model.bodies) assert.ok(b.messages[1].content.length <= WINDOW, `a window's text stays within ${WINDOW} characters: ${b.messages[1].content.length}`);
  assert.equal(r.outcome, 'complete');
  assert.equal(r.published.length, model.bodies.length, 'one claim per window, all published');
  assert.equal(Math.max(...r.published.map((p) => p.block)), N - 1, 'the claim anchored to the LAST line of the text is published: the end was read');
});

test('#2256 W2 one window fails: the others are still published, the failure is counted, and the outcome is partial', { skip: SKIP }, async () => {
  // #2264: a failed window is retried once, immediately, so call 2 is window 1's retry: failing both leaves the hole
  const model = windowModel({ fail: (k) => k === 1 || k === 2 });
  const r = await runOn(extractorWith(model), longText(200));
  const windows = model.bodies.length - 1;   // one body is the retry
  assert.ok(windows >= 3, 'the row needs a window on each side of the failed one');
  assert.equal(r.published.length, windows - 1, 'every window but the failed one yields its claim');
  assert.equal(r.counters.providerFailures, 2, 'the failed call and its failed retry');
  assert.equal(r.outcome, 'partial', 'a reading with a hole in it is never reported complete');
});

test('#2256 W3 CONTROL: a source that fits in one window makes exactly one call, with the whole numbered text', { skip: SKIP }, async () => {
  const text = longText(5);
  const model = windowModel();
  const r = await runOn(extractorWith(model), text);
  assert.equal(model.all.length, 1, 'one call in all: no closing synopsis call for a one-window source');
  assert.equal(model.bodies[0].messages[1].content, text.split('\n').map((b, i) => `[${i}] ${b}`).join('\n'));
  assert.equal(r.outcome, 'complete');
});

test('#2256 W4 a block longer than a window is sent whole, in a window of its own', { skip: SKIP }, async () => {
  const huge = `The one long block ${'repeats this clause about the harness and the world '.repeat(60)}ends here.`;
  assert.ok(huge.length > WINDOW);
  const text = [line(0), line(1), huge, line(3), line(4)].join('\n');
  const model = windowModel();
  await runOn(extractorWith(model), text);
  const withHuge = model.bodies.filter((b) => indicesIn(b).includes(2));
  assert.equal(withHuge.length, 1, 'the long block is sent once');
  assert.deepEqual(indicesIn(withHuge[0]), [2], 'alone in its window');
  assert.ok(withHuge[0].messages[1].content.includes(huge), 'and whole, not cut');
  assert.deepEqual(model.bodies.flatMap(indicesIn).sort((a, b) => a - b), [0, 1, 2, 3, 4]);
});

test('#2256 W5 the result says how many windows were read and how many failed', { skip: SKIP }, async () => {
  // #2264: window 0 fails, and so does its one retry (call 1)
  const model = windowModel({ fail: (k) => k === 0 || k === 1 });
  const r = await runOn(extractorWith(model), longText(200));
  assert.deepEqual(r.windows, { total: model.bodies.length - 1, failed: 1, retried: 1, synopsis: 'whole' });
});

const synopsisOf = async (extractor, r) => (await extractor.state({ jobId: r.jobId })).values;

test('#2256 W6 a long source\'s title and synopsis come from one closing call over every window\'s claims, the last included', { skip: SKIP }, async () => {
  const N = 200;
  const model = windowModel();
  const extractor = extractorWith(model);
  const r = await runOn(extractor, longText(N));
  assert.equal(model.summaries.length, 1, 'exactly one closing call');
  assert.equal(model.all[model.all.length - 1], model.summaries[0], 'and it comes after every window');
  assert.match(model.summaries[0].messages[1].content, new RegExp(`gist of block ${N - 1}\\b`), 'it carries the LAST window\'s claim');
  assert.match(model.summaries[0].messages[1].content, /gist of block \d+\b/);
  const v = await synopsisOf(extractor, r);
  assert.equal(v.title, 'WHOLE'); assert.equal(v.synopsis, 'written from every window');
  assert.equal(r.windows.synopsis, 'whole');
});

test('#2256 W7 the closing call fails: the first window\'s title and synopsis stand, the outcome is unchanged, and the result says so', { skip: SKIP }, async () => {
  const model = windowModel({ failSummary: true });
  const extractor = extractorWith(model);
  const r = await runOn(extractor, longText(200));
  assert.equal(model.summaries.length, 1);
  assert.equal(r.outcome, 'complete', 'a synopsis that could not be rewritten is not a hole in the reading');
  assert.equal(r.counters.providerFailures, 0, 'the R6 provider-failure counter counts the reading, not the summary');
  const v = await synopsisOf(extractor, r);
  assert.equal(v.title, 't0'); assert.equal(v.synopsis, 's0');
  assert.equal(r.windows.synopsis, 'first-window');
});
