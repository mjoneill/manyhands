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
 *   U15 one tab saves its card at the very moment another is saving its own: both are kept.
 *   U16 one tab saves its card at the very moment another lets go of its own: it is kept.
 *   U17 cards kept in the first form, all in one entry, are still picked up, and nothing of them stays behind.
 *   U18 and where there is no room to move such a card, it stays where it was and is still picked up.
 *   U19 a damaged entry, in either form, takes nothing else with it.
 *   U20 the page's built-in tests, opened on a real board, leave no card of theirs behind; a person's own stays, also one
 *       added in another tab while they run.
 *   U22 the same for moves the server has not confirmed: the tests' own go, a person's stay.
 *   U21 a tab still running the page from before, beside a new one: its card is created once, and nothing stays behind.
 *
 * The real page, a real server, a real browser. Storage is filled with made-up text to just under the browser's own limit.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeBoardFixture, withBrowserServer } from './helpers/harness.mjs';
import { clickWhenOnTop } from './helpers/click-on-top.mjs';

const COPY = 'manyhands'; const KEPT = 'manyhands-unresolved-creates';   // KEPT: the first form, one entry for all; now each card has its own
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
/** The titles of every card kept as unconfirmed, whichever way it is stored. */
const keptTitles = (page) => page.evaluate((copy) => Object.keys(localStorage).filter((k) => k !== copy && k.startsWith('manyhands-unresolved-create'))
  .flatMap((k) => { const o = JSON.parse(localStorage.getItem(k)); return o.title ? [o.title] : Object.values(o).map((c) => c.title); }).sort(), COPY);
/**
 * Two tabs, the second opened by the first, so the first can make the second act at an exact moment: just before the first
 * tab's own write (`on: 'keep'`) or removal (`on: 'forget'`) of its card `mine`, the second adds a card by its form.
 * Both tabs run the page's own code; only the moment is chosen.
 */
const twoTabs = async (browser, baseUrl) => {
  const page = await openBoard(browser, baseUrl); const net = await network(page);
  const opened = new Promise((r) => page.once('popup', r));
  await page.evaluate(() => { window.secondTab = window.open('/'); });
  const other = await opened; const otherNet = await network(other);
  await other.waitForFunction(() => typeof cards !== 'undefined' && cards.length >= 40, { timeout: 10000 });
  await page.bringToFront();
  return { page, net, other, otherNet };
};
const actAtTheMoment = (page, { on, mine, theirs }) => page.evaluate((when, own, title) => {
  const { setItem, removeItem } = Storage.prototype; window.moment = null;
  const act = () => {
    const d = window.secondTab.document; const el = d.getElementById('card-title');
    el.value = title; el.dispatchEvent(new Event('input')); d.getElementById('btn-add-card').click();
    window.moment = Object.keys(localStorage).filter((k) => k.startsWith('manyhands-unresolved-create')).some((k) => localStorage.getItem(k).includes(title));
  };
  const isKept = (k) => k.startsWith('manyhands-unresolved-create');
  Storage.prototype.setItem = function (k, v) {
    if (window.moment === null && isKept(k) && v.includes(own) === (when === 'keep')) act();
    return setItem.call(this, k, v);
  };
  Storage.prototype.removeItem = function (k) { if (window.moment === null && when === 'forget' && isKept(k)) act(); return removeItem.call(this, k); };
}, on, mine, theirs);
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
    assert.ok((await stored(page, COPY))?.length > 10000, 'precondition: a board copy is saved');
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
    const kept = () => keptTitles(page);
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

test('#2840 U15 one tab saves its card at the very moment another is saving its own: both are kept', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const { page, net, other, otherNet } = await twoTabs(browser, server.baseUrl);
    net.create = 'held'; otherNet.create = 'held';   // no answer, so neither tab writes its card a second time
    await actAtTheMoment(page, { on: 'keep', mine: 'first tab', theirs: 'second tab' });
    await addCardByForm(page, 'first tab');
    assert.equal(await page.evaluate(() => window.moment), true, 'precondition: the second tab\'s card was stored just before the first tab wrote');
    assert.deepEqual(await keptTitles(page), ['first tab', 'second tab']);
    await other.close();
    net.away = true;
    await reload(page);
    assert.ok(await shows(page, 'first tab') && await shows(page, 'second tab'), 'both are on the page after a reload with the server away');
  }, opts());
});

test('#2840 U16 one tab saves its card at the very moment another lets go of its own: it is kept', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const { page, net, other, otherNet } = await twoTabs(browser, server.baseUrl);
    otherNet.create = 'held';
    await actAtTheMoment(page, { on: 'forget', mine: 'first tab', theirs: 'second tab' });
    await addCardByForm(page, 'first tab');
    await settled(page, 'first tab');
    assert.equal(await page.evaluate(() => window.moment), true, 'precondition: the second tab\'s card was stored just before the first tab let go');
    assert.deepEqual(await keptTitles(page), ['second tab']);
    await other.close();
    net.away = true;
    await reload(page);
    assert.ok(await shows(page, 'second tab'), 'it is on the page after a reload with the server away');
  }, opts());
});

const FIRST_FORM = ['11111111-2222-4333-8444-555555555555', '66666666-2222-4333-8444-555555555555'];
const keepInTheFirstForm = (page) => page.evaluate((kept, ids) => {
  const made = (id, n) => ({ ...JSON.parse(JSON.stringify(cards[0])), id: `first-form-${n}`, shortId: 41 + n, title: `first form ${n}`, _requestId: id, _unsynced: 'unknown' });
  localStorage.setItem(kept, JSON.stringify(Object.fromEntries(ids.map((id, n) => [id, made(id, n)]))));
}, KEPT, FIRST_FORM);

test('#2840 U17 cards kept in the first form, all in one entry, are still picked up, and nothing of them stays behind', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await openBoard(browser, server.baseUrl); const net = await network(page);
    await keepInTheFirstForm(page);
    net.away = true;
    await reload(page);
    assert.ok(await shows(page, 'first form 0') && await shows(page, 'first form 1'));
    assert.deepEqual(await keptTitles(page), ['first form 0', 'first form 1'], 'each is kept once, not in both forms');
    assert.equal(await stored(page, KEPT), '{}', 'nothing is left in the shared entry');
    net.away = false;
    await settled(page, 'first form 0'); await settled(page, 'first form 1');
    assert.deepEqual([...new Set(net.asked)].sort(), FIRST_FORM);
    assert.deepEqual(await keptTitles(page), []);
  }, opts());
});

test('#2840 U18 no room to move a card kept in the first form: it stays where it was, is picked up, and goes once settled', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await openBoard(browser, server.baseUrl); const net = await network(page);
    await keepInTheFirstForm(page);
    await fill(page, 20, false);
    net.away = true;
    await reload(page);
    assert.ok(await shows(page, 'first form 0') && await shows(page, 'first form 1'));
    assert.deepEqual(await keptTitles(page), ['first form 0', 'first form 1']);
    net.away = false;
    await settled(page, 'first form 0'); await settled(page, 'first form 1');
    assert.deepEqual(await keptTitles(page), []);
  }, opts());
});

test('#2840 U19 a damaged entry, in either form, takes nothing else with it', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await openBoard(browser, server.baseUrl); const net = await network(page);
    await keepInTheFirstForm(page);
    await page.evaluate((kept) => {
      localStorage.setItem(kept, JSON.stringify({ broken: null, odd: 'text', ...JSON.parse(localStorage.getItem(kept)) }));
      localStorage.setItem('manyhands-unresolved-create:cut', '{"title":"cut o');
      localStorage.setItem('manyhands-unresolved-create:empty', 'null');
    }, KEPT);
    net.away = true;
    await reload(page);
    assert.ok(await shows(page, 'first form 0') && await shows(page, 'first form 1'), 'the sound ones are on the page');
    assert.ok(await shows(page, 'card 1'), 'and so is the board');
    net.away = false;
    await settled(page, 'first form 0'); await settled(page, 'first form 1');
    assert.deepEqual([...new Set(net.asked)].sort(), FIRST_FORM, 'only those are asked about');
  }, opts());
});

test('#2840 U20 the built-in tests, opened on a real board, leave none of their cards behind, and a person\'s own stays', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await openBoard(browser, server.baseUrl); const net = await network(page);
    const other = await openBoard(browser, server.baseUrl); const otherNet = await network(other);
    await noRetries(page);
    net.create = 'lost'; otherNet.create = 'held';
    await page.bringToFront();
    await addCardByForm(page, 'a person\'s own');
    await page.addScriptTag({ url: '/tests.js' });
    await page.evaluate(() => {
      testResults.length = 0;   // two of ours in place of theirs. The pretend server refuses the person's card, which is still being sent
      const id = cards.find((c) => c.title === 'a person\'s own')._requestId;
      test('waits until it is let go', async () => {
        for (let i = 0; i < 100 && localStorage.getItem(`manyhands-unresolved-create:${id}`) !== null; i++) await new Promise((r) => setTimeout(r, 100));
        window.letGo = localStorage.getItem(`manyhands-unresolved-create:${id}`) === null;
      });
      // and this one adds a card that never gets an answer
      test('adds a card', async () => {
        enableFetchMock(null, true);
        addCard('left by a test', '', 'task', 'unassigned', []);
        await new Promise((r) => { window.finishTheTest = r; });
      });
      window.theRun = runTests();
    });
    await page.waitForFunction(() => window.finishTheTest, { timeout: 15000 });
    assert.equal(await page.evaluate(() => window.letGo), true, 'precondition: the pretend server\'s answer let go of the person\'s card');
    assert.deepEqual(await keptTitles(page), ['left by a test'], 'precondition: the test\'s card is kept while it runs');
    await other.bringToFront();
    await addCardByForm(other, 'meanwhile');
    await page.bringToFront();
    await page.evaluate(() => { window.finishTheTest(); return window.theRun; });
    assert.deepEqual(await keptTitles(page), ['a person\'s own', 'meanwhile']);
    await other.close();
    net.create = 'pass';
    await reload(page);
    await settled(page, 'a person\'s own'); await settled(page, 'meanwhile');
    await page.waitForFunction(() => _pendingSaves.length === 0, { timeout: 15000 });
    const titles = (await serverCards(server.baseUrl)).map((c) => c.title);
    assert.equal(titles.filter((t) => t === 'a person\'s own').length, 1);
    assert.equal(titles.includes('left by a test'), false, 'a test\'s card never reaches the real board');
  }, opts());
});

/** The storage code of the page before this change, in the words it had: one entry for all. */
const asBefore = (page) => page.evaluate((key) => {
  const read = () => { try { const o = JSON.parse(localStorage.getItem(key)); return o && typeof o === 'object' ? o : {}; } catch { return {}; } };
  window._keepCreate = (c) => { localStorage.setItem(key, JSON.stringify({ ...read(), [c._requestId]: c })); return true; };
  window._forgetCreate = (id) => { const o = read(); delete o[id]; localStorage.setItem(key, JSON.stringify(o)); };
}, KEPT);

test('#2840 U21 a tab still running the page from before, beside a new one: its card is created once and nothing stays behind', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const old = await openBoard(browser, server.baseUrl); const oldNet = await network(old);
    await asBefore(old); await noRetries(old);
    oldNet.create = 'lost';
    await addCardByForm(old, 'from the old page');
    await unknown(old, 'from the old page');
    const page = await openBoard(browser, server.baseUrl); const net = await network(page);   // opening it moves the card out, and settles it
    await settled(page, 'from the old page');
    await old.bringToFront();
    await retitle(old, 'from the old page', 'from the old page, edited');   // the old page puts its card back in the shared entry
    assert.ok((await stored(old, KEPT)).includes('edited'), 'precondition: it is back in the shared entry');
    await old.close();
    await page.bringToFront();
    await reload(page);
    await page.waitForFunction(() => _pendingSaves.length === 0 && !cards.some((c) => c._unsynced), { timeout: 30000 });
    assert.deepEqual(await keptTitles(page), []);
    assert.equal((await serverCards(server.baseUrl)).filter((c) => c.title.startsWith('from the old page')).length, 1, 'one card on the server');
    assert.ok(net.asked.every((id) => oldNet.asked.includes(id)), 'always by the same request id');
  }, opts());
});

test('#2840 U22 the built-in tests leave a person\'s unconfirmed moves as they were, and none of their own', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await openBoard(browser, server.baseUrl);
    await page.evaluate(() => { stopBoardPolling(); _recordMove('mine', { cardId: 'k1', touched: ['backlog'] }); _recordMove('mine-settled', { cardId: 'k2', touched: ['backlog'] }); });
    await page.addScriptTag({ url: '/tests.js' });
    const seen = await page.evaluate(async () => {
      const seen = []; const now = () => seen.push(Object.keys(_readMoveRecord()).sort());
      testResults.length = 0;
      test('records a move', () => { now(); _recordMove('a test\'s', { cardId: 'x', touched: [] }); now(); _forgetMoves(['mine-settled']); });
      test('starts without it', () => { now(); _recordMove('a last one', { cardId: 'x', touched: [] }); const o = _readMoveRecord(); o.meanwhile = { cardId: 'k3', touched: ['backlog'] }; localStorage.setItem(MOVE_RECORD_KEY, JSON.stringify(o)); });
      await runTests(); now();
      return seen;
    });
    assert.deepEqual(seen, [['mine', 'mine-settled'], ['a test\'s', 'mine', 'mine-settled'], ['mine'], ['meanwhile', 'mine', 'mine-settled']]);
  }, opts());
});
