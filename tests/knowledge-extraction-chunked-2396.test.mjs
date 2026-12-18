/**
 * #2396 — a large run publishes in PARTS, and the report is written LAST.
 *
 * Before: a run's whole output was ONE guarded update (#1810). The update holds the executor's store lock for its whole run, and
 * its cost grows faster than its size (measured on the real shape: 400 assertions 0.65 s, 1,200 6.6 s), so a 3,173-assertion run
 * froze every write for about a minute and, above about 2,000, crashed the executor (#2397).
 *
 * Now (design A, the product owner's ruling on #2396, 12-18 03:30Z): a run that does not fit one update is written as `extraction.part` updates that
 * carry the source and EVERY claim and rejection, typed scrum:PendingAssertion / scrum:PendingRejectedProposal, then ONE
 * finalising `extraction.publish` that writes the report and retypes the run's pending nodes, guarded on their counts. No
 * reader keyed on `a Assertion` sees a run until it is whole (a 16-surface inventory found none that required the report).
 * A resume asks which of the run's claims the graph already holds and writes only the rest, so a part is never sent twice.
 * A run that fits one update is written exactly as before.
 *
 *   C1  a run larger than a part is written as parts, each at most the part size, PENDING; the report-bearing update is the LAST
 *       and carries no claim, and only after it do the claims read as Assertions
 *   C2  a run that fits one part is ONE extraction.publish, as before #2396
 *   C3  a tick that dies between parts leaves no report; a resume writes only what is missing, and the run ends whole: every
 *       assertion once, one report
 *   C4  the finalising publish is bound to the EXPECTED claims: with one missing it is refused and nothing lands; with one
 *       missing and an unexpected one in its place (the same count; review, 12-18 03:32Z) it is refused too; it carries no claim of
 *       its own; a plain publish's report counts exactly its claims; a complete run never counts zero
 *   C5  two publishers resuming the same run at once: one copy of every assertion and exactly one report
 *   C6  the byte backstop: a part whose compiled request body is over the budget is split, and every update sent fits it;
 *       one assertion over the budget on its own is refused, naming the size, and nothing is written
 *   C7  a part write that fails, with the part not in the graph afterwards, is refused naming the run, the part and how
 *       many of its assertions are present out of how many expected
 *   C8  the compiler's extraction.part refuses a report, a name or abstract on the source, an empty part and a part number
 *       out of range
 *   C9  (the PO's check 1, from the 16-surface inventory, post e6420a4f) every surface that shows, counts, links or recalls an
 *       extracted claim returns NONE of a pending run's claims, each run against a finalised CONTROL run that it does return:
 *       the reading page's claim count and claim list, recall's claim query (the input to its embedding index and its offers),
 *       the extractor's own ofRun query, linking's claim read, a hand attach (refused by the compiler), and the search
 *       sources (a pending run never names its source). The general surfaces (graph_query, graph_neighbors) DO see a pending
 *       claim, labelled PendingAssertion: partial data, explicitly labelled, not invisible (review e7ae6ffa)
 *   C10 the general surfaces through their REAL code: graph_query (queryGraphExecutor) answers a pending run's claims typed
 *       PendingAssertion and accepts a query naming that type; graph_neighbors (graphNeighborsFromExecutor) labels each
 *       "PendingAssertion: ..." where a finalised claim reads "Assertion: ..."
 *   C11 the write paths that attach a claim: a machine link proposal (link.propose) and a recall offer (recall.offer) are
 *       refused for a pending claim and applied for a finalised one (a hand attach is in C9)
 *   C12 the reading page's link queries join the claim's type themselves, shown with a link written RAW past the compiler;
 *       its run list shows a pending run as "unfinished", unnamed, with no claims (as it always listed a run that died)
 *
 * THE INVENTORY (review 47abc460: each surface that can show, count, link, recall or index an extracted claim, and the row
 * that holds it; from the 12-18 sweep, post e6420a4f). Every row runs against a finalised CONTROL it does return.
 *   reading page: run list (runsQuery) ........................ C12   claim count (claimCountsQuery) ............ C9
 *   reading page: claim list (claimsQuery) .................... C9    link counts (linkCountsQuery) .............. C12
 *   reading page: claim links (claimLinksQuery) ............... C12
 *   recall: claims embedded and matched (recallClaimsQuery) ... C9    recall offers written on posts (recall.offer) C11
 *   recall: offer cache rebuild (offersQuery) ................. reads only RecallOffers, which C11 shows cannot name a pending claim
 *   extractor finish post (ofRunQuery) ........................ C9    linking: a run's claims (linkRun) .......... C9
 *   linking: machine proposals (link.propose) ................. C11   hand attach (link.attach) .................. C9
 *   link list / link_list, roomHasRead on card GET and claim, link decide: read BearsOn links only, which C9, C11 show
 *       cannot be written to a pending claim (link_list does not check the claim's type itself: it relies on that)
 *   search sources (searchableSources: named SourceVersions) .. C9    graph_query, graph_neighbors (labelled) .... C10
 *   the writer's own resume (alreadyPublished, heldOf) ........ C3, C5
 *   consolidation --withdraw selects by run with no type check: #2409, filed separately
 *   C13 the recovery path end to end: a real extractor dies between parts; a hand resume through the real intake
 *       (resumeByHand), from the real checkpoint, with a model that fails if called, writes only the missing rows, lands
 *       every claim and one report once, marks the drop resumed, and a second hand resume is refused with nothing written
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createGraphClient, WRITE_PROTOCOL, WRITE_PROTOCOL_HEADER } from '../core/graph-client.mjs';
import { compile } from '../core/graph-compiler.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { ingestSource, createExtractor, PART_MAX_ASSERTIONS } from '../core/knowledge-extraction.mjs';
import { LOGBORN_TERMS as TM } from '../core/graph-compiler.mjs';
import { claimCountsQuery, claimsQuery, recallClaimsQuery, runIdOf, linkCountsQuery, claimLinksQuery, runsQuery, outcomeOf } from '../core/knowledge-reading.mjs';
import { ofRunQuery } from '../core/knowledge-extraction-report.mjs';
import { linkRun, attachIntention, linkIntention, spanKey } from '../core/knowledge-linking.mjs';
import { offerIntention } from '../core/knowledge-recall.mjs';
import { queryGraphExecutor } from '../core/graph-replica.mjs';
import { graphNeighborsFromExecutor } from '../core/graph-neighbors.mjs';
import { createIntake } from '../core/knowledge-extraction-intake.mjs';
import os from 'node:os';
import path from 'node:path';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY} (a skip is not a pass)`;
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RS = 'https://scrumboard.local/ns#';
const DSID = 'kx-chunked-2396';

const FIXTURE = [
  'What is a harness, really?',
  'A harness is the layer between a model and the world.',
  'By default, all a language model can do is generate text.',
  'Tools are how the harness lets the model act on something other than text.',
  'Think of the harness as the kitchen and the model as the cook.',
  'If you build one, keep the tool surface small.',
  'Most harnesses expose a loop: read, decide, act, observe.',
  'Nothing here is specific to one vendor.',
].join('\n');
const BLOCKS = FIXTURE.split('\n');
// unique bytes per source: a SourceVersion's IRI is derived from its content hash, so two runs over the same text share one node
const source = () => { const u = crypto.randomUUID(); return ingestSource({ text: `${FIXTURE}\nEdition ${u}.`, url: `https://example.test/articles/chunked-2396-${u}` }); };

/** n valid items, each a whole block as its span, every subject distinct */
const items = (n) => Array.from({ length: n }, (_, k) => {
  const block = 1 + (k % (BLOCKS.length - 1));
  return { block, type: 'definition', span: BLOCKS[block], subject: `thing-${k}`, predicate: 'scrum:relatedTo', object: `other-${k}`, gist: 'g' };
});
/** the model answers the first call with these items and every later call (the targeted pass, the closing summary) with none */
function fakeModel(list) {
  let n = 0;
  return { async send() { n += 1; return { status: 200, json: n === 1 ? { items: list, title: 'T', synopsis: 'S' } : { items: [] } }; } };
}
function fakeRuns() {
  const runs = [];
  return {
    runs,
    async ensureProcedureVersion() { return 'https://scrumboard.local/procedure-version/pv-2396'; },
    async createRun({ op, by, performedUsing, used }) { const r = { iri: `https://scrumboard.local/activity/run-${crypto.randomUUID()}`, op, by, performedUsing, used, generated: [] }; runs.push(r); return r.iri; },
    async generated({ run, iris }) { runs.find((x) => x.iri === run).generated.push(...iris); },
  };
}
const REGISTRY = new Set(['scrum:relatedTo']);

let exec, client, storeDir;
before(async () => {
  if (SKIP) return;
  storeDir = tmpStore('kx-2396-');
  exec = await startExecutor({ store: storeDir, datasetId: DSID, create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: DSID, timeoutMs: 30000 });
});
after(async () => {
  await killExecutor(exec);
  if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true });
});

const q = async (sparql) => { const r = await client.query(sparql); assert.ok(r.ok, `query failed: ${r.reason}`); return r.rows; };
const num = async (where) => Number((await q(`SELECT (COUNT(*) AS ?n) WHERE { ${where} }`))[0].n.value);
/** what the graph holds for one run: distinct assertions, reifies triples (a duplicate write would add a second), reports */
const pending = (run) => num(`?a <${RS}ofRun> <${run}> ; <${RDF}type> <${RS}PendingAssertion>`);
async function held(run) {
  return {
    assertions: await num(`{ SELECT DISTINCT ?a WHERE { ?a <${RS}ofRun> <${run}> ; <${RDF}type> <${RS}Assertion> } }`),
    reifies: await num(`?a <${RS}ofRun> <${run}> ; <${RDF}type> <${RS}Assertion> ; <${RDF}reifies> ?t`),
    reports: await num(`?r <${RDF}type> <${RS}ExtractionReport> ; <${RS}ofRun> <${run}>`),
    published: (await q(`SELECT ?n WHERE { <${run}/extraction> <${RS}publishedCount> ?n }`)).map((r) => Number(r.n.value)),
  };
}

/** a client that records every extraction write (kind, assertions, report or not, compiled bytes) and can die at the k-th */
function recording(base, { dieAt = null } = {}) {
  const writes = []; let n = 0;
  return {
    writes,
    client: { ...base, async update(intention, opts) {
      if (intention?.kind === 'extraction.part' || intention?.kind === 'extraction.publish') {
        n += 1;
        if (dieAt != null && n === dieAt) throw new Error(`injected: the tick died at extraction write ${n}`);
        writes.push({ kind: intention.kind, n: intention.assertions.length, report: Boolean(intention.report), bytes: Buffer.byteLength(compile(intention).sparql) });
      }
      return base.update(intention, opts);
    } },
  };
}
// one run record for the whole file, as the board's is: a resume in another process finds the run the first one created
const RUNS = fakeRuns();
const extractor = (graphClient, model, opts = {}) => {
  const runs = RUNS;
  return { runs, x: createExtractor({ graphClient, runs, model, registry: REGISTRY, actor: 'extractor', now: () => '2026-12-18T04:00:00.000Z', ...opts }) };
};

test('#2396 C1 — a run larger than one part is written as parts of at most the part size, and the report-bearing update is the LAST', { skip: SKIP }, async () => {
  assert.equal(PART_MAX_ASSERTIONS, 400, 'the part size the PO set (0614c971), from the 12-18 measurement');
  const rec = recording(client);
  const { x } = extractor(rec.client, fakeModel(items(8)), { partMaxAssertions: 3 });
  const r = await x.run({ source: source(), modelKey: 'fake', prompt: 'p' });
  assert.equal(r.published.length, 8, `all eight published (${JSON.stringify(r.published.length)})`);
  assert.deepEqual(rec.writes.map((w) => [w.kind, w.n, w.report]), [['extraction.part', 3, false], ['extraction.part', 3, false], ['extraction.part', 2, false], ['extraction.publish', 0, true]],
    'three parts of at most 3, then the report alone');
  assert.deepEqual(await held(r.runId), { assertions: 8, reifies: 8, reports: 1, published: [8] }, 'the report counts the whole run, not its last part');
});

test('#2396 C2 — a run that fits one part is ONE extraction.publish, as before', { skip: SKIP }, async () => {
  const rec = recording(client);
  const { x } = extractor(rec.client, fakeModel(items(3)), { partMaxAssertions: 3 });
  const r = await x.run({ source: source(), modelKey: 'fake', prompt: 'p' });
  assert.deepEqual(rec.writes.map((w) => [w.kind, w.n, w.report]), [['extraction.publish', 3, true]]);
  assert.deepEqual(await held(r.runId), { assertions: 3, reifies: 3, reports: 1, published: [3] });
});

test('#2396 C3 — a tick that dies between parts leaves no report; the resume writes only what is missing and the run ends whole', { skip: SKIP }, async () => {
  const jobId = `job-2396-c3-${crypto.randomUUID()}`;
  const dying = recording(client, { dieAt: 2 });
  const { x } = extractor(dying.client, fakeModel(items(8)), { partMaxAssertions: 3 });
  await assert.rejects(() => x.run({ source: source(), modelKey: 'fake', prompt: 'p', jobId }), /injected: the tick died at extraction write 2/);
  const snap = await x.state({ jobId });
  const runId = snap.runId;
  // the shape the hand resume (#2396 item 6) reads: the real checkpoint stops before publish and carries the source url
  assert.deepEqual([...snap.next], ['publish'], 'the checkpoint stops before publish');
  assert.match(String(snap.values?.source?.url), /^https:\/\/example\.test\/articles\/chunked-2396-/, 'and carries the source url');
  assert.deepEqual(await held(runId), { assertions: 0, reifies: 0, reports: 0, published: [] }, 'part 1 landed PENDING: not one claim reads as an Assertion');
  assert.equal(await pending(runId), 3, 'the 3 of part 1 are held, pending');

  const again = recording(client);
  const { x: y } = extractor(again.client, fakeModel([]), { partMaxAssertions: 3 });
  const r = await y.resume({ jobId });
  assert.equal(r.published.length, 8, 'the result lists every assertion of the run');
  assert.deepEqual(again.writes.map((w) => [w.kind, w.n]), [['extraction.part', 3], ['extraction.part', 2], ['extraction.publish', 0]], 'the 3 already held are not sent again');
  assert.equal(await pending(runId), 0, 'nothing is left pending');
  assert.deepEqual(await held(runId), { assertions: 8, reifies: 8, reports: 1, published: [8] }, 'every assertion once, one report');
});

/** a valid extraction.part, built from the service's own publish intention */
async function partFrom(x, { n = 3, part = 1, parts = 2 } = {}) {
  const src = source();
  const run = `https://scrumboard.local/activity/run-${crypto.randomUUID()}`;
  const its = items(n).map((it) => ({ ...it, iri: `https://scrumboard.local/assertion/${crypto.randomUUID()}` }));
  const pub = await x.intentionFor({ source: src, run, items: its, rejected: [], report: { outcome: 'complete', proposals: n, spanInventions: 0, providerFailures: 0 }, title: 'T', synopsis: 'S' });
  const { name: _n, abstract: _a, ...bare } = pub.source;
  return { pub, part: { kind: 'extraction.part', opId: `urn:ex:op/part-${crypto.randomUUID()}`, actor: pub.actor, run, source: bare, assertions: pub.assertions, part, parts, at: pub.report.at } };
}

test('#2396 C4 — the finalising publish is bound to the EXPECTED claims: a missing one, a substituted one (same count) and an extra one each refuse it, and nothing lands', { skip: SKIP }, async () => {
  const { x } = extractor(client, fakeModel([]));
  const finOf = (pub, expect) => ({ ...pub, opId: `urn:ex:op/f-${crypto.randomUUID()}`, assertions: [], rejected: [], promote: { assertions: expect, rejected: [] }, report: { ...pub.report, published: expect.length } });
  const partWith = (part, assertions) => ({ ...part, opId: `urn:ex:op/p-${crypto.randomUUID()}`, assertions });
  const untouched = { assertions: 0, reifies: 0, reports: 0, published: [] };

  // run 1 — SUBSTITUTION (review 03:32Z): the run holds a, b and a stranger d; the finaliser expects a, b, c. 3 = 3.
  const one = await partFrom(x, { n: 3 });
  const ids1 = one.pub.assertions.map((a) => a.iri);
  const d = { ...one.part.assertions[2], iri: `https://scrumboard.local/assertion/${crypto.randomUUID()}` };
  assert.equal((await client.update(partWith(one.part, [one.part.assertions[0], one.part.assertions[1], d]))).outcome, 'APPLIED');
  assert.equal(await pending(one.part.run), 3, 'three pending, one of them not expected');
  const swapped = await client.update(finOf(one.pub, ids1));
  assert.equal(swapped.outcome, 'PRECONDITION_FAILED', `a substituted claim refuses the finaliser (${JSON.stringify(swapped)})`);
  assert.deepEqual(await held(one.part.run), untouched, 'nothing landed');
  // EXTRA: c lands too, so the three expected are all pending, beside the stranger
  assert.equal((await client.update(partWith(one.part, [one.part.assertions[2]]))).outcome, 'APPLIED');
  const extra = await client.update(finOf(one.pub, ids1));
  assert.equal(extra.outcome, 'PRECONDITION_FAILED', 'an unexpected extra pending claim refuses it: the set must be exact');
  assert.deepEqual(await held(one.part.run), untouched, 'nothing landed');

  // run 2 — MISSING, then whole: a and b pending, c not yet
  const two = await partFrom(x, { n: 3 });
  const ids2 = two.pub.assertions.map((a) => a.iri);
  assert.equal((await client.update(partWith(two.part, two.part.assertions.slice(0, 2)))).outcome, 'APPLIED');
  const short = await client.update(finOf(two.pub, ids2));
  assert.equal(short.outcome, 'PRECONDITION_FAILED', `a missing claim refuses it (${JSON.stringify(short)})`);
  assert.deepEqual(await held(two.part.run), untouched, 'no report and no retype');
  assert.equal(await pending(two.part.run), 2, 'still pending');
  assert.equal((await client.update(partWith(two.part, two.part.assertions.slice(2)))).outcome, 'APPLIED');
  const ok = await client.update(finOf(two.pub, ids2));
  assert.equal(ok.outcome, 'APPLIED', JSON.stringify(ok));
  assert.deepEqual(await held(two.part.run), { assertions: 3, reifies: 3, reports: 1, published: [3] }, 'the report and the retype landed together');
  assert.equal(await pending(two.part.run), 0);

  // the shape: a finaliser carries no claim, its report counts what it promotes, a plain publish counts its own claims
  assert.throws(() => compile({ ...finOf(two.pub, ids2), assertions: two.pub.assertions }), /carries no assertions/);
  assert.throws(() => compile({ ...finOf(two.pub, ids2), report: { ...two.pub.report, published: 2 } }), /must equal/);
  assert.throws(() => compile(finOf(two.pub, [ids2[0], ids2[0]])), /once/, 'an expected id named twice');
  assert.throws(() => compile({ ...two.pub, report: { ...two.pub.report, published: 2 } }), /must count this update/);
  assert.throws(() => compile({ ...two.pub, assertions: [], report: { ...two.pub.report, published: 0 } }), /never complete/);
});

test('#2396 C5 — two publishers resuming the same run at once: one copy of every assertion and exactly one report', { skip: SKIP }, async () => {
  const jobId = `job-2396-c5-${crypto.randomUUID()}`;
  const dying = recording(client, { dieAt: 1 });
  const { x } = extractor(dying.client, fakeModel(items(8)), { partMaxAssertions: 3 });
  await assert.rejects(() => x.run({ source: source(), modelKey: 'fake', prompt: 'p', jobId }), /injected/);
  const runId = (await x.state({ jobId })).runId;
  assert.equal((await held(runId)).assertions, 0, 'nothing landed before the two resumes');
  const a = extractor(client, fakeModel([]), { partMaxAssertions: 3 });
  const b = extractor(client, fakeModel([]), { partMaxAssertions: 3 });
  const [ra, rb] = await Promise.allSettled([a.x.resume({ jobId }), b.x.resume({ jobId })]);
  assert.equal(ra.status, 'fulfilled', `the first ends clean (${ra.reason?.message ?? ''})`);
  assert.equal(rb.status, 'fulfilled', `the second ends clean (${rb.reason?.message ?? ''})`);
  assert.deepEqual(await held(runId), { assertions: 8, reifies: 8, reports: 1, published: [8] });
});

// #2412 (CI run 50304511409): C5 failed once with "the listing of run … returned 3 rows but it holds 0". heldOf counted, then
// listed, in two reads; a concurrent publisher's part landed between them. C5b puts that interleaving on purpose: publisher
// b counts, then a finishes the whole run, then b lists. b must carry on from what it read, not refuse a listing that grew.
test('#2396 C5b — a publisher whose count and listing straddle another publisher\'s writes carries on, and the run is published once', { skip: SKIP }, async () => {
  const jobId = `job-2396-c5b-${crypto.randomUUID()}`;
  const dying = recording(client, { dieAt: 1 });
  const { x } = extractor(dying.client, fakeModel(items(8)), { partMaxAssertions: 3 });
  await assert.rejects(() => x.run({ source: source(), modelKey: 'fake', prompt: 'p', jobId }), /injected/);
  const runId = (await x.state({ jobId })).runId;
  let release; const aDone = new Promise((r) => { release = r; });
  let paused = false;
  const straddling = { ...client, async query(sparql, opts) {
    const r = await client.query(sparql, opts);
    if (!paused && /COUNT\(DISTINCT \?x\)/.test(sparql) && sparql.includes(runId)) { paused = true; await aDone; }   // b has counted; a runs now
    return r;
  } };
  const a = extractor(client, fakeModel([]), { partMaxAssertions: 3 });
  const b = extractor(straddling, fakeModel([]), { partMaxAssertions: 3 });
  const pb = b.x.resume({ jobId });
  while (!paused) await new Promise((r) => setTimeout(r, 10));
  const ra = await a.x.resume({ jobId }).then(() => ({ ok: true }), (e) => ({ ok: false, e }));
  release();
  const rb = await pb.then(() => ({ ok: true }), (e) => ({ ok: false, e }));
  assert.equal(ra.ok, true, `a ends clean (${ra.e?.message ?? ''})`);
  assert.equal(rb.ok, true, `b ends clean (${rb.e?.message ?? ''})`);
  assert.deepEqual(await held(runId), { assertions: 8, reifies: 8, reports: 1, published: [8] });
});

// #2412 — and the guard C5b loosens still holds: a listing SHORTER than every count was cut short by the store, and is
// refused rather than read as "these are missing" (re-sending them would be refused as not fresh, and burn the try).
test('#2396 C5c — a listing the store cuts short is refused: the resume fails naming it, and nothing is re-sent', { skip: SKIP }, async () => {
  const jobId = `job-2396-c5c-${crypto.randomUUID()}`;
  const first = recording(client, { dieAt: 2 });   // part 1 lands, then the tick dies
  const { x } = extractor(first.client, fakeModel(items(8)), { partMaxAssertions: 3 });
  await assert.rejects(() => x.run({ source: source(), modelKey: 'fake', prompt: 'p', jobId }), /injected/);
  const runId = (await x.state({ jobId })).runId;
  assert.equal((await held(runId)).assertions, 0, 'part 1 is pending, nothing final');
  const short = { ...client, async query(sparql, opts) {
    const r = await client.query(sparql, opts);
    return /SELECT DISTINCT \?x WHERE/.test(sparql) && sparql.includes(runId) && r.ok ? { ...r, rows: r.rows.slice(1) } : r;   // one row dropped
  } };
  const rec = recording(short);
  const y = extractor(rec.client, fakeModel([]), { partMaxAssertions: 3 });
  await assert.rejects(() => y.x.resume({ jobId }), /returned 2 rows but it holds 3: refusing to guess/);
  assert.deepEqual(rec.writes, [], 'nothing was sent');
});

test('#2396 C6 — the byte backstop splits a part whose compiled body is over the budget; one assertion over it alone is refused and nothing is written', { skip: SKIP }, async () => {
  const { x: probe } = extractor(client, fakeModel([]));
  const { pub } = await partFrom(probe, { n: 2 });
  const budget = Buffer.byteLength(compile(pub).sparql) + 512;   // about two assertions and the report per update
  const rec = recording(client);
  const { x } = extractor(rec.client, fakeModel(items(8)), { partBudgetBytes: budget });
  const r = await x.run({ source: source(), modelKey: 'fake', prompt: 'p' });
  assert.ok(rec.writes.length >= 4, `split by bytes although 8 is under the part size (${rec.writes.map((w) => w.n)})`);
  assert.ok(rec.writes.every((w) => w.bytes <= budget), `every update fits the budget of ${budget} (${rec.writes.map((w) => w.bytes)})`);
  assert.deepEqual(await held(r.runId), { assertions: 8, reifies: 8, reports: 1, published: [8] });

  const jobId = `job-2396-c6-${crypto.randomUUID()}`;
  const tiny = recording(client);
  const { x: y } = extractor(tiny.client, fakeModel(items(2)), { partBudgetBytes: 500 });
  await assert.rejects(() => y.run({ source: source(), modelKey: 'fake', prompt: 'p', jobId }), /one assertion.*\d+ bytes.*budget of 500/);
  assert.equal(tiny.writes.length, 0, 'refused before anything was sent');
  assert.equal((await held((await y.state({ jobId })).runId)).assertions, 0);
});

test('#2396 C7 — a part write that fails with the part not in the graph afterwards is refused naming the run, the part and present/expected', { skip: SKIP }, async () => {
  const refusing = { ...client, async update(intention, opts) {
    if (intention?.kind === 'extraction.part') return { outcome: 'PRECONDITION_FAILED', receipt: null };
    return client.update(intention, opts);
  } };
  const jobId = `job-2396-c7-${crypto.randomUUID()}`;
  const { x } = extractor(refusing, fakeModel(items(8)), { partMaxAssertions: 3 });
  let msg = '';
  await assert.rejects(() => x.run({ source: source(), modelKey: 'fake', prompt: 'p', jobId }), (e) => { msg = e.message; return true; });
  const runId = (await x.state({ jobId })).runId;
  assert.match(msg, /part 1 of 4/, msg);
  assert.match(msg, /0 of 3 of its assertions/, msg);
  assert.ok(msg.includes(runId), `names the run (${msg})`);
  assert.match(msg, /PRECONDITION_FAILED/, msg);
});

test('#2396 C8 — the compiler\'s extraction.part: valid parts compile with no report; a report, a named source, an empty part and a part number out of range are refused', { skip: SKIP }, async () => {
  const { x } = extractor(client, fakeModel([]));
  const { part } = await partFrom(x, { n: 3 });
  const ok = compile(part);
  assert.ok(!ok.sparql.includes('ExtractionReport'), 'a part writes no report');
  assert.ok(ok.sparql.includes('Assertion'), 'a part writes its assertions');
  assert.throws(() => compile({ ...part, report: { iri: `${part.run}/extraction` } }), /report/);
  assert.throws(() => compile({ ...part, source: { ...part.source, name: 'T' } }), /names the source|name/);
  assert.throws(() => compile({ ...part, assertions: [] }), /at least one assertion/);
  assert.throws(() => compile({ ...part, part: 2, parts: 2 }), /part/);
  assert.throws(() => compile({ ...part, part: 0 }), /part/);
  assert.throws(() => compile({ ...part, parts: 1, part: 1 }), /parts/);
  // and it lands: the executor applies a part and holds its assertions, with no report
  const w = await client.update(part);
  assert.equal(w.outcome, 'APPLIED', JSON.stringify(w));
  assert.deepEqual(await held(part.run), { assertions: 0, reifies: 0, reports: 0, published: [] }, 'its claims are not Assertions');
  assert.equal(await pending(part.run), 3, 'they are held pending');
});

test('#2396 C9 — no surface that shows, counts, links or recalls a claim returns any of a pending run\'s claims; each returns a finalised control run\'s; general surfaces see them labelled pending', { skip: SKIP }, async () => {
  const { x } = extractor(client, fakeModel([]));
  const P = await partFrom(x, { n: 3 });   // the pending run: its part, never finalised
  const F = await partFrom(x, { n: 3 });   // the control: the same shape, finalised
  for (const w of [P.part, F.part]) assert.equal((await client.update(w)).outcome, 'APPLIED');
  const fin = { ...F.pub, opId: `urn:ex:op/f-${crypto.randomUUID()}`, assertions: [], rejected: [], promote: { assertions: F.pub.assertions.map((a) => a.iri), rejected: [] } };
  assert.equal((await client.update(fin)).outcome, 'APPLIED');
  // the run activity the board writes (op "extract", prov:used the source), which the reading and recall queries join on
  const card = `https://scrumboard.local/entity/card-2396-${crypto.randomUUID()}`;
  const raw = `INSERT DATA { ${[P, F].map((R) => `<${R.part.run}> <${RS}op> "extract" ; <http://www.w3.org/ns/prov#used> <${R.part.source.iri}> .`).join(' ')} <${card}> <${RDF}type> <${TM.Card}> . }`;
  const ins = await fetch(`${exec.baseUrl}/update`, { method: 'POST', body: raw, headers: { 'x-op-id': `urn:ex:op/raw-${crypto.randomUUID()}`, 'content-type': 'application/sparql-update', [WRITE_PROTOCOL_HEADER]: WRITE_PROTOCOL } });
  assert.equal(ins.status, 200, await ins.text());

  const surfaces = {
    'reading page: claim count': async (run) => Number((await q(claimCountsQuery([runIdOf(run)])))[0]?.n?.value ?? 0),
    'reading page: claim list': async (run) => (await q(claimsQuery(runIdOf(run)))).length,
    'recall: claims to embed and offer': async (run) => (await q(recallClaimsQuery())).filter((r) => r.r.value === run).length,
    'extractor finish post: ofRun query': async (run) => (await q(ofRunQuery(run))).length,
    'linking: the run\'s claims': async (run) => (await linkRun({ graphClient: client, search: async () => ({ ok: true, hits: [] }), run, minScore: 0.5, perAssertion: 1, model: 'm', actor: 'https://scrumboard.local/person/linker', dryRun: true })).assertions,
    'hand attach (compiler refuses a non-Assertion)': async (run, R) => ((await client.update(attachIntention({ assertion: R.pub.assertions[0].iri, card: card.slice('https://scrumboard.local/entity/'.length), span: R.pub.assertions[0].span, reason: 'r', actor: 'https://scrumboard.local/person/ada' }))).outcome === 'APPLIED' ? 1 : 0),
    'search sources: a named SourceVersion': async (run, R) => Number(await num(`<${R.part.source.iri}> <https://schema.org/name> ?n`)),
  };
  for (const [name, read] of Object.entries(surfaces)) {
    const control = await read(F.part.run, F);
    assert.ok(control > 0, `${name}: the CONTROL run is returned (${control}), so a zero below is a measurement`);
    assert.equal(await read(P.part.run, P), 0, `${name}: the pending run's claims are not returned`);
  }
  // general surfaces: the pending claims are there, and labelled
  assert.equal(await pending(P.part.run), 3, 'graph_query / graph_neighbors see them, typed PendingAssertion');
  assert.equal(await num(`?a <${RS}ofRun> <${P.part.run}> ; <${RDF}type> <${RS}Assertion>`), 0, 'and never typed Assertion');
});

/** a pending run P and a finalised control F of the same shape, with the run activity and a live post the board would hold */
async function pendingAndControl(x) {
  const P = await partFrom(x, { n: 3 });
  const F = await partFrom(x, { n: 3 });
  for (const w of [P.part, F.part]) assert.equal((await client.update(w)).outcome, 'APPLIED');
  const fin = { ...F.pub, opId: `urn:ex:op/f-${crypto.randomUUID()}`, assertions: [], rejected: [], promote: { assertions: F.pub.assertions.map((a) => a.iri), rejected: [] } };
  assert.equal((await client.update(fin)).outcome, 'APPLIED');
  const card = `https://scrumboard.local/entity/card-2396-${crypto.randomUUID()}`;
  const post = `https://scrumboard.local/entity/post-2396-${crypto.randomUUID()}`;
  const raw = `INSERT DATA { ${[P, F].map((R) => `<${R.part.run}> <${RS}op> "extract" ; <http://www.w3.org/ns/prov#used> <${R.part.source.iri}> .`).join(' ')} `
    + `<${card}> <${RDF}type> <${TM.Card}> . <${post}> <${RDF}type> <${TM.Comment}> . }`;
  const ins = await fetch(`${exec.baseUrl}/update`, { method: 'POST', body: raw, headers: { 'x-op-id': `urn:ex:op/raw-${crypto.randomUUID()}`, 'content-type': 'application/sparql-update', [WRITE_PROTOCOL_HEADER]: WRITE_PROTOCOL } });
  assert.equal(ins.status, 200, await ins.text());
  return { P, F, card, post };
}

test('#2396 C10 — the general surfaces, through their real code: graph_query (queryGraphExecutor) and graph_neighbors (graphNeighborsFromExecutor) SHOW a pending claim, labelled PendingAssertion, never as an Assertion', { skip: SKIP }, async () => {
  const { x } = extractor(client, fakeModel([]));
  const { P, F } = await pendingAndControl(x);
  const typesOf = async (run) => (await queryGraphExecutor(exec.baseUrl, `SELECT ?a ?t WHERE { ?a <${RS}ofRun> <${run}> ; <${RDF}type> ?t }`, { limit: 100 }));
  const p = await typesOf(P.part.run); const f = await typesOf(F.part.run);
  assert.equal(f.rows.filter((r) => r.t === 'scrum:Assertion').length, 3, 'CONTROL: graph_query shows the finalised run\'s claims as Assertions');
  assert.deepEqual(p.rows.map((r) => r.t), ['scrum:PendingAssertion', 'scrum:PendingAssertion', 'scrum:PendingAssertion'], 'graph_query shows the pending run\'s 3 claims, each labelled PendingAssertion and nothing else');
  // a query NAMING the pending type is accepted by graph_query's vocabulary gate (the orphan-run count on #2396 names it)
  const named = await queryGraphExecutor(exec.baseUrl, `SELECT (COUNT(?a) AS ?n) WHERE { ?a <${RDF}type> <${RS}PendingAssertion> ; <${RS}ofRun> <${P.part.run}> }`, { limit: 10 });
  assert.equal(Number(named.rows[0].n), 3, `a query naming scrum:PendingAssertion is answered (${JSON.stringify(named.rows)})`);
  // graph_neighbors reaches a claim through the node it CAN resolve: the extractor, whose incoming scrum:assertedBy edges they are
  const n = await graphNeighborsFromExecutor(exec.baseUrl, { node: 'person:extractor', direction: 'in', limit: 100 });
  const members = new Map(n.edges.filter((e) => e.predicate === 'scrum:assertedBy').flatMap((e) => e.members).map((m) => [m.id, m.label]));
  for (const a of P.pub.assertions) assert.match(String(members.get(a.iri)), /^PendingAssertion:/, `graph_neighbors shows pending claim ${a.iri} labelled PendingAssertion (${members.get(a.iri)})`);
  for (const a of F.pub.assertions) assert.match(String(members.get(a.iri)), /^Assertion:/, `CONTROL: a finalised claim is labelled Assertion (${members.get(a.iri)})`);
});

test('#2396 C11 — the write paths that attach a claim to something: a machine link proposal and a recall offer are each REFUSED for a pending claim and applied for a finalised one', { skip: SKIP }, async () => {
  const { x } = extractor(client, fakeModel([]));
  const { P, F, card, post } = await pendingAndControl(x);
  const cardId = card.slice('https://scrumboard.local/entity/'.length);
  const propose = (R) => linkIntention({ proposals: [{ assertion: R.pub.assertions[0].iri, card: cardId, score: 0.9, query: 'q', spanKey: spanKey(`${R.pub.assertions[0].span} ${R.part.run}`, cardId) }],
    minScore: 0.5, model: 'm', at: '2026-12-18T05:00:00.000Z', actor: 'https://scrumboard.local/person/linker' });
  const offer = (R) => offerIntention({ post, offers: [{ source: R.part.source.iri, assertion: R.pub.assertions[0].iri, score: 0.9, bar: 0.5 }], actor: 'https://scrumboard.local/person/recall', at: '2026-12-18T05:00:00.000Z' });
  for (const [name, make] of Object.entries({ 'link.propose (linking)': propose, 'recall.offer (recall on a post)': offer })) {
    const control = await client.update(make(F));
    assert.equal(control.outcome, 'APPLIED', `${name}: the CONTROL claim is accepted (${JSON.stringify(control)}), so the refusal below is about the type`);
    const refused = await client.update(make(P));
    assert.equal(refused.outcome, 'PRECONDITION_FAILED', `${name}: a pending claim is refused (${JSON.stringify(refused)})`);
  }
});

test('#2396 C12 — the reading page\'s link queries join the claim\'s type themselves (a link to a pending claim, written RAW past the compiler, is not shown), and its run list shows a pending run as unfinished, unnamed, with no claims', { skip: SKIP }, async () => {
  const { x } = extractor(client, fakeModel([]));
  const { P, F, card } = await pendingAndControl(x);
  // a BearsOn link to one claim of each run, written raw: the compiler refuses one to a pending claim (C9, C11), so this is
  // the case that cannot happen, made to happen, to show the readers' own join holds without it
  const link = (R) => `<https://scrumboard.local/link/raw-${crypto.randomUUID()}> <${RDF}type> <${TM.BearsOn}> ; <${TM.fromAssertion}> <${R.pub.assertions[0].iri}> ; <${TM.bearsOnCard}> <${card}> ; <${TM.status}> "proposed" .`;
  const ins = await fetch(`${exec.baseUrl}/update`, { method: 'POST', body: `INSERT DATA { ${link(P)} ${link(F)} }`, headers: { 'x-op-id': `urn:ex:op/raw-${crypto.randomUUID()}`, 'content-type': 'application/sparql-update', [WRITE_PROTOCOL_HEADER]: WRITE_PROTOCOL } });
  assert.equal(ins.status, 200, await ins.text());
  for (const [name, read] of Object.entries({
    'reading page: link counts': async (run) => (await q(linkCountsQuery([runIdOf(run)]))).reduce((n, r) => n + Number(r.n.value), 0),
    'reading page: claim links': async (run) => (await q(claimLinksQuery(runIdOf(run)))).length,
  })) {
    assert.ok(await read(F.part.run) > 0, `${name}: the CONTROL run's link is shown`);
    assert.equal(await read(P.part.run), 0, `${name}: the pending run's link is not`);
  }
  // the run list: a run with no report has always been listed, as "unfinished" (a run that died, #1894); a pending run is
  // one, and it carries no source name (a part never names its source) and, from the queries above, no claims
  const [row] = await q(runsQuery(runIdOf(P.part.run)));
  assert.equal(outcomeOf(row), 'unfinished', JSON.stringify(row));
  assert.equal(row.name, undefined, 'no source name');
  const [ctl] = await q(runsQuery(runIdOf(F.part.run)));
  assert.equal(ctl.out?.value, 'complete', 'CONTROL: the finalised run reads complete');
});

test('#2396 C13 — the recovery path end to end: a real extractor dies between parts, and a hand resume through the real intake, from the real checkpoint, with a model that fails if called, lands every claim and one report, once', { skip: SKIP }, async () => {
  const jobId = `job-2396-c13-${crypto.randomUUID()}`;
  const src = source();
  const dying = recording(client, { dieAt: 2 });
  const { x } = extractor(dying.client, fakeModel(items(8)), { partMaxAssertions: 3 });
  await assert.rejects(() => x.run({ source: src, modelKey: 'fake', prompt: 'p', jobId }), /injected: the tick died at extraction write 2/);
  const runId = (await x.state({ jobId })).runId;
  assert.equal(await pending(runId), 3, 'part 1 landed pending before the death');

  // a fresh process: its own extractor over the same graph, and a model that refuses to be asked
  let asked = 0;
  const refuses = { async send() { asked += 1; throw new Error('a hand resume asked the model'); } };
  const again = recording(client);
  const { x: y } = extractor(again.client, refuses, { partMaxAssertions: 3 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-c13-2396-'));
  const stateFile = path.join(dir, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ cursor: 'ps1.c', mode: 'seq', pending: [], dropped: [{ jobId, url: src.url, postId: 'p1', reason: 'resume gave up after 3 failed resumes: 503', at: '2026-12-18T03:00:00.000Z' }] }));
  const told = [];
  const intake = createIntake({ boardUrl: 'http://board.invalid', stateFile, sourcesDir: path.join(dir, 'sources'), fetchSource: async () => { throw new Error('a hand resume fetches nothing'); },
    extractor: y, modelKey: 'fake', prompt: 'p', sharers: new Set(['gizmo']), fetchImpl: async () => { throw new Error('a hand resume reads no posts'); },
    log: () => {}, report: async (e) => { told.push(e); return { ok: true }; }, now: () => '2026-12-18T06:00:00.000Z' });
  try {
    const r = await intake.resumeByHand(jobId);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual([r.runId, r.published, r.url], [runId, 8, src.url]);
    assert.equal(asked, 0, 'the model was never asked');
    assert.deepEqual(again.writes.map((w) => [w.kind, w.n]), [['extraction.part', 3], ['extraction.part', 2], ['extraction.publish', 0]], 'only the 5 missing were sent, then the finaliser');
    assert.equal(await pending(runId), 0, 'nothing is left pending');
    assert.deepEqual(await held(runId), { assertions: 8, reifies: 8, reports: 1, published: [8] }, 'every assertion once, one report');
    assert.deepEqual(told.map((e) => e.kind), ['start', 'finish']);
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.deepEqual([st.dropped.length, st.dropped[0].resumedAt, st.dropped[0].runId], [1, '2026-12-18T06:00:00.000Z', runId], 'the drop stays on record, marked resumed');

    // and a second hand resume is refused: the job is finished, nothing more is written
    const before = again.writes.length;
    const r2 = await intake.resumeByHand(jobId);
    assert.equal(r2.ok, false); assert.match(r2.reason, /already finished/);
    assert.equal(again.writes.length, before, 'nothing written by the refused resume');
    assert.deepEqual(await held(runId), { assertions: 8, reifies: 8, reports: 1, published: [8] });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
