/**
 * #1438 — THE ENTRY WRITER (core/entry-writer.mjs, the cut entry routes, scripts/guest-once.mjs). No real model call:
 * the model is a stand-in everywhere.
 *
 *   E1  WHEN: no writer, a hold, an unreadable or breached budget, or at/above 80% of the day's limit: no entry is tried.
 *   E2  WHICH: the oldest pending cut made at or after the writer was switched on; never one before it, nor a written,
 *       skipped or taken-out one.
 *   E3  WRITTEN: the cut's own turns, numbered; the entry kept is the checked lines, with each turn's call id and time.
 *   E4  REFUSED: an entry that fails its check is recorded as skipped with checkEntry's fixed code, once.
 *   E5  A FAILED CALL records nothing: the cut stays pending, to be tried on a later wake.
 *   E6  NOT THE CUT: when the turns rebuilt from the record are not exactly the cut's calls, it is skipped before any
 *       paid call.
 *   E7  CONTEXT: the newest written entries before the cut are handed to the writer; kept lookup text is not.
 *   E8  SEAM, the routes on a real board: an entry is written once, a skip once, never both; another seat's cut, an
 *       unknown reason and an empty text are refused.
 *   E9  SEAM, the runner: a seat with a writer whose page is cut gets its entry written in the same run, on its own
 *       model, recorded as its own kind of call with no text; a seat with none gets no entry and no extra call.
 *
 * Made-up seats only: ada, bo, pip, quill.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { callModel } from '../core/model-adapter.mjs';
import { dayStop, noteTry, lastLook, entryAllowed, nextCut, recentEntries, writeEntry, cutTurns, ENTRY_STOP_AT, retryDue, ENTRY_RETRY_MS, ENTRY_CALL, lessNext, tryAfter } from '../core/entry-writer.mjs';
import { postsOfCalls } from '../core/guest-loop.mjs';
import { cutsBlock } from '../core/cut-entries.mjs';
import { chatTurn } from '../core/seat-chat-view.mjs';
import { cutIriOf } from '../core/cut-record.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';

const at = (n) => `2026-12-25T10:${String(n).padStart(2, '0')}:00.000Z`;
const row = (n, extra = {}) => ({ id: `https://scrumboard.local/model-call/call-${n}`, agent: 'pip', ok: true, at: at(n),
  wake: { kind: 'mention', messageId: `p${n}` }, producedPost: `r${n}`, postedText: `REPLY-TEXT-${n}`, toolHops: [], ...extra });
const postsFor = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i + 1}`, { id: `p${i + 1}`, author: 'ada', body: `QUESTION-${i + 1}`, createdAt: at(i + 1) }]));
const ON = '2026-12-25T09:00:00.000Z';
const cutOf = (rows, extra = {}) => ({ iri: cutIriOf('pip', rows.map((r) => r.id)), from: rows[0].at, to: rows.at(-1).at, turns: rows.length, at: at(50), state: 'pending', text: null, ...extra });
const recorder = () => { const writes = []; const skips = []; return { writes, skips, write: async (b) => { writes.push(b); }, skip: async (b) => { skips.push(b); } }; };

test('E1 WHEN: no writer, a hold, an unreadable or breached budget, or at 80% of the day: no entry is tried', () => {
  const within = (spent) => ({ allowed: true, reason: 'within-budget', spent, budget: 10 });
  assert.equal(entryAllowed({ entriesSince: null, budget: within(0) }).why, 'no-writer');
  assert.equal(entryAllowed({ entriesSince: 'soon', budget: within(0) }).why, 'no-writer');
  assert.equal(entryAllowed({ entriesSince: ON, budget: within(0), held: true }).why, 'hold');
  assert.equal(entryAllowed({ entriesSince: ON, budget: { allowed: false, reason: 'budget-unreadable: x' } }).go, false);
  assert.equal(entryAllowed({ entriesSince: ON, budget: { allowed: false, reason: 'budget-breached', spent: 11, budget: 10 } }).go, false);
  assert.equal(entryAllowed({ entriesSince: ON, budget: null }).go, false, 'a budget nobody read is not room');
  assert.equal(ENTRY_STOP_AT, 0.8);
  assert.equal(entryAllowed({ entriesSince: ON, budget: within(8) }).why, 'over-stop-share', 'at 80%: stops');
  assert.equal(entryAllowed({ entriesSince: ON, budget: within(7.99) }).go, true, 'just under 80%: goes');
  assert.equal(entryAllowed({ entriesSince: ON, budget: { allowed: true, reason: 'no-budget' } }).go, true);
});

test('E2 WHICH: the oldest pending cut made at or after the switch-on, never an earlier or a settled one', () => {
  const c = (iri, atIso, state = 'pending') => ({ iri, at: atIso, state, from: atIso, to: atIso, turns: 1 });
  const cuts = [c('before', '2026-12-25T08:59:59.000Z'), c('written', at(1), 'written'), c('skipped', at(2), 'skipped'), c('gone', at(3), 'taken-out'),
    c('newer', at(6)), c('older', at(5)), c('exactly', ON)];
  assert.equal(nextCut(cuts, ON).iri, 'exactly', 'at the switch-on time counts');
  assert.equal(nextCut(cuts.filter((x) => x.iri !== 'exactly'), ON).iri, 'older', 'oldest first');
  assert.equal(nextCut([c('before', '2026-12-25T08:00:00.000Z')], ON), null, 'nothing before the switch-on');
  assert.equal(nextCut(cuts, null), null, 'no writer: nothing');
});

test('E3 WRITTEN: from the cut\'s own turns, numbered; the kept entry is the checked lines with call ids and times', async () => {
  const rows = [row(1), row(2), row(3)];
  const rec = recorder(); const seen = [];
  const r = await writeEntry({ seat: 'pip', cut: cutOf(rows), rows: [row(0), ...rows, row(4)], posts: postsFor(4), ...rec,
    callModel: async (m) => { seen.push(m); return { text: 'Here is the entry.\n- ada asked three questions and was answered (turns 1-3)\n- said the third was settled (turn 3)' }; } });
  assert.equal(r.done, 'written', JSON.stringify(r));
  assert.equal(seen.length, 1, 'one call');
  const handed = seen[0].map((m) => m.content).join('\n');
  for (const n of [1, 2, 3]) assert.match(handed, new RegExp(`\\[Turn ${n} · ${at(n).replace(/\./g, '\\.')}\\]`));
  assert.match(handed, /QUESTION-1[\s\S]*REPLY-TEXT-3/);
  assert.doesNotMatch(handed, /no open requests/i, 'the runner keeps no list of open requests, so the writer is not told there are none');
  assert.doesNotMatch(handed, /QUESTION-4|REPLY-TEXT-4|REPLY-TEXT-0/, 'only the cut\'s turns');
  assert.equal(rec.skips.length, 0); assert.equal(rec.writes.length, 1);
  assert.equal(rec.writes[0].cut, cutOf(rows).iri);
  assert.equal(rec.writes[0].text, '- ada asked three questions and was answered (call-1 at 2026-12-25T10:01:00.000Z to call-3 at 2026-12-25T10:03:00.000Z)\n'
    + '- said the third was settled (call-3 at 2026-12-25T10:03:00.000Z)', 'the opening line is left out; numbers become ids');
});

test('E4 REFUSED: an entry that fails its check is skipped with its fixed code', async () => {
  const rows = [row(1), row(2)];
  for (const [text, code] of [['- something about turn nine (turn 9)', 'check-refused'], ['- no citation at all', 'check-refused'], [`- ${'long words '.repeat(1300)}(turn 1)`, 'too-long']]) {
    const rec = recorder();
    const r = await writeEntry({ seat: 'pip', cut: cutOf(rows), rows, posts: postsFor(2), ...rec, callModel: async () => ({ text }) });
    assert.equal(r.done, 'skipped'); assert.equal(r.why, code, r.detail);
    // a too-long one is recorded with its numbers, so the next limit is set from what was measured; the others with none
    const size = { tokens: r.size?.tokens, words: 2600, lines: 1, cited: 1 };
    const fault = { code: /nine/.test(text) ? 'turn-outside' : 'no-citation', line: 1, lines: 1, bad: 1, words: /nine/.test(text) ? 6 : 4, turn: /nine/.test(text) ? 9 : null, turns: /nine/.test(text) ? 2 : null };
    assert.deepEqual(rec.skips, [{ cut: cutOf(rows).iri, because: code, ...(code === 'too-long' ? { size } : { fault }) }]);
    if (code === 'too-long') assert.ok(size.tokens > 3200, `${size.tokens}`); else assert.equal(r.size, undefined);
    assert.equal(rec.writes.length, 0);
  }
});

test('E5 A FAILED CALL records nothing: the cut stays pending', async () => {
  const rows = [row(1), row(2)];
  const rec = recorder();
  const r = await writeEntry({ seat: 'pip', cut: cutOf(rows), rows, posts: postsFor(2), ...rec, callModel: async () => { throw new Error('provider 503'); } });
  assert.equal(r.done, 'not-now'); assert.match(r.why, /provider 503/);
  assert.equal(rec.writes.length + rec.skips.length, 0);
});

test('E6 NOT THE CUT: turns rebuilt from the record that are not exactly the cut\'s calls are skipped before any call', async () => {
  const rows = [row(1), row(2), row(3)];
  const cut = cutOf(rows);
  let called = 0;
  for (const record of [[row(1), row(3)], [row(1), row(2), row(3), row(2.5 * 1, { id: 'https://scrumboard.local/model-call/extra', at: at(2) })], []]) {
    const rec = recorder();
    const r = await writeEntry({ seat: 'pip', cut, rows: record, posts: postsFor(3), ...rec, callModel: async () => { called += 1; return { text: '- x (turn 1)' }; } });
    assert.equal(r.done, 'skipped'); assert.equal(r.why, 'turns-unmatched', r.detail);
    assert.deepEqual(rec.skips, [{ cut: cut.iri, because: 'turns-unmatched' }]);
  }
  assert.equal(called, 0, 'no paid call');
  assert.equal(cutTurns({ seat: 'pip', cut, rows, posts: postsFor(3) }).ok, true, 'CONTROL: the right turns match');
  assert.equal(cutTurns({ seat: 'quill', cut, rows, posts: postsFor(3) }).ok, false, 'another seat\'s address does not');
});

test('E7 CONTEXT: the newest written entries before the cut are handed over; kept lookup text is not', async () => {
  const rows = [row(1), row(2, { toolHops: [{ id: 'h', name: 'search_all', arguments: { q: 'q' }, ok: true, rowCount: 1 }], lookups: [{ index: 0, text: 'LOOKUP-TEXT-KEPT', removed: null }] })];
  const cut = cutOf(rows);
  const earlier = [1, 2, 3, 4].map((k) => ({ iri: `e${k}`, from: `2026-12-25T0${k}:00:00.000Z`, to: `2026-12-25T0${k}:30:00.000Z`, at: `2026-12-25T0${k}:31:00.000Z`, state: 'written', text: `- EARLIER-${k} (call-x at t)` }));
  const recent = recentEntries([...earlier, { ...earlier[0], iri: 'later', at: at(59), text: '- LATER' }, { ...earlier[0], iri: 'sk', state: 'skipped', text: null }], cut);
  assert.deepEqual(recent.map((e) => e.text), ['- EARLIER-2 (call-x at t)', '- EARLIER-3 (call-x at t)', '- EARLIER-4 (call-x at t)'], 'the newest three before the cut, oldest first');
  const seen = [];
  await writeEntry({ seat: 'pip', cut, rows, posts: postsFor(2), recent, ...recorder(), callModel: async (m) => { seen.push(m); return { text: '- x (turn 1)' }; } });
  const handed = seen[0].map((m) => m.content).join('\n');
  assert.match(handed, /Earlier entries \(context only\)[\s\S]*EARLIER-2[\s\S]*EARLIER-4/);
  assert.doesNotMatch(handed, /LOOKUP-TEXT-KEPT/);
  assert.match(handed, /You looked up: search_all \{"q":"q"\}/, 'the lookup itself is named in the turn');
});

// ── SEAMS ───────────────────────────────────────────────────────────────────────────────────────────────────────────
const api = async (base, method, p, body) => {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
async function board() {
  const dsid = `e1438-${process.pid}-${Date.now().toString(36)}`;
  const store = tmpStore('e1438-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl,
    SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' } });
  return { srv, stop: async () => { await srv.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); } };
}
// a stand-in model: a turn gets a long reply (so pages cut); the writer gets an entry citing its first turn
function vendor({ writerRunsOut = 0 } = {}) {
  const calls = []; let n = 0, outs = writerRunsOut;   // the writer's first `writerRunsOut` calls end with no room left
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => {
      const body = JSON.parse(raw); calls.push(body); n += 1;
      const writer = /You are writing one short entry/.test(String(body.messages?.[0]?.content ?? ''));
      res.setHeader('content-type', 'application/json');
      if (writer && outs-- > 0) return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'length' }], usage: { prompt_tokens: 50, completion_tokens: 46080 } }));
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: writer ? '- ada asked and was answered (turn 1)' : `REPLY-${n} ${'y'.repeat(2400)}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ calls, baseUrl: `http://127.0.0.1:${srv.address().port}`, writerCalls: () => calls.filter((b) => /You are writing one short entry/.test(String(b.messages?.[0]?.content ?? ''))), stop: () => new Promise((r) => srv.close(r)) })));
}
const newSeat = async (base, seat, model, extra = {}) => {
  assert.equal((await api(base, 'POST', '/api/agents', { seatKey: seat, prompt: `You are ${seat}.`, model, residency: 'resident', contextPolicy: 'artifact-only', by: 'ada' })).status, 201);
  assert.equal((await api(base, 'PATCH', `/api/agents/${seat}`, { chatBudgetTokens: 4000, by: 'ada', ...extra })).status, 200);
};

test('E8 SEAM, the routes: an entry is written once, a skip once, never both; bad requests are refused', { skip: SKIP, timeout: 240000 }, async () => {
  const b = await board(); const v = await vendor();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e8-1438-'));
  try {
    const base = b.srv.baseUrl;
    await newSeat(base, 'pip', { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl });
    // two real calls of pip's, then two cuts of one call each, recorded through the board's own route
    for (let i = 1; i <= 2; i++) {
      await api(base, 'POST', '/api/conversations', { author: 'ada', body: `@pip QUESTION-${i}` });
      const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env: { ...process.env, SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') }, stdio: 'ignore' });
      assert.equal(await new Promise((r) => p.on('close', r)), 0);
    }
    const calls = (await api(base, 'GET', '/api/model-calls?agent=pip')).body.calls.map((c) => c.id);
    assert.equal(calls.length, 2, 'CONTROL: two calls');
    const [a, c2] = await Promise.all(calls.map(async (id) => (await api(base, 'POST', '/api/seats/pip/cuts', { calls: [id], by: 'pip' })).body.iri));
    assert.ok(a && c2);
    assert.equal((await api(base, 'POST', '/api/seats/pip/cuts/entry', { cut: a, text: '- ENTRY-TEXT (call-1 at t)', by: 'pip' })).status, 201);
    assert.equal((await api(base, 'POST', '/api/seats/pip/cuts/entry', { cut: a, text: '- AGAIN', by: 'pip' })).status, 409, 'written once');
    assert.equal((await api(base, 'POST', '/api/seats/pip/cuts/skip', { cut: a, because: 'check-refused', by: 'pip' })).status, 409, 'never skipped after it is written');
    assert.equal((await api(base, 'POST', '/api/seats/pip/cuts/skip', { cut: c2, because: 'turns-unmatched', by: 'pip' })).status, 201);
    assert.equal((await api(base, 'POST', '/api/seats/pip/cuts/entry', { cut: c2, text: '- LATE', by: 'pip' })).status, 409, 'never written after a skip');
    assert.equal((await api(base, 'POST', '/api/seats/pip/cuts/skip', { cut: c2, because: 'bored', by: 'pip' })).status, 400);
    assert.equal((await api(base, 'POST', '/api/seats/pip/cuts/entry', { cut: a.replace('/cut/pip/', '/cut/quill/'), text: '- x', by: 'pip' })).status, 400, 'another seat\'s cut');
    assert.equal((await api(base, 'POST', '/api/seats/pip/cuts/entry', { cut: c2, text: '  ', by: 'pip' })).status, 400);
    const cuts = (await api(base, 'GET', '/api/seats/pip/cuts')).body.cuts;
    const byIri = Object.fromEntries(cuts.map((c) => [c.iri, c]));
    assert.equal(byIri[a].state, 'written'); assert.equal(byIri[a].text, '- ENTRY-TEXT (call-1 at t)');
    assert.equal(byIri[c2].state, 'skipped'); assert.equal(byIri[c2].skipped.because, 'turns-unmatched');
  } finally { await v.stop(); await b.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('E9 SEAM, the runner: a writer seat\'s cut gets its entry in the same run, as its own kind of call; a seat with none gets none', { skip: SKIP, timeout: 300000 }, async () => {
  const b = await board(); const v = await vendor();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e9-1438-'));
  try {
    const base = b.srv.baseUrl;
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl, sampling: { maxTokens: 900 } };
    await newSeat(base, 'pip', model, { entriesSince: '2026-01-01T00:00:00.000Z' });
    await newSeat(base, 'quill', model);
    const cutRun = async (seat) => {
      const env = { ...process.env, SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(dir, `${seat}.state.json`) };
      for (let i = 1; i <= 8; i++) {
        await api(base, 'POST', '/api/conversations', { author: 'ada', body: `@${seat} QUESTION-${i}` });
        const before = v.writerCalls().length;
        let out = '';
        const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', seat], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        p.stdout.on('data', (x) => { out += x; }); p.stderr.on('data', (x) => { out += x; });
        assert.equal(await new Promise((r) => p.on('close', r)), 0, out);
        const cuts = (await api(base, 'GET', `/api/seats/${seat}/cuts`)).body.cuts;
        if (cuts.length) return { cuts, writerCallsThisRun: v.writerCalls().length - before, out };
      }
      assert.fail(`${seat}: no cut in 8 wakes`);
    };
    const pip = await cutRun('pip');
    assert.equal(pip.writerCallsThisRun, 1, pip.out);
    // a scored summary used 32,662 of the 32,768 tokens a call has, nearly all of it thinking, and one ran out (2026-12-29):
    // the summary has more room than a turn, and a turn keeps what it had
    assert.equal(v.writerCalls()[0].max_tokens, ENTRY_CALL.maxTokens); assert.ok(ENTRY_CALL.maxTokens > 32768);
    const turnCalls = v.calls.filter((c) => !v.writerCalls().includes(c)); assert.ok(turnCalls.length > 0 && turnCalls.every((c) => c.max_tokens === 900), 'CONTROL: a turn keeps the seat\'s own');
    // it ends before node's fetch gives up on a silent answer (300 s), and well before another run may take the seat's lock (600 s)
    assert.ok(ENTRY_CALL.timeoutMs < 300_000 && ENTRY_CALL.maxTokens / (ENTRY_CALL.timeoutMs / 1000) <= 165, 'and the time is enough for all of it at the slowest speed seen, 165 to 248 tokens a second');
    assert.equal(pip.cuts[0].state, 'written', pip.out);
    assert.match(pip.cuts[0].text, /^- ada asked and was answered \([0-9a-f-]{36} at \d{4}-\d\d-\d\dT[^)]+\)$/, 'turn 1 became its call id and time');
    const handed = v.writerCalls()[0].messages.map((m) => String(m.content)).join('\n');
    assert.match(handed, /\[Turn 1 · /); assert.match(handed, /QUESTION-1/);
    const rows = (await api(base, 'GET', '/api/model-calls?agent=pip')).body.calls;
    const entryRows = rows.filter((r) => r.wake?.kind === 'cut-entry');
    assert.equal(entryRows.length, 1, 'recorded as its own kind of call');
    assert.equal(entryRows[0].producedPost ?? null, null); assert.equal(entryRows[0].postedText ?? null, null, 'no entry text in the call record');
    const quill = await cutRun('quill');
    assert.equal(quill.writerCallsThisRun, 0, 'no writer: no call');
    assert.equal(quill.cuts[0].state, 'pending', 'CONTROL: quill was cut, and its cut waits');
  } finally { await v.stop(); await b.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('E10 SEAM, a hold set during the wake: the runner tries no entry in that run', { skip: SKIP, timeout: 300000 }, async () => {
  const b = await board();
  // a stand-in whose answers can change between runs: writer calls fail (503) so the cut stays pending, then every call
  // is refused 402 (no credit), which puts the seat on hold during the wake
  let mode = 'writer-fails'; const calls = [];
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => {
      const body = JSON.parse(raw); const writer = /You are writing one short entry/.test(String(body.messages?.[0]?.content ?? ''));
      calls.push({ writer, mode });
      res.setHeader('content-type', 'application/json');
      if (mode === 'no-credit') { res.statusCode = 402; return res.end(JSON.stringify({ error: { message: 'Insufficient credits' } })); }
      if (writer && mode === 'runs-out') return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '- ada asked' }, finish_reason: 'length' }], usage: { prompt_tokens: 700, completion_tokens: 900, completion_tokens_details: { reasoning_tokens: 850 } } }));
      if (writer) { res.statusCode = 503; return res.end(JSON.stringify({ error: { message: 'busy' } })); }
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `REPLY ${'y'.repeat(2400)}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e10-1438-'));
  try {
    const base = b.srv.baseUrl;
    await newSeat(base, 'pip', { model: 'fake', protocol: 'openai-completions', baseUrl: `http://127.0.0.1:${srv.address().port}` }, { entriesSince: '2026-01-01T00:00:00.000Z' });
    const env = { ...process.env, SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
    const run = async () => { let out = ''; const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      p.stdout.on('data', (x) => { out += x; }); p.stderr.on('data', (x) => { out += x; }); await new Promise((r) => p.on('close', r)); return out; };
    let cuts = [];
    for (let i = 1; i <= 8 && !cuts.length; i++) {
      await api(base, 'POST', '/api/conversations', { author: 'ada', body: `@pip QUESTION-${i}` });
      await run();
      cuts = (await api(base, 'GET', '/api/seats/pip/cuts')).body.cuts;
    }
    assert.equal(cuts[0]?.state, 'pending', 'CONTROL: a cut is waiting for its entry');
    assert.ok(calls.some((c) => c.writer), 'CONTROL: the writer was tried and failed');
    const saved1 = JSON.parse(fs.readFileSync(path.join(dir, 'pip.state.json'), 'utf8'));
    assert.equal(saved1.entryTry?.cut, cuts[0].iri, 'the call that got no answer is saved with its cut, so the cut waits an hour');
    assert.ok(Date.parse(saved1.entryTry.at) > Date.now() - 600_000);
    // inside the hour, the next wake does not try that cut again
    const beforeWait = calls.length;
    await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@pip WITHIN-THE-HOUR' });
    const waitOut = await run();
    assert.equal(calls.slice(beforeWait).filter((c) => c.writer).length, 0, waitOut);
    assert.match(waitOut, /no entry this wake \(retry-wait/);
    // the hour over, it is tried again, and this time the answer is cut off: the failed call's own record says what it spent
    // (one that ran out on 2026-12-29 was recorded with no count, so nobody could see how much of it was thinking)
    const entryRows = async () => (await api(base, 'GET', '/api/model-calls?agent=pip')).body.calls.filter((c) => c.wake?.kind === 'cut-entry');
    assert.deepEqual((await entryRows()).map((c) => [c.ok, c.tokensOut ?? null]), [[false, null]], 'CONTROL: a call that got no answer has no count');
    const statePath = path.join(dir, 'pip.state.json'); const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    fs.writeFileSync(statePath, JSON.stringify({ ...st, entryTry: { ...st.entryTry, at: new Date(Date.now() - ENTRY_RETRY_MS - 1000).toISOString() } }));
    mode = 'runs-out';
    await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@pip AN-HOUR-LATER' });
    const ranOut = await run();
    const failed = (await entryRows()).find((c) => c.tokensOut != null); assert.ok(failed, ranOut);
    assert.deepEqual([failed.ok, failed.tokensIn, failed.tokensOut, failed.reasoningTokens, failed.stopReason], [false, 700, 900, 850, 'length']);
    mode = 'no-credit';
    const before = calls.length;
    await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@pip ONE-MORE' });
    const out = await run();
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'pip.state.json'), 'utf8'));
    assert.ok(state.failureEpisode?.holdUntil, `CONTROL: the wake put the seat on hold\n${out}`);
    const thisRun = calls.slice(before);
    assert.equal(thisRun.filter((c) => !c.writer).length >= 1, true, 'CONTROL: the turn was tried');
    assert.equal(thisRun.filter((c) => c.writer).length, 0, `no entry is tried on hold\n${out}`);
    assert.match(out, /no entry this wake \(hold\)/);
    assert.equal((await api(base, 'GET', '/api/seats/pip/cuts')).body.cuts[0].state, 'pending', 'the cut still waits');
  } finally { await new Promise((r) => srv.close(r)); await b.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── review of 446846c5 ──────────────────────────────────────────────────────────────────────────────────────────────
test('E11 A POST THAT COULD NOT BE READ: no entry this wake, the cut stays pending, and the page says only that it waits', async () => {
  // the reader: a 503 is unreadable; a 404 is gone (the cut's record says so, not this read)
  const get = async (p) => { if (p.includes('p2')) throw new Error(`GET ${p} → 503`); if (p.includes('p3')) throw new Error(`GET ${p} → 404`); return { id: p.split('/').pop(), author: 'ada', body: 'Q', createdAt: at(1) }; };
  const calls = [row(1), row(2), row(3)];
  const read = await postsOfCalls({ get, calls });
  assert.deepEqual(read.unreadable, ['p2'], 'a busy board is unreadable; a missing post is not');
  assert.ok(read.posts.p1, 'CONTROL: what could be read is there');
  const rec = recorder(); let called = 0;
  const r = await writeEntry({ seat: 'pip', cut: cutOf(calls), rows: calls, posts: read.posts, unreadable: read.unreadable, ...rec, callModel: async () => { called += 1; return { text: '- x (turn 1)' }; } });
  assert.equal(r.done, 'not-now'); assert.equal(r.why, 'posts-unreadable');
  assert.equal(called, 0, 'no paid call'); assert.equal(rec.writes.length + rec.skips.length, 0, 'nothing final');
  // the page builds from the cut's own record: still the plain waiting line, never "taken out"
  const t = cutsBlock({ cuts: [{ ...cutOf(calls), state: 'pending' }], entriesSince: ON, shareTokens: 4000, afterCut: true }).text;
  assert.match(t, /3 turns from .* were left off; their entry is not written yet/);
  assert.doesNotMatch(t, /taken out|removed/);
});

test('E12 A REFUSED ENTRY SAYS WHICH RULE IT BROKE, in the log and on the cut, and none of its words', { skip: SKIP, timeout: 300000 }, async () => {
  const b = await board();
  const calls = [];
  const srv = http.createServer((req, res) => { let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => {
    const body = JSON.parse(raw); const writer = /You are writing one short entry/.test(String(body.messages?.[0]?.content ?? '')); calls.push(writer);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: writer ? '- PRIVATE-WORDS-OF-THE-TURN with no citation' : `REPLY ${'y'.repeat(2400)}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5 } }));
  }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e12-1438-'));
  try {
    const base = b.srv.baseUrl;
    await newSeat(base, 'pip', { model: 'fake', protocol: 'openai-completions', baseUrl: `http://127.0.0.1:${srv.address().port}` }, { entriesSince: '2026-01-01T00:00:00.000Z' });
    const env = { ...process.env, SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
    let all = ''; let cuts = [];
    for (let i = 1; i <= 8 && !cuts.length; i++) {
      await api(base, 'POST', '/api/conversations', { author: 'ada', body: `@pip QUESTION-${i}` });
      const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      p.stdout.on('data', (x) => { all += x; }); p.stderr.on('data', (x) => { all += x; }); await new Promise((r) => p.on('close', r));
      cuts = (await api(base, 'GET', '/api/seats/pip/cuts')).body.cuts;
    }
    assert.equal(cuts[0]?.state, 'skipped', 'CONTROL: the writer ran and its line was refused');
    // the log and the cut say which rule it broke and where, in a code and numbers
    assert.match(all, /skipped \(check-refused\): fault=no-citation line=1 lines=1 bad=1 words=4$/m);
    assert.deepEqual({ ...cuts[0].skipped, at: null }, { at: null, because: 'check-refused', fault: { code: 'no-citation', line: 1, lines: 1, bad: 1, words: 4, turn: null, turns: null } });
    assert.doesNotMatch(all + JSON.stringify(cuts), /PRIVATE-WORDS/);
    // the route takes a fault only for this refusal, only a known code, and only whole numbers beside it
    const fault = cuts[0].skipped.fault;
    for (const bad of [{ because: 'too-long', fault }, { because: 'check-refused', fault: { ...fault, code: 'PRIVATE-WORDS' } }, { because: 'check-refused', fault: { line: 1 } }, { because: 'check-refused', fault: { ...fault, line: 'one' } },
      { because: 'check-refused', fault: { ...fault, turn: -1 } }, { because: 'check-refused', fault: { ...fault, quote: 'PRIVATE-WORDS' } }, { because: 'check-refused', fault: { ...fault, more: 1 } }, { because: 'check-refused', fault: 'no-citation' }]) {
      const r = await api(base, 'POST', '/api/seats/pip/cuts/skip', { cut: cuts[0].iri, by: 'pip', ...bad });
      assert.deepEqual([r.status, r.body.code], [400, 'INVALID_FAULT'], JSON.stringify(bad));
    }
  } finally { await new Promise((r) => srv.close(r)); await b.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('E28 A TOO-LONG ENTRY LEAVES ITS NUMBERS in the log and on the cut, and none of its words', { skip: SKIP, timeout: 300000 }, async () => {
  const b = await board();
  const srv = http.createServer((req, res) => { let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => {
    const body = JSON.parse(raw); const writer = /You are writing one short entry/.test(String(body.messages?.[0]?.content ?? ''));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: writer ? `- ${'PRIVATE-WORDS '.repeat(1000)}(turn 1)` : `REPLY ${'y'.repeat(2400)}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5 } }));
  }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e28-1438-'));
  try {
    const base = b.srv.baseUrl;
    await newSeat(base, 'pip', { model: 'fake', protocol: 'openai-completions', baseUrl: `http://127.0.0.1:${srv.address().port}` }, { entriesSince: '2026-01-01T00:00:00.000Z' });
    const env = { ...process.env, SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
    let all = ''; let cuts = [];
    for (let i = 1; i <= 8 && !cuts.length; i++) {
      await api(base, 'POST', '/api/conversations', { author: 'ada', body: `@pip QUESTION-${i}` });
      const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      p.stdout.on('data', (x) => { all += x; }); p.stderr.on('data', (x) => { all += x; }); await new Promise((r) => p.on('close', r));
      cuts = (await api(base, 'GET', '/api/seats/pip/cuts')).body.cuts;
    }
    const s = cuts[0]?.skipped;
    assert.equal(s?.because, 'too-long', 'CONTROL: the writer ran and its entry was too long');
    assert.deepEqual({ ...s.size, tokens: null }, { tokens: null, words: 1000, lines: 1, cited: 1 });
    assert.ok(s.size.tokens > 3200, `${s.size.tokens}`);
    assert.match(all, new RegExp(`skipped \\(too-long\\): tokens=${s.size.tokens} words=1000 lines=1 cited=1`), 'the log says the same numbers');
    assert.doesNotMatch(all, /PRIVATE-WORDS/);
    assert.doesNotMatch(JSON.stringify(cuts), /PRIVATE-WORDS/);
    // the route takes a size only for a too-long refusal, and only whole numbers
    for (const bad of [{ because: 'check-refused', size: s.size }, { because: 'too-long', size: { tokens: -1 } }, { because: 'too-long', size: { tokens: 'many' } }, { because: 'too-long', size: { quote: 'x' } }, { because: 'too-long', size: 5 }]) {
      assert.equal((await api(base, 'POST', '/api/seats/pip/cuts/skip', { cut: cuts[0].iri, by: 'pip', ...bad })).status, 400, JSON.stringify(bad));
    }
  } finally { await new Promise((r) => srv.close(r)); await b.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('E29 SEAM, THE DAY\'S CAP: at 60 calls today the runner pays for nothing and says why; on a new day it goes on, oldest cut first', { skip: SKIP, timeout: 400000 }, async () => {
  assert.equal(dayStop({ waiting: 'turn' }), null);
  assert.equal(dayStop({ waiting: 'day-cap' }), 'day-cap');
  for (const w of ['day-count-unread', undefined, 'anything else']) assert.equal(dayStop({ waiting: w }), 'day-count-unread', 'a board that does not say means nothing is paid');
  const b = await board(); const v = await vendor();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e29-1438-'));
  try {
    const base = b.srv.baseUrl;
    const midnight = new Date(); midnight.setUTCHours(0, 0, 0, 0);
    const wake = async (seat, i) => {
      await api(base, 'POST', '/api/conversations', { author: 'ada', body: `@${seat} QUESTION-${i}` });
      const before = v.writerCalls().length; let out = '';
      const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', seat], { env: { ...process.env, SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(dir, `${seat}.state.json`) }, stdio: ['ignore', 'pipe', 'pipe'] });
      p.stdout.on('data', (x) => { out += x; }); p.stderr.on('data', (x) => { out += x; });
      assert.equal(await new Promise((r) => p.on('close', r)), 0, out);
      return { out, writerCalls: v.writerCalls().length - before };
    };
    // two turns, each its own cut, both waiting; and 60 summary calls already recorded, today's for pip and yesterday's for quill
    const set = async (seat, firstCallAt) => {
      await newSeat(base, seat, { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl }, { chatBudgetTokens: 20000 });
      await wake(seat, 1); await wake(seat, 2);
      const calls = (await api(base, 'GET', `/api/model-calls?agent=${seat}`)).body.calls.sort((x, y) => (x.at < y.at ? -1 : 1)).map((c) => c.id);
      assert.equal(calls.length, 2, 'CONTROL: two turns');
      const iris = [];
      for (const id of calls) iris.push((await api(base, 'POST', `/api/seats/${seat}/cuts`, { calls: [id], by: seat })).body.iri);
      for (let i = 0; i < 60; i++) {
        const r = await api(base, 'POST', '/api/model-calls', { by: seat, agent: seat, model: 'fake', protocol: 'openai-completions', at: new Date(firstCallAt + i).toISOString(), ok: true, cost: 0, requestId: `e29-${seat}-${i}`, wake: { kind: 'cut-entry', messageId: null } });
        assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
      }
      assert.equal((await api(base, 'PATCH', `/api/agents/${seat}`, { entriesSince: '2026-01-01T00:00:00.000Z', by: 'ada' })).status, 200);
      return iris;
    };
    const states = async (seat) => Object.fromEntries((await api(base, 'GET', `/api/seats/${seat}/cuts`)).body.cuts.map((c) => [c.iri, [c.state, c.waiting ?? null]]));
    const [a1, a2] = await set('pip', midnight.getTime());
    const capped = await wake('pip', 3);
    assert.equal(capped.writerCalls, 0, capped.out);
    assert.match(capped.out, new RegExp(`cut ${a1.split('/').pop()}: no entry this wake \\(day-cap calls=60 cap=60\\)`), 'the log says which cut waits, and why');
    let s = await states('pip');
    assert.deepEqual([s[a1], s[a2]], [['pending', 'day-cap'], ['pending', 'day-cap']]);
    const [q1, q2] = await set('quill', midnight.getTime() - 3600_000);
    const next = await wake('quill', 3);
    assert.equal(next.writerCalls, 1, next.out);
    s = await states('quill');
    assert.deepEqual([s[q1], s[q2]], [['written', null], ['pending', 'turn']], 'the older cut first');
    assert.equal((await wake('quill', 4)).writerCalls, 1);
    s = await states('quill');
    assert.deepEqual([s[q1][0], s[q2][0]], ['written', 'written'], 'then the newer one: no turns lost their summary');
  } finally { await v.stop(); await b.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('E13 PAYING TWICE: a save that fails is tried again in the same wake; a paid call with no usable answer is its one try', async () => {
  const rows = [row(1), row(2)];
  let fails = 2; const writes = [];
  const r = await writeEntry({ seat: 'pip', cut: cutOf(rows), rows, posts: postsFor(2), wait: async () => {}, skip: async () => assert.fail('no skip'),
    write: async (b) => { writes.push(b); if (fails-- > 0) throw new Error('POST → 503'); }, callModel: async () => ({ text: '- x (turn 1)' }) });
  assert.equal(r.done, 'written', JSON.stringify(r)); assert.equal(writes.length, 3, 'saved on the third try');
  for (const reply of [{ text: '' }, { text: '   ' }, { text: '- x (turn 1)', stopReason: 'length' }, null]) {
    const rec = recorder();
    const s = await writeEntry({ seat: 'pip', cut: cutOf(rows), rows, posts: postsFor(2), ...rec, callModel: async () => reply });
    assert.equal(s.done, 'skipped'); assert.equal(s.why, 'no-answer', JSON.stringify(reply));
    assert.deepEqual(rec.skips, [{ cut: cutOf(rows).iri, because: 'no-answer' }]);
  }
  // a call that never got an answer waits an hour before the cut is tried again
  const cut = cutOf(rows); const t0 = Date.parse('2026-12-28T10:00:00.000Z');
  assert.equal(ENTRY_RETRY_MS, 3600_000);
  assert.equal(retryDue({ lastTry: { cut: cut.iri, at: '2026-12-28T10:00:00.000Z' }, cut, now: t0 + 59 * 60_000 }), false);
  assert.equal(retryDue({ lastTry: { cut: cut.iri, at: '2026-12-28T10:00:00.000Z' }, cut, now: t0 + 60 * 60_000 }), true);
  assert.equal(retryDue({ lastTry: { cut: 'another', at: '2026-12-28T10:00:00.000Z' }, cut, now: t0 }), true);
  assert.equal(retryDue({ lastTry: null, cut, now: t0 }), true);
});

test('E14 TURNS FIRST: with a message already waiting for the seat, no entry is tried', () => {
  const within = { allowed: true, reason: 'within-budget', spent: 0, budget: 10 };
  assert.equal(entryAllowed({ entriesSince: ON, budget: within, waiting: true }).why, 'message-waiting');
  assert.equal(entryAllowed({ entriesSince: ON, budget: within, waiting: false }).go, true, 'CONTROL');
});

test('E15 THE CHAT PAGE says what an entry call was, never "no reply was posted"', () => {
  const base = { id: 'https://scrumboard.local/model-call/e1', at: at(9), agent: 'pip', wake: { kind: 'cut-entry', messageId: null }, producedPost: null, postedText: null };
  assert.equal(chatTurn({ ...base, ok: true }, {}).none, 'was asked for an entry for turns that left the page', 'the call record knows the model answered, not that the entry passed its check');
  assert.equal(chatTurn({ ...base, ok: false, error: 'provider 503' }, {}).none, "tried to write an entry for turns that left the page; it didn't work: provider 503");
  assert.equal(chatTurn({ ...base, wake: { kind: 'mention', messageId: 'p1' }, ok: true }, {}).none, 'no reply was posted', 'CONTROL: a turn is unchanged');
});

test('E16 SECRETS: the route keeps an entry\'s text only after taking out anything shaped like a secret', { skip: SKIP, timeout: 240000 }, async () => {
  const fakeKey = () => ['sk', 'ant', 'x'.repeat(4) + 'Q7'.repeat(12)].join('-');   // built from pieces: no commit holds one whole
  const b = await board(); const v = await vendor();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e16-1438-'));
  try {
    const base = b.srv.baseUrl;
    await newSeat(base, 'pip', { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl });
    await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@pip QUESTION' });
    const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env: { ...process.env, SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') }, stdio: 'ignore' });
    await new Promise((r) => p.on('close', r));
    const id = (await api(base, 'GET', '/api/model-calls?agent=pip')).body.calls[0].id;
    const cut = (await api(base, 'POST', '/api/seats/pip/cuts', { calls: [id], by: 'pip' })).body.iri;
    assert.equal((await api(base, 'POST', '/api/seats/pip/cuts/entry', { cut, text: `- was handed ${fakeKey()} by ada (call-1 at t)`, by: 'pip' })).status, 201);
    const kept = (await api(base, 'GET', '/api/seats/pip/cuts')).body.cuts[0].text;
    assert.match(kept, /was handed .* by ada/, 'CONTROL: the entry is kept');
    assert.ok(!kept.includes(fakeKey()), kept);
  } finally { await v.stop(); await b.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('E17 SEAM, TURNS FIRST: while a mention is still owed, the runner writes no entry', { skip: SKIP, timeout: 300000 }, async () => {
  const b = await board(); const v = await vendor();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e17-1438-'));
  try {
    const base = b.srv.baseUrl;
    await newSeat(base, 'pip', { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl }, { entriesSince: '2026-01-01T00:00:00.000Z' });
    const env = { ...process.env, SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
    let all = ''; let cuts = [];
    // two mentions before every run, one answered a run: one is always still owed when the writer would run
    await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@pip QUESTION-0' });
    for (let i = 1; i <= 10 && !cuts.length; i++) {
      await api(base, 'POST', '/api/conversations', { author: 'ada', body: `@pip QUESTION-${i}` });
      const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      p.stdout.on('data', (x) => { all += x; }); p.stderr.on('data', (x) => { all += x; }); await new Promise((r) => p.on('close', r));
      cuts = (await api(base, 'GET', '/api/seats/pip/cuts')).body.cuts;
    }
    assert.ok(cuts.length, 'CONTROL: a cut was made');
    const owed = JSON.parse(fs.readFileSync(path.join(dir, 'pip.state.json'), 'utf8')).pending ?? [];
    assert.ok(owed.length >= 1, 'CONTROL: a mention is still owed');
    assert.equal(v.writerCalls().length, 0, all.slice(-2000));
    assert.match(all, /no entry this wake \(message-waiting owed=1\)/);
    assert.equal(cuts[0].state, 'pending');
  } finally { await v.stop(); await b.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('E18 SEAM, A BUSY BOARD: when the cut\'s posts answer 503, the runner pays for nothing and the cut waits', { skip: SKIP, timeout: 300000 }, async () => {
  const b = await board(); const v = await vendor();
  // a proxy in front of the board: every read of one post by id answers 503 (a busy board); everything else passes
  const target = new URL(b.srv.baseUrl);
  const proxy = http.createServer((req, res) => {
    if (req.method === 'GET' && /^\/api\/conversations\/[^/?]+$/.test(req.url)) { res.statusCode = 503; res.setHeader('content-type', 'application/json'); return res.end('{"error":"busy"}'); }
    const up = http.request({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: { ...req.headers, host: target.host } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    req.pipe(up); up.on('error', () => { res.statusCode = 502; res.end(); });
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e18-1438-'));
  try {
    const base = b.srv.baseUrl;
    await newSeat(base, 'pip', { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl }, { entriesSince: '2026-01-01T00:00:00.000Z' });
    const env = { ...process.env, SCRUM_BOARD_URL: `http://127.0.0.1:${proxy.address().port}`, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
    let all = ''; let cuts = [];
    for (let i = 1; i <= 8 && !cuts.length; i++) {
      await api(base, 'POST', '/api/conversations', { author: 'ada', body: `@pip QUESTION-${i}` });
      const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      p.stdout.on('data', (x) => { all += x; }); p.stderr.on('data', (x) => { all += x; }); await new Promise((r) => p.on('close', r));
      cuts = (await api(base, 'GET', '/api/seats/pip/cuts')).body.cuts;
    }
    assert.ok(cuts.length, `CONTROL: a cut was made through the proxy\n${all.slice(-1500)}`);
    assert.equal(v.writerCalls().length, 0, 'no paid call from a cut it could not read whole');
    assert.match(all, /not-now \(posts-unreadable\)/);
    assert.equal(cuts[0].state, 'pending', 'the cut waits');
  } finally { await new Promise((r) => proxy.close(r)); await v.stop(); await b.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('E19 THE LAST LOOK: a message that arrives before the paid call stops it; a look that fails counts as one', async () => {
  const rows = [row(1), row(2)];
  for (const [stillClear, code] of [[async () => false, 'message-waiting'], [async () => { throw new Error('GET → 503'); }, 'last-look-unreadable'],
    [async () => undefined, 'message-waiting'], [async () => 'mention-scan-incomplete', 'mention-scan-incomplete']]) {
    const rec = recorder(); let called = 0;
    const r = await writeEntry({ seat: 'pip', cut: cutOf(rows), rows, posts: postsFor(2), ...rec, stillClear, callModel: async () => { called += 1; return { text: '- x (turn 1)' }; } });
    assert.equal(r.done, 'not-now'); assert.equal(r.why, code);
    assert.equal(called, 0); assert.equal(rec.writes.length + rec.skips.length, 0, 'nothing recorded: the cut stays pending, with no wait');
  }
  const rec = recorder();
  const ok = await writeEntry({ seat: 'pip', cut: cutOf(rows), rows, posts: postsFor(2), ...rec, stillClear: async () => true, callModel: async () => ({ text: '- x (turn 1)' }) });
  assert.equal(ok.done, 'written', 'CONTROL: clear, it writes');
});

test('E20 SEAM, THE LAST LOOK: a mention posted while the writer reads the cut stops the paid call', { skip: SKIP, timeout: 300000 }, async () => {
  const b = await board(); const v = await vendor();
  // a proxy in front of the board: on the writer's read of the cuts (a run's second cuts read, once one exists) a new
  // mention is posted to the seat before the answer goes back, as if it arrived just then
  const target = new URL(b.srv.baseUrl);
  let readsThisRun = 0; let injected = 0;
  const proxy = http.createServer((req, res) => {
    const isCuts = req.method === 'GET' && /^\/api\/seats\/pip\/cuts(\?|$)/.test(req.url);
    const up = http.request({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: { ...req.headers, host: target.host } }, (r) => {
      const chunks = []; r.on('data', (c) => chunks.push(c)); r.on('end', async () => {
        const body = Buffer.concat(chunks);
        if (isCuts && ++readsThisRun === 2 && !injected) {
          let cuts = []; try { cuts = JSON.parse(body).cuts ?? []; } catch { cuts = []; }
          if (cuts.length) { injected += 1; await api(b.srv.baseUrl, 'POST', '/api/conversations', { author: 'bo', body: '@pip ARRIVED-JUST-NOW' }); }
        }
        res.writeHead(r.statusCode, r.headers); res.end(body);
      });
    });
    req.pipe(up); up.on('error', () => { res.statusCode = 502; res.end(); });
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e20-1438-'));
  try {
    const base = b.srv.baseUrl;
    await newSeat(base, 'pip', { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl }, { entriesSince: '2026-01-01T00:00:00.000Z' });
    const env = { ...process.env, SCRUM_BOARD_URL: `http://127.0.0.1:${proxy.address().port}`, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
    let out = '';
    for (let i = 1; i <= 8 && !injected; i++) {
      await api(base, 'POST', '/api/conversations', { author: 'ada', body: `@pip QUESTION-${i}` });
      readsThisRun = 0; out = '';
      const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      p.stdout.on('data', (x) => { out += x; }); p.stderr.on('data', (x) => { out += x; }); await new Promise((r) => p.on('close', r));
    }
    assert.equal(injected, 1, 'CONTROL: the mention arrived while the writer read the cut');
    assert.doesNotMatch(out, /no entry this wake \(message-waiting/, 'CONTROL: the early check found nobody waiting');
    assert.equal(v.writerCalls().length, 0, out.slice(-1500));
    assert.match(out, /not-now \(message-waiting mentions=1 chat=0 oldest=\d{4}-\d\d-\d\dT[\d:.]+Z\)/);
    assert.equal((await api(base, 'GET', '/api/seats/pip/cuts')).body.cuts[0].state, 'pending');
  } finally { await new Promise((r) => proxy.close(r)); await v.stop(); await b.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('E21 SEAM, THE LAST LOOK READS THE CHAT: a chat message that arrives stops the call, and so does a chat read that fails', { skip: SKIP, timeout: 400000 }, async () => {
  for (const mode of ['chat-arrives', 'chat-unreadable']) {
    const b = await board(); const v = await vendor();
    const target = new URL(b.srv.baseUrl);
    let readsThisRun = 0; let armed = false; let fired = 0;
    const proxy = http.createServer((req, res) => {
      const isCuts = req.method === 'GET' && /^\/api\/seats\/pip\/cuts(\?|$)/.test(req.url);
      if (armed && mode === 'chat-unreadable' && req.method === 'GET' && /^\/api\/seats\/pip\/chat\?unanswered=1/.test(req.url)) {
        fired += 1; res.statusCode = 503; res.setHeader('content-type', 'application/json'); return res.end('{"error":"busy"}');
      }
      const up = http.request({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: { ...req.headers, host: target.host } }, (r) => {
        const chunks = []; r.on('data', (x) => chunks.push(x)); r.on('end', async () => {
          const body = Buffer.concat(chunks);
          if (isCuts && ++readsThisRun === 2 && !armed) {
            let cuts = []; try { cuts = JSON.parse(body).cuts ?? []; } catch { cuts = []; }
            if (cuts.length) {
              armed = true;
              if (mode === 'chat-arrives') { const w = await api(b.srv.baseUrl, 'POST', '/api/seats/pip/chat', { by: 'bo', body: 'ARRIVED-IN-CHAT' }); if (w.status === 201) fired += 1; }
            }
          }
          res.writeHead(r.statusCode, r.headers); res.end(body);
        });
      });
      req.pipe(up); up.on('error', () => { res.statusCode = 502; res.end(); });
    });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e21-1438-'));
    try {
      const base = b.srv.baseUrl;
      await newSeat(base, 'pip', { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl }, { entriesSince: '2026-01-01T00:00:00.000Z', chatBox: true });
      const env = { ...process.env, SCRUM_BOARD_URL: `http://127.0.0.1:${proxy.address().port}`, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
      let out = '';
      for (let i = 1; i <= 8 && !armed; i++) {
        await api(base, 'POST', '/api/conversations', { author: 'ada', body: `@pip QUESTION-${i}` });
        readsThisRun = 0; out = '';
        const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        p.stdout.on('data', (x) => { out += x; }); p.stderr.on('data', (x) => { out += x; }); await new Promise((r) => p.on('close', r));
      }
      assert.ok(armed, 'CONTROL: a cut existed when the writer read the cuts');
      assert.equal(fired, 1, `CONTROL: ${mode} happened in that run`);
      assert.equal(v.writerCalls().length, 0, `${mode}: no paid call\n${out.slice(-1200)}`);
      assert.match(out, mode === 'chat-arrives' ? /not-now \(message-waiting mentions=0 chat=1 oldest=\d{4}-\d\d-\d\dT[\d:.]+Z\)/ : /not-now \(last-look-unreadable\)/);
      assert.equal((await api(base, 'GET', '/api/seats/pip/cuts')).body.cuts[0].state, 'pending');
    } finally { await new Promise((r) => proxy.close(r)); await v.stop(); await b.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('E22 THE LAST LOOK COUNTS WHAT WAS ALREADY WAITING: an open delivery or an unanswered chat line from before the run', async () => {
  const older = '2020-01-01T00:00:00.000Z';
  const reader = (routes) => async (p) => {
    for (const [re, v] of routes) if (re.test(p)) { if (v instanceof Error) throw v; return v; }
    throw new Error(`GET ${p} → 599`);
  };
  const none = { messages: [] };
  const mentions = async () => ({ complete: true, count: 0 });
  // a channel seat: a room message offered long before the run still waits
  assert.equal(await lastLook({ seat: 'pip', channelMode: true, mentions, get: reader([[/deliveries/, { deliveries: [{ id: 'd1', offeredAt: older }] }], [/chat/, none]]) }), `message-waiting deliveries=1 chat=0 oldest=${older}`);
  // any seat: a chat line from before the run still waits
  assert.equal(await lastLook({ seat: 'pip', channelMode: false, mentions, get: reader([[/chat/, { messages: [{ id: 'c1', at: older }] }]]) }), `message-waiting mentions=0 chat=1 oldest=${older}`);
  assert.equal(await lastLook({ seat: 'pip', channelMode: true, mentions, get: reader([[/deliveries/, { deliveries: [] }], [/chat/, { messages: [{ id: 'c1', at: older }, { id: 'c2', at: '2021-01-01T00:00:00.000Z' }] }]]) }), `message-waiting deliveries=0 chat=2 oldest=${older}`, 'the oldest of them');
  // mentions: new ones stop it, an unfinished scan stops it
  assert.equal(await lastLook({ seat: 'pip', channelMode: false, mentions: async () => ({ complete: true, count: 1, times: [older] }), get: reader([[/chat/, none]]) }), `message-waiting mentions=1 chat=0 oldest=${older}`);
  assert.equal(await lastLook({ seat: 'pip', channelMode: false, mentions: async () => ({ complete: false, count: 0 }), get: reader([[/chat/, none]]) }), 'mention-scan-incomplete');
  // a read that fails throws (the writer counts it as waiting); a seat with no chat box has nothing there
  await assert.rejects(lastLook({ seat: 'pip', channelMode: true, mentions, get: reader([[/deliveries/, new Error('GET /api/deliveries → 503')]]) }));
  await assert.rejects(lastLook({ seat: 'pip', channelMode: false, mentions, get: reader([[/chat/, new Error('GET /api/seats/pip/chat → 503')]]) }));
  assert.equal(await lastLook({ seat: 'pip', channelMode: false, mentions, get: reader([[/chat/, new Error('GET /api/seats/pip/chat → 404')]]) }), true);
  // CONTROL: nothing waiting anywhere
  assert.equal(await lastLook({ seat: 'pip', channelMode: true, mentions, get: reader([[/deliveries/, { deliveries: [] }], [/chat/, none]]) }), true);
});

test('E23 THE TRY IS WRITTEN DOWN BEFORE PAYING: it comes first, and if it cannot be written nothing is paid', async () => {
  const rows = [row(1), row(2)];
  const order = [];
  const rec = recorder();
  const ok = await writeEntry({ seat: 'pip', cut: cutOf(rows), rows, posts: postsFor(2), ...rec, beforeCall: async () => { order.push('noted'); },
    callModel: async () => { order.push('paid'); return { text: '- x (turn 1)' }; } });
  assert.equal(ok.done, 'written'); assert.deepEqual(order, ['noted', 'paid']);
  let paid = 0; const rec2 = recorder();
  const r = await writeEntry({ seat: 'pip', cut: cutOf(rows), rows, posts: postsFor(2), ...rec2, beforeCall: async () => { throw new Error('EROFS'); },
    callModel: async () => { paid += 1; return { text: '- x (turn 1)' }; } });
  assert.equal(r.done, 'not-now'); assert.equal(r.why, 'try-unrecorded'); assert.equal(paid, 0);
});

test('E30 OUT OF ROOM: the cut stays pending and its next call, due at once, asks for less; when that runs out too, it is skipped', async () => {
  const rows = [row(1), row(2)]; const cut = cutOf(rows); const t0 = Date.parse('2026-12-28T10:00:00.000Z');
  const out = Object.assign(new Error('model response failed assertion "stopReason"'), { stopReason: 'length' });
  const one = recorder();
  const r = await writeEntry({ seat: 'pip', cut, rows, posts: postsFor(2), ...one, callModel: async () => { throw out; } });
  assert.deepEqual([r.done, r.why], ['not-now', 'ran-out']); assert.deepEqual([one.writes, one.skips], [[], []]);
  const two = recorder();
  const s = await writeEntry({ seat: 'pip', cut, rows, posts: postsFor(2), ...two, less: true, callModel: async () => { throw out; } });
  assert.deepEqual([s.done, s.why], ['skipped', 'no-answer']); assert.deepEqual(two.skips, [{ cut: cut.iri, because: 'no-answer' }]);
  // any other failure of the second call is still a call that got no answer
  const f = await writeEntry({ seat: 'pip', cut, rows, posts: postsFor(2), ...recorder(), less: true, callModel: async () => { throw new Error('503'); } });
  assert.match(f.why, /^call-failed/);
  // out of TIME is told apart, by the error a real time limit throws; the call that asked for less and runs out of it ends the cut
  const silent = http.createServer(() => {}); await new Promise((r) => silent.listen(0, '127.0.0.1', r));
  const slow = await callModel({ model: 'fake', protocol: 'openai-completions', baseUrl: `http://127.0.0.1:${silent.address().port}` }, [{ role: 'user', content: 'x' }], { ...ENTRY_CALL, timeoutMs: 200 }).then(() => null, (e) => e);
  silent.closeAllConnections(); await new Promise((r) => silent.close(r));
  assert.ok(slow, 'CONTROL: the call did not come back');
  const at1 = await writeEntry({ seat: 'pip', cut, rows, posts: postsFor(2), ...recorder(), callModel: async () => { throw slow; } });
  assert.deepEqual([at1.done, at1.why], ['not-now', 'ran-out-of-time']);
  const three = recorder();
  const at2 = await writeEntry({ seat: 'pip', cut, rows, posts: postsFor(2), ...three, less: true, callModel: async () => { throw slow; } });
  assert.deepEqual([at2.done, at2.why], ['skipped', 'no-answer'], 'the second run-out ends it, whichever limit it was');
  assert.deepEqual(three.skips, [{ cut: cut.iri, because: 'no-answer' }]);
  // what the runner keeps after each: the room's run-out goes on at once, the time's waits its hour, and both then ask for less
  const kept = (why, less) => { const { at: _a, ...x } = tryAfter({ cut: cut.iri, why, less }) ?? {}; return x; };
  assert.deepEqual(kept('ran-out'), { cut: cut.iri, ranOut: true }); assert.deepEqual(kept('ran-out-of-time'), { cut: cut.iri, less: true });
  assert.deepEqual(kept('call-failed'), { cut: cut.iri }); assert.deepEqual(kept('call-failed', true), { cut: cut.iri, less: true });
  assert.deepEqual([tryAfter({ cut: cut.iri, why: 'written' }), tryAfter({ cut: cut.iri, why: 'message-waiting' })], [null, null]);
  const tried = (x) => ({ cut: cut.iri, at: '2026-12-28T10:00:00.000Z', ...x });
  const due = (x) => retryDue({ lastTry: tried(x), cut, now: t0 + 60_000 });
  assert.equal(due({ ranOut: true }), true, 'no hour to wait: the next call is a different one');
  assert.equal(due({ less: true }), false, 'a call that asked for less and never got an answer waits its hour');
  assert.equal(lessNext({ lastTry: tried({ ranOut: true }), cut }), true);
  assert.equal(lessNext({ lastTry: tried({ less: true }), cut }), true, 'and still asks for less after that hour');
  assert.equal(lessNext({ lastTry: tried({}), cut }), false); assert.equal(lessNext({ lastTry: null, cut }), false);
  assert.equal(lessNext({ lastTry: { ...tried({ ranOut: true }), cut: 'another' }, cut }), false, 'only for the cut that ran out');
});

test('E31 SEAM, OUT OF ROOM: the real runner asks for less on its next wake only, and the entry is written; ordinary turns never ask', { skip: SKIP, timeout: 400000 }, async () => {
  const b = await board(); const v = await vendor({ writerRunsOut: 1 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e31-1438-'));
  try {
    const base = b.srv.baseUrl; const file = path.join(dir, 'pip.state.json');
    await newSeat(base, 'pip', { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl }, { entriesSince: '2026-01-01T00:00:00.000Z' });
    const run = async () => {
      let out = '';
      const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env: { ...process.env, SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: file }, stdio: ['ignore', 'pipe', 'pipe'] });
      p.stdout.on('data', (x) => { out += x; }); p.stderr.on('data', (x) => { out += x; }); await new Promise((r) => p.on('close', r));
      return out;
    };
    let out = '';
    for (let i = 1; i <= 8 && v.writerCalls().length === 0; i++) { await api(base, 'POST', '/api/conversations', { author: 'ada', body: `@pip QUESTION-${i}` }); out = await run(); }
    assert.match(out, /not-now \(ran-out\)\s/, out.slice(-1200));
    const cut = JSON.parse(fs.readFileSync(file, 'utf8')).entryTry;
    assert.equal(cut.ranOut, true);
    assert.equal((await api(base, 'GET', '/api/seats/pip/cuts')).body.cuts.find((c) => c.iri === cut.cut).state, 'pending');
    await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@pip ONE-MORE' });
    out = await run();
    assert.match(out, /written \(written\) effort=low/, out.slice(-1200));
    assert.equal((await api(base, 'GET', '/api/seats/pip/cuts')).body.cuts.find((c) => c.iri === cut.cut).state, 'written');
    assert.deepEqual(v.writerCalls().slice(0, 2).map((c) => c.reasoning_effort), [undefined, 'low']);
    assert.equal(v.writerCalls()[1].max_tokens, v.writerCalls()[0].max_tokens, 'the room itself is not raised');
    const turns = v.calls.filter((c) => !v.writerCalls().includes(c));
    assert.ok(turns.length >= 2 && turns.every((c) => !('reasoning_effort' in c)), 'the seat\'s own turns are as they were');
  } finally { await v.stop(); await b.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('E24 SEAM: when every save of the entry fails, the next wake waits its hour instead of paying again', { skip: SKIP, timeout: 400000 }, async () => {
  const b = await board(); const v = await vendor();
  const target = new URL(b.srv.baseUrl);
  let refused = 0;
  const proxy = http.createServer((req, res) => {
    if (req.method === 'POST' && /^\/api\/seats\/pip\/cuts\/(entry|skip)$/.test(req.url)) {
      refused += 1; req.resume(); res.statusCode = 503; res.setHeader('content-type', 'application/json'); return res.end('{"code":"GRAPH_UNAVAILABLE"}');
    }
    const up = http.request({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: { ...req.headers, host: target.host } }, (r) => {
      res.writeHead(r.statusCode, r.headers); r.pipe(res);
    });
    req.pipe(up); up.on('error', () => { res.statusCode = 502; res.end(); });
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e24-1438-'));
  try {
    const base = b.srv.baseUrl;
    await newSeat(base, 'pip', { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl }, { entriesSince: '2026-01-01T00:00:00.000Z' });
    const env = { ...process.env, SCRUM_BOARD_URL: `http://127.0.0.1:${proxy.address().port}`, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
    const run = async () => {
      let out = '';
      const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      p.stdout.on('data', (x) => { out += x; }); p.stderr.on('data', (x) => { out += x; }); await new Promise((r) => p.on('close', r));
      return out;
    };
    for (let i = 1; i <= 8 && v.writerCalls().length === 0; i++) {
      await api(base, 'POST', '/api/conversations', { author: 'ada', body: `@pip QUESTION-${i}` });
      await run();
    }
    assert.equal(v.writerCalls().length, 1, 'CONTROL: the writer was paid once');
    assert.ok(refused >= 1, 'CONTROL: its saves were refused');
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'pip.state.json'), 'utf8'));
    assert.ok(st.entryTry && typeof st.entryTry.cut === 'string', 'the try was written down');
    await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@pip ONE-MORE' });
    const out = await run();
    assert.match(out, /no entry this wake \(retry-wait\)/, out.slice(-1200));
    assert.equal(v.writerCalls().length, 1, 'not paid again');
    assert.equal((await api(base, 'GET', '/api/seats/pip/cuts')).body.cuts[0].state, 'pending');
  } finally { await new Promise((r) => proxy.close(r)); await v.stop(); await b.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('E25 THE TRY NEVER ERASES THE STATE FILE: one that cannot be read stops the call and is left as it was', async () => {
  const rows = [row(1), row(2)];
  for (const bad of ['{"scanCursor": "c-12", "pending": [{"id"', '[1, 2]', 'null']) {
    const writes = []; let paid = 0; const rec = recorder();
    const r = await writeEntry({ seat: 'pip', cut: cutOf(rows), rows, posts: postsFor(2), ...rec,
      beforeCall: () => noteTry({ read: () => bad, write: (v) => writes.push(v), cut: 'c' }),
      callModel: async () => { paid += 1; return { text: '- x (turn 1)' }; } });
    assert.equal(r.why, 'try-unrecorded', bad); assert.equal(paid, 0); assert.equal(writes.length, 0, 'nothing written over it');
  }
  const kept = []; noteTry({ read: () => '{"scanCursor":"c-12","pending":[{"id":"m1"}]}', write: (v) => kept.push(v), cut: 'c', at: 'T' });
  assert.deepEqual(kept, [{ scanCursor: 'c-12', pending: [{ id: 'm1' }], entryTry: { cut: 'c', at: 'T' } }], 'CONTROL: the rest is kept');
  const fresh = []; noteTry({ read: () => { const e = new Error('no file'); e.code = 'ENOENT'; throw e; }, write: (v) => fresh.push(v), cut: 'c', at: 'T' });
  assert.deepEqual(fresh, [{ entryTry: { cut: 'c', at: 'T' } }], 'no file yet: nothing to lose');
});

test('E26 SEAM: a state file cut short during the wake means no writer call, and the file is byte for byte what it was', { skip: SKIP, timeout: 300000 }, async () => {
  const b = await board(); const v = await vendor();
  const target = new URL(b.srv.baseUrl);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e26-1438-'));
  const stateFile = path.join(dir, 'pip.state.json');
  let readsThisRun = 0; let cutShort = null;
  const proxy = http.createServer((req, res) => {
    const isCuts = req.method === 'GET' && /^\/api\/seats\/pip\/cuts(\?|$)/.test(req.url);
    const up = http.request({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: { ...req.headers, host: target.host } }, (r) => {
      const chunks = []; r.on('data', (x) => chunks.push(x)); r.on('end', () => {
        const body = Buffer.concat(chunks);
        if (isCuts && ++readsThisRun === 2 && cutShort == null) {
          let cuts = []; try { cuts = JSON.parse(body).cuts ?? []; } catch { cuts = []; }
          if (cuts.length) { const whole = fs.readFileSync(stateFile); cutShort = whole.subarray(0, Math.floor(whole.length / 2)); fs.writeFileSync(stateFile, cutShort); }
        }
        res.writeHead(r.statusCode, r.headers); res.end(body);
      });
    });
    req.pipe(up); up.on('error', () => { res.statusCode = 502; res.end(); });
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  try {
    const base = b.srv.baseUrl;
    await newSeat(base, 'pip', { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl }, { entriesSince: '2026-01-01T00:00:00.000Z' });
    const env = { ...process.env, SCRUM_BOARD_URL: `http://127.0.0.1:${proxy.address().port}`, SCRUM_GUEST_STATE_FILE: stateFile };
    let out = '';
    for (let i = 1; i <= 8 && cutShort == null; i++) {
      await api(base, 'POST', '/api/conversations', { author: 'ada', body: `@pip QUESTION-${i}` });
      readsThisRun = 0; out = '';
      const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      p.stdout.on('data', (x) => { out += x; }); p.stderr.on('data', (x) => { out += x; }); await new Promise((r) => p.on('close', r));
    }
    assert.ok(cutShort && cutShort.length > 10, 'CONTROL: the file was cut short during the writer step');
    assert.equal(v.writerCalls().length, 0, out.slice(-1200));
    assert.match(out, /not-now \(try-unrecorded\)/);
    assert.match(out, /"posted":true/, 'only the entry stops: the wake still answered (the writer runs after the reply)');
    assert.ok(fs.readFileSync(stateFile).equals(cutShort), 'the file is byte for byte what it was');
  } finally { await new Promise((r) => proxy.close(r)); await v.stop(); await b.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('E27 GONE IS A 404 BY STATUS when the reader attaches one: the page reader\'s "no answer" and 503 are unreadable, not gone', async () => {
  const calls = [{ wake: { kind: 'mention', messageIds: ['p-404', 'p-none', 'p-503', 'p-ok'] } }];
  const err = (status, msg) => Object.assign(new Error(msg), { status });
  const get = async (p) => {
    if (p.includes('p-404')) throw err(404, 'GET /x → 404');
    if (p.includes('p-none')) throw err(null, 'GET /x → no answer');
    if (p.includes('p-503')) throw err(503, 'GET /x → 503');
    return { id: 'p-ok', author: 'ada', body: 'hi', createdAt: '2026-12-28T00:00:00.000Z' };
  };
  const r = await postsOfCalls({ get, calls });
  assert.deepEqual(r.unreadable.sort(), ['p-503', 'p-none'], 'a post that is gone is not unreadable');
  assert.ok(r.posts['p-ok']);
  // a status that says otherwise wins over the message: never "gone" because the text happens to read 404
  const r2 = await postsOfCalls({ get: async () => { throw err(503, 'GET /api/conversations/x → 404'); }, calls: [{ wake: { kind: 'mention', messageId: 'q' } }] });
  assert.deepEqual(r2.unreadable, ['q']);
});

test('E32 (#2838) THINKING IN FRONT OF A SUMMARY is not kept, and the call\'s record says how much was cut, also when nothing was left', { skip: SKIP, timeout: 400000 }, async () => {
  const END = ['<', 'think>'].join('/');   // put together, never written out
  const b = await board(); let summary = '';
  const srv = http.createServer((req, res) => { let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => {
    const writer = /You are writing one short entry/.test(String(JSON.parse(raw).messages?.[0]?.content ?? ''));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: writer ? summary : `REPLY ${'y'.repeat(2400)}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5 } }));
  }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e32-1438-'));
  try {
    const base = b.srv.baseUrl; const cutAs = `thinking-cut-from-answer:${'MUSING'.length + END.length}`;
    for (const [seat, after, ok] of [['pip', '- ada asked and was answered (turn 1)', true], ['quill', '', false]]) {
      summary = `MUSING${END}${after}`;
      await newSeat(base, seat, { model: 'fake', protocol: 'openai-completions', baseUrl: `http://127.0.0.1:${srv.address().port}` }, { entriesSince: '2026-01-01T00:00:00.000Z' });
      const env = { ...process.env, SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(dir, `${seat}.state.json`) };
      let all = ''; let cuts = [];
      for (let i = 1; i <= 8 && !cuts.length; i++) {
        await api(base, 'POST', '/api/conversations', { author: 'ada', body: `@${seat} QUESTION-${i}` });
        const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', seat], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        p.stdout.on('data', (x) => { all += x; }); p.stderr.on('data', (x) => { all += x; }); assert.equal(await new Promise((r) => p.on('close', r)), 0, all);
        cuts = (await api(base, 'GET', `/api/seats/${seat}/cuts`)).body.cuts;
      }
      const rows = (await api(base, 'GET', `/api/model-calls?agent=${seat}`)).body.calls.filter((c) => c.wake?.kind === 'cut-entry');
      assert.ok(rows.length, `CONTROL, ${seat}: a summary was asked for\n${all}`); assert.equal(rows[0].ok, ok); assert.deepEqual(rows[0].anomalies, [cutAs]);
      if (ok) { assert.equal(cuts[0].state, 'written', all); assert.match(cuts[0].text, /^- ada asked and was answered/); }
      assert.doesNotMatch(JSON.stringify([cuts, rows]) + all, /MUSING/);
    }
  } finally { await new Promise((r) => srv.close(r)); await b.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
