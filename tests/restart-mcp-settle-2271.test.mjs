/**
 * #2271 — a deploy that ends at exit 4 (MCP left on the old tree) leaves its gate claim `unknown`, which is true then.
 * `restart-mcp.sh --settle <run> --as <seat>` settles it after the restart, but only once it has CHECKED: the board serves
 * the claimed sha (/api/version), and both REST and MCP run from the serve tree. Any check that fails leaves the run
 * `unknown` and says which. It never settles a run it did not check.
 *
 *   R1  every check passes → the run goes unknown → succeeded, with a note naming each check
 *   R2  CONTROL: MCP still runs from .previous → left unknown, the refusal names MCP and where it runs
 *   R3  the board serves another sha → left unknown, naming both shas
 *   R4  a run that is not unknown (still claimed: the deploy has not ended) is never touched
 *   S1  the real restart-mcp.sh: --settle with every check passing settles the run, and deploy.sh's exit-4 hint names it
 *   S2  the real restart-mcp.sh: MCP on .previous → the run stays unknown and the output says why; the restart itself
 *       still reports as before (exit 0)
 *   S3  --settle without --as is refused before anything is restarted
 */
import './helpers/isolate-maintenance.mjs';   // #2176: restart-mcp.sh writes a maintenance declaration; never the live one
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { settleCheckedRun, deployDigest } from '../scripts/deploy-yes-gate.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'restart-mcp.sh');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rmcp-2271-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const SHA = 'ef4e050bf2658eae00605f11761909751681f87e';
const OTHER = '0123456789abcdef0123456789abcdef01234567';
const ROSTER_FILE = path.join(TMP, 'roster.json');
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human' }, gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' } } }));
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
/** A board whose /api/version serves `served`, a serve tree, and a deploy run left `unknown` for SHA (or only claimed). */
async function place({ served = SHA, state = 'unknown' } = {}) {
  const dir = fs.mkdtempSync(path.join(TMP, 'p-'));
  const serve = path.join(dir, 'serve'); const previous = path.join(dir, 'serve.previous');
  fs.mkdirSync(serve); fs.mkdirSync(previous);
  fs.writeFileSync(path.join(serve, 'DEPLOYED-SHA'), `${served}\n`);
  const s = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_STATIC_DIR: serve } });
  const made = await api(s.baseUrl, 'POST', '/api/runs', { op: 'deploy', by: 'gizmo', claimKey: `7:${deployDigest(SHA)}` });
  assert.equal(made.status, 201, made.text);
  if (state === 'unknown') assert.equal((await api(s.baseUrl, 'PATCH', `/api/runs/${encodeURIComponent(made.body.id)}`, { by: 'gizmo', state: 'unknown' })).status, 200);
  const runOf = async () => (await api(s.baseUrl, 'GET', '/api/runs')).body.find((r) => r.id === made.body.id);
  return { s, base: s.baseUrl, serve, previous, runId: made.body.id, runOf };
}
const refused = async (p) => { try { await p; } catch (e) { return e; } assert.fail('expected a refusal'); };

test('#2271 R1 every check passes: unknown → succeeded, the note naming each check', async () => {
  const P = await place();
  try {
    const r = await settleCheckedRun({ api: P.base, runId: P.runId, by: 'gizmo', serve: P.serve, cwds: { rest: P.serve, mcp: P.serve } });
    assert.equal(r.state, 'succeeded');
    const run = await P.runOf();
    assert.equal(run.state, 'succeeded');
    assert.match(run.note, new RegExp(`/api/version.*${SHA}`)); assert.match(run.note, /REST/); assert.match(run.note, /MCP/);
  } finally { await P.s.stop(); }
});

test('#2271 R2 CONTROL: MCP still on .previous leaves the run unknown, naming MCP and where it runs', async () => {
  const P = await place();
  try {
    const e = await refused(settleCheckedRun({ api: P.base, runId: P.runId, by: 'gizmo', serve: P.serve, cwds: { rest: P.serve, mcp: P.previous } }));
    assert.equal(e.code, 'LEFT_UNKNOWN', e.message);
    assert.match(e.message, /MCP/); assert.ok(e.message.includes(P.previous), 'names where MCP runs');
    assert.equal((await P.runOf()).state, 'unknown');
    const blank = await refused(settleCheckedRun({ api: P.base, runId: P.runId, by: 'gizmo', serve: P.serve, cwds: { rest: P.serve, mcp: '' } }));
    assert.match(blank.message, /MCP.*could not be read/);
  } finally { await P.s.stop(); }
});

test('#2271 R3 the board serving another sha leaves the run unknown, naming both', async () => {
  const P = await place({ served: OTHER });
  try {
    const e = await refused(settleCheckedRun({ api: P.base, runId: P.runId, by: 'gizmo', serve: P.serve, cwds: { rest: P.serve, mcp: P.serve } }));
    assert.equal(e.code, 'LEFT_UNKNOWN'); assert.ok(e.message.includes(SHA) && e.message.includes(OTHER), e.message);
    assert.equal((await P.runOf()).state, 'unknown');
  } finally { await P.s.stop(); }
});

test('#2271 R4 a run still claimed (the deploy has not ended) is never touched', async () => {
  const P = await place({ state: 'claimed' });
  try {
    const e = await refused(settleCheckedRun({ api: P.base, runId: P.runId, by: 'gizmo', serve: P.serve, cwds: { rest: P.serve, mcp: P.serve } }));
    assert.equal(e.code, 'LEFT_UNKNOWN'); assert.match(e.message, /claimed/);
    assert.equal((await P.runOf()).state, 'claimed');
  } finally { await P.s.stop(); }
});

/** A fake MCP status endpoint and commons, as #2159's tests use. Every seat comes back at once. */
async function fakeMcp() {
  const seat = { streams: 1, sessions: 1, lastBeatAt: null, lastBeatOk: null, lastClientRequestAt: new Date(Date.now() + 60_000).toISOString() };
  const srv = http.createServer((req, res) => {
    if (req.url === '/channel/status') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ seats: { ada: seat } })); return; }
    if (req.method === 'POST' && req.url === '/api/conversations') { req.resume(); req.on('end', () => { res.statusCode = 201; res.end('{}'); }); return; }
    res.statusCode = 404; res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => srv.close(r)) };
}
function restart(P, f, args, cwdCmd) {
  return new Promise((resolve) => {
    const env = { ...process.env }; delete env.DEPLOY_LOCK; delete env.DEPLOY_SHA_STAMP;
    const p = spawn('sh', [SCRIPT, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...env,
      DEPLOY_LOCK: path.join(path.dirname(P.serve), 'operation-lock.json'),
      RESTART_MCP_STATUS_URL: `${f.base}/channel/status`, SEAT_DEFER_POST_URL: `${f.base}/api/conversations`,
      RESTART_MCP_KICK: 'true', RESTART_MCP_SETTLE: '0.2', RESTART_MCP_RECHECK: '2', RESTART_MCP_INTERVAL: '0.2', RESTART_MCP_HOLDER: 'tester-restart-mcp',
      RESTART_MCP_BOARD_API: P.base, RESTART_MCP_SERVE: P.serve, RESTART_MCP_CWD_CMD: cwdCmd } });
    let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ code, out }));
  });
}

test('#2271 S1 the real restart-mcp.sh settles a checked run', { timeout: 60000 }, async () => {
  const P = await place(); const f = await fakeMcp();
  try {
    const r = await restart(P, f, ['MCP off .previous', '--settle', P.runId, '--as', 'gizmo'], `printf %s ${JSON.stringify(P.serve)}`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /✋ .*succeeded/);
    assert.equal((await P.runOf()).state, 'succeeded');
  } finally { await f.close(); await P.s.stop(); }
});

test('#2271 S2 the real restart-mcp.sh leaves the run unknown when MCP is still on .previous, and says why', { timeout: 60000 }, async () => {
  const P = await place(); const f = await fakeMcp();
  try {
    const r = await restart(P, f, ['--settle', P.runId, '--as', 'gizmo', 'MCP off .previous'],
      `case "$1" in mcp) printf %s ${JSON.stringify(P.previous)} ;; *) printf %s ${JSON.stringify(P.serve)} ;; esac`);
    assert.equal(r.code, 0, 'the restart reports as before');
    assert.match(r.out, /left unknown/); assert.ok(r.out.includes(P.previous), r.out);
    assert.equal((await P.runOf()).state, 'unknown');
  } finally { await f.close(); await P.s.stop(); }
});

test('#2271 S3 --settle without --as is refused before anything restarts', { timeout: 30000 }, async () => {
  const P = await place(); const f = await fakeMcp();
  try {
    const r = await restart(P, f, ['--settle', P.runId], 'true');
    assert.notEqual(r.code, 0); assert.match(r.out, /--as/); assert.doesNotMatch(r.out, /MCP restarted/);
    assert.equal((await P.runOf()).state, 'unknown');
  } finally { await f.close(); await P.s.stop(); }
});

test('#2271 S4 deploy.sh\'s exit-4 hint names the run to settle and the seat', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy.sh'), 'utf8');
  const fn = src.slice(src.indexOf('restart_mcp_hint() {'), src.indexOf('\n}\n', src.indexOf('restart_mcp_hint() {')) + 3);
  const out = (env) => new Promise((resolve) => {
    const p = spawn('sh', ['-c', `say() { :; }; shq() { printf "'%s'" "$1"; }; ${fn}\nrestart_mcp_hint`], { env: { PATH: process.env.PATH, ...env } });
    let o = ''; p.stdout.on('data', (d) => { o += d; }); p.on('close', () => resolve(o));
  });
  return (async () => {
    const withRun = await out({ DEPLOY_SHA_STAMP: '/x/sha-integrity.json', YES_RUN: 'https://scrumboard.local/activity/run-abc', YES_AS: 'gizmo' });
    assert.match(withRun, /restart-mcp\.sh .*--settle 'https:\/\/scrumboard\.local\/activity\/run-abc' --as 'gizmo'/);
    const without = await out({ DEPLOY_SHA_STAMP: '/x/sha-integrity.json' });
    assert.doesNotMatch(without, /--settle/);
  })();
});
