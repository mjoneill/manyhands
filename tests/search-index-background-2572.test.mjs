/**
 * #2572 — card indexing is single-flight and backgrounded, so concurrent searches do not embed the same cards twice
 * and a graph/other question's embedding does not queue behind a long card-index build.
 *
 * These are served-surface tests (they need loopback sockets; run in a normal test environment). Pure worker behavior
 * is covered without sockets in tests/card-index-2572.test.mjs.
 *
 *   B1  two concurrent searches on a cold index send each card once and report explicit pending coverage; the
 *       background worker finishes the index in small chunks without re-embedding anything; a new question's own
 *       embedding is sent before the remaining card chunks (so card indexing is not a wall in front of it).
 *   B2  a card edited while its old text is in the embedder is not overwritten by that stale vector: the first
 *       response says pending rather than ranking stale text, and the background worker embeds the new text next.
 *   B3  a search on a warm index answers without waiting for a held chunk; an edited card is ranked from its old
 *       vector and marked stale until its new text is embedded.
 *   B4  a chunk the embedder refuses is reported in indexing.lastError while the search still answers.
 *   B5  waitForIndexMs waits for pending chunks to finish before answering; if the wait runs out, the answer is
 *       still partial with its pending count (the caller treats that as retryable).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const AXES = ['alpha', 'beta', 'gamma', 'delta'];
function fakeVec(text) {
  const t = String(text).toLowerCase();
  const v = AXES.map((w) => (t.match(new RegExp(w, 'g')) || []).length);
  return v.some((x) => x > 0) ? v : [0.01, 0.01, 0.01, 0.01];
}
const card = (shortId, title, description = '') => ({
  id: `uuid-${shortId}`, shortId, title, description, type: 'task', assignees: [], labels: [], for: '', priority: null,
  column: 'backlog', order: 0, createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z', createdBy: 'ada',
  relationships: { relatedTo: [], blockedBy: [], supersedes: [], derivedFrom: [] }, claimedBy: null, claimedAt: null,
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function embedServer({ hold = null, fail = null } = {}) {
  const st = { inputs: [], active: 0, maxActive: 0 };
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const body = JSON.parse(raw);
      st.inputs.push(body.input.slice());
      st.active += 1; st.maxActive = Math.max(st.maxActive, st.active);
      try {
        if (hold && hold.match(body.input)) await hold.promise;
        if (fail && fail.match(body.input)) { res.statusCode = 500; res.end(JSON.stringify({ error: 'injected embed failure' })); return; }
        await sleep(body.input.some((t) => String(t).startsWith('# ')) ? 20 : 5);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ model: body.model, embeddings: body.input.map(fakeVec) }));
      } catch (e) {
        res.statusCode = 500; res.end(JSON.stringify({ error: e.message }));
      } finally { st.active -= 1; }
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { st, url: `http://127.0.0.1:${srv.address().port}/api/embed`, stop: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }) };
}
const search = (srv, body) => fetch(`${srv.baseUrl}/api/search`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}).then((r) => r.json());
async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    assert.ok(Date.now() < end, `condition held within ${ms} ms`);
    await sleep(25);
  }
}

test('#2572 B1 concurrent searches share card batches; pending coverage is explicit; a new question embeds before remaining chunks', async () => {
  const emb = await embedServer();
  const cards = Array.from({ length: 8 }, (_, i) => card(i + 1, `${i % 2 ? 'gamma' : 'alpha'} card ${i + 1}`, `${i % 2 ? 'gamma' : 'alpha'} ${i + 1}`));
  const srv = await startRestServer({
    board: makeBoardFixture({ cards, conversations: [], nextShortId: 9 }),
    env: { SEARCH_EMBED_URL: emb.url, SEARCH_EMBED_MODEL: 'fake', SEARCH_INDEX_CHUNK: '2', SEARCH_INDEX_REST_MS: '250' },
  });
  try {
    const [a, b] = await Promise.all([
      search(srv, { q: 'alpha alpha', by: 'ada' }),
      search(srv, { q: 'alpha alpha', by: 'ada' }),
    ]);
    for (const r of [a, b]) {
      assert.equal(r.available, true, JSON.stringify(r));
      assert.equal(r.partial, true, '8 cards with chunk 2: the first answer is explicitly partial');
      assert.equal(r.coverage.total, 8);
      assert.equal(r.coverage.stale, 6);
      assert.equal(r.indexing.pending, 6, 'pending coverage names the remaining cards');
      assert.equal(r.pending, 6);
      assert.equal(r.results.length, 2, 'only the two embedded cards are rankable');
    }
    const cardInputs = () => emb.st.inputs.flatMap((x) => x.filter((t) => String(t).startsWith('# ')));
    assert.equal(cardInputs().length, 2, 'one shared first card chunk, not two duplicate batches');
    // Let the background worker finish its first rest, then ask a different question while chunks remain.
    const q2 = 'beta beta';
    const other = await search(srv, { q: q2, by: 'ada' });
    assert.equal(other.available, true, JSON.stringify(other));
    const q2At = emb.st.inputs.findIndex((x) => x.length === 1 && x[0] === q2);
    assert.ok(q2At >= 0, `the second question was embedded: ${JSON.stringify(emb.st.inputs)}`);

    const full = await until(async () => {
      const r = await search(srv, { q: 'alpha alpha', by: 'ada' });
      return r.available && r.partial === false ? r : false;
    });
    const lastCardBatchAt = emb.st.inputs.reduce((last, x, i) => (x.some((t) => String(t).startsWith('# ')) ? i : last), -1);
    assert.ok(q2At < lastCardBatchAt, 'the second question was sent before the remaining card chunks, not blocked behind the index build');
    assert.deepEqual(full.coverage, { indexed: 8, total: 8, stale: 0 });
    assert.equal(full.indexing.pending, 0);
    assert.equal(full.pending, 0);
    const counts = new Map();
    for (const t of cardInputs()) counts.set(t, (counts.get(t) || 0) + 1);
    assert.equal(counts.size, 8, 'all eight distinct card texts were embedded');
    assert.ok([...counts.values()].every((n) => n === 1), `no card text was embedded twice: ${JSON.stringify([...counts])}`);
    assert.equal(emb.st.inputs.filter((x) => x.length === 1 && x[0] === 'alpha alpha').length, 1, 'the concurrent shared question was embedded once');
  } finally { await srv.stop(); await emb.stop(); }
});

test('#2572 B2 an edit during embedding is pending, never silently answered from the stale vector, and the new text is indexed next', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const held = { match: (input) => input.some((t) => String(t).includes('old alpha')), promise: gate };
  const emb = await embedServer({ hold: held });
  const initial = card(1, 'one', 'old alpha');
  const srv = await startRestServer({
    board: makeBoardFixture({ cards: [initial], conversations: [], nextShortId: 2 }),
    env: { SEARCH_EMBED_URL: emb.url, SEARCH_EMBED_MODEL: 'fake', SEARCH_INDEX_CHUNK: '2', SEARCH_INDEX_REST_MS: '20' },
  });
  try {
    const firstP = search(srv, { q: 'beta beta', by: 'ada' });
    await until(() => emb.st.inputs.some((x) => x.some((t) => String(t).includes('old alpha'))), 2000);
    const cur = await (await fetch(`${srv.baseUrl}/api/cards/uuid-1`)).json();
    const patched = await fetch(`${srv.baseUrl}/api/cards/uuid-1`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: 'new beta beta', ifVersion: cur.version ?? 0 }),
    });
    assert.equal(patched.status, 200, `PATCH failed: ${patched.status}`);
    release();
    const first = await firstP;
    assert.equal(first.available, true, JSON.stringify(first));
    assert.equal(first.partial, true, 'the old vector was rejected and the new text is pending');
    assert.deepEqual(first.coverage, { indexed: 0, total: 1, stale: 1 });
    assert.equal(first.indexing.pending, 1);
    assert.equal(first.results.length, 0, 'stale text is not ranked as though it were current');
    const full = await until(async () => {
      const r = await search(srv, { q: 'beta beta', by: 'ada' });
      return r.available && r.partial === false ? r : false;
    });
    assert.equal(full.top?.shortId, 1);
    assert.equal(full.coverage.stale, 0);
    const file = path.join(path.dirname(srv.boardFile), 'search-index.jsonl');
    const row = fs.readFileSync(file, 'utf8').trim().split('\n').slice(1).map(JSON.parse).find((r) => r.id === 'uuid-1');
    assert.ok(row, 'the edited card has an index row');
    const wantText = `# one\n\nnew beta beta`;
    const { contentHash } = await import('../core/semantic-search.mjs');
    assert.equal(row.hash, contentHash(wantText), 'the hash is the edited text, not the superseded text');
    assert.deepEqual(row.vec, [0, 2, 0, 0], 'and the vector is the edited text vector');
  } finally { await srv.stop(); await emb.stop(); }
});

test('#2572 B3 a warm-index search answers without waiting for a held chunk; an edited card is ranked stale until re-embedded', async () => {
  let gate = null; let release = null;
  const hold = { match: (input) => !!(gate && gate.match(input)), get promise() { return gate.promise; } };
  const emb = await embedServer({ hold });
  const cards = [card(1, 'alpha one', 'alpha'), card(2, 'beta two', 'beta')];
  const srv = await startRestServer({
    board: makeBoardFixture({ cards, conversations: [], nextShortId: 3 }),
    env: { SEARCH_EMBED_URL: emb.url, SEARCH_EMBED_MODEL: 'fake', SEARCH_INDEX_CHUNK: '2', SEARCH_INDEX_REST_MS: '20' },
  });
  try {
    const first = await search(srv, { q: 'alpha', by: 'ada' });
    assert.equal(first.partial, false, JSON.stringify(first));
    const cur = await (await fetch(`${srv.baseUrl}/api/cards/uuid-1`)).json();
    const patched = await fetch(`${srv.baseUrl}/api/cards/uuid-1`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: 'new alpha words', ifVersion: cur.version ?? 0 }),
    });
    assert.equal(patched.status, 200, `PATCH failed: ${patched.status}`);
    const held = new Promise((r) => { release = r; });
    gate = { match: (input) => input.some((t) => String(t).includes('new alpha words')), promise: held };
    const t0 = Date.now();
    const r = await search(srv, { q: 'alpha', by: 'ada' });
    const ms = Date.now() - t0;
    assert.equal(r.available, true, JSON.stringify(r));
    assert.ok(ms < 1000, `a warm index answers without waiting for the held chunk (${ms} ms)`);
    assert.equal(r.partial, true);
    assert.equal(r.coverage.stale, 1);
    assert.equal(r.indexing.pending, 1, JSON.stringify(r.indexing));
    assert.match(r.note ?? '', /ranked on old words after an edit — it is out of date/, 'the answer says in plain words that the hit is on old words');
    const hit = r.results.find((x) => x.id === 'uuid-1');
    assert.ok(hit, JSON.stringify(r.results));
    assert.equal(hit.stale, true, 'the edited card is ranked from its old vector and marked stale');
    assert.ok(r.results.find((x) => x.id === 'uuid-2' && !x.stale), 'the unchanged card is current');
    release(); gate = null;
    const full = await until(async () => {
      const q = await search(srv, { q: 'alpha', by: 'ada' });
      return q.partial === false ? q : false;
    });
    const fresh = full.results.find((x) => x.id === 'uuid-1');
    assert.ok(fresh, JSON.stringify(full.results));
    assert.equal(fresh.stale, undefined, 'the re-embedded row is no longer marked stale');
    assert.equal(full.coverage.stale, 0);
    assert.equal(full.note, undefined);
  } finally {
    if (release) release();
    await srv.stop(); await emb.stop();
  }
});

test('#2572 B4 a chunk the embedder refuses is reported in the answer while the search still works', async () => {
  let poison = null;
  const fail = { match: (input) => !!poison && input.some((t) => String(t).includes(poison)) };
  const emb = await embedServer({ fail });
  const cards = [card(1, 'alpha one', 'alpha'), card(2, 'beta two', 'beta')];
  const srv = await startRestServer({
    board: makeBoardFixture({ cards, conversations: [], nextShortId: 3 }),
    env: { SEARCH_EMBED_URL: emb.url, SEARCH_EMBED_MODEL: 'fake', SEARCH_INDEX_CHUNK: '2', SEARCH_INDEX_REST_MS: '20' },
  });
  try {
    const first = await search(srv, { q: 'alpha', by: 'ada' });
    assert.equal(first.partial, false, JSON.stringify(first));
    const cur = await (await fetch(`${srv.baseUrl}/api/cards/uuid-2`)).json();
    const patched = await fetch(`${srv.baseUrl}/api/cards/uuid-2`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: 'poison beta words', ifVersion: cur.version ?? 0 }),
    });
    assert.equal(patched.status, 200, `PATCH failed: ${patched.status}`);
    poison = 'poison';
    const r = await until(async () => {
      const q = await search(srv, { q: 'alpha', by: 'ada' });
      return q.available && q.indexing?.lastError ? q : false;
    });
    assert.equal(r.available, true, 'the search still answers');
    assert.match(r.indexing.lastError, /500|embed/i, JSON.stringify(r.indexing));
    assert.ok(r.results.some((x) => x.id === 'uuid-1'), 'the indexed good card is still ranked');
    assert.equal(r.partial, true);
  } finally { await srv.stop(); await emb.stop(); }
});

test('#2572 B5 waitForIndexMs waits for pending chunks, and a wait that runs out still answers partial', async () => {
  let gate = null; let release = null;
  const hold = { match: (input) => !!(gate && gate.match(input)), get promise() { return gate.promise; } };
  const emb = await embedServer({ hold });
  const cards = [card(1, 'alpha one', 'alpha'), card(2, 'beta two', 'beta')];
  const srv = await startRestServer({
    board: makeBoardFixture({ cards, conversations: [], nextShortId: 3 }),
    env: { SEARCH_EMBED_URL: emb.url, SEARCH_EMBED_MODEL: 'fake', SEARCH_INDEX_CHUNK: '2', SEARCH_INDEX_REST_MS: '20' },
  });
  try {
    const first = await search(srv, { q: 'alpha', by: 'ada' });
    assert.equal(first.partial, false, JSON.stringify(first));
    const cur = await (await fetch(`${srv.baseUrl}/api/cards/uuid-1`)).json();
    const patched = await fetch(`${srv.baseUrl}/api/cards/uuid-1`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: 'new alpha words', ifVersion: cur.version ?? 0 }),
    });
    assert.equal(patched.status, 200, `PATCH failed: ${patched.status}`);
    const held = new Promise((r) => { release = r; });
    gate = { match: (input) => input.some((t) => String(t).includes('new alpha words')), promise: held };
    const t0 = Date.now();
    const short = await search(srv, { q: 'alpha', by: 'ada', waitForIndexMs: 200 });
    const ms = Date.now() - t0;
    assert.ok(ms >= 150 && ms < 1500, `the wait was bounded by its limit (${ms} ms)`);
    assert.equal(short.partial, true);
    assert.equal(short.coverage.stale, 1);
    assert.equal(short.indexing.pending, 1, JSON.stringify(short.indexing));
    release(); gate = null;
    const full = await search(srv, { q: 'alpha', by: 'ada', waitForIndexMs: 3000 });
    assert.equal(full.partial, false, JSON.stringify(full.coverage));
    assert.equal(full.coverage.stale, 0);
    assert.equal(full.indexing.pending, 0);
    assert.equal(full.results.find((x) => x.id === 'uuid-1')?.stale, undefined);
  } finally { if (release) release(); await srv.stop(); await emb.stop(); }
});
