/**
 * #782 — the ONE-TIME FAST-FORWARD (decision 2ed81a2d, 2026-12-01). Terminal lanes were registered in the summer
 * and never pulled, so a lane's cursor sits months behind (measured 12-01: seq 73860 from 2026-10-04, lag 52,747).
 * A doorbell that counted from there would ring with a number no seat can act on.
 *
 * The fast-forward moves a lane's cursor to the head ONCE, and records the move as a NAMED SKIP: its own field,
 * never an ack and never a receipt. The events it passes over stay in the log.
 *
 *   F1  (a) after the skip, a pull serves only events written after the skip point
 *   F2  (b) the skip is its own field: from, to, at, by, why — and the lane's serve is cleared, not acked
 *   F3  (c) a second fast-forward is refused, says so, and changes nothing
 *   F4  (d) nothing in the event log is deleted or rewritten
 *   F5  CONTROL a lane not asked is byte-identical before and after
 *   F6  an unknown lane is refused and no lane is created
 *   F7  a skip with no `by` or no `why` is refused: an unexplained skip is the thing this replaces
 *   F8  the executor half moves with it when the lane's epoch matches the store; on a mismatch nothing moves
 *   F9  a fast-forward never moves a cursor backwards
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendEvent, readEvents } from '../core/event-log.mjs';
import { loadCursors } from '../core/cursors.mjs';
import * as svc from '../core/cursor-service.mjs';

let n = 0;
const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `ff782-${process.pid}-${n++}-`)); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });   // the suite's teardown fails a run that leaves folders behind (#1672)
const T = (s) => `2026-12-01T04:00:${String(s).padStart(2, '0')}.000Z`;
const ev = (dir, i) => appendEvent(dir, { op: 'update', entity: { kind: 'card', id: `card-${i}`, shortId: i }, state: { title: `c${i}` }, actor: 'ada' }, { now: T(i) });
const A = 'registry:lane.a';
const B = 'registry:lane.b';
const seat = (dir, k) => loadCursors(dir).seats[k];
const WHO = { by: 'ursa', why: 'registered in the summer and never pulled; decision 2ed81a2d', now: '2026-12-01T13:00:00.000Z' };

function behind() {
  const dir = tmp();
  svc.registerFor(dir, A);
  svc.registerFor(dir, B);
  for (let i = 1; i <= 3; i++) ev(dir, i);
  return dir;
}

test('#782 F1 (a) after the skip, a pull serves only events written after the skip point', () => {
  const dir = behind();
  assert.equal(svc.serveFor(dir, A).events.length, 3, 'PRECONDITION: three events owed');
  const r = svc.fastForwardFor(dir, A, WHO);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(svc.serveFor(dir, A).events, [], 'nothing owed at the skip point');
  ev(dir, 4);
  assert.deepEqual(svc.serveFor(dir, A).events.map((e) => e.seq), [4], 'only what came after');
});

test('#782 F2 (b) the skip is its own field, and a pending serve is cleared rather than acked', () => {
  const dir = behind();
  svc.serveFor(dir, A).commit();   // a serve nobody acked
  assert.equal(seat(dir, A).served, 3, 'PRECONDITION: an unacked serve');
  svc.fastForwardFor(dir, A, WHO);
  const s = seat(dir, A);
  assert.deepEqual(
    { from_seq: s.fast_forward.from_seq, to_seq: s.fast_forward.to_seq, at: s.fast_forward.at, by: s.fast_forward.by, why: s.fast_forward.why },
    { from_seq: 0, to_seq: 3, at: WHO.now, by: 'ursa', why: WHO.why });
  assert.equal(s.fast_forward.means, svc.FAST_FORWARD_MEANS, 'the record says what it is');
  assert.match(svc.FAST_FORWARD_MEANS, /not .*receipt|never .*ack/i);
  assert.equal(s.served, null, 'the old serve is moot, and it was not turned into an ack');
  assert.equal(svc.envelopeFor(dir, A).fast_forward?.to_seq, 3, 'a pull\'s envelope shows the skip');
});

test('#782 F3 (c) a second fast-forward is refused, says so, and changes nothing', () => {
  const dir = behind();
  svc.fastForwardFor(dir, A, WHO);
  ev(dir, 4);
  const before = JSON.stringify(seat(dir, A));
  const r = svc.fastForwardFor(dir, A, { ...WHO, now: '2026-12-02T00:00:00.000Z' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'ALREADY_FAST_FORWARDED');
  assert.equal(r.fast_forward.to_seq, 3, 'it names the skip already made');
  assert.equal(JSON.stringify(seat(dir, A)), before, 'nothing moved');
});

test('#782 F4 (d) nothing in the event log is deleted or rewritten', () => {
  const dir = behind();
  const files = () => Object.fromEntries(fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
  const before = files();
  assert.ok(Object.keys(before).length > 0, 'PRECONDITION: the log has segments');
  svc.fastForwardFor(dir, A, WHO);
  assert.deepEqual(files(), before);
  assert.equal(readEvents(dir).length, 3);
});

test('#782 F5 CONTROL a lane not asked is byte-identical before and after', () => {
  const dir = behind();
  const before = JSON.stringify(seat(dir, B));
  svc.fastForwardFor(dir, A, WHO);
  assert.equal(JSON.stringify(seat(dir, B)), before);
  assert.equal(svc.serveFor(dir, B).events.length, 3, 'and it is still owed everything');
});

test('#782 F6 an unknown lane is refused and no lane is created', () => {
  const dir = behind();
  const r = svc.fastForwardFor(dir, 'registry:nobody.x', WHO);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'LANE_NOT_REGISTERED');
  assert.equal(seat(dir, 'registry:nobody.x'), undefined);
});

test('#782 F7 a skip with no by or no why is refused', () => {
  const dir = behind();
  for (const bad of [{ ...WHO, by: '' }, { ...WHO, why: '  ' }, { now: WHO.now }]) {
    const r = svc.fastForwardFor(dir, A, bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.equal(r.code, 'FAST_FORWARD_UNEXPLAINED');
  }
  assert.equal(seat(dir, A).fast_forward, undefined, 'nothing was recorded');
  assert.equal(seat(dir, A).acked, 0, 'nothing moved');
});

test('#782 F8 the executor half moves with it on a matching epoch; on a mismatch nothing moves', () => {
  const dir = tmp();
  svc.registerFor(dir, A, { graphHead: 10, graphEpoch: 3, graphIncarnation: 'inc-a' });
  ev(dir, 1);
  const r = svc.fastForwardFor(dir, A, { ...WHO, graphHead: 50, graphEpoch: 3, graphIncarnation: 'inc-a' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(seat(dir, A).graph_acked, 50);
  assert.equal(seat(dir, A).fast_forward.from_commit_seq, 10);
  assert.equal(seat(dir, A).fast_forward.to_commit_seq, 50);

  const dir2 = tmp();
  svc.registerFor(dir2, A, { graphHead: 10, graphEpoch: 3, graphIncarnation: 'inc-a' });
  ev(dir2, 1);
  const before = JSON.stringify(seat(dir2, A));
  const m = svc.fastForwardFor(dir2, A, { ...WHO, graphHead: 50, graphEpoch: 4, graphIncarnation: 'inc-b' });
  assert.equal(m.ok, false);
  assert.equal(m.code, 'CURSOR_EPOCH_CHANGED', 'resync the lane first; a skip across stores would compare reused numbers');
  assert.equal(JSON.stringify(seat(dir2, A)), before, 'neither half moved');
});

test('#782 F9 a fast-forward never moves a cursor backwards', () => {
  const dir = behind();
  const p = svc.serveFor(dir, A); p.commit(); svc.ackFor(dir, A, p.ack_token);
  assert.equal(seat(dir, A).acked, 3, 'PRECONDITION: the lane is caught up');
  const r = svc.fastForwardFor(dir, A, { ...WHO, logHead: 1 });
  assert.equal(r.ok, true);
  assert.equal(seat(dir, A).acked, 3, 'a head below the cursor does not rewind it');
  assert.equal(seat(dir, A).fast_forward.to_seq, 3);
});

// ── the wire: POST /api/cursors/fast-forward (log-only server) ──
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

test('#782 W1 the wire: a fast-forward is 200 once, 409 again, 400 unexplained, 404 unknown; the pull after it is empty', { timeout: 60000 }, async () => {
  const eventDir = tmp();
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], conversations: [] }), env: { SCRUM_EVENT_LOG_DIR: eventDir } });
  const call = async (method, p, body) => {
    const r = await fetch(`${srv.baseUrl}${p}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, body: json };
  };
  try {
    assert.equal((await call('POST', '/api/cursors/register', { registrySeatId: 'ffwire.t' })).status, 200);
    assert.equal((await call('POST', '/api/cards', { title: 'owed', column: 'backlog' })).status, 201);
    const id = 'registry:ffwire.t';
    const pull = () => call('GET', `/api/cursors/pull?identity=${encodeURIComponent(id)}&via=v1`);
    assert.ok((await pull()).body.events.length >= 1, 'PRECONDITION: something owed');
    assert.equal((await call('POST', '/api/cursors/fast-forward', { identity: id, by: 'ursa' })).status, 400, 'no why');
    assert.equal((await call('POST', '/api/cursors/fast-forward', { identity: 'registry:nobody.x', by: 'ursa', why: 'w' })).status, 404);
    const ok = await call('POST', '/api/cursors/fast-forward', { identity: id, by: 'ursa', why: 'never pulled' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.fast_forward.by, 'ursa');
    const after = await pull();
    assert.deepEqual(after.body.events, [], 'nothing owed past the skip');
    assert.equal(after.body.envelope.fast_forward.to_seq, ok.body.fast_forward.to_seq, 'the pull shows the skip');
    const again = await call('POST', '/api/cursors/fast-forward', { identity: id, by: 'ursa', why: 'again' });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'ALREADY_FAST_FORWARDED');
  } finally { await srv.stop(); }
});
