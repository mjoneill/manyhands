/**
 * #2616 — THE COMMONS WORD SEARCH ON THE FAST PATH. `GET /api/conversations?q=…` used to read every property of every post
 * (mergedConversations) and filter in JavaScript: at 77,763 posts a search for "pickle" ran past the 10 s read bound. The
 * word now goes into the graph query (a case-insensitive REGEX over the text, the author's key, or a roster display name),
 * so only the matching posts are read.
 *
 * Two worlds, as in targeted-reads-t1: the BASELINE is the unit OFF with every live post in the document (the old JS
 * filter, which is the meaning the box always had); the CANDIDATE is the unit ON with posts split across the document and
 * the graph, tombstones included. Every row asks both and compares the ids, their order and X-Total-Count.
 *
 *   S1 PARITY     plain words, mixed case, no limit, a limit, `before`, an author key, a display name, no match at all
 *   S2 LITERAL    the person's text is matched as typed, never as a pattern: `a.b(c`, `.*`, `[x]`, `\d`, `$`, `^`, `|`
 *   S3 QUOTING    text that would end or break a query string (`"`, `\`, `}`, `\u0022`) matches as typed and cannot inject
 *   S4 OLDEST     `order=oldest` returns the OLDEST N matches, oldest first, with the same total, in both worlds
 *   S5 COST       a word search reads a small fraction of one whole-graph read (it is on the fast path)
 *   S6 REDACTED   a redacted post's words never come back, even when its old text is still in the document
 * Without a python with pyoxigraph every row is SKIPPED, and a skip is not a pass. Synthetic content only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { createGraphClient } from '../core/graph-client.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const DSID = 'srch-test';
const PERSON = 'https://scrumboard.local/person/';
const EPOCH_DOC = '11111111-2222-4333-8444-666666666666';
const N = 400;
const SECRET = 'srch-secret-redacted-pickle';

const ROSTER_FILE = path.join(os.tmpdir(), `srch-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: {
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, bea: { name: 'Beatrix', glyph: 'b', color: '#c48ab0' },
  board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
process.on('exit', () => { try { fs.unlinkSync(ROSTER_FILE); } catch { /* gone */ } });

// the words some posts carry, so every row has matches on both substrates
const SPECIAL = ['a.b(c', 'see a.b(c here', 'regex .* text', 'brackets [x] here', 'digit \\d mark', 'cost $5', '^caret', 'pipe | bar',
  'say "hi" now', 'back\\slash', 'close } brace', 'literal \\u0022 text', 'axbyc', 'abc'];
function corpus() {
  const posts = [];
  for (let i = 1; i <= N; i++) {
    let kind = i % 4 === 0 ? 'doc' : i % 7 === 0 ? 'both' : 'graph'; let tomb = false;
    let body = `filler post ${i}`;
    if (i % 13 === 0) body = `the ${i % 2 ? 'Pickle' : 'PICKLE'} jar ${i}`;
    if (i % 17 === 0) body = `${SPECIAL[(i / 17) % SPECIAL.length]} ${i}`;
    if (i === 100) { kind = 'both'; tomb = true; body = `${SECRET} ${i}`; }   // imported, then redacted; its text is still in the document
    if (i === 390) { kind = 'graph'; tomb = true; body = `${SECRET} ${i}`; }
    posts.push({ id: `srch-p-${String(i).padStart(4, '0')}`, body, author: i % 11 === 0 ? 'quill7' : i % 3 === 0 ? 'bea' : 'ada', attachedTo: null, attachments: [], mentions: [],
      createdAt: new Date(Date.UTC(2026, 5, 1) + i * 60000).toISOString(), postSeq: i, kind, tomb });
  }
  return posts;
}
const docShape = ({ kind, tomb, ...p }) => p;
const BEFORE = new Date(Date.UTC(2026, 5, 1) + 250 * 60000).toISOString();
const ROUTES = {
  pickle: 'q=pickle&limit=50', pickleAll: 'q=pickle', pickleMixed: 'q=PiCkLe&limit=5', pickleBefore: `q=pickle&limit=5&before=${encodeURIComponent(BEFORE)}`,
  authorKey: 'q=bea&limit=20', keyOnly: 'q=UILL7&limit=20', displayName: 'q=atrix&limit=20', none: 'q=zebra&limit=50',
  dotParen: 'q=a.b(c&limit=50', dotStar: 'q=.*&limit=50', brackets: 'q=[x]&limit=50', backD: 'q=\\d&limit=50', dollar: 'q=$&limit=50',
  caret: 'q=^&limit=50', pipe: 'q=|&limit=50',
  quote: 'q="hi"&limit=50', backslash: 'q=\\&limit=50', brace: 'q=}&limit=50', uEscape: 'q=\\u0022&limit=50', breakout: 'q=x") || true || ("&limit=50',
  oldest: 'q=pickle&limit=3&order=oldest', oldestBefore: `q=pickle&limit=2&order=oldest&before=${encodeURIComponent(BEFORE)}`,
  secret: 'q=srch-secret&limit=50',
};
const get = async (base, qs) => {
  const res = await fetch(`${base}/api/conversations?${qs.split('&').map((kv) => { const [k, ...v] = kv.split('='); return `${k}=${k === 'before' ? v.join('=') : encodeURIComponent(v.join('='))}`; }).join('&')}`, { signal: AbortSignal.timeout(60000) });
  const text = await res.text(); let body = null; try { body = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, body, text, total: res.headers.get('x-total-count') };
};
async function startCountingProxy(execUrl) {
  const p = { bytes: 0, reset() { p.bytes = 0; } };
  p.server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const fwd = { ...req.headers }; delete fwd.host; delete fwd['content-length']; delete fwd.connection;
    try {
      const f = await fetch(`${execUrl}${req.url}`, { method: req.method, headers: fwd, ...(req.method === 'POST' ? { body: Buffer.concat(chunks) } : {}) });
      const t = await f.text();
      if (req.method === 'POST' && req.url === '/query') p.bytes += Buffer.byteLength(t);
      res.statusCode = f.status; res.end(t);
    } catch { try { req.socket.destroy(); } catch { /* gone */ } }
  });
  await new Promise((r) => p.server.listen(0, '127.0.0.1', r)); p.url = `http://127.0.0.1:${p.server.address().port}`;
  p.stop = () => new Promise((r) => { p.server.closeAllConnections?.(); p.server.close(() => r()); });
  return p;
}
const askAll = async (base) => { const out = {}; for (const [k, qs] of Object.entries(ROUTES)) out[k] = await get(base, qs); return out; };

let memo = null;
function worlds() {
  return memo ||= (async () => {
    const all = corpus(); const live = all.filter((p) => !p.tomb);
    const off = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1, conversations: live.map(docShape), postSeqEpoch: EPOCH_DOC, nextPostSeq: N + 1 }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
    let base; try { base = await askAll(off.baseUrl); } finally { await off.stop(); }
    const store = tmpStore('srch-store-');
    const exec = await startExecutor({ store, datasetId: DSID, create: true });
    const proxy = await startCountingProxy(exec.baseUrl);
    try {
      const gc = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: DSID });
      for (const p of all) {
        if (p.kind === 'doc') continue;
        const r = await gc.update({ kind: 'post.import', opId: `urn:ex:op/backfill/${p.id}`, actor: `${PERSON}board`, post: { id: p.id, body: p.body, author: p.author, createdAt: p.createdAt, attachedTo: null, mentions: [], postSeq: p.postSeq } });
        assert.equal(r.outcome, 'APPLIED', JSON.stringify(r));
        if (p.tomb) { const x = await gc.update({ kind: 'post.redact', opId: `urn:ex:op/redact/${p.id}`, actor: `${PERSON}ada`, post: { id: p.id }, authorityRef: 'test-authority-ref', occurredAt: new Date().toISOString() }); assert.equal(x.outcome, 'APPLIED', JSON.stringify(x)); }
      }
      const docPosts = all.filter((p) => p.kind === 'doc' || p.kind === 'both').map(docShape);
      const on = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1, conversations: docPosts, postSeqEpoch: EPOCH_DOC, nextPostSeq: N + 1 }),
        env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: proxy.url, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1' } });
      try {
        await get(on.baseUrl, 'limit=1');   // warm
        proxy.reset();
        const full = await createGraphClient({ baseUrl: proxy.url, expectedDatasetId: DSID, timeoutMs: 120000 }).query(`SELECT ?s ?p ?o WHERE { ?s <https://scrumboard.local/ns#postSeq> ?n . ?s ?p ?o }`);
        assert.equal(full.ok, true);
        const fullBytes = proxy.bytes;
        const cand = await askAll(on.baseUrl);
        proxy.reset(); await get(on.baseUrl, ROUTES.pickle); const searchBytes = proxy.bytes;
        return { base, cand, fullBytes, searchBytes };
      } finally { await on.stop(); }
    } finally { await proxy.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
  })();
}
const ids = (r) => (Array.isArray(r.body) ? r.body : []).map((c) => c.id);
const same = (w, k) => {
  assert.equal(w.base[k].status, 200, `${k} baseline: ${w.base[k].text.slice(0, 200)}`);
  assert.equal(w.cand[k].status, 200, `${k} candidate: ${w.cand[k].text.slice(0, 200)}`);
  assert.deepEqual({ posts: ids(w.cand[k]), total: w.cand[k].total }, { posts: ids(w.base[k]), total: w.base[k].total }, `${k}: PARITY with the baseline`);
};

test('S1 PARITY: plain words, mixed case, no limit, a limit, before, an author key, a display name and no match answer as the baseline does', { skip: SKIP }, async () => {
  const w = await worlds();
  assert.ok(ids(w.base.pickle).length >= 20, `CONTROL: the baseline finds the pickle posts (${ids(w.base.pickle).length})`);
  assert.ok(ids(w.base.authorKey).length === 20 && ids(w.base.displayName).length === 20, 'CONTROL: author key and display name both match');
  assert.ok(ids(w.base.keyOnly).length === 20, 'CONTROL: a key with no roster entry matches by the key alone');
  assert.equal(ids(w.base.none).length, 0, 'CONTROL: zebra matches nothing');
  for (const k of ['pickle', 'pickleAll', 'pickleMixed', 'pickleBefore', 'authorKey', 'keyOnly', 'displayName', 'none']) same(w, k);
});

test('S2 LITERAL: the person\'s text is matched as typed, never as a pattern', { skip: SKIP }, async () => {
  const w = await worlds();
  assert.ok(ids(w.base.dotParen).length >= 1, 'CONTROL: a.b(c is in the corpus');
  for (const k of ['dotParen', 'dotStar', 'brackets', 'backD', 'dollar', 'caret', 'pipe']) same(w, k);
  const bodies = (w.cand.dotParen.body ?? []).map((c) => c.body);
  assert.ok(bodies.every((b) => b.includes('a.b(c')), `only posts holding a.b(c: ${JSON.stringify(bodies)}`);
  assert.ok(!(w.cand.dotStar.body ?? []).some((c) => /^filler/.test(c.body)), '.* is not "anything"');
});

test('S3 QUOTING: text that would end or break the query string matches as typed and injects nothing', { skip: SKIP }, async () => {
  const w = await worlds();
  for (const k of ['quote', 'backslash', 'brace', 'uEscape', 'breakout']) same(w, k);
  assert.ok(ids(w.base.quote).length >= 1 && ids(w.base.backslash).length >= 1, 'CONTROL: the quote and backslash posts exist');
  assert.equal(ids(w.cand.breakout).length, 0, 'a breakout attempt finds nothing, as the baseline does');
});

test('S4 OLDEST: order=oldest returns the oldest N matches, oldest first, with the same total, in both worlds', { skip: SKIP }, async () => {
  const w = await worlds();
  for (const k of ['oldest', 'oldestBefore']) same(w, k);
  const all = ids(w.base.pickleAll);
  assert.deepEqual(ids(w.base.oldest), all.slice(0, 3), 'CONTROL: the baseline oldest three are the first three matches');
  assert.equal(w.base.oldest.total, w.base.pickleAll.total, 'the total is every match, not the page');
});

test('S5 COST: a word search reads a small fraction of one whole-graph read', { skip: SKIP }, async () => {
  const w = await worlds();
  assert.ok(w.searchBytes < 0.3 * w.fullBytes, `the search read ${w.searchBytes} bytes against ${w.fullBytes} for one whole-graph read`);
});

test('S6 REDACTED: a redacted post\'s words never come back, though one\'s old text is still in the document', { skip: SKIP }, async () => {
  const w = await worlds();
  same(w, 'secret');
  assert.equal(ids(w.cand.secret).length, 0);
  assert.ok(!w.cand.secret.text.includes(SECRET));
});
