/**
 * #2787 — WHAT A PERSON SAID STAYS ON THE GUEST'S PAGE AFTER A CUT, WORD FOR WORD. Code copies the posts; no model picks,
 * shortens or rewords anything.
 *
 *   W1  A person's posts from turns that were cut are on the page exactly as written, each marked as a quote with who, when
 *       and which post, under a line that says they are quotes.
 *   W2  THE ORDER THE ROOM IS SPENT IN: posts from turns that a summary still on the page lists as open, then the newest. So
 *       with more posts than fit, an old one from an open turn stays and a newer one goes.
 *   W3  WHAT IS LEFT OUT IS SAID, with the count, and how many of those came from turns listed as open.
 *   W4  A LONG POST is cut at a word, at most 800 characters of it, and the cut is said outside the quote.
 *   W5  ONLY A SUMMARY THAT IS SHOWN decides what is open; a line that isn't an open line never does; a run of turns
 *       ("first to last") covers the turns between.
 *   W6  A POST IS COPIED ONCE, however many turns or summaries name it.
 *   W7  NOTHING IS ADDED where the seat has no writer, where no person spoke, or for what came before a fresh start.
 *       A read that failed is said, never shown as nobody having spoken.
 *   W8  THE COPY COMES ON TOP of the summaries' share, so it never costs one, and its limit follows the share.
 *   W9  WHILE A SUMMARY FROM BEFORE THE BOARD KEPT THIS IS SHOWN, one line says from which turn the quotes start.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cutsBlock, WORDS_MAX, WORDS_POST_MAX } from '../core/cut-entries.mjs';

const CALL = 'https://scrumboard.local/model-call/';
const T = (min) => new Date(Date.UTC(2026, 11, 28, 4, min)).toISOString();
const SINCE = T(0);
const cut = (id, from, to, text) => ({ iri: `https://scrumboard.local/cut/pip/${id}`, from: T(from), to: T(to), turns: 10, at: T(to + 1), state: text ? 'written' : 'pending', text: text ?? null });
const said = (id, min, text, { call = `c${min}`, callMin = min + 1, chars = [...text].length, calls = null } = {}) =>
  ({ post: id, name: 'Ann', at: T(min), text: [...text].slice(0, WORDS_POST_MAX + 1).join(''), chars, calls: calls ?? [{ id: `${CALL}${call}`, at: T(callMin) }] });
const block = (o) => cutsBlock({ shareTokens: 8000, afterCut: true, entriesSince: SINCE, ...o }).text;
const has = (t, s) => assert.ok(t.includes(s), `${JSON.stringify(s)} is not in:\n${t}`);
const not = (t, s) => assert.ok(!t.includes(s), `${JSON.stringify(s)} is in:\n${t}`);

test('W1 the words are on the page exactly, marked as a quote with who, when and which post', () => {
  const words = 'Could you check the lamp?\n\n  Not before Thursday — "please".';
  const t = block({ cuts: [cut('a', 1, 9)], people: { total: 1, posts: [said('p1', 3, words)] } });
  has(t, 'word for word');
  has(t, `Ann at ${T(3)} (post p1):`);
  const quoted = t.split('\n').filter((l) => l.startsWith('>')).map((l) => l.replace(/^> ?/, '')).join('\n');
  assert.equal(quoted, words, 'every character of the post, and nothing else, is inside the quote');
  not(t, 'not shown');
});

test('W2 + W3 an old post from an open turn stays over newer ones, and the line counts what was left out', () => {
  const text = `- A thing was settled. (c40 at ${T(41)})\n- OPEN: Pip owes Ann the lamp check. (c2 at ${T(3)})`;
  const long = (k) => `${k} ${'word '.repeat(120)}`.trim();
  const newer = Array.from({ length: 9 }, (_, i) => said(`n${i}`, 10 + i, long(`newer ${i}`)));
  const posts = [said('old', 2, 'Please check the lamp.'), ...newer];
  const t = block({ cuts: [cut('a', 1, 45, text)], people: { total: posts.length, posts } });
  has(t, '> Please check the lamp.');
  has(t, '(post n8)'); not(t, '(post n0)');
  const shown = (t.match(/\(post /g) ?? []).length;
  assert.ok(shown > 1 && shown < posts.length, `${shown} shown`);
  has(t, `${posts.length - shown} older posts not shown`);
  not(t, 'from turns a summary lists as open');
  assert.ok(t.indexOf('(post old)') < t.indexOf('(post n8)'), 'what is open comes first');
  assert.ok(t.indexOf('From turns a summary above lists as open:') < t.indexOf('(post old)') && t.indexOf('(post old)') < t.indexOf('The newest of the others:'), 'and is said to be');
  const words = t.slice(t.indexOf('Ann at'));
  assert.ok(words.length <= WORDS_MAX + 120, `the copy is ${words.length} characters`);
});

test('W3 when even posts from open turns do not fit, the line says how many', () => {
  const text = `- OPEN: Pip owes Ann all of it. (c1 at ${T(1)} to c30 at ${T(40)})`;
  const posts = Array.from({ length: 8 }, (_, i) => said(`o${i}`, 2 + i, `${i} ${'word '.repeat(140)}`.trim()));
  const t = block({ cuts: [cut('a', 1, 45, text)], people: { total: 20, posts } });
  const shown = (t.match(/\(post /g) ?? []).length;
  assert.ok(shown < 8);
  has(t, `${20 - shown} older posts not shown, ${8 - shown} of them from turns a summary lists as open`);
});

test('W4 a long post is cut at a word, and the cut is said outside the quote', () => {
  const words = 'lantern '.repeat(200).trim();
  const t = block({ cuts: [cut('a', 1, 9)], people: { total: 1, posts: [said('p1', 3, words)] } });
  const q = t.split('\n').find((l) => l.startsWith('> ')).slice(2);
  assert.ok(q.length <= WORDS_POST_MAX && q.length > WORDS_POST_MAX - 12, `${q.length}`);
  assert.ok(words.startsWith(q) && /lantern$/.test(q), 'it ends on a whole word');
  const after = t.split('\n')[t.split('\n').findIndex((l) => l.startsWith('> ')) + 1];
  assert.match(after, /^\[cut here: the first 799 of 1,599 characters/);
  // exactly at the limit is whole
  const whole = 'x'.repeat(WORDS_POST_MAX);
  not(block({ cuts: [cut('a', 1, 9)], people: { total: 1, posts: [said('p1', 3, whole)] } }), 'cut here');
});

test('W5 only an open line of a summary that is shown makes a turn open; a run covers the turns between', () => {
  const fill = (k) => Array.from({ length: 5 }, (_, i) => said(`${k}${i}`, 30 + i, `${i} ${'word '.repeat(130)}`.trim()));
  const ask = said('ask', 5, 'the ask', { call: 'c5', callMin: 6 });
  const page = (text) => block({ cuts: [cut('a', 1, 45, text)], people: { total: 6, posts: [ask, ...fill('n')] } });
  has(page(`- OPEN: Pip owes it. (c5 at ${T(6)})`), '(post ask)');
  has(page(`- OPEN: Pip owes it. (c4 at ${T(5)} to c7 at ${T(8)})`), '(post ask)');
  not(page(`- Pip answered it. (c5 at ${T(6)})`), '(post ask)');
  not(page(`- OPEN: Pip owes another. (c9 at ${T(9)}; c11 at ${T(12)})`), '(post ask)');
  // an open line in a summary that no longer fits the share
  const big = `- ${'settled '.repeat(700)} (c40 at ${T(41)})`;
  const t = cutsBlock({ shareTokens: 1700, afterCut: true, entriesSince: SINCE, people: { total: 6, posts: [ask, ...fill('n')] },
    cuts: [cut('a', 1, 9, `- OPEN: Pip owes it. (c5 at ${T(6)})\n${big}`), cut('b', 10, 45, big)] }).text;
  has(t, '1 older entry is not shown here'); not(t, '(post ask)');
});

test('W6 a post is copied once, however many turns or summaries name it', () => {
  const ask = said('ask', 5, 'the ask', { calls: [{ id: `${CALL}c5`, at: T(6) }, { id: `${CALL}c15`, at: T(16) }] });
  const t = block({ cuts: [cut('a', 1, 9, `- OPEN: Pip owes it. (c5 at ${T(6)})`), cut('b', 10, 20, `- OPEN: Pip still owes it. (c15 at ${T(16)})`)], people: { total: 1, posts: [ask] } });
  assert.equal(t.split('(post ask)').length - 1, 1);
});

test('W7 nothing is added with no writer, when nobody spoke, or for what came before a fresh start', () => {
  const people = { total: 1, posts: [said('p1', 3, 'hello there')] };
  const cuts = [cut('a', 1, 9)];
  assert.equal(cutsBlock({ cuts, shareTokens: 8000, afterCut: true, entriesSince: null, people }).text, '');
  for (const none of [undefined, null, { total: 0, posts: [] }]) assert.equal(block({ cuts, people: none }), block({ cuts }));
  has(block({ cuts, people: { unreadable: true, total: 0, posts: [] } }), 'What people said in turns that were left off could not be read this wake.');
  not(block({ cuts, freshFrom: T(5), people }), 'hello there');
  has(block({ cuts, freshFrom: T(2), people }), 'hello there');
});

test('W8 the copy comes on top of the share, never at the cost of a summary, and a small page gives it less', () => {
  const body = (k) => `- ${k} ${'settled '.repeat(400)} (c1 at ${T(2)})`;
  const cuts = [cut('a', 1, 9, body('first')), cut('b', 10, 20, body('second'))];
  const people = { total: 6, posts: Array.from({ length: 6 }, (_, i) => said(`p${i}`, 11 + i, `${i} ${'word '.repeat(100)}`.trim())) };
  const at = (shareTokens) => ({ with: cutsBlock({ cuts, shareTokens, afterCut: true, entriesSince: SINCE, people }), without: cutsBlock({ cuts, shareTokens, afterCut: true, entriesSince: SINCE }) });
  for (const share of [8000, 2000, 1000]) { const p = at(share); assert.equal(p.with.shown, p.without.shown, `at ${share}`); assert.ok(p.with.text.startsWith(p.without.text), 'the summaries are as they were'); }
  const quotes = (share) => (at(share).with.text.match(/\(post /g) ?? []).length;
  assert.equal(quotes(8000), 5); assert.equal(quotes(2000), 1); assert.equal(quotes(1000), 0);
  has(at(1000).with.text, '6 older posts not shown'); 
  assert.ok(at(2000).with.text.length - at(2000).without.text.length <= 800 + 250);
});

test('W9 a shown summary from before the board kept this has a line saying where quotes start, and no other page has it', () => {
  const kept = (c, v) => ({ ...c, keptWakes: v });
  const old = kept(cut('a', 1, 9, `- OPEN: Pip owes Ann the lamp check. (c2 at ${T(3)})`), false);
  const fresh = kept(cut('b', 10, 20, `- A thing was settled. (c12 at ${T(13)})`), true);
  const later = kept(cut('c', 21, 30, `- Another was. (c22 at ${T(23)})`), true);
  const people = { total: 0, posts: [] };
  has(block({ cuts: [old], people }), 'Quotes of what people said start with the next cut;');
  has(block({ cuts: [old, fresh, later], people }), `Quotes of what people said start with the turns from ${T(10)}; a summary of earlier turns has none here.`);
  // the page with both: the time in the line is the one its new summary shows, and the quotes come before it
  const both = block({ cuts: [old, fresh], people: { total: 1, posts: [said('p1', 12, 'thank you')] } });
  const [older, newer, quote, line] = [`turns from ${T(1)} to`, `turns from ${T(10)} to`, '> thank you', `start with the turns from ${T(10)};`].map((s) => { has(both, s); return both.indexOf(s); });
  assert.ok(older < newer && newer < quote && quote < line, 'in that order');
  not(block({ cuts: [fresh, later], people }), 'Quotes of what');
  not(block({ cuts: [old, fresh], people, shareTokens: 10 }), 'Quotes of what');   // the old summary is no longer shown
  not(block({ cuts: [old] }), 'Quotes of what');                                    // nothing was asked for
  not(block({ cuts: [old], people: { unreadable: true } }), 'Quotes of what');      // the line about the read says more
  not(block({ cuts: [kept(cut('d', 1, 9), false)], people }), 'Quotes of what');    // no summary there to miss them
});
