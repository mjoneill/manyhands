/**
 * #2266 — a shared course link is read as the COURSE, in the course's own page order, not as its welcome page.
 * Measured 2026-12-07: huggingface.co/learn/agents-course redirects to its first page, and that page carries the
 * course's index as a `data-props` JSON attribute on the SideMenu element (`chapters[].sections[] {title, id, url}`,
 * 74 pages). htmlToText drops attributes, so the fetcher's HTML result also returns the raw body. Every page serves
 * Markdown at `<url>.md`. The pages are joined in #2256 slice 3's format: a title line, then each page byte for byte under
 * a header naming the URL read; a form feed before every page after the first, so a claim is cited by page number; the
 * added lines returned as `synthetic`.
 *
 * ROWS
 *   K1  courseRoot: the course ROOT link (optional trailing slash) → { course }; a deep page link, another host, a bare
 *       /learn/ and a lookalike host → null
 *   K2  courseIndex: the SideMenu nav in order, from the HTML-escaped attribute; duplicates dropped; anything outside
 *       /learn/<course>/ (another course, another host) dropped
 *   K3  the reader: pages fetched as <url>.md in nav order, joined byte for byte, form feed per page after the first,
 *       synthetic = the title and header lines; the abstract/front page's own text is not in it
 *   K4  caps: a page cap and a character cap each stop at a page boundary, and the title says which and where
 *   K5  a page that 404s is skipped and NAMED in the title; any other failure refuses the share
 *   K6  no course index on the front page → refused, saying so (never silently read as the one front page)
 *   K7  withCourse: a course root goes to the reader; a deep link and a non-course link go to the page fetcher (CONTROL)
 *   K8  the real fetcher's HTML result carries `raw`, the untransformed body (its text is unchanged)
 *   K9  the host's rate limit: pages are fetched with a pause between them (default 400 ms: 74 pages at a 0.4 s gap all
 *       answered 200 on 2026-12-07, while unpaced reads were refused 429 around page 60), and a 403/429 is reported as
 *       a REFUSAL to re-run later, not as a broken course
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { courseRoot, courseIndex, createCourseFetcher, withCourse } from '../core/knowledge-extraction-course.mjs';
import { createFetcher } from '../core/knowledge-extraction-fetch.mjs';

const ROOT = 'https://huggingface.co/learn/agents-course';
const esc = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function frontPage(chapters) {
  const props = { chapters, chapterId: 'unit0/introduction', lang: 'en', title: 'Welcome' };
  return `<!doctype html><html><body><div class="SVELTE_HYDRATER contents" data-target="SideMenu" data-props="${esc(JSON.stringify(props))}"></div>`
    + '<main><h1>Welcome to the course</h1><p>Front page prose.</p></main></body></html>';
}
const CHAPTERS = [
  { title: 'Unit 0', isExpanded: false, sections: [{ title: 'Welcome', id: 'unit0/introduction', url: '/learn/agents-course/unit0/introduction' }, { title: 'Onboarding', id: 'unit0/onboarding', url: '/learn/agents-course/unit0/onboarding' }] },
  { title: 'Unit 1', isExpanded: false, sections: [{ title: 'What is an agent?', id: 'unit1/what-are-agents', url: '/learn/agents-course/unit1/what-are-agents' },
    { title: 'again', id: 'unit0/introduction', url: '/learn/agents-course/unit0/introduction' },
    { title: 'elsewhere', id: 'x', url: '/learn/other-course/unit1/x' }, { title: 'offsite', id: 'y', url: 'https://evil.test/learn/agents-course/y' }] },
];
const md = (p) => `https://huggingface.co${p}.md`;
const PAGES = {
  [md('/learn/agents-course/unit0/introduction')]: '# Welcome\n\nThis course teaches agents.\r\nLine two.',
  [md('/learn/agents-course/unit0/onboarding')]: '# Onboarding\n\nSet up your tools.',
  [md('/learn/agents-course/unit1/what-are-agents')]: '# What is an Agent?\n\nAn agent is a model that acts with tools.',
};
function site(overrides = {}) {
  const asked = [];
  const map = { [ROOT]: { text: 'Welcome to the course Front page prose.', raw: frontPage(CHAPTERS), encodingFormat: 'text/html' }, ...Object.fromEntries(Object.entries(PAGES).map(([k, v]) => [k, { text: v, encodingFormat: 'text/markdown' }])), ...overrides };
  return { asked, fetch: async (u) => { asked.push(u); const v = map[u]; if (v === undefined) throw new Error('fetch: 404'); if (v instanceof Error) throw v; return { ...v, finalUrl: u }; } };
}

test('#2266 K1 courseRoot: the course root, and nothing else', () => {
  assert.deepEqual(courseRoot(ROOT), { course: 'agents-course' });
  assert.deepEqual(courseRoot(`${ROOT}/`), { course: 'agents-course' });
  for (const u of [`${ROOT}/unit1/tools`, 'https://huggingface.co/learn/', 'https://huggingface.co/learn', 'https://example.test/learn/agents-course',
    'https://huggingface.co.evil.test/learn/agents-course', 'http://huggingface.co/learn/agents-course', 'https://huggingface.co/docs/agents-course', 'nope']) {
    assert.equal(courseRoot(u), null, u);
  }
});

test('#2266 K2 courseIndex: the nav in order, deduplicated, only this course', () => {
  assert.deepEqual(courseIndex(frontPage(CHAPTERS), 'agents-course').map((x) => x.url),
    ['/learn/agents-course/unit0/introduction', '/learn/agents-course/unit0/onboarding', '/learn/agents-course/unit1/what-are-agents']);
  assert.deepEqual(courseIndex('<html>no menu</html>', 'agents-course'), []);
});

test('#2266 K3 the course is read page by page from .md, byte for byte, one page number per page', async () => {
  const s = site();
  const got = await createCourseFetcher({ fetchSource: s.fetch, pauseMs: 0 })(ROOT);
  assert.equal(got.encodingFormat, 'text/markdown');
  assert.deepEqual(s.asked, [ROOT, ...Object.keys(PAGES)]);
  for (const body of Object.values(PAGES)) assert.ok(got.text.includes(body), 'each page is kept byte for byte');
  assert.ok(!got.text.includes('Front page prose'), 'the front page\'s rendered text is not the source');
  assert.equal(got.text.split('\f').length, 3, 'a form feed before each page after the first');
  const lines = got.text.split('\n');
  assert.match(lines[0], /^agents-course: 3 pages/);
  assert.deepEqual(got.synthetic.map((i) => lines[i].replace('\f', '').slice(0, 2)), ['ag', '# ', '# ', '# ']);
  assert.ok(got.synthetic.slice(1).every((i) => lines[i].includes('.md)')), 'each header names the URL read');
});

test('#2266 K4 the page and character caps stop at a page boundary, and the title says so', async () => {
  const byPages = await createCourseFetcher({ fetchSource: site().fetch, maxPages: 2, pauseMs: 0 })(ROOT);
  assert.match(byPages.text.split('\n')[0], /2 pages of the course \(stopped at 2 of 3 pages: page cap 2\)/);
  assert.ok(!byPages.text.includes('An agent is a model'));
  const byChars = await createCourseFetcher({ fetchSource: site().fetch, maxChars: 400, pauseMs: 0 })(ROOT);   // room for one page plus the title allowance, not two
  assert.match(byChars.text.split('\n')[0], /1 page of the course \(stopped at 1 of 3 pages: character cap 400\)/);
  assert.ok(byChars.text.includes('This course teaches agents') && !byChars.text.includes('Set up your tools'), 'whole first page, none of the second');
});

test('#2266 K5 a missing page is skipped and named; any other failure refuses the share', async () => {
  const gone = md('/learn/agents-course/unit0/onboarding');
  const got = await createCourseFetcher({ fetchSource: site({ [gone]: undefined }).fetch, pauseMs: 0 })(ROOT);
  assert.match(got.text.split('\n')[0], /2 pages .*1 missing: \/learn\/agents-course\/unit0\/onboarding/);
  await assert.rejects(createCourseFetcher({ fetchSource: site({ [gone]: new Error('fetch: 503') }).fetch, pauseMs: 0 })(ROOT), /course: .*onboarding.*503/);
});

test('#2266 K6 no index on the front page: refused, never read as the one front page', async () => {
  const s = site({ [ROOT]: { text: 'Welcome', raw: '<html><body>Welcome</body></html>', encodingFormat: 'text/html' } });
  await assert.rejects(createCourseFetcher({ fetchSource: s.fetch, pauseMs: 0 })(ROOT), /no course index/);
});

test('#2266 K7 CONTROL: only a course root is expanded', async () => {
  const course = async () => ({ text: 'COURSE' });
  const page = async (u) => ({ text: `PAGE ${u}` });
  const f = withCourse(page, course);
  assert.equal((await f(ROOT)).text, 'COURSE');
  assert.equal((await f(`${ROOT}/unit1/tools`)).text, `PAGE ${ROOT}/unit1/tools`);
  assert.equal((await f('https://example.test/a')).text, 'PAGE https://example.test/a');
});

test('#2266 K8 the fetcher returns the raw HTML beside its text', async () => {
  const html = frontPage(CHAPTERS);
  const srv = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); r.end(html); });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  try {
    const got = await createFetcher({ allowHttp: true, allowPrivate: true })(`http://127.0.0.1:${srv.address().port}/`);
    assert.equal(got.raw, html);
    assert.ok(got.text.includes('Front page prose') && !got.text.includes('data-props'), 'the text is still the rendered text');
  } finally { srv.close(); }
});

test('#2266 K9 pages are paced, and a rate-limit answer is a refusal to re-run, not a broken course', async () => {
  const s = site(); const at = [];
  const timed = async (u) => { at.push(Date.now()); return s.fetch(u); };
  await createCourseFetcher({ fetchSource: timed, pauseMs: 60 })(ROOT);
  const gaps = at.slice(2).map((t, i) => t - at[i + 1]);
  assert.ok(gaps.length === 2 && gaps.every((g) => g >= 55), `a pause between page reads (gaps ${gaps})`);
  const limited = site({ [md('/learn/agents-course/unit0/onboarding')]: new Error('fetch: 429') });
  await assert.rejects(createCourseFetcher({ fetchSource: limited.fetch, pauseMs: 0 })(ROOT), (e) => {
    assert.match(e.message, /refused \(429/); assert.match(e.message, /re-run/); return true;
  });  const frontLimited = site({ [ROOT]: new Error('fetch: 429') });
  await assert.rejects(createCourseFetcher({ fetchSource: frontLimited.fetch, pauseMs: 0 })(ROOT), (e) => {
    assert.match(e.message, /refused \(429/); assert.match(e.message, /front page/); assert.match(e.message, /re-run/); return true;
  });
});
