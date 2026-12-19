/**
 * #2443 — slice 2 of #2442 (Living Proof): a bug card's Done needs a regression row that was RED at the fix's parent
 * and GREEN at the fix, or a recorded reason it has none. This file holds the pure gate check, `regressionRow`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { regressionRow } from '../core/regression-row.mjs';

const FIX = 'a'.repeat(40);
const PARENT = 'b'.repeat(40);
const bug = (over = {}) => ({ type: 'bug', implementedBy: [FIX], ...over });
const proven = { file: 'tests/x.test.mjs', row: '#9 R1 the bug stays fixed', red: PARENT, green: FIX, provenAt: '2026-12-19T13:00:00Z', provenBy: 'p' };
// The served tree's scripts/regression-rows.json, as the server hands it to the check: the rows push-main keeps running.
const LISTED = { listed: new Set([`${proven.file}\u0000${proven.row}`]) };

test('#2443 G1 a bug with a landed fix and no regression record is held, and the remedy names the proof script', () => {
  const out = regressionRow(bug());
  assert.equal(out.length, 1);
  assert.equal(out[0].check, 'regression-row');
  assert.match(out[0].remedy, /scripts\/regression-proof\.mjs/);
  assert.match(out[0].remedy, /none/, 'and names the recorded escape');
});

test('#2443 G2 CONTROL: a proven row whose green is one of the fix commits passes', () => {
  assert.deepEqual(regressionRow(bug({ regression: proven }), LISTED), []);
});

test('#2443 G3 only BUG cards with a fix are checked: a feature, or a bug with no implementedBy, is not held', () => {
  assert.deepEqual(regressionRow({ type: 'feature', implementedBy: [FIX] }), []);
  assert.deepEqual(regressionRow(bug({ implementedBy: [] })), []);
  assert.deepEqual(regressionRow({ type: 'bug' }), []);
});

test('#2443 G4 a record that cannot be a proof is held: red = green, green not among the fixes, a short sha, a missing row', () => {
  for (const [label, r] of [
    ['red = green', { ...proven, red: FIX }],
    ['green is not a fix of this card', { ...proven, green: 'c'.repeat(40) }],
    ['short sha', { ...proven, red: 'bbbbbbb' }],
    ['no row name', { ...proven, row: '' }],
    ['no file', { ...proven, file: undefined }],
  ]) {
    const out = regressionRow(bug({ regression: r }), LISTED);
    assert.equal(out.length, 1, label);
    assert.equal(out[0].check, 'regression-row', label);
  }
});

test('#2443 G5 the recorded escape passes only with a reason AND a recorder; a bare or blank one is held', () => {
  assert.deepEqual(regressionRow(bug({ regression: { none: 'outside cause: a provider outage', recordedBy: 'w', recordedAt: '2026-12-19T13:00:00Z' } })), []);
  assert.equal(regressionRow(bug({ regression: { none: '   ', recordedBy: 'w', recordedAt: 't' } })).length, 1, 'blank reason');
  assert.equal(regressionRow(bug({ regression: { none: 'a reason' } })).length, 1, 'no recorder: the server never stamped it');
});

test('#2443 G6 the why names what is wrong with the record, so the mover knows which half to redo', () => {
  assert.match(regressionRow(bug({ regression: { ...proven, red: FIX } }), LISTED)[0].why, /red.*green|same commit/i);
  assert.match(regressionRow(bug({ regression: { ...proven, green: 'c'.repeat(40) } }), LISTED)[0].why, /implementedBy/);
});

test('#2443 G7 a well-formed proof whose row is NOT in the served regression list is held: a typed record cannot skip the registry', () => {
  const out = regressionRow(bug({ regression: proven }), { listed: new Set() });
  assert.equal(out.length, 1);
  assert.match(out[0].why, /regression-rows\.json/);
  assert.match(out[0].remedy, /regression-proof\.mjs/);
});

test('#2443 G8 FAILS CLOSED: when the served list could not be read, a proof is held, saying so; the none escape still works', () => {
  const out = regressionRow(bug({ regression: proven }), { listed: null, listWhy: 'scripts/regression-rows.json does not parse' });
  assert.equal(out.length, 1);
  assert.match(out[0].why, /could not be read|does not parse/);
  assert.deepEqual(regressionRow(bug({ regression: { none: 'outside cause', recordedBy: 'w', recordedAt: 't' } }), { listed: null }), [],
    'a recorded reason needs no registry');
});
