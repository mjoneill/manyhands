/**
 * #2600 slice 1 — the writer for everyday questions: the questions a person might ask that one stored sentence answers.
 *
 * A question is a claim ABOUT ONE SENTENCE CLAIM: <<( <sentence assertion> scrum:answersQuestion "question" )>>, with the
 * source it was read for on prov:wasDerivedFrom, status machine-suggested, and no passage or span. It is a model's
 * suggestion, never the document's words, so nothing here ever stores it as a quote.
 *
 * THE CONTRACT, plainly:
 *   - Input is ONLY { source, questions: [{ parent, ask: [...] }] }. `parent` is the full IRI of a sentence claim.
 *   - Before anything is prepared, each parent is read from the graph. The command REFUSES, listing EVERY problem (never
 *     just the first, never a partial write), when a parent is not a live statement (skos:note), was read in another
 *     source, carries more than MAX_PER_SENTENCE questions, or a question is blank, repeated on its sentence, longer than
 *     MAX_QUESTION_CHARS, or quotes its sentence (QUOTE_WORDS words in a row, word for word).
 *   - The same check is made again INSIDE the write (graph-compiler: consolidation.publish, type question): a parent
 *     withdrawn between this read and the write refuses that write, so no question lands without a live parent.
 *   - Questions get their OWN run, one per document: a loaded document's run cannot be extended (applyConsolidation
 *     refuses any run state it did not prepare). Writing, rollback, resume and undo are consolidation-reading's own.
 *   - Withdrawing a document's load needs no second write: the door reads a question only while its parent is a live
 *     sentence of the same source (core/graph-door.mjs), so the questions go and come back with it.
 */
import crypto from 'node:crypto';
import { canonicalize, digestOf } from './graph-compiler.mjs';
import { publishIntentions, isRunIri } from './concept-publish.mjs';
import { applyConsolidation, undoConsolidation } from './consolidation-reading.mjs';

const ENTITY = 'https://scrumboard.local/';
const RS = 'https://scrumboard.local/ns#';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const SKOS_NOTE = 'http://www.w3.org/2004/02/skos/core#note';
export const ANSWERS_QUESTION = `${RS}answersQuestion`;
export const MAX_PER_SENTENCE = 3;
export const MAX_QUESTION_CHARS = 300;
export const QUOTE_WORDS = 8;
const ASSERTION_RE = /^https:\/\/scrumboard\.local\/assertion\/[A-Za-z0-9_.-]+$/;
const SOURCE_RE = /^https:\/\/scrumboard\.local\/source\/[A-Za-z0-9_.-]+$/;
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fail = (m) => { throw new Error(`question-reading: ${m}`); };
const wordsOf = (s) => String(s).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const squash = (s) => String(s).replace(/\s+/g, ' ').trim();

/** Normalize ONLY { source, questions: [{ parent, ask }] }. Shape errors throw; content problems are refusals later. */
export function normalizeQuestions(input) {
  let raw = input;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch (e) { fail(`questions are not JSON: ${e.message}`); }
  }
  if (!isObj(raw)) fail('questions must be an object { source, questions: [{ parent, ask }] }');
  for (const k of Object.keys(raw)) if (!['source', 'questions'].includes(k)) fail(`unsupported field ${k}`);
  if (typeof raw.source !== 'string' || !SOURCE_RE.test(raw.source)) fail(`source must be a source IRI (${ENTITY}source/…)`);
  if (!Array.isArray(raw.questions) || !raw.questions.length) fail('questions must be a non-empty array');
  const entries = raw.questions.map((e, k) => {
    if (!isObj(e)) fail(`questions[${k}] must be an object { parent, ask }`);
    for (const key of Object.keys(e)) if (!['parent', 'ask'].includes(key)) fail(`questions[${k}].${key}: only parent and ask`);
    if (typeof e.parent !== 'string' || !ASSERTION_RE.test(e.parent)) fail(`questions[${k}].parent must be a sentence claim IRI (${ENTITY}assertion/…)`);
    if (!Array.isArray(e.ask)) fail(`questions[${k}].ask must be an array of strings`);
    e.ask.forEach((q, n) => { if (typeof q !== 'string') fail(`questions[${k}].ask[${n}] must be a string`); });
    return { parent: e.parent, ask: e.ask };
  });
  return { source: raw.source, entries };
}

/** The parents, read once: their kind, their sentence and the block they were read in. Live claims only (rdf:reifies). */
export function parentsQuery(parents) {
  const iris = [...new Set(parents)];
  for (const p of iris) if (!ASSERTION_RE.test(p)) fail(`not a sentence claim IRI: ${JSON.stringify(p)}`);
  return `SELECT ?a ?type ?p ?o ?blk WHERE { VALUES ?a { ${iris.map((x) => `<${x}>`).join(' ')} } `
    + `?a a <${RS}Assertion> ; <${RDF}reifies> ?t . BIND(PREDICATE(?t) AS ?p) BIND(OBJECT(?t) AS ?o) `
    + `OPTIONAL { ?a <${RS}assertionType> ?type } OPTIONAL { ?a <${RS}expressedIn> ?blk } }`;
}

/** Rows of parentsQuery → Map parent IRI → { type, predicate, sentence, source }. */
export function parentsOfRows(rows) {
  const m = new Map();
  for (const r of rows || []) {
    const a = r?.a?.value; if (!a || m.has(a)) continue;
    const blk = r?.blk?.value ?? null;
    m.set(a, {
      type: r?.type?.value ?? null, predicate: r?.p?.value ?? null, sentence: r?.o?.value ?? null,
      source: blk ? blk.replace(/\/block\/[^/]+$/, '') : null,
    });
  }
  return m;
}

/** Read the parents through a graph client. */
export async function readParents({ client, parents }) {
  const r = await client.query(parentsQuery(parents));
  if (!r.ok) throw new Error(`question-reading: parent read failed: ${r.reason}`);
  return parentsOfRows(r.rows);
}

/** True when `q` holds QUOTE_WORDS or more of `sentence`'s words in a row, in the same order. */
export function quotesSentence(q, sentence) {
  const a = wordsOf(q); const b = wordsOf(sentence);
  if (a.length < QUOTE_WORDS || b.length < QUOTE_WORDS) return false;
  const grams = new Set();
  for (let i = 0; i + QUOTE_WORDS <= b.length; i++) grams.add(b.slice(i, i + QUOTE_WORDS).join(' '));
  for (let i = 0; i + QUOTE_WORDS <= a.length; i++) if (grams.has(a.slice(i, i + QUOTE_WORDS).join(' '))) return true;
  return false;
}

const questionIri = (run, triple) => `${ENTITY}assertion/${sha256(`${run} ${triple.subject} ${triple.predicate} ${JSON.stringify(triple.literal)}`)}`;

/**
 * Prepare the questions as consolidation.publish intentions applyConsolidation can send. `parents` is readParents' map.
 * Returns the same shape prepareConsolidation does, with `refusals` listing every problem when ok is false.
 */
export function prepareQuestions({ input, parents, run, actor, at, chunk = 200 } = {}) {
  if (!isRunIri(run)) fail('run must be a board run IRI (activity/run-<id>) or run/<id>');
  if (typeof actor !== 'string' || !/^https?:\/\/\S+$/.test(actor)) fail('actor must be an absolute IRI');
  if (typeof at !== 'string' || !at.trim()) fail('at must be an ISO timestamp string');
  if (!(parents instanceof Map)) fail('parents must be the Map readParents returns');
  const norm = normalizeQuestions(input);
  const refusals = [];
  const assertions = [];
  const perParent = new Map();
  for (const e of norm.entries) {
    const par = parents.get(e.parent);
    if (!par) { refusals.push({ parent: e.parent, reason: 'no live sentence claim with this IRI' }); continue; }
    if (par.type !== 'statement' || par.predicate !== SKOS_NOTE || typeof par.sentence !== 'string') {
      refusals.push({ parent: e.parent, reason: 'the parent is not a statement (skos:note)' }); continue;
    }
    if (par.source !== norm.source) {
      refusals.push({ parent: e.parent, reason: `the parent was read in ${par.source ?? 'no source'}, not ${norm.source}` }); continue;
    }
    const seen = perParent.get(e.parent) ?? new Set();
    perParent.set(e.parent, seen);
    for (const raw of e.ask) {
      const q = squash(raw);
      if (!q) { refusals.push({ parent: e.parent, question: raw, reason: 'a blank question' }); continue; }
      const key = wordsOf(q).join(' ');
      if (seen.has(key)) { refusals.push({ parent: e.parent, question: q, reason: 'the same question twice on one sentence' }); continue; }
      seen.add(key);
      if (q.length > MAX_QUESTION_CHARS) { refusals.push({ parent: e.parent, question: q, reason: `longer than ${MAX_QUESTION_CHARS} characters: a question, not a passage` }); continue; }
      if (quotesSentence(q, par.sentence)) { refusals.push({ parent: e.parent, question: q, reason: `quotes its sentence (${QUOTE_WORDS} words in a row)` }); continue; }
      const triple = { subject: e.parent, predicate: ANSWERS_QUESTION, object: null, literal: q };
      assertions.push({ iri: questionIri(run, triple), type: 'question', triple, source: norm.source });
    }
    if (seen.size > MAX_PER_SENTENCE) refusals.push({ parent: e.parent, reason: `${seen.size} questions on one sentence; at most ${MAX_PER_SENTENCE}` });
  }
  const counts = { parents: perParent.size, questions: refusals.length ? 0 : assertions.length, refusals: refusals.length, intentions: 0 };
  const base = { ok: false, refused: true, refusal: 'questions-refused', refusals, run, actor, at, chunk, source: norm.source,
    counts, assertions: [], intentions: [], canon: [], intentionsSha256: null, writeDigests: [], writeDigest: null };
  if (refusals.length) return base;
  if (!assertions.length) return { ...base, refusal: 'no-questions' };
  const intentions = publishIntentions({
    run, actor, assertions, at, chunk,
    opId: (k) => `urn:ex:op/question-publish-${sha256(`${run} ${k}`).slice(0, 32)}`,
  });
  // the LAST write records the finished load: how many questions, for which document. A load stopped before it never
  // has one, so the door keeps the question list off (core/graph-door.mjs, the gate)
  const last = intentions[intentions.length - 1];
  last.report = { ...last.report, questionTotal: assertions.length, questionSource: norm.source };
  const canon = intentions.map((i) => canonicalize(i));
  const writeDigests = canon.map((c) => digestOf(c));
  counts.intentions = intentions.length;
  return {
    ...base, ok: true, refused: false, refusal: null, assertions, intentions, canon,
    intentionsSha256: sha256(JSON.stringify(canon)), writeDigests,
    writeDigest: writeDigests.length === 1 ? writeDigests[0] : sha256(writeDigests.join('\n')),
  };
}

/** Write prepared questions through consolidation-reading's path: same rollback, resume and refusal of foreign run state. */
export const applyQuestions = (args) => applyConsolidation(args);
/** Withdraw one question run through the same supported path. */
export const undoQuestions = (args) => undoConsolidation(args);
