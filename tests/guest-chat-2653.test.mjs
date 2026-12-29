/**
 * #2653 — A GUEST SEAT'S WAKE CARRIES ON ONE CONVERSATION.
 *
 *   C1  OWN TURNS: an earlier wake comes back as the post that woke it (user) and what the seat posted (assistant), exactly.
 *   C2  LAST AND ONCE: the message that woke it is the final turn, and its text appears in no other turn.
 *   C3  ONLY GROWS AT THE END: the next wake's page starts with this wake's earlier turns, byte for byte, until a cut.
 *   C4  THE CUT IS AN EVENT: over budget, whole old wakes drop down to half the budget in one jump, the cut is recorded
 *       (last dropped wake's id and time) and said once; with that cut recorded, the next wake does not move it.
 *   C5  A LOOKUP AND ITS RESULT LINE ARE ONE UNIT: tool calls and their tool turns travel together, and no result text is invented.
 *   C6  A CUT "WHAT IS NEW" SAYS HOW MANY IT LEFT OUT.
 *   C7  OFF IS TODAY: with the setting off (and with a conversation offered to a seat that has it off), the page is identical.
 *   C8  THE SETTING: chatBudgetTokens / chatFreshFrom are set by PATCH, read back, refused when malformed, in the graph.
 *   C9  SEAM: the real runner, run twice, hands the second wake the first wake's reply as the seat's own turn, and records
 *       (the row keeps what it posted, which is what the next wake reads).
 *   C10 FRESH START: nothing at or before chatFreshFrom is shown, and the page says it started fresh.
 *   C11 UNREADABLE IS SAID: a record that cannot be read gives a turn saying so, never a conversation with no past.
 *
 * Synthetic seats only (ada is human, pip is a resident agent).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { chatWindow, chatSettings, changesCutLine, wakeUnit, settledLine } from '../core/guest-chat.mjs';
import { buildMessages, guestOnce } from '../core/guest-loop.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const AGENT = { seatKey: 'pip', name: 'pip', residency: 'resident', toolGrants: ['card_get'], deskCard: 9, chatBudgetTokens: 4000 };
const post = (id, body, at, author = 'ada') => ({ id, author, body, createdAt: at });
const row = (n, { reply = `reply ${n}`, hops = [], ok = true } = {}) => ({
  id: `https://scrumboard.local/model-call/call-${n}`, agent: 'pip', ok, at: `2026-12-25T10:${String(n).padStart(2, '0')}:00.000Z`,
  wake: { kind: 'mention', messageId: `p${n}` }, producedPost: ok ? `r${n}` : null, postedText: ok ? reply : null, toolHops: hops,
});
const postsFor = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i + 1}`, post(`p${i + 1}`, `@pip question ${i + 1}`, `2026-12-25T10:${String(i + 1).padStart(2, '0')}:00.000Z`)]));
// #2675 — the first turn opens by saying whose conversation this is, and what was left off
const OPEN = '(This is your conversation so far. The turns below are in order, oldest first: what reached you, then your own lookups and your own earlier reply. Nothing has been left off.)\n\n';
const WAKE = { kind: 'mention', id: 'pNEW', author: 'ada', body: '@pip THE-NEW-QUESTION', createdAt: '2026-12-25T11:00:00.000Z' };

test('C1 OWN TURNS: an earlier wake is its question as user and the seat\'s own reply as assistant, exactly', () => {
  const w = chatWindow({ rows: [row(2), row(1)], posts: postsFor(2), budgetTokens: 10_000 });
  assert.deepEqual(w.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant'], 'oldest first, alternating');
  assert.equal(w.messages[1].content, 'reply 1', 'the reply exactly as it was posted');
  // #2670 — the seat's own post's id rides in the board's line, after the question, never in the reply
  assert.equal(w.messages[0].content, OPEN + '[2026-12-25T10:01:00.000Z] ada (post p1): @pip question 1\n\n(The board: your reply to this was posted as post r1.)', 'the question with its time, author and id');
  // #2661 — a wake that failed and was settled is no longer dropped (the seat lost sight of the message). It is shown, but
  // never as an unanswered question: the board's line closes it, so it is not handed back to be answered again.
  const failed = chatWindow({ rows: [row(1), row(2, { ok: false })], posts: postsFor(2), budgetTokens: 10_000 });
  assert.equal(failed.shown, 2);
  const last = failed.messages.at(-1);
  assert.equal(last.role, 'user'); assert.match(last.content, /question 2/);
  assert.ok(last.content.endsWith(settledLine('failed')), 'a wake that posted nothing is not handed back as an unanswered question: the board closes it');
});

test('C2 LAST AND ONCE: the waking message is the final turn and appears nowhere else', () => {
  const chat = chatWindow({ rows: [row(1)], posts: postsFor(1), budgetTokens: 10_000 });
  const changes = [{ kind: 'conversation', op: 'post', id: 'pNEW', title: '@pip THE-NEW-QUESTION', by: 'ada', at: WAKE.createdAt }];
  const m = buildMessages({ agent: AGENT, wake: WAKE, changes, chat });
  assert.equal(m.at(-1).role, 'user');
  assert.match(m.at(-1).content, /THE-NEW-QUESTION/);
  const full = m.map((x) => x.content).join('\n');
  assert.equal(full.split('A message on the commons mentioned you').length - 1, 1, 'the message is introduced once, not repeated');
  assert.ok(!/repeated from above/.test(full), 'no "repeated from above" copy in a conversation');
  assert.equal(m[0].role, 'system');
  assert.equal(m.filter((x) => x.role === 'system').length, 1);
  assert.equal(full.split('THE-NEW-QUESTION').length - 1, 1, 'not even its first words in the change list');
  const own = buildMessages({ agent: AGENT, wake: WAKE, changes: [{ kind: 'conversation', op: 'post', id: 'r1', title: 'MY-OWN-POST', by: 'pip', at: 't' }, { kind: 'card', op: 'update', id: 'c', shortId: 3, title: 'KEPT', at: 't' }], chat });
  assert.ok(!/MY-OWN-POST/.test(own.map((x) => x.content).join('\n')), 'the seat\'s own posts are its turns, not news');
  assert.match(own.map((x) => x.content).join('\n'), /KEPT/);
});

test('C3 ONLY GROWS AT THE END: the next page starts with this page, byte for byte', () => {
  const posts = postsFor(3);
  const changes = [{ kind: 'card', op: 'update', id: 'c', shortId: 3, title: 'SOMETHING-NEW', at: '2026-12-25T10:30:00.000Z' }];
  const a = buildMessages({ agent: AGENT, wake: WAKE, changes, chat: chatWindow({ rows: [row(1), row(2)], posts, budgetTokens: 10_000 }) });
  const b = buildMessages({ agent: AGENT, wake: { ...WAKE, id: 'pNEW2', body: '@pip another' }, changes, chat: chatWindow({ rows: [row(3), row(1), row(2)], posts, budgetTokens: 10_000 }) });
  const prefix = a.slice(0, -2);   // system + earlier turns (the last two are "what is new" and the message, which are this wake's own)
  const histA = a.filter((x) => x.role !== 'system').slice(0, 4);
  assert.equal(JSON.stringify(b[0]), JSON.stringify(a[0]), 'the system message is unchanged');
  assert.equal(JSON.stringify(b.slice(1, 5)), JSON.stringify(histA), 'the earlier turns are unchanged, in place');
  assert.equal(b[5].content, '[2026-12-25T10:03:00.000Z] ada (post p3): @pip question 3\n\n(The board: your reply to this was posted as post r3.)', 'the new turn is appended after them');
  assert.ok(prefix.length >= 5);
  const again = buildMessages({ agent: AGENT, wake: WAKE, changes, chat: chatWindow({ rows: [row(2), row(1)], posts, budgetTokens: 10_000 }) });
  assert.equal(JSON.stringify(again), JSON.stringify(a), 'the same record renders to the same bytes');
});

test('C4 THE CUT IS AN EVENT: a jump to half the budget, whole wakes, recorded, said once, then held', () => {
  const long = 'x'.repeat(400);   // ~100 tokens a reply
  const rows = Array.from({ length: 10 }, (_, i) => row(i + 1, { reply: long }));
  const posts = postsFor(10);
  const per = wakeUnit(rows[0], posts).tokens;
  const budget = per * 6;   // ten wakes do not fit; half the budget holds three
  const w = chatWindow({ rows, posts, budgetTokens: budget });
  assert.ok(w.tokens <= Math.floor(budget / 2), `after the jump it fits half the budget (${w.tokens} ≤ ${Math.floor(budget / 2)})`);
  assert.equal(w.shown, 3); assert.equal(w.dropped, 7);
  assert.equal(w.cutMoved, true);
  assert.deepEqual(w.cut, { id: rows[6].id, at: rows[6].at }, 'the cut names the last dropped wake');
  assert.equal(w.messages.length % 2, 0, 'whole wakes only: every question kept with its answer');
  assert.match(w.messages[0].content, /^\(This is your conversation so far[^)]*\. The oldest turns were left off/, 'said once, at the top of the first turn shown');
  assert.match(w.messages[0].content, new RegExp(rows[6].at.replace(/[.]/g, '\\.')), 'it names when');
  assert.match(w.messages[0].content, /\(call call-7\)/, 'and which call: the last dropped wake\'s id');
  assert.equal(w.messages.map((m) => m.content).join('').split('The oldest turns were left off').length - 1, 1);
  // the next wake, with that cut recorded and one more wake on the record: the cut does not move, the page only grows
  const more = [...rows, row(11, { reply: long })];
  const n = chatWindow({ rows: more, posts: postsFor(11), cut: w.cut, budgetTokens: budget });
  assert.equal(n.cutMoved, false, 'no jump while it fits');
  assert.equal(JSON.stringify(n.messages.slice(0, w.messages.length)), JSON.stringify(w.messages), 'the page after the cut starts the same');
  assert.equal(n.shown, 4);
});

test('C4b ONE LONG WAKE does not empty the conversation, and a wake bigger than the whole budget is not shown', () => {
  const rows = [row(1, { reply: 'x'.repeat(400) }), row(2, { reply: 'y'.repeat(4000) })];
  const per = wakeUnit(rows[1], postsFor(2)).tokens;
  const w = chatWindow({ rows, posts: postsFor(2), budgetTokens: per + 90 });   // the opening line has its own 80 or so (#2758)
  assert.equal(w.shown, 1, 'the newest wake stays: it fits the budget, though not half of it');
  assert.equal(w.messages.at(-1).content, 'y'.repeat(4000));
  const tiny = chatWindow({ rows, posts: postsFor(2), budgetTokens: 110 });
  assert.equal(tiny.shown, 0);
  assert.deepEqual(tiny.messages.map((m) => m.role), ['user'], 'only the marker');
  assert.match(tiny.messages[0].content, /The oldest turns were left off/);
  assert.deepEqual(tiny.cut, { id: rows[1].id, at: rows[1].at });
});

test('C1b A CHANNEL WAKE is all the posts it answered, oldest first, in one turn', () => {
  const r = { ...row(1), wake: { kind: 'channel', messageId: 'channel:p2', messageIds: ['p1', 'p2'] } };
  const w = chatWindow({ rows: [r], posts: postsFor(2), budgetTokens: 10_000 });
  assert.equal(w.messages[0].content, OPEN + '[2026-12-25T10:01:00.000Z] ada (post p1): @pip question 1\n[2026-12-25T10:02:00.000Z] ada (post p2): @pip question 2\n\n(The board: your reply to this was posted as post r1.)');
});

test('C5 A LOOKUP AND ITS RESULT LINE ARE ONE UNIT, and no result text is invented', () => {
  const hops = [{ id: 'h1', name: 'card_get', arguments: { id: 2652 }, ok: true, rowCount: 1 }, { id: null, name: 'board_search', arguments: { query: 'x' }, ok: false, rowCount: 0 }, { id: 'h3', name: 'graph_query', arguments: { q: 'no matches' }, ok: true, rowCount: 0 }];
  const w = chatWindow({ rows: [row(1, { hops })], posts: postsFor(1), budgetTokens: 10_000 });
  assert.deepEqual(w.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'tool', 'tool', 'assistant']);
  const call = w.messages[1];
  assert.deepEqual(call.tool_calls.map((c) => c.name), ['card_get', 'board_search', 'graph_query']);
  assert.deepEqual(call.tool_calls[0].arguments, { id: 2652 });
  assert.deepEqual(w.messages.slice(2, 5).map((m) => m.tool_call_id), call.tool_calls.map((c) => c.id), 'each result answers its own call');
  const suffix = "The text isn't kept here, so look it up again if you need it. Something you used next, such as an id, may have come from it.";
  assert.equal(w.messages[2].content, `(From an earlier turn. It worked, and you saw the full result then. ${suffix})`);
  assert.equal(w.messages[3].content, '(From an earlier turn. This lookup failed.)');
  assert.equal(w.messages[4].content, `(From an earlier turn. It worked and found nothing. ${suffix})`);
});

test('C6 A CUT "WHAT IS NEW" SAYS HOW MANY IT LEFT OUT', () => {
  const rows = [{ kind: 'conversation', op: 'post', id: 'a', title: 'one', at: 't1' }, { kind: 'card', op: 'update', id: 'c', shortId: 5, title: 'card', at: 't2' }];
  Object.defineProperties(rows, { totals: { value: { posts: 38, cards: 19 } }, truncated: { value: { posts: true, cards: true } } });
  assert.match(changesCutLine(rows), /37 of 38 posts and 18 of 19 card changes/);
  const m = buildMessages({ agent: AGENT, wake: WAKE, changes: rows, chat: { messages: [] } });
  assert.match(m.map((x) => x.content).join('\n'), /Left out of this list to keep it short: 37 of 38 posts/);
  assert.equal(changesCutLine([]), '', 'an uncut list says nothing');
});

test('C7 OFF IS TODAY: no setting, no conversation, the page is byte-identical to the fresh page', () => {
  const off = { ...AGENT }; delete off.chatBudgetTokens;
  assert.deepEqual(chatSettings(off), { on: false, budgetTokens: null, freshFrom: null });
  assert.equal(chatSettings({ chatBudgetTokens: 0 }).on, false); assert.equal(chatSettings({ chatBudgetTokens: '8000' }).on, false);
  const changes = [{ kind: "card", op: "update", id: "c1", shortId: 7, title: "a card", by: "ada", at: WAKE.createdAt }];
  const today = buildMessages({ agent: off, wake: WAKE, changes });
  assert.equal(today.length, 2, 'the fresh page is one system and one user message');
  assert.match(today[1].content, /repeated from above/, 'and it still ends with the repeated message (#2641)');
  assert.equal(JSON.stringify(buildMessages({ agent: AGENT, wake: WAKE, changes })), JSON.stringify(today), 'the setting alone changes nothing without a record');
});

test('C11 UNREADABLE IS SAID, and C7 a seat with the setting off is never handed a conversation', async () => {
  const sent = [];
  const callModel = async (_a, messages) => { sent.push(messages); return { text: 'ok', stopReason: 'stop', usage: null }; };
  const base = { wake: WAKE, callModel, post: async () => ({ id: 'r' }), ledgerFile: path.join(os.tmpdir(), `c11-${process.pid}.jsonl`), memories: async () => [] };
  const model = { model: 'm', protocol: 'openai-completions' };
  const r = await guestOnce({ ...base, agent: { ...AGENT, toolGrants: [], model }, chat: async () => { throw new Error('board down'); } });
  const last = sent.at(-1);
  assert.match(last.map((m) => m.content).join('\n'), /earlier turns could not be read this wake\. Do not conclude there were none/);
  assert.equal(r.ledger.chat.state, 'unreadable');
  let asked = false;
  await guestOnce({ ...base, agent: { ...AGENT, chatBudgetTokens: undefined, toolGrants: [], model }, chat: async () => { asked = true; return { rows: [row(1)], posts: postsFor(1) }; } });
  assert.equal(asked, false, 'the record is not even read when the setting is off');
  assert.equal(sent.at(-1).length, 2, 'the fresh page');
  fs.rmSync(base.ledgerFile, { force: true });
});

test('C10 FRESH START: nothing at or before chatFreshFrom is shown, and the page says it started fresh', () => {
  const w = chatWindow({ rows: [row(1), row(2), row(3)], posts: postsFor(3), freshFrom: '2026-12-25T10:02:00.000Z', budgetTokens: 10_000 });
  assert.equal(w.shown, 1);
  assert.match(w.messages[0].content, /started fresh at 2026-12-25T10:02:00\.000Z/);
  assert.equal(w.cut, null, 'a fresh start is not a cut');
  // review: the runner reads only rows AFTER the fresh start, so the line must not depend on seeing older ones
  const filtered = chatWindow({ rows: [row(3)], posts: postsFor(3), freshFrom: '2026-12-25T10:02:00.000Z', budgetTokens: 10_000 });
  assert.match(filtered.messages[0].content, /started fresh at 2026-12-25T10:02:00\.000Z/, 'said with only the rows the runner fetches');
});

async function api(base, method, p, body) {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  let j = null; try { j = await r.json(); } catch { /* none */ }
  return { status: r.status, body: j };
}

test('C8 THE SETTING: set by PATCH, read back, refused when malformed, in the graph', { timeout: 30000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  try {
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:9' };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model, residency: 'resident', by: 'ada' })).status, 201);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { chatBudgetTokens: 0, by: 'ada' })).status, 400);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { chatBudgetTokens: '8000', by: 'ada' })).status, 400);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { chatFreshFrom: 'yesterday-ish', by: 'ada' })).status, 400);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { chatBudgetTokens: 8000, chatFreshFrom: '2026-12-25T12:00:00Z', by: 'ada' })).status, 200);
    const pip = (await api(srv.baseUrl, 'GET', '/api/agents')).body.find((a) => a.seatKey === 'pip');
    assert.equal(pip.chatBudgetTokens, 8000);
    assert.equal(pip.chatFreshFrom, '2026-12-25T12:00:00.000Z');
    const g = await api(srv.baseUrl, 'POST', '/api/graph', { by: 'ada', query: 'SELECT ?b WHERE { ?a scrum:seatKey "pip" ; scrum:chatBudgetTokens ?b }' });
    assert.equal(g.status, 200, JSON.stringify(g.body));
    assert.equal(String(g.body.rows?.[0]?.b ?? '').replace(/\D/g, ''), '8000', JSON.stringify(g.body));
    // the record a channel wake leaves names every post it answered (the conversation reads them back)
    const mc = await api(srv.baseUrl, 'POST', '/api/model-calls', { by: 'pip', agent: 'pip', model: 'fake', ok: true, at: '2026-12-25T12:00:00.000Z', wake: { kind: 'channel', messageId: 'channel:b', messageIds: ['a', 'b'] } });
    assert.ok(mc.status === 200 || mc.status === 201, JSON.stringify(mc.body));
    const back = (await api(srv.baseUrl, 'GET', '/api/model-calls?agent=pip')).body.calls[0];
    assert.deepEqual(back.wake, { kind: 'channel', messageId: 'channel:b', messageIds: ['a', 'b'] });
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { chatBudgetTokens: null, by: 'ada' })).status, 200);
    assert.equal((await api(srv.baseUrl, 'GET', '/api/agents')).body.find((a) => a.seatKey === 'pip').chatBudgetTokens, null, 'null turns it off');
  } finally { await srv.stop(); }
});

function vendor() {
  const calls = [];
  let n = 0;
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
function runOnce(env, seat) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', seat], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

test('C9 SEAM: the real runner, twice: the second wake carries the first reply as the seat\'s own turn', { timeout: 60000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const v = await vendor();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-2653-'));
  try {
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model, residency: 'resident', contextPolicy: 'artifact-only', by: 'ada' })).status, 201);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { chatBudgetTokens: 6000, by: 'ada' })).status, 200);
    const env = { SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
    const first = await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '@pip FIRST-QUESTION' });
    let r = await runOnce(env, 'pip'); assert.equal(r.code, 0, r.err + r.out);
    await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '@pip SECOND-QUESTION' });
    r = await runOnce(env, 'pip'); assert.equal(r.code, 0, r.err + r.out);
    assert.equal(v.calls.length, 2, 'two wakes, two calls');
    const m = v.calls[1].messages;
    const own = m.findIndex((x) => x.role === 'assistant' && x.content === 'PIP-REPLY-1');
    assert.ok(own > 0, `the first reply is the seat's own assistant turn: ${JSON.stringify(m.map((x) => [x.role, String(x.content).slice(0, 60)]))}`);
    assert.match(m[own - 1].content, new RegExp(`\\(post ${first.body.id}\\): @pip FIRST-QUESTION`), 'after the question that asked for it');
    assert.equal(m.at(-1).role, 'user'); assert.match(m.at(-1).content, /SECOND-QUESTION/, 'the new message is last');
    assert.equal(m.filter((x) => /SECOND-QUESTION/.test(String(x.content))).length, 1, 'and appears once');
    assert.equal(v.calls[0].messages.length, 2, "the first wake: system and the message (nothing new, no earlier turns yet)");
    const rows = (await api(srv.baseUrl, 'GET', '/api/model-calls?agent=pip')).body.calls;
    assert.ok(rows.every((x) => x.postedText), 'each row kept what it posted');
    const st = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
    assert.ok(typeof st.chatReadAt === 'string' && st.chatReadAt < rows[0].at, `the state keeps when the last wake READ the board, before its call finished: ${st.chatReadAt} vs ${rows[0].at}`);
  } finally { await v.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------------------------------------------------
// Audit of 01871f53 (the PO's, on the card): four defects, each pinned here before its fix.

test('A1 A BUSY WAKE DOES NOT MOVE THE CUT: the news has its own allowance, trimmed oldest first, with the count', async () => {
  const sent = [];
  const callModel = async (_a, messages) => { sent.push(messages); return { text: 'ok', stopReason: 'stop', usage: null }; };
  const rows6 = Array.from({ length: 6 }, (_, i) => row(i + 1, { reply: 'r'.repeat(200) }));
  const busy = Array.from({ length: 40 }, (_, i) => ({ kind: 'card', op: 'update', id: `c${i}`, shortId: 100 + i, title: 'T'.repeat(118), by: 'ada', at: `2026-12-25T10:${String(i).padStart(2, '0')}:30.000Z` }));
  Object.defineProperties(busy, { totals: { value: { posts: 0, cards: 40 } }, truncated: { value: { posts: false, cards: false } } });
  const agent = { ...AGENT, toolGrants: [], chatBudgetTokens: 3000, model: { model: 'm', protocol: 'openai-completions' } };
  const base = { agent, wake: WAKE, callModel, post: async () => ({ id: 'r' }), ledgerFile: path.join(os.tmpdir(), `a1-${process.pid}.jsonl`), memories: async () => [] };
  const rec = { rows: rows6, posts: postsFor(6), cut: null };
  const quiet = await guestOnce({ ...base, chat: async () => rec });
  const loud = await guestOnce({ ...base, changes: () => busy, chat: async () => rec });
  assert.equal(quiet.ledger.chat.shown, 6, 'a quiet wake shows the conversation');
  assert.equal(loud.ledger.chat.shown, quiet.ledger.chat.shown, 'a busy hour does not take its room');
  assert.equal(loud.ledger.chat.cut, null, 'and records no cut');
  assert.equal(loud.ledger.chat.historyBudget, quiet.ledger.chat.historyBudget, 'the room for the conversation does not depend on the news');
  assert.ok(quiet.ledger.chat.historyBudget > 0);
  const news = sent.at(-1).at(-2).content;
  const newsTokens = Math.ceil((news.length + sent.at(-1).at(-1).content.length) / 4);
  assert.ok(newsTokens <= 750, `the news and the message keep to their quarter of the budget (${newsTokens} ≤ 750)`);
  assert.ok(!news.includes('#120:'), 'trimmed past what the 20-row list would show anyway');
  assert.match(news, /Left out of this list to keep it short: \d+ of 40 card changes/, 'the trimmed news says how much it left out');
  assert.ok(!news.includes('#100:'), 'the oldest rows are the ones trimmed');
  assert.ok(news.includes('#139:'), 'the newest stay');
  fs.rmSync(base.ledgerFile, { force: true });
});

test('A1b THE MARKER IS SAID EVEN WHEN NO TURNS ARE SHOWN, and no room for history moves no cut', () => {
  const cut = { id: 'x', at: '2026-12-25T10:05:00.000Z' };
  const none = chatWindow({ rows: [row(1)], posts: postsFor(1), cut, budgetTokens: 1000 });
  assert.equal(none.shown, 0);
  assert.match(none.messages.map((m) => m.content).join(''), /The oldest turns were left off/);
  const noRoom = chatWindow({ rows: [row(1), row(2)], posts: postsFor(2), budgetTokens: 0 });
  assert.equal(noRoom.cutMoved, false, 'with no room at all the cut stays where it was');
  assert.equal(noRoom.cut, null);
  assert.match(noRoom.messages.map((m) => m.content).join(''), /not shown here/, 'and the seat is told its turns are not shown');
});

test('A2 THE LEFT-OUT COUNT counts what the page shows, not what it was handed', () => {
  const rows = [
    ...Array.from({ length: 20 }, (_, i) => ({ kind: 'conversation', op: 'post', id: `p${i}`, title: 'x', at: `t${i}` })),
    ...Array.from({ length: 20 }, (_, i) => ({ kind: 'card', op: 'update', id: `c${i}`, shortId: i + 1, title: 'y', at: `u${i}` })),
  ];
  Object.defineProperties(rows, { totals: { value: { posts: 50, cards: 30 } }, truncated: { value: { posts: true, cards: true } } });
  const m = buildMessages({ agent: AGENT, wake: WAKE, changes: rows, chat: { messages: [] } });
  const text = m.map((x) => x.content).join('\n');
  // the page shows the newest 20 of the 40 it was handed: 20 card rows and no posts, so 60 of 80 are left out
  assert.match(text, /50 of 50 posts and 10 of 30 card changes/, text.slice(-400));
});

test('A3/A4 WHAT IS NEW starts where the last wake READ the board, for a mention and a channel wake alike', async () => {
  const { newsSince } = await import('../core/guest-chat.mjs');
  const now = Date.parse('2026-12-25T12:00:00.000Z');
  const state = { at: '2026-12-25T11:50:00.000Z', chatReadAt: '2026-12-25T11:48:57.000Z' };
  assert.equal(newsSince({ on: true, state, wakeCreatedAt: '2026-12-25T11:59:00.000Z', now }), '2026-12-25T11:48:57.000Z', 'when the last wake read, not when it finished');
  assert.equal(newsSince({ on: true, state: { at: state.at }, wakeCreatedAt: '2026-12-25T11:59:00.000Z', now }), '2026-12-25T10:59:00.000Z', 'no read recorded yet: the hour before the message, as today');
  assert.equal(newsSince({ on: false, state, wakeCreatedAt: '2026-12-25T11:59:00.000Z', now }), '2026-12-25T10:59:00.000Z', 'off: today\'s hour');
  assert.equal(newsSince({ on: true, state: { chatReadAt: '2026-12-20T00:00:00.000Z' }, wakeCreatedAt: null, now }), '2026-12-24T12:00:00.000Z', 'at most a day back');
  assert.equal(newsSince({ on: true, state, wakeCreatedAt: null, now }), '2026-12-25T11:48:57.000Z', 'a channel wake (no single message) uses the same rule');
});

// Audit of 131fccb2: two small gaps.
test('A5 THE LEFT-OUT LINE IS SAID EVEN WHEN A LONG MESSAGE LEAVES ROOM FOR NO ROWS', async () => {
  const sent = [];
  const callModel = async (_a, messages) => { sent.push(messages); return { text: 'ok', stopReason: 'stop', usage: null }; };
  const busy = Array.from({ length: 20 }, (_, i) => ({ kind: 'conversation', op: 'post', id: `q${i}`, title: 'P'.repeat(118), by: 'ada', at: `2026-12-25T10:${String(i).padStart(2, '0')}:30.000Z` }));
  busy.push({ kind: 'conversation', op: 'post', id: WAKE.id, title: 'the waking message', by: 'ada', at: WAKE.createdAt });   // the board counts it among the 50
  Object.defineProperties(busy, { totals: { value: { posts: 50, cards: 0 } }, truncated: { value: { posts: true, cards: false } } });
  const agent = { ...AGENT, toolGrants: [], chatBudgetTokens: 8000, model: { model: 'm', protocol: 'openai-completions' } };
  const longWake = { ...WAKE, body: `@pip ${'L'.repeat(9000)}` };
  await guestOnce({ agent, wake: longWake, callModel, changes: () => busy, post: async () => ({ id: 'r' }), ledgerFile: path.join(os.tmpdir(), `a5-${process.pid}.jsonl`), memories: async () => [], chat: async () => ({ rows: [], posts: {} }) });
  const text = sent.at(-1).map((m) => m.content).join('\n');
  assert.ok(!/PPPP/.test(text), 'no rows fit');
  assert.match(text, /Left out of this list to keep it short: 49 of 49 posts/, 'and the page still says how many were left out, not counting the message shown last');
  fs.rmSync(path.join(os.tmpdir(), `a5-${process.pid}.jsonl`), { force: true });
});

test('A6 A FAILED READ DOES NOT MOVE chatReadAt: what it missed is shown next wake', async () => {
  const { nextReadAt } = await import('../core/guest-chat.mjs');
  assert.equal(nextReadAt('2026-12-25T10:00:00.000Z', '2026-12-25T11:00:00.000Z', false), '2026-12-25T11:00:00.000Z');
  assert.equal(nextReadAt('2026-12-25T10:00:00.000Z', '2026-12-25T11:00:00.000Z', true), '2026-12-25T10:00:00.000Z', 'read failed: stays');
  assert.equal(nextReadAt(undefined, '2026-12-25T11:00:00.000Z', true), null, 'read failed, none before: none');
  assert.equal(nextReadAt('2026-12-25T10:00:00.000Z', null, false), '2026-12-25T10:00:00.000Z', 'no read this wake: stays');
});

test('#2655 recall wording names only the notes and desk the seat has', () => {
  const system = (agent) => buildMessages({ agent, wake: WAKE })[0].content;
  assert.match(system(AGENT), /here, and that includes your notes and your desk\./);
  assert.match(system({ ...AGENT, deskCard: null }), /here, and that includes your notes\./);
  assert.match(system({ ...AGENT, residency: 'guest' }), /What you know is what you can see here\. If/);
});

test('#2655 omitted-note lookup needs omitted notes and a grant, and searches old seat keys', () => {
  const agent = { ...AGENT, seatKey: 'ada', noteKeys: ['old-ada'], toolGrants: ['graph_query'] };
  const memories = { assembled: true, owner: 'ada', budgetBytes: 400, included: ['included'], omitted: [{ id: 'omitted', title: 'Old note' }],
    text: 'One note\n\n---\n1 memory not included (budget 400 bytes). Fetch by id:\n- omitted  Old note\n' };
  const page = (a, m) => buildMessages({ agent: a, wake: WAKE, memories: m }).map((msg) => msg.content).join('\n');
  const shown = page(agent, memories);
  assert.match(shown, /use graph_query/);
  assert.match(shown, /VALUES \?me \{ person:ada person:old-ada \} \?m a scrum:Memory ; scrum:owner \?me/);
  assert.match(shown, /it doesn't mean you never wrote it/);
  assert.doesNotMatch(shown, /Fetch by id/);
  assert.doesNotMatch(page(agent, { ...memories, omitted: [], text: 'One note' }), /To look up notes/);
  assert.doesNotMatch(page({ ...agent, toolGrants: [] }, memories), /To look up notes/);
});

test('#2655 the real runner describes older tagged notes without a budget', { timeout: 60000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const v = await vendor();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-2655-'));
  try {
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model,
      residency: 'resident', contextPolicy: 'artifact-only', toolGrants: ['graph_query'], aliases: ['old-pip'], by: 'ada' })).status, 201);
    // #2655 — the no-budget path is the one this test exercises: pip declares no memory budget, so the runner reads the
    // newest-ten slice and names the older notes. If a budget ever appears here, this test would silently stop covering it.
    const pipAgent = (await api(srv.baseUrl, 'GET', '/api/agents')).body.find((a) => a.seatKey === 'pip');
    assert.equal(pipAgent.memoryBudgetBytes ?? null, null, 'pip is created with no declared memory budget');
    for (let i = 1; i <= 13; i++) {
      assert.equal((await api(srv.baseUrl, 'POST', '/api/memories', { title: `Note ${i}`, body: `FIXTURE-NOTE-${i}-END`,
        owner: 'pip', by: 'ada', tags: i <= 12 ? ['agent-memory'] : [] })).status, 201);
    }
    const env = { SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
    await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '@pip Please wake.' });
    let r = await runOnce(env, 'pip'); assert.equal(r.code, 0, r.err + r.out);
    const page = () => v.calls.at(-1).messages.map((m) => m.content).join('\n');
    assert.match(page(), /These are your newest 10 notes\. You have 2 older ones that aren't shown\./);
    assert.equal((page().match(/FIXTURE-NOTE-\d+-END/g) || []).length, 10);
    assert.doesNotMatch(page(), /FIXTURE-NOTE-13-END/);
    assert.match(page(), /VALUES \?me \{ person:pip person:old-pip \}/);
    assert.match(page(), /If it comes back empty, try another word/);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { toolGrants: [], by: 'ada' })).status, 200);
    await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '@pip Please wake again.' });
    r = await runOnce(env, 'pip'); assert.equal(r.code, 0, r.err + r.out);
    assert.equal(v.calls.length, 2);
    assert.match(page(), /You have 2 older ones that aren't shown/);
    assert.doesNotMatch(page(), /To look up notes/);
  } finally { await v.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2655 the real runner says nothing about older notes at ten, and the singular at eleven', { timeout: 60000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const v = await vendor();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-2655-ten-'));
  try {
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model,
      residency: 'resident', contextPolicy: 'artifact-only', toolGrants: ['graph_query'], aliases: ['old-pip'], by: 'ada' })).status, 201);
    for (let i = 1; i <= 10; i++) {
      assert.equal((await api(srv.baseUrl, 'POST', '/api/memories', { title: `Note ${i}`, body: `TEN-NOTE-${i}-END`,
        owner: 'pip', by: 'ada', tags: ['agent-memory'] })).status, 201);
    }
    const env = { SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') };
    await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '@pip Please wake.' });
    let r = await runOnce(env, 'pip'); assert.equal(r.code, 0, r.err + r.out);
    const page = () => v.calls.at(-1).messages.map((m) => m.content).join('\n');
    assert.equal((page().match(/TEN-NOTE-\d+-END/g) || []).length, 10, 'all ten notes are shown');
    assert.doesNotMatch(page(), /older one/i, 'ten notes: no line about older notes');
    // the eleventh note: exactly one is left off, and it is said in the singular
    assert.equal((await api(srv.baseUrl, 'POST', '/api/memories', { title: 'Note 11', body: 'TEN-NOTE-11-END',
      owner: 'pip', by: 'ada', tags: ['agent-memory'] })).status, 201);
    await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '@pip Please wake again.' });
    r = await runOnce(env, 'pip'); assert.equal(r.code, 0, r.err + r.out);
    assert.equal(v.calls.length, 2, 'two wakes, two calls');
    assert.match(page(), /These are your newest 10 notes\. You have 1 older one that isn't shown\./);
    assert.doesNotMatch(page(), /older ones/i, 'the plural is not used for one');
  } finally { await v.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2655 the rulings call does not read a guest\'s old seat keys, and the notes lookup still names both', { timeout: 60000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const v = await vendor();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-2655-alias-'));
  try {
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl };
    // Made-up seat, old key and words: nothing here is about a real seat or ruling.
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'quill', prompt: 'You are quill.', model,
      residency: 'resident', contextPolicy: 'artifact-only', toolGrants: ['graph_query'], aliases: ['nimbus'], by: 'ada' })).status, 201);
    // The old key "nimbus" is only an ordinary word here. The rulings call would take it for this seat if it were given old keys.
    assert.equal((await api(srv.baseUrl, 'POST', '/api/decisions', { statement: 'Every archive has two readers, and nimbus may be one of them.',
      decidedBy: 'ada', constrains: ['caching'], reopensIf: 'the cache policy changes', force: true })).status, 201);
    // Eleven notes: exactly one older, so the no-budget path builds the lookup for it.
    for (let i = 1; i <= 11; i++) {
      assert.equal((await api(srv.baseUrl, 'POST', '/api/memories', { title: `Note ${i}`, body: `QUILL-NOTE-${i}-END`,
        owner: 'quill', by: 'ada', tags: ['agent-memory'] })).status, 201);
    }
    const env = { SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(dir, 'quill.state.json') };
    await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '@quill Please wake.' });
    const r = await runOnce(env, 'quill'); assert.equal(r.code, 0, r.err + r.out);
    const page = () => v.calls.at(-1).messages.map((m) => m.content).join('\n');
    assert.doesNotMatch(page(), /nimbus may be one of them/, 'a word that only spells the old key is not a ruling about this seat');
    assert.doesNotMatch(page(), /Rulings that bind this seat/, 'no ruling reaches this guest at all');
    assert.match(page(), /VALUES \?me \{ person:quill person:nimbus \} \?m a scrum:Memory ; scrum:owner \?me/, 'the notes lookup still searches the old key too');
    assert.match(page(), /You have 1 older one that isn't shown\./);
  } finally { await v.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
