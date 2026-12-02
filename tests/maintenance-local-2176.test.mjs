/**
 * #2176 — AN ANNOUNCED RESTART IS SUPPRESSED EVEN WHILE REST IS DOWN.
 *
 * #1273's suppression read the MAINTENANCE declaration off the same /api/changes page as the attributed writes, so it could only
 * suppress once REST was back. On 2026-12-02 the deploy posted the marker at 00:24:03Z, restarted REST, and the watch's tick at
 * 00:24:07Z timed out on /api/changes: no declaration, so the floor alarm fired, 0/3, naming every seat (#1273, post 18e74216).
 * PO decision (#2176): the restarting scripts also write the declaration to a LOCAL file, and the watch reads it without REST.
 * The file lives at $HOME/.scrumboard/maintenance.json (SCRUM_MAINTENANCE_FILE overrides it), in a 0700 directory, as a 0600 file:
 * whoever can write it can mute the alarm, so only the board's own user can (PO, 00:41Z).
 *
 *   L1 the observed case: /api/changes TIMES OUT and a fresh local declaration exists ⇒ no floor alarm, and the suppression is recorded
 *   L2 CONTROL: the same tick with no declaration ⇒ the floor alarm fires (the safe direction is still to speak)
 *   L3 a declaration older than the window does not suppress
 *   L4 a file whose text does not START with the MAINTENANCE: marker does not suppress
 *   L5 a declaration dated in the future does not suppress
 *   L6 `declare` writes {at, by, text}; the directory is 0700 and the file 0600, new or rewritten, and an existing loose
 *      directory is tightened to 0700
 *   L7 restart-mcp.sh writes the declaration before it kicks MCP
 */
import './helpers/isolate-maintenance.mjs';   // #2176: never the live declaration
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WATCH = path.join(HERE, '..', 'scripts', 'fanout-watch.mjs');
const DECLARE = path.join(HERE, '..', 'scripts', 'maintenance-declaration.mjs');
const RESTART = path.join(HERE, '..', 'scripts', 'restart-mcp.sh');
const MIN = 60_000;
const made = [];
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });   // the suite fails a run that leaves folders (#1672)

/** A board whose every seat has dropped (0 receivers), and whose /api/changes is in `mode`. */
async function startStub({ changes = 'hang' } = {}) {
  const s = { posts: [], sockets: new Set() };
  s.server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (url === '/channel/status') return json(200, { receivers: 0, sessions: 0, mode: 'soft', pending: 0, seats: {} });
    if (url === '/api/cards') return json(200, []);
    if (url === '/api/changes') { if (changes === 'hang') return; if (changes === 'destroy') return req.socket.destroy(); return json(200, { changes: [] }); }
    if (url === '/api/conversations' && req.method === 'POST') {
      const chunks = []; req.on('data', (c) => chunks.push(c));
      req.on('end', () => { try { s.posts.push(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { s.posts.push({}); } json(201, { id: 'p' }); });
      return;
    }
    json(404, {});
  });
  s.server.on('connection', (k) => { s.sockets.add(k); k.on('close', () => s.sockets.delete(k)); });
  await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
  s.base = `http://127.0.0.1:${s.server.address().port}`;
  s.stop = () => new Promise((r) => { for (const k of s.sockets) k.destroy(); s.server.close(() => r()); });
  return s;
}
function tick(stub, { state, file }) {
  return new Promise((resolve) => {
    const env = { ...process.env, SCRUM_STATUS_URL: `${stub.base}/channel/status`, SCRUM_POST_URL: `${stub.base}/api/conversations`,
      SCRUM_FANOUT_STATE: state, SCRUM_FANOUT_FLOOR: '3', SCRUM_FANOUT_DRYRUN: '1', SCRUM_MAINTENANCE_FILE: file };
    const child = spawn(process.execPath, [WATCH], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 40000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
}
const floorAlarm = (out) => out.split('\n').some((l) => /DRYRUN would post:/.test(l) && /hold(s)? an open stream/.test(l));
const writeDecl = (file, { at = new Date().toISOString(), by = 'deploy', text = 'MAINTENANCE: deploy restarting com.scrumboard.rest — streams will drop and recover. (#1273)' } = {}) => {
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ at, by, text }));
};
const paths = () => { const d = tmp('m2176-'); return { state: path.join(d, 'watch.state'), file: path.join(d, 'decl', 'maintenance.json') }; };

test('L1 the observed case: /api/changes times out, a fresh local declaration exists — no floor alarm, and the suppression is recorded', { timeout: 60000 }, async () => {
  const stub = await startStub({ changes: 'hang' });
  try {
    const p = paths(); writeDecl(p.file);
    const r = await tick(stub, p);
    assert.match(r.out, /attributed writes UNREADABLE/, 'PRECONDITION: the changes read really failed, as at 00:24:07Z');
    assert.equal(floorAlarm(r.out), false, `no floor alarm for an announced restart:\n${r.out}`);
    const st = JSON.parse(fs.readFileSync(p.state, 'utf8'));
    assert.ok(st.maintenanceSuppressed, 'the decision not to speak is recorded (#1273)');
    assert.equal(st.maintenanceSuppressed.by, 'deploy');
  } finally { await stub.stop(); }
});

test('L2 CONTROL: the same tick with no declaration — the floor alarm fires', { timeout: 60000 }, async () => {
  const stub = await startStub({ changes: 'destroy' });
  try {
    const r = await tick(stub, paths());
    assert.ok(floorAlarm(r.out), `an unannounced collapse alarms:\n${r.out}`);
  } finally { await stub.stop(); }
});

for (const [row, decl, why] of [
  ['L3', { at: new Date(Date.now() - 11 * MIN).toISOString() }, 'older than the 10-minute window'],
  ['L4', { text: 'deploy restarting com.scrumboard.rest, MAINTENANCE: soon' }, 'the text does not START with the marker'],
  ['L5', { at: new Date(Date.now() + 5 * MIN).toISOString() }, 'dated in the future'],
]) {
  test(`${row} a declaration ${why} does not suppress`, { timeout: 60000 }, async () => {
    const stub = await startStub({ changes: 'destroy' });
    try {
      const p = paths(); writeDecl(p.file, decl);
      const r = await tick(stub, p);
      assert.ok(floorAlarm(r.out), `${why}: the alarm still speaks:\n${r.out}`);
    } finally { await stub.stop(); }
  });
}

test('L6 declare writes {at, by, text}; a new directory is 0700 and the file 0600', () => {
  const d = tmp('m2176-decl-');
  const file = path.join(d, 'fresh', 'maintenance.json');
  const before = Date.now();
  const r = spawnSync(process.execPath, [DECLARE, 'declare', 'deploy', 'MAINTENANCE: deploy restarting com.scrumboard.mcp (#1273)'], { env: { ...process.env, SCRUM_MAINTENANCE_FILE: file }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(j.by, 'deploy');
  assert.equal(j.text, 'MAINTENANCE: deploy restarting com.scrumboard.mcp (#1273)');
  const at = Date.parse(j.at); assert.ok(at >= before - 1000 && at <= Date.now() + 1000, `at is now: ${j.at}`);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700, 'the directory is owner-only');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the file is owner-only');
  // a second declare replaces the first and keeps the mode
  fs.chmodSync(file, 0o644);
  assert.equal(spawnSync(process.execPath, [DECLARE, 'declare', 'restart-mcp', 'MAINTENANCE: again'], { env: { ...process.env, SCRUM_MAINTENANCE_FILE: file } }).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).by, 'restart-mcp');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'a rewrite is owner-only too');
  // a directory that ALREADY exists with looser permissions is tightened (mkdir's mode only applies to a new one)
  const loose = path.join(d, 'loose'); fs.mkdirSync(loose, { mode: 0o755 }); fs.chmodSync(loose, 0o755);
  assert.equal(spawnSync(process.execPath, [DECLARE, 'declare', 'deploy', 'MAINTENANCE: loose dir'], { env: { ...process.env, SCRUM_MAINTENANCE_FILE: path.join(loose, 'maintenance.json') } }).status, 0);
  assert.equal(fs.statSync(loose).mode & 0o777, 0o700, 'an existing loose directory is made owner-only');
});

test('L7 restart-mcp.sh writes the declaration before it kicks MCP', { timeout: 60000 }, async () => {
  const d = tmp('m2176-rs-');
  const file = path.join(d, 'decl', 'maintenance.json');
  const seen = path.join(d, 'seen-at-kick');
  // the kick records whether the declaration already existed when MCP was kicked
  const status = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(req.method === 'POST' ? '{"id":"p"}' : JSON.stringify({ seats: {} })); });
  await new Promise((r) => status.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${status.address().port}`;
  const lock = path.join(d, 'operation-lock.json');
  try {
    const r = await new Promise((resolve) => {
      const env = { ...process.env };
      delete env.DEPLOY_LOCK; delete env.DEPLOY_SHA_STAMP;
      const child = spawn('sh', [RESTART, 'test restart'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...env,
        DEPLOY_LOCK: lock, SCRUM_MAINTENANCE_FILE: file,
        RESTART_MCP_STATUS_URL: `${base}/channel/status`, SEAT_DEFER_POST_URL: `${base}/api/conversations`,
        RESTART_MCP_KICK: `test -f '${file}' && echo yes > '${seen}' || echo no > '${seen}'`,
        RESTART_MCP_SETTLE: '0.2', RESTART_MCP_RECHECK: '1', RESTART_MCP_INTERVAL: '0.2' } });
      let out = '', err = ''; child.stdout.on('data', (x) => { out += x; }); child.stderr.on('data', (x) => { err += x; });
      child.on('close', (code) => resolve({ code, out, err }));
    });
    assert.equal(fs.existsSync(seen), true, `PRECONDITION: the kick ran:\n${r.out}${r.err}`);
    assert.equal(fs.readFileSync(seen, 'utf8').trim(), 'yes', 'the declaration existed when MCP was kicked');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.match(j.text, /^MAINTENANCE: restarting com\.scrumboard\.mcp by hand/);
  } finally { await new Promise((r) => status.close(r)); }
});
