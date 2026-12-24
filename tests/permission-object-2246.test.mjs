/**
 * #2246 (b) — a permission ask names the exact act it asks about, and the yes covers only that.
 *
 * A `kind: permission` blocker may carry `object` while OPEN: the digest of the act, `action:destination@thing`
 * (e.g. `deploy:prod@<sha>`), compared whole by the gate that acts on it. A NEW permission ask of a human must carry one.
 * Clearing keeps the ask's object: the yes covers what was asked, so a clearing naming a different object is refused.
 * The digest is a literal in the graph, never an entity IRI.
 *
 * ROWS
 *   P1  an open permission ask of a human carries a digest: stored as sent, and the blocker's schema:object is a LITERAL
 *   P2  a new open permission ask of a human with no object is refused, naming the shape it needs
 *   P3  an ask stored before this rule (open, no object) survives a later write that sends it back unchanged
 *   P4  clearing keeps the ask's object: the clearing's schema:object is the same literal; clearing with a DIFFERENT
 *       object is refused, naming both
 *   P5  CONTROLS: a review blocker with an object while open is still refused; a permission ask of a seat that is not
 *       human needs no object; a clearing that records a full sha still projects as a commit IRI
 *   P6  (review MUST) a digest cannot be minted at clearing time: an ask that was open WITHOUT a digest, cleared with
 *       one, is refused
 *   P7  a permission created already cleared with a digest is refused: nobody was asked
 *   P8  CONTROL: sending back an already-recorded digest yes unchanged (a whole-array rewrite) still passes
 *   P9  (re-review MUST) an open ask's digest cannot change while it is open: the person answering read the ask, so
 *       moving it to another act would land the yes on an act nobody saw. Dropping it is a change too. A NEW ask after
 *       the old one is cleared may name another act (CONTROL).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const ROSTER_FILE = path.join(os.tmpdir(), `po2246-roster-${process.pid}.json`);
after(() => fs.rmSync(ROSTER_FILE, { force: true }));
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: {
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human' },
  gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' },
} }));
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const SHA = 'ef4e050bf2658eae00605f11761909751681f87e';
const DIGEST = `deploy:prod@${SHA}`;
const OLD_ASK = { person: 'ada', kind: 'permission', status: 'open', note: 'asked before #2246' };
const board = () => makeBoardFixture({
  cards: [
    { id: 'p-1', shortId: 1, title: 'a gated act', description: '', type: 'task', labels: [], assignees: [], column: 'planned', order: 1,
      createdAt: '2026-12-06T00:00:00.000Z', relationships: {} },
    { id: 'p-2', shortId: 2, title: 'an old ask', description: '', type: 'task', labels: [], assignees: [], column: 'planned', order: 2,
      createdAt: '2026-12-06T00:00:00.000Z', relationships: {}, blockers: [OLD_ASK] },
  ],
  nextShortId: 3,
});
async function withServer(fn) {
  const s = await startRestServer({ board: board(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try { return await fn(s.baseUrl); } finally { await s.stop(); }
}
const upsert = (base, card, entry, by = 'gizmo') => api(base, 'PATCH', `/api/cards/${card}`, { blockersUpsert: [entry], by });
/** The objects on card 1's blocker nodes and on their clearings, each with whether it is a literal. */
async function objectsInGraph(base) {
  const q = await api(base, 'POST', '/api/graph', { query: `SELECT ?where ?o (isLiteral(?o) AS ?lit) WHERE {
    ?b a scrum:Blocker ; scrum:blocks ?c . ?c schema:identifier "1" .
    { ?b schema:object ?o . BIND("ask" AS ?where) } UNION { ?b scrum:clearing ?a . ?a schema:object ?o . BIND("clearing" AS ?where) }
  }` });
  assert.equal(q.status, 200, q.text);
  return q.body.rows.map((r) => ({ where: r.where, o: r.o, lit: String(r.lit) === 'true' }));
}

test('#2246 P1 an open permission ask of a human carries a digest, stored as sent and projected as a literal', () => withServer(async (base) => {
  const r = await upsert(base, 1, { person: 'ada', kind: 'permission', status: 'open', object: DIGEST, note: 'deploy this sha' });
  assert.equal(r.status, 200, r.text);
  const [b] = (await api(base, 'GET', '/api/cards/1')).body.blockers;
  assert.equal(b.object, DIGEST);
  assert.equal(b.status, 'open');
  assert.deepEqual(await objectsInGraph(base), [{ where: 'ask', o: DIGEST, lit: true }]);
}));

test('#2246 P2 a new open permission ask of a human with no object is refused, naming the shape it needs', () => withServer(async (base) => {
  const r = await upsert(base, 1, { person: 'ada', kind: 'permission', status: 'open', note: 'may I deploy?' });
  assert.equal(r.status, 400, r.text);
  assert.match(r.body.error, /object/);
  assert.match(r.body.error, /action:destination@thing/);
  assert.equal((await api(base, 'GET', '/api/cards/1')).body.blockers?.length ?? 0, 0, 'nothing was stored');
}));

test('#2246 P3 an ask stored before this rule survives a write that sends it back unchanged', () => withServer(async (base) => {
  const card = (await api(base, 'GET', '/api/cards/2')).body;
  const r = await api(base, 'PATCH', '/api/cards/2', { ifVersion: card.version ?? 0, by: 'gizmo', title: 'an old ask, retitled', blockers: card.blockers });
  assert.equal(r.status, 200, r.text);
  const again = await upsert(base, 2, { person: 'ada', kind: 'permission', status: 'open', note: 'reworded, still no object' });
  assert.equal(again.status, 200, `an ask already open before #2246 is not made to grow an object by a later edit: ${again.text}`);
}));

test('#2246 P4 clearing keeps the ask\'s object; a clearing naming a different object is refused, naming both', () => withServer(async (base) => {
  assert.equal((await upsert(base, 1, { person: 'ada', kind: 'permission', status: 'open', object: DIGEST })).status, 200);
  const other = `deploy:prod@${'a'.repeat(40)}`;
  const wrong = await upsert(base, 1, { person: 'ada', status: 'cleared', object: other });
  assert.equal(wrong.status, 400, wrong.text);
  assert.ok(wrong.body.error.includes(DIGEST) && wrong.body.error.includes(other), wrong.body.error);
  const push = await upsert(base, 1, { person: 'ada', status: 'cleared', object: `push:origin/main@${SHA}` });
  assert.equal(push.status, 400, 'a yes to deploy cannot be recorded as a yes to push the same commit');
  const ok = await upsert(base, 1, { person: 'ada', status: 'cleared', object: DIGEST, note: 'ada said "yes"' });
  assert.equal(ok.status, 200, ok.text);
  const [b] = (await api(base, 'GET', '/api/cards/1')).body.blockers;
  assert.equal(b.object, DIGEST);
  assert.equal(b.recordedBy, 'gizmo');
  const objs = await objectsInGraph(base);
  assert.deepEqual(objs.filter((x) => x.where === 'clearing'), [{ where: 'clearing', o: DIGEST, lit: true }], JSON.stringify(objs));
}));

test('#2246 P5 CONTROLS: an open review blocker still takes no object; an ask of a non-human seat needs none; a sha clearing is still a commit', () => withServer(async (base) => {
  const review = await upsert(base, 1, { anyoneBut: 'gizmo', kind: 'review', status: 'open', object: DIGEST });
  assert.equal(review.status, 400, 'only a permission ask names its act while open');
  const seat = await upsert(base, 1, { person: 'gizmo', kind: 'permission', status: 'open', note: 'a seat-to-seat ask' });
  assert.equal(seat.status, 200, seat.text);
  const cleared = await upsert(base, 1, { person: 'gizmo', status: 'cleared', object: SHA, note: 'gizmo said "yes"' }, 'ada');
  assert.equal(cleared.status, 200, cleared.text);
  const objs = await objectsInGraph(base);
  const c = objs.find((x) => x.where === 'clearing');
  assert.equal(c?.lit, false, JSON.stringify(objs));
  assert.match(c.o, new RegExp(`${SHA}$`), 'a sha is a commit node, as #2112 built it');
}));

test('#2246 P6 a digest cannot be minted at clearing time on an ask that never named one', () => withServer(async (base) => {
  const r = await upsert(base, 2, { person: 'ada', status: 'cleared', object: DIGEST });
  assert.equal(r.status, 400, r.text);
  assert.match(r.body.error, /asked/);
  const [b] = (await api(base, 'GET', '/api/cards/2')).body.blockers;
  assert.equal(b.status, 'open', 'the old ask is untouched');
}));

test('#2246 P7 a permission created already cleared with a digest is refused', () => withServer(async (base) => {
  const r = await upsert(base, 1, { person: 'ada', kind: 'permission', status: 'cleared', object: DIGEST });
  assert.equal(r.status, 400, r.text);
  assert.equal((await api(base, 'GET', '/api/cards/1')).body.blockers?.length ?? 0, 0);
}));

test('#2246 P8 CONTROL: an already-recorded digest yes sent back unchanged still passes', () => withServer(async (base) => {
  assert.equal((await upsert(base, 1, { person: 'ada', kind: 'permission', status: 'open', object: DIGEST })).status, 200);
  assert.equal((await upsert(base, 1, { person: 'ada', status: 'cleared', object: DIGEST, note: 'ada said "yes"' })).status, 200);
  const card = (await api(base, 'GET', '/api/cards/1')).body;
  const r = await api(base, 'PATCH', '/api/cards/1', { ifVersion: card.version, by: 'gizmo', title: 'retitled', blockers: card.blockers });
  assert.equal(r.status, 200, r.text);
}));

test('#2246 P9 an open ask\'s digest cannot change while it is open; a new ask after clearing may name another act', () => withServer(async (base) => {
  const other = `deploy:prod@${'b'.repeat(40)}`;
  assert.equal((await upsert(base, 1, { person: 'gizmo', kind: 'permission', status: 'open', object: DIGEST })).status, 200);
  const moved = await upsert(base, 1, { person: 'gizmo', kind: 'permission', status: 'open', object: other });
  assert.equal(moved.status, 400, moved.text);
  assert.ok(moved.body.error.includes(DIGEST) && moved.body.error.includes(other), moved.body.error);
  const dropped = await upsert(base, 1, { person: 'gizmo', kind: 'permission', status: 'open', note: 'no digest now' });
  assert.equal(dropped.status, 400, 'dropping the digest is a change too');
  assert.equal((await api(base, 'GET', '/api/cards/1')).body.blockers[0].object, DIGEST, 'the ask still names what was asked');
  assert.equal((await upsert(base, 1, { person: 'gizmo', status: 'cleared', object: DIGEST, note: 'gizmo said "yes"' }, 'ada')).status, 200);
  const next = await upsert(base, 1, { person: 'gizmo', kind: 'permission', status: 'open', object: other });
  assert.equal(next.status, 200, `CONTROL: a new ask once the old one is answered: ${next.text}`);
}));
