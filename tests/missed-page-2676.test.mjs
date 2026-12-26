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
