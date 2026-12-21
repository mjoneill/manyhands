/**
 * #2486: the RUN half of "a source's images go unread, and the run must say so". These rows drive the extractor through
 * the API the fix's parent already had (ingestSource, createExtractor, the graph client), and they import nothing the
 * fix added. So at the parent they fail on the bug itself: a source carrying unread images finished "complete". The
 * counting rows (U1-U5, U7, U8) stay in knowledge-extraction-unread-images-2486.test.mjs, beside the counter.
 *
 * ROWS
 *   U6   a run on a source with unread images is PARTIAL and says how many; CONTROL: the same text without them is complete
 *   U8b  a run on a source whose images could not be counted is partial
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { ingestSource, createExtractor } from '../core/knowledge-extraction.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';

const SKIP_GRAPH = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;

const REGISTRY = new Set(['scrum:relatedTo']);
const oneClaimModel = () => ({ async send(body) {
  const last = body.messages[1].content.split('\n').at(-1).match(/^\[(\d+)\] (.*)$/);
  return { status: 200, finished: true, json: { title: 't', synopsis: 's', items: [{ block: Number(last[1]), type: 'empirical', span: last[2], subject: 'storm', predicate: 'scrum:relatedTo', object: 'headlines' }] } };
} });
const runs = () => ({ async ensureProcedureVersion() { return 'https://scrumboard.local/procedure-version/pv1'; },
  async createRun() { return `https://scrumboard.local/activity/run-${crypto.randomUUID()}`; }, async generated() {} });
let exec, client, storeDir;
before(async () => {
  if (SKIP_GRAPH) return;
  storeDir = tmpStore('kx-images-');
  exec = await startExecutor({ store: storeDir, datasetId: 'kx-images', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-images', timeoutMs: 30000 });
});
after(async () => { await killExecutor(exec); if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true }); });
const runOn = (unreadImages) => createExtractor({ graphClient: client, runs: runs(), model: oneClaimModel(), registry: REGISTRY, actor: 'extractor' })
  .run({ source: ingestSource({ text: `The headlines contradict each other, run ${crypto.randomUUID()}.`, url: `https://example.test/${crypto.randomUUID()}`, unreadImages }), modelKey: 'fake', prompt: 'p' });

test('#2486 U6 a run with unread images is partial and says how many; CONTROL without them it is complete', { skip: SKIP_GRAPH }, async () => {
  const r = await runOn({ count: 12, pages: [2, 3, 4, 6, 7, 8] });
  assert.equal(r.outcome, 'partial', 'the text was read; the pictures were not');
  assert.deepEqual(r.unreadImages, { count: 12, pages: [2, 3, 4, 6, 7, 8] });
  assert.equal(r.published.length, 1, 'what was read is still published');
  const control = await runOn(undefined);
  assert.equal(control.outcome, 'complete');
  assert.equal(control.unreadImages, null);
});

test('#2486 U8b a run on an uncounted source is partial', { skip: SKIP_GRAPH }, async () => {
  const r = await runOn({ count: null, uncounted: 'pdfimages: failed' });
  assert.equal(r.outcome, 'partial');
  assert.equal(r.unreadImages.uncounted, 'pdfimages: failed');
});
