/**
 * #2723 — the fanout watch's current state is readable on /api/checks: #1229's second half, never built.
 *
 * #1229 had two halves: post once per state change (built, graded), and expose the current state on /api/checks. A
 * read on 2026-12-27 found no fanout, floor or suppressed key on /api/checks, so a reader could not tell "the alarm is
 * open and repeats are being held back" from "the watch has said nothing because all is well".
 *
 *   W1  decide() counts the repeats it holds back while below the floor: the entry posts (0 held), each quiet tick
 *       below adds one, a deeper collapse posts and keeps the count, recovery clears it
 *   W2  SEAM — the real fanout-watch.mjs ticks into a state file, and one read of /api/checks gives the state: open,
 *       since when, how deep, how many repeats were held back; after recovery, closed and since when. The test flips
 *       the state and reads it back.
 *   W3  a state file that is missing, not JSON, or holds no reading ({}) reads as unknown, with why: never as closed
 *   W4  (review of 4f2d1c1c) SEAM — MCP down: the real watch, a dead status port, writes nothing, so its last reading
 *       is old. Older than three ticks (15 min) is unknown, saying when it last wrote and why that can be, with the old
 *       reading beside it as lastKnown. Control: a file one tick old still reads closed.
 *   W5  (review) a file written by the watch before this change, while below the floor, has no count: null, not 0
 */
import './helpers/isolate-maintenance.mjs';   // #2176 — never the live maintenance declaration
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decide } from '../scripts/fanout-decide.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const run = promisify(execFile);
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'fanout-watch.mjs');

test('#2723 W1 decide() counts the repeats it holds back while below the floor', () => {
  const base = { sessions: 12, floor: 3, cooldownMs: 3600_000 };
  let st = decide({ ...base, receivers: 5, now: 1000, state: null }).state;
  const entry = decide({ ...base, receivers: 1, now: 2000, state: st });
  assert.ok(entry.warnBody, 'the entry posts');
  assert.equal(entry.state.floorHeld ?? 0, 0, 'nothing held back yet');
  st = entry.state;
  for (let i = 1; i <= 3; i++) {
    const r = decide({ ...base, receivers: 1, now: 2000 + i * 60_000, state: st });
    assert.equal(r.warnBody && /floor/.test(r.warnBody) ? 'posted' : 'held', 'held', `tick ${i} below is held back`);
    assert.equal(r.state.floorHeld, i);
    st = r.state;
  }
  const deeper = decide({ ...base, receivers: 0, now: 2000 + 5 * 60_000, state: st });
  assert.match(deeper.warnBody ?? '', /floor/, 'a deeper collapse posts');
  assert.equal(deeper.state.floorHeld, 3, 'and keeps the count of what was held back');
  const back = decide({ ...base, receivers: 5, now: 2000 + 6 * 60_000, state: deeper.state });
  assert.equal(back.state.belowFloor, false);
  assert.equal(back.state.floorHeld, undefined, 'recovery clears it');
});

// ── the real watch, the real REST ───────────────────────────────────────────
async function tick(stateFile, receivers) {
  const srv = http.createServer((_, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ receivers, sessions: 12 })); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const { stdout } = await run(process.execPath, [SCRIPT], { env: { ...process.env,
      SCRUM_STATUS_URL: `http://127.0.0.1:${srv.address().port}/channel/status`, SCRUM_POST_URL: 'http://127.0.0.1:9/api/conversations',
      SCRUM_FANOUT_STATE: stateFile, SCRUM_FANOUT_DRYRUN: '1' } });
    return stdout;
  } finally { await new Promise((r) => srv.close(r)); }
}
const watchOf = async (srv) => {
  const r = await fetch(`${srv.baseUrl}/api/checks`); const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j));
  return j.fanoutWatch;
};

test('#2723 W2 SEAM — one read of /api/checks gives the watch\'s state: open, since, held-back repeats; then closed', { timeout: 90000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw2723-'));
  const stateFile = path.join(dir, 'watch.state');
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_FANOUT_STATE: stateFile } });
  try {
    await tick(stateFile, 5);
    assert.equal((await watchOf(srv))?.alarm, 'closed', 'above the floor: closed');
    const t0 = Date.now();
    assert.match(await tick(stateFile, 1), /DRYRUN would post/, 'the entry posts');
    await tick(stateFile, 1); await tick(stateFile, 1);
    const open = await watchOf(srv);
    assert.equal(open.alarm, 'open');
    assert.ok(Date.parse(open.since) >= t0 - 1000 && Date.parse(open.since) <= Date.now(), `since when: ${open.since}`);
    assert.equal(open.fewestListening, 1, 'the fewest seats listening since the alarm opened (renamed in review)');
    assert.equal(open.floor, 3);
    assert.equal(open.heldBackRepeats, 2, 'two repeats held back');
    assert.equal(typeof open.stateWrittenAt, 'string', 'when the watch last wrote it, so a stopped watch shows');
    const t1 = Date.now();
    await tick(stateFile, 5);
    const closed = await watchOf(srv);
    assert.equal(closed.alarm, 'closed');
    assert.ok(Date.parse(closed.since) >= t1, `closed since the recovery, not since it went below: ${closed.since} (recovery tick ran after ${new Date(t1).toISOString()})`);
    assert.ok(Date.parse(closed.since) > Date.parse(open.since), 'later than the open since');
    assert.equal(closed.heldBackRepeats, 0);
  } finally { await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2723 W3 a missing or unreadable state file is unknown, with why — never closed', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw2723u-'));
  const stateFile = path.join(dir, 'watch.state');
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_FANOUT_STATE: stateFile } });
  try {
    let w = await watchOf(srv);
    assert.equal(w.alarm, 'unknown'); assert.match(w.why, /no state file|not found|ENOENT/i);
    fs.writeFileSync(stateFile, '{ not json');
    w = await watchOf(srv);
    assert.equal(w.alarm, 'unknown'); assert.match(w.why, /JSON|parse|read/i);
    fs.writeFileSync(stateFile, '{}');
    w = await watchOf(srv);
    assert.equal(w.alarm, 'unknown', '{} holds no reading'); assert.match(w.why, /no reading/i);
  } finally { await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

async function deadTick(stateFile) {
  return run(process.execPath, [SCRIPT], { env: { ...process.env, SCRUM_STATUS_URL: 'http://127.0.0.1:9/channel/status', SCRUM_POST_URL: 'http://127.0.0.1:9/api/conversations', SCRUM_FANOUT_STATE: stateFile, SCRUM_FANOUT_DRYRUN: '1' } }).catch((e) => e);
}

test('#2723 W4 SEAM — MCP down: a reading older than three ticks is unknown, with the old one beside it; one tick old is still closed', { timeout: 90000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw2723s-'));
  const stateFile = path.join(dir, 'watch.state');
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_FANOUT_STATE: stateFile } });
  try {
    await tick(stateFile, 5);
    const age = (min) => { const t = (Date.now() - min * 60_000) / 1000; fs.utimesSync(stateFile, t, t); };
    // control: the watch ran a tick ago and MCP is down now; one tick old is still a reading
    age(5);
    await deadTick(stateFile);
    assert.equal((await watchOf(srv)).alarm, 'closed', 'one tick old still reads closed');
    // three hours old, MCP still down: the watch wrote nothing
    age(180);
    const before = fs.statSync(stateFile).mtimeMs;
    await deadTick(stateFile);
    assert.equal(fs.statSync(stateFile).mtimeMs, before, 'the real watch writes nothing when MCP cannot be reached');
    const w = await watchOf(srv);
    assert.equal(w.alarm, 'unknown');
    assert.match(w.why, /last wrote/i); assert.match(w.why, /not running|can.t reach|cannot reach/i);
    assert.equal(w.lastKnown?.alarm, 'closed', 'the old reading, under its own name');
  } finally { await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2723 W5 a file from before the count, written below the floor, says the count is not known: null, not 0', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw2723n-'));
  const stateFile = path.join(dir, 'watch.state');
  fs.writeFileSync(stateFile, JSON.stringify({ r: 1, s: 12, belowFloor: true, belowFloorSince: Date.now() - 60_000, floorDepth: 1, floorAnnounced: true }));
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_FANOUT_STATE: stateFile } });
  try {
    const w = await watchOf(srv);
    assert.equal(w.alarm, 'open');
    assert.equal(w.heldBackRepeats, null);
  } finally { await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
