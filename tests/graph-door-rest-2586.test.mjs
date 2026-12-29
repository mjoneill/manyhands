/**
 * #2586 — POST /api/door and board_search's `graph` section, end to end: a real executor holding reified claims (RDF 1.2
 * triple terms, as the concept pass writes them), the log-born unit on, and a FAKE embedder in Ollama's /api/embed shape.
 *
 *   W1  plain words → the closest idea, its definition in the source's words, the source's title (read by VALUES)
 *   W2  a withdrawn claim (scrum:withdrawnReifies) is never shown
 *   W3  the embedder down: words still answer, and the answer says meaning could not be searched
 *   W4  /api/search carries `graph` beside the cards; `graph: false` leaves it out; a missing q is a 400
 *   W5  a claim withdrawn after the claims were read is gone on the next ask (no new extraction ran: the version must move)
 *   W10    #2591: with nobody asking, a server reads the claims again when its copy is old enough
 *   W11    #2591: the search log says whether the graph answered, so refusals and second tries can be counted
 *   W12    #2789: a fresh server builds the search index before anyone asks, and its log says so
 *   W7-W9  #2591: a fresh server reads the claims before anyone asks, whether or not recall's reading worked; with no
 *       embedder it reads nothing at start
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { HAVE_PY } from './helpers/graph-executor-proc.mjs';
import { wholeBoardWorld, WB_DATASET } from './helpers/whole-board-1645.mjs';
import { startRestServer } from './helpers/harness.mjs';
import { doorClaimsQuery } from '../core/graph-door.mjs';
import { recallClaimsQuery } from '../core/knowledge-reading.mjs';
import { WRITE_PROTOCOL, WRITE_PROTOCOL_HEADER } from '../core/graph-client.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const T = { skip: SKIP, timeout: 300000 };
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RS = 'https://scrumboard.local/ns#';
const SK = 'http://www.w3.org/2004/02/skos/core#';
const C = (n) => `https://scrumboard.local/concept/${n}`;
const SRC = `https://scrumboard.local/source/${crypto.createHash('sha256').update('door-guide').digest('hex')}`;
const L = (s) => JSON.stringify(String(s));
const CANCEL = `https://scrumboard.local/assertion/${crypto.randomUUID()}`;
async function update(body) {
  const ep = (await (await fetch(`${w.exec.baseUrl}/health`)).json()).epoch;
  const r = await fetch(`${w.exec.baseUrl}/update`, { method: 'POST', headers: { 'x-op-id': `urn:ex:op/t-${crypto.randomUUID()}`, 'x-epoch': String(ep), 'content-type': 'application/sparql-update', [WRITE_PROTOCOL_HEADER]: WRITE_PROTOCOL }, body });
  assert.equal(r.status, 200, `update applied (${await r.text()})`);
}

const st = { down: false };
const vec = (t) => { const s = String(t).toLowerCase(); return [/(cancel|halt|stop)/.test(s) ? 1 : 0, /(daily|15-minute)/.test(s) ? 1 : 0, 0.05]; };
const emb = http.createServer((req, res) => {
  let raw = ''; req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    if (st.down) { res.writeHead(500); return res.end('injected'); }
    const body = JSON.parse(raw);
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ model: body.model, embeddings: body.input.map(vec) }));
  });
});
let w;
before(async () => {
  if (SKIP) return;
  await new Promise((r) => emb.listen(0, '127.0.0.1', r));
  w = await wholeBoardWorld({ logborn: true, env: { SEARCH_EMBED_URL: `http://127.0.0.1:${emb.address().port}/api/embed`, SEARCH_EMBED_MODEL: 'fake-embed' } });
  const claim = (s, p, o, x, { status = 'machine-consolidated', withdrawn = false, iri = null } = {}) => {
    const a = iri ?? `https://scrumboard.local/assertion/${crypto.randomUUID()}`;
    return `<${a}> <${RDF}type> <${RS}Assertion> ; <${withdrawn ? `${RS}withdrawnReifies` : `${RDF}reifies`}> <<( <${C(s)}> <${p}> ${o} )>> ; `
      + `<${RS}status> ${L(withdrawn ? 'withdrawn' : status)} ; <${RS}anchorText> ${L(x)} ; <${RS}expressedIn> <${SRC}/block/3> .`;
  };
  const triples = [
    `<${SRC}> <https://schema.org/name> "The Scrum Guide" .`,
    claim('sprint-cancellation', `${SK}definition`, L('Only the Product Owner has the authority to cancel the Sprint.'), 'Only the Product Owner has the authority to cancel the Sprint.', { iri: CANCEL }),
    claim('daily-scrum', `${SK}definition`, L('The Daily Scrum is a 15-minute event for the Developers.'), 'The Daily Scrum is a 15-minute event for the Developers.'),
    claim('sprint-review', `${SK}definition`, L('The Sprint Review inspects the outcome of the Sprint.'), 'The Sprint Review inspects the outcome of the Sprint.', { withdrawn: true }),
  ].join('\n');
  await update(`INSERT DATA { ${triples} }`);
});
after(async () => { if (w) await w.stop(); emb.closeAllConnections?.(); await new Promise((r) => emb.close(() => r())); });
const post = async (route, body) => { const r = await fetch(`${w.rest.baseUrl}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(60000) }); return { status: r.status, json: await r.json() }; };

test('W1 plain words → the idea, its definition in the source\'s words, the source title', T, async () => {
  const { status, json } = await post('/api/door', { query: 'who can cancel a sprint', by: 'seat-a' });
  assert.equal(status, 200, JSON.stringify(json));
  assert.equal(json.available, true, JSON.stringify(json));
  const top = json.ideas[0];
  assert.equal(top.idea, 'sprint cancellation', JSON.stringify(json.ideas));
  assert.ok([...(top.what_it_is ?? []), ...top.from_the_source].includes('Only the Product Owner has the authority to cancel the Sprint.'));
  assert.equal(top.source, 'The Scrum Guide');
  assert.equal(json.searched.claims, 2, 'the two live claims, never the withdrawn one');
});

test('W2 a withdrawn claim is never shown', T, async () => {
  const { json } = await post('/api/door', { query: 'sprint review inspects the outcome', by: 'seat-a' });
  assert.ok(!JSON.stringify(json).includes('inspects the outcome'), JSON.stringify(json));
});

test('W3 the embedder down: words still answer, and the answer says meaning could not be searched', T, async () => {
  st.down = true;
  try {
    const { json } = await post('/api/door', { query: 'how long is the daily scrum', by: 'seat-a' });
    assert.equal(json.available, true);
    assert.equal(json.ideas[0].idea, 'daily scrum');
    assert.ok(json.searched.meaningUnavailable, JSON.stringify(json.searched));
  } finally { st.down = false; }
});

test('W4 /api/search carries the graph beside the cards; graph:false leaves it out; no q is a 400', T, async () => {
  const s = await post('/api/search', { q: 'who can cancel a sprint', by: 'seat-a' });
  assert.equal(s.status, 200);
  assert.ok(Array.isArray(s.json.results) || s.json.available === false, 'the card answer is unchanged in shape');
  assert.equal(s.json.graph?.by_document?.[0]?.sentences?.[0]?.idea, 'sprint cancellation', JSON.stringify(s.json.graph));
  assert.match(s.json.graph.full_answer, /graph_query/);
  const off = await post('/api/search', { q: 'who can cancel a sprint', by: 'seat-a', graph: false });
  assert.equal('graph' in off.json, false);
  assert.equal((await post('/api/door', { by: 'seat-a' })).status, 400);
});

test('W5 a claim withdrawn after the claims were read is gone on the next ask', T, async () => {
  const before = await post('/api/door', { query: 'who can cancel a sprint', by: 'seat-a' });
  assert.equal(before.json.ideas[0].idea, 'sprint cancellation', 'PRECONDITION: the claim is shown');
  // the withdrawal as the concept pass records it: the triple term moves from rdf:reifies to scrum:withdrawnReifies
  await update(`DELETE { <${CANCEL}> <${RDF}reifies> ?t ; <${RS}status> ?s } INSERT { <${CANCEL}> <${RS}withdrawnReifies> ?t ; <${RS}status> "withdrawn" } WHERE { <${CANCEL}> <${RDF}reifies> ?t ; <${RS}status> ?s }`);
  const after = await post('/api/door', { query: 'who can cancel a sprint', by: 'seat-a' });
  const shown = after.json.ideas.some((i) => (i.from_the_source ?? []).some((x) => /authority to cancel/.test(x)) || (i.what_it_is ?? []).some((x) => /authority to cancel/.test(x)));
  assert.ok(!shown || /claims as of/.test(after.json.stale ?? ''), `a withdrawn claim is never shown as current: ${JSON.stringify(after.json)}`);
});

test('W6 the door\'s answer opens with read_first, and board_search puts graph before the card results', T, async () => {
  const d = await post('/api/door', { query: 'how long is the daily scrum', by: 'seat-a' });
  assert.equal(Object.keys(d.json)[0], 'read_first', Object.keys(d.json).join(','));
  const s = await post('/api/search', { q: 'how long is the daily scrum', by: 'seat-a' });
  const keys = Object.keys(s.json);
  assert.ok(keys.includes('graph'), keys.join(','));
  if (keys.includes('results')) assert.ok(keys.indexOf('graph') < keys.indexOf('results'), keys.join(','));
  assert.ok(keys.indexOf('graph') <= 1, `graph comes first (after available at most): ${keys.join(',')}`);
});

// ── #2591: the claims are read when the server starts, not on the first question ─────────────────────────────────────
/** A proxy to the executor that counts the door's claims readings, and can fail recall's. */
function countingFront() {
  const seen = { door: 0, doorDone: 0, recall: 0, failRecall: false };
  const srv = http.createServer((req, res) => {
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks); const text = body.toString();
      const door = text.includes(doorClaimsQuery()); const recall = text.includes(recallClaimsQuery());
      if (door) seen.door += 1;
      if (recall) { seen.recall += 1; if (seen.failRecall) { res.writeHead(502); return res.end('injected'); } }
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !['host', 'connection', 'content-length'].includes(k)));
      try {
        const f = await fetch(`${w.exec.baseUrl}${req.url}`, { method: req.method, headers, body: req.method === 'GET' ? undefined : body });
        const t = await f.text();
        res.writeHead(f.status, { 'content-type': f.headers.get('content-type') || 'application/json' }); res.end(t);
        if (door) seen.doorDone += 1;
      } catch { req.socket.destroy(); }
    });
  });
  return { seen, start: () => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${srv.address().port}`))), stop: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }) };
}
/** A second server on the same store, freshly started: `body(base, seen)` runs against it. */
async function freshServer({ failRecall = false, embedder = true, env = {} }, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'door2591-')); const boardFile = path.join(dir, 'board.json');
  fs.copyFileSync(w.boardFile, boardFile);
  const front = countingFront(); front.seen.failRecall = failRecall;
  let rest = null;
  try {
    const url = await front.start();
    rest = await startRestServer({ boardFile, env: { SCRUM_GRAPH_DATASET_ID: WB_DATASET, SCRUM_GRAPH_EXECUTOR_URL: url, SCRUM_GRAPH_UNIT_CARDS: '1', SCRUM_GRAPH_UNIT_COLUMNS: '1',
      SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_LOGBORN: '1', ...(embedder ? { SEARCH_EMBED_URL: `http://127.0.0.1:${emb.address().port}/api/embed`, SEARCH_EMBED_MODEL: 'fake-embed' } : {}), ...env } });
    return await body(rest.baseUrl, front.seen, dir, rest);
  } finally { if (rest) await rest.stop(); await front.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
}
const readPosts = async (base) => assert.equal((await fetch(`${base}/api/conversations?limit=1`)).status, 200);
const ask = async (base) => (await (await fetch(`${base}/api/door`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: 'how long is the daily scrum' }) })).json());
async function until(fn, what, ms = 20000) { const end = Date.now() + ms; while (!fn()) { assert.ok(Date.now() < end, `${what} within ${ms} ms`); await new Promise((r) => setTimeout(r, 25)); } }

const OFTEN = { SCRUM_DOOR_REFRESH_EVERY_MS: '50', SCRUM_DOOR_REFRESH_AFTER_MS: '300' };

test('W7 #2591: a fresh server reads the door\'s claims before anyone asks, after recall\'s, and the first question starts no other reading', T, async () => {
  await freshServer({}, async (base, seen) => {
    await readPosts(base);   // what every client does first: it starts recall, whose warm-up the door's follows
    await until(() => seen.doorDone === 1, 'the door\'s claims were read with no question asked');
    assert.equal(seen.recall, 1, 'after recall\'s own reading');
    const r = await ask(base);
    assert.equal(r.available, true, JSON.stringify(r).slice(0, 300));
    assert.equal(r.ideas[0].idea, 'daily scrum');
    assert.equal(seen.door, 1, 'no further reading');
  });
});

test('W12 #2789: a fresh server builds the search index before anyone asks, and its log says so', T, async () => {
  await freshServer({}, async (base, seen, dir, rest) => {
    await readPosts(base);
    assert.ok(await rest.waitForStderr(/\[#2789\] the search index was built with nobody asking: \d+ ms, after reading its files in \d+, \d+, \d+ ms/, 20000), 'the line came with nobody asking');
    const r = await ask(base);
    assert.equal(r.ideas[0].idea, 'daily scrum');
    assert.equal(seen.door, 1, 'and the question read nothing again');
  });
});

test('W8 #2591: recall\'s reading fails, and the door still tries its own', T, async () => {
  await freshServer({ failRecall: true }, async (base, seen) => {
    await readPosts(base);
    await until(() => seen.doorDone === 1, 'the door\'s claims were read');
    assert.ok(seen.recall >= 1, 'CONTROL: recall tried, and was refused');
  });
});

test('W9 #2591: with no embedder there is no recall, and nothing is read at start', T, async () => {
  await freshServer({ embedder: false, env: OFTEN }, async (base, seen) => {
    await readPosts(base);
    await new Promise((r) => setTimeout(r, 1500));
    assert.deepEqual([seen.recall, seen.door], [0, 0]);
    assert.equal((await ask(base)).available, true, 'CONTROL: the graph is on here: a question reads and is answered');
    assert.equal(seen.door, 1);
  });
});

test('W10 #2591: with nobody asking, a server reads the claims again once its copy is old enough', T, async () => {
  await freshServer({ env: OFTEN }, async (base, seen) => {
    await readPosts(base);
    await until(() => seen.doorDone >= 3, 'the claims were read three times with no question asked');
  });
  await freshServer({}, async (base, seen) => {
    await readPosts(base);
    await until(() => seen.doorDone === 1, 'CONTROL: read at start');
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(seen.door, 1, 'CONTROL: with the usual times, not again within seconds');
  });
});

test('W11 #2591: the search log says whether the graph answered, was not asked, or why it could not', T, async () => {
  await freshServer({}, async (base, seen, dir) => {
    const search = async (b) => { const r = await fetch(`${base}/api/search`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ q: 'who can cancel a sprint', by: 'seat-a', ...b }) }); assert.equal(r.status, 200); return r.json(); };
    const one = await search({}); await search({ graph: false });
    assert.equal(one.available, true, 'PRECONDITION: the cards answered, so the search is logged');
    const log = fs.readFileSync(path.join(dir, 'search-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(log.map((l) => l.graph), [{ available: true }, null]);
  });
});
