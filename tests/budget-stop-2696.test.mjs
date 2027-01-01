/**
 * #2696 — WHEN A GUEST STOPS ON ITS DAILY BUDGET, IT SAYS SO ONCE. A guest that reached its limit stopped (#987), but a
 * guest that gets every room post left a line only in its own log, and a private chat just showed "waiting". A guest woken
 * by mentions had the opposite fault: its "HALTED" post went up on every run.
 *
 *   B1  THE RULE (pure): the limit reached says one line, the first time; a second run says nothing; starting again says one
 *       line and leaves a notice for the next turn. Spending that can't be read says nothing on the first run and one line on
 *       the second; a failed read that clears before it was said says nothing at all.
 *   B2  TWO REASONS, TWO WORDINGS: "today's limit of $5 is used up" and "I couldn't get today's spending from the board".
 *   B3  THE CHAT PAGE says why, where it would only say "waiting".
 *   B4  THE NOTICE: the next page says it was stopped, from when to when and why, and counts what arrived, saying what it counts.
 *   B5  THE REAL RUNNER, each path: a guest woken by mentions, a guest that gets every room post, and a private chat. Each
 *       stops, makes a second run that adds no second line and claims nothing, starts again with one line, and its next
 *       page carries the notice.
 *
 * Synthetic seats only (ada is human, bo another person, pip a guest).
 * Must-fail control: on main c9295f0a this file does not load (core/budget-stop.mjs does not exist there). Mutations, each
 * RED on its own test, are listed in the commit.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { budgetStopStep, stopLine, stoppedStatus, stopNoticeText } from '../core/budget-stop.mjs';
import { seatStatus } from '../core/seat-chat-view.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const LIMIT = { allowed: false, reason: 'budget-breached', spent: 5.2, budget: 5, calls: 40 };
const UNREAD = { allowed: false, reason: 'budget-unreadable: GET /api/model-calls → 503', spent: null, budget: 5 };
const OK = { allowed: true, reason: 'within-budget', spent: 0, budget: 5, calls: 0 };
const t = (m) => new Date(Date.parse('2026-12-26T20:00:00Z') + m * 60_000).toISOString();

test('B1 THE RULE: one line when it stops, none on the next run, one when it starts again; a single failed read says nothing', () => {
  let s = budgetStopStep({ prior: null, check: LIMIT, nowIso: t(0) });
  assert.ok(s.line && s.next?.said, 'the limit reached: one line, the first time');
  const again = budgetStopStep({ prior: s.next, check: LIMIT, nowIso: t(1) });
  assert.equal(again.line, null, 'a second run says nothing');
  assert.equal(again.next.since, t(0), 'and keeps when it stopped');
  const back = budgetStopStep({ prior: again.next, check: OK, nowIso: t(60) });
  assert.equal(back.next, null, 'running again');
  assert.match(back.line, /running again \(stopped for 1 hour: today's limit was used up\)/, 'how long, in words, not raw times');
  assert.ok(!/\d{4}-\d\d-\d\dT/.test(back.line), 'no raw timestamps');
  assert.deepEqual({ from: back.notice.from, to: back.notice.to, reason: back.notice.reason }, { from: t(0), to: t(60), reason: 'limit' });
  // spending that can't be read: the first run says nothing, the second says it
  const u1 = budgetStopStep({ prior: null, check: UNREAD, nowIso: t(0) });
  assert.equal(u1.line, null, 'one failed read: nothing yet');
  assert.ok(u1.next && !u1.next.said, 'but the seat is stopped, and the miss is counted');
  const cleared = budgetStopStep({ prior: u1.next, check: OK, nowIso: t(1) });
  assert.deepEqual([cleared.line, cleared.notice, cleared.next], [null, null, null], 'cleared on the next run: nothing at all');
  const u2 = budgetStopStep({ prior: u1.next, check: UNREAD, nowIso: t(1) });
  assert.ok(u2.line && u2.next.said, 'a second failed read in a row: one line');
  assert.equal(budgetStopStep({ prior: u2.next, check: UNREAD, nowIso: t(2) }).line, null, 'and not again');
});

test('B2 TWO REASONS, TWO WORDINGS', () => {
  assert.match(stopLine('limit', 5, '2026-12-26T21:04:00.000Z'), /today's limit of \$5 is used up\. I'll start again at midnight UTC, in 2 hours 56 minutes, or sooner if the limit is raised\./);
  assert.match(stopLine('unreadable', 5), /I couldn't get today's spending from the board.*I check again every minute/);
  for (const r of ['limit', 'unreadable']) {
    const l = stopLine(r, 5);
    assert.match(l, /stay waiting/, 'it says what happens to waiting messages');
    assert.ok(!l.includes('@'), 'it wakes nobody');
  }
});

test('B3 THE CHAT PAGE says why it is stopped, where it would only say "waiting"', () => {
  const lim = stoppedStatus({ budgetPerDay: 5, spent: 5.2, calls: 40, now: '2026-12-26T23:30:00.000Z' });
  assert.match(lim.text, /today's limit of \$5 is used up\. It starts again at midnight UTC, in 30 minutes/);
  assert.match(stoppedStatus({ budgetPerDay: 5, unreadable: true }).text, /can't be read.*checks again every minute/);
  assert.equal(stoppedStatus({ budgetPerDay: 5, spent: 1, calls: 3 }), null, 'within the limit: not stopped');
  assert.equal(stoppedStatus({ budgetPerDay: null, spent: 9, calls: 3 }), null, 'no limit: not stopped');
  const waiting = [{ createdAt: '2026-12-26T21:00:00Z', author: 'ada' }];
  assert.match(seatStatus({ mentions: waiting, newestAt: '2026-12-26T20:00:00Z' }).text, /waiting/, 'today: "waiting"');
  assert.equal(seatStatus({ mentions: waiting, newestAt: '2026-12-26T20:00:00Z', stopped: lim }).text, lim.text, 'stopped: why');
  assert.equal(seatStatus({ deliveries: [{ state: 'turn-started' }], stopped: lim }).state, 'working', 'a turn already running still shows');
});

test('B4 THE NOTICE: from when to when, why, and a count that says what it counts', () => {
  const n = stopNoticeText({ from: t(0), to: t(60), reason: 'limit', budget: 5, waited: 41 });
  assert.ok(n.includes(t(0)) && n.includes(t(60)), n);
  assert.match(n, /spending limit of \$5 was used up/);
  assert.match(n, /41 messages waited for you while you were stopped, board notices included/);
  assert.match(n, /not of what asks you anything/);
  assert.match(stopNoticeText({ from: t(0), to: t(1), reason: 'unreadable' }), /could not be read/);
  assert.ok(!/waited for you/.test(stopNoticeText({ from: t(0), to: t(1), reason: 'limit' })), 'no records read: no number');
  assert.equal(stopNoticeText(null), '');
});

// ── B5: the real runner ─────────────────────────────────────────────────────────────────────────────────────────────────
async function api(base, method, p, body) {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch { /* none */ }
  return { status: r.status, body: j, text };
}
function vendor() {
  const calls = []; let n = 0;
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      calls.push(JSON.parse(raw)); n += 1;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `PIP-REPLY-${n}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ calls, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}
function runOnce(env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}
const pageText = (call) => call.messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');

for (const pathKind of ['mention', 'channel', 'chat']) {
  // a private chat is stored in the graph, so that path runs with an executor (skipped, and said, where there is no python)
  const skip = pathKind === 'chat' && !HAVE_PY ? 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)' : false;
  test(`B5 THE REAL RUNNER (${pathKind}): stops with one line, a second run adds none and claims nothing, starts again with one line and a notice`, { timeout: 120000, skip }, async () => {
    let exec = null; let store = null; const dsid = `b2696-${process.pid}-${Date.now()}`;
    if (pathKind === 'chat') { store = tmpStore('b2696-store-'); exec = await startExecutor({ store, datasetId: dsid, create: true }); }
    const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), ...(exec ? { env: { SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' } } : {}) });
    const v = await vendor();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-stop-2696-'));
    try {
      const base = srv.baseUrl;
      const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl };
      assert.equal((await api(base, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model, residency: 'guest', by: 'ada', ...(pathKind === 'channel' ? { deliveryMode: 'channel' } : {}) })).status, 201);
      if (pathKind === 'chat') assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', chatBox: true })).status, 200);
      const env = { SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
      const send = async (text) => {
        if (pathKind === 'chat') { const r = await api(base, 'POST', '/api/seats/pip/chat', { by: 'ada', body: text }); assert.equal(r.status, 201, r.text); return r.body.id; }
        const m = (await api(base, 'POST', '/api/conversations', { author: 'ada', body: pathKind === 'mention' ? `@pip ${text}` : text })).body;
        if (pathKind === 'channel') await api(base, 'POST', '/api/deliveries', { to: 'pip', conversation: m.id, source: 'fanout', by: 'board' });
        return m.id;
      };
      const roomLines = async () => ((await api(base, 'GET', '/api/conversations?limit=200')).body ?? []).filter((p) => p.author === 'pip' && !/^PIP-REPLY-/.test(p.body));   // every line pip posts that is not an answer
      const openDeliveries = async () => ((await api(base, 'GET', '/api/deliveries?to=pip&open=1')).body?.deliveries ?? []);

      // one call on the ledger, then a limit of $0: the next run is over it (#987's own acceptance)
      await send('FIRST-ASK');
      let r = await runOnce(env); assert.equal(r.code, 0, r.err + r.out);
      assert.equal(v.calls.length, 1, `the first ask is answered: ${r.out}${r.err}`);
      assert.equal((await api(base, 'PATCH', '/api/agents/pip', { budgetPerDay: 0, by: 'ada' })).status, 200);

      await send('ASKED-WHILE-STOPPED');
      r = await runOnce(env); assert.equal(r.code, 0, r.err + r.out);
      assert.equal(v.calls.length, 1, 'stopped: no call');
      let lines = await roomLines();
      assert.equal(lines.length, 1, `one room line: ${JSON.stringify(lines.map((l) => l.body))}`);
      assert.match(lines[0].body, /today's limit of \$0 is used up/);
      r = await runOnce(env); assert.equal(r.code, 0, r.err + r.out);
      assert.equal((await roomLines()).length, 1, 'a second run adds no second line');
      assert.equal(v.calls.length, 1, 'and makes no call');
      if (pathKind === 'channel') {
        const open = await openDeliveries();
        assert.equal(open.length, 1, 'the delivery stays open');
        assert.deepEqual((open[0].events ?? []).map((e) => e.state), ['offered'], 'and unclaimed');
      }
      if (pathKind === 'chat') {
        const waiting = (await api(base, 'GET', '/api/seats/pip/chat?unanswered=1')).body?.messages ?? [];
        assert.equal(waiting.length, 1, 'the chat line still waits');
      }
      const st = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
      assert.equal(st.budgetStop?.reason, 'limit', 'what was said lives in the seat\'s state file');

      // the limit raised: one line that it is running again, and the next page carries the notice
      assert.equal((await api(base, 'PATCH', '/api/agents/pip', { budgetPerDay: 100, by: 'ada' })).status, 200);
      r = await runOnce(env); assert.equal(r.code, 0, r.err + r.out);
      lines = await roomLines();
      assert.equal(lines.length, 2, `one more line: ${JSON.stringify(lines.map((l) => l.body))}`);
      assert.match(lines.at(-1).body, /running again/);
      assert.equal(v.calls.length, 2, `the waiting ask is answered: ${r.out}${r.err}`);
      const page = pageText(v.calls[1]);
      assert.match(page, /you were stopped from .* to .*, because today's spending limit of \$0 was used up/, page.slice(-3000));
      assert.ok(page.includes('ASKED-WHILE-STOPPED'), 'and the ask that waited is on it');
      if (pathKind === 'channel') assert.match(page, /1 message waited for you while you were stopped, board notices included/);
      const after = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
      assert.ok(!after.budgetStop && !after.budgetNotice, 'stopped and notice both cleared');
      // a later turn is not told again
      await send('LATER-ASK');
      r = await runOnce(env); assert.equal(r.code, 0, r.err + r.out);
      assert.equal(v.calls.length, 3);
      assert.ok(!/you were stopped from/.test(pageText(v.calls[2])), 'the notice is handed once');
      assert.equal((await roomLines()).length, 2, 'and no more lines');
    } finally { await v.stop(); await srv.stop(); if (exec) await killExecutor(exec); if (store) fs.rmSync(store, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true }); }
  });
}

// #2696 review (12-27): the check ran before the runner knew whether anything was waiting, so a quiet seat read the day's
// calls every minute (10.9 MB for one guest by the end of a day). It reads them only when something waits, or when the
// seat is stopped and may start again.
test('B6 AN IDLE RUN READS NO SPENDING: nothing waiting, no read of the day\'s calls; a stopped seat still checks', { timeout: 60000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const seen = [];
  const px = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const r = await fetch(new URL(req.url, srv.baseUrl), { method: req.method, headers: { 'content-type': req.headers['content-type'] || 'application/json' }, body: chunks.length ? Buffer.concat(chunks) : undefined });
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json' }); res.end(Buffer.from(await r.arrayBuffer()));
    });
  });
  await new Promise((r) => px.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-stop-2696-idle-'));
  try {
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model: { model: 'fake', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:9' }, residency: 'guest', by: 'ada' })).status, 201);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { budgetPerDay: 5, by: 'ada' })).status, 200);
    const env = { SCRUM_BOARD_URL: `http://127.0.0.1:${px.address().port}`, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
    const spendReads = () => seen.filter((l) => /^GET \/api\/model-calls\?agent=pip&since=/.test(l)).length;
    let r = await runOnce(env); assert.equal(r.code, 0, r.err + r.out);
    assert.equal(spendReads(), 0, `an idle run reads no spending: ${seen.filter((l) => /model-calls/.test(l)).join(' | ')}`);
    // a seat already stopped checks on an idle run, so it can start again
    fs.writeFileSync(env.SCRUM_GUEST_STATE_FILE, JSON.stringify({ budgetStop: { since: new Date().toISOString(), reason: 'limit', said: true, misses: 0, budget: 5 } }));
    r = await runOnce(env); assert.equal(r.code, 0, r.err + r.out);
    assert.equal(spendReads(), 1, 'a stopped seat checks once');
    const posts = (await api(srv.baseUrl, 'GET', '/api/conversations?limit=20')).body ?? [];
    assert.ok(posts.some((p) => p.author === 'pip' && /^▶ I'm running again/.test(p.body)), 'and, within its limit, says it is running again');
  } finally { await new Promise((r) => px.close(r)); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
