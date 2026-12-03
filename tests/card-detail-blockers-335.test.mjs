/**
 * #335 — the card pop-out shows what the card is waiting on.
 *
 * The blocked panel links each item to `?card=N`, which opens the pop-out (#510). The person it
 * waits on clicks to find out what is being asked of them, and the ask lives in the blocker's note.
 * Before this card the pop-out never read `card.blockers`, so the ask appeared only if the
 * description happened to repeat it in prose.
 *
 *   B1  an open person-blocker shows in the pop-out: who it waits on, its kind, and its note
 *   B2  a cleared blocker does not show: it is history, not an ask
 *   B3  an open any-human blocker shows too, worded as such
 *   B4  a note is text, never markup: a note carrying an <img> renders as characters
 *   B5  CONTROL — a card with no open wait renders no waiting section at all, so B1's section
 *       is a property of the blockers, not a heading painted on every card
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeBoardFixture, withBrowserServer } from './helpers/harness.mjs';

const ts = '2026-05-01T00:00:00.000Z';
const WAITS = '[data-card-detail] .card-detail-waits';
const ASK = 'ASK-SENTINEL choose the release name';
const CLEARED = 'CLEARED-SENTINEL answered last week';
const ANY = 'ANY-SENTINEL anyone may witness';
const MARKUP = '<img src="x" id="note-markup-probe">';

const card = (shortId, blockers) => ({
  id: `c${shortId}`, shortId, title: `Card ${shortId}`, description: 'A plain description that names no ask.',
  type: 'task', assignees: ['sage'], labels: [], for: '', priority: null,
  column: 'backlog', order: shortId, createdAt: ts, updatedAt: ts,
  relationships: { relatedTo: [], blockedBy: [] },
  ...(blockers ? { blockers } : {}),
});

function boardFixture() {
  return makeBoardFixture({
    cards: [
      card(1, [
        { person: 'sage', status: 'open', kind: 'decision', note: ASK },
        { person: 'sage', status: 'cleared', note: CLEARED },
        { anyHuman: true, status: 'open', kind: 'witness', note: ANY },
        { person: 'sage', status: 'open', note: MARKUP },
      ]),
      card(2, null),
    ],
    nextShortId: 3,
  });
}

async function openDetail(page, baseUrl, n) {
  await page.goto(`${baseUrl}/?card=${n}`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-card-detail] .card-detail-title', { timeout: 5000 });
  return page.evaluate((sel) => {
    const detail = document.querySelector('[data-card-detail]');
    const w = document.querySelector(sel);
    return {
      detailText: detail ? detail.textContent : '',
      waits: w ? w.textContent : null,
      probe: !!document.querySelector('#note-markup-probe'),
    };
  }, WAITS);
}

test('#335 B1–B4 — the pop-out shows each open wait (who, kind, note), hides cleared ones, and renders notes as text', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    await page.setViewport({ width: 1442, height: 900 });
    const d = await openDetail(page, server.baseUrl, 1);
    assert.ok(d.waits !== null, `no ${WAITS} in the pop-out — the ask still lives only in the blocker note`);
    // B1
    assert.ok(d.waits.includes(ASK), 'the open blocker\'s note is missing: the reader cannot tell what is asked');
    assert.match(d.waits, /sage/i, 'the open blocker does not say whom it waits on');
    assert.match(d.waits, /decision/, 'the open blocker\'s kind is missing');
    // B2
    assert.ok(!d.detailText.includes(CLEARED), 'a cleared blocker\'s note shows as if it were still an ask');
    // B3
    assert.ok(d.waits.includes(ANY), 'the open any-human blocker is missing');
    assert.match(d.waits, /any human/i, 'the any-human blocker is not worded as such');
    // B4
    assert.equal(d.probe, false, 'a note was rendered as markup: an <img> from the note reached the DOM');
    assert.ok(d.waits.includes('<img'), 'the markup note should still be readable, as characters');
  }, { server: { board: boardFixture() }, launch: { headless: 'new' } });
});

test('#335 B5 CONTROL — a card with no open wait renders no waiting section', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    await page.setViewport({ width: 1442, height: 900 });
    const d = await openDetail(page, server.baseUrl, 2);
    assert.ok(d.detailText.includes('Card 2'), 'PRECONDITION: the pop-out opened card 2');
    assert.equal(d.waits, null, 'a card with no blockers painted a waiting section anyway');
  }, { server: { board: boardFixture() }, launch: { headless: 'new' } });
});
