/**
 * #2270 — a card's blockers are identified by WHO they wait on AND their kind. Keyed by who alone, a deploy's permission
 * ask (anyoneBut X) on the card whose review (anyoneBut X) was cleared collided with that review: the ask's yes was
 * checked against the review's sha and refused, and an upsert of one could overwrite the other.
 *
 * The matching rule (old writes keep working):
 *   - an entry that names its kind matches the stored entry of that kind; failing that, a stored entry with NO kind
 *     for the same person (a blocker written before kinds existed, upgraded in place as before); failing that, nothing;
 *   - an entry that leaves its kind out (the everyday clear) matches the one stored entry for that person, whatever its
 *     kind; if two are stored, the write cannot know which it means and is refused, naming both.
 *
 *   K1  a cleared review and an open permission ask for the same seat live side by side; the review is untouched
 *   K2  clearing the ask compares against the ASK: the yes for its digest is recorded; the review keeps its sha
 *   K3  an upsert of one leaves the other untouched (reopening the review keeps the permission's yes)
 *   K4  a write that leaves kind out: with one stored entry it clears that one and keeps its kind (unchanged habit);
 *       with two it is refused, naming both
 *   K5  a kind added to an older kind-less blocker upgrades it in place, with no twin
 *   K6  the deploy gate finds the yes on the reviewed card itself
 *   K7  a full-array write whose kind-less entry could mean either is never checked against the first one stored
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { claimDeploy, deployDigest } from '../scripts/deploy-yes-gate.mjs';

const ROSTER_FILE = path.join(os.tmpdir(), `bk2270-roster-${process.pid}.json`);
after(() => fs.rmSync(ROSTER_FILE, { force: true }));
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human' }, gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' } } }));
const SHA = 'ef4e050bf2658eae00605f11761909751681f87e';
const SHA2 = '0123456789abcdef0123456789abcdef01234567';
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const board = () => makeBoardFixture({ cards: [{ id: 'g-1', shortId: 7, title: 'ship it', description: '', type: 'task', labels: [], assignees: [],
  column: 'planned', order: 1, createdAt: '2026-12-06T00:00:00.000Z', relationships: {} }], nextShortId: 8 });
async function withServer(fn) {
  const s = await startRestServer({ board: board(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try { return await fn(s.baseUrl); } finally { await s.stop(); }
}
const up = (base, by, ...entries) => api(base, 'PATCH', '/api/cards/7', { by, blockersUpsert: entries });
const blockers = async (base) => (await api(base, 'GET', '/api/cards/7')).body.blockers ?? [];
const ofKind = (bs, kind) => bs.filter((b) => b.kind === kind);
/** A reviewed card: gizmo built it, ada reviewed SHA and cleared the review. */
async function reviewed(base) {
  assert.equal((await up(base, 'gizmo', { anyoneBut: 'gizmo', kind: 'review', status: 'open' })).status, 200);
  const r = await up(base, 'ada', { anyoneBut: 'gizmo', kind: 'review', status: 'cleared', object: SHA });
  assert.equal(r.status, 200, r.text);
}
const DIG = deployDigest(SHA2);

test('#2270 K1 a cleared review and an open permission ask for the same seat live side by side', () => withServer(async (base) => {
  await reviewed(base);
  const r = await up(base, 'gizmo', { anyoneBut: 'gizmo', kind: 'permission', status: 'open', object: DIG });
  assert.equal(r.status, 200, r.text);
  const bs = await blockers(base);
  assert.equal(bs.length, 2, JSON.stringify(bs));
  const [rev] = ofKind(bs, 'review'); const [perm] = ofKind(bs, 'permission');
  assert.equal(rev.status, 'cleared'); assert.equal(rev.object, SHA); assert.equal(rev.recordedBy, 'ada');
  assert.equal(perm.status, 'open'); assert.equal(perm.object, DIG);
}));

test('#2270 K2 clearing the ask compares against the ask, and the review keeps its sha', () => withServer(async (base) => {
  await reviewed(base);
  assert.equal((await up(base, 'gizmo', { anyoneBut: 'gizmo', kind: 'permission', status: 'open', object: DIG })).status, 200);
  const r = await up(base, 'ada', { anyoneBut: 'gizmo', kind: 'permission', status: 'cleared', object: DIG });
  assert.equal(r.status, 200, r.text);
  const bs = await blockers(base);
  assert.equal(ofKind(bs, 'permission')[0].status, 'cleared'); assert.equal(ofKind(bs, 'permission')[0].object, DIG);
  assert.equal(ofKind(bs, 'review')[0].object, SHA);
  const wrong = await up(base, 'ada', { anyoneBut: 'gizmo', kind: 'permission', status: 'cleared', object: deployDigest(SHA) });
  assert.equal(wrong.status, 400, 'a yes for another act is still refused, now against the ask itself');
  assert.match(wrong.text, new RegExp(`asked for .*${SHA2}`));
}));

test('#2270 K3 an upsert of one leaves the other untouched', () => withServer(async (base) => {
  await reviewed(base);
  assert.equal((await up(base, 'gizmo', { anyoneBut: 'gizmo', kind: 'permission', status: 'open', object: DIG })).status, 200);
  assert.equal((await up(base, 'ada', { anyoneBut: 'gizmo', kind: 'permission', status: 'cleared', object: DIG })).status, 200);
  const before = ofKind(await blockers(base), 'permission')[0];
  const r = await up(base, 'gizmo', { anyoneBut: 'gizmo', kind: 'review', status: 'open', note: 're-review' });
  assert.equal(r.status, 200, r.text);
  const bs = await blockers(base);
  assert.deepEqual(ofKind(bs, 'review').map((b) => b.status), ['cleared', 'open'], 'the re-review is an entry of its own (#2832)');
  assert.deepEqual(ofKind(bs, 'permission')[0], before, 'the permission and its yes are exactly as they were');
}));

test('#2270 K4 a write that leaves kind out: one stored entry is matched as before; two are refused by name', () => withServer(async (base) => {
  await up(base, 'gizmo', { anyoneBut: 'gizmo', kind: 'review', status: 'open' });
  const r = await up(base, 'ada', { anyoneBut: 'gizmo', status: 'cleared', object: SHA });
  assert.equal(r.status, 200, r.text);
  let bs = await blockers(base);
  assert.equal(bs.length, 1); assert.equal(bs[0].kind, 'review', 'the stored kind is kept'); assert.equal(bs[0].status, 'cleared');
  assert.equal((await up(base, 'gizmo', { anyoneBut: 'gizmo', kind: 'permission', status: 'open', object: DIG })).status, 200);
  const amb = await up(base, 'ada', { anyoneBut: 'gizmo', status: 'cleared' });
  assert.equal(amb.status, 400, amb.text);
  assert.match(amb.text, /review/); assert.match(amb.text, /permission/);
  bs = await blockers(base);
  assert.equal(ofKind(bs, 'permission')[0].status, 'open', 'nothing changed');
}));

test('#2270 K5 a kind added to an older kind-less blocker upgrades it in place', () => withServer(async (base) => {
  assert.equal((await up(base, 'gizmo', { anyoneBut: 'gizmo', status: 'open' })).status, 200);
  const r = await up(base, 'ada', { anyoneBut: 'gizmo', kind: 'review', status: 'cleared', object: SHA });
  assert.equal(r.status, 200, r.text);
  const bs = await blockers(base);
  assert.equal(bs.length, 1, JSON.stringify(bs)); assert.equal(bs[0].kind, 'review'); assert.equal(bs[0].status, 'cleared');
}));

test('#2270 K6 the deploy gate finds the yes on the reviewed card itself', () => withServer(async (base) => {
  await reviewed(base);
  assert.equal((await up(base, 'gizmo', { anyoneBut: 'gizmo', kind: 'permission', status: 'open', object: DIG })).status, 200);
  // #2478: a seat yes carries give's plan line or claim refuses it; this row is about the kind/key lookup, so the hand clear says it
  assert.equal((await up(base, 'ada', { anyoneBut: 'gizmo', kind: 'permission', status: 'cleared', object: DIG, note: 'plan: unknown (K6 clears by hand)' })).status, 200);
  const c = await claimDeploy({ api: base, card: 7, sha: SHA2, by: 'gizmo' }).catch((e) => e);
  assert.ok(c.runId, `claimed: ${c.message ?? ''}`);
  const rev = ofKind(await blockers(base), 'review')[0];
  assert.equal(rev?.object, SHA, 'and the review that preceded the ask is still on the card, with its sha');
}));

test('#2270 K7 a full-array write whose kind-less entry could mean either is never checked against the review', () => withServer(async (base) => {
  await reviewed(base);
  assert.equal((await up(base, 'gizmo', { anyoneBut: 'gizmo', kind: 'permission', status: 'open', object: DIG })).status, 200);
  const card = (await api(base, 'GET', '/api/cards/7')).body;
  const rev = ofKind(card.blockers, 'review')[0];
  const r = await api(base, 'PATCH', '/api/cards/7', { by: 'ada', ifVersion: card.version,
    blockers: [rev, { anyoneBut: 'gizmo', status: 'cleared', object: DIG }] });
  assert.equal(r.status, 400, r.text);
  assert.doesNotMatch(r.text, new RegExp(SHA), 'the refusal is not about the review\'s sha: that entry was never what this write meant');
  assert.equal(ofKind(await blockers(base), 'permission')[0].status, 'open', 'nothing changed');
}));
