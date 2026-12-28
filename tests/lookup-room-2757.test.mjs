/**
 * #2757 — LOOKUP TEXT LEAVES BEFORE ANY TURN DOES (core/guest-chat.mjs chatWindow, scripts/guest-once.mjs).
 *
 *   R1  19 small turns, newest with a 12,791-character lookup, page 5,281 and share 3,000: all 19 turn stay, none is
 *       dropped, the page fits the budget, and the newest lookup still carries its text.
 *   R2  When the page is over, old turns lose all their lookup text and the newest keeps its own: no turn is dropped,
 *       and lookupCut names the turn before the newest.
 *   R3  The next wake, handed back lookupCut, builds the older turns byte for byte the same; lookupCut does not move.
 *   R4  A page that fits is byte for byte the same as before, and lookupCut is not moved when it is given.
 *   R5  Over budget with no lookup text at all, turns fall by the unchanged rule: oldest first down to half.
 *   R6  The real runner saves lookupCut in the same state write as chatCut and hands it back on the next wake.
 *
 * Made-up seats only: ada, bo, pip.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { chatWindow, wakeUnit } from '../core/guest-chat.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const at = (n) => `2026-12-25T10:${String(n).padStart(2, '0')}:00.000Z`;
const row = (n, { reply = `reply ${n}`, lookups = null, hops = null } = {}) => ({
  id: `https://scrumboard.local/model-call/call-${n}`, agent: 'pip', ok: true, at: at(n),
  wake: { kind: 'mention', messageId: `p${n}` }, producedPost: `r${n}`, postedText: reply,
  ...(lookups ? {
    toolHops: hops ?? lookups.map((_, i) => ({ id: `h${n}-${i}`, name: 'search_all', arguments: { q: `q${n}-${i}` }, ok: true, rowCount: 3 })),
    lookups,
  } : {}),
});
const postsFor = (n, body = (i) => `question ${i}`) => Object.fromEntries(Array.from({ length: n }, (_, i) => [
  `p${i + 1}`, { id: `p${i + 1}`, author: i % 2 ? 'bo' : 'ada', body: body(i + 1), createdAt: at(i + 1) },
]));
const toolTexts = (w) => w.messages.filter((m) => m.role === 'tool').map((m) => m.content);
const kept = (w) => toolTexts(w).filter((t) => /This is what the lookup returned then\./.test(t));

test('R1 19 small turns with a 12,791-character newest lookup all stay on a 5,281 page', () => {
  const body = (i) => `question ${i} ${'q'.repeat(190)}`;
  const reply = (i) => `reply ${i} ${'r'.repeat(190)}`;
  const rows = Array.from({ length: 19 }, (_, i) => row(i + 1, { reply: reply(i + 1) }));
  rows[18].toolHops = [{ id: 'big', name: 'search_all', arguments: { q: 'everything' }, ok: true, rowCount: 5 }];
  rows[18].lookups = [{ index: 0, text: 'x'.repeat(12791), removed: null }];
  const posts = postsFor(19, body);
  const w = chatWindow({ rows, posts, budgetTokens: 5281, lookupShareTokens: 3000 });
  assert.equal(w.shown, 19);
  assert.equal(w.dropped, 0);
  assert.ok(w.tokens <= 5281, `inside the page: ${w.tokens}`);
  assert.equal(kept(w).length, 1, 'the newest lookup still carries its text');
  assert.ok(kept(w)[0].length > 4000, 'a real part of the newest text is kept');
  assert.deepEqual(w.lookupCut, { id: rows[17].id, at: rows[17].at }, 'the old turns lost their lookup room, not their turns');
  // CONTROL: the old over-budget rule on the same fixture would drop turns.
  const bare = rows.map((r) => { const { lookups: _l, toolHops: _h, ...rest } = r; return wakeUnit(rest, posts).tokens; }).reduce((a, b) => a + b, 0);
  assert.ok(bare > 2000 && bare < 5281, `bare turns fit the page: ${bare}`);
});

test('R2 over budget: old turns lose all lookup text, the newest keeps its own, no turn drops', () => {
  const rows = [
    row(1, { lookups: [{ index: 0, text: `OLD-ONE ${'a'.repeat(3500)}`, removed: null }] }),
    row(2, { lookups: [{ index: 0, text: `OLD-TWO ${'b'.repeat(3500)}`, removed: null }] }),
    row(3, { lookups: [{ index: 0, text: `NEWEST-TEXT ${'c'.repeat(200)}`, removed: null }] }),
  ];
  const posts = postsFor(3);
  const w = chatWindow({ rows, posts, budgetTokens: 1000, lookupShareTokens: 3000 });
  assert.equal(w.shown, 3, 'no turn falls while removing old lookup text makes room');
  assert.equal(w.dropped, 0);
  assert.ok(w.tokens <= 1000, `inside the page: ${w.tokens}`);
  assert.deepEqual(w.lookupCut, { id: rows[1].id, at: rows[1].at }, 'the turn before the newest');
  const all = JSON.stringify(w.messages);
  assert.ok(!all.includes('OLD-ONE') && !all.includes('OLD-TWO'), 'old lookup text left the page');
  assert.ok(all.includes('NEWEST-TEXT'), 'the newest lookup text stayed');
  const tools = toolTexts(w);
  assert.equal(tools.length, 3);
  for (const t of tools.slice(0, 2)) assert.match(t, /The text isn't kept here/);
  assert.match(tools[2], /^\(From an earlier turn\. This is what the lookup returned then\.\)\nNEWEST-TEXT/);
});

test('R3 next wake handed lookupCut: older turns are byte-identical and lookupCut does not move', () => {
  const rows = [
    row(1, { lookups: [{ index: 0, text: `OLD-ONE ${'a'.repeat(3500)}`, removed: null }] }),
    row(2, { lookups: [{ index: 0, text: `OLD-TWO ${'b'.repeat(3500)}`, removed: null }] }),
    row(3, { lookups: [{ index: 0, text: `NEWEST-TEXT ${'c'.repeat(200)}`, removed: null }] }),
  ];
  const posts = postsFor(4);
  const first = chatWindow({ rows, posts, budgetTokens: 1000, lookupShareTokens: 3000 });
  assert.ok(first.lookupCut);
  const next = chatWindow({ rows: [...rows, row(4, { reply: 'reply 4' })], posts, lookupCut: first.lookupCut, budgetTokens: 1000, lookupShareTokens: 3000 });
  assert.equal(next.shown, 4);
  assert.equal(next.dropped, 0);
  assert.deepEqual(next.lookupCut, first.lookupCut, 'lookupCut did not move');
  // The first two turns are two turns of four messages each on both pages.
  assert.equal(JSON.stringify(next.messages.slice(0, 8)), JSON.stringify(first.messages.slice(0, 8)), 'older turns are the same bytes');
  assert.ok(JSON.stringify(next.messages).includes('NEWEST-TEXT'), 'the newer old turn still keeps its text');
  assert.ok(JSON.stringify(next.messages).includes('reply 4'), 'the new turn is appended');
});

test('R4 under budget: the page is byte-identical and lookupCut is unmoved', () => {
  const rows = [
    row(1, { lookups: [{ index: 0, text: 'tiny one', removed: null }] }),
    row(2, { lookups: [{ index: 0, text: 'tiny two', removed: null }] }),
  ];
  const posts = postsFor(2);
  const a = chatWindow({ rows, posts, budgetTokens: 5000, lookupShareTokens: 3000 });
  const b = chatWindow({ rows, posts, budgetTokens: 5000, lookupShareTokens: 3000 });
  assert.equal(JSON.stringify(a.messages), JSON.stringify(b.messages), 'the same record renders the same bytes');
  assert.equal(a.lookupCut, null);
  assert.match(JSON.stringify(a.messages), /tiny one/);
  assert.match(JSON.stringify(a.messages), /tiny two/);
  const cut = { id: rows[0].id, at: rows[0].at };
  const c = chatWindow({ rows, posts, lookupCut: cut, budgetTokens: 5000, lookupShareTokens: 3000 });
  assert.deepEqual(c.lookupCut, cut, 'an under-budget page does not move the lookup cut');
  assert.equal(c.shown, 2);
  assert.equal(kept(c).length, 1, 'the turn after the cut keeps its text');
  assert.ok(!JSON.stringify(c.messages).includes('tiny one'), 'the turn at the cut has no lookup text');
  assert.equal(JSON.stringify(c.messages), JSON.stringify(chatWindow({ rows, posts, lookupCut: cut, budgetTokens: 5000, lookupShareTokens: 3000 }).messages));
});

test('R5 over budget with no lookup text: turns fall by the unchanged rule', () => {
  const long = 'x'.repeat(400);
  const rows = Array.from({ length: 10 }, (_, i) => row(i + 1, { reply: long }));
  const posts = postsFor(10, (i) => `question ${String(i).padStart(2, '0')}`);
  const per = wakeUnit(rows[0], posts).tokens;
  const budget = per * 6;
  const w = chatWindow({ rows, posts, budgetTokens: budget });
  assert.equal(w.shown, 3);
  assert.equal(w.dropped, 7);
  assert.deepEqual(w.cut, { id: rows[6].id, at: rows[6].at }, 'the last dropped wake is named as before');
  assert.equal(w.cutMoved, true);
  assert.ok(w.tokens <= Math.floor(budget / 2));
  assert.match(w.messages[0].content, /The oldest turns were left off/);
  assert.ok(!JSON.stringify(w.messages).includes('lookup returned then'));
});

function vendor() {
  let n = 0;
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      n += 1;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `PIP-REPLY-${n}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}
function runOnce(env, seat) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', seat], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { out += c; });
    p.on('close', (code) => resolve({ code, out }));
  });
}
const api = async (base, method, route, body) => {
  const r = await fetch(base + route, { method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  let j = null; try { j = await r.json(); } catch { /* none */ }
  return { status: r.status, body: j };
};

test('R6 the runner saves lookupCut with chatCut and hands it back on the next wake', { timeout: 60000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const v = await vendor();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lookup-room-2757-'));
  try {
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model, residency: 'resident', contextPolicy: 'artifact-only', by: 'ada' })).status, 201);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { chatBudgetTokens: 6000, by: 'ada' })).status, 200);
    // Fourteen earlier turns, long enough that the first page is over budget and falls by the old rule.
    const posts = [];
    for (let i = 1; i <= 14; i++) {
      const q = await api(srv.baseUrl, 'POST', '/api/conversations', { author: i % 2 ? 'ada' : 'bo', body: `@pip OLD-QUESTION-${i}` });
      assert.equal(q.status, 201, JSON.stringify(q.body));
      posts.push(q.body);
      const row = await api(srv.baseUrl, 'POST', '/api/model-calls', {
        by: 'pip', agent: 'pip', model: 'fake', ok: true, at: `2026-01-01T00:${String(i).padStart(2, '0')}:00.000Z`,
        wake: { kind: 'mention', messageId: q.body.id }, producedPost: `old-reply-${i}`, postedText: `old reply ${i} ${'x'.repeat(2000)}`, toolHops: [],
      });
      assert.ok(row.status === 200 || row.status === 201, JSON.stringify(row.body));
    }
    await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '@pip FIRST-WAKE' });
    const env = { SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
    const r1 = await runOnce(env, 'pip');
    assert.equal(r1.code, 0, r1.out);
    const st1 = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
    assert.ok(st1.lookupCut && typeof st1.lookupCut.at === 'string' && typeof st1.lookupCut.id === 'string', `first wake saved lookupCut: ${JSON.stringify(st1.lookupCut)}`);
    assert.ok(st1.chatCut && typeof st1.chatCut.at === 'string', 'and chatCut in the same state');
    // Next wake: the page now fits, so a handed-back lookupCut stays exactly where it was.
    await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'bo', body: '@pip SECOND-WAKE' });
    const r2 = await runOnce(env, 'pip');
    assert.equal(r2.code, 0, r2.out);
    const st2 = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
    assert.deepEqual(st2.lookupCut, st1.lookupCut, 'the next wake handed lookupCut back and kept it');
  } finally { await v.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
