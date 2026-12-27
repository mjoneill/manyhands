/**
 * #2745 — a deploy that leaves MCP alone AS ITS PLAN SAID ends at exit 4, and its yes used to settle `unknown` for good:
 * most plans say `mcp=0`, so nobody restarts MCP and `restart-mcp.sh --settle` never runs. On 2026-12-27, 45 deploys sat
 * unsettled, so a deploy that really went wrong looked the same as a normal one.
 *
 * Now: exit 4 + the deploy's own plan said `mcp=0` + /api/version `running` equal to the deploy's sha → succeeded, with a
 * note saying MCP was left on the older tree as planned. Every other exit stays `unknown`. The exit code is unchanged.
 *
 *   E1  exit 0 → succeeded (as before)
 *   E2  exit 4, plan mcp=0, running = sha → succeeded, the note naming the plan and the running sha
 *   E3  exit 4, plan mcp=1 (MCP should have restarted and is still old) → unknown
 *   E4  exit 4, plan mcp=0, running another sha (or none) → unknown
 *   E5  exit 4, a plan that could not be read (empty, missing, no mcp= token) → unknown
 *   E6  any other exit (1, 3) with plan mcp=0 and running = sha → unknown
 *   S1  deploy.sh's own on_exit, lifted out of deploy.sh, against a real board: exit 4 + mcp=0 + running = sha settles the
 *       claimed run succeeded with the note, and the deploy's exit stays 4. CONTROL on the same board: running another
 *       sha → unknown.
 */
import './helpers/isolate-maintenance.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import * as gate from '../scripts/deploy-yes-gate.mjs';

const { deployDigest } = gate;
// read through the namespace, so S1 still runs, and fails for its own reason, on code without this function
const exitSettlement = (x) => gate.exitSettlement(x);

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'exit-settle-2745-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const SHA = 'ef4e050bf2658eae00605f11761909751681f87e';
const OTHER = '0123456789abcdef0123456789abcdef01234567';
const PLAN0 = 'rest=1 mcp=0 reason.rest=server.js reason.mcp=unchanged prev=1111111111111111111111111111111111111111';
const PLAN1 = 'rest=1 mcp=1 reason.rest=server.js reason.mcp=mcp-server.mjs prev=1111111111111111111111111111111111111111';
const ROSTER_FILE = path.join(TMP, 'roster.json');
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human' }, gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' } } }));

test('#2745 E1 exit 0 settles succeeded, as before', () => {
  assert.equal(exitSettlement({ rc: 0, plan: PLAN1, running: OTHER, sha: SHA }).state, 'succeeded');
});

test('#2745 E2 exit 4 with the plan saying mcp=0 and the board running the deployed sha settles succeeded, saying why', () => {
  const r = exitSettlement({ rc: 4, plan: PLAN0, running: SHA, sha: SHA });
  assert.equal(r.state, 'succeeded');
  assert.match(r.note, /MCP was left on the older tree, as the plan said \(mcp=0\)/);
  assert.ok(r.note.includes(`running ${SHA}`), r.note);
  assert.equal(exitSettlement({ rc: '4', plan: PLAN0, running: SHA, sha: SHA }).state, 'succeeded', 'the shell passes rc as text');
});

test('#2745 E3 exit 4 when the plan said mcp=1 stays unknown: MCP should have restarted and did not', () => {
  const r = exitSettlement({ rc: 4, plan: PLAN1, running: SHA, sha: SHA });
  assert.equal(r.state, 'unknown');
  assert.match(r.note, /mcp=1/);
});

test('#2745 E4 exit 4 with mcp=0 but the board not running the deployed sha stays unknown', () => {
  for (const running of [OTHER, null, '', 'not-a-sha']) {
    const r = exitSettlement({ rc: 4, plan: PLAN0, running, sha: SHA });
    assert.equal(r.state, 'unknown', `running ${JSON.stringify(running)}`);
    assert.match(r.note, /running/);
  }
  assert.equal(exitSettlement({ rc: 4, plan: PLAN0, running: SHA, sha: '' }).state, 'unknown', 'no deployed sha to compare');
  // both unreadable is not a match: neither side names the code
  for (const both of [null, undefined, '', 'abc123']) {
    assert.equal(exitSettlement({ rc: 4, plan: PLAN0, running: both, sha: both }).state, 'unknown', `running = sha = ${JSON.stringify(both)}`);
  }
});

test('#2745 E5 exit 4 with a plan that cannot be read stays unknown', () => {
  for (const plan of [undefined, null, '', 'rest=1', 'garbage', 'rest=1 mcp=0x', 'rest=1 xmcp=0', 'rest=1 mcp=0 mcp=1']) {
    assert.equal(exitSettlement({ rc: 4, plan, running: SHA, sha: SHA }).state, 'unknown', `plan ${JSON.stringify(plan)}`);
  }
});

test('#2745 E6 any other exit stays unknown, whatever the plan and the board say', () => {
  for (const rc of [1, 2, 3, 5, '', undefined]) {
    assert.equal(exitSettlement({ rc, plan: PLAN0, running: SHA, sha: SHA }).state, 'unknown', `rc ${JSON.stringify(rc)}`);
  }
});

const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
/** deploy.sh's own on_exit (and say), lifted out of deploy.sh, run in sh after a step that exits `rc`. */
function onExit(env, rc) {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy.sh'), 'utf8');
  const start = src.indexOf('on_exit() {');
  const body = src.slice(start, src.indexOf('\n}\n', start) + 3);
  assert.ok(start >= 0 && body.includes('YES_RUN'), 'on_exit found in deploy.sh');
  return spawnSync('sh', ['-c', `say() { printf '%s\\n' "$*" >&2; }\n${body}\ntrap on_exit EXIT\nexit ${rc}`],
    { env: { PATH: process.env.PATH, CLONE: ROOT, ...env }, encoding: 'utf8', timeout: 30_000 });
}

test('#2745 S1 deploy.sh on_exit: exit 4, plan mcp=0, board running the sha → the claimed run is succeeded; CONTROL running another sha → unknown', async () => {
  const serve = fs.mkdtempSync(path.join(TMP, 'serve-'));
  fs.writeFileSync(path.join(serve, 'DEPLOYED-SHA'), `${SHA}\n`);
  const s = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_STATIC_DIR: serve } });
  try {
    assert.equal((await api(s.baseUrl, 'GET', '/api/version')).body.running, SHA, 'the board runs SHA');
    const claim = async () => {
      const made = await api(s.baseUrl, 'POST', '/api/runs', { op: 'deploy', by: 'gizmo', claimKey: `7:${deployDigest(SHA)}:${Math.random()}` });
      assert.equal(made.status, 201, made.text);
      return made.body.id;
    };
    const runOf = async (id) => (await api(s.baseUrl, 'GET', '/api/runs')).body.find((r) => r.id === id);

    const ok = await claim();
    const r = onExit({ YES_RUN: ok, YES_AS: 'gizmo', DEPLOY_BOARD_API: s.baseUrl, PLAN: PLAN0, NEW_SHA: SHA }, 4);
    assert.equal(r.status, 4, 'the exit code is unchanged');
    const run = await runOf(ok);
    assert.equal(run.state, 'succeeded', r.stderr);
    assert.match(JSON.stringify(run), /MCP was left on the older tree, as the plan said/, JSON.stringify(run));
    assert.match(r.stderr, /succeeded/);

    const ctl = await claim();
    const c = onExit({ YES_RUN: ctl, YES_AS: 'gizmo', DEPLOY_BOARD_API: s.baseUrl, PLAN: PLAN0, NEW_SHA: OTHER }, 4);
    assert.equal(c.status, 4);
    assert.equal((await runOf(ctl)).state, 'unknown', c.stderr);

    const plain = await claim();
    assert.equal(onExit({ YES_RUN: plain, YES_AS: 'gizmo', DEPLOY_BOARD_API: s.baseUrl, PLAN: PLAN1, NEW_SHA: SHA }, 4).status, 4);
    assert.equal((await runOf(plain)).state, 'unknown', 'plan mcp=1 left MCP old: unknown');
  } finally { await s.stop(); }
});
