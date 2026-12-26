/**
 * #2674 — A REFUSED WRITE TO A SEAT'S CHAT IS RECORDED BY WHO, THE ROUTE, THE STATUS AND THE CODE: NOTHING ELSE, as a
 * room post's is (#1574, W39/W40). A made-up marker sentence is sent in every field a request can carry, refused each way, and then
 * searched for in every file of the server's data folders, in /api/changes and in the server's output. It is found nowhere.
 *
 *   R1  REFUSED EACH WAY, ON A SERVER WITH THE GRAPH: the box is off; the text is too long; the body is not JSON; the seat is
 *       not one the board runs (the seat in the path is the marker); the path is encoded (`%70ip`, `%63hat`); the marker is in `by`
 *       and in `requestId`; the outcomes route.
 *   R2  THE GRAPH UNAVAILABLE: a real graph, then killed: a message to the seat, and the seat's own reply to a real line,
 *       are refused 503 at the graph write and keep nothing.
 *   R3  STILL AN EVENT: each refusal is in /api/changes with who (when that is a roster name), the route, status and code.
 *   R5  THE SAME WITH NATIVE HISTORY ON (#1762 S2): the refusal is a graph record; the store holds no copy either.
 *   R4  CONTROL: the same marker, refused by a route without this rule, IS found, so "found nowhere" means something.
 *
 * Without a python with pyoxigraph R1/R2/R3/R5 are SKIPPED, and a skip is not a pass. R4 needs no graph.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const ROSTER_FILE = path.join(os.tmpdir(), `r2674-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, pip: { name: 'Pip', glyph: 'p', color: '#c4a07c' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
after(() => { try { fs.unlinkSync(ROSTER_FILE); } catch { /* gone */ } });

const M = 'periwinkle-otter-sings-at-dawn-4417';
async function raw(base, method, p, text) {
  const r = await fetch(`${base}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: text, signal: AbortSignal.timeout(40000) });
  const t = await r.text(); let json = null; try { json = t ? JSON.parse(t) : null; } catch { /* not json */ }
  return { status: r.status, body: json, text: t };
}
const api = (base, method, p, body) => raw(base, method, p, body === undefined ? undefined : JSON.stringify(body));
const scan = (dir, needle) => { const hits = []; const walk = (d) => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else { try { if (fs.readFileSync(f, 'utf8').includes(needle)) hits.push(f); } catch { /* unreadable */ } } } }; walk(dir); return hits; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function everywhere(srv, dirs) {
  await sleep(500);
  const changes = (await api(srv.baseUrl, 'GET', '/api/changes?since=2000-01-01T00:00:00Z&limitCards=500&limitPosts=500')).text;
  return { files: dirs.flatMap((d) => scan(d, M)), changes: changes.includes(M), output: (srv.stdout() + srv.stderr()).includes(M), changesText: changes };
}
const refusedRows = (changesText) => (JSON.parse(changesText).changes || []).filter((c) => c.op === 'refused' && /\/chat/.test(String(c.route ?? '')));

async function refusedEveryWay({ native = false } = {}) {
  const dsid = `r2674-${process.pid}-${Date.now()}`;
  const store = tmpStore('r2674-store-');
  let exec = null, srv = null;
  try {
    exec = await startExecutor({ store, datasetId: dsid, create: true });
    srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1', ...(native ? { SCRUM_HISTORY_NATIVE: '1' } : {}) } });
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:9' };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model, residency: 'resident', by: 'ada' })).status, 201);
    const cases = [
      ['box off', 'POST', '/api/seats/pip/chat', JSON.stringify({ by: 'ada', body: `${M} box off` }), 409, 'CHAT_BOX_OFF'],
      ['encoded path', 'POST', '/api/seats/%70ip/chat', JSON.stringify({ by: 'ada', body: `${M} encoded` }), 409, 'CHAT_BOX_OFF'],
      ['encoded route word', 'POST', '/api/seats/pip/%63hat', JSON.stringify({ by: 'ada', body: `${M} encoded chat` }), 404, null],   // no route: the router's 404
      ['marker as by', 'POST', '/api/seats/pip/chat', JSON.stringify({ by: M, body: 'hello' }), 409, 'CHAT_BOX_OFF'],
      ['marker as requestId', 'POST', '/api/seats/pip/chat', JSON.stringify({ by: 'ada', body: 'hello', requestId: M }), 409, 'CHAT_BOX_OFF'],
      ['not a seat the board runs', 'POST', `/api/seats/${M}/chat`, JSON.stringify({ by: 'ada', body: 'hello' }), 404, 'NOT_A_CHAT_SEAT'],
      ['not JSON', 'POST', '/api/seats/pip/chat', `{"by":"ada","body":"${M} not json`, 400, null],
      ['outcomes', 'POST', '/api/seats/pip/chat/outcomes', JSON.stringify({ by: 'pip', outcome: 'silent', answers: [M], note: M }), 400, 'INVALID_ANSWERS'],
    ];
    // each case is pinned to its status AND code, so a later change that refuses it some other way fails here (review 72911c4e)
    for (const [label, method, p, text, status, code] of cases) {
      const r = await raw(srv.baseUrl, method, p, text);
      assert.deepEqual([r.status, r.body?.code ?? null], [status, code], `${label}: ${r.text.slice(0, 160)}`);
    }
    // too long, once the box is on
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { by: 'ada', chatBox: true })).status, 200);
    const long = await api(srv.baseUrl, 'POST', '/api/seats/pip/chat', { by: 'ada', body: `${M} ${'y'.repeat(17000)}` });
    assert.deepEqual([long.status, long.body?.code], [400, 'TOO_LONG'], long.text.slice(0, 160));
    const found = await everywhere(srv, [path.dirname(srv.boardFile), srv.attachmentsDir, store]);
    const lines = (found.files.flatMap((f) => fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.includes(M)).map((l) => l.slice(0, 400))));
    assert.deepEqual(found.files, [], `no file of the data folders or the graph store holds it:\n${lines.join('\n')}`);
    assert.equal(found.changes, false, 'the changes feed does not carry it');
    // The #310 would-refuse log names the PATH of every unauthenticated write, on every route (core/would-refuse.mjs). A path
    // segment is what a caller typed into the URL, never a message's text, so the one case that puts the marker in the path
    // (a seat the board does not run) may show it there. Nothing else in the output may carry it.
    const outLines = (srv.stdout() + srv.stderr()).split('\n').filter((l) => l.includes(M));
    const notPath = outLines.filter((l) => !(l.startsWith('[#310] would refuse under required:') && l.includes(`/api/seats/${M}/chat`)));
    assert.deepEqual(notPath, [], 'the server output carries it nowhere but the path of the one request that put it there');
    if (native) return;   // the native refusal record is the graph's (#1762 S2): the store scan above already covers it
    // R3 — still an event, with who, where and why
    const rows = refusedRows(found.changesText);
    assert.ok(rows.length >= cases.length, `every refusal is an event (${rows.length})`);
    const boxOff = rows.find((c) => c.status === 409 && c.response?.code === 'CHAT_BOX_OFF');
    assert.ok(boxOff, JSON.stringify(rows.map((c) => [c.route, c.status, c.response?.code])));
    assert.equal(boxOff.by, 'ada', 'who, when it is a name on the roster');
    assert.match(boxOff.route, /^POST \/api\/seats\/.+\/chat$/);
    assert.equal(boxOff.reason, 'CHAT_BOX_OFF', 'the code, not the sentence');
  } finally {
    if (srv) await srv.stop(); if (exec) await killExecutor(exec);
    fs.rmSync(store, { recursive: true, force: true });
  }
}
test('R1+R3 a refused chat write, every way, keeps none of what was sent, and is still an event', { skip: SKIP, timeout: 240000 }, () => refusedEveryWay());
test('R5 the same with native history on: the graph\'s refusal record keeps none of it either', { skip: SKIP, timeout: 240000 }, () => refusedEveryWay({ native: true }));

test('R2 with the graph unavailable, a message and the seat\'s own reply are refused and keep nothing', { skip: SKIP, timeout: 240000 }, async () => {
  // A real graph that then goes away: the box is on and a line is written while it is up, then the executor is killed,
  // so both writes reach the graph write and are refused there (review 7a7207e7: a server with the graph unit off is
  // refused earlier, with CHAT_NEEDS_GRAPH, and an unknown answer with INVALID_ANSWERS, and neither is this case).
  const dsid = `r2674b-${process.pid}-${Date.now()}`;
  const store = tmpStore('r2674b-store-');
  let exec = null, srv = null;
  try {
    exec = await startExecutor({ store, datasetId: dsid, create: true });
    srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1' } });
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:9' };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model, residency: 'resident', by: 'ada' })).status, 201);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { by: 'ada', chatBox: true })).status, 200);
    const line = await api(srv.baseUrl, 'POST', '/api/seats/pip/chat', { by: 'ada', body: 'a line written while the graph is up' });
    assert.equal(line.status, 201, line.text.slice(0, 160));
    await killExecutor(exec); exec = null;
    const a = await api(srv.baseUrl, 'POST', '/api/seats/pip/chat', { by: 'ada', body: `${M} to the seat` });
    const b = await api(srv.baseUrl, 'POST', '/api/seats/pip/chat', { by: 'pip', body: `${M} the seat's own reply`, answers: [line.body.id] });
    for (const [label, r] of [['to the seat', a], ['own reply', b]]) {
      assert.equal(r.status, 503, `${label}: refused because the graph is unavailable (${r.status} ${r.text.slice(0, 160)})`);
      assert.equal(r.body?.code, 'GRAPH_UNAVAILABLE', `${label}: refused at the graph write, not earlier (${r.text.slice(0, 160)})`);
    }
    const found = await everywhere(srv, [path.dirname(srv.boardFile), srv.attachmentsDir, store]);
    assert.deepEqual(found.files, []);
    assert.equal(found.changes, false);
    assert.equal((srv.stdout() + srv.stderr()).includes(M), false, 'nor the server output');
    // with the graph down the feed cannot be read back, so the events are read from the event log itself
    const evDir = path.join(path.dirname(srv.boardFile), 'board-events');
    const evRows = fs.readdirSync(evDir).flatMap((f) => fs.readFileSync(path.join(evDir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    const refused = evRows.filter((e) => e.op === 'refused' && e.status === 503 && /^POST \/api\/seats\/pip\/chat$/.test(e.route));
    assert.equal(refused.length, 2, `both refusals are events: ${JSON.stringify(refused.map((e) => [e.actor, e.route, e.status, e.reason]))}`);
    assert.deepEqual(refused.map((e) => e.actor).sort(), ['ada', 'pip'], 'who, both times');
    assert.deepEqual(refused.map((e) => e.reason), ['GRAPH_UNAVAILABLE', 'GRAPH_UNAVAILABLE'], 'why, both times');
  } finally {
    if (srv) await srv.stop(); if (exec) await killExecutor(exec);
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('R4 CONTROL: the same marker refused by a route without this rule is found, so "found nowhere" means something', { timeout: 120000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try {
    const r = await api(srv.baseUrl, 'POST', '/api/cards', { title: M, createdBy: 'ada', priority: 'p9' });   // an unknown priority: refused 400
    assert.equal(r.status, 400, r.text.slice(0, 160));
    const found = await everywhere(srv, [path.dirname(srv.boardFile), srv.attachmentsDir]);
    assert.ok(found.changes || found.files.length > 0, 'the marker is kept by a route without the rule');
  } finally { await srv.stop(); }
});
