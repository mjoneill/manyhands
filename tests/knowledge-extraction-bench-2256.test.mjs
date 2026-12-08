/**
 * #2256 — the bench: re-measure H on the links already shared, without re-posting them and without touching the live graph,
 * the board or the commons. A completed link is never re-run by the service, so a deploy alone cannot re-score them.
 *
 * The score is tools/extract_scorer.py's formula, unchanged: the text is normalized (NFKC, curly quotes and dashes made plain,
 * whitespace collapsed, lowercased); under 700 characters scores 0; a failed job scores 0; otherwise the share of 3000-character
 * windows holding at least one anchor, times pages read / pages total when the benchmark file names the link as multi-page.
 * The one change is where pages_read comes from: what the reader actually returned, not the file.
 *
 * ROWS
 *   B1  which links were accepted: the scorer's rule, line for line (a run's outcome wins over a failure, the last run wins,
 *       a failure only replaces a failure; lines that are not JSON are skipped)
 *   B2  the score: windows are counted in characters (code points, as Python counts them), an anchor is found after the same
 *       normalization as the text, hollow text scores 0, and the pages factor uses what was read, never more than the total
 *   B3  one link end to end through a real extractor on a THROWAWAY graph: the spans it published are what is scored, a fetch
 *       failure and a hollow page score 0 with the reason and make no model call
 *   B5  the bench runs the service's extractor settings: the configured reasoning rides every model call, and a bad window
 *       concurrency or reasoning is refused at createBench, before any link is fetched or any call spent
 *   B4  the whole-run limit: once the calls are spent, no further link starts, each is reported as not run, and the result
 *       says it is incomplete rather than giving an H over fewer links
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { acceptedJobs, scoreText, pagesRead, createBench } from '../core/knowledge-extraction-bench.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
const line = (o) => JSON.stringify(o);

test('#2256 B1 accepted links: the scorer\'s last-outcome rule', () => {
  const log = [
    'extract-once: some stderr line',
    line({ started: [{ url: 'https://a.test/', runId: 'r1', outcome: 'complete' }] }),
    line({ failed: [{ url: 'https://a.test/', reason: 'fetch: later failure' }] }),          // a run is not replaced by a failure
    line({ failed: [{ url: 'https://b.test/', reason: 'first' }] }),
    line({ failed: [{ url: 'https://b.test/', reason: 'second' }] }),                        // a failure replaces a failure
    line({ failed: [{ url: 'https://c.test/', reason: 'hollow' }] }),
    line({ started: [{ url: 'https://c.test/', runId: 'r2', outcome: 'partial' }] }),       // a re-run replaces a failure
    line({ resumed: [{ url: 'https://c.test/', runId: 'r3', outcome: 'complete' }] }),      // and the last run wins
    '{not json',
  ].join('\n');
  const jobs = acceptedJobs(log);
  assert.deepEqual([...jobs.keys()].sort(), ['https://a.test/', 'https://b.test/', 'https://c.test/']);
  assert.deepEqual(jobs.get('https://a.test/'), { kind: 'run', runId: 'r1', info: 'complete' });
  assert.deepEqual(jobs.get('https://b.test/'), { kind: 'failed', runId: null, info: 'second' });
  assert.deepEqual(jobs.get('https://c.test/'), { kind: 'run', runId: 'r3', info: 'complete' });
});

test('#2256 B2 the score: code-point windows, normalized anchors, hollow is 0, pages read never above the total', () => {
  const para = (k) => `Paragraph ${k} says something specific about harnesses and the state they carry between turns. `.repeat(30);
  const text = [para(0), para(1), para(2)].join('\n');   // about 8,500 characters: 3 windows of 3000
  const n = Math.ceil(text.replace(/\s+/g, ' ').trim().length / 3000);
  assert.equal(n, 3);
  const one = scoreText({ text, spans: ['Paragraph 0 says something specific'] });
  assert.equal(one.score, 0.333);
  assert.match(one.why, /^1\/3 windows$/);
  const two = scoreText({ text, spans: ['Paragraph 0 says something specific', 'paragraph 2 SAYS something   specific', 'not in the text at all'] });
  assert.equal(two.score, 0.667, 'case and whitespace are normalized on both sides; a span not in the text anchors nothing');

  // curly quotes and dashes in the SOURCE still match a plain span, and the reverse
  const quoted = `${'x '.repeat(400)}The model said “stop” — and it did. ${'y '.repeat(400)}`;
  assert.equal(scoreText({ text: quoted, spans: ['said "stop" - and it did'] }).score, 1);

  // windows count characters as Python does: an astral character is ONE, not two UTF-16 units
  const astral = `${'😀'.repeat(2999)}z${' tail words here'.repeat(3)}`;
  const s = scoreText({ text: astral, spans: ['z tail words'] });
  assert.equal(s.why, '1/2 windows', 'the z is at code point 2999, window 0; in UTF-16 units it would be 5998, window 1');
  assert.equal(s.hit[0], 0);

  assert.deepEqual(scoreText({ text: 'Agents | Kaggle', spans: ['Agents | Kaggle'] }), { score: 0, why: 'hollow (15 chars)', hit: [] });

  const paged = scoreText({ text, spans: ['Paragraph 0 says something specific'], pages: { read: 4, total: 20, note: 'lessons' } });
  assert.equal(paged.score, 0.067, '1/3 × 4/20');
  assert.match(paged.why, /× 4\/20 pages \(lessons\)/);
  assert.equal(scoreText({ text, spans: ['Paragraph 0 says something specific'], pages: { read: 25, total: 20 } }).score, 0.333, 'read is capped at the total');

  assert.equal(pagesRead('one page'), 1);
  assert.equal(pagesRead('# a\nx\f# b\ny\f# c\nz'), 3, 'a joined source: one form feed before each page after the first');
});

let exec, client, STORE;
before(async () => {
  if (SKIP) return;
  STORE = tmpStore('kx-bench-');
  exec = await startExecutor({ store: STORE, datasetId: 'kx-bench', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-bench', timeoutMs: 30000 });
});
after(async () => { await killExecutor(exec); if (STORE) fs.rmSync(STORE, { recursive: true, force: true }); });

const ARTICLE = ['What is a harness?', 'A harness is the layer between a model and the world.',
  ...Array.from({ length: 20 }, (_, i) => `Line ${i} of the article explains one more part of how the harness carries state between turns.`)].join('\n');

/** A model that anchors one claim on the second line of whatever window it is shown, and counts its calls. */
function fakeModel() {
  const m = { calls: 0, async send(body) {
    m.calls += 1;
    const user = body.messages[1].content;
    const lines = user.split('\n').filter((l) => /^\[\d+\] /.test(l));
    const pick = lines.find((l) => l.includes('harness is the layer')) ?? lines[1] ?? lines[0];
    const items = pick ? [{ block: Number(pick.match(/^\[(\d+)\]/)[1]), type: 'definition', span: pick.replace(/^\[\d+\] /, '').split(' ').slice(0, 6).join(' '), subject: 'harness', predicate: 'scrum:relatedTo', object: 'model' }] : [];
    return { status: 200, json: { title: 't', synopsis: 's', items }, stopReason: 'stop', finished: true };
  } };
  return m;
}

test('#2256 B3 one link end to end on a throwaway graph: the published spans are scored; a fetch failure is 0, a hollow page is withheld (#2292), and neither costs a call', { skip: SKIP }, async () => {
  const model = fakeModel();
  const pages = { 'https://example.test/course': { read: 1, total: 2, note: 'two lessons' } };
  const texts = {
    'https://example.test/article': { text: ARTICLE, encodingFormat: 'text/html' },
    'https://example.test/course': { text: `# Course (https://example.test/course)\n${ARTICLE}`, encodingFormat: 'text/markdown', synthetic: [0] },
    'https://example.test/hollow': { text: 'Agents | Kaggle', encodingFormat: 'text/html' },
  };
  const fetchSource = async (u) => { if (!texts[u]) throw new Error('HTTP 404'); return texts[u]; };
  const bench = createBench({ graphClient: client, model, registry: new Set(['scrum:relatedTo']), fetchSource, modelKey: 'fake', prompt: 'p', pages, maxCallsTotal: 400 });
  const out = await bench.run(['https://example.test/article', 'https://example.test/course', 'https://example.test/gone', 'https://example.test/hollow']);

  const by = Object.fromEntries(out.sources.map((s) => [s.url, s]));
  assert.equal(by['https://example.test/article'].score, 1, 'one anchor in a one-window text');
  assert.equal(by['https://example.test/article'].outcome, 'complete');
  assert.ok(by['https://example.test/article'].published >= 1);
  assert.equal(by['https://example.test/course'].pagesRead, 1, 'what the reader returned: one page, no form feed');
  assert.equal(by['https://example.test/course'].score, 0.5, '1/1 windows × 1/2 pages');
  assert.equal(by['https://example.test/gone'].score, 0);
  assert.match(by['https://example.test/gone'].why, /^failed: fetch: HTTP 404/);
  // #2292: a near-empty page is an honest "I can't get this" (a bot wall): listed as withheld, left out of H
  assert.equal(by['https://example.test/hollow'].score, null);
  assert.equal(by['https://example.test/hollow'].outcome, 'withheld');
  assert.match(by['https://example.test/hollow'].why, /^failed: too short to read/);
  assert.equal(out.complete, true);
  assert.equal(out.H, Math.round(((1 + 0.5 + 0) / 3) * 1000) / 1000);
  assert.equal(out.calls, model.calls, 'every model call is counted');
  assert.equal(model.calls, 2, 'one window each for the two real texts; nothing for the failed fetch or the hollow page');
});

test('#2256 B5 the bench runs the extractor the service runs: its reasoning and window settings reach every model call', { skip: SKIP }, async () => {
  const inner = fakeModel(); const bodies = [];
  const model = { get calls() { return inner.calls; }, async send(body) { bodies.push(body); return inner.send(body); } };
  const fetchSource = async () => ({ text: ARTICLE, encodingFormat: 'text/html' });
  const bench = createBench({ graphClient: client, model, registry: new Set(['scrum:relatedTo']), fetchSource, modelKey: 'fake', prompt: 'p',
    maxCallsTotal: 400, reasoning: { enabled: false }, windowConcurrency: 2 });
  const out = await bench.run(['https://example.test/settings']);
  assert.equal(out.sources[0].outcome, 'complete');
  assert.ok(bodies.length >= 1);
  for (const b of bodies) assert.deepEqual(b.reasoning, { enabled: false }, 'the configured reasoning rides every call, as the service sends it');
  const base = { graphClient: client, model, registry: new Set(['scrum:relatedTo']), fetchSource, modelKey: 'fake', prompt: 'p' };
  assert.throws(() => createBench({ ...base, windowConcurrency: 0 }), /windowConcurrency/, 'refused before any link starts');
  assert.throws(() => createBench({ ...base, reasoning: { enabled: 'no' } }), /reasoning/, 'a bad reasoning setting too');
});

test('#2256 B4 the whole-run limit: no link starts once the calls are spent, and the result says it is incomplete', { skip: SKIP }, async () => {
  const model = fakeModel();
  const fetched = [];
  const fetchSource = async (u) => { fetched.push(u); return { text: ARTICLE, encodingFormat: 'text/html' }; };
  const bench = createBench({ graphClient: client, model, registry: new Set(['scrum:relatedTo']), fetchSource, modelKey: 'fake', prompt: 'p', maxCallsTotal: 2 });
  const urls = ['https://example.test/1', 'https://example.test/2', 'https://example.test/3'];
  const out = await bench.run(urls);
  assert.equal(model.calls, 2);
  assert.deepEqual(fetched, urls.slice(0, 2), 'the third link is not even fetched');
  const third = out.sources.find((s) => s.url === urls[2]);
  assert.equal(third.score, null);
  assert.match(third.why, /^not run: the whole-run limit of 2 calls was spent/);
  assert.equal(out.complete, false);
  assert.equal(out.H, null, 'no H over fewer links than were shared');
  assert.equal(out.Hpartial, 1, 'the mean over the links that ran is given, named as partial');
});
