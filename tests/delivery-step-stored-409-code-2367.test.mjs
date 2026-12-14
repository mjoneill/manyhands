/**
 * #2367 — A DELIVERY STEP'S STORED-OUTCOME 409 CARRIES A CODE.
 *
 * Measured 2026-12-13 on delivery c51b0859: a `declined` close lost a version race (its write reached the executor 0.23 s
 * after a turn-started commit that landed 76 s late), so the executor stored PRECONDITION_FAILED as that requestId's
 * outcome. The client heard a 503 ("resend with the SAME requestId"), resent, and got a 409 "already refused … send a NEW
 * requestId" with NO code. The same race caught live answers `code: DELIVERY_CHANGED`. So a client could tell a lost race
 * (the same step, under a new requestId, would succeed) from a real refusal only by parsing prose.
 *
 * The rows, each through REST against a real executor behind a proxy that HOLDS /update requests and releases them in a
 * chosen order (so the race is deterministic, not a timing hope):
 *   Z0  CONTROL: with nothing held, claim then turn-started then declined, one requestId each, answer 201, 201, 201.
 *   Z1  THE c51b0859 SEQUENCE: claim applies; turn-started (T) and declined (D) are both written against the claimed row,
 *       T is released first, D second and D's response is dropped (503). Resending D with the SAME requestId answers 409
 *       `code: DELIVERY_CHANGED`, names the current state (turn-started), and a NEW requestId for the same declined
 *       step then answers 201. The 409's advice is true.
 *   Z2  A STORED LOSS WHOSE STEP IS NO LONGER LEGAL: two claims (A, B) are written against the offered row, A released
 *       first. Resending B with the SAME requestId answers 409 `code: STEP_NOT_ALLOWED` naming claimed, never
 *       DELIVERY_CHANGED (a new requestId would not succeed, so the board must not say it would).
 *   Z3  APPLIED IS UNCHANGED: the same requestId of an applied step, resent, answers 200 (the Y4 contract), no code.
 *
 * Would fail without the change: Z1 and Z2 read `code` off a 409 that has none today (server.js stored-outcome branch).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const EPOCH_DOC = '11111111-2222-4333-8444-555555555555';
const ROSTER_FILE = path.join(os.tmpdir(), `z2367-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
after(() => fs.rmSync(ROSTER_FILE, { force: true }));   // the runner fails a run on a NEW tmp leak
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(60000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const post = (id, seq) => ({ id, body: `delivered post ${id}`, author: 'ada', attachedTo: null, attachments: [], mentions: ['gizmo'], postSeq: seq, createdAt: new Date(Date.now() - 300000).toISOString() });
let rq = 0; const RID = (tag) => `z2367-${tag}-${process.pid}-${++rq}`.slice(0, 64);
const step = (base, id, state, requestId) => api(base, 'POST', `/api/deliveries/${encodeURIComponent(id)}/events`, { by: 'gizmo', state, requestId });
const create = (base, conv) => api(base, 'POST', '/api/deliveries', { to: 'gizmo', conversation: conv, source: 'fanout', by: 'board' });

/** A proxy that can HOLD /update requests: each held one waits until the test releases it, in the order the test picks. */
async function startHoldProxy(execUrl) {
  const p = { hold: false, held: [], dropNextReleased: false };
  p.server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const isUpdate = req.method === 'POST' && req.url === '/update';
    if (isUpdate && p.hold) await new Promise((release) => p.held.push({ release, op: String(req.headers['x-op-id'] || '') }));
    const fwd = { ...req.headers }; delete fwd.host; delete fwd['content-length']; delete fwd.connection;
    try {
      const f = await fetch(`${execUrl}${req.url}`, { method: req.method, headers: fwd, ...(req.method === 'POST' ? { body: Buffer.concat(chunks) } : {}) });
      const t = await f.text();
      if (isUpdate && p.dropNextReleased) { p.dropNextReleased = false; try { req.socket.destroy(); } catch { /* gone */ } return; }
      res.statusCode = f.status; res.end(t);
    } catch { try { req.socket.destroy(); } catch { /* gone */ } }
  });
  await new Promise((r) => p.server.listen(0, '127.0.0.1', r)); p.url = `http://127.0.0.1:${p.server.address().port}`;
  p.waitHeld = async (n) => { for (let i = 0; i < 400 && p.held.length < n; i++) await sleep(25); assert.equal(p.held.length, n, `CONTROL: ${n} update(s) reached the proxy and are held`); };
  p.releaseByOp = async (needle) => { const i = p.held.findIndex((h) => h.op.includes(needle)); assert.ok(i >= 0, `CONTROL: a held update for ${needle} (held: ${p.held.map((h) => h.op).join(', ')})`); p.held.splice(i, 1)[0].release(); };
  p.down = () => new Promise((r) => { for (const h of p.held.splice(0)) h.release(); p.server.closeAllConnections?.(); p.server.close(() => r()); });
  return p;
}

async function unitOn(body) {
  const dsid = 'z2367-test';
  const store = tmpStore('z2367-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const proxy = await startHoldProxy(exec.baseUrl);
  const rest = await startRestServer({ board: makeBoardFixture({ conversations: [post('p1', 1)], postSeqEpoch: EPOCH_DOC, nextPostSeq: 2 }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: proxy.url, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' } });
  try {
    const d = await create(rest.baseUrl, 'p1');
    assert.equal(d.status, 201, `CONTROL setup: the create answers 201 (${d.status} ${d.text.slice(0, 160)})`);
    return await body({ base: rest.baseUrl, id: d.body?.id, proxy });
  } finally { await rest.stop(); try { await proxy.down(); } catch { /* down */ } await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
}

test('Z0 CONTROL: nothing held, claim -> turn-started -> declined each answer 201', { skip: SKIP, timeout: 240000 }, async () => {
  await unitOn(async ({ base, id }) => {
    for (const s of ['claimed', 'turn-started', 'declined']) {
      const r = await step(base, id, s, RID(s));
      assert.equal(r.status, 201, `${s} applies (${r.status} ${r.text.slice(0, 160)})`);
    }
  });
});

test('Z1 THE c51b0859 SEQUENCE: a stored lost race resent with the SAME requestId answers 409 DELIVERY_CHANGED naming turn-started, and a NEW requestId then applies', { skip: SKIP, timeout: 240000 }, async () => {
  await unitOn(async ({ base, id, proxy }) => {
    const c = await step(base, id, 'claimed', RID('c'));
    assert.equal(c.status, 201, `CONTROL: the claim applies (${c.status} ${c.text.slice(0, 160)})`);
    proxy.hold = true;
    const T = RID('t'); const D = RID('d');
    const tP = step(base, id, 'turn-started', T); await proxy.waitHeld(1);
    const dP = step(base, id, 'declined', D); await proxy.waitHeld(2);
    proxy.hold = false;
    await proxy.releaseByOp(T);
    const t = await tP;
    assert.equal(t.status, 201, `CONTROL: turn-started, released first, applies (${t.status} ${t.text.slice(0, 160)})`);
    proxy.dropNextReleased = true;
    await proxy.releaseByOp(D);
    const d = await dP;
    assert.equal(d.status, 503, `CONTROL: the declined write's response is lost, so the client hears UNKNOWN (${d.status} ${d.text.slice(0, 160)})`);
    const again = await step(base, id, 'declined', D);
    assert.equal(again.status, 409, `the same requestId reads back its stored refusal (${again.status} ${again.text.slice(0, 200)})`);
    assert.equal(again.body?.code, 'DELIVERY_CHANGED', `a lost race whose step is still allowed carries the live race's code, so a client need not parse prose (${again.text.slice(0, 240)})`);
    assert.equal(again.body?.state, 'turn-started', 'and names the state the row is in now');
    assert.equal(again.body?.requestId, D, 'and echoes the requestId it answered');
    const fresh = await step(base, id, 'declined', RID('d2'));
    assert.equal(fresh.status, 201, `the advice is true: the same step under a NEW requestId applies (${fresh.status} ${fresh.text.slice(0, 160)})`);
  });
});

test('Z2 A STORED LOSS WHOSE STEP IS NO LONGER LEGAL answers 409 STEP_NOT_ALLOWED naming claimed, never DELIVERY_CHANGED', { skip: SKIP, timeout: 240000 }, async () => {
  await unitOn(async ({ base, id, proxy }) => {
    proxy.hold = true;
    const A = RID('a'); const B = RID('b');
    const aP = step(base, id, 'claimed', A); await proxy.waitHeld(1);
    const bP = step(base, id, 'claimed', B); await proxy.waitHeld(2);
    proxy.hold = false;
    await proxy.releaseByOp(A);
    const a = await aP;
    assert.equal(a.status, 201, `CONTROL: claim A, released first, applies (${a.status} ${a.text.slice(0, 160)})`);
    await proxy.releaseByOp(B);
    const b = await bP;
    assert.equal(b.status, 409, `CONTROL: claim B loses live (${b.status} ${b.text.slice(0, 160)})`);
    const again = await step(base, id, 'claimed', B);
    assert.equal(again.status, 409, `the same requestId reads back its stored refusal (${again.status} ${again.text.slice(0, 200)})`);
    assert.equal(again.body?.code, 'STEP_NOT_ALLOWED', `a lost race whose step is no longer allowed says so, so the client stops (${again.text.slice(0, 240)})`);
    assert.equal(again.body?.state, 'claimed', 'and names the state the row is in now');
  });
});

test('Z3 APPLIED IS UNCHANGED: the same requestId of an applied step answers 200', { skip: SKIP, timeout: 240000 }, async () => {
  await unitOn(async ({ base, id }) => {
    const C = RID('c');
    const c = await step(base, id, 'claimed', C);
    assert.equal(c.status, 201, `CONTROL: the claim applies (${c.status} ${c.text.slice(0, 160)})`);
    const again = await step(base, id, 'claimed', C);
    assert.equal(again.status, 200, `a resend of an applied step is its success, not a conflict (${again.status} ${again.text.slice(0, 160)})`);
  });
});
