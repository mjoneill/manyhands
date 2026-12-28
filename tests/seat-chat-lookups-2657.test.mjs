/**
 * #2657 — THE CHAT PAGE SHOWS WHAT A LOOKUP RETURNED (core/seat-chat-view.mjs chatTurn, core/seat-chat-render.mjs).
 *
 *   P1  a kept lookup's text is shown under its lookup, as text (never markup), before the thinking line;
 *   P2  a lookup whose text is gone shows which lookup it was and why: kept N days, or a post it held was taken out;
 *   P3  a lookup with nothing kept shows exactly as before.
 *   P4  THE PAGE, in a real browser, with call rows in the graph: a kept lookup's hostile text is shown under its lookup,
 *       inert; a removed one says why.
 *   P5  THE SETTING, in a real browser: the box says 0 keeps nothing; a shorter number's first Save shows what it would
 *       remove and changes nothing; the second Save sets it; the preview route agrees with the page.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatTurn } from '../core/seat-chat-view.mjs';
import { renderTurn } from '../core/seat-chat-render.mjs';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { withBrowserServer, chooseIdentity } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { sweepLookupText } from '../core/lookup-sweep.mjs';

const AGENT = { seatKey: 'pip', name: 'pip', maxHops: 4 };
const row = (lookups, extra = {}) => ({ id: 'https://scrumboard.local/model-call/c1', agent: 'pip', ok: true, at: '2026-12-27T10:00:00.000Z',
  wake: { kind: 'mention', messageId: 'p1' }, producedPost: 'r1', postedText: 'my reply', reasoningTokens: 50,
  toolHops: [{ id: 'k0', name: 'card_get', arguments: { id: 7 }, ok: true, rowCount: 1 }, { id: 'k1', name: 'search_all', arguments: { q: 'x' }, ok: true, rowCount: 2 }],
  ...(lookups ? { lookups } : {}), ...extra });
const posts = { p1: { id: 'p1', author: 'ada', body: 'what is on card 7?', createdAt: '2026-12-27T09:59:00.000Z' } };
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

test('P1 a kept lookup is shown under its lookup, as text, before the thinking line', () => {
  const HOSTILE = '<img src=q onerror="window.__pwned=1"> plover';
  const t = chatTurn(row([{ index: 0, text: HOSTILE, removed: null }]), posts, AGENT);
  assert.equal(t.hops[0].kept.text, HOSTILE);
  const doc = fakeDoc();
  const text = renderTurn(doc, t, { name: 'pip' }).textContent;
  assert.equal(doc.htmlWrites, 0, 'no markup is written');
  assert.ok(text.includes(HOSTILE), 'shown as text');
  assert.ok(text.indexOf(HOSTILE) < text.indexOf('thought for'), 'the result comes before the thinking line');
});

test('P2 a lookup whose text is gone says which and why', () => {
  const t = chatTurn(row([{ index: 0, text: null, removed: { at: '2026-12-27T11:00:00Z', because: 'expired', keepDays: 7 } }, { index: 1, text: null, removed: { at: null, because: 'post-taken-out' } }]), posts, AGENT);
  const text = renderTurn(fakeDoc(), t, { name: 'pip' }).textContent;
  assert.match(text, /card_get[\s\S]*result removed: kept for 7 days/);
  assert.match(text, /search_all[\s\S]*result removed: a post it held was taken out/);
});

test('P3 nothing kept shows exactly as before', () => {
  const plain = renderTurn(fakeDoc(), chatTurn(row(null), posts, AGENT), { name: 'pip' }).textContent;
  assert.equal(renderTurn(fakeDoc(), chatTurn(row([]), posts, AGENT), { name: 'pip' }).textContent, plain);
  assert.ok(!/result/.test(plain));
});

const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const PWN = 'x"><img data-pwn="1" src=q onerror="window.__pwned=(window.__pwned||0)+1">';
test('P4 THE PAGE: a kept lookup is shown inert under its lookup; a removed one says why', { skip: HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)', timeout: 180000 }, async () => {
  const dsid = `p2657-${process.pid}`;
  const store = tmpStore('p2657-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  try {
    await withBrowserServer(async ({ server, browser }) => {
      const base = server.baseUrl;
      assert.equal((await api(base, 'POST', '/api/agents', { by: 'ada', seatKey: 'pip', prompt: 'You are pip.', name: 'Pip', model: { model: 'm', protocol: 'openai-completions' }, residency: 'guest' })).status, 201);
      const q1 = await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@pip what is on card 7?' });
      const r1 = await api(base, 'POST', '/api/conversations', { author: 'pip', body: 'the plover card' });
      const seed = (n, extra) => api(base, 'POST', '/api/model-calls', { by: 'pip', agent: 'pip', model: 'm', protocol: 'openai-completions', ok: true, cost: 0, requestId: crypto.randomUUID(), ...extra });
      const old = await seed(1, { at: new Date(Date.now() - 10 * 86_400_000).toISOString(), wake: { kind: 'mention', messageId: q1.body.id }, producedPost: r1.body.id, postedText: 'the old reply',
        toolHops: [{ id: 'o1', name: 'search_all', arguments: { q: 'old' }, ok: true, rowCount: 1 }], lookupResults: [{ index: 0, hopId: 'o1', text: 'OLD-TEXT-SHOULD-GO' }] });
      assert.equal(old.status, 201, old.text);
      const cur = await seed(2, { at: new Date(Date.now() - 60_000).toISOString(), wake: { kind: 'mention', messageId: q1.body.id }, producedPost: r1.body.id, postedText: 'the plover card',
        toolHops: [{ id: 'h1', name: 'card_get', arguments: { id: 7 }, ok: true, rowCount: 1 }], lookupResults: [{ index: 0, hopId: 'h1', text: `RESULT-TEXT ${PWN}` }] });
      assert.equal(cur.status, 201, cur.text);
      assert.equal((await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', keepDays: 7 })).status, 200);
      const sw = await sweepLookupText({ client: createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: dsid }), agents: [{ seat: 'pip', keepDays: 7 }] });
      assert.equal(sw.removed, 1, JSON.stringify(sw));
      const page = await browser.newPage();
      const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(`${base}/seat-chat.html?seat=pip`, { waitUntil: 'networkidle0' });
      await page.waitForSelector('.sc-hop-result', { timeout: 10000 });
      assert.equal(await page.evaluate(() => window.__pwned || 0), 0, 'no injected handler ran');
      assert.equal(await page.$$eval('[data-pwn]', (n) => n.length), 0, 'no injected element exists');
      assert.ok((await page.$eval('.sc-hop-text', (n) => n.textContent)).includes(`RESULT-TEXT ${PWN}`), 'the result is shown, as text');
      assert.match(await page.$eval('.sc-hop-gone', (n) => n.textContent), /result removed: kept for 7 days/);
      assert.ok(!(await page.$eval('#turns', (n) => n.textContent)).includes('OLD-TEXT-SHOULD-GO'));
      if (process.env.P4_SHOT) { await page.$eval('.sc-hop-result', (d) => { d.open = true; }); await page.screenshot({ path: process.env.P4_SHOT, fullPage: true }); }   // to look at it by eye
      assert.deepEqual(errors, []);
    }, { server: { env: { SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1', SCRUM_LOOKUP_SWEEP_EVERY_MS: 'off' } } });
  } finally { await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
});

test('P5 THE SETTING: 0 is said to keep nothing; a shorter number is previewed first, then set', { skip: HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)', timeout: 180000 }, async () => {
  const dsid = `p2657s-${process.pid}`;
  const store = tmpStore('p2657s-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  try {
    await withBrowserServer(async ({ server, browser }) => {
      const base = server.baseUrl;
      assert.equal((await api(base, 'POST', '/api/agents', { by: 'ada', seatKey: 'pip', prompt: 'You are pip.', name: 'Pip', model: { model: 'm', protocol: 'openai-completions' }, residency: 'guest' })).status, 201);
      for (const days of [10, 9, 1]) {
        const r = await api(base, 'POST', '/api/model-calls', { by: 'pip', agent: 'pip', model: 'm', protocol: 'openai-completions', ok: true, cost: 0, requestId: crypto.randomUUID(),
          at: new Date(Date.now() - days * 86_400_000).toISOString(), wake: { kind: 'mention', messageId: 'x' }, toolHops: [{ id: 'h', name: 'card_get', arguments: {}, ok: true, rowCount: 1 }],
          lookupResults: [{ index: 0, hopId: 'h', text: 'abcd' }] });
        assert.equal(r.status, 201, r.text);
      }
      const pv = await api(base, 'GET', '/api/seats/pip/lookups/preview?keepDays=7');
      assert.equal(pv.status, 200, pv.text);
      assert.deepEqual([pv.body.wouldRemove.results, pv.body.kept.results, pv.body.current], [2, 3, 90]);
      const page = await browser.newPage();
      await page.goto(`${base}/settings.html#agent-pip`, { waitUntil: 'networkidle0' });
      await chooseIdentity(page, 'ada');
      const row = '.agent-row[data-agent-seat="pip"]';
      await page.waitForSelector(`${row} [data-agent-keepdays]`, { timeout: 5000 });
      assert.match(await page.$eval(`${row} [data-agent-keepdays]`, (i) => i.parentElement.textContent), /0 keeps nothing/);
      await page.$eval(`${row} [data-agent-keepdays]`, (i) => { i.value = '7'; });
      await page.click(`${row} [data-agent-save]`);
      await page.waitForFunction((sel) => { const n = document.querySelector(sel); return n && !n.hidden && n.textContent.length > 0; }, { timeout: 8000 }, `${row} [data-agent-keep-preview]`);
      assert.match(await page.$eval(`${row} [data-agent-keep-preview]`, (n) => n.textContent), /removes the text of 2 lookups .* of 3 kept/);
      const pipNow = async () => (await api(base, 'GET', '/api/agents')).body.find((x) => x.seatKey === 'pip');
      assert.equal((await pipNow()).keepDays ?? null, null, 'the first Save changed nothing');
      await page.click(`${row} [data-agent-save]`);
      await page.waitForFunction(async (u) => (await (await fetch(u)).json()).find((x) => x.seatKey === 'pip')?.keepDays === 7, { timeout: 8000 }, `${base}/api/agents`);
    }, { server: { env: { SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1', SCRUM_LOOKUP_SWEEP_EVERY_MS: 'off' } } });
  } finally { await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
});
