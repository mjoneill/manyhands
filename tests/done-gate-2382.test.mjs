/**
 * #2382 (slice 1 of #2442) — the Done gate.
 *
 * Entering Done requires a recorded non-builder demonstration: a kind: review or
 * witness blocker cleared with an object by a seat that is not a builder. A
 * structured acceptance condition with no evidence also holds the card. All
 * cards, prose or structured, hit the demonstration check; a recorded
 * `doneWithout: { demonstration: "<reason>" }` is the visible escape.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { patchWithVersion } from './helpers/versioned-patch.mjs';
import { doneGateRefusal } from '../core/done-gate.mjs';

const api = async (baseUrl, method, path, body) => {
  const res = await fetch(`${baseUrl}${path}`, {
    method, headers: { 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const t = await res.text();
  return { status: res.status, body: t ? JSON.parse(t) : null };
};

const board = () => makeBoardFixture({
  cards: [
    { id: 'dg-1', shortId: 1, title: 'a task with prose Done-when', description: '', type: 'task',
      labels: [], assignees: [], column: 'planned', order: 1, createdAt: '2026-12-19T00:00:00.000Z',
      relationships: {} },
    { id: 'dg-2', shortId: 2, title: 'a card with structured conditions', description: '', type: 'task',
      labels: [], assignees: [], column: 'planned', order: 2, createdAt: '2026-12-19T00:00:00.000Z',
      acceptance: [
        { condition: 'clause one has evidence', evidence: ['11111111-2222-3333-4444-555555555555'] },
        { condition: 'clause two is empty', evidence: [] },
      ], relationships: {} },
  ],
  nextShortId: 3,
});

test('#2382 a prose-only card cannot enter Done without a recorded demonstration', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const r = await patchWithVersion(s.baseUrl, 1, { column: 'done', by: 'ada' });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'DONE_HELD');
    assert.ok(r.body.missing.some((m) => m.check === 'demonstration'));
    const fresh = await api(s.baseUrl, 'GET', '/api/cards/1');
    assert.equal(fresh.body.column, 'planned', 'the refused move wrote nothing');
  } finally { await s.stop(); }
});

test('#2382 a cleared review/witness blocker with object, recorded by a non-builder, passes; the mover may be the witness', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const claim = await api(s.baseUrl, 'POST', '/api/cards/1/claim', { by: 'ada' });
    assert.equal(claim.status, 200, JSON.stringify(claim.body));
    const r = await patchWithVersion(s.baseUrl, 1, {
      blockers: [{ anyHuman: true, kind: 'witness', status: 'cleared', object: 'a'.repeat(40), note: 'saw it live' }],
      column: 'done', by: 'di',
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const fresh = await api(s.baseUrl, 'GET', '/api/cards/1');
    assert.equal(fresh.body.column, 'done');
    assert.equal(fresh.body.blockers[0].recordedBy, 'di');
  } finally { await s.stop(); }
});

test('#2382 a builder recording the clearing does not count as a demonstration', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await patchWithVersion(s.baseUrl, 1, { column: 'in-progress', by: 'ada' });
    // Claim as the builder, release, then let the builder clear the witness blocker as the mover.
    await api(s.baseUrl, 'POST', '/api/cards/1/claim', { by: 'ada' });
    const rel = await api(s.baseUrl, 'DELETE', '/api/cards/1/claim', { by: 'ada' });
    assert.equal(rel.status, 200, JSON.stringify(rel.body));
    const before = await api(s.baseUrl, 'GET', '/api/cards/1');
    assert.deepEqual(before.body.builtBy, ['ada'], 'release does not clear the builder history');
    const r = await patchWithVersion(s.baseUrl, 1, {
      // #2596 — ada clears her own named check, so the refusal under test is the Done gate's.
      blockers: [{ person: 'ada', kind: 'witness', status: 'cleared', object: 'b'.repeat(40) }],
      column: 'done', by: 'ada',
    });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'DONE_HELD');
    assert.ok(r.body.missing.some((m) => m.check === 'demonstration'));
  } finally { await s.stop(); }
});

test('#2382 a structured condition with empty evidence holds Done, even with a demonstration', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const r = await patchWithVersion(s.baseUrl, 2, {
      blockers: [{ anyHuman: true, kind: 'review', status: 'cleared', object: '2' }],
      column: 'done', by: 'bo',
    });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'DONE_HELD');
    assert.ok(r.body.missing.some((m) => m.check === 'acceptance-evidence' && /clause two is empty/.test(m.why)));
  } finally { await s.stop(); }
});

test('#2382 acceptance evidence alone is not a demonstration (it has no recorder)', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const r = await patchWithVersion(s.baseUrl, 2, {
      acceptance: [
        { condition: 'clause one has evidence', evidence: ['11111111-2222-3333-4444-555555555555'] },
        { condition: 'clause two has evidence', evidence: ['22222222-3333-4444-5555-666666666666'] },
      ],
      column: 'done', by: 'bo',
    });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.ok(r.body.missing.some((m) => m.check === 'demonstration'));
  } finally { await s.stop(); }
});

test('#2382 doneWithout is the recorded escape; it is stored and projected with its reason', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const r = await patchWithVersion(s.baseUrl, 1, {
      column: 'done', by: 'ada', doneWithout: { demonstration: 'no live demonstration for this test fixture' },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const fresh = await api(s.baseUrl, 'GET', '/api/cards/1');
    assert.equal(fresh.body.doneWithout.demonstration, 'no live demonstration for this test fixture');
    assert.equal(fresh.body.doneWithout.recordedBy, 'ada', 'the server stamps who chose the escape');
    assert.ok(fresh.body.doneWithout.recordedAt, 'and when');
    const q = await api(s.baseUrl, 'POST', '/api/graph', {
      query: 'SELECT ?reason WHERE { ?c schema:identifier "1" ; scrum:doneWithoutDemonstration ?reason }',
    });
    assert.equal(q.status, 200, JSON.stringify(q.body));
    assert.deepEqual(q.body.rows, [{ reason: 'no live demonstration for this test fixture' }]);
    const q2 = await api(s.baseUrl, 'POST', '/api/graph', {
      query: 'SELECT ?by ?at WHERE { ?c schema:identifier "1" ; scrum:doneWithoutRecordedBy ?by ; scrum:doneWithoutRecordedAt ?at }',
    });
    assert.equal(q2.status, 200, JSON.stringify(q2.body));
    assert.equal(q2.body.rows.length, 1);
    assert.match(String(q2.body.rows[0].by), /ada/);
    assert.ok(q2.body.rows[0].at);
  } finally { await s.stop(); }
});

test('#2382 same-write clear + Done passes; the gate sees the composed blockers', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await api(s.baseUrl, 'POST', '/api/cards/1/claim', { by: 'ada' });
    const open = await patchWithVersion(s.baseUrl, 1, {
      blockers: [{ anyHuman: true, kind: 'witness', status: 'open' }], by: 'ada',
    });
    assert.equal(open.status, 200, JSON.stringify(open.body));
    const r = await patchWithVersion(s.baseUrl, 1, {
      blockers: [{ anyHuman: true, kind: 'witness', status: 'cleared', object: 'c'.repeat(40) }],
      column: 'done', by: 'cy',
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const fresh = await api(s.baseUrl, 'GET', '/api/cards/1');
    assert.equal(fresh.body.column, 'done');
    assert.equal(fresh.body.blockers[0].recordedBy, 'cy');
  } finally { await s.stop(); }
});

test('#2382 an unclaimed card refuses a mover who records the sighting herself; another seat can record it', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const before = await api(s.baseUrl, 'GET', '/api/cards/1');
    const self = await patchWithVersion(s.baseUrl, 1, {
      blockers: [{ anyHuman: true, kind: 'witness', status: 'cleared', object: 'd'.repeat(40) }],
      column: 'done', by: 'ada',
    });
    assert.equal(self.status, 409, JSON.stringify(self.body));
    // #2488 — a check IS on the card, recorded by the mover: the refusal says so, never that nobody but the builder cleared one.
    assert.match(JSON.stringify(self.body), /recorded by ada/, 'the refusal names the seat that recorded it');
    assert.doesNotMatch(JSON.stringify(self.body), /nobody other than the builder/, 'the old words are gone');
    const after = await api(s.baseUrl, 'GET', '/api/cards/1');
    assert.equal(after.body.column, before.body.column, 'the refused move left the column');
    assert.deepEqual(after.body.blockers, before.body.blockers, 'and the blockers');
    assert.equal(after.body.version, before.body.version, 'and the version');
    // a different seat records the sighting, so the mover may be another seat
    await patchWithVersion(s.baseUrl, 1, {
      blockers: [{ anyHuman: true, kind: 'witness', status: 'cleared', object: 'e'.repeat(40) }], by: 'bo',
    });
    const moved = await patchWithVersion(s.baseUrl, 1, { column: 'done', by: 'cy' });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
  } finally { await s.stop(); }
});

test('#2382 doneWithout is cleared on leaving Done; a reopen must record a fresh reason', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const first = await patchWithVersion(s.baseUrl, 1, {
      column: 'done', by: 'ada', doneWithout: { demonstration: 'first close, outside cause' },
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const out = await patchWithVersion(s.baseUrl, 1, { column: 'in-progress', by: 'bo' });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    const fresh = await api(s.baseUrl, 'GET', '/api/cards/1');
    assert.equal(fresh.body.doneWithout, undefined, 'leaving Done clears the escape');
    const again = await patchWithVersion(s.baseUrl, 1, { column: 'done', by: 'cy' });
    assert.equal(again.status, 409, JSON.stringify(again.body));
    assert.equal(again.body.code, 'DONE_HELD');
    assert.ok(again.body.missing.some((m) => m.check === 'demonstration'));
  } finally { await s.stop(); }
});

test('#2382 create-born-Done with doneWithout is allowed and stamped with its creator', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const r = await api(s.baseUrl, 'POST', '/api/cards', {
      title: 'born done with an escape', column: 'done', createdBy: 'ada',
      doneWithout: { demonstration: 'no live demo for fixture' },
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const fresh = await api(s.baseUrl, 'GET', `/api/cards/${r.body.shortId}`);
    assert.equal(fresh.body.doneWithout.recordedBy, 'ada');
    assert.ok(fresh.body.doneWithout.recordedAt);
  } finally { await s.stop(); }
});

test('#2382 unit: combined refusal lists all checks; kinded-only keeps the old code', () => {
  const card = {
    claimedBy: 'ada', acceptance: [{ condition: 'c', evidence: [] }],
    blockers: [{ anyHuman: true, kind: 'review', status: 'open' }],
  };
  const r = doneGateRefusal(card, { by: 'bo' });
  assert.equal(r.code, 'DONE_HELD');
  assert.ok(r.missing.some((m) => m.check === 'kinded-blocker'));
  assert.ok(r.missing.some((m) => m.check === 'acceptance-evidence'));
  assert.ok(r.missing.some((m) => m.check === 'demonstration'));
  const k = doneGateRefusal({ blockers: [{ anyHuman: true, kind: 'decision', status: 'open' }],
    doneWithout: { demonstration: 'unit fixture' } }, { by: 'bo' });
  assert.equal(k.code, 'DONE_HELD_BY_BLOCKER');
  assert.match(k.message, /still waiting on any human \(decision\)/);
});

// #2488 — when the mover recorded the only check and no builder is on record, the refusal names the seat and the real reason.
test('#2488 unit: a mover that recorded the only check is told the mover recorded it, not that nobody else did', () => {
  const card = {
    blockers: [{ anyHuman: true, kind: 'witness', status: 'cleared', object: 'd'.repeat(40), recordedBy: 'ada' }],
  };
  const r = doneGateRefusal(card, { by: 'ada' });
  assert.equal(r.code, 'DONE_HELD');
  const demo = r.missing.find((m) => m.check === 'demonstration');
  assert.match(demo.why, /recorded by ada/, 'the item names the seat that recorded the check');
  assert.match(demo.why, /no builder is recorded/, 'and says why the same seat cannot move it');
  assert.match(demo.remedy, /record it without the move/, 'the remedy is to record without the move');
  assert.doesNotMatch(JSON.stringify(r), /nobody other than the builder/, 'the misleading words are gone');
});

test('#2488 unit: no cleared check at all keeps the old words, including Builder unknown', () => {
  const r = doneGateRefusal({ blockers: [{ anyHuman: true, kind: 'witness', status: 'open' }] }, { by: 'ada' });
  assert.equal(r.code, 'DONE_HELD');
  const demo = r.missing.find((m) => m.check === 'demonstration');
  assert.match(demo.why, /nobody other than the builder/, 'the old sentence stands when no check was recorded');
  assert.match(demo.why, /Builder unknown/, 'and still names the unknown builder');
});
