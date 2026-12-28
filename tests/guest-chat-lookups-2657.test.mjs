/**
 * #2657 — A KEPT LOOKUP IS HANDED BACK AT THE NEXT WAKE, inside the conversation's budget (core/guest-chat.mjs wakeUnit).
 *
 *   H1  a lookup whose text was kept: its tool turn carries the text, said to be from an earlier turn;
 *   H2  a lookup whose text is gone says which it was and why: kept N days, or a post it held was taken out;
 *       and still says an id used next may have come from it;
 *   H3  a lookup with nothing kept (no record of one) reads exactly as before;
 *   H4  the text is counted in the turn's tokens, so the window's cut accounts for it.
 *   H5  A FIXED SHARE PER TURN: one wake's handed-back text takes at most a quarter of the seat's page, shared across that
 *       wake's lookups. A wake with 12 full searches still shows on a 12,000 page, with the turn before it (without the
 *       share it empties the page). Each lookup that was cut says so and says to look it up again; the same wake reads the
 *       same at every later wake; a short lookup gives its unused share to the others.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wakeUnit, chatWindow, estimateTokens, lookupShareOf } from '../core/guest-chat.mjs';

const row = (lookups) => ({ id: 'https://scrumboard.local/model-call/abc', at: '2026-12-27T10:00:00Z', ok: true, producedPost: 'p1', postedText: 'my answer',
  wake: { kind: 'mention', messageId: 'm1' }, toolHops: [{ id: 'c1', name: 'card_get', arguments: { id: 7 }, ok: true, rowCount: 1 }, { id: 'c2', name: 'search_all', arguments: { q: 'x' }, ok: true, rowCount: 2 }],
  ...(lookups ? { lookups } : {}) });
const posts = { m1: { id: 'm1', author: 'bo', body: 'what is on card 7?', createdAt: '2026-12-27T09:59:00Z' } };
const tools = (u) => u.messages.filter((m) => m.role === 'tool').map((m) => m.content);

test('H1 a kept lookup carries its text', () => {
  const u = wakeUnit(row([{ index: 0, text: '{"rows":[{"id":7,"title":"plover"}]}', removed: null }]), posts);
  const [first] = tools(u);
  assert.match(first, /^\(From an earlier turn\. This is what the lookup returned then\.\)\n/);
  assert.match(first, /"title":"plover"/);
});

test('H2 a lookup whose text is gone says which, and why', () => {
  const u = wakeUnit(row([{ index: 0, text: null, removed: { because: 'expired', keepDays: 7 } }, { index: 1, text: null, removed: { because: 'post-taken-out' } }]), posts);
  const [a, b] = tools(u);
  assert.match(a, /kept for 7 days/);
  assert.match(b, /a post it held was taken out/);
  for (const t of [a, b]) assert.match(t, /may have come from it/);
});

test('H3 nothing kept reads exactly as before', () => {
  assert.deepEqual(tools(wakeUnit(row(null), posts)), tools(wakeUnit(row([]), posts)));
  assert.match(tools(wakeUnit(row(null), posts))[0], /The text isn't kept here/);
});

test('H4 the kept text is counted in the turn', () => {
  const big = 'x'.repeat(4000);
  assert.ok(wakeUnit(row([{ index: 0, text: big, removed: null }]), posts).tokens >= wakeUnit(row(null), posts).tokens + 900);
});

test('H5 one wake\'s lookups take at most a quarter of the page, and a big wake no longer empties it', () => {
  const PAGE = 12000;
  const share = lookupShareOf(PAGE);
  assert.equal(share, 3000);
  const search = (i) => `{"q":"wide question","results":[${'{"id":"x","title":"a long row of text"},'.repeat(300)}{"n":${i}}]}`;   // about 12.5 KB, as tonight's searches
  assert.ok(search(0).length > 12000);
  const hops = Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, name: 'search_all', arguments: { q: `q${i}` }, ok: true, rowCount: 300 }));
  const big = { id: 'https://scrumboard.local/model-call/big', at: '2026-12-27T11:00:00Z', ok: true, producedPost: 'p2', postedText: 'found it',
    wake: { kind: 'mention', messageId: 'm2' }, toolHops: hops, lookups: hops.map((_, i) => ({ index: i, text: search(i), removed: null })) };
  const before = row(null);
  const ps = { ...posts, m2: { id: 'm2', author: 'bo', body: 'look everything up', createdAt: '2026-12-27T10:59:00Z' } };
  // #2757 — without a share cap, over budget the older lookup text still leaves before any turn does: both turns stay
  const bare = chatWindow({ rows: [before, big], posts: ps, budgetTokens: PAGE });
  assert.equal(bare.shown, 2, 'lookup text leaves before any turn does');
  assert.ok(bare.tokens <= PAGE, `and the page fits: ${bare.tokens}`);
  const w = chatWindow({ rows: [before, big], posts: ps, budgetTokens: PAGE, lookupShareTokens: share });
  assert.equal(w.shown, 2, 'the big wake AND the turn before it');
  assert.ok(w.tokens <= PAGE);
  const handed = w.messages.filter((m) => m.role === 'tool' && /This is what the lookup returned then/.test(m.content));
  assert.equal(handed.length, 12);
  const text = handed.map((m) => m.content).join('');
  assert.ok(estimateTokens(text) <= share + 12 * 60, `the share holds (notes aside): ${estimateTokens(text)}`);
  for (const m of handed) assert.match(m.content, /cut to fit your page: .* look it up again if you need the rest/i);
  // the same wake reads the same at a later wake (only the share and the wake decide it)
  const again = chatWindow({ rows: [before, big, { ...before, id: 'https://scrumboard.local/model-call/later', at: '2026-12-27T12:00:00Z' }], posts: ps, budgetTokens: PAGE, lookupShareTokens: share });
  const pick = (x) => x.messages.filter((m) => m.role === 'tool').map((m) => m.content).filter((c) => /lookup returned then/.test(c));
  assert.deepEqual(pick(again), pick(w));
  // a short lookup is whole, and gives the rest of its share to the long one
  const two = { ...big, toolHops: hops.slice(0, 2), lookups: [{ index: 0, text: 'tiny', removed: null }, { index: 1, text: search(1), removed: null }] };
  const [a, b] = wakeUnit(two, ps, { lookupShareTokens: 1000 }).messages.filter((m) => m.role === 'tool').map((m) => m.content);
  assert.match(a, /\ntiny$/);
  assert.ok(b.length > 3900 && b.length < 4300, `the long one gets the rest of the share: ${b.length}`);
});
