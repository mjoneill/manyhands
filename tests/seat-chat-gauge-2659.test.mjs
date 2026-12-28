/**
 * #2659 — A GUEST SEAT'S CHAT GAUGE says what the page is built to, warns that a little over is normal,
 * and compares against the model's own limit only when the board knows it.
 *
 *   G1  over target, unknown limit: the page target is stated as "about", the rough-count line is there,
 *       the model limit is said to be unrecorded, percent/bar are capped at 100.
 *   G2  over target, known limit: the limit is named, and percent and bar are against that limit.
 *   G3  under target: against the model limit when known, otherwise against the target; no rough-count line.
 *   G4  estimated size: "about ... estimated" is kept, along with the "earlier turns took about ..." half.
 *   G5  no page budget: no gauge bar or label, just the "can see back to" line as before.
 *   G6  the wire: /api/agents?seat= carries the followed registered model's recorded contextWindow in
 *       modelContextWindow, and null when the seat follows none, its model records none, or the model is inline.
 *
 * Made-up seats ada and bo only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatView } from '../core/seat-chat-view.mjs';
import { renderGauge } from '../core/seat-chat-render.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const AT = '2026-12-27T10:00:00.000Z';
const row = (extra = {}) => ({
  id: 'https://scrumboard.local/model-call/gauge-1', agent: 'ada', ok: true, at: AT,
  wake: { kind: 'mention', messageId: 'p1' }, producedPost: 'r1', postedText: 'my reply', toolHops: [],
  ...extra,
});
const posts = { p1: { id: 'p1', author: 'bo', body: 'how full is the page?', createdAt: AT } };

function fakeDoc() {
  const doc = { htmlWrites: 0 };
  doc.createElement = (tag) => {
    const n = { tagName: tag, children: [], className: '', dataset: {}, style: {}, _text: '' };
    Object.defineProperty(n, 'textContent', { get() { return n._text + n.children.map((c) => c.textContent).join(''); }, set(v) { n._text = String(v); n.children = []; } });
    Object.defineProperty(n, 'innerHTML', { get() { return ''; }, set() { doc.htmlWrites++; throw new Error('innerHTML written'); } });
    n.insertAdjacentHTML = () => { doc.htmlWrites++; throw new Error('insertAdjacentHTML'); };
    n.append = (...cs) => { n.children.push(...cs); };
    n.setAttribute = () => {};
    return n;
  };
  return doc;
}
const textOf = (n) => n.textContent;
const findClass = (n, cls) => {
  if (String(n.className || '').split(/\s+/).includes(cls)) return n;
  for (const c of n.children || []) { const f = findClass(c, cls); if (f) return f; }
  return null;
};
const gaugeOf = (view, name = 'Ada') => renderGauge(fakeDoc(), view, { name });
const labelOf = (g) => textOf(findClass(g, 'sc-barlabel'));
const barWidth = (g) => findClass(g, 'sc-bar').children[0].style.width;

test('G1 over target with unknown limit: target stated as about, rough count note, no percent over 100, bar capped full', () => {
  const v = chatView({ rows: [row({ tokensIn: 12906, modelCalls: 1 })], posts, agent: { seatKey: 'ada', name: 'Ada', chatBudgetTokens: 12000 } });
  assert.equal(v.fullness.pageTokens, 12906);
  assert.equal(v.fullness.budget, 12000);
  assert.equal(v.fullness.contextWindow, null);
  assert.equal(v.fullness.pct, 100);
  const g = gaugeOf(v);
  assert.equal(labelOf(g),
    "newest wake: 12,906 tokens; the page is built to about 12,000 (a rough count, so a little over is normal); this model's own limit isn't on record");
  assert.doesNotMatch(labelOf(g), /108%/);
  assert.equal(barWidth(g), '100%');
});

test('G2 over target with known limit: limit named, percent and bar against the model limit', () => {
  const v = chatView({ rows: [row({ tokensIn: 12906, modelCalls: 1 })], posts, agent: { seatKey: 'ada', name: 'Ada', chatBudgetTokens: 12000, modelContextWindow: 32768 } });
  assert.equal(v.fullness.contextWindow, 32768);
  assert.equal(v.fullness.pct, 39);
  const g = gaugeOf(v);
  assert.equal(labelOf(g),
    'newest wake: 12,906 tokens; the page is built to about 12,000 (a rough count, so a little over is normal); this model can take 32,768 (39%)');
  assert.doesNotMatch(labelOf(g), /108%/);
  assert.equal(barWidth(g), '39%');
});

test('G3 under target: no rough-count note; limit is used when known, target otherwise', () => {
  const known = chatView({
    rows: [row({ tokensIn: 6000, modelCalls: 1, chat: { state: 'read', shown: 0, dropped: 0, tokens: 812, historyBudget: 4100, pageTokens: 6000 } })],
    posts, agent: { seatKey: 'ada', name: 'Ada', chatBudgetTokens: 12000, modelContextWindow: 32768 },
  });
  assert.equal(known.fullness.pct, 18);
  const kg = gaugeOf(known);
  assert.equal(labelOf(kg),
    'newest wake: 6,000 tokens; the page is built to about 12,000; this model can take 32,768 (18%); earlier turns took about 812 of the 4,100 they had room for');
  assert.doesNotMatch(labelOf(kg), /rough count/);
  assert.equal(barWidth(kg), '18%');

  const unknown = chatView({
    rows: [row({ tokensIn: 6000, modelCalls: 1 })], posts, agent: { seatKey: 'ada', name: 'Ada', chatBudgetTokens: 12000 },
  });
  assert.equal(unknown.fullness.pct, 50);
  const ug = gaugeOf(unknown);
  assert.equal(labelOf(ug), "newest wake: 6,000 tokens; the page is built to about 12,000; this model's own limit isn't on record");
  assert.doesNotMatch(labelOf(ug), /rough count/);
  assert.equal(barWidth(ug), '50%');
});

test('G4 estimated size keeps "about ... estimated" and the earlier-turns half', () => {
  const v = chatView({
    rows: [row({ tokensIn: 52000, modelCalls: 3, chat: { state: 'read', shown: 0, dropped: 0, tokens: 812, historyBudget: 4100, pageTokens: 14000 } })],
    posts, agent: { seatKey: 'ada', name: 'Ada', chatBudgetTokens: 12000, modelContextWindow: 32768 },
  });
  assert.equal(v.fullness.pageTokens, 14000);
  assert.equal(v.fullness.estimated, true);
  assert.equal(v.fullness.pct, 43);
  const g = gaugeOf(v);
  assert.equal(labelOf(g),
    'newest wake: about 14,000 tokens, estimated; the page is built to about 12,000 (a rough count, so a little over is normal); this model can take 32,768 (43%); earlier turns took about 812 of the 4,100 they had room for');
  assert.match(labelOf(g), /about 14,000 .*estimated/);
  assert.match(labelOf(g), /earlier turns took about 812 of the 4,100 they had room for/);
  assert.equal(barWidth(g), '43%');
});

test('G5 no page budget is unchanged: no gauge bar or label, just the see-back line', () => {
  const v = chatView({ rows: [row({ tokensIn: 6000, modelCalls: 1 })], posts, agent: { seatKey: 'ada', name: 'Ada', modelContextWindow: 32768 } });
  assert.equal(v.mode, 'fresh-page');
  assert.equal(v.fullness.budget, null);
  const g = gaugeOf(v);
  assert.equal(findClass(g, 'sc-bar'), null);
  assert.equal(findClass(g, 'sc-barlabel'), null);
  assert.equal(textOf(findClass(g, 'sc-seeback')), 'Ada has no conversation: each wake starts from a blank page.');
});

const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};

test('G6 /api/agents?seat= carries the followed model record contextWindow, null when none', { timeout: 60000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  try {
    const model = (key, extra = {}) => api(srv.baseUrl, 'POST', '/api/models', { key, model: `fake-${key}`, protocol: 'openai-completions', baseUrl: 'https://gauge.invalid/v1', by: 'ada', ...extra });
    assert.equal((await model('gauge-known', { contextWindow: 32768 })).status, 201);
    assert.equal((await model('gauge-none')).status, 201);
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { by: 'ada', seatKey: 'ada', name: 'Ada', prompt: 'You are Ada.', modelKey: 'gauge-known' })).status, 201);
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { by: 'ada', seatKey: 'bo', name: 'Bo', prompt: 'You are Bo.', modelKey: 'gauge-none' })).status, 201);

    const ada = (await api(srv.baseUrl, 'GET', '/api/agents?seat=ada')).body[0];
    assert.equal(ada.modelRecord?.state, 'follows');
    assert.equal(ada.modelContextWindow, 32768, 'the followed model record carries its recorded contextWindow');

    const bo = (await api(srv.baseUrl, 'GET', '/api/agents?seat=bo')).body[0];
    assert.equal(bo.modelRecord?.state, 'follows');
    assert.equal(bo.modelContextWindow, null, 'a followed model with no recorded contextWindow gives null, never a guessed limit');

    // inline models do not follow a record, so even an inline contextWindow is not carried
    const inline = await api(srv.baseUrl, 'PATCH', '/api/agents/bo', { by: 'ada', model: { model: 'inline', protocol: 'openai-completions', baseUrl: 'https://inline.invalid/v1', contextWindow: 99999 } });
    assert.equal(inline.status, 200, inline.text);
    assert.equal(inline.body.modelContextWindow, null);
    assert.equal((await api(srv.baseUrl, 'GET', '/api/agents?seat=bo')).body[0].modelContextWindow, null);

    // a cleared model record contextWindow reads as null, not the old number
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/models/gauge-known', { by: 'ada', contextWindow: null })).status, 200);
    assert.equal((await api(srv.baseUrl, 'GET', '/api/agents?seat=ada')).body[0].modelContextWindow, null);
  } finally { await srv.stop(); }
});
