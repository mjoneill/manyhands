/**
 * #2361 — the unknown-term guard refused terms the graph itself writes.
 *
 * `/api/graph/vocabulary` answered ok:false with 18 terms the live graph emits and the guard did not know
 * (scrum:Reaction and its five predicates, scrum:latestFetched*, scrum:withdrawnAt/By/Reifies, scrum:claimKey, …), so a
 * working graph_query naming any of them was refused with UNKNOWN_TERM. The guard's sets are hand-maintained, and
 * the existing drift test walks a FIXTURE's projection, which never emits those kinds.
 *
 * This test walks the WRITERS' own term tables instead, so a term a writer can emit is judged even on a board that
 * has never emitted it yet:
 *   LOGBORN_TERMS       the executor's writer (core/graph-compiler.mjs), every term it can put in a triple
 *   PREDICATE_SOURCE    every predicate the projection names (core/predicate-names.mjs, #875)
 *   TENDING_PREDICATES  the tending projection's shape table
 * Each must be in EXECUTOR_VOCABULARY, the set graph_query on the executor is judged against. Bookkeeping predicates
 * (core/graph-vocab.mjs) live in a named graph the public dataset cannot reach, and stay out on purpose.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LOGBORN_TERMS } from '../core/graph-compiler.mjs';
import { BOOKKEEPING_PREDICATES } from '../core/graph-vocab.mjs';
import { EXECUTOR_VOCABULARY, TENDING_PREDICATES } from '../core/graph-replica.mjs';
import { PREDICATE_SOURCE } from '../core/predicate-names.mjs';

const S = 'https://scrumboard.local/ns#';
const SC = 'https://schema.org/';
const shorten = (v) => (v.startsWith(S) ? `scrum:${v.slice(S.length)}` : v.startsWith(SC) ? `schema:${v.slice(SC.length)}` : null);
const BOOKKEEPING = new Set(BOOKKEEPING_PREDICATES.map((v) => String(v).replace(/^<|>$/g, '')));   // stored as <iri>
const judged = (t) => /^(scrum|schema):/.test(t);

/** The writer terms the guard does not know: the check itself, so the control below can run it on a planted term. */
function undeclared(terms, vocabulary = EXECUTOR_VOCABULARY) {
  return [...new Set(terms)].filter(judged).filter((t) => !vocabulary.has(t)).sort();
}

const logbornTerms = () => Object.values(LOGBORN_TERMS)
  .filter((v) => typeof v === 'string' && !BOOKKEEPING.has(v))
  .map(shorten).filter(Boolean);

test('every term the executor writer can emit is one graph_query accepts', () => {
  const terms = logbornTerms();
  assert.ok(terms.length > 100, `the writer table was read (${terms.length} terms), so the check is not vacuous`);
  assert.deepEqual(undeclared(terms), []);
});

test('every predicate the projection names, and every tending predicate, is one graph_query accepts', () => {
  const named = Object.keys(PREDICATE_SOURCE);
  const tending = Object.keys(TENDING_PREDICATES);
  assert.ok(named.filter(judged).length > 100 && tending.filter(judged).length > 10, 'both tables were read');
  assert.deepEqual(undeclared(named), []);
  assert.deepEqual(undeclared(tending), []);
});

test('the 18 terms the live board emitted on 2026-12-13 and the guard refused are accepted now', () => {
  const live = ['scrum:ConsolidationReport', 'scrum:Reaction', 'scrum:claimKey', 'scrum:latestFetchedAt', 'scrum:latestFetchedBy',
    'scrum:latestFetchedPost', 'scrum:latestFetchedPostAt', 'scrum:latestFetchedSeq', 'scrum:quietAfterMinutes', 'scrum:reactedAt',
    'scrum:reactionEmoji', 'scrum:reactionState', 'scrum:reactionTo', 'scrum:reactor', 'scrum:retrievedBy', 'scrum:withdrawnAt',
    'scrum:withdrawnBy', 'scrum:withdrawnReifies'];
  assert.deepEqual(undeclared(live), []);
});

test('MUTATION CONTROL — a writer term the guard lacks is NAMED by the same check', () => {
  assert.deepEqual(undeclared([...logbornTerms(), 'scrum:neverDeclaredTerm']), ['scrum:neverDeclaredTerm']);
});

test('bookkeeping stays out: scrum:entityJson is written, and is still not a query surface', () => {
  assert.ok(Object.values(LOGBORN_TERMS).includes(`${S}entityJson`), 'the writer does emit it');
  assert.equal(BOOKKEEPING.has(`${S}entityJson`), true, 'it is bookkeeping');
  assert.equal(EXECUTOR_VOCABULARY.has('scrum:entityJson'), false);
});

test('#2600 the question terms are ones graph_query accepts: a direct question query is not refused', async () => {
  const { prepareGraphQuery } = await import('../core/graph-replica.mjs');
  assert.deepEqual(undeclared(['scrum:answersQuestion', 'scrum:questionTotal', 'scrum:questionSource']), []);
  const q = 'SELECT ?claim ?q WHERE { ?claim rdf:reifies ?t . FILTER(PREDICATE(?t) = scrum:answersQuestion) BIND(OBJECT(?t) AS ?q) } LIMIT 5';
  assert.doesNotThrow(() => prepareGraphQuery(q, { vocabulary: EXECUTOR_VOCABULARY }));
  const load = 'SELECT ?run ?n ?src WHERE { ?r scrum:ofRun ?run ; scrum:questionTotal ?n ; scrum:questionSource ?src }';
  assert.doesNotThrow(() => prepareGraphQuery(load, { vocabulary: EXECUTOR_VOCABULARY }));
});
