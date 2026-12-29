/**
 * #1898 — saving a card must cost OLD lines PLUS NEW lines, never old times new. A save replaces everything the graph holds
 * about the card: one solution per stored line. Every new line used to be its own template triple with its own bound values,
 * so each of them was written again for every stored line: an edit of a card naming 237 others took 4.1 s, and held every
 * other write behind it. The rows count the work the update asks for (solutions x template triples), not the clock, so
 * they give the same answer on a slow machine.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { compile, staticCheck } from '../core/graph-compiler.mjs';
import { cardQuads, priorQuads, cardIriOf } from '../core/cards-graph.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const ACTOR = 'https://scrumboard.local/person/ada';
const BK = '<urn:scrum:bookkeeping:executor>';
let n = 0;
const op = () => `urn:ex:op/card/linear-${process.pid}-${++n}`;
const TARGETS = new Map(Array.from({ length: 200 }, (_, k) => [1000 + k, `t${k}`]));
/** a card whose text names the first `names` targets */
const card = (id, shortId, names, extra = {}) => ({ id, shortId, title: `card ${shortId}`, description: `see ${[...TARGETS.keys()].slice(0, names).map((x) => `#${x}`).join(', ')}.`, column: 'backlog', createdAt: '2026-12-29T10:00:00.000Z', createdBy: 'ada', version: 1, ...extra });
const part = (c, expectedVersion, prior = null) => ({
  iri: cardIriOf(c.id), expectedVersion, version: c.version, quads: cardQuads(c, TARGETS), ...(prior ? { prior: priorQuads(prior, TARGETS) } : {}), json: JSON.stringify(c),
});
const edited = (c) => ({ ...c, title: `${c.title}, edited`, version: c.version + 1 });
const write = (parts) => ({ kind: 'card.write', opId: op(), actor: ACTOR, parts });
const whereOf = (sparql) => sparql.slice(sparql.indexOf('\nWHERE {') + 1);
const templates = (intention) => { const { sparql } = compile(intention); return staticCheck(sparql, intention.opId).triples.filter((t) => !t.row).length; };   // a listed row is counted as a solution, not again here

async function withGraph(name, body) {
  const store = tmpStore(`${name}-`);
  const x = await startExecutor({ store, datasetId: name, create: true });
  try { return await body(createGraphClient({ baseUrl: x.baseUrl, expectedDatasetId: name, timeoutMs: 60000 })); } finally { await killExecutor(x); fs.rmSync(store, { recursive: true, force: true }); }
}
const solutionsOf = async (g, intention) => {
  const r = await g.query(`SELECT (COUNT(*) AS ?n) ${whereOf(compile(intention).sparql)}`);
  assert.ok(r.ok, r.reason); return Number(r.rows[0].n.value);
};
/** every line the graph holds about these cards, as sorted text */
const linesOf = async (g, ids) => {
  const r = await g.query(`SELECT ?s ?p ?o WHERE { ?s ?p ?o . FILTER(${ids.map((i) => `STR(?s) = "${cardIriOf(i)}" || STRSTARTS(STR(?s), "${cardIriOf(i)}/")`).join(' || ')}) }`);
  assert.ok(r.ok, r.reason); return r.rows.map((x) => `<${x.s.value}> <${x.p.value}> ${x.o.value}`).sort();
};
const expected = (cards) => [...new Set(cards.flatMap((c) => cardQuads(c, TARGETS).filter((q) => q[0].value.startsWith(cardIriOf(c.id))).map((q) => `<${q[0].value}> <${q[1].value}> ${q[2].value}`)))].sort();

test('#1898 L1: an edit asks for work that grows with the lines it replaces and writes, not with their product', { skip: SKIP }, async () => {
  await withGraph('linear-l1', async (g) => {
    const work = {};
    for (const names of [50, 200]) {
      const old = card(`c${names}`, names, names);
      assert.equal((await g.update(write([part(old, null)]))).outcome, 'APPLIED');
      const edit = write([part(edited(old), '1', old)]);
      work[names] = (await solutionsOf(g, edit)) * templates(edit);
    }
    // four times the names: about four times the work when it adds, about sixteen when it multiplies
    assert.ok(work[200] <= 6 * work[50], `50 names ask for ${work[50]}, 200 names for ${work[200]}: ${(work[200] / work[50]).toFixed(1)} times as much`);
  });
});

test('#1898 L2: a create that also re-saves the 15 cards it links to adds them up, too', { skip: SKIP }, async () => {
  await withGraph('linear-l2', async (g) => {
    const work = {};
    for (const linked of [5, 15]) {
      const olds = Array.from({ length: linked }, (_, k) => card(`w${linked}x${k}`, linked * 100 + k, 6));
      assert.equal((await g.update(write(olds.map((c) => part(c, null))))).outcome, 'APPLIED');
      const save = write([part(card(`new${linked}`, linked, 15), null), ...olds.map((c) => part(edited(c), '1', c))]);
      work[linked] = (await solutionsOf(g, save)) * templates(save);
    }
    assert.ok(work[15] <= 4.5 * work[5], `5 linked cards ask for ${work[5]}, 15 for ${work[15]}: ${(work[15] / work[5]).toFixed(1)} times as much`);
  });
});

test('#1898 L3: after the edit the graph holds exactly the new card: every new line, no old one, one stamp, one stored copy', { skip: SKIP }, async () => {
  await withGraph('linear-l3', async (g) => {
    const old = card('k1', 1, 120);
    assert.equal((await g.update(write([part(old, null)]))).outcome, 'APPLIED');
    assert.deepEqual(await linesOf(g, ['k1']), expected([old]), 'CONTROL: the create wrote exactly the card');
    const next = { ...card('k1', 1, 40), title: 'fewer names; "quoted", with\na new line and é', version: 2 };
    assert.equal((await g.update(write([part(next, '1', old)]))).outcome, 'APPLIED');
    assert.deepEqual(await linesOf(g, ['k1']), expected([next]));
    const bk = await g.query(`SELECT ?p ?o WHERE { GRAPH ${BK} { <${cardIriOf('k1')}> ?p ?o } }`);
    const of = (end) => bk.rows.filter((r) => r.p.value.endsWith(end)).map((r) => r.o.value);
    assert.deepEqual(of('urn:ex:ver'), ['2']);
    assert.deepEqual(of('entityJson'), [JSON.stringify(next)], 'the stored copy is the card, byte for byte');
    assert.equal(of('recordedBy').length, 1);
    // the index of which card names which: the 40 of the new text, none of the 80 that left it
    const names = await g.query(`SELECT ?n WHERE { GRAPH ${BK} { ?c ?p ?n . FILTER(STRENDS(STR(?p), "namesShortId") && STRENDS(STR(?c), "/k1")) } }`);
    assert.deepEqual(names.rows.map((r) => Number(r.n.value)).sort((a, b) => a - b), Array.from({ length: 40 }, (_, k) => 1000 + k));
  });
});

test('#1898 L4: a refused edit (someone else saved first) writes and removes nothing', { skip: SKIP }, async () => {
  await withGraph('linear-l4', async (g) => {
    const old = card('k1', 1, 30);
    assert.equal((await g.update(write([part(old, null)]))).outcome, 'APPLIED');
    const second = edited(old);
    assert.equal((await g.update(write([part(second, '1', old)]))).outcome, 'APPLIED');
    const before = await linesOf(g, ['k1']);
    const late = await g.update(write([part({ ...card('k1', 1, 60), title: 'too late', version: 2 }, '1', old)]));
    assert.equal(late.outcome, 'PRECONDITION_FAILED');
    assert.deepEqual(await linesOf(g, ['k1']), before);
    assert.deepEqual(before, expected([second]), 'CONTROL: what is held is the second save');
  });
});

/** the lines an update removes and the lines it writes, read from its own solutions: the graph's order of applying them cannot hide a clash */
const plannedLines = async (g, intention) => {
  const r = await g.query(`SELECT ?d_xs ?d_xp ?d_xo ?d_xbs ?d_xbp ?d_xbo ?d_xis ?d_xip ?d_xio ?d_xns ?d_xnp ?d_xno ${whereOf(compile(intention).sparql)}`);
  assert.ok(r.ok, r.reason);
  const of = (x) => r.rows.filter((b) => b[`d_${x}s`]).map((b) => ['s', 'p', 'o'].map((t) => { const v = b[`d_${x}${t}`]; return `${v.type} ${v.value} ${v.datatype ?? ''}`; }).join(' | '));
  return { removed: [...of('x'), ...of('xb')], written: new Set([...of('xi'), ...of('xn')]) };
};

test('#1898 L7: no line is both removed and written, so the order the graph applies them in cannot lose one', { skip: SKIP }, async () => {
  await withGraph('linear-l7', async (g) => {
    const old = card('k1', 1, 12, { labels: ['a', 'b'], blockers: [{ id: 'b1', reason: 'waits', createdAt: '2026-12-29T10:00:00.000Z' }] });
    assert.equal((await g.update(write([part(old, null)]))).outcome, 'APPLIED');
    for (const [what, next] of [['the same stored copy', { ...part(old, '1', old), version: '2' }], ['an edit', part(edited(old), '1', old)], ['fewer names', part({ ...card('k1', 1, 5), version: 2 }, '1', old)]]) {
      const { removed, written } = await plannedLines(g, write([next]));
      assert.deepEqual(removed.filter((l) => written.has(l)), [], `${what}: nothing on both lists`);
      assert.ok(removed.length >= 1 && written.size > 20, `CONTROL (${what}): both lists were read: ${removed.length} removed, ${written.size} written`);
    }
  });
});

test('#1898 L6: a card saved again with the same stored copy (only its version moves) keeps every line and that copy', { skip: SKIP }, async () => {
  await withGraph('linear-l6', async (g) => {
    const old = card('k1', 1, 30);
    assert.equal((await g.update(write([part(old, null)]))).outcome, 'APPLIED');
    const again = { ...part(old, '1', old), version: '2' };
    assert.equal((await g.update(write([again]))).outcome, 'APPLIED');
    assert.deepEqual(await linesOf(g, ['k1']), expected([old]));
    const bk = await g.query(`SELECT ?p ?o WHERE { GRAPH ${BK} { <${cardIriOf('k1')}> ?p ?o } }`);
    const of = (end) => bk.rows.filter((r) => r.p.value.endsWith(end)).map((r) => r.o.value);
    assert.deepEqual(of('entityJson'), [JSON.stringify(old)]);
    assert.deepEqual(of('urn:ex:ver'), ['2']);
    const names = await g.query(`SELECT ?n WHERE { GRAPH ${BK} { ?c ?p ?n . FILTER(STRENDS(STR(?p), "namesShortId") && STRENDS(STR(?c), "/k1")) } }`);
    assert.equal(names.rows.length, 30);
  });
});

test('#1898 L8: a save of 16 cards where ONE lost the race changes none of the 16, and the same save goes through once that one is current', { skip: SKIP }, async () => {
  await withGraph('linear-l8', async (g) => {
    const olds = Array.from({ length: 15 }, (_, k) => card(`w${k}`, 100 + k, 4));
    assert.equal((await g.update(write(olds.map((c) => part(c, null))))).outcome, 'APPLIED');
    const moved = edited(olds[9]);
    assert.equal((await g.update(write([part(moved, '1', olds[9])]))).outcome, 'APPLIED');
    const ids = ['new', ...olds.map((c) => c.id)], fresh = card('new', 1, 15);
    const stamps = async () => (await g.query(`SELECT ?s ?p ?o WHERE { GRAPH ${BK} { ?s ?p ?o . FILTER(${ids.map((i) => `STR(?s) = "${cardIriOf(i)}"`).join(' || ')}) } }`)).rows.map((r) => `${r.s.value} ${r.p.value} ${r.o.value}`).sort();
    const before = [await linesOf(g, ids), await stamps()];
    const late = await g.update(write([part(fresh, null), ...olds.map((c) => part(edited(c), '1', c))]));
    assert.equal(late.outcome, 'PRECONDITION_FAILED');
    assert.deepEqual([await linesOf(g, ids), await stamps()], before, 'none of the 16 changed, and the new card is not there');
    const now = olds.map((c) => (c.id === moved.id ? moved : c));
    assert.equal((await g.update(write([part(fresh, null), ...now.map((c) => part(edited(c), String(c.version), c))]))).outcome, 'APPLIED');
    assert.deepEqual(await linesOf(g, ids), expected([fresh, ...now.map(edited)]), 'CONTROL: with every card current, all 16 are saved');
  });
});

test('#1898 L5: the lists of new lines are checked like the templates were: a line in the wrong graph is refused', () => {
  const intention = write([part(card('k1', 1, 3), null)]);
  const { sparql } = compile(intention);
  assert.ok(staticCheck(sparql, intention.opId).ok, 'CONTROL: the compiled update passes');
  const swap = (from, to) => { assert.equal(sparql.split(from).length, 2, `CONTROL: ${from} appears once`); return staticCheck(sparql.replace(from, to), intention.opId); };
  const I = `<${cardIriOf('k1')}>`;
  const bad = swap('VALUES (?xis ?xip ?xio) {\n', `VALUES (?xis ?xip ?xio) {\n      (${I} <urn:ex:ver> "7"^^<http://www.w3.org/2001/XMLSchema#integer>)\n`);
  assert.ok(!bad.ok && bad.errors.some((e) => /bookkeeping/.test(e)), 'a version stamp among the card\'s own lines');
  const bad2 = swap('VALUES (?xns ?xnp ?xno) {\n', `VALUES (?xns ?xnp ?xno) {\n      (${I} <https://schema.org/name> "x")\n`);
  assert.ok(!bad2.ok && bad2.errors.some((e) => /bookkeeping only/.test(e)), 'a card\'s own line among the bookkeeping');
  const bySubject = swap('VALUES (?xis ?xip ?xio) {\n', 'VALUES (?xis ?xip ?xio) {\n      (<urn:ex:op/another> <https://schema.org/name> "x")\n');
  assert.ok(!bySubject.ok && bySubject.errors.some((e) => /INSERT rows: bookkeeping triple/.test(e)), 'a line about a bookkeeping subject among the card\'s own lines');
  const receipt = swap('VALUES (?xns ?xnp ?xno) {\n', `VALUES (?xns ?xnp ?xno) {\n      (<${intention.opId}> <urn:ex:outcome> <urn:ex:APPLIED>)\n`);
  assert.ok(!receipt.ok && receipt.errors.some((e) => /receipt or marker/.test(e)), 'the write\'s own receipt among the rows');
  const bad3 = swap('VALUES (?xis ?xip ?xio) {\n', 'VALUES (?xis ?xip ?xio) {\n      (?s <https://schema.org/name> "x")\n');
  assert.ok(!bad3.ok, 'a line that is not three plain terms');
});
