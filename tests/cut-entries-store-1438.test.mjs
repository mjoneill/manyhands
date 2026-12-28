/**
 * #1438 — ONE NODE PER CUT, ITS ENTRY'S TEXT WRITTEN ONCE, IN THE PRIVATE TEXT GRAPH. Run through the real executor and
 * graph client.
 *
 *   S1  cut.record writes one `scrum:CutEntry` node: whose, from, to, how many turns, and every post and chat message those
 *       turns carried. No text. The same cut recorded twice is refused (fresh subject).
 *   S2  cutentry.write adds the entry's text, as one triple in the private text graph, never reachable through the public
 *       dataset. A second write is PRECONDITION_FAILED and changes nothing: an entry is written once.
 *   S3  A POST TAKEN OUT takes the entry with it: post.redact removes the text of every entry whose cut carried the post,
 *       and leaves the node; chat.redact does the same for a private chat message. An entry that did not carry it keeps
 *       its text.
 *   S4  A POST ALREADY TAKEN OUT: an entry written after a post its cut carried was removed keeps no text (and the node
 *       stays, so the page can say why), in the same update.
 *   S5  REMOVAL (the sweep's kind): entrytext.remove takes the text and marks the node with when and why; a second removal
 *       is PRECONDITION_FAILED; and an entry whose text was removed cannot be written again.
 *   S6  THE STATIC CHECK keeps the entry text predicate inside the private text graph; a cut's IRI and links are checked.
 *
 * Without a python with pyoxigraph the store rows are SKIPPED, and a skip is NOT a pass.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createGraphClient } from '../core/graph-client.mjs';
import { compile, staticCheck } from '../core/graph-compiler.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { chatMessageIntention } from '../core/chat-unit.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const DSID = 's1438-test'; const PERSON = 'https://scrumboard.local/person/'; const NS = 'https://scrumboard.local/ns#';
const ENTITY = 'https://scrumboard.local/entity/'; const PT = 'urn:scrum:private-text'; const CHAT = 'https://scrumboard.local/chat/';
const CUT = 'https://scrumboard.local/cut/';
const iso = () => new Date().toISOString();
let n = 0; const op = (t) => `urn:ex:op/s1438/${t}-${process.pid}-${Date.now()}-${++n}`;
const ANY = (pat) => `{ ${pat} } UNION { GRAPH ?g { ${pat} } }`;
const mark = (t) => `heron-quill-${t}-${process.pid}-${Date.now().toString(36)}`;

async function world(body) {
  const store = tmpStore('s1438-');
  const x = await startExecutor({ store, datasetId: DSID, create: true });
  const gc = createGraphClient({ baseUrl: x.baseUrl, expectedDatasetId: DSID });
  const ask = async (path, sparql) => { const r = await fetch(`${x.baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/sparql-query' }, body: sparql }); const t = await r.text(); assert.equal(r.status, 200, t); return JSON.parse(t).results.bindings; };
  const q = (s) => ask('/query', s);
  const pub = (s) => ask('/query?dataset=public', s);
  const holders = async (needle, read = q) => (await read(`SELECT ?g ?s ?p WHERE { { ?s ?p ?o BIND("default" AS ?g) } UNION { GRAPH ?g { ?s ?p ?o } } FILTER(isLiteral(?o) && CONTAINS(STR(?o), ${JSON.stringify(needle)})) }`)).map((b) => `${b.g.value} ${b.s.value} ${b.p.value}`).sort();
  const valuesOf = async (iri, p) => (await q(`SELECT ?o WHERE { ${ANY(`<${iri}> <${p}> ?o`)} }`)).map((b) => b.o.value).sort();
  const importPost = async (id, text) => { const r = await gc.update({ kind: 'post.import', opId: op(`post-${id}`), actor: `${PERSON}board`, post: { id, body: text, author: 'ann', createdAt: iso(), attachedTo: null, mentions: [], postSeq: ++n } }); assert.equal(r.outcome, 'APPLIED', JSON.stringify(r).slice(0, 300)); };
  const redactPost = (id) => gc.update({ kind: 'post.redact', opId: op(`rp-${id}`), actor: `${PERSON}ann`, post: { id }, authorityRef: 'test', occurredAt: iso() });
  const chatMsg = async (id, text) => { const { intention } = chatMessageIntention({ actor: `${PERSON}ann`, id, seat: 'pip', author: 'ann', at: iso(), text }); const r = await gc.update(intention); assert.equal(r.outcome, 'APPLIED', JSON.stringify(r).slice(0, 300)); };
  const redactChat = (id) => gc.update({ kind: 'chat.redact', opId: op(`rc-${id}`), actor: `${PERSON}ann`, chat: { iri: `${CHAT}${id}` }, authorityRef: 'test', occurredAt: iso() });
  const record = (id, { posts = [], chats = [], count = 10 } = {}) => gc.update({ kind: 'cut.record', opId: op(`cut-${id}`), actor: `${PERSON}board`,
    cut: { iri: `${CUT}pip/${id}`, seat: 'pip', from: '2026-12-28T04:00:00.000Z', to: '2026-12-28T04:30:00.000Z', turns: String(count), at: iso(),
      posts: posts.map((p) => `${ENTITY}${p}`), chats: chats.map((c) => `${CHAT}${c}`) } });
  const write = (id, text) => gc.update({ kind: 'cutentry.write', opId: op(`w-${id}`), actor: `${PERSON}pip`, entry: { iri: `${CUT}pip/${id}`, text, at: iso() } });
  const remove = (id, because = 'expired') => gc.update({ kind: 'entrytext.remove', opId: op(`rm-${id}`), actor: `${PERSON}board`, entry: { iri: `${CUT}pip/${id}` }, because });
  try { return await body({ q, pub, holders, valuesOf, importPost, redactPost, chatMsg, redactChat, record, write, remove }); }
  finally { await killExecutor(x); fs.rmSync(store, { recursive: true, force: true }); }
}

test('S1 cut.record writes one node with whose, when, how many and what it carried, and no text; twice is refused', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    await w.importPost('p1', 'a post');
    const r = await w.record('c1', { posts: ['p1'], chats: ['m1'], count: 12 });
    assert.equal(r.outcome, 'APPLIED', JSON.stringify(r).slice(0, 300));
    const C = `${CUT}pip/c1`;
    assert.deepEqual(await w.valuesOf(C, 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'), [`${NS}CutEntry`]);
    assert.deepEqual(await w.valuesOf(C, `${NS}cutOf`), [`${PERSON}pip`]);
    assert.deepEqual(await w.valuesOf(C, `${NS}cutFrom`), ['2026-12-28T04:00:00.000Z']);
    assert.deepEqual(await w.valuesOf(C, `${NS}cutTo`), ['2026-12-28T04:30:00.000Z']);
    assert.deepEqual(await w.valuesOf(C, `${NS}cutTurns`), ['12']);
    assert.deepEqual(await w.valuesOf(C, `${NS}cutHasPost`), [`${ENTITY}p1`]);
    assert.deepEqual(await w.valuesOf(C, `${NS}cutHasChat`), [`${CHAT}m1`]);
    assert.deepEqual(await w.valuesOf(C, `${NS}entryText`), [], 'no text until the entry is written');
    const again = await w.record('c1', { posts: ['p1'] });
    assert.notEqual(again.outcome, 'APPLIED', 'the same cut is recorded once');
  });
});

test('S2 cutentry.write adds the text once, only in the private text graph', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    assert.equal((await w.record('c2')).outcome, 'APPLIED');
    const M = mark('s2');
    const r = await w.write('c2', `[{"text":"${M}"}]`);
    assert.equal(r.outcome, 'APPLIED', JSON.stringify(r).slice(0, 300));
    assert.deepEqual(await w.holders(M), [`${PT} ${CUT}pip/c2 ${NS}entryText`], 'held once, in the private text graph');
    assert.equal((await w.pub(`SELECT ?c WHERE { ?c a <${NS}CutEntry> }`)).length, 1, 'CONTROL: the public dataset reaches the node');
    assert.deepEqual(await w.holders(M, w.pub), [], 'and never the text');
    const second = await w.write('c2', '[{"text":"a rewrite"}]');
    assert.equal(second.outcome, 'PRECONDITION_FAILED', 'an entry is written once');
    assert.deepEqual(await w.holders('a rewrite'), []);
    assert.equal((await w.write('nope', '[]')).outcome, 'PRECONDITION_FAILED', 'an entry for a cut never recorded is refused');
  });
});

test('S3 TAKING A POST OR CHAT MESSAGE OUT takes every entry that carried it, and only those', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    await w.importPost('t1', 'the post'); await w.chatMsg('m3', 'a private message');
    const A = mark('s3a'); const B = mark('s3b'); const C = mark('s3c');
    assert.equal((await w.record('a', { posts: ['t1'] })).outcome, 'APPLIED');
    assert.equal((await w.record('b', { chats: ['m3'] })).outcome, 'APPLIED');
    assert.equal((await w.record('c', { posts: [] })).outcome, 'APPLIED');
    for (const [id, m] of [['a', A], ['b', B], ['c', C]]) assert.equal((await w.write(id, m)).outcome, 'APPLIED');
    assert.equal((await w.redactPost('t1')).outcome, 'APPLIED');
    assert.deepEqual(await w.holders(A), [], 'the entry that carried the post loses its text');
    assert.deepEqual(await w.valuesOf(`${CUT}pip/a`, `${NS}cutHasPost`), [`${ENTITY}t1`], 'its node stays, and still says what it carried');
    assert.equal((await w.holders(B)).length, 1, 'CONTROL: an entry that did not carry it keeps its text');
    assert.equal((await w.redactChat('m3')).outcome, 'APPLIED');
    assert.deepEqual(await w.holders(B), [], 'a private chat message taken out takes its entry too');
    assert.equal((await w.holders(C)).length, 1, 'and the unrelated entry keeps its text');
  });
});

test('S4 A POST ALREADY TAKEN OUT: an entry written after it keeps no text, and its node stays', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    await w.importPost('g1', 'a post that goes');
    assert.equal((await w.record('d', { posts: ['g1'] })).outcome, 'APPLIED');
    assert.equal((await w.redactPost('g1')).outcome, 'APPLIED');
    const M = mark('s4');
    const r = await w.write('d', M);
    assert.notEqual(r.outcome, 'ERROR', JSON.stringify(r).slice(0, 300));
    assert.deepEqual(await w.holders(M), [], 'no text is kept for a cut whose post is already gone');
    assert.deepEqual(await w.valuesOf(`${CUT}pip/d`, `${NS}cutTurns`), ['10'], 'the node stays');
    await w.chatMsg('mg', 'a private message that goes');
    assert.equal((await w.record('dc', { chats: ['mg'] })).outcome, 'APPLIED');
    assert.equal((await w.redactChat('mg')).outcome, 'APPLIED');
    const N = mark('s4c');
    await w.write('dc', N);
    assert.deepEqual(await w.holders(N), [], 'nor for a cut whose private chat message is already gone');
  });
});

test('S5 REMOVAL: the text goes, the node is marked once, and the entry is never written again', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    assert.equal((await w.record('e')).outcome, 'APPLIED');
    const M = mark('s5');
    assert.equal((await w.write('e', M)).outcome, 'APPLIED');
    const r = await w.remove('e');
    assert.equal(r.outcome, 'APPLIED', JSON.stringify(r).slice(0, 300));
    assert.deepEqual(await w.holders(M), []);
    assert.deepEqual(await w.valuesOf(`${CUT}pip/e`, `${NS}textRemovedBecause`), ['expired']);
    assert.equal((await w.valuesOf(`${CUT}pip/e`, `${NS}textRemovedAt`)).length, 1);
    assert.equal((await w.remove('e')).outcome, 'PRECONDITION_FAILED', 'a second removal changes nothing');
    assert.equal((await w.valuesOf(`${CUT}pip/e`, `${NS}textRemovedAt`)).length, 1, 'and adds no second marker');
    assert.equal((await w.write('e', 'written again')).outcome, 'PRECONDITION_FAILED', 'a removed entry is not written again');
  });
});

test('S6 THE STATIC CHECK keeps entry text in the private text graph', () => {
  const w = compile({ kind: 'cutentry.write', opId: op('s6'), actor: `${PERSON}pip`, entry: { iri: `${CUT}pip/s6`, text: 'some text', at: iso() } });
  assert.ok(staticCheck(w.sparql, w.canonical.opId).ok, `CONTROL: the compiler's own output passes: ${JSON.stringify(staticCheck(w.sparql, w.canonical.opId)).slice(0, 300)}`);
  const line = /^( +)\?d_\w+ <https:\/\/scrumboard\.local\/ns#entryText> \?d_\w+ \.$/m;
  const m = w.sparql.match(line);
  assert.ok(m, 'CONTROL: the text line is in the template');
  const moved = w.sparql.replace(`${m[0]}\n`, '').replace(/^INSERT \{\n/m, `INSERT {\n  ${m[0].trim()}\n`);
  assert.notEqual(moved, w.sparql, 'the mutation applied');
  assert.match(staticCheck(moved, w.canonical.opId).errors.join('; '), /private text triple .* is outside GRAPH/);
  const rm = compile({ kind: 'entrytext.remove', opId: op('s6rm'), actor: `${PERSON}board`, entry: { iri: `${CUT}pip/s6` }, because: 'expired' });
  assert.ok(staticCheck(rm.sparql, rm.canonical.opId).ok, 'CONTROL: the removal passes');
  assert.throws(() => compile({ kind: 'cut.record', opId: op('s6c'), actor: `${PERSON}board`, cut: { iri: 'https://scrumboard.local/entity/x', seat: 'pip', from: 'a', to: 'b', turns: '1', at: 'c', posts: [], chats: [] } }), /cut\.iri must be a cut/);
  assert.throws(() => compile({ kind: 'cut.record', opId: op('s6d'), actor: `${PERSON}board`, cut: { iri: `${CUT}pip/y`, seat: 'pip', from: 'a', to: 'b', turns: '1', at: 'c', posts: ['https://scrumboard.local/chat/z'], chats: [] } }), /cut\.posts\[0\] must start with/);
});
