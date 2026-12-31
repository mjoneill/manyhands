/**
 * #2672 — IN A GUEST'S CONVERSATION, AN EVENT THE BOARD TOLD IT STAYS WITH THE TURN IT WAS TOLD IN.
 *
 * An event is every change that is not a card, not a post and not a memory, plus every post by `board`. It is written as
 * that rule, so a kind the board adds later is included. What is kept is ids and short board lines: for a `board` post its
 * id only (its line is read from the post when the page is built), for other events what, who, when and the id, and for a
 * refused request what was refused, for whom and why, never what was in it.
 *
 *   T1  THE RULE: which rows are told, a future kind included; cards, memories and other seats' posts are not.
 *   T2  WHAT IS KEPT: a made-up sentence in every field a refused request carries is nowhere in what is kept; a `board`
 *       post is kept by id only.
 *   T3  SHOWN WITH ITS TURN: a later wake shows the events inside the earlier turn; a card change is not shown again; a
 *       `board` post's line is read from the post, and a post that is gone leaves no line and no copy.
 *   T4  ONLY WHAT THE PAGE SHOWED: a wake handed 45 events keeps only those its page showed (at most 20 news rows); 40 is
 *       a guard the server refuses a longer list with, never a cap a page meets.
 *   T5  ONLY GROWS AT THE END: the next page starts with this page, byte for byte; with the conversation off the page is
 *       unchanged (a hash of today's page).
 *   T6  THE RUNNER RECORDS IT: a real guestOnce wake with the conversation on keeps `told` on its ledger row.
 *   T7  THE SERVER STORES IT BOUNDED (document store, and the graph): a good `told` reads back as sent; a malformed one is
 *       dropped whole, never stored half-formed; a field the shape does not name is not stored.
 *
 * Synthetic seats only (ada is human, pip is a resident agent).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { toldOf, isToldEvent, toldPostIds, chatWindow, TOLD_CAP } from '../core/guest-chat.mjs';
import { pageLessNewLine } from './helpers/page-less-line-2802.mjs';
import { buildMessages, guestOnce } from '../core/guest-loop.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const M = 'violet-heron-counts-the-tide-6213';
const at = (n) => `2026-12-26T03:${String(n).padStart(2, '0')}:00.000Z`;
const AGENT = { seatKey: 'pip', name: 'pip', residency: 'resident', toolGrants: ['card_get'], deskCard: 9, chatBudgetTokens: 8000 };
const WAKE = { kind: 'mention', id: 'pNEW', author: 'ada', body: '@pip THE-NEW-QUESTION', createdAt: at(50) };

const EVENTS = [
  { kind: 'seat-state', op: 'refused', id: 'pip', by: 'ada', at: at(1), reason: `${M} reason`, status: 409, route: 'POST /api/seats/pip/chat', request: { by: 'ada', body: `${M} body` }, response: { error: `${M} error`, code: 'CHAT_BOX_OFF' } },
  { kind: 'run', op: 'update', id: 'https://scrumboard.local/activity/run-1', by: 'ada', at: at(2), title: `${M} title` },
  { kind: 'conversation', op: 'post', id: 'bpost-1', by: 'board', at: at(3), title: 'MAINTENANCE: restart-stale restarting the web server' },
  { kind: 'widget', op: 'create', id: 'w-1', by: 'ada', at: at(4) },   // a kind the board does not have today
];
const NOT_TOLD = [
  { kind: 'card', op: 'update', id: 'c-1', shortId: 12, title: 'a card', by: 'ada', at: at(5) },
  { kind: 'memory', op: 'create', id: 'm-1', title: `${M} a note`, by: 'ada', at: at(6) },
  { kind: 'conversation', op: 'post', id: 'other-1', by: 'ada', at: at(7), title: 'a room post by a seat' },
];
const BOARD_POST = { id: 'bpost-1', author: 'board', body: 'MAINTENANCE: restart-stale restarting the web server — streams will drop and recover.', createdAt: at(3) };

test('T1 the rule: every change that is not a card, a post or a memory, plus posts by board, a future kind included', () => {
  assert.deepEqual(EVENTS.map(isToldEvent), [true, true, true, true]);
  assert.deepEqual(NOT_TOLD.map(isToldEvent), [false, false, false]);
  const { told } = toldOf([...EVENTS, ...NOT_TOLD]);
  assert.equal(told.length, 4);
});

test('T2 what is kept: a refused request is what, for whom and why; a board post is its id; the made-up sentence is nowhere', () => {
  const { told } = toldOf(EVENTS);
  assert.deepEqual(told[0], { at: at(1), kind: 'seat-state', op: 'refused', id: 'pip', by: 'ada', route: 'POST /api/seats/pip/chat', status: 409, code: 'CHAT_BOX_OFF', reasonKept: true });   // #2755: that a reason was left out, never its words
  assert.deepEqual(told[1], { at: at(2), kind: 'run', op: 'update', id: 'https://scrumboard.local/activity/run-1', by: 'ada' }, 'what, who, when, the id: no title');
  assert.deepEqual(told[2], { post: 'bpost-1' }, 'a board post: its id only');
  assert.equal(JSON.stringify(told).includes(M), false, 'the sentence is nowhere in what is kept');
  // words typed where a name or an address goes (review 9a062fa6): a sentence as the author, and in the web address
  const typed = toldOf([
    { kind: 'request', op: 'refused', id: `/api/${M} with spaces`, by: `${M} as the author`, at: at(8), status: 400, route: `POST /api/${M} with spaces`, response: { code: 'BAD' } },
    { kind: 'request', op: 'refused', id: `/api/x%20${M}`, by: 'ada', at: at(9), status: 404, route: `POST /api/x%20${M}` },
    { kind: 'run', op: 'update', id: 'run-2', by: `${M} as the author`, at: at(10) },
  ]).told;
  assert.equal(JSON.stringify(typed).includes(M), false, `the typed words are left out: ${JSON.stringify(typed)}`);
  assert.deepEqual(typed.map((e) => [e.by, e.id, e.route ?? null]), [[null, null, null], ['ada', null, null], [null, 'run-2', null]], 'only the field that is not an identifier is left out');
  assert.equal(typed[0].code, 'BAD'); assert.equal(typed[0].status, 400);
});

const posts = { q1: { id: 'q1', author: 'ada', body: '@pip question 1', createdAt: at(10) }, q2: { id: 'q2', author: 'ada', body: '@pip question 2', createdAt: at(20) }, 'bpost-1': BOARD_POST };
const turn = (n, q, told) => ({ id: `https://scrumboard.local/model-call/call-${n}`, agent: 'pip', ok: true, at: at(n), wake: { kind: 'mention', messageId: q },
  producedPost: `r${n}`, postedText: `reply ${n}`, toolHops: [], ...(told ? { chat: { state: 'read', shown: 0, dropped: 0, tokens: 0, told: told.told } } : {}) });

test('T3 a later wake shows the events inside the earlier turn; a card change is not shown again; a gone board post leaves nothing', () => {
  const t = toldOf([...EVENTS, ...NOT_TOLD]);
  const w = chatWindow({ rows: [turn(11, 'q1', t), turn(21, 'q2')], posts, budgetTokens: 10_000 });
  const first = w.messages[0].content;
  assert.match(first, /At that turn the board told you, besides cards and posts:/);
  assert.match(first, /seat-state refused pip \(by ada\): refused 409 CHAT_BOX_OFF \(POST \/api\/seats\/pip\/chat\)/);
  assert.match(first, /run update https:\/\/scrumboard\.local\/activity\/run-1 \(by ada\)/);
  assert.match(first, /widget create w-1 \(by ada\)/);
  assert.match(first, new RegExp(`${at(3).replace(/\./g, '\\.')} board \\(post bpost-1\\): MAINTENANCE: restart-stale`), 'the board post\'s line, read from the post');
  assert.ok(first.indexOf('At that turn') < first.indexOf('question 1'), 'before the message it was handed');
  const all = w.messages.map((m) => m.content ?? '').join('\n');
  assert.equal(all.includes('a card'), false, 'a card change is told once, not again');
  assert.equal(all.includes(M), false);
  assert.equal(w.messages.filter((m) => /At that turn the board told you/.test(m.content ?? '')).length, 1, 'only the turn that was told');
  const { 'bpost-1': _gone, ...without } = posts;
  const g = chatWindow({ rows: [turn(11, 'q1', t), turn(21, 'q2')], posts: without, budgetTokens: 10_000 }).messages[0].content;
  assert.equal(g.includes('bpost-1'), false, 'a post that is gone leaves no line');
  assert.equal(g.includes('MAINTENANCE'), false, 'and no copy');
  assert.match(g, /seat-state refused pip/, 'the other events stay');
  const red = chatWindow({ rows: [turn(11, 'q1', t)], posts: { ...posts, 'bpost-1': { id: 'bpost-1', author: 'redacted', body: 'This post was redacted.', createdAt: null } }, budgetTokens: 10_000 }).messages[0].content;
  assert.equal(red.includes('bpost-1'), false, 'a redacted post leaves no line either');
  assert.deepEqual(toldPostIds([turn(11, 'q1', t), turn(21, 'q2')]), ['bpost-1'], 'the runner fetches the board posts the turns name');
});

test('T4 a wake handed 45 events keeps only those its page showed; 40 is the server\'s guard, never a page\'s cap', async () => {
  const many = Array.from({ length: 45 }, (_, i) => ({ kind: 'run', op: 'update', id: `run-${i}`, by: 'ada', at: at(i % 50) }));
  const ledger = [];
  const ledgerFile = path.join(os.tmpdir(), `t4-2672-${process.pid}.jsonl`);
  await guestOnce({
    agent: { ...AGENT, model: { model: 'fake', protocol: 'openai-completions' }, prompt: 'You are pip.', toolGrants: [] },
    wake: { kind: 'mention', id: 'pNEW', author: 'ada', body: '@pip hi', createdAt: at(50) }, changes: () => many,
    callModel: async () => ({ text: 'ok', stopReason: 'stop', usage: { promptTokens: 9, completionTokens: 1 } }),
    post: async () => ({ id: 'rNEW' }), ledgerFile, ledgerSink: async (x) => { ledger.push(x); }, memories: async () => [],
    chat: async () => ({ rows: [], posts: {}, cut: null }),
  });
  fs.rmSync(ledgerFile, { force: true });
  const told = ledger.at(-1)?.chat?.told ?? [];
  assert.ok(told.length > 0 && told.length <= 20, `at most the 20 news rows a page shows (${told.length})`);
  assert.equal(told.at(-1).id, 'run-44', 'the newest');
  assert.equal(TOLD_CAP, 40);
  assert.equal(toldOf(many).told.length, TOLD_CAP, 'toldOf itself never returns more than the guard');
});

test('T5 the next page starts with this page, byte for byte; with the conversation off the page is unchanged', () => {
  const t = toldOf(EVENTS);
  const a = buildMessages({ agent: AGENT, wake: WAKE, chat: chatWindow({ rows: [turn(11, 'q1', t)], posts, budgetTokens: 10_000 }) });
  const b = buildMessages({ agent: AGENT, wake: { ...WAKE, id: 'pNEW2' }, chat: chatWindow({ rows: [turn(11, 'q1', t), turn(21, 'q2', toldOf([EVENTS[1]]))], posts, budgetTokens: 10_000 }) });
  assert.equal(JSON.stringify(b.slice(0, 3)), JSON.stringify(a.slice(0, 3)), 'system and the earlier turn, unchanged');
  const off = buildMessages({ agent: AGENT, wake: WAKE, changes: [...EVENTS, ...NOT_TOLD], memories: [] });
  assert.equal(createHash('sha256').update(pageLessNewLine(off)).digest('hex'), OFF_HASH);
});

test('T6 the runner records it: a wake with the conversation on keeps told on its ledger row', async () => {
  const ledger = [];
  const ledgerFile = path.join(os.tmpdir(), `t6-2672-${process.pid}.jsonl`);
  const callModel = async () => ({ text: 'hello back', stopReason: 'stop', usage: { promptTokens: 900, completionTokens: 3 } });
  const r = await guestOnce({
    agent: { ...AGENT, model: { model: 'fake', protocol: 'openai-completions' }, prompt: 'You are pip.', toolGrants: [] },
    wake: { kind: 'mention', id: 'pNEW', author: 'ada', body: '@pip hi', createdAt: at(50) },
    changes: () => [...EVENTS, ...NOT_TOLD],
    callModel, post: async () => ({ id: 'rNEW' }), ledgerFile, ledgerSink: async (x) => { ledger.push(x); }, memories: async () => [],
    chat: async () => ({ rows: [], posts: {}, cut: null }),
  });
  fs.rmSync(ledgerFile, { force: true });
  const rec = (r?.ledger ?? ledger.at(-1))?.chat;
  assert.ok(rec, 'the row carries chat');
  assert.deepEqual(rec.told, toldOf(EVENTS).told, 'the events it was shown, kept');
  assert.equal('toldMore' in rec, false);
  assert.equal(JSON.stringify(r?.ledger ?? ledger.at(-1)).includes(M), false, 'the sentence is nowhere on the row');
});

const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(40000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
let rq = 0; const RID = () => `t2672-${process.pid}-${Date.now().toString(36)}-${++rq}`.slice(0, 64);
const CHAT = { state: 'read', shown: 1, dropped: 0, tokens: 100, historyBudget: 4000, pageTokens: 5000, cut: null };
async function storeChecks(base) {
  const good = toldOf(EVENTS);
  const seed = (n, chat) => api(base, 'POST', '/api/model-calls', { by: 'pip', agent: 'pip', model: 'fake', ok: true, at: at(n), requestId: RID(), chat });
  const bad = [
    ['not a list', { told: 'x' }],
    ['an entry with a field the shape does not name', { told: [{ post: 'bpost-1', body: `${M} smuggled` }] }],
    ['too many', { told: Array.from({ length: TOLD_CAP + 1 }, (_, i) => ({ post: `p${i}` })) }],
    ['words where a name goes', { told: [{ ...good.told[1], by: `${M} as the author` }] }],
    ['a refused entry carrying its request', { told: [{ ...good.told[0], request: { body: `${M} body` } }] }],
  ];
  for (const [i, chat] of [[1, { ...CHAT, told: good.told }], ...bad.map(([, c], k) => [2 + k, { ...CHAT, ...c }])]) {
    const r = await seed(i, chat); assert.ok(r.status === 200 || r.status === 201, `${r.status} ${r.text.slice(0, 200)}`);
  }
  const page = await api(base, 'GET', '/api/model-calls?agent=pip&page=1&limit=10');
  assert.equal(page.status, 200, page.text.slice(0, 200));
  const byAt = Object.fromEntries(page.body.calls.map((c) => [c.at, c.chat]));
  assert.deepEqual(byAt[at(1)], { ...CHAT, told: good.told }, 'a good told reads back as sent');
  bad.forEach(([label], k) => assert.deepEqual(byAt[at(2 + k)], CHAT, `${label}: dropped whole, the rest of the summary kept`));
  assert.equal(page.text.includes(M), false, 'the sentence is not stored');
}

test('T7 the server stores told bounded (document store)', { timeout: 60000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  try { await storeChecks(srv.baseUrl); } finally { await srv.stop(); }
});

const ROSTER_FILE = path.join(os.tmpdir(), `t2672-roster-${process.pid}.json`);
test.after(() => fs.rmSync(ROSTER_FILE, { force: true }));
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, pip: { name: 'Pip', glyph: 'p', color: '#c4a07c' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
test('T7b the same with model calls in the graph', { skip: HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)', timeout: 240000 }, async () => {
  const dsid = 't2672-test';
  const store = tmpStore('t2672-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const rest = await startRestServer({ board: makeBoardFixture({ cards: [] }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' } });
  try { await storeChecks(rest.baseUrl); } finally { await rest.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
});

// Taken from today's code (6fcd480e) before this change: the conversation-off page with these changes.
// #2655 added the recall sentence; the conversation-off page is otherwise unchanged.
// #2755: the refused change's line now ends ": refused 409 CHAT_BOX_OFF (POST /api/seats/pip/chat); reason not shown here",
// as the kept notice's does. With that suffix taken out the page hashes to the earlier value (6a48003d…), so it is the
// only change.
const OFF_HASH = 'a7747f46a144d5e09ec689b4a11c25e52a9d112af8d2d579b08d70f7e5962bd7';
