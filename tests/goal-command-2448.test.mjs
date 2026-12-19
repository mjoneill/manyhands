/**
 * #2448 — `/goal` in the commons. The owner typed `/goal …` (12-19) and it landed as plain text: nothing recorded it,
 * bound it to cards, or would report it met. Scoped to a human seat at first (12-19 12:57Z); a server rule, so it works
 * from any client.
 *
 *   G1  THE RULE (pure): what counts as the command, who may set a goal, `status`, the empty command, the replay key.
 *   G2  SET, document path: a human's `/goal <text>` creates ONE goal card (text verbatim, createdBy the author, the post
 *       named), the post's answer names it, and replaying the flow on the same post returns the same card.
 *   G3  NOT A HUMAN: the post is written as plain text, no card is created, and the answer carries the one-line note.
 *   G4  STATUS: `/goal status` creates nothing and the board answers in the room with the open command goals.
 *   G5  SET, graph path (the conversations and cards units on, as production runs): the same as G2.
 *   G6  THE WAKE: the commons hook's block names the open command goals; a hand-made goal card and a Done one are not named.
 *
 * Synthetic seats only (ada is human, gizmo is an agent).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseGoalCommand, goalRequestId, goalCardPayload, goalStatusBody, isCommandGoal } from '../core/goal-command.mjs';
import { startRestServer, makeBoardFixture, PROJECT_DIR } from './helpers/harness.mjs';
import { HAVE_PY } from './helpers/graph-executor-proc.mjs';
import { wholeBoardWorld } from './helpers/whole-board-1645.mjs';

const ROSTER = { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human' }, gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' } };
const ROSTER_FILE = path.join(os.tmpdir(), `goal-2448-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ...ROSTER, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
process.once('exit', () => { try { fs.rmSync(ROSTER_FILE, { force: true }); } catch { /* best effort */ } });
const SKIP_PY = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const HOOK = path.join(PROJECT_DIR, 'scripts', 'commons-hook.mjs');

const call = async (base, method, route, payload) => {
  const r = await fetch(`${base}${route}`, { method, headers: payload ? { 'content-type': 'application/json' } : {}, ...(payload ? { body: JSON.stringify(payload) } : {}), signal: AbortSignal.timeout(60000) });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { /* not json */ }
  return { status: r.status, text: t, json: j };
};
const cardsOf = async (base) => { const r = await call(base, 'GET', '/api/cards?limit=all'); assert.equal(r.status, 200, r.text.slice(0, 200)); return Array.isArray(r.json) ? r.json : r.json.cards; };
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await new Promise((r) => setTimeout(r, 100)); } };

test('G1 THE RULE', () => {
  const p = (author, body) => parseGoalCommand({ author, body, roster: ROSTER });
  assert.deepEqual(p('ada', '/goal ship the thing'), { kind: 'set', text: 'ship the thing' });
  assert.deepEqual(p('ada', '  /GOAL   two\nlines  '), { kind: 'set', text: 'two\nlines' }, 'any case; leading and trailing space trimmed, inner text kept');
  assert.deepEqual(p('Ada', '/goal x'), { kind: 'set', text: 'x' }, 'the author key is case-insensitive');
  assert.deepEqual(p('ada', '/goal status'), { kind: 'status' });
  assert.deepEqual(p('ada', '/goal  STATUS '), { kind: 'status' });
  assert.deepEqual(p('ada', '/goal status of the build'), { kind: 'set', text: 'status of the build' }, 'only the bare word is the status request');
  assert.equal(p('ada', '/goal').kind, 'note', 'nothing after it: a usage note');
  assert.match(p('ada', '/goal   ').note, /needs the goal/);
  for (const body of ['/goals x', 'my /goal x', '`/goal x`', 'goal x', '', '/goalpost x']) assert.equal(p('ada', body), null, `not the command: ${JSON.stringify(body)}`);
  const n = p('gizmo', '/goal ship it');
  assert.equal(n.kind, 'note', 'an agent seat may not set a goal');
  assert.match(n.note, /human seat/);
  assert.equal(p('nobody', '/goal x').kind, 'note', 'an author not on the roster may not either');
  assert.equal(parseGoalCommand({ author: 'ada', body: '/goal x', roster: null }).kind, 'note', 'no roster: nobody is human');

  // THE FIRST FIXTURE (PO call): the owner's 12-19 post 7b3ae975, its body verbatim, from a human seat.
  const first = '/goal 1 - finish any in process work. 2-work together, using our process, to build and deliver "Living Proof". 3-If a /goal slash command isn\'t available in manyhands, maybe that\'s also something you should figure out.';
  assert.deepEqual(p('ada', first), { kind: 'set', text: first.slice('/goal '.length) }, 'the 12-19 post is a goal, its text kept whole (a later "/goal" inside it included)');
  assert.equal(goalCardPayload({ text: first.slice(6), author: 'ada', postId: 'p' }).title.length <= 'Goal: '.length + 110, true, 'a long one-line goal gets a bounded title');

  assert.equal(goalRequestId('7b3ae975-1234-5abc-9def-0123456789ab'), 'goal-post-7b3ae975-1234-5abc-9def-0123456789ab');
  assert.match(goalRequestId('x'.repeat(90)), /^[A-Za-z0-9-]{8,64}$/, 'always a valid requestId');
  const card = goalCardPayload({ text: 'line one\nline two', author: 'ada', postId: 'p-1', createdAt: '2026-12-19T00:00:00Z' });
  assert.equal(card.type, 'goal'); assert.equal(card.createdBy, 'ada'); assert.equal(card.requestId, goalRequestId('p-1'));
  assert.equal(card.title, 'Goal: line one');
  assert.ok(card.description.includes('> line one\n> line two'), 'the text verbatim, every line');
  assert.ok(card.description.includes('p-1'), 'the post is named');
  assert.ok(isCommandGoal({ type: 'goal', createRequestId: card.requestId }));
  assert.ok(!isCommandGoal({ type: 'goal' }), 'a hand-made goal card is not a command goal');
  assert.ok(!isCommandGoal({ type: 'task', createRequestId: card.requestId }));
  const body = goalStatusBody([
    { shortId: 9, type: 'goal', createRequestId: 'goal-post-b', title: 'Goal: b', column: 'in-progress' },
    { shortId: 3, type: 'goal', createRequestId: 'goal-post-a', title: 'Goal: a', column: 'backlog' },
    { shortId: 4, type: 'goal', createRequestId: 'goal-post-c', title: 'Goal: c', column: 'done' },
    { shortId: 5, type: 'goal', title: 'hand-made', column: 'backlog' },
  ]);
  assert.ok(body.indexOf('#3') >= 0 && body.indexOf('#3') < body.indexOf('#9'), 'oldest first');
  assert.ok(!body.includes('#4') && !body.includes('#5'), 'Done and hand-made goals are left out');
  assert.match(goalStatusBody([]), /none/);
  const blocked = goalStatusBody([{ shortId: 7, type: 'goal', createRequestId: 'goal-post-d', title: 'Goal: d', column: 'planned',
    blockers: [{ card: 12, status: 'open' }, { person: 'ada', status: 'open', note: 'a call' }, { card: 13, status: 'cleared' }],
    relationships: { blockedBy: [14] } }]);
  assert.match(blocked, /#7 Goal: d \[planned\]/);
  assert.ok(blocked.includes('#12') && blocked.includes('ada') && blocked.includes('#14'), `open blockers and blockedBy are named:\n${blocked}`);
  assert.ok(!blocked.includes('#13'), 'a cleared blocker is not');
});

async function setFlow(base) {
  const before = (await cardsOf(base)).length;
  const post = await call(base, 'POST', '/api/conversations', { author: 'ada', body: '/goal 1 - finish it\n2 - ship it' });
  assert.equal(post.status, 201, post.text);
  assert.equal(post.json.body, '/goal 1 - finish it\n2 - ship it', 'the post itself is stored as typed');
  assert.ok(post.json.goal && Number.isInteger(post.json.goal.shortId), `the answer names the goal card (${post.text.slice(0, 300)})`);
  const cards = await cardsOf(base);
  assert.equal(cards.length, before + 1, 'exactly one card was created');
  assert.ok(cards.some((c) => c.shortId === post.json.goal.shortId), 'the named card is on the board');
  const one = await call(base, 'GET', `/api/cards/${post.json.goal.shortId}`);
  assert.equal(one.status, 200, one.text.slice(0, 200));
  const g = one.json;
  assert.equal(g.type, 'goal'); assert.equal(g.createdBy, 'ada');
  assert.ok(g.description.includes('> 1 - finish it\n> 2 - ship it'), 'his words verbatim');
  assert.ok(g.description.includes(post.json.id), 'linked to the post');
  // Reopening the flow on the same post: the same card, not a second one.
  const again = await call(base, 'POST', '/api/cards', goalCardPayload({ text: '1 - finish it\n2 - ship it', author: 'ada', postId: post.json.id }));
  assert.equal(again.status, 200, again.text.slice(0, 300));
  assert.equal(again.json.replayed, true);
  assert.equal(again.json.shortId, g.shortId);
  assert.equal((await cardsOf(base)).length, before + 1, 'still one card');
  return g;
}

test('G2 SET, document path', async () => {
  const s = await startRestServer({ board: makeBoardFixture({ conversations: [] }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try { await setFlow(s.baseUrl); } finally { await s.stop(); }
});

test('G3 NOT A HUMAN: plain text, a note, no card', async () => {
  const s = await startRestServer({ board: makeBoardFixture({ conversations: [] }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try {
    const before = (await cardsOf(s.baseUrl)).length;
    const post = await call(s.baseUrl, 'POST', '/api/conversations', { author: 'gizmo', body: '/goal take over' });
    assert.equal(post.status, 201, post.text);
    assert.equal(post.json.goal, undefined);
    assert.match(post.json.goalNote || '', /human seat/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await cardsOf(s.baseUrl)).length, before, 'no card');
  } finally { await s.stop(); }
});

test('G4 STATUS: nothing created, the board answers in the room', async () => {
  const s = await startRestServer({ board: makeBoardFixture({ conversations: [] }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try {
    const set = await call(s.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '/goal the first goal' });
    assert.equal(set.status, 201, set.text);
    const before = (await cardsOf(s.baseUrl)).length;
    const st = await call(s.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '/goal status' });
    assert.equal(st.status, 201, st.text);
    assert.equal(st.json.goal, undefined, 'status creates nothing');
    const answer = await until(async () => {
      const r = await call(s.baseUrl, 'GET', '/api/conversations?attachedTo=null&limit=20');
      return (r.json || []).find((p) => p.author === 'board' && /Open goals/.test(p.body));
    });
    assert.ok(answer, 'the board posted the status');
    assert.ok(answer.body.includes(`#${set.json.goal.shortId}`), answer.body);
    assert.equal((await cardsOf(s.baseUrl)).length, before, 'still no new card');
  } finally { await s.stop(); }
});

test('G5 SET, graph path (units on, as production runs)', { skip: SKIP_PY, timeout: 240000 }, async () => {
  const w = await wholeBoardWorld({ env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try { await setFlow(w.rest.baseUrl); } finally { await w.stop(); }
});

test('G6 THE WAKE names the open command goals, and only those', async () => {
  const hand = { id: 'u-h', shortId: 1, title: 'a hand-made goal', description: '', type: 'goal', labels: [], assignees: [], column: 'backlog', order: 1, createdAt: '2026-12-01T00:00:00.000Z', relationships: {} };
  const s = await startRestServer({ board: makeBoardFixture({ cards: [hand], conversations: [], nextShortId: 2 }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  const state = path.join(os.tmpdir(), `goal-2448-hook-${process.pid}.json`);
  try {
    const open = await call(s.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '/goal keep this one open' });
    const closed = await call(s.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '/goal this one gets done' });
    assert.equal(open.status, 201, open.text); assert.equal(closed.status, 201, closed.text);
    const mv = await call(s.baseUrl, 'PATCH', `/api/cards/${closed.json.goal.shortId}`, { column: 'done', by: 'gizmo', doneWithout: { demonstration: 'test fixture' } });
    assert.equal(mv.status, 200, mv.text.slice(0, 300));
    const r = spawnSync(process.execPath, [HOOK], { encoding: 'utf8', env: { ...process.env, SCRUM_BOARD_URL: s.baseUrl, SCRUM_COMMONS_HOOK_STATE: state } });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes('<commons-update'), 'a block was printed');
    const at = r.stdout.indexOf('Open goals');
    assert.ok(at >= 0, `the block has an open-goals section:\n${r.stdout}`);
    const section = r.stdout.slice(at, r.stdout.indexOf('</commons-update>'));
    assert.ok(section.includes(`#${open.json.goal.shortId} Goal: keep this one open`), `the open goal is named:\n${section}`);
    assert.ok(!section.includes(`#${closed.json.goal.shortId} `), `the Done goal is not:\n${section}`);
    assert.ok(!section.includes('#1 '), `the hand-made goal is not:\n${section}`);
    const quiet = spawnSync(process.execPath, [HOOK], { encoding: 'utf8', env: { ...process.env, SCRUM_BOARD_URL: s.baseUrl, SCRUM_COMMONS_HOOK_STATE: state } });
    assert.equal(quiet.stdout, '', 'a quiet turn still prints nothing at all');
  } finally { fs.rmSync(state, { force: true }); await s.stop(); }
});

// G7 — THE WAKE THE GUEST SEATS ACTUALLY RUN (74e0ebb6: no seat here runs scripts/commons-hook.mjs). guest-once hands a
// guest its context through buildMessages; the open `/goal` goals ride in it, one line each, and an unreadable read adds
// nothing (never a claim that there are none).
test('G7 THE GUEST WAKE: buildMessages carries the open /goal goals, and only those', async () => {
  const { buildMessages } = await import('../core/guest-loop.mjs');
  const { openGoalsOf, openGoalsText } = await import('../core/goal-command.mjs');
  const agent = { seatKey: 'gizmo', name: 'Gizmo', residency: 'guest', model: { model: 'm' } };
  const wake = { id: 'w1', kind: 'mention', author: 'ada', body: 'hello', createdAt: '2026-12-19T10:00:00Z' };
  const cards = [
    { shortId: 30, type: 'goal', createRequestId: 'goal-post-b', title: 'Goal: second', column: 'in-progress' },
    { shortId: 20, type: 'goal', createRequestId: 'goal-post-a', title: 'Goal: first', column: 'backlog' },
    { shortId: 25, type: 'goal', createRequestId: 'goal-post-c', title: 'Goal: finished', column: 'done' },
    { shortId: 5, type: 'goal', title: 'a hand-made goal', column: 'backlog' },
  ];
  assert.deepEqual(openGoalsOf(cards).map((c) => c.shortId), [20, 30], 'open command goals only, oldest first');
  const user = (m) => m.find((x) => x.role === 'user').content;
  const withGoals = user(buildMessages({ agent, wake, openGoals: openGoalsOf(cards) }));
  assert.ok(withGoals.includes(openGoalsText(openGoalsOf(cards))), `the shared line is in the guest's context:\n${withGoals}`);
  assert.match(withGoals, /#20 Goal: first \[backlog\]/);
  assert.match(withGoals, /#30 Goal: second \[in-progress\]/);
  assert.ok(!withGoals.includes('#25') && !withGoals.includes('#5 '), 'Done and hand-made goals are left out');
  assert.ok(!user(buildMessages({ agent, wake })).includes('Open goals'), 'no goals handed: no line at all');
  assert.ok(!user(buildMessages({ agent, wake, openGoals: [] })).includes('Open goals'), 'none open: no line (a quiet wake stays quiet)');
  assert.equal(openGoalsText([]), '');
});

// G8 — guestOnce asks its `openGoals` provider and hands the result to the model; a provider that throws is a failed
// read, so the wake goes on without the line (fail quiet, as the host hook's PO conditions say) and never crashes.
test('G8 guestOnce hands the open goals to the model, and a failed read adds nothing', async () => {
  const { guestOnce } = await import('../core/guest-loop.mjs');
  const agent = { seatKey: 'gizmo', name: 'Gizmo', residency: 'guest', model: { model: 'm', protocol: 'ollama-native', baseUrl: 'http://x' } };
  const wake = { id: 'w1', kind: 'mention', author: 'ada', body: '@gizmo hi', createdAt: '2026-12-19T10:00:00Z' };
  const goals = [{ shortId: 20, type: 'goal', createRequestId: 'goal-post-a', title: 'Goal: first', column: 'backlog' }];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g8-'));
  const ledger = path.join(dir, 'calls.jsonl');
  try {
  const runWith = async (openGoals) => {
    let seen = null;
    await guestOnce({ agent, wake, openGoals, ledgerFile: ledger, onError: () => {},
      callModel: async (_a, messages) => { seen = messages; return { ok: true, text: 'NO_REPLY', usage: {} }; },
      post: async () => ({ id: 'p' }) });
    return seen ? seen.find((m) => m.role === 'user').content : null;
  };
  const ok = await runWith(async () => goals);
  assert.ok(ok, 'the model was called');
  assert.match(ok, /#20 Goal: first \[backlog\]/, 'the provider\'s goals reached the model');
  const failed = await runWith(async () => { throw new Error('board down'); });
  assert.ok(failed, 'a failed goals read does not stop the wake');
  assert.ok(!failed.includes('Open goals'), 'and adds no line');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }   // push-main's temp-leak check refuses a left-behind dir
});

// G9 SEAM — THE REAL RUNNER (scripts/guest-once.mjs), not guestOnce alone: #1561 found an argument the runner dropped that
// no guestOnce-level test could see. A human's `/goal` makes the card; the guest's next wake hands the model its line.
test('G9 SEAM: the real guest runner hands the model the open /goal goal', { timeout: 90000 }, async () => {
  const http = await import('node:http');
  const { spawn } = await import('node:child_process');
  const { CONTEXT_HOLD_MAX } = await import('../core/guest-loop.mjs');
  const listen = (handler) => { const srv = http.createServer(handler); return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ base: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((d) => srv.close(d)) }))); };
  const calls = [];
  const v = await listen((req, res) => { let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => { calls.push(JSON.parse(raw)); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'NO_REPLY' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1 } })); }); });
  const s = await startRestServer({ board: makeBoardFixture({ conversations: [] }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g9-'));
  try {
    const reg = await call(s.baseUrl, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model: { model: 'fake', protocol: 'openai-completions', baseUrl: v.base }, residency: 'resident', by: 'ada' });
    assert.equal(reg.status, 201, reg.text.slice(0, 300));
    const goal = await call(s.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '/goal keep the room honest' });
    assert.ok(goal.json?.goal?.shortId, goal.text.slice(0, 300));
    await call(s.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '@pip anything open?' });
    const state = path.join(dir, 'pip.state.json');
    fs.writeFileSync(state, JSON.stringify({ contextHolds: CONTEXT_HOLD_MAX }));
    const r = await new Promise((resolve) => { const p = spawn(process.execPath, [path.join(PROJECT_DIR, 'scripts', 'guest-once.mjs'), '--seat', 'pip'], { env: { ...process.env, SCRUM_BOARD_URL: s.baseUrl, SCRUM_GUEST_STATE_FILE: state }, stdio: ['ignore', 'pipe', 'pipe'] }); let out = ''; p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { out += c; }); p.on('close', (code) => resolve({ code, out })); });
    assert.equal(r.code, 0, r.out.slice(-800));
    assert.ok(calls.length >= 1, `the model was called:\n${r.out.slice(-800)}`);
    const sent = (calls[calls.length - 1].messages || []).map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
    assert.ok(sent.includes(`#${goal.json.goal.shortId} Goal: keep the room honest [backlog]`), `the runner handed the model the goal line:\n${sent.slice(-1500)}`);
  } finally { await v.stop(); await s.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// G10 — MORE GOAL CARDS THAN ONE PAGE (review 8baead04: the live board has 51; `limit=all` is not a number, so the list
// serves its default page of 50, newest first, and the OLDEST cards fall off). An open `/goal` goal set long ago is the
// one a single page cuts, so every wake reads every page.
test('G10 PAGED: an old open /goal goal behind 505 hand-made goals still reaches the wake (two pages past the 500 ceiling)', async () => {
  const { allGoalCards, openGoalsOf } = await import('../core/goal-command.mjs');
  const mk = (n, extra = {}) => ({ id: `u-${n}`, shortId: n, title: `goal ${n}`, description: '', type: 'goal', labels: [], assignees: [], column: 'backlog', order: n, createdAt: '2026-12-01T00:00:00.000Z', relationships: {}, ...extra });
  const cards = [mk(1, { title: 'Goal: the old one', createRequestId: 'goal-post-old' }), ...Array.from({ length: 505 }, (_, i) => mk(i + 2))];
  const s = await startRestServer({ board: makeBoardFixture({ cards, conversations: [], nextShortId: 507 }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  const state = path.join(os.tmpdir(), `goal-2448-g10-${process.pid}.json`);
  try {
    const one = await call(s.baseUrl, 'GET', '/api/cards?type=goal&limit=all');
    assert.ok(one.json.cards.length < one.json.cardsTotal, `PRECONDITION: one page is short (${one.json.cards.length} of ${one.json.cardsTotal})`);
    assert.ok(!one.json.cards.some((c) => c.shortId === 1), 'PRECONDITION: the old goal is the one a single page cuts');
    const get = async (p) => (await call(s.baseUrl, 'GET', p)).json;
    const all = await allGoalCards(get);
    assert.equal(all.length, 506, 'every goal card, across pages');
    const big = await call(s.baseUrl, 'GET', '/api/cards?type=goal&limit=500');
    assert.ok(!big.json.cards.some((c) => c.shortId === 1), 'PRECONDITION: even the 500 ceiling cuts it, so only paging finds it');
    assert.deepEqual(openGoalsOf(all).map((c) => c.shortId), [1], 'the old open /goal goal is found');
    // the portable hook pages too
    await call(s.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: 'a post, so the hook prints a block' });
    const r = spawnSync(process.execPath, [HOOK], { encoding: 'utf8', env: { ...process.env, SCRUM_BOARD_URL: s.baseUrl, SCRUM_COMMONS_HOOK_STATE: state } });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes('#1 Goal: the old one [backlog]'), `the hook names the old goal:\n${r.stdout.slice(-600)}`);
  } finally { fs.rmSync(state, { force: true }); await s.stop(); }
});
