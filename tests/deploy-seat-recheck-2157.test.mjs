/**
 * #2157 — the deploy's 30 s seat check named a seat "needs a human at its terminal" that came back by itself a few
 * minutes later (2026-11-30, the 15:20Z deploy: named at 15:23:20Z, stream back at 15:24:10Z on the seat's own next
 * tool call). Two seats relayed "needs a human" and both retracted it.
 *
 * Measured from the MCP log (265 restarts, 2026-07-09 → 11-30): of the seats NOT back at 30 s, between 25/55 and
 * 40/53 per seat were back by 300 s (an upper bound: the log cannot tell a self-reconnect from a human's
 * /mcp reconnect). So: a seat missing at 30 s is polled every 10 s up to 300 s before anyone is named.
 *
 * ROWS
 *   K1  a seat missing at 30 s that returns inside the window is reported ONCE as "reconnected after Ns", and is NOT
 *       named as needing a human
 *   K2  CONTROL (acceptance d): a seat that is still missing when the window ends is named exactly as today
 *   K3  two seats, one returns and one does not: both lines, and only the absent one is named
 *   K4  a /channel/status that cannot be read during the window clears NOBODY: the 30 s names stand, and the report
 *       says the re-check was unmeasured
 *   K5  the CLI end to end against a live HTTP /channel/status: absent on the first polls, back on a later one
 *   K6  nobody missing at 30 s ⇒ the re-check never reads at all (a deploy with everyone back does not wait)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { seatsNotBack, recheckSeats, formatRecheck } from '../scripts/deploy-seat-check.mjs';

const RESTART_AT = '2026-11-30T15:20:01.000Z';
const T0 = Date.parse(RESTART_AT);
const seat = (streams, lastClientRequestAt) => ({ streams, sessions: streams || 1, lastBeatAt: null, lastBeatOk: null, lastClientRequestAt });
const BEFORE = { seats: { ada: seat(1, '2026-11-30T15:19:40.000Z'), bo: seat(1, '2026-11-30T15:19:50.000Z'), cy: seat(1, '2026-11-30T15:19:55.000Z') } };
const AT30 = { seats: { cy: seat(1, '2026-11-30T15:20:20.000Z') } };   // ada and bo missing at the 30 s check
const back = (iso) => seat(1, iso);

/** a fake clock: each sleep advances it; read() answers from a script keyed by the poll number */
function clockAndReads(script) {
  let t = T0 + 31_000;
  let polls = 0;
  return {
    now: () => t,
    sleep: async (ms) => { t += ms; },
    read: async () => { const r = script(polls++, t); if (r instanceof Error) throw r; return r; },
    polls: () => polls,
  };
}

test('#2157 K1 a seat missing at 30 s that returns inside the window is reported once as reconnected, and never named', async () => {
  const rows = seatsNotBack(BEFORE, { seats: { ...AT30.seats, bo: back('2026-11-30T15:20:25.000Z') } }, RESTART_AT);
  assert.deepEqual(rows.map((r) => r.seat), ['ada'], 'PRECONDITION: ada is the one missing at 30 s');
  const c = clockAndReads((n, t) => ({ seats: { ...AT30.seats, bo: back('2026-11-30T15:20:25.000Z'),
    ...(n >= 3 ? { ada: back(new Date(t).toISOString()) } : {}) } }));
  const r = await recheckSeats({ before: BEFORE, rows, restartAt: RESTART_AT, read: c.read, sleep: c.sleep, now: c.now, windowSeconds: 300, intervalSeconds: 10 });
  assert.deepEqual(r.still, [], 'nobody is still missing');
  assert.deepEqual(r.returned.map((x) => x.seat), ['ada']);
  assert.equal(r.returned[0].afterSeconds, 61, 'measured from the restart: 31 s + three 10 s waits');
  assert.equal(c.polls(), 4, 'it stopped polling once everyone was back');
  assert.equal(c.now() - T0, 61_000, 'and returned at once, without one more wait');
  const text = formatRecheck(r, { restartAt: RESTART_AT, windowSeconds: 300 });
  assert.match(text, /ada reconnected 61s after the MCP restart/);
  assert.doesNotMatch(text, /needs a human|\/mcp reconnect|⛔/, 'a seat that came back is not handed to a human');
  assert.equal(text.split('\n').filter((l) => /ada/.test(l)).length, 1, 'reported once');
});

test('#2157 K2 CONTROL a seat still missing when the window ends is named exactly as today', async () => {
  const rows = seatsNotBack(BEFORE, AT30, RESTART_AT);
  const c = clockAndReads(() => AT30);
  const r = await recheckSeats({ before: BEFORE, rows, restartAt: RESTART_AT, read: c.read, sleep: c.sleep, now: c.now, windowSeconds: 300, intervalSeconds: 10 });
  assert.deepEqual(r.returned, []);
  assert.deepEqual(r.still.map((x) => [x.seat, x.shape]), [['ada', 'dropped'], ['bo', 'dropped']]);
  assert.ok(c.now() - T0 >= 300_000, 'it waited the whole window');
  assert.ok(c.now() - T0 < 300_000 + 10_000, 'and no longer than one interval past it');
  const text = formatRecheck(r, { restartAt: RESTART_AT, windowSeconds: 300 });
  assert.match(text, /⛔ 2 seats not back 300s after the MCP restart/);
  // #2175 — the remedy says what was measured (#624): the seat's own next tool call; a human only as the fallback
  assert.match(text, /An idle Claude Code seat recovers on its own next tool call/);
  assert.match(text, /still down after its own call, run \/mcp reconnect/);
  assert.doesNotMatch(text, /needs a human at its terminal/);
  assert.match(text, /ada\s+dropped/); assert.match(text, /bo\s+dropped/);
});

test('#2157 K3 one returns and one does not: both lines, and only the absent seat is named', async () => {
  const rows = seatsNotBack(BEFORE, AT30, RESTART_AT);
  const c = clockAndReads((n, t) => ({ seats: { ...AT30.seats, ...(n >= 1 ? { bo: back(new Date(t).toISOString()) } : {}) } }));
  const r = await recheckSeats({ before: BEFORE, rows, restartAt: RESTART_AT, read: c.read, sleep: c.sleep, now: c.now, windowSeconds: 300, intervalSeconds: 10 });
  assert.deepEqual(r.returned.map((x) => [x.seat, x.afterSeconds]), [['bo', 41]]);
  assert.deepEqual(r.still.map((x) => x.seat), ['ada']);
  const text = formatRecheck(r, { restartAt: RESTART_AT, windowSeconds: 300 });
  assert.match(text, /bo reconnected 41s after the MCP restart/);
  assert.match(text, /⛔ 1 seat not back 300s/);
  assert.match(text, /ada\s+dropped/);
  assert.doesNotMatch(text.split('\n').filter((l) => /⛔|dropped|held/.test(l)).join('\n'), /\bbo\b/, 'bo is not in the named block');
});

test('#2157 K4 an unreadable /channel/status clears nobody: the 30 s names stand and the report says unmeasured', async () => {
  const rows = seatsNotBack(BEFORE, AT30, RESTART_AT);
  const c = clockAndReads((n) => (n % 2 ? null : new Error('ECONNREFUSED')));
  const r = await recheckSeats({ before: BEFORE, rows, restartAt: RESTART_AT, read: c.read, sleep: c.sleep, now: c.now, windowSeconds: 300, intervalSeconds: 10 });
  assert.equal(r.unmeasured, true);
  assert.deepEqual(r.returned, []);
  assert.deepEqual(r.still.map((x) => x.seat), ['ada', 'bo'], 'the names from the 30 s check stand');
  const text = formatRecheck(r, { restartAt: RESTART_AT, windowSeconds: 300 });
  assert.match(text, /UNMEASURED/);
  assert.match(text, /ada/); assert.match(text, /bo/);
  assert.match(text, /\/mcp reconnect/);
});

test('#2157 K6 nobody missing at 30 s: the re-check never reads', async () => {
  let reads = 0;
  const r = await recheckSeats({ before: BEFORE, rows: [], restartAt: RESTART_AT, read: async () => { reads++; return AT30; }, sleep: async () => {}, now: () => T0 + 31_000 });
  assert.equal(reads, 0);
  assert.deepEqual(r, { returned: [], still: [], unmeasured: false, unboundStreams: 0 });
  assert.equal(formatRecheck(r, { restartAt: RESTART_AT, windowSeconds: 300 }), '');
});

test('#2157 K5 the CLI re-check against a live /channel/status: absent on the first polls, back on a later one', { timeout: 30000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-recheck-2157-'));
  // a real-time world: the restart was 31 s ago, and every seat that is back has spoken since it
  const restart = new Date(Date.now() - 31_000).toISOString();
  const spoke = new Date(Date.now() - 5_000).toISOString();
  const backAt30 = { cy: back(spoke), bo: back(spoke) };
  let hits = 0;
  const srv = http.createServer((req, res) => {
    hits++;
    const ada = hits >= 3 ? { ada: back(new Date().toISOString()) } : {};
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ seats: { ...backAt30, ...ada } }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const before = path.join(dir, 'before.json'); const after = path.join(dir, 'after.json');
    fs.writeFileSync(before, JSON.stringify(BEFORE));
    fs.writeFileSync(after, JSON.stringify({ seats: backAt30 }));
    const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'deploy-seat-check.mjs');
    const out = await new Promise((resolve) => {
      const p = spawn(process.execPath, [script, 'recheck', before, after, restart, `http://127.0.0.1:${srv.address().port}/channel/status`, '45', '0.2'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let o = '', e = ''; p.stdout.on('data', (d) => { o += d; }); p.stderr.on('data', (d) => { e += d; });
      p.on('close', (status) => resolve({ status, o, e }));
    });
    assert.equal(out.status, 0, out.e);
    assert.ok(hits >= 3, `PRECONDITION: the CLI polled the server (${hits} reads)`);
    assert.match(out.o, /ada reconnected \d+s after the MCP restart/);
    assert.doesNotMatch(out.o, /⛔|\/mcp reconnect/);
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── #2157 review (non-builder): a deferred report must still reach the room if the run never gets to the re-check ──
// The run is interrupted (Ctrl-C reaches the whole process group) while the re-check's child is waiting. The helper
// deploy.sh sources must post the FIRST check's report, marked not re-checked. CONTROL: disarmed, nothing is posted.
async function interruptedRun({ armed }) {
  const posts = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { posts.push(JSON.parse(b)); res.writeHead(201); res.end('{}'); });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const lib = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'deploy-seat-defer.sh');
  const report = '⛔ 1 seat not back 30s after the MCP restart at 2026-11-30T15:20:01.000Z (#1324):\n   ada          dropped  stream did not return';
  const script = `. "${lib}"; trap seat_defer_flush EXIT; seat_defer_traps; ${armed ? 'seat_defer_arm "$R";' : ''} echo ready; node -e "setTimeout(()=>{},30000)"; seat_defer_disarm`;
  try {
    const p = spawn('sh', ['-c', script], { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, R: report, SEAT_DEFER_POST_URL: `http://127.0.0.1:${srv.address().port}/api/conversations` } });
    let out = '';
    await new Promise((resolve) => p.stdout.on('data', (d) => { out += d; if (out.includes('ready')) resolve(); }));
    await new Promise((r) => setTimeout(r, 300));   // the re-check's child is running
    process.kill(-p.pid, 'SIGINT');                  // Ctrl-C: the whole process group
    const status = await new Promise((r) => p.on('close', (code, sig) => r(code ?? sig)));
    return { posts, status, out };
  } finally { await new Promise((r) => srv.close(r)); }
}

test('#2157 K7 an interrupted run with a deferred report posts the FIRST check\'s names to the room, marked not re-checked', { timeout: 20000 }, async () => {
  const { posts, status } = await interruptedRun({ armed: true });
  assert.equal(status, 130, 'the interrupt ended the run');
  assert.equal(posts.length, 1, 'posted exactly once');
  assert.equal(posts[0].author, 'board');
  assert.match(posts[0].body, /ada\s+dropped/);
  assert.match(posts[0].body, /re-check did not complete/);
});

test('#2157 K8 CONTROL an interrupted run with nothing deferred posts nothing', { timeout: 20000 }, async () => {
  const { posts, status } = await interruptedRun({ armed: false });
  assert.equal(status, 130);
  assert.deepEqual(posts, []);
});
