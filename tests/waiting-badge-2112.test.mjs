/**
 * #2112 — "built, waiting on a check" is a STATE on the card, so the board shows it on the card.
 *
 * A card's open blockers that wait on someone (a named person, any human, or "anyone but X")
 * render as chips on the tile: "waiting on ada · review". A card with implementing commits says
 * "built ·" first. Card blockers keep their own ● dot (#42) and get no chip. A cleared blocker is
 * not a wait. The chip is an indicator, never a filter (#498): filtering lives in the header menu.
 *
 * The header menu gains two groups:
 *   - "Waiting (kind)": review, decision, permission, witness, for the kinds open blockers carry.
 *   - "Waiting on": each person an open blocker names, plus "any human".
 * Each ORs within its group and ANDs with every other filter, like priority. "Waiting on X" never
 * matches an `anyoneBut: X` blocker: those are exactly the ones X cannot clear (PO, f8f34810), so
 * "anyone but X" is not an entry in the list at all.
 *
 * Contract rows, each named with the change that would make it fail:
 *   W1 the chips: text, kind, the "built" prefix, no chip for card or cleared blockers, escaped
 *   W2 the kind filter narrows the board to cards waiting on that kind, and clears from the strip
 *   W3 the on-whom filter narrows by person, "any human" is its own entry, "anyone but X" is absent
 *   W4 the two groups AND with each other and with priority
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeBoardFixture, withBrowserServer } from './helpers/harness.mjs';

// Yesterday, not a fixed date: the board folds away backlog cards untouched for 30 days, so with a date written here every
// card disappears a month later, and W1 and W2 fail from then on (they did, from 2026-12-29T00:00Z).
const ts = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
const SHA = 'ef4e050bf2658eae00605f11761909751681f87e';

function card(shortId, extra = {}) {
  return {
    id: `c${shortId}`, shortId, title: `Card ${shortId}`, description: 'body',
    type: 'task', assignees: [], labels: [], for: '', priority: null,
    column: 'backlog', order: shortId, createdAt: ts, updatedAt: ts,
    relationships: { relatedTo: [], blockedBy: [] },
    claimedBy: null, claimedAt: null,
    ...extra,
  };
}

const board = () => makeBoardFixture({
  cards: [
    card(1, { implementedBy: [SHA], priority: 'p1',
      blockers: [{ anyoneBut: 'olwen', kind: 'review', status: 'open' }] }),
    card(2, { blockers: [{ person: 'ada', kind: 'permission', status: 'open', note: 'push' }] }),
    card(3, { blockers: [{ anyHuman: true, kind: 'decision', status: 'open' }] }),
    card(4, { blockers: [{ person: 'ada', status: 'open', note: 'tell her' }] }),
    card(5, { blockers: [{ person: 'ada', kind: 'review', status: 'cleared' }] }),
    card(6, { blockers: [{ card: 2, status: 'open' }], relationships: { relatedTo: [], blockedBy: [2] } }),
    card(7, { blockers: [{ person: '<img src=x onerror=window.__pwned=1>', status: 'open' }] }),
    card(8, { priority: 'p1', blockers: [{ person: 'bo', kind: 'review', status: 'open' }] }),
  ],
  nextShortId: 9,
});

const OPTS = () => ({ server: { board: board() }, launch: { headless: 'new' } });

const visibleIds = (page) => page.evaluate(() =>
  [...document.querySelectorAll('.card[data-id]')].filter((el) => el.offsetParent !== null).map((el) => el.dataset.id).sort());

const openMenu = async (page) => {
  await page.click('#btn-filter');
  await page.waitForSelector('#filter-menu:not([hidden])');
};

const menuItems = (page) => page.evaluate(() =>
  [...document.querySelectorAll('#filter-menu .filter-menu-item')].map((b) => ({ action: b.dataset.action, text: b.textContent.trim(),
    kind: b.dataset.waitKind ?? null, on: b.dataset.waitOn ?? null })));

const clickItem = async (page, attr, value) => {
  await page.evaluate((a, v) => {
    const b = [...document.querySelectorAll('#filter-menu .filter-menu-item')].find((x) => x.dataset[a] === v);
    if (!b) throw new Error(`no menu item with ${a}=${v}`);
    b.click();
  }, attr, value);
};

test('#2112 W1 the waiting chips: text, kind, the built prefix, nothing for card or cleared blockers, escaped', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    await page.goto(server.baseUrl + '/', { waitUntil: 'networkidle0' });
    const got = await page.evaluate(() => {
      const of = (id) => {
        const row = document.querySelector(`.card[data-id="${id}"] .card-waiting`);
        return row ? { text: row.textContent.replace(/\s+/g, ' ').trim(), chips: row.querySelectorAll('.card-wait').length } : null;
      };
      return { c1: of('c1'), c2: of('c2'), c3: of('c3'), c4: of('c4'), c5: of('c5'), c6: of('c6'), c7: of('c7'), pwned: window.__pwned === 1 };
    });
    assert.ok(got.c1, 'an anyoneBut review blocker renders a chip');
    assert.match(got.c1.text, /^built · /, 'a card with implementedBy says "built" first');
    assert.match(got.c1.text, /waiting on anyone but olwen · review/);
    assert.ok(got.c2 && /waiting on ada · permission/.test(got.c2.text) && !/built/.test(got.c2.text), JSON.stringify(got.c2));
    assert.ok(got.c3 && /waiting on any human · decision/.test(got.c3.text), JSON.stringify(got.c3));
    assert.ok(got.c4 && /waiting on ada$/.test(got.c4.text), 'an unkinded wait shows with no kind: ' + JSON.stringify(got.c4));
    assert.equal(got.c5, null, 'a cleared blocker is not a wait');
    assert.equal(got.c6, null, 'a card blocker keeps its dot and gets no chip');
    assert.ok(got.c7, 'a hostile person key still renders, as text');
    assert.equal(got.pwned, false, 'the person key is escaped');
  }, OPTS());
});

test('#2112 W2 the kind filter narrows the board to cards waiting on that kind, and clears from the strip', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    await page.goto(server.baseUrl + '/', { waitUntil: 'networkidle0' });
    const all = await visibleIds(page);
    assert.equal(all.length, 8, 'CONTROL: unfiltered, every card shows');
    await openMenu(page);
    const kinds = (await menuItems(page)).filter((i) => i.kind).map((i) => i.kind).sort();
    assert.deepEqual(kinds, ['decision', 'permission', 'review'], 'the menu offers the kinds open blockers carry, not cleared ones');
    await clickItem(page, 'waitKind', 'review');
    assert.deepEqual(await visibleIds(page), ['c1', 'c8'], 'needs review = open review blockers (c5 is cleared)');
    await clickItem(page, 'waitKind', 'decision');
    assert.deepEqual(await visibleIds(page), ['c1', 'c3', 'c8'], 'OR within the group');
    const stripChips = await page.evaluate(() => [...document.querySelectorAll('#filter-strip [data-action="remove-wait-kind"]')].map((b) => b.dataset.waitKind).sort());
    assert.deepEqual(stripChips, ['decision', 'review']);
    await page.evaluate(() => document.querySelector('#filter-strip [data-action="remove-wait-kind"][data-wait-kind="review"]').click());
    assert.deepEqual(await visibleIds(page), ['c3']);
    await page.evaluate(() => document.querySelector('#filter-strip [data-action="clear-filter"]').click());
    assert.equal((await visibleIds(page)).length, 8, 'clear-all clears the waiting filters too');
  }, OPTS());
});

test('#2112 W3 the on-whom filter: by person, "any human" is its own entry, "anyone but X" is never listed or matched', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    await page.goto(server.baseUrl + '/', { waitUntil: 'networkidle0' });
    await openMenu(page);
    const on = (await menuItems(page)).filter((i) => i.on).map((i) => i.on).sort();
    assert.ok(on.includes('person:ada') && on.includes('person:bo') && on.includes('anyHuman'), JSON.stringify(on));
    assert.ok(!on.some((v) => /olwen/.test(v)), 'anyoneBut olwen is not an on-whom entry: ' + JSON.stringify(on));
    await clickItem(page, 'waitOn', 'person:ada');
    assert.deepEqual(await visibleIds(page), ['c2', 'c4'], 'waiting on ada: kinded and unkinded, not the cleared c5');
    await clickItem(page, 'waitOn', 'anyHuman');
    assert.deepEqual(await visibleIds(page), ['c2', 'c3', 'c4']);
  }, OPTS());
});

test('#2112 W4 the waiting groups AND with each other and with priority', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    await page.goto(server.baseUrl + '/', { waitUntil: 'networkidle0' });
    await openMenu(page);
    await clickItem(page, 'waitKind', 'review');
    await clickItem(page, 'waitOn', 'person:bo');
    assert.deepEqual(await visibleIds(page), ['c8'], 'kind AND on-whom');
    await clickItem(page, 'waitOn', 'person:bo');
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('#filter-menu .filter-menu-item')].find((x) => x.dataset.action === 'toggle-priority' && x.dataset.priority === 'p1');
      b.click();
    });
    assert.deepEqual(await visibleIds(page), ['c1', 'c8'], 'review AND p1');
  }, OPTS());
});

// #2150, closed with this PR at the PO's call (71d645d7): the menu these groups live in must open inside
// the viewport. On main it was right-aligned to a button near the page's left edge, so it opened at -71px.
test('#2112 W5 (#2150) the open filter menu lies inside the viewport at 1280 and 390, long names included', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    for (const width of [1280, 390]) {
      const page = await browser.newPage();
      await page.setViewport({ width, height: 900 });
      await page.goto(server.baseUrl + '/', { waitUntil: 'networkidle0' });
      await openMenu(page);
      const r = await page.evaluate(() => {
        const b = document.getElementById('filter-menu').getBoundingClientRect();
        return { left: b.left, right: b.right, vw: document.documentElement.clientWidth,
          longItem: [...document.querySelectorAll('#filter-menu .filter-menu-item')].some((x) => /x{60}/.test(x.textContent)) };
      });
      assert.ok(r.longItem, 'CONTROL: the long hostile name is in the menu, so the widest case is measured');
      assert.ok(r.left >= 0, `${width}px: the menu's left edge is on screen (got ${r.left})`);
      assert.ok(r.right <= r.vw, `${width}px: the menu's right edge is on screen (got ${r.right} of ${r.vw})`);
      await page.close();
    }
  }, { server: { board: makeBoardFixture({
    // One unbroken 80-character name: the widest menu item a roster display name could make.
    cards: [card(1, { blockers: [{ person: `long${'x'.repeat(76)}`, kind: 'review', status: 'open' }] })],
    nextShortId: 2,
  }) }, launch: { headless: 'new' } });
});
