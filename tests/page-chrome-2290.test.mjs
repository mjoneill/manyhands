/**
 * #2290 — A FETCHED PAGE IS READ AS ITS ARTICLE, NOT ITS CHROME. The extractor and the scorer both read the text the
 * fetcher makes from a page, and that text carried the site's menus, sidebars, footers and archive lists: the extractor
 * was right to skip them and the coverage score counted every skipped one as a miss.
 *
 * The rule, read from the real pages it was built for (landmark tags only, 2026-12-08):
 *   1. exactly one <main>      → keep it            (a search-blog post, a cookbook page)
 *   2. else exactly one <article> → keep it         (an arXiv /html/ paper)
 *   3. else the page without its <header> and <footer>
 *   4. inside what is kept: drop <nav> and role="navigation" (the cookbook's table of contents sits INSIDE <main>)
 *   5. <aside> is KEPT: the search blog's note and key-point callouts are asides inside its article
 *   6. the page <title> is kept
 * No word is a trigger: an article that says "privacy policy" or "log in" keeps the sentence.
 *
 * The fixtures copy each page's landmark STRUCTURE, with short invented text.
 *
 *   C1 BLOG     one <main> holding an <article> with two <aside> callouts; a site <header>, an archive <nav>, a <footer>
 *               outside it → article and both callouts kept; header, archive and footer gone
 *   C2 COOKBOOK one <main> holding a table-of-contents <nav> and the article → TOC gone, article kept
 *   C3 PAPER    no <main>, one <article>; an issue-report dialog, a TOC <nav> and a back link outside it → article only
 *   C4 CONTROL  an article sentence naming "privacy policy" and "log in" is kept
 *   C5 NO LANDMARK  no <main>, no <article>: <header>, <footer> and <nav> go; the body paragraph and an <aside> stay
 *   C6 AMBIGUOUS    two <main>s (invalid, but served): falls back to rule 3, both bodies kept, nothing thrown
 *   C7 role="navigation" on a <div> inside <main> is dropped like a <nav>
 *   C8 THE SEAM     the real fetcher (createFetcher, with its request injected) serves C1's page as article text
 *   C9 NOT HTML     a text/plain body is returned exactly as served
 *   C10 APP SHELL   a page whose one <main> holds only a login shell, with the post OUTSIDE it (a social post served
 *                   without script, measured on the live rescore): a kept part under the hollow floor means the rule
 *                   picked the wrong element, so it falls through; the post is kept
 *   C11 NOTHING QUALIFIES  every candidate is hollow: the page's full text is returned, unstripped (the intake's own
 *                   hollow check then decides), never an empty string
 *
 * NOT COVERED, by name: a cookie banner INSIDE <main> with no landmark tag (unreachable by this rule); lists inside the
 * article body (a separate decision on the card); nested <main>; malformed markup beyond an unclosed tag.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { articleText, createFetcher } from '../core/knowledge-extraction-fetch.mjs';

// a real article is longer than the intake's hollow floor (700 characters); every kept part below carries one paragraph of it
const FILL = `<p>${Array.from({ length: 16 }, (_, i) => `Body sentence ${i} adds one more ordinary line of the article itself.`).join(' ')}</p>`;

const BLOG = `<!doctype html><html><head><title>Clearer results for long questions</title></head><body>
<header class="site"><a href="/">Search Central</a><nav><a href="/docs">Docs</a><a href="/blog">Blog</a></nav></header>
<div class="cookie-consent">This site uses cookies. <a href="/privacy">Learn more</a> <button>OK</button></div>
<main>
  <article>
    <h1>Clearer results for long questions</h1>${FILL}
    <p>Starting this month, long questions are matched against whole passages instead of single terms.</p>
    <aside class="note"><p>Note: pages that already answer the question in one paragraph benefit most.</p></aside>
    <p>Site owners do not need to change anything.</p>
    <aside class="key-point"><p>Key point: passage matching rewards a direct answer near the top.</p></aside>
  </article>
</main>
<nav class="archive"><h2>Blog archive</h2><ul><li>2026</li><li>2025</li><li>2024</li></ul></nav>
<footer>© 2026 Example · <a href="/terms">Terms</a> · <a href="/login">Log in</a></footer>
</body></html>`;

const COOKBOOK = `<html><head><title>Orchestrating two agents</title></head><body>
<header><nav><a href="/">Cookbook</a><a href="/topics">Topics</a></nav></header>
<main>
  <nav class="toc"><a href="#setup">Setup</a><a href="#handoff">Handoff</a><a href="#wrap">Wrap-up</a></nav>
  <article><h1>Orchestrating two agents</h1>${FILL}
    <h2 id="setup">Setup</h2><p>Give each agent one job and one tool.</p>
    <h2 id="handoff">Handoff</h2><p>The first agent passes a short summary, never its whole transcript.</p>
  </article>
</main></body></html>`;

const PAPER = `<html><head><title>A study of agent conversations</title></head><body>
<div class="dialog" role="dialog">Report an issue. Description: <button>Submit</button></div>
<nav class="ltx_TOC"><a href="#S1">1 Introduction</a><a href="#S2">2 Method</a></nav>
<div class="header-bar"><a href="/">Back to the archive</a> <a href="/pdf">Download PDF</a></div>
<article class="ltx_document"><h1>A study of agent conversations</h1>${FILL}
  <section id="S1"><h2>1 Introduction</h2><p>Agents that converse can divide a task without a central planner.</p></section>
  <section id="S2"><h2>2 Method</h2><p>We ran forty paired sessions and coded every handoff.</p></section>
</article></body></html>`;

const CONTROL = `<html><head><title>Writing a privacy policy</title></head><body><nav><a href="/">Home</a></nav>
<main><article><p>Every app that asks users to log in needs a privacy policy that says what is kept.</p>${FILL}</article></main>
<footer>Privacy policy · Log in</footer></body></html>`;

const BARE = `<html><head><title>Plain page</title></head><body>
<header><a href="/">Home</a></header><nav><a href="/a">A</a></nav>
<p>The only paragraph that matters.</p>${FILL}<aside><p>A related remark worth keeping.</p></aside>
<footer>Contact · Log in</footer></body></html>`;

const TWO_MAINS = `<html><head><title>Two mains</title></head><body>
<main><p>First body paragraph.</p>${FILL}</main><main><p>Second body paragraph.</p></main><footer>Footer text</footer></body></html>`;

const ROLE_NAV = `<html><head><title>Role nav</title></head><body><main>
<div role="navigation"><a href="#a">Jump A</a><a href="#b">Jump B</a></div><p>Body text stays.</p>${FILL}</main></body></html>`;

const has = (t, s) => t.includes(s);

test('#2290 C1 BLOG: the article and both aside callouts are kept; the site header, the archive nav and the footer are gone', () => {
  const t = articleText(BLOG);
  assert.ok(has(t, 'Clearer results for long questions'), 'the title');
  assert.ok(has(t, 'matched against whole passages'), 'the article body');
  assert.ok(has(t, 'Note: pages that already answer'), 'the note aside is content, kept');
  assert.ok(has(t, 'Key point: passage matching'), 'the key-point aside is content, kept');
  for (const gone of ['Blog archive', 'Search Central', 'This site uses cookies', '© 2026', 'Terms']) assert.ok(!has(t, gone), `${gone} is chrome, dropped: ${JSON.stringify(t)}`);
});

test('#2290 C2 COOKBOOK: the table of contents inside <main> is dropped, the article kept', () => {
  const t = articleText(COOKBOOK);
  assert.ok(has(t, 'Give each agent one job') && has(t, 'never its whole transcript'), 'article kept');
  assert.ok(!has(t, 'Wrap-up'), `the in-main TOC is dropped: ${JSON.stringify(t)}`);
  assert.ok(!has(t, 'Topics'), 'the site nav is dropped');
});

test('#2290 C3 PAPER: with no <main> and one <article>, only the article (and title) is kept', () => {
  const t = articleText(PAPER);
  assert.ok(has(t, 'divide a task without a central planner') && has(t, 'forty paired sessions'), 'article kept');
  for (const gone of ['Report an issue', 'Back to the archive', 'Download PDF']) assert.ok(!has(t, gone), `${gone} dropped: ${JSON.stringify(t)}`);
  assert.ok(has(t, 'A study of agent conversations'), 'title kept');
});

test('#2290 C4 CONTROL: an article sentence that says "privacy policy" and "log in" is kept; no word is a trigger', () => {
  const t = articleText(CONTROL);
  assert.ok(has(t, 'Every app that asks users to log in needs a privacy policy'), JSON.stringify(t));
});

test('#2290 C5 NO LANDMARK: header, footer and nav go; the body paragraph and an <aside> stay', () => {
  const t = articleText(BARE);
  assert.ok(has(t, 'The only paragraph that matters.') && has(t, 'A related remark worth keeping.'), JSON.stringify(t));
  for (const gone of ['Home', 'Contact', 'Log in']) assert.ok(!has(t, gone), `${gone} dropped: ${JSON.stringify(t)}`);
  assert.ok(!/\bA\b/.test(t.replace('A related remark', '')), 'the nav link text is dropped');
});

test('#2290 C6 AMBIGUOUS: two <main>s fall back to the whole page without header/footer: both bodies kept, nothing thrown', () => {
  const t = articleText(TWO_MAINS);
  assert.ok(has(t, 'First body paragraph.') && has(t, 'Second body paragraph.'), JSON.stringify(t));
  assert.ok(!has(t, 'Footer text'));
});

test('#2290 C7 role="navigation" on a <div> inside <main> is dropped like a <nav>', () => {
  const t = articleText(ROLE_NAV);
  assert.ok(has(t, 'Body text stays.'));
  assert.ok(!has(t, 'Jump A'), JSON.stringify(t));
});

const served = (body, type) => async () => ({ status: 200, headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? type : null) }, text: body, bytes: Buffer.from(body) });
const fetcherFor = (body, type) => createFetcher({ request: served(body, type), resolve: async () => [{ address: '93.184.216.34', family: 4 }] });

test('#2290 C8 THE SEAM: the real fetcher serves an HTML page as its article text', async () => {
  const got = await fetcherFor(BLOG, 'text/html; charset=utf-8')('https://example.com/post');
  assert.equal(got.encodingFormat, 'text/html');
  assert.ok(has(got.text, 'matched against whole passages'), 'article kept');
  assert.ok(!has(got.text, 'Blog archive'), `the archive is gone from what the extractor reads: ${JSON.stringify(got.text)}`);
});

test('#2290 C9 NOT HTML: a text/plain body is returned exactly as served', async () => {
  const body = 'Blog archive\nfirst line\n<nav>not markup here</nav>';
  const got = await fetcherFor(body, 'text/plain')('https://example.com/a.txt');
  assert.equal(got.text, body);
});

const POST = Array.from({ length: 12 }, (_, i) => `Sentence ${i} of the post says one more thing about how the team runs its learning loop.`).join(' ');
const SHELL = `<html><head><title>Someone on Site: "A post"</title></head><body>
<main><div>Article</div><div>Log in Sign up</div><div>Conversation</div></main>
<div class="timeline"><div data-testid="post"><p>${POST}</p></div></div></body></html>`;

test('#2290 C10 APP SHELL: a <main> that holds only a login shell is hollow, so the rule falls through and the post outside it is kept', () => {
  const t = articleText(SHELL);
  assert.ok(has(t, 'Sentence 0 of the post') && has(t, 'Sentence 11 of the post'), `the post is kept: ${JSON.stringify(t.slice(0, 200))}`);
});

test('#2290 C11 NOTHING QUALIFIES: when every candidate is hollow, the whole page text is returned unstripped, never empty', () => {
  const tiny = '<html><head><title>Tiny</title></head><body><header>Site</header><main><p>One short line.</p></main><footer>Foot</footer></body></html>';
  const t = articleText(tiny);
  assert.ok(has(t, 'One short line.') && has(t, 'Site') && has(t, 'Foot'), `unstripped: ${JSON.stringify(t)}`);
});
