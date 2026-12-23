/**
 * #2589 — the real two-document door check: claims written through the graph's own writer (consolidation.publish, slice 1)
 * into a real store, read back with the door's own query, and asked through the built door.
 *
 *   I1  one name in two documents stays two entries: neither shows the other's sentence
 *   I2  an everyday word helps only its own document's entry, and is shown apart from the sentences
 *   I3  an everyday word whose source is not the document the passages are under attaches to nothing
 *   I4  withdrawing the everyday word's run takes the help away
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createGraphClient } from '../core/graph-client.mjs';
import { buildDoor, askDoor, doorClaimsQuery, doorClaimsOfRows } from '../core/graph-door.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
const SKOS = 'http://www.w3.org/2004/02/skos/core#';
const E = 'https://scrumboard.local/';
const ACTOR = `${E}person/ada`;
const uuid = () => crypto.randomUUID();
const C = (slug) => `${E}concept/${slug}`;
const GUIDE = `${E}source/synthetic-guide`;
const PAPER = `${E}source/synthetic-paper`;
const titles = new Map([[GUIDE, 'A synthetic guide'], [PAPER, 'A synthetic paper']]);

const G_REVIEW = 'The review is held at the end of each cycle to inspect the outcome.';
const P_REVIEW = 'A review in this planner checks each subgoal against its output.';
const statement = (concept, text, src, block) => ({
  iri: `${E}assertion/${uuid()}`, type: 'statement',
  triple: { subject: C(concept), predicate: `${SKOS}note`, literal: text }, passage: `${src}/block/${block}`, span: text,
});
const everydayName = (concept, name, source) => ({
  iri: `${E}assertion/${uuid()}`, type: 'everydayName',
  triple: { subject: C(concept), predicate: `${SKOS}altLabel`, literal: name }, source,
});
const publish = (run, assertions) => ({
  kind: 'consolidation.publish', opId: `urn:ex:op/${uuid()}`, actor: ACTOR, run, assertions,
  report: { iri: `${run}/consolidation`, published: assertions.length, at: '2026-12-23T10:00:00.000Z' },
});
const withdraw = (run, assertions) => ({
  kind: 'consolidation.withdraw', opId: `urn:ex:op/${uuid()}`, actor: ACTOR, run, direction: 'withdraw',
  assertions: assertions.map((a) => ({ iri: a.iri, triple: a.triple })), at: '2026-12-23T11:00:00.000Z',
});

let exec; let client; let storeDir;
before(async () => {
  if (SKIP) return;
  storeDir = tmpStore('door-2589-');
  exec = await startExecutor({ store: storeDir, datasetId: 'door-2589', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'door-2589', timeoutMs: 30000 });
});
after(async () => { if (exec) await killExecutor(exec); if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true }); });

const door = async () => {
  const r = await client.query(doorClaimsQuery());
  assert.ok(r.ok, `door query failed: ${r.reason}`);
  return buildDoor({ claims: doorClaimsOfRows(r.rows), titles });
};
const entry = (r, source) => r.ideas.find((i) => i.idea === 'review' && i.source === source);

const sentences = [statement('review', G_REVIEW, GUIDE, 1), statement('review', P_REVIEW, PAPER, 2)];
const demo = everydayName('review', 'demo', GUIDE);
const stray = everydayName('review', 'showcase', `${E}entity/post-synthetic`);
const wordsRun = `${E}run/${uuid()}`;

test('I1 one name in two documents stays two entries, neither showing the other\'s sentence', { skip: SKIP }, async () => {
  assert.equal((await client.update(publish(`${E}run/${uuid()}`, sentences))).outcome, 'APPLIED');
  const r = askDoor(await door(), { q: 'review', qv: null });
  assert.deepEqual(entry(r, 'A synthetic guide')?.from_the_source, [G_REVIEW], JSON.stringify(r.ideas));
  assert.deepEqual(entry(r, 'A synthetic paper')?.from_the_source, [P_REVIEW], JSON.stringify(r.ideas));
});

test('I2 an everyday word helps only its own document\'s entry, shown apart', { skip: SKIP }, async () => {
  const before = askDoor(await door(), { q: 'when is the demo', qv: null });
  assert.equal(before.ideas.length, 0, 'control: nothing holds "demo" yet');
  assert.equal((await client.update(publish(wordsRun, [demo, stray]))).outcome, 'APPLIED');
  const r = askDoor(await door(), { q: 'when is the demo', qv: null });
  const g = entry(r, 'A synthetic guide');
  assert.deepEqual(g?.from_the_source, [G_REVIEW], JSON.stringify(r.ideas));
  assert.deepEqual(g.also_called, ['demo']);
  // #2599: the answer alone leads from the word to its claim, and from the sentence to its claim, by the queries it prints
  const run = async ({ query: text, replace }, name, id) => { const q = await client.query(`PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> PREFIX skos: <http://www.w3.org/2004/02/skos/core#> PREFIX scrum: <https://scrumboard.local/ns#> PREFIX concept: <https://scrumboard.local/concept/> ${text.replace(name, id)}`); assert.ok(replace.startsWith(`${name} with `)); assert.ok(q.ok, JSON.stringify(q)); return q.rows; };
  const words = await run(r.look_up.also_called, 'IDEA', g.id);
  assert.deepEqual(words.filter((x) => x.word.value === 'demo').map((x) => x.claim.value), [demo.iri], JSON.stringify(words));
  // this client refuses a triple as a value (graph_query prints one), so the test leaves that single row out
  const said = await run({ ...r.look_up.claim, query: r.look_up.claim.query.replace('?p ?o }', '?p ?o FILTER(!isTRIPLE(?o)) }') }, 'CLAIM', g.claims[0].claim);
  assert.ok(said.some((x) => x.p.value.endsWith('anchorText') && x.o.value === G_REVIEW), JSON.stringify(said));
  assert.equal(entry(r, 'A synthetic paper'), undefined, 'the other document gets no help');
});

test('I3 an everyday word whose source is not the passages\' document attaches to nothing', { skip: SKIP }, async () => {
  const d = await door();
  const r = askDoor(d, { q: 'showcase', qv: null });
  assert.equal(r.ideas.length, 0, JSON.stringify(r.ideas));
  const both = askDoor(d, { q: 'review', qv: null });
  for (const e of both.ideas) assert.ok(!(e.also_called ?? []).some((x) => x === 'showcase'), JSON.stringify(e));
});

test('I4 withdrawing the everyday word\'s run takes the help away', { skip: SKIP }, async () => {
  assert.equal((await client.update(withdraw(wordsRun, [demo, stray]))).outcome, 'APPLIED');
  const r = askDoor(await door(), { q: 'when is the demo', qv: null });
  assert.equal(r.ideas.length, 0, JSON.stringify(r.ideas));
  const back = askDoor(await door(), { q: 'review', qv: null });
  assert.ok(entry(back, 'A synthetic guide') && entry(back, 'A synthetic paper'), 'the sentences stay');
});
