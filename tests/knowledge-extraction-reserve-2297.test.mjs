/**
 * #2297 — on a long source with many span mismatches, the call limit was spent on span repairs before #2291's second look
 * or the closing synopsis got a call (Delvetown no-5: 10 windows, ~89 repairs, 0 second-look calls, synopsis first-window).
 * PO decision (11:51Z): reserve first. Before repairs start, hold back the closing call plus up to GAP_MAX_CALLS for the
 * second look, capped at what the run has left; and count repairs as { asked, fixed } so the next bench reads exactly.
 *
 *   R1  a long source with many mismatches still gets its second look and its closing synopsis within the limit; repairs
 *       get what is left, and the ones not asked are counted
 *   R2  a repair that returns a verbatim span is counted fixed, and its claim is published
 *   R3  nothing valid before repair: no reserve (repairs are the only way to any claim), so the old behaviour holds
 *   R4  the finish post reads the new counters, and still reads a legacy integer (a checkpoint from before this change)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { createExtractor, ingestSource, GAP_PREFACE } from '../core/knowledge-extraction.mjs';
import { finishBody } from '../core/knowledge-extraction-report.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
const REGISTRY = new Set(['scrum:relatedTo']);
const line = (i) => `Paragraph ${i} says that the harness keeps state number ${i} between the model and the world it acts on.`;
const text = (n) => Array.from({ length: n }, (_, i) => line(i)).join('\n');
const ONE_LINE = 130;   // windowChars just over one numbered line: N lines are N windows

/**
 * Windows 0..good-1 return one claim with a verbatim span plus `bad` claims whose span is not in the block; later windows
 * return only the bad ones. A repair returns a verbatim span when `repairWorks`, else nothing. A second-look call and the
 * closing call are recognised by their prompts and counted.
 */
function model({ good, bad, repairWorks = false }) {
  const seen = { windows: 0, repairs: 0, gaps: 0, closing: 0, all: 0 };
  return {
    seen,
    async send(body) {
      const t = body.messages[1].content; seen.all += 1;
      if (/^This source was read in \d+ windows/.test(t)) { seen.closing += 1; return { status: 200, finished: true, json: { title: 'WHOLE', synopsis: 'all of it', items: [] } }; }
      if (t.startsWith(GAP_PREFACE)) { seen.gaps += 1; return { status: 200, finished: true, json: { title: '', synopsis: '', items: [] } }; }
      const rep = t.match(/^Block \[(\d+)\]:\n(.*)\n/);
      if (rep) {
        seen.repairs += 1;
        const it = JSON.parse(t.slice(t.lastIndexOf('Item: ') + 6));
        return { status: 200, finished: true, json: { items: repairWorks ? [{ ...it, span: rep[2].split(' ').slice(0, 5).join(' ') }] : [] } };
      }
      seen.windows += 1;
      const last = t.split('\n').at(-1).match(/^\[(\d+)\] (.*)$/);
      const b = Number(last[1]);
      const mk = (span, k) => ({ block: b, type: 'empirical', span, subject: `s${b}-${k}`, predicate: 'scrum:relatedTo', object: 'harness' });
      const items = [...(b < good ? [mk(last[2], 'ok')] : []), ...Array.from({ length: bad }, (_, k) => mk(`invented words ${k} not in the block`, k))];
      return { status: 200, finished: true, json: { title: 't', synopsis: 's', items } };
    },
  };
}
const runs = () => ({ async ensureProcedureVersion() { return 'https://scrumboard.local/procedure-version/pv1'; },
  async createRun() { return `https://scrumboard.local/activity/run-${crypto.randomUUID()}`; }, async generated() {} });

let exec, client, storeDir;
before(async () => {
  if (SKIP) return;
  storeDir = tmpStore('kx-reserve-');
  exec = await startExecutor({ store: storeDir, datasetId: 'kx-reserve', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-reserve', timeoutMs: 30000 });
});
after(async () => { await killExecutor(exec); if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true }); });

const runOn = (m, src, opts) => createExtractor({ graphClient: client, runs: runs(), model: m, registry: REGISTRY, actor: 'extractor', windowChars: ONE_LINE, gapMinChars: 50, ...opts })
  .run({ source: ingestSource({ text: src, url: `https://example.test/reserve/${crypto.randomUUID()}` }), modelKey: 'fake', prompt: 'p' });

test('#2297 R1 many mismatches: the second look and the closing synopsis still get their calls; repairs get the rest', { skip: SKIP }, async () => {
  // 6 windows; windows 0-2 keep a claim, windows 3-5 keep none unless repaired; 5 mismatches per window = 30 repairs wanted
  const m = model({ good: 3, bad: 5 });
  const r = await runOn(m, text(6), { maxCalls: 20 });
  assert.equal(m.seen.windows, 6, 'every window read');
  assert.equal(m.seen.gaps, 3, 'the second look asks the 3 unclaimed blocks');
  assert.equal(m.seen.closing, 1, 'the closing call is made');
  assert.equal(m.seen.repairs, 10, '20 − 6 windows − 3 second looks − 1 closing = 10 repairs');
  assert.equal(m.seen.all, 20, 'exactly the limit');
  assert.equal(r.windows.synopsis, 'whole');
  assert.equal(r.gaps.asked, 3);
  assert.deepEqual(r.repairs, { asked: 10, fixed: 0, notAsked: 20 });
});

test('#2297 R2 a repair that returns a verbatim span is counted fixed and its claim is published', { skip: SKIP }, async () => {
  const m = model({ good: 3, bad: 1, repairWorks: true });
  const r = await runOn(m, text(6), { maxCalls: 40 });
  assert.equal(m.seen.repairs, 6, 'one mismatch per window, all asked: the limit leaves room');
  assert.deepEqual(r.repairs, { asked: 6, fixed: 6, notAsked: 0 });
  assert.equal(r.published.length, 3 + 6, 'three first-try claims plus six repaired ones');
  assert.equal(m.seen.gaps, 0, 'every block anchored after repair: no stretch is left for a second look');
  assert.equal(r.windows.synopsis, 'whole');
});

test('#2297 R3 nothing valid before repair: nothing is reserved, so repairs get every call left', { skip: SKIP }, async () => {
  const m = model({ good: 0, bad: 2, repairWorks: true });
  const r = await runOn(m, text(3), { maxCalls: 6 });
  assert.equal(m.seen.repairs, 3, '6 − 3 windows = 3 repairs; no closing or second look is held back for a reading with no claim yet');
  assert.deepEqual(r.repairs, { asked: 3, fixed: 3, notAsked: 3 });
  assert.equal(r.published.length, 3);
});

test('#2297 R4 the finish post reads the repair counters, and still reads a legacy integer', () => {
  const base = { runId: 'https://scrumboard.local/activity/run-x', outcome: 'complete', published: [], proposals: 40, counters: { spanInventions: 20, providerFailures: 0 } };
  const now = finishBody({ url: 'https://ex.test/a', result: { ...base, repairs: { asked: 10, fixed: 4, notAsked: 20 } } });
  assert.match(now, /span repairs 10 asked, 4 fixed, 20 not asked/);
  const legacy = finishBody({ url: 'https://ex.test/a', result: { ...base, repairs: 3 } });
  assert.match(legacy, /span repairs 3 ·/);
});

test('#2297 R5 a mismatch the limit left unrepaired says the run stopped at the limit', { skip: SKIP }, async () => {
  const m = model({ good: 3, bad: 5 });
  const r = await runOn(m, text(6), { maxCalls: 20 });
  assert.ok(r.repairs.notAsked > 0, 'PRECONDITION: the limit left mismatches without a call');
  assert.equal(r.calls.stopped, 'stopped at the call limit (20)');
  const roomy = await runOn(model({ good: 3, bad: 1, repairWorks: true }), text(6), { maxCalls: 40 });
  assert.equal(roomy.calls.stopped, null, 'CONTROL: every mismatch asked, nothing refused, no limit line');
});

test('#2297 R6 a bench row carries the run\'s repair and second-look counters, so a re-bench reads them exactly', { skip: SKIP }, async () => {
  const { createBench } = await import('../core/knowledge-extraction-bench.mjs');
  const m = model({ good: 1, bad: 2, repairWorks: true });
  const src = 'A harness is the layer between a model and the world, and this line is long enough to read on its own.\n' + text(30);
  const bench = createBench({ graphClient: client, model: m, registry: REGISTRY, fetchSource: async () => ({ text: src, encodingFormat: 'text/plain' }), modelKey: 'fake', prompt: 'p' });
  const out = await bench.run(['https://example.test/bench-row']);
  const row = out.sources[0];
  assert.ok(row.repairs && Number.isInteger(row.repairs.asked) && row.repairs.asked > 0, `repairs on the row: ${JSON.stringify(row.repairs)}`);
  assert.equal(row.repairs.fixed, row.repairs.asked, 'every repair in this fixture returns a verbatim span');
  assert.ok(row.gaps && Number.isInteger(row.gaps.asked) && Number.isInteger(row.gaps.filled), `second-look counts on the row: ${JSON.stringify(row.gaps)}`);
  assert.equal(row.gaps.emptyByJudgment, undefined, 'the row keeps the counts, not the stretch list');
});
