/**
 * #2676 done-when 4, 5 and 7 — THE PAGE AFTER A GAP: what scrolled off, in what order, and how to look back.
 *
 *   P1  OFF IS TODAY: a seat that does not hold missed_list gets today's page, a cut list included: rows newest last in
 *       time order, today's cut line, and no mention of the lookup.
 *   P2  AFTER A GAP, FOR A SEAT THAT HOLDS THE LOOKUP: the list says it is cut and in what order, and puts what the room
 *       said and settled first (posts by people and seats, and decisions), then the board's own notices, then card moves,
 *       each part newest last; the cut line names the lookup with the call filled in (`before` the oldest post shown).
 *   P3  NO GAP, NO CHANGE (done-when 7): a seat that holds the lookup but whose list was not cut gets exactly the page a
 *       seat without it gets.
 *   P4  THE ASKS ON THE PAGE (done-when 2): every addressed ask (a person, an @, a talk, a blocker) one line each; of those
 *       spoken to by name, the newest ten, never one already shown in full on this page, and the rest counted; the posts
 *       that only named the seat counted and never called asks; the dates covered and the call for older ones. Before
 *       "what changed", and nothing at all when the runner hands no asks.
 *
 * Synthetic seats only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMessages } from '../core/guest-loop.mjs';
import { keepTotals } from '../core/guest-chat.mjs';

const AGENT = { seatKey: 'pip', name: 'pip', residency: 'resident', toolGrants: ['card_get'], chatBudgetTokens: 8000 };
const WITH = { ...AGENT, toolGrants: ['card_get', 'missed_list'] };
const WAKE = { kind: 'mention', id: 'pNEW', author: 'ada', body: '@pip are you back?', createdAt: '2026-12-26T16:00:00.000Z' };
const at = (m) => `2026-12-26T15:${String(m).padStart(2, '0')}:00.000Z`;
const ROWS = [
  { kind: 'card', op: 'update', id: 'c1', shortId: 41, title: 'a card moved', by: 'bo', at: at(1) },
  { kind: 'conversation', op: 'post', id: 'b1', title: '🔔 bo claimed #41', by: 'board', at: at(2) },
  { kind: 'conversation', op: 'post', id: 'p1', title: 'what the room said first', by: 'ada', at: at(3) },
  { kind: 'decision', op: 'create', id: 'd1', title: 'we ship on Fridays', by: 'bo', at: at(4) },
  { kind: 'card', op: 'update', id: 'c2', shortId: 42, title: 'another card moved', by: 'ada', at: at(5) },
  { kind: 'conversation', op: 'post', id: 'p2', title: 'what the room said last', by: 'bo', at: at(6) },
  { kind: 'conversation', op: 'post', id: 'b2', title: '🔔 ada released #42', by: 'board', at: at(7) },
];
const cut = (rows, totals) => keepTotals(rows, rows.slice(), { totals, truncated: { posts: true, cards: true } });
const news = (msgs) => msgs.find((m) => /What changed on the board (recently|while you were away)/.test(String(m.content)))?.content ?? '';
const order = (text) => [...text.matchAll(/^- \S+ \S+ \S+ (#?\w+)/gm)].map((m) => m[1]);

test('P1 off is today: without the lookup, a cut list is in time order with today\'s line and no word of the lookup', () => {
  const page = news(buildMessages({ agent: AGENT, wake: WAKE, changes: cut(ROWS.slice(), { posts: 120, cards: 60 }), chat: { messages: [] } }));
  assert.deepEqual(order(page), ['#41', 'b1', 'p1', 'd1', '#42', 'p2', 'b2'], 'newest last, in time order');
  assert.match(page, /bounded, newest last/);
  assert.match(page, /Left out of this list to keep it short: 116 of 120 posts and 57 of 60 card changes/);
  assert.doesNotMatch(page, /missed_list/);
});

test('P2 after a gap, with the lookup: the room first, the board\'s notices second, card moves last; the line names the call', () => {
  const page = news(buildMessages({ agent: WITH, wake: WAKE, changes: cut(ROWS.slice(), { posts: 120, cards: 60 }), chat: { messages: [] } }));
  assert.deepEqual(order(page), ['p1', 'd1', 'p2', 'b1', 'b2', '#41', '#42'], 'what the room said and settled, then the board, then card moves; each part newest last');
  assert.match(page, /what people and seats said and decided first, then the board's own notices, then card moves/i, 'the list says its order');
  assert.match(page, /116 of 120 posts and 57 of 60 card changes/, 'how much scrolled off, by kind');
  assert.match(page, /missed_list/);
  assert.match(page, /"before": "2026-12-26T15:02:00\.000Z"/, "the call filled in: before the oldest post shown, a board notice included (the default list has them)");
  assert.match(page, /"kind": "decisions"/); assert.match(page, /"kind": "cards"/);
});

test('P3 no gap, no change: a seat holding the lookup whose list was not cut gets the page a seat without it gets', () => {
  const plain = (agent) => buildMessages({ agent, wake: WAKE, changes: ROWS.slice(), chat: { messages: [] } }).map((m) => m.content);
  const a = plain(AGENT); const b = plain(WITH);
  assert.deepEqual(news(b.map((content) => ({ content }))), news(a.map((content) => ({ content }))), 'the news block is byte for byte the same');
  assert.doesNotMatch(news(b.map((content) => ({ content }))), /missed_list/);
});

test('P4 the asks: every addressed one listed, the newest ten spoken-to (none already shown in full), the rest counted, named only counted', () => {
  const t = (h) => `2026-12-26T${String(h).padStart(2, '0')}:00:00.000Z`;
  const ask = (id, h, tier, extra = {}) => ({ id, at: t(h), author: 'bo', why: tier === 'spoken' ? 'spoke to you by name' : 'mentions you', tier, onCard: false, about: `about ${id}`, status: 'waiting', afterIt: "can't tell", ...extra });
  const spoken = Array.from({ length: 12 }, (_, i) => ask(`s${i}`, i + 1, 'spoken'));
  spoken[11] = { ...spoken[11], id: WAKE.id };   // the newest one is the message this page shows in full
  const asks = {
    window: { since: '2026-12-19T16:00:00.000Z' },
    items: [ask('m1', 0, 'addressed'), { id: '#41', at: t(0), author: null, why: 'open blocker', tier: 'addressed', onCard: true, about: 'open witness blocker: is it better?', status: 'open', afterIt: "can't tell", open: 'card_get with shortId 41' }, ...spoken],
    named: { count: 30 }, more: false, next: null,
  };
  const msgs = buildMessages({ agent: WITH, wake: WAKE, changes: cut(ROWS.slice(), { posts: 120, cards: 60 }), chat: { messages: [] }, asks });
  const i = msgs.findIndex((m) => /Asked of you while you were away/.test(String(m.content)));
  assert.ok(i >= 0, 'the asks have their own block');
  const whole = String(msgs[i].content);
  const from = whole.indexOf('Asked of you while you were away');
  const changedAt = whole.indexOf('What changed on the board while you were away');
  assert.ok(changedAt > from, 'before what changed, on the same page');
  const block = whole.slice(from, changedAt);
  assert.match(block, /m1/); assert.match(block, /#41.*open witness blocker/); assert.match(block, /card_get with shortId 41/);
  const listed = spoken.filter((x) => x.id !== WAKE.id).slice(-10).map((x) => x.id);
  for (const id of listed) assert.match(block, new RegExp(`\\b${id}\\b`), `${id}: one of the newest ten`);
  assert.doesNotMatch(block, /\bs0\b/, 'the oldest spoken-to is counted, not listed');
  assert.doesNotMatch(block, new RegExp(WAKE.id), 'never a line for a post this page shows in full');
  assert.match(block, /1 more is not listed here \(1 of them spoke to you by name/);
  assert.match(block, /30 posts only named you.*not asks/i);
  assert.match(block, /since 2026-12-19T16:00:00\.000Z/); assert.match(block, /missed_list.*"kind": "asks"/);
  const none = buildMessages({ agent: WITH, wake: WAKE, changes: cut(ROWS.slice(), { posts: 120, cards: 60 }), chat: { messages: [] } });
  assert.ok(!none.some((m) => /Asked of you while you were away/.test(String(m.content))), 'no asks handed, no block');
  const empty = buildMessages({ agent: WITH, wake: WAKE, changes: cut(ROWS.slice(), { posts: 120, cards: 60 }), chat: { messages: [] }, asks: { window: { since: '2026-12-19T16:00:00.000Z' }, items: [], named: { count: 0 } } });
  assert.match(empty.find((m) => /Asked of you/.test(String(m.content))).content, /none/i, 'an empty list says it covered the dates and found none');
});

// #2676 review (live: one guest's week came to 219 lines, about 14,000 tokens on an 8,000-token page)
test('P5 the asks block fits a quarter of the page: blockers and mentions first, the rest counted with the call', () => {
  const small = { ...WITH, chatBudgetTokens: 2000 };   // a quarter is 500 tokens
  const long = 'x'.repeat(150);
  const items = [
    ...Array.from({ length: 40 }, (_, k) => ({ id: `h${k}`, at: `2026-12-25T${String(k % 24).padStart(2, '0')}:00:00.000Z`, author: 'ada', why: 'from a person', tier: 'addressed', about: long, status: 'waiting' })),
    { id: 'm1', at: '2026-12-25T23:00:00.000Z', author: 'bo', why: 'mentions you', tier: 'addressed', about: long, status: 'waiting' },
    { id: '#41', at: '2026-12-25T23:30:00.000Z', author: null, why: 'open blocker', tier: 'addressed', about: long, status: 'open', open: 'card_get with shortId 41' },
  ];
  const msgs = buildMessages({ agent: small, wake: WAKE, changes: cut(ROWS.slice(), { posts: 120, cards: 60 }), chat: { messages: [] }, asks: { window: { since: '2026-12-19T16:00:00.000Z' }, items, named: { count: 0 } } });
  const whole = String(msgs.find((m) => /Asked of you while you were away/.test(String(m.content)))?.content ?? '');
  const block = whole.slice(whole.indexOf('Asked of you while you were away'), whole.indexOf('What changed on the board while you were away'));
  assert.ok(Math.ceil(block.length / 4) <= 500 + 80, `the block stays near a quarter of the page (${block.length} chars)`);
  assert.match(block, /#41/, 'the blocker is on the page'); assert.match(block, /\bm1\b/, 'the mention is on the page');
  assert.ok(block.indexOf('#41') < block.indexOf('h0') || !/\bh0\b/.test(block), 'blockers and mentions before the rest');
  assert.match(block, /42 unanswered/, 'the count is all of them');
  assert.match(block, /\d+ more (are|is) not listed here.*missed_list/, 'what did not fit is counted, with the call');
});

test('P6 the page leaves off what the guest already had: an ask shown on an earlier turn, and a room post never sent as a delivery from before its last finished turn', () => {
  const t = (h) => `2026-12-26T${String(h).padStart(2, '0')}:00:00.000Z`;
  const items = [
    { id: 'shown1', at: t(1), author: 'ada', why: 'from a person', tier: 'addressed', about: 'seen', status: 'shown on an earlier turn' },
    { id: 'counted1', at: t(2), author: 'ada', why: 'from a person', tier: 'addressed', about: 'only counted', status: 'counted on an earlier turn, not shown' },
    { id: 'old1', at: t(3), author: 'ada', why: 'from a person', tier: 'addressed', about: 'before the last turn', status: 'not sent to you as a delivery' },
    { id: 'new1', at: t(9), author: 'ada', why: 'from a person', tier: 'addressed', about: 'after the last turn', status: 'not sent to you as a delivery' },
  ];
  const msgs = buildMessages({ agent: WITH, wake: WAKE, changes: cut(ROWS.slice(), { posts: 120, cards: 60 }), chat: { messages: [] }, asks: { window: { since: t(0) }, lastTurnAt: t(5), items, named: { count: 0 } } });
  const whole = String(msgs.find((m) => /Asked of you while you were away/.test(String(m.content)))?.content ?? '');
  const block = whole.slice(whole.indexOf('Asked of you while you were away'), whole.indexOf('What changed on the board while you were away'));
  assert.doesNotMatch(block, /shown1/, 'shown to the guest before: not an unanswered line');
  assert.match(block, /counted1/, 'only counted before: the guest never saw it, so it stays');
  assert.doesNotMatch(block, /old1/, 'never sent as a delivery and older than the last finished turn: left to the lookup');
  assert.match(block, /new1/);
  assert.match(block, /2 unanswered/, 'the count is what the page calls unanswered');
  assert.match(block, /1 shown to you on an earlier turn/); assert.match(block, /1 from before your last turn/);
});

// ── the turn: guestOnce reads the asks only after a gap, puts them on the page, and records which it listed ──
import { guestOnce } from '../core/guest-loop.mjs';
import fsT from 'node:fs'; import osT from 'node:os'; import pathT from 'node:path';
const MODEL = { model: 'm', protocol: 'openai-completions', baseUrl: 'http://provider.test' };
async function turn({ agent, changes, asks, chat = undefined, wake = WAKE }) {
  let prompt = ''; const rows = []; let asked = 0;
  const ldir = fsT.mkdtempSync(pathT.join(osT.tmpdir(), 'mp2676-'));
  try {
    await guestOnce({
      agent: { ...agent, systemPrompt: 'answer', model: MODEL }, wake, changes: () => changes, ...(chat ? { chat } : {}),
      ...(asks === undefined ? {} : { asks: async (seat) => { asked += 1; assert.equal(seat, 'pip'); if (asks instanceof Error) throw asks; return asks; } }),
      callModel: async (_m, messages) => { prompt = messages.map((x) => x.content).join('\n'); return { text: 'ok', stopReason: 'stop', usage: null }; },
      post: async () => ({ id: 'x' }), ledgerSink: async (row) => { rows.push(row); return { id: 'row' }; }, ledgerFile: pathT.join(ldir, 'l.jsonl'),
    });
  } finally { fsT.rmSync(ldir, { recursive: true, force: true }); }
  return { prompt, row: rows.at(-1), asked };
}
const ASKS = { window: { since: '2026-12-19T16:00:00.000Z' }, items: [{ id: 'a1', at: '2026-12-26T10:00:00.000Z', author: 'ada', why: 'from a person', tier: 'addressed', about: 'can you look?', status: 'waiting' }], named: { count: 0 } };

test('G1 after a gap, a seat holding the lookup: the asks are read, put on the page, and the turn records the ids it listed', async () => {
  const { prompt, row, asked } = await turn({ agent: WITH, changes: cut(ROWS.slice(), { posts: 120, cards: 60 }), asks: ASKS });
  assert.equal(asked, 1);
  assert.match(prompt, /Asked of you while you were away[^\n]*: 1 unanswered/); assert.match(prompt, /a1: can you look\?/);
  assert.deepEqual(row.wake.asksListed, ['a1'], 'the record names what got a line');
});

test('G2 no gap, or no lookup: the asks are never read and the record lists none', async () => {
  for (const [agent, changes] of [[WITH, ROWS.slice()], [AGENT, cut(ROWS.slice(), { posts: 120, cards: 60 })]]) {
    const { prompt, row, asked } = await turn({ agent, changes, asks: ASKS });
    assert.equal(asked, 0, 'not read: most wakes have no gap and should not pay for it');
    assert.doesNotMatch(prompt, /Asked of you/); assert.ok(!('asksListed' in row.wake));
  }
});

test('G3 an unreadable asks read is said on the page, never shown as none, and records nothing listed', async () => {
  const { prompt, row } = await turn({ agent: WITH, changes: cut(ROWS.slice(), { posts: 120, cards: 60 }), asks: new Error('board down') });
  assert.match(prompt, /your asks could not be read this wake\. This is not evidence that nobody asked you anything/);
  assert.ok(!('asksListed' in row.wake));
});

test('P7 a guest with the conversation off still gets its asks listed (the quarter is of the smallest page, 8,000)', () => {
  const noChat = { seatKey: 'pip', name: 'pip', residency: 'resident', toolGrants: ['card_get', 'missed_list'] };
  const items = [{ id: 'a1', at: '2026-12-26T10:00:00.000Z', author: 'ada', why: 'from a person', tier: 'addressed', about: 'can you look?', status: 'waiting' }];
  const msgs = buildMessages({ agent: noChat, wake: WAKE, changes: cut(ROWS.slice(), { posts: 120, cards: 60 }), asks: { window: { since: '2026-12-19T16:00:00.000Z' }, items, named: { count: 0 } } });
  const whole = String(msgs.find((m) => /Asked of you while you were away/.test(String(m.content)))?.content ?? '');
  assert.match(whole, /a1: can you look\?/, 'listed, not only counted');
  assert.doesNotMatch(whole, /1 more is not listed/);
});

// #2676 review — every call the page tells a guest to make must pass the tool's own published schema: a model that
// keeps to the allowed values would otherwise never make it ("asks" was missing from the catalog's enum)
import { BOARD_TOOLS } from '../core/board-tools.mjs';
test('P8 every missed_list call the page writes out passes the tool\'s own schema', () => {
  const schema = BOARD_TOOLS.find((t) => (t.function?.name ?? t.name) === 'missed_list');
  const params = (schema.function ?? schema).parameters;
  const asks = { window: { since: '2026-12-19T16:00:00.000Z' }, items: [{ id: 'a1', at: '2026-12-26T10:00:00.000Z', author: 'ada', why: 'from a person', tier: 'addressed', about: 'x', status: 'waiting' }], named: { count: 3 } };
  const page = buildMessages({ agent: WITH, wake: WAKE, changes: cut(ROWS.slice(), { posts: 120, cards: 60 }), chat: { messages: [] }, asks }).map((m) => String(m.content)).join('\n');
  const calls = [...page.matchAll(/\{"[a-z]+": "[^"]*"(?:, "[a-z]+": "[^"]*")*\}/g)].map((m) => JSON.parse(m[0]));
  assert.ok(calls.length >= 4, `the page names its calls (${calls.length})`);
  assert.ok(calls.some((c) => c.kind === 'asks'), 'including the asks call');
  for (const c of calls) {
    for (const [k, v] of Object.entries(c)) {
      const p = params.properties[k];
      assert.ok(p, `${JSON.stringify(c)}: "${k}" is a parameter of missed_list`);
      assert.equal(typeof v, p.type, `${JSON.stringify(c)}: "${k}" is a ${p.type}`);
      if (p.enum) assert.ok(p.enum.includes(v), `${JSON.stringify(c)}: "${v}" is one of ${JSON.stringify(p.enum)}`);
    }
  }
});

test('G4 an artifact-only guest is never shown the asks, so they are never read and never recorded as listed', async () => {
  const { prompt, row, asked } = await turn({ agent: { ...WITH, contextPolicy: 'artifact-only' }, changes: cut(ROWS.slice(), { posts: 120, cards: 60 }), asks: ASKS });
  assert.equal(asked, 0);
  assert.doesNotMatch(prompt, /Asked of you/);
  assert.ok(!('asksListed' in row.wake), 'nothing it did not see is recorded as listed');
});

// the floors: on a tight page the 5 rows and 3 asks may run over the news quarter; then the earlier turns make room
test('G5 a tight page after a gap: at least 5 rows of what changed and 3 asks, and the whole page inside its budget (the earlier turns make room)', async () => {
  const budget = 3000;
  const long = 'x'.repeat(400);
  const many = Array.from({ length: 30 }, (_, k) => ({ kind: 'conversation', op: 'post', id: `c${k}`, title: `room post ${k} ${long.slice(0, 100)}`, by: 'bo', at: `2026-12-26T14:${String(k).padStart(2, '0')}:00.000Z` }));
  const asks = { window: { since: '2026-12-19T16:00:00.000Z' }, named: { count: 0 },
    items: Array.from({ length: 12 }, (_, k) => ({ id: `q${k}`, at: `2026-12-26T1${k % 10}:00:00.000Z`, author: 'ada', why: 'mentions you', tier: 'addressed', about: `ask ${k} ${long.slice(0, 150)}`, status: 'waiting' })) };
  // many short earlier turns: the conversation fills its budget closely, so a reserve that undercounts the news shows as an overrun
  const hist = Array.from({ length: 59 }, (_, k) => k + 1);
  const chat = async () => ({
    rows: hist.slice().reverse().map((n) => ({ id: `https://scrumboard.local/model-call/call-${n}`, agent: 'pip', ok: true, at: `2026-12-25T10:${String(n).padStart(2, '0')}:00.000Z`, wake: { kind: 'mention', messageId: `p${n}` }, producedPost: `r${n}`, postedText: `reply ${n} ${long.slice(0, 60)}`, toolHops: [] })),
    posts: Object.fromEntries(hist.map((n) => [`p${n}`, { id: `p${n}`, author: 'ada', body: `@pip question ${n} ${long.slice(0, 60)}`, createdAt: `2026-12-25T10:${String(n).padStart(2, '0')}:00.000Z` }])),
  });
  // the message that woke it is long: what is always on the page takes most of the news quarter, so the floors bind
  const wake = { ...WAKE, body: `@pip are you back? ${'here is the whole context of what I need from you. '.repeat(80)}` };
  const { prompt, row } = await turn({ agent: { ...WITH, chatBudgetTokens: budget }, changes: cut(many, { posts: 300, cards: 60 }), asks, chat, wake });
  const from = prompt.indexOf('What changed on the board while you were away');
  assert.ok(from >= 0, 'what changed is on the page');
  const rowsShown = prompt.slice(from).split('\n').filter((l) => /^- \S+ conversation post c\d+/.test(l)).length;
  assert.ok(rowsShown >= 5, `at least 5 rows (${rowsShown})`);
  assert.ok(row.wake.asksListed.length >= 3, `at least 3 asks (${row.wake.asksListed.length})`);
  assert.ok(row.chat.pageTokens <= budget, `inside the budget, tools included (${row.chat.pageTokens} of ${budget})`);
  assert.ok(row.chat.dropped >= 1, `the earlier turns made room (${row.chat.dropped} dropped)`);
});

test('P9 a list trimmed to nothing still names the lookup, with the call, for a seat that holds it (and not for one that does not)', () => {
  const none = keepTotals(ROWS.slice(), [], { totals: { posts: 120, cards: 60 }, truncated: { posts: true, cards: true } });
  const text = (agent) => buildMessages({ agent, wake: WAKE, changes: none, chat: { messages: [] } }).map((m) => String(m.content)).join('\n');
  const withIt = text(WITH);
  const line = (t) => t.split('\n').find((l) => l.startsWith('What changed on the board recently: (Left out of this list')) ?? '';
  assert.ok(line(withIt), 'the trimmed-to-nothing line is there');
  assert.match(line(withIt), /call missed_list/, `the call is named on that line though no rows are left: ${line(withIt)}`);
  assert.doesNotMatch(line(text(AGENT)), /missed_list/, 'a seat without the lookup is not told of it');
});
