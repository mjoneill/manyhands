/**
 * #1438 — THE RUNNER RECORDS EACH CUT ON THE BOARD WHEN IT HAPPENS.
 *
 *   W1  A JUMP NAMES THE CALLS IT DROPPED (chatWindow `droppedCalls`), oldest first; a page that didn't jump names none.
 *   W2  THE RUNNER RECORDS THE CUT ONCE (recordCut(seat, calls)) on the wake that made it, and not on a wake that didn't.
 *   W3  A RECORD THAT FAILS DOESN'T STOP THE WAKE: the wake goes on, the failure is said (onError), and the ledger keeps
 *       the calls it couldn't record (chat.cutUnrecorded), so the runner can try again on its next wake. A cut that has
 *       moved past those turns would otherwise never record them.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { chatWindow } from '../core/guest-chat.mjs';
import { guestOnce } from '../core/guest-loop.mjs';

const AGENT = { seatKey: 'pip', name: 'pip', residency: 'resident', toolGrants: [], deskCard: 9, chatBudgetTokens: 4000, model: { model: 'm', protocol: 'openai-completions' } };
const post = (id, body, at) => ({ id, author: 'ada', body, createdAt: at });
const at = (n) => `2026-12-25T10:${String(n).padStart(2, '0')}:00.000Z`;
const row = (n, reply = `reply ${n}`) => ({ id: `https://scrumboard.local/model-call/call-${n}`, agent: 'pip', ok: true, at: at(n),
  wake: { kind: 'mention', messageId: `p${n}` }, producedPost: `r${n}`, postedText: reply, toolHops: [] });
const postsFor = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i + 1}`, post(`p${i + 1}`, `@pip question ${i + 1}`, at(i + 1))]));
const WAKE = { kind: 'mention', id: 'pNEW', author: 'ada', body: '@pip THE-NEW-QUESTION', createdAt: '2026-12-25T11:00:00.000Z' };
const long = 'x'.repeat(1200);   // ten of these turns fill a 4,000-token page

test('W1 A JUMP NAMES THE CALLS IT DROPPED, oldest first; no jump names none', () => {
  const rows = Array.from({ length: 10 }, (_, i) => row(i + 1, long));
  const w = chatWindow({ rows, posts: postsFor(10), budgetTokens: 2000 });
  assert.equal(w.cutMoved, true);
  assert.equal(w.droppedCalls.length, w.dropped);
  assert.deepEqual(w.droppedCalls, rows.slice(0, w.dropped).map((r) => r.id));
  assert.equal(w.droppedCalls.at(-1), w.cut.id, 'the last one dropped is the cut');
  const quiet = chatWindow({ rows: rows.slice(0, 2), posts: postsFor(2), budgetTokens: 2000 });
  assert.equal(quiet.cutMoved, false); assert.deepEqual(quiet.droppedCalls, []);
});

const base = (extra = {}) => ({
  agent: AGENT, wake: WAKE, memories: async () => [], post: async () => ({ id: 'r' }),
  callModel: async () => ({ text: 'ok', stopReason: 'stop', usage: null }),
  ledgerFile: path.join(os.tmpdir(), `w1438-${process.pid}-${Math.random().toString(36).slice(2)}.jsonl`), ...extra,
});

test('W2 THE LEDGER CARRIES THE DROPPED CALLS of a jump, and guestOnce records nothing itself (the runner does, where it saves the place)', async () => {
  const rows = Array.from({ length: 12 }, (_, i) => row(i + 1, long));
  const b = base({ chat: async () => ({ rows, posts: postsFor(12) }) });
  try {
    const r = await guestOnce(b);
    const d = r.ledger.chat.droppedCalls;
    assert.ok(Array.isArray(d) && d.length >= 1, JSON.stringify(r.ledger.chat));
    assert.deepEqual(d, rows.slice(0, d.length).map((x) => x.id), 'oldest first');
    assert.equal(d.at(-1), r.ledger.chat.cut.id);
    const quiet = await guestOnce({ ...b, chat: async () => ({ rows: rows.slice(0, 1), posts: postsFor(1) }) });
    assert.equal(quiet.ledger.chat.droppedCalls, undefined, 'no jump, no dropped calls');
  } finally { fs.rmSync(b.ledgerFile, { force: true }); }
});

test('W3 THE RETRY HAS A TIME BUDGET: past it, the rest stay untried for the next wake', async () => {
  const { retryPendingCuts } = await import('../core/cut-record.mjs');
  let t = 0; const tried = [];
  const left = await retryPendingCuts({ seat: 'pip', pending: [['a'], ['b'], ['c']], budgetMs: 30_000, now: () => t,
    recordCut: async (_s, calls) => { tried.push(calls[0]); t += 20_000; return { recorded: true }; } });
  assert.deepEqual(tried, ['a', 'b'], 'two tries fit in 30 s of 20 s each');
  assert.deepEqual([...left], [['c']], 'the third waits, untried');
});

test('W4 THE NEXT WAKE TRIES AGAIN: a transient failure stays pending, a recorded or permanently refused one goes, and the list is bounded', async () => {
  const { retryPendingCuts, MAX_PENDING_CUTS } = await import('../core/cut-record.mjs');
  const seen = [];
  const recordCut = async (seat, calls) => {
    seen.push(calls[0]);
    if (calls[0] === 'down') throw Object.assign(new Error('503'), { permanent: false });
    if (calls[0] === 'refused') throw Object.assign(new Error('400 NOT_THIS_SEATS_CALL'), { permanent: true });
    return { recorded: true };
  };
  const errors = [];
  const left = await retryPendingCuts({ seat: 'pip', pending: [['ok'], ['down'], ['refused'], 'not a list', []], recordCut, onError: (m) => errors.push(m) });
  assert.deepEqual(seen, ['ok', 'down', 'refused'], 'each real one tried once, junk skipped');
  assert.deepEqual([...left], [['down']], 'only the transient failure stays');
  assert.ok(errors.some((m) => /refused/.test(m) && /dropped/.test(m)), JSON.stringify(errors));
  // with a new unrecorded cut added: oldest go first past the bound
  const many = Array.from({ length: MAX_PENDING_CUTS + 5 }, (_, i) => [`down-${i}`]);
  const said = [];
  const kept = await retryPendingCuts({ seat: 'pip', pending: many, add: ['new'], recordCut: async () => { throw Object.assign(new Error('503'), { permanent: false }); }, onError: (m) => said.push(m) });
  assert.equal(kept.length, MAX_PENDING_CUTS);
  // nothing goes away without saying so: the 6 oldest past the limit are said, with how many
  assert.ok(said.some((m) => /6 unrecorded cut\(s\).*dropped/.test(m)), JSON.stringify(said));
  assert.equal(kept.lost, 6, 'and counted, for the state file');
  assert.deepEqual(kept.at(-1), ['new'], 'the newest is kept');
});

// ── SEAM: the real runner against a real board ───────────────────────────────────────────────────────────────────────
import http from 'node:http';
import { spawn } from 'node:child_process';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';

const api = async (base, method, p, body) => {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
function vendor(reply) {
  let n = 0;
  const srv = http.createServer((req, res) => {
    req.on('data', () => {}); req.on('end', () => { n += 1; res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `REPLY-${n} ${reply}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } })); });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}
const runOnce = (env) => new Promise((resolve) => {
  const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { out += c; });
  p.on('close', (code) => resolve({ code, out }));
});

test('W5 SEAM: the real runner records its cut on the board, once, and the board reads it back as pending', { skip: SKIP, timeout: 180000 }, async () => {
  const dsid = `w1438-${process.pid}-${Date.now().toString(36)}`;
  const store = tmpStore('w1438-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl,
    SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' } });
  const v = await vendor('y'.repeat(2400));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cut-1438-'));
  try {
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model, residency: 'resident', contextPolicy: 'artifact-only', by: 'ada' })).status, 201);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { chatBudgetTokens: 4000, by: 'ada' })).status, 200);
    const env = { SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
    let cutAt = null;
    for (let i = 1; i <= 6 && cutAt === null; i++) {
      await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: `@pip QUESTION-${i}` });
      const r = await runOnce(env); assert.equal(r.code, 0, r.out);
      const cuts = (await api(srv.baseUrl, 'GET', '/api/seats/pip/cuts')).body;
      if (cuts?.cuts?.length) cutAt = i;
    }
    assert.ok(cutAt, 'six wakes of long replies made a cut');
    const after = (await api(srv.baseUrl, 'GET', '/api/seats/pip/cuts')).body;
    assert.equal(after.cuts.length, 1, JSON.stringify(after));
    assert.equal(after.cuts[0].state, 'pending');
    const st = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
    assert.deepEqual(st.cutPending ?? [], [], 'nothing left to try again');
    // the place and the debt are saved together: the saved place is the last turn the recorded cut holds
    assert.equal(st.chatCut?.at, after.cuts[0].to, `saved place ${JSON.stringify(st.chatCut)} vs cut to ${after.cuts[0].to}`);
    // CONTROL: the turns the board says the cut holds are the calls the runner dropped
    const calls = (await api(srv.baseUrl, 'GET', '/api/model-calls?agent=pip')).body.calls;
    assert.ok(after.cuts[0].turns >= 1 && after.cuts[0].turns < calls.length, `${after.cuts[0].turns} of ${calls.length}`);
  } finally { await v.stop(); await srv.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('W6 A BOARD THAT KEEPS NO CUTS says nothing, and its refusal is not kept', async () => {
  const { retryPendingCuts } = await import('../core/cut-record.mjs');
  const said = [];
  const left = await retryPendingCuts({ seat: 'pip', pending: [['a']], onError: (m) => said.push(m),
    recordCut: async () => { throw Object.assign(new Error('400 NO_CUTS_KEPT'), { permanent: true, noCutsKept: true }); } });
  assert.deepEqual([...left], []); assert.deepEqual(said, []);
});

// ── review of dcf5510a: the cut is owed where its place is saved ─────────────────────────────────────────────────────
function vendorCtl(reply) {
  let n = 0; const ctl = { fail: false };
  const srv = http.createServer((req, res) => {
    req.on('data', () => {}); req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      // the plan is used up: the wake is HELD, not settled (shouldMarkAnswered), so its place is not saved
      if (ctl.fail) { res.statusCode = 429; res.end(JSON.stringify({ error: { message: 'usage limit reached (weekly, resets in 1d 16h)' } })); return; }
      n += 1; res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `REPLY-${n} ${reply}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ ctl, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}
async function seam(body) {
  const dsid = `w1438-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const store = tmpStore('w1438-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl,
    SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' } });
  const v = await vendorCtl('y'.repeat(2400));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cut-1438-'));
  try {
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model, residency: 'resident', contextPolicy: 'artifact-only', by: 'ada' })).status, 201);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { chatBudgetTokens: 4000, by: 'ada' })).status, 200);
    const env = { SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
    const wake = async (i) => { await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: `@pip QUESTION-${i}` }); return runOnce(env); };
    const cuts = async () => (await api(srv.baseUrl, 'GET', '/api/seats/pip/cuts')).body.cuts;
    const state = () => JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
    return await body({ v, wake, cuts, state, env, base: srv.baseUrl });
  } finally { await v.stop(); await srv.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true }); }
}

test('W7 A WAKE THAT CUTS AND IS NOT SETTLED records nothing; the next settled wake records exactly one cut', { skip: SKIP, timeout: 240000 }, async () => {
  // how many wakes until the first cut, measured on its own board (the sizes are fixed, so it repeats)
  const k = await seam(async ({ wake, cuts }) => { for (let i = 1; i <= 8; i++) { await wake(i); if ((await cuts()).length) return i; } return null; });
  assert.ok(k && k >= 2, `a cut came at wake ${k}`);
  await seam(async ({ v, wake, cuts, state, env }) => {
    for (let i = 1; i < k; i++) await wake(i);
    v.ctl.fail = true;
    const r = await wake(k);
    assert.match(r.out, /still owed/, 'that wake was not settled');
    assert.deepEqual(await cuts(), [], 'and recorded nothing');
    assert.deepEqual(state().cutPending ?? [], [], 'nor owed anything');
    v.ctl.fail = false;
    // the plan comes back: lift the hold as its reset time passing would (the episode is the runner's own record of it)
    const st = state(); assert.ok(st.failureEpisode?.holdUntil, 'the held wake recorded its hold');
    fs.writeFileSync(env.SCRUM_GUEST_STATE_FILE, JSON.stringify({ ...st, failureEpisode: null }));
    const r2 = await runOnce(env);
    assert.doesNotMatch(r2.out, /still owed/, 'the owed mention is answered now');
    const after = await cuts();
    assert.equal(after.length, 1, `one cut, not two: ${JSON.stringify(after.map((c) => [c.turns, c.from, c.to]))}`);
    assert.deepEqual(state().cutPending, []);
  });
});

test('W8 A RUNNER STOPPED AFTER THE STATE WRITE, before the POST, records the cut on its next wake', { skip: SKIP, timeout: 240000 }, async () => {
  await seam(async ({ wake, cuts, state, env, base }) => {
    await wake(1); await wake(2);
    const calls = (await api(base, 'GET', '/api/model-calls?agent=pip')).body.calls.map((c) => c.id).sort();
    // the state a runner leaves when it dies between its write and its POST: the debt on disk, nothing on the board
    fs.writeFileSync(env.SCRUM_GUEST_STATE_FILE, JSON.stringify({ ...state(), cutPending: [[calls[0]]] }));
    assert.deepEqual(await cuts(), []);
    await wake(3);
    const after = await cuts();
    assert.equal(after.length, 1, JSON.stringify(after));
    assert.equal(after[0].turns, 1);
    assert.deepEqual(state().cutPending, [], 'and the debt is paid');
  });
});
