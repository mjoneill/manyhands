/**
 * #2278 write slice, step 1: SKOS predicates join the registry SCOPED to the consolidation pass, and the extractor never
 * sees them. Why (PO, 2026-12-07): the registry is IN the extractor's prompt (#1844), and a vocabulary shift would move H,
 * the one extractor number the room has. So a scoped predicate is readable and governable like any other, and the
 * extractor's registry is built from UNSCOPED entries only.
 *
 *   P1  extractorRegistry keeps the names of unscoped entries only
 *   P2  the extractor's system prompt is BYTE-IDENTICAL with and without scoped SKOS entries registered; CONTROL: an
 *       unscoped addition does change it, so the comparison can fail
 *   P3  POST /api/predicates takes skos:<term> with scope "consolidation" and the list returns the scope; an unknown scope
 *       is refused; a skos: term WITHOUT a scope is refused (registering one unscoped would reach the extractor)
 *   P4  a re-register that omits scope keeps the stored scope: a revision of the definition must not unscope a term
 *   P5  POST /api/assert still refuses a skos: predicate, registered or not: consolidation writes go through Assertion
 *       nodes (consolidation.publish), never as bare triples a seat could assert
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractorRegistry, systemPrompt } from '../core/knowledge-extraction.mjs';
import { startRestServer } from './helpers/harness.mjs';

const BASE = [
  { name: 'scrum:relatedTo', definition: 'see also' },
  { name: 'schema:isPartOf', definition: 'belongs to' },
];
const SKOS = [
  { name: 'skos:broader', definition: 'more general', scope: 'consolidation' },
  { name: 'skos:definition', definition: 'what it means', scope: 'consolidation' },
];

test('#2278 P1 the extractor registry holds unscoped names only', () => {
  assert.deepEqual([...extractorRegistry([...BASE, ...SKOS])].sort(), ['schema:isPartOf', 'scrum:relatedTo']);
  assert.deepEqual([...extractorRegistry({ predicates: [...BASE, ...SKOS] })].sort(), ['schema:isPartOf', 'scrum:relatedTo']);
  assert.deepEqual([...extractorRegistry([{ name: '' }, { definition: 'x' }, ...BASE])].sort(), ['schema:isPartOf', 'scrum:relatedTo']);
});

test('#2278 P2 the extractor prompt is byte-identical with scoped SKOS registered; an unscoped addition changes it', () => {
  const before = systemPrompt('PROMPT', extractorRegistry(BASE));
  assert.equal(systemPrompt('PROMPT', extractorRegistry([...BASE, ...SKOS])), before);
  assert.notEqual(systemPrompt('PROMPT', extractorRegistry([...BASE, { name: 'scrum:newTerm', definition: 'x' }])), before, 'CONTROL');
});

const post = (base, body) => fetch(`${base}/api/predicates`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const list = async (base) => (await (await fetch(`${base}/api/predicates`)).json());

test('#2278 P3 a skos term registers with scope consolidation; an unknown scope or a missing one is refused', async () => {
  const s = await startRestServer({});
  try {
    const ok = await post(s.baseUrl, { name: 'skos:broader', definition: 'The object is a more general concept.', by: 'ada', scope: 'consolidation' });
    assert.equal(ok.status, 201, await ok.text());
    const got = (await list(s.baseUrl)).find((p) => p.name === 'skos:broader');
    assert.equal(got?.scope, 'consolidation');
    const bad = await post(s.baseUrl, { name: 'skos:narrower', definition: 'x', by: 'ada', scope: 'everything' });
    assert.equal(bad.status, 400); assert.match((await bad.json()).error, /scope/);
    const bare = await post(s.baseUrl, { name: 'skos:narrower', definition: 'The object is a more specific concept.', by: 'ada' });
    assert.equal(bare.status, 400); assert.match((await bare.json()).error, /scope/);
    assert.ok(!(await list(s.baseUrl)).some((p) => p.name === 'skos:narrower'));
    assert.ok(!extractorRegistry(await list(s.baseUrl)).has('skos:broader'), 'the extractor never sees it');
  } finally { await s.stop(); }
});

test('#2278 P4 a revision that omits scope keeps the stored scope', async () => {
  const s = await startRestServer({});
  try {
    assert.equal((await post(s.baseUrl, { name: 'skos:exactMatch', definition: 'Same idea.', by: 'ada', scope: 'consolidation' })).status, 201);
    const rev = await post(s.baseUrl, { name: 'skos:exactMatch', definition: 'The same idea under two names.', by: 'bea' });
    assert.equal(rev.status, 200, await rev.text());
    const got = (await list(s.baseUrl)).find((p) => p.name === 'skos:exactMatch');
    assert.equal(got.scope, 'consolidation'); assert.equal(got.definition, 'The same idea under two names.');
  } finally { await s.stop(); }
});

test('#2278 P5 /api/assert refuses a skos predicate even once it is registered', async () => {
  const s = await startRestServer({});
  try {
    assert.equal((await post(s.baseUrl, { name: 'skos:broader', definition: 'More general.', by: 'ada', scope: 'consolidation' })).status, 201);
    const r = await fetch(`${s.baseUrl}/api/assert`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ by: 'ada', assertions: [{ subject: 'https://scrumboard.local/concept/a', predicate: 'skos:broader', object: 'https://scrumboard.local/concept/b' }] }) });
    assert.equal(r.status, 400); assert.match((await r.json()).error, /prefixed term/);
  } finally { await s.stop(); }
});
