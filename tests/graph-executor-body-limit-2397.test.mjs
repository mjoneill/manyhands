/**
 * #2397 — a large /update must be refused or applied, never kill the executor.
 *
 * Measured 12-17: the extractor's publish compiles to ONE guarded update whose WHERE grows by a few BINDs and FILTER NOT
 * EXISTS per assertion, and pyoxigraph recurses over it. On macOS a CPython worker thread gets a 16 MB stack; the real
 * compiled publish needs about 9 KB of it per assertion, so a request thread died with SIGBUS ("Thread stack size exceeded
 * due to excessive recursion") between 1,600 and 2,000 assertions: three times on the live executor (17:57, 18:02, 18:07Z),
 * each taking every seat's board reads down until launchd restarted it.
 *
 * ROWS (a real executor process on a temp store)
 *   B1  /health states the limit a writer must stay under (updateBodyLimitBytes) and the request threads' stack
 *       (requestStackBytes), so a writer sizes its chunks from the executor rather than guessing
 *   B2  an /update one byte over the limit is refused 413 UPDATE_TOO_LARGE, applied:false, naming the limit; nothing is
 *       written, the executor still answers, and an ordinary update afterwards applies (CONTROL)
 *   B3  an /update exactly AT the limit, of a shallow shape, is applied (the limit is the limit, not lower)
 *   B4  the real extraction.publish shape at 2,400 assertions (the size #2397 names; deep enough to overflow a default
 *       16 MB thread) is applied through the executor's HTTP /update path, and the executor is still alive.
 *   B4b ONE near-limit publish of this fixture (its compiled update between 90% and 100% of updateBodyLimitBytes; the
 *       count is stepped down by 25 from an estimate, so it is near the fixture's maximum, not proven to be it) is
 *       applied and the executor survives. It is evidence for this fixture near the limit, not a proof that every
 *       publish under the limit fits the stack: a real publish whose items are shorter than the fixture's packs more
 *       assertions per byte, and a different shape deeper per byte is unmeasured (both named on #2397).
 *       PLATFORM-ONLY (#1690 manifest): B4b runs on macOS only. The stack ceiling it guards is macOS's, where production runs,
 *       and on CI's runner B4 alone took 105 s (31 s on the Mac), so B4b would outrun the 300 s per-file cap by itself.
 *       RED EVIDENCE for B4/B4b: neither can be shown red without crashing a process (each crash raises a macOS dialog on
 *       the operator's screen); the same compiled SPARQL killed a default-stack thread in the 12-17 probes recorded on
 *       #2397, and the live executor three times.
 *   B5  the graph client reads that refusal as REJECTED (nothing applied, replay cannot help), never UNKNOWN
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createGraphClient, WRITE_PROTOCOL, WRITE_PROTOCOL_HEADER } from '../core/graph-client.mjs';
import { compile } from '../core/graph-compiler.mjs';
import { ingestSource, createExtractor } from '../core/knowledge-extraction.mjs';
import { HAVE_PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const DSID = 'body-limit-2397';
const G = 'urn:test:body-limit-2397:g';

let exec, store;
before(async () => {
  if (SKIP) return;
  store = tmpStore('body-limit-2397-');
  exec = await startExecutor({ store, datasetId: DSID, create: true });
});
after(async () => { if (exec) await killExecutor(exec); if (store) fs.rmSync(store, { recursive: true, force: true }); });

const health = async () => (await fetch(`${exec.baseUrl}/health`)).json();
const ask = async (s) => (await (await fetch(`${exec.baseUrl}/query`, { method: 'POST', headers: { 'content-type': 'application/sparql-query' }, body: `ASK { GRAPH <${G}> { <${s}> ?p ?o } }` })).json());
const askTrue = async (s) => { const j = await ask(s); return j.boolean === true || j.result === true || j === true; };
const post = (body, opId = `urn:ex:op/body-limit-${crypto.randomUUID()}`) => fetch(`${exec.baseUrl}/update`, {
  method: 'POST', body, headers: { 'x-op-id': opId, 'content-type': 'application/sparql-update', [WRITE_PROTOCOL_HEADER]: WRITE_PROTOCOL },
});
/** a SHALLOW update of exactly `bytes` bytes: one triple whose literal pads it out */
function shallowUpdate(subject, bytes) {
  const head = `INSERT DATA { GRAPH <${G}> { <${subject}> <urn:test:p> "`;
  const tail = '" } }';
  const pad = bytes - Buffer.byteLength(head) - Buffer.byteLength(tail);
  assert.ok(pad > 0, 'the padding fits');
  return head + 'x'.repeat(pad) + tail;
}

test('#2397 B1 — /health states the update body limit and the request threads\' stack', { skip: SKIP, timeout: 30000 }, async () => {
  const h = await health();
  assert.ok(Number.isInteger(h.updateBodyLimitBytes) && h.updateBodyLimitBytes > 0, `updateBodyLimitBytes is stated (${JSON.stringify(h)})`);
  assert.ok(Number.isInteger(h.requestStackBytes) && h.requestStackBytes >= 64 * 1024 * 1024, `requestStackBytes is at least 64 MiB (${h.requestStackBytes})`);
});

test('#2397 B2 — an /update one byte over the limit is refused 413 with nothing applied, and the executor keeps serving', { skip: SKIP, timeout: 120000 }, async () => {
  const limit = (await health()).updateBodyLimitBytes;
  assert.ok(Number.isInteger(limit), 'the limit is readable (B1)');
  const s = `urn:test:body-limit-2397:over-${crypto.randomUUID()}`;
  const res = await post(shallowUpdate(s, limit + 1));
  const text = await res.text();
  assert.equal(res.status, 413, `refused 413 (${res.status} ${text.slice(0, 200)})`);
  const j = JSON.parse(text);
  assert.equal(j.error, 'UPDATE_TOO_LARGE');
  assert.equal(j.applied, false, 'it says nothing was applied');
  assert.equal(j.limitBytes, limit, 'it names the limit');
  assert.equal(await askTrue(s), false, 'and nothing was written');
  // CONTROL: the executor is alive and an ordinary update still applies
  const ok = `urn:test:body-limit-2397:after-${crypto.randomUUID()}`;
  const r2 = await post(`INSERT DATA { GRAPH <${G}> { <${ok}> <urn:test:p> "small" } }`);
  assert.equal(r2.status, 200, `an ordinary update after the refusal applies (${r2.status} ${(await r2.text()).slice(0, 200)})`);
  assert.equal(await askTrue(ok), true, 'and it was written');
});

test('#2397 B3 — an /update exactly at the limit is applied', { skip: SKIP, timeout: 120000 }, async () => {
  const limit = (await health()).updateBodyLimitBytes;
  const s = `urn:test:body-limit-2397:at-${crypto.randomUUID()}`;
  const res = await post(shallowUpdate(s, limit));
  assert.equal(res.status, 200, `applied at the limit (${res.status} ${(await res.text()).slice(0, 200)})`);
  assert.equal(await askTrue(s), true, 'and written');
});

function publishSparql(n) {
  const src = ingestSource({ text: ['# A heading', '', 'A harness is the layer between a model and the world.', '', 'Tools are how it acts.'].join('\n'), url: 'https://example.test/articles/body-limit-2397' });
  const kx = createExtractor({ graphClient: createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: DSID }),   // only intentionFor is used: the row posts the compiled SPARQL itself
     runs: { generated: async () => {} }, model: { send: async () => { throw new Error('no model in this row'); } }, registry: new Set(['scrum:relatedTo']), actor: 'extractor' });
  const items = Array.from({ length: n }, (_, k) => ({ block: 1, type: 'definition', span: 'A harness is the layer between a model and the world.', subject: `thing-${k}`, predicate: 'scrum:relatedTo', object: `other-${k}` }));
  return kx.intentionFor({ source: src, run: `https://scrumboard.local/activity/run-2397-${crypto.randomUUID()}`, items, rejected: [], report: { outcome: 'complete', proposals: n, spanInventions: 0, providerFailures: 0 }, opId: `urn:ex:op/deep-2397-${crypto.randomUUID()}` })
    .then((intention) => compile(intention));
}

async function appliesAndSurvives(n, sparql, canonical) {
  assert.ok((sparql.match(/NOT EXISTS/g) || []).length >= 2 * n, 'it carries the per-assertion guards that make it deep');
  const res = await post(sparql, canonical.opId);
  assert.equal(res.status, 200, `${n} assertions applied (${res.status} ${(await res.text()).slice(0, 200)})`);
  const h = await fetch(`${exec.baseUrl}/health`);
  assert.equal(h.status, 200, 'the executor is still alive');
}

test('#2397 B4 — the real extraction.publish shape at 2,400 assertions is applied through /update and the executor survives', { skip: SKIP, timeout: 600000 }, async () => {
  const { sparql, canonical } = await publishSparql(2400);
  const limit = (await health()).updateBodyLimitBytes;
  assert.ok(Buffer.byteLength(sparql) <= limit, `the deep update is under the limit, so this row tests the stack, not the cap (${Buffer.byteLength(sparql)} <= ${limit})`);
  await appliesAndSurvives(2400, sparql, canonical);
});

// #1690 platform-only (tests/platform-only-manifest.json): skipped off macOS, run by the Mac leg by name.
const B4B_SKIP = SKIP || (process.platform !== 'darwin' ? "UNAVAILABLE: the request-thread stack it proves is macOS's, where production runs, and at CI speed the row alone outruns the 300 s per-file cap (a skip is not a pass)" : false);
test('#2397 B4b — a near-limit extraction.publish (90–100% of the limit) is applied and the executor survives', { skip: B4B_SKIP, timeout: 900000 }, async (t) => {
  const limit = (await health()).updateBodyLimitBytes;
  const probe = await publishSparql(100);
  const per = Buffer.byteLength(probe.sparql) / 100;
  let n = Math.floor(limit / per);
  let built = await publishSparql(n);
  while (Buffer.byteLength(built.sparql) > limit) { n -= 25; built = await publishSparql(n); }
  const bytes = Buffer.byteLength(built.sparql);
  assert.ok(bytes <= limit && bytes >= 0.9 * limit, `${n} assertions compile to ${bytes} bytes: under the limit and within 10% of it (${limit})`);
  const t0 = Date.now();
  await appliesAndSurvives(n, built.sparql, built.canonical);
  t.diagnostic(`B4b: ${n} assertions, ${bytes} bytes of ${limit}, applied in ${Date.now() - t0} ms`);
});

test('#2397 B5 — the graph client reads a 413 UPDATE_TOO_LARGE as REJECTED, never UNKNOWN', { timeout: 30000 }, async () => {
  let updates = 0;
  const srv = http.createServer((req, res) => {
    let n = 0; req.on('data', (c) => { n += c.length; });
    req.on('end', () => {
      if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ datasetId: 'stub-2397', epoch: 'e1', updateBodyLimitBytes: 100 })); }
      if (req.url === '/update') { updates += 1; res.writeHead(413, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'UPDATE_TOO_LARGE', applied: false, limitBytes: 100, bytes: n, reason: 'stub' })); }
      res.writeHead(404); res.end();
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const client = createGraphClient({ baseUrl: `http://127.0.0.1:${srv.address().port}`, expectedDatasetId: 'stub-2397', timeoutMs: 5000 });
    const src = ingestSource({ text: '# H\n\nA harness is the layer between a model and the world.', url: 'https://example.test/articles/b5-2397' });
    const kx = createExtractor({ graphClient: client, runs: { generated: async () => {} }, model: { send: async () => { throw new Error('no model'); } }, registry: new Set(['scrum:relatedTo']), actor: 'extractor' });
    const intention = await kx.intentionFor({ source: src, run: `https://scrumboard.local/activity/run-b5-${crypto.randomUUID()}`, items: [{ block: 1, type: 'definition', span: 'A harness is the layer between a model and the world.', subject: 'harness', predicate: 'scrum:relatedTo', object: 'model' }], rejected: [], report: { outcome: 'complete', proposals: 1, spanInventions: 0, providerFailures: 0 } });
    const w = await client.update(intention);
    assert.equal(updates, 1, 'the update was sent once');
    assert.equal(w.outcome, 'REJECTED', `REJECTED, not ${w.outcome} (${w.reason})`);
    assert.match(w.reason, /UPDATE_TOO_LARGE/, 'the reason names the refusal');
    assert.match(w.reason, /100/, 'and the limit');
    assert.equal(w.limitBytes, 100, 'the limit is carried for a writer that sizes chunks from it');
  } finally { await new Promise((r) => srv.close(r)); }
});
