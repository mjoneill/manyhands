/**
 * #536 — THE COMMONS FEED GETS THE WINDOW. The owner reads "about 12 lines of messages at once" (12-19, c51d795d).
 * Measured on the live board at 1440x900 before this change: the feed was 429 px of 900, 14 lines; 407 px of every
 * window went to fixed chrome (nav 67, header 121, search 46, an always-open composer 173). Nothing in a post is wrong:
 * the room's posts are long by nature, and the owner asked us to keep writing them that way. The fix is the pane.
 *
 *   F1  THE CLOSED "Talk with…" FORM TAKES NO SPACE. It carried `hidden`, but `.talk-form { display:flex }` beat the
 *       browser's [hidden] rule, so its "with / about" row showed on every load.
 *   F2  AN EMPTY, UNFOCUSED COMPOSER IS ONE LINE. Its Write/Preview bar and its Post row appear when you click in.
 *   F3  A DRAFT NEVER FOLDS AWAY (the PO's guard): with text in it, the composer stays open after you click elsewhere.
 *       Emptied and left, it folds again.
 *   F4  THE FEED GETS MOST OF THE WINDOW: at 1440x900 it is at least 70% of the height (it was 48%).
 *   F5  WHO IS SPEAKING STAYS IN VIEW (the July finding on this card): scrolled into the middle of a long post, its
 *       author line is pinned at the top of the feed, not scrolled away.
 *
 *   F6  THE KEYBOARD OPENS IT TOO: tabbing into the folded composer unfolds it, so Post is reachable without a mouse.
 *
 *   F7  …AND FROM AN EMPTY BOX: tabbing on to its 📎 and Post keeps the form open; it does not fold under your focus.
 *
 * Synthetic seats only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeBoardFixture, PROJECT_DIR, withBrowserServer } from './helpers/harness.mjs';

const ts = '2026-05-01T00:00:00.000Z';
const long = Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of a long post, the way this room writes.`).join('\n');
const board = () => makeBoardFixture({
  cards: [],
  conversations: Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, body: long, author: 'sage', attachedTo: null, createdAt: ts })),
  nextShortId: 1,
});

async function onCommons(fn) {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(`${server.baseUrl}/commons.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.cv-feed .cv-msg');
    await page.waitForSelector('.cv-form .cv-input');
    try { await fn(page); } finally { await page.close(); }
  }, { server: { board: board(), staticDir: PROJECT_DIR }, launch: { headless: 'new', args: ['--no-sandbox'] } });
}

// The composer re-checks itself a tick after focus leaves; read it after that tick, not before it.
const settle = (page) => page.evaluate(() => new Promise((r) => setTimeout(r, 50)));
const shown = (page, sel) => page.$eval(sel, (e) => { const r = e.getBoundingClientRect(); return r.height > 0 && getComputedStyle(e).display !== 'none'; });
const composer = (page) => page.$eval('.cv-form', (f) => ({
  h: Math.round(f.getBoundingClientRect().height),
  bar: !!f.querySelector('.mh-editor-bar') && f.querySelector('.mh-editor-bar').getBoundingClientRect().height > 0,
  post: f.querySelector('.cv-send').getBoundingClientRect().height > 0,
}));

test('F1 the closed Talk form takes no space', async () => {
  await onCommons(async (page) => {
    assert.equal(await page.$eval('#talk-form', (f) => f.hidden), true, 'precondition: it is closed');
    assert.equal(await shown(page, '#talk-form'), false, 'a hidden form is not displayed');
    await page.click('#talk-toggle');
    assert.equal(await shown(page, '#talk-form'), true, 'and Talk with… still opens it');
  });
});

test('F2 + F3 the composer is one line until used, and a draft never folds away', async () => {
  await onCommons(async (page) => {
    const idle = await composer(page);
    assert.equal(idle.bar, false, 'idle: no Write/Preview bar');
    assert.equal(idle.post, false, 'idle: no Post row');
    assert.ok(idle.h <= 64, `idle composer is one line (got ${idle.h}px)`);

    await page.focus('.cv-input');
    const open = await composer(page);
    assert.equal(open.bar && open.post, true, 'focused: the bar and Post are there');

    await page.type('.cv-input', 'half a thought');
    await page.click('.cv-feed .cv-msg');
    await settle(page);
    const draft = await composer(page);
    assert.equal(draft.post, true, 'a draft stays open after clicking elsewhere');
    assert.equal(await page.$eval('.cv-input', (t) => t.value), 'half a thought', 'and keeps its text');

    await page.focus('.cv-input');
    await page.$eval('.cv-input', (t) => { t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.click('.cv-feed .cv-msg');
    await settle(page);
    const dbg = await page.evaluate(() => ({ v: document.querySelector('.cv-input').value, a: document.activeElement && (document.activeElement.className || document.activeElement.tagName), c: document.querySelector('.cv-form').className, chips: document.querySelector('.cv-attach-chips').children.length }));
    assert.equal((await composer(page)).post, false, `emptied and left: it folds again ${JSON.stringify(dbg)}`);
  });
});

test('F4 the feed gets most of the window at 1440x900', async () => {
  await onCommons(async (page) => {
    const h = await page.$eval('.cv-feed', (f) => f.getBoundingClientRect().height);
    assert.ok(h >= 0.7 * 900, `feed is ${Math.round(h)}px of 900 (needs at least 630; it was 429)`);
  });
});

test('F5 scrolled into the middle of a long post, its author stays at the top of the feed', async () => {
  await onCommons(async (page) => {
    const r = await page.evaluate(() => {
      const feed = document.querySelector('.cv-feed');
      const msg = [...feed.querySelectorAll('.cv-msg')].find((m) => m.getBoundingClientRect().height > feed.clientHeight * 1.5);
      if (!msg) return { none: true };
      feed.scrollTop += msg.getBoundingClientRect().top - feed.getBoundingClientRect().top + msg.offsetHeight / 2;
      const meta = msg.querySelector('.cv-msg-meta').getBoundingClientRect();
      const f = feed.getBoundingClientRect();
      return { metaTop: Math.round(meta.top), feedTop: Math.round(f.top), metaBottom: Math.round(meta.bottom), feedBottom: Math.round(f.bottom) };
    });
    assert.ok(!r.none, 'precondition: a post taller than the feed');
    assert.ok(r.metaTop >= r.feedTop - 1 && r.metaTop <= r.feedTop + 4, `the author line is at the feed's top (meta ${r.metaTop}, feed ${r.feedTop})`);
  });
});

test('F6 tabbing into the folded composer unfolds it, and Tab reaches Post', async () => {
  await onCommons(async (page) => {
    assert.equal((await composer(page)).post, false, 'precondition: folded');
    let landed = false;
    for (let i = 0; i < 80 && !landed; i++) {
      await page.keyboard.press('Tab');
      landed = await page.evaluate(() => document.activeElement && document.activeElement.classList.contains('cv-input'));
    }
    assert.ok(landed, 'Tab reaches the composer');
    await settle(page);
    assert.equal((await composer(page)).post, true, 'focused by keyboard: Post is shown');
    await page.keyboard.type('by keyboard');
    let onPost = false;
    for (let i = 0; i < 6 && !onPost; i++) {
      await page.keyboard.press('Tab');
      onPost = await page.evaluate(() => document.activeElement && document.activeElement.classList.contains('cv-send'));
    }
    assert.ok(onPost, 'Tab moves on to Post, and the box stays open on the way');
  });
});

test('F7 with the box empty, tabbing on to its own buttons does not fold it under you', async () => {
  await onCommons(async (page) => {
    await page.focus('.cv-input');
    await settle(page);
    const reached = {};
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press('Tab');
      await settle(page);
      const r = await page.evaluate(() => {
        const a = document.activeElement, f = document.querySelector('.cv-form');
        const which = a && a.classList.contains('cv-attach-btn') ? 'attach' : a && a.classList.contains('cv-send') ? 'post' : null;
        return { which, inForm: f.contains(a), folded: f.classList.contains('cv-compact'), shown: !!a && a.getBoundingClientRect().height > 0 };
      });
      if (!r.inForm) break;
      if (r.which) reached[r.which] = r;
    }
    for (const k of ['attach', 'post']) {
      assert.ok(reached[k], `Tab reaches ${k} from the empty box`);
      assert.equal(reached[k].folded, false, `the form is still open with focus on ${k}`);
      assert.equal(reached[k].shown, true, `${k} is on screen while it has focus`);
    }
    assert.equal(await page.$eval('.cv-input', (t) => t.value), '', 'precondition held: the box stayed empty');
  });
});
