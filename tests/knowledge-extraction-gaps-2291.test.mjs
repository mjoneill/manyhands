/**
 * #2291 — a stretch of a long source with no claim gets ONE targeted second look, and a stretch still empty after it is
 * RECORDED as empty-by-judgment, never silent.
 *
 * Measured on the live runs (12-08, no model calls): dense middles of long sources (a results section, interview answers)
 * were read inside a window whose claims all came from its opening, so whole pages went unclaimed.
 *
 * ROWS
 *   G1  claims cluster at each window's opening: every unclaimed stretch of real content gets a published claim inside it,
 *       and a boilerplate stretch is recorded empty-by-judgment; the outcome is complete
 *   G2  the bound: at most `gapMaxCalls` second looks per run, and the result and the finish post say the cap was hit
 *   G3  the bound: the second look never takes the run's last call (the closing synopsis keeps it), and says so
 *   G4  one call per stretch, hard: a bad span in a second look is rejected with NO repair call, the reading stays complete,
 *       and the stretch is recorded empty-by-judgment
 *   G5  a second-look claim outside its stretch is rejected (bad-block)
 *   G6  a reading with a hole (a failed window, retry included) gets no second look: it is partial already
 *   G8  a reading that kept NO claims gets no second look and stays failed (complete would close its re-run, #1900)
 *   G7  CONTROL: gapMaxCalls 0 makes exactly the calls the reading made before this change
 *   P1  claimGaps, pure: the threshold, reader-added headers (on the boundary), and a stretch longer than a window asked
 *       in EVEN pieces, never a short tail
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createGraphClient } from '../core/graph-client.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { ingestSource, createExtractor, claimGaps, GAP_MIN_CHARS, GAP_MAX_CALLS, GAP_PREFACE } from '../core/knowledge-extraction.mjs';
import { finishBody } from '../core/knowledge-extraction-report.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
const REGISTRY = new Set(['scrum:relatedTo', 'scrum:dependsOn', 'schema:isPartOf']);

const para = (i) => `Paragraph ${i} says that the red team broke model number ${i} after this many hours of steady trying.`;
const foot = (i) => `Footer link ${i} goes to another page of the site; read it there if you want more of the same.`;
const textOf = (paras, foots) => [...Array.from({ length: paras }, (_, i) => para(i)), ...Array.from({ length: foots }, (_, i) => foot(i))].join('\n');

const SUMMARY = /^This source was read in \d+ windows/;
const isGap = (body) => body.messages[1].content.startsWith(GAP_PREFACE);
const linesOf = (body) => body.messages[1].content.split('\n').map((l) => l.match(/^\[(\d+)\] (.*)$/)).filter(Boolean).map((m) => ({ block: Number(m[1]), text: m[2] }));
const claim = (l) => ({ block: l.block, type: 'empirical', span: l.text, subject: `item-${l.block}`, predicate: 'scrum:relatedTo', object: 'red team', gist: `gist ${l.block}` });
const ok = (items, k = 0) => ({ status: 200, stopReason: 'stop', finished: true, json: { title: `t${k}`, synopsis: `s${k}`, items } });

/**
 * The reading anchors ONE claim per window, on its FIRST block (and on the first footer line, which ends the article), so
 * the rest of each window is an unclaimed stretch. A second look answers from the MIDDLE paragraph of what it was shown,
 * and with nothing when it was shown only footer links. `gapAnswer(lines)` overrides that.
 */
function clusterModel({ failWindow = () => false, gapAnswer = null } = {}) {
  const windows = []; const gaps = []; const summaries = []; const all = [];
  return {
    windows, gaps, summaries, all,
    async send(body) {
      all.push(body);
      if (SUMMARY.test(body.messages[1].content)) { summaries.push(body); return ok([], 's'); }
      const lines = linesOf(body);
      if (isGap(body)) {
        gaps.push(body);
        if (gapAnswer) return gapAnswer(lines);
        const paras = lines.filter((l) => l.text.startsWith('Paragraph'));
        return ok(paras.length ? [claim(paras[Math.floor(paras.length / 2)])] : []);
      }
      const k = windows.length; windows.push(body);
      if (failWindow(k)) return { status: 503, json: null };
      const firsts = [lines[0], ...lines.filter((l) => l.text.startsWith('Footer link 0 '))];
      return ok([...new Set(firsts)].map(claim), k);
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
  storeDir = tmpStore('kx-2291-');
  exec = await startExecutor({ store: storeDir, datasetId: 'kx-2291', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-2291', timeoutMs: 30000 });
});
after(async () => {
  await killExecutor(exec);
  if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true });
});

const WINDOW = 6000;   // ~60 lines a window, so each window's unclaimed rest is ~5,900 characters: one stretch
const extractorWith = (model, opts = {}) => createExtractor({ graphClient: client, runs: fakeRuns(), model, registry: REGISTRY, actor: 'extractor', windowChars: WINDOW, ...opts });
const runOn = (extractor, text) => extractor.run({ source: ingestSource({ text, url: `https://example.test/long/${crypto.randomUUID()}` }), modelKey: 'fake', prompt: 'p' });
const inside = (b, g) => b >= g.from && b < g.to;

test('#2291 G1 every unclaimed stretch of content gets a claim inside it; a boilerplate stretch is recorded empty-by-judgment', { skip: SKIP }, async () => {
  const model = clusterModel();
  const r = await runOn(extractorWith(model), textOf(150, 100));
  assert.ok(r.gaps.found >= 3, `claims at each window's opening leave a stretch per window; found ${r.gaps.found}`);
  assert.equal(model.gaps.length, r.gaps.found, 'one second look per stretch, every stretch asked (under the cap)');
  assert.equal(r.gaps.asked, r.gaps.found);
  const asked = model.gaps.map((b) => { const ls = linesOf(b); return { from: ls[0].block, to: ls.at(-1).block + 1, foot: ls.every((l) => l.text.startsWith('Footer')) }; });
  for (const g of asked) {
    if (g.foot) assert.ok(r.gaps.emptyByJudgment.some((e) => e.from === g.from && e.to === g.to && e.verdict === 'empty-by-judgment'), `the footer stretch ${g.from}..${g.to - 1} is recorded`);
    else assert.ok(r.published.some((p) => inside(p.block, g)), `the content stretch ${g.from}..${g.to - 1} has a published claim inside it`);
  }
  assert.ok(asked.some((g) => g.foot), 'the fixture has a footer-only stretch, so the empty record is exercised');
  assert.equal(r.gaps.filled + r.gaps.emptyByJudgment.length, r.gaps.asked, 'every stretch asked is filled or recorded: none silent');
  assert.equal(r.gaps.capped, null);
  assert.equal(r.outcome, 'complete');
  for (const e of r.gaps.emptyByJudgment) assert.ok(e.chars >= GAP_MIN_CHARS);
  const post = finishBody({ url: 'https://example.test/x', result: r });
  assert.match(post, new RegExp(`second look at ${r.gaps.found} unclaimed stretches: ${r.gaps.filled} gave claims · ${r.gaps.emptyByJudgment.length} read and judged empty`));
  const e0 = r.gaps.emptyByJudgment[0];
  assert.ok(post.includes(`(blocks ${e0.from}–${e0.to - 1}`), 'the post names the empty ranges, so a reader can open them');
});

test('#2291 G2 at most gapMaxCalls second looks per run; the result and the finish post say the cap was hit', { skip: SKIP }, async () => {
  assert.equal(GAP_MAX_CALLS, 20);
  const model = clusterModel();
  const r = await runOn(extractorWith(model, { gapMaxCalls: 2 }), textOf(400, 0));
  assert.ok(r.gaps.found > 2, `the fixture has more stretches than the cap: ${r.gaps.found}`);
  assert.equal(model.gaps.length, 2);
  assert.equal(r.gaps.asked, 2);
  assert.equal(r.gaps.capped, `${r.gaps.found - 2} of ${r.gaps.found} unclaimed stretches not asked (cap: 2 per run)`);
  assert.match(finishBody({ url: 'https://example.test/x', result: r }), /⚠️ \d+ of \d+ unclaimed stretches not asked \(cap: 2 per run\)/);
});

test('#2291 G3 the second look never takes the run\'s last call: the closing synopsis keeps it, and the cap says why', { skip: SKIP }, async () => {
  const model = clusterModel();
  const probe = await runOn(extractorWith(clusterModel(), { gapMaxCalls: 0 }), textOf(150, 0));
  const windows = probe.windows.total;
  const r = await runOn(extractorWith(model, { maxCalls: windows + 2 }), textOf(150, 0));
  assert.equal(model.gaps.length, 1, 'windows + 2 calls leave room for one second look and the synopsis');
  assert.equal(model.summaries.length, 1);
  assert.equal(r.windows.synopsis, 'whole');
  assert.equal(r.calls.stopped, null, 'the call limit never stopped the reading');
  assert.match(r.gaps.capped, new RegExp(`cap: the call limit of ${windows + 2}, one call kept for the synopsis`));
});

test('#2291 G4 one call per stretch, hard: a bad span is rejected with no repair call, the reading stays complete, the stretch is recorded', { skip: SKIP }, async () => {
  const model = clusterModel({ gapAnswer: (ls) => ok([{ ...claim(ls[1]), span: 'words that are not in the block at all' }]) });
  const r = await runOn(extractorWith(model), textOf(150, 0));
  assert.ok(r.gaps.found > 0);
  const repairs = model.all.filter((b) => /was not a verbatim substring/.test(b.messages[1].content));
  assert.equal(repairs.length, 0, 'no span repair is asked for a second look');
  assert.equal(model.all.length, model.windows.length + model.gaps.length + model.summaries.length);
  assert.equal(r.outcome, 'complete', 'a second look\'s rejection does not make the reading partial (a partial run is re-run)');
  assert.equal(r.gaps.emptyByJudgment.length, r.gaps.asked);
  assert.ok(r.rejected.filter((x) => x.reason === 'span-mismatch').length >= r.gaps.asked, 'the rejections are recorded');
});

test('#2291 G5 a second-look claim outside its stretch is rejected', { skip: SKIP }, async () => {
  const model = clusterModel({ gapAnswer: () => ok([claim({ block: 0, text: para(0) })]) });
  const r = await runOn(extractorWith(model), textOf(150, 0));
  const outside = r.rejected.filter((x) => x.reason === 'bad-block');
  assert.equal(outside.length, r.gaps.asked);
  assert.match(outside[0].detail, /outside the stretch/);
});

test('#2291 G6 a reading with a hole gets no second look: it is partial already', { skip: SKIP }, async () => {
  const model = clusterModel({ failWindow: (k) => k === 1 || k === 2 });   // the first try AND its one retry: the window stays failed
  const r = await runOn(extractorWith(model), textOf(200, 0));
  assert.equal(r.outcome, 'partial');
  assert.equal(model.gaps.length, 0);
  assert.equal(r.gaps.skipped, 'the reading has a hole (a failed or unread window)');
  assert.equal(r.gaps.found, 0);
});

test('#2291 G8 a reading that kept no claims gets no second look and stays failed', { skip: SKIP }, async () => {
  // the reviewer's probe (8620eb9c): every window answers nothing, a second look would answer one claim
  const model = clusterModel({ gapAnswer: (ls) => ok([claim(ls[1])]) });
  const empty = { async send(body) { const r = await model.send(body); if (!isGap(body) && !SUMMARY.test(body.messages[1].content)) return ok([]); return r; } };
  const r = await runOn(extractorWith(empty), textOf(150, 0));
  assert.equal(r.outcome, 'failed', 'a reading that kept nothing is reported failed, as before this change');
  assert.equal(model.gaps.length, 0, 'and buys no second reading');
  assert.equal(r.gaps.skipped, 'the reading kept no claims');
});

test('#2291 G7 CONTROL: gapMaxCalls 0 makes exactly the calls the reading made before this change', { skip: SKIP }, async () => {
  const model = clusterModel();
  const r = await runOn(extractorWith(model, { gapMaxCalls: 0 }), textOf(150, 100));
  assert.equal(model.gaps.length, 0);
  assert.equal(model.all.length, model.windows.length + model.summaries.length);
  assert.ok(r.gaps.found > 0);
  assert.equal(r.gaps.asked, 0);
});

test('#2291 P1 claimGaps: the threshold, reader-added headers on the boundary, and even pieces', () => {
  const blocks = ['a'.repeat(1000), 'b'.repeat(1000), 'c'.repeat(999), 'HEADER', 'd'.repeat(1)];
  const all = () => true;
  assert.deepEqual(claimGaps(blocks, { anchored: new Set(), answered: all, minChars: 3000 }), [{ from: 0, to: 5, chars: 3006 }]);
  assert.deepEqual(claimGaps(blocks, { anchored: new Set([3]), answered: all, minChars: 3000 }), [], '2,999 characters is under a page');
  assert.deepEqual(claimGaps(blocks, { anchored: new Set(), answered: all, synthetic: [3], minChars: 3000 }), [{ from: 0, to: 5, chars: 3000 }],
    'a reader-added header neither breaks a stretch nor counts toward it');
  assert.deepEqual(claimGaps(blocks, { anchored: new Set(), answered: (i) => i !== 1, minChars: 1000 }), [{ from: 0, to: 1, chars: 1000 }, { from: 2, to: 5, chars: 1006 }],
    'an unanswered block ends a stretch, and a stretch exactly at the threshold counts');
  // on the boundary: 2,995 characters of text and a 10-character header is under a page, unless the header counted
  const edge = ['a'.repeat(2995), 'HEADER-10c'];
  assert.deepEqual(claimGaps(edge, { anchored: new Set(), answered: all, synthetic: [1], minChars: 3000 }), []);
  assert.deepEqual(claimGaps(edge, { anchored: new Set(), answered: all, minChars: 3000 }), [{ from: 0, to: 2, chars: 3005 }], 'CONTROL: the same text with the header as text');
  // the reviewer's probe: a 12,100-character stretch over 12,000-character windows is two even halves, never 11,300 + 800
  const long = Array.from({ length: 121 }, () => 'x'.repeat(100));
  const pieces = claimGaps(long, { anchored: new Set(), answered: all, minChars: 3000, maxChars: 12000 });
  assert.deepEqual(pieces.map((p) => [p.from, p.to, p.chars]), [[0, 61, 6100], [61, 121, 6000]]);
  for (const q of pieces) assert.ok(q.chars >= 3000);
  // the reviewer's probe (4c8931c7): a joined source whose page 1 ends in a long block, then the reader's page header, then
  // page 2's anchored first block. The header is never a piece of its own: no call on a lone header, no 0-character record
  const joined = [...Array.from({ length: 6 }, () => 'y'.repeat(1000)), 'z'.repeat(7000), '== page 2 ==', 'page two opens here'];
  assert.deepEqual(claimGaps(joined, { anchored: new Set([8]), answered: all, synthetic: [7], minChars: 3000, maxChars: 12000 }),
    [{ from: 0, to: 8, chars: 13000 }]);
});
