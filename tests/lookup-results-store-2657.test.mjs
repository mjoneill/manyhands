/**
 * #2657 — WHAT A GUEST'S LOOKUPS RETURNED, THE STORE LAYER. Each result is a `scrum:LookupResult` node in the default graph
 * (whose call, which hop, its size, the posts it held) and its TEXT is one triple in the private text graph
 * (`urn:scrum:private-text`), which the public dataset cannot reach. Run through the real executor and graph client.
 *
 *   L1  WRITE: a call with results writes one node per result, with its call, hop, size and posts; the text is held in exactly
 *       one triple, in the private text graph, and in no other literal (not entityJson); the PUBLIC dataset finds the node and
 *       never the text, however the query is written.
 *   L2  A POST ALREADY TAKEN OUT: a result that holds a redacted post is recorded without its text, in the same update (the
 *       postedText guard's rule); a result beside it that holds a live post keeps its text.
 *   L3  TAKING A POST OUT reaches every kept copy: post.redact removes the text of each result that held the post, and leaves
 *       the node (which still says which post it held), and leaves the text of a result that did not hold it.
 *   L4  REMOVAL (the sweep's kind): lookuptext.remove takes the text, marks the node with when and why, and a second removal
 *       is PRECONDITION_FAILED and adds no second marker; an unknown reason is refused before the store.
 *   L5  A CALL WITHOUT RESULTS canonicalises exactly as before (the same digest), so a retried old row is the same row.
 *   L6  THE SHAPE GUARD: results under another call's IRI, a repeated IRI, or more than the cap are refused and write nothing.
 *   L7  THE STATIC CHECK: a private text triple outside its graph, any other predicate inside it, and a private text predicate
 *       read outside its graph in WHERE are each refused (hand-written updates; the compiler never emits them).
 *   L8  A PRIVATE CHAT MESSAGE TAKEN OUT reaches every kept copy too: chat.redact removes the text of each result that held the
 *       message (the node stays, and says which message), leaves the others; a result recorded after the message was taken
 *       out keeps no text.
 *
 * Without a python with pyoxigraph the store rows are SKIPPED, and a skip is NOT a pass.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createGraphClient } from '../core/graph-client.mjs';
import { compile, staticCheck, MAX_LOOKUP_RESULTS } from '../core/graph-compiler.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { chatMessageIntention } from '../core/chat-unit.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const DSID = 'l2657-test'; const PERSON = 'https://scrumboard.local/person/'; const NS = 'https://scrumboard.local/ns#';
const ENTITY = 'https://scrumboard.local/entity/'; const PT = 'urn:scrum:private-text';
const CALL = 'https://scrumboard.local/model-call/';
const iso = () => new Date().toISOString();
let n = 0; const op = (t) => `urn:ex:op/l2657/${t}-${process.pid}-${Date.now()}-${++n}`;
const ANY = (pat) => `{ ${pat} } UNION { GRAPH ?g { ${pat} } }`;
const mark = (t) => `kestrel-slate-${t}-${process.pid}-${Date.now().toString(36)}`;

const CHAT = 'https://scrumboard.local/chat/';
const result = (callId, k, text, posts = [], chats = []) => ({ iri: `${CALL}${callId}/result/${k}`, index: String(k), hopId: `call_${k}`,
  bytes: String(Buffer.byteLength(text)), posts: posts.map((p) => `${ENTITY}${p}`), ...(chats.length ? { chats: chats.map((c) => `${CHAT}${c}`) } : {}), text });
const callIntention = (id, results) => ({ kind: 'modelcall.create', opId: op(`call-${id}`), actor: `${PERSON}pip`, call: {
  iri: `${CALL}${id}`, agent: 'pip', model: 'm1', calledAt: iso(), cost: '0', producedPost: null, postedText: null,
  requestId: `rq-${id}-aaaaaaaa`, entityJson: '{}', ...(results ? { results } : {}) } });

async function world(body) {
  const store = tmpStore('l2657-');
  const x = await startExecutor({ store, datasetId: DSID, create: true });
  const gc = createGraphClient({ baseUrl: x.baseUrl, expectedDatasetId: DSID });
  const ask = async (path, sparql) => { const r = await fetch(`${x.baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/sparql-query' }, body: sparql }); const t = await r.text(); assert.equal(r.status, 200, t); return JSON.parse(t).results.bindings; };
  const q = (s) => ask('/query', s);
  const pub = (s) => ask('/query?dataset=public', s);
  const holders = async (needle, read = q) => (await read(`SELECT ?g ?s ?p WHERE { { ?s ?p ?o BIND("default" AS ?g) } UNION { GRAPH ?g { ?s ?p ?o } } FILTER(isLiteral(?o) && CONTAINS(STR(?o), ${JSON.stringify(needle)})) }`)).map((b) => `${b.g.value} ${b.s.value} ${b.p.value}`);
  const valuesOf = async (iri, p) => (await q(`SELECT ?o WHERE { ${ANY(`<${iri}> <${p}> ?o`)} }`)).map((b) => b.o.value).sort();
  const typesOf = async (iri) => (await q(`SELECT ?t WHERE { ${ANY(`<${iri}> a ?t`)} }`)).map((b) => b.t.value).sort();
  const triples = async () => (await q('SELECT (COUNT(*) AS ?c) WHERE { ?s ?p ?o }'))[0].c.value;
  const textTriples = async () => (await q(`SELECT (COUNT(*) AS ?c) WHERE { GRAPH <${PT}> { ?s ?p ?o } }`))[0].c.value;
  const importPost = async (id, text) => { const r = await gc.update({ kind: 'post.import', opId: op(`post-${id}`), actor: `${PERSON}board`, post: { id, body: text, author: 'ann', createdAt: iso(), attachedTo: null, mentions: [], postSeq: ++n } }); assert.equal(r.outcome, 'APPLIED', JSON.stringify(r)); };
  const redactPost = (id) => gc.update({ kind: 'post.redact', opId: op(`rp-${id}`), actor: `${PERSON}ann`, post: { id }, authorityRef: 'test', occurredAt: iso() });
  const call = (id, results) => gc.update(callIntention(id, results));
  const chatMsg = async (id, text) => { const { intention } = chatMessageIntention({ actor: `${PERSON}ann`, id, seat: 'pip', author: 'ann', at: iso(), text }); const r = await gc.update(intention); assert.equal(r.outcome, 'APPLIED', JSON.stringify(r).slice(0, 300)); };
  const redactChat = (id) => gc.update({ kind: 'chat.redact', opId: op(`rc-${id}`), actor: `${PERSON}ann`, chat: { iri: `${CHAT}${id}` }, authorityRef: 'test', occurredAt: iso() });
  const remove = (iri, because = 'expired') => gc.update({ kind: 'lookuptext.remove', opId: op('rm'), actor: `${PERSON}board`, result: { iri }, because });
  try { return await body({ q, pub, holders, valuesOf, typesOf, triples, textTriples, importPost, redactPost, chatMsg, redactChat, call, remove }); }
  finally { await killExecutor(x); fs.rmSync(store, { recursive: true, force: true }); }
}

test('L1 WRITE: the node in the default graph, the text in exactly one private triple, never reachable through the public dataset', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    const M = mark('l1');
    const r = await w.call('l1', [result('l1', 0, `{"rows":[{"body":"${M}"}]}`, ['p-a']), result('l1', 1, 'no rows')]);
    assert.equal(r.outcome, 'APPLIED', JSON.stringify(r).slice(0, 300));
    const R0 = `${CALL}l1/result/0`;
    assert.deepEqual(await w.typesOf(R0), [`${NS}LookupResult`]);
    assert.deepEqual(await w.valuesOf(R0, `${NS}resultOf`), [`${CALL}l1`]);
    assert.deepEqual(await w.valuesOf(R0, `${NS}hopIndex`), ['0']);
    assert.deepEqual(await w.valuesOf(R0, `${NS}hopId`), ['call_0']);
    assert.deepEqual(await w.valuesOf(R0, `${NS}resultHasPost`), [`${ENTITY}p-a`]);
    assert.deepEqual(await w.holders(M), [`${PT} ${R0} ${NS}resultText`], 'the text is held once, in the private text graph, and in no other literal');
    // the public dataset: the node is there, the text is not, however it is asked for
    assert.equal((await w.pub(`SELECT ?r WHERE { ?r a <${NS}LookupResult> }`)).length, 2, 'CONTROL: the public dataset does reach the nodes');
    assert.deepEqual(await w.holders(M, w.pub), [], 'no public read finds the text');
    assert.deepEqual(await w.pub(`SELECT ?t WHERE { GRAPH <${PT}> { ?r ?p ?t } }`), [], 'naming the graph does not reach it');
    // FROM is overridden by the public dataset (it reads the default graph whatever is named), so its rows are node facts
    const from = await w.pub(`SELECT ?t FROM <${PT}> WHERE { ?r ?p ?t }`);
    assert.ok(from.length > 0, 'CONTROL: FROM answered, with the default graph');
    assert.ok(!from.some((b) => String(b.t.value).includes(M)), 'and none of its rows is the text');
    assert.deepEqual(await w.pub(`SELECT ?t WHERE { <${R0}> <${NS}resultText> ?t }`), [], 'nor asking for the predicate');
  });
});

test('L2 A POST ALREADY TAKEN OUT: its result is recorded without text; a result holding a live post keeps its text', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    await w.importPost('gone', 'a post that will be taken out');
    await w.importPost('live', 'a post that stays');
    assert.equal((await w.redactPost('gone')).outcome, 'APPLIED');
    const G = mark('l2g'); const L = mark('l2l');
    const r = await w.call('l2', [result('l2', 0, `held ${G}`, ['gone', 'live']), result('l2', 1, `held ${L}`, ['live'])]);
    assert.equal(r.outcome, 'APPLIED', JSON.stringify(r).slice(0, 300));
    assert.deepEqual(await w.holders(G), [], 'a result holding a post already taken out keeps no text');
    assert.deepEqual(await w.typesOf(`${CALL}l2/result/0`), [`${NS}LookupResult`], 'and is still recorded');
    assert.equal((await w.holders(L)).length, 1, 'a result holding only a live post keeps its text');
  });
});

test('L3 TAKING A POST OUT reaches every kept copy, and only those', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    await w.importPost('t1', 'the post');
    const A = mark('l3a'); const B = mark('l3b'); const C = mark('l3c');
    assert.equal((await w.call('l3a', [result('l3a', 0, `first copy ${A}`, ['t1'])])).outcome, 'APPLIED');
    assert.equal((await w.call('l3b', [result('l3b', 0, `second copy ${B}`, ['t1']), result('l3b', 1, `unrelated ${C}`, [])])).outcome, 'APPLIED');
    assert.equal((await w.holders(A)).length + (await w.holders(B)).length, 2, 'CONTROL: both copies are kept before');
    const x = await w.redactPost('t1');
    assert.equal(x.outcome, 'APPLIED', JSON.stringify(x).slice(0, 300));
    assert.deepEqual([...await w.holders(A), ...await w.holders(B)], [], 'neither kept copy survives the redaction');
    assert.deepEqual(await w.valuesOf(`${CALL}l3a/result/0`, `${NS}resultHasPost`), [`${ENTITY}t1`], 'the node stays and still says which post it held');
    assert.equal((await w.holders(C)).length, 1, 'a result that did not hold the post keeps its text');
  });
});

test('L4 REMOVAL: the text goes, the node is marked once with when and why, and a second removal changes nothing', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    const M = mark('l4');
    assert.equal((await w.call('l4', [result('l4', 0, `kept for a week ${M}`)])).outcome, 'APPLIED');
    const R0 = `${CALL}l4/result/0`;
    const x = await w.remove(R0);
    assert.equal(x.outcome, 'APPLIED', JSON.stringify(x).slice(0, 300));
    assert.deepEqual(await w.holders(M), [], 'the text is gone');
    assert.deepEqual(await w.valuesOf(R0, `${NS}textRemovedBecause`), ['expired']);
    assert.equal((await w.valuesOf(R0, `${NS}textRemovedAt`)).length, 1, 'when it was removed');
    assert.deepEqual(await w.valuesOf(R0, `${NS}hopIndex`), ['0'], 'the node is kept');
    const before = await w.triples();
    const again = await w.remove(R0);
    assert.equal(again.outcome, 'PRECONDITION_FAILED', JSON.stringify(again).slice(0, 300));
    assert.equal(await w.triples(), before, 'a second removal writes nothing');
    assert.equal((await w.valuesOf(R0, `${NS}textRemovedAt`)).length, 1, 'and adds no second marker');
    const bad = await w.remove(R0, 'because-i-said-so');
    assert.equal(bad.outcome, 'REJECTED', 'an unknown reason is refused before the store');
  });
});

test('L5 A CALL WITHOUT RESULTS canonicalises exactly as before', () => {
  const i = callIntention('l5');
  const a = compile(i);
  const b = compile({ ...i, call: { ...i.call } });
  assert.equal(a.digest, b.digest);
  assert.ok(!('results' in a.canonical.record.call), 'no results key is added to a record that had none');
  assert.ok(!a.sparql.includes(PT), 'and the update never names the private text graph');
  const withResults = compile(callIntention('l5', [result('l5', 0, 'x')]));
  assert.notEqual(withResults.digest, a.digest, 'CONTROL: results are part of the record when present');
  assert.ok(withResults.sparql.includes(`GRAPH <${PT}>`), 'and their text goes in its own graph');
});

test('L6 THE SHAPE GUARD: results that do not belong to the call, repeat, or exceed the cap are refused', () => {
  assert.throws(() => compile(callIntention('l6', [{ ...result('other', 0, 'x') }])), /must sit under the call/);
  assert.throws(() => compile(callIntention('l6', [result('l6', 0, 'x'), result('l6', 0, 'y')])), /repeated/);
  const many = Array.from({ length: MAX_LOOKUP_RESULTS + 1 }, (_, k) => result('l6', k, 'x'));
  assert.throws(() => compile(callIntention('l6', many)), /at most/);
  assert.doesNotThrow(() => compile(callIntention('l6', many.slice(0, MAX_LOOKUP_RESULTS))), 'CONTROL: the cap itself is accepted');
});

test('L7 THE STATIC CHECK keeps private text in its graph and nothing else there', () => {
  const good = compile(callIntention('l7', [result('l7', 0, 'some text')]));
  assert.ok(staticCheck(good.sparql, good.canonical.opId).ok, 'CONTROL: the compiler\'s own output passes');
  const line = /^( +)\?d_\w+ <https:\/\/scrumboard\.local\/ns#resultText> \?d_\w+ \.$/m;
  const textLine = good.sparql.match(line)[0];
  // moved out of its graph, into the default graph's template
  const moved = good.sparql.replace(`${textLine}\n`, '').replace(/^INSERT \{\n/m, `INSERT {\n${textLine.trim().replace(/^/, '  ')}\n`);
  assert.match(staticCheck(moved, good.canonical.opId).errors.join('; '), /private text triple .* is outside GRAPH/);
  // another predicate inside the private text graph
  const other = good.sparql.replace(textLine, textLine.replace('ns#resultText', 'ns#hopIndex'));
  assert.match(staticCheck(other, good.canonical.opId).errors.join('; '), /only private text predicates sit inside GRAPH/);
  // read outside its graph in WHERE
  const rm = compile({ kind: 'lookuptext.remove', opId: op('l7rm'), actor: `${PERSON}board`, result: { iri: `${CALL}l7/result/0` }, because: 'expired' });
  assert.ok(staticCheck(rm.sparql, rm.canonical.opId).ok, 'CONTROL: the removal passes');
  const leaked = rm.sparql.replace(/GRAPH <urn:scrum:private-text> \{ (<[^>]+> <https:\/\/scrumboard\.local\/ns#resultText> \?xrt \.) \}/, '$1');
  assert.notEqual(leaked, rm.sparql, 'the mutation applied');
  assert.match(staticCheck(leaked, rm.canonical.opId).errors.join('; '), /reads private text predicate .* outside GRAPH/);
});

test('L8 TAKING A PRIVATE CHAT MESSAGE OUT reaches every kept copy of it, and only those', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    const c1 = '11111111-2222-4333-8444-555555555555'; const c2 = '11111111-2222-4333-8444-666666666666';
    await w.chatMsg(c1, 'a private line'); await w.chatMsg(c2, 'another');
    const A = mark('l8a'); const B = mark('l8b'); const C = mark('l8c');
    assert.equal((await w.call('l8a', [result('l8a', 0, `held the line ${A}`, [], [c1]), result('l8a', 1, `held nothing ${B}`)])).outcome, 'APPLIED');
    assert.equal((await w.holders(A)).length, 1, 'CONTROL: the copy is kept before');
    assert.deepEqual(await w.valuesOf(`${CALL}l8a/result/0`, `${NS}resultHasChat`), [`${CHAT}${c1}`]);
    const x = await w.redactChat(c1);
    assert.equal(x.outcome, 'APPLIED', JSON.stringify(x).slice(0, 300));
    assert.deepEqual(await w.holders(A), [], 'the kept copy goes with the message');
    assert.deepEqual(await w.valuesOf(`${CALL}l8a/result/0`, `${NS}resultHasChat`), [`${CHAT}${c1}`], 'the node stays and says which message');
    assert.equal((await w.holders(B)).length, 1, 'a result that did not hold it keeps its text');
    // recorded after the message was taken out: no text, in the same update
    const r = await w.call('l8b', [result('l8b', 0, `late copy ${C}`, [], [c1]), result('l8b', 1, `live one ${C}-live`, [], [c2])]);
    assert.equal(r.outcome, 'APPLIED', JSON.stringify(r).slice(0, 300));
    assert.deepEqual((await w.holders(C)).filter((h) => !h.includes('/l8b/result/1')), [], 'a result holding a message already taken out keeps no text');
    assert.equal((await w.holders(`${C}-live`)).length, 1, 'one holding a live message keeps its text');
  });
});
