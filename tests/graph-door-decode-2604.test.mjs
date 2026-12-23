/**
 * #2604 — a page saved before the page-saver decoded web codes left them in the stored sentences ("the company&#x27;s own
 * page"). Storage keeps them, because a stored sentence must match its saved page byte for byte. The door decodes them
 * when it SHOWS a sentence and when it MATCHES words, exactly once.
 *
 *   W1 a shown sentence, and a definition, carry the real character, for numeric and named codes
 *   W2 decoded exactly once: a page about the code itself (saved as &amp;amp;) still shows &amp;
 *   W3 words match the decoded text: a code's own letters (x27, ndash) are not words of the sentence
 *   W4 the stored text is not changed: the fact keeps its raw span, so a check against the saved page still holds
 *   W5 decodeWebCodes leaves text with no code, an unknown name, and a bare ampersand alone
 *   W6 recall's embedding text is decoded too; a claim with no code keeps its hash, so only coded claims are re-learned
 *   W7 a code for a character nobody can see (a control, a zero-width or a direction mark) is left as written
 *   W8 the quote a card read and a recall offer show is decoded too, before its cut, so the cut never splits a code
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDoor, askDoor, decodeWebCodes } from '../core/graph-door.mjs';

const SK = 'http://www.w3.org/2004/02/skos/core#';
const RS = 'https://scrumboard.local/ns#';
const C = (n) => `https://scrumboard.local/concept/${n}`;
const DOC = 'https://scrumboard.local/source/doc';
const titles = new Map([[DOC, 'A saved page']]);
let n = 0;
const claim = (s, p, o, x, extra = {}) => ({ a: `https://scrumboard.local/assertion/${++n}`, s: C(s), p, o, src: DOC, x, st: 'machine-extracted', ...extra });
const rows = [
  claim('sign-in', `${RS}relatedTo`, C('company-page'), 'Users sign in on the company&#x27;s own page and can&#39;t share credentials.'),
  claim('timeline', `${SK}definition`, 'The rollout runs 2024&ndash;2025 &copy; the vendor.', 'The rollout runs 2024&ndash;2025 &copy; the vendor.'),
  claim('escaping', `${SK}definition`, 'Write &amp;amp; to show an ampersand code.', 'Write &amp;amp; to show an ampersand code.'),
];
const door = () => buildDoor({ claims: rows, vectorOf: () => null, titles });
const shown = (r) => r.ideas.flatMap((i) => [...(i.what_it_is ?? []), ...(i.from_the_source ?? [])]);

test('W1 a shown sentence and a definition carry the real character, for numeric and named codes', () => {
  const a = shown(askDoor(door(), { q: 'sign in on the company page', qv: null }));
  assert.ok(a.includes('Users sign in on the company\'s own page and can\'t share credentials.'), JSON.stringify(a));
  const b = shown(askDoor(door(), { q: 'when does the rollout run', qv: null }));
  assert.ok(b.includes('The rollout runs 2024–2025 © the vendor.'), JSON.stringify(b));
  assert.ok(!JSON.stringify([...a, ...b]).match(/&(#x?[0-9a-f]+|[a-z]+);/i), 'no code is left in what is shown');
});

test('W2 decoded exactly once: a page about the code itself still shows &amp;', () => {
  const a = shown(askDoor(door(), { q: 'how do I show an ampersand code', qv: null }));
  assert.ok(a.includes('Write &amp; to show an ampersand code.'), JSON.stringify(a));
});

test('W3 words match the decoded text: a code\'s own letters are not words of the sentence', () => {
  // the tokenizer splits "company&#x27;s" into company, x27, s and "2024&ndash;2025" into 2024, ndash, 2025: the code's
  // letters become words nobody typed. Decoded, only the document's own words are matched.
  const f = (i) => door().facts.find((x) => x.a === rows[i].a);
  for (const junk of ['x27', '39', 'ndash', 'copy']) for (const i of [0, 1]) assert.equal(f(i).b.has(junk), false, `${junk} in ${rows[i].x}`);
  assert.equal(f(1).b.has('2024') && f(1).b.has('2025') && f(1).b.has('vendor'), true, 'the real words are still matched');
  const r = askDoor(door(), { q: 'ndash x27', qv: null });
  assert.equal(r.ideas.length, 0, JSON.stringify(r.ideas));
});

test('W4 the stored text is not changed: the fact keeps its raw span', () => {
  const f = door().facts.find((x) => x.a === rows[0].a);
  assert.equal(f.span, rows[0].x, 'the raw span still matches the saved page');
  assert.equal(f.x, 'Users sign in on the company\'s own page and can\'t share credentials.');
});

test('W5 text with no code, an unknown name and a bare ampersand are left alone', () => {
  assert.equal(decodeWebCodes('Tom & Jerry, R&D, &notacode; and plain text'), 'Tom & Jerry, R&D, &notacode; and plain text');
  assert.equal(decodeWebCodes('&#x27;&#39;&quot;&lt;&gt;&nbsp;&mdash;&hellip;&rsquo;'), '\'\'"<>\u00a0—…’');
  assert.equal(decodeWebCodes('&#xD800; stays'), '&#xD800; stays', 'a code that is not a character is left as written');
});

test('W6 the meaning index embeds decoded text, and only a coded claim\'s hash moves, so only it is re-learned', async () => {
  const { claimText, textHash } = await import('../core/knowledge-recall.mjs');
  const coded = { iri: 'a', gist: null, quote: 'They sign in on the company&#x27;s own page.' };
  const plain = { iri: 'b', gist: 'Users choose what the agent may see.', quote: 'users sign in on the company&#x27;s own page' };
  assert.equal(claimText(coded), 'They sign in on the company\'s own page.');
  assert.equal(textHash(claimText(plain)), textHash('Users choose what the agent may see.'), 'a gist with no code keeps its hash: not re-embedded');
  const clean = { iri: 'c', gist: null, quote: 'No code here at all.' };
  assert.equal(textHash(claimText(clean)), textHash('No code here at all.'), 'a quote with no code keeps its hash');
});

test('W7 a code for a character nobody can see is left as written: controls, zero-width and direction marks', () => {
  for (const code of ['&#27;', '&#x1b;', '&#9;', '&#10;', '&#x0a;', '&#13;', '&#127;', '&#146;', '&#x85;', '&#x200b;', '&#x200d;',
    '&#x200e;', '&#x200f;', '&#x202a;', '&#x202e;', '&#x2066;', '&#x2069;', '&#x2060;', '&#xfeff;', '&#x061c;']) {
    assert.equal(decodeWebCodes(`a${code}b`), `a${code}b`, code);
  }
  assert.equal(decodeWebCodes('&#x27;&#x2019;&#160;'), "'’\u00a0", 'visible characters still decode');
});

test('W8 the quote a card read and a recall offer show is decoded, before the cut, so the cut never splits a code', async () => {
  const { quoteOf } = await import('../core/knowledge-delivery.mjs');
  assert.equal(quoteOf('the company&#x27;s own page').quote, "the company's own page");
  const long = `${'x'.repeat(296)}&#x27;s tail ${'y'.repeat(50)}`;
  const q = quoteOf(long);
  assert.equal(q.truncated, true);
  assert.ok(!q.quote.includes('&#'), `no half code at the cut: ${q.quote.slice(-12)}`);
  assert.ok(q.quote.startsWith(`${'x'.repeat(296)}'s t`), q.quote.slice(290, 305));
});
