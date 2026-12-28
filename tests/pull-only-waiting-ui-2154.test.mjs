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
let attentionAsked = false; let attentionUrl = null;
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
      if (req.url().includes('/api/seats/attention')) { attentionAsked = true; attentionUrl = req.url();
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
  assert.equal(new URL(attentionUrl).search, '?only=waiting', '#2711: the page asks only for what it shows');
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

/**
 * #2402 — the human can dismiss a pull-only seat's pill. It stays hidden (per browser, across reloads) until a post addressed
 * to that seat directly arrives after the dismissal; a higher count alone never brings it back (#2210's noise would). A
 * hidden pill leaves a "📬 N hidden" marker, so the hiding is never silent.
 *
 *   D1  × hides the pill and leaves the hidden marker; a reload keeps it hidden
 *   D2  a new post that does not address the seat (noise) does not bring it back
 *   D3  a post that @mentions the seat after the dismissal brings it back
 *   D4  the hidden marker restores the pill on click
 */
async function postAs(base, author, body) {
  const r = await fetch(`${base}/api/conversations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author, body }) });
  assert.ok(r.status === 201 || r.status === 200, `seed post refused: ${r.status} ${(await r.text()).slice(0, 200)}`);
}
const readPills = (page) => page.$$eval('#constellation .pull-waiting, #constellation .pull-waiting-hidden',
  (els) => els.map((e) => ({ cls: e.className, text: e.textContent, key: e.dataset.pullWaiting ?? null })));
async function settle(page) {
  await page.waitForSelector('#constellation .constellation-label', { timeout: 8000 });
  await new Promise((r) => setTimeout(r, 600));
}

test('#2402 D1–D4 a dismissed pill stays hidden through noise and reloads, and comes back on a direct address', { timeout: 120000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (req.url().includes('/api/roster')) return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ seats: PULL_ROSTER }) });
      if (req.url().includes('/api/seats/attention')) {
        return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ seats: { olwen: seat({ count: 38, since, lastFetchedAt: null, means: '' }) } }) });
      }
      req.continue();
    });
    await page.goto(`${server.baseUrl}/commons.html`, { waitUntil: 'networkidle0' });
    await settle(page);
    let p = await readPills(page);
    assert.equal(p.filter((x) => x.cls === 'pull-waiting').length, 1, `PRECONDITION: the pill shows: ${JSON.stringify(p)}`);

    // D1 — dismiss, then reload
    await page.click('#constellation .pull-waiting .pull-dismiss');
    await new Promise((r) => setTimeout(r, 200));
    p = await readPills(page);
    assert.equal(p.filter((x) => x.cls === 'pull-waiting').length, 0, `D1 the pill is gone: ${JSON.stringify(p)}`);
    const hidden = p.filter((x) => x.cls === 'pull-waiting-hidden');
    assert.equal(hidden.length, 1, 'D1 a hidden marker remains');
    assert.match(hidden[0].text, /1 hidden/);
    await page.reload({ waitUntil: 'networkidle0' });
    await settle(page);
    p = await readPills(page);
    assert.equal(p.filter((x) => x.cls === 'pull-waiting').length, 0, `D1 still hidden after a reload: ${JSON.stringify(p)}`);

    // D2 — noise
    await postAs(server.baseUrl, 'kit', 'a routine note that mentions Olwen by name only, with no address');
    await page.reload({ waitUntil: 'networkidle0' });
    await settle(page);
    p = await readPills(page);
    assert.equal(p.filter((x) => x.cls === 'pull-waiting').length, 0, `D2 noise does not bring it back: ${JSON.stringify(p)}`);

    // D3 — a direct address after the dismissal
    await postAs(server.baseUrl, 'kit', '@olwen are you around for a question?');
    await page.reload({ waitUntil: 'networkidle0' });
    await settle(page);
    p = await readPills(page);
    assert.equal(p.filter((x) => x.cls === 'pull-waiting').length, 1, `D3 an @mention brings it back: ${JSON.stringify(p)}`);
    assert.equal(p.filter((x) => x.cls === 'pull-waiting-hidden').length, 0, 'D3 nothing is hidden any more');

    // D4 — dismiss again: the D3 @mention is now OLDER than the dismissal, so it must not restore the pill
    await page.click('#constellation .pull-waiting .pull-dismiss');
    await new Promise((r) => setTimeout(r, 200));
    p = await readPills(page);
    assert.equal(p.filter((x) => x.cls === 'pull-waiting').length, 0, `D4 still hidden although an older @mention is loaded: ${JSON.stringify(p)}`);
    // ...and the marker (a real button) restores it
    await page.click('#constellation .pull-waiting-hidden');
    await new Promise((r) => setTimeout(r, 200));
    p = await readPills(page);
    assert.equal(p.filter((x) => x.cls === 'pull-waiting').length, 1, `D4 the marker restores the pill: ${JSON.stringify(p)}`);
  });
});
