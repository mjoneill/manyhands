/**
 * #2730 — A MOVE INTO Done ENDS THE HOLD.
 *
 * A claim is the coordination lease on a card. When the work reaches Done the
 * hold is over, but the card kept `claimedBy`/`claimedAt`: the card read as held
 * forever, the stale-claim reminder kept watching a finished card, and the
 * board asked "what happened?" about work that had shipped. This card fixes
 * that on the MOVE itself:
 *
 *   · an ACCEPTED move into Done clears claimedBy/claimedAt in the SAME card
 *     write (atomic with the move), and clears the claim's declared wait with
 *     it (a wait cannot outlive its hold). `builtBy` is PRESERVED — a builder
 *     is recorded at claim time and never forgotten (#2382).
 *   · a REFUSED Done writes nothing, so the claim (and its reminder) survive.
 *   · a reopened card starts UNHELD: the move never hands the claim to anyone.
 *   · the room learns the hold ended: the done-nudge names the holder when the
 *     mover is NOT the holder; when the mover IS the holder the response says
 *     so instead, so the two channels never duplicate. An unheld move says
 *     nothing about holds (only the ordinary next-pull ask).
 *   · the reminder never asks about a Done card, and its memory of the hold is
 *     pruned as the row disappears, so a later reopen is a fresh episode.
 *   · the reminder's own line tells the truth about what clears it: a write ON
 *     THE CARD, not a reply in the commons.
 *
 * Rows:
 *   P1  pure — a Done card is never a stale-claim row (control: in-progress is)
 *   P2  pure — the ask says "one line on the card", never "here or on the card"
 *   P3  pure — the reminder memory is pruned once the hold ends in Done; a
 *              reopen + fresh claim is a new episode, asked once
 *   P4  pure — a held card moved into Done is recorded as a `move`, not a
 *              `release`, even though the same write also ends the hold
 *   S1  move into Done by ANOTHER seat: claim and declared wait cleared,
 *       builtBy kept, the room told the hold ended; the mover is not told in
 *       the response
 *   S2  move into Done by the HOLDER: claim cleared, the RESPONSE says the hold
 *       ended, and the room gets NO second hold note
 *   S3  move into Done UNHELD: nothing about holds in response or room
 *   S4  a REFUSED Done preserves the claim and its reminder, and posts nothing
 *   S5  a reopened card starts unheld; a fresh claim then works
 *
 * REGRESSION: S1/S2/S4 are the load-bearing ones — before this fix the claim
 * survived Done and the room said nothing, so S1's `claimedBy === null` and the
 * announcement assertion both fail on the old behavior.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { staleClaims } from '../core/stale-claims.mjs';
import { staleClaimAskTick, renderAsk, episodeKey } from '../core/stale-claim-ask.mjs';
import { cardHistoryFacts } from '../core/cards-unit.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

// Relative to now, not a fixed calendar date: claimedAt/waitingUntil on the served fixture rows are clock-compared fields (#1696).
const T0 = Date.now();
const at = (h) => new Date(T0 + h * 3.6e6).toISOString();

/** A stored card. Columns are the fixture's own ids; extra fields override. */
const card = (shortId, column, extra = {}) => ({
  id: `c${shortId}`, shortId, title: `Card ${shortId}`, description: 'body',
  type: 'task', assignees: [], labels: [], priority: null, column, order: 0,
  createdAt: at(-24), updatedAt: at(-24), version: 1,
  relationships: { relatedTo: [], blockedBy: [] }, ...extra,
});

const held = (shortId, column, by, sinceH, extra = {}) =>
  card(shortId, column, { claimedBy: by, claimedAt: at(sinceH), ...extra });

// ── P1 — a Done card is never a stale-claim row ──────────────────────────────
test('#2730 P1 a Done card is never a stale-claim row, even while it carries a claim', () => {
  const rows = staleClaims({
    now: at(3), hours: 1,
    cards: [
      held(10, 'done', 'bo', 0),            // shipped — must never be asked about
      held(20, 'in-progress', 'bo', 0),     // the control: same silence, still held
    ],
    conversations: [],
    events: () => [],
  });
  assert.deepEqual(rows.map((r) => r.shortId), [20],
    `only the open hold is a row; the Done card is excluded: ${JSON.stringify(rows)}`);
});

// ── P2 — the ask names the CARD as what clears it ────────────────────────────
test('#2730 P2 the reminder says one line ON THE CARD clears it, not "here or on the card"', () => {
  const body = renderAsk({
    shortId: 7, title: 'a silent card', holder: 'bo',
    claimedAt: at(0), lastHolderWriteAt: at(0), silentHours: 2, quietUntil: null,
  });
  assert.match(body, /One line on the card clears this/);
  assert.doesNotMatch(body, /here or on the card/,
    'a commons reply does not reset the episode; only a write on the card does');
});

// ── P3 — the reminder memory is cleared when the hold ends in Done ───────────
test('#2730 P3 a hold that ends in Done is pruned from the reminder memory; a reopen is a fresh episode', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hold-done-2730-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.json');
  const posts = [];
  const post = async (b) => { posts.push(b); };

  const row = {
    id: 'a', shortId: 10, title: 'card 10', holder: 'bo',
    claimedAt: at(0), lastHolderWriteAt: at(0), silentHours: 2, quietUntil: null,
  };
  await staleClaimAskTick({ now: at(2), rows: [row], post, file });
  assert.equal(posts.length, 1, 'the silent hold was asked about once');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).asked), [episodeKey(row)]);

  // The hold ends in Done: claimedBy/claimedAt are cleared, so the card is no longer a row.
  const doneCard = held(10, 'done', 'bo', 0);   // (the fixture still holds the pre-write claim)
  const afterMove = { ...doneCard, claimedBy: null, claimedAt: null };
  const gone = staleClaims({ now: at(3), hours: 1, cards: [afterMove], conversations: [], events: () => [] });
  assert.deepEqual(gone, [], 'a Done card is not a row even if a stale claim lingers in the fixture');

  // The tick sees no row for it and prunes the memory — nothing is remembered about a finished hold.
  await staleClaimAskTick({ now: at(3), rows: [], post, file });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).asked, {},
    'the reminder memory of the finished hold is gone');
  assert.equal(posts.length, 1, 'and no second ask fired');

  // Reopened and freshly claimed: a NEW claimedAt makes a new episode, asked once again.
  const reclaimed = held(10, 'in-progress', 'bo', 3);
  const fresh = staleClaims({ now: at(6), hours: 1, cards: [reclaimed], conversations: [], events: () => [] });
  assert.deepEqual(fresh.map((r) => r.shortId), [10], 'the reopened, re-claimed, silent card is a fresh row');
  await staleClaimAskTick({ now: at(6), rows: fresh, post, file });
  assert.equal(posts.length, 2, 'the new episode is asked about exactly once');
  await staleClaimAskTick({ now: at(6.1), rows: fresh, post, file });
  assert.equal(posts.length, 2, 'and never twice (#1359)');
});

// ── P4 — a held card moved to Done is a MOVE in the history ──────────────────
test('#2730 P4 a held card moved into Done is recorded as a move, not a release', () => {
  const was = held(10, 'in-progress', 'bo', -3, { builtBy: ['bo'] });
  const moved = { ...was, column: 'done', claimedBy: null, claimedAt: null };
  const facts = cardHistoryFacts(was, moved);
  assert.equal(facts.op, 'move', 'the move into Done is a move even though the same write also ends the hold');
  assert.equal(facts.holder, 'bo', 'holder is the holder BEFORE the write');
  assert.equal(facts.columnBefore, 'in-progress');
  assert.equal(facts.columnAfter, 'done');
  assert.equal(cardHistoryFacts(was, { ...was, claimedBy: null, claimedAt: null }).op, 'release',
    'control: ending a hold without moving is still a release');
});

// ── server helpers ───────────────────────────────────────────────────────────
const json = (extra = {}) => ({ headers: { 'Content-Type': 'application/json' }, ...extra });
const PATCH = (baseUrl, id, body) =>
  fetch(`${baseUrl}/api/cards/${id}`, json({ method: 'PATCH', body: JSON.stringify(body) }));
const GET = async (baseUrl, id) => (await fetch(`${baseUrl}/api/cards/${id}`)).json();
const CONVS = async (baseUrl) => (await (await fetch(`${baseUrl}/api/conversations`)).json());
const board = (cards) => makeBoardFixture({ cards, nextShortId: cards.length + 1 });
const nudgeOf = async (baseUrl) =>
  (await CONVS(baseUrl)).filter((c) => c.author === 'board' && /next pull/i.test(c.body || ''));
const escapeDone = { demonstration: 'test fixture: Done gate not under test here' };

// ── S1 — another seat moves it to Done ───────────────────────────────────────
test('#2730 S1 a move by ANOTHER seat ends the hold and its declared wait, keeps builtBy, and tells the room', async () => {
  const srv = await startRestServer({
    board: board([held(1, 'in-progress', 'bo', -3, {
      builtBy: ['bo'],
      waitingOn: 'CI on the PR', waitingUntil: at(6),
    })]),
  });
  try {
    const before = await GET(srv.baseUrl, 1);
    const res = await PATCH(srv.baseUrl, 1, { column: 'done', by: 'ada', doneWithout: escapeDone });
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    const moved = await res.json();

    assert.equal(moved.column, 'done', 'the move landed');
    assert.equal(moved.claimedBy, null, 'the hold ended in the same write');
    assert.equal(moved.claimedAt, null, 'claimedAt is cleared with it');
    assert.ok(before.claimedAt, 'PRECONDITION: the card was genuinely held before the move');
    assert.equal(before.waitingOn, 'CI on the PR', 'PRECONDITION: the hold declared a wait');
    assert.equal(before.waitingUntil, at(6), 'PRECONDITION: the wait had an end');

    const after = await GET(srv.baseUrl, 1);
    assert.equal(after.claimedBy, null, 'and it is gone from disk, not just the echo');
    assert.ok(!('waitingOn' in after), 'the declared wait is gone with the hold on re-read (waitingOn)');
    assert.ok(!('waitingUntil' in after), 'the declared wait is gone with the hold on re-read (waitingUntil)');
    assert.deepEqual(after.builtBy, ['bo'], 'builtBy is PRESERVED — the builder is never forgotten');

    // The mover was NOT the holder: the room hears the hold ended, with the next step.
    const nudges = await nudgeOf(srv.baseUrl);
    assert.equal(nudges.length, 1, 'one next-pull nudge for one done transition');
    assert.match(nudges[0].body, /bo's hold ended; claim again if work remains\./,
      `the announcement names the holder whose hold ended: ${JSON.stringify(nudges[0].body)}`);
    // The mover is not the holder, so the private response channel stays silent.
    assert.equal(moved.holdEnded, undefined, 'the room carries it; the mover is not the holder');
  } finally { await srv.stop(); }
});

// ── S2 — the holder moves it to Done ─────────────────────────────────────────
test('#2730 S2 a move by the HOLDER ends the hold and says so in the response, not the room', async () => {
  const srv = await startRestServer({
    board: board([held(1, 'in-progress', 'bo', -3, { builtBy: ['bo'] })]),
  });
  try {
    const res = await PATCH(srv.baseUrl, 1, { column: 'done', by: 'bo', doneWithout: escapeDone });
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    const moved = await res.json();

    assert.equal(moved.claimedBy, null, 'the hold ended');
    assert.deepEqual(moved.builtBy, ['bo'], 'builtBy is preserved');
    assert.equal(moved.holdEnded?.holder, 'bo', 'the response says whose hold ended');
    assert.match(moved.holdEnded.message, /hold ended; claim again if work remains\./);

    const nudges = await nudgeOf(srv.baseUrl);
    assert.equal(nudges.length, 1, 'the ordinary next-pull ask still fires');
    assert.doesNotMatch(nudges[0].body, /hold ended/,
      'the mover already heard it in the response; the room gets no second note');
  } finally { await srv.stop(); }
});

// ── S3 — unheld ──────────────────────────────────────────────────────────────
test('#2730 S3 an unheld move into Done says nothing about holds', async () => {
  const srv = await startRestServer({ board: board([card(1, 'in-progress')]) });
  try {
    const res = await PATCH(srv.baseUrl, 1, { column: 'done', doneWithout: escapeDone });
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    const moved = await res.json();
    assert.equal(moved.claimedBy ?? null, null);
    assert.equal(moved.holdEnded, undefined, 'no hold ended, so the response says nothing about one');

    const nudges = await nudgeOf(srv.baseUrl);
    assert.equal(nudges.length, 1, 'the next-pull ask still fires for the move');
    assert.doesNotMatch(nudges[0].body, /hold ended/, 'nothing to announce about a hold that never was');
  } finally { await srv.stop(); }
});

// ── S4 — a refused Done preserves the claim and its reminder ─────────────────
test('#2730 S4 a REFUSED Done preserves the claim, its wait, and posts nothing', async () => {
  const claimedAt = at(-3);
  const srv = await startRestServer({
    board: board([held(1, 'in-progress', 'bo', -3, {
      builtBy: ['bo'],
      waitingOn: 'CI on the PR', waitingUntil: at(6),
      blockers: [{ person: 'bea', kind: 'review', status: 'open' }],
    })]),
  });
  try {
    const refused = await PATCH(srv.baseUrl, 1, { column: 'done', by: 'ada' });
    assert.equal(refused.status, 409, JSON.stringify(await refused.clone().json()));
    const body = await refused.json();
    assert.match(body.error, /cannot enter Done/, 'the refusal is the kinded blocker');

    const after = await GET(srv.baseUrl, 1);
    assert.equal(after.column, 'in-progress', 'the refused move left the column');
    assert.equal(after.claimedBy, 'bo', 'THE CLAIM SURVIVES A REFUSAL');
    assert.equal(after.claimedAt, claimedAt, 'and so does claimedAt');
    assert.equal(after.waitingOn, 'CI on the PR', 'and the declared wait the reminder reads');
    assert.equal(after.waitingUntil, at(6));
    assert.deepEqual(after.builtBy, ['bo'], 'builtBy untouched');

    assert.deepEqual(await nudgeOf(srv.baseUrl), [], 'a refused Done is not a transition: no announcement');
  } finally { await srv.stop(); }
});

// ── S5 — reopening starts unheld; a fresh claim then works ───────────────────
test('#2730 S5 a reopened card starts UNHELD, and a fresh claim then works', async () => {
  const srv = await startRestServer({
    board: board([held(1, 'in-progress', 'bo', -3, { builtBy: ['bo'] })]),
  });
  try {
    const oldClaimedAt = (await GET(srv.baseUrl, 1)).claimedAt;
    assert.equal((await PATCH(srv.baseUrl, 1, { column: 'done', by: 'bo', doneWithout: escapeDone })).status, 200);

    const reopened = await PATCH(srv.baseUrl, 1, { column: 'in-progress', by: 'cy' });
    assert.equal(reopened.status, 200, JSON.stringify(await reopened.clone().json()));
    const out = await reopened.json();
    assert.equal(out.claimedBy, null, 'the move to Done ended the hold; reopening never hands it back');
    assert.equal(out.claimedAt, null, 'and claimedAt does not return');
    assert.deepEqual(out.builtBy, ['bo'], 'the earlier builder is still on record');

    const claim = await fetch(`${srv.baseUrl}/api/cards/1/claim`,
      json({ method: 'POST', body: JSON.stringify({ by: 'dee' }) }));
    assert.equal(claim.status, 200, JSON.stringify(await claim.clone().json()));
    const fresh = await GET(srv.baseUrl, 1);
    assert.equal(fresh.claimedBy, 'dee', 'a fresh claim works on the reopened card');
    assert.notEqual(fresh.claimedAt, oldClaimedAt, 'with a NEW claimedAt — so the reminder starts a fresh episode');
  } finally { await srv.stop(); }
});
