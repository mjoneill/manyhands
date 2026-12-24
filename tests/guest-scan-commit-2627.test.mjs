/**
 * #2627 — A GUEST SEAT'S MENTION SCAN READS BY COMMIT ORDER, NOT BY TIME.
 *
 * Before: every wake read `GET /api/conversations?attachedTo=null&since=<window>` twice (the scan window, and the last
 * hour again for the pair cap), each about 3.5 s of graph time on the live store, and some answered 503.
 * After: an ordinary wake reads `afterCommit=<cursor>&attachedTo=null` (the named-commit read, #1607) and carries the
 * pair cap's last hour in its own state. A first wake, or one whose cursor the board refuses, reads the tip FIRST and
 * then the time window once, so nothing committed between the two is missed.
 *
 *   P1  one short page: the path names the cursor and attachedTo=null, never `since=`; the window is complete and the
 *       next cursor is the page's own
 *   P2  a full page is followed by the next one, from the cursor that page returned; a redaction leaves the window
 *       and is listed
 *   P3  a refused cursor (409, or 400) says resync, so the wake starts again; any other failure is thrown, unchanged
 *   P4  the carried hour: pruned by time, deduped, a redacted post dropped, only the seat's own bodies kept, capped
 *   P5  the pair cap over the carried hour suppresses the same mention as over the full hour it stands for
 *   I1  (real executor + REST + runner) the second, ordinary wake makes no `since=` read of the room at all
 *   I2  a mention posted after the first wake is answered by the next, exactly once; a third wake does nothing
 *   I3  a cursor from another store is refused, the wake starts again from the tip, and the mention is still answered once
 *   I4  CONTROL: with the conversations unit OFF there is no commit cursor, and the wake scans by time as before
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fetchCommitWindow, commitScanPath, mergeRecent, findMentions, RECENT_MAX, CONV_LIST_CAP } from '../core/guest-loop.mjs';
import { makeBoardFixture, startRestServer, PROJECT_DIR } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const MIN = 60_000;
const at = (min) => new Date(Date.parse('2026-12-24T12:00:00.000Z') + min * MIN).toISOString();
const row = (id, min, extra = {}) => ({ id, author: 'ada', body: `post ${id}`, createdAt: at(min), mentions: [], ...extra });
const page = (rows, next) => ({ status: 200, body: { conversations: rows, phase: 'live', nextAfterCommit: next } });

test('#2627 P1 one short page: the path names the cursor and attachedTo=null, never since=; complete, and the next cursor is the page\'s own', async () => {
  const asked = [];
  const w = await fetchCommitWindow(async (p) => { asked.push(p); return page([row('a', 1)], 'gc1.next'); }, 'gc1.start');
  assert.equal(asked.length, 1);
  assert.equal(asked[0], commitScanPath('gc1.start'));
  assert.match(asked[0], /^\/api\/conversations\?afterCommit=gc1\.start&attachedTo=null&limit=\d+$/);
  assert.doesNotMatch(asked[0], /since=/);
  assert.equal(w.status, 'ok');
  assert.equal(w.complete, true);
  assert.equal(w.next, 'gc1.next');
  assert.deepEqual(w.messages.map((m) => m.id), ['a']);
});

test('#2627 P2 a full page is followed from the cursor it returned; a redaction leaves the window and is listed', async () => {
  const full = Array.from({ length: CONV_LIST_CAP }, (_, i) => row(`f${i}`, i / 1000));
  const asked = [];
  const pages = [page(full, 'gc1.p2'), page([{ id: 'f3', redacted: true, body: null }, row('z', 9)], 'gc1.end')];
  const w = await fetchCommitWindow(async (p) => { asked.push(p); return pages.shift(); }, 'gc1.p1');
  assert.deepEqual(asked, [commitScanPath('gc1.p1'), commitScanPath('gc1.p2')], 'the second read starts where the first page ended');
  assert.equal(w.next, 'gc1.end');
  assert.equal(w.messages.length, CONV_LIST_CAP, `${CONV_LIST_CAP} - 1 redacted + 1 new`);
  assert.ok(!w.messages.some((m) => m.id === 'f3'), 'the redacted post is not in the window');
  assert.deepEqual(w.redacted, ['f3']);
});

test('#2627 P3 a refused cursor (409 or 400) says resync; any other failure is thrown, as the time scan did', async () => {
  const r409 = await fetchCommitWindow(async () => ({ status: 409, body: { code: 'POST_CURSOR_EPOCH_CHANGED' } }), 'gc1.x');
  assert.equal(r409.status, 'resync');
  assert.equal(r409.code, 'POST_CURSOR_EPOCH_CHANGED');
  const r400 = await fetchCommitWindow(async () => ({ status: 400, body: { code: 'CURSOR_FILTER_MISMATCH' } }), 'gc1.x');
  assert.equal(r400.status, 'resync');
  await assert.rejects(fetchCommitWindow(async () => ({ status: 503, body: { code: 'GRAPH_DISCOVERY_UNAVAILABLE' } }), 'gc1.x'), /503/);
});

test('#2627 P4 the carried hour: pruned by time, deduped, a redacted post dropped, only the seat\'s own bodies kept, capped', () => {
  const now = at(120);
  const kept = mergeRecent(
    [row('old', 120 - 66), row('a', 100), row('gone', 101)],
    [row('a', 100), row('b', 110, { author: 'gizmo', body: 'reply cap reached' }), row('c', 111, { mentions: ['gizmo'] })],
    { seatKey: 'gizmo', now, redacted: ['gone'] },
  );
  assert.deepEqual(kept.map((m) => m.id), ['a', 'b', 'c'], 'older than an hour and the rewind goes; a repeat is one row; a redaction goes');
  assert.equal(kept.find((m) => m.id === 'b').body, 'reply cap reached', 'the seat\'s own body is kept (the once-an-hour cap line reads it)');
  assert.equal('body' in kept.find((m) => m.id === 'a'), false, 'another seat\'s body is not carried');
  assert.deepEqual(kept.find((m) => m.id === 'c').mentions, ['gizmo']);
  const many = Array.from({ length: RECENT_MAX + 5 }, (_, i) => row(`m${i}`, 100 + i / 1000));
  const capped = mergeRecent([], many, { seatKey: 'gizmo', now });
  assert.equal(capped.length, RECENT_MAX);
  assert.equal(capped.at(-1).id, `m${RECENT_MAX + 4}`, 'the cap keeps the newest');
});

test('#2627 P5 the pair cap over the carried hour suppresses the same mentions as over the full hour', () => {
  const now = at(120);
  const residents = new Set(['ada', 'gizmo']);
  const hour = [
    row('h1', 70, { mentions: ['gizmo'] }), row('h2', 75, { author: 'gizmo', mentions: ['ada'] }),
    row('h3', 80, { mentions: ['gizmo'] }), row('h4', 85, { author: 'gizmo', mentions: ['ada'] }),
    row('noise', 86, { author: 'bea' }),
  ];
  const mention = row('new', 119, { mentions: ['gizmo'] });
  const carried = mergeRecent([], [...hour, mention], { seatKey: 'gizmo', now });
  const full = findMentions([mention], 'gizmo', { residents, perHour: 3, history: [...hour, mention] });
  const viaCarried = findMentions([mention], 'gizmo', { residents, perHour: 3, history: carried });
  assert.deepEqual(full, [], 'CONTROL: over the full hour, four pair posts hold the mention at a cap of 3');
  assert.deepEqual(viaCarried, full, 'and the carried hour holds it too');
  assert.deepEqual(findMentions([mention], 'gizmo', { residents, perHour: 5, history: carried }).map((m) => m.id), ['new'], 'CONTROL: under the cap it wakes');
});

// ---- integration: the real runner against a real board, behind a proxy that records every request path ----
const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const DSID = 't2627-test';
const ROSTER_FILE = path.join(os.tmpdir(), `t2627-roster-${process.pid}.json`);
after(() => fs.rmSync(ROSTER_FILE, { force: true }));
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: {
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));

const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
function fakeOllama(reply = 'Gizmo here.') {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => { calls.push({ url: req.url, body: raw }); res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ model: 'fake', message: { role: 'assistant', content: reply }, done: true, done_reason: 'stop', prompt_eval_count: 40, eval_count: 9 })); });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ calls, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}
/** Forwards to the board and records each request's path: what the runner ASKED, which is what the card is about. */
function recordingProxy(target) {
  const paths = [];
  const t = new URL(target);
  const srv = http.createServer((req, res) => {
    paths.push(`${req.method} ${req.url}`);
    const up = http.request({ hostname: t.hostname, port: t.port, path: req.url, method: req.method, headers: { ...req.headers, host: t.host } }, (u) => { res.writeHead(u.statusCode, u.headers); u.pipe(res); });
    up.on('error', () => { res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ paths, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}
function runOnce(env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(PROJECT_DIR, 'scripts', 'guest-once.mjs'), '--seat', 'gizmo'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = ''; p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}
async function stack({ unit = true } = {}, body) {
  const store = unit ? tmpStore('t2627-store-') : null;
  const exec = unit ? await startExecutor({ store, datasetId: DSID, create: true }) : null;
  const ollama = await fakeOllama();
  const rest = await startRestServer({ board: makeBoardFixture({ conversations: [] }),
    env: { SCRUM_ROSTER_FILE: ROSTER_FILE, ...(unit ? { SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1' } : {}) } });
  const proxy = await recordingProxy(rest.baseUrl);
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 't2627-')), 'gizmo.state.json');
  try {
    const made = await api(rest.baseUrl, 'POST', '/api/agents', { seatKey: 'gizmo', prompt: 'Be brief.', model: { model: 'fake', protocol: 'ollama-native', baseUrl: ollama.baseUrl }, residency: 'guest', contextPolicy: 'artifact-only', by: 'ada' });
    assert.equal(made.status, 201, `the resident is created: ${made.text}`);
    const s = {
      ollama, proxy, stateFile,
      post: (text) => api(rest.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: text }),
      pass: async () => {
        const from = proxy.paths.length;
        const r = await runOnce({ SCRUM_BOARD_URL: proxy.baseUrl, SCRUM_GUEST_STATE_FILE: stateFile });
        assert.equal(r.code, 0, `the runner ends clean: ${r.err}${r.out}`);
        return { ...r, asked: proxy.paths.slice(from) };
      },
      replies: async () => { const r = await api(rest.baseUrl, 'GET', '/api/conversations?attachedTo=null&limit=500'); return (Array.isArray(r.body) ? r.body : r.body.conversations).filter((m) => m.author === 'gizmo'); },
      state: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')),
      writeState: (st) => fs.writeFileSync(stateFile, JSON.stringify(st)),
    };
    return await body(s);
  } finally {
    await proxy.stop(); await rest.stop(); await ollama.stop(); if (exec) await killExecutor(exec);
    fs.rmSync(path.dirname(stateFile), { recursive: true, force: true });   // the seat's state and its lock
    if (store) fs.rmSync(store, { recursive: true, force: true });
  }
}
const roomSinceReads = (asked) => asked.filter((p) => /^GET \/api\/conversations\?/.test(p) && /[?&]since=/.test(p));
const commitReads = (asked) => asked.filter((p) => /^GET \/api\/conversations\?afterCommit=gc1\./.test(p));

test('#2627 I1 the second, ordinary wake makes no since= read of the room: it reads after its commit cursor', { skip: SKIP }, async () => {
  await stack({}, async (s) => {
    const first = await s.pass();
    assert.ok(first.asked.some((p) => /afterCommit=tip&attachedTo=null/.test(p)), `the first wake reads the tip: ${first.asked.join('\n')}`);
    assert.match(String(s.state().scanCursor), /^gc1\./, 'and keeps a commit cursor');
    const second = await s.pass();
    assert.deepEqual(roomSinceReads(second.asked), [], `no since= room read on an ordinary wake:\n${second.asked.join('\n')}`);
    assert.equal(commitReads(second.asked).length, 1, `one read after the cursor: ${second.asked.join('\n')}`);
    assert.equal(s.ollama.calls.length, 0, 'nothing to answer, no model call');
  });
});

test('#2627 I2 a mention posted after the first wake is answered by the next exactly once; a third wake does nothing', { skip: SKIP }, async () => {
  await stack({}, async (s) => {
    await s.pass();
    const m = await s.post('@gizmo are you there? i2-marker');
    assert.equal(m.status, 201, m.text);
    const second = await s.pass();
    assert.deepEqual(roomSinceReads(second.asked), [], 'found by commit order, not by time');
    assert.equal(s.ollama.calls.length, 1, 'one model call');
    assert.ok(s.ollama.calls[0].body.includes('i2-marker'), 'carrying the mention');
    assert.equal((await s.replies()).length, 1, 'one reply');
    await s.pass();
    assert.equal(s.ollama.calls.length, 1, 'a third wake makes no call');
    assert.equal((await s.replies()).length, 1, 'and posts nothing');
  });
});

test('#2627 I3 a cursor from another store is refused; the wake starts again from the tip and the mention is still answered once', { skip: SKIP }, async () => {
  await stack({}, async (s) => {
    await s.pass();
    const st = s.state();
    const parts = String(st.scanCursor).split('.');
    parts[1] = '00000000-0000-4000-8000-000000000000';   // another incarnation
    s.writeState({ ...st, scanCursor: parts.join('.') });
    const m = await s.post('@gizmo still there? i3-marker');
    assert.equal(m.status, 201, m.text);
    const r = await s.pass();
    assert.match(r.err + r.out, /#2627/, 'the refusal is said');
    assert.ok(r.asked.some((p) => /afterCommit=tip/.test(p)), 'it reads the tip again');
    assert.equal(s.ollama.calls.length, 1, 'the mention is answered');
    assert.notEqual(s.state().scanCursor, parts.join('.'), 'and the refused cursor is replaced');
    await s.pass();
    assert.equal(s.ollama.calls.length, 1, 'exactly once');
  });
});

test('#2627 I4 CONTROL: with the conversations unit OFF there is no commit cursor, and the wake scans by time as before', { skip: SKIP }, async () => {
  await stack({ unit: false }, async (s) => {
    await s.pass();
    assert.equal(s.state().scanCursor ?? null, null, 'no cursor is kept');
    const m = await s.post('@gizmo hello. i4-marker');
    assert.equal(m.status, 201, m.text);
    const second = await s.pass();
    assert.ok(roomSinceReads(second.asked).length >= 1, 'it scanned by time');
    assert.equal(s.ollama.calls.length, 1, 'and still answered');
  });
});
