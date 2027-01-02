/**
 * #2840 — A NEW CARD WHOSE SAVE WAS NEVER CONFIRMED SURVIVES A RELOAD, EVEN WHEN THE BROWSER'S STORAGE IS FULL.
 *
 * #1583 keeps such a card so a reloaded page can ask the server about it. It kept it only inside the saved copy of the
 * whole board, and that copy no longer fits: a refused save said nothing, and the card was gone after a reload. It now has
 * a small entry of its own, keyed by the request id.
 *
 *   U1  the board copy does not fit: the card survives a reload with the server away, and is created once when it is back.
 *   U2  not even the small entry fits: the board copy gives way to it.
 *   U3  nothing can be kept at all: the page says NOT to reload, where it used to say "reload to resync".
 *   U4  a card kept the old way (inside the copy only) is still picked up once.
 *   U5  a copy left over from before does not bring a settled card back.
 *   U6  another tab saving the board does not drop this tab's card.
 *   U7  once the server has answered, yes or no, nothing stays behind.
 *   U8  a reload while the request is still on its way keeps the card too.
 *   U9  two unconfirmed cards, from two tabs, are both kept.
 *   U10 an edit to an unconfirmed card is kept at once, not at the next retry.
 *   U11 so is a move to another column.
 *   U12 so is an edit made while the first request is still on its way.
 *   U14 and so is a move made then.
 *   U13 where nothing can be kept, the edit's and the move's messages don't offer a reload either.
 *
 * The real page, a real server, a real browser. Storage is filled with made-up text to just under the browser's own limit.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeBoardFixture, withBrowserServer } from './helpers/harness.mjs';
import { clickWhenOnTop } from './helpers/click-on-top.mjs';

const COPY = 'manyhands'; const KEPT = 'manyhands-unresolved-creates';
const ts = '2026-09-01T00:00:00.000Z';
const card = (n) => ({
  id: `k${n}`, shortId: n, title: `card ${n}`, description: 'd'.repeat(600), type: 'task', column: 'backlog', order: n,
  assignees: ['unassigned'], labels: [], priority: null, for: '', createdAt: ts, updatedAt: ts, version: 1,
  relationships: { relatedTo: [], blockedBy: [], supersedes: [], derivedFrom: [], supersededBy: [] },
});
const board = () => makeBoardFixture({ cards: Array.from({ length: 40 }, (_, i) => card(i + 1)), nextShortId: 41 });
const opts = () => ({ server: { board: board() }, launch: { headless: 'new' } });

const openBoard = async (browser, baseUrl) => {
  const page = await browser.newPage();
  page.on('dialog', (d) => (d.type() === 'beforeunload' ? d.accept() : d.dismiss()).catch(() => {}));
  await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => typeof cards !== 'undefined' && cards.length >= 40, { timeout: 8000 });
  return page;
};
const setValue = (page, selector, text) => page.evaluate((sel, t) => {
  const el = document.querySelector(sel); el.value = t; el.dispatchEvent(new Event('input'));
}, selector, text);
const addCardByForm = async (page, title) => {
  await page.evaluate(() => { const w = document.getElementById('add-card-form-wrapper'); if (!w.classList.contains('expanded')) document.getElementById('btn-expand-form').click(); });
  await page.waitForSelector('#card-title', { visible: true, timeout: 5000 });
  await setValue(page, '#card-title', title);
  await clickWhenOnTop(page, '#btn-add-card');
  await page.waitForFunction((t) => cards.some((c) => c.title === t), { timeout: 5000 }, title);
};
/** Fill the storage so that `room` characters are left. `keepCopy` says whether the saved board copy stays. */
const fill = (page, room, keepCopy) => page.evaluate((left, keep, key) => {
  if (!keep) localStorage.removeItem(key);
  let lo = 0, hi = 12e6;
  while (hi - lo > 1) { const m = Math.floor((lo + hi) / 2); try { localStorage.setItem('made-up', 'x'.repeat(m)); lo = m; } catch { hi = m; } }
  localStorage.setItem('made-up', 'x'.repeat(lo - left));
}, room, keepCopy, COPY);
const stored = (page, key) => page.evaluate((k) => localStorage.getItem(k), key);
const serverCards = async (baseUrl) => (await (await fetch(`${baseUrl}/api/cards?limit=100`)).json()).cards;
/** net.create: 'pass' | 'lost' (never reaches the server) | 'held' (no answer yet) | 'refused'. net.away: every API request fails. */
const network = async (page) => {
  const net = { create: 'pass', away: false, asked: [] };
  await page.setRequestInterception(true);
  page.on('request', (r) => {
    const u = new URL(r.url()); const isCreate = r.method() === 'POST' && u.pathname === '/api/cards';
    if (isCreate) net.asked.push(JSON.parse(r.postData()).requestId);
    if ((net.away && u.pathname.startsWith('/api/')) || (isCreate && net.create === 'lost')) { r.abort('internetdisconnected').catch(() => {}); return; }
    if (isCreate && net.create === 'held') return;
    if (isCreate && net.create === 'refused') { r.respond({ status: 400, contentType: 'application/json', body: '{"error":"no"}' }).catch(() => {}); return; }
    r.continue().catch(() => {});
  });
  return net;
};
const reload = async (page) => { await page.reload({ waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => typeof cards !== 'undefined', { timeout: 10000 }); };
const shows = (page, title, ms = 10000) => page.waitForFunction((t) => cards.some((c) => c.title === t), { timeout: ms }, title).then(() => true, () => false);
const settled = (page, title) => page.waitForFunction((t) => { const c = cards.filter((x) => x.title === t); return c.length === 1 && !c[0]._unsynced; }, { timeout: 30000 }, title);
const unknown = (page, title) => page.waitForFunction((t) => cards.find((c) => c.title === t)?._unsynced === 'unknown', { timeout: 15000 }, title);

/** The page asks again by itself every few seconds, and each time it keeps the card as it is then. Off, so that only the change under test can have kept it. */
const noRetries = (page) => page.evaluate(() => { window._reconcileUnknownCreates = async () => {}; });
const clickOn = (page, title, selector) => page.evaluate((t, sel) => document.querySelector(`.card[data-id="${cards.find((c) => c.title === t).id}"] ${sel}`).click(), title, selector);
const retitle = async (page, from, to) => {
  await clickOn(page, from, '.card-edit-btn');
  await page.waitForSelector('.card .edit-title', { timeout: 5000 });
  await setValue(page, '.card .edit-title', to);
  await page.evaluate(() => document.querySelector('.card .btn-save-edit').click());
};
const status = (page) => page.$eval('.save-status__text', (el) => el.textContent);
const says = (page, text) => page.waitForFunction((t) => document.querySelector('.save-status__text')?.textContent.startsWith(t), { timeout: 15000 }, text);

async function survives(page, net, server, title) {
  net.away = true;
  await reload(page);
  assert.ok(await shows(page, title), 'the card is on the page after a reload with the server away');
  net.away = false; net.create = 'pass';
  await settled(page, title);
  assert.equal((await serverCards(server.baseUrl)).filter((c) => c.title === title).length, 1, 'created exactly once');
  assert.equal(new Set(net.asked).size, 1, 'always asked about by the same request id');
}

test('#2840 U1 the saved board copy does not fit: an unconfirmed new card survives a reload, and is created once when the server is back', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await openBoard(browser, server.baseUrl); const net = await network(page);
    await fill(page, 8000, false);
    net.create = 'lost';
    await addCardByForm(page, 'kept apart');
    await unknown(page, 'kept apart');
    assert.equal(await stored(page, COPY), null, 'precondition: the board copy was refused');
    await survives(page, net, server, 'kept apart');
  }, opts());
});

test('#2840 U2 not even the small entry fits: the saved board copy gives way to the unconfirmed card', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await openBoard(browser, server.baseUrl); const net = await network(page);
    assert.ok((await stored(page, COPY))?.length > 20000, 'precondition: a board copy is saved');
    await fill(page, 0, true);
    net.create = 'lost';
    await addCardByForm(page, 'worth more than a copy');
    await unknown(page, 'worth more than a copy');
    await survives(page, net, server, 'worth more than a copy');
  }, opts());
});

test('#2840 U3 nothing can be kept: the page says not to reload; where the card is kept it still offers the reload', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await openBoard(browser, server.baseUrl); const net = await network(page);
    net.create = 'lost';
    await addCardByForm(page, 'kept');
    await unknown(page, 'kept');
    assert.match(await status(page), /or reload to resync/, 'kept: a reload is safe, and offered');
    net.create = 'pass';
    await page.evaluate(() => _reconcileUnknownCreates());
    await settled(page, 'kept');
    await fill(page, 0, false);
    net.create = 'lost';
    await addCardByForm(page, 'only on this screen');
    await unknown(page, 'only on this screen');
    assert.match(await status(page), /Don't reload/, 'not kept: it says so');
    assert.doesNotMatch(await status(page), /reload to resync/);
  }, opts());
});

test('#2840 U4 a card kept the old way, inside the board copy only, is still asked about after the update', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await openBoard(browser, server.baseUrl); const net = await network(page);
    const rid = '11111111-2222-4333-8444-555555555555';
    await page.evaluate((key, kept, id) => {
      const list = JSON.parse(localStorage.getItem(key));
      list.push({ ...list[0], id: 'old-way', shortId: 41, title: 'kept the old way', _requestId: id, _unsynced: 'pending' });
      localStorage.setItem(key, JSON.stringify(list)); localStorage.removeItem(kept);
    }, COPY, KEPT, rid);
    await reload(page);
    await settled(page, 'kept the old way');
    assert.deepEqual([...new Set(net.asked)], [rid]);
    assert.equal((await serverCards(server.baseUrl)).filter((c) => c.title === 'kept the old way').length, 1);
  }, opts());
});

test('#2840 U5 an out-of-date board copy does not bring back a card that was settled long ago', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await openBoard(browser, server.baseUrl); const net = await network(page);
    await page.evaluate((key) => {
      const list = JSON.parse(localStorage.getItem(key));
      list.push({ ...list[0], id: 'stale', shortId: 41, title: 'settled long ago', _requestId: '99999999-2222-4333-8444-555555555555', _unsynced: 'pending' });
      localStorage.setItem(key, JSON.stringify(list));
    }, COPY);
    net.away = true;
    await reload(page);
    assert.ok(await shows(page, 'card 1'), 'precondition: the offline copy is on the page');
    assert.equal(await page.evaluate(() => cards.some((c) => c.title === 'settled long ago')), false, 'not shown from the copy');
    net.away = false;
    await reload(page);
    assert.ok(await shows(page, 'card 1'));
    await page.waitForFunction(() => _pendingSaves.length === 0, { timeout: 15000 });
    assert.deepEqual(net.asked, [], 'and never asked about');
  }, opts());
});

test('#2840 U6 another tab that saves the board does not drop this tab\'s unconfirmed card', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const other = await openBoard(browser, server.baseUrl);
    const page = await openBoard(browser, server.baseUrl); const net = await network(page);
    net.create = 'lost';
    await addCardByForm(page, 'two tabs');
    await unknown(page, 'two tabs');
    await other.bringToFront();
    await addCardByForm(other, 'from the other tab');
    await settled(other, 'from the other tab');
    await page.bringToFront();
    assert.ok(!(await stored(page, COPY)).includes('two tabs'), 'precondition: the other tab wrote its own copy over this one');
    await survives(page, net, server, 'two tabs');
  }, opts());
});

test('#2840 U7 once the server has answered, yes or no, nothing stays behind', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await openBoard(browser, server.baseUrl); const net = await network(page);
    const kept = async () => Object.keys(JSON.parse((await stored(page, KEPT)) ?? 'null') ?? { missing: 1 });
    net.create = 'lost';
    await addCardByForm(page, 'yes');
    await unknown(page, 'yes');
    assert.equal((await kept()).length, 1, 'precondition: kept while unconfirmed');
    net.create = 'pass';
    await page.evaluate(() => _reconcileUnknownCreates());
    await settled(page, 'yes');
    assert.deepEqual(await kept(), [], 'created: gone');
    net.create = 'refused';
    await addCardByForm(page, 'no');
    await page.waitForFunction(() => cards.find((c) => c.title === 'no')?._unsynced === 'failed', { timeout: 15000 });
    assert.deepEqual(await kept(), [], 'refused: gone');
  }, opts());
});

test('#2840 U8 a reload while the request is still on its way: the card is kept, though the board copy does not fit', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await openBoard(browser, server.baseUrl); const net = await network(page);
    await fill(page, 8000, false);
    net.create = 'held';
    await addCardByForm(page, 'still on its way');
    assert.equal(await page.evaluate(() => cards.find((c) => c.title === 'still on its way')._unsynced), 'pending', 'precondition: no answer yet');
    await survives(page, net, server, 'still on its way');
  }, opts());
});

test('#2840 U9 two unconfirmed cards, from two tabs, are both kept and both created once', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const other = await openBoard(browser, server.baseUrl); const otherNet = await network(other);
    const page = await openBoard(browser, server.baseUrl); const net = await network(page);
    await fill(page, 8000, false);
    net.create = 'lost'; otherNet.create = 'lost';
    await addCardByForm(page, 'first');
    await unknown(page, 'first');
    await other.bringToFront();
    await addCardByForm(other, 'second');
    await unknown(other, 'second');
    await other.close();
    await page.bringToFront();
    net.away = true;
    await reload(page);
    assert.ok(await shows(page, 'first') && await shows(page, 'second'), 'both are on the page after a reload with the server away');
    net.away = false; net.create = 'pass';
    await settled(page, 'first'); await settled(page, 'second');
    assert.deepEqual((await serverCards(server.baseUrl)).map((c) => c.title).filter((t) => t === 'first' || t === 'second').sort(), ['first', 'second']);
  }, opts());
});

test('#2840 U10 an edit to an unconfirmed card survives a reload, without waiting for the next retry', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await openBoard(browser, server.baseUrl); const net = await network(page);
    await fill(page, 8000, false);
    net.create = 'lost';
    await addCardByForm(page, 'old words');
    await unknown(page, 'old words');
    await noRetries(page);
    await retitle(page, 'old words', 'new words');
    await says(page, 'Not saved');
    assert.match(await status(page), /reload to resync/, 'it is kept, so a reload is offered');
    await survives(page, net, server, 'new words');
    assert.equal((await serverCards(server.baseUrl)).some((c) => c.title === 'old words'), false);
  }, opts());
});

test('#2840 U11 a move of an unconfirmed card to another column survives a reload, without waiting for the next retry', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await openBoard(browser, server.baseUrl); const net = await network(page);
    await fill(page, 8000, false);
    net.create = 'lost';
    await addCardByForm(page, 'moved');
    await unknown(page, 'moved');
    await noRetries(page);
    const column = () => page.evaluate(() => cards.find((c) => c.title === 'moved').column);
    const before = await column();
    await clickOn(page, 'moved', '.card-move-right');
    await says(page, 'Not moved');
    const after = await column();
    assert.notEqual(after, before, 'precondition: it moved on the page');
    assert.match(await status(page), /reload to resync/);
    await survives(page, net, server, 'moved');
    assert.equal((await serverCards(server.baseUrl)).find((c) => c.title === 'moved').column, after, 'created where it was moved to');
  }, opts());
});

test('#2840 U12 an edit made while the first request is still on its way survives a reload', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await openBoard(browser, server.baseUrl); const net = await network(page);
    await fill(page, 8000, false);
    net.create = 'held';
    await addCardByForm(page, 'first words');
    await retitle(page, 'first words', 'second words');
    assert.equal(await page.evaluate(() => cards.find((c) => c.title === 'second words')._unsynced), 'pending', 'precondition: no answer yet');
    await survives(page, net, server, 'second words');
  }, opts());
});

test('#2840 U13 nothing can be kept: neither the edit\'s message nor the move\'s offers a reload', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await openBoard(browser, server.baseUrl); const net = await network(page);
    await fill(page, 0, false);
    net.create = 'lost';
    await addCardByForm(page, 'only here');
    await unknown(page, 'only here');
    await noRetries(page);
    for (const [act, start] of [[() => retitle(page, 'only here', 'only here, edited'), 'Not saved'], [() => clickOn(page, 'only here, edited', '.card-move-right'), 'Not moved']]) {
      await act();
      await says(page, start);
      assert.match(await status(page), /Don't reload/, start);
      assert.doesNotMatch(await status(page), /reload to resync/, start);
    }
  }, opts());
});

test('#2840 U14 a move made while the first request is still on its way survives a reload', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await openBoard(browser, server.baseUrl); const net = await network(page);
    await fill(page, 8000, false);
    net.create = 'held';
    await addCardByForm(page, 'moved early');
    await clickOn(page, 'moved early', '.card-move-right');
    const { column, state } = await page.evaluate(() => { const c = cards.find((x) => x.title === 'moved early'); return { column: c.column, state: c._unsynced }; });
    assert.equal(state, 'pending', 'precondition: no answer yet');
    assert.notEqual(column, 'backlog', 'precondition: it moved on the page');
    await survives(page, net, server, 'moved early');
    assert.equal((await serverCards(server.baseUrl)).find((c) => c.title === 'moved early').column, column);
  }, opts());
});
