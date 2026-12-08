/**
 * #2303 — the page-to-text step decodes character references ONCE, all of them a page commonly carries.
 *
 * `htmlToText` decoded six references (&nbsp; &amp; &lt; &gt; &quot; &#39;/&apos;) with one replace each, in sequence. Measured
 * on the stored sources (12-08): 30 of 49 texts still carried raw references (349 in all), `&#x27;` 263 times, then `&#34;`, `&middot;`,
 * `&copy;`, `&rsquo;`, `&ndash;`. The extractor quotes spans that must match the text exactly, so a model writing `we're` for
 * `we&#x27;re` makes a span mismatch, and each costs a repair call. The sequential replaces also decoded TWICE: `&amp;lt;`
 * became `<`, when the page meant the literal text `&lt;`.
 *
 * Now ONE pass decodes: every numeric reference (decimal and hex, with the HTML spec's handling of 0, surrogates, out of
 * range, and the 128–159 Windows-1252 remap) and the HTML 4.01 named set plus &apos;. Names outside it stay as written.
 * The table's code points were taken from an independent decoder, not typed.
 *
 *   E1  the card's fixture: &#x27; &#34; &middot; &rsquo; become characters, and &amp;#x27; decodes ONCE, to the text "&#x27;"
 *   E2  one pass, never two: &amp;lt; is the text "&lt;", &amp;amp; is "&amp;" (the old code gave "<" and "&")
 *   E3  numeric edges: &#0; &#xD800; &#x110000; → U+FFFD; &#150; → "–" (the 1252 remap); &#X41; → "A"; &#65 (no ";") stays
 *   E4  an unknown name, or one outside the table (&AMP;), stays as written; names are case-sensitive (&Eacute; ≠ &eacute;)
 *   E5  the six references the old code handled still decode as before (&nbsp; still reads as a space after collapsing)
 *   E6  the measured corpus names: &middot; &copy; &rsquo; &ndash; &times; &hellip;
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { htmlToText } from '../core/knowledge-extraction-fetch.mjs';

const t = (html) => htmlToText(`<p>${html}</p>`);

test('E1 the fixture: numeric and named references become characters, and &amp;#x27; decodes once', () => {
  assert.equal(t('Today we&#x27;re here'), 'Today we\'re here');
  assert.equal(t('say &#34;hi&#34;'), 'say "hi"');
  assert.equal(t('a &middot; b'), 'a · b');
  assert.equal(t('it&rsquo;s'), 'it’s');
  assert.equal(t('write &amp;#x27; for an apostrophe'), 'write &#x27; for an apostrophe');
});

test('E2 one pass, never two: an escaped ampersand is the literal text', () => {
  assert.equal(t('the text &amp;lt; is an escape'), 'the text &lt; is an escape');
  assert.equal(t('&amp;amp;'), '&amp;');
  assert.equal(t('Tom &amp; Jerry'), 'Tom & Jerry');
});

test('E3 numeric edges follow the HTML spec', () => {
  assert.equal(t('a&#0;b'), 'a�b');
  assert.equal(t('a&#xD800;b'), 'a�b');
  assert.equal(t('a&#x110000;b'), 'a�b');
  assert.equal(t('1&#150;2'), '1–2', '128–159 are read as Windows-1252, as browsers do');
  assert.equal(t('&#146;'), '’');
  assert.equal(t('&#X41;&#x42;&#67;'), 'ABC');
  assert.equal(t('&#65 no semicolon'), '&#65 no semicolon', 'a reference without its ";" is left as written');
  assert.equal(t('&#128512;'), '😀', 'astral code points decode');
});

test('E4 unknown names and names outside the table stay as written; names are case-sensitive', () => {
  assert.equal(t('&notanentity; here'), '&notanentity; here');
  assert.equal(t('&AMP;'), '&AMP;', 'HTML5-only spellings are outside the HTML 4.01 table');
  assert.equal(t('&Eacute;cole &eacute;t&eacute;'), 'École été');
  assert.equal(t('R&D;'), 'R&D;');
});

test('E5 the six references the old code decoded still decode', () => {
  assert.equal(t('a&nbsp;b'), 'a b');
  assert.equal(t('&lt;tag&gt;'), '<tag>');
  assert.equal(t('&quot;q&quot; &#39;s&#39; &apos;a&apos;'), '"q" \'s\' \'a\'');
});

test('E6 the named references measured in the stored sources', () => {
  assert.equal(t('&middot; &copy; &rsquo; &ndash; &times; &hellip;'), '· © ’ – × …');
});
