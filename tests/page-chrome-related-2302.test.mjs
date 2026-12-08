/**
 * #2302 — A NEWS-STYLE POST'S TAIL IS CHROME TOO. The first link shared after #2290 shipped (a product-news post, 12-08)
 * kept 23 lines of page furniture after its article: a "Related articles" list of four other posts, a pricing call to
 * action and a newsletter sign-up. Its structure, read from the stored page:
 *
 *   <main>
 *     <article>  the post …  <section> header + four linked cards to OTHER posts </section>  </article>
 *     <section> pricing buttons + newsletter heading + an email <form> </section>
 *   </main>
 *   <footer> …
 *
 * #2290's rule keeps the one <main>, so both blocks survive. Two additions, still structural, still no word triggers:
 *   (a) when the one <main> holds exactly one <article> that clears the floor, the article is kept, not the whole main
 *       (what sits beside the article inside main is page furniture: the CTA and the newsletter here)
 *   (b) inside what is kept, a <section> whose text is mostly link text (at least half, from at least 3 links) is a
 *       list of other pages, and is dropped. Measured on the stored pages: the related list is 0.90 link text;
 *       every body section on both stored pages is 0.03–0.08. <aside> is NOT judged this way: #2290 keeps asides on
 *       purpose (a blog's callouts), and the other stored page's table-of-contents rail is an aside at 0.70.
 *
 *   L1 NEWS POST  the stored page's structure, short invented text → the article only; the related list, the pricing
 *                 call to action and the newsletter are gone
 *   L2 CONTROL    an article whose own sentences say "related" and "newsletter", with a body <section> that carries two
 *                 inline links → every sentence kept
 *   L3 LINK-DENSE ASIDE  a table-of-contents <aside> of links inside the article is kept (rule 5 unchanged)
 *   L4 TWO LINKS  a short body <section> that is mostly one or two links (a "read the paper" line) is kept: under 3 links
 *                 is not a list of other pages
 *   L5 ARTICLE BESIDE MAIN  an <article> OUTSIDE the one <main> is not preferred: main is kept as before
 *   L6 HOLLOW ARTICLE  the one <article> inside main is under the floor → main is kept as before (the floor still decides)
 *
 * NOT COVERED, by name: a related list that is NOT in a <section> (a bare <div> or <ul> of links); a body section that
 * genuinely is a reading list of three or more links (it is dropped: accepted, it is links to other pages).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { articleText } from '../core/knowledge-extraction-fetch.mjs';

const FILL = `<p>${Array.from({ length: 16 }, (_, i) => `Body sentence ${i} adds one more ordinary line of the article itself.`).join(' ')}</p>`;
const has = (t, s) => t.includes(s);
const card = (n) => `<div class="card"><a href="/news/post-${n}"><span>Article</span> <span>Dec ${n}, 2026</span>
  <h3>Another product post number ${n}</h3><p>A one-line blurb for the other post number ${n} goes here.</p></a></div>`;

const NEWS = `<!doctype html><html><head><title>An open standard for agent access</title></head><body>
<header><nav><a href="/">Home</a><a href="/product">Product</a></nav></header>
<main id="main-content">
  <article class="post">
    <h1>An open standard for agent access</h1>${FILL}
    <p>Each agent gets its own short-lived credential from its platform.</p>
    <h2>Getting started</h2><p>The standard is available today as a public beta.</p>
    <section class="related"><div class="container"><header><h2>Related articles</h2>
      <p>Explore more product news and best practices.</p></header>${[1, 2, 3, 4].map(card).join('')}</div></section>
  </article>
  <section id="newsletter"><div class="grid"><h2>Transform how your organization operates</h2>
    <a href="/pricing">See pricing</a> <a href="/contact">Contact sales</a>
    <div class="card"><h3>Get the developer newsletter</h3><p>Product updates, delivered monthly to your inbox.</p>
    <form><label>Please provide your email address to receive our newsletter.</label><input type="email"><button>Subscribe</button></form></div></div></section>
</main>
<footer><p>© 2026 Example</p></footer></body></html>`;

const CONTROL = `<html><head><title>Related work</title></head><body><main><article>
  <p>This post is related to last week's newsletter, which readers asked us to expand.</p>${FILL}
  <section><h2>Method</h2><p>We followed <a href="/a">the first guide</a> and <a href="/b">the second guide</a> step by step, and wrote down every place the two disagreed with each other.</p></section>
</article></main></body></html>`;

const TOC_ASIDE = `<html><head><title>With a rail</title></head><body><main><article>
  <aside class="rail"><a href="#one">Part one</a> <a href="#two">Part two</a> <a href="#three">Part three</a></aside>
  <p>The body begins here.</p>${FILL}</article></main></body></html>`;

const TWO_LINKS = `<html><head><title>Paper link</title></head><body><main><article><p>Intro paragraph.</p>${FILL}
  <section><a href="/paper.pdf">Read the full paper</a> or <a href="/code">see the code</a></section></article></main></body></html>`;

const BESIDE = `<html><head><title>Beside</title></head><body>
<main><p>The main body paragraph.</p>${FILL}</main>
<article><p>A teaser article outside main.</p>${FILL}</article></body></html>`;

const HOLLOW = `<html><head><title>Hollow article</title></head><body><main>
<article><p>Only a short teaser.</p></article><p>The real body sits beside it in main.</p>${FILL}</main></body></html>`;

test('#2302 L1 NEWS POST: the article is kept; the related list, the pricing call to action and the newsletter are gone', () => {
  const t = articleText(NEWS);
  assert.ok(has(t, 'An open standard for agent access'), 'the title');
  assert.ok(has(t, 'short-lived credential') && has(t, 'available today as a public beta'), 'the article body, to its last paragraph');
  for (const gone of ['Related articles', 'Explore more product news', 'Another product post number', 'one-line blurb',
    'See pricing', 'Contact sales', 'Get the developer newsletter', 'Please provide your email', 'Transform how your organization'])
    assert.ok(!has(t, gone), `${gone} is page furniture, dropped: ${JSON.stringify(t)}`);
});

test('#2302 L2 CONTROL: sentences that say "related" and "newsletter", and a body section with two inline links, are kept', () => {
  const t = articleText(CONTROL);
  assert.ok(has(t, "related to last week's newsletter"), `the sentence is kept: ${JSON.stringify(t)}`);
  assert.ok(has(t, 'the first guide') && has(t, 'wrote down every place'), 'the body section with inline links is kept');
});

test('#2302 L3 a link-dense table-of-contents <aside> inside the article is kept (#2290 rule 5 unchanged)', () => {
  const t = articleText(TOC_ASIDE);
  assert.ok(has(t, 'Part three') && has(t, 'The body begins here'), JSON.stringify(t));
});

test('#2302 L4 a short body <section> of fewer than 3 links is kept', () => {
  const t = articleText(TWO_LINKS);
  assert.ok(has(t, 'Read the full paper') && has(t, 'see the code'), JSON.stringify(t));
});

test('#2302 L5 an <article> outside the one <main> is not preferred: main is kept as before', () => {
  const t = articleText(BESIDE);
  assert.ok(has(t, 'The main body paragraph'), JSON.stringify(t));
  assert.ok(!has(t, 'A teaser article outside main'), 'what lies outside main stays out, as in #2290');
});

test('#2302 L6 an <article> inside main that is under the floor does not win: main is kept as before', () => {
  const t = articleText(HOLLOW);
  assert.ok(has(t, 'The real body sits beside it in main') && has(t, 'Only a short teaser'), JSON.stringify(t));
});
