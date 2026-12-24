/**
 * #2633 — a check that cannot change in a minute does not run every minute.
 *
 * The MCP tick asks for a fresh /api/checks pass every 60 s. Measured 2026-12-24 17:46–18:46Z, two of the pass's reads
 * were 7.9% of all graph time between them: the standing check `unregistered-kinds` (4.3%) and one card check on a card
 * Done since September (3.6%). The product owner's ruling on the card:
 *   - `unregistered-kinds` runs every 5 minutes (its emitter still tells a writer while the work is fresh);
 *   - every check on a Done card runs once a day (nothing reads a card check faster than a seat asking by hand);
 *   - a reused row says how old it is; a restart runs everything on its first pass; ONLY A RESULT THAT HOLDS is reused,
 *     so a red, stale or errored row runs again on the next pass and a fix shows up within a minute;
 *   - a card that leaves Done goes back to every pass on the next one.
 *
 * ROWS:
 *   P1  the helper reuses a held row until its interval has passed, then runs it again
 *   P2  a row that did not hold is never reused
 *   P3  no interval ⇒ never reused; a key not seen in a pass is forgotten
 *   P4  what "holds" means: a card check only when `holds`; a standing check only with no error, not disabled, no rows
 *   I1  a Done card's holding check is reused (marked, aged), while the SAME check on a Backlog card re-runs and turns
 *       stale. CONTROL: the Backlog twin turning stale proves the board really changed under the reused row
 *   I2  a Done card's check that is stale runs again on the next pass, and its fix shows at once
 *   I3  a card moved out of Done runs its check on the very next pass
 *   I4  an edited check on a Done card runs at once (the reuse is keyed by the check's own text)
 *   I5  `unregistered-kinds` is reused on the next pass while it holds
 *   I6  after a restart, the first pass reuses nothing
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { makeCheckReuse, DONE_CARD_CHECK_EVERY_MS, cardCheckHolds, standingCheckHolds } from '../core/check-cadence.mjs';

// ── pure ─────────────────────────────────────────────────────────────────────────────────────────────────────────

test('#2633 P1 a held row is reused until its interval has passed, then runs again', () => {
  const r = makeCheckReuse();
  const t0 = Date.parse('2026-12-24T00:00:00Z');
  r.begin();
  assert.equal(r.take('k', 300_000, t0), null, 'nothing to reuse on the first pass');
  r.keep('k', { claim: 'x', status: 'holds', ms: 40 }, true, t0);
  r.end();

  r.begin();
  const got = r.take('k', 300_000, t0 + 299_999);
  assert.ok(got, 'inside the interval the held row is reused');
  assert.equal(got.reused, true);
  assert.equal(got.ageMs, 299_999, 'it says how old it is');
  assert.equal(got.evaluatedAt, '2026-12-24T00:00:00.000Z', 'and when it was really evaluated');
  assert.equal(got.ms, 0, 'this pass spent nothing on it');
  assert.equal(got.ranMs, 40, 'the last real run\'s price is kept beside it');
  r.end();

  r.begin();
  assert.equal(r.take('k', 300_000, t0 + 300_000), null, 'at the interval it runs again');
  r.end();
});

test('#2633 P2 a row that did not hold is never reused', () => {
  const r = makeCheckReuse();
  r.begin();
  r.keep('k', { status: 'stale' }, false, 0);
  r.end();
  r.begin();
  assert.equal(r.take('k', DONE_CARD_CHECK_EVERY_MS, 1), null);
  r.end();
});

test('#2633 P3 no interval is never reused, and a key not seen in a pass is forgotten', () => {
  const r = makeCheckReuse();
  r.begin(); r.keep('a', { status: 'holds' }, true, 0); r.keep('b', { status: 'holds' }, true, 0); r.end();
  r.begin();
  assert.equal(r.take('a', 0, 1), null, 'interval 0 ⇒ always runs');
  r.end();   // neither 'a' nor 'b' was reused or kept in this pass
  r.begin();
  assert.equal(r.take('b', 300_000, 2), null, 'a key the last pass did not carry is gone');
  r.end();
});

test('#2633 P4 only a holding result counts as holding', () => {
  assert.equal(cardCheckHolds({ status: 'holds' }), true);
  for (const status of ['stale', 'error']) assert.equal(cardCheckHolds({ status }), false, `a card check that is ${status}`);
  assert.equal(standingCheckHolds({ rows: [] }), true, 'ran, found nothing');
  assert.equal(standingCheckHolds({ rows: [{ type: 'scrum:Widget' }] }), false, 'a standing check with rows is failing');
  assert.equal(standingCheckHolds({ rows: [], error: 'boom' }), false, 'errored');
  assert.equal(standingCheckHolds({ disabled: true, reason: 'off' }), false, 'disabled');
  assert.equal(standingCheckHolds({}), false, 'no rows at all is not a clean run');
});

// ── against a real REST server ───────────────────────────────────────────────────────────────────────────────────

const json = async (res) => { const b = await res.json(); assert.ok(res.status < 300, `${res.status} ${JSON.stringify(b).slice(0, 300)}`); return b; };
const create = (s, body) => fetch(`${s.baseUrl}/api/cards`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ by: 'ada', ...body }),
}).then(json);
const patch = (s, id, body) => fetch(`${s.baseUrl}/api/cards/${id}`, {
  method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ by: 'ada', ...body }),
}).then(json);
const fresh = (s) => fetch(`${s.baseUrl}/api/checks?fresh=1`).then(json);
const rowOf = (body, shortId) => {
  const r = (body.results || []).find((x) => String(x.shortId) === String(shortId));
  assert.ok(r, `card ${shortId} is in results`);
  return r.checks[0];
};

// Holds until a card titled MARK exists; any card write can flip it.
const MARK = 'cadence-2633-mark';
const ABSENT = { claim: 'the marker card does not exist yet', ask: `ASK { ?c schema:name "${MARK}" }`, expect: false };
const PRESENT = { claim: 'the marker card exists', ask: `ASK { ?c schema:name "${MARK}" }`, expect: true };

test('#2633 I1–I4 Done-card checks: reuse only what holds, and never past a change to the card or the check', async () => {
  // Seeded straight into Done: the Done gate (a non-builder's demonstration) is not what this test is about.
  const ts = '2026-12-24T00:00:00.000Z';
  const card = (shortId, column, checks) => ({
    id: `c${shortId}`, shortId: String(shortId), title: `Card ${shortId}`, description: '', type: 'task', labels: [], assignees: [],
    column, order: shortId, createdAt: ts, updatedAt: ts, relationships: { relatedTo: [], blockedBy: [] },
    claimedBy: null, claimedAt: null, checks,
  });
  const s = await startRestServer({ board: makeBoardFixture({ cards: [card(1, 'done', [ABSENT]), card(2, 'backlog', [ABSENT]), card(3, 'done', [PRESENT])] }) });
  try {
    const done = { shortId: '1' }, open = { shortId: '2' }, doneStale = { shortId: '3' };
    const p1 = await fresh(s);
    assert.equal(rowOf(p1, done.shortId).status, 'holds');
    assert.equal(rowOf(p1, done.shortId).reused, undefined, 'first sighting: it ran');
    assert.equal(rowOf(p1, doneStale.shortId).status, 'stale');

    await create(s, { title: MARK });
    const p2 = await fresh(s);
    // CONTROL: the board really changed — the same ASK on a Backlog card re-ran and now fails.
    assert.equal(rowOf(p2, open.shortId).status, 'stale', 'control: the Backlog twin re-ran and saw the marker');
    assert.equal(rowOf(p2, open.shortId).reused, undefined);
    // I1 — the Done card's held row was reused, and says so.
    const d = rowOf(p2, done.shortId);
    assert.equal(d.status, 'holds');
    assert.equal(d.reused, true, 'the Done card\'s holding check was reused');
    assert.equal(typeof d.ageMs, 'number');
    assert.ok(Date.parse(d.evaluatedAt) <= Date.parse(p2.evaluatedAt), 'its evaluatedAt is the earlier run\'s');
    // I2 — the stale Done-card check ran again, so its fix shows at once.
    assert.equal(rowOf(p2, doneStale.shortId).status, 'holds', 'a red Done-card check re-ran and shows the fix');
    assert.equal(rowOf(p2, doneStale.shortId).reused, undefined);
    assert.ok(p2.reusedChecks >= 1, 'the pass counts what it reused');

    // I4 — an edited check runs at once.
    const edited = { ...ABSENT, claim: 'the marker card does not exist yet (reworded)' };
    await patch(s, done.shortId, { checks: [edited], ifVersion: (await (await fetch(`${s.baseUrl}/api/cards/${done.shortId}`)).json()).version ?? 0 });   // a seeded card carries no version yet
    const p3 = await fresh(s);
    assert.equal(rowOf(p3, done.shortId).reused, undefined, 'an edited check is a new check');
    assert.equal(rowOf(p3, done.shortId).status, 'stale', 'and it saw the marker');

    // I3 — out of Done ⇒ runs on the next pass. Put a holding check back, let it be reused once, then move the card.
    // card 3 is still Done; PRESENT has held since p2, so p3 kept it
    const p4 = await fresh(s);
    assert.equal(rowOf(p4, doneStale.shortId).reused, true, 'precondition: reused while Done');
    await patch(s, doneStale.shortId, { column: 'backlog' });
    const p5 = await fresh(s);
    assert.equal(rowOf(p5, doneStale.shortId).reused, undefined, 'a card that left Done ran its check on the next pass');
  } finally {
    await s.stop();
  }
});

test('#2633 I5–I6 unregistered-kinds is reused while it holds, and a restart reuses nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cadence-2633-'));
  const boardFile = path.join(dir, 'board-data.json');
  fs.writeFileSync(boardFile, JSON.stringify(makeBoardFixture(), null, 2));
  try {
    let s = await startRestServer({ boardFile });
    let restarted = false;
    try {
      const a = await fresh(s);
      const k1 = a.standing.find((c) => c.id === 'unregistered-kinds');
      assert.ok(k1 && !k1.error, `the check ran: ${k1?.error}`);
      assert.equal(k1.rows.length, 0, 'precondition: the fixture has no unregistered kind, so the check holds');
      assert.equal(k1.reused, undefined, 'first pass: it ran');
      const b = await fresh(s);
      const k2 = b.standing.find((c) => c.id === 'unregistered-kinds');
      assert.equal(k2.reused, true, 'I5: the next pass inside 5 minutes reused it');
      assert.equal(typeof k2.ageMs, 'number');
      // CONTROL for the reuse: a check with no interval still ran on that pass.
      assert.equal(b.standing.find((c) => c.id === 'phantom-block').reused, undefined, 'control: an every-pass check ran');

      await s.stop();
      restarted = true;
      s = await startRestServer({ boardFile });
      const c = await fresh(s);
      assert.equal(c.standing.find((x) => x.id === 'unregistered-kinds').reused, undefined, 'I6: the first pass after a restart ran it');
      assert.equal(c.reusedChecks, 0, 'I6: and reused nothing at all');
    } finally {
      await s.stop();
      void restarted;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
