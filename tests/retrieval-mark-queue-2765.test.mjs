/**
 * #2765 — the read mark's ONE queue: every fetched/offered mark attempt (its rowState read and its write) runs one at a
 * time, in arrival order; a report's marks jump to the front; each attempt has its own time limit; and the REST
 * /api/seats/:seat/fetched report waits at most a bounded budget, saying how many marks are `queued`.
 *
 * INTERFACE PINNED HERE:
 *   A  300 posts concerning one seat, opened at once through its credentialed GET /api/conversations/:id: mark writes
 *      never overlap (peak concurrent writes = 1) and all 300 rows end with retrieved.at.
 *   B  with 50 marks waiting behind a first one the test holds, a POST /api/seats/:seat/fetched report of 2 posts is
 *      answered after 3 writes, not after 52 (its marks moved to the front; the others wait at the back).
 *   C  a mark that throws does not stop the mark behind it; the queue logs it and keeps going (the rejection carries
 *      MARK_ATTEMPT_FAILED and the failure message, logged once).
 *   D  a failed mark is retried on a later fetch (scripted write, as seat-inbox-1902 M1/M2 do).
 *   E  a mark that never answers times out at attemptMs: the next mark is written, the rejection carries
 *      MARK_ATTEMPT_TIMEOUT and the log names the post, the seat and that it ran out of time once, and a later fetch of
 *      the stuck post tries it again.
 *   F  /fetched answers inside its wait budget with queued > 0 when a mark is stuck, and all marks are written after the
 *      stuck one lets go; with a quick graph queued is 0 and marked is what it was before.
 *   G  one mark running, x1 x2 x3 queued, then x3 fetched at the front: x3 is promoted, runs once next, and both callers
 *      share the same result.
 *   H  with the shared page-reader queue full, a fetched post's mark is still written: rowState reads through its own
 *      client, not the page reader's gate or queue.
 *   I  the proxy breaks the first rowState connection: that mark fails, and the next post's mark still lands (it would
 *      time out behind the lost slot on 07a4122d's dedicated one-slot gate; server-based red check, needs a local server).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { mintToken, hashToken } from '../core/credentials.mjs';
import { createRetrievalMarker } from '../core/seat-inbox.mjs';
import { deliveryIriOf } from '../core/unit3-graph.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const T = { skip: SKIP, timeout: 240000 };
const RS = 'https://scrumboard.local/ns#';
const DSID = 'rmq-2765';
const FETCHED_WAIT = 2000;
const KEYED = ['ada', 'gizmo', 'kit', 'lee', 'ash', 'pat', 'marlow', 'nico'];
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rmq-2765-'));
const DATA = path.join(TMP, 'data'); fs.mkdirSync(DATA);
const ROSTER = path.join(TMP, 'roster.json');
fs.writeFileSync(ROSTER, JSON.stringify({ seats: {
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, gizmo: { name: 'Gizmondo', glyph: 'g', color: '#c4a07c', aliases: ['Giz'] },
  kit: { name: 'Kit', glyph: 'k', color: '#a07cc4' }, lee: { name: 'Lee', glyph: 'l', color: '#7ca0c4' }, ash: { name: 'Ash', glyph: 'w', color: '#c4c47c' },
  pat: { name: 'Pat', glyph: 'p', color: '#c47c7c' }, marlow: { name: 'Marlow', glyph: 'm', color: '#8ab0c8' }, nico: { name: 'Nico', glyph: 'n', color: '#c8b08a' },
  board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' },
} }));
const TOK = Object.fromEntries(KEYED.map((s) => [s, mintToken()]));
const TOKENS = path.join(TMP, 'seat-tokens.json');
{
  const at = (h) => new Date(Date.now() + h * 3600_000).toISOString();
  fs.writeFileSync(TOKENS, JSON.stringify({ seats: Object.fromEntries(KEYED.map((s) => [s, { credentials: [{ tokenHash: hashToken(TOK[s]), scope: 'act', issuedAt: at(-1), expiresAt: at(24), issuedBy: 'test', revokedAt: null, note: null }] }])) }));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const at = () => new Date().toISOString();
const SEAT = (k) => `urn:ex:seat/${k}`;
const iri = (seat, postId) => deliveryIriOf(seat, postId);
async function until(fn, ms = 20000, what = 'the condition') {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; assert.ok(Date.now() < end, `${what} held within ${ms} ms`); await sleep(100); }
}
async function within(promise, ms, what) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} held within ${ms} ms`)), ms); })]);
  } finally { clearTimeout(timer); }
}

/** The executor proxy: counts mark writes (peak concurrency too), and can hold a retrieved write the test picks. */
function proxy(execUrl) {
  const st = { writes: [], updates: [], activeRetrieved: 0, peakRetrieved: 0, beforeRetrieved: null, beforeQuery: null, afterResponse: null, server: null, url: null };
  st.reset = () => { st.writes = []; st.updates = []; st.activeRetrieved = 0; st.peakRetrieved = 0; };
  st.server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const text = body.toString();
    const isQuery = req.method === 'POST' && req.url.startsWith('/query');
    const isUpdate = req.method === 'POST' && req.url.startsWith('/update');
    const retrieved = isUpdate && text.includes(`${RS}retrievedAt`);
    if (isUpdate) st.updates.push({ at: Date.now(), retrieved });
    let held = null;
    if (retrieved) {
      st.activeRetrieved += 1;
      st.peakRetrieved = Math.max(st.peakRetrieved, st.activeRetrieved);
      st.writes.push({ at: Date.now(), text });
      const n = st.writes.length;
      if (st.beforeRetrieved) {
        try { held = st.beforeRetrieved(text, n); } catch (e) { held = Promise.reject(e); }
      }
    }
    if (!held && isQuery && st.beforeQuery) {
      try { held = st.beforeQuery(text); } catch (e) { held = Promise.reject(e); }
    }
    try {
      if (held) await held;
      const fwd = { ...req.headers }; delete fwd.host; delete fwd['content-length']; delete fwd.connection;
      const f = await fetch(`${execUrl}${req.url}`, { method: req.method, headers: fwd, ...(req.method === 'POST' ? { body } : {}) });
      const t = await f.text();
      res.writeHead(f.status, { 'content-type': f.headers.get('content-type') || 'application/json' }); res.end(t);
      if (st.afterResponse) { try { st.afterResponse({ method: req.method, url: req.url, text }); } catch { /* a hook never breaks the proxy */ } }
    } catch { try { req.socket.destroy(); } catch { /* gone */ } }
    finally { if (retrieved) st.activeRetrieved -= 1; }
  });
  return new Promise((r) => st.server.listen(0, '127.0.0.1', () => { st.url = `http://127.0.0.1:${st.server.address().port}`; r(st); }));
}

let exec, px, rest;
const EXEC_STORE = SKIP ? null : tmpStore('rmq-2765-store-');
const ENV = {
  SCRUM_ROSTER_FILE: ROSTER, SCRUM_SEAT_TOKENS: TOKENS, SCRUM_AUTH: '', SCRUM_DATA_DIR: DATA,
  SCRUM_GRAPH_DATASET_ID: DSID,
  SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1', SCRUM_GRAPH_UNIT_LOGBORN: '1',
  SCRUM_SEAT_INBOX_TICK_MS: '300', SCRUM_LATEST_FETCHED_MIN_MS: '60000', SCRUM_ATTENTION_MIN_MS: '0',
  SCRUM_FETCHED_REPORT_WAIT_MS: String(FETCHED_WAIT),
};
before(async () => {
  if (SKIP) return;
  exec = await startExecutor({ store: EXEC_STORE, datasetId: DSID, create: true });
  px = await proxy(exec.baseUrl);
  rest = await startRestServer({ board: makeBoardFixture(), env: { ...ENV, SCRUM_GRAPH_EXECUTOR_URL: px.url } });
});
after(async () => {
  if (rest) await rest.stop();
  if (px?.server) await new Promise((r) => { px.server.closeAllConnections?.(); px.server.close(() => r()); });
  if (exec) await killExecutor(exec);
  for (const d of [TMP, EXEC_STORE]) if (d) fs.rmSync(d, { recursive: true, force: true });
});

const call = async (method, route, payload, seat = null, timeoutMs = 60000) => {
  const headers = { ...(seat ? { authorization: `Bearer ${TOK[seat]}` } : {}), ...(payload ? { 'content-type': 'application/json' } : {}) };
  const t0 = performance.now();
  const r = await fetch(`${rest.baseUrl}${route}`, { method, headers, ...(payload ? { body: JSON.stringify(payload) } : {}), signal: AbortSignal.timeout(timeoutMs) });
  const text = await r.text(); const ms = performance.now() - t0;
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, text, json, ms };
};
const say = async (author, body) => { const r = await call('POST', '/api/conversations', { author, body }, author); assert.equal(r.status, 201, r.text); return r.json; };
const rowOf = async (seat, postId) => ((await call('GET', `/api/deliveries?conversation=${encodeURIComponent(postId)}`)).json?.deliveries ?? []).find((d) => d.to === seat) ?? null;
const rowsOf = async (seat) => (await call('GET', `/api/deliveries?to=${seat}&limit=1000`)).json?.deliveries ?? [];
const read = (postId, seat) => call('GET', `/api/conversations/${encodeURIComponent(postId)}`, null, seat);
/** n posts naming `seat`, each with its row made before this returns (a later barrier row proves the reconciler passed them). */
async function postsFor(seat, n, tag) {
  const ps = [];
  for (let i = 0; i < n; i++) ps.push(await say('ada', `@${seat} ${tag} ${i} ${crypto.randomUUID()}`));
  const b = await say('ada', `@${seat} barrier ${tag} ${crypto.randomUUID()}`);
  await until(() => rowOf(seat, b.id), 90000, `the barrier row for ${seat}`);
  return ps;
}
const allRetrieved = async (seat, posts) => {
  const rows = await rowsOf(seat);
  const byId = new Map(rows.map((d) => [d.conversation, d]));
  return posts.every((p) => byId.get(p.id)?.retrieved?.at);
};

test('#2765 A 300 reads opened at once: peak concurrent mark writes = 1 and all 300 rows end retrieved', T, async () => {
  const posts = await postsFor('gizmo', 300, 'a');
  px.reset(); px.beforeRetrieved = null;
  // Real-board runs only ever threw cause ECONNRESET; retry that one, print its cause once, rethrow anything else.
  let printedThrownCause = false;
  const readRetrying = async (postId) => {
    for (let attempt = 0; ; attempt++) {
      let r;
      try {
        r = await read(postId, 'gizmo');
      } catch (e) {
        if (!printedThrownCause) {
          printedThrownCause = true;
          console.error(`[#2765] row A GET /api/conversations threw (will retry only ECONNRESET): cause=${e?.cause?.code ?? '(none)'} message=${e?.message ?? e}`);
        }
        if (e?.cause?.code === 'ECONNRESET' && attempt < 120) { await sleep(50); continue; }
        throw e;
      }
      if (attempt < 120
        && r.status === 503 && r.json?.code === 'GRAPH_UNAVAILABLE' && r.text.includes('graph read queue is full')) {
        await sleep(50);
        continue;
      }
      return r;
    }
  };
  const res = await Promise.all(posts.map((p) => readRetrying(p.id)));
  for (const r of res) assert.equal(r.status, 200, r.text.slice(0, 200));
  await until(() => allRetrieved('gizmo', posts), 90000, 'all 300 delivery rows retrieved');
  assert.equal(px.peakRetrieved, 1, `peak concurrent mark writes was ${px.peakRetrieved}`);
  assert.equal(px.writes.length, 300, 'one mark write per post');
});

test('#2765 B 50 marks waiting behind a held first: a 2-post /fetched report jumps to the front (answered after 3 writes, not 52)', T, async () => {
  const posts = await postsFor('kit', 52, 'b');
  px.reset(); px.beforeRetrieved = null;
  let releaseFirst;
  const gate = new Promise((r) => { releaseFirst = r; });
  let firstSeenResolve;
  const firstSeen = new Promise((r) => { firstSeenResolve = r; });
  px.beforeRetrieved = async (text, n) => { if (n === 1) { firstSeenResolve(); await gate; } };
  let sawReportQuery;
  const reportQuerySeen = new Promise((r) => { sawReportQuery = r; });
  px.afterResponse = (info) => {
    if (info.method === 'POST' && info.url.startsWith('/query')
      && info.text.includes(iri('kit', posts[50].id)) && info.text.includes(iri('kit', posts[51].id))) sawReportQuery();
  };
  try {
    const gets = await Promise.all(posts.slice(0, 50).map((p) => read(p.id, 'kit')));
    for (const r of gets) assert.equal(r.status, 200, r.text.slice(0, 200));
    await within(firstSeen, 15000, 'the first mark write starting');
    await sleep(350);   // all 50 setImmediate noteSeatFetch calls have joined at the back behind the held first one
    assert.equal(px.writes.length, 1, 'PRECONDITION: only the held first write has started');
    const report = call('POST', '/api/seats/kit/fetched', { posts: [posts[50].id, posts[51].id] }, 'kit');
    await within(reportQuerySeen, 15000, 'the report reading its unmarked rows');
    await sleep(150);   // the report has joined its 2 marks at the front behind the held first one
    assert.equal(px.writes.length, 1, 'PRECONDITION: the first write is still held while the report joins the front');
    releaseFirst();
    const r = await report;
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json, { checked: 2, marked: 2, queued: 0 });
    const writesAtAnswer = px.writes.length;
    assert.equal(writesAtAnswer, 3, `the report was answered after ${writesAtAnswer} writes, not 52`);
    for (const id of [posts[50].id, posts[51].id]) {
      assert.ok(px.writes.slice(0, 3).some((w) => w.text.includes(iri('kit', id))), `the report's mark for ${id} was among the first 3 writes`);
    }
    await until(() => allRetrieved('kit', posts), 60000, 'all 52 delivery rows retrieved');
    assert.equal(px.writes.length, 52, 'one write per post in all');
  } finally { releaseFirst?.(); px.beforeRetrieved = null; px.afterResponse = null; }
});

test('#2765 C a mark that throws does not stop the mark behind it; the queue logs the failure and keeps going', async () => {
  const calls = []; const logs = [];
  const m = createRetrievalMarker({
    rowState: async () => 'unmarked',
    write: async (seat, actor, postId) => { calls.push(postId); if (postId === 'c-first') throw new Error('injected: c-first threw'); return { outcome: 'APPLIED' }; },
    log: (line) => logs.push(line),
  });
  const first = m.fetched('lee', SEAT('lee'), 'c-first', at());
  const second = m.fetched('lee', SEAT('lee'), 'c-second', at());
  await assert.rejects(first, (err) => {
    assert.equal(err.code, 'MARK_ATTEMPT_FAILED');
    assert.equal(err.message, 'the read mark for c-first by lee failed: injected: c-first threw');
    return true;
  });
  await second;
  assert.deepEqual(calls, ['c-first', 'c-second'], 'the second mark ran after the first threw');
  assert.deepEqual(logs, ['[#1902] the read mark for c-first by lee failed: injected: c-first threw'], 'the failure is logged exactly once, naming post and seat');
});

test('#2765 D a failed mark is retried on a later fetch', async () => {
  let writes = 0; let stored = false;
  const m = createRetrievalMarker({
    rowState: async () => (stored ? 'marked' : 'unmarked'),
    write: async () => { writes += 1; if (writes === 1) throw new Error('injected: first write threw'); stored = true; return { outcome: 'APPLIED' }; },
    log: () => {},
  });
  await assert.rejects(m.fetched('ash', SEAT('ash'), 'd1', at()), /injected/);
  assert.equal(writes, 1); assert.equal(stored, false);
  await m.fetched('ash', SEAT('ash'), 'd1', at());
  assert.equal(writes, 2, 'the later fetch made the retry write');
  assert.equal(stored, true, 'and the row ends up marked');
  await m.fetched('ash', SEAT('ash'), 'd1', at());
  assert.equal(writes, 2, 'once marked, a further fetch writes nothing');
});

test('#2765 E a mark that never answers times out: the next mark is written, the log names post, seat and the limit, and a later fetch tries the stuck post again', { timeout: 5000 }, async () => {
  let stuck = true; let releaseStuck;
  const hold = new Promise((r) => { releaseStuck = r; });
  const calls = []; const logs = [];
  const m = createRetrievalMarker({
    rowState: async (seat, postId) => { if (postId === 'e-stuck' && stuck) await hold; return 'unmarked'; },
    write: async (seat, actor, postId) => { calls.push(postId); return { outcome: 'APPLIED' }; },
    attemptMs: 120,
    log: (line) => logs.push(line),
  });
  const first = m.fetched('pat', SEAT('pat'), 'e-stuck', at());
  const second = m.fetched('pat', SEAT('pat'), 'e-next', at());
  await assert.rejects(first, (err) => {
    assert.equal(err.code, 'MARK_ATTEMPT_TIMEOUT');
    assert.equal(err.message, 'the read mark for e-stuck by pat ran out of time after 120 ms');
    return true;
  });
  await second;
  assert.deepEqual(calls, ['e-next'], 'the stuck mark was not written; the one behind it was');
  assert.deepEqual(logs, ['[#1902] the read mark for e-stuck by pat ran out of time after 120 ms'], 'the timeout is logged exactly once, naming post, seat and limit');
  stuck = false;
  await m.fetched('pat', SEAT('pat'), 'e-stuck', at());
  assert.deepEqual(calls, ['e-next', 'e-stuck'], 'a later fetch of the stuck post tries it again');
  releaseStuck();
  await sleep(20);
  assert.deepEqual(calls, ['e-next', 'e-stuck'], 'the abandoned attempt does not write after it finally answers');
});

test('#2765 F /fetched waits at most its budget: stuck mark answers with queued > 0 and all marks land after it lets go; quick graph queued is 0', T, async () => {
  const seat = 'marlow';
  const posts = await postsFor(seat, 2, 'f1');
  px.reset();
  let releaseFirst;
  const gate = new Promise((r) => { releaseFirst = r; });
  px.beforeRetrieved = async (text, n) => { if (n === 1) await gate; };
  try {
    const g = await read(posts[0].id, seat);
    assert.equal(g.status, 200, g.text.slice(0, 200));
    await until(() => px.writes.length === 1, 10000, 'the first mark write reached the proxy and is held');
    const r = await call('POST', `/api/seats/${seat}/fetched`, { posts: [posts[0].id, posts[1].id] }, seat, 8000);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.checked, 2);
    assert.equal(r.json.marked, 0);
    assert.ok(r.json.queued >= 1, `queued is ${r.json.queued}`);
    assert.ok(r.ms < FETCHED_WAIT + 3500, `answered in ${r.ms.toFixed(0)} ms inside the ${FETCHED_WAIT} ms budget`);
    releaseFirst();
    await until(() => allRetrieved(seat, posts), 30000, 'both marks written after the stuck one lets go');
    assert.equal(px.writes.length, 2, 'one write per post');
  } finally { releaseFirst?.(); px.beforeRetrieved = null; }

  const quickSeat = 'nico';
  const quick = await postsFor(quickSeat, 2, 'f2');
  px.reset();
  const q = await call('POST', `/api/seats/${quickSeat}/fetched`, { posts: [quick[0].id, quick[1].id] }, quickSeat, 8000);
  assert.equal(q.status, 200, q.text);
  assert.deepEqual(q.json, { checked: 2, marked: 2, queued: 0 });
  const again = await call('POST', `/api/seats/${quickSeat}/fetched`, { posts: [quick[0].id, quick[1].id] }, quickSeat, 8000);
  assert.equal(again.status, 200, again.text);
  assert.deepEqual(again.json, { checked: 2, marked: 0, queued: 0 });
});

test('#2765 G one running x1 x2 x3 queued then x3 fetched at the front: x3 is promoted, written once, and both callers get the same result', async () => {
  const calls = [];
  let releaseRunning; let runningSeen;
  const hold = new Promise((r) => { releaseRunning = r; });
  const runningStarted = new Promise((r) => { runningSeen = r; });
  const m = createRetrievalMarker({
    rowState: async (seat, postId) => { if (postId === 'g-running') { runningSeen(); await hold; } return 'unmarked'; },
    write: async (seat, actor, postId) => { calls.push(postId); return { outcome: 'APPLIED' }; },
    log: () => {},
  });
  const running = m.fetched('nico', SEAT('nico'), 'g-running', at());
  await runningStarted;
  const p1 = m.fetched('nico', SEAT('nico'), 'g-x1', at());
  const p2 = m.fetched('nico', SEAT('nico'), 'g-x2', at());
  const p3 = m.fetched('nico', SEAT('nico'), 'g-x3', at());
  const p3Front = m.fetched('nico', SEAT('nico'), 'g-x3', at(), { front: true });
  assert.deepEqual(calls, [], 'PRECONDITION: x1 x2 x3 are all still queued behind the running mark');
  releaseRunning();
  const [r0, r1, r2, r3, r3Front] = await Promise.all([running, p1, p2, p3, p3Front]);
  assert.deepEqual(calls, ['g-running', 'g-x3', 'g-x1', 'g-x2'], 'x3 was promoted to the front of the back queue and ran next');
  assert.equal(calls.filter((id) => id === 'g-x3').length, 1, 'x3 was written once');
  assert.deepEqual([r0, r1, r2, r3, r3Front], [true, true, true, true, true], 'both x3 callers get the same true result');
  assert.strictEqual(p3, p3Front, 'both x3 callers joined the same attempt promise');
});

test('#2765 H with the shared page-reader queue full, a fetched post is still marked (rowState has its own client)', T, async () => {
  const seat = 'ash';
  const [post] = await postsFor(seat, 1, 'h');
  px.reset(); px.beforeRetrieved = null; px.beforeQuery = null; px.afterResponse = null;
  let releaseTarget; let releaseFillers; let targetSeen;
  const targetGate = new Promise((r) => { releaseTarget = r; });
  const fillerGate = new Promise((r) => { releaseFillers = r; });
  const targetSeenPromise = new Promise((r) => { targetSeen = r; });
  const targetTag = `<https://scrumboard.local/entity/${post.id}>`;
  px.beforeQuery = async (text) => {
    if (!text.includes('SELECT ?s ?p ?o WHERE { { BIND(<')) return;   // page post reads only; the mark's rowState query passes
    if (text.includes(targetTag)) { targetSeen(); await targetGate; return; }
    await fillerGate;
  };
  const fillerId = crypto.randomUUID();
  const pending = [];
  try {
    const targetReq = call('GET', `/api/conversations/${encodeURIComponent(post.id)}`, null, seat, 30000);
    pending.push(targetReq);
    for (let i = 0; i < 7; i++) pending.push(call('GET', `/api/conversations/${fillerId}`, null, null, 30000));
    await within(targetSeenPromise, 15000, 'the fetched post page query reaching the proxy');
    await until(async () => (await call('GET', '/api/health')).json?.readGate?.running === 8, 15000, '8 page reads running in the shared gate');
    for (let i = 0; i < 128; i++) pending.push(call('GET', `/api/conversations/${fillerId}`, null, null, 30000));
    await until(async () => (await call('GET', '/api/health')).json?.readGate?.waiting === 128, 30000, 'the shared page-reader queue full (128 waiting)');
    assert.equal((await call('GET', '/api/health')).json?.readGate?.running, 8, 'PRECONDITION: 8 page reads are running');
    releaseTarget();
    const got = await within(targetReq, 15000, 'the fetched post response');
    assert.equal(got.status, 200, got.text.slice(0, 200));
    const markedIri = iri(seat, post.id);
    await until(() => px.writes.some((w) => w.text.includes(markedIri)), 6000, 'the fetched post mark write while the page-reader queue is full');
  } finally {
    px.beforeQuery = null;
    releaseTarget?.(); releaseFillers?.();
    try { await within(Promise.allSettled(pending), 30000, 'the filled page reads draining'); } catch { /* cleanup never hides the test result */ }
  }
  const row = await rowOf(seat, post.id);
  assert.ok(row?.retrieved?.at, 'the fetched post row carries its retrieved mark');
});

test('#2765 I a broken first rowState connection fails only that mark; the next post mark still lands', T, async () => {
  const seat = 'lee';
  const posts = await postsFor(seat, 2, 'i');
  px.reset(); px.beforeRetrieved = null; px.beforeQuery = null; px.afterResponse = null;
  const firstIri = iri(seat, posts[0].id);
  const secondIri = iri(seat, posts[1].id);
  let breaks = 0;
  // beforeQuery throwing sends the proxy down its catch, destroying the client socket before it forwards the query.
  px.beforeQuery = (text) => {
    if (breaks === 0 && text.includes('SELECT ?ra WHERE') && text.includes(firstIri)) {
      breaks += 1;
      throw new Error('injected: break the first rowState connection');
    }
  };
  try {
    const r = await call('POST', `/api/seats/${seat}/fetched`, { posts: [posts[0].id, posts[1].id] }, seat, 15000);
    assert.equal(r.status, 200, r.text);
    assert.equal(breaks, 1, 'PRECONDITION: the proxy broke one rowState connection');
    assert.deepEqual(r.json, { checked: 2, marked: 1, queued: 0 }, 'the first mark failed and the next mark landed inside the report wait');
    await until(() => px.writes.some((w) => w.text.includes(secondIri)), 6000, 'the next post mark write');
    assert.ok(!px.writes.some((w) => w.text.includes(firstIri)), 'the failed mark wrote nothing');
    const secondRow = await rowOf(seat, posts[1].id);
    assert.ok(secondRow?.retrieved?.at, 'the next post row carries its retrieved mark');
    const firstRow = await rowOf(seat, posts[0].id);
    assert.ok(!firstRow?.retrieved?.at, 'the first post row remains unmarked');
    await until(() => rest.stderr().includes(`the read mark for ${posts[0].id} by ${seat} failed`), 5000, 'the server log naming the failed first mark');
  } finally {
    px.beforeQuery = null;
  }
});
