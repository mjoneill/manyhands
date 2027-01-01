/**
 * #2826 — A BROWSER ACCEPTS SPACE OR EXTRA WORDS BEFORE `>` ON A CLOSING
 * `<script>` / `<style>` TAG, so stripping must too. A page with
 * `<script>var a=1</script >` left the script's source in the article text.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { htmlToText, mainContentHtml, articleText, cleanHtmlInOwnProcess } from '../core/knowledge-extraction-fetch.mjs';

const text = (html) => htmlToText(html);
const article = (html) => articleText(html);
const main = (html) => mainContentHtml(html);

test('#2826 the card example: a script closed with a space before > is stripped', () => {
  const html = '<p>hi</p><script>var a=1</script >';
  assert.ok(!text(html).includes('var a=1'), 'htmlToText drops the script source');
  assert.ok(!article(html).includes('var a=1'), 'articleText drops the script source');
  assert.ok(!main(html).includes('var a=1'), 'mainContentHtml drops the script source');
});

test('#2826 a style block closed with a space before > is stripped', () => {
  const html = '<p>hi</p><style>.x { color: red; }</style >';
  assert.ok(!text(html).includes('color: red'), 'htmlToText drops the style source');
  assert.ok(!article(html).includes('color: red'), 'articleText drops the style source');
  assert.ok(!main(html).includes('color: red'), 'mainContentHtml drops the style source');
});

test('#2826 closing tags with extra words before > are stripped in both paths', () => {
  const html = '<p>hi</p><script foo="bar">var scriptBody=1</script foo="bar">'
    + '<style data-x>body { color: blue; }</style data-x>';
  assert.ok(!text(html).includes('scriptBody'), 'htmlToText drops script with attributes on its close tag');
  assert.ok(!text(html).includes('color: blue'), 'htmlToText drops style with attributes on its close tag');
  assert.ok(!main(html).includes('scriptBody'), 'mainContentHtml drops script with attributes on its close tag');
  assert.ok(!main(html).includes('color: blue'), 'mainContentHtml drops style with attributes on its close tag');
  assert.ok(!article(html).includes('scriptBody'), 'articleText drops script with attributes on its close tag');
  assert.ok(!article(html).includes('color: blue'), 'articleText drops style with attributes on its close tag');
});

test('#2826 controls: ordinary mention of the words script/style is untouched', () => {
  const html = '<p>This script is about style and nothing else.</p>';
  assert.match(text(html), /This script is about style and nothing else\./);
  assert.match(main(html), /This script is about style and nothing else\./);
  assert.match(article(html), /This script is about style and nothing else\./);
});

test('#2826 controls: plain closing tags still strip script and style', () => {
  const html = '<p>hi</p><script>var plain=1</script><style>.plain { color: green; }</style>';
  assert.ok(!text(html).includes('var plain'), 'htmlToText drops plain script close');
  assert.ok(!text(html).includes('color: green'), 'htmlToText drops plain style close');
  assert.ok(!main(html).includes('var plain'), 'mainContentHtml drops plain script close');
  assert.ok(!main(html).includes('color: green'), 'mainContentHtml drops plain style close');
  assert.ok(!article(html).includes('var plain'), 'articleText drops plain script close');
  assert.ok(!article(html).includes('color: green'), 'articleText drops plain style close');
});

// A closing tag's extra words stop at the next `<`. If they don't, every half-written closing tag is read to the end
// of the page again from every opening one: this 34 KB page then takes longer than the whole time a page is allowed.
for (const tag of ['script', 'style']) {
  test(`#2826 a page full of half-written </${tag} tags is still read within the time a page is allowed`, async () => {
    const html = '<p>the article</p>' + `<${tag}>`.repeat(2000) + `</${tag} `.repeat(2000);
    const { text } = await cleanHtmlInOwnProcess(html);
    assert.match(text, /the article/);
  });
}
