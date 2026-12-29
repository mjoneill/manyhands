/**
 * #2397 — the deep publish both executor-limit files send: the real extraction.publish shape with `n` assertions, compiled,
 * and the check that one is applied and the executor survives it. `n` assertions cost the executor time that grows with
 * n squared (measured on a calm Mac: 0.4 s at 300, 1.6 s at 600, 6.8 s at 1,200), which is why the near-limit row has a
 * file of its own (#2760). The board's own publishes go out in parts of at most 400 (#2396).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createGraphClient, WRITE_PROTOCOL, WRITE_PROTOCOL_HEADER } from '../../core/graph-client.mjs';
import { compile } from '../../core/graph-compiler.mjs';
import { ingestSource, createExtractor } from '../../core/knowledge-extraction.mjs';

export const postUpdate = (exec, body, opId = `urn:ex:op/body-limit-${crypto.randomUUID()}`) => fetch(`${exec.baseUrl}/update`, {
  method: 'POST', body, headers: { 'x-op-id': opId, 'content-type': 'application/sparql-update', [WRITE_PROTOCOL_HEADER]: WRITE_PROTOCOL },
});

export function publishSparql(exec, datasetId, n) {
  const src = ingestSource({ text: ['# A heading', '', 'A harness is the layer between a model and the world.', '', 'Tools are how it acts.'].join('\n'), url: 'https://example.test/articles/body-limit-2397' });
  const kx = createExtractor({ graphClient: createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: datasetId }),   // only intentionFor is used: the row posts the compiled SPARQL itself
     runs: { generated: async () => {} }, model: { send: async () => { throw new Error('no model in this row'); } }, registry: new Set(['scrum:relatedTo']), actor: 'extractor' });
  const items = Array.from({ length: n }, (_, k) => ({ block: 1, type: 'definition', span: 'A harness is the layer between a model and the world.', subject: `thing-${k}`, predicate: 'scrum:relatedTo', object: `other-${k}` }));
  return kx.intentionFor({ source: src, run: `https://scrumboard.local/activity/run-2397-${crypto.randomUUID()}`, items, rejected: [], report: { outcome: 'complete', proposals: n, spanInventions: 0, providerFailures: 0 }, opId: `urn:ex:op/deep-2397-${crypto.randomUUID()}` })
    .then((intention) => compile(intention));
}

export async function appliesAndSurvives(exec, n, sparql, canonical) {
  assert.ok((sparql.match(/NOT EXISTS/g) || []).length >= 2 * n, 'it carries the per-assertion guards that make it deep');
  const res = await postUpdate(exec, sparql, canonical.opId);
  assert.equal(res.status, 200, `${n} assertions applied (${res.status} ${(await res.text()).slice(0, 200)})`);
  const h = await fetch(`${exec.baseUrl}/health`);
  assert.equal(h.status, 200, 'the executor is still alive');
}
