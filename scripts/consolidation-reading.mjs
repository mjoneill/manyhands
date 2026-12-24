#!/usr/bin/env node
/**
 * #2589 slice 2 — ONE command taking a reading and a source: locate every statement sentence in a
 * source passage, refuse (listing every unfound sentence) if any is missing, and otherwise preview or
 * publish statement + everydayName assertions through the supported consolidation.publish/withdraw path.
 *
 *   node scripts/consolidation-reading.mjs --reading <reading.json> --source <source.txt|source.json> \
 *        --run <run IRI> --actor <person IRI> [--at <ISO>] [--source-iri <IRI>] [--chunk N] [--dump <file>]
 *        [--pages <pages.json>]
 *        [--write]
 *   node scripts/consolidation-reading.mjs --undo --run <run IRI> --actor <person IRI> \
 *        [--at <ISO>] [--write]
 *
 * Default is DRY-RUN and never writes: it prints all counts, every unfound sentence (and refuses),
 * lists overlapping names, reads the existing graph READ-ONLY when configured to list incoming
 * concept slugs already used by another document (with other source identities and real titles),
 * and prints deterministic hashes/digests of the canonical intentions a write would send. If the
 * graph cannot be queried or the check is bounded/truncated, the output says overlap check
 * unavailable/incomplete; it never silently reports none. Nothing is written unless --write is
 * given; --write also needs SCRUM_GRAPH_EXECUTOR_URL, SCRUM_GRAPH_DATASET_ID and an explicit --at
 * (a write is not stamped with a default time).
 *
 * Reading JSON is the process format ONLY:
 *   { "concepts": [{ "name": "harness",
 *                    "says": ["A harness is the layer between a model and the world."],
 *                    "also": ["kitchen setup"] }],
 *     "links": [ ... ] }
 * Every `says` sentence must be found word-for-word in the source (the raw span is written, never a
 * fabricated quote); sentences may run across passages, keeping first and last passage IRIs. Every
 * `also` everyday word must be non-blank and is never matched as a source quote: it gets no
 * passage/span and points at the source document via prov:wasDerivedFrom. All `links` are skipped
 * (never written as graph links); dry-run reports their total and the `by: us` count. Overlapping
 * names are LISTED, never linked and never a reason to refuse.
 *
 * Source: a plain text file (blocks are lines; passage = <sourceIri>/block/<n>) or JSON
 * {iri,text}, {iri,blocks:[...]} or {passages:[{iri,text}]}. Without an explicit --source-iri a text
 * source's IRI is https://scrumboard.local/source/<sha256(text)>.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  prepareConsolidation, applyConsolidation, undoConsolidation, resolveSource, KNOWN_LIMITS,
  queryGraphOverlaps, unavailableOverlapReport,
} from '../core/consolidation-reading.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { runAssertionsQuery } from '../core/concept-publish.mjs';

class ExitError extends Error { constructor(code) { super(`exit ${code}`); this.code = code; } }
const fail = (m, code = 2) => { console.error(`consolidation-reading: ${m}`); throw new ExitError(code); };
async function main() {
const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const has = (k) => args.includes(k);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

if (has('--help') || has('-h')) {
  console.log(`usage:
  node scripts/consolidation-reading.mjs --reading <reading.json> --source <source> --run <run IRI> --actor <person IRI> [--at <ISO>] [--source-iri <IRI>] [--chunk N] [--dump <file>] [--pages <pages.json>] [--write]
  node scripts/consolidation-reading.mjs --undo --run <run IRI> --actor <person IRI> [--at <ISO>] [--write]

Dry-run (default) never writes. Reading JSON is ONLY the process format
{concepts:[{name,says,also}],links}; all links are skipped and reported as total and by: us.
With SCRUM_GRAPH_EXECUTOR_URL and SCRUM_GRAPH_DATASET_ID set it
queries the graph read-only and lists shared concept slugs with other source identities/titles in
graphOverlaps; overlapCheck/overlapNotice explicitly say unavailable/incomplete if that cannot be
completed (graphOverlaps is null when unavailable, never silently []). Without a graph the overlap
check is reported unavailable. `);
  process.exitCode = 0;
  return;
}

const WRITE = has('--write');
const run = opt('--run');
const actor = opt('--actor');
if (!run) fail('--run <run IRI> is required');
if (!actor || !/^https:\/\/scrumboard\.local\/person\/[a-z0-9][a-z0-9_-]*$/.test(actor)) {
  fail('--actor <https://scrumboard.local/person/...> is required');
}
const atOpt = opt('--at');
if (WRITE && !atOpt) fail('--write needs --at <ISO time>; a default would stamp a time nothing happened at');
const at = atOpt || new Date().toISOString().replace(/T.*/, 'T00:00:00.000Z');

async function client() {
  const url = process.env.SCRUM_GRAPH_EXECUTOR_URL; const ds = process.env.SCRUM_GRAPH_DATASET_ID;
  if (!url || !ds) fail('--write needs SCRUM_GRAPH_EXECUTOR_URL and SCRUM_GRAPH_DATASET_ID');
  return createGraphClient({ baseUrl: url, expectedDatasetId: ds, timeoutMs: 60_000, label: 'consolidation-reading' });
}

if (has('--undo') || has('--withdraw')) {
  if (!WRITE) {
    console.log(JSON.stringify({
      dryRun: true, action: 'undo', run, actor, at,
      query: runAssertionsQuery(run, 'reifies'), limits: KNOWN_LIMITS,
    }, null, 1));
    process.exitCode = 0;
    return;
  }
  const c = await client();
  try {
    const res = await undoConsolidation({ client: c, run, actor, at });
    console.log(JSON.stringify({ dryRun: false, action: 'undo', ...res, limits: KNOWN_LIMITS }, null, 1));
    process.exitCode = res.ok ? 0 : 1;
    return;
  } catch (e) {
    console.log(JSON.stringify({ dryRun: false, action: 'undo', ok: false, outcome: 'FAILED', reason: e.message, limits: KNOWN_LIMITS }, null, 1));
    process.exitCode = 1;
    return;
  }
}

const readingFile = opt('--reading');
const sourceFile = opt('--source');
if (!readingFile || !sourceFile) fail('--reading <reading.json> and --source <source file> are required');
if (!fs.existsSync(readingFile)) fail(`reading file not found: ${readingFile}`);
if (!fs.existsSync(sourceFile)) fail(`source file not found: ${sourceFile}`);
const chunkOpt = opt('--chunk');
const chunk = chunkOpt == null ? 200 : Number(chunkOpt);
if (!Number.isInteger(chunk) || chunk < 1) fail('--chunk must be a positive integer');

let pages = null;
let pagesFile = opt('--pages');
if (!pagesFile) {
  const beside = path.join(path.dirname(path.resolve(readingFile)), 'pages.json');
  if (fs.existsSync(beside)) pagesFile = beside;
}
if (pagesFile) {
  if (!fs.existsSync(pagesFile)) fail(`pages file not found: ${pagesFile}`);
  try { pages = JSON.parse(fs.readFileSync(pagesFile, 'utf8')); } catch (e) { fail(`pages file is not valid JSON: ${e.message}`); }
}
let reading;
try { reading = JSON.parse(fs.readFileSync(readingFile, 'utf8')); } catch (e) { fail(`reading is not valid JSON: ${e.message}`); }
let sourceInput;
const sourceRaw = fs.readFileSync(sourceFile, 'utf8');
if (path.extname(sourceFile).toLowerCase() === '.json') {
  try { sourceInput = JSON.parse(sourceRaw); } catch (e) { fail(`source JSON is not valid: ${e.message}`); }
} else {
  sourceInput = sourceRaw;
}

let prepared;
try {
  const source = resolveSource(sourceInput, { iri: opt('--source-iri') });
  prepared = prepareConsolidation({ reading, source, run, actor, at, chunk, pages });
} catch (e) {
  fail(e.message);
}
if (opt('--dump') && prepared.ok) {
  fs.writeFileSync(opt('--dump'), JSON.stringify(prepared.intentions, null, 1));
}

/**
 * Read-only overlap check for the dry-run/write preview. Uses ONLY client.query (through the supported
 * graph client) and never update(). If the graph is not configured, identity cannot be read, or the
 * query fails, returns an explicit unavailable report with graphOverlaps:null (never "none").
 */
async function overlapFor(preparedResult) {
  const total = preparedResult.concepts?.length ?? 0;
  if (!preparedResult.ok) {
    const report = unavailableOverlapReport('overlap check not run: reading was refused before preview', { conceptsTotal: total });
    const { overlaps, ...check } = report;
    return { graphOverlaps: null, overlapCheck: check };
  }
  const url = process.env.SCRUM_GRAPH_EXECUTOR_URL; const ds = process.env.SCRUM_GRAPH_DATASET_ID;
  if (!url || !ds) {
    const report = unavailableOverlapReport('overlap check unavailable: SCRUM_GRAPH_EXECUTOR_URL and SCRUM_GRAPH_DATASET_ID are not both set; existing graph was not queried', { conceptsTotal: total });
    const { overlaps, ...check } = report;
    return { graphOverlaps: null, overlapCheck: check };
  }
  const c = createGraphClient({ baseUrl: url, expectedDatasetId: ds, timeoutMs: 15_000, label: 'consolidation-reading-overlap' });
  let id;
  try { id = await c.datasetIdentity(); } catch (e) { id = { ok: false, reason: e?.message || String(e) }; }
  if (!id?.ok) {
    const report = unavailableOverlapReport(`overlap check unavailable: graph identity could not be read (${id?.reason || id?.status || 'unknown'}); existing graph was not queried`, { conceptsTotal: total });
    const { overlaps, ...check } = report;
    return { graphOverlaps: null, overlapCheck: check };
  }
  const report = await queryGraphOverlaps({ client: c, prepared: preparedResult });
  const { overlaps, ...check } = report;
  return { graphOverlaps: overlaps, overlapCheck: check };
}

const overlap = await overlapFor(prepared);
const preview = {
  dryRun: !WRITE, command: 'consolidation-reading', run, actor, at, chunk,
  ok: prepared.ok, refused: prepared.refused, refusal: prepared.refusal,
  source: prepared.source, links: prepared.links, counts: prepared.counts,
  unmatched: prepared.unmatched, ambiguous: prepared.ambiguous,
  multiPassage: prepared.multiPassage, overSixPassages: prepared.overSixPassages,
  overlaps: prepared.overlaps,
  graphOverlaps: overlap.graphOverlaps,
  overlapCheck: overlap.overlapCheck,
  overlapNotice: overlap.overlapCheck.notice,
  intentionsSha256: prepared.intentionsSha256,
  writeDigests: prepared.writeDigests,
  writeDigest: prepared.writeDigest,
  limits: prepared.limits,
};
if (!prepared.ok) {
  console.log(JSON.stringify(preview, null, 1));
  process.exitCode = 1;
  return;
}
if (!WRITE) {
  console.log(JSON.stringify({ ...preview, dryRun: true }, null, 1));
  return;
}
const c = await client();
let result;
try { result = await applyConsolidation({ client: c, prepared, at, chunk }); }
catch (e) {
  result = { ok: false, outcome: 'FAILED', reason: e.message, rollback: null };
}
console.log(JSON.stringify({
  ...preview, dryRun: false, ...result,
  counts: { ...prepared.counts, writtenIntentions: result?.written?.intentions ?? 0 },
}, null, 1));
process.exitCode = result.ok ? 0 : 1;

}

try { await main(); } catch (e) { if (e instanceof ExitError) process.exitCode = e.code; else { console.error(`consolidation-reading: ${e?.message || e}`); process.exitCode = 1; } }
