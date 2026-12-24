/**
 * #1607 — the board page's 5-second poll must not make the graph do work it throws away.
 *
 * Measured 2026-12-24 on the live board, 13:06–13:10Z, with four board tabs open: GET /api/board/status ran the kinds
 * census (`SELECT ?t (COUNT(?s) …) GROUP BY ?t`, a read of every typed thing in the store) about once per tab per tick,
 * 23% of all graph time, and the post count as well. The page reads four fields of that answer (cardsTotal, columns,
 * nextShortId, lastUpdated) and drops the rest. With no tab open the census did not run at all.
 *
 *   B1  `?shape=poll` sends NO query to the graph, and its four fields equal the full answer's
 *   B2  CONTROL, and the promise to tabs already open: the plain call is unchanged — it still runs the census and the
 *       post count, and still carries kinds, recentConversations and conversationsTotal
 *   B3  an unknown shape is refused (400), never answered as some other shape
 *   B4  the page's own loadCardProjection (cut from index.html) asks for the poll shape, and still draws every card
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGE = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const DSID = 'bsp-test';
const PERSON = 'https://scrumboard.local/person/';
const ROSTER_FILE = path.join(os.tmpdir(), `bsp-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, bea: { name: 'Bea', glyph: 'b', color: '#c48ab0' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
process.on('exit', () => { try { fs.unlinkSync(ROSTER_FILE); } catch { /* gone */ } });
const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const CENSUS = (q) => /GROUP BY \?t/.test(q);
const POLL_FIELDS = ['cardsTotal', 'columns', 'nextShortId', 'lastUpdated'];

/** A forwarding proxy that records every query the server sends the executor (as in #2379's file). */
async function startRecordingProxy(execUrl) {
  const p = { queries: [] };
  p.server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const fwd = { ...req.headers }; delete fwd.host; delete fwd['content-length']; delete fwd.connection;
    if (req.method === 'POST' && req.url.startsWith('/query')) p.queries.push(Buffer.concat(chunks).toString());
    try {
      const f = await fetch(`${execUrl}${req.url}`, { method: req.method, headers: fwd, ...(req.method === 'POST' ? { body: Buffer.concat(chunks) } : {}) });
      res.statusCode = f.status; res.end(await f.text());
    } catch { try { req.socket.destroy(); } catch { /* gone */ } }
  });
  await new Promise((r) => p.server.listen(0, '127.0.0.1', r)); p.url = `http://127.0.0.1:${p.server.address().port}`;
  p.stop = () => new Promise((r) => { p.server.closeAllConnections?.(); p.server.close(() => r()); });
  return p;
}

const ts = '2026-12-24T00:00:00.000Z';
const CARDS = [1, 2, 3].map((n) => ({ id: `bsp-card-${n}`, shortId: n, title: `card ${n}`, column: n === 3 ? 'done' : 'backlog', createdAt: ts, updatedAt: ts, order: n }));

async function world(t) {
  const store = tmpStore('bsp-1607-');
  const exec = await startExecutor({ store, datasetId: DSID, create: true });
  const proxy = await startRecordingProxy(exec.baseUrl);
  t.after(async () => { await proxy.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); });
  const gc = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: DSID });
  for (let n = 1; n <= 12; n++) {
    const id = `bsp-p-${n}`;
    const r = await gc.update({ kind: 'post.import', opId: `urn:ex:op/backfill/${id}`, actor: `${PERSON}board`, post: { id, body: `post ${n}`, author: n % 2 ? 'ada' : 'bea', createdAt: new Date(Date.UTC(2026, 11, 24) + n * 60000).toISOString(), attachedTo: null, mentions: [], postSeq: n } });
    assert.equal(r.outcome, 'APPLIED', JSON.stringify(r));
  }
  const srv = await startRestServer({ board: makeBoardFixture({ cards: CARDS, nextShortId: 4, conversations: [], nextPostSeq: 13 }),
    env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: proxy.url, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1' } });
  t.after(() => srv.stop());
  const read = async (q) => {
    proxy.queries.length = 0;
    const r = await fetch(`${srv.baseUrl}/api/board/status${q}`);
    return { status: r.status, body: await r.json(), queries: [...proxy.queries] };
  };
  return { read };
}

test('#1607 B1+B2 — the poll shape asks the graph nothing and matches the full answer; the plain call is unchanged (CONTROL)', { skip: SKIP, timeout: 120000 }, async (t) => {
  const { read } = await world(t);
  const full = await read('');
  assert.equal(full.status, 200, JSON.stringify(full.body).slice(0, 200));
  assert.ok(full.queries.some(CENSUS), 'CONTROL: the plain call still runs the census, so the proxy can see one');
  assert.equal(full.body.conversationsTotal, 12, 'the plain call still counts the posts');
  assert.equal(full.body.recentConversations.length, 10, 'and still carries the newest ten');
  assert.ok(full.body.kinds && full.body.kinds.census, 'and still carries the kinds census');

  const poll = await read('?shape=poll');
  assert.equal(poll.status, 200, JSON.stringify(poll.body).slice(0, 200));
  assert.deepEqual(poll.queries, [], 'the poll shape sent no query to the graph');
  assert.deepEqual(Object.keys(poll.body).sort(), [...POLL_FIELDS].sort(), 'exactly the four fields the page reads');
  for (const k of POLL_FIELDS) assert.deepEqual(poll.body[k], full.body[k], `${k} equals the full answer's`);
  assert.equal(poll.body.cardsTotal, 3);
});

test('#1607 B3 — an unknown shape is refused, not answered as another shape', { skip: SKIP, timeout: 120000 }, async (t) => {
  const { read } = await world(t);
  const bad = await read('?shape=pol');
  assert.equal(bad.status, 400, JSON.stringify(bad.body).slice(0, 200));
  assert.deepEqual(bad.queries, [], 'and the refusal asked the graph nothing');
  assert.match(String(bad.body.error), /shape/);
});

/** The page's own projection loader, cut from index.html with what it needs, run against a fetch the test answers. */
function loadProjectionFn(fetchImpl) {
  const from = PAGE.indexOf('const CARD_PAGE_LIMIT = ');
  const fnAt = PAGE.indexOf('async function loadCardProjection(');
  assert.ok(from >= 0 && fnAt > from, 'the page defines CARD_PAGE_LIMIT before loadCardProjection');
  const end = PAGE.indexOf('\n}\n', fnAt) + 2;
  // eslint-disable-next-line no-new-func
  return new Function('fetch', 'API_BASE', 'DESC_RENDER_CAP', `${PAGE.slice(from, end)}; return { loadCardProjection, PROJECTION_ABSENT };`)(fetchImpl, '', 600);
}

test('#1607 B4 — the page\'s projection loader asks for the poll shape, and still draws every card', async () => {
  const urls = [];
  const cards = CARDS.map((c, i) => ({ ...c, legacyArrayIndex: i }));
  const json = (body) => ({ ok: true, status: 200, json: async () => body });
  const { loadCardProjection } = loadProjectionFn(async (url) => {
    urls.push(url);
    if (url.startsWith('/api/board/status')) return json({ cardsTotal: 3, columns: [{ id: 'backlog' }, { id: 'done' }], nextShortId: 4, lastUpdated: ts });
    if (url.startsWith('/api/cards?')) return json({ cards });
    throw new Error(`unexpected fetch ${url}`);
  });
  const p = await loadCardProjection();
  assert.equal(urls[0], '/api/board/status?shape=poll', `the status read asks for the poll shape (${urls[0]})`);
  assert.equal(p.cards.length, 3, 'every card is drawn');
  assert.equal(p.nextShortId, 4);
  assert.equal(p.lastUpdated, ts);
});
