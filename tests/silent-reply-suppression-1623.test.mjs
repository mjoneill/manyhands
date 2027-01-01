/**
 * #1623 first slice — silent replies at POST /api/conversations.
 *
 * A bare, whole-body, case-sensitive NO_REPLY is the seat's silence: 200
 * {posted:false, suppressed:true} with no id, post, write, reservation,
 * notification/wake or guest-turn entry. Required author/body validation still
 * runs first; auth, attachments and idempotency semantics are unchanged.
 *
 * Portable by construction: document path uses a scratch REST server; graph
 * path uses a recording HTTP stand-in for the executor (no python/oxigraph) and
 * asserts a suppressed reply contacts it zero times while an ordinary post
 * mentioning the token does reach it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { mintToken, hashToken } from '../core/credentials.mjs';
import { splitPublishMarker, guestOnce } from '../core/guest-loop.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const post = async (base, body, { token, headers = {} } = {}) => {
  const r = await fetch(`${base}/api/conversations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: r.status, body: parsed, text };
};
const suppressedLines = (srv) => srv.stderr().split('\n').filter((l) => l.includes('#1623') && l.includes('suppressed'));

async function startNotify() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      requests.push({ url: req.url, body: Buffer.concat(chunks).toString() });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/internal/notify`,
    requests,
    stop: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

async function startFakeGraph() {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      calls.push({ method: req.method, url: req.url, body });
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ datasetId: 'sr1623', epoch: 'epoch-1', updateBodyLimitBytes: 100000 }));
      }
      if (req.method === 'POST' && req.url === '/query') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          head: { vars: ['p', 'o', 'max'] },
          results: { bindings: [{ max: { type: 'literal', value: '0' } }] },
        }));
      }
      // Any ordinary post is allowed to reach the write path; the stand-in then
      // refuses it so the test never needs a real executor.
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'stand-in refuses update' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    calls,
    stop: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

async function withServer({ board = makeBoardFixture({ cards: [], conversations: [] }), env = {}, graph = false } = {}, fn) {
  const notify = await startNotify();
  const fake = graph ? await startFakeGraph() : null;
  const fullEnv = graph
    ? { ...env, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_DATASET_ID: 'sr1623', SCRUM_GRAPH_EXECUTOR_URL: fake.url }
    : env;
  let srv;
  try {
    srv = await startRestServer({ board, mcpNotifyUrl: notify.url, env: fullEnv });
    return await fn({ srv, notify, fake });
  } finally {
    if (srv) await srv.stop();
    await notify.stop();
    if (fake) await fake.stop();
  }
}

test('#1623 document path: bare NO_REPLY returns 200 {posted:false,suppressed:true}, no id, no write, no fanout, one text-free log line', async () => {
  await withServer({}, async ({ srv, notify }) => {
    const before = fs.readFileSync(srv.boardFile, 'utf8');
    const r = await post(srv.baseUrl, { author: 'ada', body: 'NO_REPLY' });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.body, { posted: false, suppressed: true }, 'plain response, no fake id or post fields');
    assert.equal('id' in r.body, false);
    await wait(150);
    assert.equal(notify.requests.length, 0, 'no MCP notification / fanout / wake');
    assert.equal(fs.readFileSync(srv.boardFile, 'utf8'), before, 'no document write, post or postSeq/reservation');
    const lines = suppressedLines(srv);
    assert.equal(lines.length, 1, 'exactly one suppression line');
    assert.match(lines[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z /, 'carries the time');
    assert.match(lines[0], /\bseat=ada\b/, 'carries the seat');
    assert.equal(lines[0].includes('answeredPostId='), false, 'no invented correlation');
    assert.equal(lines[0].includes('NO_REPLY'), false, 'never logs the body/token text');
  });
});

test('#1623 whitespace/case/exactness: trimmed exact token suppresses; case variants, prose and multiline mentions post normally and still fan out', async () => {
  await withServer({}, async ({ srv, notify }) => {
    const before = fs.readFileSync(srv.boardFile, 'utf8');
    for (const body of ['NO_REPLY', '  NO_REPLY  ', '\n\t NO_REPLY \r\n', 'NO_REPLY\n']) {
      const r = await post(srv.baseUrl, { author: 'ada', body });
      assert.equal(r.status, 200, `${JSON.stringify(body)}: ${r.text}`);
      assert.deepEqual(r.body, { posted: false, suppressed: true }, `${JSON.stringify(body)} suppressed`);
    }
    await wait(100);
    assert.equal(fs.readFileSync(srv.boardFile, 'utf8'), before, 'whitespace variants wrote nothing');
    assert.equal(notify.requests.length, 0, 'whitespace variants fanned out nothing');

    const ordinary = [
      'no_reply',
      'No_Reply',
      'NO_REPLY!',
      'NO_REPLY — nothing here needs my voice.',
      'Use the token `NO_REPLY` to decline.',
      'NO_REPLY\nand then a second line',
    ];
    for (const body of ordinary) {
      const r = await post(srv.baseUrl, { author: 'ada', body });
      assert.equal(r.status, 201, `${JSON.stringify(body)}: ${r.text}`);
      assert.equal(r.body.body, body, 'stored verbatim as an ordinary post');
      assert.equal(r.body.posted, undefined);
      assert.equal(r.body.suppressed, undefined);
    }
    const listed = await (await fetch(`${srv.baseUrl}/api/conversations?limit=100`)).json();
    const all = Array.isArray(listed) ? listed : (listed.conversations ?? []);
    assert.deepEqual(all.map((c) => c.body).sort(), [...ordinary].sort(), 'all nonexact messages landed unchanged');
    for (let i = 0; i < 100 && notify.requests.length < ordinary.length; i++) await wait(20);
    assert.equal(notify.requests.length, ordinary.length, 'control: ordinary posts still notify/fan out normally');
    assert.equal(suppressedLines(srv).length, 4, 'one log line per suppression only');
  });
});

test('#1623 reply responses and explicit correlation: only an explicit answered-post id is logged; no credential/text leaks', async () => {
  await withServer({}, async ({ srv }) => {
    const secret = 'sk-ant-' + 'A'.repeat(40);
    const a = await post(srv.baseUrl, { author: 'ada', body: 'NO_REPLY', replyTo: 'post-answered-7' });
    const b = await post(srv.baseUrl, { author: 'ada', body: 'NO_REPLY', answers: ['post-answered-8'] });
    const c = await post(srv.baseUrl, { author: secret, body: 'NO_REPLY', requestId: 'not-an-answer-id', attachedTo: 'card-1', conversation: 'talk-1' });
    for (const r of [a, b, c]) {
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(r.body, { posted: false, suppressed: true });
      assert.equal('id' in r.body, false, 'reply response carries no fake id');
    }
    const lines = suppressedLines(srv);
    assert.equal(lines.length, 3, 'one line per suppression');
    assert.match(lines[0], /\bansweredPostId=post-answered-7\b/);
    assert.match(lines[1], /\bansweredPostId=post-answered-8\b/);
    assert.equal(lines[2].includes('answeredPostId='), false, 'no correlation invented from requestId/attachedTo/conversation');
    const out = srv.stderr() + srv.stdout();
    assert.equal(out.includes(secret), false, 'credential never reaches a log line');
    assert.equal(lines.some((l) => l.includes('NO_REPLY')), false, 'body text never reaches a log line');
  });
});

test('#1623 validation order and attachment semantics are preserved', async () => {
  await withServer({}, async ({ srv }) => {
    const noAuthor = await post(srv.baseUrl, { body: 'NO_REPLY' });
    assert.equal(noAuthor.status, 400);
    assert.match(noAuthor.body.error, /author is required/);
    const blankAuthor = await post(srv.baseUrl, { author: '   ', body: ' NO_REPLY ' });
    assert.equal(blankAuthor.status, 400);
    assert.match(blankAuthor.body.error, /author is required/);
    const noBody = await post(srv.baseUrl, { author: 'ada' });
    assert.equal(noBody.status, 400);
    assert.match(noBody.body.error, /body or an attachment/);
    assert.equal(suppressedLines(srv).length, 0, 'validation precedes suppression');

    const attachmentOnly = await post(srv.baseUrl, {
      author: 'ada', body: '',
      attachments: [{ id: 'att-1.png', name: 'one.png', mime: 'image/png', size: 12 }],
    });
    assert.equal(attachmentOnly.status, 201, attachmentOnly.text);
    assert.equal(attachmentOnly.body.attachments.length, 1);

    const captioned = await post(srv.baseUrl, {
      author: 'ada', body: 'NO_REPLY',
      attachments: [{ id: 'att-2.png', name: 'two.png', mime: 'image/png', size: 34 }],
    });
    assert.equal(captioned.status, 201, 'an attachment post is content with a caption, not silence');
    assert.equal(captioned.body.body, 'NO_REPLY');
    assert.equal(captioned.body.attachments[0].id, 'att-2.png');
  });
});

test('#1623 auth is preserved: required mode refuses an unauthenticated NO_REPLY, admits an authenticated one, and never logs the token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr1623-auth-'));
  const tokensFile = path.join(dir, 'seat-tokens.json');
  const token = mintToken();
  const at = (h) => new Date(Date.now() + h * 3600_000).toISOString();
  fs.writeFileSync(tokensFile, JSON.stringify({
    seats: { ada: { credentials: [{ tokenHash: hashToken(token), scope: 'act', issuedAt: at(-1), expiresAt: at(24), issuedBy: 'test', revokedAt: null, note: null }] } },
  }));
  try {
    await withServer({ env: { SCRUM_SEAT_TOKENS: tokensFile, SCRUM_AUTH: 'required' } }, async ({ srv }) => {
      const before = fs.readFileSync(srv.boardFile, 'utf8');
      const denied = await post(srv.baseUrl, { author: 'ada', body: 'NO_REPLY' });
      assert.equal(denied.status, 401, denied.text);
      assert.notDeepEqual(denied.body, { posted: false, suppressed: true });
      assert.equal(denied.body.code, 'AUTH_REQUIRED');
      assert.equal(suppressedLines(srv).length, 0, 'a refused request is not a suppression');

      const ok = await post(srv.baseUrl, { author: 'ada', body: ' NO_REPLY ' }, { token });
      assert.equal(ok.status, 200, ok.text);
      assert.deepEqual(ok.body, { posted: false, suppressed: true });
      assert.equal(suppressedLines(srv).length, 1);
      assert.match(suppressedLines(srv)[0], /\bseat=ada\b/);
      assert.equal(fs.readFileSync(srv.boardFile, 'utf8'), before, 'neither request wrote');
      assert.equal((srv.stderr() + srv.stdout()).includes(token), false, 'bearer never appears in any log line');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#1623 graph path: suppressed NO_REPLY writes nothing, reserves nothing, contacts the executor zero times and never notifies; an ordinary mention still reaches the graph path', async () => {
  const board = makeBoardFixture({
    cards: [],
    conversations: [],
    postSeqEpoch: '11111111-2222-4333-8444-555555555555',
    nextPostSeq: 1,
  });
  await withServer({ board, graph: true }, async ({ srv, notify, fake }) => {
    const before = fs.readFileSync(srv.boardFile, 'utf8');
    const silent = await post(srv.baseUrl, {
      author: 'ada', body: '\n NO_REPLY \t', requestId: 'req-silent-1623', replyTo: 'post-graph-answered-1',
    });
    assert.equal(silent.status, 200, silent.text);
    assert.deepEqual(silent.body, { posted: false, suppressed: true });
    assert.equal('id' in silent.body, false);
    await wait(150);
    assert.equal(fake.calls.length, 0, 'no graph query/update/health on suppression');
    assert.equal(notify.requests.length, 0, 'no fanout/wake notify on suppression');
    assert.equal(fs.readFileSync(srv.boardFile, 'utf8'), before, 'no reservation/counter/document write');
    const lines = suppressedLines(srv);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /\bseat=ada\b/);
    assert.match(lines[0], /\bansweredPostId=post-graph-answered-1\b/);

    // Control: the token in ordinary prose is not suppressed and traverses the graph path.
    const ordinary = await post(srv.baseUrl, {
      author: 'ada', body: 'The rule says NO_REPLY only on its own line.', requestId: 'req-ordinary-1623',
    });
    assert.notEqual(ordinary.body?.suppressed, true, 'ordinary mention is not suppressed');
    assert.equal(ordinary.status, 503, `the stand-in refuses the update after the reservation: ${ordinary.text}`);
    assert.ok(fake.calls.length > 0, 'the ordinary post reached the graph executor');
    assert.ok(fake.calls.some((c) => c.method === 'POST' && c.url === '/query'), 'graph read/write path was entered');
  });
});

test('#1623 guest splitPublishMarker still declines a bare/whitespace NO_REPLY and guestOnce posts nothing', async () => {
  for (const text of ['NO_REPLY', '  NO_REPLY  ', '\nNO_REPLY\n']) {
    const gate = splitPublishMarker(text);
    assert.equal(gate.publish, false, JSON.stringify(text));
    assert.equal(gate.reason, 'declined');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr1623-guest-'));
  try {
    const posted = [];
    const agent = { seatKey: 'gizmo', name: 'Gizmo', model: { model: 'm', protocol: 'ollama-native', baseUrl: 'http://x' } };
    const wake = { id: 'w1', kind: 'mention', author: 'bo', body: '@gizmo hi', createdAt: '2026-10-01T10:00:00Z' };
    const r = await guestOnce({
      agent, wake,
      callModel: async () => ({ text: 'NO_REPLY', toolCalls: [], stopReason: 'stop', usage: {} }),
      post: async (b) => { posted.push(b); return { id: 'should-not-happen' }; },
      ledgerFile: path.join(dir, 'model-calls.jsonl'),
      onError: () => {},
    });
    assert.equal(r.posted, false);
    assert.equal(r.declined, true);
    assert.deepEqual(posted, [], 'bare NO_REPLY never reaches post()');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
