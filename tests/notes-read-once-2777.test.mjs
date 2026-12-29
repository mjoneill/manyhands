/**
 * #2777 — recording a run, or loading one seat's notes, must not read every note ever saved.
 *
 * REAL executor, REAL REST; a forwarding proxy between them records what each question asked and the answer it got. The store
 * holds NOTES notes of ~4 KB, most of them another seat's, so a read of everything is about 200 KB and easy to see.
 *
 *   R1  POST /api/runs with one memory in `used`: no note's text comes back, and the answers stay small
 *   R2  the same ids are accepted and refused as before, for runs, run-generated and obligations; a reference that is not a
 *       legal IRI is refused in words, never sent to the graph
 *   R3  the id question goes unanswered, and only that one: the run is refused and nothing is recorded
 *   W1  a wake asks for its own seat's texts only, and the second wake asks for none
 *   W2  the assembly is exactly what assembleMemories makes of every note read in full (whole answer, not totals): under a
 *       budget that leaves notes out, with a tag, and for a seat with no notes
 *   W3  an edit shows in the next wake, and only the edited note's text is asked for; a retitle asks for none
 *   W4  a version past 9 wins over 9 (versions are stored as text, where "9" sorts after "10")
 *   L1  the list: owner, tag and limit answer as before; each note carries its newest text
 *   A1  an owner key that can name nobody (a space, a bracket) is an empty answer, not an error
 *
 * Without a python with pyoxigraph every test is SKIPPED, and a skip is NOT a pass. Synthetic content only.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { assembleMemories } from '../core/memory-assemble.mjs';
import { mintToken, hashToken } from '../core/credentials.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const NOTES = 48;                       // 40 of ada's, 8 of bob's
const MARK = (i) => `text-of-note-${String(i).padStart(3, '0')}`;
const BODY = (i) => `${MARK(i)} ${'x'.repeat(4000)}`;
const TOKEN = mintToken();
const dir = SKIP ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'notes-2777-'));

const answers = [];                     // every /query since the last clear: {sparql, text}
let refuse = null;                      // (sparql) => true: the graph does not answer this question
let store, exec, proxy, rest;
const ids = [];

const call = async (method, route, body) => {
  const r = await fetch(`${rest.baseUrl}${route}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, body: json, text };
};
/** Run `fn` and return its result with the questions the graph was asked meanwhile. */
const watching = async (fn) => { answers.length = 0; const result = await fn(); return { result, asked: answers.slice() }; };
const textsIn = (asked) => { const all = asked.map((a) => a.text).join('\n'); return [...new Set(all.match(/text-of-note-\d{3}/g) || [])].sort(); };
const iri = (id) => `https://scrumboard.local/memory/${id}`;

before(async () => {
  if (SKIP) return;
  store = tmpStore('notes-2777-store-');
  exec = await startExecutor({ store, datasetId: 'notes-2777', create: true });
  proxy = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const buf = Buffer.concat(chunks);
    if (refuse?.(buf.toString())) { res.statusCode = 503; return res.end('{"error":"down"}'); }
    const headers = { ...req.headers }; for (const h of ['host', 'content-length', 'connection']) delete headers[h];
    try {
      const f = await fetch(`${exec.baseUrl}${req.url}`, { method: req.method, headers, ...(req.method === 'POST' ? { body: buf } : {}) });
      const text = await f.text();
      if (req.url.startsWith('/query')) answers.push({ sparql: buf.toString(), text });
      res.statusCode = f.status; res.end(text);
    } catch { res.destroy(); }
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const at = (h) => new Date(Date.now() + h * 3600_000).toISOString();
  const tokens = path.join(dir, 'seat-tokens.json');
  fs.writeFileSync(tokens, JSON.stringify({ seats: { ada: { credentials: [{ tokenHash: hashToken(TOKEN), scope: 'admin', issuedAt: at(-1), expiresAt: at(24), issuedBy: 'test', revokedAt: null, note: null }] } } }));
  const roster = path.join(dir, 'roster.json');
  fs.writeFileSync(roster, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, bob: { name: 'Bob', glyph: 'b', color: '#8899aa', aliases: ['robert'] }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
  rest = await startRestServer({ board: makeBoardFixture({ conversations: [] }), env: {
    SCRUM_ROSTER_FILE: roster, SCRUM_SEAT_TOKENS: tokens, SCRUM_AUTH: 'required',
    SCRUM_GRAPH_DATASET_ID: 'notes-2777', SCRUM_GRAPH_EXECUTOR_URL: `http://127.0.0.1:${proxy.address().port}`, SCRUM_GRAPH_UNIT_LOGBORN: '1' } });
  for (let i = 0; i < NOTES; i++) {
    const owner = i < 40 ? 'ada' : i % 2 ? 'robert' : 'bob';          // bob's, some under the key the seat was renamed from
    const m = await call('POST', '/api/memories', { owner, title: `note ${i}`, body: BODY(i), tags: i % 3 ? ['wake', 'all'] : ['all'], ...(i % 5 ? {} : { priority: 'p1' }) });
    assert.equal(m.status, 201, m.text);
    ids.push(m.body.id);
  }
});
after(async () => {
  await rest?.stop();
  proxy?.closeAllConnections?.(); if (proxy) await new Promise((r) => proxy.close(r));
  await killExecutor(exec);
  for (const d of [store, dir]) if (d) fs.rmSync(d, { recursive: true, force: true });
});

test('#2777 R1 recording a run that used one note reads that id, not the notes', { skip: SKIP }, async () => {
  const { result, asked } = await watching(() => call('POST', '/api/runs', { by: 'ada', op: 'research', used: [iri(ids[0])] }));
  assert.equal(result.status, 201, result.text);
  assert.deepEqual(textsIn(asked), [], 'no note text came back');
  const bytes = asked.reduce((n, a) => n + a.text.length, 0);
  assert.ok(asked.length > 0 && bytes < 20_000, `${asked.length} questions, ${bytes} characters back`);
});

test('#2777 R2 the same references are accepted and refused as before', { skip: SKIP }, async () => {
  const run = await call('POST', '/api/runs', { by: 'ada', op: 'research', used: [iri(ids[1]), 'https://example.com/a paper', iri('00000000-0000-0000-0000-000000000000')] });
  assert.equal(run.status, 201, run.text);
  const runId = run.body['@id'] ?? run.body.id;
  const good = await call('POST', '/api/runs/generated', { by: 'ada', run: runId, nodes: [iri(ids[2])] });
  assert.ok(good.status === 200 || good.status === 201, good.text);
  for (const bad of [iri('00000000-0000-0000-0000-000000000000'), `${iri(ids[2])}/v1`, `${iri(ids[2])}> } #`, `${iri(ids[2])} `, ids[2]]) {
    const r = await call('POST', '/api/runs/generated', { by: 'ada', run: runId, nodes: [iri(ids[2]), bad] });
    assert.equal(r.status, 400, `${bad}: ${r.text}`);
    assert.match(r.body.error, /do not resolve/);
  }
  const ob = (about) => call('POST', '/api/obligations', { by: 'ada', owedBy: 'ada', kind: 'promise', about, note: 'x' });
  assert.equal((await ob(iri(ids[3]))).status, 201);
  assert.equal((await ob(iri('nothing-here'))).status, 400);
});

test('#2777 R3 when the id question goes unanswered the run is refused and not recorded', { skip: SKIP }, async () => {
  const run = () => call('POST', '/api/runs', { by: 'ada', op: 'research', used: [iri(ids[0])] });
  const recorded = () => JSON.stringify(rest.readBoardFile()).split('"prov:startedAtTime"').length;
  const start = recorded();
  assert.equal((await run()).status, 201);
  assert.equal(recorded(), start + 1, 'control: a recorded run is counted');
  let refused = 0;
  refuse = (sparql) => /Memory>/.test(sparql) && ++refused > 0;      // only questions about notes: everything else still answers
  try {
    const r = await run();
    assert.ok(r.status >= 500, `${r.status} ${r.text}`);
  } finally { refuse = null; }
  assert.ok(refused > 0, 'control: the question was asked');
  assert.equal(recorded(), start + 1);
});

/** Every note read in full, one by one, in the shape the assembly takes: the comparand that shares none of the new reads. */
async function everyNote() {
  const out = [];
  for (const id of ids) { const r = await call('GET', `/api/memories/${id}`); assert.equal(r.status, 200, r.text); out.push(r.body); }
  return out;
}
const wake = (owner, budget, tag) => call('GET', `/api/memories/assemble?owner=${owner}&budget=${budget}${tag ? `&tag=${tag}` : ''}`);

test('#2777 W1 a wake asks for its own seat\'s texts, once', { skip: SKIP }, async () => {
  const first = await watching(() => wake('bob', 60_000));
  assert.equal(first.result.status, 200, first.result.text);
  assert.deepEqual(textsIn(first.asked), Array.from({ length: 8 }, (_, i) => MARK(40 + i)), 'bob\'s eight, none of ada\'s forty');
  const second = await watching(() => wake('bob', 60_000));
  assert.deepEqual(textsIn(second.asked), [], 'nothing is read twice');
  assert.deepEqual(second.result.body, first.result.body);
});

test('#2777 W2 the assembly is the one made from every note read in full', { skip: SKIP }, async () => {
  const all = await everyNote();
  let leftOut = 0;
  for (const [owner, budgetBytes, tag] of [['ada', 60_000, null], ['ada', 60_000, 'wake'], ['ada', 1_000_000, null], ['bob', 9_000, null], ['bob', 9_000, 'wake'], ['zed', 4096, null], ['ada', 4096, 'no-such-tag']]) {
    const r = await wake(owner, budgetBytes, tag);
    assert.deepEqual(r.body, assembleMemories(all, { owner, budgetBytes, tag }), `${owner} ${budgetBytes} ${tag}`);
    leftOut += r.body.omitted.length;
  }
  assert.ok(leftOut > 0, 'at least one budget left notes out');
  assert.deepEqual((await wake('robert', 9_000)).body, (await wake('bob', 9_000)).body, 'the earlier key asks for the same seat');
});

test('#2777 W3 an edit shows in the next wake and costs one text', { skip: SKIP }, async () => {
  await wake('bob', 60_000);
  const e = await call('PATCH', `/api/memories/${ids[41]}`, { body: 'text-of-note-900 edited' });
  assert.equal(e.status, 200, e.text);
  const after_ = await watching(() => wake('bob', 60_000));
  assert.match(after_.result.body.text, /text-of-note-900 edited/);
  assert.doesNotMatch(after_.result.body.text, new RegExp(MARK(41)));
  assert.deepEqual(textsIn(after_.asked), ['text-of-note-900']);
  assert.equal((await call('PATCH', `/api/memories/${ids[42]}`, { title: 'renamed note' })).status, 200);
  const renamed = await watching(() => wake('bob', 60_000));
  assert.match(renamed.result.body.text, /## renamed note/);
  assert.deepEqual(textsIn(renamed.asked), []);
});

test('#2777 W4 the eleventh version wins over the ninth', { skip: SKIP }, async () => {
  for (let v = 2; v <= 11; v++) assert.equal((await call('PATCH', `/api/memories/${ids[44]}`, { body: `round ${v} of the same note` })).status, 200);
  const r = await wake('bob', 60_000);
  assert.match(r.body.text, /round 11 of the same note/);
  assert.doesNotMatch(r.body.text, /round 9 of/);
  assert.equal((await call('GET', '/api/memories?owner=bob')).body.memories.find((m) => m.id === ids[44]).version, 11);
});

test('#2777 L1 the list answers as before', { skip: SKIP }, async () => {
  const all = await everyNote();
  const byId = (l) => [...l].sort((a, b) => a.id.localeCompare(b.id));
  const pick = (m) => ({ id: m.id, title: m.title, owner: m.owner, ownerAsWritten: m.ownerAsWritten, tags: m.tags, priority: m.priority, body: m.body, version: m.version, updatedAt: m.updatedAt });
  for (const [q, keep] of [['', () => true], ['?owner=ada', (m) => m.owner === 'ada'], ['?owner=bob', (m) => m.owner === 'bob'], ['?tag=wake', (m) => m.tags.includes('wake')], ['?owner=bob&tag=wake', (m) => m.owner === 'bob' && m.tags.includes('wake')]]) {
    const r = await call('GET', `/api/memories${q}`);
    assert.equal(r.status, 200, r.text);
    const want = byId(all.filter(keep));
    assert.ok(want.length > 0, `${q}: the comparison is not of two empty lists`);
    assert.deepEqual(byId(r.body.memories).map(pick), want.map(pick), q);
    assert.equal(r.body.total, want.length, q);
  }
  const limited = await call('GET', '/api/memories?owner=ada&limit=3');
  assert.equal(limited.body.memories.length, 3); assert.equal(limited.body.total, 40);
});

test('#2777 A1 an owner key that can name nobody is an empty answer, not an error', { skip: SKIP }, async () => {
  for (const key of ['a%20b', 'a%3E%20%3Fx']) {
    const r = await wake(key, 4096);
    assert.deepEqual([r.status, r.body.included], [200, []], r.text);
  }
});
