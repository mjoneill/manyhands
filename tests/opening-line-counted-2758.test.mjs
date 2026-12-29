/**
 * #2758 — THE OPENING LINE IS PART OF THE PAGE'S SIZE (core/guest-chat.mjs chatWindow).
 *
 * The line that says whose turns these are, and what was left off, was put on after the page had been sized, so a page
 * that was nearly full ran past its setting by the length of that line. Measured here is the page AS HANDED OVER.
 *
 *   L1  Turns that fit alone but not with the line: the page makes room, with and without a saved place or a fresh start.
 *   L2  A page with room to spare is unchanged to the byte, and the line costs a turn only when it doesn't fit.
 *   L3  EVERY SETTING in a range, for each kind of page: never over. A cut makes the line longer, and the steps that fill the
 *       page after a cut (the newest lookup's text, one long message cut to fit) leave room for the line it then has.
 *   L4  The same with a block of earlier entries that appears, or grows, with the page's first cut.
 *   L5  THE WHOLE PAGE as the wake builds it, with notes so long that nothing is spare: inside the seat's setting, with
 *       and without a saved place.
 *
 * Made-up seats only: ada, bo, pip.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chatWindow, estimateTokens } from '../core/guest-chat.mjs';
import { guestOnce } from '../core/guest-loop.mjs';

const at = (n) => `2026-12-25T10:${String(n).padStart(2, '0')}:00.000Z`;
const row = (n, reply, lookup = null) => ({
  id: `https://scrumboard.local/model-call/11111111-2222-4333-8444-5555555555${String(n).padStart(2, '0')}`, agent: 'pip', ok: true, at: at(n),
  wake: { kind: 'mention', messageId: `p${n}` }, producedPost: `r${n}`, postedText: reply,
  ...(lookup ? { toolHops: [{ id: `h${n}`, name: 'search_all', arguments: { q: 'harbor' }, ok: true, rowCount: 3 }], lookups: [{ index: 0, text: lookup, removed: null }] } : {}),
});
const posts = (n, body = () => 'a question') => Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i + 1}`, { id: `p${i + 1}`, author: i % 2 ? 'bo' : 'ada', body: body(i + 1), createdAt: at(i + 1) }]));
/** The page as it is handed over, counted the way each turn is. */
const size = (w) => w.messages.reduce((n, m) => n + estimateTokens(m.content ?? '') + (m.tool_calls ? estimateTokens(m.tool_calls) : 0), 0);
const twelve = Array.from({ length: 12 }, (_, i) => row(i + 1, 'r'.repeat(1200)));
const key = (r) => ({ id: r.id, at: r.at });

test('L1 turns that fit alone but not with the line: the page makes room', () => {
  for (const [name, more, rows] of [
    ['nothing left off', {}, twelve],
    ['a saved place', { cut: key(twelve[1]) }, twelve],
    ['a fresh start', { freshFrom: at(3) }, twelve.slice(3)],
  ]) {
    const all = chatWindow({ rows, posts: posts(12), ...more, budgetTokens: 1e6 });
    assert.equal(all.dropped, 0, name); assert.ok(size(all) > all.tokens + 40, `CONTROL ${name}: the line has a size of its own`);
    const page = chatWindow({ rows, posts: posts(12), ...more, budgetTokens: all.tokens + 5 });   // the turns fit; the line doesn't
    assert.ok(size(page) <= all.tokens + 5, `${name}: ${size(page)} against ${all.tokens + 5}`);
    assert.ok(page.dropped > 0 && page.shown > 0, name); assert.match(page.messages[0].content, /This is your conversation so far\..*were left off/s);
  }
});

test('L2 with room to spare nothing changes, and at exactly its own size a page still fits', () => {
  for (const more of [{}, { cut: key(twelve[1]) }]) {
    const all = chatWindow({ rows: twelve, posts: posts(12), ...more, budgetTokens: 1e6 });
    for (const budgetTokens of [size(all), size(all) + 1, size(all) + 5000]) assert.deepEqual(chatWindow({ rows: twelve, posts: posts(12), ...more, budgetTokens }), all, `at ${budgetTokens}`);
    assert.ok(chatWindow({ rows: twelve, posts: posts(12), ...more, budgetTokens: size(all) - 3 }).dropped > 0, 'CONTROL: a little under, and a turn goes');
  }
});

const kinds = {
  'many turns': { rows: twelve, posts: posts(12) },
  'a saved place': { rows: twelve, posts: posts(12), cut: key(twelve[1]) },
  'a fresh start': { rows: twelve.slice(3), posts: posts(12), freshFrom: at(3) },
  'a long lookup on the newest': { rows: [...twelve.slice(0, 11), row(12, 'short', 'x'.repeat(20000))], posts: posts(12), lookupShareTokens: 6000 },
  'one long message, after others': { rows: twelve.slice(0, 3), posts: posts(3, (n) => (n === 3 ? 'word '.repeat(6000) : 'a question')) },
  'one long message, alone': { rows: twelve.slice(0, 1), posts: posts(1, () => 'word '.repeat(6000)) },
};
const sweep = (more, from = 700) => {
  for (const [name, o] of Object.entries(kinds)) {
    const over = []; let seen = 0;
    for (let budgetTokens = from; budgetTokens <= 5200; budgetTokens += 7) { const w = chatWindow({ ...o, ...more, budgetTokens }); if (w.shown) seen += 1; if (size(w) > budgetTokens) over.push([budgetTokens, size(w)]); }
    assert.ok(seen > 300, `CONTROL ${name}: turns are shown at most settings (${seen})`);
    assert.deepEqual(over.slice(0, 5), [], `${name}: over at ${over.length} settings`);
  }
};

test('L3 every setting, every kind of page: never over', () => sweep({}));

test('L4 the same with a block of earlier entries that comes, or grows, with the first cut', () => {
  sweep({ blockFor: (afterCut) => (afterCut ? `(What happened before the turns below.)\n\n${'- a line (turn 2)\n'.repeat(12)}` : '') });
  sweep({ blockFor: (afterCut) => 'e'.repeat(afterCut ? 900 : 300) }, 1000);
});

test('L5 the whole page, with long notes and nothing spare, stays inside the setting', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opening-line-2758-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const notes = [1, 2, 3].map((n) => ({ body: `note ${n} ${'harbor '.repeat(900)}`, updatedAt: `2026-12-2${n}T10:00:00.000Z` }));
  for (const cut of [null, key(twelve[1])]) {
    const over = []; let least = Infinity; let seen = 0;
    for (let setting = 8000; setting <= 10000; setting += 11) {
      let turn = null;
      await guestOnce({
        agent: { seatKey: 'pip', name: 'pip', residency: 'resident', toolGrants: ['card_get'], chatBudgetTokens: setting, model: { model: 'm', protocol: 'openai-completions' } },
        wake: { kind: 'mention', id: 'pNEW', author: 'ada', body: '@pip the new question', createdAt: '2026-12-25T11:00:00.000Z' },
        changes: () => [], seen: [], memories: async () => notes, desk: async () => null,
        callModel: async () => ({ text: 'ok', stopReason: 'stop', usage: null }), post: async () => ({ id: 'r' }),
        ledgerSink: async (r) => { turn = r; return { id: 'row' }; }, ledgerFile: path.join(dir, 'l.jsonl'), chat: async () => ({ rows: twelve, posts: posts(12), cut }),
      });
      if (turn.chat.shown) seen += 1;
      least = Math.min(least, setting - turn.chat.pageTokens);
      if (turn.chat.pageTokens > setting) over.push([setting, turn.chat.pageTokens]);
    }
    assert.ok(seen > 150 && least < 60, `CONTROL: turns are shown (${seen}), and some page is nearly full (${least} left)`);
    assert.deepEqual(over, [], cut ? 'with a saved place' : 'with nothing cut before');
  }
});
