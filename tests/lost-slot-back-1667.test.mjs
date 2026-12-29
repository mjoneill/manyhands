/**
 * A LOST READ SLOT COMES BACK (#1667). When a connection to the graph breaks after a question was sent, the graph may still be working on it, so its slot stays taken. It used to stay taken until a
 * restart. Now every question carries an id that is never used twice, and for a lost slot the board asks the graph to CLOSE that id. The graph answers "running" while it works on the question, and
 * "closed" once the question is over or can never start. Only "closed" gives the slot back.
 *
 *   I1 THE LIST      Start and close at the same moment, many times: an id is never both running and closed. A closed id never starts, a running one is never closed, an id is not started twice at
 *                    once, and a full list closes nothing more.
 *   P1 CLOSED FIRST  A question closed before it arrives, or while its text is still arriving, is refused and nothing is computed.
 *   P2 HUNG UP       A long question whose caller left is "running" until the work ends, and then "closed", although nobody could take the reply.
 *   P3 THE DOOR      /close is refused to a web page and to an id that isn't one; a question without an id works as before.
 *   C1 THE CLIENT    Only the exact answer "closed" for the same id counts. No answer, an older graph, a full list, another id or anything else: not closed.
 *   G1 THE GATE      The slot stays lost through every other answer and comes back on "closed", once; whoever waited for it starts. A lost read that can't be asked about stays lost.
 *   R1 RESTART       A real graph process killed in the middle of a question: the slot stays lost while the graph is down and comes back once a new process answers.
 *   R2 LATE          THE ACCEPTED RISK, written down: the list of closed ids ends with its process. A question delivered late to a NEW process is computed, beside the others. A direct connection
 *                    can't do that; a proxy between the board and the graph, or sending a question twice, could. Nothing is lost by it and no answer is wrong.
 *   B1 THE BOARD     A real board whose connections are cut: all slots lost, then back by themselves, one log line for each, and reads work again.
 *
 * Needs a python with pyoxigraph (C1 and G1 don't); without one the rest is SKIPPED, and a skip is NOT a pass.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createReadGate } from '../core/read-admission.mjs';
import { createGraphClient, WRITE_PROTOCOL, WRITE_PROTOCOL_HEADER } from '../core/graph-client.mjs';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, PY, ROOT, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (ok, ms, every = 50) => { const end = Date.now() + ms; while (Date.now() < end) { if (await ok()) return true; await sleep(every); } return false; };
const QUICK = 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 1';
const SLOW = 'SELECT (COUNT(*) AS ?n) WHERE { ?a <urn:t:p> ?x . ?b <urn:t:p> ?y . FILTER(STRLEN(CONCAT(STR(?a), STR(?b))) > 0) }';   // every pair of the rows below
const ROWS = 3000;

/** A graph on a throwaway store, with its log readable and enough rows for SLOW to take seconds. */
async function graph({ rows = 0 } = {}) {
  const store = tmpStore('lsb-'); const log = path.join(store, '..', `${path.basename(store)}.log`);
  let x = await startExecutor({ store, datasetId: 'lsb-test', create: true, extraArgs: ['--log', log] });
  const g = {
    get url() { return x.baseUrl; },
    ask: (q, id) => fetch(`${x.baseUrl}/query`, { method: 'POST', body: q, headers: id ? { 'x-read-id': id } : {} }).then(async (r) => ({ status: r.status, body: await r.json() })),
    close: (id, headers = {}) => fetch(`${x.baseUrl}/close`, { method: 'POST', body: '', headers: { 'x-read-id': id, ...headers } }).then(async (r) => ({ status: r.status, body: await r.json() })),
    log: () => fs.readFileSync(log, 'utf8').split('\n').filter((l) => / query /.test(l)),
    kill: () => killExecutor(x),
    start: async () => { x = await startExecutor({ store, datasetId: 'lsb-test', port: x.port, extraArgs: ['--log', log] }); },
    stop: async () => { await killExecutor(x); fs.rmSync(store, { recursive: true, force: true }); fs.rmSync(log, { force: true }); },
  };
  if (rows) {
    const body = `INSERT DATA { ${Array.from({ length: rows }, (_, i) => `<urn:t:${i}> <urn:t:p> ${i} .`).join(' ')} }`;
    const r = await fetch(`${x.baseUrl}/update`, { method: 'POST', body, headers: { 'x-op-id': `urn:t:op:${randomUUID()}`, [WRITE_PROTOCOL_HEADER]: WRITE_PROTOCOL } });
    assert.equal(r.status, 200, await r.text());
  }
  return g;
}

test('I1 an id is never both running and closed', { skip: SKIP, timeout: 60000 }, () => {
  const r = spawnSync(PY, ['-c', `
import sys, threading
sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'graph-executor'))})
from read_ids import ReadIds
class Paused(set):
    """The first look inside waits for the other call. With the lock the other call can't get in, and the wait runs out."""
    def __contains__(self, k):
        if not looking.is_set():
            looking.set(); other_done.wait(0.5)
        return super().__contains__(k)
for first, second in (('close', 'start'), ('start', 'close')):
    ids = ReadIds(); ids._running = Paused(); got = {}
    looking = threading.Event(); other_done = threading.Event()
    def one(): got[first] = getattr(ids, first)('q')
    def two(): looking.wait(5); got[second] = getattr(ids, second)('q'); other_done.set()
    ts = [threading.Thread(target=one), threading.Thread(target=two)]
    [t.start() for t in ts]; [t.join() for t in ts]
    print(first, 'first:', got['start'], got['close'])
a = ReadIds(max_closed=2)
print(a.start('q'), a.start('q'), a.close('q')); a.finish('q'); print(a.close('q'), a.start('q'), a.close('q'))
print(a.close('r'), a.close('s'), a.start('s'), a.close('q'))
`], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split('\n'), ['close first: False closed', 'start first: True running', 'True False running', 'closed False closed', 'closed full True closed']);
});

test('P1 a question closed before it arrives is refused and nothing is computed', { skip: SKIP, timeout: 60000 }, async () => {
  const g = await graph();
  try {
    const id = randomUUID();
    assert.deepEqual(await g.close(id), { status: 200, body: { id, read: 'closed' } });
    const r = await g.ask(QUICK, id);
    assert.deepEqual([r.status, r.body.error], [409, 'READ_CLOSED']);
    assert.deepEqual(g.log().map((l) => l.split(' ')[3]), ['REFUSED-CLOSED'], 'nothing was computed');

    const half = randomUUID(); const port = Number(new URL(g.url).port);   // the text of this one is still arriving when it is closed
    const s = net.connect(port, '127.0.0.1'); let got = ''; s.on('data', (d) => { got += d; }); s.on('error', () => {});
    await new Promise((r2) => s.once('connect', r2));
    s.write(`POST /query HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\nx-read-id: ${half}\r\ncontent-length: ${QUICK.length}\r\n\r\n${QUICK.slice(0, 10)}`);
    await sleep(200);
    assert.equal((await g.close(half)).body.read, 'closed');
    s.write(QUICK.slice(10));
    assert.ok(await until(() => /READ_CLOSED/.test(got), 5000), got.slice(0, 200)); s.destroy();
    assert.deepEqual(g.log().map((l) => l.split(' ')[3]), ['REFUSED-CLOSED', 'REFUSED-CLOSED']);
  } finally { await g.stop(); }
});

test('P2 a long question whose caller left is running until its work ends, then closed', { skip: SKIP, timeout: 120000 }, async () => {
  const g = await graph({ rows: ROWS });
  try {
    const id = randomUUID(); const ac = new AbortController();
    const gone = fetch(`${g.url}/query`, { method: 'POST', body: SLOW, headers: { 'x-read-id': id }, signal: ac.signal }).then(() => 'answered', () => 'hung up');
    await sleep(300); ac.abort(); assert.equal(await gone, 'hung up');
    const answers = [];
    assert.ok(await until(async () => { const { body } = await g.close(id); answers.push(body.read); return body.read === 'closed'; }, 90000, 100), 'closed in the end');
    assert.ok(answers.filter((a) => a === 'running').length >= 2, `running while it worked: ${answers.slice(0, 5)}`);
    assert.ok(answers.slice(0, -1).every((a) => a === 'running'), `and nothing else before: ${answers}`);
    assert.equal((await g.ask(QUICK, id)).status, 409, 'the id is spent');
  } finally { await g.stop(); }
});

test('P3 the door: a web page and a thing that is not an id are refused; no id works as before', { skip: SKIP, timeout: 60000 }, async () => {
  const g = await graph();
  try {
    assert.equal((await g.close(randomUUID(), { origin: 'http://example.org' })).status, 403);
    for (const bad of ['x', 'a b', '0'.repeat(400)]) {
      assert.equal((await g.close(bad)).status, 400, `close ${bad.slice(0, 5)}`);
      assert.equal((await g.ask(QUICK, bad)).status, 400, `ask ${bad.slice(0, 5)}: a question whose id can't be kept is not run`);
    }
    assert.equal((await g.ask(QUICK)).status, 200);
    const id = randomUUID();
    assert.equal((await g.ask('SELECT nonsense', id)).status, 400);
    assert.equal((await g.close(id)).body.read, 'closed', 'a question that failed is over too');
  } finally { await g.stop(); }
});

test('C1 only the exact answer for the same id is closed', async () => {
  const id = randomUUID(); let reply = null; const sent = [];
  const client = createGraphClient({ baseUrl: 'http://127.0.0.1:1', fetchImpl: async (url, { headers }) => {
    sent.push([new URL(url).pathname, headers['x-read-id']]);
    if (url.endsWith('/query')) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET', syscall: 'read' } });
    if (!reply) throw new TypeError('fetch failed');
    return new Response(reply[1], { status: reply[0] });
  } });
  assert.equal((await client.query(QUICK)).closeRead, undefined, 'without an id there is nothing to ask about');
  const r = await client.query(QUICK, { readId: id });
  assert.equal(r.ok, false); assert.equal(typeof r.closeRead, 'function');
  for (const [say, want] of [
    [[200, JSON.stringify({ id, read: 'closed' })], 'closed'], [[200, JSON.stringify({ id, read: 'running' })], 'running'],
    [null, null], [[404, '{"error":"not found"}'], null], [[500, JSON.stringify({ id, read: 'closed' })], null], [[200, JSON.stringify({ id, read: 'full' })], null],
    [[200, JSON.stringify({ id: randomUUID(), read: 'closed' })], null], [[200, '{"read":"closed"}'], null], [[200, '"closed"'], null], [[200, 'null'], null], [[200, '{"id":'], null],
  ]) { reply = say; assert.equal(await r.closeRead(), want, JSON.stringify(say)); }
  assert.deepEqual([...new Set(sent.map(String))], ['/query,', `/query,${id}`, `/close,${id}`]);
});

test('G1 the gate gives a slot back on "closed", once, and on nothing else', async (t) => {
  const hold = setInterval(() => {}, 1000); t.after(() => clearInterval(hold));   // the gate's own timers never keep a process alive
  const back = []; const ids = []; const asked = []; let say = () => null;
  const gate = createReadGate({ max: 2, queueMax: 4, closeEveryMs: 20, onBack: (x) => { back.push(x); throw new Error('a listener that breaks'); } });
  const broken = (withClose) => ({ query: async (_q, { readId }) => { ids.push(readId); return { ok: false, status: 'UNAVAILABLE', reason: 'transport: ECONNRESET', ...(withClose ? { closeRead: () => { asked.push(readId); return say(); } } : {}) }; } });
  await gate.reader(broken(true), 5000).query('one');
  await gate.reader(broken(false), 5000).query('two');
  const waiting = gate.reader({ query: async () => ({ ok: true, rows: ['late'] }) }, 5000).query('three');
  for (const no of [() => null, () => 'running', () => undefined, () => true, () => 'CLOSED', async () => { throw new Error('gone'); }, () => { throw new Error('gone'); }]) {
    const n = asked.length; say = no; assert.ok(await until(() => asked.length > n + 1, 2000, 5), 'it keeps asking');
    assert.deepEqual(gate.stats(), { running: 2, lost: 2, waiting: 1, max: 2, queueMax: 4 }, String(no));
  }
  say = () => 'closed';
  assert.deepEqual(await waiting, { ok: true, rows: ['late'] }, 'the read that waited gets the slot');
  const n = asked.length; await sleep(100);
  assert.equal(asked.length, n, 'and nothing more is asked');
  assert.deepEqual(gate.stats(), { running: 1, lost: 1, waiting: 0, max: 2, queueMax: 4 }, 'the one that could not be asked about stays lost');
  assert.deepEqual(back.map(({ lost, max }) => ({ lost, max })), [{ lost: 1, max: 2 }]); assert.ok(back[0].ms >= 20, `how long it was lost: ${back[0].ms}`);
  assert.deepEqual([...new Set(asked)], [ids[0]]);
  assert.equal(new Set(ids).size, 2); for (const id of ids) assert.match(id, /^[0-9a-f-]{36}$/);
});

test('R1 a real restart in the middle of a question gives the slot back; R2 a question that arrives late at the new process is computed', { skip: SKIP, timeout: 120000 }, async () => {
  const g = await graph({ rows: ROWS });
  try {
    const old = randomUUID(); assert.equal((await g.close(old)).body.read, 'closed');
    assert.equal((await g.ask(QUICK, old)).status, 409, 'control: this process refuses it');

    const gate = createReadGate({ max: 1, queueMax: 4, closeEveryMs: 100 });
    const reader = gate.reader(createGraphClient({ baseUrl: g.url, expectedDatasetId: 'lsb-test' }), 60000);
    const asked = reader.query(SLOW); await sleep(500); await g.kill();
    const r = await asked;
    assert.equal(r.ok, false); assert.deepEqual([gate.stats().lost, gate.stats().running], [1, 1]);
    await sleep(600);
    assert.deepEqual([gate.stats().lost, gate.stats().running], [1, 1], 'nobody answers, so it stays lost');
    await g.start();
    assert.ok(await until(() => gate.stats().lost === 0, 10000), 'the new process answers, and it is back');
    assert.equal(gate.stats().running, 0);
    assert.equal((await reader.query(QUICK)).ok, true);

    assert.equal((await g.ask(QUICK, old)).status, 200, 'R2: the new process does not know what the old one closed (accepted, see the top of this file)');
  } finally { await g.stop(); }
});

/** Forwards to the graph; while `cut` is set, a question's connection is closed instead of answered, and the question is kept to be delivered late. */
async function startCuttingProxy(execUrl) {
  const p = { cut: false, kept: [] };
  p.server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const { host, connection, 'content-length': _length, ...headers } = req.headers;
    const pass = () => fetch(`${execUrl}${req.url}`, { method: req.method, headers, ...(req.method === 'POST' ? { body: Buffer.concat(chunks) } : {}) });
    if (p.cut && req.url === '/query') { p.kept.push(pass); req.socket.destroy(); return; }
    try { const f = await pass(); res.statusCode = f.status; res.end(await f.text()); } catch { req.socket.destroy(); }
  });
  await new Promise((r) => p.server.listen(0, '127.0.0.1', r));
  p.url = `http://127.0.0.1:${p.server.address().port}`;
  p.stop = () => new Promise((r) => { p.server.closeAllConnections(); p.server.close(r); });
  return p;
}

test('B1 a board gets all its slots back by itself', { skip: SKIP, timeout: 120000 }, async () => {
  const roster = path.join(os.tmpdir(), `lsb-roster-${process.pid}.json`);
  fs.writeFileSync(roster, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' } } }));
  const g = await graph(); const proxy = await startCuttingProxy(g.url);
  const rest = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: roster, SCRUM_GRAPH_DATASET_ID: 'lsb-test', SCRUM_GRAPH_EXECUTOR_URL: proxy.url, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_READ_CLOSE_EVERY_MS: '4000' } });
  const get = async (route) => { const r = await fetch(`${rest.baseUrl}${route}`, { signal: AbortSignal.timeout(20000) }); return { status: r.status, body: await r.json() }; };
  const gate = async () => (await get('/api/health')).body.readGate;
  const lines = (re) => rest.stderr().split('\n').filter((l) => re.test(l));
  try {
    const posted = await fetch(`${rest.baseUrl}/api/conversations`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ author: 'ada', body: 'a post' }) });
    const { id } = await posted.json();
    assert.equal((await get(`/api/conversations/${id}`)).status, 200, 'control: the post reads');
    proxy.cut = true;
    for (let i = 0; i < 30 && lines(/read-gate slot lost: 8 of 8/).length === 0; i++) await get(`/api/conversations/${id}`);
    assert.equal(lines(/read-gate slot lost/).length, 8, 'all eight were lost');
    proxy.cut = false;
    assert.ok(await until(async () => (await gate()).lost === 0, 20000, 200), JSON.stringify(await gate()));
    assert.equal((await gate()).running, 0);
    assert.deepEqual(lines(/read-gate slot back/).map((l) => Number(/slot back: (\d+) of 8 still lost after \d+ms/.exec(l)?.[1])), [7, 6, 5, 4, 3, 2, 1, 0], 'one line for each');
    assert.equal((await get(`/api/conversations/${id}`)).status, 200, 'and the board reads again');
    const late = await Promise.all(proxy.kept.map((send) => send().then((r) => r.status)));
    assert.ok(late.length >= 8 && late.every((s) => s === 409), `the questions, delivered late, are refused: ${late}`);
  } finally { await rest.stop(); await proxy.stop(); await g.stop(); fs.rmSync(roster, { force: true }); }
});
