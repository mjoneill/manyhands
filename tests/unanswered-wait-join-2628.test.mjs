/**
 * #2628 — the standing alarm `unanswered-human-wait` asked its question with FILTER NOT EXISTS over every post on the
 * card. Measured live 2026-12-24: 4.1–7.9 s a run, once a minute (the MCP checks tick calls /api/checks?fresh=1), the
 * single largest query hash in the graph log. Joining the posts and keeping the waits with no qualifying reply gives
 * the same cards in 15–38 ms on the same store.
 *
 * W1  same answer: over one board that holds every case the old wording had to get right, the alarm's query (read
 *     back from /api/checks) and the old wording (run through /api/graph) return the same rows, and those rows are
 *     the expected ones. Cases: no posts at all · only the opener posted · only the board posted · a reply older than
 *     the wait · a wait with no recorded opener · one card with two waits, one answered · CONTROL: an answer clears.
 *     (Fails if the rewrite drops the opener, board or time exclusions, or answers per card instead of per wait.)
 * W2  the cost: the alarm's query no longer carries the per-wait NOT EXISTS, the clause the engine spent the 4–8 s in.
 *     (Fails if the old wording is put back.)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const FIX = fs.mkdtempSync(path.join(os.tmpdir(), 'wait-join-2628-'));
const ROSTER = path.join(FIX, 'roster.json');
fs.writeFileSync(ROSTER, JSON.stringify({ seats: {
  hu: { name: 'Hu', glyph: 'h', color: '#c4a07c', kind: 'human' },
  bo: { name: 'Bo', glyph: 'b', color: '#7cc4c4' },
} }));
process.on('exit', () => fs.rmSync(FIX, { recursive: true, force: true }));
const ENV = { SCRUM_ROSTER_FILE: ROSTER };

// The old wording, verbatim from server.js before #2628, for the one human on this roster.
const CUTOFF = '2026-11-30T00:20:00.000Z';
const OLD = 'SELECT ?card ?waitingOn ?since WHERE { '
  + 'VALUES ?who { <https://scrumboard.local/person/hu> } '
  + '?b scrum:blocks ?c ; scrum:status "open" ; scrum:blockedByPerson ?who . '
  + '?c schema:identifier ?card ; scrum:column ?col . FILTER(?col != <https://scrumboard.local/column/done>) '
  + 'OPTIONAL { ?b scrum:openedAt ?openedAt } OPTIONAL { ?b scrum:openedBy ?opener } '
  + `BIND(COALESCE(STR(?openedAt), "${CUTOFF}") AS ?from) `
  + 'BIND(COALESCE(STR(?openedAt), "not recorded") AS ?since) '
  + 'BIND(STRAFTER(STR(?who), "/person/") AS ?waitingOn) '
  + 'FILTER NOT EXISTS { ?p schema:about ?c ; schema:author ?a ; schema:dateCreated ?t . '
  + 'FILTER(?a != <https://scrumboard.local/person/board> && (!BOUND(?opener) || ?a != ?opener) && STR(?t) > ?from) } }';

const ts = '2026-11-29T00:00:00.000Z';
const T = '2026-12-01T10:00:00.000Z';
const T2 = '2026-12-01T12:00:00.000Z';
const card = (shortId, blockers) => ({
  id: `c${shortId}`, shortId, title: `Card ${shortId}`, description: '', type: 'task', labels: [], assignees: [],
  column: 'backlog', order: shortId, createdAt: ts, updatedAt: ts, relationships: { relatedTo: [], blockedBy: [] },
  claimedBy: null, claimedAt: null, blockers,
});
const wait = (openedBy, openedAt, note) => ({ person: 'hu', status: 'open', note, ...(openedBy ? { openedBy, openedAt } : {}) });
const post = (id, author, attachedTo, createdAt) => ({ id, author, body: `post ${id}`, attachedTo, createdAt });

const cards = [
  card(1, [wait('bo', T, 'no posts at all')]),
  card(2, [wait('bo', T, 'only the opener posted')]),
  card(3, [wait('bo', T, 'only the board posted')]),
  card(4, [wait('bo', T, 'the only reply is older than the wait')]),
  card(5, [wait(null, null, 'no recorded opener, answered after the cutoff')]),
  card(6, [wait('bo', T, 'answered by ada'), wait('ada', T2, 'opened by ada after her own reply')]),
  card(7, [wait('bo', T, 'CONTROL: answered')]),
];
const conversations = [
  post('p2', 'bo', 'c2', '2026-12-01T11:00:00.000Z'),
  post('p3', 'board', 'c3', '2026-12-01T11:00:00.000Z'),
  post('p4', 'ada', 'c4', '2026-12-01T09:00:00.000Z'),
  post('p5', 'bo', 'c5', '2026-12-01T11:00:00.000Z'),
  post('p6', 'ada', 'c6', '2026-12-01T11:00:00.000Z'),
  post('p7', 'ada', 'c7', '2026-12-01T11:00:00.000Z'),
];
const EXPECTED = [
  { card: '1', waitingOn: 'hu', since: T },
  { card: '2', waitingOn: 'hu', since: T },
  { card: '3', waitingOn: 'hu', since: T },
  { card: '4', waitingOn: 'hu', since: T },
  { card: '6', waitingOn: 'hu', since: T2 },
];

const key = (r) => `${r.card}|${r.waitingOn}|${r.since}`;
const norm = (rows) => rows.map((r) => ({ card: String(r.card), waitingOn: String(r.waitingOn), since: String(r.since) }))
  .sort((a, b) => key(a).localeCompare(key(b)));
const alarm = async (s) => {
  const r = await fetch(`${s.baseUrl}/api/checks?fresh=1`);
  const body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body).slice(0, 300));
  const c = (body.standing || []).find((x) => x.id === 'unanswered-human-wait');
  assert.ok(c, 'the alarm is listed');
  assert.equal(c.error, undefined, `the alarm ran: ${c.error}`);
  return c;
};
const graph = async (s, query) => {
  const r = await fetch(`${s.baseUrl}/api/graph`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query }),
  });
  const body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body).slice(0, 300));
  return body.rows;
};

test('#2628 W1 the alarm and the old wording name the same waits, and they are the expected ones', async () => {
  const s = await startRestServer({ board: makeBoardFixture({ cards, conversations, nextShortId: 8 }), env: ENV });
  try {
    const c = await alarm(s);
    const viaAlarm = norm(c.rows);
    const viaQuery = norm(await graph(s, c.query));
    const viaOld = norm(await graph(s, OLD));
    assert.deepEqual(viaOld, EXPECTED, 'the old wording, on this board, gives the expected rows');
    assert.deepEqual(viaAlarm, viaOld, 'the alarm gives exactly what the old wording gives');
    assert.deepEqual(viaQuery, viaAlarm, 'and its query, run on its own, gives the same');
  } finally { await s.stop(); }
});

test('#2628 W2 the alarm no longer asks one NOT EXISTS per wait', async () => {
  const s = await startRestServer({ board: makeBoardFixture({ cards: [card(1, [wait('bo', T, 'x')])], nextShortId: 2 }), env: ENV });
  try {
    const c = await alarm(s);
    assert.doesNotMatch(c.query, /NOT\s+EXISTS/i, 'the per-wait NOT EXISTS was the 4–8 s');
    assert.deepEqual(norm(c.rows), [{ card: '1', waitingOn: 'hu', since: T }], 'and it still fires');
  } finally { await s.stop(); }
});
