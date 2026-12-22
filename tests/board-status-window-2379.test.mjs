/**
 * #2379 — an open board tab must not be able to slow the whole board down.
 *
 * Measured 2026-12-22 on the live board (74,716 posts): GET /api/board/status ran ORDER BY over every post to keep the
 * newest ten (4.2 s alone, 5.6–12 s with a tab open), past REST's 3 s bound, so it answered 503 every time while the
 * engine kept working. The page polled it every 5 s with setInterval, so reads piled up; closing the tabs dropped slow
 * database time from 96–242 s a minute to 13–72 s.
 *
 *   W1  on a real executor: board/status and ?limit=N return the newest live posts and the right total over a top of
 *       the number range that is sparse (missing numbers, redacted posts) with the document's counter lagging, and
 *       neither sends a query that sorts every post. CONTROL: a filtered read still does, so the detector can see one.
 *       (targeted-reads-t1 and posts-retire-1626 pin parity on mixed corpora.)
 *   P1  the page's poll helper (its source, read from index.html): a poll does not start while its last is waiting
 *   P2  after a failure it waits longer (5 s → 10 s → 20 s …, at most 60 s); one answer resets it; a throw is a failure
 *   P3  both page polls that read the posts go through it
 *   P4  the conversation feed poll (the one a live tab uses) reports a 503, a network error and a failed tip read
 *       as failures, so its wait grows (a bare `return` would count as an answer)
 *   W2  a top too sparse for the widest window (3,200 numbers) falls back to the full sort and answers right
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import http from 'node:http';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGE = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const DSID = 'bsw-test';
const PERSON = 'https://scrumboard.local/person/';
const EPOCH_DOC = '11111111-2222-4333-8444-555555555555';
const ROSTER_FILE = path.join(os.tmpdir(), `bsw-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, bea: { name: 'Bea', glyph: 'b', color: '#c48ab0' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
process.on('exit', () => { try { fs.unlinkSync(ROSTER_FILE); } catch { /* gone */ } });

/** The helper's own source, cut from the page and run against a clock the test controls. */
const pageFn = (sig) => {
  const start = PAGE.indexOf(sig);
  assert.ok(start >= 0, `the page defines ${sig}`);
  return PAGE.slice(start, PAGE.indexOf('\n}\n', start) + 2);
};
function loadSerialPoll(clock) {
  // eslint-disable-next-line no-new-func
  return new Function('Date', `${pageFn('function serialPoll(')}; return serialPoll;`)({ now: () => clock.t });
}

test('#2379 P1 — a poll does not start while its last one is still waiting', async () => {
  const clock = { t: 0 };
  const serialPoll = loadSerialPoll(clock);
  let started = 0; let release;
  const poll = serialPoll(() => { started += 1; return new Promise((r) => { release = r; }); }, 5000);
  poll(); clock.t += 5000; poll(); clock.t += 5000; poll();
  assert.equal(started, 1, 'two more ticks while the first read waited started nothing');
  release(true); await new Promise((r) => setImmediate(r));
  clock.t += 5000; poll();
  assert.equal(started, 2, 'CONTROL: once it answered, the next tick runs');
});

test('#2379 P2 — after a failure the next poll waits longer, at most 60 s; an answer resets it; a throw counts', async () => {
  const clock = { t: 0 };
  const serialPoll = loadSerialPoll(clock);
  let ok = false; let calls = 0; let boom = false;
  const poll = serialPoll(async () => { calls += 1; if (boom) throw new Error('x'); return ok; }, 5000);
  const tickTo = async (t) => { clock.t = t; await poll(); };
  await tickTo(5000);  assert.equal(calls, 1); assert.equal(poll.state().nextAt, 5000 + 10000, 'first failure: wait 10 s');
  await tickTo(10000); assert.equal(calls, 1, 'a tick inside the wait does nothing');
  await tickTo(15000); assert.equal(calls, 2); assert.equal(poll.state().nextAt, 15000 + 20000, 'second: 20 s');
  await tickTo(35000); await tickTo(75000); await tickTo(155000); await tickTo(315000);
  assert.equal(poll.state().nextAt - 315000, 60000, 'capped at 60 s');
  ok = true; await tickTo(375000);
  assert.deepEqual([poll.state().failures, poll.state().nextAt], [0, 0], 'one answer resets it');
  await tickTo(380000); assert.equal(calls, 8, 'CONTROL: answered polls run every tick');
  boom = true; await tickTo(385000);
  assert.equal(poll.state().failures, 1, 'a throw is a failure, and it never escapes the timer');
  assert.equal(poll.state().inFlight, false);
});

test('#2379 P4 — the conversation feed poll reports a 503, a network error and a failed tip read as failures, so its wait grows', async () => {
  const clock = { t: 0 };
  const serialPoll = loadSerialPoll(clock);
  const answers = [];   // what the next fetch answers, in order
  let fetches = 0;
  const fetchStub = async () => { fetches += 1; const a = answers.shift(); if (a === 'net') throw new TypeError('network'); return { status: a.status, ok: a.status < 300, json: async () => a.body }; };
  // eslint-disable-next-line no-new-func
  const feed = new Function('fetch', 'CONVS_PAGE_SIZE', `let _convFeedBusy = false; let _convFeedCursor = 'c1'; const merged = [];
    function _mergeFreshConversations(c) { merged.push(...c); }
    ${pageFn('async function fetchConversationTip(')}
    let _convFeedOff = false;
    ${pageFn('async function pollConversationFeed(')}
    return pollConversationFeed;`)(fetchStub, 50);
  const poll = serialPoll(feed, 5000);
  answers.push({ status: 503, body: { error: 'x' } });
  clock.t = 5000; await poll();
  assert.equal(poll.state().failures, 1, 'a 503 is a failure');
  assert.equal(poll.state().nextAt, 15000, 'and the next poll waits 10 s');
  answers.push('net');
  clock.t = 15000; await poll();
  assert.equal(poll.state().failures, 2, 'a network error is a failure');
  answers.push({ status: 409, body: {} }, { status: 503, body: {} });
  clock.t = 35000; await poll();
  assert.equal(poll.state().failures, 3, 'a 409 whose tip read fails is a failure');
  answers.push({ status: 200, body: { conversations: [], nextAfterCommit: 'c2', phase: 'live' } });
  clock.t = 75000; await poll();
  assert.equal(poll.state().failures, 0, 'CONTROL: a good page resets it');
  assert.equal(fetches, 5);
});

test('#2379 P3 — both page polls that read the posts go through the helper', () => {
  assert.match(PAGE, /const pollBoard = serialPoll\(pollBoardOnce, BOARD_POLL_INTERVAL_MS\);/);
  assert.match(PAGE, /const pollConversations = serialPoll\(pollConversationsOnce, CONVS_POLL_INTERVAL_MS\);/);
  assert.match(PAGE, /if \(!data\) return false;/, 'a failed board read is reported to the helper as a failure');
  assert.doesNotMatch(PAGE, /async function pollBoard\(\)|function pollConversations\(\)/, 'no unwrapped poll of the same name is left');
});

/** A forwarding proxy that records every query the server sends the executor. */
async function startRecordingProxy(execUrl) {
  const p = { queries: [] };
  p.server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const fwd = { ...req.headers }; delete fwd.host; delete fwd['content-length']; delete fwd.connection;
    if (req.method === 'POST' && req.url === '/query') p.queries.push(Buffer.concat(chunks).toString());   // the body is the SPARQL text
    try {
      const f = await fetch(`${execUrl}${req.url}`, { method: req.method, headers: fwd, ...(req.method === 'POST' ? { body: Buffer.concat(chunks) } : {}) });
      res.statusCode = f.status; res.end(await f.text());
    } catch { try { req.socket.destroy(); } catch { /* gone */ } }
  });
  await new Promise((r) => p.server.listen(0, '127.0.0.1', r)); p.url = `http://127.0.0.1:${p.server.address().port}`;
  p.stop = () => new Promise((r) => { p.server.closeAllConnections?.(); p.server.close(() => r()); });
  return p;
}
const SORTS_EVERY_POST = (q) => /ORDER BY/i.test(q) && /postSeq/.test(q) && !/VALUES \?n/.test(q);

// numbers 1..600 with the top sparse: 560..600 are mostly redacted, and 400..559 are missing entirely (never applied),
// so the first window (200 numbers) finds too few live posts and must widen
const NUMS = [...Array.from({ length: 399 }, (_, i) => i + 1), ...Array.from({ length: 41 }, (_, i) => 560 + i)];
const TOMB = new Set(NUMS.filter((n) => n >= 560 && n % 5 !== 0));   // 560..600: only multiples of 5 stay live (9 posts)

test('#2379 W1 — board/status and ?limit=N give the newest live posts without sorting every post, over a sparse, redacted top', { skip: HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)' }, async (t) => {
  const store = tmpStore('bsw-2379-');
  const exec = await startExecutor({ store, datasetId: DSID, create: true });
  const proxy = await startRecordingProxy(exec.baseUrl);
  t.after(async () => { await proxy.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); });   // after the executor has exited
  const gc = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: DSID });
  const at = (n) => new Date(Date.UTC(2026, 5, 1) + n * 60000).toISOString();
  for (const n of NUMS) {
    const id = `bsw-p-${String(n).padStart(4, '0')}`;
    const r = await gc.update({ kind: 'post.import', opId: `urn:ex:op/backfill/${id}`, actor: `${PERSON}board`, post: { id, body: `post ${n}`, author: n % 2 ? 'ada' : 'bea', createdAt: at(n), attachedTo: null, mentions: [], postSeq: n } });
    assert.equal(r.outcome, 'APPLIED', JSON.stringify(r));
    if (TOMB.has(n)) { const x = await gc.update({ kind: 'post.redact', opId: `urn:ex:op/redact/${id}`, actor: `${PERSON}ada`, post: { id }, authorityRef: 'test-authority-ref', occurredAt: new Date().toISOString() }); assert.equal(x.outcome, 'APPLIED', JSON.stringify(x)); }
  }
  const live = NUMS.filter((n) => !TOMB.has(n)).map((n) => `bsw-p-${String(n).padStart(4, '0')}`);
  // the document's counter lags the graph on purpose: the window must not be anchored to it
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1, conversations: [], postSeqEpoch: EPOCH_DOC, nextPostSeq: 300 }),
    env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: proxy.url, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1' } });
  t.after(() => srv.stop());

  proxy.queries.length = 0;
  const st = await (await fetch(`${srv.baseUrl}/api/board/status`)).json();
  const statusQueries = [...proxy.queries];
  assert.equal(st.conversationsTotal, live.length, 'the total counts live posts');
  assert.deepEqual(st.recentConversations.map((c) => c.id), live.slice(-10), 'the ten newest live posts, oldest first, across the gap');
  assert.ok(statusQueries.length > 0, 'CONTROL: the proxy saw the status route\'s queries');
  assert.deepEqual(statusQueries.filter(SORTS_EVERY_POST), [], 'board/status sent no query that sorts every post');

  proxy.queries.length = 0;
  const lim = await fetch(`${srv.baseUrl}/api/conversations?limit=5`);
  assert.deepEqual((await lim.json()).map((c) => c.id), live.slice(-5));
  assert.equal(lim.headers.get('x-total-count'), String(live.length));
  assert.deepEqual(proxy.queries.filter(SORTS_EVERY_POST), [], '?limit=5 sent no query that sorts every post');

  proxy.queries.length = 0;
  const byAuthor = await fetch(`${srv.baseUrl}/api/conversations?limit=5&author=bea`);
  assert.equal(byAuthor.status, 200);
  assert.ok(proxy.queries.some(SORTS_EVERY_POST), 'CONTROL: a filtered read still uses the full sort, so the detector can see one');
});

test('#2379 W2 — a top too sparse for the widest window falls back to the full sort and still answers right', { skip: HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)' }, async (t) => {
  const store = tmpStore('bsw2-2379-');
  const exec = await startExecutor({ store, datasetId: DSID, create: true });
  const proxy = await startRecordingProxy(exec.baseUrl);
  t.after(async () => { await proxy.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); });   // after the executor has exited
  const gc = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: DSID });
  const nums = [1, 2, 3, 4, 5, 5001, 5002, 5003, 5004, 5005];   // 4,995 missing numbers between: wider than the 3,200 cap
  const at = (n) => new Date(Date.UTC(2026, 5, 1) + n * 60000).toISOString();
  for (const n of nums) {
    const id = `bsw2-p-${String(n).padStart(4, '0')}`;
    const r = await gc.update({ kind: 'post.import', opId: `urn:ex:op/backfill/${id}`, actor: `${PERSON}board`, post: { id, body: `post ${n}`, author: 'ada', createdAt: at(n), attachedTo: null, mentions: [], postSeq: n } });
    assert.equal(r.outcome, 'APPLIED', JSON.stringify(r));
  }
  const ids = nums.map((n) => `bsw2-p-${String(n).padStart(4, '0')}`);
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1, conversations: [], postSeqEpoch: EPOCH_DOC, nextPostSeq: 5006 }),
    env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: proxy.url, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1' } });
  t.after(() => srv.stop());
  proxy.queries.length = 0;
  const lim = await fetch(`${srv.baseUrl}/api/conversations?limit=10`);
  assert.deepEqual((await lim.json()).map((c) => c.id), ids, 'all ten posts, oldest first');
  assert.equal(lim.headers.get('x-total-count'), '10');
  assert.equal(proxy.queries.filter((q) => /VALUES \?n/.test(q)).length, 3, 'three windows were tried (200, 800, 3,200 numbers)');
  assert.equal(proxy.queries.filter(SORTS_EVERY_POST).length, 1, 'then the full sort answered, once');
  const st = await (await fetch(`${srv.baseUrl}/api/board/status`)).json();
  assert.deepEqual(st.recentConversations.map((c) => c.id), ids, 'board/status gives the same ten');
});
