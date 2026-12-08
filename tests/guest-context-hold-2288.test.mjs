/**
 * #2288 — A GUEST WAKE WHOSE BOARD CONTEXT IS UNREADABLE HOLDS, IT DOES NOT ANSWER BLIND. When `/api/changes` can't be read,
 * the runner used to answer "from the mention alone", and nothing in the reply said so (24% of one seat's recent replies).
 * Now it holds the wake for the next tick, up to a bound, and after the bound it answers WITH a first line saying the context
 * couldn't be read. A channel wake reads its context BEFORE claiming, so a hold never uses up a delivery attempt.
 *
 * THE REAL RUNNER (`scripts/guest-once.mjs`), a REAL REST server, a fake model, and a proxy that can answer `/api/changes` 503.
 *
 *   H1 MENTION, CONTEXT UNREADABLE: no model call, no reply, the mention stays owed (cursor not on it), the hold is counted (1)
 *      and logged by card number
 *   H2 CHANNEL, CONTEXT UNREADABLE: no model call, and the delivery is NOT claimed: still open, its state and attempt unchanged
 *   H3 THE BOUND: with the hold count already at the bound, an unreadable context is answered, the reply's first line says the
 *      context couldn't be read, the mention settles, and the count resets
 *   H4 CONTROL: a readable context answers as before, with no notice line, and resets a nonzero count
 *   H5 CONTROL: an `artifact-only` seat is handed no board context at all, so an unreadable feed changes nothing: it answers, no notice
 *
 * NOT COVERED, by name: assignment and schedule wakes (the same hold path, not exercised here); `--once-id` (a hand run); a
 * streak spanning a deploy; and the wording of the notice beyond its first words.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { makeBoardFixture, startRestServer, PROJECT_DIR } from './helpers/harness.mjs';

const MIN = 60000;
const EPOCH_DOC = '11111111-2222-4333-8444-555555555555';
const ROSTER_FILE = path.join(os.tmpdir(), `h2288-roster-${process.pid}.json`);
after(() => fs.rmSync(ROSTER_FILE, { force: true }));   // the suite's temp-folder check fails a new leak
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};

/** A fake Ollama. `mode`: 'reply' (a published reply), 'decline' (a NO_REPLY line), 'down' (the connection is dropped), 'hang' (the request is never answered). Every request is recorded with a sequence number. */
function fakeOllama(seq) {
  const o = { mode: 'reply', calls: [], firstSeq: null, conns: new Set() };
  const srv = http.createServer((req, res) => {
    o.conns.add(req.socket);
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const n = ++seq.n; if (o.firstSeq === null) o.firstSeq = n;
      o.calls.push({ seq: n, body: raw });
      if (o.mode === 'down') { req.socket.destroy(); return; }
      if (o.mode === 'hang') return;
      const content = o.mode === 'decline' ? 'NO_REPLY' : 'REPLY: Gizmo here.';
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ model: 'fake', message: { role: 'assistant', content }, done: true, done_reason: 'stop', prompt_eval_count: 40, eval_count: 9 }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => { o.baseUrl = `http://127.0.0.1:${srv.address().port}`; o.stop = () => new Promise((r) => { for (const s of o.conns) { try { s.destroy(); } catch { /* gone */ } } srv.close(() => r()); }); resolve(o); }));
}

/** A recording proxy to the board: remembers every GET of the conversation list with its place in the sequence and how many rows came back. */
function recordingProxy(target, seq) {
  const reqs = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const n = ++seq.n;
    if (seq.failChanges && req.url.startsWith('/api/changes')) { seq.changesFailed = (seq.changesFailed || 0) + 1; res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'the graph could not be read', code: 'GRAPH_UNAVAILABLE' })); return; }
    const headers = { ...req.headers }; delete headers.host; delete headers['content-length'];
    try {
      const f = await fetch(`${target}${req.url}`, { method: req.method, headers, ...(req.method === 'GET' || req.method === 'HEAD' ? {} : { body: Buffer.concat(chunks) }) });
      const buf = Buffer.from(await f.arrayBuffer());
      if (req.method === 'GET') { let rows = null; if (req.url.startsWith('/api/conversations?')) { try { const j = JSON.parse(buf.toString('utf8')); rows = (Array.isArray(j) ? j : (j.conversations ?? [])).length; } catch { /* not a list */ } } reqs.push({ seq: n, url: req.url, rows }); }
      const out = Object.fromEntries([...f.headers].filter(([k]) => !['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k)));
      res.writeHead(f.status, out); res.end(buf);
    } catch { try { req.socket.destroy(); } catch { /* gone */ } }
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ reqs, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }) })));
}

const iso = (ageMin) => new Date(Date.now() - ageMin * MIN).toISOString();
const post = (id, seq, body, ageMin, mentions = []) => ({ id, body, author: 'ada', attachedTo: null, attachments: [], mentions, postSeq: seq, createdAt: iso(ageMin) });
const mention = (id, seq, tag, ageMin) => post(id, seq, `@gizmo please look. ${tag}`, ageMin, ['gizmo']);
const fillers = (n, firstAgeMin, lastAgeMin, startSeq) => Array.from({ length: n }, (_, i) => post(`f-${startSeq + i}`, startSeq + i, `filler ${startSeq + i}`, firstAgeMin - (i * (firstAgeMin - lastAgeMin)) / Math.max(1, n - 1)));

async function stack(docPosts, body, { channel = false, state = null, policy = 'thread' } = {}) {
  const seq = { n: 0 };
  const ollama = await fakeOllama(seq);
  const rest = await startRestServer({ board: makeBoardFixture({ conversations: docPosts, postSeqEpoch: EPOCH_DOC, nextPostSeq: docPosts.length + 1 }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  const proxy = await recordingProxy(rest.baseUrl, seq);
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'h2288-')), 'gizmo.state.json');
  if (state) fs.writeFileSync(stateFile, JSON.stringify(state));
  const children = new Set();
  try {
    const made = await api(rest.baseUrl, 'POST', '/api/agents', { seatKey: 'gizmo', prompt: 'Be brief.', model: { model: 'fake', protocol: 'ollama-native', baseUrl: ollama.baseUrl }, residency: channel ? 'resident' : 'guest', contextPolicy: policy, by: 'ada', ...(channel ? { deliveryMode: 'channel' } : {}) });
    assert.equal(made.status, 201, `the resident is created: ${made.text}`);
    const start = () => {
      const mark = proxy.reqs.length; const callsBefore = ollama.calls.length; ollama.firstSeq = null;
      const p = spawn(process.execPath, [path.join(PROJECT_DIR, 'scripts', 'guest-once.mjs'), '--seat', 'gizmo'], { env: { ...process.env, SCRUM_BOARD_URL: proxy.baseUrl, SCRUM_GUEST_STATE_FILE: stateFile }, stdio: ['ignore', 'pipe', 'pipe'] });
      children.add(p);
      let out = '', err = ''; p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { err += c; });
      const done = new Promise((resolve) => p.on('close', (code) => { children.delete(p); resolve({ code, out, err, mark, callsBefore }); }));
      return { child: p, done };
    };
    const scanReqs = (r) => proxy.reqs.slice(r.mark).filter((q) => ollama.firstSeq === null || q.seq < ollama.firstSeq);
    const s = {
      base: rest.baseUrl, ollama, proxy, stateFile, start, scanReqs,
      seq, failChanges: (on) => { seq.failChanges = on; },
      pass: async () => { const r = await start().done; assert.equal(r.code, 0, `the runner ends clean: ${r.err}${r.out}`); r.scan = scanReqs(r); r.calls = ollama.calls.slice(r.callsBefore); r.reqs = proxy.reqs.slice(r.mark); return r; },
      state: () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {}; } },
      post: (text) => api(rest.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: text }),
      replies: async () => { const r = await api(rest.baseUrl, 'GET', '/api/conversations?attachedTo=null&limit=200'); return (Array.isArray(r.body) ? r.body : r.body.conversations).filter((m) => m.author === 'gizmo'); },
    };
    return await body(s);
  } finally { for (const c of children) { try { c.kill('SIGKILL'); } catch { /* gone */ } } await proxy.stop(); await rest.stop(); await ollama.stop(); fs.rmSync(path.dirname(stateFile), { recursive: true, force: true }); }
}
const rowsOf = (reqs) => reqs.reduce((a, q) => a + (q.rows ?? 0), 0);
const sinceOf = (q) => new URL(q.url, 'http://x').searchParams.get('since');
const pendingOf = (st) => (Array.isArray(st.pending) ? st.pending : []);
const ALLOWED_KEYS = new Set(['attachedTo', 'since', 'before', 'limit', 'mentions_me']);


const listReqs = (reqs) => reqs.filter((q) => q.url.startsWith('/api/conversations?'));
const byIdReqs = (reqs, id) => reqs.filter((q) => q.url === `/api/conversations/${id}` || q.url.startsWith(`/api/conversations/${id}?`));
const offer = async (s, id) => { const d = await api(s.base, 'POST', '/api/deliveries', { to: 'gizmo', conversation: id, source: 'fanout', by: 'board' }); assert.equal(d.status, 201, `the offer: ${d.text}`); return d; };


const NOTICE = /^I couldn't read the board's recent context/;

test('#2288 H1 a mention wake with unreadable context holds: no model call, no reply, the mention stays owed, the hold is counted', { timeout: 120000 }, async () => {
  await stack([mention('m1', 1, 'h1-marker', 3)], async (s) => {
    s.failChanges(true);
    const p = await s.pass();
    assert.ok(s.seq.changesFailed >= 1, 'the context read was asked, and failed');
    assert.equal(p.calls.length, 0, `no model call while the context is unreadable (${p.calls.length})`);
    assert.equal((await s.replies()).length, 0, 'no reply is posted');
    const st = s.state();
    assert.notEqual(st.lastAnsweredId, 'm1', 'the cursor does not move to the held mention');
    assert.equal(st.contextHolds, 1, `the hold is counted (${JSON.stringify(st.contextHolds)})`);
    assert.match(p.out + p.err, /\[#2288\].*holding/, 'and the log says it held, by card number');
  });
});

test('#2288 H2 a channel wake with unreadable context holds BEFORE claiming: the delivery stays open, its state and attempt unchanged', { timeout: 120000 }, async () => {
  await stack([post('d1', 1, 'a delivered post. h2-marker', 2, ['gizmo'])], async (s) => {
    await offer(s, 'd1');
    const before = (await api(s.base, 'GET', '/api/deliveries?to=gizmo')).body.deliveries.map((d) => ({ id: d.id, state: d.state, attempt: d.attempt ?? d.attempts ?? null }));
    s.failChanges(true);
    const p = await s.pass();
    assert.equal(p.calls.length, 0, 'no model call');
    const after = (await api(s.base, 'GET', '/api/deliveries?to=gizmo')).body.deliveries.map((d) => ({ id: d.id, state: d.state, attempt: d.attempt ?? d.attempts ?? null }));
    assert.deepEqual(after, before, 'the delivery was not claimed: same state, same attempt');
    const open = (await api(s.base, 'GET', '/api/deliveries?to=gizmo&open=1')).body.deliveries ?? [];
    assert.equal(open.length, 1, 'and it is still open for the next tick');
    assert.equal(s.state().contextHolds, 1, 'the hold is counted');
  }, { channel: true });
});

test('#2288 H3 at the bound an unreadable context is answered, and the reply says so on its first line; the mention settles and the count resets', { timeout: 120000 }, async () => {
  await stack([mention('m1', 1, 'h3-marker', 3)], async (s) => {
    s.failChanges(true);
    const p = await s.pass();
    assert.equal(p.calls.length, 1, 'one model call');
    const [reply] = await s.replies();
    assert.ok(reply, 'a reply is posted');
    assert.match(reply.body, NOTICE, `its first line says the context couldn't be read: ${JSON.stringify(reply.body.slice(0, 120))}`);
    assert.equal(s.state().lastAnsweredId, 'm1', 'the mention settles');
    assert.equal(s.state().contextHolds ?? 0, 0, 'and the count resets');
  }, { state: { contextHolds: 5 } });
});

test('#2288 H4 CONTROL: a readable context answers as before, with no notice line, and resets a nonzero count', { timeout: 120000 }, async () => {
  await stack([mention('m1', 1, 'h4-marker', 3)], async (s) => {
    const p = await s.pass();
    assert.equal(p.calls.length, 1, 'one model call');
    const [reply] = await s.replies();
    assert.ok(reply && !NOTICE.test(reply.body), `no notice when the context was read: ${JSON.stringify(reply?.body?.slice(0, 120))}`);
    assert.equal(s.state().lastAnsweredId, 'm1');
    assert.equal(s.state().contextHolds ?? 0, 0, 'the count resets on a readable context');
  }, { state: { contextHolds: 2 } });
});

test('#2288 H5 CONTROL: an artifact-only seat, handed no board context, answers through an unreadable feed with no hold and no notice', { timeout: 120000 }, async () => {
  await stack([mention('m1', 1, 'h5-marker', 3)], async (s) => {
    s.failChanges(true);
    const p = await s.pass();
    assert.equal(p.calls.length, 1, 'one model call');
    const [reply] = await s.replies();
    assert.ok(reply && !NOTICE.test(reply.body), 'no notice: this seat was never handed the feed');
    assert.equal(s.state().lastAnsweredId, 'm1');
  }, { policy: 'artifact-only' });
});
