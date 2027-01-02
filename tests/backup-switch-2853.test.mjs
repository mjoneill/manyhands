/**
 * #2853 — ONE SWITCH BEFORE A PRIVATE CONVERSATION LEAVES, the board owner's. An agent whose own model is on a private
 * address may have a backup outside it, and the backup answers only while that switch says yes. What counts is where it
 * stands at the moment it is needed. Each "off" row starts from a record that IS on.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as module from '../core/backup-switch.mjs';
const { leavesPrivate, pairId, standing, openOutage, ownerAnswer } = module;

const OWN = { model: 'near', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:9/v1' };
const FAR = { model: 'far', protocol: 'openai-completions', baseUrl: 'https://models.example/v1' };
const of = (x = {}) => pairId({ seat: 'pip', ownId: 'm/near', own: OWN, backupId: 'm/far', backup: FAR, ...x });
const AT = '2027-01-02T12:00:00.000Z';
const pair = of();
const outage = { id: 'o1', since: AT, pair };
const ON = Object.freeze({ pair, outage, ownerSeat: 'hu', owner: { answer: 'always', at: AT, by: 'hu', pair } });

test('S0 only a private own model with a backup outside it asks', () => {
  assert.equal(leavesPrivate(OWN, FAR), true);
  assert.equal(leavesPrivate(OWN, OWN), false);
  assert.equal(leavesPrivate(FAR, OWN), false);
  assert.equal(leavesPrivate(FAR, FAR), false);
  assert.equal(leavesPrivate({ ...OWN, baseUrl: '::::' }, FAR), true, 'an own address that cannot be read counts as private');
  assert.equal(leavesPrivate(OWN, { ...FAR, baseUrl: '::::' }), true, 'and a backup address that cannot be read counts as outside');
});

test('S1 the owner\'s yes: on. Missing, no, unreadable, or someone else\'s: off', () => {
  assert.deepEqual(standing(ON), { on: true, owner: 'always' });
  const off = (x) => { const s = standing({ ...ON, ...x }); assert.equal(s.on, false, JSON.stringify(x)); return s.owner; };
  assert.equal(off({ owner: null }), 'unanswered');
  assert.equal(off({ owner: { ...ON.owner, answer: 'no' } }), 'no');
  assert.equal(off({ owner: { ...ON.owner, answer: 'yes' } }), 'unanswered', 'not one of the three answers');
  for (const bad of ['always', 7, true, [], {}]) off({ owner: bad });
  assert.equal(standing({ ...ON, pair: null }).on, false, 'no pair to compare: off');
  assert.equal(off({ ownerSeat: 'hal' }), 'unanswered', 'the board has another owner now');
  assert.equal(off({ ownerSeat: null, owner: { ...ON.owner, by: null } }), 'unanswered', 'no owner named: no owner\'s yes');
  assert.equal(standing().on, false);
});

test('S2 a yes is for that agent, that own model and that backup: any of them changed turns it off', () => {
  const others = [of({ seat: 'pop' }), of({ ownId: 'm/other' }), of({ own: { ...OWN, baseUrl: 'http://127.0.0.1:10/v1' } }), of({ own: { ...OWN, model: 'near-2' } }),
    of({ backupId: 'm/other' }), of({ backup: { ...FAR, baseUrl: 'https://elsewhere.example/v1' } }), of({ backup: { ...FAR, model: 'far-2' } })];
  assert.equal(new Set([pair, ...others]).size, 8, 'each change gives another pair');
  for (const p of others) assert.deepEqual(standing({ ...ON, pair: p, outage: { ...outage, pair: p } }), { on: false, owner: 'unanswered' });
  assert.equal(of(), pair, 'the same pair is the same id');
  assert.match(pair, /^[0-9a-f]{64}$/, 'a digest: an address is never kept in the answer');
});

test('S3 "until it is back" is on only in the outage it was given in', () => {
  const owner = { ...ON.owner, answer: 'until-back', outage: 'o1' };
  assert.equal(standing({ ...ON, owner }).on, true);
  assert.equal(standing({ ...ON, owner, outage: null }).on, false, 'the outage is over');
  assert.equal(standing({ ...ON, owner, outage: { ...outage, id: 'o2' } }).on, false, 'another outage');
  assert.equal(standing({ ...ON, owner: { ...owner, outage: undefined }, outage: { ...outage, id: undefined } }).on, false, 'two missing ids are not the same outage');
  assert.equal(standing({ ...ON, outage: null }).on, true, 'control: "always" needs no outage');
});

test('S4 an outage keeps its first start; a new one has a new id even with the same start', () => {
  const now = Date.parse('2027-01-02T12:20:00.000Z');
  const a = openOutage(null, { pair, since: AT, nowMs: now });
  assert.equal(a.since, AT); assert.equal(a.pair, pair); assert.ok(a.id);
  assert.equal(openOutage(a, { pair, since: '2027-01-02T12:10:00.000Z', nowMs: now }), a, 'already open: unchanged');
  assert.notEqual(openOutage(null, { pair, since: AT, nowMs: now }).id, a.id);
  assert.notEqual(openOutage(a, { pair: of({ seat: 'pop' }), since: AT, nowMs: now }).id, a.id, 'another pair is another outage');
  assert.equal(openOutage(null, { pair, since: '2027-01-02T13:00:00.000Z', nowMs: now }).since, new Date(now).toISOString(), 'never in the future');
  assert.equal(openOutage(null, { pair, since: 'yesterday', nowMs: now }).since, new Date(now).toISOString(), 'an unreadable start is now');
});

test('S5 an answer is taken only for the pair, and the outage, on the record now', () => {
  const now = { pair, outage, at: AT };
  assert.deepEqual(ownerAnswer({ answer: 'always', pair }, { ...now, by: 'hu' }), { value: { answer: 'always', at: AT, by: 'hu', pair } });
  assert.deepEqual(ownerAnswer({ answer: 'no', pair }, { ...now, by: 'hu', outage: null }), { value: { answer: 'no', at: AT, by: 'hu', pair } });
  assert.deepEqual(ownerAnswer({ answer: 'until-back', pair, outage: 'o1' }, { ...now, by: 'hu' }), { value: { answer: 'until-back', at: AT, by: 'hu', pair, outage: 'o1' } });
  const code = (r) => { assert.equal(r.value, undefined); assert.ok(r.error); return r.code; };
  assert.equal(code(ownerAnswer({ answer: 'yes', pair }, { ...now, by: 'hu' })), 'BACKUP_ANSWER_INVALID');
  assert.equal(code(ownerAnswer({ answer: 'always', pair: of({ seat: 'pop' }) }, { ...now, by: 'hu' })), 'BACKUP_PAIR_CHANGED');
  assert.equal(code(ownerAnswer({ answer: 'always' }, { ...now, by: 'hu' })), 'BACKUP_PAIR_CHANGED', 'an answer that names no pair is not taken');
  assert.equal(code(ownerAnswer({ answer: 'always', pair: null }, { ...now, pair: null, by: 'hu' })), 'BACKUP_PAIR_CHANGED', 'nothing to answer about');
  assert.equal(code(ownerAnswer({ answer: 'until-back', pair, outage: 'o1' }, { ...now, by: 'hu', outage: null })), 'OUTAGE_OVER', 'a late answer');
  assert.equal(code(ownerAnswer({ answer: 'until-back', pair, outage: 'o1' }, { ...now, by: 'hu', outage: { ...outage, id: 'o2' } })), 'OUTAGE_OVER');
  assert.equal(code(ownerAnswer({ answer: 'until-back', pair }, { ...now, by: 'hu', outage: { ...outage, id: undefined } })), 'OUTAGE_OVER');
});
