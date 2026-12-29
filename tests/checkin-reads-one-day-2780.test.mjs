/**
 * #2780 — a caller's check-in must not read the whole change log. Its answer says when the oldest event after the lane's
 * bookmark was recorded; finding that used to parse every day after the bookmark, each time, and every day there is the
 * first time after a start (2.7 s of a 769 MB log, with every other caller waiting).
 *
 *   R1  THE SAME ANSWER as reading the log, for every bookmark: over empty days, torn lines and numbers that are missing.
 *   R2  THE FIRST CHECK-IN after a start parses about one day, however many there are.
 *   R3  THE NEXT ONE parses no day at all, also after the log has grown, and still tells the lag as it is.
 *   R4  WHAT IS REMEMBERED IS CHECKED: a day pruned or rewritten since is read again.
 *   R5  NOBODY'S BOOKMARK MOVES.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { firstEventAfter, readEvents } from '../core/event-log.mjs';
import { noteInbound } from '../core/cursor-service.mjs';
import { loadCursors, saveCursors } from '../core/cursors.mjs';

const DAYS = 30; const PER_DAY = 40;
const day = (d) => new Date(Date.UTC(2026, 0, 1 + d)).toISOString().slice(0, 10);
const file = (dir, d) => path.join(dir, `events-${day(d)}.jsonl`);
const event = (seq, d, n = 0) => JSON.stringify({ seq, op: 'create', entity: { kind: 'card', id: `c${seq}` }, actor: 'someone', state: { title: 'harbor' }, recorded_at: `${day(d)}T10:${String(n).padStart(2, '0')}:00.000Z` });

/** A log of DAYS days. `seqs(d)` are the numbers of one day; none is an empty file. */
function log(t, seqs = (d) => Array.from({ length: PER_DAY }, (_, i) => d * PER_DAY + i + 1)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin2780-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (let d = 0; d < DAYS; d++) fs.writeFileSync(file(dir, d), seqs(d).map((s, n) => `${event(s, d, n)}\n`).join(''));
  return dir;
}
/** How many of the log's lines were parsed while `fn` ran. */
function parsed(fn) {
  const real = JSON.parse; let lines = 0;
  JSON.parse = (text, ...a) => { const v = real(text, ...a); if (v && v.recorded_at && v.entity) lines++; return v; };
  try { return { value: fn(), lines }; } finally { JSON.parse = real; }
}
const lane = (dir, acked) => { const s = loadCursors(dir); s.seats.boat = { acked, served: null, last_inbound_seq: acked, registered_at: '2026-01-01T00:00:00.000Z' }; saveCursors(dir, s); };
const checkIn = (dir) => noteInbound(dir, 'boat', { now: '2026-02-01T00:00:00.000Z' }).envelope;
const byReading = (dir, seq) => { const e = readEvents(dir, { sinceSeq: seq, limit: 1 })[0]; return e ? [e.seq, e.recorded_at] : null; };
const found = (dir, seq) => { const e = firstEventAfter(dir, seq); return e ? [e.seq, e.recorded_at] : null; };

test('R1 THE SAME ANSWER as reading the log, for every bookmark', (t) => {
  const logs = {
    plain: log(t),
    'empty days': log(t, (d) => (d % 4 === 1 || d === 0 || d === DAYS - 1 ? [] : Array.from({ length: PER_DAY }, (_, i) => d * PER_DAY + i + 1))),
    'missing numbers': log(t, (d) => Array.from({ length: 10 }, (_, i) => d * PER_DAY + i * 3 + 7)),
    'an old start': log(t, (d) => Array.from({ length: 5 }, (_, i) => 5000 + d * 5 + i)),
  };
  const torn = log(t); for (const d of [0, 7, 8, DAYS - 1]) { const all = fs.readFileSync(file(torn, d), 'utf8').split('\n'); all[0] = '{"seq": 1, "torn'; all[5] = ''; all[39] = all[39].slice(0, 30); fs.writeFileSync(file(torn, d), all.join('\n')); }
  logs['torn lines'] = torn;
  for (const [name, dir] of Object.entries(logs)) {
    const top = DAYS * PER_DAY + 5;
    for (const base of name === 'an old start' ? [0, 4990] : [0]) for (let s = base; s <= base + top; s++) assert.deepEqual(found(dir, s), byReading(dir, s), `${name}, after ${s}`);
  }
  const none = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin2780-')); t.after(() => fs.rmSync(none, { recursive: true, force: true }));
  assert.equal(firstEventAfter(none, 0), null, 'a log with no days');
});

test('R2 THE FIRST CHECK-IN after a start parses about one day', (t) => {
  for (const acked of [3, 10 * PER_DAY, 17 * PER_DAY + 9, DAYS * PER_DAY - 1]) {
    const dir = log(t); lane(dir, acked);   // a folder this process has never read is what a start looks like
    const { value, lines } = parsed(() => checkIn(dir));
    assert.equal(value.oldest_unserved_at, byReading(dir, acked)[1], `after ${acked}`);
    assert.equal(value.lag, DAYS * PER_DAY - acked);
    assert.ok(lines <= 4 * PER_DAY, `${lines} of ${DAYS * PER_DAY} lines were parsed for a bookmark at ${acked}`);
  }
});

test('R3 THE NEXT ONE parses no day at all, and tells the lag as it is', (t) => {
  const dir = log(t); lane(dir, 5 * PER_DAY + 3); const first = checkIn(dir);
  const again = parsed(() => checkIn(dir));
  assert.equal(again.lines, 0); assert.deepEqual(again.value, first);
  fs.appendFileSync(file(dir, DAYS - 1), `${event(DAYS * PER_DAY + 1, DAYS - 1, 50)}\n`);
  const grown = parsed(() => checkIn(dir));
  assert.equal(grown.value.lag, first.lag + 1); assert.equal(grown.value.oldest_unserved_at, first.oldest_unserved_at);
  assert.ok(grown.lines <= PER_DAY + 1, `${grown.lines} lines: only today's, for its newest number`);
});

test('R4 WHAT IS REMEMBERED IS CHECKED', (t) => {
  const dir = log(t); const after = 5 * PER_DAY + 3; assert.deepEqual(found(dir, after), [after + 1, `${day(5)}T10:03:00.000Z`]);
  fs.writeFileSync(file(dir, 5), `${event(after + 9, 5, 12)}\n`);
  assert.deepEqual(found(dir, after), [after + 9, `${day(5)}T10:12:00.000Z`], 'a day rewritten shorter');
  fs.rmSync(file(dir, 5)); assert.deepEqual(found(dir, after), byReading(dir, after), 'a day pruned'); assert.equal(found(dir, after)[0], 6 * PER_DAY + 1);
  const whole = fs.readFileSync(file(dir, 6), 'utf8'); fs.writeFileSync(file(dir, 6), whole.replace(/T10:00:/, 'T11:00:')); fs.utimesSync(file(dir, 6), new Date(0), new Date(0));
  assert.equal(found(dir, after)[1], `${day(6)}T11:00:00.000Z`, 'a day rewritten at the same length');
});

test('R5 NOBODY’S BOOKMARK MOVES', (t) => {
  const dir = log(t); lane(dir, 77); for (let i = 0; i < 3; i++) checkIn(dir);
  const s = loadCursors(dir).seats.boat; assert.deepEqual([s.acked, s.served, s.last_inbound_seq], [77, null, DAYS * PER_DAY]);
});
