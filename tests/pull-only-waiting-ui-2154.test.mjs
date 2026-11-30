/**
 * #2154 (b) — the human who is a pull-only seat's only way in sees its waiting posts at a glance on the commons page.
 * The pill sits beside the constellation, never folded into "+N quiet" (a seat that never posts is always quiet).
 *
 *   U1  a pull-only seat with posts waiting: one pill naming the count, the boundary, and when it last fetched
 *   U2  CONTROL nothing waiting: no pill (the bar is not noise)
 *   U3  the report cannot be read: "waiting: unknown", never silence and never zero
 *   U4  a roster with no pull-only seat never asks for the report (no request, so no 503 noise on boards without one)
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
