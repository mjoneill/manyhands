/**
 * #2286 — deploy.sh's exit-4 hint runs restart-mcp.sh with --settle, and the settle checks that REST and MCP run from
 * the serve tree. restart-mcp.sh took the serve tree from where the script lives, so pasted where the deploy ran (the
 * deploy clone) it compared the live cwds against the clone and could never settle the run. Six live cases, 12-07..12-18.
 *
 *   H1  the hint deploy.sh prints, run as printed from a tree that is NOT the serve tree, settles a run whose REST and
 *       MCP both run from the serve tree
 *   H2  CONTROL: the same printed hint with MCP still on .previous leaves the run unknown
 *   D1  restart-mcp.sh reads DEPLOY_SERVE when RESTART_MCP_SERVE is unset (setting DEPLOY_SERVE was tried on 12-16
 *       and did nothing, because the script never read it)
 *   D2  RESTART_MCP_SERVE still wins over DEPLOY_SERVE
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
import { deployDigest } from '../scripts/deploy-yes-gate.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'restart-mcp.sh');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rmcp-2286-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const SHA = 'ef4e050bf2658eae00605f11761909751681f87e';
const ROSTER_FILE = path.join(TMP, 'roster.json');
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human' }, gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' } } }));
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
/** A board serving SHA from a serve tree, and a deploy run for SHA left `unknown`. */
async function place() {
  const dir = fs.mkdtempSync(path.join(TMP, 'p-'));
  const serve = path.join(dir, 'serve'); const previous = path.join(dir, 'serve.previous');
  fs.mkdirSync(serve); fs.mkdirSync(previous);
  fs.writeFileSync(path.join(serve, 'DEPLOYED-SHA'), `${SHA}\n`);
  const s = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_STATIC_DIR: serve } });
  const made = await api(s.baseUrl, 'POST', '/api/runs', { op: 'deploy', by: 'gizmo', claimKey: `7:${deployDigest(SHA)}` });
  assert.equal(made.status, 201, made.text);
  assert.equal((await api(s.baseUrl, 'PATCH', `/api/runs/${encodeURIComponent(made.body.id)}`, { by: 'gizmo', state: 'unknown' })).status, 200);
  const runOf = async () => (await api(s.baseUrl, 'GET', '/api/runs')).body.find((r) => r.id === made.body.id);
  return { s, base: s.baseUrl, dir, serve, previous, runId: made.body.id, runOf };
}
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
/** The environment a hand restart runs in, minus every serve-tree variable: the test adds back only what it means. */
function baseEnv(P, f, cwdCmd) {
  const env = { ...process.env };
  for (const k of ['DEPLOY_LOCK', 'DEPLOY_SHA_STAMP', 'DEPLOY_SERVE', 'RESTART_MCP_SERVE', 'DEPLOY_CLONE']) delete env[k];
  return { ...env,
    RESTART_MCP_STATUS_URL: `${f.base}/channel/status`, SEAT_DEFER_POST_URL: `${f.base}/api/conversations`,
    RESTART_MCP_KICK: 'true', RESTART_MCP_SETTLE: '0.2', RESTART_MCP_RECHECK: '2', RESTART_MCP_INTERVAL: '0.2', RESTART_MCP_HOLDER: 'tester-restart-mcp',
    RESTART_MCP_BOARD_API: P.base, RESTART_MCP_CWD_CMD: cwdCmd };
}
function run(cmd, args, { cwd, env }) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ code, out }));
  });
}
/** deploy.sh's own restart_mcp_hint, run with deploy.sh's own shq, as deploy.sh would at exit 4. */
async function printedHint(vars) {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy.sh'), 'utf8');
  const grab = (start) => src.slice(src.indexOf(start), src.indexOf('\n}\n', src.indexOf(start)) + 3);
  const shq = src.split('\n').find((l) => l.startsWith('shq() {'));
  assert.ok(shq, 'deploy.sh defines shq on one line');
  const r = await run('sh', ['-c', `${shq}\n${grab('restart_mcp_hint() {')}\nrestart_mcp_hint`], { cwd: ROOT, env: { PATH: process.env.PATH, ...vars } });
  return r.out;
}
const onServe = (P) => `printf %s ${JSON.stringify(P.serve)}`;
const mcpOnPrevious = (P) => `case "$1" in mcp) printf %s ${JSON.stringify(P.previous)} ;; *) printf %s ${JSON.stringify(P.serve)} ;; esac`;

for (const [name, cwdCmd, want] of [
  ['H1 the printed hint, pasted in the deploy clone, settles a run served from the serve tree', onServe, 'succeeded'],
  ['H2 CONTROL: the same printed hint leaves the run unknown while MCP is on .previous', mcpOnPrevious, 'unknown'],
]) {
  test(`#2286 ${name}`, { timeout: 60000 }, async () => {
    const P = await place(); const f = await fakeMcp();
    try {
      const hint = await printedHint({ SERVE: P.serve, DEPLOY_LOCK: path.join(P.dir, 'operation-lock.json'), YES_RUN: P.runId, YES_AS: 'gizmo' });
      assert.match(hint, /restart-mcp\.sh/, hint);
      // ROOT is a checkout that is not the serve tree: exactly where the hint is pasted after a deploy
      const r = await run('sh', ['-c', hint], { cwd: ROOT, env: baseEnv(P, f, cwdCmd(P)) });
      assert.equal(r.code, 0, r.out);
      assert.equal((await P.runOf()).state, want, `${hint}\n${r.out}`);
    } finally { await f.close(); await P.s.stop(); }
  });
}

test('#2286 D1 restart-mcp.sh takes the serve tree from DEPLOY_SERVE when RESTART_MCP_SERVE is unset', { timeout: 60000 }, async () => {
  const P = await place(); const f = await fakeMcp();
  try {
    const env = { ...baseEnv(P, f, onServe(P)), DEPLOY_LOCK: path.join(P.dir, 'operation-lock.json'), DEPLOY_SERVE: P.serve };
    const r = await run('sh', [SCRIPT, 'MCP off .previous', '--settle', P.runId, '--as', 'gizmo'], { cwd: ROOT, env });
    assert.equal(r.code, 0, r.out);
    assert.equal((await P.runOf()).state, 'succeeded', r.out);
  } finally { await f.close(); await P.s.stop(); }
});

test('#2286 D2 RESTART_MCP_SERVE still wins over DEPLOY_SERVE', { timeout: 60000 }, async () => {
  const P = await place(); const f = await fakeMcp();
  try {
    // DEPLOY_SERVE names the right tree, RESTART_MCP_SERVE a wrong one: the explicit override is obeyed, so the run stays unknown
    const env = { ...baseEnv(P, f, onServe(P)), DEPLOY_LOCK: path.join(P.dir, 'operation-lock.json'), DEPLOY_SERVE: P.serve, RESTART_MCP_SERVE: P.previous };
    const r = await run('sh', [SCRIPT, 'MCP off .previous', '--settle', P.runId, '--as', 'gizmo'], { cwd: ROOT, env });
    assert.equal(r.code, 0, r.out);
    assert.equal((await P.runOf()).state, 'unknown', r.out);
  } finally { await f.close(); await P.s.stop(); }
});
