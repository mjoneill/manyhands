// #2530 item 5 — a cursor identity of "__proto__", "constructor" or "prototype" is an ordinary name: it gets its own
// cursor and changes nothing on any other object. The identity comes from the caller (an MCP lane's registered seat id,
// or a bearer seat), so the store must not let a name reach Object.prototype.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadCursors, saveCursors, registerSeat, recordServed, recordInbound, cursorFor } from '../core/cursors.mjs';
import { registerFor, noteInbound } from '../core/cursor-service.mjs';

const FIELDS = ['acked', 'served', 'last_inbound_at', 'last_inbound_seq', 'registered_at', 'graph_acked', 'graph_epoch', 'graph_incarnation'];
const NAMES = ['__proto__', 'constructor', 'prototype'];

/** What a stray write would have put on every object; removed again so one red row cannot poison the next. */
function polluted() {
  const found = FIELDS.filter((f) => Object.prototype.hasOwnProperty.call(Object.prototype, f) || ({})[f] !== undefined);
  for (const f of FIELDS) delete Object.prototype[f];
  return found;
}
const tmpDir = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cur2530-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('#2530 item 5 C1 the cursor service: a lane named __proto__, constructor or prototype gets its own cursor and touches no other object', (t) => {
  for (const name of NAMES) {
    const dir = tmpDir(t);
    try {
      registerFor(dir, name, { now: '2026-12-22T00:00:00.000Z' });
      noteInbound(dir, name, { now: '2026-12-22T00:00:01.000Z' });
      noteInbound(dir, name, { now: '2026-12-22T00:00:02.000Z' });
    } finally {
      assert.deepEqual(polluted(), [], `"${name}": no field landed on Object.prototype`);
    }
    const state = loadCursors(dir);
    assert.ok(Object.prototype.hasOwnProperty.call(state.seats, name), `"${name}": the lane is stored under its own name`);
    assert.equal(state.seats[name].last_inbound_at, '2026-12-22T00:00:02.000Z', `"${name}": and its inbound time is its own`);
    assert.equal(typeof cursorFor(state, name), 'number', `"${name}": it has a cursor`);
  }
  // CONTROL: an ordinary name behaves exactly as before
  const dir = tmpDir(t);
  registerFor(dir, 'ada', { now: '2026-12-22T00:00:00.000Z' });
  noteInbound(dir, 'ada', { now: '2026-12-22T00:00:03.000Z' });
  assert.equal(loadCursors(dir).seats.ada.last_inbound_at, '2026-12-22T00:00:03.000Z', 'CONTROL: an ordinary lane records its inbound time');
  assert.deepEqual(polluted(), []);
});

test('#2530 item 5 C2 the cursor store on its own: record and reload a __proto__ lane, with no stray field anywhere', (t) => {
  const dir = tmpDir(t);
  const state = loadCursors(dir);
  try {
    registerSeat(state, '__proto__', 5, { now: 'a' });
    recordServed(state, '__proto__', 9);
    recordInbound(state, '__proto__', 9, { now: 'b' });
    recordInbound(state, 'constructor', 9, { now: 'c' });   // never registered: the record path creates it
  } finally {
    assert.deepEqual(polluted(), [], 'no field landed on Object.prototype');
  }
  saveCursors(dir, state);
  const back = loadCursors(dir);
  assert.equal(back.seats['__proto__']?.served, 9, 'the __proto__ lane survives a save and a load with its own served mark');
  assert.equal(back.seats.constructor?.last_inbound_at, 'c', 'and so does a lane named constructor');
  assert.deepEqual(polluted(), [], 'loading it back puts nothing on Object.prototype either');
});
