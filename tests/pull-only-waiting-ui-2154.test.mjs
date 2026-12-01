/**
 * #2154 (b) — the human who is a pull-only seat's only way in sees its waiting posts at a glance on the commons page.
 * The pill sits beside the constellation, never folded into "+N quiet" (a seat that never posts is always quiet).
 *
 *   U1  a pull-only seat with posts waiting: one pill naming the count, the boundary, and when it last fetched
 *   U2  CONTROL nothing waiting: no pill (the bar is not noise)
 *   U3  the report cannot be read: "waiting: unknown", never silence and never zero
 *   U4  a roster with no pull-only seat never asks for the report (no request, so no 503 noise on boards without one)
 *   U5  #2170 an open tab asks for the report at most once per 5 min: each report costs ~1.2–1.5 s of graph reads,
 *       and a 60 s poll from one tab was a steady load on the executor (measured 12-01, 18:45–19:05Z)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withBrowserServer } from './helpers/harness.mjs';

const PULL_ROSTER = { olwen: { name: 'Olwen', glyph: 'o', color: '#c4a07c', opensWhen: 'asked' }, kit: { name: 'Kit', glyph: 'k', color: '#a07cc4' } };
let attentionAsked = false;
async function pills(attention) {
  let out;
  attentionAsked = false;
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (req.url().includes('/api/roster') && attention.roster !== undefined) {
        return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ seats: attention.roster }) });
      }
      if (req.url().includes('/api/seats/attention')) { attentionAsked = true;
        return req.respond({ status: attention.status, contentType: 'application/json', body: JSON.stringify(attention.body) });
      }
      req.continue();
    });
    await page.goto(`${server.baseUrl}/commons.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#constellation .constellation-label', { timeout: 8000 });
    await new Promise((r) => setTimeout(r, 400));
    out = await page.$$eval('#constellation .pull-waiting', (els) => els.map((e) => ({ text: e.textContent, key: e.dataset.pullWaiting ?? null })));
  });
  return out;
}
const since = '2026-11-30T19:00:00.000Z';
const seat = (waiting) => ({ name: 'Olwen', credential: 'issued', unretrieved: { count: 9 }, ...(waiting ? { waiting } : {}) });

test('#2154 U1 a pull-only seat with posts waiting shows one pill: the count, the boundary, and when it last fetched', { timeout: 60000 }, async () => {
  const p = await pills({ roster: PULL_ROSTER, status: 200, body: { seats: {
    olwen: seat({ count: 3, since, lastFetchedAt: new Date(Date.now() - 2 * 3600e3).toISOString(), means: 'handed, not read' }),
    kit: seat(null),
  } } });
  assert.equal(p.length, 1, JSON.stringify(p));
  assert.equal(p[0].key, 'olwen');
  assert.match(p[0].text, /3 waiting since/);
  assert.match(p[0].text, /last fetched 2h ago/);
});

test('#2154 U2 CONTROL nothing waiting: no pill', { timeout: 60000 }, async () => {
  const p = await pills({ roster: PULL_ROSTER, status: 200, body: { seats: { olwen: seat({ count: 0, since, lastFetchedAt: null, means: '' }) } } });
  assert.deepEqual(p, []);
});

test('#2154 U3 the report cannot be read: "waiting: unknown", never silence', { timeout: 60000 }, async () => {
  const p = await pills({ roster: PULL_ROSTER, status: 503, body: { error: 'the graph could not be read', code: 'GRAPH_UNAVAILABLE' } });
  assert.equal(p.length, 1);
  assert.match(p[0].text, /waiting: unknown/);
});

test('#2154 U4 a roster with no pull-only seat never asks for the report', { timeout: 60000 }, async () => {
  const p = await pills({ roster: { kit: PULL_ROSTER.kit }, status: 503, body: { error: 'unreachable' } });
  assert.deepEqual(p, []);
  assert.equal(attentionAsked, false, 'no request was made');
});

// #2170: the page's own timers run SCALE times faster, so 1.5 s of wall time is 25 min of page time. Only long timers
// (>= 30 s) are scaled; a short timer (a render debounce, a fade) keeps its delay.
test('#2170 U5 an open tab asks for the attention report at most once per 5 min', { timeout: 60000 }, async () => {
  const SCALE = 1000, WALL_MS = 1500, PAGE_MIN = (WALL_MS * SCALE) / 60000;   // 25 page-minutes
  const asks = [];
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    await page.evaluateOnNewDocument((scale) => {
      const si = window.setInterval.bind(window);
      window.setInterval = (fn, ms, ...a) => si(fn, ms >= 30000 ? ms / scale : ms, ...a);
    }, SCALE);
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (req.url().includes('/api/roster')) return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ seats: PULL_ROSTER }) });
      if (req.url().includes('/api/seats/attention')) { asks.push(Date.now());
        return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ seats: { olwen: seat({ count: 1, since, lastFetchedAt: null, means: '' }) } }) });
      }
      req.continue();
    });
    await page.goto(`${server.baseUrl}/commons.html`, { waitUntil: 'domcontentloaded' });   // scaled timers poll nonstop: the network never idles
    await page.waitForSelector('#constellation .pull-waiting', { timeout: 8000 });
    const start = asks.length;
    assert.ok(start >= 1, 'PRECONDITION: the page asked once on load');
    await new Promise((r) => setTimeout(r, WALL_MS));
    const polled = asks.length - start;
    assert.ok(polled >= 1, `CONTROL: the scaled clock ran, so the poll fired at least once in ${PAGE_MIN} page-minutes (${polled})`);
    assert.ok(polled <= Math.ceil(PAGE_MIN / 5) + 1, `at most one ask per 5 page-minutes: ${polled} asks in ${PAGE_MIN} page-minutes`);
  });
});
