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
  assert.match(block, /1 more spoke to you by name/);
  assert.match(block, /30 posts only named you.*not asks/i);
  assert.match(block, /since 2026-12-19T16:00:00\.000Z/); assert.match(block, /missed_list.*"kind": "asks"/);
  const none = buildMessages({ agent: WITH, wake: WAKE, changes: cut(ROWS.slice(), { posts: 120, cards: 60 }), chat: { messages: [] } });
  assert.ok(!none.some((m) => /Asked of you while you were away/.test(String(m.content))), 'no asks handed, no block');
  const empty = buildMessages({ agent: WITH, wake: WAKE, changes: cut(ROWS.slice(), { posts: 120, cards: 60 }), chat: { messages: [] }, asks: { window: { since: '2026-12-19T16:00:00.000Z' }, items: [], named: { count: 0 } } });
  assert.match(empty.find((m) => /Asked of you/.test(String(m.content))).content, /none/i, 'an empty list says it covered the dates and found none');
});
