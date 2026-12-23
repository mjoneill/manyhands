/**
 * #2589 slice 2 follow-up — read-only graph overlap check (the dry-run ruling).
 *
 * The existing #2589 S2 file above is left untouched. This file adds fresh synthetic coverage for:
 *   P1  overlap query builders safely encode/validate IRIs and enforce bounded chunks; no write clause
 *   P2  fake graph: shared slugs list every OTHER source identity and its real title; the incoming
 *       source is excluded; missing title vs missing source are distinguished; update() is never called
 *   P3  unavailable/truncated/title-failure reports explicitly say unavailable/incomplete, never none
 *   R1  real executor: seeded doc A title/source listed for doc B's shared slug; preview writes nothing
 *   R2  real executor: absent concept -> complete [] (not null) and no writes
 *   R3  real executor: missing-title source and missing-source assertion are distinct and no writes
 *   R4  real executor: bounded incomplete listing, unavailable graph, and failed title read are clear
 *       and write nothing
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  prepareConsolidation, queryGraphOverlaps, overlapConceptQuery, overlapTitlesQuery,
  unavailableOverlapReport, OVERLAP_BOUNDS, sourceIriForText,
} from '../core/consolidation-reading.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'consolidation-reading.mjs');
const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY} (a skip is not a pass)`;
const E = 'https://scrumboard.local/';
const ACTOR = `${E}person/ada`;
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RS = 'https://scrumboard.local/ns#';
const SKOS = 'http://www.w3.org/2004/02/skos/core#';
const AT = '2026-12-23T12:00:00.000Z';
const C = (slug) => `${E}concept/${slug}`;
const uuid = () => crypto.randomUUID();
const runIri = () => `${E}run/${uuid()}`;

const temps = [];
function fixture({ source, reading }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr2589ov-'));
  temps.push(dir);
  const sourcePath = path.join(dir, 'source.txt');
  const readingPath = path.join(dir, 'reading.json');
  fs.writeFileSync(sourcePath, source);
  fs.writeFileSync(readingPath, JSON.stringify(reading));
  return { dir, sourcePath, readingPath };
}
after(() => { for (const d of temps) fs.rmSync(d, { recursive: true, force: true }); });

function runCli(args, env = {}) {
  const e = { ...process.env };
  delete e.SCRUM_GRAPH_EXECUTOR_URL;
  delete e.SCRUM_GRAPH_DATASET_ID;
  Object.assign(e, env);
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8', env: e, timeout: 60_000 });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* validated by the row using it */ }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json };
}
const prepFor = ({ source, reading }) => prepareConsolidation({ reading, source, run: runIri(), actor: ACTOR, at: AT });

// ── PURE ────────────────────────────────────────────────────────────────────

test('#2589 S2 overlap P1 query builders safely encode IRIs, bound chunks and never emit writes', () => {
  assert.equal(OVERLAP_BOUNDS.maxConcepts, 400, 'overlap check accepts up to 400 incoming concepts');
  const q = overlapConceptQuery([C('harness'), C('router')]);
  assert.match(q, /VALUES \?concept/);
  assert.ok(q.includes(`<${C('harness')}>`));
  assert.ok(q.includes(`<${C('router')}>`));
  assert.ok(q.includes(`<${RDF}reifies>`));
  assert.ok(q.includes(`<${RS}expressedIn>`));
  assert.ok(q.includes(`<${RS}wasDerivedFrom>`) === false, 'uses prov:wasDerivedFrom, not a scrum term');
  assert.ok(q.includes('LIMIT'));
  assert.equal(/\b(INSERT|DELETE|LOAD|CLEAR|CREATE|DROP)\b/i.test(q), false, 'overlap query is read-only SELECT');
  const t = overlapTitlesQuery([`${E}source/a`]);
  assert.ok(t.includes(`<https://schema.org/name>`));
  assert.ok(t.includes('LIMIT'));
  assert.equal(/\b(INSERT|DELETE|LOAD|CLEAR|CREATE|DROP)\b/i.test(t), false);

  assert.throws(() => overlapConceptQuery([`${C('harness')}> } UNION { ?s ?p ?o`]), /safe absolute IRI/);
  assert.throws(() => overlapConceptQuery([`${C('harness')}\n<${C('other')}>`]), /safe absolute IRI/);
  assert.throws(() => overlapConceptQuery(Array.from({ length: OVERLAP_BOUNDS.conceptsPerQuery + 1 }, (_, i) => C(`c${i}`))), /at most/);
  assert.throws(() => overlapTitlesQuery([]), /at least one/);
  assert.throws(() => overlapTitlesQuery([`${E}source/a> } INSERT DATA { <x> <y> <z> } #`]), /safe absolute IRI/);
  assert.throws(() => overlapTitlesQuery(Array.from({ length: OVERLAP_BOUNDS.titleSourcesPerQuery + 1 }, (_, i) => `${E}source/s${i}`)), /at most/);
  const unavailable = unavailableOverlapReport('no graph');
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.complete, false);
  assert.equal(unavailable.overlaps, null);
  assert.match(unavailable.notice, /UNAVAILABLE/);
});

test('#2589 S2 overlap P2 complete graph lookup lists other sources/titles, excludes current source, distinguishes missing title/source, never writes', async () => {
  const sourceB = 'Document B says a harness routes requests.';
  const readingB = { concepts: [{ name: 'harness', says: [sourceB], also: ['doc B setup'] }] };
  const prepared = prepFor({ source: sourceB, reading: readingB });
  const srcB = sourceIriForText(sourceB);
  const srcA = `${E}source/${'a'.repeat(64)}`;
  const srcNoTitle = `${E}source/${'b'.repeat(64)}`;
  const calls = [];
  const fake = {
    async query(sparql) {
      calls.push(sparql);
      if (sparql.includes('VALUES ?concept')) {
        return { ok: true, rows: [
          { assertion: { type: 'uri', value: `${E}assertion/a1` }, concept: { type: 'uri', value: C('harness') }, passage: { type: 'uri', value: `${srcA}/block/0` } },
          { assertion: { type: 'uri', value: `${E}assertion/a2` }, concept: { type: 'uri', value: C('harness') }, directSource: { type: 'uri', value: srcA } },
          { assertion: { type: 'uri', value: `${E}assertion/b1` }, concept: { type: 'uri', value: C('harness') }, passage: { type: 'uri', value: `${srcB}/block/0` } },
          { assertion: { type: 'uri', value: `${E}assertion/c1` }, concept: { type: 'uri', value: C('harness') }, passage: { type: 'uri', value: `${srcNoTitle}/block/1` } },
        ] };
      }
      if (sparql.includes('SELECT ?source ?title')) {
        return { ok: true, rows: [{ source: { type: 'uri', value: srcA }, title: { type: 'literal', value: 'Document A title' } }] };
      }
      throw new Error(`unexpected query: ${sparql}`);
    },
    update() { throw new Error('overlap preview must never call update()'); },
  };
  const report = await queryGraphOverlaps({ client: fake, prepared });
  assert.equal(report.status, 'complete');
  assert.equal(report.complete, true);
  assert.equal(report.reason, null);
  assert.equal(report.notice, null);
  assert.equal(report.overlaps.length, 1);
  const entry = report.overlaps[0];
  assert.equal(entry.name, 'harness');
  assert.equal(entry.slug, 'harness');
  assert.equal(entry.concept, C('harness'));
  assert.deepEqual(entry.otherSources, [
    { source: srcA, title: 'Document A title', sourceStatus: 'present', titleStatus: 'present' },
    { source: srcNoTitle, title: null, sourceStatus: 'present', titleStatus: 'missing' },
  ]);
  assert.equal(entry.otherSources.some((s) => s.source === srcB), false, 'the incoming source itself is not another document');
  assert.equal(report.counts.otherSources, 2);
  assert.equal(report.counts.missingTitles, 1);
  assert.equal(report.counts.queries, 2);
  assert.equal(calls.length, 2);

  // an assertion whose provenance cannot recover a source is reported as source null, never invented
  const missingFake = {
    async query(sparql) {
      if (sparql.includes('VALUES ?concept')) {
        return { ok: true, rows: [{
          assertion: { type: 'uri', value: `${E}assertion/d1` },
          concept: { type: 'uri', value: C('harness') },
          passage: { type: 'uri', value: `${E}source/no-block-marker` },
        }] };
      }
      throw new Error('no title lookup should occur when no source identity exists');
    },
    update() { throw new Error('overlap preview must never call update()'); },
  };
  const missing = await queryGraphOverlaps({ client: missingFake, prepared });
  assert.equal(missing.status, 'complete');
  assert.deepEqual(missing.overlaps[0].otherSources, [
    { source: null, title: null, sourceStatus: 'missing', titleStatus: 'unknown' },
  ]);
  assert.equal(missing.counts.missingSources, 1);
});

test('#2589 S2 overlap P3 unavailable, truncated, malformed and title-read failures are explicitly reported, never silently none', async () => {
  const prepared = prepFor({
    source: 'A harness routes requests.',
    reading: { concepts: [{ name: 'harness', says: ['A harness routes requests.'] }] },
  });
  const srcA = `${E}source/${'a'.repeat(64)}`;

  const unavailable = await queryGraphOverlaps({
    client: { query: async () => ({ ok: false, status: 'UNAVAILABLE', reason: 'transport: ECONNREFUSED' }), update() { throw new Error('write'); } },
    prepared,
  });
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.complete, false);
  assert.equal(unavailable.overlaps, null, 'unavailable is null, not an empty list that reads as none');
  assert.match(unavailable.notice, /OVERLAP CHECK UNAVAILABLE/);
  assert.match(unavailable.reason, /ECONNREFUSED/);

  const tooMany = Array.from({ length: OVERLAP_BOUNDS.maxConcepts + 1 }, (_, i) => C(`concept-${String(i).padStart(3, '0')}`));
  let boundedQueries = 0;
  const bounded = await queryGraphOverlaps({
    client: {
      async query(sparql) {
        boundedQueries += 1;
        assert.ok(sparql.includes('LIMIT'));
        return { ok: true, rows: [] };
      },
      update() { throw new Error('write'); },
    },
    concepts: tooMany,
    sourceIri: `${E}source/current`,
  });
  assert.equal(bounded.status, 'incomplete');
  assert.equal(bounded.complete, false);
  assert.ok(Array.isArray(bounded.overlaps), 'partial/complete-empty result shape is still explicit under incomplete');
  assert.ok(bounded.reason.includes('bounded'));
  assert.equal(bounded.counts.conceptsTotal, OVERLAP_BOUNDS.maxConcepts + 1);
  assert.equal(bounded.counts.conceptsQueried, OVERLAP_BOUNDS.maxConcepts);
  assert.equal(bounded.counts.conceptsSkipped, 1);
  assert.equal(bounded.counts.truncated, true);
  assert.equal(boundedQueries, Math.ceil(OVERLAP_BOUNDS.maxConcepts / OVERLAP_BOUNDS.conceptsPerQuery));
  assert.match(bounded.notice, /OVERLAP CHECK INCOMPLETE/);

  const titleFailed = await queryGraphOverlaps({
    client: {
      async query(sparql) {
        if (sparql.includes('VALUES ?concept')) {
          return { ok: true, rows: [{
            assertion: { type: 'uri', value: `${E}assertion/a1` },
            concept: { type: 'uri', value: C('harness') },
            passage: { type: 'uri', value: `${srcA}/block/0` },
          }] };
        }
        return { ok: false, status: 'UNAVAILABLE', reason: 'title read failed' };
      },
      update() { throw new Error('write'); },
    },
    prepared,
  });
  assert.equal(titleFailed.status, 'incomplete');
  assert.equal(titleFailed.complete, false);
  assert.match(titleFailed.reason, /title lookup failed/);
  assert.deepEqual(titleFailed.overlaps[0].otherSources, [
    { source: srcA, title: null, sourceStatus: 'present', titleStatus: 'unavailable' },
  ]);
  assert.equal(titleFailed.counts.missingTitles, 0, 'a failed title read is not falsely reported as a missing title');
  assert.equal(titleFailed.counts.titlesUnavailable, 1);

  const malformed = await queryGraphOverlaps({
    client: {
      async query() {
        return { ok: true, rows: [{ assertion: { type: 'literal', value: 'bad' }, concept: { type: 'uri', value: C('harness') } }] };
      },
      update() { throw new Error('write'); },
    },
    prepared,
  });
  assert.equal(malformed.status, 'incomplete');
  assert.equal(malformed.complete, false);
  assert.equal(malformed.counts.malformedRows, 1);
  assert.match(malformed.notice, /malformed/i);
});

test('#2589 S2 overlap P4 CLI dry-run without a graph says overlap check unavailable (null, never []) while keeping intra overlaps and preview hash', () => {
  const source = ['Alpha statement is here.', 'Beta statement is here.'].join('\n');
  const reading = { concepts: [
    { name: 'alpha', says: ['Alpha statement is here.'], also: ['shared call'] },
    { name: 'beta', says: ['Beta statement is here.'], also: ['shared call'] },
  ] };
  const run = runIri();
  const expected = prepareConsolidation({ reading, source, run, actor: ACTOR, at: AT });
  const f = fixture({ source, reading });
  const dry = runCli(['--reading', f.readingPath, '--source', f.sourcePath, '--run', run, '--actor', ACTOR, '--at', AT]);
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.equal(dry.json?.dryRun, true);
  assert.equal(dry.json?.ok, true);
  assert.equal(dry.json?.intentionsSha256, expected.intentionsSha256);
  assert.equal(dry.json?.writeDigest, expected.writeDigest);
  assert.equal(dry.json?.graphOverlaps, null, 'unconfigured graph is null, not an empty overlap list');
  assert.equal(dry.json?.overlapCheck?.status, 'unavailable');
  assert.equal(dry.json?.overlapCheck?.complete, false);
  assert.match(dry.json?.overlapNotice ?? '', /OVERLAP CHECK UNAVAILABLE/);
  assert.deepEqual(dry.json?.overlaps.map((o) => o.name), ['shared call'], 'within-reading overlaps are still listed');
  const dead = runCli(['--reading', f.readingPath, '--source', f.sourcePath, '--run', run, '--actor', ACTOR, '--at', AT],
    { SCRUM_GRAPH_EXECUTOR_URL: 'http://127.0.0.1:1', SCRUM_GRAPH_DATASET_ID: 'unused' });
  assert.equal(dead.status, 0, dead.stdout + dead.stderr);
  assert.equal(dead.json?.graphOverlaps, null);
  assert.equal(dead.json?.overlapCheck?.status, 'unavailable');
  assert.match(dead.json?.overlapCheck?.notice ?? '', /OVERLAP CHECK UNAVAILABLE/);
});

// ── REAL EXECUTOR ───────────────────────────────────────────────────────────
let exec, client, storeDir;
before(async () => {
  if (SKIP) return;
  storeDir = tmpStore('cx-2589-s2-overlap-');
  exec = await startExecutor({ store: storeDir, datasetId: 'cx-2589-s2-overlap', create: true });
  client = (await import('../core/graph-client.mjs')).createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'cx-2589-s2-overlap', timeoutMs: 30000 });
});
after(async () => {
  if (SKIP) return;
  await killExecutor(exec);
  if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true });
});
const env = () => ({ SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_DATASET_ID: 'cx-2589-s2-overlap' });
const rawQuery = async (sparql) => {
  const res = await fetch(`${exec.baseUrl}/query`, { method: 'POST', headers: { 'content-type': 'application/sparql-query' }, body: sparql, signal: AbortSignal.timeout(30000) });
  assert.equal(res.status, 200, `raw graph query failed (${res.status}): ${sparql.slice(0, 160)}`);
  return (await res.json()).results.bindings;
};
const rawCount = async (where) => Number((await rawQuery(`SELECT (COUNT(*) AS ?n) WHERE { ${where} }`))[0].n.value);
const countsNow = async () => ({
  assertions: await rawCount(`?a a <${RS}Assertion>`),
  reports: await rawCount(`?r a <${RS}ConsolidationReport>`),
  sources: await rawCount(`?s a <${RS}SourceVersion>`),
});

async function seedExtractionDoc({ sourceIri, title = null, concept, sentence, run = runIri() }) {
  const assertion = {
    iri: `${E}assertion/${uuid()}`, type: 'statement',
    triple: { subject: C(concept), predicate: `${SKOS}note`, literal: sentence },
    passage: `${sourceIri}/block/0`, span: sentence,
  };
  const res = await client.update({
    kind: 'extraction.publish', opId: `urn:ex:op/${uuid()}`, actor: ACTOR, run,
    source: {
      iri: sourceIri, contentHash: `sha256:${crypto.createHash('sha256').update(sourceIri).digest('hex')}`,
      contentUrl: `https://example.test/${encodeURIComponent(concept)}`, encodingFormat: 'text/plain',
      ...(title ? { name: title } : {}),
    },
    assertions: [assertion], rejected: [],
    report: { iri: `${run}/extraction`, outcome: 'complete', proposals: 1, spanInventions: 0, providerFailures: 0, published: 1, at: AT },
  });
  assert.equal(res.outcome, 'APPLIED', JSON.stringify(res));
  return assertion;
}

test('#2589 S2 overlap R1 real executor: shared slug lists the other document source and real title, excludes current source, writes nothing', { skip: SKIP }, async () => {
  const srcA = `${E}source/${'a'.repeat(64)}`;
  await seedExtractionDoc({ sourceIri: srcA, title: 'Document A title', concept: 'shared-harness', sentence: 'Document A says the shared harness routes work.' });
  const sourceB = 'Document B says the shared harness schedules work.';
  const readingB = { concepts: [{ name: 'shared-harness', says: [sourceB], also: ['doc B setup'] }] };
  const srcB = sourceIriForText(sourceB);
  const runB = runIri();
  const prepared = prepareConsolidation({ reading: readingB, source: sourceB, run: runB, actor: ACTOR, at: AT });
  const f = fixture({ source: sourceB, reading: readingB });
  const beforeCounts = await countsNow();
  const dry = runCli(['--reading', f.readingPath, '--source', f.sourcePath, '--run', runB, '--actor', ACTOR, '--at', AT], env());
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.equal(dry.json?.dryRun, true);
  assert.equal(dry.json?.ok, true);
  assert.equal(dry.json?.intentionsSha256, prepared.intentionsSha256, 'read-only overlap check does not alter the preview hash');
  assert.equal(dry.json?.writeDigest, prepared.writeDigest);
  assert.equal(dry.json?.overlapCheck?.status, 'complete');
  assert.equal(dry.json?.overlapCheck?.complete, true);
  assert.equal(dry.json?.overlapCheck?.reason, null);
  assert.ok(Array.isArray(dry.json?.graphOverlaps));
  assert.equal(dry.json.graphOverlaps.length, 1);
  assert.deepEqual(dry.json.graphOverlaps[0], {
    name: 'shared-harness', slug: 'shared-harness', concept: C('shared-harness'),
    otherSources: [{ source: srcA, title: 'Document A title', sourceStatus: 'present', titleStatus: 'present' }],
  });
  assert.equal(dry.json.graphOverlaps[0].otherSources.some((s) => s.source === srcB), false);
  assert.deepEqual(await countsNow(), beforeCounts, 'dry-run overlap check performed no writes');
});

test('#2589 S2 overlap R2 real executor: absent concept reports complete [] (not null) and writes nothing', { skip: SKIP }, async () => {
  const source = 'Document C discusses a topic no earlier document used.';
  const reading = { concepts: [{ name: 'absent-concept-2589', says: [source] }] };
  const run = runIri();
  const f = fixture({ source, reading });
  const beforeCounts = await countsNow();
  const dry = runCli(['--reading', f.readingPath, '--source', f.sourcePath, '--run', run, '--actor', ACTOR, '--at', AT], env());
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.equal(dry.json?.dryRun, true);
  assert.equal(dry.json?.overlapCheck?.status, 'complete');
  assert.equal(dry.json?.overlapCheck?.complete, true);
  assert.deepEqual(dry.json?.graphOverlaps, [], 'complete query with no other document is an empty list');
  assert.equal(dry.json?.overlapCheck?.counts?.otherSources, 0);
  assert.deepEqual(await countsNow(), beforeCounts, 'no writes during preview');
});

test('#2589 S2 overlap R3 real executor: missing title and missing source are distinguished, never fabricated, and write nothing', { skip: SKIP }, async () => {
  const srcNoTitle = `${E}source/${'d'.repeat(64)}`;
  await seedExtractionDoc({ sourceIri: srcNoTitle, title: null, concept: 'missing-title', sentence: 'A statement from an untitled document.' });

  const srcNoProvenance = `${E}source/no-block-marker`;
  const runNoSource = runIri();
  const noSourceAssertion = {
    iri: `${E}assertion/${uuid()}`, type: 'statement',
    triple: { subject: C('missing-source'), predicate: `${SKOS}note`, literal: 'A statement with no recoverable source.' },
    passage: srcNoProvenance, span: 'A statement with no recoverable source.',
  };
  const seeded = await client.update({
    kind: 'consolidation.publish', opId: `urn:ex:op/${uuid()}`, actor: ACTOR, run: runNoSource,
    assertions: [noSourceAssertion],
    report: { iri: `${runNoSource}/consolidation`, published: 1, at: AT },
  });
  assert.equal(seeded.outcome, 'APPLIED', JSON.stringify(seeded));

  const source = ['Document F sees an untitled document.', 'Document F sees a sourceless assertion.'].join('\n');
  const reading = { concepts: [
    { name: 'missing-title', says: ['Document F sees an untitled document.'] },
    { name: 'missing-source', says: ['Document F sees a sourceless assertion.'] },
  ] };
  const run = runIri();
  const f = fixture({ source, reading });
  const beforeCounts = await countsNow();
  const dry = runCli(['--reading', f.readingPath, '--source', f.sourcePath, '--run', run, '--actor', ACTOR, '--at', AT], env());
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.equal(dry.json?.overlapCheck?.status, 'complete');
  assert.equal(dry.json?.overlapCheck?.complete, true);
  const bySlug = Object.fromEntries(dry.json.graphOverlaps.map((o) => [o.slug, o]));
  assert.deepEqual(bySlug['missing-title'].otherSources, [
    { source: srcNoTitle, title: null, sourceStatus: 'present', titleStatus: 'missing' },
  ]);
  assert.deepEqual(bySlug['missing-source'].otherSources, [
    { source: null, title: null, sourceStatus: 'missing', titleStatus: 'unknown' },
  ]);
  assert.equal(dry.json.overlapCheck.counts.missingTitles, 1);
  assert.equal(dry.json.overlapCheck.counts.missingSources, 1);
  assert.deepEqual(await countsNow(), beforeCounts, 'no writes during preview');
});

test('#2589 S2 overlap R4 real executor: bounded/incomplete and unavailable/title-failed checks say so clearly and write nothing', { skip: SKIP }, async () => {
  const srcA = `${E}source/${'e'.repeat(64)}`;
  await seedExtractionDoc({ sourceIri: srcA, title: 'Document E title', concept: 'complete-shared', sentence: 'Document E says complete shared.' });

  // bounded listing: maxConcepts + 1 incoming concepts -> explicit incomplete, bounded queries, no writes
  const lines = Array.from({ length: OVERLAP_BOUNDS.maxConcepts + 1 }, (_, i) => `Bounded concept ${i} has its own sentence.`);
  const sourceMany = lines.join('\n');
  const readingMany = { concepts: lines.map((sentence, i) => ({ name: `bounded-${String(i).padStart(3, '0')}`, says: [sentence] })) };
  const fMany = fixture({ source: sourceMany, reading: readingMany });
  const beforeMany = await countsNow();
  const dryMany = runCli(['--reading', fMany.readingPath, '--source', fMany.sourcePath, '--run', runIri(), '--actor', ACTOR, '--at', AT], env());
  assert.equal(dryMany.status, 0, dryMany.stdout + dryMany.stderr);
  assert.equal(dryMany.json?.overlapCheck?.status, 'incomplete');
  assert.equal(dryMany.json?.overlapCheck?.complete, false);
  assert.match(dryMany.json?.overlapNotice ?? dryMany.json?.overlapCheck?.notice ?? '', /INCOMPLETE/);
  assert.equal(dryMany.json?.overlapCheck?.counts?.conceptsTotal, OVERLAP_BOUNDS.maxConcepts + 1);
  assert.equal(dryMany.json?.overlapCheck?.counts?.conceptsSkipped, 1);
  assert.equal(dryMany.json?.overlapCheck?.counts?.truncated, true);
  assert.ok(Array.isArray(dryMany.json?.graphOverlaps), 'incomplete still marks its result as partial, not unavailable');
  assert.deepEqual(await countsNow(), beforeMany, 'bounded preview wrote nothing');

  // unavailable graph through the CLI: null result + explicit unavailable notice, and the real store is untouched
  const sourceShared = 'Document G says complete shared.';
  const readingShared = { concepts: [{ name: 'complete-shared', says: [sourceShared] }] };
  const fShared = fixture({ source: sourceShared, reading: readingShared });
  const runShared = runIri();
  const beforeUnavailable = await countsNow();
  const deadEnv = { ...env(), SCRUM_GRAPH_EXECUTOR_URL: 'http://127.0.0.1:1' };
  const unavailable = runCli(['--reading', fShared.readingPath, '--source', fShared.sourcePath, '--run', runShared, '--actor', ACTOR, '--at', AT], deadEnv);
  assert.equal(unavailable.status, 0, unavailable.stdout + unavailable.stderr);
  assert.equal(unavailable.json?.dryRun, true);
  assert.equal(unavailable.json?.graphOverlaps, null, 'unavailable overlap is null, never []');
  assert.equal(unavailable.json?.overlapCheck?.status, 'unavailable');
  assert.equal(unavailable.json?.overlapCheck?.complete, false);
  assert.match(unavailable.json?.overlapCheck?.notice ?? '', /OVERLAP CHECK UNAVAILABLE/);
  assert.deepEqual(await countsNow(), beforeUnavailable, 'unavailable preview wrote nothing');

  // title-read failure against the real executor: partial overlaps listed, title unavailable (not missing/fabricated)
  const prepared = prepareConsolidation({ reading: readingShared, source: sourceShared, run: runIri(), actor: ACTOR, at: AT });
  const flaky = {
    query: async (sparql, opts) => (sparql.includes('SELECT ?source ?title')
      ? { ok: false, status: 'UNAVAILABLE', reason: 'injected title read failure' }
      : client.query(sparql, opts)),
    update() { throw new Error('overlap check must never call update()'); },
  };
  const beforeTitleFailure = await countsNow();
  const titleFailed = await queryGraphOverlaps({ client: flaky, prepared });
  assert.equal(titleFailed.status, 'incomplete');
  assert.equal(titleFailed.complete, false);
  assert.match(titleFailed.notice, /OVERLAP CHECK INCOMPLETE/);
  assert.match(titleFailed.reason, /title lookup failed/);
  assert.equal(titleFailed.overlaps.length, 1);
  assert.deepEqual(titleFailed.overlaps[0].otherSources, [
    { source: srcA, title: null, sourceStatus: 'present', titleStatus: 'unavailable' },
  ]);
  assert.deepEqual(await countsNow(), beforeTitleFailure, 'failed title lookup wrote nothing');
});
