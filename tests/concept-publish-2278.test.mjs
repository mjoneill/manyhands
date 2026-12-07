/**
 * #2278 write slice, step 4: what the concept pass writes, folded across sources. A concept is ONE node (concept/<slug>)
 * whichever sources selected it; the writer turns the pass's measured-ready output into consolidation.publish assertions.
 *
 *   W1  a term with a definition claim writes skos:definition (its text, its passage), and not its context too; one with
 *       only context writes skos:scopeNote; the same text for one concept from two sources is written once, a different text is kept
 *   W2  a relation writes one skos link between concept IRIs, normalized: narrower(a, b) is written as broader(b, a),
 *       exactMatch in one order, so the same link from two sources or two directions is written ONCE
 *   W3  a relation rests on its evidence: the passage is that of the side whose text holds the evidence verbatim; evidence
 *       in neither text, a self-link after folding, a pair typed broader BOTH ways, evidence on a side with no
 *       passage, or a label that is never written (partOf)
 *       is refused and counted, never written
 *   W4  an alias writes variant exactMatch canonical with no passage; a variant equal to its canonical writes nothing
 *   W5  publishIntentions splits the assertions into consolidation.publish intentions of at most `chunk`, each with its own
 *       report under the run and a published count equal to what it carries; together they carry every assertion once
 *   W7  direction: the OBJECT of skos:broader is the more general concept (W3C SKOS); the prompt's broader(A,B) is
 *       written B skos:broader A, narrower(A,B) as A skos:broader B. Pinned on named pairs, not on the module's mapping
 *   W6  a run IRI is a board run (activity/run-<id>) or a run/<id>; anything else is refused
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { consolidationAssertions, publishIntentions } from '../core/concept-publish.mjs';
import { canonicalize } from '../core/graph-compiler.mjs';

const SKOS = 'http://www.w3.org/2004/02/skos/core#';
const C = (s) => `https://scrumboard.local/concept/${s}`;
const P = (n) => `https://scrumboard.local/source/s${n}/block/${n}`;
let n = 0; const mint = () => `https://scrumboard.local/assertion/t-${(n += 1)}`;
const key = (a) => `${a.triple.subject.split('/').pop()} ${a.triple.predicate.slice(SKOS.length)} ${a.triple.object ? a.triple.object.split('/').pop() : JSON.stringify(a.triple.literal)}`;

test('#2278 W1 definitions and scope notes, one node per concept, identical text once', () => {
  const { assertions } = consolidationAssertions({ mint, relations: [], aliases: [], terms: [
    { slug: 'beam-search', definition: { text: 'Beam search keeps the k best partial answers.', passage: P(1) } },
    { slug: 'beam-search', definition: { text: 'Beam search keeps the k best partial answers.', passage: P(2) } },
    { slug: 'beam-search', definition: { text: 'A search that prunes to a fixed width.', passage: P(3) } },
    { slug: 'harness', context: { text: 'The harness wraps the model in tools.', passage: P(4) } },
    { slug: 'nothing' },
    { slug: 'router', definition: { text: 'A router picks the model for a request.', passage: P(5) }, context: { text: 'The router saves money.', passage: P(6) } },
  ] });
  assert.deepEqual(assertions.map(key).sort(), [
    'beam-search definition "A search that prunes to a fixed width."',
    'beam-search definition "Beam search keeps the k best partial answers."',
    'harness scopeNote "The harness wraps the model in tools."',
    'router definition "A router picks the model for a request."',
  ]);
  const d = assertions.find((a) => a.triple.literal === 'Beam search keeps the k best partial answers.');
  assert.equal(d.type, 'definition'); assert.equal(d.passage, P(1)); assert.equal(d.span, d.triple.literal); assert.equal(d.triple.subject, C('beam-search'));
  assert.equal(assertions.find((a) => a.type === 'scopeNote').passage, P(4));
});

const side = (slug, text, p) => ({ slug, text, passage: P(p) });
test('#2278 W2 relations are normalized and written once', () => {
  const { assertions } = consolidationAssertions({ mint, terms: [], aliases: [], relations: [
    { a: side('beam-search', 'Beam search is a kind of tree search.', 1), b: side('tree-search', 'Tree search explores a tree.', 2), label: 'narrower', evidence: 'a kind of tree search' },
    { a: side('tree-search', 'Tree search explores a tree.', 2), b: side('beam-search', 'Beam search is a kind of tree search.', 1), label: 'broader', evidence: 'Tree search explores' },
    { a: side('llm-judge', 'An LLM judge scores answers.', 3), b: side('llm-as-judge', 'LLM as judge scores answers.', 4), label: 'exactMatch', evidence: 'scores answers' },
    { a: side('llm-as-judge', 'LLM as judge scores answers.', 4), b: side('llm-judge', 'An LLM judge scores answers.', 3), label: 'exactMatch', evidence: 'scores answers' },
  ] });
  assert.deepEqual(assertions.map(key).sort(), ['beam-search broader tree-search', 'llm-as-judge exactMatch llm-judge']);
  const r = assertions.find((a) => a.triple.predicate === `${SKOS}broader`);
  assert.equal(r.type, 'relation'); assert.equal(r.triple.subject, C('beam-search')); assert.equal(r.triple.object, C('tree-search'));
  assert.equal(r.span, 'a kind of tree search'); assert.equal(r.passage, P(1), 'the first occurrence wins, with its own evidence and passage');
});

test('#2278 W3 a relation rests on verbatim evidence; self-links and two-way broader are refused', () => {
  const { assertions, refused } = consolidationAssertions({ mint, terms: [], aliases: [], relations: [
    { a: side('x', 'X is a thing.', 1), b: side('y', 'Y holds  many   things.', 2), label: 'broader', evidence: 'many things' },
    { a: side('p', 'P text.', 1), b: side('q', 'Q text.', 2), label: 'broader', evidence: 'not in either' },
    { a: side('agents', 'Agents act.', 1), b: side('agent', 'An agent acts.', 2), label: 'exactMatch', evidence: 'An agent acts' },
    { a: side('m', 'M includes N.', 1), b: side('n', 'N is part of M.', 2), label: 'broader', evidence: 'M includes N' },
    { a: side('n', 'N is part of M.', 2), b: side('m', 'M includes N.', 1), label: 'broader', evidence: 'N is part of M' },
    { a: side('wheel', 'A wheel is part of a car.', 1), b: side('car', 'A car has wheels.', 2), label: 'partOf', evidence: 'part of a car' },
    { a: { slug: 'r', text: 'R is a kind of S.', passage: null }, b: side('s', 'S text.', 2), label: 'broader', evidence: 'a kind of S' },
  ] });
  assert.deepEqual(assertions.map(key), ['y broader x'], 'broader(x, y): x is the more general, so y skos:broader x');
  assert.equal(assertions[0].passage, P(2), 'whitespace-squashed match on the side that holds it');
  assert.deepEqual(refused.map((r) => r.reason).sort(), ['broader both ways', 'broader both ways', 'evidence in neither text', 'label partOf is not written', 'no passage for the evidence', 'self-link after folding']);
});

test('#2278 W4 aliases point a variant at its canonical concept, with no passage', () => {
  const { assertions } = consolidationAssertions({ mint, terms: [], relations: [], aliases: [
    { variant: 'agents', canonical: 'agent' }, { variant: 'the-harness', canonical: 'harness' }, { variant: 'agent', canonical: 'agent' },
  ] });
  assert.deepEqual(assertions.map(key).sort(), ['agents exactMatch agent', 'the-harness exactMatch harness']);
  for (const a of assertions) { assert.equal(a.type, 'alias'); assert.equal(a.passage, undefined); assert.equal(a.span, undefined); }
});

test('#2278 W5 publishIntentions chunks, each one a valid consolidation.publish, every assertion exactly once', () => {
  const { assertions } = consolidationAssertions({ mint, relations: [], aliases: Array.from({ length: 7 }, (_, k) => ({ variant: `v${k}s`, canonical: `v${k}` })), terms: [] });
  const run = 'https://scrumboard.local/run/r1';
  const ints = publishIntentions({ run, actor: 'https://scrumboard.local/person/ada', assertions, at: '2026-12-07T22:00:00.000Z', chunk: 3, opId: (k) => `urn:ex:op/test-${k}` });
  assert.equal(ints.length, 3);
  assert.deepEqual(ints.map((i) => i.assertions.length), [3, 3, 1]);
  assert.deepEqual(ints.map((i) => i.report.iri), [`${run}/consolidation/1`, `${run}/consolidation/2`, `${run}/consolidation/3`]);
  assert.deepEqual(ints.flatMap((i) => i.assertions.map((a) => a.iri)).sort(), assertions.map((a) => a.iri).sort());
  for (const i of ints) { assert.equal(i.report.published, i.assertions.length); assert.doesNotThrow(() => canonicalize(i)); }
});

test('#2278 W6 a run IRI is a board run (activity/run-<id>, what run_create and extraction use) or a run/<id>; anything else is refused', async () => {
  const { isRunIri } = await import('../core/concept-publish.mjs');
  assert.equal(isRunIri('https://scrumboard.local/activity/run-8a2f1c3e-4b5d-4e6f-9a0b-1c2d3e4f5a6b'), true, 'run_create\'s form');
  assert.equal(isRunIri('https://scrumboard.local/activity/run-c4433d94b7a132775f44ef3a445f12f67afd1dbc'), true, 'a claim run\'s form');
  assert.equal(isRunIri('https://scrumboard.local/run/dry-2278'), true);
  for (const bad of ['https://scrumboard.local/activity/op-abc-1', 'https://scrumboard.local/activity/run-', 'https://example.com/run/x', 'https://scrumboard.local/run/a b', 'x https://scrumboard.local/run/a', null]) assert.equal(isRunIri(bad), false, String(bad));
});

// W7 pins the DIRECTION against SKOS itself, not against this module's own mapping (the W2 expectation once encoded the
// same inversion as the code: run-150dd392 wrote all 70 broader links backwards and was withdrawn). W3C SKOS Reference §8:
// `A skos:broader B` means B is the MORE GENERAL concept ("A has broader concept B"). The typing prompt's labels run the
// other way: "broader" (A is a more general idea that includes B), "narrower" (A is a more specific idea within B).
test('#2278 W7 a typed label is written with SKOS\'s direction: the OBJECT of skos:broader is the more general concept', () => {
  const general = (label, a, b) => consolidationAssertions({ mint, terms: [], aliases: [], relations: [
    { a: side(a, `${a} text`, 1), b: side(b, `${b} text`, 2), label, evidence: `${a} text` }] }).assertions[0].triple;
  // the read-back's own pair: the model said broader(ai-agent, generalist-ai-agent), i.e. ai-agent is the more general idea
  const t1 = general('broader', 'ai-agent', 'generalist-ai-agent');
  assert.deepEqual([t1.subject, t1.predicate, t1.object], [C('generalist-ai-agent'), `${SKOS}broader`, C('ai-agent')]);
  // narrower(beam-search, tree-search): beam search is the more specific idea, so its broader concept is tree search
  const t2 = general('narrower', 'beam-search', 'tree-search');
  assert.deepEqual([t2.subject, t2.predicate, t2.object], [C('beam-search'), `${SKOS}broader`, C('tree-search')]);
  for (const [label, a, b] of [['broader', 'routing', 'model-routing'], ['broader', 'workflow', 'workflow-graph']]) {
    const t = general(label, a, b);
    assert.equal(t.object, C(a), `${label}(${a}, ${b}) means ${a} is more general, so ${a} is the OBJECT of skos:broader`);
  }
});
