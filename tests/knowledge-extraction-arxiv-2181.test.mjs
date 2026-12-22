/**
 * #2181 slice 1 — an arXiv /abs/ link is a page ABOUT the paper (its abstract). The extractor reads the paper itself:
 * /html/<id> when arXiv has it, else /pdf/<id> (arXiv answers 404 at /html/ for a paper with no HTML: measured
 * 2026-12-07 on hep-th/9711200, while 2308.08155, 1706.03762 and cond-mat/0001001 answer 200 with the paper). The
 * SourceVersion records both URLs: the one shared (schema:url) and the one actually read (scrum:retrievedFrom).
 *
 * ROWS
 *   X1  arxivWorkUrls: /abs/<id> in its real forms (version suffix, old-style ids, http, www and export hosts, a query or
 *       fragment) → the /html and /pdf of that id; anything else → null
 *   X2  an /abs/ link is read from /html/: the abstract page is never fetched
 *   X3  arXiv has no HTML (404) → the PDF is read
 *   X4  both fail → refused, naming both URLs; the abstract is NOT read in their place
 *   X5  CONTROL: a non-arXiv link, and an arXiv /html/ or /pdf/ link, pass through untouched
 *   X6  a shared /abs/ link's SourceVersion carries schema:url = the link shared and scrum:retrievedFrom = the /html/ read;
 *       an ordinary link's carries no retrievedFrom (CONTROL)
 *   X7  the Kaggle bot-check read, with the bytes run 3acbdae1 stored ("Agents Companion | Kaggle", 25 characters), is
 *       refused before any run: no model call, no SourceVersion, no link. #2256 slice 1's length check already does this;
 *       the row pins it for #2181's done-when. (The two arXiv abstract pages stored 4,628 and 5,581 characters, so that
 *       check cannot catch them: X2-X4 are what does.)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer } from './helpers/harness.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { createExtractor } from '../core/knowledge-extraction.mjs';
import { createIntake } from '../core/knowledge-extraction-intake.mjs';
import { arxivWorkUrls, withArxiv } from '../core/knowledge-extraction-arxiv.mjs';
import { readable } from './helpers/readable-article.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
const RS = 'https://scrumboard.local/ns#';
const SC = 'https://schema.org/';
const PAPER = readable(['AutoGen: enabling next-gen LLM applications', 'A harness is the layer between a model and the world.', 'Agents converse to solve tasks.']);

/** A page fetcher that serves the given url → text map and answers `fetch: 404` for anything else, recording each ask. */
function pages(map) {
  const asked = [];
  return { asked, fetch: async (u) => { asked.push(u); if (!(u in map)) throw new Error('fetch: 404'); const v = map[u];
    return typeof v === 'string' ? { text: v, encodingFormat: 'text/html', finalUrl: u } : { ...v, finalUrl: u }; } };
}

test('#2181 X1 arxivWorkUrls maps an /abs/ link in its real forms, and nothing else', () => {
  const w = (id) => ({ id, html: `https://arxiv.org/html/${id}`, pdf: `https://arxiv.org/pdf/${id}` });
  assert.deepEqual(arxivWorkUrls('https://arxiv.org/abs/2308.08155'), w('2308.08155'));
  assert.deepEqual(arxivWorkUrls('https://arxiv.org/abs/2308.08155v2'), w('2308.08155v2'));
  assert.deepEqual(arxivWorkUrls('http://www.arxiv.org/abs/2308.08155?context=cs#x'), w('2308.08155'));
  assert.deepEqual(arxivWorkUrls('https://export.arxiv.org/abs/hep-th/9711200'), w('hep-th/9711200'));
  assert.deepEqual(arxivWorkUrls('https://arxiv.org/abs/cond-mat/0001001v1'), w('cond-mat/0001001v1'));
  for (const u of ['https://arxiv.org/html/2308.08155', 'https://arxiv.org/pdf/2308.08155', 'https://arxiv.org/list/cs.AI/recent',
    'https://example.test/abs/2308.08155', 'https://arxiv.org.evil.test/abs/2308.08155', 'https://arxiv.org/abs/', 'not a url']) {
    assert.equal(arxivWorkUrls(u), null, u);
  }
});

test('#2181 X2 an /abs/ link is read from /html/, and the abstract page is never fetched', async () => {
  const p = pages({ 'https://arxiv.org/html/2308.08155': PAPER });
  const got = await withArxiv(p.fetch)('https://arxiv.org/abs/2308.08155');
  assert.equal(got.text, PAPER);
  assert.equal(got.finalUrl, 'https://arxiv.org/html/2308.08155');
  assert.deepEqual(p.asked, ['https://arxiv.org/html/2308.08155']);
});

test('#2181 X3 arXiv has no HTML (404): the PDF is read', async () => {
  const p = pages({ 'https://arxiv.org/pdf/hep-th/9711200': { text: PAPER, encodingFormat: 'application/pdf' } });
  const got = await withArxiv(p.fetch)('https://arxiv.org/abs/hep-th/9711200');
  assert.equal(got.encodingFormat, 'application/pdf');
  assert.equal(got.finalUrl, 'https://arxiv.org/pdf/hep-th/9711200');
  assert.deepEqual(p.asked, ['https://arxiv.org/html/hep-th/9711200', 'https://arxiv.org/pdf/hep-th/9711200']);
});

test('#2181 X4 both fail: refused naming both, and the abstract is not read in their place', async () => {
  const p = pages({ 'https://arxiv.org/abs/2308.08155': 'only the abstract' });
  await assert.rejects(withArxiv(p.fetch)('https://arxiv.org/abs/2308.08155'), (e) => {
    assert.ok(e.message.includes('https://arxiv.org/html/2308.08155') && e.message.includes('https://arxiv.org/pdf/2308.08155'), e.message);
    return true;
  });
  assert.ok(!p.asked.includes('https://arxiv.org/abs/2308.08155'), 'the abstract page was never fetched');
});

test('#2181 X5 CONTROL: other links pass through untouched', async () => {
  for (const u of ['https://example.test/article', 'https://arxiv.org/html/2308.08155', 'https://arxiv.org/pdf/2308.08155']) {
    const p = pages({ [u]: PAPER });
    const got = await withArxiv(p.fetch)(u);
    assert.equal(got.finalUrl, u);
    assert.deepEqual(p.asked, [u]);
  }
});

let exec, client, SRV, DIR, STORE;
before(async () => {
  if (SKIP) return;
  DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-arxiv-2181-'));
  STORE = tmpStore('kx-arxiv-');
  exec = await startExecutor({ store: STORE, datasetId: 'kx-arxiv', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-arxiv', timeoutMs: 30000 });
  SRV = await startRestServer({});
});
after(async () => { await SRV?.stop(); await killExecutor(exec); if (DIR) fs.rmSync(DIR, { recursive: true, force: true }); if (STORE) fs.rmSync(STORE, { recursive: true, force: true }); });

// #2374: a link is read only when the post ASKS. Every share in this file asks, so its rows test what an asked link does.
const post = async (author, body) => (await fetch(`${SRV.baseUrl}/api/conversations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author, body: `/extract ${body}` }) })).json();
async function cursorNow() { return (await (await fetch(`${SRV.baseUrl}/api/conversations?afterSeq=start&limit=200`)).json()).nextAfterSeq; }
function intakeWith(fetchSource, cursor, calls = { n: 0 }) {
  const stateFile = path.join(DIR, `state-${crypto.randomUUID()}.json`);
  fs.writeFileSync(stateFile, JSON.stringify({ cursor }));
  const runs = { async ensureProcedureVersion() { return 'https://scrumboard.local/procedure-version/pv1'; },
    async createRun() { return `https://scrumboard.local/activity/run-${crypto.randomUUID()}`; }, async generated() { return { recorded: false }; } };
  const model = { async send(body) { calls.n += 1; const line = body.messages[1].content.split('\n').find((l) => l.includes('A harness is the layer')); const n = Number(line.match(/^\[(\d+)\]/)[1]);
    return { status: 200, json: { title: 't', synopsis: 's', items: [{ block: n, type: 'definition', span: 'A harness is the layer between a model and the world.', subject: 'harness', predicate: 'scrum:relatedTo', object: 'model' }] } }; } };
  const extractor = createExtractor({ graphClient: client, runs, model, registry: new Set(['scrum:relatedTo']), actor: 'extractor' });
  return createIntake({ boardUrl: SRV.baseUrl, stateFile, sourcesDir: path.join(DIR, 'sources'), fetchSource, extractor, modelKey: 'fake-a', prompt: 'p', sharers: new Set(['person-a']), log: () => {} });
}
async function urlsOf(text) {
  const hex = crypto.createHash('sha256').update(text).digest('hex');
  const r = await client.query(`SELECT ?url ?from WHERE { ?s <${RS}contentHash> ${JSON.stringify(`sha256:${hex}`)} ; <${SC}url> ?url . OPTIONAL { ?s <${RS}retrievedFrom> ?from } }`);
  assert.ok(r.ok, r.reason);
  return r.rows.map((x) => ({ url: x.url.value, from: x.from?.value ?? null }));
}

test('#2181 X6 a shared /abs/ link records the link shared and the URL read; an ordinary link records no second URL', { skip: SKIP }, async () => {
  const cursor = await cursorNow();
  const plain = PAPER.replace('next-gen', 'plain');
  const p = pages({ 'https://arxiv.org/html/2308.08155': PAPER, 'https://example.test/plain': plain });
  const intake = intakeWith(withArxiv(p.fetch), cursor);
  await post('person-a', 'the AutoGen paper: https://arxiv.org/abs/2308.08155');
  await post('person-a', 'and a plain one: https://example.test/plain');
  const t = await intake.tick();
  assert.equal(t.started.length, 2, JSON.stringify(t));
  assert.deepEqual(await urlsOf(PAPER), [{ url: 'https://arxiv.org/abs/2308.08155', from: 'https://arxiv.org/html/2308.08155' }]);
  assert.deepEqual(await urlsOf(plain), [{ url: 'https://example.test/plain', from: null }]);
});

test('#2181 X7 the stored Kaggle bot-check text is refused before any run: no model call, no Source', { skip: SKIP }, async () => {
  const cursor = await cursorNow();
  const calls = { n: 0 };
  const p = pages({ 'https://kaggle.com/whitepaper-agent-companion': 'Agents Companion | Kaggle' });
  const intake = intakeWith(p.fetch, cursor, calls);
  await post('person-a', 'companion: https://kaggle.com/whitepaper-agent-companion');
  const t = await intake.tick();
  assert.deepEqual(t.started, [], JSON.stringify(t));
  assert.equal(t.failed.length, 1);
  assert.match(t.failed[0].reason, /too short to read: 25 characters/);
  assert.equal(calls.n, 0, 'the model was never asked');
  const r = await client.query(`SELECT ?s WHERE { ?s <${SC}url> "https://kaggle.com/whitepaper-agent-companion" }`);
  assert.ok(r.ok, r.reason);
  assert.equal(r.rows.length, 0, 'no SourceVersion for the bot check');
});
