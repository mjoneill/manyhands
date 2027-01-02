/**
 * #2844 — A MODEL THAT KEEPS SAYING "TRY AGAIN IN A FEW SECONDS" goes to the backup on the second try of the same message
 * (core/backup-model.mjs busyStep). Before, it never did: each wake asked the own model again. A named message was given up
 * after one such try, a delivered one after three, while the backup stood ready.
 *
 *   D1 TWICE IN A ROW: the first leaves the message owed and says nothing; the second is answered by the backup in the same
 *      wake, and the room hears why, once.
 *   D2 THE SAME MESSAGE, IN A ROW: another message's refusal does not count; an answer starts the count again; a channel
 *      wake counts when it holds a post of the one before.
 *   D3 NO BACKUP: the failure is said and settled, as before, and nothing is counted.
 *   D4 BUSY ALL AFTERNOON: no message is lost, and the room hears at most two lines an hour.
 *   D5 A REFUSAL PARTWAY THROUGH A TURN (tokens spent): that call is not redone; the message is the backup's on the next run.
 *   D6 NOT WRITTEN DOWN: the try ends as it always did.
 *   D7 A PRIVATE CHAT: the first uses up none of the message's tries, as before; the second is the backup's.
 *   D8 SEAM, a named message, the real runner.   D9 SEAM, a delivered one, and what arrives meanwhile.   D10 SEAM, no backup.
 *
 * Made-up seats and stand-in models only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { ModelRefusedError } from '../core/model-adapter.mjs';
import { guestOnce, shouldMarkAnswered } from '../core/guest-loop.mjs';
import { chatOutcomeOf } from '../core/guest-chat.mjs';
import * as backupModel from '../core/backup-model.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const { busyKeys, BUSY_KEPT } = backupModel;   // whole module, so this file loads on the code before the fix

const NOW = Date.parse('2027-01-02T12:00:00Z'); const MINUTE = 60_000;
const BUSY = () => new ModelRefusedError(429, 'rate limited', JSON.stringify({ error: { message: 'Rate limit exceeded, try again in 40 seconds' } }));
const OK = (text) => ({ text, stopReason: 'stop', usage: { promptTokens: 5, completionTokens: 3 } });
const OWN = { model: 'own-model', protocol: 'openai-completions', modelKey: 'own-m' }; const SPARE = { model: 'spare-model', protocol: 'openai-completions', modelKey: 'spare-m' };
const AGENT = { seatKey: 'pip', name: 'pip', residency: 'guest', toolGrants: [], model: OWN, backupModel: { key: 'spare-m', spec: SPARE } };
const ask = (id, extra = {}) => ({ kind: 'mention', id, author: 'ada', body: '@pip hello?', createdAt: '2027-01-02T11:59:00Z', ...extra });
/** One seat over several wakes: what its state file would carry from one to the next. */
function seat({ own, agent = AGENT, record = true } = {}) {
  const s = { calls: [], posts: [], busy: null, episode: null, failure: null };
  s.wake = (wake, at = NOW) => guestOnce({ agent, wake, now: () => new Date(at).toISOString(), ledgerSink: async () => ({ id: 'r' }), ledgerFile: path.join(os.tmpdir(), 'busy-2844-unused.jsonl'),
    callModel: async (spec) => { s.calls.push(spec.model); const r = spec.model === 'own-model' ? own(at) : OK('SPARE-ANSWER'); if (r instanceof Error) throw r; return r; },
    post: async (p) => { s.posts.push({ ...p, at }); return { id: `p${s.posts.length}` }; },
    backupEpisode: s.episode, onBackupEpisode: async (ep) => { s.episode = ep; }, failureEpisode: s.failure, onFailureEpisode: async (ep) => { s.failure = ep; },
    busyTries: s.busy, onBusyTries: async (ids) => { if (!record) throw new Error('disk full'); s.busy = ids; } });
  s.lines = () => s.posts.filter((p) => /^[🔀↩⚠✅⏸]/u.test(p.body)).map((p) => p.body);
  return s;
}

test('D1 TWICE IN A ROW: the first leaves the message owed and says nothing; the second is answered by the backup in that wake', async () => {
  const s = seat({ own: BUSY });
  let r = await s.wake(ask('m1'));
  assert.deepEqual(s.calls, ['own-model'], 'one busy minute is not a switch'); assert.equal(r.posted, false); assert.equal(shouldMarkAnswered(r), false, 'the message is still owed');
  assert.deepEqual(s.posts, [], 'nothing is said: the next run answers it'); assert.equal(s.failure, null, 'so nothing has to be taken back later'); assert.deepEqual(s.busy, ['m1']); assert.equal(s.episode, null);
  r = await s.wake(ask('m1'), NOW + MINUTE);
  assert.equal(r.posted, true); assert.deepEqual(s.calls, ['own-model', 'own-model', 'spare-model']);
  assert.ok(s.posts.some((p) => p.body === 'SPARE-ANSWER'));
  assert.equal(s.lines().length, 1); assert.match(s.lines()[0], /^🔀 pip: my own model \(own-m\) isn't answering: it was too busy twice in a row\. I'm answering with my backup \(spare-m\)/);
  assert.equal(s.busy, null); assert.equal(s.episode.since, new Date(NOW + MINUTE).toISOString()); assert.equal(s.episode.resetAround, null, 'the 40 seconds are not when it goes back: that is once an hour');
});

test('D2 THE SAME MESSAGE, IN A ROW: another\'s refusal does not count, an answer starts again, a shared post counts', async () => {
  let busy = true; const s = seat({ own: () => (busy ? BUSY() : OK('OWN-ANSWER')) });
  await s.wake(ask('m1')); await s.wake(ask('m2'), NOW + MINUTE);
  assert.ok(!s.calls.includes('spare-model'), 'the second refusal was about another message'); assert.deepEqual(s.busy, ['m1', 'm2']);
  busy = false; await s.wake(ask('m3'), NOW + 2 * MINUTE); assert.equal(s.busy, null, 'an answer starts the count again');
  busy = true; await s.wake(ask('m1'), NOW + 3 * MINUTE); assert.ok(!s.calls.includes('spare-model')); assert.deepEqual(s.busy, ['m1']);
  // and two messages refused in turn do not keep each other from ever counting
  await s.wake(ask('m2'), NOW + 4 * MINUTE); await s.wake(ask('m1'), NOW + 5 * MINUTE); assert.equal(s.calls.at(-1), 'spare-model');
  const channel = (ids) => ask(ids.at(-1), { kind: 'channel', messageIds: ids, posts: ids.map((id) => ({ id, author: 'ada', body: id, createdAt: '2027-01-02T11:59:00Z' })) });
  const c = seat({ own: BUSY });
  await c.wake(channel(['a', 'b'])); await c.wake(channel(['c']), NOW + MINUTE); assert.ok(!c.calls.includes('spare-model'), 'CONTROL: none of the posts was there before');
  await c.wake(channel(['b', 'd']), NOW + 2 * MINUTE); assert.equal(c.calls.at(-1), 'spare-model', 'b was refused before');
  assert.deepEqual([{ kind: 'schedule', id: 'schedule:now' }, { kind: 'assignment', id: 'assignment:x' }, { kind: 'mention' }, null].map(busyKeys), [['schedule'], ['assignment:x'], [], []]);
  const many = seat({ own: BUSY }); many.busy = Array.from({ length: BUSY_KEPT }, (_, i) => `old-${i}`);
  await many.wake(ask('m1')); assert.equal(many.busy.length, BUSY_KEPT); assert.equal(many.busy.at(-1), 'm1', 'the newest are kept');
});

test('D3 NO BACKUP: the failure is said and settled, as before, and nothing is counted', async () => {
  for (const backupModel of [null, { key: null, gone: true }]) {
    const s = seat({ own: BUSY, agent: { ...AGENT, backupModel } });
    const r = await s.wake(ask('m1'));
    assert.equal(shouldMarkAnswered(r), true); assert.equal(s.lines().length, 1); assert.match(s.lines()[0], /^⚠️ pip: I was named but my model call failed.*name me again to retry/); assert.equal(s.busy, null);
  }
});

test('D4 BUSY ALL AFTERNOON: every message is answered, and the room hears at most two lines an hour', async () => {
  const afternoon = async (own) => {
    const s = seat({ own }); let owed = []; let most = 0;
    for (let i = 0; i < 300; i++) {   // five hours, a run a minute, a new message every third
      if (i % 3 === 0) owed.push(`m${i}`);
      if (owed.length) { const r = await s.wake(ask(owed[0]), NOW + i * MINUTE); if (shouldMarkAnswered(r)) { assert.equal(r.posted, true, 'settled means answered'); owed.shift(); } }
      most = Math.max(most, owed.length);
    }
    const marks = s.posts.filter((p) => /^[🔀↩⚠✅⏸]/u.test(p.body)); const perHour = Math.max(...marks.map((a) => marks.filter((b) => b.at >= a.at && b.at < a.at + 60 * MINUTE).length));
    return { s, most, perHour, marks: marks.length };
  };
  const always = await afternoon(BUSY);
  assert.equal(always.marks, 1, 'busy without end: said once'); assert.ok(always.most <= 1, 'nothing piles up');
  assert.equal(always.s.calls.filter((m) => m === 'own-model').length, 2 + 4, 'two tries to move, then one an hour');
  // the worst case: it answers just when it is tried, and is busy again right after
  let tries = 0; const flaps = await afternoon(() => (++tries % 3 === 0 ? OK('OWN-ANSWER') : BUSY()));
  assert.ok(flaps.marks >= 4, `CONTROL: it did go back and forth (${flaps.marks} lines)`); assert.ok(flaps.perHour <= 2, `${flaps.perHour} lines in one hour`); assert.ok(flaps.most <= 2);
});

test('D5 A REFUSAL PARTWAY THROUGH A TURN: that call is not redone; the second time, the message is the backup\'s on the next run', async () => {
  const s = seat({ own: () => Object.assign(BUSY(), { usage: { promptTokens: 900 } }) });
  let r = await s.wake(ask('m1')); assert.equal(shouldMarkAnswered(r), false); assert.deepEqual(s.posts, []);
  r = await s.wake(ask('m1'), NOW + MINUTE); assert.deepEqual(s.calls, ['own-model', 'own-model'], 'a call that spent tokens is not made twice'); assert.equal(shouldMarkAnswered(r), false); assert.equal(s.lines().length, 1);
  r = await s.wake(ask('m1'), NOW + 2 * MINUTE); assert.equal(r.posted, true); assert.equal(s.calls.at(-1), 'spare-model'); assert.equal(s.lines().length, 1, 'said once');
});

test('D6 NOT WRITTEN DOWN: the try ends as it always did, or it would be the first for ever', async () => {
  const s = seat({ own: BUSY, record: false });
  const r = await s.wake(ask('m1')); assert.equal(shouldMarkAnswered(r), true); assert.equal(s.lines().length, 1); assert.match(s.lines()[0], /^⚠️/);
});

test('D7 A PRIVATE CHAT: the first uses up none of the message\'s tries, as before; the second is the backup\'s', async () => {
  const s = seat({ own: BUSY }); const line = ask('c1', { kind: 'chat', messageIds: ['c1'], lines: [{ id: 'c1', body: 'hello?', at: '2027-01-02T11:59:00Z' }], body: 'hello?' });
  const r = await s.wake(line); assert.equal(chatOutcomeOf(r), null); assert.deepEqual(s.busy, ['c1']);
  const r2 = await s.wake(line, NOW + MINUTE); assert.equal(r2.posted, true); assert.equal(s.calls.at(-1), 'spare-model');
});

// ── the real runner ─────────────────────────────────────────────────────────────────────────────────────────────────
function vendor(answer) {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => { calls.push(JSON.parse(raw)); const [status, body] = answer(); res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ calls, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}
async function bed(t, { deliveryMode = 'wake', backup = true } = {}) {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) }); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'busy-2844-'));
  const own = await vendor(() => [429, { error: { message: 'Rate limit exceeded, try again in 40 seconds' } }]);
  const spare = await vendor(() => [200, { choices: [{ message: { role: 'assistant', content: 'SPARE-REPLY' }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } }]);
  t.after(async () => { await own.stop(); await spare.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const api = async (method, p, body) => { const r = await fetch(srv.baseUrl + p, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify({ by: 'ada', ...body }) } : {}) }); return { status: r.status, body: await r.json().catch(() => null) }; };
  for (const [key, v] of [['own-m', own], ['spare-m', spare]]) assert.equal((await api('POST', '/api/models', { key, model: key.replace('-m', '-model'), protocol: 'openai-completions', baseUrl: v.baseUrl })).status, 201);
  assert.equal((await api('POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', modelKey: 'own-m', residency: 'guest', deliveryMode, ...(backup ? { backupModelKey: 'spare-m' } : {}) })).status, 201);
  const say = async (body) => { const m = (await api('POST', '/api/conversations', { author: 'ada', body })).body; if (deliveryMode === 'channel') await api('POST', '/api/deliveries', { to: 'pip', conversation: m.id, source: 'fanout', by: 'board' }); return m.id; };
  const run = async () => { let out = ''; const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env: { ...process.env, SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') }, stdio: ['ignore', 'pipe', 'pipe'] });
    p.stdout.on('data', (x) => { out += x; }); p.stderr.on('data', (x) => { out += x; }); assert.equal(await new Promise((r) => p.on('close', r)), 0, out); return out; };
  return { api, say, run, own, spare, said: async () => (await api('GET', '/api/conversations?limit=50')).body.filter((p) => p.author === 'pip').map((p) => p.body) };
}

test('D8 SEAM, the real runner: a named message met by "try again in 40 seconds" twice is answered by the backup, not given up', { timeout: 120000 }, async (t) => {
  const b = await bed(t); await b.say('@pip ARE-YOU-THERE');
  const first = await b.run(); assert.equal(b.spare.calls.length, 0, first); assert.deepEqual(await b.said(), [], first); assert.ok(b.own.calls.length > 0, 'CONTROL: it was tried');
  const second = await b.run(); assert.equal(b.spare.calls.length, 1, second);
  const said = await b.said(); assert.equal(said.filter((x) => x === 'SPARE-REPLY').length, 1, second); assert.equal(said.filter((x) => x.startsWith('🔀')).length, 1); assert.equal(said.length, 2);
  const third = await b.run(); assert.equal(b.spare.calls.length, 1, `answered once: ${third}`);
});

test('D9 SEAM, a delivered message: the second try is the backup\'s, with what arrived meanwhile', { timeout: 120000 }, async (t) => {
  const b = await bed(t, { deliveryMode: 'channel' }); const one = await b.say('ONE');
  const first = await b.run(); assert.equal(b.spare.calls.length, 0, first); assert.deepEqual(await b.said(), []);
  const two = await b.say('TWO');
  const second = await b.run(); assert.equal(b.spare.calls.length, 1, second);
  const handed = JSON.stringify(b.spare.calls[0].messages); assert.match(handed, /ONE/); assert.match(handed, /TWO/);
  const all = (await b.api('GET', '/api/deliveries?to=pip')).body.deliveries; assert.deepEqual([one, two].map((id) => all.find((d) => d.conversation === id)?.state), ['published', 'published'], second);
});

test('D10 SEAM, NO BACKUP: said once and given up after the one try, as before', { timeout: 120000 }, async (t) => {
  const b = await bed(t, { backup: false }); await b.say('@pip ARE-YOU-THERE');
  await b.run(); const tried = b.own.calls.length; assert.ok(tried > 0); const said = await b.said(); assert.equal(said.length, 1); assert.match(said[0], /name me again to retry/);
  await b.run(); assert.equal(b.own.calls.length, tried);
});
