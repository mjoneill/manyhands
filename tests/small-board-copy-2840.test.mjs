/**
 * #2840 — THE COPY OF THE BOARD THAT A BROWSER KEEPS FOR WHEN THE SERVER IS AWAY FITS, AND SAYS WHAT IT LEAVES OUT.
 *
 * It held every card with its preview, more than a browser keeps for one site, and beside the unread badge's list one of
 * the two was refused without a word. It now leaves out the Done cards and the previews. Every card it does hold is whole,
 * so none can come back with an emptied field and be saved that way.
 *
 *   C1  what is kept: every card that is not Done, whole but for its text, in characters the browser stores in one byte.
 *   C2  the server is away: those cards are shown, and the page says that the Done ones are not.
 *   C3  the server is back: the whole board returns by itself, and the line goes.
 *   C4  today's sizes fit together with the badge's list, whichever is saved first.
 *   C5  an older page reads the copy and writes it back: every word is as it was, also one that looks like a code.
 *   C6  a card that came from the copy is edited once the server is back: its text is still there afterwards.
 *   C8  a card added straight into Done that the server has not confirmed stays in the copy, text and all.
 *   C7  no room for the copy, or for the badge's list: the page says so, once.
 *
 * The real page, a real server, a real browser.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeBoardFixture, withBrowserServer } from './helpers/harness.mjs';

const COPY = 'manyhands'; const LIST = 'manyhands:commons:unread.v2';
const ODD = 'an arrow → a balloon 🎈, an ā, and the letters \\u2026 as typed';
const ts = '2026-09-01T00:00:00.000Z';
const card = (n, over = {}) => ({
  id: `k${n}`, shortId: n, title: `card ${n}`, description: `the text of card ${n}. ${'d'.repeat(600)}`, type: 'task', column: 'backlog', order: n,
  assignees: ['unassigned'], labels: ['one'], priority: 'p2', for: '', createdAt: ts, updatedAt: ts, version: 1,
  relationships: { relatedTo: [], blockedBy: [], supersedes: [], derivedFrom: [], supersededBy: [] }, ...over,
});
const blockedBy = (...ids) => ({ relationships: { relatedTo: [], blockedBy: ids, supersedes: [], derivedFrom: [], supersededBy: [] } });
const board = () => makeBoardFixture({ cards: [
  card(1, { title: ODD }), card(2, { column: 'in-progress' }), card(3, blockedBy(4)), card(4, { column: 'done' }), card(5, { column: 'done' }),
], nextShortId: 6 });
const opts = () => ({ server: { board: board() }, launch: { headless: 'new' } });

const openBoard = async (browser, baseUrl, path = '/') => {
  const page = await browser.newPage();
  page.on('dialog', (d) => (d.type() === 'beforeunload' ? d.accept() : d.dismiss()).catch(() => {}));
  const net = { away: false, feed: false };
  await page.setRequestInterception(true);
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (net.feed && !net.away && u.pathname === '/api/conversations') {   // the badge keeps its list only where the server serves the room by commit
      const body = u.searchParams.has('afterCommit') ? { conversations: [], nextAfterCommit: 'end', phase: 'live' } : [];
      r.respond({ status: 200, contentType: 'application/json', headers: { 'X-Commit-Feed': '1' }, body: JSON.stringify(body) }).catch(() => {}); return;
    }
    (net.away && u.pathname.startsWith('/api/') ? r.abort('internetdisconnected') : r.continue()).catch(() => {});
  });
  await page.goto(`${baseUrl}${path}`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => typeof cards !== 'undefined' && cards.length === 5, { timeout: 8000 });
  return { page, net };
};
const reloadAway = async (page, net, url = null) => {
  net.away = true;
  if (url) await page.goto(url, { waitUntil: 'domcontentloaded' }); else await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('.save-status__text')?.textContent.startsWith('Offline'), { timeout: 20000 });
};
const status = (page) => page.$eval('.save-status', (el) => ({ shown: el.dataset.shown === '1', text: el.querySelector('.save-status__text').textContent }));
const copy = (page) => page.evaluate((k) => localStorage.getItem(k), COPY);
const numbers = (page) => page.evaluate(() => cards.map((c) => c.shortId).sort((a, b) => a - b));

test('#2840 C1 the copy holds every card that is not Done, whole but for its text, in one-byte characters', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const { page } = await openBoard(browser, server.baseUrl);
    const raw = await copy(page); const kept = JSON.parse(raw);
    assert.deepEqual(kept.map((c) => c.shortId).sort(), [1, 2, 3]);
    const live = await page.evaluate(() => cards.map((c) => JSON.parse(JSON.stringify(c))));
    for (const k of kept) {
      const { description, descriptionExcerpt, ...rest } = live.find((c) => c.id === k.id);
      assert.ok(descriptionExcerpt, 'precondition: the page itself has the preview');
      assert.deepEqual(k, rest, 'every other field is there');
    }
    assert.ok(/^[\x00-\xff]*$/.test(raw), 'no character that makes the browser store two bytes for each');
    await page.evaluate(async () => { const c = cards.find((x) => x.shortId === 2); await ensureCardDescription(c); saveToLocalStorage(); });
    assert.equal(JSON.parse(await copy(page)).some((c) => 'description' in c), false, 'nor does a text that was opened meanwhile go in');
  }, opts());
});

test('#2840 C2 the server is away: the cards that are not Done are shown, and the page says the Done ones are not', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const { page, net } = await openBoard(browser, server.baseUrl);
    await reloadAway(page, net);
    assert.deepEqual(await numbers(page), [1, 2, 3]);
    assert.ok(await page.evaluate((t) => [...document.querySelectorAll('.card')].some((el) => el.textContent.includes(t)), ODD));
    assert.match((await status(page)).text, /Done cards/);
    const empty = await page.evaluate(() => [...document.querySelectorAll('.empty-state')].map((el) => el.textContent));
    assert.ok(empty.some((t) => /Done cards/.test(t)) && !empty.includes('No cards yet'), `the Done column doesn't claim to be empty: ${empty}`);
    const why = await page.$eval('.relationship-badge-blocked', (el) => el.title);
    assert.match(why, /#4/); assert.doesNotMatch(why, /not found/);
    await reloadAway(page, net, `${server.baseUrl}/?card=4`);
    const said = await page.evaluate(() => document.body.textContent);
    assert.doesNotMatch(said, /No card #4 on this board/, 'a link to a Done card does not say that it is gone');
    assert.match(said, /#4 isn.t in the copy/);
  }, opts());
});

test('#2840 C3 the server is back: the whole board returns by itself, and the line goes', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const { page, net } = await openBoard(browser, server.baseUrl);
    await reloadAway(page, net);
    net.away = false;
    await page.waitForFunction(() => cards.length === 5, { timeout: 90000 });
    assert.equal((await status(page)).shown, false, 'it no longer says it is offline');
    assert.equal(await page.evaluate(() => [...document.querySelectorAll('.empty-state')].some((el) => /Done cards/.test(el.textContent))), false);
    await page.evaluate(() => { stopBoardPolling(); for (let i = cards.length - 1; i >= 0; i--) if (cards[i].column === 'done') cards.splice(i, 1); renderBoard(); });
    const empty = await page.evaluate(() => [...document.querySelectorAll('.empty-state')].map((el) => el.textContent));
    assert.equal(empty.some((t) => /Done cards/.test(t)), false, 'an empty Done column is empty again');
  }, opts());
});

/** A made-up board of today's size, and a made-up list as long as today's. */
const todaysSize = (page) => page.evaluate(() => {
  const proto = JSON.parse(JSON.stringify(cards.find((c) => c.shortId === 1))); cards.length = 0;
  for (let n = 1; n <= 2700; n++) cards.push({ ...proto, id: `big${n}`, shortId: n, column: n <= 1360 ? 'done' : 'backlog', title: `→ ${'t'.repeat(150)}`, acceptance: 'a'.repeat(330), descriptionExcerpt: '→'.repeat(600) });
  return JSON.stringify(cards).length;
});
const putList = (page) => page.evaluate((k) => { try { localStorage.setItem(k, JSON.stringify({ cursor: 'x', unread: [], known: 'k'.repeat(2110000) })); return true; } catch { return false; } }, LIST);

for (const first of ['the cards', 'the list']) {
  test(`#2840 C4 today's sizes fit together, ${first} saved first`, async () => {
    await withBrowserServer(async ({ server, browser }) => {
      const { page } = await openBoard(browser, server.baseUrl);
      await page.evaluate(() => { localStorage.clear(); stopBoardPolling(); });
      assert.ok(await todaysSize(page) > 4e6, 'precondition: whole, the board is as big as today\'s');
      if (first === 'the list') assert.equal(await putList(page), true);
      await page.evaluate(() => saveToLocalStorage());
      if (first === 'the cards') assert.equal(await putList(page), true, 'the list fits beside the copy');
      assert.equal(JSON.parse(await copy(page) ?? '[]').length, 1340, 'the copy was kept');
    }, opts());
  });
}

test('#2840 C5 an older page reads the copy and writes it back: every word is as it was', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const { page, net } = await openBoard(browser, server.baseUrl);
    await page.evaluate((k) => localStorage.setItem(k, JSON.stringify(JSON.parse(localStorage.getItem(k)))), COPY);   // what the page before this did
    assert.ok((await copy(page)).includes('→'), 'precondition: written the old way');
    await reloadAway(page, net);
    assert.equal(await page.evaluate(() => cards.find((c) => c.shortId === 1).title), ODD);
    await page.evaluate(() => saveToLocalStorage());
    await reloadAway(page, net);
    assert.equal(await page.evaluate(() => cards.find((c) => c.shortId === 1).title), ODD);
  }, opts());
});

test('#2840 C6 a card that came from the copy is edited once the server is back: its text is still there', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const { page, net } = await openBoard(browser, server.baseUrl);
    await reloadAway(page, net);
    await page.evaluate(() => stopBoardPolling());   // so that the card on the page is still the one from the copy
    const edit = () => page.evaluate(() => document.querySelector('.card[data-id="k2"] .card-edit-btn').click());
    await edit();
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(await page.$('.card .edit-title'), null, 'without the server the editor does not open on an empty text');
    net.away = false;
    await edit();
    await page.waitForSelector('.card .edit-title', { timeout: 5000 });
    await page.evaluate(() => { const el = document.querySelector('.card .edit-title'); el.value = 'a new title'; el.dispatchEvent(new Event('input')); document.querySelector('.card .btn-save-edit').click(); });
    await page.waitForFunction(() => cards.find((c) => c.id === 'k2').title === 'a new title' && _pendingSaves.length === 0, { timeout: 15000 });
    const now = await (await fetch(`${server.baseUrl}/api/cards/2`)).json(); const was = board().cards.find((c) => c.shortId === 2);
    assert.equal(now.title, 'a new title');
    for (const f of ['description', 'labels', 'priority', 'assignees', 'column', 'type']) assert.deepEqual(now[f], was[f], f);
  }, opts());
});

const fill = (page) => page.evaluate(() => {
  let lo = 0, hi = 12e6;
  while (hi - lo > 1) { const m = Math.floor((lo + hi) / 2); try { localStorage.setItem('made-up', 'x'.repeat(m)); lo = m; } catch { hi = m; } }
  localStorage.setItem('made-up', 'x'.repeat(lo));
});

test('#2840 C7 no room for the copy, or for the badge\'s list: the page says so, once', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const { page, net } = await openBoard(browser, server.baseUrl);
    assert.doesNotMatch((await status(page).catch(() => ({ text: '' }))).text, /no room/, 'not while there is room');
    await page.evaluate((k) => localStorage.removeItem(k), COPY);
    await fill(page);
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForFunction(() => /no room/.test(document.querySelector('.save-status__text')?.textContent ?? ''), { timeout: 10000 });
    assert.equal(await copy(page), null, 'precondition: it was refused');
    await page.evaluate(() => { _setSaveStatus('idle'); saveToLocalStorage(); });
    assert.equal((await status(page)).shown, false, 'once in a visit');
    await page.evaluate(() => localStorage.removeItem('made-up'));
    net.feed = true;
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForFunction((k) => localStorage.getItem(k) !== null, { timeout: 10000 }, LIST);
    assert.ok(await copy(page), 'precondition: there is room again');
    assert.equal((await status(page).catch(() => ({ shown: false }))).shown, false, 'and nothing is said');
    await page.evaluate((k) => localStorage.removeItem(k), LIST);
    await fill(page);
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForFunction(() => /no room to keep the list of posts/.test(document.querySelector('.save-status__text')?.textContent ?? ''), { timeout: 10000 });
    assert.ok(await copy(page), 'precondition: the copy stayed, only the list was refused');
  }, opts());
});

test('#2840 C8 an unconfirmed card added straight into Done stays in the copy, text and all', async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const { page, net } = await openBoard(browser, server.baseUrl);
    net.away = true;
    await page.evaluate(() => { stopBoardPolling(); addCard('added into Done', 'its own text', 'task', 'unassigned', [], 'done'); saveToLocalStorage(); });
    assert.equal(await page.evaluate(() => cards.find((c) => c.title === 'added into Done').column), 'done', 'precondition');
    const kept = JSON.parse(await copy(page)).find((c) => c.title === 'added into Done');
    assert.equal(kept?.description, 'its own text');
  }, opts());
});
