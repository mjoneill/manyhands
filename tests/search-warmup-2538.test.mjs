/**
 * #2538 slice 1 — a caller timing out on a cold model load must not abort the shared load.
 *
 * The fake is Ollama-shaped (/api/embed) and models a cold load that is CANCELLED when its request disconnects:
 * a load attempt only finishes (and the model only becomes warm) if its connection stays open. Baselines reset the
 * load on every disconnect, so the first caller's short budget cancels it and the next search has to load again.
 *
 *   T1  first caller returns unavailable within its shorter budget; the load survives and finishes; later search
 *       succeeds without a restarted load
 *   T2  a burst of cold callers leaves at most one background load attempt and no per-request background queries
 *   T3  the retained load has its own finite background deadline, independent of the caller; expiry releases
 *       ownership so a later attempt recovers
 *   T4  background failure also releases ownership, with no unhandled rejection, and a later attempt recovers
 *   T5  waiters with time left send their own query after the leader warms the model (the leader vector is private);
 *       waiters whose deadlines pass never send an abandoned query
 *   T6  once warm, concurrent searches stay concurrent
 *   T7  a warm flag after the model unloaded: two callers with different budgets, the older attempt stays alive
 *   T8  a refused leader (400) does not fail a waiter with time left; the waiter sends its own request
 *   T9  after a quiet spell past the warm expiry, a burst is one leader again
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const AXES = ['deploy', 'search', 'gate', 'presence', 'banana'];
function fakeVec(text) {
  const t = String(text).toLowerCase();
  const v = AXES.map((w) => (t.match(new RegExp(w, 'g')) || []).length);
  return v.some((x) => x > 0) ? v : [0.01, 0.01, 0.01, 0.01, 0.01];
}
const card = (shortId, title, description = '') => ({
  id: `uuid-${shortId}`, shortId, title, description, type: 'task', assignees: [], labels: [], for: '', priority: null,
  column: 'backlog', order: 0, createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z', createdBy: 'ada',
  relationships: { relatedTo: [], blockedBy: [], supersedes: [], derivedFrom: [] }, claimedBy: null, claimedAt: null,
});
const board = () => makeBoardFixture({
  cards: [
    card(1, 'The deploy script asks CI before it exports', 'deploy deploy deploy'),
    card(2, 'Semantic search over cards', 'search search'),
    card(3, 'The push gate reads pushed objects', 'gate gate'),
    card(4, 'Presence plugin logs to the file sink', 'presence'),
  ],
  conversations: [], nextShortId: 5,
});
const search = (srv, body) => fetch(`${srv.baseUrl}/api/search`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}).then((r) => r.json());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 2000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    assert.ok(Date.now() < end, `condition held within ${ms} ms`);
    await sleep(10);
  }
}

async function fakeEmbedder({ loadMs = 600, warmMs = 5 } = {}) {
  const st = {
    calls: 0, loads: 0, cancelled: 0, completed: 0, loaded: false,
    active: 0, maxActive: 0, loadMs, warmMs, failCold: false, inputs: [],
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      st.calls += 1;
      st.inputs.push(body.input);
      st.active += 1;
      st.maxActive = Math.max(st.maxActive, st.active);
      let settled = false;
      let timer = null;
      const finish = (answered) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        st.active -= 1;
        if (!answered) st.cancelled += 1;
      };
      // The client going away before an answer cancels this attempt; an answered request is not a cancellation.
      res.on('close', () => finish(res.writableEnded));
      const answer = (status, obj) => {
        if (settled) return;
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(obj));
        if (status === 200) st.completed += 1;
        finish(true);
      };
      if (!st.loaded) {
        st.loads += 1;
        const fail = st.failCold;
        timer = setTimeout(() => {
          if (settled) return;
          if (fail) return answer(500, { error: 'injected cold-load failure' });
          st.loaded = true;
          answer(200, { model: body.model, embeddings: body.input.map(fakeVec) });
        }, st.loadMs);
      } else {
        timer = setTimeout(() => {
          if (settled) return;
          answer(200, { model: body.model, embeddings: body.input.map(fakeVec) });
        }, st.warmMs);
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    st,
    url: `http://127.0.0.1:${server.address().port}/api/embed`,
    stop: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

test('T1 caller timeout on a cold load does not abort it; the next search uses the warm model', async () => {
  const emb = await fakeEmbedder({ loadMs: 700 });
  const srv = await startRestServer({ board: board(), env: {
    SEARCH_EMBED_URL: emb.url, SEARCH_EMBED_MODEL: 'fake',
    SEARCH_EMBED_TIMEOUT_MS: '180', SEARCH_EMBED_BACKGROUND_TIMEOUT_MS: '4000',
  } });
  try {
    const t0 = performance.now();
    const first = await search(srv, { q: 'deploy deploy' });
    const ms = performance.now() - t0;
    assert.equal(first.available, false);
    assert.match(first.reason, /embedder unavailable — embedder timed out after 180 ms on a batch of/);
    assert.ok(ms < 600, `first caller answered in ${ms.toFixed(1)} ms, within its shorter budget`);
    await sleep(80);
    assert.equal(emb.st.calls, 1, 'one embedder request');
    assert.equal(emb.st.loads, 1, 'one cold load started');
    assert.equal(emb.st.cancelled, 0, 'the caller timeout did not disconnect the load');
    assert.equal(emb.st.active, 1, 'the underlying load is still alive after the caller returned');
    await until(() => emb.st.loaded, 2000);
    const second = await search(srv, { q: 'deploy deploy' });
    assert.equal(second.available, true, JSON.stringify(second));
    assert.equal(second.top.shortId, 1);
    assert.equal(emb.st.loads, 1, 'later search used the finished load; no restart');
    assert.equal(emb.st.cancelled, 0);
    assert.equal(emb.st.calls, 3, 'the question again (its first attempt timed out), then the card batch');
  } finally { await srv.stop(); await emb.stop(); }
});

test('T2 a burst of cold callers leaves at most one background load attempt', async () => {
  const emb = await fakeEmbedder({ loadMs: 700 });
  const srv = await startRestServer({ board: board(), env: {
    SEARCH_EMBED_URL: emb.url, SEARCH_EMBED_MODEL: 'fake',
    SEARCH_EMBED_TIMEOUT_MS: '160', SEARCH_EMBED_BACKGROUND_TIMEOUT_MS: '4000',
  } });
  try {
    const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => search(srv, { q: i % 2 ? 'gate gate' : 'deploy deploy' })));
    for (const r of answers) {
      assert.equal(r.available, false);
      assert.match(r.reason, /embedder timed out after 160 ms/);
    }
    await sleep(100);
    assert.equal(emb.st.calls, 1, 'only the leader sent an embed request; timed-out waiters sent none');
    assert.equal(emb.st.loads, 1, 'one cold load attempt');
    assert.equal(emb.st.cancelled, 0, 'no background attempt was aborted by a waiter deadline');
    assert.equal(emb.st.active, 1, 'one retained background load');
    await until(() => emb.st.loaded, 2000);
    const later = await search(srv, { q: 'deploy deploy' });
    assert.equal(later.available, true, JSON.stringify(later));
    assert.equal(later.top.shortId, 1);
    assert.equal(emb.st.loads, 1, 'no restarted load after the burst');
    assert.equal(emb.st.calls, 3, 'the question, then the card batch');
  } finally { await srv.stop(); await emb.stop(); }
});

test('T3 background deadline is independent of caller deadline and releases ownership on expiry', async () => {
  const emb = await fakeEmbedder({ loadMs: 5000 });
  const srv = await startRestServer({ board: board(), env: {
    SEARCH_EMBED_URL: emb.url, SEARCH_EMBED_MODEL: 'fake',
    SEARCH_EMBED_TIMEOUT_MS: '150', SEARCH_EMBED_BACKGROUND_TIMEOUT_MS: '800',
  } });
  try {
    const t0 = performance.now();
    const first = await search(srv, { q: 'deploy deploy' });
    assert.equal(first.available, false);
    assert.match(first.reason, /embedder timed out after 150 ms/);
    assert.ok(performance.now() - t0 < 550, 'caller answered on its own shorter deadline');
    await sleep(100);
    assert.equal(emb.st.cancelled, 0, 'caller deadline (150 ms) did not abort the underlying attempt');
    assert.equal(emb.st.active, 1, 'underlying attempt still alive before its own deadline');
    await until(() => emb.st.cancelled === 1, 2000);
    const cancelledAt = performance.now() - t0;
    assert.ok(cancelledAt >= 600, `background attempt was stopped by its own 800 ms deadline (at ${cancelledAt.toFixed(1)} ms), not the caller's`);
    assert.equal(emb.st.loads, 1);
    assert.equal(emb.st.active, 0);
    emb.st.loadMs = 30;
    const second = await search(srv, { q: 'deploy deploy' });
    assert.equal(second.available, true, JSON.stringify(second));
    assert.equal(second.top.shortId, 1);
    assert.equal(emb.st.loads, 2, 'ownership was released on timeout so a new attempt could recover');
  } finally { await srv.stop(); await emb.stop(); }
});

test('T4 background failure releases ownership with no unhandled rejection and a later attempt recovers', async () => {
  const emb = await fakeEmbedder({ loadMs: 300 });
  emb.st.failCold = true;
  const srv = await startRestServer({ board: board(), env: {
    SEARCH_EMBED_URL: emb.url, SEARCH_EMBED_MODEL: 'fake',
    SEARCH_EMBED_TIMEOUT_MS: '120', SEARCH_EMBED_BACKGROUND_TIMEOUT_MS: '4000',
  } });
  try {
    const first = await search(srv, { q: 'deploy deploy' });
    assert.equal(first.available, false);
    assert.match(first.reason, /embedder timed out after 120 ms/);
    await until(() => emb.st.calls === 1 && emb.st.active === 0, 1500);
    assert.equal(emb.st.cancelled, 0);
    await sleep(60);
    assert.doesNotMatch(srv.stderr(), /Unhandled|unhandledRejection/i, 'detached background rejection is handled');
    emb.st.failCold = false;
    emb.st.loadMs = 30;
    const second = await search(srv, { q: 'deploy deploy' });
    assert.equal(second.available, true, JSON.stringify(second));
    assert.equal(second.top.shortId, 1);
    assert.equal(emb.st.loads, 2, 'ownership released on failure; the next attempt recovered');
  } finally { await srv.stop(); await emb.stop(); }
});

test('T5 waiters with time left send their own private query after the leader warms the model', async () => {
  const emb = await fakeEmbedder({ loadMs: 300 });
  const srv = await startRestServer({ board: board(), env: {
    SEARCH_EMBED_URL: emb.url, SEARCH_EMBED_MODEL: 'fake',
    SEARCH_EMBED_TIMEOUT_MS: '1500', SEARCH_EMBED_BACKGROUND_TIMEOUT_MS: '4000',
  } });
  try {
    const [a, b] = await Promise.all([
      search(srv, { q: 'deploy deploy' }),
      search(srv, { q: 'gate gate' }),
    ]);
    assert.equal(a.available, true, JSON.stringify(a));
    assert.equal(b.available, true, JSON.stringify(b));
    assert.equal(a.top.shortId, 1, 'leader ranked with its own query vector');
    assert.equal(b.top.shortId, 3, 'waiter ranked with its own query vector, never the leader\'s');
    assert.equal(emb.st.loads, 1, 'one cold load');
    // #2593: each search embeds its own question alone through the shared store (one request per question), then a
    // batch of the card texts that still need vectors. The leader's question is never sent on the waiter's request.
    assert.deepEqual(emb.st.inputs[0], ['deploy deploy'], 'leader request: its own question only');
    const gateReq = emb.st.inputs.find((x) => x.includes('gate gate'));
    assert.deepEqual(gateReq, ['gate gate'], 'waiter sends only its own query, not the leader text or vector');
    assert.ok(!emb.st.inputs.some((x) => x.includes('deploy deploy') && x.includes('gate gate')), 'no request mixes the two questions');
    assert.ok(emb.st.inputs.slice(2).every((x) => x.every((t) => t.startsWith('# '))), 'the rest are card batches');
  } finally { await srv.stop(); await emb.stop(); }
});

test('T6 once warm, concurrent searches still run concurrently', async () => {
  const emb = await fakeEmbedder({ loadMs: 10, warmMs: 130 });
  const srv = await startRestServer({ board: board(), env: {
    SEARCH_EMBED_URL: emb.url, SEARCH_EMBED_MODEL: 'fake',
    SEARCH_EMBED_TIMEOUT_MS: '2000', SEARCH_EMBED_BACKGROUND_TIMEOUT_MS: '4000',
  } });
  try {
    // a third question primes the index and the model; deploy and gate are not in the question store yet (#2593)
    const prime = await search(srv, { q: 'presence presence' });
    assert.equal(prime.available, true, JSON.stringify(prime));
    emb.st.maxActive = 0;
    const [a, b] = await Promise.all([
      search(srv, { q: 'deploy deploy' }),
      search(srv, { q: 'gate gate' }),
    ]);
    assert.equal(a.available, true, JSON.stringify(a));
    assert.equal(b.available, true, JSON.stringify(b));
    assert.equal(a.top.shortId, 1);
    assert.equal(b.top.shortId, 3);
    assert.equal(emb.st.maxActive, 2, 'both warm queries were in flight at the same time');
  } finally { await srv.stop(); await emb.stop(); }
});

// ── T7/T8 exercise embedTexts directly, with different caller budgets: the REST route fixes one budget per
// server, so these pull the embed block out of server.js the way the review did.
const SERVER_SRC = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
function embedTextsFor(url, { timeoutMs = 4000, backgroundTimeoutMs = 4000, warmMs = 240000 } = {}) {
  const a = SERVER_SRC.indexOf('let _embedWarmAt = 0;');
  const b = SERVER_SRC.indexOf('// #898 — a graph call at or above this wall time');
  assert.ok(a > 0 && b > a, 'embedTexts block found in server.js');
  return new Function('SEARCH_EMBED_URL', 'SEARCH_EMBED_MODEL', 'SEARCH_EMBED_TIMEOUT_MS', 'SEARCH_EMBED_BACKGROUND_TIMEOUT_MS', 'SEARCH_EMBED_WARM_MS',
    `${SERVER_SRC.slice(a, b)}\nreturn embedTexts;`)(url, 'fake', timeoutMs, backgroundTimeoutMs, warmMs);
}
const settled = (p) => p.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error: error.message }));
// One shared load, owned by the first request that arrived; a disconnect of that owner cancels the load.
async function ownerLoadEmbedder({ loadMs = 900 } = {}) {
  const st = { calls: 0, loads: 0, cancelled: 0, loaded: false, inputs: [], refuse: null };
  let queue = [];
  let loading = null;
  const pump = () => {
    if (st.loaded) { for (const x of queue.splice(0)) x.answer(); return; }
    if (loading || !queue.length) return;
    const owner = queue[0];
    st.loads += 1;
    loading = { owner, timer: setTimeout(() => { loading = null; st.loaded = true; pump(); }, loadMs) };
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      st.calls += 1;
      const input = JSON.parse(raw).input;
      st.inputs.push(input);
      const waiter = { answer: () => {
        if (st.refuse && st.refuse(input)) { res.statusCode = 400; res.end('{}'); return; }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ embeddings: input.map(() => [1]) }));
      } };
      res.on('close', () => {
        if (res.writableEnded) return;
        queue = queue.filter((x) => x !== waiter);
        if (loading?.owner === waiter) { clearTimeout(loading.timer); loading = null; st.cancelled += 1; pump(); }
      });
      queue.push(waiter);
      pump();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    st,
    url: `http://127.0.0.1:${server.address().port}/api/embed`,
    unload: () => { st.loaded = false; loading = null; },
    stop: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

test('T7 after the model unloads, the caller that started first keeps its load when two callers time out', async () => {
  const emb = await ownerLoadEmbedder({ loadMs: 900 });
  const embed = embedTextsFor(emb.url);
  try {
    await embed(['warm up'], { timeoutMs: 2000 });
    emb.unload();
    emb.st.loads = 0; emb.st.cancelled = 0;
    const a = settled(embed(['first'], { timeoutMs: 700 }));
    await sleep(100);
    const b = settled(embed(['second'], { timeoutMs: 300 }));
    const rb = await b;
    assert.equal(rb.ok, false);
    assert.match(rb.error, /embedder timed out after 300 ms/);
    const ra = await a;   // A times out later; its request started first and must stay alive
    assert.equal(ra.ok, false);
    assert.match(ra.error, /embedder timed out after 700 ms/);
    await until(() => emb.st.loaded, 3000);
    assert.equal(emb.st.loads, 1, 'one load started');
    assert.equal(emb.st.cancelled, 0, 'the oldest request was not cancelled');
    const third = await embed(['third'], { timeoutMs: 500 });
    assert.ok(Array.isArray(third) && third.length === 1, 'the next search uses the loaded model');
  } finally { await emb.stop(); }
});

test('T8 a refused leader does not fail a waiter with time left; the waiter sends its own request and is answered', async () => {
  const emb = await ownerLoadEmbedder({ loadMs: 300 });
  const embed = embedTextsFor(emb.url);
  emb.st.refuse = (input) => input.includes('BAD');
  try {
    const leader = settled(embed(['q', 'BAD'], { timeoutMs: 2000 }));
    await sleep(30);
    const waiter = settled(embed(['a good question'], { timeoutMs: 2000 }));
    const l = await leader;
    assert.equal(l.ok, false);
    assert.match(l.error, /embedder answered 400/);
    const w = await waiter;
    assert.equal(w.ok, true, JSON.stringify(w));
    assert.deepEqual(w.value, [[1]]);
  } finally { await emb.stop(); }
});


test('T9 after a quiet spell past the warm expiry, a burst is one leader again', async () => {
  const emb = await ownerLoadEmbedder({ loadMs: 700 });
  const embed = embedTextsFor(emb.url, { warmMs: 120 });
  try {
    await embed(['warm up'], { timeoutMs: 2000 });
    emb.unload();
    emb.st.calls = 0; emb.st.loads = 0; emb.st.cancelled = 0;
    await sleep(180);   // quiet past the warm expiry (120 ms): the model has unloaded too
    const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => settled(embed(['q' + i], { timeoutMs: 160 }))));
    for (const r of answers) {
      assert.equal(r.ok, false);
      assert.match(r.error, /embedder timed out after 160 ms/);
    }
    await sleep(60);
    assert.equal(emb.st.calls, 1, 'only the leader sent a request');
    assert.equal(emb.st.loads, 1, 'one cold load started');
    assert.equal(emb.st.cancelled, 0, 'no attempt was cancelled');
    await until(() => emb.st.loaded, 3000);
    const later = await embed(['later'], { timeoutMs: 500 });
    assert.ok(Array.isArray(later) && later.length === 1, 'a later search uses the loaded model');
  } finally { await emb.stop(); }
});
