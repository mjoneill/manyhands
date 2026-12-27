/**
 * #2742 — a run's permanent record names the model that actually read it, when the backup did. Before, the record of a
 * reading (its run and procedure version) was written before the first call, so it named the model the extractor is set
 * to; when the backup read the document, the posts and per-call rows named the right model but the graph did not.
 * A REAL extractor and a REAL graph (a scratch executor), with scripted providers behind core/extract-backup-model.mjs.
 *
 *   R1  (done-when 1) the backup read the whole run: from one of its claims, the graph's links reach the run's report and
 *       the registered model node that answered (scrum:usesModel <model/or-model>), and only that one
 *   R2  (done-when 2) the first model answered the first call and ran out after: the report names both
 *   R3  (done-when 3) CONTROL: a run that never needed the backup is recorded as before: its report names no model
 *       (the run's procedure version still names the configured one)
 *   R5  the reader is checkpointed with the claims: the publish fails once, and a resume in a fresh extractor whose client
 *       has made no call still records the backup that read them
 *   R4  the compiler takes only a short list of distinct model nodes: an empty, overlong, repeated or non-IRI list is refused
 *   R7  modelIriFor (what extract-once passes): a key's record `id`; null for no record, no id, or an id that is not a URL
 *   R6  a reader with no registry node is left out of the report and said so in the log; the other reader is still linked
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createGraphClient } from '../core/graph-client.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { ingestSource, createExtractor } from '../core/knowledge-extraction.mjs';
import { createBackupModel } from '../core/extract-backup-model.mjs';
import { compile } from '../core/graph-compiler.mjs';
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
  storeDir = tmpStore('kx-2742-');
  exec = await startExecutor({ store: storeDir, datasetId: 'kx-2742', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-2742', timeoutMs: 30000 });
});
after(async () => {
  await killExecutor(exec);
  if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true });
});

const M = (k) => `https://scrumboard.local/model/${k}`;
const NODES = { 'go-model': M('go-model'), 'or-model': M('or-model') };
const modelIri = (k) => NODES[k] ?? null;
const extractorOn = (model, o = {}) => createExtractor({ graphClient: client, runs: fakeRuns(), model, registry: new Set(['scrum:relatedTo']), actor: 'extractor', now: () => '2026-12-27T13:00:00.000Z', modelIri, ...o });
// how many published assertions are about this source's passages: the count X2 needs at zero, and X1's control at two
async function assertionsAbout(src) {
  const r = await client.query(`SELECT (COUNT(?a) AS ?n) WHERE { ?a <https://scrumboard.local/ns#expressedIn> ?p . FILTER(STRSTARTS(STR(?p), "${src.iri}/block/")) }`);
  assert.ok(r.ok, `query failed: ${r.reason}`);
  const rows = r.rows;
  const v = Number(rows?.[0]?.n?.value);
  assert.ok(Number.isInteger(v), `the count query answered ${JSON.stringify(rows)}`);
  return v;
}
const source = (tag) => ingestSource({ text: `${TEXT}\n${tag}`, url: `https://example.test/2742/${tag}` });


/** The model nodes a claim's run report links to, reached FROM the claim by links: claim ofRun run, report ofRun run, report usesModel. */
async function readersFromAClaim(src) {
  const NS = 'https://scrumboard.local/ns#';
  const r = await client.query(`SELECT DISTINCT ?k WHERE { ?a <${NS}expressedIn> ?p . FILTER(STRSTARTS(STR(?p), "${src.iri}/block/"))
    ?a a <${NS}Assertion> ; <${NS}ofRun> ?run . ?rep a <${NS}ExtractionReport> ; <${NS}ofRun> ?run ; <${NS}usesModel> ?k } ORDER BY ?k`);
  assert.ok(r.ok, `query failed: ${r.reason}`);
  return r.rows.map((x) => x.k.value);
}

test('#2742 R1 the backup read the whole run: from a claim, the graph reaches the model that answered', { skip: SKIP }, async () => {
  const model = createBackupModel({ primary: { key: 'go-model', model: provider(credit) }, backup: { key: 'or-model', model: provider(ANSWER) } });
  const src = source('r1');
  const r = await extractorOn(model).run({ source: src, modelKey: 'go-model', prompt: 'extract v1' });
  assert.equal(r.outcome, 'complete', `outcome ${r.outcome}`);
  assert.equal(await assertionsAbout(src), 2, 'CONTROL: the claims are in the graph');
  assert.deepEqual(await readersFromAClaim(src), [M('or-model')], 'the record does not name the model that read it');
});

test('#2742 R2 the first model answered, then ran out and the backup read the rest: the record names both', { skip: SKIP }, async () => {
  let n = 0;
  const go = provider(() => (++n === 1 ? ANSWER : credit)); const or = provider(ANSWER);
  const model = createBackupModel({ primary: { key: 'go-model', model: go }, backup: { key: 'or-model', model: or } });
  const src = source('r2');
  // small windows, so the run makes several calls: the first goes to the first model, the rest to the backup
  const ex = extractorOn(model, { windowChars: 60 });
  const r = await ex.run({ source: src, modelKey: 'go-model', prompt: 'extract v1' });
  assert.ok(or.bodies.length >= 1 && go.bodies.length >= 2, `CONTROL: both were asked (first ${go.bodies.length}, backup ${or.bodies.length})`);
  assert.deepEqual(r.models?.answered?.slice().sort(), ['go-model', 'or-model'], `CONTROL: both answered a call: ${JSON.stringify(r.models)}`);
  assert.deepEqual(await readersFromAClaim(src), [M('go-model'), M('or-model')]);
});

test('#2742 R3 CONTROL: a run the first model read alone is recorded as before: its report names no model', { skip: SKIP }, async () => {
  const or = provider(ANSWER);
  const model = createBackupModel({ primary: { key: 'go-model', model: provider(ANSWER) }, backup: { key: 'or-model', model: or } });
  const src = source('r3');
  const r = await extractorOn(model).run({ source: src, modelKey: 'go-model', prompt: 'extract v1' });
  assert.equal(r.outcome, 'complete');
  assert.equal(or.bodies.length, 0, 'CONTROL: the backup was never called');
  assert.equal(await assertionsAbout(src), 2, 'CONTROL: the claims are in the graph, so an empty answer below is not a missed run');
  assert.deepEqual(await readersFromAClaim(src), []);
});

test('#2742 R4 the compiler takes only a short list of distinct model keys', async () => {
  const ex = createExtractor({ graphClient: { query: async () => ({ ok: true, rows: [] }) }, runs: fakeRuns(), model: provider(ANSWER), registry: new Set(['scrum:relatedTo']), actor: 'extractor' });
  const src = source('r4');
  const write = async (models) => compile(await ex.intentionFor({ source: src, run: `https://scrumboard.local/activity/run-r4-${crypto.randomUUID()}`,
    items: [ANSWER.json.items[0]], rejected: [], opId: `urn:ex:op/r4-${crypto.randomUUID()}`,
    report: { outcome: 'complete', proposals: 1, spanInventions: 0, providerFailures: 0, ...(models === undefined ? {} : { models }) } }));
  const good = (await write([M('or-model'), M('go-model')])).sparql;
  assert.ok(good.includes('ns#usesModel>') && good.includes(`<${M('go-model')}>`) && good.includes(`<${M('or-model')}>`), 'CONTROL: a good list is written');
  assert.doesNotMatch((await write(undefined)).sparql, /ns#usesModel>/, 'CONTROL: no list, no model link');
  for (const bad of [[M('a'), M('a')], Array.from({ length: 9 }, (_, i) => M(`m${i}`)), [''], ['or-model'], ['has space'], [7]]) {
    await assert.rejects(write(bad), /report\.models/, `accepted ${JSON.stringify(bad)}`);
  }
});

test('#2742 R5 a publish that fails once and is resumed by a fresh extractor still names the backup that read the claims', { skip: SKIP }, async () => {
  const model = createBackupModel({ primary: { key: 'go-model', model: provider(credit) }, backup: { key: 'or-model', model: provider(ANSWER) } });
  const src = source('r5');
  let refused = 0;
  const flaky = { ...client, update: async (i) => { if (i?.kind === 'extraction.publish' && refused++ === 0) throw new Error('the graph went away'); return client.update(i); } };
  const first = extractorOn(model, { graphClient: flaky });
  const jobId = `job-r5-${crypto.randomUUID()}`;
  await assert.rejects(first.run({ source: src, modelKey: 'go-model', prompt: 'extract v1', jobId }), /went away/);
  assert.equal(refused, 1, 'CONTROL: the publish itself was the write refused');
  assert.equal(await assertionsAbout(src), 0, 'CONTROL: nothing was published before the resume');
  // a fresh process: a new client whose log is empty, and whose first model now answers
  const fresh = createBackupModel({ primary: { key: 'go-model', model: provider(ANSWER) }, backup: { key: 'or-model', model: provider(ANSWER) } });
  const again = extractorOn(fresh);
  const r = await again.resume({ jobId });
  assert.equal(r.outcome, 'complete', `outcome ${r.outcome}`);
  assert.equal(await assertionsAbout(src), 2);
  assert.deepEqual(await readersFromAClaim(src), [M('or-model')], 'the resume lost who read the claims');
});

test('#2742 R6 a reader with no registry node is left out and said so; the other reader is still linked', { skip: SKIP }, async () => {
  let n = 0;
  const model = createBackupModel({ primary: { key: 'go-model', model: provider(() => (++n === 1 ? ANSWER : credit)) }, backup: { key: 'or-model', model: provider(ANSWER) } });
  const src = source('r6');
  const logs = [];
  const r = await extractorOn(model, { windowChars: 60, modelIri: (k) => (k === 'or-model' ? M('or-model') : null), log: (l) => logs.push(l) });
  const out = await r.run({ source: src, modelKey: 'go-model', prompt: 'extract v1' });
  assert.deepEqual(out.models?.answered?.slice().sort(), ['go-model', 'or-model'], 'CONTROL: both answered');
  assert.deepEqual(await readersFromAClaim(src), [M('or-model')], 'only the reader with a node is linked');
  assert.ok(logs.some((l) => /read by go-model, which has no registry node/.test(l)), `not said in the log: ${JSON.stringify(logs)}`);
});

test('#2742 R7 modelIriFor maps a key to its record\'s node, and answers null rather than guess', async () => {
  const ad = await import('../core/knowledge-extraction-adapters.mjs');   // read through the namespace: loads on a tree without it
  assert.equal(typeof ad.modelIriFor, 'function', 'modelIriFor is missing');
  const f = ad.modelIriFor([{ key: 'go-model', id: M('go-model') }, { key: 'no-id' }, { key: 'bad-id', id: 'go-model' }, null]);
  assert.equal(f('go-model'), M('go-model'));
  for (const k of ['no-id', 'bad-id', 'or-model', undefined]) assert.equal(f(k), null, `answered for ${JSON.stringify(k)}`);
  assert.equal(ad.modelIriFor(undefined)('go-model'), null);
});
