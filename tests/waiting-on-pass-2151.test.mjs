/**
 * #2151 (v5, the owner's design, commons 9d138a6c) — a wait on a human is discussed when it is set, and again daily.
 *
 * This file pins the two parts every later slice reads:
 *   S  the stamp: the server writes `openedBy` / `openedAt` when a blocker OPENS (a new entry, or a reopen) and
 *      keeps them on every later write of that same open blocker, so an everyday re-write does not reset the age.
 *      A blocker that existed before the stamp gets none: "not recorded" is the honest answer for it.
 *      (Fails if the stamp is dropped, re-stamped on a re-write, back-filled, kept across a reopen, or accepted
 *      from a caller.)
 *   P  the on-open post: when a write OPENS a blocker naming a human on the roster (a new entry or a reopen), the
 *      board asks the room once, attached to that card: card, title, kind, the ask, and the question in the owner's
 *      words. An echo or an edit of an open one, a clear, or a blocker naming a seat that is not human posts nothing.
 *      It runs on the document path and on the graph path production uses (conversations unit on).
 *      (Fails if the post is dropped, posts on an echo, posts for a non-human, or loses its card.)
 *   C  the standing check (v5 part 3, carried by #1216's daily digest): an open wait on a human whose card has no
 *      post by anyone but its opener and the board since it opened. It fails until someone answers, so a wait the room
 *      has looked at drops out of the digest instead of being re-listed every day. Waits from before the stamp count
 *      from a fixed cutoff (the ship moment), so they all appear in the first digest. (Fails if the answerer exclusions, the cutoff, the
 *      human filter, or the open/not-Done filters are dropped.)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { patchWithVersion } from './helpers/versioned-patch.mjs';
import { HAVE_PY } from './helpers/graph-executor-proc.mjs';
import { wholeBoardWorld } from './helpers/whole-board-1645.mjs';
import { renderDigest } from '../core/digest.mjs';

// One human (hu) and one agent seat (bo). The rule keys on the roster's `kind: "human"`, never on a name.
// #2246 (b) — a permission ask of a human names the act it asks about, as its digest.
const ACT = 'restart:importer@ef4e050bf2658eae00605f11761909751681f87e';
const FIX = fs.mkdtempSync(path.join(os.tmpdir(), 'wait-open-2151-'));
const ROSTER = path.join(FIX, 'roster.json');
fs.writeFileSync(ROSTER, JSON.stringify({ seats: {
  hu: { name: 'Hu', glyph: 'h', color: '#c4a07c', kind: 'human' },
  bo: { name: 'Bo', glyph: 'b', color: '#7cc4c4' },
} }));
process.on('exit', () => fs.rmSync(FIX, { recursive: true, force: true }));
const ENV = { SCRUM_ROSTER_FILE: ROSTER };
const QUESTION = 'Is this a real block because of safety, security, privacy, or clarity, or something the room should be able to resolve itself? Please weigh in.';

// ── S: the stamp ────────────────────────────────────────────────────────────

const ts = '2026-11-29T00:00:00.000Z';
const card = (shortId, extra = {}) => ({
  id: `c${shortId}`, shortId, title: `Card ${shortId}`, description: '', type: 'task', labels: [], assignees: [],
  column: 'backlog', order: shortId, createdAt: ts, updatedAt: ts, relationships: { relatedTo: [], blockedBy: [] },
  claimedBy: null, claimedAt: null, ...extra,
});
const get = async (s, id) => (await fetch(`${s.baseUrl}/api/cards/${id}`)).json();
const upsert = (s, id, entry, by = 'olwen') => fetch(`${s.baseUrl}/api/cards/${id}`, {
  method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ blockersUpsert: [entry], by }),
}).then(async (r) => ({ status: r.status, body: await r.json() }));

test('#2151 S1 the first open write of a blocker is stamped openedBy (the write\'s by) and openedAt (the server clock)', async () => {
  const s = await startRestServer({ board: makeBoardFixture({ cards: [card(1)], nextShortId: 2 }) });
  try {
    const t0 = Date.now();
    const r = await upsert(s, 1, { person: 'ursa', status: 'open', note: 'approve the restart' }, 'olwen');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const [b] = (await get(s, 1)).blockers;
    assert.equal(b.openedBy, 'olwen');
    assert.ok(Date.parse(b.openedAt) >= t0 - 1000 && Date.parse(b.openedAt) <= Date.now() + 1000, `openedAt is now: ${b.openedAt}`);
  } finally { await s.stop(); }
});

test('#2151 S2 a matched re-write (upsert or whole array) keeps the first stamp, so the age does not reset', async () => {
  const s = await startRestServer({ board: makeBoardFixture({ cards: [card(1)], nextShortId: 2 }) });
  try {
    await upsert(s, 1, { person: 'ursa', status: 'open', note: 'first' }, 'olwen');
    const first = (await get(s, 1)).blockers[0];
    await new Promise((r) => setTimeout(r, 15));
    await upsert(s, 1, { person: 'ursa', status: 'open', note: 'second', kind: 'permission' }, 'pirro');
    let b = (await get(s, 1)).blockers[0];
    assert.equal(b.note, 'second', 'CONTROL: the re-write landed');
    assert.equal(b.openedBy, 'olwen', 'the opener is kept, not the re-writer');
    assert.equal(b.openedAt, first.openedAt);
    const whole = await patchWithVersion(s.baseUrl, 1, { blockers: [{ person: 'ursa', status: 'open', note: 'third' }], by: 'pirro' });
    assert.equal(whole.status, 200, JSON.stringify(whole.body));
    b = (await get(s, 1)).blockers[0];
    assert.equal(b.note, 'third');
    assert.equal(b.openedAt, first.openedAt, 'a whole-array write of the same blocker keeps it too');
    assert.equal(b.openedBy, 'olwen');
  } finally { await s.stop(); }
});

test('#2151 S3 the stamp is the server\'s: a different value is refused, an echo of the stored one is fine', async () => {
  const s = await startRestServer({ board: makeBoardFixture({ cards: [card(1), card(2)], nextShortId: 3 }) });
  try {
    const forged = await upsert(s, 2, { person: 'ursa', status: 'open', openedAt: '2026-01-01T00:00:00.000Z' });
    assert.equal(forged.status, 400, 'a caller cannot set the age: ' + JSON.stringify(forged.body));
    assert.match(JSON.stringify(forged.body), /openedAt/);
    await upsert(s, 1, { person: 'ursa', status: 'open' }, 'olwen');
    const stored = (await get(s, 1)).blockers[0];
    const echo = await upsert(s, 1, { ...stored, note: 'echoed' }, 'pirro');
    assert.equal(echo.status, 200, 'sending back what was read is fine: ' + JSON.stringify(echo.body));
    const other = await upsert(s, 1, { ...stored, openedBy: 'pirro' }, 'pirro');
    assert.equal(other.status, 400, 'but not a changed opener');
  } finally { await s.stop(); }
});

test('#2151 S4 a blocker that existed before the stamp gets none on a re-write: "not recorded", never "opened now"', async () => {
  const legacy = card(1, { blockers: [{ person: 'ursa', status: 'open', note: 'old' }] });
  const s = await startRestServer({ board: makeBoardFixture({ cards: [legacy], nextShortId: 2 }) });
  try {
    const r = await upsert(s, 1, { person: 'ursa', status: 'open', note: 'touched' }, 'olwen');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const b = (await get(s, 1)).blockers[0];
    assert.equal(b.note, 'touched', 'CONTROL: the write landed');
    assert.equal(b.openedAt, undefined);
    assert.equal(b.openedBy, undefined);
  } finally { await s.stop(); }
});

test('#2151 S6 a CARD blocker is an edge between two cards, so it carries no stamp', async () => {
  const s = await startRestServer({ board: makeBoardFixture({ cards: [card(1), card(2)], nextShortId: 3 }) });
  try {
    const r = await patchWithVersion(s.baseUrl, 1, { relationships: { blockedBy: [2] }, blockers: [{ card: 2, owner: 'olwen', status: 'open' }], by: 'olwen' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const all = (await get(s, 1)).blockers;
    assert.equal(all.length, 1, 'CONTROL: the write landed');
    assert.equal(all[0].owner, 'olwen');
    const [b] = (await get(s, 1)).blockers;
    assert.equal(b.openedAt, undefined);
    assert.equal(b.openedBy, undefined);
  } finally { await s.stop(); }
});

test('#2151 S5 a reopen is a new wait: it is stamped again, by the seat that reopened it', async () => {
  const s = await startRestServer({ board: makeBoardFixture({ cards: [card(1)], nextShortId: 2 }) });
  try {
    await upsert(s, 1, { person: 'ursa', status: 'open', note: 'first wait' }, 'olwen');
    const first = (await get(s, 1)).blockers[0];
    await upsert(s, 1, { person: 'ursa', status: 'cleared', note: 'ursa said "resolved by the room"' }, 'pirro');
    const cleared = (await get(s, 1)).blockers[0];
    assert.equal(cleared.status, 'cleared', 'CONTROL: the clear landed');
    await new Promise((r) => setTimeout(r, 15));
    await upsert(s, 1, { person: 'ursa', status: 'open', note: 'second wait' }, 'pirro');
    const b = (await get(s, 1)).blockers[0];
    assert.equal(b.openedBy, 'pirro');
    assert.ok(Date.parse(b.openedAt) > Date.parse(first.openedAt), `restamped: ${first.openedAt} -> ${b.openedAt}`);
  } finally { await s.stop(); }
});

// ── P: the on-open post ─────────────────────────────────────────────────────

const postsOn = async (s, cardId) => {
  const r = await fetch(`${s.baseUrl}/api/conversations?attachedTo=${encodeURIComponent(cardId)}&limit=50`);
  const j = await r.json();
  const items = Array.isArray(j) ? j : (j.conversations || j.items || []);
  return items.filter((p) => p.author === 'board' && p.body.includes(QUESTION));
};
// The post goes out after the write commits, so it can land a moment after the PATCH answers.
const settle = async (s, cardId, want, ms = 4000) => {
  const end = Date.now() + ms;
  let got = await postsOn(s, cardId);
  while (got.length < want && Date.now() < end) { await new Promise((r) => setTimeout(r, 50)); got = await postsOn(s, cardId); }
  return got;
};
const quiet = async (s, cardId) => { await new Promise((r) => setTimeout(r, 600)); return postsOn(s, cardId); };

test('#2151 P1 opening a blocker on a human posts once, on that card: card, title, kind, the ask and the question', async () => {
  const s = await startRestServer({ board: makeBoardFixture({ cards: [card(1, { title: 'Restart the importer' })], nextShortId: 2 }), env: ENV });
  try {
    const r = await upsert(s, 1, { person: 'hu', status: 'open', kind: 'permission', note: 'yes/no on restarting the importer', object: ACT }, 'bo');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const got = await settle(s, 'c1', 1);
    assert.equal(got.length, 1, 'one post');
    const b = got[0].body;
    assert.equal(got[0].attachedTo, 'c1', 'attached to the card');
    assert.match(b, /#1 "Restart the importer"/);
    assert.match(b, /waiting on Hu/, 'the human by display name, never an @-wake: ' + b);
    assert.doesNotMatch(b, /@/);
    assert.match(b, /permission/);
    assert.match(b, /ask: yes\/no on restarting the importer/);
    assert.match(b, /opened by bo/);
    assert.ok(b.includes(QUESTION), 'the question in the owner\'s words');
  } finally { await s.stop(); }
});

test('#2151 P2 CONTROL: an echo or edit of an open blocker, a clear, and a blocker on a non-human post nothing more', async () => {
  const s = await startRestServer({ board: makeBoardFixture({ cards: [card(1), card(2)], nextShortId: 3 }), env: ENV });
  try {
    await upsert(s, 1, { person: 'hu', status: 'open', note: 'first' }, 'bo');
    assert.equal((await settle(s, 'c1', 1)).length, 1, 'CONTROL: the opening posted');
    const stored = (await get(s, 1)).blockers[0];
    assert.equal((await upsert(s, 1, { ...stored }, 'bo')).status, 200);
    assert.equal((await upsert(s, 1, { person: 'hu', status: 'open', note: 'edited ask', kind: 'review' }, 'bo')).status, 200);
    assert.equal((await quiet(s, 'c1')).length, 1, 'an echo and an edit of an open blocker do not post again');
    assert.equal((await upsert(s, 1, { person: 'hu', status: 'cleared', note: 'hu said "the room resolved it"' }, 'bo')).status, 200);
    assert.equal((await quiet(s, 'c1')).length, 1, 'a clear does not post');
    assert.equal((await upsert(s, 2, { person: 'bo', status: 'open', note: 'an agent seat' }, 'hu')).status, 200);
    assert.equal((await quiet(s, 'c2')).length, 0, 'a blocker on a seat that is not human does not post');
  } finally { await s.stop(); }
});

test('#2151 P3 a reopen is a new wait, so it asks again', async () => {
  const s = await startRestServer({ board: makeBoardFixture({ cards: [card(1)], nextShortId: 2 }), env: ENV });
  try {
    await upsert(s, 1, { person: 'hu', status: 'open', note: 'first wait' }, 'bo');
    await settle(s, 'c1', 1);
    await upsert(s, 1, { person: 'hu', status: 'cleared', note: 'hu said "resolved"' }, 'bo');
    await upsert(s, 1, { person: 'hu', status: 'open', note: 'second wait' }, 'bo');
    const got = await settle(s, 'c1', 2);
    assert.equal(got.length, 2);
    assert.ok(got.some((p) => /second wait/.test(p.body)));
  } finally { await s.stop(); }
});

test('#2151 P4 a card created with an open blocker on a human asks too, and a blocker with no note says so', async () => {
  const s = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: ENV });
  try {
    const r = await fetch(`${s.baseUrl}/api/cards`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Born waiting', type: 'task', column: 'backlog', createdBy: 'bo', blockers: [{ person: 'hu', status: 'open' }] }) });
    const created = await r.json();
    assert.equal(r.status, 201, JSON.stringify(created));
    const got = await settle(s, created.id, 1);
    assert.equal(got.length, 1);
    assert.match(got[0].body, /no kind/);
    assert.match(got[0].body, /⚠️ no ask written/);
  } finally { await s.stop(); }
});

test('#2151 P5 on the graph path production runs (conversations unit on), the post lands attached to the card', { skip: HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)', timeout: 300000 }, async () => {
  const w = await wholeBoardWorld({ env: ENV });
  try {
    const s = w.rest;
    const r = await upsert(s, 1, { person: 'hu', status: 'open', kind: 'decision', note: 'pick one of two names' }, 'bo');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const got = await settle(s, 'uuid-1', 1, 15000);
    assert.equal(got.length, 1, 'one post, in the graph');
    assert.equal(got[0].attachedTo, 'uuid-1');
    assert.match(got[0].body, /decision · ask: pick one of two names/);
  } finally { await w.stop(); }
});

// ── C: the standing check ───────────────────────────────────────────────────

const checkRows = async (s) => {
  const r = await fetch(`${s.baseUrl}/api/checks?fresh=1`);
  const body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body).slice(0, 300));
  const c = (body.standing || []).find((x) => x.id === 'unanswered-human-wait');
  assert.ok(c, 'the check is listed');
  assert.equal(c.error, undefined, `the check ran: ${c.error}`);
  return c.rows.map((x) => x.card).sort();
};
const reply = (s, cardId, author, body = 'a reply') => fetch(`${s.baseUrl}/api/conversations`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ author, body, attachedTo: cardId }),
}).then((r) => assert.equal(r.status, 201));

test('#2151 C1 a wait on a human fails the check until someone other than its opener or the board answers on the card', async () => {
  const s = await startRestServer({ board: makeBoardFixture({ cards: [card(1)], nextShortId: 2 }), env: ENV });
  try {
    await upsert(s, 1, { person: 'hu', status: 'open', kind: 'permission', note: 'yes/no on the restart', object: ACT }, 'bo');
    await settle(s, 'c1', 1);   // the board's own on-open post is on the card now
    assert.deepEqual(await checkRows(s), ['1'], 'unanswered: the board\'s ask is not an answer');
    await reply(s, 'c1', 'bo', 'I opened it, adding context');
    assert.deepEqual(await checkRows(s), ['1'], 'the opener\'s own post is not an answer');
    await reply(s, 'c1', 'ada', 'not his: the room can restart it, clearing');
    assert.deepEqual(await checkRows(s), [], 'an answer from anyone else clears the row');
  } finally { await s.stop(); }
});

test('#2151 C2 a legacy wait counts from the cutoff; non-human, cleared and Done waits are never rows', async () => {
  const old = '2026-11-01T00:00:00.000Z';
  const cards = [
    card(2, { blockers: [{ person: 'hu', status: 'open', note: 'legacy' }] }),
    card(3, { blockers: [{ person: 'bo', status: 'open', note: 'an agent seat' }] }),
    card(4, { blockers: [{ person: 'hu', status: 'cleared', note: 'settled' }] }),
    card(5, { column: 'done', blockers: [{ person: 'hu', status: 'open', note: 'on a done card' }] }),
  ];
  // The PO's case (9f706653): a discussion post the same day, before the question existed, is not an answer to it.
  const conversations = [
    { id: 'old-reply', author: 'ada', body: 'an answer from long before the cutoff', attachedTo: 'c2', createdAt: old },
    { id: 'same-day', author: 'ada', body: 'the morning\'s discussion on this card', attachedTo: 'c2', createdAt: '2026-11-29T10:13:00.000Z' },
  ];
  const s = await startRestServer({ board: makeBoardFixture({ cards, conversations, nextShortId: 6 }), env: ENV });
  try {
    assert.deepEqual(await checkRows(s), ['2'], 'only the open legacy wait on the human; posts from before the cutoff, the same day\'s included, do not count');
    await reply(s, 'c2', 'ada', 'looked at it today: his, he holds the account');
    assert.deepEqual(await checkRows(s), []);
  } finally { await s.stop(); }
});

test('#2151 C3 the digest names the one verb that answers the check', () => {
  const { body } = renderDigest({ now: '2026-12-01T09:00:00.000Z', firstSeen: {},
    standing: [{ id: 'unanswered-human-wait', claim: 'x', rows: [{ card: '7', waitingOn: 'hu', since: 'not recorded' }] }] });
  assert.match(body, /answer on the card/);
});
