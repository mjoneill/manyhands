/**
 * #2278 GRAPH mode, steps 0 and 2 of the consolidation pass: the deterministic tier, no model.
 *
 * Measured before building (gold list v1 of 35 taught concepts against 7 extracted sources, 5,871 concepts): 27/35 exist as
 * a concept slug, 28/35 once a leading article and a plural are folded, and 33/35 exist exactly OR inside a longer
 * phrase-concept (`the-task-ledger-containing-facts-guesses-and-plan`). A ">= 2 mentions" floor keeps only 20/35: sources name
 * a term of art once. So the deterministic tier FOLDS and CUTS HEAD TERMS; it never filters by frequency.
 *
 *   F1  foldSlug strips ONE leading article and folds the LAST word's plural; it leaves -ss/-us/-is words, a lone article,
 *       and non-plurals alone
 *   F2  slugOf turns a concept IRI or a free name (a card keyword) into the same folded slug space
 *   H1  headTerms cuts, from a phrase-concept of 3+ words, the longest sub-slugs that stand alone as a concept somewhere,
 *       without overlap (a two-word slug like task-ledger IS the term, so nothing is cut from it)
 *   H2  CONTROL: a phrase with no known sub-slug yields nothing; a known word inside a longer known term is not cut twice
 *   C1  candidateTerms: each source's candidates are its folded slugs plus head terms, where "known" spans ALL sources
 *   A1  aliasGroups: originals that fold to the same slug across sources form one group; a slug alone forms none
 *   S1  connectedShare: a source's concept counts if its folded slug is in ANOTHER source or among the card keywords;
 *       appearing twice in its own source does not count
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foldSlug, slugOf, headTerms, candidateTerms, aliasGroups, connectedShare } from '../core/concept-consolidation.mjs';

const C = 'https://scrumboard.local/concept/';

test('#2278 F1 foldSlug strips one leading article and folds the last word\'s plural', () => {
  const cases = {
    'the-task-ledger': 'task-ledger', 'agents': 'agent', 'an-agent': 'agent', 'a-tool': 'tool',
    'multi-agent-systems': 'multi-agent-system', 'policies': 'policy', 'llms': 'llm', 'keys': 'key',
    'the-progress-ledgers': 'progress-ledger', 'agents-sdk': 'agents-sdk',
    // left alone
    'class': 'class', 'status': 'status', 'analysis': 'analysis', 'the': 'the', 'gpt-4': 'gpt-4', 'react': 'react',
    'the-the-loop': 'the-loop',
    // "A/B test": the 'a' is a letter, not an article, when the next word is a single letter too
    'a-b-test': 'a-b-test', 'a-b-tests': 'a-b-test',
    // ...but before a digit it is still an article
    'the-5-step-plan': '5-step-plan',
  };
  for (const [raw, want] of Object.entries(cases)) assert.equal(foldSlug(raw), want, raw);
});

test('#2278 F2 slugOf maps a concept IRI and a free name into the same folded space', () => {
  assert.equal(slugOf(`${C}the-task-ledger`), 'task-ledger');
  assert.equal(slugOf('Task Ledgers'), 'task-ledger');
  assert.equal(slugOf('Multi-Agent Systems'), 'multi-agent-system');
  assert.equal(slugOf(`${C}caf%C3%A9`), 'caf%C3%A9', 'an encoded slug passes through unchanged: lowercasing its escapes would name a different IRI');
});

test('#2278 H1 headTerms cuts the longest known sub-slugs from a phrase-concept, without overlap', () => {
  const known = new Set(['task-ledger', 'ledger', 'fact', 'plan']);
  assert.deepEqual(headTerms('the-task-ledger-containing-facts-guesses-and-plan', known).sort(), ['fact', 'plan', 'task-ledger']);
  assert.deepEqual(headTerms('rag-over-tool-descriptions-with-tool-registration', new Set(['tool-description'])), ['tool-description'],
    'a plural inside the phrase is folded before matching');
});

test('#2278 H2 CONTROL: no known sub-slug yields nothing; a known word inside a longer match is not cut again', () => {
  assert.deepEqual(headTerms('a-strict-principle-of-maximum-oversight', new Set(['agent'])), []);
  assert.deepEqual(headTerms('the-task-ledger', new Set(['task-ledger', 'ledger'])), [], 'the whole slug is the term itself, not a head term');
  assert.deepEqual(headTerms('update-the-task-ledger-now', new Set(['task-ledger', 'ledger'])), ['task-ledger']);
});

test('#2278 C1 candidateTerms: folded slugs plus head terms, with "known" taken across all sources', () => {
  const sources = {
    s1: [`${C}the-task-ledger-containing-facts`, `${C}agents`],
    s2: [`${C}task-ledgers`, `${C}we`],
  };
  const out = candidateTerms(sources);
  assert.deepEqual([...out.s1].sort(), ['agent', 'task-ledger', 'task-ledger-containing-fact']);
  assert.deepEqual([...out.s2].sort(), ['task-ledger', 'we']);
});

test('#2278 A1 aliasGroups: originals folding to one slug across sources form one group', () => {
  const g = aliasGroups({ s1: [`${C}agents`, `${C}an-agent`], s2: [`${C}agent`], s3: [`${C}orchestrator`] });
  assert.deepEqual(Object.keys(g), ['agent']);
  assert.deepEqual([...g.agent].sort(), ['agent', 'agents', 'an-agent']);
});

test('#2278 S1 connectedShare counts a concept found in ANOTHER source or a card keyword, not its own source twice', () => {
  const selected = { s1: new Set(['task-ledger', 'agent', 'lonely']), s2: new Set(['agent', 'solo']), s3: new Set(['solo-x']) };
  const r = connectedShare(selected, ['Task Ledgers', 'Something Else']);
  assert.deepEqual(r.perSource.s1, { connected: 2, total: 3 }, 'task-ledger via the card keyword, agent via s2');
  assert.deepEqual(r.perSource.s2, { connected: 1, total: 2 });
  assert.deepEqual(r.perSource.s3, { connected: 0, total: 1 });
  assert.deepEqual({ connected: r.connected, total: r.total }, { connected: 3, total: 6 });
  const twice = connectedShare({ s1: new Set(['x']), s2: new Set(['y']) }, []);
  assert.equal(twice.connected, 0);
});
