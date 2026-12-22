/**
 * #2256 slice 3 (review: anchors stay verbatim against the real page) — the lines a READER adds to a source (a joined repo's
 * title and page headers) are in no page, so a real run, from a shared link through the intake to publish, never anchors a
 * claim on one. The fetcher names them (`synthetic`); the intake carries them into the source; the anchor check refuses them.
 *
 * ROWS
 *   S1  a shared link whose fetch names added lines: a claim on an added line is rejected, a claim on a read line is published
 *   S2  CONTROL: the same text fetched WITHOUT the list publishes both claims (so S1's rejection is the list, not the line)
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

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
const HEADER = '# 01-intro/README.md (https://raw.githubusercontent.com/o/r/0123456789abcdef0123456789abcdef01234567/01-intro/README.md)';
const READ = 'A harness is the layer between a model and the world.';
const TEXT = ['o/r: README + 1 lesson', '', HEADER, '', READ,
  ...Array.from({ length: 30 }, (_, i) => `Line ${i} of the lesson explains one more part of how the harness carries state between turns.`)].join('\n');
const ADDED = [0, 2];

let exec, client, SRV, DIR, STORE;
before(async () => {
  if (SKIP) return;
  DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-synth-2256-'));
  STORE = tmpStore('kx-synth-');
  exec = await startExecutor({ store: STORE, datasetId: 'kx-synth', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-synth', timeoutMs: 30000 });
  SRV = await startRestServer({});
});
after(async () => { await SRV?.stop(); await killExecutor(exec); if (DIR) fs.rmSync(DIR, { recursive: true, force: true }); if (STORE) fs.rmSync(STORE, { recursive: true, force: true }); });

// #2374: a link is read only when the post ASKS. Every share in this file asks, so its rows test what an asked link does.
const post = async (author, body) => (await fetch(`${SRV.baseUrl}/api/conversations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author, body: `/extract ${body}` }) })).json();
const cursorNow = async () => (await (await fetch(`${SRV.baseUrl}/api/conversations?afterSeq=start&limit=200`)).json()).nextAfterSeq;

async function shareOnce(synthetic) {
  const url = `https://example.test/repo/${crypto.randomUUID()}`;
  const stateFile = path.join(DIR, `state-${crypto.randomUUID()}.json`);
  const model = { async send() { return { status: 200, json: { title: 't', synopsis: 's', items: [
    { block: 2, type: 'definition', span: HEADER, subject: 'lesson one', predicate: 'scrum:relatedTo', object: 'readme' },
    { block: 4, type: 'definition', span: READ, subject: 'harness', predicate: 'scrum:relatedTo', object: 'model' }] } }; } };
  const runs = { async ensureProcedureVersion() { return 'https://scrumboard.local/procedure-version/pv1'; },
    async createRun() { return `https://scrumboard.local/activity/run-${crypto.randomUUID()}`; }, async generated() {} };
  const extractor = createExtractor({ graphClient: client, runs, model, registry: new Set(['scrum:relatedTo']), actor: 'extractor' });
  const fetchSource = async () => ({ text: TEXT, encodingFormat: 'text/markdown', ...(synthetic ? { synthetic } : {}) });
  const intake = createIntake({ boardUrl: SRV.baseUrl, stateFile, sourcesDir: path.join(DIR, 'sources'), fetchSource, extractor, modelKey: 'fake', prompt: 'p',
    sharers: new Set(['person-a']), report: async () => ({ ok: true }) });
  fs.writeFileSync(stateFile, JSON.stringify({ cursor: await cursorNow() }));
  await post('person-a', `Worth a read: ${url}`);
  const tick = await intake.tick();
  const job = tick.started.find((s) => s.url === url);
  return { tick, job, state: await extractor.state({ jobId: job.jobId }) };
}

test('#2256 S1 a claim on a line the reader added is rejected in a real run; a claim on a read line is published', { skip: SKIP }, async () => {
  const { job, state } = await shareOnce(ADDED);
  assert.ok(job, 'the share became a job');
  assert.equal(job.outcome, 'partial', 'one of two claims was refused');
  assert.deepEqual(state.values.items.map((i) => i.block), [4], 'only the claim on a READ line is published');
  assert.deepEqual(state.values.rejected.map((r) => [r.item.block, r.reason]), [[2, 'synthetic-block']]);
  assert.deepEqual(state.values.source.synthetic, ADDED, 'the list travelled from the fetch into the source');
});

test('#2256 S2 CONTROL: without the list, the same header line is anchorable', { skip: SKIP }, async () => {
  const { job, state } = await shareOnce(null);
  assert.equal(job.outcome, 'complete');
  assert.deepEqual(state.values.items.map((i) => i.block).sort(), [2, 4]);
});
