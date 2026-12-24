/**
 * #2589 slice 2 — the reading writer for the concept pass's statement and everydayName assertions.
 *
 * One command takes a process reading (what concepts a document teaches, the sentences that say
 * it, and the everyday words people use for those concepts) and the source document those
 * sentences must be found in. It never calls a model. It reads only the files it is given, which may
 * be real documents. Reading JSON is ONLY the process format:
 *   { "concepts": [{ "name": "...", "says": ["..."], "also": ["..."] }], "links": [...] }
 * All links are skipped (never written as graph links) but counted, with the `by: us` count
 * reported separately.
 *
 * THE CONTRACT, plainly:
 *   - Every statement (`skos:note`) is located word-for-word in the supplied source with the
 *     frozen matcher (`core/passage-match.mjs`). Its passage (first passage), optional last
 *     passage when the sentence crosses a boundary, and RAW source span are written with the
 *     assertion; the span is validated with `sameWords(sentence, span)` at the writer. If ANY
 *     statement is not found, the whole command REFUSES before writing and lists EVERY unmatched
 *     sentence (never just the first, never a partial publish). A sentence that ends more than six
 *     passages after the one it starts in is recorded and all its passage IRIs are listed in the dry-run.
 *   - Every everydayName (`skos:altLabel`) is a NAME, not a source quote. It carries no passage and no
 *     span, ever; it points at the source document with `source` -> prov:wasDerivedFrom.
 *   - Publication goes ONLY through the existing `consolidation.publish` intentions and `client.update`
 *     transaction path (#2278/#2589 slice 1). Undo uses ONLY `consolidation.withdraw` through the same
 *     path. There is no raw SPARQL write bypass here.
 *   - Overlapping names are LISTED in the dry-run report, never silently turned into links (no
 *     exactMatch, broader or narrower assertions are made) and never the sole reason to refuse (list
 *     overlaps, do not refuse for an overlap). Cross-document links are never created. When a graph is configured, a
 *     read-only query also lists every incoming concept slug already used by another document, with
 *     each other source identity and its title (or an explicit missing/null title, never invented).
 *     If that graph cannot be queried, the report says the overlap check is unavailable/incomplete,
 *     never that there are no overlaps.
 *   - A dry run is the default and never writes. It prints all counts, the read-only overlap report
 *     when available, and deterministic digests of exactly the canonical intentions a write would
 *     send. `--write` is the explicit opt-in.
 *   - A multi-update publish rolls back the assertions it wrote if a later update fails, using guarded
 *     `consolidation.withdraw` intentions. A retry resumes/restores only this command's own assertions
 *     for the same run; unknown pre-existing run state is refused before any write, never clobbered.
 *
 * KNOWN LIMITS, recorded rather than hidden:
 *   1. Concept identity is `https://scrumboard.local/concept/<slug>`. Two different documents that both
 *      use a slug such as `harness` write assertions about the SAME concept node. This command records
 *      the originating passage/source on each assertion, but it cannot make the concept node document-
 *      scoped and does not invent an exactMatch/link between documents to pretend otherwise.
 *   2. Undo through the supported `consolidation.withdraw` path moves quoted triples to
 *      `scrum:withdrawnReifies`: product/raw answers for the published triples return to baseline, but
 *      assertion nodes, reports and withdrawn triples remain as graph history. Deleting them would be a
 *      write bypass this command deliberately does not have.
 *   3. The graph overlap check is read-only and bounded. It lists shared concept slugs and other
 *      source identities/titles, but never creates cross-document links; if the graph is unconfigured,
 *      unreadable, or its answer is bounded/truncated, the report marks the check unavailable or
 *      incomplete instead of reporting "none". A source with no title is reported title:null with
 *      titleStatus:'missing'; an assertion with no recoverable source is reported source:null.
 */
import crypto from 'node:crypto';
import { conceptIri } from './knowledge-extraction.mjs';
import { blocksOf } from './knowledge-blocks.mjs';
import { canonicalize, digestOf } from './graph-compiler.mjs';
import { publishIntentions, runAssertionsQuery, runAssertionsCountQuery, withdrawFromRows, isRunIri } from './concept-publish.mjs';
import { readPassages, placeSentence, readableSentence, sameWords } from './passage-match.mjs';

const SKOS = 'http://www.w3.org/2004/02/skos/core#';
const ENTITY = 'https://scrumboard.local/';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const PROV = 'http://www.w3.org/ns/prov#';
const RS = 'https://scrumboard.local/ns#';
const SCHEMA_NAME = 'https://schema.org/name';
const CONCEPT_PREFIX = `${ENTITY}concept/`;
const IRI_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s<>"{}|^`\\]+$/;
const SPARQL_IRI_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:[^\x00-\x20<>"{}|^`\\]+$/;
const MAX_IRI_LENGTH = 2048;
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export const KNOWN_LIMITS = Object.freeze([
  'concept identity is concept/<slug>: two documents sharing a slug write about the same concept node; '
    + 'assertion provenance (passage/source) records the document, and no cross-document exactMatch or other link is created',
  'undo uses consolidation.withdraw, which moves quoted triples to scrum:withdrawnReifies: answers for what was published return to baseline, '
    + 'while assertion nodes, run reports and withdrawn triples remain as history (no delete bypass exists)',
  'the graph overlap check is read-only and bounded: it lists shared concept slugs with other source identities and titles '
    + '(title null when missing, source null when unrecoverable) and never creates links; if the graph cannot be queried or the answer is '
    + 'bounded/truncated, the report says the overlap check is unavailable/incomplete rather than reporting none',
]);

/**
 * Bounds for the read-only overlap check. Every SPARQL query is capped by concepts/sources per query
 * and by result rows, and the whole report is capped by incoming concepts/sources; hitting any bound
 * makes the report explicitly `incomplete`, never a silent full answer.
 */
export const OVERLAP_BOUNDS = Object.freeze({
  maxConcepts: 400,
  conceptsPerQuery: 25,
  maxRowsPerQuery: 500,
  maxSourcesPerConcept: 50,
  maxTitleSources: 200,
  titleSourcesPerQuery: 50,
  maxTitleRowsPerQuery: 200,
});

const fail = (m) => { throw new Error(`consolidation-reading: ${m}`); };

/** A concept IRI from a process concept's `name` field. A full concept IRI is kept verbatim (including %-escaped forms). */
export function readingConceptIri(v) {
  if (typeof v !== 'string' || !v.trim()) fail('a reading concept needs a non-empty name or concept IRI');
  const s = v.trim();
  if (s.startsWith(CONCEPT_PREFIX)) {
    if (!IRI_RE.test(s) || !s.slice(CONCEPT_PREFIX.length)) fail(`not a valid concept IRI: ${JSON.stringify(v)}`);
    return s;
  }
  try { return conceptIri(s); } catch (e) { fail(`bad concept ${JSON.stringify(v)}: ${e.message}`); }
}

/**
 * Normalize the process reading format and ONLY that format:
 *   { "concepts": [{ "name": "...", "says": ["..."], "also": ["..."] }], "links": [{ ..., "by": "us" }] }
 * The process's own top-level metadata (title, main, context, headings, sequence, position) is accepted
 * and ignored; any other field is refused.
 * `says` are statement sentences and `also` are everyday words (names). Every entry must be a non-blank
 * string. Every link is skipped (never turned into a graph link) but counted, with the `by: us` subset
 * counted separately. Old shapes (flat statements/everydayNames, slug/statements/everydayNames entries,
 * bare arrays and field aliases) are refused.
 */
export function normalizeReading(input) {
  let raw = input;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch (e) { fail(`reading is not JSON: ${e.message}`); }
  }
  if (!isObj(raw)) fail('reading must be a JSON object in the process format { concepts: [{ name, says, also }], links }');
  const READING_FIELDS = ['concepts', 'links', 'title', 'main', 'context', 'headings', 'sequence', 'position'];
  for (const k of Object.keys(raw)) {
    if (!READING_FIELDS.includes(k)) fail(`unsupported reading field ${k}: use the process format { concepts: [{ name, says, also }], links }`);
  }
  if (!Array.isArray(raw.concepts)) fail('reading.concepts must be an array in the process format');
  if (raw.links != null && !Array.isArray(raw.links)) fail('reading.links must be an array');
  const links = raw.links ?? [];
  const linksByUs = links.filter((l) => isObj(l) && l.by === 'us').length;
  const statements = [];
  const everydayNames = [];
  const conceptLabels = new Map();   // concept IRI -> Set(raw labels)
  const listOf = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
  raw.concepts.forEach((c, k) => {
    if (!isObj(c)) fail(`concepts[${k}] must be an object with name, says and also`);
    for (const key of Object.keys(c)) {
      if (!['name', 'says', 'also'].includes(key)) fail(`concepts[${k}].${key}: only name, says and also are process-format fields`);
    }
    if (typeof c.name !== 'string' || !c.name.trim()) fail(`concepts[${k}].name must be a non-empty string`);
    const iri = readingConceptIri(c.name);
    if (!conceptLabels.has(iri)) conceptLabels.set(iri, new Set());
    conceptLabels.get(iri).add(c.name.trim());
    listOf(c.says).forEach((sentence, n) => {
      if (typeof sentence !== 'string' || !sentence.trim()) fail(`concepts[${k}].says[${n}]: a statement sentence must be a non-empty string`);
      const readable = readableSentence(sentence);
      if (!readable) fail(`concepts[${k}].says[${n}]: a statement sentence must have readable words`);
      statements.push({ conceptIri: iri, sentence: readable });
    });
    listOf(c.also).forEach((name, n) => {
      if (typeof name !== 'string' || !name.trim()) fail(`concepts[${k}].also[${n}]: an everyday word must be a non-empty string`);
      everydayNames.push({ conceptIri: iri, name });
    });
  });
  if (!statements.length && !everydayNames.length) fail('reading names no statements or everyday words');
  return {
    statements, everydayNames, conceptLabels,
    links: { total: links.length, byUs: linksByUs, by: { us: linksByUs } },
  };
}

/** Deterministic source document IRI from its text, https://scrumboard.local/source/<sha256(text)>. */
export const sourceIriForText = (text) => `${ENTITY}source/${sha256(text)}`;

function checkSourceIri(v, what = 'source IRI') {
  if (typeof v !== 'string' || !IRI_RE.test(v)) fail(`${what} must be an absolute IRI: ${JSON.stringify(v)}`);
  return v;
}

/**
 * Resolve a source from its text or a parsed JSON source object to { iri, passages: [{iri, text}], text }.
 * JSON shapes: { iri, text }, { iri, blocks: [..] }, or { iri, passages: [{ iri, text }] }.
 * A plain text source is split by blocksOf (lines) and each block's passage is <sourceIri>/block/<index>.
 * `iri` option overrides a JSON source's missing/derived IRI.
 */
export function resolveSource(input, { iri = null } = {}) {
  let src = input;
  if (typeof src === 'string') {
    if (iri != null) checkSourceIri(iri);
    const sourceIri = iri ?? sourceIriForText(src);
    const blocks = blocksOf(src);
    return { iri: sourceIri, passages: blocks.map((text, i) => ({ iri: `${sourceIri}/block/${i}`, text })), text: src, blocks };
  }
  if (!isObj(src)) fail('source must be text or a JSON object');
  let sourceIri = iri ?? src.iri ?? src.sourceIri ?? src.id ?? null;
  if (sourceIri != null) checkSourceIri(sourceIri);
  if (Array.isArray(src.passages)) {
    const passages = src.passages.map((p, i) => {
      if (typeof p === 'string') {
        if (sourceIri == null) fail('source.passages as strings need a source iri');
        return { iri: `${sourceIri}/block/${i}`, text: p };
      }
      if (!isObj(p)) fail(`source.passages[${i}] must be an object or string`);
      const piri = p.iri ?? p.passage ?? (sourceIri != null ? `${sourceIri}/block/${i}` : null);
      checkSourceIri(piri, `source.passages[${i}].iri`);
      const text = p.text ?? p.block ?? p.body;
      if (typeof text !== 'string') fail(`source.passages[${i}].text must be a string`);
      return { iri: piri, text };
    });
    if (!passages.length) fail('source.passages is empty');
    // A passage is <document source>/block/<n>, and an everyday word's source is that same base
    // (the door matches them by equality). An explicit passage IRI outside the source would silently help nothing.
    const bases = passages.map((p, i) => {
      const m = /^(.+)\/block\/(\d+)$/.exec(p.iri);
      if (!m) fail(`source.passages[${i}].iri must be <source>/block/<n>; got ${p.iri}`);
      return m[1];
    });
    if (sourceIri == null) sourceIri = bases[0];
    for (let i = 0; i < passages.length; i++) {
      if (bases[i] !== sourceIri) fail(`source.passages[${i}].iri (${passages[i].iri}) does not sit under the source ${sourceIri}/block/`);
    }
    return { iri: sourceIri, passages, text: passages.map((p) => p.text).join('\n'), blocks: passages.map((p) => p.text) };
  }
  let text; let blocks;
  if (typeof src.text === 'string') {
    text = src.text; blocks = blocksOf(text);
  } else if (Array.isArray(src.blocks) && src.blocks.every((b) => typeof b === 'string')) {
    blocks = src.blocks; text = blocks.join('\n');
  } else fail('source JSON needs text, blocks or passages');
  if (sourceIri == null) sourceIri = sourceIriForText(text);
  return { iri: sourceIri, passages: blocks.map((t, i) => ({ iri: `${sourceIri}/block/${i}`, text: t })), text, blocks };
}

const assertionKey = (t) => `${t.subject} ${t.predicate} ${t.object ?? JSON.stringify(t.literal)}`;
function assertionIri(run, triple) {
  return `${ENTITY}assertion/${sha256(`${run} ${triple.subject} ${triple.predicate} ${triple.object ?? JSON.stringify(triple.literal)}`)}`;
}
const normalizeName = (s) => String(s).trim().toLowerCase().replace(/\s+/g, ' ');

/** Find names shared by more than one concept identity (concept slugs/names and everydayNames). Lists, never links. */
export function findOverlaps({ statements, everydayNames, conceptLabels }) {
  const byNorm = new Map();   // normalized name -> { display, concepts: Map<iri, Set<role>> }
  const add = (label, concept, role) => {
    if (typeof label !== 'string' || !label.trim()) return;
    const k = normalizeName(label);
    if (!byNorm.has(k)) byNorm.set(k, { display: label.trim(), concepts: new Map() });
    const rec = byNorm.get(k);
    if (!rec.concepts.has(concept)) rec.concepts.set(concept, new Set());
    rec.concepts.get(concept).add(role);
  };
  // concept's own identified labels are derived from its IRI's slug tail as well as any reading label
  for (const [iri, labels] of conceptLabels) {
    add(iri.slice(iri.lastIndexOf('/') + 1), iri, 'concept');
    for (const l of labels) add(l, iri, 'concept');
  }
  for (const n of everydayNames) add(n.name, n.conceptIri, 'everydayName');
  const overlaps = [];
  for (const [normalized, rec] of byNorm) {
    if (rec.concepts.size < 2) continue;
    const concepts = [...rec.concepts.keys()].sort();
    const roles = Object.fromEntries(concepts.map((c) => [c, [...rec.concepts.get(c)].sort()]));
    overlaps.push({ name: rec.display, normalized, concepts, roles });
  }
  overlaps.sort((a, b) => a.normalized.localeCompare(b.normalized) || a.concepts.join(',').localeCompare(b.concepts.join(',')));
  return overlaps;
}

// ── READ-ONLY GRAPH OVERLAP CHECK ───────────────────────────────────────────
// The dry-run must list every incoming concept name already used by ANOTHER document, with
// the other document's source identity and title. findOverlaps above only knows the incoming reading;
// this section reads the existing graph through the supported client's `query` (never `update`).

const COUNTS_ZERO = () => ({
  conceptsTotal: 0, conceptsQueried: 0, conceptsSkipped: 0,
  assertionsMatched: 0, otherSources: 0, missingSources: 0, missingTitles: 0, titlesUnavailable: 0,
  queries: 0, rows: 0, malformedRows: 0, truncated: false,
});

/** A report that explicitly says the overlap check could not be completed, never that there were no overlaps. */
export function unavailableOverlapReport(reason, { conceptsTotal = 0, bounds = OVERLAP_BOUNDS } = {}) {
  const why = String(reason || 'existing graph could not be queried');
  return {
    status: 'unavailable',
    complete: false,
    reason: why,
    notice: `OVERLAP CHECK UNAVAILABLE: ${why}`,
    overlaps: null,
    counts: { ...COUNTS_ZERO(), conceptsTotal, conceptsSkipped: conceptsTotal },
    bounds,
  };
}

/** Validate and wrap ONE IRI as a SPARQL IRIREF; rejects injection characters and overlong values. */
function sparqlIriTerm(value, what = 'IRI') {
  if (typeof value !== 'string' || !value || value.length > MAX_IRI_LENGTH || !SPARQL_IRI_RE.test(value)) {
    const shown = typeof value === 'string' ? value.slice(0, 120) : String(value);
    throw new Error(`consolidation-reading: ${what} is not a safe absolute IRI for a graph query: ${JSON.stringify(shown)}`);
  }
  return `<${value}>`;
}

/**
 * SPARQL for existing active assertions whose quoted triple's SUBJECT is one of `conceptIris`, with
 * their provenance candidates (direct prov:wasDerivedFrom, expressedIn passage, run prov:used). Every
 * IRI is validated/encoded and the VALUES list, row result, and LIMIT are bounded.
 */
export function overlapConceptQuery(conceptIris) {
  if (!Array.isArray(conceptIris) || conceptIris.length < 1) {
    throw new Error('consolidation-reading: overlapConceptQuery needs at least one concept IRI');
  }
  if (conceptIris.length > OVERLAP_BOUNDS.conceptsPerQuery) {
    throw new Error(`consolidation-reading: overlapConceptQuery accepts at most ${OVERLAP_BOUNDS.conceptsPerQuery} concepts per query`);
  }
  const values = [...new Set(conceptIris.map((c) => sparqlIriTerm(c, 'concept IRI')))].sort();
  return `SELECT ?assertion ?concept ?passage ?directSource ?used WHERE {\n`
    + `  VALUES ?concept { ${values.join(' ')} }\n`
    + `  ?assertion a <${RS}Assertion> ;\n`
    + `    <${RS}ofRun> ?run ;\n`
    + `    <${RDF}reifies> ?t .\n`
    + `  BIND(SUBJECT(?t) AS ?subject)\n`
    + `  FILTER(?subject = ?concept)\n`
    + `  OPTIONAL { ?assertion <${RS}expressedIn> ?passage }\n`
    + `  OPTIONAL { ?assertion <${PROV}wasDerivedFrom> ?directSource }\n`
    + `  OPTIONAL { ?run <${PROV}used> ?used }\n`
    + `} LIMIT ${OVERLAP_BOUNDS.maxRowsPerQuery + 1}`;
}

/** SPARQL for schema:name titles of at most `titleSourcesPerQuery` source IRIs, safely encoded and bounded. */
export function overlapTitlesQuery(sourceIris) {
  if (!Array.isArray(sourceIris) || sourceIris.length < 1) {
    throw new Error('consolidation-reading: overlapTitlesQuery needs at least one source IRI');
  }
  if (sourceIris.length > OVERLAP_BOUNDS.titleSourcesPerQuery) {
    throw new Error(`consolidation-reading: overlapTitlesQuery accepts at most ${OVERLAP_BOUNDS.titleSourcesPerQuery} sources per query`);
  }
  const values = [...new Set(sourceIris.map((s) => sparqlIriTerm(s, 'source IRI')))].sort();
  return `SELECT ?source ?title WHERE {\n`
    + `  VALUES ?source { ${values.join(' ')} }\n`
    + `  ?source <${SCHEMA_NAME}> ?title\n`
    + `} LIMIT ${OVERLAP_BOUNDS.maxTitleRowsPerQuery + 1}`;
}

function sourceFromPassage(passage) {
  if (typeof passage !== 'string') return null;
  const m = /^(.+)\/block\/\d+$/.exec(passage);
  if (!m) return null;
  const s = m[1];
  return s.length <= MAX_IRI_LENGTH && SPARQL_IRI_RE.test(s) ? s : null;
}

function iriBinding(row, key) {
  const t = row?.[key];
  if (t == null) return { present: false, invalid: false, value: null };
  if (t.type === 'uri' && typeof t.value === 'string' && t.value.length <= MAX_IRI_LENGTH && SPARQL_IRI_RE.test(t.value)) {
    return { present: true, invalid: false, value: t.value };
  }
  return { present: true, invalid: true, value: null };
}

/**
 * Read the existing graph (through `client.query` ONLY) and report every incoming concept slug already
 * asserted by another source document, with that source's identity and its schema:name title.
 *
 * Never writes. Each other source is { source, title, sourceStatus, titleStatus }:
 *   - source present + title present: {source:'…', title:'A real title', sourceStatus:'present', titleStatus:'present'}
 *   - source present + no title:      {source:'…', title:null, sourceStatus:'present', titleStatus:'missing'}
 *   - source unrecoverable:           {source:null, title:null, sourceStatus:'missing', titleStatus:'unknown'}
 *   - title read failed/not checked:  title:null, titleStatus:'unavailable'
 * Titles are never fabricated. A failed/unreadable query yields status 'unavailable' with overlaps:null;
 * any bound/truncation/failed later query yields status 'incomplete' and complete:false with a reason.
 */
export async function queryGraphOverlaps({ client, prepared = null, concepts = null, sourceIri = null } = {}) {
  let rawConcepts = concepts;
  let currentSource = sourceIri;
  if (prepared) {
    if (rawConcepts == null) {
      rawConcepts = Array.isArray(prepared.concepts)
        ? prepared.concepts
        : [...new Set((prepared.assertions || []).map((a) => a?.triple?.subject).filter((s) => typeof s === 'string'))];
    }
    if (currentSource == null) currentSource = prepared.source?.iri ?? null;
  }
  if (!client || typeof client.query !== 'function') {
    return unavailableOverlapReport('overlap check unavailable: no readable graph client is available (graph not configured)', {
      conceptsTotal: Array.isArray(rawConcepts) ? new Set(rawConcepts).size : 0,
    });
  }
  if (rawConcepts == null) rawConcepts = [];
  if (!Array.isArray(rawConcepts)) {
    return unavailableOverlapReport('overlap check unavailable: incoming concepts are not a list');
  }
  const allConcepts = [...new Set(rawConcepts.filter((c) => typeof c === 'string' && c))].sort();
  if (allConcepts.length === 0) {
    return {
      status: 'complete', complete: true, reason: null, notice: null, overlaps: [],
      counts: COUNTS_ZERO(), bounds: OVERLAP_BOUNDS,
    };
  }

  const reasons = [];
  let truncated = false;
  const safeConcepts = [];
  let unsafe = 0;
  for (const c of allConcepts) {
    try { sparqlIriTerm(c, 'concept IRI'); safeConcepts.push(c); } catch { unsafe += 1; }
  }
  if (unsafe > 0) {
    truncated = true;
    reasons.push(`${unsafe} incoming concept IRI(s) are unsafe or overlong for a graph query and were skipped`);
  }
  const boundedConcepts = safeConcepts.slice(0, OVERLAP_BOUNDS.maxConcepts);
  if (safeConcepts.length > boundedConcepts.length) {
    truncated = true;
    reasons.push(`incoming reading has ${safeConcepts.length} concepts; overlap check is bounded to the first ${boundedConcepts.length}`);
  }
  if (boundedConcepts.length === 0) {
    return {
      status: 'incomplete', complete: false,
      reason: reasons.join('; ') || 'overlap check incomplete: no queryable concept IRI',
      notice: `OVERLAP CHECK INCOMPLETE: ${reasons.join('; ') || 'no queryable concept IRI'}`,
      overlaps: [],
      counts: { ...COUNTS_ZERO(), conceptsTotal: allConcepts.length, conceptsSkipped: allConcepts.length, truncated: true },
      bounds: OVERLAP_BOUNDS,
    };
  }

  const records = new Map(boundedConcepts.map((c) => [c, { assertions: new Set(), sources: new Set(), missingSource: false }]));
  const matchedAssertions = new Set();
  let queries = 0;
  let rows = 0;
  let malformedRows = 0;
  let conceptsQueried = 0;
  let anyAssertionQueryOk = false;
  let assertionFailure = null;
  const chunks = [];
  for (let i = 0; i < boundedConcepts.length; i += OVERLAP_BOUNDS.conceptsPerQuery) {
    chunks.push(boundedConcepts.slice(i, i + OVERLAP_BOUNDS.conceptsPerQuery));
  }
  for (const chunk of chunks) {
    let res;
    try { res = await client.query(overlapConceptQuery(chunk)); } catch (e) {
      res = { ok: false, reason: e?.message || String(e) };
    }
    queries += 1;
    if (!res || res.ok !== true || !Array.isArray(res.rows)) {
      assertionFailure = res?.reason || res?.status || 'query returned no result rows';
      reasons.push(`assertion overlap query failed: ${assertionFailure}`);
      break;
    }
    anyAssertionQueryOk = true;
    conceptsQueried += chunk.length;
    rows += res.rows.length;
    if (res.rows.length > OVERLAP_BOUNDS.maxRowsPerQuery) {
      truncated = true;
      reasons.push(`assertion overlap query for ${chunk.length} concept(s) exceeded ${OVERLAP_BOUNDS.maxRowsPerQuery} rows; result is truncated`);
    }
    const chunkSet = new Set(chunk);
    for (const row of res.rows.slice(0, OVERLAP_BOUNDS.maxRowsPerQuery)) {
      const conceptB = iriBinding(row, 'concept');
      const assertionB = iriBinding(row, 'assertion');
      if (!conceptB.present || conceptB.invalid || !chunkSet.has(conceptB.value) || !assertionB.present || assertionB.invalid) {
        malformedRows += 1;
        continue;
      }
      const rec = records.get(conceptB.value);
      rec.assertions.add(assertionB.value);
      matchedAssertions.add(assertionB.value);
      const passageB = iriBinding(row, 'passage');
      const directB = iriBinding(row, 'directSource');
      const usedB = iriBinding(row, 'used');
      if (passageB.invalid || directB.invalid || usedB.invalid) malformedRows += 1;
      const source = directB.value ?? sourceFromPassage(passageB.value) ?? usedB.value ?? null;
      if (source == null) { rec.missingSource = true; continue; }
      if (currentSource != null && source === currentSource) continue;
      rec.sources.add(source);
    }
  }
  if (!anyAssertionQueryOk) {
    const report = unavailableOverlapReport(`overlap check unavailable: ${reasons.join('; ') || 'existing graph query failed'}`, {
      conceptsTotal: allConcepts.length,
    });
    report.counts.queries = queries;
    report.counts.conceptsSkipped = allConcepts.length;
    return report;
  }

  const entries = [];
  for (const [concept, rec] of records) {
    if (rec.sources.size === 0 && !rec.missingSource) continue;
    const slug = concept.startsWith(CONCEPT_PREFIX) ? concept.slice(CONCEPT_PREFIX.length) : concept;
    const sortedSources = [...rec.sources].sort();
    let keptSources = sortedSources;
    let sourcesOmitted = 0;
    if (sortedSources.length > OVERLAP_BOUNDS.maxSourcesPerConcept) {
      keptSources = sortedSources.slice(0, OVERLAP_BOUNDS.maxSourcesPerConcept);
      sourcesOmitted = sortedSources.length - keptSources.length;
      truncated = true;
      reasons.push(`concept ${slug} overlaps ${sortedSources.length} other sources; listing is bounded to ${keptSources.length}`);
    }
    entries.push({
      name: slug,
      slug,
      concept,
      sources: keptSources,
      sourcesOmitted,
      missingSource: rec.missingSource,
    });
  }
  entries.sort((a, b) => a.slug.localeCompare(b.slug) || a.concept.localeCompare(b.concept));

  const allTitleTargets = [...new Set(entries.flatMap((e) => e.sources))].sort();
  const titleTargets = allTitleTargets.slice(0, OVERLAP_BOUNDS.maxTitleSources);
  if (allTitleTargets.length > titleTargets.length) {
    truncated = true;
    reasons.push(`${allTitleTargets.length} other source identities overlap; title lookup is bounded to the first ${titleTargets.length}`);
  }
  const titles = new Map();   // source -> Set(title strings)
  const titleChecked = new Set();
  for (let i = 0; i < titleTargets.length; i += OVERLAP_BOUNDS.titleSourcesPerQuery) {
    const chunk = titleTargets.slice(i, i + OVERLAP_BOUNDS.titleSourcesPerQuery);
    let res;
    try { res = await client.query(overlapTitlesQuery(chunk)); } catch (e) {
      res = { ok: false, reason: e?.message || String(e) };
    }
    queries += 1;
    if (!res || res.ok !== true || !Array.isArray(res.rows)) {
      reasons.push(`title lookup failed: ${res?.reason || res?.status || 'title query returned no result rows'}`);
      break;
    }
    rows += res.rows.length;
    for (const s of chunk) titleChecked.add(s);
    if (res.rows.length > OVERLAP_BOUNDS.maxTitleRowsPerQuery) {
      truncated = true;
      reasons.push(`title lookup exceeded ${OVERLAP_BOUNDS.maxTitleRowsPerQuery} rows; titles are incomplete`);
    }
    const chunkSet = new Set(chunk);
    for (const row of res.rows.slice(0, OVERLAP_BOUNDS.maxTitleRowsPerQuery)) {
      const sourceB = iriBinding(row, 'source');
      if (!sourceB.present || sourceB.invalid || !chunkSet.has(sourceB.value)) { malformedRows += 1; continue; }
      const title = row?.title;
      if (!title || title.type !== 'literal' || typeof title.value !== 'string') { malformedRows += 1; continue; }
      if (!titles.has(sourceB.value)) titles.set(sourceB.value, new Set());
      titles.get(sourceB.value).add(title.value);
    }
  }
  if (malformedRows > 0) {
    reasons.push(`${malformedRows} malformed overlap row(s) were ignored`);
  }

  const overlaps = entries.map((e) => {
    const otherSources = e.sources.map((source) => {
      if (!titleChecked.has(source)) {
        return { source, title: null, sourceStatus: 'present', titleStatus: 'unavailable' };
      }
      const values = [...(titles.get(source) ?? [])].filter((t) => t.trim()).sort((a, b) => a.localeCompare(b));
      return values.length
        ? { source, title: values[0], sourceStatus: 'present', titleStatus: 'present' }
        : { source, title: null, sourceStatus: 'present', titleStatus: 'missing' };
    });
    if (e.missingSource) otherSources.push({ source: null, title: null, sourceStatus: 'missing', titleStatus: 'unknown' });
    return {
      name: e.name,
      slug: e.slug,
      concept: e.concept,
      otherSources,
      ...(e.sourcesOmitted ? { sourcesOmitted: e.sourcesOmitted } : {}),
    };
  });

  const incomplete = truncated || malformedRows > 0 || reasons.length > 0 || conceptsQueried < allConcepts.length;
  const status = incomplete ? 'incomplete' : 'complete';
  const reason = incomplete ? [...new Set(reasons)].join('; ') || 'overlap check is incomplete' : null;
  const counts = {
    ...COUNTS_ZERO(),
    conceptsTotal: allConcepts.length,
    conceptsQueried,
    conceptsSkipped: allConcepts.length - conceptsQueried,
    assertionsMatched: matchedAssertions.size,
    otherSources: overlaps.reduce((n, o) => n + o.otherSources.filter((s) => s.sourceStatus === 'present').length, 0),
    missingSources: overlaps.reduce((n, o) => n + o.otherSources.filter((s) => s.sourceStatus === 'missing').length, 0),
    missingTitles: overlaps.reduce((n, o) => n + o.otherSources.filter((s) => s.titleStatus === 'missing').length, 0),
    titlesUnavailable: overlaps.reduce((n, o) => n + o.otherSources.filter((s) => s.titleStatus === 'unavailable').length, 0),
    queries,
    rows,
    malformedRows,
    truncated,
  };
  return {
    status,
    complete: status === 'complete',
    reason,
    notice: status === 'complete' ? null : `OVERLAP CHECK ${status.toUpperCase()}: ${reason}`,
    overlaps,
    counts,
    bounds: OVERLAP_BOUNDS,
  };
}

/**
 * Prepare assertions/intentions from a process reading and source. Pure: no graph, no I/O.
 * Returns { ok, refused, unmatched, assertions, intentions, canon, intentionsSha256, writeDigests,
 *           writeDigest, counts, links, multiPassage, overSixPassages, overlaps, source, at, run, actor,
 *           chunk, limits }.
 * If ANY sentence is unmatched, ok:false, refused:true, assertions:[], intentions:[], digest null, and
 * `unmatched` lists every one of them. A sentence whose raw span crosses passages keeps `passage` (first)
 * and `lastPassage` (last) explicitly; all crossed passage IRIs are listed in `multiPassage`.
 */
const PAGE_FOOTNOTE = /^\s*\d{1,3}\s+\S/;

/**
 * #2611 — the page-break list (pages.json from pages.py) as character ranges into the source `readPassages` builds.
 * Deleted lines must match the saved page word for word; moved blocks must start with a footnote number. A list that
 * does not fit the saved page is refused, never used to hide text.
 */
function skipRangesFromPages(pages, src) {
  if (pages == null) return [];
  if (!isObj(pages) || !Array.isArray(pages.deleted) || !Array.isArray(pages.moved)
      || !Array.isArray(pages.joins) || !Array.isArray(pages.breaks)) {
    fail('pages list must be a JSON object with breaks, deleted, moved and joins arrays');
  }
  const blocks = Array.isArray(src.blocks) ? src.blocks : blocksOf(src.text ?? '');
  const starts = []; let off = 0;
  for (const b of blocks) { starts.push(off); off += b.length + 1; }
  const lineText = (n) => (Number.isInteger(n) && n >= 1 && n <= blocks.length) ? blocks[n - 1] : null;
  const breakLines = new Set();
  for (const [i, b] of pages.breaks.entries()) {
    if (!b || !Number.isInteger(b.line) || b.line < 1 || b.line > blocks.length || !blocks[b.line - 1].startsWith('\f')) {
      fail(`pages.breaks[${i}] must name a line of the source that starts with a form feed`);
    }
    breakLines.add(b.line);
  }
  const deletedRanges = new Map();
  const deletedLines = new Set();
  for (const [i, d] of pages.deleted.entries()) {
    if (!d || !Number.isInteger(d.line) || typeof d.text !== 'string') fail(`pages.deleted[${i}] needs line and text`);
    const line = lineText(d.line);
    if (line === null) fail(`pages.deleted[${i}] line ${d.line} is not in the source`);
    if (line !== d.text) {
      fail(`pages.deleted[${i}] line ${d.line} does not match the saved page word for word: list says ${JSON.stringify(d.text.slice(0, 80))}, page has ${JSON.stringify(line.slice(0, 80))}`);
    }
    deletedLines.add(d.line);
    if (d.text.length) deletedRanges.set(d.line, [starts[d.line - 1], starts[d.line - 1] + d.text.length]);
  }
  const movedBlocks = [];
  for (const [i, m] of pages.moved.entries()) {
    if (!m || !Number.isInteger(m.from) || !Number.isInteger(m.to) || m.from < 1 || m.to < m.from || m.to > blocks.length) {
      fail(`pages.moved[${i}] needs an in-range from and to`);
    }
    if (!PAGE_FOOTNOTE.test(blocks[m.from - 1])) fail(`pages.moved[${i}] line ${m.from} is not a footnote line`);
    movedBlocks.push({ from: m.from, to: m.to, range: [starts[m.from - 1], starts[m.to - 1] + blocks[m.to - 1].length] });
  }
  // Each join is its own mask: a sentence may step over the lines of ONE listed break, never a collection
  // of unrelated holes. A join with no deleted or moved lines has nothing to step over (the words are already
  // adjacent across the line break) and is left to the exact match.
  const listed = new Set([...deletedLines]);
  for (const m of movedBlocks) for (let line = m.from; line <= m.to; line += 1) listed.add(line);
  for (const line of listed) {
    let lo = line; let hi = line;
    while (listed.has(lo - 1)) lo -= 1;
    while (listed.has(hi + 1)) hi += 1;
    if (![...breakLines].some((b) => b >= lo && b <= hi + 1)) {
      fail(`pages line ${line} is not next to a page break (a deleted or moved line must sit in a break's stretch)`);
    }
  }
  const groups = [];
  for (const [i, j] of pages.joins.entries()) {
    if (!j || !Number.isInteger(j.first) || !Number.isInteger(j.second) || j.first < 1 || j.second <= j.first || j.second > blocks.length) {
      fail(`pages.joins[${i}] needs first < second inside the source`);
    }
    if (![...breakLines].some((b) => b > j.first && b <= j.second)) {
      fail(`pages.joins[${i}] does not cross a listed page break`);
    }
    const ranges = [];
    for (const [line, range] of deletedRanges) if (line > j.first && line < j.second) ranges.push(range);
    for (const m of movedBlocks) if (m.from > j.first && m.to < j.second) ranges.push(m.range);
    if (ranges.length) groups.push(ranges);
  }
  return groups;
}

export function prepareConsolidation({ reading, source, run, actor, at, chunk = 200, pages = null } = {}) {
  if (!isRunIri(run)) fail('run must be a board run IRI (activity/run-<id>) or run/<id>');
  if (typeof actor !== 'string' || !IRI_RE.test(actor)) fail(`actor must be an absolute IRI: ${JSON.stringify(actor)}`);
  if (typeof at !== 'string' || !at.trim()) fail('at must be an ISO timestamp string');
  if (!Number.isInteger(chunk) || chunk < 1) fail('chunk must be a positive integer');
  const src = resolveSource(source);
  const skipGroups = skipRangesFromPages(pages, src);
  const doc = readPassages(src.passages, { skips: skipGroups });
  const norm = normalizeReading(reading);
  const unmatched = [];
  const assertions = [];
  const seen = new Set();
  const ambiguous = [];
  const multiPassage = [];
  let duplicateAssertions = 0;
  let statementsFound = 0;
  const addAssertion = (a) => {
    if (seen.has(a.iri)) { duplicateAssertions += 1; return false; }
    seen.add(a.iri); assertions.push(a); return true;
  };
  for (const s of norm.statements) {
    const hit = placeSentence(doc, s.sentence);
    let wordsMatch = false;
    let spanMask = null;
    if (hit) {
      if (hit.usedSkip) {
        spanMask = hit.maskRanges.map(([a, b]) => [a - hit.from, b - hit.from]);
        wordsMatch = spanMask.length > 0 && sameWords(s.sentence, hit.span, { mask: spanMask });
      } else {
        wordsMatch = sameWords(s.sentence, hit.span);
      }
    }
    if (!hit || !wordsMatch) {
      unmatched.push({ concept: s.conceptIri, sentence: s.sentence, reason: 'sentence not found word-for-word in the source' });
      continue;
    }
    statementsFound += 1;
    if (hit.times > 1) ambiguous.push({ concept: s.conceptIri, sentence: s.sentence, times: hit.times, passage: hit.passage });
    const first = src.passages[hit.index].iri;
    const last = src.passages[hit.lastIndex].iri;
    const crossing = hit.lastIndex !== hit.index;
    const spanPassages = src.passages.slice(hit.index, hit.lastIndex + 1).map((p) => p.iri);
    const triple = { subject: s.conceptIri, predicate: `${SKOS}note`, object: null, literal: s.sentence };
    const assertion = {
      iri: assertionIri(run, triple), type: 'statement', triple, passage: first, span: hit.span,
      ...(spanMask ? { spanMask } : {}),
      ...(crossing ? { lastPassage: last } : {}),
    };
    if (crossing) {
      multiPassage.push({
        concept: s.conceptIri, sentence: s.sentence, passage: first, lastPassage: last,
        passageCount: spanPassages.length, passages: spanPassages, span: hit.span,
        overSix: spanPassages.length - 1 > 6,   // ends more than six passages after the one it starts in
      });
    }
    addAssertion(assertion);
  }
  for (const n of norm.everydayNames) {
    const triple = { subject: n.conceptIri, predicate: `${SKOS}altLabel`, object: null, literal: n.name };
    // a name is NEVER a source quote: no passage, no span; only the source document on prov:wasDerivedFrom
    addAssertion({ iri: assertionIri(run, triple), type: 'everydayName', triple, source: src.iri });
  }
  const overSixPassages = multiPassage.filter((s) => s.overSix);
  const overlaps = findOverlaps(norm);
  const conceptIris = [...new Set([
    ...norm.conceptLabels.keys(),
    ...norm.statements.map((s) => s.conceptIri),
    ...norm.everydayNames.map((n) => n.conceptIri),
  ])].sort();
  const concepts = new Set([...norm.statements.map((s) => s.conceptIri), ...norm.everydayNames.map((n) => n.conceptIri)]).size;
  const candidateAssertions = assertions.length;
  const refused = unmatched.length > 0;
  const counts = {
    concepts,
    statements: norm.statements.length,
    statementsFound,
    statementsUnmatched: unmatched.length,
    everydayNames: norm.everydayNames.length,
    candidateAssertions,
    assertions: refused ? 0 : assertions.length,
    duplicateAssertions,
    statementsWritten: refused ? 0 : assertions.filter((a) => a.type === 'statement').length,
    everydayNamesWritten: refused ? 0 : assertions.filter((a) => a.type === 'everydayName').length,
    overlaps: overlaps.length,
    ambiguousSentences: ambiguous.length,
    linksSkipped: norm.links.total,
    linksByUs: norm.links.byUs,
    multiPassageSentences: multiPassage.length,
    overSixPassages: overSixPassages.length,
    intentions: 0,
  };
  const links = norm.links;
  const base = {
    ok: false, refused: true, refusal: 'unmatched-sentences', run, actor, at, chunk,
    source: { iri: src.iri, passages: src.passages.length },
    links, concepts: conceptIris,
    counts, overlaps, ambiguous, multiPassage, overSixPassages, unmatched,
    assertions: [], intentions: [], canon: [],
    intentionsSha256: null, writeDigests: [], writeDigest: null,
    limits: KNOWN_LIMITS,
  };
  if (unmatched.length) return base;
  const intentions = publishIntentions({
    run, actor, assertions, at, chunk,
    opId: (k) => `urn:ex:op/consolidation-publish-${sha256(`${run} ${k}`).slice(0, 32)}`,
  });
  const canon = intentions.map((i) => canonicalize(i));
  const intentionsSha256 = sha256(JSON.stringify(canon));
  const writeDigests = canon.map((c) => digestOf(c));
  const writeDigest = writeDigests.length === 1 ? writeDigests[0] : sha256(writeDigests.join('\n'));
  counts.intentions = intentions.length;
  return {
    ...base, ok: true, refused: false, refusal: null, assertions, intentions, canon,
    intentionsSha256, writeDigests, writeDigest,
  };
}

const rowKey = (x, s, p, o) => `${x}|${s}|${p}|${o.type === 'literal' ? 'L' : 'U'}:${o.value}`;
const assertionKeyOf = (a) => rowKey(a.iri, a.triple.subject, a.triple.predicate, { type: a.triple.object == null ? 'literal' : 'uri', value: a.triple.object ?? a.triple.literal });

async function q(client, sparql) {
  const r = await client.query(sparql);
  if (!r.ok) throw new Error(`graph query failed: ${r.reason}`);
  return r.rows;
}
async function runState(client, run) {
  const reports = await q(client, `SELECT ?r WHERE { ?r a <${RS}ConsolidationReport> ; <${RS}ofRun> <${run}> }`);
  const active = await q(client, runAssertionsQuery(run, 'reifies'));
  const withdrawn = await q(client, runAssertionsQuery(run, 'withdrawnReifies'));
  return { reports, active, withdrawn };
}
const rowToKey = (r) => rowKey(r.x.value, r.s.value, r.p.value, r.o);
const sortRows = (rows) => [...rows].sort((a, b) => a.x.value.localeCompare(b.x.value) || a.s.value.localeCompare(b.s.value) || a.p.value.localeCompare(b.p.value) || a.o.value.localeCompare(b.o.value));
const chunkRows = (rows, size) => { const out = []; for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size)); return out; };

async function moveRows({ client, run, rows, actor, direction, at, tag }) {
  const sorted = sortRows(rows);
  const moved = [];
  for (const [k, part] of chunkRows(sorted, 200).entries()) {
    const intention = withdrawFromRows({
      run, rows: part, actor, direction, at,
      // Each move is derived from the rows currently on its side. A fresh opId is safe because a retry re-reads
      // the side and only moves what is still there; a deterministic opId could collide after restore/re-withdraw.
      opId: `urn:ex:op/consolidation-${tag}-${sha256(`${run} ${at} ${k} ${crypto.randomUUID()}`).slice(0, 32)}`,
    });
    const out = await client.update(intention);
    moved.push({ rows: part.length, outcome: out.outcome, reason: out.reason ?? null, digest: out.digest ?? null });
    if (out.outcome !== 'APPLIED') return { ok: false, moved, failed: out };
  }
  return { ok: true, moved };
}

async function rollbackActive({ client, run, actor, at }) {
  let st;
  try { st = await runState(client, run); } catch (e) { return { ok: false, moved: 0, left: null, reason: e.message }; }
  if (!st.active.length) return { ok: true, moved: 0, left: 0 };
  const res = await moveRows({ client, run, rows: st.active, actor, direction: 'withdraw', at, tag: 'rollback' });
  let left = null;
  try { left = (await q(client, runAssertionsQuery(run, 'reifies'))).length; } catch { /* unreadable after failure is reported as null */ }
  return { ok: res.ok && left === 0, moved: st.active.length, left, movedChunks: res.moved,
    ...(res.ok ? {} : { reason: `rollback failed: ${res.failed?.outcome} ${res.failed?.reason ?? ''}`.trim() }) };
}

/**
 * Apply a prepared reading through ONLY the supported graph door. Preflight refuses unknown existing
 * run state; exact replays/retries are safe; a mid-publish failure rolls back this run's active
 * assertions and returns the rollback result. Never sends raw SPARQL writes.
 */
export async function applyConsolidation({ client, prepared, at = prepared?.at, chunk = prepared?.chunk } = {}) {
  if (!client || typeof client.query !== 'function' || typeof client.update !== 'function') fail('applyConsolidation needs a graph client');
  if (!prepared?.ok) return { ok: false, outcome: 'REFUSED', reason: prepared?.refusal ?? 'reading was not prepared successfully', rollback: null };
  if (at !== prepared.at || chunk !== prepared.chunk) fail('applyConsolidation must use the same at/chunk the preview hashed');
  const { run, actor, assertions, intentions, canon, intentionsSha256, writeDigests, writeDigest } = prepared;
  const desired = new Map(assertions.map((a) => [a.iri, assertionKeyOf(a)]));
  const expectedReportIris = new Set(intentions.map((i) => i.report.iri));
  let state;
  try { state = await runState(client, run); } catch (e) {
    return { ok: false, outcome: 'UNAVAILABLE', reason: `preflight read failed, nothing sent: ${e.message}`, rollback: null, intentionsSha256, writeDigests, writeDigest };
  }
  // every existing assertion for this run must be one of this exact prepared write, same triple; else refuse before sending anything
  for (const row of [...state.active, ...state.withdrawn]) {
    if (!desired.has(row.x.value) || desired.get(row.x.value) !== rowToKey(row)) {
      return { ok: false, outcome: 'REJECTED', reason: `existing run ${run} holds an assertion this reading did not prepare; refusing to clobber it`, rollback: null, intentionsSha256, writeDigests, writeDigest };
    }
  }
  for (const rr of state.reports) {
    if (!expectedReportIris.has(rr.r.value)) {
      return { ok: false, outcome: 'REJECTED', reason: `existing run ${run} holds report ${rr.r.value} outside this reading's chunks; refusing to clobber it`, rollback: null, intentionsSha256, writeDigests, writeDigest };
    }
  }
  // restore any withdrawn assertions from a previous rolled-back attempt (same exact identities only)
  if (state.withdrawn.length) {
    const rest = await moveRows({ client, run, rows: state.withdrawn, actor, direction: 'restore', at, tag: 'restore' });
    if (!rest.ok) {
      return { ok: false, outcome: 'FAILED', reason: `restoring withdrawn assertions of this run failed: ${rest.failed?.outcome} ${rest.failed?.reason ?? ''}`.trim(), rollback: null, intentionsSha256, writeDigests, writeDigest };
    }
    try { state = await runState(client, run); } catch (e) {
      return { ok: false, outcome: 'UNAVAILABLE', reason: `state read after restore failed: ${e.message}`, rollback: null, intentionsSha256, writeDigests, writeDigest };
    }
  }
  // existing active assertions must be a complete prefix of our chunks, with matching reports (or exactly all desired)
  const chunkIris = intentions.map((i) => new Set(i.assertions.map((a) => a.iri)));
  const activeSet = new Set(state.active.map((r) => r.x.value));
  const reportSet = new Set(state.reports.map((r) => r.r.value));
  let prefix = 0;
  while (prefix < chunkIris.length && [...chunkIris[prefix]].every((iri) => activeSet.has(iri))) prefix += 1;
  const activeIsExactPrefix = activeSet.size === chunkIris.slice(0, prefix).reduce((n, s) => n + s.size, 0)
    && intentions.slice(0, prefix).every((i) => reportSet.has(i.report.iri))
    && intentions.slice(prefix).every((i) => !reportSet.has(i.report.iri));
  if (!activeIsExactPrefix) {
    return { ok: false, outcome: 'REJECTED', reason: `existing run ${run} holds a partial assertion/report state that is not a prefix of this prepared write; refusing to clobber it`, rollback: null, intentionsSha256, writeDigests, writeDigest };
  }
  if (prefix === intentions.length) {
    return { ok: true, outcome: 'APPLIED', alreadyApplied: true, run, actor, at, intentionsSha256, writeDigests, writeDigest,
      written: { intentions: 0, assertions: 0, totalAssertions: assertions.length, alreadyActive: assertions.length },
      actualDigests: [], rollback: null };
  }
  const actualDigests = [];
  let failure = null;
  for (let k = prefix; k < intentions.length; k += 1) {
    let out;
    try { out = await client.update(intentions[k]); } catch (e) {
      out = { outcome: 'UNAVAILABLE', reason: `transport: ${e.message}` };
    }
    if (out.outcome === 'UNKNOWN') {
      try {
        const rec = await client.reconcile(intentions[k]);
        if (rec.outcome === 'APPLIED') out = rec;
      } catch { /* rollback below reads what actually landed */ }
    }
    if (out.outcome !== 'APPLIED') {
      failure = { chunk: k + 1, outcome: out.outcome, reason: out.reason ?? 'write not applied' };
      break;
    }
    actualDigests.push(out.digest ?? null);
  }
  if (failure) {
    const rollback = await rollbackActive({ client, run, actor, at });
    return { ok: false, outcome: 'FAILED', reason: `publish chunk ${failure.chunk} failed: ${failure.outcome} ${failure.reason}`.trim(),
      failure, rollback, intentionsSha256, writeDigests, writeDigest,
      written: { intentions: prefix, assertions: 0, totalAssertions: assertions.length } };
  }
  // verify what landed is exactly what was previewed: all assertions active and expected reports present
  let end;
  try { end = await runState(client, run); } catch (e) {
    const rollback = await rollbackActive({ client, run, actor, at });
    return { ok: false, outcome: 'FAILED', reason: `post-write verification read failed: ${e.message}`, rollback, intentionsSha256, writeDigests, writeDigest };
  }
  const endActive = new Set(end.active.map((r) => r.x.value));
  const endReports = new Set(end.reports.map((r) => r.r.value));
  const exact = end.withdrawn.length === 0 && endActive.size === assertions.length
    && assertions.every((a) => endActive.has(a.iri))
    && endReports.size === intentions.length && intentions.every((i) => endReports.has(i.report.iri));
  if (!exact) {
    const rollback = await rollbackActive({ client, run, actor, at });
    return { ok: false, outcome: 'FAILED', reason: 'post-write verification did not find exactly the previewed assertions/reports; rolled back',
      rollback, intentionsSha256, writeDigests, writeDigest };
  }
  return {
    ok: true, outcome: 'APPLIED', alreadyApplied: false, run, actor, at, intentionsSha256, writeDigests, writeDigest,
    written: { intentions: intentions.length - prefix, assertions: assertions.length, totalAssertions: assertions.length },
    actualDigests, rollback: null,
  };
}

/**
 * Undo a run through the supported `consolidation.withdraw` path only. Moves the whole run's active
 * quoted triples; verifies its listing agrees with its count and that 0 remain active.
 */
export async function undoConsolidation({ client, run, actor, at, chunk = 200 } = {}) {
  if (!client || typeof client.query !== 'function' || typeof client.update !== 'function') fail('undoConsolidation needs a graph client');
  if (!isRunIri(run)) fail('undo needs a board run IRI');
  if (typeof at !== 'string' || !at.trim()) fail('undo needs at');
  const countOf = async () => {
    const rows = await q(client, runAssertionsCountQuery(run, 'reifies'));
    return Number(rows[0]?.n?.value ?? 0);
  };
  const before = await countOf();
  const listing = await q(client, runAssertionsQuery(run, 'reifies'));
  if (listing.length !== before) return { ok: false, outcome: 'FAILED', reason: `listing returned ${listing.length} rows but the run holds ${before} active assertions; nothing moved`, moved: 0 };
  if (!listing.length) return { ok: false, outcome: 'NOTHING', reason: `nothing active to undo for ${run}`, moved: 0 };
  const res = await moveRows({ client, run, rows: listing, actor, direction: 'withdraw', at, tag: 'undo' });
  if (!res.ok) {
    const left = await countOf().catch(() => null);
    return { ok: false, outcome: 'FAILED', reason: `undo failed: ${res.failed?.outcome} ${res.failed?.reason ?? ''}`.trim(), moved: res.moved, left };
  }
  const left = await countOf();
  if (left !== 0) return { ok: false, outcome: 'FAILED', reason: `undo left ${left} active assertions`, moved: before - left, left };
  return { ok: true, outcome: 'WITHDRAWN', run, actor, at, moved: before, leftActive: left, chunks: res.moved };
}
