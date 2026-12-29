/**
 * #1438 — THE PAGE SHOWS THE ENTRIES BLOCK, built from the board's cut records, before the seat's turns.
 *
 *   P1  WITH A RECORD the block opens the page, before the first turn; the boundary is named once, by #2675's line;
 *       and the block is counted against the page, so the whole history still fits its budget.
 *   P2  WITHOUT ONE the page is exactly today's (a board, or a caller, with no record changes nothing).
 *   P3  A RECORD THAT COULD NOT BE READ is said, not read as "no cuts".
 *   P4  THE RUNNER hands the record to the page: the seat's own guestOnce, given a cut and a record, shows both.
 *   P5  SEAM: the real runner, after a cut on a real board, shows that cut's plain marker on the next wake's page when
 *       the seat's writer is on, and only the standing sentence when it is not.
 *   P6  NO WRITER: what the seat receives is byte for byte today's page, cut or not (both guests on release day).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { chatWindow, estimateTokens } from '../core/guest-chat.mjs';
import { cutsBlock, ENTRY_MAX_TOKENS } from '../core/cut-entries.mjs';
// the block builder the runner hands the window (guestOnce builds the same from the board's record)
// (the share passed here stands in for the window's own: these rows pin the block's place and reserve, not its size)
const bf = (record, entriesSince, shareTokens) => (afterCut, _share, freshFrom) => cutsBlock({ ...record, entriesSince, shareTokens, freshFrom, afterCut }).text;
import { guestOnce } from '../core/guest-loop.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';

const at = (n) => `2026-12-25T10:${String(n).padStart(2, '0')}:00.000Z`;
const row = (n, reply = `reply ${n}`) => ({ id: `https://scrumboard.local/model-call/call-${n}`, agent: 'pip', ok: true, at: at(n),
  wake: { kind: 'mention', messageId: `p${n}` }, producedPost: `r${n}`, postedText: reply, toolHops: [] });
const postsFor = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i + 1}`, { id: `p${i + 1}`, author: 'ada', body: `@pip question ${i + 1}`, createdAt: at(i + 1) }]));
const long = 'x'.repeat(1200);
const pending = { iri: 'c1', from: at(1), to: at(6), turns: 6, at: at(7), state: 'pending', text: null, skipped: null, removed: null };
const STANDING = /If no line above covers a time, those turns were left off without an entry; the board still keeps them\./;
const ON = '2026-12-25T09:00:00.000Z';   // the writer was on before every cut here

test('P1 WITH A RECORD the block opens the page, its sentence names the first turn shown, and it is counted against the budget', () => {
  const rows = Array.from({ length: 12 }, (_, i) => row(i + 1, long));
  const budgetTokens = 3000;
  const w = chatWindow({ rows, posts: postsFor(12), budgetTokens, blockFor: bf({ cuts: [pending], lost: 0 }, ON, 750) });
  const first = w.messages[0].content;
  assert.match(first, /^\d+ turns from /, 'the block comes first (markers only: no heading)');
  assert.ok(first.indexOf('their entry is not written yet') < first.indexOf('This is your conversation so far'), 'before the first turn');
  assert.match(first, STANDING);
  // the boundary is named ONCE, by #2675's line below the block
  assert.equal((first.match(/up to and including the turn at /g) || []).length, 1);
  assert.ok(first.indexOf('If no line above covers') < first.indexOf('The oldest turns were left off'), 'the block, then #2675\'s line');
  const total = w.messages.reduce((k, m) => k + estimateTokens(m.content), 0);
  assert.ok(total <= budgetTokens, `the page with its block is ${total}, over ${budgetTokens}`);
});

test('P2 WITHOUT A RECORD the page is exactly today\'s', () => {
  const rows = Array.from({ length: 12 }, (_, i) => row(i + 1, long));
  const a = chatWindow({ rows, posts: postsFor(12), budgetTokens: 3000 });
  const b = chatWindow({ rows, posts: postsFor(12), budgetTokens: 3000, blockFor: null });
  assert.equal(JSON.stringify(b.messages), JSON.stringify(a.messages));
  assert.doesNotMatch(JSON.stringify(a.messages), /What happened before the turns below/);
});

test('P3 A RECORD THAT COULD NOT BE READ is said, not read as no cuts', () => {
  const rows = Array.from({ length: 12 }, (_, i) => row(i + 1, long));
  const w = chatWindow({ rows, posts: postsFor(12), budgetTokens: 3000, blockFor: bf({ cuts: [], lost: 0, unreadable: true }, ON, 750) });
  assert.match(w.messages[0].content, /The board's record of earlier cuts could not be read this wake\./);
  assert.doesNotMatch(w.messages[0].content, /without an entry/, 'on that wake nobody knows');
});

test('P4 THE RUNNER HANDS THE RECORD TO THE PAGE: guestOnce shows the block from what its chat reader returned', async () => {
  const rows = Array.from({ length: 12 }, (_, i) => row(i + 1, long));
  const sent = [];
  const ledgerFile = path.join(os.tmpdir(), `p1438-${process.pid}.jsonl`);
  try {
    await guestOnce({ agent: { seatKey: 'pip', name: 'pip', residency: 'resident', toolGrants: [], deskCard: 9, chatBudgetTokens: 6000, entriesSince: ON, model: { model: 'm', protocol: 'openai-completions' } },
      wake: { kind: 'mention', id: 'pNEW', author: 'ada', body: '@pip NEW', createdAt: '2026-12-25T11:00:00.000Z' }, memories: async () => [], post: async () => ({ id: 'r' }),
      callModel: async (_a, m) => { sent.push(m); return { text: 'ok', stopReason: 'stop', usage: null }; }, ledgerFile,
      chat: async () => ({ rows, posts: postsFor(12), record: { cuts: [pending], lost: 2 } }) });
    const page = sent[0].map((m) => m.content).join('\n');
    assert.match(page, /6 turns from 2026-12-25T10:01:00\.000Z to 2026-12-25T10:06:00\.000Z were left off; their entry is not written yet/);
    assert.match(page, /2 earlier cuts have no entry/);
  } finally { fs.rmSync(ledgerFile, { force: true }); }
});

// ── SEAM ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
const api = async (base, method, p, body) => {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
function vendor(reply) {
  const calls = []; let n = 0;
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => { calls.push(JSON.parse(raw)); n += 1; res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `REPLY-${n} ${reply}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } })); });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ calls, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}
const runOnce = (env) => new Promise((resolve) => {
  const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { out += c; });
  p.on('close', (code) => resolve({ code, out }));
});

test('P5 SEAM: after a cut on a real board, the next wake\'s page carries that cut\'s marker and the standing sentence', { skip: SKIP, timeout: 240000 }, async () => {
  const dsid = `p1438-${process.pid}-${Date.now().toString(36)}`;
  const store = tmpStore('p1438-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl,
    SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' } });
  const v = await vendor('y'.repeat(2400));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'page-1438-'));
  try {
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl };
    // the writer is switched on through the board's own route, before any cut
    for (const [seat, extra] of [['pip', { entriesSince: '2026-01-01T00:00:00.000Z' }], ['quill', {}]]) {
      assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: seat, prompt: `You are ${seat}.`, model, residency: 'resident', contextPolicy: 'artifact-only', by: 'ada' })).status, 201);
      assert.equal((await api(srv.baseUrl, 'PATCH', `/api/agents/${seat}`, { chatBudgetTokens: 4000, by: 'ada', ...extra })).status, 200);
    }
    assert.equal((await api(srv.baseUrl, 'GET', '/api/agents')).body.find((a) => a.seatKey === 'pip').entriesSince, '2026-01-01T00:00:00.000Z', 'the board keeps the switch time');
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/quill', { entriesSince: 'soon', by: 'ada' })).status, 400, 'and refuses one that is not a time');
    const pageOf = async (seat) => {
      const env = { SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(dir, `${seat}.state.json`) };
      const run = (e) => new Promise((resolve) => { const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', seat], { env: { ...process.env, ...e }, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = ''; p.stdout.on('data', (x) => { out += x; }); p.stderr.on('data', (x) => { out += x; }); p.on('close', (code) => resolve({ code, out })); });
      let cutAt = null;
      for (let i = 1; i <= 8 && cutAt === null; i++) {
        await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: `@${seat} QUESTION-${i}` });
        assert.equal((await run(env)).code, 0);
        if ((await api(srv.baseUrl, 'GET', `/api/seats/${seat}/cuts`)).body.cuts.length) cutAt = i;
      }
      assert.ok(cutAt, `${seat}: a cut was recorded`);
      await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: `@${seat} AFTER-THE-CUT` });
      assert.equal((await run(env)).code, 0);
      const c = (await api(srv.baseUrl, 'GET', `/api/seats/${seat}/cuts`)).body.cuts[0];
      // the turn's page, never a writer call
      const turnCalls = v.calls.filter((b) => !/You are writing one short entry/.test(String(b.messages?.[0]?.content ?? '')));
      return { c, page: turnCalls.at(-1).messages.map((m) => String(m.content)).join('\n') };
    };
    const pip = await pageOf('pip');
    // the writer runs in the same wake as the cut (entry-writer-1438 E9); this stand-in answers it with a plain reply, which
    // fails the entry's check, so the cut is recorded as skipped and the page says so, with why
    assert.equal(pip.c.state, 'skipped', 'the writer ran on the cut');
    assert.ok(pip.page.includes(`${pip.c.turns} turns from ${pip.c.from} to ${pip.c.to} were left off, and no entry was kept for them (the entry did not pass its check).`), pip.page.slice(0, 1500));
    assert.match(pip.page, STANDING);
    // no writer: no block at all, so the page is today's, cut and all
    const quill = await pageOf('quill');
    assert.match(quill.page, /The oldest turns were left off/, 'CONTROL: quill\'s page was cut');
    assert.doesNotMatch(quill.page, /If no line above covers|not written yet|These are summaries/);
  } finally { await v.stop(); await srv.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('P6 NO WRITER: what the seat receives is byte for byte today\'s page, cut or not, record or not', () => {
  for (const n of [3, 12]) {   // a page that fits, and one that jumps (its first cut: no record of it yet, no writer)
    const rows = Array.from({ length: n }, (_, i) => row(i + 1, long));
    const today = chatWindow({ rows, posts: postsFor(n), budgetTokens: 3000 });
    const now = chatWindow({ rows, posts: postsFor(n), budgetTokens: 3000, blockFor: bf({ cuts: [], lost: 0 }, null, 750) });
    assert.equal(JSON.stringify(now.messages), JSON.stringify(today.messages), n === 3 ? 'no cut: identical' : 'cut, no writer: identical');
    if (n === 12) assert.ok(today.dropped > 0, 'CONTROL: that page was cut');
  }
});

/** The size of a page as it is handed over, each message counted. */
const handed = (w) => w.messages.reduce((n, m) => n + estimateTokens(m.content) + (m.tool_calls ? estimateTokens(m.tool_calls) : 0), 0);

test('P7 THE RESERVE PAYS FOR THE BLOCK: turns plus block fit the budget, and it is taken only when there is a block', () => {
  // Measured as the page is handed over: the turns, the block, and the opening line, which is counted since #2758.
  const rows = Array.from({ length: 12 }, (_, i) => row(i + 1, long));
  const saved = { id: rows[1].id, at: rows[1].at };
  const args = { blockFor: bf({ cuts: [pending], lost: 0 }, ON, 750) };
  const turnsToday = handed(chatWindow({ rows, posts: postsFor(12), cut: saved, budgetTokens: 100_000 }));
  const budgetTokens = turnsToday + 5;   // they only just fit
  assert.equal(chatWindow({ rows, posts: postsFor(12), cut: saved, budgetTokens }).dropped, 0, 'CONTROL: today they fit, no jump');
  const w = chatWindow({ rows, posts: postsFor(12), cut: saved, budgetTokens, ...args });
  const block = estimateTokens(w.messages[0].content.split('\n\n(This is your conversation')[0]);
  assert.ok(block > 5 && handed(w) <= budgetTokens, `the page with its block (${block}): ${handed(w)} over ${budgetTokens}`);
  assert.ok(w.dropped > 0, 'so turns made room for the block');
  // no saved place and no recorded cut: nothing reserved, so turns that only just fit are still today's page
  const six = rows.slice(0, 6);
  const sixToday = handed(chatWindow({ rows: six, posts: postsFor(6), budgetTokens: 100_000 }));
  const a = chatWindow({ rows: six, posts: postsFor(6), budgetTokens: sixToday + 5 });
  const b = chatWindow({ rows: six, posts: postsFor(6), budgetTokens: sixToday + 5, blockFor: bf({ cuts: [], lost: 0 }, null, 750) });
  assert.equal(a.dropped, 0, 'CONTROL: it fits');
  assert.equal(JSON.stringify(b.messages), JSON.stringify(a.messages), 'nothing reserved, nothing changed');
});

test('P8 A WRITER SEAT NOT YET CUT reserves nothing: its page, only just fitting, is still today\'s', () => {
  const six = Array.from({ length: 6 }, (_, i) => row(i + 1, long));
  const fit = handed(chatWindow({ rows: six, posts: postsFor(6), budgetTokens: 100_000 }));
  const a = chatWindow({ rows: six, posts: postsFor(6), budgetTokens: fit + 5 });
  const b = chatWindow({ rows: six, posts: postsFor(6), budgetTokens: fit + 5, blockFor: bf({ cuts: [], lost: 0 }, ON, 750) });
  assert.equal(a.dropped, 0, 'CONTROL: it fits');
  assert.equal(JSON.stringify(b.messages), JSON.stringify(a.messages), 'nothing reserved for a sentence that will not be shown');
});

// ── review of 7fb7212b ──────────────────────────────────────────────────────────────────────────────────────────────
const big = (h) => ({ iri: `w${h}`, from: `2026-12-25T0${h}:00:00.000Z`, to: `2026-12-25T0${h}:30:00.000Z`, turns: 10, at: `2026-12-25T0${h}:31:00.000Z`,
  state: 'written', text: '- ' + 'word '.repeat(700) + '(turn 1)', skipped: null, removed: null });

test('P9 THE ENTRIES SHARE IS A QUARTER OF THE ROOM THE WINDOW IS GIVEN, never of the page setting: 19 turns stay', () => {
  const rows = Array.from({ length: 19 }, (_, i) => row(i + 1, 'r'.repeat(760)));
  const budgetTokens = 5281;   // what a 12,000 page setting really leaves the conversation (review of 7fb7212b)
  const turns = chatWindow({ rows, posts: postsFor(19), budgetTokens: 100_000 }).tokens;
  assert.ok(turns < budgetTokens - 1000 && turns > budgetTokens / 2, `CONTROL: the turns (${turns}) fit with room, but not with a 3,000 block`);
  const shares = [];
  const builder = (afterCut, shareTokens) => { shares.push(shareTokens); return cutsBlock({ cuts: [big(1), big(2), big(3), big(4), big(5)], entriesSince: ON, shareTokens, afterCut }).text; };
  const w = chatWindow({ rows, posts: postsFor(19), cut: { id: 'https://scrumboard.local/model-call/call-0', at: '2026-12-25T09:59:00.000Z' }, budgetTokens, blockFor: builder });
  assert.ok(shares.length && shares.every((s) => s === Math.floor(budgetTokens / 4)), `the share handed to the builder: ${shares}`);
  assert.equal(w.shown, 19); assert.equal(w.dropped, 0);
  assert.ok(shares.every((s) => s <= 4000));
});

test('P9b TWO SUMMARIES AT FULL SIZE BOTH SHOW on a 60,000 page', () => {
  // at 4,000 for all of them, one summary at the most it may be left no room for the one before it
  const full = (h) => ({ ...big(h), text: `- ${'x'.repeat(4 * ENTRY_MAX_TOKENS - 20)} (turn 1)` });
  assert.ok(estimateTokens(full(1).text) >= ENTRY_MAX_TOKENS - 5 && estimateTokens(full(1).text) <= ENTRY_MAX_TOKENS, 'CONTROL: each is as large as one may be');
  const rows = Array.from({ length: 19 }, (_, i) => row(i + 1, 'r'.repeat(780)));
  const page = (budgetTokens) => { let share = null; const w = chatWindow({ rows, posts: postsFor(19), cut: { id: 'https://scrumboard.local/model-call/call-0', at: '2026-12-25T09:59:00.000Z' }, budgetTokens,
    blockFor: (afterCut, shareTokens) => { share = shareTokens; return cutsBlock({ cuts: [big(1), full(2), full(3)], entriesSince: ON, shareTokens, afterCut }).text; } }); return { share, text: w.messages[0].content, shown: w.shown }; };
  const wide = page(60_000);
  assert.equal(wide.share, 8000);
  for (const h of [2, 3]) assert.ok(wide.text.includes(`10 turns from 2026-12-25T0${h}:00:00.000Z`), `summary ${h} is shown`);
  assert.equal(wide.shown, 19, 'and no turn is pushed off');
  // the quarter still holds where the room is small
  assert.equal(page(20_000).share, 5000);
});

test('P10 A FRESH START HOLDS FOR ENTRIES: a cut whose turns all end at or before it gives nothing at all', () => {
  const fresh = '2026-12-25T03:00:00.000Z';
  const before = { ...big(1), text: '- BEFORE-THE-FRESH-START (turn 1)' };
  const edge = { ...big(2), to: fresh, text: '- ENDS-AT-THE-FRESH-START (turn 1)' };
  const after = { ...big(4), text: '- AFTER-THE-FRESH-START (turn 1)' };
  const waiting = { ...big(1), iri: 'p1', state: 'pending', text: null };
  const t = cutsBlock({ cuts: [waiting, before, edge, after], entriesSince: ON, shareTokens: 4000, afterCut: true, freshFrom: fresh, lost: 2 }).text;
  assert.doesNotMatch(t, /BEFORE-THE-FRESH-START|ENDS-AT-THE-FRESH-START|not written yet|older|never recorded/, t);
  assert.match(t, /AFTER-THE-FRESH-START/);
  // the runner hands the seat's fresh start to the builder
  const rows = Array.from({ length: 3 }, (_, i) => row(i + 1));
  const seen = [];
  chatWindow({ rows, posts: postsFor(3), freshFrom: fresh, cut: { id: 'x', at: '2026-12-25T09:00:00.000Z' }, budgetTokens: 3000, blockFor: (a, s, f) => { seen.push(f); return ''; } });
  assert.ok(seen.length && seen.every((f) => f === fresh), JSON.stringify(seen));
});

test('P11 THE RUNNER HANDS THE FRESH START TO THE BLOCK: guestOnce with a fresh start set shows no entry from before it', async () => {
  const fresh = '2026-12-25T10:00:00.000Z';
  const before = { ...big(1), from: '2026-12-25T09:10:00.000Z', to: '2026-12-25T09:40:00.000Z', at: '2026-12-25T09:41:00.000Z', text: '- BEFORE-THE-FRESH-START (turn 1)' };
  const after = { ...big(1), iri: 'w-after', from: at(1), to: at(2), at: at(3), text: '- AFTER-THE-FRESH-START (turn 1)' };
  const rows = Array.from({ length: 6 }, (_, i) => row(i + 3));
  const sent = [];
  const ledgerFile = path.join(os.tmpdir(), `p1438-fresh-${process.pid}.jsonl`);
  try {
    await guestOnce({ agent: { seatKey: 'pip', name: 'pip', residency: 'resident', toolGrants: [], deskCard: 9, chatBudgetTokens: 6000, chatFreshFrom: fresh, entriesSince: ON, model: { model: 'm', protocol: 'openai-completions' } },
      wake: { kind: 'mention', id: 'pNEW', author: 'ada', body: '@pip NEW', createdAt: '2026-12-25T11:00:00.000Z' }, memories: async () => [], post: async () => ({ id: 'r' }),
      callModel: async (_a, m) => { sent.push(m); return { text: 'ok', stopReason: 'stop', usage: null }; }, ledgerFile,
      chat: async () => ({ rows, posts: postsFor(9), record: { cuts: [before, after], lost: 0 } }) });
    const page = sent[0].map((m) => m.content).join('\n');
    assert.match(page, /AFTER-THE-FRESH-START/, 'CONTROL: the block is on the page');
    assert.doesNotMatch(page, /BEFORE-THE-FRESH-START/);
  } finally { fs.rmSync(ledgerFile, { force: true }); }
});

test('P12 THE MERGED RULE: a full block, 19 turns and one big lookup on 5,281 tokens: all 19 stay, inside the budget', () => {
  const body = (i) => `question ${i} ${'q'.repeat(190)}`;
  const rows = Array.from({ length: 19 }, (_, i) => row(i + 1, `reply ${i + 1} ${'r'.repeat(190)}`));
  rows[18] = { ...rows[18], toolHops: [{ id: 'big', name: 'search_all', arguments: { q: 'everything' }, ok: true, rowCount: 5 }], lookups: [{ index: 0, text: 'x'.repeat(12791), removed: null }] };
  const posts = Object.fromEntries(Array.from({ length: 19 }, (_, i) => [`p${i + 1}`, { id: `p${i + 1}`, author: 'ada', body: body(i + 1), createdAt: at(i + 1) }]));
  let blockTokens = 0; let blockText = '';
  const small = (h) => ({ ...big(h), text: '- ' + 'word '.repeat(120) + '(turn 1)' });   // about 150 tokens an entry, so the share fills
  const builder = (afterCut, shareTokens) => { blockText = cutsBlock({ cuts: [1, 2, 3, 4, 5, 6, 7, 8, 9].map(small), entriesSince: ON, shareTokens, afterCut }).text; blockTokens = estimateTokens(blockText); return blockText; };
  const w = chatWindow({ rows, posts, budgetTokens: 5281, lookupShareTokens: 3000, blockFor: builder });
  assert.ok(blockTokens > 1100 && /not shown here/.test(blockText), `CONTROL: the block is full to its share of 1,320, older entries held back (${blockTokens} tokens)`);
  assert.equal(w.shown, 19); assert.equal(w.dropped, 0);
  assert.ok(w.tokens + blockTokens <= 5281, `turns ${w.tokens} + block ${blockTokens} inside 5,281`);
  assert.match(w.messages[0].content, /10 turns from 2026-12-25T0/, 'the block opens the page');
});
