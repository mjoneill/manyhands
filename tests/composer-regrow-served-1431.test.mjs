/**
 * #1431 — the commons composer must return to its resting height after a post.
 *
 * The owner's report: the reply box "stays large". The editor grows the
 * textarea on `input`, `focus` and window `resize` (core/editor.mjs), and the
 * submit handler clears it with `ta.value = ''`, which fires none of those, so
 * the box keeps the height of the text it no longer holds.
 *
 * Both ways of sending are asserted on the SERVED page (commons.html): the
 * Post button and Ctrl+Enter. Nothing dispatches an event after the post —
 * that would be the very thing the fix has to supply — and nothing reads the
 * height until the box is confirmed empty and the post is in the feed.
 *
 * The resting height is measured on the same page before any text goes in, so
 * the assertion carries no pixel constant of its own.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withBrowserServer, chooseIdentity } from './helpers/harness.mjs';

const ts = '2026-09-14T00:00:00.000Z';
const board = {
  cards: [],
  columns: [{ id: 'backlog', name: 'Backlog', order: 0 }],
  conversations: [{ id: 'm1', body: 'a floating post', author: 'sage', attachedTo: null, createdAt: ts, mentions: [] }],
  nextShortId: 1,
};

const thirtyLines = (tag) => Array.from({ length: 30 }, (_, i) => `${tag} line ${i + 1}`).join('\n');
const boxHeight = (page) => page.$eval('.cv-input', (ta) => Math.round(ta.getBoundingClientRect().height));

// "Resting" is measured at page load, before the editor has re-measured an empty
// box; the first re-measure of an empty box lands about 2px under it (70px at
// load, 68px after an `input` on the empty box, observed in the proving run).
// So the row asks for the resting height within REST_TOLERANCE_PX, which is far
// below the ~130px the box keeps when nothing regrows it.
const REST_TOLERANCE_PX = 4;
function assertBackAtRest({ resting, grown, after }) {
  assert.ok(after <= resting + REST_TOLERANCE_PX,
    `the box returns to its resting height (resting ${resting}px, grown ${grown}px, after the post ${after}px, tolerance ${REST_TOLERANCE_PX}px)`);
}

async function growThenSend(page, tag, send) {
  await page.waitForSelector('.cv-input', { timeout: 5000 });
  await chooseIdentity(page);   // #2724 — a post records a person; pick one first
  // #536: unfocused and empty, the commons composer folds to one line; "resting" here is the open, empty box a writer is
  // typing into, so measure it with focus in it, as it is during and after a post.
  await page.focus('.cv-input');
  await page.evaluate(() => new Promise((r) => setTimeout(r, 50)));
  const resting = await boxHeight(page);

  // typing: the value is set and the real `input` event fires, as a keystroke would
  await page.evaluate((text) => {
    const ta = document.querySelector('.cv-input');
    ta.value = text;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }, thirtyLines(tag));
  const grown = await boxHeight(page);
  // control: the premise of the row — the box DID grow. Without this a box that
  // never grows would pass the assertion below for the wrong reason.
  assert.ok(grown > resting + 40, `the box grew while typing (resting ${resting}px, grown ${grown}px)`);

  await send();
  await page.waitForFunction(
    (t) => [...document.querySelectorAll('.cv-msg-body')].some((e) => e.textContent.includes(t)),
    { timeout: 5000 }, `${tag} line 30`,
  );
  await page.waitForFunction(() => document.querySelector('.cv-input').value === '', { timeout: 5000 });
  return { resting, grown, after: await boxHeight(page) };
}

test('#1431 served: after a post sent with the Post button the box is back at its resting height', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    await page.goto(`${server.baseUrl}/commons.html`, { waitUntil: 'networkidle0' });
    const r = await growThenSend(page, 'button', () => page.click('.cv-send'));
    assertBackAtRest(r);
  }, { server: { board }, launch: { headless: 'new' } });
});

test('#1431 served: after a post sent with Ctrl+Enter the box is back at its resting height', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    await page.goto(`${server.baseUrl}/commons.html`, { waitUntil: 'networkidle0' });
    const r = await growThenSend(page, 'keys', async () => {
      await page.focus('.cv-input');
      await page.keyboard.down('Control');
      await page.keyboard.press('Enter');
      await page.keyboard.up('Control');
    });
    assertBackAtRest(r);
  }, { server: { board }, launch: { headless: 'new' } });
});
