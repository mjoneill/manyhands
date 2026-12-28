/**
 * #2753 — A HOLD FOLLOWS THE PROVIDER THAT CAUSED IT.
 *
 * An own-model hold applies only while the seat still calls that provider: another model on the same provider keeps it,
 * another provider ends it on the next runner decision. A backup hold follows the current backup provider: changed or
 * removed ends it, unchanged remains. A legacy hold without a recorded provider keeps today's time-only rule.
 *
 * Synthetic seats, models and authors only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { guestOnce } from '../core/guest-loop.mjs';
import { ModelRefusedError } from '../core/model-adapter.mjs';
import { planHoldApplies, planHoldFromCall, planHoldFromError, modelProvider, PLAN_HOLD_STEP_MS } from '../core/plan-hold.mjs';
import { rowToBoard } from '../core/model-call-row.mjs';
import { seatStatus } from '../core/seat-chat-view.mjs';
import { chatOutcomeOf } from '../core/guest-chat.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const NOW = Date.parse('2026-12-27T15:00:00.000Z');
const HOUR = 3600_000;
const LIMIT = 'Plan usage limit reached (weekly, resets in 1d 16h)';
const NO_CREDIT = 'Insufficient credits. Add more credit.';
const refusal = (status, text) => new ModelRefusedError(status, 'refused', { error: { message: text } });
const at = (ms) => new Date(ms).toISOString();

// ── pure: the shared rule ───────────────────────────────────────────────────
const OWN_A = { model: 'own-a', protocol: 'openai-completions', baseUrl: 'http://provider-a.test/v1' };
const OWN_A_2 = { model: 'own-a-2', protocol: 'openai-completions', baseUrl: 'http://provider-a.test/v1' };
const OWN_B = { model: 'own-b', protocol: 'openai-completions', baseUrl: 'http://provider-b.test/v1' };
const SPARE_B = { model: 'spare-b', protocol: 'openai-completions', baseUrl: 'http://provider-b.test/v1', modelKey: 'spare-b' };
const SPARE_B_2 = { model: 'spare-b-2', protocol: 'openai-completions', baseUrl: 'http://provider-b.test/v1', modelKey: 'spare-b-2' };
const SPARE_C = { model: 'spare-c', protocol: 'openai-completions', baseUrl: 'http://provider-c.test/v1', modelKey: 'spare-c' };
const holdAt = (over = {}) => ({ holdUntil: at(NOW + 30 * 60_000), holdKind: 'plan', ...over });

test('#2753 pure: a hold follows its provider; legacy holds stay time-only', () => {
  const ownHold = holdAt({ holdOf: 'own', holdProvider: modelProvider(OWN_A) });
  const seatA = { model: OWN_A };
  const seatA2 = { model: OWN_A_2 };
  const seatB = { model: OWN_B };
  assert.equal(planHoldApplies(ownHold, seatA, NOW), true);
  assert.equal(planHoldApplies(ownHold, seatA2, NOW), true, 'another model on the same provider keeps the hold');
  assert.equal(planHoldApplies(ownHold, seatB, NOW), false, 'another provider ends it');
  assert.equal(planHoldApplies(ownHold, null, NOW), true, 'a missing current address keeps the time-only hold');
  assert.equal(planHoldApplies({ ...ownHold, holdProvider: undefined }, seatB, NOW), true, 'legacy own hold with neither provider recorded stays time-only');

  // Pre-#2753 own holds recorded the provider in failureEpisode.provider, not holdProvider. The old own hold follows it.
  const oldOwnHold = holdAt({ holdOf: 'own', provider: modelProvider(OWN_A) });
  assert.equal(planHoldApplies(oldOwnHold, seatA, NOW), true);
  assert.equal(planHoldApplies(oldOwnHold, seatA2, NOW), true, 'another model on the same provider keeps the old own hold');
  assert.equal(planHoldApplies(oldOwnHold, seatB, NOW), false, 'switching provider ends the old own hold');
  const oldUnmarkedOwnHold = holdAt({ provider: modelProvider(OWN_A) });
  assert.equal(planHoldApplies(oldUnmarkedOwnHold, seatA, NOW), true, 'an unmarked old own hold also uses the recorded provider');
  assert.equal(planHoldApplies(oldUnmarkedOwnHold, seatB, NOW), false);
  assert.equal(planHoldApplies(holdAt({ holdOf: 'own' }), seatB, NOW), true, 'neither provider nor holdProvider: time-only');
  assert.equal(planHoldApplies(holdAt({ holdOf: 'own', holdProvider: modelProvider(OWN_A), provider: modelProvider(OWN_B) }), seatA, NOW), true, 'holdProvider wins over the legacy field');

  const backupHold = holdAt({ holdOf: 'backup', holdProvider: modelProvider(SPARE_B) });
  const withBackup = (spec) => ({ model: OWN_B, backupModel: spec ? { key: spec.modelKey, spec } : null });
  assert.equal(planHoldApplies(backupHold, withBackup(SPARE_B), NOW), true);
  assert.equal(planHoldApplies(backupHold, withBackup(SPARE_B_2), NOW), true, 'a backup model on the same provider keeps it');
  assert.equal(planHoldApplies(backupHold, withBackup(SPARE_C), NOW), false, 'a backup on another provider ends it');
  assert.equal(planHoldApplies(backupHold, withBackup(null), NOW), false, 'a removed backup ends it');
  assert.equal(planHoldApplies(backupHold, { model: OWN_B, backupModel: { key: null, gone: true } }, NOW), false, 'a gone backup ends it');
  assert.equal(planHoldApplies({ ...backupHold, holdProvider: undefined }, withBackup(null), NOW), true, 'legacy backup hold unchanged');
  assert.equal(planHoldApplies({ ...backupHold, holdProvider: undefined }, withBackup(SPARE_C), NOW), true, 'legacy backup hold ignores a changed backup');
  // failureEpisodeKey keyed the primary agent's provider even when the backup failed, so an old backup hold's
  // `provider` must not be treated as its backup provider: its origin is unknown, time alone decides.
  const oldBackupWithPrimaryOnly = holdAt({ holdOf: 'backup', provider: modelProvider(OWN_B) });
  assert.equal(planHoldApplies(oldBackupWithPrimaryOnly, withBackup(SPARE_B), NOW), true);
  assert.equal(planHoldApplies(oldBackupWithPrimaryOnly, withBackup(SPARE_C), NOW), true, 'old backup hold does not infer a changed backup provider from the primary provider');
  assert.equal(planHoldApplies(oldBackupWithPrimaryOnly, withBackup(null), NOW), true, 'old backup hold does not infer a removed backup from the primary provider');
  assert.equal(planHoldApplies(oldBackupWithPrimaryOnly, withBackup(SPARE_B), null), true, 'expired hourly try for an old backup hold stays time-only');

  assert.equal(planHoldApplies(holdAt({ holdOf: 'own', holdProvider: modelProvider(OWN_A) }), seatA, NOW + PLAN_HOLD_STEP_MS + 1), false, 'time still ends a hold');
  assert.equal(planHoldApplies(holdAt({ holdProvider: modelProvider(OWN_A) }), seatA, null), true, 'provider-only check for an expired hourly try');
  assert.equal(planHoldApplies(holdAt({ holdProvider: modelProvider(OWN_A) }), seatB, null), false, 'provider-only check still rejects a changed provider');
  assert.equal(planHoldApplies(null, seatA, NOW), false);
  assert.equal(planHoldApplies(holdAt({ holdOf: 'own', holdProvider: modelProvider(OWN_A) }), seatA, NOW), true);
});

test('#2753 pure: one old-shape table for the runner and the page — no confident old address keeps time-only; known addresses follow their model', () => {
  const limitRow = (over = {}) => ({
    ok: false, at: at(NOW), error: `model provider refused (429): rate limited — provider said: ${LIMIT}`, ...over,
  });
  const t = NOW + 5 * 60_000;
  const seat = (own, backup = null) => ({
    seatKey: 'seat-one', model: own,
    backupModel: backup ? { key: backup.modelKey ?? backup.model, spec: backup } : null,
  });
  const seatA = seat(OWN_A);
  const seatA2 = seat(OWN_A_2);
  const seatB = seat(OWN_B);
  const seatOtherProtocol = seat({ model: 'own-p', protocol: 'ollama-native' });
  const backupB = seat(OWN_A, SPARE_B);
  const backupB2 = seat(OWN_A, SPARE_B_2);
  const backupC = seat(OWN_A, SPARE_C);
  const backupRemoved = seat(OWN_A, null);
  const backupGone = { seatKey: 'seat-one', model: OWN_A, backupModel: { key: null, gone: true } };
  const backupProtocolOnly = seat(OWN_A, { model: 'spare-p', protocol: OWN_A.protocol });
  const ownAddressRow = limitRow({ provider: OWN_A.baseUrl, protocol: OWN_A.protocol, model: OWN_A.model });
  const backupAddressRow = limitRow({ provider: SPARE_B.baseUrl, protocol: SPARE_B.protocol, model: SPARE_B.model });
  const markedBackupRow = limitRow({ provider: SPARE_B.baseUrl, protocol: SPARE_B.protocol, model: SPARE_B.model, backupFor: OWN_A.model });
  const protocolRow = limitRow({ protocol: OWN_A.protocol, model: OWN_A.model });
  const cases = [
    // Old shapes whose provider cannot be named confidently: both runner and page keep the time-only hold.
    ['own hold with no provider recorded', holdAt({ holdOf: 'own' }), seatB, limitRow({}), true],
    ['own hold with missing provider fields', holdAt({ holdOf: 'own', holdProvider: undefined, provider: undefined }), seatB, protocolRow, true],
    ['own hold with empty provider fields', holdAt({ holdOf: 'own', holdProvider: '', provider: '' }), seatB, limitRow({ provider: '', protocol: OWN_A.protocol }), true],
    ['own hold with unknown legacy provider', holdAt({ holdOf: 'own', provider: 'unknown' }), seatB, limitRow({ provider: 'unknown' }), true],
    ['own hold with unknown holdProvider', holdAt({ holdOf: 'own', holdProvider: 'unknown' }), seatB, limitRow({ provider: 'unknown' }), true],
    ['own hold with protocol-only legacy provider', holdAt({ holdOf: 'own', provider: OWN_A.protocol }), seatB, protocolRow, true],
    ['own hold with protocol-only legacy provider against another protocol', holdAt({ holdOf: 'own', provider: OWN_A.protocol }), seatOtherProtocol, protocolRow, true],
    ['own hold with protocol-only holdProvider', holdAt({ holdOf: 'own', holdProvider: OWN_A.protocol }), seatB, limitRow({ provider: OWN_A.protocol }), true],
    ['call row with null provider and a protocol', holdAt({ holdOf: 'own', provider: OWN_A.protocol }), seatB, limitRow({ provider: null, protocol: OWN_A.protocol }), true],
    ['backup hold with no holdProvider (legacy primary provider only)', holdAt({ holdOf: 'backup', provider: OWN_B.baseUrl }), backupRemoved, limitRow({}), true],
    ['backup hold with protocol-only holdProvider, backup changed', holdAt({ holdOf: 'backup', holdProvider: SPARE_B.protocol }), backupC, limitRow({ provider: SPARE_B.protocol, backupFor: OWN_A.model }), true],
    ['backup hold with protocol-only holdProvider, backup removed', holdAt({ holdOf: 'backup', holdProvider: SPARE_B.protocol }), backupRemoved, limitRow({ provider: SPARE_B.protocol, backupFor: OWN_A.model }), true],

    // Known old addresses follow the current corresponding model address.
    ['old own address, same provider, another model', holdAt({ holdOf: 'own', holdProvider: OWN_A.baseUrl }), seatA2, ownAddressRow, true],
    ['old own address changed', holdAt({ holdOf: 'own', holdProvider: OWN_A.baseUrl }), seatB, ownAddressRow, false],
    ['old own address with current address missing', holdAt({ holdOf: 'own', provider: OWN_A.baseUrl }), seatOtherProtocol, ownAddressRow, true],
    ['holdProvider wins over legacy provider', holdAt({ holdOf: 'own', holdProvider: OWN_A.baseUrl, provider: OWN_B.baseUrl }), seatA, ownAddressRow, true],
    ['old own unmarked address, same provider', holdAt({ provider: OWN_A.baseUrl }), seatA, ownAddressRow, true],
    ['old own unmarked address changed', holdAt({ provider: OWN_A.baseUrl }), seatB, ownAddressRow, false],
    ['old backup address, same provider, another model', holdAt({ holdOf: 'backup', holdProvider: SPARE_B.baseUrl }), backupB2, markedBackupRow, true],
    ['old backup address changed', holdAt({ holdOf: 'backup', holdProvider: SPARE_B.baseUrl }), backupC, markedBackupRow, false],
    ['old backup address, removed backup', holdAt({ holdOf: 'backup', holdProvider: SPARE_B.baseUrl }), backupRemoved, markedBackupRow, false],
    ['old backup address, gone backup', holdAt({ holdOf: 'backup', holdProvider: SPARE_B.baseUrl }), backupGone, markedBackupRow, false],
    ['old backup address, current backup address missing', holdAt({ holdOf: 'backup', holdProvider: SPARE_B.baseUrl }), backupProtocolOnly, markedBackupRow, true],
    ['old unmarked backup address, same provider', holdAt({ holdOf: 'backup', holdProvider: SPARE_B.baseUrl }), backupB, backupAddressRow, true],
    ['old unmarked backup address changed', holdAt({ holdOf: 'backup', holdProvider: SPARE_B.baseUrl }), backupC, backupAddressRow, false],
    ['old unmarked backup address, removed backup', holdAt({ holdOf: 'backup', holdProvider: SPARE_B.baseUrl }), backupRemoved, backupAddressRow, false],
  ];
  for (const [name, episode, agent, row, keep] of cases) {
    assert.equal(planHoldApplies(episode, agent, NOW), keep, `runner: ${name}`);
    assert.equal(Boolean(planHoldFromCall(row, t, agent)), keep, `page: ${name}`);
    assert.equal(seatStatus({ lastCall: row, agent, now: t }).state, keep ? 'on-hold' : 'idle', `page status: ${name}`);
  }
  // The same old shape through the board wire (provider missing, protocol only).
  const wireProtocol = rowToBoard(limitRow({ provider: null, protocol: OWN_A.protocol, model: OWN_A.model }), { model: OWN_A });
  assert.equal(wireProtocol.provider, null);
  assert.equal(wireProtocol.protocol, OWN_A.protocol);
  assert.equal(Boolean(planHoldFromCall(wireProtocol, t, seatB)), true, 'wire: protocol-only row keeps the old time-only hold');
  assert.equal(seatStatus({ lastCall: wireProtocol, agent: seatB, now: t }).state, 'on-hold');
  // The expiry/hourly-try check keeps the same guard.
  assert.equal(planHoldApplies(holdAt({ holdOf: 'own', provider: 'unknown' }), seatB, null), true, 'unknown old provider in the expiry check');
  assert.equal(planHoldApplies(holdAt({ holdOf: 'own', provider: OWN_A.protocol }), seatB, null), true, 'bare protocol in the expiry check');
  assert.equal(planHoldApplies(holdAt({ holdOf: 'own', provider: OWN_A.baseUrl }), seatB, null), false, 'known changed address in the expiry check');
});

test('#2753 pure: the chat page stops showing a hold from a provider the seat no longer uses', () => {
  const row = {
    ok: false, at: at(NOW), provider: OWN_A.baseUrl, protocol: OWN_A.protocol, model: OWN_A.model,
    error: `model provider refused (429): rate limited — provider said: ${LIMIT}`,
  };
  const agentA = { seatKey: 'seat-one', model: OWN_A, backupModel: null };
  const agentA2 = { seatKey: 'seat-one', model: OWN_A_2, backupModel: null };
  const agentB = { seatKey: 'seat-one', model: OWN_B, backupModel: null };
  assert.ok(planHoldFromCall(row, NOW + 5 * 60_000, agentA));
  assert.ok(planHoldFromCall(row, NOW + 5 * 60_000, agentA2), 'same provider, another model: hold remains');
  assert.equal(planHoldFromCall(row, NOW + 5 * 60_000, agentB), null, 'changed provider: no stale hold');

  const legacyRow = { ok: false, at: at(NOW), error: `model provider refused (429): rate limited — provider said: ${LIMIT}` };
  assert.ok(planHoldFromCall(legacyRow, NOW + 5 * 60_000, agentB), 'a legacy row with no recorded provider keeps today\'s rule');

  assert.equal(seatStatus({ lastCall: row, agent: agentA, now: NOW + 5 * 60_000 }).state, 'on-hold');
  assert.equal(seatStatus({ lastCall: row, agent: agentA2, now: NOW + 5 * 60_000 }).state, 'on-hold');
  assert.equal(seatStatus({ lastCall: row, agent: agentB, now: NOW + 5 * 60_000 }).state, 'idle', 'the chat page no longer reports the stale hold');

  const backupRow = {
    ok: false, at: at(NOW), provider: SPARE_B.baseUrl, model: SPARE_B.model,
    error: `model provider refused (429): rate limited — provider said: ${LIMIT}`,
  };
  const backupAgent = (spec) => ({ seatKey: 'seat-one', model: OWN_A, backupModel: spec ? { key: spec.modelKey, spec } : null });
  assert.ok(planHoldFromCall(backupRow, NOW + 5 * 60_000, backupAgent(SPARE_B)));
  assert.ok(planHoldFromCall(backupRow, NOW + 5 * 60_000, backupAgent(SPARE_B_2)));
  assert.equal(planHoldFromCall(backupRow, NOW + 5 * 60_000, backupAgent(SPARE_C)), null, 'backup changed provider');
  assert.equal(planHoldFromCall(backupRow, NOW + 5 * 60_000, backupAgent(null)), null, 'backup removed');
  assert.equal(seatStatus({ lastCall: backupRow, agent: backupAgent(SPARE_C), now: NOW + 5 * 60_000 }).state, 'idle');

  const creditRow = {
    ok: false, at: at(NOW), provider: OWN_A.baseUrl,
    error: `model provider refused (402): refused — provider said: ${NO_CREDIT}`,
  };
  assert.equal(seatStatus({ lastCall: creditRow, agent: agentA, now: NOW + 5 * 60_000 }).state, 'on-hold');
  assert.equal(seatStatus({ lastCall: creditRow, agent: agentB, now: NOW + 5 * 60_000 }).state, 'idle', 'credit hold also follows the provider');

  // A legacy board row without backupFor keeps the old provider-only reading where providers are distinct.
  const legacyBackupRow = { ...backupRow };
  delete legacyBackupRow.backupFor;
  assert.ok(planHoldFromCall(legacyBackupRow, NOW + 5 * 60_000, backupAgent(SPARE_B)), 'legacy backup row, same provider');
  assert.equal(planHoldFromCall(legacyBackupRow, NOW + 5 * 60_000, backupAgent(SPARE_C)), null, 'legacy backup row, changed provider');
  assert.equal(planHoldFromCall(legacyBackupRow, NOW + 5 * 60_000, backupAgent(null)), null, 'legacy backup row, removed backup');
});

// ── guestOnce: the hold records its provider, plan and credit unchanged ─────
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfp2753-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
let seq = 0;
const wakeOf = () => ({ kind: 'channel', id: `w${++seq}`, author: 'author-one', body: 'a waiting message', createdAt: '2026-12-27T14:00:00Z', deliveries: [`d${seq}`] });
async function oneTurn({ agent, callModel, failureEpisode = null, backupEpisode = null, ledgerSink = null }) {
  const posts = []; const eps = []; const backupEps = [];
  const r = await guestOnce({
    agent, wake: wakeOf(), callModel, failureEpisode, backupEpisode, now: () => at(NOW),
    onFailureEpisode: async (ep) => { eps.push(ep); },
    onBackupEpisode: async (ep) => { backupEps.push(ep); },
    post: async (p) => { posts.push(p); return { id: `p${posts.length}` }; },
    ledgerSink: ledgerSink ? async (row) => { const saved = await ledgerSink(row); return { id: saved?.id ?? `r${seq}` }; } : null,
    ledgerFile: path.join(dir, `ledger-${seq}.jsonl`),
  });
  return { r, posts, eps, backupEps };
}

test('#2753 guestOnce: an own plan or credit hold records holdOf own and its provider; a backup hold records the backup provider', async () => {
  const ownAgent = { seatKey: 'seat-one', name: 'Seat One', residency: 'guest', model: OWN_A };
  const plan = await oneTurn({ agent: ownAgent, callModel: async () => { throw refusal(429, LIMIT); } });
  assert.equal(plan.r.held, true);
  assert.equal(plan.eps.at(-1).holdOf, 'own');
  assert.equal(plan.eps.at(-1).holdKind, 'plan');
  assert.equal(plan.eps.at(-1).holdProvider, modelProvider(OWN_A));

  const credit = await oneTurn({ agent: ownAgent, callModel: async () => { throw refusal(402, NO_CREDIT); } });
  assert.equal(credit.r.held, true);
  assert.equal(credit.eps.at(-1).holdOf, 'own');
  assert.equal(credit.eps.at(-1).holdKind, 'credit');
  assert.equal(credit.eps.at(-1).holdProvider, modelProvider(OWN_A));

  const backupAgent = { seatKey: 'seat-one', name: 'Seat One', residency: 'guest', model: OWN_A, backupModel: { key: SPARE_B.modelKey, spec: SPARE_B } };
  const both = await oneTurn({ agent: backupAgent, callModel: async () => { throw refusal(429, LIMIT); } });
  assert.equal(both.r.held, true);
  assert.equal(both.eps.at(-1).holdOf, 'backup');
  assert.equal(both.eps.at(-1).holdProvider, modelProvider(SPARE_B));
  assert.equal(both.eps.at(-1).holdKind, 'plan');
});

test('#2753 guestOnce backup ledger row: an actual failed backup row names the backup provider and keeps its origin to the page', async () => {
  const ownSpec = { model: 'own-model', protocol: 'openai-completions', baseUrl: 'http://provider-a.test/v1' };
  const spareSpec = { model: 'spare-b-model', protocol: 'openai-completions', baseUrl: 'http://provider-b.test/v1' };
  const agent = { seatKey: 'seat-one', name: 'Seat One', residency: 'guest', model: ownSpec, backupModel: { key: 'spare-b', spec: spareSpec } };
  const rows = [];
  const { r } = await oneTurn({ agent, callModel: async () => { throw refusal(429, LIMIT); }, ledgerSink: (row) => rows.push(row) });
  assert.equal(r.held, true);
  const ownRow = rows.find((row) => row.model === ownSpec.model);
  const backupRow = rows.find((row) => row.model === spareSpec.model);
  assert.ok(ownRow && backupRow, `guestOnce produced both failed rows: ${JSON.stringify(rows.map((x) => x.model))}`);
  assert.equal(ownRow.backupFor, null, 'the own refusal is explicitly marked as an own-model call, not a backup call');
  assert.equal(backupRow.provider, spareSpec.baseUrl, 'the failed backup row names the backup provider, not the primary');
  assert.equal(backupRow.model, spareSpec.model);
  assert.equal(backupRow.backupFor, ownSpec.model, 'and says which own model it stood in for');

  const pageAgent = (spec) => ({ seatKey: 'seat-one', model: ownSpec, backupModel: spec ? { key: spec.modelKey ?? spec.model, spec } : null });
  const t = NOW + 5 * 60_000;
  assert.ok(planHoldFromCall(backupRow, t, pageAgent(spareSpec)), 'the backup hold is shown while the backup is unchanged');
  assert.ok(planHoldFromCall(backupRow, t, pageAgent({ ...spareSpec, modelKey: 'spare-b-2', model: 'spare-b-2-model' })), 'same backup provider keeps it');
  assert.equal(planHoldFromCall(backupRow, t, pageAgent(SPARE_C)), null, 'changed backup provider ends it');
  assert.equal(planHoldFromCall(backupRow, t, pageAgent(null)), null, 'removed backup ends it');

  const wire = rowToBoard(backupRow, agent);
  assert.equal(wire.provider, spareSpec.baseUrl);
  assert.equal(wire.backupFor, ownSpec.model, 'the board wire keeps the origin marker for the page');
  assert.ok(planHoldFromCall(wire, t, pageAgent(spareSpec)));
  assert.equal(planHoldFromCall(wire, t, pageAgent(SPARE_C)), null);
  assert.equal(planHoldFromCall(wire, t, pageAgent(null)), null);
});

test('#2753 guestOnce backup ledger row: a same-provider backup keeps its origin through the board wire when changed or removed', async () => {
  const shared = { protocol: 'openai-completions', baseUrl: 'http://provider-shared.test/v1' };
  const ownSpec = { model: 'own-shared-model', ...shared };
  const spareSpec = { model: 'spare-shared-model', ...shared };
  const agent = { seatKey: 'seat-one', name: 'Seat One', residency: 'guest', model: ownSpec, backupModel: { key: 'spare-shared', spec: spareSpec } };
  const rows = [];
  const { r } = await oneTurn({ agent, callModel: async () => { throw refusal(429, LIMIT); }, ledgerSink: (row) => rows.push(row) });
  assert.equal(r.held, true);
  const backupRow = rows.find((row) => row.model === spareSpec.model);
  assert.ok(backupRow, 'guestOnce produced the failed backup row');
  const wire = rowToBoard(backupRow, agent);
  assert.equal(wire.provider, shared.baseUrl, 'the backup was on the same provider as the own model');
  assert.equal(wire.backupFor, ownSpec.model, 'so the provider alone cannot say whose call it was; the origin marker does');

  const pageAgent = (spec) => ({ seatKey: 'seat-one', model: ownSpec, backupModel: spec ? { key: spec.model, spec } : null });
  const t = NOW + 5 * 60_000;
  assert.ok(planHoldFromCall(wire, t, pageAgent(spareSpec)));
  assert.ok(planHoldFromCall(wire, t, pageAgent({ ...spareSpec, model: 'spare-shared-2' })), 'another backup on the same provider keeps it');
  assert.equal(planHoldFromCall(wire, t, pageAgent(SPARE_C)), null, 'a backup changed to another provider ends it even though the old provider is still the own one');
  assert.equal(planHoldFromCall(wire, t, pageAgent(null)), null, 'a removed backup ends it even though the old provider is still the own one');

  // Legacy rows written before the origin marker are ambiguous here: same provider could be own or backup. The page
  // keeps the old provider-only reading rather than inventing a backup origin; that limitation is reported with the fix.
  const legacy = { ...wire };
  delete legacy.backupFor;
  assert.ok(planHoldFromCall(legacy, t, pageAgent(SPARE_C)), 'legacy same-provider row cannot be disambiguated');
});

test('#2753 board: an actual guestOnce failed backup row keeps its provider and origin through REST', { timeout: 60000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  try {
    const base = srv.baseUrl;
    const ownSpec = { model: 'own-model', protocol: 'openai-completions', baseUrl: 'http://provider-a.test/v1' };
    const spareSpec = { model: 'spare-b-model', protocol: 'openai-completions', baseUrl: 'http://provider-b.test/v1' };
    const agent = { seatKey: 'seat-one', name: 'Seat One', residency: 'guest', model: ownSpec, backupModel: { key: 'spare-b', spec: spareSpec } };
    const posts = [];
    await oneTurn({
      agent, callModel: async () => { throw refusal(429, LIMIT); },
      ledgerSink: async (row) => {
        const r = await api(base, 'POST', '/api/model-calls', { ...rowToBoard(row, agent), requestId: `req-2753-${posts.length}` });
        posts.push(r);
        return r.body;
      },
    });
    assert.deepEqual(posts.map((p) => p.status), [201, 201], JSON.stringify(posts.map((p) => [p.status, p.body?.error])));
    const calls = (await api(base, 'GET', '/api/model-calls?agent=seat-one')).body.calls;
    const backupWire = calls.find((c) => c.model === spareSpec.model);
    assert.ok(backupWire, 'the failed backup row is on the board');
    assert.equal(backupWire.provider, spareSpec.baseUrl, 'the board row names the backup provider, not the primary');
    assert.equal(backupWire.backupFor, ownSpec.model, 'and keeps the marker saying it was a backup call');
    const t = NOW + 5 * 60_000;
    assert.ok(planHoldFromCall(backupWire, t, agent), 'the page shows the backup hold');
    assert.equal(planHoldFromCall(backupWire, t, { ...agent, backupModel: null }), null, 'the page stops showing it when the backup is removed');
  } finally { await srv.stop(); }
});

test('#2753 guestOnce: a held chat line waits and says nothing private', async () => {
  const agent = { seatKey: 'seat-one', name: 'Seat One', residency: 'guest', model: OWN_A };
  const chatWake = { kind: 'chat', id: `c${++seq}`, author: 'author-one', body: 'a private line', createdAt: '2026-12-27T14:00:00Z', messages: [{ id: `m${seq}`, body: 'a private line' }] };
  const posts = [];
  const r = await guestOnce({
    agent, wake: chatWake, callModel: async () => { throw refusal(429, LIMIT); }, now: () => at(NOW),
    post: async (p) => { posts.push(p); return { id: 'p' }; }, ledgerFile: path.join(dir, `chat-${seq}.jsonl`),
  });
  assert.equal(r.held, true);
  assert.equal(chatOutcomeOf(r), null, 'the chat line still waits');
  assert.equal(posts.length, 1, 'the room gets the hold line');
  assert.doesNotMatch(posts[0].body, /a private line/);
});

// ── the real runner ─────────────────────────────────────────────────────────
function vendor(handler) {
  const calls = []; let mode = null;
  const set = (m) => { mode = m; };
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      calls.push(raw);
      const body = handler ? handler(mode) : (mode === 'ok'
        ? [200, { choices: [{ message: { role: 'assistant', content: 'ANSWER: read in order.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 4 } }]
        : (mode === 'credit' ? [402, { error: { message: NO_CREDIT } }] : [429, { error: { message: LIMIT } }]));
      res.statusCode = body[0];
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body[1]));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({
    calls, baseUrl: `http://127.0.0.1:${srv.address().port}`, set, stop: () => new Promise((r) => srv.close(r)),
  })));
}
async function api(base, method, p, body) {
  const r = await fetch(`${base}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  let parsed = null; try { parsed = await r.json(); } catch { /* none */ }
  return { status: r.status, body: parsed };
}
function runOnce(env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'seat-one'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}
async function boardWith({ ownKey, ownUrl, backupKey = null, backupUrl = null, providerKey = ownKey, providerUrl = ownUrl }) {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const base = srv.baseUrl;
  const models = [
    { key: providerKey, model: providerKey === ownKey ? 'own-model' : `${providerKey}-model`, protocol: 'openai-completions', baseUrl: providerUrl },
  ];
  if (backupKey) models.push({ key: backupKey, model: `${backupKey}-model`, protocol: 'openai-completions', baseUrl: backupUrl });
  for (const m of models) assert.equal((await api(base, 'POST', '/api/models', { ...m, by: 'author-one' })).status, 201, JSON.stringify(m));
  const agentBody = {
    seatKey: 'seat-one', prompt: 'Be brief.', modelKey: ownKey, residency: 'guest', contextPolicy: 'artifact-only',
    deliveryMode: 'channel', by: 'author-one', ...(backupKey ? { backupModelKey: backupKey } : {}),
  };
  assert.equal((await api(base, 'POST', '/api/agents', agentBody)).status, 201);
  return { srv, base };
}
async function twoWaiting(base) {
  const ids = [];
  for (const body of ['first waiting message', 'second waiting message']) {
    const m = (await api(base, 'POST', '/api/conversations', { author: 'author-one', body })).body;
    assert.equal((await api(base, 'POST', '/api/deliveries', { to: 'seat-one', conversation: m.id, source: 'fanout', by: 'board' })).status, 201);
    ids.push(m.id);
    await new Promise((r) => setTimeout(r, 15));
  }
  return ids;
}
const openDeliveries = async (base) => (await api(base, 'GET', '/api/deliveries?to=seat-one&open=1')).body.deliveries ?? [];
const allDeliveries = async (base) => {
  const j = (await api(base, 'GET', '/api/deliveries?to=seat-one&all=1')).body;
  return j?.deliveries ?? j ?? [];
};

test('#2753 runner: switching the own provider ends the hold on the next decision and waiting messages come back in order', { timeout: 120000 }, async () => {
  const ownA = await vendor(); const ownB = await vendor();
  await ownA.set('limit'); ownA.calls.length = 0;
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfp2753-r1-'));
  const { srv, base } = await boardWith({ ownKey: 'own-a', ownUrl: ownA.baseUrl });
  // a second model on provider B for the seat to switch to
  assert.equal((await api(base, 'POST', '/api/models', { by: 'author-one', key: 'own-b', model: 'own-b-model', protocol: 'openai-completions', baseUrl: ownB.baseUrl })).status, 201);
  const env = { SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(sdir, 'seat-one.state.json') };
  try {
    const ids = await twoWaiting(base);
    ownA.set('limit');
    const r1 = await runOnce(env);
    assert.equal(r1.code, 0, r1.err + r1.out);
    assert.ok(ownA.calls.length >= 1, 'the own provider of the first turn was called');
    const st1 = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
    assert.equal(st1.failureEpisode?.holdOf, 'own');
    assert.equal(st1.failureEpisode?.holdProvider, ownA.baseUrl);
    assert.equal((await openDeliveries(base)).length, 2, 'both messages still wait');

    // switch the seat to provider B: the old hold no longer applies
    assert.equal((await api(base, 'PATCH', '/api/agents/seat-one', { by: 'author-one', modelKey: 'own-b' })).status, 200);
    ownB.set('ok');
    const r2 = await runOnce(env);
    assert.equal(r2.code, 0, r2.err + r2.out);
    assert.match(r2.out + r2.err, /old model hold ended/);
    assert.ok(ownB.calls.length >= 1, `provider B was called: ${r2.out}${r2.err}`);
    assert.equal((await openDeliveries(base)).length, 0, 'both waiting messages were picked up');
    const deliveries = await allDeliveries(base);
    assert.ok(deliveries.every((d) => d.events.at(-1).state === 'published'), JSON.stringify(deliveries.map((d) => d.events.at(-1))));
    const body = ownB.calls[0];
    assert.ok(body.includes('first waiting message') && body.includes('second waiting message'), 'the wake carried both messages');
    assert.ok(body.indexOf('first waiting message') < body.indexOf('second waiting message'), 'and in their usual order');
    const st2 = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
    assert.ok(!st2.failureEpisode?.holdUntil, 'no stale hold remains in the state file');
    assert.ok(ids.length === 2);
  } finally { await ownA.stop(); await ownB.stop(); await srv.stop(); fs.rmSync(sdir, { recursive: true, force: true }); }
});

test('#2753 runner: switching models on the same provider keeps the hold', { timeout: 120000 }, async () => {
  const own = await vendor();
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfp2753-r2-'));
  const { srv, base } = await boardWith({ ownKey: 'own-a', ownUrl: own.baseUrl });
  assert.equal((await api(base, 'POST', '/api/models', { by: 'author-one', key: 'own-a-2', model: 'own-a-2-model', protocol: 'openai-completions', baseUrl: own.baseUrl })).status, 201);
  const env = { SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(sdir, 'seat-one.state.json') };
  try {
    await twoWaiting(base);
    own.set('limit');
    const r1 = await runOnce(env);
    assert.equal(r1.code, 0, r1.err + r1.out);
    const st1 = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
    assert.equal(st1.failureEpisode?.holdProvider, own.baseUrl);
    const calls1 = own.calls.length;
    assert.equal((await api(base, 'PATCH', '/api/agents/seat-one', { by: 'author-one', modelKey: 'own-a-2' })).status, 200, 'same provider, another model');
    const before = (await allDeliveries(base)).map((d) => d.events.length);
    const r2 = await runOnce(env);
    assert.equal(r2.code, 0, r2.err + r2.out);
    assert.match(r2.out + r2.err, /on hold/i, 'the hold still stands');
    assert.equal(own.calls.length, calls1, 'nothing was called while the hold stands');
    assert.deepEqual((await allDeliveries(base)).map((d) => d.events.length), before, 'nothing was claimed while the hold stands');
    assert.equal((await openDeliveries(base)).length, 2, 'both messages still wait');
  } finally { await own.stop(); await srv.stop(); fs.rmSync(sdir, { recursive: true, force: true }); }
});

test('#2753 runner: a backup hold follows the current backup provider — changed or removed ends it, unchanged remains', { timeout: 180000 }, async () => {
  // Each case gets its own board/state so one hold cannot leak into another.
  for (const which of ['unchanged', 'changed', 'removed']) {
    const own = await vendor(); const spareB = await vendor(); const spareC = await vendor();
    own.set('limit'); spareB.set('limit');
    const sdir = fs.mkdtempSync(path.join(os.tmpdir(), `hfp2753-r3-${which}-`));
    const { srv, base } = await boardWith({ ownKey: 'own-a', ownUrl: own.baseUrl, backupKey: 'spare-b', backupUrl: spareB.baseUrl });
    assert.equal((await api(base, 'POST', '/api/models', { by: 'author-one', key: 'spare-b-2', model: 'spare-b-2-model', protocol: 'openai-completions', baseUrl: spareB.baseUrl })).status, 201);
    assert.equal((await api(base, 'POST', '/api/models', { by: 'author-one', key: 'spare-c', model: 'spare-c-model', protocol: 'openai-completions', baseUrl: spareC.baseUrl })).status, 201);
    const env = { SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(sdir, 'seat-one.state.json') };
    try {
      await twoWaiting(base);
      const r1 = await runOnce(env);
      assert.equal(r1.code, 0, r1.err + r1.out);
      const st1 = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
      assert.equal(st1.failureEpisode?.holdOf, 'backup', `${which}: hold created by backup`);
      assert.equal(st1.failureEpisode?.holdProvider, spareB.baseUrl, `${which}: backup provider recorded`);
      const callsBefore = own.calls.length + spareB.calls.length + spareC.calls.length;

      if (which === 'unchanged') {
        // another backup model on the same provider keeps it
        assert.equal((await api(base, 'PATCH', '/api/agents/seat-one', { by: 'author-one', backupModelKey: 'spare-b-2' })).status, 200);
        const r2 = await runOnce(env);
        assert.equal(r2.code, 0, r2.err + r2.out);
        assert.match(r2.out + r2.err, /on hold/i);
        assert.equal(own.calls.length + spareB.calls.length + spareC.calls.length, callsBefore, 'unchanged backup provider keeps the hold: no call');
        assert.equal((await openDeliveries(base)).length, 2);
        continue;
      }
      if (which === 'changed') {
        assert.equal((await api(base, 'PATCH', '/api/agents/seat-one', { by: 'author-one', backupModelKey: 'spare-c' })).status, 200);
        own.set('ok');   // the seat's own model is back, so the ordinary wake has someone to answer
      } else {
        assert.equal((await api(base, 'PATCH', '/api/agents/seat-one', { by: 'author-one', backupModelKey: null })).status, 200);
        own.set('ok');
      }
      const r2 = await runOnce(env);
      assert.equal(r2.code, 0, r2.err + r2.out);
      assert.match(r2.out + r2.err, /old model hold ended/);
      assert.ok(own.calls.length > 0, `${which}: the runner no longer reports the stale backup hold`);
      assert.equal((await openDeliveries(base)).length, 0, `${which}: waiting messages were picked up`);
      const st2 = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
      assert.ok(!st2.failureEpisode?.holdUntil, `${which}: no stale hold remains`);
      assert.equal(spareC.calls.length, 0, `${which}: the changed backup was not called while the own model answered`);
    } finally { await own.stop(); await spareB.stop(); await spareC.stop(); await srv.stop(); fs.rmSync(sdir, { recursive: true, force: true }); }
  }
});

test('#2753 runner: an old own hold (provider recorded, no holdProvider) follows changed or same provider', { timeout: 180000 }, async () => {
  for (const which of ['changed', 'same']) {
    const own = await vendor(); own.set('ok');
    const sdir = fs.mkdtempSync(path.join(os.tmpdir(), `hfp2753-old-${which}-`));
    const { srv, base } = await boardWith({ ownKey: 'own-b', ownUrl: own.baseUrl });
    const env = { SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(sdir, 'seat-one.state.json') };
    try {
      const ids = await twoWaiting(base);
      const recordedProvider = which === 'same' ? own.baseUrl : 'http://old-provider.test/v1';
      fs.writeFileSync(env.SCRUM_GUEST_STATE_FILE, JSON.stringify({
        failureEpisode: {
          provider: recordedProvider, code: '429', since: at(Date.now() - 60_000), lastAt: at(Date.now() - 60_000), withheld: 1,
          holdUntil: at(Date.now() + 30 * 60_000), resetAround: null, holdOf: 'own', holdKind: 'plan',
          unrelatedNote: 'kept',   // old state shape: provider recorded, no holdProvider
        },
      }));
      const r = await runOnce(env);
      assert.equal(r.code, 0, r.err + r.out);
      if (which === 'same') {
        assert.match(r.out + r.err, /on hold/i, 'the old own hold still stands on the same provider');
        assert.equal(own.calls.length, 0, 'nothing is called while the old own hold stands');
        assert.equal((await openDeliveries(base)).length, 2, 'both messages still wait');
        const st = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
        assert.ok(st.failureEpisode?.holdUntil, 'the old own hold is kept');
        assert.equal(st.failureEpisode?.holdProvider, undefined, 'no new field was invented in the old state');
        assert.equal(st.failureEpisode?.unrelatedNote, 'kept');
      } else {
        assert.match(r.out + r.err, /old model hold ended/, 'switching away from the old provider ends the hold');
        assert.ok(own.calls.length >= 1, 'the runner proceeds after the old own hold ends');
        assert.equal((await openDeliveries(base)).length, 0, 'the waiting messages were picked up');
        const deliveries = await allDeliveries(base);
        assert.ok(deliveries.every((d) => d.events.at(-1).state === 'published'), JSON.stringify(deliveries.map((d) => d.events.at(-1))));
        const body = own.calls[0];
        assert.ok(body.includes('first waiting message') && body.includes('second waiting message'), 'the wake carried both messages');
        assert.ok(body.indexOf('first waiting message') < body.indexOf('second waiting message'), 'and in their usual order');
        const st = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
        assert.ok(!st.failureEpisode?.holdUntil, 'the changed-provider hold is gone from the state file');
        assert.ok(ids.length === 2);
      }
    } finally { await own.stop(); await srv.stop(); fs.rmSync(sdir, { recursive: true, force: true }); }
  }
});

test('#2753 runner: a legacy hold with neither provider recorded stays as today, including an old backup hold', { timeout: 90000 }, async () => {
  const ownB = await vendor(); ownB.set('ok');
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfp2753-r4-'));
  const { srv, base } = await boardWith({ ownKey: 'own-b', ownUrl: ownB.baseUrl });
  const env = { SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(sdir, 'seat-one.state.json') };
  try {
    await twoWaiting(base);
    const variants = [
      ['own with neither recorded', { holdOf: 'own' }],
      // failureEpisodeKey recorded the primary provider even when the backup failed; that value must not be read as the
      // backup's provider, so a backup hold without holdProvider remains time-only.
      ['backup with only the primary provider recorded', { provider: 'http://old-provider.test/v1', holdOf: 'backup' }],
    ];
    for (const [label, extra] of variants) {
      fs.writeFileSync(env.SCRUM_GUEST_STATE_FILE, JSON.stringify({
        failureEpisode: {
          code: '429', since: at(NOW - 60_000), lastAt: at(NOW - 60_000), withheld: 0,
          holdUntil: at(Date.now() + 30 * 60_000), resetAround: null, holdKind: 'plan',
          unrelatedNote: 'kept',   // unrelated fields survive when a stale hold is cleared, and here nothing is cleared
          ...extra,
        },
      }));
      const r = await runOnce(env);
      assert.equal(r.code, 0, r.err + r.out);
      assert.match(r.out + r.err, /on hold/i, `${label}: legacy hold still applies`);
      assert.equal(ownB.calls.length, 0, `${label}: nothing is called while the legacy hold stands`);
      assert.equal((await openDeliveries(base)).length, 2, `${label}: messages wait as before`);
      const st = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
      assert.equal(st.failureEpisode?.unrelatedNote, 'kept', `${label}: unrelated fields are preserved`);
      assert.ok(st.failureEpisode?.holdUntil, `${label}: the legacy hold is not rewritten`);
    }
  } finally { await ownB.stop(); await srv.stop(); fs.rmSync(sdir, { recursive: true, force: true }); }
});

test('#2753 runner: a legacy hold whose episode provider is unknown keeps its time-only hold on a model switch', { timeout: 90000 }, async () => {
  const ownB = await vendor(); ownB.set('ok');
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfp2753-unknown-'));
  const { srv, base } = await boardWith({ ownKey: 'own-b', ownUrl: ownB.baseUrl });
  const env = { SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(sdir, 'seat-one.state.json') };
  try {
    await twoWaiting(base);
    const holdUntil = at(Date.now() + 30 * 60_000);
    fs.writeFileSync(env.SCRUM_GUEST_STATE_FILE, JSON.stringify({
      failureEpisode: {
        provider: 'unknown', code: '429', since: at(Date.now() - 60_000), lastAt: at(Date.now() - 60_000), withheld: 1,
        holdUntil, resetAround: null, holdOf: 'own', holdKind: 'plan',
        unrelatedNote: 'kept',   // failureEpisodeKey recorded this sentinel when no provider address was available
      },
    }));
    const r = await runOnce(env);
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out + r.err, /on hold/i, 'the unknown-provider legacy hold still stands');
    assert.doesNotMatch(r.out + r.err, /old model hold ended/, 'missing identity is not a model switch');
    assert.equal(ownB.calls.length, 0, 'nothing is called while the time-only hold stands');
    assert.equal((await openDeliveries(base)).length, 2, 'both messages still wait');
    const st = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
    assert.equal(st.failureEpisode?.holdUntil, holdUntil, 'the hold is kept');
    assert.equal(st.failureEpisode?.provider, 'unknown', 'the legacy sentinel is not rewritten');
    assert.equal(st.failureEpisode?.unrelatedNote, 'kept');
  } finally { await ownB.stop(); await srv.stop(); fs.rmSync(sdir, { recursive: true, force: true }); }
});

test('#2753 runner: a protocol-only legacy episode or holdProvider keeps its time-only hold under a current address', { timeout: 180000 }, async () => {
  const variants = [
    ['legacy episode.provider', { provider: OWN_A.protocol }],
    ['explicit protocol-only holdProvider', { provider: OWN_A.protocol, holdProvider: OWN_A.protocol }],
  ];
  for (const [label, extra] of variants) {
    const own = await vendor(); own.set('ok');
    const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfp2753-protocol-'));
    const { srv, base } = await boardWith({ ownKey: 'own-b', ownUrl: own.baseUrl });
    const env = { SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(sdir, 'seat-one.state.json') };
    try {
      await twoWaiting(base);
      const holdUntil = at(Date.now() + 30 * 60_000);
      fs.writeFileSync(env.SCRUM_GUEST_STATE_FILE, JSON.stringify({
        failureEpisode: {
          ...extra, code: '429', since: at(Date.now() - 60_000), lastAt: at(Date.now() - 60_000), withheld: 1,
          holdUntil, resetAround: null, holdOf: 'own', holdKind: 'plan',
          unrelatedNote: 'kept',   // failureEpisodeKey recorded the model's protocol when no baseUrl was present
        },
      }));
      const r = await runOnce(env);
      assert.equal(r.code, 0, r.err + r.out);
      assert.match(r.out + r.err, /on hold/i, `${label}: protocol-only hold still stands against the current address`);
      assert.doesNotMatch(r.out + r.err, /old model hold ended/, `${label}: protocol vs address is not a provider switch`);
      assert.equal(own.calls.length, 0, `${label}: nothing is called while the time-only hold stands`);
      assert.equal((await openDeliveries(base)).length, 2, `${label}: both messages still wait`);
      const st = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
      assert.equal(st.failureEpisode?.holdUntil, holdUntil, `${label}: the hold is kept`);
      assert.equal(st.failureEpisode?.provider, OWN_A.protocol, `${label}: the recorded protocol is not rewritten`);
      assert.equal(st.failureEpisode?.holdProvider, extra.holdProvider, `${label}: holdProvider is unchanged`);
      assert.equal(st.failureEpisode?.unrelatedNote, 'kept', `${label}: unrelated fields survive`);
    } finally { await own.stop(); await srv.stop(); fs.rmSync(sdir, { recursive: true, force: true }); }
  }
});

test('#2753 runner: controls — a comparable known provider change and a backup removal still end their holds', { timeout: 180000 }, async () => {
  for (const which of ['known-provider-changed', 'backup-removed']) {
    const own = await vendor(); own.set('ok');
    const spare = await vendor(); spare.set('ok');
    const sdir = fs.mkdtempSync(path.join(os.tmpdir(), `hfp2753-control-${which}-`));
    const { srv, base } = await boardWith({
      ownKey: 'own-b', ownUrl: own.baseUrl,
      ...(which === 'backup-removed' ? { backupKey: 'spare-b', backupUrl: spare.baseUrl } : {}),
    });
    const env = { SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(sdir, 'seat-one.state.json') };
    try {
      await twoWaiting(base);
      const holdUntil = at(Date.now() + 30 * 60_000);
      const hold = which === 'known-provider-changed'
        ? { holdOf: 'own', provider: 'http://old-provider.test/v1', holdProvider: 'http://old-provider.test/v1' }
        : { holdOf: 'backup', holdProvider: spare.baseUrl };
      if (which === 'backup-removed') {
        assert.equal((await api(base, 'PATCH', '/api/agents/seat-one', { by: 'author-one', backupModelKey: null })).status, 200);
      }
      fs.writeFileSync(env.SCRUM_GUEST_STATE_FILE, JSON.stringify({
        failureEpisode: {
          ...hold, code: '429', since: at(Date.now() - 60_000), lastAt: at(Date.now() - 60_000), withheld: 1,
          holdUntil, resetAround: null, holdKind: 'plan', unrelatedNote: 'kept',
        },
      }));
      const r = await runOnce(env);
      assert.equal(r.code, 0, r.err + r.out);
      assert.match(r.out + r.err, /old model hold ended/, `${which}: the comparable change ends the hold`);
      assert.ok(own.calls.length >= 1, `${which}: the runner proceeds after the hold ends`);
      assert.equal(spare.calls.length, 0, `${which}: the backup is not called`);
      assert.equal((await openDeliveries(base)).length, 0, `${which}: waiting messages are picked up`);
      const st = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
      assert.ok(!st.failureEpisode?.holdUntil && !st.failureEpisode?.holdProvider && !st.failureEpisode?.holdOf && !st.failureEpisode?.holdKind, `${which}: stale hold fields are cleared`);
    } finally { await own.stop(); await spare.stop(); await srv.stop(); fs.rmSync(sdir, { recursive: true, force: true }); }
  }
});

test('#2753 guestOnce: a renewed hold keeps the episode\'s unrelated fields', async () => {
  const agent = { seatKey: 'seat-one', name: 'Seat One', residency: 'guest', model: OWN_A };
  const prior = {
    provider: modelProvider(OWN_A), code: '429', since: at(NOW - 60_000), lastAt: at(NOW - 60_000), withheld: 2,
    holdUntil: at(NOW + 5 * 60_000), resetAround: null, holdOf: 'own', holdKind: 'plan',
    holdProvider: modelProvider(OWN_A), unrelatedNote: 'kept',
  };
  const renewed = await oneTurn({ agent, callModel: async () => { throw refusal(429, LIMIT); }, failureEpisode: prior });
  assert.equal(renewed.r.held, true);
  assert.equal(renewed.eps.at(-1).unrelatedNote, 'kept');
  assert.equal(renewed.eps.at(-1).holdProvider, modelProvider(OWN_A), 'the new hold records its provider');
});

test('#2753 runner: a stale hold is cleared and the waiting messages are picked up', { timeout: 90000 }, async () => {
  const ownB = await vendor(); ownB.set('ok');
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfp2753-r5-'));
  const { srv, base } = await boardWith({ ownKey: 'own-b', ownUrl: ownB.baseUrl });
  const env = { SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(sdir, 'seat-one.state.json') };
  try {
    await twoWaiting(base);
    fs.writeFileSync(env.SCRUM_GUEST_STATE_FILE, JSON.stringify({
      failureEpisode: {
        provider: 'http://old-provider.test/v1', code: '429', since: at(NOW - 60_000), lastAt: at(NOW - 60_000), withheld: 3,
        holdUntil: at(Date.now() + 30 * 60_000), resetAround: at(Date.now() + 2 * HOUR), holdOf: 'own', holdKind: 'plan',
        holdProvider: 'http://old-provider.test/v1', unrelatedNote: 'kept',
      },
    }));
    const r = await runOnce(env);
    assert.equal(r.code, 0, r.err + r.out);
    assert.ok(ownB.calls.length >= 1, 'the runner proceeds after the stale hold ends');
    assert.equal((await openDeliveries(base)).length, 0, 'the waiting messages were answered');
    const st = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
    assert.ok(!st.failureEpisode?.holdUntil && !st.failureEpisode?.holdProvider && !st.failureEpisode?.holdOf && !st.failureEpisode?.holdKind);
  } finally { await ownB.stop(); await srv.stop(); fs.rmSync(sdir, { recursive: true, force: true }); }
});
