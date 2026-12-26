/**
 * #2676 — HOW FAR BACK THE ASKS GO (the PO's rule on the card): to the guest's last turn or seven days, whichever is
 * further back, and never before the day this was switched on for the guest.
 *
 *   A1  A GUEST WHO WOKE A MINUTE AGO still gets seven days: the window does not jump to its last turn (if it
 *       did, a list that did not fit would never drain, and the page would still look right).
 *   A2  A GAP LONGER THAN SEVEN DAYS goes back to the last turn.
 *   A3  NEVER BEFORE THE SWITCH-ON DAY: the floor is that day's start (UTC), and it wins over both.
 *   A4  THE SWITCH-ON DAY IS NOTED ONCE: the first wake that holds the lookup records its day; later wakes keep it; a
 *       wake without the lookup records nothing.
 *
 * Synthetic seats only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asksWindow, asksSwitchedOn } from '../core/guest-chat.mjs';

const NOW = '2026-12-26T17:00:00.000Z';
const DAY = 864e5;
const ago = (ms) => new Date(Date.parse(NOW) - ms).toISOString();

test('A1 a guest who woke a minute ago still gets seven days', () => {
  assert.equal(asksWindow({ now: NOW, lastTurnAt: ago(60e3), switchedOn: '2026-12-01T00:00:00.000Z' }), ago(7 * DAY));
  assert.equal(asksWindow({ now: NOW, lastTurnAt: null, switchedOn: null }), ago(7 * DAY), 'no turn on record: seven days');
});

test('A2 a gap longer than seven days goes back to the last turn', () => {
  assert.equal(asksWindow({ now: NOW, lastTurnAt: ago(10 * DAY), switchedOn: '2026-12-01T00:00:00.000Z' }), ago(10 * DAY));
});

test('A3 never before the switch-on day', () => {
  assert.equal(asksWindow({ now: NOW, lastTurnAt: ago(10 * DAY), switchedOn: '2026-12-24T00:00:00.000Z' }), '2026-12-24T00:00:00.000Z');
  assert.equal(asksWindow({ now: NOW, lastTurnAt: ago(60e3), switchedOn: '2026-12-26T00:00:00.000Z' }), '2026-12-26T00:00:00.000Z');
});

test('A4 the switch-on day is noted once, from the first wake that holds the lookup', () => {
  assert.equal(asksSwitchedOn({ prev: null, holdsLookup: true, now: NOW }), '2026-12-26T00:00:00.000Z', 'that day\'s start, UTC');
  assert.equal(asksSwitchedOn({ prev: '2026-12-20T00:00:00.000Z', holdsLookup: true, now: NOW }), '2026-12-20T00:00:00.000Z', 'kept');
  assert.equal(asksSwitchedOn({ prev: null, holdsLookup: false, now: NOW }), null, 'not switched on: nothing noted');
  assert.equal(asksSwitchedOn({ prev: 'not a date', holdsLookup: true, now: NOW }), '2026-12-26T00:00:00.000Z', 'an unreadable note is replaced');
});
