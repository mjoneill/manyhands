/**
 * #2292 — an honest "I can't get this" is not a failure of reading. H measures how well the extractor reads what it CAN
 * reach; a source it correctly reports as withheld (a 403, an app-only page, a bot wall, captions withheld) leaves H and is
 * listed instead. A withheld result on a page the benchmark says IS readable still scores 0.
 *
 *   W1  the classifier: which failure reasons are "withheld" (a claim about the source) and which are not (about tonight:
 *       429, 5xx, DNS, timeouts, a failed run)
 *   W2  the bench end to end: withheld rows are listed, not averaged; a plain failure still counts 0; a withheld result on a
 *       page marked `readable: true` counts 0, named as wrongly withheld
 *   W3  a file stands in for its link: `file` in the pages entry is read in place of the link, and the link is never fetched
 *   W4  rescore a stored result with no model calls: old rule vs new, from the rows' recorded reasons
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { createBench, withheldReason, rescore } from '../core/knowledge-extraction-bench.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
let exec = null, client = null, STORE = null;
before(async () => {
  if (SKIP) return;
  STORE = tmpStore('kx-wh-');
  exec = await startExecutor({ store: STORE, datasetId: 'kx-wh', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-wh', timeoutMs: 30000 });
});
after(async () => { await killExecutor(exec); if (STORE) fs.rmSync(STORE, { recursive: true, force: true }); });

const ARTICLE = ['What is a harness?', 'A harness is the layer between a model and the world.',
  ...Array.from({ length: 20 }, (_, i) => `Line ${i} of the article explains one more part of how the harness carries state between turns.`)].join('\n');
function fakeModel() {
  const m = { calls: 0, async send(body) {
    m.calls += 1;
    const lines = body.messages[1].content.split('\n').filter((l) => /^\[\d+\] /.test(l));
    const pick = lines.find((l) => l.includes('harness is the layer')) ?? lines[0];
    const items = pick ? [{ block: Number(pick.match(/^\[(\d+)\]/)[1]), type: 'definition', span: pick.replace(/^\[\d+\] /, '').split(' ').slice(0, 6).join(' '), subject: 'harness', predicate: 'scrum:relatedTo', object: 'model' }] : [];
    return { status: 200, json: { title: 't', synopsis: 's', items }, stopReason: 'stop', finished: true };
  } };
  return m;
}

test('#2292 W1 the classifier: a claim about the SOURCE is withheld; a claim about tonight is not', () => {
  const yes = {
    'failed: fetch: fetch: 403': /refused/i,
    'failed: fetch: fetch: 401': /sign-in|refused/i,
    'failed: fetch: fetch: 451': /refused/i,
    'failed: fetch: withheld: Kaggle loads this whitepaper in its app, and the page itself carries only the title and authors (x).': /app/i,
    'failed: too short to read: 15 characters of text, fewer than the 700 a page needs (often page chrome, or a page that renders by script). ': /readable text|bot check/i,
    'failed: fetch: youtube: captions withheld for https://youtu.be/x: an English track (en) is declared but its content came back empty': /captions/i,
    'failed: fetch: youtube: no English captions declared for https://youtu.be/x, so there is no transcript to read': /captions/i,
  };
  for (const [why, plain] of Object.entries(yes)) {
    const r = withheldReason(why);
    assert.ok(typeof r === 'string' && r.length > 0, `withheld: ${why}`);
    assert.match(r, plain, `in plain words: ${why} → ${r}`);
    assert.doesNotMatch(r, /fetch:|failed:/, `no jargon: ${r}`);
  }
  for (const why of ['failed: fetch: fetch: 503', 'failed: fetch: fetch: 429', 'failed: fetch: fetch: could not resolve x.test (ENOTFOUND)',
    'failed: fetch: youtube: captions refused (HTTP 429, too many requests) for x. An English track is declared', 'failed: run: timeout',
    'failed: fetch: fetch: 4030', 'failed: fetch: HTTP 404', 'one anchor in a one-window text', '', null, undefined]) {
    assert.equal(withheldReason(why), null, `not withheld: ${why}`);
  }
});

test('#2292 W2 withheld rows are listed, not averaged; a plain failure still counts 0; a withheld READABLE page counts 0', { skip: SKIP }, async () => {
  const model = fakeModel();
  const fail = (m) => { throw new Error(m); };
  const fetchSource = async (u) => ({
    'https://ex.test/article': () => ({ text: ARTICLE, encodingFormat: 'text/html' }),
    'https://ex.test/forbidden': () => fail('fetch: 403'),
    'https://ex.test/down': () => fail('fetch: 503'),
    'https://ex.test/wall': () => ({ text: 'Agents | Kaggle', encodingFormat: 'text/html' }),
    'https://ex.test/readable-but-403': () => fail('fetch: 403'),
  })[u]();
  const pages = { 'https://ex.test/readable-but-403': { readable: true } };
  const bench = createBench({ graphClient: client, model, registry: new Set(['scrum:relatedTo']), fetchSource, modelKey: 'fake', prompt: 'p', pages });
  const urls = ['https://ex.test/article', 'https://ex.test/forbidden', 'https://ex.test/down', 'https://ex.test/wall', 'https://ex.test/readable-but-403'];
  const out = await bench.run(urls);
  const by = Object.fromEntries(out.sources.map((s) => [s.url, s]));

  assert.equal(by['https://ex.test/article'].score, 1);
  for (const u of ['https://ex.test/forbidden', 'https://ex.test/wall']) {
    assert.equal(by[u].score, null, `${u} is not scored`);
    assert.equal(by[u].outcome, 'withheld');
    assert.ok(by[u].withheld, `${u} carries its plain reason`);
  }
  assert.equal(by['https://ex.test/down'].score, 0, 'a 503 is about tonight, not the source: it still counts');
  assert.equal(by['https://ex.test/readable-but-403'].score, 0, 'the benchmark says this page is readable, so withholding it is a miss');
  assert.match(by['https://ex.test/readable-but-403'].why, /wrongly withheld/);
  assert.equal(by['https://ex.test/readable-but-403'].outcome, 'failed');

  assert.equal(out.n, 5);
  assert.equal(out.complete, true);
  assert.equal(out.H, Math.round(((1 + 0 + 0) / 3) * 1000) / 1000, 'H over the three that count');
  assert.deepEqual(out.withheld.map((w) => w.url).sort(), ['https://ex.test/forbidden', 'https://ex.test/wall']);
  assert.ok(out.withheld.every((w) => typeof w.reason === 'string' && w.reason.length > 0));
  assert.equal(model.calls, 1, 'only the article reached the model');
});

test('#2292 W3 a file stands in for its link: the file is read, the link never fetched, and the file is named on the row', { skip: SKIP }, async () => {
  const model = fakeModel();
  const fetched = [];
  const fetchSource = async (u) => { fetched.push(u); throw new Error('withheld: Kaggle loads this whitepaper in its app'); };
  const readFile = (f) => { assert.equal(f, '/supplied/agents.pdf'); return { text: ARTICLE, from: 'application/pdf' }; };
  const pages = { 'https://www.kaggle.test/whitepaper-agents': { file: '/supplied/agents.pdf' } };
  const bench = createBench({ graphClient: client, model, registry: new Set(['scrum:relatedTo']), fetchSource, readFile, modelKey: 'fake', prompt: 'p', pages });
  const out = await bench.run(['https://www.kaggle.test/whitepaper-agents']);
  assert.deepEqual(fetched, [], 'the link is not fetched when its file is supplied');
  assert.equal(out.sources[0].score, 1);
  assert.equal(out.sources[0].readFrom, '/supplied/agents.pdf');
  assert.equal(out.withheld.length, 0);
  assert.equal(out.H, 1);
});

test('#2292 W4 rescore a stored result with no model calls: old rule vs new, from the recorded reasons', () => {
  const stored = { H: 0.4, complete: true, n: 5, sources: [
    { url: 'a', score: 1, why: 'x', outcome: 'complete' },
    { url: 'b', score: 0, why: 'failed: fetch: fetch: 403', outcome: 'failed' },
    { url: 'c', score: 0, why: 'failed: too short to read: 15 characters of text, fewer than the 700 a page needs', outcome: 'failed' },
    { url: 'd', score: 0, why: 'failed: fetch: fetch: 503', outcome: 'failed' },
    { url: 'e', score: 1, why: 'x', outcome: 'complete' },
  ] };
  const r = rescore(stored, { c: { readable: true } });
  assert.equal(r.old.H, 0.4, 'the old rule, recomputed: 2 / 5');
  assert.equal(r.new.H, 0.5, 'the new rule: b leaves; c is marked readable so it stays a miss; 2 / 4');
  assert.deepEqual(r.new.withheld.map((w) => w.url), ['b']);
  assert.deepEqual(r.new.wronglyWithheld, ['c']);
  assert.equal(r.old.n, 5); assert.equal(r.new.n, 4);
  const partial = rescore({ ...stored, complete: false });
  assert.equal(partial.new.H, null, 'an incomplete stored run stays incomplete');
  assert.equal(partial.new.Hpartial, Math.round((2 / 3) * 1000) / 1000);
});

test('#2292 W5 the script rescores a stored file with no key, no executor and no board, printing old rule vs new', async () => {
  const { execFile } = await import('node:child_process');
  const os = await import('node:os'); const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-wh-rs-'));
  try {
    const stored = path.join(dir, 'stored.json'), pagesFile = path.join(dir, 'pages.json');
    fs.writeFileSync(stored, JSON.stringify({ H: 0.5, complete: true, n: 4, sources: [
      { url: 'a', score: 1, why: 'x' }, { url: 'b', score: 0, why: 'failed: fetch: fetch: 403' },
      { url: 'c', score: 1, why: 'x' }, { url: 'd', score: 0, why: 'failed: fetch: fetch: 403' }] }));
    fs.writeFileSync(pagesFile, JSON.stringify({ d: { readable: true } }));
    const env = { ...process.env }; delete env.OPENROUTER_API_KEY; env.GRAPH_EXECUTOR_PYTHON = '/nonexistent/python'; env.SCRUM_BOARD_URL = 'http://127.0.0.1:9';
    const r = await new Promise((res) => execFile(process.execPath, [new URL('../scripts/extract-bench.mjs', import.meta.url).pathname, '--rescore', stored, '--pages', pagesFile],
      { env, timeout: 30_000 }, (err, stdout, stderr) => res({ code: err ? err.code : 0, stdout, stderr })));
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /old rule: H = 0\.500 over 4/);
    assert.match(r.stdout, /new rule: H = 0\.667 over 3/);
    assert.match(r.stdout, /1 withheld, honestly reported/);
    assert.match(r.stdout, /b +the site refused my request \(HTTP 403\)/);
    assert.match(r.stdout, /wrongly withheld.*\bd\b/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2292 W6 the summary line says how many links were withheld', async () => {
  const { benchSummary } = await import('../core/knowledge-extraction-bench.mjs');
  const line = benchSummary({ complete: true, H: 0.75, n: 6, ran: 4, calls: 9, withheld: [{ url: 'x', reason: 'r' }, { url: 'y', reason: 'r' }] });
  assert.match(line, /^H = 0\.750 over 4 links \(2 withheld, honestly reported\), 9 model calls$/);
  assert.doesNotMatch(benchSummary({ complete: true, H: 1, n: 1, ran: 1, calls: 1, withheld: [] }), /withheld/, 'no clause when nothing was withheld');
  assert.match(benchSummary({ complete: false, Hpartial: 0.5, n: 6, ran: 2, calls: 400, limit: 400, withheld: [{ url: 'x', reason: 'r' }] }), /^INCOMPLETE: 2 of 5 links ran before the 400-call limit.*1 withheld/);
});

test('#2292 S1 a withheld share is answered in plain words, in the owner\'s own phrasing, with no "share it again" advice', async () => {
  const { createAnnouncer } = await import('../core/knowledge-extraction-report.mjs');
  const posted = [];
  const ann = createAnnouncer({ post: async (body) => { posted.push(body); return { id: 'p' }; } });
  // the reasons exactly as intake hands them over: a fetch failure is prefixed `fetch: `, a hollow page is not prefixed at all
  await ann({ kind: 'fail', url: 'https://www.researchgate.net/publication/1', reason: 'fetch: fetch: 403', retry: false });
  await ann({ kind: 'fail', url: 'https://kaggle.com/whitepaper-agents', reason: 'too short to read: 15 characters of text, fewer than the 700 a page needs (often page chrome, or a page that renders by script). ', retry: false });
  assert.equal(posted.length, 2);
  assert.match(posted[0], /I'm sorry, I can't get this resource with my tools \(the site refused my request \(HTTP 403\)\)\. Sharing it again won't help\. If you have the file, attach it to a new post that starts with \/extract and I'll read it\./);
  assert.ok(!/extract-file/.test(posted[0]), 'the by-hand route is no longer the advice');
  assert.ok(posted[0].includes('https://www.researchgate.net/publication/1'), 'the post names the link');
  assert.match(posted[1], /I'm sorry, I can't get this resource with my tools \(the page has almost no readable text/);
  for (const p of posted) assert.doesNotMatch(p, /not retried until someone shares it again|extraction failed/, `no failure framing, no re-share advice: ${p}`);
});

test('#2292 S2 CONTROL: a failure about tonight keeps the failure post and its retry advice', async () => {
  const { failBody } = await import('../core/knowledge-extraction-report.mjs');
  const b = failBody({ url: 'https://ex.test/x', reason: 'fetch: fetch: 503', retry: false });
  assert.match(b, /^❌ extraction failed: https:\/\/ex\.test\/x\nfetch: fetch: 503\nnot retried until someone shares it again\./);
  assert.doesNotMatch(b, /I'm sorry/);
});
