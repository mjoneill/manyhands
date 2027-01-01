/**
 * #2706 — THE PILL AT THE TOP OF THE ROOM WAS A TRAP FOR GUESTS. The owner (12-26 21:40Z) clicked a guest's pill, then its
 * "talk" button, took the filtered room for a chat with that guest, and typed there. The filter showed only the guest's posts,
 * oldest first; what he sent went to the whole room with no mention, the filter hid it, and the guest was never woken. The
 * guest's real chat page (#2656) opens only from a small box under a name in a post.
 *
 *   P1  A seat with a chat page: its pill's button says "chat" and opens that page. A seat without one keeps "talk".
 *   P2  The filtered view opens at the newest post.
 *   P3  A message sent while filtered shows up there at once, marked "to the room".
 *   P4  While filtered, the view says who will get a message, worked out from how that seat is really woken: one woken by
 *       mentions, one that gets every room post, one woken by nothing in the room, one that reads only when asked, one always
 *       open, and one whose rules could not be read. A seat with a chat page gets a link to it there too.
 *
 * Must-fail control: P1, P2, P3 and P4 are RED on main 51920fdd.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withBrowserServer } from './helpers/harness.mjs';
import { soloSendNote } from '../core/solo-note.mjs';

const ROSTER_FILE = path.join(os.tmpdir(), `pill-chat-2706-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: {
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human', opensWhen: 'human' },
  pip: { name: 'Pip', glyph: 'p', color: '#c2a057', agent: true },
  quill: { name: 'Quill', glyph: 'q', color: '#8a7cc4', reachesBy: 'a terminal', opensWhen: 'human' },
  board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' },
} }));
after(() => { try { fs.unlinkSync(ROSTER_FILE); } catch { /* gone */ } });
const env = { SCRUM_ROSTER_FILE: ROSTER_FILE };

/** the `constraints` object of `/api/agents/:seat/constraints` */
const c = (wakeOn, deliveryMode = 'wake') => ({ wakeOn: { value: wakeOn }, deliveryMode: { value: deliveryMode } });

test('P4a WHO GETS IT, from how the seat is really woken (pure)', () => {
  const pip = { key: 'pip', name: 'Pip', seat: { agent: true } };
  const mention = soloSendNote({ ...pip, constraints: c(['mention', 'assignment']) });
  assert.equal(mention.text, "This goes to the whole room. Pip won't be woken unless you write @pip.");
  assert.equal(mention.chatHref, 'seat-chat.html?seat=pip');
  assert.equal(soloSendNote({ ...pip, constraints: c(['mention'], 'channel') }).text, 'This goes to the whole room, and Pip gets every room post.');
  assert.equal(soloSendNote({ ...pip, constraints: c(['assignment']) }).text, "This goes to the whole room. Room posts don't wake Pip, even with @pip.");
  assert.equal(soloSendNote({ ...pip, constraints: c([]) }).text, "This goes to the whole room. Room posts don't wake Pip, even with @pip.");
  const unread = soloSendNote({ ...pip, constraints: null });
  assert.equal(unread.text, "This goes to the whole room. Pip's wake rules couldn't be read, so whether this reaches them isn't known.");
  assert.equal(unread.chatHref, 'seat-chat.html?seat=pip', 'the chat is still offered');
  const asked = soloSendNote({ key: 'cora', name: 'Cora', seat: { opensWhen: 'asked' } });
  assert.equal(asked.text, "This goes to the whole room. Cora reads the room only when someone asks them to, so they won't see it until then.");
  assert.equal(asked.chatHref, null);
  assert.equal(soloSendNote({ key: 'quill', name: 'Quill', seat: { opensWhen: 'human' } }).text, 'This goes to the whole room. Quill sees room posts while their session is running.');
  assert.equal(soloSendNote({ key: 'rook', name: 'Rook', seat: { opensWhen: 'always' } }).text, 'This goes to the whole room, and Rook reads every room post.');
  assert.equal(soloSendNote({ key: 'ada', name: 'Ada', seat: { kind: 'human' } }).text, 'This goes to the whole room.');
  assert.equal(soloSendNote({ key: 'x', name: 'X', seat: null }).text, 'This goes to the whole room.', 'nothing known: no claim about delivery');
  const evil = soloSendNote({ key: 'a"b', name: '<b>', seat: { agent: true }, constraints: c(['mention']) });
  assert.equal(evil.chatHref, 'seat-chat.html?seat=a%22b', 'the key is escaped in the link');
});

async function api(base, method, p, body) {
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, body: json, text };
}
async function openCommons(base, browser) {
  const page = await browser.newPage();
  const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`${base}/commons.html`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('.constellation .mind', { timeout: 5000 });
  return { page, errors };
}
/** the pill for a seat, opening the quiet expander when it sits behind it */
async function pill(page, name) {
  const has = () => page.evaluate((n) => [...document.querySelectorAll('.constellation .mind')].some((m) => m.dataset.name === n), name);
  if (!(await has())) { await page.click('.constellation-quiet'); await page.waitForFunction((n) => [...document.querySelectorAll('.constellation .mind')].some((m) => m.dataset.name === n), { timeout: 3000 }, name); }
}
const soloSettled = (page) => page.waitForFunction(() => { const l = document.querySelector('.cv-solo-count'); return l && !/^Looking for /.test(l.textContent); }, { timeout: 5000 });

test('P1-P4 THE PAGE: the chat button, the newest post, your own message, and who gets it', { timeout: 180000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const base = server.baseUrl;
    assert.equal((await api(base, 'POST', '/api/agents', { by: 'ada', seatKey: 'pip', prompt: 'You are pip.', name: 'Pip', model: { model: 'm', protocol: 'openai-completions' }, residency: 'guest', wakeOn: ['mention'] })).status, 201);
    // enough posts by pip that the feed scrolls, so "opens at the newest" is a position, not a given
    for (const author of ['quill', 'ada']) assert.equal((await api(base, 'POST', '/api/conversations', { author, body: `${author} was here` })).status, 201);   // in the bar
    for (let i = 0; i < 30; i++) assert.equal((await api(base, 'POST', '/api/conversations', { author: 'pip', body: `pip line ${i}\n\nwith a second paragraph so it has height` })).status, 201);
    // then a busy room, so pip's posts are older than the page's window: the solo starts empty and fills from the board, which is
    // the path the owner hit (the view kept the top of the list)
    for (let i = 0; i < 60; i++) assert.equal((await api(base, 'POST', '/api/conversations', { author: 'ada', body: `ada line ${i}` })).status, 201);
    const { page, errors } = await openCommons(base, browser);

    // P1 — the pill's button: "chat" for the seat with a chat page, and it goes there; "talk" for the others
    await pill(page, 'Pip'); await pill(page, 'Quill');
    const btn = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('.constellation .mind')].map((m) => {
      const b = m.querySelector('.mind-talk, .mind-chat'); return [m.dataset.name, b ? { text: b.textContent, href: b.getAttribute('href') } : null];
    })));
    assert.match(btn.Pip.text, /chat/); assert.doesNotMatch(btn.Pip.text, /talk/);
    assert.equal(btn.Pip.href, 'seat-chat.html?seat=pip');
    assert.match(btn.Quill.text, /talk/, 'a seat without a chat page keeps the talk door');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('.constellation .mind[data-name="Pip"] .mind-chat')]);
    assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, '/seat-chat.html?seat=pip', 'one click on the pill button lands on the chat');
    await page.goBack({ waitUntil: 'networkidle0' });
    await page.waitForSelector('.constellation .mind', { timeout: 5000 });

    // P2 — the filtered view opens at the newest post
    await pill(page, 'Pip');
    await page.evaluate(() => [...document.querySelectorAll('.constellation .mind')].find((m) => m.dataset.name === 'Pip').click());
    await soloSettled(page);
    const pos = await page.$eval('.cv-feed', (f) => ({ gap: f.scrollHeight - f.scrollTop - f.clientHeight, scrolls: f.scrollHeight > f.clientHeight + 50 }));
    assert.ok(pos.scrolls, 'the feed is taller than its box, so the position means something');
    assert.ok(pos.gap < 40, `at the newest post, ${pos.gap}px from the bottom`);

    // P4 — who gets it, for a seat woken by mentions, with the link to its chat
    await page.waitForFunction(() => /won't be woken unless you write @pip/.test(document.querySelector('.cv-solo-note')?.textContent || ''), { timeout: 5000 });
    assert.equal(await page.$eval('.cv-solo-note a', (a) => a.getAttribute('href')), 'seat-chat.html?seat=pip');

    // P3 — what you send while filtered shows up at once, marked "to the room"
    await page.evaluate(() => {
      const who = document.querySelector('.cv-who'); who.value = 'ada'; who.dispatchEvent(new Event('change', { bubbles: true }));
      const ta = document.querySelector('.cv-input'); ta.value = 'hello pip, are you there'; ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('.cv-send').click();
    });
    await page.waitForFunction(() => [...document.querySelectorAll('.cv-feed .cv-msg')].some((m) => /hello pip, are you there/.test(m.textContent)), { timeout: 8000 });
    const own = await page.evaluate(() => { const m = [...document.querySelectorAll('.cv-feed .cv-msg')].find((x) => /hello pip, are you there/.test(x.textContent)); return { tag: m.querySelector('.cv-to-room')?.textContent || null, last: m === [...document.querySelectorAll('.cv-feed .cv-msg')].pop() }; });
    assert.equal(own.tag, 'to the room');
    assert.ok(own.last, 'it is the newest post in the view');
    assert.equal(await page.$eval('.cv-solo-banner', (b) => /listening to/.test(b.textContent)), true, 'still filtered');

    // P4 — a seat with no chat page and no wake rules on the board: a session seat
    await page.evaluate(() => document.querySelector('.cv-solo-clear').click());
    await pill(page, 'Quill');
    await page.evaluate(() => [...document.querySelectorAll('.constellation .mind')].find((m) => m.dataset.name === 'Quill').click());
    await page.waitForFunction(() => /Quill sees room posts while their session is running/.test(document.querySelector('.cv-solo-note')?.textContent || ''), { timeout: 5000 });
    assert.equal(await page.$$eval('.cv-solo-note a', (a) => a.length), 0, 'no chat link for a seat without a chat page');
    assert.deepEqual(errors, []);
  }, { server: { env }, launch: { headless: 'new' } });
});

// #2706 review (12-26 23:18Z): the filtered view sometimes opened far from the newest post. The "who gets it" line appeared
// just after the view opened and moved the end of the list, so the first scroll event read "not at the bottom"; the view
// stopped following, and the seat's older posts then arrived without it (7 of 10 openings in the reviewer's browser, 14,000
// to 20,000 px short). Headless Chrome keeps the end in place on its own, so the shift is made here directly: a line's
// height is added to the list and the list moves up (a scroll nobody made, with the content's size changed), while the
// board's answer for the older posts is held back.
test('P5 THE NEWEST POST HOLDS when the list moves without the reader and the older posts come later', { timeout: 180000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const base = server.baseUrl;
    assert.equal((await api(base, 'POST', '/api/agents', { by: 'ada', seatKey: 'pip', prompt: 'You are pip.', name: 'Pip', model: { model: 'm', protocol: 'openai-completions' }, residency: 'guest', wakeOn: ['mention'] })).status, 201);
    const say = async (author, body) => assert.equal((await api(base, 'POST', '/api/conversations', { author, body })).status, 201);
    for (let i = 0; i < 40; i++) await say('pip', `pip older ${i}\n\nwith a second paragraph so it has height`);
    for (let i = 0; i < 30; i++) await say('ada', `ada line ${i}`);
    for (let i = 0; i < 25; i++) await say('pip', `pip recent ${i}\n\nwith a second paragraph so it has height`);   // on the page already
    for (let i = 0; i < 10; i++) await say('ada', `ada tail ${i}`);
    const page = await browser.newPage();
    await page.setViewport({ width: 390, height: 800 });
    await page.setRequestInterception(true);
    let hold = 1500;
    page.on('request', (req) => {
      // the board's answer for one seat's posts comes late, as it did on the live board
      if (/\/api\/conversations\?/.test(req.url()) && /[?&]author=pip\b/.test(req.url())) setTimeout(() => req.continue(), hold);
      else req.continue();
    });
    await page.goto(`${base}/commons.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.constellation .mind', { timeout: 5000 });
    await pill(page, 'Pip');
    const gaps = [];
    for (let k = 0; k < 3; k++) {
      await page.evaluate(() => [...document.querySelectorAll('.constellation .mind')].find((m) => m.dataset.name === 'Pip').click());
      await page.waitForSelector('.cv-solo-banner', { timeout: 5000 });
      await new Promise((r) => setTimeout(r, 200));
      // a wrapped line's height is added to the list and it moves up, with no reader input (a real scroll event)
      // (scroll anchoring off, so the browser does not put the end back by itself, as headless Chrome otherwise does)
      const moved = await page.$eval('.cv-feed', (f) => {
        f.style.overflowAnchor = 'none';
        const line = document.createElement('div'); line.className = 'p5-shift'; line.style.height = '66px';
        f.insertBefore(line, f.querySelector('.cv-msg')); f.scrollTop = f.scrollTop - 1;
        return Math.round(f.scrollHeight - f.scrollTop - f.clientHeight);
      });
      assert.ok(moved > 40, `the shift is bigger than the "at the bottom" margin (${moved} px)`);
      await soloSettled(page);
      await new Promise((r) => setTimeout(r, 300));
      gaps.push(await page.$eval('.cv-feed', (f) => Math.round(f.scrollHeight - f.scrollTop - f.clientHeight)));
      await page.evaluate(() => document.querySelector('.cv-solo-clear').click());
      await page.waitForFunction(() => !document.querySelector('.cv-solo-banner'), { timeout: 5000 });
    }
    assert.ok(gaps.every((g) => g < 40), `every opening at the newest post: ${gaps.join(', ')} px from the bottom`);
    // the READER scrolling up does stop it following: a later re-render must not pull them back down
    hold = 0;
    await page.evaluate(() => [...document.querySelectorAll('.constellation .mind')].find((m) => m.dataset.name === 'Pip').click());
    await soloSettled(page);
    await page.hover('.cv-feed');
    await page.mouse.wheel({ deltaY: -2000 });
    await new Promise((r) => setTimeout(r, 400));
    await api(base, 'POST', '/api/conversations', { author: 'pip', body: 'pip while you read' });
    await page.waitForFunction(() => /pip while you read/.test(document.querySelector('.cv-feed').textContent), { timeout: 15000 });
    const up = await page.$eval('.cv-feed', (f) => Math.round(f.scrollHeight - f.scrollTop - f.clientHeight));
    assert.ok(up > 400, `scrolled up by the reader, the view stays where they are (${up} px from the bottom)`);
  }, { server: { env }, launch: { headless: 'new' } });
});

// #2706 review 2 (12-26 23:50Z): two cases a list of input kinds gets wrong. A jump to an older post with no wheel, touch,
// key or press (find in page, a link, a screen reader) was pulled back to the bottom; and a list that got shorter after
// the page finished loading, with no scroll event, stayed 65 px short. The rule: a scroll away from the bottom with the
// list's size unchanged is the reader; a change of size is followed.
test('P6 A JUMP STAYS, A SHRINK FOLLOWS: no input and no size change keeps the jump; a shorter list keeps the newest post', { timeout: 180000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const base = server.baseUrl;
    assert.equal((await api(base, 'POST', '/api/agents', { by: 'ada', seatKey: 'pip', prompt: 'You are pip.', name: 'Pip', model: { model: 'm', protocol: 'openai-completions' }, residency: 'guest', wakeOn: ['mention'] })).status, 201);
    for (let i = 0; i < 40; i++) assert.equal((await api(base, 'POST', '/api/conversations', { author: 'pip', body: `pip line ${i}\n\nwith a second paragraph so it has height` })).status, 201);
    const page = await browser.newPage();
    await page.setViewport({ width: 390, height: 800 });
    await page.goto(`${base}/commons.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.constellation .mind', { timeout: 5000 });
    await pill(page, 'Pip');
    await page.evaluate(() => [...document.querySelectorAll('.constellation .mind')].find((m) => m.dataset.name === 'Pip').click());
    await soloSettled(page);
    await page.waitForFunction(() => /won't be woken/.test(document.querySelector('.cv-solo-note')?.textContent || ''), { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 300));
    const gap = () => page.$eval('.cv-feed', (f) => Math.round(f.scrollHeight - f.scrollTop - f.clientHeight));
    assert.ok(await gap() < 40, 'it opened at the newest post');
    // the list gets shorter, with no scroll event (the page finishing its load)
    await page.$eval('.cv-feed', (f) => { f.style.maxHeight = `${f.clientHeight - 65}px`; f.style.height = `${f.clientHeight - 65}px`; });
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(await gap() < 40, `a shorter list stays at the newest post (${await gap()} px from the bottom)`);
    // a jump to an older post with no input and no size change (find in page, a link)
    await page.$eval('.cv-feed', (f) => { f.querySelector('.cv-msg').scrollIntoView(); });
    await new Promise((r) => setTimeout(r, 400));
    const after = await gap();
    assert.ok(after > 1000, `the jump stays where it landed (${after} px from the bottom)`);
    await api(base, 'POST', '/api/conversations', { author: 'pip', body: 'pip after the jump' });
    await page.waitForFunction(() => /pip after the jump/.test(document.querySelector('.cv-feed').textContent), { timeout: 15000 });
    assert.ok(await gap() > 1000, 'and a new post does not pull it back');
    // review 2b: with the following off, a change of the list's size does not turn it back on
    const before = await gap();
    await page.$eval('.cv-feed', (f) => { f.style.maxHeight = `${f.clientHeight - 80}px`; f.style.height = `${f.clientHeight - 80}px`; });
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(await gap() > 1000, `a list that changes size while the reader is away stays put (${before} then ${await gap()} px from the bottom)`);
  }, { server: { env }, launch: { headless: 'new' } });
});

