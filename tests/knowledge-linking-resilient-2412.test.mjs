/**
 * #2412 slice 2 — a linking run keeps what it found. Measured 12-18: .r1's 3,173 claims took about an hour of searches,
 * and linkRun wrote nothing until the very end, in ONE update. Three ordinary failures each threw the whole hour away.
 * Each is a row here, over a real scratch executor (the same 8 MiB body bound as production, #2397):
 *
 *   K1  KILLED PARTWAY: the links of every finished batch are already on the graph while the run is still searching, so a
 *       process that dies now keeps them (a re-run then skips them by span key, R2 of #1851)
 *   K2  ONE FAILED SEARCH: the claim whose search failed is reported unsearched, with the reason; every other claim's link
 *       is written; the run is ok and says it is partial
 *   K3  SEARCH DOWN: a run of consecutive failures stops the run instead of waiting out every claim's timeout; nothing
 *       found ⇒ ok:false with the search's reason, nothing written (R4 of #1851 still holds)
 *   K4  TOO BIG FOR ONE WRITE: proposals whose single update would exceed the executor's 8 MiB body bound are written in
 *       several updates, each under it, and every link lands
 *   K5  the finish report never says "every claim was searched" when some were not, and names how to finish by hand
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createGraphClient, WRITE_PROTOCOL, WRITE_PROTOCOL_HEADER } from '../core/graph-client.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { linkRun } from '../core/knowledge-linking.mjs';
import { finishBody } from '../core/knowledge-extraction-report.mjs';
import { cardIriOf } from '../core/cards-graph.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RS = 'https://scrumboard.local/ns#';
const AT = '2026-12-18T13:10:00.000Z';
const ACTOR = 'https://scrumboard.local/person/linker';

let exec, client, storeDir;
before(async () => {
  if (SKIP) return;
  storeDir = tmpStore('klr-2412-');
  exec = await startExecutor({ store: storeDir, datasetId: 'klr-2412', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'klr-2412', timeoutMs: 60000 });
});
after(async () => {
  await killExecutor(exec);
  if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true });
});

const q = async (sparql) => { const r = await client.query(sparql); assert.ok(r.ok, `query failed: ${r.reason}`); return r.rows; };
const count = async (where) => Number((await q(`SELECT (COUNT(*) AS ?n) WHERE { ${where} }`))[0].n.value);
async function raw(body) {
  const res = await fetch(`${exec.baseUrl}/update`, { method: 'POST', body,
    headers: { 'x-op-id': `urn:ex:op/seed-${crypto.randomUUID()}`, 'content-type': 'application/sparql-update', [WRITE_PROTOCOL_HEADER]: WRITE_PROTOCOL } });
  assert.equal(res.status, 200, `fixture applied (${res.status} ${(await res.text()).slice(0, 200)})`);
}
/**
 * A run of `n` claims, each bearing on its own card. `pad` lengthens each claim's gist (the text searched, and the query
 * each link carries), so `n` links can be made larger than one write may be. Seeded in slices, under the body bound.
 */
async function seedRun(n, pad = 0) {
  const run = `https://scrumboard.local/activity/run-${crypto.randomUUID()}`;
  const claims = Array.from({ length: n }, (_, i) => ({ iri: `https://scrumboard.local/assertion/${String(i).padStart(5, '0')}-${crypto.randomUUID()}`,
    gist: `claim ${i} of ${run}${pad ? ` ${'x'.repeat(pad)}` : ''}`, span: `span ${i} of ${run}`, card: crypto.randomUUID() }));
  for (let i = 0; i < n; i += 100) {
    const slice = claims.slice(i, i + 100);
    await raw(`INSERT DATA { ${slice.map((c) => `<${c.iri}> <${RDF}type> <${RS}Assertion> ; <${RS}ofRun> <${run}> ; <${RS}anchorText> ${JSON.stringify(c.span)} ; <${RS}gist> ${JSON.stringify(c.gist)} . <${cardIriOf(c.card)}> <${RDF}type> <${RS}Card> .`).join(' ')} }`);
  }
  const byGist = new Map(claims.map((c, i) => [c.gist, { c, i }]));
  const asked = [];
  const search = async (text) => { asked.push(text); const h = byGist.get(text); return { ok: true, hits: h ? [{ id: h.c.card, shortId: h.i + 1, score: 0.9 }] : [] }; };
  return { run, claims, byGist, search, asked };
}
const linksOf = (run) => count(`?l <${RDF}type> <${RS}BearsOn> ; <${RS}fromAssertion> ?a . ?a <${RS}ofRun> <${run}>`);
const go = (extra) => linkRun({ graphClient: client, minScore: 0.6, perAssertion: 3, model: 'qwen3-embedding:8b', actor: ACTOR, at: AT, ...extra });

test('#2412 K1 killed partway: every finished batch\'s links are already on the graph while the run is still searching', { skip: SKIP, timeout: 120000 }, async () => {
  const s = await seedRun(250);
  let release; const gate = new Promise((r) => { release = r; });
  let n = 0;
  // claims are searched in IRI order; the 230th search never returns until released: a process that dies here dies mid-run
  const search = async (text) => { n += 1; if (n === 230) await gate; return s.search(text); };
  const running = go({ run: s.run, search });
  while (n < 230) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 300));   // let any write the run has issued land
  const landed = await linksOf(s.run);
  release();
  const r = await running;
  assert.ok(landed >= 200, `the first 200 claims' links were on the graph before the run finished (found ${landed}); a kill now would keep them`);
  assert.equal(r.ok, true, JSON.stringify({ ...r, links: undefined }));
  assert.equal(await linksOf(s.run), 250, 'and the run, let finish, writes the rest');
});

test('#2412 K2 one failed search: that claim is reported unsearched, every other claim\'s link is written', { skip: SKIP, timeout: 120000 }, async () => {
  const s = await seedRun(150);
  const bad = s.claims[137];
  const search = async (text) => (text === bad.gist ? { ok: false, reason: 'search answered 503' } : s.search(text));
  const r = await go({ run: s.run, search });
  assert.equal(r.ok, true, JSON.stringify({ ...r, links: undefined }));
  assert.equal(r.partial, true);
  assert.deepEqual(r.unsearched?.map((u) => u.assertion), [bad.iri]);
  assert.match(r.unsearched[0].reason, /503/);
  assert.equal(r.proposed, 149);
  assert.equal(await linksOf(s.run), 149, 'the 149 found before and after the failure are all on the graph');
});

test('#2412 K3 search down: consecutive failures stop the run early; nothing found ⇒ ok:false with the reason, nothing written', { skip: SKIP, timeout: 120000 }, async () => {
  const s = await seedRun(120);
  let asked = 0;
  const r = await go({ run: s.run, search: async () => { asked += 1; return { ok: false, reason: 'embedder unavailable' }; } });
  assert.equal(r.ok, false);
  assert.match(r.reason, /embedder unavailable/);
  assert.equal(asked, 3, 'it stopped after 3 failures in a row, and asked no later batch either (120 claims, batches of 100)');
  assert.equal(await linksOf(s.run), 0);
});

test('#2412 K4 proposals too big for one write are written in several, each under the executor\'s body bound, and all land', { skip: SKIP, timeout: 300000 }, async () => {
  const s = await seedRun(1100, 9000);   // ~9 KB of query per link: 1,100 links is ~10 MB as one update, over the 8 MiB bound
  const sizes = [];
  const counting = { ...client, update: async (i, o) => { sizes.push(Buffer.byteLength(JSON.stringify(i))); return client.update(i, o); } };
  // one batch holds every claim here, so it is the WRITE that must split, not the search batching
  const r = await go({ run: s.run, search: s.search, graphClient: counting, batchSize: 5000 });
  assert.equal(r.ok, true, JSON.stringify({ ...r, links: undefined }).slice(0, 400));
  assert.ok(sizes.length > 1, `more than one update (${sizes.length})`);
  assert.ok(Math.max(...sizes) < 8 * 1024 * 1024, `every update under 8 MiB (largest ${Math.max(...sizes)})`);
  assert.equal(await linksOf(s.run), 1100);
});

test('#2412 K5 the finish report says how many claims were not searched, and never "every claim was searched"', () => {
  const result = { runId: 'https://scrumboard.local/activity/run-k5', outcome: 'published', published: [], rejected: [] };
  const partialNone = finishBody({ url: 'https://example.org/k5', result,
    links: { made: true, partial: true, minScore: 0.6, assertions: 3, skipped: 0, links: [], unsearched: 1, unsearchedReason: 'search answered 503', retryable: true } });
  assert.doesNotMatch(partialNone, /every claim was searched/);
  assert.match(partialNone, /1 claim was not searched \(search answered 503\)/);
  assert.match(partialNone, /link-run\.mjs --run run-k5|link-run\.mjs --run https:\/\/scrumboard\.local\/activity\/run-k5/);
  const partialSome = finishBody({ url: 'https://example.org/k5', result,
    links: { made: true, partial: true, minScore: 0.6, assertions: 3, skipped: 0, unsearched: 2, unsearchedReason: 'timeout',
      links: [{ card: 'c1', shortId: 7, title: 'A card', score: 0.9, gist: 'g' }] } });
  assert.match(partialSome, /2 claims were not searched \(timeout\)/);
  assert.match(partialSome, /1 proposed link/);
});

test('#2412 K6 the linker takes an answer whose only gap is the Sources it never uses; any gap in the cards is still refused', async () => {
  const { createRestSearch } = await import('../core/knowledge-linking.mjs');
  const answer = (over) => ({ available: true, model: 'm', partial: true, coverage: { indexed: 2272, total: 2272, stale: 0 },
    sources: { documents: 0, embeddedRows: 0, retainedRows: 61, stale: 0, unsearched: true }, results: [{ id: 'c1', shortId: 1, title: 't', score: 0.9 }], ...over });
  const searchWith = (j) => createRestSearch({ base: 'http://board.test', by: 'linker', fetchImpl: async () => ({ status: 200, json: async () => j }) });
  // today's answer, byte for byte in shape (the .r1 finish post, 12-18 13:12:34Z): every card searched, the Sources not asked
  const ok = await searchWith(answer({}))('q');
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(ok.hits.map((h) => h.id), ['c1']);
  // a gap in the cards is a gap in what the linker reads: refused, as before
  assert.equal((await searchWith(answer({ coverage: { indexed: 2272, total: 2272, stale: 3 } }))('q')).ok, false, 'stale cards');
  assert.equal((await searchWith(answer({ coverage: { indexed: 2000, total: 2272, stale: 0 } }))('q')).ok, false, 'unindexed cards');
  assert.equal((await searchWith(answer({ sources: { unsearched: false } }))('q')).ok, false, 'partial for a reason that is not the Sources');
});
