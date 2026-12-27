/**
 * #2713 — the extractor reads through its backup when the first provider is out. A REAL extractor and a REAL graph (a
 * scratch executor), with scripted providers behind core/extract-backup-model.mjs. Rows are the card's done-when:
 *
 *   X1  (done-when 1) the first provider refuses every call (credit used up): the document is still read, through the
 *       backup, and published; the backup got each call exactly once
 *   X2  (done-when 2) both refuse: nothing is saved, and the finish post says both failed and, in plain words, why
 *   X3  (done-when 3) the start post says which model is tried first and its backup; the finish post names the model that
 *       actually answered, from the calls made. CONTROL: a first provider that answers is named, and the backup is never called
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createGraphClient } from '../core/graph-client.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { ingestSource, createExtractor } from '../core/knowledge-extraction.mjs';
import { createBackupModel } from '../core/extract-backup-model.mjs';
import { finishBody, createAnnouncer } from '../core/knowledge-extraction-report.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
const TEXT = [
  'What is a harness, really?',
  'A harness is the layer between a model and the world.',
  'Tools are how the harness lets the model act on something other than text.',
].join('\n');
const item = (block, span, subject, object) => ({ block, type: 'definition', span, subject, predicate: 'scrum:relatedTo', object, gist: 'g' });
const ANSWER = { status: 200, json: { items: [item(1, 'A harness is the layer between a model and the world.', 'harness', 'model'), item(2, 'Tools are how the harness lets the model act on something other than text.', 'tool', 'harness')] }, stopReason: 'stop', finished: true };

function provider(step) {
  const bodies = [];
  return { bodies, async send(body) { bodies.push(body); return typeof step === 'function' ? step(body) : step; } };
}
const credit = { status: 402, json: null, errorText: 'Insufficient credits: add more to continue' };
const badKey = { status: 401, json: null, errorText: 'User not found' };

function fakeRuns() {
  const runs = [];
  return {
    async ensureProcedureVersion({ chain, modelKey, promptSha }) { return `https://scrumboard.local/procedure-version/${sha(`${chain}|${modelKey}|${promptSha}`).slice(0, 12)}`; },
    async createRun({ op, by, performedUsing, used }) { const iri = `https://scrumboard.local/activity/run-${crypto.randomUUID()}`; runs.push({ iri, op, by, performedUsing, used }); return iri; },
    async generated() {},
  };
}
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

let exec, client, storeDir;
before(async () => {
  if (SKIP) return;
  storeDir = tmpStore('kx-2713-');
  exec = await startExecutor({ store: storeDir, datasetId: 'kx-2713', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-2713', timeoutMs: 30000 });
});
after(async () => {
  await killExecutor(exec);
  if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true });
});

const extractorOn = (model) => createExtractor({ graphClient: client, runs: fakeRuns(), model, registry: new Set(['scrum:relatedTo']), actor: 'extractor', now: () => '2026-12-27T13:00:00.000Z' });
// how many published assertions are about this source's passages: the count X2 needs at zero, and X1's control at two
async function assertionsAbout(src) {
  const r = await client.query(`SELECT (COUNT(?a) AS ?n) WHERE { ?a <https://scrumboard.local/ns#expressedIn> ?p . FILTER(STRSTARTS(STR(?p), "${src.iri}/block/")) }`);
  assert.ok(r.ok, `query failed: ${r.reason}`);
  const rows = r.rows;
  const v = Number(rows?.[0]?.n?.value);
  assert.ok(Number.isInteger(v), `the count query answered ${JSON.stringify(rows)}`);
  return v;
}
const source = (tag) => ingestSource({ text: `${TEXT}\n${tag}`, url: `https://example.test/2713/${tag}` });

test('#2713 X1 the first provider refuses every call: the document is still read, through the backup, and published', { skip: SKIP }, async () => {
  const go = provider(credit); const or = provider(ANSWER);
  const model = createBackupModel({ primary: { key: 'go-model', model: go }, backup: { key: 'or-model', model: or } });
  const src = source('x1');
  const r = await extractorOn(model).run({ source: src, modelKey: 'go-model', prompt: 'extract v1' });
  assert.equal(await assertionsAbout(src), 2, 'CONTROL for X2: the graph holds the backup\'s two assertions');
  assert.equal(r.outcome, 'complete', `outcome ${r.outcome}`);
  assert.equal(r.published.length, 2, 'the backup\'s reading was not published');
  assert.ok(or.bodies.length >= 1, 'the backup was never called');
  // the first refusal starts the episode, so later calls go straight to the backup: the first provider is asked once
  assert.equal(go.bodies.length, 1, `the first provider was asked ${go.bodies.length} times inside the hour`);
  assert.equal(new Set(or.bodies.map((b) => JSON.stringify(b))).size, or.bodies.length, 'the backup was sent the same call twice');
  assert.deepEqual(r.models, { answered: ['or-model'], failed: [{ key: 'go-model', why: 'its credit is used up' }] });
});

test('#2713 X2 both refuse: nothing is saved, and the post says both failed and why, in plain words', { skip: SKIP }, async () => {
  const model = createBackupModel({ primary: { key: 'go-model', model: provider(credit) }, backup: { key: 'or-model', model: provider(badKey) } });
  const src = source('x2');
  const r = await extractorOn(model).run({ source: src, modelKey: 'go-model', prompt: 'extract v1' });
  assert.equal(r.outcome, 'failed');
  assert.equal(r.published.length, 0, 'something was saved when no model answered');
  assert.equal(await assertionsAbout(src), 0, 'an assertion about the source reached the graph');
  const body = finishBody({ url: 'https://example.test/2713/x2', result: r });
  assert.match(body, /no model answered\. Both failed: go-model: its credit is used up; or-model: it refused the key \(401\)\./, body);
});

test('#2713 X3 the start post names the first choice and its backup; the finish post names who answered. CONTROL: the first provider answering', { skip: SKIP }, async () => {
  const posts = [];
  for (const [tag, goStep, want] of [['x3a', credit, /read by or-model \(go-model: its credit is used up\)/], ['x3b', ANSWER, /read by go-model$/m]]) {
    const or = provider(ANSWER);
    const model = createBackupModel({ primary: { key: 'go-model', model: provider(goStep) }, backup: { key: 'or-model', model: or } });
    const announce = createAnnouncer({ post: async (b) => { posts.push(b); return { id: String(posts.length) }; },
      modelNote: () => (model.onBackup() ? 'on the backup, or-model' : 'backup: or-model, if go-model is out') });
    await announce({ kind: 'start', url: `https://example.test/2713/${tag}`, modelKey: 'go-model', jobId: tag });
    assert.match(posts.at(-1), /model go-model · job/);
    assert.match(posts.at(-1), /backup: or-model, if go-model is out/);
    const r = await extractorOn(model).run({ source: source(tag), modelKey: 'go-model', prompt: 'extract v1' });
    await announce({ kind: 'finish', url: `https://example.test/2713/${tag}`, result: r });
    assert.match(posts.at(-1), want, posts.at(-1));
    if (tag === 'x3b') assert.equal(or.bodies.length, 0, 'the backup was called although the first provider answered');
    // a second run's start post, after the first provider went out, says so
    if (tag === 'x3a') { await announce({ kind: 'start', url: 'u', modelKey: 'go-model', jobId: 'again' }); assert.match(posts.at(-1), /on the backup, or-model/); }
  }
});
