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
import { BOARD_TOOLS, toolsFor, makeExecutor } from '../core/board-tools.mjs';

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

async function world(body, { graphCalls = true, board = makeBoardFixture(), beforeRest } = {}) {
  const dsid = `l2657r-${process.pid}-${Date.now().toString(36)}`;
  const store = tmpStore('l2657r-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const gc = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: dsid });
  let rest = null;
  try {
    if (beforeRest) await beforeRest({ exec, gc, dsid });
    rest = await startRestServer({ board, env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl,
      SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1', ...(graphCalls ? { SCRUM_GRAPH_UNIT_DELIVERIES: '1' } : {}) } });
    const q = async (sparql, pub = false) => { const r = await fetch(`${exec.baseUrl}/query${pub ? '?dataset=public' : ''}`, { method: 'POST', headers: { 'content-type': 'application/sparql-query' }, body: sparql }); const t = await r.text(); assert.equal(r.status, 200, t); return JSON.parse(t).results.bindings; };
    const holders = async (needle, pub = false) => (await q(`SELECT ?g ?s ?p WHERE { { ?s ?p ?o BIND("default" AS ?g) } UNION { GRAPH ?g { ?s ?p ?o } } FILTER(isLiteral(?o) && CONTAINS(STR(?o), ${JSON.stringify(needle)})) }`, pub)).map((b) => `${b.g.value} ${b.p.value}`);
    const onDisk = (needle) => { const hits = []; const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (fs.readFileSync(p).includes(needle)) hits.push(p); } }; walk(path.dirname(rest.boardFile)); return hits; };
    return await body({ base: rest.baseUrl, rest, q, holders, onDisk, gc });
  } finally {
    if (rest) await rest.stop();
    await killExecutor(exec);
    fs.rmSync(store, { recursive: true, force: true });
  }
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

test('S7 ROOM SEARCH: commons posts only — no private chat or kept lookup in results or totals, talk posts excluded before limit and count on graph and fallback, with coverage, excerpts, empty, error and grants', { skip: SKIP, timeout: 240000 }, async () => {
  // #2752 part 2 — the tool exists, is read-only, takes q or id (both optional), and no existing guest grant reaches it.
  const tool = BOARD_TOOLS.find((t) => t.function.name === 'room_search');
  assert.ok(tool, 'room_search is on the surface');
  assert.deepEqual(tool.function.parameters.properties && Object.keys(tool.function.parameters.properties), ['q', 'id', 'order', 'since', 'before']);
  assert.deepEqual(tool.function.parameters.required, []);
  for (const word of [/commons/i, /comments on cards/i, /cards themselves/i, /documents/i, /private talks/i, /private chats/i, /side by side, in that order/i, /whole text/i, /card number/i, /never both/i, /\border\b/i, /oldest/i, /\bsince\b/, /\bbefore\b/, /2026-08-01/]) assert.match(tool.function.description, word);
  const existingGuestGrants = ['card_get', 'board_search', 'graph_query', 'predicate_list', 'kind_list', 'seat_declare', 'seat_clear', 'memory_update', 'link_decide', 'reactions_recent', 'reaction_add', 'witness_record', 'desk_rewrite'];
  assert.ok(!toolsFor({ toolGrants: existingGuestGrants }).some((t) => t.function.name === 'room_search'), 'not handed to existing guest grants');
  assert.deepEqual(toolsFor({}).map((t) => t.function.name), [], 'no grants, no tools');
  assert.deepEqual(toolsFor({ toolGrants: ['room_search'] }).map((t) => t.function.name), ['room_search'], 'an explicit grant yields only room_search');
  // A failed search says failed, never an empty room; an empty search says so without saying failed.
  const failed = await makeExecutor({ get: async () => { throw new Error('GET /api/conversations → 503'); }, post: async () => ({}), by: 'pip' })('room_search', { q: 'anything' });
  assert.equal(failed.failed, true, 'a failed search says failed');
  assert.match(failed.note, /failed/i);
  assert.deepEqual(failed.results, []);
  assert.equal(failed.total, null, 'a failed search has no zero total that could read as empty');
  assert.match(failed.covered, /posts in the commons/i);
  assert.doesNotMatch(failed.note, /No commons post matched/i);
  const seenUrls = [];
  const empty = await makeExecutor({
    get: async (p) => { seenUrls.push(p); return { conversations: [], total: 0 }; }, post: async () => ({}), by: 'pip',
  })('room_search', { q: 'zebra' });
  const emptyUrl = new URL(seenUrls[0], 'http://x');
  assert.equal(emptyUrl.pathname, '/api/conversations');
  assert.equal(emptyUrl.searchParams.get('q'), 'zebra');
  assert.equal(emptyUrl.searchParams.get('limit'), '10');
  assert.equal(emptyUrl.searchParams.get('commonsOnly'), '1', 'commons-only is asked of the server, never filtered after a limit on the client');
  assert.equal(emptyUrl.searchParams.get('includeTotal'), '1');
  assert.deepEqual([empty.total, empty.results], [0, []]);
  assert.notEqual(empty.failed, true);
  assert.equal(empty.note, 'No commons post matched "zebra".', 'empty without a stretch keeps the plain note');
  for (const [label, bounds] of [
    ['since only', { since: '2026-06-01' }],
    ['before only', { before: '2026-07-01' }],
    ['both', { since: '2026-06-01', before: '2026-07-01' }],
  ]) {
    const stretchEmpty = await makeExecutor({
      get: async () => ({ conversations: [], total: 0 }), post: async () => ({}), by: 'pip',
    })('room_search', { q: 'zebra', ...bounds });
    assert.notEqual(stretchEmpty.failed, true, `${label}: empty in a stretch is an answer`);
    assert.deepEqual([stretchEmpty.total, stretchEmpty.results], [0, []], `${label}: empty`);
    assert.equal(stretchEmpty.note, 'No commons post matched "zebra" in that stretch.', `${label}: note says in that stretch`);
  }
  assert.match(empty.covered, /Searched: posts in the commons, including comments on cards\./);
  assert.match(empty.covered, /Not searched: the cards themselves, saved documents, private talks, and private chats\./);
  assert.equal('readHint' in empty, false, 'an empty answer does not carry the read-in-full line');
  assert.ok(!JSON.stringify(empty).includes('To read one in full, call room_search with its id.'));
  await assert.rejects(() => makeExecutor({ get: async () => ({ conversations: [], total: 0 }), post: async () => ({}), by: 'pip' })('room_search', {}), /needs words \(q\) or a post id \(id\)/i);
  await assert.rejects(() => makeExecutor({ get: async () => ({ conversations: [], total: 0 }), post: async () => ({}), by: 'pip' })('room_search', { q: 'zebra', id: 'post-1' }), /words.*id.*not both/i);

  await world(async ({ base }) => {
    const callRest = async (method, route, body) => {
      const r = await api(base, method, route, body);
      if (r.status >= 400) throw Object.assign(new Error(`${method} ${route} → ${r.status}: ${r.body?.error ?? r.text}`), { status: r.status });
      return r.body;
    };
    const execute = makeExecutor({
      get: (p) => callRest('GET', p),
      post: (p, b) => callRest('POST', p, b),
      by: 'pip',
    });
    assert.equal((await agent(base, 'pip')).status, 201);
    assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', chatBox: true })).status, 200);
    const Q = mark('s7room');
    const pad = 'x'.repeat(180);
    const longQuery = `${Q} ${pad}`;   // over the graph fast path's 200-character pattern limit, so this one takes the fallback path
    assert.ok(longQuery.length > 200);
    const CHAT_MARK = `PRIVATE-CHAT-MARKER-${Q}`;
    const LOOKUP_MARK = `KEPT-LOOKUP-ONLY-${Q}`;
    // A private chat message containing the same query words: it is not a commons post and must never be found or counted.
    const chat = await api(base, 'POST', '/api/seats/pip/chat', { by: 'ada', body: `${CHAT_MARK} ${longQuery}` });
    assert.equal(chat.status, 201, chat.text);
    // A lookup result kept privately in the private text graph: readable on the seat's lookup route, never in the room.
    const mc = await api(base, 'POST', '/api/model-calls', call('pip', [{ index: 0, hopId: 'h0', text: `${LOOKUP_MARK} ${longQuery}` }]));
    assert.ok([200, 201].includes(mc.status), mc.text);
    assert.match((await api(base, 'GET', '/api/seats/pip/lookups')).text, new RegExp(LOOKUP_MARK), 'CONTROL: the lookup text is kept and readable on the seat\'s route');
    // A private talk with 11 matching talk posts NEWER than one matching commons post: they would fill the newest-10
    // window and the total if talk posts were not excluded on the server before the limit and count.
    const talk = await api(base, 'POST', '/api/talks', { by: 'ada', title: `S7 room search talk ${Q}`, with: 'board' });
    assert.equal(talk.status, 201, talk.text);
    const commons = await api(base, 'POST', '/api/conversations', { author: 'ada', body: `COMMONS-HIT ${longQuery} ${'detail '.repeat(40)}` });
    assert.equal(commons.status, 201, commons.text);
    const LONG_MARK = mark('s7long');
    const LONG_BODY = `${LONG_MARK} ${'z'.repeat(8200)}`;
    const longCommons = await api(base, 'POST', '/api/conversations', { author: 'ada', body: LONG_BODY });
    assert.equal(longCommons.status, 201, longCommons.text);
    const talkIds = [];
    for (let i = 0; i < 11; i += 1) {
      const p = await api(base, 'POST', '/api/conversations', { author: 'ada', body: `talk-${i} ${longQuery}`, conversation: talk.body.id });
      assert.equal(p.status, 201, p.text);
      talkIds.push(p.body.id);
    }
    // CONTROL: the ordinary route for other callers still includes talk posts, so without commons-only the 11 newer talk
    // posts fill limit=10 and the commons hit is absent — the reason the exclusion must happen on the server.
    const ordinaryRes = await fetch(`${base}/api/conversations?${new URLSearchParams({ q: Q, limit: '10' })}`);
    assert.equal(ordinaryRes.status, 200);
    const ordinary = await ordinaryRes.json();
    assert.equal(ordinaryRes.headers.get('x-total-count'), '12', 'CONTROL: other callers still count talk posts');
    assert.equal(ordinary.length, 10);
    assert.ok(ordinary.every((p) => talkIds.includes(p.id)), 'CONTROL: newest 10 are the talk posts');
    assert.ok(!ordinary.some((p) => p.id === commons.body.id), 'CONTROL: without commons-only the commons hit is crowded out');
    // GRAPH (fast) path: the newest common match is returned with total 1, and the chat/lookup/talk markers and ids absent.
    const fast = await execute('room_search', { q: Q });
    assert.match(fast.covered, /Searched: posts in the commons, including comments on cards\./);
    assert.match(fast.covered, /Not searched: the cards themselves, saved documents, private talks, and private chats\./);
    assert.equal(fast.total, 1, 'total counts only the matching commons post: no talk posts, private chat or kept lookup');
    assert.equal(fast.results.length, 1);
    const hit = fast.results[0];
    assert.deepEqual(Object.keys(hit).sort(), ['at', 'author', 'excerpt', 'id']);
    assert.equal(hit.id, commons.body.id);
    assert.equal(hit.author, 'ada');
    assert.equal(hit.at, commons.body.createdAt);
    assert.match(hit.excerpt, /COMMONS-HIT/);
    assert.ok(hit.excerpt.length <= 160, `short excerpt: ${hit.excerpt.length}`);
    assert.ok(hit.excerpt.endsWith('…'), 'a long body is cut with an ellipsis, not returned whole');
    assert.equal(fast.readHint, 'To read one in full, call room_search with its id.');
    const fastText = JSON.stringify(fast);
    for (const marker of [CHAT_MARK, LOOKUP_MARK]) assert.ok(!fastText.includes(marker), `room_search (including totals) carries no ${marker}`);
    for (const id of [...talkIds, chat.body.id]) assert.ok(!fastText.includes(id), `room_search carries no private/talk id ${id}`);
    // The route itself still answers a bare array with X-Total-Count for a caller that does not ask for the envelope.
    const fastRoute = await fetch(`${base}/api/conversations?${new URLSearchParams({ q: Q, limit: '10', commonsOnly: '1' })}`);
    assert.equal(fastRoute.status, 200);
    const fastBody = await fastRoute.json();
    assert.ok(Array.isArray(fastBody), 'commonsOnly alone preserves the bare-array route shape');
    assert.equal(fastRoute.headers.get('x-total-count'), '1');
    assert.deepEqual(fastBody.map((p) => p.id), [commons.body.id]);
    // FALLBACK path: the same long query is over 200 characters so it goes through mergedConversations + JS filter;
    // the exclusion must still happen before matchTotal and limit.
    const fallback = await execute('room_search', { q: longQuery });
    assert.match(fallback.covered, /Searched: posts in the commons, including comments on cards\./);
    assert.equal(fallback.total, 1, 'fallback route also excludes talk posts, private chat and kept lookup from its total');
    assert.deepEqual(fallback.results.map((p) => p.id), [commons.body.id]);
    const fallbackText = JSON.stringify(fallback);
    for (const marker of [CHAT_MARK, LOOKUP_MARK]) assert.ok(!fallbackText.includes(marker), `fallback room_search (including total) carries no ${marker}`);
    const fallbackRoute = await fetch(`${base}/api/conversations?${new URLSearchParams({ q: longQuery, limit: '10', commonsOnly: '1' })}`);
    assert.equal(fallbackRoute.status, 200);
    const fallbackBody = await fallbackRoute.json();
    assert.ok(Array.isArray(fallbackBody), 'fallback commonsOnly preserves the bare-array route shape');
    assert.equal(fallbackRoute.headers.get('x-total-count'), '1');
    assert.deepEqual(fallbackBody.map((p) => p.id), [commons.body.id]);
    // ID READ: a commons post id opens its whole text (short whole; >8000 cut at 8000 and marked).
    const shortRead = await execute('room_search', { id: commons.body.id });
    assert.notEqual(shortRead.failed, true, 'a commons post id opens');
    assert.equal(shortRead.id, commons.body.id);
    assert.equal(shortRead.author, 'ada');
    assert.equal(shortRead.at, commons.body.createdAt);
    assert.equal(shortRead.text, commons.body.body, 'a shorter body is returned whole');
    assert.equal('truncated' in shortRead, false, 'no truncated flag on a shorter body');
    assert.equal('wholeLength' in shortRead, false, 'no wholeLength field on a shorter body');
    assert.equal('note' in shortRead, false, 'no cut note on a shorter body');
    assert.match(shortRead.covered, /posts in the commons/i);
    const longRead = await execute('room_search', { id: longCommons.body.id });
    assert.equal(longRead.id, longCommons.body.id);
    assert.equal(longRead.text.length, 8000, 'a body over 8,000 characters comes back cut at 8,000');
    assert.equal(longRead.text, LONG_BODY.slice(0, 8000));
    assert.equal(longRead.truncated, true);
    assert.equal(longRead.wholeLength, LONG_BODY.length, 'wholeLength is the exact whole body length');
    assert.equal(longRead.note, `The post is longer than 8,000 characters; the text is cut at 8,000 of ${LONG_BODY.length.toLocaleString('en-US')} characters (truncated: true).`);
    assert.match(longRead.note, /cut|truncat/i);
    assert.ok(longRead.text.length <= 8000);
    assert.ok(!JSON.stringify(shortRead).includes(LONG_MARK));
    // A talk-tagged post id, a made-up id and a private-chat id all get the SAME answer and no post text.
    const NOT_COMMONS = "I can't open that id: it isn't a commons post";
    const NOT_COMMONS_COVERED = 'Only posts in the commons can be opened here, including comments on cards.';
    const idRefusals = {};
    for (const [label, rid, secret] of [
      ['talk', talkIds[0], `talk-0 ${longQuery}`],
      ['unknown', `no-such-post-${Q}`, null],
      ['chat', chat.body.id, CHAT_MARK],
    ]) {
      const refused = await execute('room_search', { id: rid });
      assert.equal(refused.failed, true, `${label}: failed-style answer`);
      assert.equal(refused.error, NOT_COMMONS, `${label}: same error wording`);
      assert.equal(refused.note, NOT_COMMONS, `${label}: same note wording`);
      assert.equal(refused.covered, NOT_COMMONS_COVERED, `${label}: commons-only coverage wording`);
      assert.doesNotMatch(refused.covered, /search failed/i, `${label}: coverage never says the search failed`);
      assert.doesNotMatch(refused.note, /^The room search failed/, `${label}: never starts with The room search failed`);
      assert.doesNotMatch(refused.note, /try again later/i, `${label}: no retry hint when trying again cannot help`);
      assert.deepEqual(refused.results, [], `${label}: no results leak`);
      assert.equal(refused.total, null, `${label}: no total leak`);
      if (secret) assert.ok(!JSON.stringify(refused).includes(secret), `${label}: no post text leaks`);
      idRefusals[label] = refused;
    }
    assert.equal(JSON.stringify(idRefusals.talk), JSON.stringify(idRefusals.unknown), 'talk post and unknown id answer identically');
    assert.equal(JSON.stringify(idRefusals.chat), JSON.stringify(idRefusals.unknown), 'private chat id and unknown id answer identically');
    // THE ROUTE ITSELF: commonsOnly=1 refuses a talk-tagged post and an unknown id with the same 404 body, validates the
    // value like the list route, and leaves the route unchanged without the flag.
    for (const [label, rid] of [['talk', talkIds[0]], ['unknown', `no-such-post-${Q}`], ['chat', chat.body.id]]) {
      const r = await api(base, 'GET', `/api/conversations/${encodeURIComponent(rid)}?commonsOnly=1`);
      assert.equal(r.status, 404, `${label}: 404`);
      assert.deepEqual(r.body, { error: 'not a commons post I can open', code: 'NO_SUCH_COMMONS_POST' }, `${label}: same refusal body`);
      assert.ok(!r.text.includes('COMMONS-HIT') && !r.text.includes('talk-0') && !r.text.includes(CHAT_MARK), `${label}: no post text`);
    }
    const commonsRoute = await api(base, 'GET', `/api/conversations/${encodeURIComponent(commons.body.id)}?commonsOnly=1`);
    assert.equal(commonsRoute.status, 200, commonsRoute.text);
    assert.equal(commonsRoute.body.id, commons.body.id);
    const badFlag = await api(base, 'GET', `/api/conversations/${encodeURIComponent(commons.body.id)}?commonsOnly=yes`);
    assert.equal(badFlag.status, 400);
    assert.equal(badFlag.body.code, 'BAD_COMMONS_ONLY');
    const talkNoFlag = await api(base, 'GET', `/api/conversations/${encodeURIComponent(talkIds[0])}`);
    assert.equal(talkNoFlag.status, 200, 'without the flag the talk post route is unchanged');
    const unknownNoFlag = await api(base, 'GET', `/api/conversations/${encodeURIComponent(`no-such-post-${Q}`)}`);
    assert.equal(unknownNoFlag.status, 404);
    assert.deepEqual(unknownNoFlag.body, { error: 'Conversation not found' }, 'without the flag an unknown id is unchanged');
    // Empty on the real route: no matches is an answer with total 0 and a note, never failed.
    const noneQ = mark('s7none');
    const none = await execute('room_search', { q: noneQ });
    assert.deepEqual([none.total, none.results], [0, []]);
    assert.equal(none.note, `No commons post matched ${JSON.stringify(noneQ)}.`, 'empty without a stretch keeps the plain note');
    assert.notEqual(none.failed, true);
    assert.equal('readHint' in none, false, 'an empty answer carries no read-in-full line');
    assert.ok(!JSON.stringify(none).includes('To read one in full, call room_search with its id.'));
    // At most 10 newest matches, with the total of all matches: 11 commons posts, 10 newest ids returned newest first.
    const LIM = mark('s7limit');
    const limitIds = [];
    for (let i = 0; i < 11; i += 1) {
      const p = await api(base, 'POST', '/api/conversations', { author: 'ada', body: `LIMIT-${i} ${LIM}` });
      assert.equal(p.status, 201, p.text);
      limitIds.push(p.body.id);
    }
    const capped = await execute('room_search', { q: LIM });
    assert.equal(capped.total, 11, 'the total is every matching commons post, not only the page');
    assert.equal(capped.results.length, 10, 'at most 10 results');
    assert.deepEqual(capped.results.map((r) => r.id), limitIds.slice(1).reverse(), 'the 10 newest matches, newest first');
    for (const r of capped.results) assert.deepEqual([r.author, typeof r.at, typeof r.excerpt], ['ada', 'string', 'string']);
    const cappedTimes = capped.results.map((r) => r.at).sort();
    assert.equal(capped.more, `These are the newest 10 of 11, from ${cappedTimes[0]} to ${cappedTimes[cappedTimes.length - 1]}. For the first ones, search again with order: oldest. For a stretch of time, add since and before.`);
  });
});

test('S7e room_search order=oldest with since/before narrows on the real route and returns the total, oldest first', { skip: SKIP, timeout: 180000 }, async () => {
  const M = mark('s7e');
  const EPOCH = '11111111-2222-4333-8444-555555555555';
  const mk = (label, at, postSeq) => ({ id: `${label}-${M}`, body: `${M} ${label}`, author: 'ada', attachedTo: null, attachments: [], mentions: [], createdAt: at, postSeq });
  const before = mk('before', '2026-07-15T12:00:00.000Z', 1);
  const first = mk('first', '2026-08-05T09:00:00.000Z', 2);
  const second = mk('second', '2026-08-20T18:30:00.000Z', 3);
  const after = mk('after', '2026-09-10T08:00:00.000Z', 4);
  const board = makeBoardFixture({ conversations: [before, first, second, after], postSeqEpoch: EPOCH, nextPostSeq: 10 });
  await world(async ({ base }) => {
    const callRest = async (method, route, body) => {
      const r = await api(base, method, route, body);
      if (r.status >= 400) throw Object.assign(new Error(`${method} ${route} → ${r.status}: ${r.body?.error ?? r.text}`), { status: r.status });
      return r.body;
    };
    const execute = makeExecutor({ get: (p) => callRest('GET', p), post: (p, b) => callRest('POST', p, b), by: 'pip' });
    const routeRead = await callRest('GET', `/api/conversations?${new URLSearchParams({ q: M, limit: '10', commonsOnly: '1', includeTotal: '1', order: 'oldest', since: '2026-08-01', before: '2026-09-01' })}`);
    assert.equal(routeRead.total, 2, 'the route counts only posts in the time window');
    assert.deepEqual(routeRead.conversations.map((p) => p.id), [first.id, second.id], 'order=oldest returns the oldest first');
    const oldest = await execute('room_search', { q: M, order: 'oldest', since: '2026-08-01', before: '2026-09-01' });
    assert.equal(oldest.total, 2);
    assert.deepEqual(oldest.results.map((r) => r.id), [first.id, second.id]);
    assert.deepEqual(oldest.results.map((r) => r.at), [first.createdAt, second.createdAt]);
    assert.equal(oldest.covered, 'Searched: posts in the commons from 2026-08-01 to 2026-09-01, including comments on cards. Not searched: the cards themselves, saved documents, private talks, and private chats.', 'the route-backed answer names the stretch in the caller\'s words');
    assert.equal('more' in oldest, false, 'two matches are all shown, so no more-matches line');
    const newest = await execute('room_search', { q: M, since: '2026-08-01T00:00:00Z', before: '2026-09-01T00:00:00Z' });
    assert.equal(newest.total, 2);
    assert.deepEqual(newest.results.map((r) => r.id), [second.id, first.id], 'newest is the default and returns newest first');
    assert.equal(newest.covered, 'Searched: posts in the commons from 2026-08-01T00:00:00Z to 2026-09-01T00:00:00Z, including comments on cards. Not searched: the cards themselves, saved documents, private talks, and private chats.', 'full-time bounds are echoed verbatim');
    // Offset and no-seconds bounds are sent to the route in UTC ISO and find the same posts, while coverage echoes the caller's words.
    const offset = await execute('room_search', { q: M, order: 'oldest', since: '2026-08-05T11:00+02:00', before: '2026-08-20T21:00:00+02:00' });
    assert.equal(offset.total, 2, 'offset/no-seconds window matches the same two posts on the route');
    assert.deepEqual(offset.results.map((r) => r.id), [first.id, second.id], 'offset/no-seconds bounds return them oldest first');
    assert.equal(offset.covered, 'Searched: posts in the commons from 2026-08-05T11:00+02:00 to 2026-08-20T21:00:00+02:00, including comments on cards. Not searched: the cards themselves, saved documents, private talks, and private chats.', 'offset bounds echo the caller\'s own strings');
    assert.ok(!JSON.stringify(oldest).includes(before.id) && !JSON.stringify(oldest).includes(after.id), 'posts outside the window are not returned');
    // Empty inside a stretch on the real route says in that stretch; covered still names the stretch.
    const noneInStretch = await execute('room_search', { q: M, since: '2026-10-01', before: '2026-11-01' });
    assert.notEqual(noneInStretch.failed, true, 'empty in a stretch is an answer');
    assert.deepEqual([noneInStretch.total, noneInStretch.results], [0, []], 'no matching posts inside the stretch');
    assert.equal(noneInStretch.note, `No commons post matched ${JSON.stringify(M)} in that stretch.`, 'empty in a stretch says in that stretch');
    assert.match(noneInStretch.covered, /from 2026-10-01 to 2026-11-01/, 'coverage still names the stretch');
  }, { board });
});

test('S7c room_search id and the commonsOnly route refuse a talk-tagged post still held only in the board file', { skip: SKIP, timeout: 180000 }, async () => {
  const tag = `${process.pid}-${Date.now().toString(36)}`;
  const talkPost = { id: `doc-talk-${tag}`, body: `DOC-ONLY-TALK-${tag}`, author: 'ada', conversation: `resident-talk-${tag}`,
    attachedTo: null, attachments: [], mentions: [], createdAt: '2027-01-01T00:00:01.000Z', postSeq: 1 };
  const commonsPost = { id: `doc-commons-${tag}`, body: `DOC-ONLY-COMMONS-${tag}`, author: 'ada', attachedTo: null, attachments: [],
    mentions: [], createdAt: '2027-01-01T00:00:02.000Z', postSeq: 2 };
  const board = makeBoardFixture({ conversations: [talkPost, commonsPost], postSeqEpoch: '11111111-2222-4333-8444-555555555555', nextPostSeq: 10 });
  await world(async ({ base }) => {
    const callRest = async (method, route, body) => {
      const r = await api(base, method, route, body);
      if (r.status >= 400) throw Object.assign(new Error(`${method} ${route} → ${r.status}: ${r.body?.error ?? r.text}`), { status: r.status });
      return r.body;
    };
    const execute = makeExecutor({ get: (p) => callRest('GET', p), post: (p, b) => callRest('POST', p, b), by: 'pip' });
    const listed = await callRest('GET', '/api/conversations?limit=200');
    assert.ok(listed.some((p) => p.id === talkPost.id), 'CONTROL: the talk post is served from the board file');
    assert.ok(listed.some((p) => p.id === commonsPost.id), 'CONTROL: the commons post is served from the board file');
    const routeRead = await api(base, 'GET', `/api/conversations/${encodeURIComponent(talkPost.id)}?commonsOnly=1`);
    assert.equal(routeRead.status, 404, routeRead.text);
    assert.deepEqual(routeRead.body, { error: 'not a commons post I can open', code: 'NO_SUCH_COMMONS_POST' });
    assert.ok(!routeRead.text.includes(talkPost.body), 'no talk text on the route');
    const refused = await execute('room_search', { id: talkPost.id });
    assert.equal(refused.failed, true, 'failed-style answer');
    assert.equal(refused.error, "I can't open that id: it isn't a commons post");
    assert.equal(refused.note, "I can't open that id: it isn't a commons post");
    assert.equal(refused.covered, 'Only posts in the commons can be opened here, including comments on cards.');
    assert.doesNotMatch(refused.covered, /search failed/i, 'coverage never says the search failed');
    assert.doesNotMatch(refused.note, /^The room search failed/, 'never starts with The room search failed');
    assert.doesNotMatch(refused.note, /try again later/i, 'no retry hint when trying again cannot help');
    assert.deepEqual(refused.results, []);
    assert.equal(refused.total, null);
    assert.ok(!JSON.stringify(refused).includes(talkPost.body), 'no talk text through the executor');
    const opened = await execute('room_search', { id: commonsPost.id });
    assert.notEqual(opened.failed, true, 'CONTROL: the commons post in the same file opens by id');
    assert.equal(opened.id, commonsPost.id);
    assert.equal(opened.text, commonsPost.body);
  }, { board });
});

test('S7d room_search id and the commonsOnly route refuse a redacted post with the same not-a-commons-post answer', { skip: SKIP, timeout: 180000 }, async () => {
  await world(async ({ base, gc }) => {
    const callRest = async (method, route, body) => {
      const r = await api(base, method, route, body);
      if (r.status >= 400) throw Object.assign(new Error(`${method} ${route} → ${r.status}: ${r.body?.error ?? r.text}`), { status: r.status });
      return r.body;
    };
    const execute = makeExecutor({ get: (p) => callRest('GET', p), post: (p, b) => callRest('POST', p, b), by: 'pip' });
    const secret = `REDACTED-SECRET-${mark('s7d')}`;
    const made = await api(base, 'POST', '/api/conversations', { author: 'ada', body: secret });
    assert.equal(made.status, 201, made.text);
    const id = made.body.id;
    const before = await api(base, 'GET', `/api/conversations/${encodeURIComponent(id)}?commonsOnly=1`);
    assert.equal(before.status, 200, before.text);
    assert.equal(before.body.id, id);
    const x = await gc.update({ kind: 'post.redact', opId: `urn:ex:op/redact/${id}`, actor: 'https://scrumboard.local/person/ada',
      post: { id }, authorityRef: 'test', occurredAt: new Date().toISOString() });
    assert.equal(x.outcome, 'APPLIED', JSON.stringify(x).slice(0, 300));
    const routeRead = await api(base, 'GET', `/api/conversations/${encodeURIComponent(id)}?commonsOnly=1`);
    assert.equal(routeRead.status, 404, routeRead.text);
    assert.deepEqual(routeRead.body, { error: 'not a commons post I can open', code: 'NO_SUCH_COMMONS_POST' });
    assert.ok(!routeRead.text.includes(secret), 'no redacted text on the route');
    const refused = await execute('room_search', { id });
    assert.equal(refused.failed, true, 'failed-style answer');
    assert.equal(refused.error, "I can't open that id: it isn't a commons post");
    assert.equal(refused.note, "I can't open that id: it isn't a commons post");
    assert.equal(refused.covered, 'Only posts in the commons can be opened here, including comments on cards.');
    assert.doesNotMatch(refused.covered, /search failed/i, 'coverage never says the search failed');
    assert.doesNotMatch(refused.note, /^The room search failed/, 'never starts with The room search failed');
    assert.doesNotMatch(refused.note, /try again later/i, 'no retry hint when trying again cannot help');
    assert.deepEqual(refused.results, []);
    assert.equal(refused.total, null);
    assert.ok(!JSON.stringify(refused).includes(secret), 'no redacted text through the executor');
  });
});

test('S7b DOCUMENT-RESIDENT, NOT-YET-GRAPH-HELD talk posts are filtered before counts/limits under cap pressure, with graph and fallback marker cases', { skip: SKIP, timeout: 240000 }, async () => {
  const Q = mark('s7doc');
  const longQuery = `${Q} ${'z'.repeat(210)}`;
  assert.ok(longQuery.length > 200, 'the fallback query is over the graph fast path\'s 200-character pattern limit');
  const EPOCH = '11111111-2222-4333-8444-555555555555';
  const ENTITY = 'https://scrumboard.local/entity/';
  const PERSON = 'https://scrumboard.local/person/';
  const tag = `${process.pid}-${Date.now().toString(36)}`;
  const DOC_TALK_MARK = `DOC-RESIDENT-TALK-${Q}`;
  const GRAPH_TALK_MARK = `GRAPH-TALK-${Q}`;
  const CHAT_MARK = `PRIVATE-CHAT-MARKER-${Q}`;
  const LOOKUP_MARK = `KEPT-LOOKUP-ONLY-${Q}`;
  // 11 document-resident talk posts newer than the matching commons post: if the document-side commonsOnly filter is
  // removed from targetedPosts' docVisible match, these fill newest-10 and inflate the total, crowding the commons hit out.
  const docTalkIds = Array.from({ length: 11 }, (_, i) => `doc-talk-${tag}-${i}`);
  const graphTalkIds = Array.from({ length: 11 }, (_, i) => `graph-talk-${tag}-${i}`);
  const docCommons = { id: `doc-commons-${tag}`, body: `DOC-COMMONS-HIT ${Q} ${longQuery}`, author: 'ada', attachedTo: null, attachments: [], mentions: [],
    createdAt: '2027-01-01T00:00:10.000Z', postSeq: 10 };
  const docPosts = [
    docCommons,
    ...docTalkIds.map((id, i) => ({ id, body: `${DOC_TALK_MARK} ${i} ${Q} ${longQuery}`, author: 'ada', attachedTo: null, conversation: `resident-talk-${tag}`,
      attachments: [], mentions: [], createdAt: new Date(Date.UTC(2027, 0, 1, 0, 0, 21 + i)).toISOString(), postSeq: 21 + i })),
  ];
  const graphCommonsId = `graph-commons-${tag}`;
  const graphPosts = [
    { id: graphCommonsId, body: `GRAPH-COMMONS-HIT ${Q} ${longQuery}`, author: 'ada', createdAt: '2027-01-01T00:00:05.000Z', postSeq: 5 },
    ...graphTalkIds.map((id, i) => ({ id, body: `${GRAPH_TALK_MARK} ${i} ${Q} ${longQuery}`, author: 'ada',
      createdAt: new Date(Date.UTC(2027, 0, 1, 0, 2, 1 + i)).toISOString(), postSeq: 121 + i, conversation: `graph-talk-${tag}` })),
  ];
  const board = makeBoardFixture({ conversations: docPosts, postSeqEpoch: EPOCH, nextPostSeq: 200 });
  await world(async ({ base, q }) => {
    const callRest = async (method, route, body) => {
      const r = await api(base, method, route, body);
      if (r.status >= 400) throw Object.assign(new Error(`${method} ${route} → ${r.status}: ${r.body?.error ?? r.text}`), { status: r.status });
      return r.body;
    };
    const execute = makeExecutor({ get: (p) => callRest('GET', p), post: (p, b) => callRest('POST', p, b), by: 'pip' });
    // PRECONDITION: the server's document holds the talk posts, the graph does not yet hold them, and the graph holds its own.
    const listed = (await callRest('GET', '/api/conversations?limit=200')).map((c) => c.id);
    assert.ok(docTalkIds.every((id) => listed.includes(id)), 'CONTROL: the document-resident talk posts are served from the document');
    assert.ok(graphTalkIds.every((id) => listed.includes(id)), 'CONTROL: the graph-held talk posts are served too');
    const graphIds = (await q('SELECT ?s WHERE { ?s <https://scrumboard.local/ns#postSeq> ?n }')).map((b) => b.s.value.slice(ENTITY.length));
    assert.ok(docTalkIds.every((id) => !graphIds.includes(id)), 'CONTROL: the document-resident talk posts are not yet graph-held');
    assert.ok(graphTalkIds.every((id) => graphIds.includes(id)), 'CONTROL: the graph-held talk posts are graph-held');
    // Marker cases in the private surfaces: a private chat message and a kept lookup result matching both queries.
    assert.equal((await agent(base, 'pip')).status, 201);
    assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', chatBox: true })).status, 200);
    const chat = await api(base, 'POST', '/api/seats/pip/chat', { by: 'ada', body: `${CHAT_MARK} ${longQuery}` });
    assert.equal(chat.status, 201, chat.text);
    const mc = await api(base, 'POST', '/api/model-calls', call('pip', [{ index: 0, hopId: 'h0', text: `${LOOKUP_MARK} ${longQuery}` }]));
    assert.ok([200, 201].includes(mc.status), mc.text);
    // FAST (targeted graph) path: only the two commons posts count, newest first, talk and private markers absent.
    const fast = await execute('room_search', { q: Q });
    assert.equal(fast.total, 2, 'the total counts only the matching commons posts, never document-resident or graph-held talk posts');
    assert.deepEqual(fast.results.map((r) => r.id), [docCommons.id, graphCommonsId], 'both commons hits survive the cap; no talk post crowds either out');
    assert.match(fast.covered, /Searched: posts in the commons, including comments on cards\./);
    const fastText = JSON.stringify(fast);
    for (const marker of [DOC_TALK_MARK, GRAPH_TALK_MARK, CHAT_MARK, LOOKUP_MARK]) assert.ok(!fastText.includes(marker), `fast room_search carries no ${marker}`);
    for (const id of [...docTalkIds, ...graphTalkIds, chat.body.id]) assert.ok(!fastText.includes(id), `fast room_search carries no talk/private id ${id}`);
    // FALLBACK path: the same long query is over 200 characters, so it goes through mergedConversations + JS filter.
    const fallback = await execute('room_search', { q: longQuery });
    assert.match(fallback.covered, /Searched: posts in the commons, including comments on cards\./);
    assert.equal(fallback.total, 2, 'fallback also filters document-resident and graph-held talk posts before its total');
    assert.deepEqual(fallback.results.map((r) => r.id), [docCommons.id, graphCommonsId], 'fallback keeps both commons hits under cap pressure');
    const fallbackText = JSON.stringify(fallback);
    for (const marker of [DOC_TALK_MARK, GRAPH_TALK_MARK, CHAT_MARK, LOOKUP_MARK]) assert.ok(!fallbackText.includes(marker), `fallback room_search carries no ${marker}`);
    for (const id of [...docTalkIds, ...graphTalkIds, chat.body.id]) assert.ok(!fallbackText.includes(id), `fallback room_search carries no talk/private id ${id}`);
  }, {
    board,
    beforeRest: async ({ gc }) => {
      for (const p of graphPosts) {
        const r = await gc.update({ kind: 'post.import', opId: `urn:ex:op/backfill/${p.id}`, actor: `${PERSON}board`, post: {
          id: p.id, body: p.body, author: p.author, createdAt: p.createdAt, attachedTo: null, mentions: [], postSeq: p.postSeq,
          ...(p.conversation ? { conversation: p.conversation } : {}),
        } });
        assert.equal(r.outcome, 'APPLIED', JSON.stringify(r));
      }
    },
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
