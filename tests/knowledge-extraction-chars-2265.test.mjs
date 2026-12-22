/**
 * #2265 — the extractor's finish post says how much it read beside how much it wrote ("read 148,815 characters, 212
 * claims"), so a thin read (a lot of text, few claims) shows in the room without anyone running the scorer.
 *
 *   C1  finishBody with a character count says "read N characters, K claims", N with thousands separators
 *   C2  CONTROL: a run that wrote nothing says "0 claims", not a blank
 *   C3  a result with no count (a resumed run from before this change) says the count was not recorded, never "0"
 *   I1  a real tick: the finish event carries the length of the text that was read, and the pending record written
 *       before the run holds it too (so a resume can say it)
 *   I2  a resumed job's finish event carries the count from its pending record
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
import { finishBody } from '../core/knowledge-extraction-report.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
const URL1 = 'https://example.test/articles/harness';
const RUN = 'https://scrumboard.local/activity/run-abc';
const three = [1, 2, 3].map((i) => ({ iri: `a${i}`, block: i, type: 'definition', predicate: 'scrum:relatedTo', subject: `s${i}`, object: `o${i}` }));

test('#2265 C1 the finish post says how much was read beside how much was written', () => {
  const b = finishBody({ url: URL1, result: { runId: RUN, outcome: 'complete', published: three, rejected: [] }, chars: 148815 });
  assert.match(b, /^read 148,815 characters, 3 claims$/m);
});

test('#2265 C2 CONTROL: a run that wrote nothing says 0 claims', () => {
  const b = finishBody({ url: URL1, result: { runId: RUN, outcome: 'complete', published: [], rejected: [] }, chars: 1200 });
  assert.match(b, /^read 1,200 characters, 0 claims$/m);
  assert.match(finishBody({ url: URL1, result: { published: [three[0]] }, chars: 1 }), /^read 1 character, 1 claim$/m);
});

test('#2265 C3 with no count, the post says it was not recorded, never 0', () => {
  const b = finishBody({ url: URL1, result: { runId: RUN, outcome: 'complete', published: three, rejected: [] } });
  assert.match(b, /^3 claims \(characters read: not recorded\)$/m);
  assert.doesNotMatch(b, /read 0 characters/);
});

const REAL = ['What is a harness?', 'A harness is the layer between a model and the world.',
  ...Array.from({ length: 40 }, (_, i) => `Line ${i} of the article explains one more part of how the harness carries state between turns.`)].join('\n');
let exec, client, SRV, DIR, STORE;
before(async () => {
  DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-chars-2265-'));
  SRV = await startRestServer({});
  if (SKIP) return;
  STORE = tmpStore('kx-chars-');
  exec = await startExecutor({ store: STORE, datasetId: 'kx-chars', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-chars', timeoutMs: 30000 });
});
after(async () => { await SRV?.stop(); await killExecutor(exec); if (DIR) fs.rmSync(DIR, { recursive: true, force: true }); if (STORE) fs.rmSync(STORE, { recursive: true, force: true }); });
// #2374: a link is read only when the post ASKS. Every share in this file asks, so its rows test what an asked link does.
const post = async (author, body) => (await fetch(`${SRV.baseUrl}/api/conversations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author, body: `/extract ${body}` }) })).json();
const cursorNow = async () => (await (await fetch(`${SRV.baseUrl}/api/conversations?afterSeq=start&limit=200`)).json()).nextAfterSeq;

test('#2265 I1 a tick tells the finish post how many characters it read, and keeps the count for a resume', { skip: SKIP }, async () => {
  const url = `https://example.test/real/${crypto.randomUUID()}`;
  const stateFile = path.join(DIR, `state-${crypto.randomUUID()}.json`);
  const model = { async send() { return { status: 200, json: { title: 't', synopsis: 's', items: [{ block: 1, type: 'definition', span: 'A harness is the layer between a model and the world.', subject: 'harness', predicate: 'scrum:relatedTo', object: 'model' }] } }; } };
  const runs = { async ensureProcedureVersion() { return 'https://scrumboard.local/procedure-version/pv1'; },
    async createRun() { return `https://scrumboard.local/activity/run-${crypto.randomUUID()}`; }, async generated() {} };
  const real = createExtractor({ graphClient: client, runs, model, registry: new Set(['scrum:relatedTo']), actor: 'extractor' });
  let pendingSeen = null;
  const extractor = { ...real, run: async (a) => { pendingSeen = JSON.parse(fs.readFileSync(stateFile, 'utf8')).pending; return real.run(a); } };
  const told = [];
  const intake = createIntake({ boardUrl: SRV.baseUrl, stateFile, sourcesDir: path.join(DIR, 'sources'), fetchSource: async () => ({ text: REAL, encodingFormat: 'text/plain' }),
    extractor, modelKey: 'fake', prompt: 'p', sharers: new Set(['person-a']), report: async (e) => { told.push(e); return { ok: true }; } });
  fs.writeFileSync(stateFile, JSON.stringify({ cursor: await cursorNow() }));
  await post('person-a', `Worth a read: ${url}`);
  const tick = await intake.tick();
  assert.equal(tick.started.length, 1, JSON.stringify(tick));
  const fin = told.find((e) => e.kind === 'finish');
  assert.equal(fin.chars, REAL.length);
  assert.match(finishBody(fin), new RegExp(`^read ${REAL.length.toLocaleString('en-US')} characters, 1 claim$`, 'm'));
  assert.equal(pendingSeen?.[0]?.chars, REAL.length, 'the pending record holds the count before the run');
});

test('#2265 I2 a resumed job says how much its source was, from its pending record', async () => {
  const stateFile = path.join(DIR, `state-${crypto.randomUUID()}.json`);
  fs.writeFileSync(stateFile, JSON.stringify({ cursor: await cursorNow(), pending: [{ jobId: 'job-r', url: URL1, postId: 'p1', since: '2026-12-07T00:00:00Z', attempts: 1, chars: 5432 }] }));
  const extractor = { run: async () => assert.fail('no new run'), resume: async () => ({ runId: RUN, outcome: 'complete', published: three, rejected: [] }) };
  const told = [];
  const intake = createIntake({ boardUrl: SRV.baseUrl, stateFile, sourcesDir: path.join(DIR, 'sources'), fetchSource: async () => assert.fail('no fetch'),
    extractor, modelKey: 'fake', prompt: 'p', sharers: new Set(['person-a']), report: async (e) => { told.push(e); return { ok: true }; } });
  await intake.tick();
  const fin = told.find((e) => e.kind === 'finish');
  assert.equal(fin?.chars, 5432);
  assert.match(finishBody(fin), /^read 5,432 characters, 3 claims$/m);
});
