/**
 * #2819 — THE ROOM SHOWS AT A GLANCE THAT A GUEST IS BUSY, AND SAYS WHY WHEN ASKED. The long status line took too much of the
 * page (#2811), so a ring around the guest's dot carries the glance, and the whole line is in a popup.
 *
 *   R0  every state has one ring, and no state that needs somebody turns (pure)
 *   R1  busy: the ring turns, in the guest's own color, and the row is no taller than with nobody busy
 *   R2  the mouse shows the whole line, readable, and leaving hides it; the guest's own page link still works as before
 *   R3  the keyboard shows it, Escape hides it, and the focus stays
 *   R4  on a phone a tap shows it, inside the screen, and a tap elsewhere hides it; the tap still filters to that guest
 *   R5  trouble shows without a mouse: a still amber ring. A message nobody has picked up: a still ring in the guest's color
 *   R6  a board that cannot be read is neither busy nor quiet
 *   R7  with animation turned off the ring is drawn and does not turn
 *   R8  the open popup follows the state, lives through a new post and a resized window, and goes when the guest is folded away
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withBrowserServer } from './helpers/harness.mjs';
import { nowTime, nowWords, ringOf } from '../core/seat-now-view.mjs';

const ROSTER_FILE = path.join(os.tmpdir(), `guest-ring-2819-${process.pid}.json`);
const COLOR = '#57acc2'; const OWN = 'rgb(87, 172, 194)';
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: {
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human', opensWhen: 'human' },
  pip: { name: 'Pip', glyph: 'p', color: COLOR, agent: true },
  board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' },
} }));
after(() => { try { fs.unlinkSync(ROSTER_FILE); } catch { /* gone */ } });

const at = (ms) => new Date(Date.now() + ms).toISOString();
const since = at(-60_000); const about = at(-70_000); const none = { waiting: 0, waitingSince: null };
const VIEWS = {
  working: { state: 'working', since, about, ...none },
  notes: { state: 'notes', since, about, ...none },
  model: { state: 'model', since, about, doing: 'working', ...none },
  waiting: { state: 'waiting', since, waiting: 2, waitingSince: since },
  stuck: { state: 'stuck', doing: 'working', since, about, ...none },
  failed: { state: 'failed', since, ...none },
  lost: { state: 'lost', since, ...none },
  'on-hold': { state: 'on-hold', until: at(600_000), ...none },
  stopped: { state: 'stopped', until: at(600_000), ...none },
  quiet: { state: 'quiet', ...none },
};
const BUSY = ['working', 'notes', 'model']; const TROUBLE = ['stuck', 'failed', 'lost', 'on-hold', 'stopped'];

test('#2819 R0 one ring for each state, and nothing that needs somebody is drawn as busy', () => {
  for (const s of BUSY) assert.equal(ringOf(VIEWS[s]), 'busy', s);
  for (const s of TROUBLE) assert.equal(ringOf(VIEWS[s]), 'trouble', s);
  assert.equal(ringOf(VIEWS.waiting), 'waiting');
  assert.equal(ringOf(VIEWS.quiet), 'none');
  for (const v of [undefined, null, {}, { state: 'something new' }]) assert.equal(ringOf(v), 'unknown', JSON.stringify(v));
});

test('#2819 R1–R8 the ring and the popup, on the real page', { timeout: 240_000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const base = server.baseUrl;
    const send = async (p, body) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); assert.equal(r.status, 201, `${p} ${await r.text()}`); };
    await send('/api/agents', { by: 'ada', seatKey: 'pip', prompt: 'You are pip.', name: 'Pip', model: { model: 'm', protocol: 'openai-completions' }, residency: 'guest', wakeOn: ['mention'] });
    for (const author of ['pip', 'ada']) await send('/api/conversations', { author, body: `${author} was here` });

    let now = VIEWS.quiet;   // what the board answers about pip; null plays a board that can't be read
    const open = async (viewport, media = []) => {
      const page = await browser.newPage(); await page.setViewport(viewport); if (media.length) await page.emulateMediaFeatures(media);
      const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
      await page.setRequestInterception(true);
      page.on('request', (r) => {
        if (new URL(r.url()).pathname !== '/api/seats/now') return r.continue();
        return now ? r.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ seats: { pip: now } }) }) : r.abort();
      });
      await page.goto(`${base}/commons.html`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(CHIP, { timeout: 10_000 });
      return { page, errors };
    };
    const CHIP = '.mind[data-seat="pip"]';
    const ring = (page) => page.$eval(`${CHIP} .mind-light`, (e) => { const s = getComputedStyle(e, '::after');
      return { kind: e.dataset.ring, drawn: s.content !== 'none' && s.display !== 'none', turns: s.animationName !== 'none' && s.animationPlayState === 'running', angle: s.transform,
        color: s.borderTopColor, whole: s.borderTopColor === s.borderBottomColor, style: s.borderTopStyle, width: parseFloat(s.borderTopWidth) }; });
    const becomes = async (page, view) => { now = view; await page.bringToFront();
      await page.waitForFunction((s, k) => document.querySelector(`${s} .mind-light`)?.dataset.ring === k, { timeout: 15_000, polling: 100 }, CHIP, ringOf(view)); };
    /** the popup as a reader sees it: null when it is not on the screen */
    const popup = (page) => page.evaluate(() => { const e = document.getElementById('seat-now-popup'); if (!e || e.hidden) return null; const b = e.getBoundingClientRect(); let o = 1; for (let x = e; x; x = x.parentElement) o *= Number(getComputedStyle(x).opacity);
      const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return { text: e.textContent, opacity: o, onTop: e.contains(top), left: b.left, right: b.right, top: b.top, cut: e.scrollWidth > e.clientWidth + 1 }; });
    const shown = (page, text) => page.waitForFunction((t) => { const e = document.getElementById('seat-now-popup'); return e && !e.hidden && e.textContent === t; }, { timeout: 10_000, polling: 100 }, text);
    const gone = (page) => page.waitForFunction(() => document.getElementById('seat-now-popup')?.hidden !== false, { timeout: 5000, polling: 50 });
    /** the room the bar and this guest take up: [the bar's height, the guest's width] */
    const size = (page) => page.$eval(CHIP, (e) => JSON.stringify([document.getElementById('constellation').getBoundingClientRect().height, e.getBoundingClientRect().width]));

    const { page, errors } = await open({ width: 1100, height: 700 });
    await becomes(page, VIEWS.quiet); const still = await size(page);
    assert.equal((await ring(page)).drawn, false, 'nothing waiting: the dot alone');

    // R1
    for (const s of BUSY) {
      await becomes(page, VIEWS[s]); const a = await ring(page); await new Promise((r) => setTimeout(r, 150)); const b = await ring(page);
      assert.ok(a.drawn && a.turns && a.angle !== b.angle, `${s} turns: ${JSON.stringify([a, b])}`); assert.equal(a.color, OWN, `${s} in the guest's own color`);
      assert.equal(a.whole, false, 'the ring is open, so the turning can be seen');
      assert.equal(await size(page), still, `${s}: the row is no taller and the guest no wider`);
    }
    assert.equal(await popup(page), null, 'no words until somebody asks');

    // R2
    await becomes(page, VIEWS.working); const words = nowWords(VIEWS.working);
    await page.hover(`${CHIP} .mind-name`); await shown(page, words);
    const p = await popup(page); assert.ok(p.opacity > 0.99 && p.onTop && !p.cut && p.left >= 0 && p.right <= 1100, JSON.stringify(p));
    assert.equal(await size(page), still, 'and the row does not move');
    assert.equal(await page.$eval(CHIP, (e) => [e, ...e.querySelectorAll('*')].filter((x) => x.title).length), 0, 'no browser label comes up over the line');
    await page.mouse.move(600, 650); await gone(page);

    // R3
    await page.focus(`${CHIP} .mind-chat`); await shown(page, words);
    const said = await page.$eval(`${CHIP} .mind-chat`, (e) => document.getElementById(e.getAttribute('aria-describedby'))?.textContent);
    assert.equal(said, words, 'a screen reader hears the same line');
    await page.keyboard.press('Escape'); await gone(page);
    assert.equal(await page.evaluate(() => document.activeElement?.className), 'mind-chat', 'the focus stays');
    await page.evaluate(() => document.activeElement.blur());

    // R8
    await page.hover(`${CHIP} .mind-name`); await shown(page, words);
    now = VIEWS.stuck; await shown(page, nowWords(VIEWS.stuck));
    await send('/api/conversations', { author: 'ada', body: 'a new post while the popup is open' });
    await page.waitForFunction(() => /a new post while/.test(document.body.textContent), { timeout: 15_000, polling: 200 }); await new Promise((r) => setTimeout(r, 300));
    assert.equal((await popup(page))?.text, nowWords(VIEWS.stuck), 'a new post does not take it away');
    await page.mouse.move(600, 650); await gone(page); await page.focus(`${CHIP} .mind-chat`); await shown(page, nowWords(VIEWS.stuck));
    await send('/api/conversations', { author: 'ada', body: 'another one while the keyboard is there' });
    await page.waitForFunction(() => /another one while/.test(document.body.textContent), { timeout: 15_000, polling: 200 }); await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(await page.evaluate(() => [document.activeElement?.className, document.getElementById('seat-now-popup').hidden]), ['mind-chat', false], 'nor the keyboard from its place');
    await page.setViewport({ width: 520, height: 700 }); await new Promise((r) => setTimeout(r, 300));
    const moved = await popup(page); const { under, from } = await page.$eval(CHIP, (e) => { const b = e.getBoundingClientRect(); return { under: b.bottom, from: b.left }; });
    assert.ok(from + (moved?.right - moved?.left) > 520, `the line has to move over to fit here, or this shows nothing: ${JSON.stringify([from, moved])}`);
    assert.ok(moved && moved.top >= under && moved.top < under + 12 && moved.right <= 520, `a window that changes size takes the popup along: ${JSON.stringify([moved, under])}`);
    await page.setViewport({ width: 1100, height: 700 }); await page.evaluate(() => document.activeElement.blur()); await gone(page);

    // R5
    for (const s of TROUBLE) {
      await becomes(page, VIEWS[s]); const r = await ring(page);
      assert.ok(r.drawn && !r.turns && r.whole, `${s} is a whole, still ring: ${JSON.stringify(r)}`); assert.notEqual(r.color, OWN, `${s} is not the guest's own color`);
      assert.equal(await size(page), still, s);
    }
    const amber = (await ring(page)); await becomes(page, VIEWS.waiting); const w = await ring(page);
    assert.ok(w.drawn && !w.turns && w.whole && w.color === OWN, JSON.stringify(w));
    assert.ok(amber.width > w.width, 'trouble differs from waiting by more than its color');
    const apart = await page.$eval(CHIP, (e) => { const l = e.querySelector('.mind-light'); return e.querySelector('.mind-name').getBoundingClientRect().left - l.getBoundingClientRect().right; });
    assert.ok(apart > 2 * amber.width + 2, `the widest ring does not touch the name: ${apart}`);

    // R6
    await becomes(page, null); const u = await ring(page);
    assert.ok(u.drawn && !u.turns && u.color !== OWN && u.color !== amber.color, JSON.stringify(u));
    await page.hover(`${CHIP} .mind-name`); await shown(page, 'not known yet'); await page.mouse.move(600, 650); await gone(page);

    // a click still filters to that guest
    await becomes(page, VIEWS.working); await page.click(`${CHIP} .mind-name`); await page.waitForSelector(`${CHIP}.soloed`, { timeout: 5000 });
    assert.deepEqual(errors, []); await page.close();

    // R4
    now = VIEWS.lost; const phone = await open({ width: 340, height: 700, hasTouch: true, isMobile: true });
    await becomes(phone.page, VIEWS.lost); await phone.page.tap(`${CHIP} .mind-name`); await shown(phone.page, nowWords(VIEWS.lost));
    const t = await popup(phone.page); assert.ok(t.onTop && !t.cut && t.left >= 0 && t.right <= 340, JSON.stringify(t));
    assert.ok(await phone.page.$(`${CHIP}.soloed`), 'the tap filters, as a click does');
    await phone.page.touchscreen.tap(170, 690); await gone(phone.page); assert.deepEqual(phone.errors, []); await phone.page.close();

    // R7
    const calm = await open({ width: 1100, height: 700 }, [{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    await becomes(calm.page, VIEWS.working); const c = await ring(calm.page); assert.ok(c.drawn && !c.turns && !c.whole, JSON.stringify(c)); await calm.page.close();

    // R8, the last part: a guest that has not posted for a while is folded when it has nothing to say, popup and all
    now = VIEWS.quiet; const late = await open({ width: 1100, height: 700 });
    // #2837 — the page is three hours ahead, which late in the evening is tomorrow, and then it names the day. So the words it must
    // show are made on its clock, not on this test's.
    const AHEAD = 3 * 3600_000;
    await late.page.evaluate((ms) => { const real = Date.now; Date.now = () => real() + ms; }, AHEAD);
    await becomes(late.page, VIEWS.working); await late.page.focus(`${CHIP} .mind-chat`);
    await shown(late.page, nowWords(VIEWS.working, { fmt: (t) => nowTime(t, Date.now() + AHEAD) }));
    await late.page.waitForFunction((s) => Number(getComputedStyle(document.querySelector(s)).opacity) <= 0.9, { timeout: 5000, polling: 50 }, CHIP);   // the guest itself has faded, as far as a guest with news does
    assert.ok((await popup(late.page)).opacity > 0.99, 'and the words are not');
    now = VIEWS.quiet; const left = await late.page.waitForFunction((s) => !document.querySelector(s) && { popup: !document.getElementById('seat-now-popup').hidden }, { timeout: 15_000, polling: 50 }, CHIP);
    assert.deepEqual(await left.jsonValue(), { popup: false }, 'the popup goes in the same moment as the guest');
    assert.deepEqual(late.errors, []); await late.page.close();
  }, { server: { env: { SCRUM_ROSTER_FILE: ROSTER_FILE } } });
});
