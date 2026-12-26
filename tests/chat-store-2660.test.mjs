/**
 * #2660 — A GUEST'S PERSONAL CHAT, THE STORE LAYER. A chat message is its own kind (`scrum:ChatMessage`), never a room post:
 * no `schema:Comment` type and no `postSeq`, so every reader that gathers room posts leaves it out without being told to.
 * Its text sits in its own triple (`scrum:chatText`), never inside `entityJson`, so taking it out is one delete. Taking one
 * out is its own record kind (`chat.redact`), with its own marker that is never `RedactedPost`, and it takes the reply text
 * a model-call row kept for it in the same update. Run through the real executor and graph client, with no route in the way.
 *
 *   C1  WRITE: a chat message lands as a ChatMessage with its seat, author and time; it is not a Comment and has no postSeq;
 *       its text is in chatText and in no other literal (entityJson does not carry it).
 *   C2  FRESH: the same IRI written twice is refused the second time (append-only), and nothing changes.
 *   C3  A REPLY SETTLES WHAT IT ANSWERS: a reply names every message it was handed (`answers`), and only messages of its own
 *       chat: naming another seat's message, or one that does not exist, is refused and writes nothing.
 *   C4  AN OUTCOME (silent | failed) names the messages it settles or tried, with no text; any other outcome is refused.
 *   C5  TAKING ONE OUT: chat.redact removes the text and leaves a RedactedChatMessage (never RedactedPost, never a Comment),
 *       keeps who, when and which chat, and removes the postedText of a model call whose producedPost is that message, which
 *       keeps its cost.
 *   C6  THE LATE CALL: a model call recorded AFTER the message was taken out keeps no copy of its text, and is still recorded;
 *       a call for a live chat message keeps its text (the guard is "not taken out", not "never").
 *   C7  THE KINDS DON'T CROSS: post.redact refuses a chat message, chat.redact refuses a room post and an already-redacted
 *       message, and none of the three writes anything.
 *
 * NOT COVERED, by name: the routes and their answers (chat-2660.test.mjs), the physical store rewrite (#1604), a redaction
 * racing a create inside the executor (the guard in the same update is what makes that safe; a race row would be timing-based).
 * Without a python with pyoxigraph the rows are SKIPPED, and a skip is NOT a pass.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createGraphClient } from '../core/graph-client.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const DSID = 'c2660-test'; const PERSON = 'https://scrumboard.local/person/'; const NS = 'https://scrumboard.local/ns#';
const ENTITY = 'https://scrumboard.local/entity/'; const CHAT = 'https://scrumboard.local/chat/';
const SCHEMA_COMMENT = 'https://schema.org/Comment';
const iso = () => new Date().toISOString();
let n = 0; const op = (t) => `urn:ex:op/c2660/${t}-${process.pid}-${Date.now()}-${++n}`;
const ANY = (pat) => `{ ${pat} } UNION { GRAPH ?g { ${pat} } }`;
const mark = (t) => `heron-flint-${t}-${process.pid}-${Date.now().toString(36)}`;

async function world(body) {
  const store = tmpStore('c2660-');
  const x = await startExecutor({ store, datasetId: DSID, create: true });
  const gc = createGraphClient({ baseUrl: x.baseUrl, expectedDatasetId: DSID });
  const q = async (sparql) => { const r = await fetch(`${x.baseUrl}/query`, { method: 'POST', headers: { 'content-type': 'application/sparql-query' }, body: sparql }); const t = await r.text(); assert.equal(r.status, 200, t); return JSON.parse(t).results.bindings; };
  const holders = async (needle) => (await q(`SELECT ?s ?p WHERE { ${ANY(`?s ?p ?o FILTER(isLiteral(?o) && CONTAINS(STR(?o), ${JSON.stringify(needle)}))`)} }`)).map((b) => `${b.s.value} ${b.p.value}`);
  const typesOf = async (iri) => (await q(`SELECT ?t WHERE { ${ANY(`<${iri}> a ?t`)} }`)).map((b) => b.t.value).sort();
  const valuesOf = async (iri, p) => (await q(`SELECT ?o WHERE { ${ANY(`<${iri}> <${p}> ?o`)} }`)).map((b) => b.o.value).sort();
  // the DOMAIN triples (the default graph): a refused write still leaves its receipt in the bookkeeping graph, which is not content
  const triples = async () => (await q('SELECT (COUNT(*) AS ?c) WHERE { ?s ?p ?o }'))[0].c.value;
  const rejected = (r, re, why) => { assert.equal(r.outcome, 'REJECTED', `${why}: ${JSON.stringify(r).slice(0, 300)}`); assert.match(r.reason, re, why); };
  const chat = ({ id, seat = 'pip', author = 'ann', text, answers = [] }) => {
    const iri = `${CHAT}${id}`;
    return gc.update({ kind: 'entity.put', opId: op(`chat-${id}`), actor: `${PERSON}${author}`,
      entity: { kind: 'chat', iri, seat, author, at: iso(), text, answers: answers.map((a) => `${CHAT}${a}`), entityJson: JSON.stringify({ id, seat, author }) } });
  };
  const outcome = ({ id, seat = 'pip', answers, outcome: oc, reason = 'r' }) => gc.update({ kind: 'entity.put', opId: op(`oc-${id}`), actor: `${PERSON}${seat}`,
    entity: { kind: 'chatOutcome', iri: `${CHAT}outcome/${id}`, seat, answers: answers.map((a) => `${CHAT}${a}`), outcome: oc, reason, at: iso(), entityJson: JSON.stringify({ id, outcome: oc }) } });
  const redact = (id) => gc.update({ kind: 'chat.redact', opId: op(`red-${n}`), actor: `${PERSON}ann`, chat: { iri: id.startsWith('https:') ? id : `${CHAT}${id}` }, authorityRef: 'test', occurredAt: iso() });
  const importPost = async (id, text) => { const r = await gc.update({ kind: 'post.import', opId: op(`post-${id}`), actor: `${PERSON}board`, post: { id, body: text, author: 'ann', createdAt: iso(), attachedTo: null, mentions: [], postSeq: ++n } }); assert.equal(r.outcome, 'APPLIED', JSON.stringify(r)); };
  const redactPost = (id) => gc.update({ kind: 'post.redact', opId: op(`rp-${id}`), actor: `${PERSON}ann`, post: { id }, authorityRef: 'test', occurredAt: iso() });
  const call = (id, producedIri, text) => gc.update({ kind: 'modelcall.create', opId: op(`call-${id}`), actor: `${PERSON}pip`, call: { iri: `https://scrumboard.local/model-call/${id}`, agent: 'pip', model: 'm1', calledAt: iso(), cost: '0.25', producedPost: producedIri, postedText: text, requestId: `rq-${id}-aaaaaaaa`, entityJson: '{}' } });
  const costOf = (id) => valuesOf(`https://scrumboard.local/model-call/${id}`, `${NS}cost`);
  try { return await body({ holders, typesOf, valuesOf, triples, rejected, chat, outcome, redact, importPost, redactPost, call, costOf }); }
  finally { await killExecutor(x); fs.rmSync(store, { recursive: true, force: true }); }
}

test('C1 WRITE: a ChatMessage, not a Comment, no postSeq, its text only in chatText', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    const M = mark('c1');
    const r = await w.chat({ id: 'c1', text: `hello ${M}` });
    assert.equal(r.outcome, 'APPLIED', JSON.stringify(r).slice(0, 300));
    const iri = `${CHAT}c1`;
    assert.deepEqual(await w.typesOf(iri), [`${NS}ChatMessage`], 'the one type is ChatMessage: no schema:Comment, which is what room readers gather');
    assert.deepEqual(await w.valuesOf(iri, `${NS}postSeq`), [], 'no postSeq, which is what the room feed and search walk');
    assert.deepEqual(await w.valuesOf(iri, `${NS}chatSeat`), [`${PERSON}pip`]);
    assert.deepEqual(await w.valuesOf(iri, `${NS}chatAuthor`), [`${PERSON}ann`]);
    assert.deepEqual(await w.holders(M), [`${iri} ${NS}chatText`], 'the text is held in exactly one triple, chatText (not entityJson, not schema:text)');
    assert.ok(!(await w.typesOf(iri)).includes(SCHEMA_COMMENT));
  });
});

test('C2 FRESH: the same IRI twice is refused, and nothing changes', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    assert.equal((await w.chat({ id: 'c2', text: 'first' })).outcome, 'APPLIED');
    const before = await w.triples();
    const again = await w.chat({ id: 'c2', text: 'second' });
    assert.notEqual(again.outcome, 'APPLIED', JSON.stringify(again).slice(0, 300));
    assert.equal(await w.triples(), before, 'nothing was written');
    assert.deepEqual(await w.holders('second'), []);
  });
});

test('C3 A REPLY SETTLES WHAT IT ANSWERS, and only messages of its own chat', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    for (const id of ['a1', 'a2', 'a3']) assert.equal((await w.chat({ id, text: `line ${id}` })).outcome, 'APPLIED');
    assert.equal((await w.chat({ id: 'other', seat: 'mo', text: 'another seat\'s chat' })).outcome, 'APPLIED');
    const reply = await w.chat({ id: 'r1', author: 'pip', text: 'one answer to three lines', answers: ['a1', 'a2', 'a3'] });
    assert.equal(reply.outcome, 'APPLIED', JSON.stringify(reply).slice(0, 300));
    assert.deepEqual(await w.valuesOf(`${CHAT}r1`, `${NS}chatAnswers`), ['a1', 'a2', 'a3'].map((a) => `${CHAT}${a}`), 'the reply names all three it was handed');
    const before = await w.triples();
    const cross = await w.chat({ id: 'r2', author: 'pip', text: 'reaching into another chat', answers: ['a1', 'other'] });
    assert.notEqual(cross.outcome, 'APPLIED', 'naming another seat\'s message is refused');
    const ghost = await w.chat({ id: 'r3', author: 'pip', text: 'answering nothing that exists', answers: ['nope'] });
    assert.notEqual(ghost.outcome, 'APPLIED', 'naming a message that does not exist is refused');
    assert.equal(await w.triples(), before, 'and neither refusal wrote anything');
  });
});

test('C4 AN OUTCOME is silent or failed, names what it settles, and carries no text', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    assert.equal((await w.chat({ id: 'b1', text: 'are you there' })).outcome, 'APPLIED');
    const s = await w.outcome({ id: 'o1', answers: ['b1'], outcome: 'silent' });
    assert.equal(s.outcome, 'APPLIED', JSON.stringify(s).slice(0, 300));
    assert.deepEqual(await w.typesOf(`${CHAT}outcome/o1`), [`${NS}ChatOutcome`]);
    assert.deepEqual(await w.valuesOf(`${CHAT}outcome/o1`, `${NS}chatOutcome`), ['silent']);
    assert.deepEqual(await w.valuesOf(`${CHAT}outcome/o1`, `${NS}chatAnswers`), [`${CHAT}b1`]);
    assert.equal((await w.outcome({ id: 'o2', answers: ['b1'], outcome: 'failed', reason: 'model error' })).outcome, 'APPLIED');
    w.rejected(await w.outcome({ id: 'o3', answers: ['b1'], outcome: 'answered' }), /outcome/, 'any other outcome is refused before it reaches the store');
    w.rejected(await w.outcome({ id: 'o4', answers: [], outcome: 'silent' }), /answers/, 'an outcome that settles nothing is refused');
    assert.deepEqual(await w.typesOf(`${CHAT}outcome/o3`), [], 'and wrote nothing');
  });
});

test('C5 TAKING ONE OUT: the text goes, the marker is RedactedChatMessage, and the call\'s copy goes in the same update', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    const M = mark('c5'); const R = mark('c5r');
    assert.equal((await w.chat({ id: 'k1', text: `my key is ${M}` })).outcome, 'APPLIED');
    assert.equal((await w.chat({ id: 'k2', author: 'pip', text: `you said ${R}`, answers: ['k1'] })).outcome, 'APPLIED');
    assert.equal((await w.call('k2c', `${CHAT}k2`, `you said ${R}`)).outcome, 'APPLIED');
    assert.equal((await w.holders(R)).length, 2, 'CONTROL: before, the reply text is in the reply and in its call');
    const x = await w.redact('k2');
    assert.equal(x.outcome, 'APPLIED', JSON.stringify(x).slice(0, 300));
    assert.deepEqual(await w.holders(R), [], 'no triple holds the reply text');
    assert.deepEqual(await w.typesOf(`${CHAT}k2`), [`${NS}RedactedChatMessage`], 'the marker is its own, never RedactedPost and never a Comment');
    assert.deepEqual(await w.valuesOf(`${CHAT}k2`, `${NS}chatSeat`), [`${PERSON}pip`], 'which chat it was in is kept');
    assert.equal((await w.valuesOf(`${CHAT}k2`, `${NS}chatAt`)).length, 1, 'when is kept');
    assert.deepEqual(await w.costOf('k2c'), ['0.25'], 'the call keeps its cost');
    assert.equal((await w.holders(M)).length, 1, 'the OTHER message is untouched: one redaction takes one message');
  });
});

test('C6 THE LATE CALL keeps no copy; a call for a live message keeps its text', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    const M = mark('c6'); const L = mark('c6live');
    assert.equal((await w.chat({ id: 'l1', author: 'pip', text: `late ${M}` })).outcome, 'APPLIED');
    assert.equal((await w.redact('l1')).outcome, 'APPLIED');
    assert.deepEqual(await w.holders(M), [], 'CONTROL: taken out');
    const late = await w.call('l1c', `${CHAT}l1`, `late ${M}`);
    assert.equal(late.outcome, 'APPLIED', 'the late call is recorded: its cost is the budget\'s record');
    assert.deepEqual(await w.costOf('l1c'), ['0.25']);
    assert.deepEqual(await w.holders(M), [], 'but the text did not come back through the call');
    assert.equal((await w.chat({ id: 'l2', author: 'pip', text: `live ${L}` })).outcome, 'APPLIED');
    assert.equal((await w.call('l2c', `${CHAT}l2`, `live ${L}`)).outcome, 'APPLIED');
    assert.equal((await w.holders(L)).length, 2, 'a call for a live message keeps its text (the message and the call)');
  });
});

test('C7 THE KINDS DON\'T CROSS: post.redact refuses a chat message, chat.redact refuses a post and a second redaction', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    const M = mark('c7'); const P = mark('c7post');
    assert.equal((await w.chat({ id: 'x1', text: `chat ${M}` })).outcome, 'APPLIED');
    await w.importPost('x7-post', `room ${P}`);
    const before = await w.triples();
    // a post.redact names a post id; the chat message's IRI is not an entity IRI, so aim it at the id it would have
    assert.notEqual((await w.redactPost('x1')).outcome, 'APPLIED', 'post.redact finds no post at that id');
    w.rejected(await w.redact(`${ENTITY}x7-post`), /chat/, 'chat.redact takes only a chat IRI: a room post\'s IRI is refused');
    assert.equal(await w.triples(), before, 'nothing was written');
    assert.equal((await w.holders(M)).length, 1, 'the chat message is untouched');
    assert.equal((await w.holders(P)).length, 1, 'the post is untouched');
    assert.equal((await w.redact('x1')).outcome, 'APPLIED');
    const again = await w.redact('x1');
    assert.notEqual(again.outcome, 'APPLIED', 'an already-redacted message is refused');
    assert.equal((await w.holders(P)).length, 1, 'the post is still untouched');
  });
});
