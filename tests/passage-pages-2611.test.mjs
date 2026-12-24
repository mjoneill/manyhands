/**
 * #2611 — the loader steps over the page-break lines pages.py lists (deleted furniture, moved footnotes).
 * The saved page keeps every word; the stored sentence is the clean one. A sentence that does not match
 * exactly may match only with the listed ranges masked, and only when its span crosses a listed range.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareConsolidation } from '../core/consolidation-reading.mjs';
import { readPassages, placeSentence } from '../core/passage-match.mjs';

const RUN = 'https://scrumboard.local/activity/run-00000000-0000-4000-8000-000000000001';
const ACTOR = 'https://scrumboard.local/person/ada';
const AT = '2026-12-24T00:00:00.000Z';

const reading = (sentences) => ({ concepts: sentences.map((s, i) => ({ name: `idea-${i}`, says: [s], also: [] })), links: [] });
const prep = (source, sentences, pages) => prepareConsolidation({ reading: reading(sentences), source, run: RUN, actor: ACTOR, at: AT, pages });

test('#2611 a sentence joined across a deleted furniture line loads with the page list, and fails without it', () => {
  const source = [
    'The first half ends with',
    '',
    'Copyright footer line',
    '',
    'Page 1',
    '',
    '\fthe second half.',
  ].join('\n');
  const sentence = 'The first half ends with the second half.';
  const pages = {
    version: 2, breaks: [{ line: 7 }],
    deleted: [
      { line: 2, text: '', why: 'blank inside a page break' },
      { line: 3, text: 'Copyright footer line', why: 'repeated at page breaks' },
      { line: 4, text: '', why: 'blank inside a page break' },
      { line: 5, text: 'Page 1', why: 'page number' },
      { line: 6, text: '', why: 'blank inside a page break' },
    ],
    moved: [], joins: [{ first: 1, second: 7 }],
  };
  const no = prep(source, [sentence], null);
  assert.equal(no.ok, false);
  assert.equal(no.unmatched.length, 1);
  const yes = prep(source, [sentence], pages);
  assert.equal(yes.ok, true, JSON.stringify(yes.unmatched));
  assert.equal(yes.assertions[0].triple.literal, sentence);
  assert.match(yes.assertions[0].span, /Page 1/, 'the span stays the saved page, furniture included');
});

test('#2611 a moved footnote block: the joined sentence loads across it and the footnote sentence stays where it is', () => {
  const source = [
    'The sentence starts here',
    '1 A footnote is here.',
    '\fand ends here.',
  ].join('\n');
  const joined = 'The sentence starts here and ends here.';
  const footnote = 'A footnote is here.';
  const pages = {
    version: 2,
    breaks: [{ line: 3 }],
    deleted: [],
    moved: [{ from: 2, to: 2, after: 3, why: 'footnotes moved below the sentence they interrupted' }],
    joins: [{ first: 1, second: 3 }],
  };
  const yes = prep(source, [joined, footnote], pages);
  assert.equal(yes.ok, true, JSON.stringify(yes.unmatched));
  const byText = Object.fromEntries(yes.assertions.map((a) => [a.triple.literal, a]));
  assert.match(byText[joined].span, /A footnote is here/);
  assert.equal(byText[footnote].span, 'A footnote is here');
});

test('#2611 a page list whose deleted line does not match the saved page is refused before anything is written', () => {
  const source = 'Alpha beta.\nPage 1\n\fgamma delta.\n';
  const pages = { version: 2, breaks: [{ line: 3 }], deleted: [{ line: 2, text: 'Page 2', why: 'page number' }], moved: [], joins: [{ first: 1, second: 3 }] };
  assert.throws(() => prep(source, ['Alpha beta gamma delta.'], pages), /does not match the saved page word for word/);
});

test('#2611 a list whose moved block does not start with a footnote number is refused', () => {
  const source = 'Alpha beta.\nA real line.\n\fgamma delta.\n';
  const pages = { version: 2, breaks: [{ line: 3 }], deleted: [], moved: [{ from: 2, to: 2, after: 3, why: 'footnotes' }], joins: [] };
  assert.throws(() => prep(source, ['Alpha beta.'], pages), /not a footnote line/);
});

test('#2611 the loader cannot tell real text from furniture when the line and wording are exact', () => {
  // A distinction worth pinning: the loader accepts a range naming a real sentence with the right line and wording;
  // check_pages.py's reasons are what refuse it. Here the loader's half is pinned.
  const source = 'Alpha beta.\nThis is a real sentence.\n\fGamma delta.\n';
  const pages = { version: 2, breaks: [{ line: 3 }], deleted: [{ line: 2, text: 'This is a real sentence.', why: 'repeated at page breaks' }], moved: [], joins: [] };
  const ok = prep(source, ['Alpha beta.', 'Gamma delta.'], pages);
  assert.equal(ok.ok, true, 'the loader checks the line and wording, not whether the line was furniture');
});

test('#2611 a sentence hidden by an unlisted gap is not matched across it', () => {
  const source = 'Alpha beta.\nUNLISTED\n\fgamma delta.\n';
  const pages = { version: 2, breaks: [{ line: 3 }], deleted: [], moved: [], joins: [] };
  const bad = prep(source, ['beta gamma'], pages);
  assert.equal(bad.ok, false);
});

test('#2611 a masked-index match whose span crosses no listed break is refused', () => {
  const real = readPassages([{ iri: 'https://example/source/x/block/0', text: 'alpha beta' }]);
  const empty = { words: [], at: new Map(), joined: ' ' };
  const doc = { passages: real.passages, starts: real.starts, raw: real.raw,
    plain: empty, captions: empty, skipped: [{ ranges: [[0, 0]], plain: real.plain, captions: real.captions }] };
  assert.equal(placeSentence(doc, 'alpha beta'), null, 'the masked index found it, but no listed range is inside its span');
});

test('#2611 a sentence cannot step over two listed breaks at once', () => {
  const source = 'Alpha beta\nPage 1\n\fgamma delta\nPage 2\n\fepsilon zeta\n';
  const pages = {
    version: 2,
    breaks: [{ line: 3 }, { line: 5 }],
    deleted: [{ line: 2, text: 'Page 1', why: 'page number' }, { line: 4, text: 'Page 2', why: 'page number' }],
    moved: [],
    joins: [{ first: 1, second: 3 }, { first: 3, second: 5 }],
  };
  const r = prep(source, ['Alpha beta gamma delta epsilon zeta'], pages);
  assert.equal(r.ok, false, 'each join masks one break only; crossing two has no masked match');
});


test('#2611 a listed line far from any page break refuses the whole load (a heading listed as page furniture)', () => {
  const source = [
    'Alpha beta.', 'Gamma delta.', 'Epsilon zeta.', 'Eta theta.',
    '\fPage two starts here.', 'Iota kappa.', 'Lambda mu.',
  ].join('\n');
  const pages = {
    version: 2, breaks: [{ line: 5 }],
    deleted: [{ line: 7, text: 'Lambda mu.', why: 'repeated at page breaks' }],
    moved: [], joins: [],
  };
  assert.throws(() => prep(source, ['Alpha beta.', 'Gamma delta.', 'Epsilon zeta.', 'Eta theta.', 'Iota kappa.'], pages),
    /not next to a page break/);
});

test('#2611 a join that does not cross a listed page break refuses the load', () => {
  const source = ['Alpha beta', 'A line.', 'Gamma delta', 'Epsilon zeta', 'Eta theta', '\fNext page.'].join('\n');
  const pages = { version: 2, breaks: [{ line: 6 }], deleted: [], moved: [], joins: [{ first: 1, second: 3 }] };
  assert.throws(() => prep(source, ['Alpha beta'], pages), /does not cross a listed page break/);
});
