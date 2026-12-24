/**
 * #2616 — the commons search box, as a person uses it. The real `mountConversationView` runs in jsdom with a fake fetch.
 *
 *   B1 ONE SEARCH PER PAUSE: quick typing asks the server once, for the whole word.
 *   B2 CANCEL: typing again while a search is out aborts the older request's signal, and its late answer changes nothing.
 *   B3 OLDEST FIRST: while searching, a button switches to the oldest matches; the request says order=oldest, the first
 *      result shown is the oldest match, the header says it shows the oldest, and the button switches back.
 *   B4 FAILED, THEN RETRY: a failed search says so in plain words and offers a "Try again" button; pressing it searches
 *      again, and a success shows the results.
 *   B5 URL: conversationsUrl carries order=oldest only when asked.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { mountConversationView, conversationsUrl } from '../core/conversation-view.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 1000, step = 2) => {
  const end = performance.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (performance.now() > end) return v; await sleep(step); }
};
const json = (body, { status = 200, total } = {}) => ({
  ok: status >= 200 && status < 300, status, json: async () => body,
  headers: { get: (k) => (String(k).toLowerCase() === 'x-total-count' && total != null ? String(total) : null) },
});
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const post = (id, body, n) => ({ id, body, author: 'ada', attachedTo: null, createdAt: `2026-06-0${n}T00:00:00.000Z`, mentions: [], postSeq: n });

function mount(handler) {
  const dom = new JSDOM('<!doctype html><html><body><div id="mount"></div></body></html>', { pretendToBeVisual: true });
  const doc = dom.window.document;
  const calls = [];
  const h = { dom, doc, calls, handler };
  h.view = mountConversationView({
    mount: doc.getElementById('mount'), actors: ['ada'], searchDebounceMs: 10,
    fetchImpl: (url, init) => { const c = { url: String(url), signal: init && init.signal }; calls.push(c); return h.handler(c); },
  });
  h.type = (text) => { const s = doc.querySelector('.cv-search'); s.value = text; s.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
  h.searches = () => calls.filter((c) => c.url.includes('q='));
  h.head = () => doc.querySelector('.cv-search-head')?.textContent ?? null;
  h.shown = () => [...doc.querySelectorAll('.cv-result .cv-msg')].map((e) => e.dataset.id);
  h.destroy = () => { try { h.view.destroy(); } catch { /* gone */ } try { dom.window.close(); } catch { /* gone */ } };
  return h;
}
const plain = (c) => (c.url.includes('/api/reactions') ? json({ enabled: false, reactions: {}, top: [] }) : null);

test('B1 ONE SEARCH PER PAUSE: quick typing asks the server once, for the whole word', async () => {
  const h = mount(async (c) => plain(c) ?? json(c.url.includes('q=') ? [post('p1', 'a pickle', 1)] : [], { total: 1 }));
  try {
    for (const t of ['p', 'pi', 'pic', 'pick', 'pickle']) h.type(t);
    await until(() => h.head()?.includes('match'));
    assert.equal(h.searches().length, 1, h.searches().map((c) => c.url).join(' '));
    assert.ok(h.searches()[0].url.includes('q=pickle'));
  } finally { h.destroy(); }
});

test('B2 CANCEL: typing again while a search is out aborts the older request, and its late answer changes nothing', async () => {
  const first = deferred();
  const h = mount(async (c) => {
    if (plain(c)) return plain(c);
    if (c.url.includes('q=pic&') || c.url.endsWith('q=pic')) return first.promise;
    if (c.url.includes('q=pickle')) return json([post('p2', 'the pickle jar', 2)], { total: 1 });
    return json([]);
  });
  try {
    h.type('pic');
    await until(() => h.searches().length === 1);
    assert.equal(h.searches().length, 1, 'CONTROL: the first search is out');
    const older = h.searches()[0];
    assert.ok(older.signal, 'the search request carries an AbortSignal');
    assert.equal(older.signal.aborted, false);
    h.type('pickle');
    await until(() => h.searches().length === 2 && h.head()?.includes('match'));
    assert.equal(older.signal.aborted, true, 'the older search was cancelled when the newer one started');
    first.resolve(json([post('p9', 'stale pic answer', 9)], { total: 1 }));
    await sleep(20);
    assert.deepEqual(h.shown(), ['p2'], 'the late answer for the older word changes nothing');
  } finally { h.destroy(); }
});

test('B3 OLDEST FIRST: a button switches to the oldest matches and back', async () => {
  const newest = [post('p3', 'pickle three', 3), post('p4', 'pickle four', 4)];
  const oldest = [post('p1', 'pickle one', 1), post('p2', 'pickle two', 2)];
  const h = mount(async (c) => plain(c) ?? json(c.url.includes('order=oldest') ? oldest : c.url.includes('q=') ? newest : [], { total: 4 }));
  try {
    h.type('pickle');
    await until(() => h.head()?.includes('match'));
    assert.deepEqual(h.shown(), ['p3', 'p4'], 'CONTROL: newest matches by default');
    assert.match(h.head(), /most recent/);
    const btn = h.doc.querySelector('.cv-search-order');
    assert.ok(btn, 'a button to change the order is shown while searching');
    assert.match(btn.textContent, /oldest/i);
    btn.click();
    await until(() => h.shown()[0] === 'p1');
    const last = h.searches().at(-1);
    assert.ok(last.url.includes('order=oldest') && last.url.includes('q=pickle'), last.url);
    assert.deepEqual(h.shown(), ['p1', 'p2'], 'the first result shown is the oldest match');
    assert.match(h.head(), /oldest/, h.head());
    assert.match(h.doc.querySelector('.cv-search-order').textContent, /newest/i, 'the button now switches back');
    h.doc.querySelector('.cv-search-order').click();
    await until(() => h.shown()[0] === 'p3');
    assert.ok(!h.searches().at(-1).url.includes('order=oldest'));
  } finally { h.destroy(); }
});

test('B4 FAILED, THEN RETRY: a failed search says so plainly and "Try again" searches again', async () => {
  let fail = true;
  const h = mount(async (c) => {
    if (plain(c)) return plain(c);
    if (!c.url.includes('q=')) return json([]);
    return fail ? json({ error: 'the graph could not be read: timeout' }, { status: 503 }) : json([post('p5', 'pickle five', 5)], { total: 1 });
  });
  try {
    h.type('pickle');
    await until(() => h.doc.querySelector('.cv-search-failed'));
    assert.match(h.head(), /couldn't search/i, h.head());
    assert.doesNotMatch(h.head(), /No matches in the commons/);
    const retry = h.doc.querySelector('.cv-search-retry');
    assert.ok(retry, 'a "Try again" button is offered');
    assert.match(retry.textContent, /try again/i);
    const before = h.searches().length;
    fail = false;
    retry.click();
    await until(() => h.shown()[0] === 'p5');
    assert.equal(h.searches().length, before + 1, 'one new search');
    assert.ok(!h.doc.querySelector('.cv-search-failed'));
    assert.deepEqual(h.shown(), ['p5']);
  } finally { h.destroy(); }
});

test('B5 URL: conversationsUrl carries order=oldest only when asked', () => {
  assert.ok(conversationsUrl({ q: 'x', limit: 5, order: 'oldest' }).includes('order=oldest'));
  assert.ok(!conversationsUrl({ q: 'x', limit: 5 }).includes('order='));
});
