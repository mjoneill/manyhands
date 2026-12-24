/**
 * #2596 — A CHECK THAT NAMES A PERSON IS NOT SOMEONE ELSE'S YES TO GIVE.
 *
 * When a blocker names a person and someone else records it cleared, the write must carry either:
 *   - a link to a post or decision by that person, or a quote of their words, in the note; or
 *   - `withdrawn` with a reason and no `object`, which closes the check but does not count as passed.
 *
 * The named person can always clear their own check. A check already cleared is not touched.
 */

import { test } from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import { createGraphClient } from '../core/graph-client.mjs';
import assert from 'node:assert/strict';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { makeExecutor } from '../core/board-tools.mjs';

const SHA = 'ef4e050bf2658eae00605f11761909751681f87e';
const POST_BY_URSA = '11111111-1111-4111-8111-111111111111';
const POST_BY_OTHER = '22222222-2222-4222-8222-222222222222';

const api = async (baseUrl, method, path, body) => {
  const res = await fetch(`${baseUrl}${path}`, {
    method, headers: { 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

const board = (extra = {}) => makeBoardFixture({
  cards: [
    { id: 'pc-1', shortId: 1, title: 'a card with a person check', description: '', type: 'task',
      labels: [], assignees: [], column: 'planned', order: 1,
      createdAt: '2026-12-24T00:00:00.000Z', relationships: {} },
  ],
  conversations: [
    { id: POST_BY_URSA, body: 'Go ahead, you have my yes.', author: 'ursa', attachedTo: null,
      createdAt: '2026-12-24T00:00:00.000Z' },
    { id: POST_BY_OTHER, body: 'Go ahead, you have my yes.', author: 'pirro', attachedTo: null,
      createdAt: '2026-12-24T00:00:00.000Z' },
  ],
  nextShortId: 2,
  ...extra,
});

const openCheck = async (s, kind = 'witness') => {
  const r = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
    blockersUpsert: [{ person: 'ursa', kind, status: 'open', note: 'ursa must see this' }], by: 'pirro',
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
};

const clear = (s, { by, ...entry }) => api(s.baseUrl, 'PATCH', '/api/cards/1', { blockersUpsert: [entry], by });

test('#2596 clearing someone else\'s named check with no words and no withdrawal is refused, and says what to add', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await openCheck(s);
    const r = await clear(s, { person: 'ursa', status: 'cleared', object: SHA, by: 'pirro' });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(r.body.error, /ursa's own words/);
    assert.match(r.body.error, /post or decision/);
    assert.match(r.body.error, /withdrawn/);
    const fresh = await api(s.baseUrl, 'GET', '/api/cards/1');
    assert.equal(fresh.body.blockers[0].status, 'open', 'a refusal leaves the check open');
  } finally { await s.stop(); }
});

test('#2596 one real relayed yes goes through with the post linked', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await openCheck(s, 'permission');
    const r = await clear(s, {
      person: 'ursa', status: 'cleared', object: SHA, by: 'pirro',
      note: `ursa said yes in post ${POST_BY_URSA}`,
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const fresh = await api(s.baseUrl, 'GET', '/api/cards/1');
    assert.equal(fresh.body.blockers[0].status, 'cleared');
    assert.equal(fresh.body.blockers[0].recordedBy, 'pirro');
    assert.equal(fresh.body.blockers[0].object, SHA);
  } finally { await s.stop(); }
});

test('#2596 a post by someone else is not the person\'s words, but a quote of them is', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await openCheck(s);
    const wrongPost = await clear(s, {
      person: 'ursa', status: 'cleared', object: SHA, by: 'pirro',
      note: `said yes in post ${POST_BY_OTHER}`,
    });
    assert.equal(wrongPost.status, 400, JSON.stringify(wrongPost.body));
    const quote = await clear(s, {
      person: 'ursa', status: 'cleared', object: SHA, by: 'pirro',
      note: 'ursa wrote "go ahead, you have my yes"',
    });
    assert.equal(quote.status, 200, JSON.stringify(quote.body));
  } finally { await s.stop(); }
});

test('#2596 a decision by the person also counts as their words', async () => {
  const DECISION = '33333333-3333-4333-8333-333333333333';
  const s = await startRestServer({ board: board({
    decisions: [{
      '@id': `https://scrumboard.local/decision/${DECISION}`, '@type': 'scrum:Decision', identifier: DECISION,
      'scrum:statement': 'ursa approves this', 'scrum:decidedBy': 'ursa',
      'scrum:constrains': ['tests'], 'scrum:reopensIf': 'never',
    }],
  }) });
  try {
    await openCheck(s, 'decision');
    const r = await clear(s, {
      person: 'ursa', status: 'cleared', object: SHA, by: 'pirro',
      note: `decision ${DECISION.slice(0, 8)}`,
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  } finally { await s.stop(); }
});

test('#2596 with the conversations unit on, a post held only in the graph links the words', { skip: !HAVE_PY, timeout: 60_000 }, async () => {
  const DSID = `p2596-${Date.now()}`;
  const store = tmpStore('p2596-store-');
  const exec = await startExecutor({ store, datasetId: DSID, create: true });
  const s = await startRestServer({
    board: makeBoardFixture({
      cards: [{ id: 'pc-1', shortId: 1, title: 'a card with a person check', description: '', type: 'task',
        labels: [], assignees: [], column: 'planned', order: 1, createdAt: '2026-12-24T00:00:00.000Z', relationships: {} }],
      conversations: [], postSeqEpoch: '11111111-2222-4333-8444-555555555555', nextPostSeq: 100, nextShortId: 2,
    }),
    env: { SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1' },
  });
  try {
    const post = await api(s.baseUrl, 'POST', '/api/conversations', { author: 'ursa', body: 'Go ahead, you have my yes.' });
    assert.equal(post.status, 201, JSON.stringify(post.body));
    await openCheck(s, 'permission');
    const r = await clear(s, {
      person: 'ursa', status: 'cleared', object: SHA, by: 'pirro',
      note: `ursa said yes in post ${post.body.id}`,
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  } finally {
    await s.stop();
    await killExecutor(exec);
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('#2596 when the graph cannot be read, a cited post gets 503 "try again", never a words refusal', { skip: !HAVE_PY, timeout: 60_000 }, async () => {
  const DSID = `p2596-down-${Date.now()}`;
  const store = tmpStore('p2596-down-store-');
  const exec = await startExecutor({ store, datasetId: DSID, create: true });
  const s = await startRestServer({
    board: makeBoardFixture({
      cards: [{ id: 'pc-1', shortId: 1, title: 'a card with a person check', description: '', type: 'task',
        labels: [], assignees: [], column: 'planned', order: 1, createdAt: '2026-12-24T00:00:00.000Z', relationships: {} }],
      conversations: [], postSeqEpoch: '11111111-2222-4333-8444-555555555555', nextPostSeq: 100, nextShortId: 2,
    }),
    env: { SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1' },
  });
  try {
    await openCheck(s, 'permission');
    await killExecutor(exec);
    const r = await clear(s, {
      person: 'ursa', status: 'cleared', object: SHA, by: 'pirro',
      note: `ursa said yes in post ${POST_BY_URSA}`,
    });
    assert.equal(r.status, 503, JSON.stringify(r.body));
    assert.match(r.body.error, /graph could not be read/);
    assert.match(r.body.error, /try again/i);
    assert.doesNotMatch(r.body.error, /own words/);
  } finally {
    await s.stop();
    await killExecutor(exec);
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('#2596 withdrawn with a reason closes the check without an object, and does not satisfy the Done gate', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await openCheck(s);
    const r = await clear(s, {
      person: 'ursa', status: 'cleared', by: 'pirro', note: 'withdrawn: the check no longer applies',
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const fresh = await api(s.baseUrl, 'GET', '/api/cards/1');
    assert.equal(fresh.body.blockers[0].status, 'cleared');
    assert.equal(fresh.body.blockers[0].recordedBy, undefined, 'a withdrawal records no passed clearing');
    const done = await api(s.baseUrl, 'PATCH', '/api/cards/1', { column: 'done', by: 'ada' });
    assert.equal(done.status, 409, JSON.stringify(done.body));
    assert.match(JSON.stringify(done.body), /demonstration/);
  } finally { await s.stop(); }
});

test('#2596 a withdrawal needs a reason and takes no object', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await openCheck(s);
    const noReason = await clear(s, { person: 'ursa', status: 'cleared', by: 'pirro', note: 'withdrawn' });
    assert.equal(noReason.status, 400, JSON.stringify(noReason.body));
    assert.match(noReason.body.error, /reason/);
    const withObject = await clear(s, {
      person: 'ursa', status: 'cleared', object: SHA, by: 'pirro', note: 'withdrawn: not needed',
    });
    assert.equal(withObject.status, 400, JSON.stringify(withObject.body));
    assert.match(withObject.body.error, /no `object`/);
  } finally { await s.stop(); }
});

test('#2596 the named person can always clear their own check', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await openCheck(s);
    const r = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ursa', status: 'cleared', object: SHA }], by: 'ursa',
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const fresh = await api(s.baseUrl, 'GET', '/api/cards/1');
    assert.equal(fresh.body.blockers[0].recordedBy, 'ursa');
  } finally { await s.stop(); }
});

test('#2596 a check already cleared is not touched', async () => {
  const cleared = { person: 'ursa', kind: 'witness', status: 'cleared', object: SHA,
    note: 'cleared before this rule', recordedBy: 'pirro', recordedAt: '2026-12-01T00:00:00.000Z' };
  const s = await startRestServer({ board: board({
    cards: [
      { id: 'pc-1', shortId: 1, title: 'a card', description: '', type: 'task', labels: [], assignees: [],
        column: 'planned', order: 1, createdAt: '2026-12-24T00:00:00.000Z', relationships: {}, blockers: [cleared] },
    ],
  }) });
  try {
    const r = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ursa', status: 'cleared', object: SHA, note: 'echo' }], by: 'pirro',
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  } finally { await s.stop(); }
});

test('#2596 the witness_record tool still refuses a check that names someone else', async () => {
  const stored = { id: 'c-1', shortId: 7, column: 'in-progress',
    blockers: [{ person: 'ursa', kind: 'witness', status: 'open' }] };
  const calls = [];
  const ex = makeExecutor({
    get: async () => stored,
    post: async () => { calls.push('POST'); return {}; },
    patch: async () => { calls.push('PATCH'); return { ok: true }; },
    by: 'ada',
  });
  await assert.rejects(() => ex('witness_record', { card: 7, kind: 'witness', object: SHA }), /waits on ursa, not on you/);
  assert.deepEqual(calls, [], 'nothing reached the wire');
});


/** A forwarding proxy that counts executor /query calls (one prefetch = one query). */
async function startCountingProxy(execUrl) {
  const p = { queries: 0 };
  p.server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const fwd = { ...req.headers }; delete fwd.host; delete fwd['content-length']; delete fwd.connection;
    try {
      const f = await fetch(`${execUrl}${req.url}`, { method: req.method, headers: fwd, ...(req.method === 'POST' ? { body: Buffer.concat(chunks) } : {}) });
      const t = await f.text();
      if (req.method === 'POST' && req.url === '/query') p.queries++;
      res.statusCode = f.status; res.end(t);
    } catch { try { req.socket.destroy(); } catch { /* gone */ } }
  });
  await new Promise((r) => p.server.listen(0, '127.0.0.1', r));
  p.url = `http://127.0.0.1:${p.server.address().port}`;
  p.stop = () => new Promise((r) => { p.server.closeAllConnections?.(); p.server.close(() => r()); });
  return p;
}

test('#2596 post <full id> costs one graph query, not a short-id search too', { skip: !HAVE_PY, timeout: 60_000 }, async () => {
  const DSID = `p2596-count-${Date.now()}`;
  const store = tmpStore('p2596-count-store-');
  const exec = await startExecutor({ store, datasetId: DSID, create: true });
  const proxy = await startCountingProxy(exec.baseUrl);
  const s = await startRestServer({
    board: makeBoardFixture({
      cards: [{ id: 'pc-1', shortId: 1, title: 'a card with a person check', description: '', type: 'task',
        labels: [], assignees: [], column: 'planned', order: 1, createdAt: '2026-12-24T00:00:00.000Z', relationships: {} }],
      conversations: [], postSeqEpoch: '11111111-2222-4333-8444-555555555555', nextPostSeq: 100, nextShortId: 2,
    }),
    env: { SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: proxy.url, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1' },
  });
  try {
    const post = await api(s.baseUrl, 'POST', '/api/conversations', { author: 'ursa', body: 'Go ahead.' });
    assert.equal(post.status, 201, JSON.stringify(post.body));
    await openCheck(s, 'permission');
    proxy.queries = 0;
    const r = await clear(s, {
      person: 'ursa', status: 'cleared', object: SHA, by: 'pirro',
      note: `ursa said yes in post ${post.body.id}`,
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(proxy.queries, 1, 'the full id is one query; no short-prefix search on top');
  } finally {
    await s.stop();
    await killExecutor(exec);
    await proxy.stop();
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('#2596 a full decision id held only in the graph counts as the person\'s words', { skip: !HAVE_PY, timeout: 60_000 }, async () => {
  const DSID = `p2596-dec-${Date.now()}`;
  const store = tmpStore('p2596-dec-store-');
  const exec = await startExecutor({ store, datasetId: DSID, create: true });
  const proxy = await startCountingProxy(exec.baseUrl);
  const DEC = crypto.randomUUID();
  const gc = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: DSID });
  const wr = await gc.update({ kind: 'decision.create', opId: `urn:ex:op/p2596/dec/${DEC}`, actor: 'https://scrumboard.local/person/ursa',
    decision: { iri: `https://scrumboard.local/decision/${DEC}`, identifier: DEC, statement: 'ursa approves this',
      decidedBy: 'https://scrumboard.local/person/ursa', constrains: ['tests'], reopensIf: 'never', dateCreated: new Date().toISOString() } });
  assert.equal(wr.outcome, 'APPLIED', JSON.stringify(wr));
  const s = await startRestServer({
    board: makeBoardFixture({
      cards: [{ id: 'pc-1', shortId: 1, title: 'a card with a person check', description: '', type: 'task',
        labels: [], assignees: [], column: 'planned', order: 1, createdAt: '2026-12-24T00:00:00.000Z', relationships: {} }],
      conversations: [], postSeqEpoch: '11111111-2222-4333-8444-555555555555', nextPostSeq: 100, nextShortId: 2,
    }),
    env: { SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: proxy.url,
      SCRUM_GRAPH_UNIT_CONVERSATIONS: '1' },
  });
  try {
    await openCheck(s, 'decision');
    proxy.queries = 0;
    const r = await clear(s, {
      person: 'ursa', status: 'cleared', object: SHA, by: 'pirro',
      note: `decision ${DEC}`,
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(proxy.queries, 1, 'the full decision id is one union query');
  } finally {
    await s.stop();
    await killExecutor(exec);
    await proxy.stop();
    fs.rmSync(store, { recursive: true, force: true });
  }
});
