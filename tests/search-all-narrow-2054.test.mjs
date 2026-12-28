/**
 * #2054 — POST /api/search/all narrows the graph read for posts.
 *
 * With the conversations unit on, the old path read every post (and every
 * attachment), then BM25-ranked them. The graph path now:
 *   - asks the graph for only the matching posts' ids and text, through one
 *     single-slot search reader;
 *   - gets the corpus count and total text length from one cached graph query;
 *   - ranks those texts with scanRank;
 *   - fetches author/date/card/talk for only the top k posts, in one query.
 * The document path (unit off) is unchanged, and the graph path never falls
 * back to the whole-board postsView read. Tests use made-up seats ada, bo, cy.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { scanRank, tokenize } from '../core/cross-search.mjs';
import { REFUSAL_CODES } from '../core/refusal-record.mjs';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { createGraphClient } from '../core/graph-client.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── pure: narrowed ranking keeps the whole-corpus BM25 numbers ──────────────

const purePosts = [
  { '@id': 'p1', text: 'the quokka arrived at noon' },
  { '@id': 'p2', text: 'a lantern glowed by the quokka' },
  { '@id': 'p3', text: 'see #123 for the dated note' },
  { '@id': 'p4', text: 'the review was on 2026-09-17' },
  { '@id': 'p5', text: 'ordinary chatter about lunch' },
  { '@id': 'p6', text: 'quokka quokka quokka in the mine' },
];
const pureTerms = (q) => [...new Set(tokenize(q).map((t) => t.toLowerCase()))];
const pureMatching = (q) => {
  const terms = pureTerms(q);
  return purePosts.filter((p) => terms.some((t) => p.text.toLowerCase().includes(t)));
};

test('#2054 scanRank {total,totalLength} gives the same hits, order and exact scores as the full scan', () => {
  const totalLength = purePosts.reduce((n, p) => n + p.text.length, 0);
  for (const q of ['quokka', 'quokka lantern', '#123', '09-17', 'zzzznotfound', 'the and of']) {
    const old = scanRank(purePosts, q, { k: 50 });
    const narrowed = scanRank(pureMatching(q), q, { k: 50, total: purePosts.length, totalLength });
    assert.deepEqual(narrowed, old, `query ${JSON.stringify(q)}`);
    assert.equal(narrowed.searched, purePosts.length, `searched stays every post for ${JSON.stringify(q)}`);
  }
  assert.ok(scanRank(purePosts, 'quokka', { k: 50 }).hits.length >= 2, 'CONTROL: quokka really matches');
  assert.equal(scanRank(purePosts, 'the and of', { k: 50 }).hits.length, 0, 'CONTROL: common words have no terms');
});

test('#2054 the old queue, SEARCH_BUSY code and wait env var are gone', () => {
  assert.ok(!REFUSAL_CODES.has('SEARCH_BUSY'), 'SEARCH_BUSY is not a registered refusal code');
  const src = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.ok(!/acquireSearchPostsSlot|releaseSearchPostsSlot|SCRUM_SEARCH_POSTS_WAIT_MS/.test(src), 'the old posts-search queue is gone');
  assert.ok(!/SEARCH_BUSY/.test(src), 'no SEARCH_BUSY code remains in the server');
});

test('#2054 a failed search read keeps the exact reason and old reason only in detail', () => {
  const src = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.ok(src.includes("reason: 'search read failed (the shared gate counts a lost read)', detail: r.reason"), 'wrapper uses the exact reason constant and keeps the old reason in detail');
});

// ── served with a real executor ─────────────────────────────────────────────

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const DSID = 'narrow-2054';
const PERSON = 'https://scrumboard.local/person/';
const EPOCH_DOC = '11111111-2222-4333-8444-555555555555';

const ROSTER_FILE = path.join(os.tmpdir(), `narrow-2054-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: {
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' },
  bo: { name: 'Bo', glyph: 'b', color: '#c48ab0' },
  cy: { name: 'Cy', glyph: 'c', color: '#88aadd' },
} }));
after(() => { try { fs.unlinkSync(ROSTER_FILE); } catch { /* gone */ } });

function makeVisible() {
  const authors = ['ada', 'bo', 'cy'];
  const posts = [];
  for (let i = 1; i <= 42; i += 1) {
    let body = `ordinary note ${i} in the room`;
    if (i % 5 === 0) body = `quokka sighting number ${i}`;
    if (i % 7 === 0) body = `lantern glow number ${i}`;
    if (i % 11 === 0) body = `card #123 note ${i}`;
    if (i % 13 === 0) body = `dated 2026-09-17 item ${i}`;
    if (i % 17 === 0) body = `card #123 dated 2026-09-17 item ${i}`;
    posts.push({
      id: `p-${String(i).padStart(3, '0')}`, body: `${body} harbor`, author: authors[i % 3], attachedTo: null, mentions: [],
      createdAt: new Date(Date.UTC(2026, 8, 1) + i * 60000).toISOString(), postSeq: i,
    });
  }
  const specials = [
    ['sp-dot', 'literal a.b(c only', 'ada'],
    ['sp-plain-dot', 'plain axbyc should not match the dot query', 'bo'],
    ['sp-quote', 'say "hi" with quotes', 'cy'],
    ['sp-plain-hi', 'say hi without quotes', 'ada'],
    ['sp-slash', 'back\\slash here', 'bo'],
    ['sp-plain-slash', 'backslash plain here', 'cy'],
  ];
  let seq = 43;
  for (const [id, body, author] of specials) {
    posts.push({
      id, body: `${body} harbor`, author, attachedTo: null, mentions: [],
      createdAt: new Date(Date.UTC(2026, 8, 1) + seq * 60000).toISOString(), postSeq: seq,
    });
    seq += 1;
  }
  return posts;
}

const emojiBodies = ['😀', '🎉', '🚀', '🦊', '🌙', '🔥'];
function makeEmojiPosts() {
  return emojiBodies.map((emoji, i) => ({
    id: `em-${i}`, body: `sparkle ${emoji.repeat(3)} note ${i}`, author: 'ada', attachedTo: null, mentions: [],
    createdAt: new Date(Date.UTC(2026, 8, 3) + i * 60000).toISOString(), postSeq: 201 + i,
  }));
}

const postPayload = (p) => ({
  id: p.id, body: p.body, author: p.author, createdAt: p.createdAt, attachedTo: p.attachedTo,
  mentions: p.mentions, postSeq: p.postSeq,
});

const isTotals = (body) => /COUNT\(\?s\) AS \?c/.test(body) && /STRLEN\(STR\(/.test(body);
const isMatch = (body) => /SELECT \?s \?text WHERE/.test(body) && /REGEX\(STR\(\?text\)/.test(body);
const isDetail = (body) => /VALUES \?s/.test(body) && /\?s \?p \?o/.test(body) && !/<https:\/\/scrumboard\.local\/ns#postSeq> \?n \. \?s \?p \?o/.test(body);
const isWholePosts = (body) => /<https:\/\/scrumboard\.local\/ns#postSeq> \?n \. \?s \?p \?o/.test(body) || /attachmentOf> \?post/.test(body);
const entityIris = (body) => [...new Set(body.match(/<https:\/\/scrumboard\.local\/entity\/[^>]+>/g) || [])];

function startProxy(execUrl, state) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const body = raw.toString('utf8');
    const isQuery = req.method === 'POST' && req.url.startsWith('/query');
    const entry = { method: req.method, url: req.url, body, t0: performance.now(), t1: null };
    if (isQuery) state.log.push(entry);
    try {
      if (isQuery && state.failQuery && state.failQuery(body)) {
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json');
        res.end('{"error":"forced query failure"}');
        return;
      }
      if (isQuery && state.dropQuery && state.dropQuery(body)) {
        req.socket.destroy();
        return;
      }
      if (isQuery && state.truncateQuery && state.truncateQuery(body)) {
        req.socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{"head":{"vars":[');
        req.socket.end();
        return;
      }
      if (isQuery && state.beforeQuery) await state.beforeQuery(entry, body);
      const delay = isQuery && state.queryDelay ? Number(state.queryDelay(body)) || 0 : 0;
      if (delay > 0) await sleep(delay);
      const headers = { ...req.headers };
      delete headers.host; delete headers['content-length']; delete headers.connection;
      const fwd = await fetch(`${execUrl}${req.url}`, {
        method: req.method, headers, ...(req.method === 'POST' ? { body: raw } : {}),
      });
      const text = await fwd.text();
      res.statusCode = fwd.status;
      if (fwd.headers.get('content-type')) res.setHeader('content-type', fwd.headers.get('content-type'));
      res.end(text);
    } catch {
      try { req.socket.destroy(); } catch { /* gone */ }
    } finally {
      entry.t1 = performance.now();
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      state.server = server;
      state.url = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
}
const stopProxy = (state) => new Promise((resolve) => {
  if (!state.server) return resolve();
  state.server.closeAllConnections?.();
  state.server.close(() => resolve());
});

const searchAll = async (base, body, { signal } = {}) => {
  const res = await fetch(`${base}/api/search/all`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: signal ?? AbortSignal.timeout(60000),
  });
  const text = await res.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const idsOf = (r) => (r.body?.posts?.hits || []).map((h) => h.id);

let memoWorld = null;
function worlds() {
  if (memoWorld) return memoWorld;
  memoWorld = (async () => {
    const visible = makeVisible();
    const emojiPosts = makeEmojiPosts();
    const baseline = await startRestServer({
      board: makeBoardFixture({ conversations: visible.map((p) => ({ ...p })), postSeqEpoch: EPOCH_DOC, nextPostSeq: 200 }),
      env: { SCRUM_ROSTER_FILE: ROSTER_FILE },
    });
    let exec = null, store = null, candidate = null;
    const extras = [];
    const proxy = { log: [], queryDelay: null, beforeQuery: null, failQuery: null, dropQuery: null, truncateQuery: null, server: null, url: null };
    try {
      store = tmpStore('narrow-2054-');
      exec = await startExecutor({ store, datasetId: DSID, create: true });
      await startProxy(exec.baseUrl, proxy);
      const client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: DSID, timeoutMs: 30000 });
      for (const p of visible) {
        const graph = p.id.startsWith('sp-') || p.postSeq % 3 === 0 || p.postSeq % 3 === 2;
        if (!graph) continue;
        const r = await client.update({
          kind: 'post.import', opId: `urn:ex:op/backfill/${p.id}`, actor: `${PERSON}ada`, post: postPayload(p),
        });
        assert.equal(r.outcome, 'APPLIED', `import ${p.id}: ${JSON.stringify(r)}`);
      }
      const secret = {
        id: 'r-secret', body: 'quokka lantern #123 2026-09-17 hidden', author: 'ada', attachedTo: null, mentions: [],
        createdAt: new Date(Date.UTC(2026, 8, 2)).toISOString(), postSeq: 99,
      };
      assert.equal((await client.update({
        kind: 'post.import', opId: `urn:ex:op/backfill/${secret.id}`, actor: `${PERSON}ada`, post: postPayload(secret),
      })).outcome, 'APPLIED');
      assert.equal((await client.update({
        kind: 'post.redact', opId: `urn:ex:op/redact/${secret.id}`, actor: `${PERSON}bo`,
        post: { id: secret.id }, authorityRef: 'test-authority-ref', occurredAt: new Date().toISOString(),
      })).outcome, 'APPLIED');

      // Document side: doc-only posts and stale copies of graph-overlap posts, plus the redacted post's stale copy.
      const docPosts = [
        ...visible.filter((p) => !p.id.startsWith('sp-') && (p.postSeq % 3 === 1 || p.postSeq % 3 === 2)).map((p) => ({ ...p })),
        { ...secret },
      ];
      const candidateEnv = {
        SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: DSID,
        SCRUM_GRAPH_EXECUTOR_URL: proxy.url, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1',
      };
      const boardFor = (posts) => makeBoardFixture({ conversations: posts.map((p) => ({ ...p })), postSeqEpoch: EPOCH_DOC, nextPostSeq: 200 });
      candidate = await startRestServer({ board: boardFor(docPosts), env: candidateEnv });
      const openCandidate = async () => {
        const s = await startRestServer({ board: boardFor(docPosts), env: candidateEnv });
        extras.push(s);
        return s;
      };
      let emojiDone = null;
      const importEmoji = () => emojiDone ||= (async () => {
        for (const p of emojiPosts) {
          const r = await client.update({
            kind: 'post.import', opId: `urn:ex:op/backfill/${p.id}`, actor: `${PERSON}ada`, post: postPayload(p),
          });
          assert.equal(r.outcome, 'APPLIED', `import ${p.id}: ${JSON.stringify(r)}`);
        }
        return emojiPosts;
      })();
      const stop = async () => {
        for (const s of extras) await s.stop().catch(() => {});
        if (candidate) await candidate.stop();
        await baseline.stop();
        await stopProxy(proxy);
        if (exec) await killExecutor(exec);
        if (store) fs.rmSync(store, { recursive: true, force: true });
      };
      return { visible, docPosts, emojiPosts, baseline, candidate, proxy, exec, client, openCandidate, boardFor, importEmoji, stop };
    } catch (e) {
      if (candidate) await candidate.stop().catch(() => {});
      for (const s of extras) await s.stop().catch(() => {});
      await baseline.stop().catch(() => {});
      await stopProxy(proxy);
      if (exec) await killExecutor(exec);
      if (store) fs.rmSync(store, { recursive: true, force: true });
      throw e;
    }
  })();
  return memoWorld;
}
after(async () => {
  if (!memoWorld) return;
  const w = await memoWorld.catch(() => null);
  if (w) await w.stop();
});

// ── parity with the old path ────────────────────────────────────────────────

test('#2054 graph path keeps the old post ids, order and exact scores for every query shape', { skip: SKIP }, async () => {
  const w = await worlds();
  const queries = ['quokka', 'quokka lantern', '#123', '09-17', 'zzzznotfound', 'the and of'];
  for (const q of queries) {
    const oldR = await searchAll(w.baseline.baseUrl, { q, k: 50 });
    const newR = await searchAll(w.candidate.baseUrl, { q, k: 50 });
    assert.equal(oldR.status, 200, `old path ${q}: ${oldR.text.slice(0, 200)}`);
    assert.equal(newR.status, 200, `new path ${q}: ${newR.text.slice(0, 200)}`);
    if (q === 'zzzznotfound' || q === 'the and of') assert.deepEqual(oldR.body.posts.hits, [], `CONTROL: ${q} matches nothing`);
    else assert.ok(oldR.body.posts.hits.length > 0, `CONTROL: ${q} really matches`);
    assert.deepEqual(newR.body.posts.hits, oldR.body.posts.hits, `hits, order and scores for ${JSON.stringify(q)}`);
    assert.equal(oldR.body.coverage.posts.searched, w.visible.length, `old searched for ${q}`);
    assert.equal(newR.body.coverage.posts.searched, w.visible.length, `searched stays the total posts for ${q}`);
    assert.equal(newR.body.coverage.posts.total, w.visible.length, `total posts for ${q}`);
  }
});

test('#2054 a question with a common word matching most posts fetches full fields for at most k posts', { skip: SKIP }, async () => {
  const w = await worlds();
  const oldAll = await searchAll(w.baseline.baseUrl, { q: 'harbor', k: 50 });
  assert.equal(oldAll.status, 200, oldAll.text.slice(0, 200));
  assert.equal(oldAll.body.posts.hits.length, w.visible.length, 'CONTROL: harbor matches every visible post');
  w.proxy.log.length = 0;
  const r = await searchAll(w.candidate.baseUrl, { q: 'harbor', k: 5 });
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.equal(r.body.posts.hits.length, 5, 'only k hits are returned');
  const bodies = w.proxy.log.map((e) => e.body);
  const matches = bodies.filter(isMatch);
  const details = bodies.filter(isDetail);
  assert.equal(matches.length, 1, 'one matching-text query');
  assert.equal(details.length, 1, 'one full-fields query for the top k');
  const fetched = entityIris(details[0]);
  assert.ok(fetched.length >= 1 && fetched.length <= 5, `the full-fields query names at most k=5 posts, not all matches (got ${fetched.length})`);
  assert.ok(!isDetail(matches[0]), 'CONTROL: the match query is the narrow text read');
  assert.ok(bodies.every((b) => !isWholePosts(b)), 'the whole-board postsView read was never sent');
});

test('#2054 search/all asks only for ids and text, never whole posts, LCASE, or postsView', { skip: SKIP }, async () => {
  const w = await worlds();
  // A fresh server has cold totals cache, so this row proves the uncached search still asks the
  // totals query; the shared candidate may have warmed the cache in an earlier row.
  const fresh = await w.openCandidate();
  w.proxy.log.length = 0;
  try {
    const r = await searchAll(fresh.baseUrl, { q: 'quokka', k: 8 });
    assert.equal(r.status, 200, r.text.slice(0, 200));
    const bodies = w.proxy.log.map((e) => e.body);
    assert.ok(bodies.length > 0, 'CONTROL: the graph was asked');
    assert.ok(bodies.every((b) => !isWholePosts(b)), 'never the whole-post read');
    assert.ok(bodies.every((b) => !/\bLCASE\b/i.test(b)), 'never LCASE');
    const match = bodies.filter(isMatch);
    assert.equal(match.length, 1, 'one text-matching query');
    assert.match(match[0], /SELECT \?s \?text WHERE/, 'asks only for the post IRI and its text');
    assert.ok(bodies.some(isTotals), 'totals ride one graph query');
    assert.ok(bodies.some(isDetail), 'top-k fields are fetched in one detail query');
    const detail = bodies.find(isDetail);
    assert.ok(entityIris(detail).length <= 8, 'the detail query names only the top k posts');
  } finally { await fresh.stop(); }
});

test('#2054 punctuation is matched literally through search/all, and long refused terms are left out', { skip: SKIP }, async () => {
  const w = await worlds();
  const both = async (q) => {
    const oldR = await searchAll(w.baseline.baseUrl, { q, k: 50 });
    const newR = await searchAll(w.candidate.baseUrl, { q, k: 50 });
    assert.equal(oldR.status, 200, `old ${q}: ${oldR.text.slice(0, 200)}`);
    assert.equal(newR.status, 200, `new ${q}: ${newR.text.slice(0, 200)}`);
    return { oldR, newR };
  };
  for (const q of ['#123', '09-17', '2026-09-17', '"hi"']) {
    const { oldR, newR } = await both(q);
    assert.ok(oldR.body.posts.hits.length > 0, `CONTROL: ${q} really matches`);
    assert.deepEqual(newR.body.posts.hits, oldR.body.posts.hits, `literal punctuation query ${JSON.stringify(q)} keeps ids, order and scores`);
  }
  const quoted = await searchAll(w.candidate.baseUrl, { q: '"hi"', k: 50 });
  assert.deepEqual(idsOf(quoted).sort(), ['entity:sp-plain-hi', 'entity:sp-quote'], 'quotes are not regex grouping');
  for (const q of ['a.b(c', '.*', '\\', 'a.b(c .* " \\']) {
    const { oldR, newR } = await both(q);
    assert.deepEqual(oldR.body.posts.hits, [], `CONTROL: old path finds nothing for ${JSON.stringify(q)}`);
    assert.deepEqual(newR.body.posts.hits, [], `punctuation ${JSON.stringify(q)} never becomes a wider pattern`);
  }
  const long = 'x'.repeat(201);
  w.proxy.log.length = 0;
  const refused = await searchAll(w.candidate.baseUrl, { q: long, k: 50 });
  assert.equal(refused.status, 200, refused.text.slice(0, 200));
  assert.deepEqual(refused.body.posts.hits, [], 'a term searchPattern refuses leaves no hits');
  assert.ok(!w.proxy.log.some((e) => isMatch(e.body)), 'no match query was sent for a refused term');
  const mixed = await both(`${long} quokka`);
  assert.ok(mixed.oldR.body.posts.hits.length > 0, 'CONTROL: the accepted term still matches');
  assert.deepEqual(mixed.newR.body.posts.hits, mixed.oldR.body.posts.hits, 'a refused term is left out while an accepted term still ranks');
  w.proxy.log.length = 0;
  await searchAll(w.candidate.baseUrl, { q: `${long} quokka`, k: 50 });
  assert.ok(w.proxy.log.every((e) => !isMatch(e.body) || !e.body.includes(long)), 'the refused term never enters a graph query');
});

test('#2054 all-common terms still ask the graph for totals and never invent a document-only total', { skip: SKIP }, async () => {
  const w = await worlds();
  const fresh = await w.openCandidate();
  try {
    w.proxy.log.length = 0;
    const r = await searchAll(fresh.baseUrl, { q: 'the and of', k: 50 });
    assert.equal(r.status, 200, r.text.slice(0, 200));
    assert.deepEqual(r.body.posts.hits, [], 'common words have no searchable terms');
    const bodies = w.proxy.log.map((e) => e.body);
    assert.ok(bodies.some(isTotals), 'the graph totals query is still asked for all-common terms');
    assert.ok(!bodies.some(isMatch), 'no text-matching query is sent when no term is searchable');
    assert.equal(r.body.coverage.posts.searched, w.visible.length, 'searched is the whole visible corpus, not document posts alone');
    assert.equal(r.body.coverage.posts.total, w.visible.length, 'total is the graph plus document-only count, not document-only');
    assert.notEqual(r.body.coverage.posts.total, w.docPosts.length, 'CONTROL: the document holds fewer posts than the visible corpus');
  } finally { await fresh.stop(); }
});

// ── totals cache ────────────────────────────────────────────────────────────

test('#2054 totals come from one graph query shared by simultaneous searches and cached within 60 seconds', { skip: SKIP }, async () => {
  const w = await worlds();
  const fresh = await w.openCandidate();
  w.proxy.log.length = 0;
  w.proxy.queryDelay = (body) => (isTotals(body) ? 300 : 0);
  try {
    const [a, b] = await Promise.all([
      searchAll(fresh.baseUrl, { q: 'quokka', k: 8 }),
      searchAll(fresh.baseUrl, { q: 'lantern', k: 8 }),
    ]);
    assert.equal(a.status, 200, a.text.slice(0, 200));
    assert.equal(b.status, 200, b.text.slice(0, 200));
    assert.ok(a.body.posts.hits.length > 0, 'CONTROL: quokka matches');
    assert.ok(b.body.posts.hits.length > 0, 'CONTROL: lantern matches');
    const bodies = w.proxy.log.map((e) => e.body);
    assert.equal(bodies.filter(isTotals).length, 1, 'simultaneous searches shared one totals query');
    assert.equal(bodies.filter(isMatch).length, 2, 'each search still ran its own match query');
    const third = await searchAll(fresh.baseUrl, { q: 'card', k: 8 });
    assert.equal(third.status, 200, third.text.slice(0, 200));
    assert.equal(w.proxy.log.map((e) => e.body).filter(isTotals).length, 1, 'a later search inside 60 seconds reused the cached totals');
  } finally {
    w.proxy.queryDelay = null;
    await fresh.stop();
  }
});

test('#2054 a failed totals read is not cached: the next search asks the graph again', { skip: SKIP }, async () => {
  const w = await worlds();
  const fresh = await w.openCandidate();
  w.proxy.log.length = 0;
  let failOnce = true;
  w.proxy.failQuery = (body) => {
    if (!isTotals(body) || !failOnce) return false;
    failOnce = false;
    return true;
  };
  try {
    const bad = await searchAll(fresh.baseUrl, { q: 'quokka', k: 8 });
    assert.equal(bad.status, 503, bad.text.slice(0, 200));
    assert.equal(bad.body?.code, 'GRAPH_UNAVAILABLE');
    assert.match(bad.body?.error ?? '', /search is busy/i);
    assert.match(bad.body?.error ?? '', /try again in a minute/i);
    assert.equal(bad.body?.posts, undefined, 'no empty posts surface is reported');
    assert.equal(w.proxy.log.map((e) => e.body).filter(isTotals).length, 1);
    assert.equal(w.proxy.log.map((e) => e.body).filter(isMatch).length, 0, 'a failed totals read stops before the match query');
    const good = await searchAll(fresh.baseUrl, { q: 'quokka', k: 8 });
    assert.equal(good.status, 200, good.text.slice(0, 200));
    assert.ok(good.body.posts.hits.length > 0, 'CONTROL: the retry finds the matching posts');
    assert.equal(w.proxy.log.map((e) => e.body).filter(isTotals).length, 2, 'the failed totals read was not cached');
  } finally {
    w.proxy.failQuery = null;
    await fresh.stop();
  }
});

// ── search reader: one at a time, holds its slot after timeout ──────────────

test('#2054 two concurrent searches serialize their text reads through the one-slot search reader', { skip: SKIP }, async () => {
  const w = await worlds();
  const fresh = await w.openCandidate();
  w.proxy.log.length = 0;
  w.proxy.queryDelay = (body) => (isMatch(body) ? 250 : 0);
  try {
    const [a, b] = await Promise.all([
      searchAll(fresh.baseUrl, { q: 'quokka', k: 8 }),
      searchAll(fresh.baseUrl, { q: 'lantern', k: 8 }),
    ]);
    assert.equal(a.status, 200, a.text.slice(0, 200));
    assert.equal(b.status, 200, b.text.slice(0, 200));
    assert.ok(a.body.posts.hits.length > 0 && b.body.posts.hits.length > 0, 'CONTROL: both searches found their posts');
    const qEntry = w.proxy.log.find((e) => isMatch(e.body) && /quokka/i.test(e.body));
    const lEntry = w.proxy.log.find((e) => isMatch(e.body) && /lantern/i.test(e.body));
    assert.ok(qEntry && lEntry, 'CONTROL: both searches reached the graph');
    const [first, second] = qEntry.t0 <= lEntry.t0 ? [qEntry, lEntry] : [lEntry, qEntry];
    assert.ok(second.t0 >= first.t1 - 5, `the second match query started at ${second.t0} before the first ended at ${first.t1}`);
  } finally {
    w.proxy.queryDelay = null;
    await fresh.stop();
  }
});

test('#2054 after a timed-out search the next does not start until the graph really answered the first', { skip: SKIP, timeout: 45000 }, async () => {
  const w = await worlds();
  const fresh = await w.openCandidate();
  w.proxy.log.length = 0;
  w.proxy.queryDelay = (body) => (isMatch(body) && /quokka/i.test(body) ? 12000 : 0);
  try {
    const t0 = Date.now();
    const firstP = searchAll(fresh.baseUrl, { q: 'quokka', k: 8 });
    const deadline = Date.now() + 5000;
    while (!w.proxy.log.some((e) => isMatch(e.body) && /quokka/i.test(e.body)) && Date.now() < deadline) await sleep(20);
    assert.ok(w.proxy.log.some((e) => isMatch(e.body) && /quokka/i.test(e.body)), 'CONTROL: the first search reached the graph');
    const first = await firstP;
    const elapsed = Date.now() - t0;
    assert.equal(first.status, 503, first.text.slice(0, 200));
    assert.equal(first.body?.code, 'GRAPH_UNAVAILABLE');
    assert.match(first.body?.error ?? '', /search is busy/i);
    assert.match(first.body?.error ?? '', /try again in a minute/i);
    assert.ok(elapsed >= 9000 && elapsed < 12000, `the caller timed out at the search read bound (${elapsed} ms)`);
    const secondP = searchAll(fresh.baseUrl, { q: 'lantern', k: 8 });
    const second = await secondP;
    assert.equal(second.status, 200, second.text.slice(0, 200));
    assert.ok(second.body.posts.hits.length > 0, 'CONTROL: the second search found lantern posts once it ran');
    const qEntry = w.proxy.log.find((e) => isMatch(e.body) && /quokka/i.test(e.body));
    const lEntry = w.proxy.log.find((e) => isMatch(e.body) && /lantern/i.test(e.body));
    assert.ok(qEntry && lEntry, 'CONTROL: both searches reached the graph');
    assert.ok(lEntry.t0 >= qEntry.t1 - 5, `the second search started at ${lEntry.t0}, the first graph answer finished at ${qEntry.t1}`);
    assert.ok(qEntry.t1 - qEntry.t0 >= 11500, `CONTROL: the first graph answer really was held (${Math.round(qEntry.t1 - qEntry.t0)} ms)`);
  } finally {
    w.proxy.queryDelay = null;
    await fresh.stop();
  }
});

test('#2054 a dropped graph socket answers 503 and frees the search slot for the next search', { skip: SKIP }, async () => {
  const w = await worlds();
  const fresh = await w.openCandidate();
  w.proxy.log.length = 0;
  let dropped = 0;
  w.proxy.dropQuery = (body) => {
    if (dropped || !isMatch(body) || !/quokka/i.test(body)) return false;
    dropped += 1;
    return true;
  };
  try {
    const failed = await searchAll(fresh.baseUrl, { q: 'quokka', k: 8 });
    assert.equal(dropped, 1, 'CONTROL: the proxy dropped the matching query after receiving it');
    assert.equal(failed.status, 503, failed.text.slice(0, 200));
    assert.equal(failed.body?.code, 'GRAPH_UNAVAILABLE');
    assert.match(failed.body?.error ?? '', /search is busy/i);
    assert.match(failed.body?.error ?? '', /try again in a minute/i);
    w.proxy.dropQuery = null;
    const next = await searchAll(fresh.baseUrl, { q: 'lantern', k: 8 });
    assert.equal(next.status, 200, next.text.slice(0, 200));
    assert.ok(next.body.posts.hits.length > 0, 'CONTROL: the next search with a healthy graph finds lantern posts');
  } finally {
    w.proxy.dropQuery = null;
    await fresh.stop();
  }
});

// A prefix-only wrapper keeps "not complete JSON" in the reason, so the outer gate still counts
// the read as lost and holds its slot: the next search below then times out with 503.
test('#2054 a truncated graph body answers 503 and frees the search slot for the next search', { skip: SKIP }, async () => {
  const w = await worlds();
  const fresh = await w.openCandidate();
  w.proxy.log.length = 0;
  let truncated = 0;
  w.proxy.truncateQuery = (body) => {
    if (truncated || !isMatch(body) || !/quokka/i.test(body)) return false;
    truncated += 1;
    return true;
  };
  try {
    const failed = await searchAll(fresh.baseUrl, { q: 'quokka', k: 8 });
    assert.equal(truncated, 1, 'CONTROL: the proxy sent headers plus half a body for the matching query');
    assert.equal(failed.status, 503, failed.text.slice(0, 200));
    assert.equal(failed.body?.code, 'GRAPH_UNAVAILABLE');
    assert.match(failed.body?.error ?? '', /search is busy/i);
    assert.match(failed.body?.error ?? '', /try again in a minute/i);
    w.proxy.truncateQuery = null;
    const next = await searchAll(fresh.baseUrl, { q: 'lantern', k: 8 });
    assert.equal(next.status, 200, next.text.slice(0, 200));
    assert.ok(next.body.posts.hits.length > 0, 'CONTROL: the next search with a healthy graph finds lantern posts');
  } finally {
    w.proxy.truncateQuery = null;
    await fresh.stop();
  }
});

// ── emoji totals: graph counts code points, old path counted UTF-16 units ───

test('#2054 emoji posts keep the same ids and order with scores within 0.01 because graph counts emoji differently', { skip: SKIP }, async () => {
  const w = await worlds();
  const emojiPosts = await w.importEmoji();
  const oldBoard = [...w.visible.map((p) => ({ ...p })), ...emojiPosts.map((p) => ({ ...p }))];
  const emojiBaseline = await startRestServer({
    board: makeBoardFixture({ conversations: oldBoard, postSeqEpoch: EPOCH_DOC, nextPostSeq: 300 }),
    env: { SCRUM_ROSTER_FILE: ROSTER_FILE },
  });
  const fresh = await w.openCandidate();
  try {
    const oldR = await searchAll(emojiBaseline.baseUrl, { q: 'sparkle', k: 50 });
    const newR = await searchAll(fresh.baseUrl, { q: 'sparkle', k: 50 });
    assert.equal(oldR.status, 200, oldR.text.slice(0, 200));
    assert.equal(newR.status, 200, newR.text.slice(0, 200));
    assert.ok(oldR.body.posts.hits.length === emojiPosts.length, 'CONTROL: all emoji posts match sparkle');
    assert.ok(emojiPosts.some((p) => [...p.body].some((c) => c.codePointAt(0) > 0xffff)), 'CONTROL: the fixture holds astral emoji');
    assert.deepEqual(idsOf(newR), idsOf(oldR), 'ids and order are the same');
    for (let i = 0; i < oldR.body.posts.hits.length; i += 1) {
      const diff = Math.abs(oldR.body.posts.hits[i].score - newR.body.posts.hits[i].score);
      assert.ok(diff <= 0.01 + 1e-9, `score ${i} differs by ${diff}: ${oldR.body.posts.hits[i].score} vs ${newR.body.posts.hits[i].score}`);
    }
  } finally {
    await emojiBaseline.stop();
    await fresh.stop();
  }
});

// ── redacted between ranking and the top-k fetch ────────────────────────────

test('#2054 a post redacted between the match read and the top-k fetch is dropped', { skip: SKIP }, async () => {
  const w = await worlds();
  const fresh = await w.openCandidate();
  w.proxy.log.length = 0;
  let redacted = false;
  w.proxy.beforeQuery = async (_entry, body) => {
    if (redacted || !isDetail(body) || !body.includes('p-005')) return;
    redacted = true;
    const r = await w.client.update({
      kind: 'post.redact', opId: 'urn:ex:op/redact/in-between/p-005', actor: `${PERSON}bo`,
      post: { id: 'p-005' }, authorityRef: 'test-authority-ref', occurredAt: new Date().toISOString(),
    });
    assert.equal(r.outcome, 'APPLIED', JSON.stringify(r));
  };
  try {
    const r = await searchAll(fresh.baseUrl, { q: 'quokka', k: 50 });
    assert.equal(r.status, 200, r.text.slice(0, 200));
    assert.equal(redacted, true, 'CONTROL: the post was redacted between the two reads');
    const ids = idsOf(r);
    assert.ok(ids.includes('entity:p-010'), 'CONTROL: the other quokka posts are still returned');
    assert.ok(!ids.includes('entity:p-005'), 'the redacted post is dropped from the hits');
    assert.ok(!r.text.includes('quokka sighting number 5'), 'its stale document copy did not reappear either');
  } finally {
    w.proxy.beforeQuery = null;
    await fresh.stop();
  }
});

// keep this row last in this file: it kills the shared executor
test('#2054 a failed graph read is a 503 with plain search-busy words, never an empty "nothing found" answer', { skip: SKIP }, async () => {
  const w = await worlds();
  await killExecutor(w.exec);
  const r = await searchAll(w.candidate.baseUrl, { q: 'quokka' });
  assert.equal(r.status, 503, r.text.slice(0, 200));
  assert.equal(r.body?.code, 'GRAPH_UNAVAILABLE');
  assert.match(r.body?.error ?? '', /search is busy/i);
  assert.match(r.body?.error ?? '', /try again in a minute/i);
  assert.equal(r.body?.posts, undefined, 'no zero-hit posts surface is reported');
});
