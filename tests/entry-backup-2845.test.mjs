/**
 * #2845 — A GUEST'S CONVERSATION SUMMARIES USE ITS BACKUP MODEL TOO (core/entry-writer.mjs askWriter, scripts/guest-once.mjs).
 * The answers moved to the backup when the seat's own model was used up (#2695); the summaries kept asking the own one.
 *
 *   B1  SEAM, the real runner: the summary is the first call to find the own model used up. The backup writes it in the same
 *       run, the room hears it once, and the record names the backup. The next summary goes to the backup first.
 *   B2  WHICH FAILURES: #2695's own rule. A busy minute, a bad request, a call that spent tokens or ran out: no second call.
 *   B3  A MODEL THAT ALLOWS LESS ROOM than a summary asks for: the backup writes it, and the seat is not said to have moved.
 *   B4  NEITHER ALLOWS IT: the failure stands and both limits are kept for the log.
 *   B5  ON THE BACKUP ALREADY: it is asked first, the own model is not, and nothing is said again.
 *   B6  TURNS FIRST, AGAIN: someone writes while the own model is refusing: the backup is not asked.
 *   B7  NO BACKUP: one call, as before.
 *   B8  SEAM, no backup on the record: the cut waits, nothing is said, as before.
 *   B9  SEAM, less room: as B3, through the real runner and its log.
 *   B10 SEAM, turns first, again: a message sent while the own model refuses stops the second call.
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
import * as backupModel from '../core/backup-model.mjs';
import * as entryWriter from '../core/entry-writer.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';

// taken from the modules whole, so this file also loads on the code before the fix: B1 is red there because nothing was written
const { isOnBackup } = backupModel; const { askWriter, roomAllowed, noteText, ENTRY_CALL } = entryWriter;
const OWN = { model: 'own-model' }; const SPARE = { model: 'spare-model' };
const refused = (status, message) => new ModelRefusedError(status, 'refused', JSON.stringify({ error: { message } }));
const USED_UP = () => refused(429, 'usage limit reached (weekly, resets in 1d 16h)');
/** A stand-in for both models: what each does when asked, and who was asked. */
function bench({ own, spare = () => ({ text: 'SPARE' }), clear = () => true, ...rest } = {}) {
  const asked = []; const moves = []; const note = {};
  const run = () => askWriter({ own: OWN, backup: SPARE, note, clear: async () => clear(), moved: async (d) => { moves.push(d); },
    ask: async (spec) => { asked.push(spec.model); const r = (spec === OWN ? own : spare)(); if (r instanceof Error) throw r; return r; }, ...rest });
  return { run, asked, moves, note };
}

test('B2 WHICH FAILURES: a used-up plan, no credit and a provider that is down go to the backup; nothing else does', async () => {
  for (const [name, e] of [['used up', USED_UP()], ['no credit', refused(402, 'Insufficient credits')], ['down', refused(503, 'overloaded')],
    ['never connected', Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })]]) {
    const b = bench({ own: () => e });
    assert.equal((await b.run()).text, 'SPARE', name); assert.deepEqual(b.asked, ['own-model', 'spare-model'], name);
    assert.equal(b.moves.length, 1, `${name}: the move is told once`); assert.ok(b.moves[0].why, name);
  }
  for (const [name, e] of [['a busy minute', refused(429, 'rate limited, try again in 30 seconds')], ['a bad request', refused(400, 'unknown field')], ['a refused key', refused(401, 'no such key')],
    ['spent tokens', Object.assign(USED_UP(), { usage: { promptTokens: 9 } })], ['ran out of room', Object.assign(new Error('cut'), { stopReason: 'length', usage: {} })],
    ['ran out of time', Object.assign(new Error('slow'), { name: 'TimeoutError' })]]) {
    const b = bench({ own: () => e });
    await assert.rejects(b.run(), (x) => x === e, `${name}: its own failure stands`); assert.deepEqual(b.asked, ['own-model'], name); assert.equal(b.moves.length, 0, name);
  }
});

test('B3 LESS ROOM: a model that allows less than a summary asks for hands it to the backup, and the seat has not moved', async () => {
  const asks = ENTRY_CALL.maxTokens;
  for (const [status, words, allows] of [
    [400, `max_tokens is too large: ${asks}. This model supports at most 32768 completion tokens, whereas you provided ${asks}.`, 32768],
    [400, `max_tokens: ${asks} > 32000, which is the maximum allowed number of output tokens`, 32000],
    [400, 'Invalid max_tokens value, the valid range of max_tokens is [1, 8192]', 8192],
    [422, 'max_output_tokens must be at most 32,000', 32000],
    // a summary asks for more room than a turn, so this one can be refused while the seat's answers still work
    [402, `This request requires more credits, or fewer max_tokens. You requested up to ${asks} tokens, but can only afford 21333.`, 21333],
    [400, `This endpoint's maximum context length is 65,536 tokens. However, you requested about 70000 tokens (23920 of text input, ${asks} in the output).`, 65536],
  ]) {
    assert.equal(roomAllowed(refused(status, words)), allows, words);
    const b = bench({ own: () => refused(status, words) });
    assert.equal((await b.run()).text, 'SPARE', words); assert.deepEqual(b.asked, ['own-model', 'spare-model']);
    assert.deepEqual(b.moves, [], 'its answers still work: the room is not told it moved');
    assert.deepEqual(b.note, { by: 'backup', ownRoom: allows });
  }
  for (const [name, e] of [['no number', refused(400, 'max_tokens is not supported, use max_completion_tokens')], ['another 400', refused(400, 'temperature must be below 2')],
    ['not enough credit, no room named', refused(402, 'Insufficient credits: 12 left')], ['a busy minute', refused(429, 'max_tokens per minute is 30000')], ['not a refusal', new Error('max_tokens 32000')], ['nothing', null]]) {
    assert.equal(roomAllowed(e), null, name);
  }
});

test('B4 NEITHER ALLOWS IT: the failure stands, nobody is told of a move, and both limits are kept for the log', async () => {
  const b = bench({ own: () => refused(400, 'max_tokens: at most 32000'), spare: () => refused(400, 'max_tokens: at most 8192') });
  await assert.rejects(b.run(), /8192/); assert.deepEqual(b.asked, ['own-model', 'spare-model']);
  assert.deepEqual(b.moves, []); assert.deepEqual(b.note, { by: 'backup', ownRoom: 32000, backupRoom: 8192 });
  assert.equal(noteText(b.note), ` by=backup asked=${ENTRY_CALL.maxTokens} own-allows=32000 backup-allows=8192`);
  const both = bench({ own: USED_UP, spare: () => refused(402, 'Insufficient credits') });
  await assert.rejects(both.run(), /402/); assert.deepEqual(both.moves, [], 'a backup that fails too has answered nothing, so the room is not told it does');
});

test('B5 ON THE BACKUP ALREADY: it is asked first, the own model is not, and nothing is said again', async () => {
  const b = bench({ own: () => ({ text: 'OWN' }), onBackup: true });
  assert.equal((await b.run()).text, 'SPARE'); assert.deepEqual(b.asked, ['spare-model']); assert.deepEqual(b.moves, []); assert.equal(b.note.by, 'backup');
  const agent = { model: OWN }; const since = '2027-01-01T00:00:00.000Z';
  assert.deepEqual([{ since, ownModel: 'own-model' }, { since }, { since, ownModel: 'another' }, { gone: 'spare-model' }, null].map((e) => isOnBackup(agent, e)), [true, true, false, false, false], 'an episode about another own model is over');
  const fails = bench({ own: () => ({ text: 'OWN' }), onBackup: true, spare: () => refused(503, 'down') });
  await assert.rejects(fails.run(), /503/); assert.deepEqual(fails.asked, ['spare-model'], 'the own model is the answers\' to try, once an hour');
});

test('B6 TURNS FIRST, AGAIN: someone writes while the own model is refusing, or the look fails: the backup is not asked', async () => {
  const b = bench({ own: USED_UP, clear: () => 'message-waiting chat=1' });
  await assert.rejects(b.run(), /429/); assert.deepEqual(b.asked, ['own-model']); assert.deepEqual(b.moves, []); assert.equal(b.note.stopped, 'message-waiting chat=1');
  const c = bench({ own: USED_UP, clear: () => { throw new Error('unreadable'); } });
  await assert.rejects(c.run(), /429/); assert.deepEqual(c.asked, ['own-model']); assert.equal(c.note.stopped, 'last-look-unreadable');
});

test('B7 NO BACKUP: one call, and its answer or its failure, as before', async () => {
  const ok = bench({ own: () => ({ text: 'OWN' }), backup: null });
  assert.equal((await ok.run()).text, 'OWN'); assert.deepEqual(ok.note, {});
  assert.equal(noteText({}), '', 'and the log line is the one it was');
  const no = bench({ own: USED_UP, backup: null, onBackup: true });
  await assert.rejects(no.run(), /429/); assert.deepEqual(no.asked, ['own-model'], 'an old episode with no backup left still asks the own model'); assert.deepEqual(no.moves, []);
});

// ── the real runner ─────────────────────────────────────────────────────────────────────────────────────────────────
const isWriter = (b) => /You are writing one short entry/.test(String(b.messages?.[0]?.content ?? ''));
/** A stand-in provider. `writer(n)` answers summary calls: [status, body], or nothing for a good one. */
function vendor(name, writer = () => null) {
  const calls = []; let n = 0;
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', async () => {
      const body = JSON.parse(raw); calls.push(body); n += 1; res.setHeader('content-type', 'application/json');
      const no = isWriter(body) ? await writer() : null;
      if (no) { res.statusCode = no[0]; return res.end(JSON.stringify({ error: { message: no[1] } })); }
      const content = isWriter(body) ? '- ada asked and was answered (turn 1)' : `${name}-REPLY-${n} ${'y'.repeat(2400)}`;
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ calls, baseUrl: `http://127.0.0.1:${srv.address().port}`,
    writers: () => calls.filter(isWriter).length, turns: () => calls.filter((c) => !isWriter(c)).length, stop: () => new Promise((r) => srv.close(r)) })));
}
/** A real board with a graph, a seat with a summary writer, and a way to wake it. */
async function bed(t, { own, spare, backup = true }) {
  const dsid = `b2845-${process.pid}-${Date.now().toString(36)}`; const store = tmpStore('b2845-store-'); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2845-'));
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl,
    SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' } });
  t.after(async () => { await own.stop(); await spare.stop(); await srv.stop(); await killExecutor(exec); for (const d of [store, dir]) fs.rmSync(d, { recursive: true, force: true }); });
  const api = async (method, p, body) => {
    const r = await fetch(srv.baseUrl + p, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify({ by: 'ada', ...body }) } : {}) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  for (const [key, v] of [['own-m', own], ['spare-m', spare]]) assert.equal((await api('POST', '/api/models', { key, model: key.replace('-m', '-model'), protocol: 'openai-completions', baseUrl: v.baseUrl })).status, 201);
  assert.equal((await api('POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', modelKey: 'own-m', residency: 'resident', contextPolicy: 'artifact-only' })).status, 201);
  assert.equal((await api('PATCH', '/api/agents/pip', { chatBudgetTokens: 4000, entriesSince: '2026-01-01T00:00:00.000Z', ...(backup ? { backupModelKey: 'spare-m' } : {}) })).status, 200);
  const file = path.join(dir, 'pip.state.json'); let asked = 0;
  const wake = async () => {
    await api('POST', '/api/conversations', { author: 'ada', body: `@pip QUESTION-${++asked}` });
    let out = ''; const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env: { ...process.env, SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: file }, stdio: ['ignore', 'pipe', 'pipe'] });
    p.stdout.on('data', (x) => { out += x; }); p.stderr.on('data', (x) => { out += x; });
    assert.equal(await new Promise((r) => p.on('close', r)), 0, out); return out;
  };
  return { api, wake, state: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    until: async (done) => { for (let i = 1; i <= 10; i++) { const out = await wake(); if (done()) return out; } assert.fail('not in 10 wakes'); },
    cuts: async () => (await api('GET', '/api/seats/pip/cuts')).body.cuts,
    entryRows: async () => (await api('GET', '/api/model-calls?agent=pip')).body.calls.filter((c) => c.wake?.kind === 'cut-entry').sort((a, b) => a.at.localeCompare(b.at)),
    lines: async (mark) => (await api('GET', '/api/conversations?limit=100')).body.filter((p) => p.author === 'pip' && p.body.startsWith(mark)) };
}

test('B1 SEAM, the real runner: the summary finds the own model used up, and the backup writes it in the same run', { skip: SKIP, timeout: 400000 }, async (t) => {
  const own = await vendor('OWN', () => [429, 'usage limit reached (weekly, resets in 1d 16h)']); const spare = await vendor('SPARE');
  const b = await bed(t, { own, spare });
  const out = await b.until(() => own.writers() > 0);
  assert.equal(spare.turns(), 0, 'CONTROL: the answers were on the own model until now');
  assert.equal(spare.writers(), 1, out.slice(-1500)); assert.equal((await b.cuts())[0].state, 'written', out.slice(-1500));
  assert.match(out, /: written \(written\) by=backup/);
  const said = await b.lines('🔀'); assert.equal(said.length, 1, 'the room hears it once, as an answer would say it');
  assert.match(said[0].body, /own-m.*its plan is used up.*spare-m/s);
  const rows = await b.entryRows();
  assert.deepEqual(rows.map((r) => [r.model, r.backupFor ?? null, r.ok]), [['own-model', null, false], ['spare-model', 'own-model', true]], 'the record names the model that wrote it, and that it was the backup');
  const ep = b.state().backupEpisode;
  assert.equal(ep.backupModel, 'spare-m'); assert.equal(ep.ownModel, 'own-model'); assert.ok(Date.parse(ep.resetAround) > Date.now() + 3600_000); assert.equal(b.state().entryTry, undefined, 'the cut is done');
  // the seat is on its backup now, for its answers and its summaries: the own model is not asked again inside the hour
  const before = own.calls.length; const writers = spare.writers();
  const later = await b.until(() => spare.writers() > writers);
  assert.equal(own.calls.length, before, later.slice(-1500)); assert.ok(spare.turns() > 0, 'CONTROL: the answers went there too');
  assert.equal((await b.lines('🔀')).length, 1, 'nothing is said again'); assert.equal((await b.lines('↩')).length, 0);
});

test('B9 SEAM, LESS ROOM: the backup writes the summary, the log says what the own model allows, and the seat has not moved', { skip: SKIP, timeout: 400000 }, async (t) => {
  const own = await vendor('OWN', () => [400, 'SECRET-WORDS max_tokens: at most 32000']); const spare = await vendor('SPARE');
  const b = await bed(t, { own, spare });
  const out = await b.until(() => own.writers() > 0);
  assert.equal((await b.cuts())[0].state, 'written', out.slice(-1500));
  assert.match(out, new RegExp(`: written \\(written\\) by=backup asked=${ENTRY_CALL.maxTokens} own-allows=32000`));
  assert.equal(b.state().backupEpisode, undefined, 'its answers stay on the own model'); assert.equal((await b.lines('🔀')).length, 0);
  assert.doesNotMatch(out.split('\n').filter((l) => l.includes('[#1438]')).join('\n'), /SECRET-WORDS/, 'the log has numbers, not the provider\'s words');
});

test('B10 SEAM, TURNS FIRST, AGAIN: a message sent while the own model is refusing stops the call to the backup', { skip: SKIP, timeout: 400000 }, async (t) => {
  let b = null, sent = false;   // the adapter asks a refusing model more than once
  const own = await vendor('OWN', async () => { if (!sent) { sent = true; await b.api('POST', '/api/conversations', { author: 'ada', body: '@pip ARE-YOU-THERE' }); } return [429, 'usage limit reached (weekly, resets in 1d 16h)']; });
  const spare = await vendor('SPARE'); b = await bed(t, { own, spare });
  const out = await b.until(() => own.writers() > 0);
  assert.equal(spare.calls.length, 0, out.slice(-1500)); assert.match(out, /not-now \(call-failed\) backup-not-asked=message-waiting mentions=1/);
  assert.equal((await b.cuts())[0].state, 'pending'); assert.equal((await b.lines('🔀')).length, 0); assert.equal(b.state().backupEpisode, undefined);
});

test('B8 SEAM, NO BACKUP on the record: the cut waits its hour and nothing is said, as before', { skip: SKIP, timeout: 400000 }, async (t) => {
  const own = await vendor('OWN', () => [429, 'usage limit reached (weekly, resets in 1d 16h)']); const spare = await vendor('SPARE');
  const b = await bed(t, { own, spare, backup: false });
  const out = await b.until(() => own.writers() > 0);
  assert.equal(spare.calls.length, 0); assert.equal((await b.cuts())[0].state, 'pending'); assert.match(out, /not-now \(call-failed\)\s*$/m);
  assert.equal(b.state().backupEpisode, undefined); assert.ok(b.state().entryTry?.cut); assert.equal((await b.lines('🔀')).length, 0);
});
