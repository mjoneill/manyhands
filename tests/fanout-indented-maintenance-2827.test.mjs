/**
 * #2827 — an indented `MAINTENANCE:` announcement is still a declaration.
 * The pattern was built in a template literal with `\s`, which collapses to a
 * literal `s`, so a line starting with spaces before the marker was missed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { maintenanceFrom, MAINTENANCE_MARKER } from '../scripts/fanout-decide.mjs';

const MIN = 60_000;
const T0 = 1_757_060_000_000;
const iso = (ms) => new Date(ms).toISOString();
const post = (body, at, by = 'sender') => ({ kind: 'conversation', op: 'post', by, at, title: body });

test('#2827 an indented announcement is recognised inside the window', () => {
  const changes = [post(`  ${MAINTENANCE_MARKER} restart in a moment`, iso(T0 - 2 * MIN))];
  const m = maintenanceFrom(changes, { now: T0, windowMs: 10 * MIN });
  assert.ok(m, 'spaces before the marker do not hide the declaration');
  assert.equal(m.text, `  ${MAINTENANCE_MARKER} restart in a moment`);
});

test('#2827 control: the unindented announcement is still recognised', () => {
  const changes = [post(`${MAINTENANCE_MARKER} restart in a moment`, iso(T0 - 2 * MIN))];
  const m = maintenanceFrom(changes, { now: T0, windowMs: 10 * MIN });
  assert.ok(m, 'an unindented declaration is still recognised');
  assert.equal(m.text, `${MAINTENANCE_MARKER} restart in a moment`);
});

test('#2827 control: a quotation inside prose is still not a declaration', () => {
  const changes = [
    post(`Someone wrote "${MAINTENANCE_MARKER} restart in a moment" in the room.`, iso(T0 - 2 * MIN)),
    post(`  discuss: ${MAINTENANCE_MARKER} is just a token`, iso(T0 - 2 * MIN)),
  ];
  assert.equal(maintenanceFrom(changes, { now: T0, windowMs: 10 * MIN }), null,
    'the marker must be the first thing on its line, not a quotation inside prose');
});
