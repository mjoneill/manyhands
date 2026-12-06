/**
 * #2260 — a concept named only in non-Latin script ("β", "日本語") used to fail the WHOLE run: `conceptIri` slugged it to
 * nothing and threw, after every window had been read and paid for (two links scored 0 on the 12-06 bench).
 *
 * ROWS
 *   U1  a window whose items name "β", "日本語" and "café" publishes all three and the run completes
 *   U2  a name with no ASCII letters or digits gets a stable, non-empty IRI of its own: the same name gives the same IRI,
 *       different names give different IRIs, and none collides with an ASCII slug
 *   U3  CONTROL: every name that slugged before slugs byte-identically now ("café" is still `caf`), so no concept already
 *       in the graph splits in two
 *   U4  a name that still can't be named (no letters or digits in any script) is refused for that item only: the other
 *       items publish, the refusal is counted with its reason, and the run is partial, never failed
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createGraphClient } from '../core/graph-client.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { ingestSource, createExtractor, conceptIri } from '../core/knowledge-extraction.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
const REGISTRY = new Set(['scrum:relatedTo', 'scrum:dependsOn', 'schema:isPartOf']);
const TEXT = [
  'The coefficient beta measures how strongly the harness reacts to change.',
  'The Japanese edition of the guide was published in the spring.',
  'The café on the corner serves as the team meeting place.',
  'An arrow on the diagram points from the planner to the executor.',
].join('\n');

/** A model that answers one window with the given items. */
const modelWith = (items) => ({
  async send() { return { status: 200, stopReason: 'stop', finished: true, json: { title: 't', synopsis: 's', items } }; },
});
const runs = () => ({
  async ensureProcedureVersion() { return 'https://scrumboard.local/procedure-version/pv1'; },
  async createRun() { return `https://scrumboard.local/activity/run-${crypto.randomUUID()}`; },
  async generated() {},
});
const item = (block, subject, object) => ({ block, type: 'empirical', span: TEXT.split('\n')[block], subject, predicate: 'scrum:relatedTo', object });

let exec, client, storeDir;
before(async () => {
  if (SKIP) return;
  storeDir = tmpStore('kx-2260-');
  exec = await startExecutor({ store: storeDir, datasetId: 'kx-2260', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-2260', timeoutMs: 30000 });
});
after(async () => {
  await killExecutor(exec);
  if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true });
});
const runOn = (items) => createExtractor({ graphClient: client, runs: runs(), model: modelWith(items), registry: REGISTRY, actor: 'extractor' })
  .run({ source: ingestSource({ text: TEXT, url: `https://example.test/u/${crypto.randomUUID()}` }), modelKey: 'fake', prompt: 'p' });

test('#2260 U1 items naming "β", "日本語" and "café" all publish, and the run completes', { skip: SKIP }, async () => {
  const r = await runOn([item(0, 'β', 'harness'), item(1, '日本語', 'guide'), item(2, 'café', 'meeting place')]);
  assert.equal(r.outcome, 'complete', `the run completes; rejected: ${JSON.stringify(r.rejected ?? [])}`);
  assert.deepEqual(r.published.map((p) => p.subject), ['β', '日本語', 'café']);
});

test('#2260 U2 a non-Latin name has a stable IRI of its own that no ASCII slug can collide with', () => {
  for (const name of ['β', '日本語', 'Ελληνικά', 'Ω']) {
    const iri = conceptIri(name);
    assert.ok(/\/concept\/.+$/.test(iri), `${name} names a concept: ${iri}`);
    assert.equal(conceptIri(name), iri, 'the same name gives the same IRI');
    assert.equal(conceptIri(` ${name} `), iri, 'surrounding space does not change it, as for ASCII names');
    assert.ok(!/\/concept\/[a-z0-9-]+$/.test(iri), `${iri} must not look like an ASCII slug, or it could collide with one`);
    assert.doesNotThrow(() => new URL(iri), 'the IRI parses');
  }
  assert.notEqual(conceptIri('β'), conceptIri('日本語'));
  assert.equal(conceptIri('Β'), conceptIri('β'), 'case folds as it does for ASCII names');
});

test('#2260 U3 CONTROL: names that slugged before slug byte-identically now', () => {
  const before = (name) => String(name).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  for (const name of ['café', 'Transformation Office', 'β-carotene', 'GPT 5.6', '  spaced  out  ', 'naïve Bayes', '日本 2026']) {
    assert.ok(before(name), `the row needs an ASCII-sluggable name: ${name}`);
    assert.ok(conceptIri(name).endsWith(`/concept/${before(name)}`), `${name} → ${before(name)}, unchanged`);
  }
  assert.ok(conceptIri('café').endsWith('/concept/caf'));
});

test('#2260 U4 an unnameable concept is refused for that item only; the run is partial, not failed', { skip: SKIP }, async () => {
  const r = await runOn([item(0, 'β', 'harness'), item(3, '→', 'executor')]);
  assert.equal(r.outcome, 'partial');
  assert.deepEqual(r.published.map((p) => p.subject), ['β']);
  assert.equal(r.rejected.length, 1);
  assert.equal(r.rejected[0].reason, 'bad-shape');
  assert.match(r.rejected[0].detail, /subject/);
});
