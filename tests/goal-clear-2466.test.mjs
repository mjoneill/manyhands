/**
 * #2466 — WITHDRAW a `/goal`. Before this, the only way off the open-goal list was Done, which says the goal was MET. The
 * owner asked what happens to a goal he no longer wants (12-19 2ecbca93); PO call 17:20Z (option A): the card moves to
 * Done carrying a `goalWithdrawn` record and a `withdrawn` label, so the board shows the truth at a glance and every
 * reader that already drops Done goals (status, the guest wake, both hooks) drops it unchanged. Guards: only a human
 * seat, only a `/goal` card — otherwise "withdrawn" is a way past the Done gate for any card.
 *
 *   W1  THE RULE (pure): `/goal clear|drop|withdraw [#N] [reason]`, who may, and `clear` is a whole word.
 *   W2  WITHDRAW, document path: the card is Done + labelled + carries his words; status and the wake drop it; the
 *       board says so in the room; it is not an escape; status counts it as withdrawn, not met.
 *   W3  THE GUARDS: the field on a hand-made card, or written by an agent seat, is refused; a /goal card still cannot
 *       reach Done with no demonstration and no withdrawal.
 *   W4  WHICH GOAL: bare `clear` with two open goals changes nothing and lists them; `#N` that is not an open /goal
 *       goal changes nothing and says so; bare `clear` with one open goal withdraws it.
 *   W5  REOPEN: a withdrawn goal moved back out of Done loses the record, so it cannot re-enter Done on a stale one.
 *   W6  WITHDRAW, graph path (units on, as production runs): the same as W2, and the graph can tell met from withdrawn.
 *
 * Synthetic seats only (ada is human, gizmo is an agent).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseGoalCommand, openGoalsOf } from '../core/goal-command.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY } from './helpers/graph-executor-proc.mjs';
import { wholeBoardWorld } from './helpers/whole-board-1645.mjs';

const ROSTER = { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human' }, gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' } };
const ROSTER_FILE = path.join(os.tmpdir(), `goal-2466-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ...ROSTER, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
process.once('exit', () => { try { fs.rmSync(ROSTER_FILE, { force: true }); } catch { /* best effort */ } });
const SKIP_PY = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';

const call = async (base, method, route, payload) => {
  const r = await fetch(`${base}${route}`, { method, headers: payload ? { 'content-type': 'application/json' } : {}, ...(payload ? { body: JSON.stringify(payload) } : {}), signal: AbortSignal.timeout(60000) });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { /* not json */ }
  return { status: r.status, text: t, json: j };
};
const cardsOf = async (base) => { const r = await call(base, 'GET', '/api/cards?limit=500'); assert.equal(r.status, 200, r.text.slice(0, 200)); return Array.isArray(r.json) ? r.json : r.json.cards; };
const cardOf = async (base, n) => { const r = await call(base, 'GET', `/api/cards/${n}`); assert.equal(r.status, 200, r.text.slice(0, 200)); return r.json; };
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await new Promise((r) => setTimeout(r, 100)); } };
const say = async (base, author, body) => { const r = await call(base, 'POST', '/api/conversations', { author, body }); assert.equal(r.status, 201, r.text); return r.json; };
const boardSays = (base, re, after) => until(async () => {
  const r = await call(base, 'GET', '/api/conversations?attachedTo=null&limit=50');
  return (r.json || []).find((p) => p.author === 'board' && re.test(p.body) && (!after || p.createdAt > after));
});

test('W1 THE RULE', () => {
  const p = (author, body) => parseGoalCommand({ author, body, roster: ROSTER });
  assert.deepEqual(p('ada', '/goal clear'), { kind: 'clear', shortId: null, reason: '' });
  assert.deepEqual(p('ada', '/goal clear #12 changed my mind'), { kind: 'clear', shortId: 12, reason: 'changed my mind' });
  assert.deepEqual(p('ada', '/goal  CLEAR  #12'), { kind: 'clear', shortId: 12, reason: '' });
  assert.deepEqual(p('ada', '/goal drop not needed now'), { kind: 'clear', shortId: null, reason: 'not needed now' });
  assert.deepEqual(p('ada', '/goal withdraw #3\nsecond line'), { kind: 'clear', shortId: 3, reason: 'second line' });
  assert.deepEqual(p('ada', '/goal clearance of the yard'), { kind: 'set', text: 'clearance of the yard' }, 'a whole word only');
  assert.deepEqual(p('ada', '/goal drop-in visits'), { kind: 'set', text: 'drop-in visits' }, 'a whole word only');
  const n = p('gizmo', '/goal clear #12');
  assert.equal(n.kind, 'note', 'an agent seat may not withdraw');
  assert.match(n.note, /human seat/);
});

async function withdrawFlow(base) {
  const set = await say(base, 'ada', '/goal keep the lights on');
  const g = set.goal.shortId;
  assert.ok(Number.isInteger(g), 'precondition: the goal card exists');
  const clr = await say(base, 'ada', `/goal clear #${g} no longer wanted`);
  assert.deepEqual(clr.goalWithdrawn, { shortId: g }, `the answer names the withdrawn goal (${JSON.stringify(clr).slice(0, 300)})`);
  const c = await cardOf(base, g);
  assert.equal(c.column, 'done', 'it leaves the open list the way every reader already reads it');
  assert.ok(c.labels.includes('withdrawn'), 'and the board shows it was withdrawn, not met');
  assert.equal(c.goalWithdrawn?.by, 'ada');
  assert.equal(c.goalWithdrawn?.post, clr.id, 'linked to the post that withdrew it');
  assert.equal(c.goalWithdrawn?.reason, 'no longer wanted', 'his words kept');
  assert.ok(typeof c.goalWithdrawn?.at === 'string' && c.goalWithdrawn.at, 'stamped by the server');
  assert.deepEqual(openGoalsOf(await cardsOf(base)).map((x) => x.shortId), [], 'the wake line drops it');
  const said = await boardSays(base, new RegExp(`#${g}\\b.*withdrawn`, 'is'));
  assert.ok(said, 'the board says so in the room');
  const before = new Date().toISOString();
  await say(base, 'ada', '/goal status');
  const st = await boardSays(base, /Open goals/, before);
  assert.ok(st, 'status answered');
  assert.ok(!st.body.includes(`#${g} `), `status no longer lists it:\n${st.body}`);
  assert.match(st.body, /1 withdrawn/, `status counts it as withdrawn:\n${st.body}`);
  assert.match(st.body, /0 met/, `and not as met:\n${st.body}`);
  const esc = await call(base, 'GET', '/api/escapes');
  if (esc.status === 200) assert.ok(!esc.json.escapes.some((e) => e.card === g), 'a withdrawal is not an escape');
  return { g, escapesStatus: esc.status };
}

test('W2 WITHDRAW, document path', async () => {
  const s = await startRestServer({ board: makeBoardFixture({ conversations: [] }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try { await withdrawFlow(s.baseUrl); } finally { await s.stop(); }
});

test('W3 THE GUARDS', async () => {
  const s = await startRestServer({ board: makeBoardFixture({ conversations: [] }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try {
    const plain = await call(s.baseUrl, 'POST', '/api/cards', { title: 'an ordinary goal card', type: 'goal', createdBy: 'ada' });
    assert.equal(plain.status, 201, plain.text);
    const w = { by: 'ada', column: 'done', goalWithdrawn: { reason: 'skip the gate' } };
    const r1 = await call(s.baseUrl, 'PATCH', `/api/cards/${plain.json.shortId}`, w);
    assert.equal(r1.status, 400, `a hand-made card cannot be withdrawn past the gate: ${r1.text.slice(0, 200)}`);
    assert.match(r1.json?.error || '', /\/goal/);
    assert.notEqual((await cardOf(s.baseUrl, plain.json.shortId)).column, 'done');

    const g = (await say(s.baseUrl, 'ada', '/goal a real goal')).goal.shortId;
    const r2 = await call(s.baseUrl, 'PATCH', `/api/cards/${g}`, { ...w, by: 'gizmo' });
    assert.equal(r2.status, 400, `an agent seat cannot withdraw: ${r2.text.slice(0, 200)}`);
    assert.match(r2.json?.error || '', /human/);
    const r3 = await call(s.baseUrl, 'PATCH', `/api/cards/${g}`, { by: 'ada', column: 'done' });
    assert.equal(r3.status, 409, `with no withdrawal and no demonstration, the Done gate still holds: ${r3.text.slice(0, 200)}`);
    assert.notEqual((await cardOf(s.baseUrl, g)).column, 'done');
    const again = await say(s.baseUrl, 'gizmo', `/goal clear #${g}`);
    assert.equal(again.goalWithdrawn, undefined);
    assert.notEqual((await cardOf(s.baseUrl, g)).column, 'done', 'the command from an agent changes nothing');
  } finally { await s.stop(); }
});

test('W4 WHICH GOAL', async () => {
  const s = await startRestServer({ board: makeBoardFixture({ conversations: [] }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try {
    const a = (await say(s.baseUrl, 'ada', '/goal first')).goal.shortId;
    const b = (await say(s.baseUrl, 'ada', '/goal second')).goal.shortId;
    const t0 = new Date().toISOString();
    const bare = await say(s.baseUrl, 'ada', '/goal clear');
    assert.equal(bare.goalWithdrawn, undefined, 'two open goals: a bare clear withdraws neither');
    const asked = await boardSays(s.baseUrl, /which/i, t0);
    assert.ok(asked && asked.body.includes(`#${a}`) && asked.body.includes(`#${b}`) && asked.body.includes('/goal clear #'), `the board lists them and says how: ${asked?.body}`);
    assert.deepEqual(openGoalsOf(await cardsOf(s.baseUrl)).map((x) => x.shortId), [a, b], 'both still open');

    const hand = await call(s.baseUrl, 'POST', '/api/cards', { title: 'hand-made', type: 'goal', createdBy: 'ada' });
    const t1 = new Date().toISOString();
    const wrong = await say(s.baseUrl, 'ada', `/goal clear #${hand.json.shortId}`);
    assert.equal(wrong.goalWithdrawn, undefined);
    assert.ok(await boardSays(s.baseUrl, new RegExp(`#${hand.json.shortId}\\b.*not an open`, 'is'), t1), 'a number that is not an open /goal goal is answered, not obeyed');
    assert.notEqual((await cardOf(s.baseUrl, hand.json.shortId)).column, 'done');

    await say(s.baseUrl, 'ada', `/goal clear #${a}`);
    const one = await say(s.baseUrl, 'ada', '/goal clear');
    assert.deepEqual(one.goalWithdrawn, { shortId: b }, 'one open goal left: a bare clear means that one');
    assert.deepEqual(openGoalsOf(await cardsOf(s.baseUrl)), []);
  } finally { await s.stop(); }
});

test('W5 REOPEN drops the withdrawal', async () => {
  const s = await startRestServer({ board: makeBoardFixture({ conversations: [] }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try {
    const g = (await say(s.baseUrl, 'ada', '/goal come back later')).goal.shortId;
    assert.deepEqual((await say(s.baseUrl, 'ada', `/goal clear #${g}`)).goalWithdrawn, { shortId: g });
    const back = await call(s.baseUrl, 'PATCH', `/api/cards/${g}`, { by: 'ada', column: 'backlog' });
    assert.equal(back.status, 200, back.text.slice(0, 200));
    const c = await cardOf(s.baseUrl, g);
    assert.equal(c.goalWithdrawn, undefined, 'the record goes with the move out of Done');
    assert.ok(!c.labels.includes('withdrawn'), 'and so does the label');
    assert.deepEqual(openGoalsOf(await cardsOf(s.baseUrl)).map((x) => x.shortId), [g], 'it is open again');
    const redo = await call(s.baseUrl, 'PATCH', `/api/cards/${g}`, { by: 'ada', column: 'done' });
    assert.equal(redo.status, 409, `it cannot re-enter Done on the stale withdrawal: ${redo.text.slice(0, 200)}`);
  } finally { await s.stop(); }
});

test('W6 WITHDRAW, graph path (units on, as production runs)', { skip: SKIP_PY, timeout: 240000 }, async () => {
  const w = await wholeBoardWorld({ env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try {
    const { g, escapesStatus } = await withdrawFlow(w.rest.baseUrl);
    assert.equal(escapesStatus, 200, 'the escape count was really read on this path');
    const q = `PREFIX scrum: <https://scrumboard.local/ns#> PREFIX schema: <https://schema.org/>
      SELECT ?by ?reason WHERE { ?c a scrum:Card ; schema:identifier "${g}" ; scrum:goalWithdrawnBy ?by ; scrum:goalWithdrawnReason ?reason }`;
    const rows = await until(async () => {
      const r = await call(w.rest.baseUrl, 'POST', '/api/graph', { query: q });
      return r.status === 200 && (r.json?.rows || []).length ? r.json.rows : null;
    }, 20000);
    assert.ok(rows, 'the graph can tell a withdrawn goal from a met one');
    assert.match(String(rows[0].by), /ada$/);
    assert.equal(String(rows[0].reason), 'no longer wanted');
  } finally { await w.stop(); }
});
