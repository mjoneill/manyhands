/**
 * #2657 — A GUEST'S LOOKUPS THROUGH THE REAL ROUTE (POST /api/model-calls), with call rows in the graph as in production.
 *
 *   S1  KEPT, PRIVATELY: the text lands once, in the private text graph; not in entityJson, not in the model-call list, not
 *       through the public dataset; a made-up key in it is scrubbed; the posts it held are linked, and an id that is no post
 *       is not.
 *   S2  ONLY A SEAT THE BOARD RUNS: a seat with no agent record keeps nothing, and its call is still recorded.
 *   S3  THE SEAT'S OWN NUMBER: keepDays 0 keeps nothing; the setting is refused outside 0..3650 and reads back.
 *   S4  A REFUSED CALL KEEPS NO COPY: the append-only event log holds no lookup text, only how many. S4b: nor does a
 *       cut-off body that can't be parsed (the scrub needs a parse): for this route only its length is kept.
 *   S5  NO COPY WHERE NOTHING CAN TAKE IT OUT: with call rows in the document, nothing of the lookup text is kept anywhere on
 *       disk, and the call is still recorded.
 *   S6  THE SEAT'S OWN READ: GET /api/seats/:seat/lookups returns the text with which lookup it was; a seat with no record
 *       is refused; with call rows in the document the route says it needs the graph.
 *   S7  NOWHERE ELSE: the text is not in the room's posts, the changes feed, a search, or a graph query (POST /api/graph,
 *       naming resultText or not).
 *   S8  A PRIVATE CHAT MESSAGE IN A LOOKUP: the result is linked to the message as a chat message (not as a post); taking
 *       the message out (chat.redact, by hand) takes the kept text, and the seat's read says a private chat message it held
 *       was taken out.
 *   S10 NO SWEEP BEFORE THE SEATS ARE LOADED: a restarted board whose first sweep is due at once (before the graph's
 *       collections load) does not sweep a seat set to 365 days at the default 90; once the board is up, the sweep does run
 *       (a 30-day seat's 100-day-old text goes).
 *   S9  WHEN THE ID CHECK CAN'T RUN (more ids than it looks up), each id is linked as BOTH a possible post and a possible
 *       chat message, so taking out a chat message still reaches its copy.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { createGraphClient } from '../core/graph-client.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const PT = 'urn:scrum:private-text';
const ROSTER_FILE = path.join(os.tmpdir(), `l2657r-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
after(() => { try { fs.unlinkSync(ROSTER_FILE); } catch { /* gone */ } });
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(40000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const agent = (base, seatKey) => api(base, 'POST', '/api/agents', { by: 'ada', seatKey, prompt: `You are ${seatKey}.`, name: seatKey, model: { model: 'm', protocol: 'openai-completions' }, residency: 'guest' });
const fakeKey = () => ['sk', 'ant', 'x'.repeat(4) + 'Q7'.repeat(12)].join('-');   // built from pieces: no commit holds one whole
const mark = (t) => `sandpiper-${t}-${process.pid}-${Date.now().toString(36)}`;
const call = (seat, lookupResults, extra = {}) => ({ by: seat, agent: seat, model: 'm', protocol: 'openai-completions', at: new Date().toISOString(), ok: true, cost: 0,
  wake: { kind: 'mention', messageId: 'x' }, requestId: `rq-${seat}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, lookupResults, ...extra });

async function world(body, { graphCalls = true } = {}) {
  const dsid = `l2657r-${process.pid}-${Date.now().toString(36)}`;
  const store = tmpStore('l2657r-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const rest = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl,
    SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1', ...(graphCalls ? { SCRUM_GRAPH_UNIT_DELIVERIES: '1' } : {}) } });
  const q = async (sparql, pub = false) => { const r = await fetch(`${exec.baseUrl}/query${pub ? '?dataset=public' : ''}`, { method: 'POST', headers: { 'content-type': 'application/sparql-query' }, body: sparql }); const t = await r.text(); assert.equal(r.status, 200, t); return JSON.parse(t).results.bindings; };
  const holders = async (needle, pub = false) => (await q(`SELECT ?g ?s ?p WHERE { { ?s ?p ?o BIND("default" AS ?g) } UNION { GRAPH ?g { ?s ?p ?o } } FILTER(isLiteral(?o) && CONTAINS(STR(?o), ${JSON.stringify(needle)})) }`, pub)).map((b) => `${b.g.value} ${b.p.value}`);
  const onDisk = (needle) => { const hits = []; const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (fs.readFileSync(p).includes(needle)) hits.push(p); } }; walk(path.dirname(rest.boardFile)); return hits; };
  const gc = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: dsid });
  try { return await body({ base: rest.baseUrl, rest, q, holders, onDisk, gc }); }
  finally { await rest.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
}

test('S1 KEPT, PRIVATELY: once, in the private text graph, scrubbed, with the posts it held', { skip: SKIP, timeout: 180000 }, async () => {
  await world(async ({ base, q, holders }) => {
    assert.equal((await agent(base, 'pip')).status, 201);
    const post = await api(base, 'POST', '/api/conversations', { author: 'ada', body: 'a post the lookup will return' });
    assert.equal(post.status, 201, post.text);
    const M = mark('s1'); const k = fakeKey(); const notAPost = 'deadbeef-0000-4000-8000-000000000001';
    const r = await api(base, 'POST', '/api/model-calls', call('pip', [{ index: 0, hopId: 'h0', text: `{"rows":[{"id":"${post.body.id}","body":"${M}","key":"${k}","other":"${notAPost}"}]}` }]));
    assert.ok(r.status === 201 || r.status === 200, r.text);
    assert.deepEqual(await holders(M), [`${PT} https://scrumboard.local/ns#resultText`], 'held once, in the private text graph');
    assert.deepEqual(await holders(M, true), [], 'not through the public dataset');
    assert.deepEqual(await holders(k), [], 'the made-up key is not kept anywhere');
    const list = await api(base, 'GET', '/api/model-calls?agent=pip&limit=5');
    assert.ok(!list.text.includes(M), 'the model-call list does not carry it');
    const posts = (await q('SELECT ?p WHERE { ?r <https://scrumboard.local/ns#resultHasPost> ?p }')).map((b) => b.p.value);
    assert.deepEqual(posts, [`https://scrumboard.local/entity/${post.body.id}`], 'the post is linked, the id that is no post is not');
  });
});

test('S2 ONLY A SEAT THE BOARD RUNS: no agent record keeps nothing, and the call is still recorded', { skip: SKIP, timeout: 180000 }, async () => {
  await world(async ({ base, holders }) => {
    const M = mark('s2');
    const r = await api(base, 'POST', '/api/model-calls', call('ada', [{ index: 0, hopId: 'h0', text: M }]));
    assert.ok(r.status === 201 || r.status === 200, r.text);
    assert.deepEqual(await holders(M), []);
    assert.equal((await api(base, 'GET', '/api/model-calls?agent=ada&limit=5')).body.calls.length, 1, 'the call is recorded');
  });
});

test('S3 THE SEAT\'S OWN NUMBER: 0 keeps nothing; out of range is refused; it reads back', { skip: SKIP, timeout: 180000 }, async () => {
  await world(async ({ base, holders }) => {
    assert.equal((await agent(base, 'pip')).status, 201);
    for (const bad of [-1, 3651, 2.5, '7']) assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', keepDays: bad })).status, 400, `${JSON.stringify(bad)} is refused`);
    const set = await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', keepDays: 0 });
    assert.equal(set.status, 200, set.text);
    assert.equal(set.body.keepDays, 0);
    const M = mark('s3');
    assert.ok([200, 201].includes((await api(base, 'POST', '/api/model-calls', call('pip', [{ index: 0, hopId: 'h0', text: M }]))).status));
    assert.deepEqual(await holders(M), [], 'keep 0 keeps nothing');
    assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', keepDays: 7 })).body.keepDays, 7);
    const M2 = mark('s3b');
    assert.ok([200, 201].includes((await api(base, 'POST', '/api/model-calls', call('pip', [{ index: 0, hopId: 'h0', text: M2 }]))).status));
    assert.equal((await holders(M2)).length, 1, 'CONTROL: 7 keeps it');
  });
});

test('S4 A REFUSED CALL KEEPS NO COPY of its lookup text', { skip: SKIP, timeout: 180000 }, async () => {
  await world(async ({ base, onDisk }) => {
    assert.equal((await agent(base, 'pip')).status, 201);
    const M = mark('s4');
    const body = { ...call('pip', [{ index: 0, hopId: 'h0', text: M }]), model: '' };
    const r = await api(base, 'POST', '/api/model-calls', body);
    assert.equal(r.status, 400, r.text);
    await new Promise((res) => setTimeout(res, 300));
    assert.ok(onDisk(body.requestId).length > 0, 'CONTROL: the refusal was recorded on disk, with its requestId');
    assert.deepEqual(onDisk(M), [], 'no file under the board directory holds it');
  });
});

test('S4b A CUT-OFF CALL BODY KEEPS NO COPY either: only how long it was', { skip: SKIP, timeout: 180000 }, async () => {
  await world(async ({ base, onDisk }) => {
    assert.equal((await agent(base, 'pip')).status, 201);
    const M = mark('s4b');
    const body = JSON.stringify(call('pip', [{ index: 0, hopId: 'h0', text: M }], { postedText: `${M}-reply` }));
    const res = await fetch(`${base}/api/model-calls`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body.slice(0, -1), signal: AbortSignal.timeout(40000) });
    assert.ok(res.status >= 400, await res.text());
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(onDisk('_unparsedBytes').length > 0, 'CONTROL: the refusal was recorded on disk, with only its length');
    assert.deepEqual(onDisk(M), [], 'no file under the board directory holds the lookup text or the reply');
  });
});

test('S5 NO COPY WHERE NOTHING CAN TAKE IT OUT: call rows in the document keep no lookup text', { skip: SKIP, timeout: 180000 }, async () => {
  await world(async ({ base, onDisk }) => {
    assert.equal((await agent(base, 'pip')).status, 201);
    const M = mark('s5');
    const r = await api(base, 'POST', '/api/model-calls', call('pip', [{ index: 0, hopId: 'h0', text: M }]));
    assert.equal(r.status, 201, r.text);
    assert.equal((await api(base, 'GET', '/api/model-calls?agent=pip&limit=5')).body.calls.length, 1, 'the call is recorded');
    await new Promise((res) => setTimeout(res, 300));
    assert.ok(onDisk(r.body.requestId ?? r.body.id).length > 0, 'CONTROL: the call row is on disk');
    assert.deepEqual(onDisk(M), [], 'nothing on disk under the board holds it');
  }, { graphCalls: false });
});

test('S6 THE SEAT\'S OWN READ', { skip: SKIP, timeout: 180000 }, async () => {
  await world(async ({ base }) => {
    assert.equal((await agent(base, 'pip')).status, 201);
    const M = mark('s6');
    assert.ok([200, 201].includes((await api(base, 'POST', '/api/model-calls', call('pip', [{ index: 0, hopId: 'h0', text: M }, { index: 1, hopId: 'h1', text: 'second' }]))).status));
    const r = await api(base, 'GET', '/api/seats/pip/lookups');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.keepDays, 90);
    assert.deepEqual(r.body.results.map((x) => [x.index, x.hopId, x.text]), [[0, 'h0', M], [1, 'h1', 'second']]);
    assert.equal((await api(base, 'GET', '/api/seats/ada/lookups')).status, 404, 'a seat the board does not run');
  });
  await world(async ({ base }) => {
    assert.equal((await agent(base, 'pip')).status, 201);
    // a board whose call rows are in the document keeps no lookups: that is an answer, not a refusal (a 400 here was a
    // console error on every chat page of such a board, caught by seat-chat-2656 S10)
    const r = await api(base, 'GET', '/api/seats/pip/lookups');
    assert.equal(r.status, 200, r.text);
    assert.deepEqual([r.body.keeps, r.body.results], [false, []]);
    const pv = await api(base, 'GET', '/api/seats/pip/lookups/preview?keepDays=7');
    assert.equal(pv.status, 200, pv.text);
    assert.deepEqual([pv.body.keeps, pv.body.kept, pv.body.wouldRemove], [false, { results: 0, bytes: 0 }, { results: 0, bytes: 0 }]);
    assert.equal((await api(base, 'GET', '/api/seats/pip/lookups/preview?keepDays=-1')).body.code, 'INVALID_KEEP_DAYS', 'still checked');
    assert.equal((await api(base, 'GET', '/api/seats/ada/lookups')).status, 404, 'still a seat the board runs');
  }, { graphCalls: false });
});

test('S7 NOWHERE ELSE: not the room, the changes feed, search or a graph query', { skip: SKIP, timeout: 180000 }, async () => {
  await world(async ({ base }) => {
    assert.equal((await agent(base, 'pip')).status, 201);
    const M = mark('s7');
    assert.ok([200, 201].includes((await api(base, 'POST', '/api/model-calls', call('pip', [{ index: 0, hopId: 'h0', text: `found ${M}` }]))).status));
    assert.match((await api(base, 'GET', '/api/seats/pip/lookups')).text, new RegExp(M), 'CONTROL: it is kept and readable on purpose');
    const surfaces = {
      room: await api(base, 'GET', '/api/conversations?limit=200'),
      changes: await api(base, 'GET', '/api/changes?since=2000-01-01T00:00:00Z'),
      search: await api(base, 'POST', '/api/search', { q: M }),
      searchAll: await api(base, 'POST', '/api/search/all', { q: M }),
      graph: await api(base, 'POST', '/api/graph', { query: 'SELECT ?o WHERE { ?s ?p ?o FILTER(isLiteral(?o)) }' }),
      graphNamed: await api(base, 'POST', '/api/graph', { query: 'SELECT ?o WHERE { ?s <https://scrumboard.local/ns#resultText> ?o }' }),
      calls: await api(base, 'GET', '/api/model-calls?agent=pip&limit=10'),
    };
    // a search answers with the question it was asked: that echo is the caller's own words, so it is taken out before looking
    const echoFree = (r) => r.text.split(JSON.stringify(M)).join('""');
    for (const [name, r] of Object.entries(surfaces)) {
      assert.ok(!echoFree(r).includes(M), `${name} (${r.status}) does not carry it: ${echoFree(r).slice(Math.max(0, echoFree(r).indexOf(M) - 120), echoFree(r).indexOf(M) + 40)}`);
    }
    assert.equal(surfaces.calls.status, 200, 'CONTROL: the call list answered');
    assert.equal(surfaces.graph.status, 200, `CONTROL: the graph query answered: ${surfaces.graph.text.slice(0, 200)}`);
  });
});

test('S8 A PRIVATE CHAT MESSAGE IN A LOOKUP: linked as one, and taking it out takes the kept text', { skip: SKIP, timeout: 180000 }, async () => {
  await world(async ({ base, q, holders, gc }) => {
    assert.equal((await agent(base, 'pip')).status, 201);
    assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', chatBox: true })).status, 200);
    const line = await api(base, 'POST', '/api/seats/pip/chat', { by: 'ada', body: 'a private line' });
    assert.equal(line.status, 201, line.text);
    const M = mark('s8');
    const r = await api(base, 'POST', '/api/model-calls', call('pip', [{ index: 0, hopId: 'h0', text: `{"rows":[{"id":"${line.body.id}","text":"${M}"}]}` }]));
    assert.ok([200, 201].includes(r.status), r.text);
    const CHAT = 'https://scrumboard.local/chat/';
    assert.deepEqual((await q('SELECT ?c WHERE { ?r <https://scrumboard.local/ns#resultHasChat> ?c }')).map((b) => b.c.value), [`${CHAT}${line.body.id}`]);
    assert.deepEqual((await q('SELECT ?p WHERE { ?r <https://scrumboard.local/ns#resultHasPost> ?p }')).map((b) => b.p.value), [], 'not linked as a post');
    assert.equal((await holders(M)).length, 1, 'CONTROL: kept before');
    const x = await gc.update({ kind: 'chat.redact', opId: `urn:ex:op/s8/${process.pid}-${Date.now()}`, actor: 'https://scrumboard.local/person/ada', chat: { iri: `${CHAT}${line.body.id}` }, authorityRef: 'test', occurredAt: new Date().toISOString() });
    assert.equal(x.outcome, 'APPLIED', JSON.stringify(x).slice(0, 300));
    assert.deepEqual(await holders(M), [], 'the kept copy went with the message');
    const read = await api(base, 'GET', '/api/seats/pip/lookups');
    assert.equal(read.status, 200, read.text);
    assert.deepEqual(read.body.results.map((x) => [x.text, x.removed?.because]), [[null, 'message-taken-out']]);
  });
});

test('S9 WHEN THE ID CHECK CAN\'T RUN, an id is linked as both, and taking the chat message out still reaches its copy', { skip: SKIP, timeout: 240000 }, async () => {
  await world(async ({ base, q, holders, gc }) => {
    assert.equal((await agent(base, 'pip')).status, 201);
    assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', chatBox: true })).status, 200);
    const line = await api(base, 'POST', '/api/seats/pip/chat', { by: 'ada', body: 'a private line' });
    assert.equal(line.status, 201, line.text);
    const M = mark('s9');
    const uuid = (k, j) => `${String(k).padStart(8, '0')}-0000-4000-8000-${String(j).padStart(12, '0')}`;
    // eleven results of 200 ids each: 2,200 ids, past the check's 2,000, so the check is not run
    const many = Array.from({ length: 11 }, (_, k) => ({ index: k, hopId: `h${k}`, text: (k === 0 ? `${line.body.id} ${M} ` : '') + Array.from({ length: k === 0 ? 199 : 200 }, (_, j) => uuid(k + 1, j)).join(' ') }));
    const r = await api(base, 'POST', '/api/model-calls', call('pip', many));
    assert.ok([200, 201].includes(r.status), r.text);
    const CHAT = 'https://scrumboard.local/chat/';
    const asChat = (await q(`SELECT ?r WHERE { ?r <https://scrumboard.local/ns#resultHasChat> <${CHAT}${line.body.id}> }`)).length;
    const asPost = (await q(`SELECT ?r WHERE { ?r <https://scrumboard.local/ns#resultHasPost> <https://scrumboard.local/entity/${line.body.id}> }`)).length;
    assert.deepEqual([asChat, asPost], [1, 1], 'unchecked: linked as both');
    assert.equal((await holders(M)).length, 1, 'CONTROL: kept before');
    const x = await gc.update({ kind: 'chat.redact', opId: `urn:ex:op/s9/${process.pid}-${Date.now()}`, actor: 'https://scrumboard.local/person/ada', chat: { iri: `${CHAT}${line.body.id}` }, authorityRef: 'test', occurredAt: new Date().toISOString() });
    assert.equal(x.outcome, 'APPLIED', JSON.stringify(x).slice(0, 300));
    assert.deepEqual(await holders(M), [], 'the copy went with the message, though the check never ran');
  });
});

test('S10 NO SWEEP BEFORE THE SEATS ARE LOADED: a 365-day seat keeps its 100-day-old text across a restart', { skip: SKIP, timeout: 300000 }, async () => {
  const dsid = `l2657boot-${process.pid}-${Date.now().toString(36)}`;
  const store = tmpStore('l2657boot-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const env = { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl,
    SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1', SCRUM_GRAPH_UNIT_CARDS: '1' };   // as on the live board
  const gc = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: dsid });
  const textOf = async (seat) => (await gc.query(`SELECT ?x WHERE { ?c <https://scrumboard.local/ns#agent> "${seat}" . ?r <https://scrumboard.local/ns#resultOf> ?c . GRAPH <${PT}> { ?r <https://scrumboard.local/ns#resultText> ?x } }`)).rows.length;
  try {
    const one = await startRestServer({ board: makeBoardFixture(), env: { ...env, SCRUM_LOOKUP_SWEEP_EVERY_MS: 'off' } });
    try {
      for (const [seat, keepDays] of [['pip', 365], ['kit', 30]]) {
        assert.equal((await agent(one.baseUrl, seat)).status, 201);
        assert.equal((await api(one.baseUrl, 'PATCH', `/api/agents/${seat}`, { by: 'ada', keepDays })).status, 200);
        const r = await api(one.baseUrl, 'POST', '/api/model-calls', call(seat, [{ index: 0, hopId: 'h0', text: mark(`s10-${seat}`) }], { at: new Date(Date.now() - 100 * 86_400_000).toISOString() }));
        assert.ok([200, 201].includes(r.status), r.text);
      }
    } finally { await one.stop(); }
    assert.deepEqual([await textOf('pip'), await textOf('kit')], [1, 1], 'CONTROL: both kept before the restart');
    // the restart: the first sweep is due at once, before the seats load; then one every 1.5 s
    // the start-up is held 3 s while the collections (where the seats' settings live) are still null, and the first sweep is
    // due at 1 s: the window the live log showed on 12-28 (deliveries ON, sweep due, cards ON, then the collections). A
    // read in that window quietly gives the document's copy, which knows neither seat, so both would go at the default 90.
    const two = await startRestServer({ board: makeBoardFixture(), env: { ...env, SCRUM_LOOKUP_SWEEP_FIRST_MS: '1000', SCRUM_LOOKUP_SWEEP_EVERY_MS: '1500', SCRUM_TEST_DELAY_COLLECTIONS_LOAD_MS: '3000' } });
    try {
      const pip = (await api(two.baseUrl, 'GET', '/api/agents')).body.find((a) => a.seatKey === 'pip');
      assert.equal(pip?.keepDays, 365, 'CONTROL: the restarted board knows the seat\'s number');
      await new Promise((r) => setTimeout(r, 4500));
      assert.equal(await textOf('kit'), 0, 'CONTROL: once the board is up the sweep runs, by the seat\'s own number');
      assert.equal(await textOf('pip'), 1, 'a 365-day seat was not swept at the default 90 before its number loaded');
    } finally { await two.stop(); }
  } finally { await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
});
