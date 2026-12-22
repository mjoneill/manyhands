/**
 * #2290 (c) — THE RAW PAGE IS KEPT BESIDE ITS TEXT. The stored sources/<hash>.txt is the text a page was turned into;
 * the page itself was not kept, so when the conversion changed (#2290 reads the article, not the chrome) no old run could
 * be scored again on the same input. Now an HTML source also keeps its raw page as sources/<hash>.html, named by the
 * SAME hash as its text, so the next change to the conversion can be measured on exactly what was fetched.
 *
 *   K1 keepSource with a raw page writes <hash>.txt AND <hash>.html (the raw, byte for byte) and returns the .txt's url
 *   K2 CONTROL: with no raw (plain text, a PDF's text) only the .txt is written
 *   K3 an existing .txt or .html is never rewritten (the first fetch is the record), but a missing .html is added
 *      beside an older .txt
 *   I1 a real intake tick on an HTML source leaves both files under one hash (graph executor)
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
import { createIntake, keepSource } from '../core/knowledge-extraction-intake.mjs';

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
// long enough to pass the intake's hollow-text floor (700 characters), so I1 reaches the run
const LINES = ['The article.', ...Array.from({ length: 30 }, (_, i) => `Paragraph ${i} carries one more sentence of the article body, so the page is not hollow.`)];
const RAW = `<html><head><title>T</title></head><body><nav>menu</nav><main>${LINES.map((l) => `<p>${l}</p>`).join('')}</main></body></html>`;
const TEXT = ['T', ...LINES].join('\n');

let DIR;
before(() => { DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-raw-2290-')); });
after(() => { if (DIR) fs.rmSync(DIR, { recursive: true, force: true }); });

test('#2290 K1 a raw page is kept beside its text, under the text\'s hash; the url returned is the text\'s', () => {
  const dir = path.join(DIR, 'k1');
  const url = keepSource({ sourcesDir: dir, text: TEXT, raw: RAW });
  const h = sha(TEXT);
  assert.equal(url, `file://${path.resolve(dir, `${h}.txt`)}`);
  assert.equal(fs.readFileSync(path.join(dir, `${h}.txt`), 'utf8'), TEXT);
  assert.equal(fs.readFileSync(path.join(dir, `${h}.html`), 'utf8'), RAW, 'the raw page, byte for byte');
});

test('#2290 K2 CONTROL: with no raw page only the text is written', () => {
  const dir = path.join(DIR, 'k2');
  keepSource({ sourcesDir: dir, text: TEXT });
  assert.deepEqual(fs.readdirSync(dir), [`${sha(TEXT)}.txt`]);
});

test('#2290 K3 the first fetch is the record: nothing is rewritten, but a missing raw page is added beside an older text', () => {
  const dir = path.join(DIR, 'k3'); const h = sha(TEXT);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${h}.txt`), TEXT);   // an older store: text only
  keepSource({ sourcesDir: dir, text: TEXT, raw: RAW });
  assert.equal(fs.readFileSync(path.join(dir, `${h}.html`), 'utf8'), RAW, 'the raw page is added');
  keepSource({ sourcesDir: dir, text: TEXT, raw: RAW.replace('menu', 'a changed menu') });
  assert.equal(fs.readFileSync(path.join(dir, `${h}.html`), 'utf8'), RAW, 'a later fetch with the same text does not replace it');
});

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
let exec, client, SRV, STORE;
before(async () => {
  SRV = await startRestServer({});
  if (SKIP) return;
  STORE = tmpStore('kx-raw-');
  exec = await startExecutor({ store: STORE, datasetId: 'kx-raw', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-raw', timeoutMs: 30000 });
});
after(async () => { await SRV?.stop(); await killExecutor(exec); if (STORE) fs.rmSync(STORE, { recursive: true, force: true }); });

test('#2290 I1 a real intake tick on an HTML source leaves its text and its raw page under one hash', { skip: SKIP }, async () => {
  const url = `https://example.test/page/${crypto.randomUUID()}`;
  const stateFile = path.join(DIR, `state-${crypto.randomUUID()}.json`);
  const sourcesDir = path.join(DIR, 'i1-sources');
  const model = { async send() { return { status: 200, json: { title: 't', synopsis: 's', items: [{ block: 1, type: 'definition', span: 'The article.', subject: 'article', predicate: 'scrum:relatedTo', object: 'page' }] } }; } };
  const runs = { async ensureProcedureVersion() { return 'https://scrumboard.local/procedure-version/pv1'; },
    async createRun() { return `https://scrumboard.local/activity/run-${crypto.randomUUID()}`; }, async generated() {} };
  const extractor = createExtractor({ graphClient: client, runs, model, registry: new Set(['scrum:relatedTo']), actor: 'extractor' });
  const intake = createIntake({ boardUrl: SRV.baseUrl, stateFile, sourcesDir, fetchSource: async () => ({ text: TEXT, raw: RAW, encodingFormat: 'text/html' }),
    extractor, modelKey: 'fake', prompt: 'p', sharers: new Set(['person-a']), report: async () => ({ ok: true }) });
  const cursor = (await (await fetch(`${SRV.baseUrl}/api/conversations?afterSeq=start&limit=200`)).json()).nextAfterSeq;
  fs.writeFileSync(stateFile, JSON.stringify({ cursor }));
  await fetch(`${SRV.baseUrl}/api/conversations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author: 'person-a', body: `/extract Worth a read: ${url}` }) });
  const tick = await intake.tick();
  assert.equal(tick.started.length, 1, JSON.stringify(tick));
  assert.deepEqual(fs.readdirSync(sourcesDir).sort(), [`${sha(TEXT)}.html`, `${sha(TEXT)}.txt`]);
});
