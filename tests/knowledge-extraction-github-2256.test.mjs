/**
 * #2256 slice 3 — a shared GitHub repo is read by its STRUCTURE: its README, then the README of each top-level directory
 * whose name starts with digits (a course's lessons), joined into ONE source. Each page opens with a heading line naming the
 * page and the immutable URL it was read from (one commit for every page), so a claim is cited by page (#1961's section path)
 * and can be checked against exactly that text.
 *
 * ROWS
 *   G1  which links are a repo root: github.com/<o>/<r>, with /tree/<ref>; not a file, an issue, another host, or http
 *   G2  README + 3 numbered dirs: 4 pages, in name order, all read at ONE commit; each page's header carries its raw URL at
 *       that sha; the title says "README + 3 lessons"; a claim's block resolves to its PAGE NUMBER, page k being the k-th header
 *   G3  CONTROL: a repo with no numbered dirs reads just its README
 *   G4  a 404 (missing or private) is an honest failure naming that; a 403 is "refused" (rate limit), never "empty"
 *   G5  31 numbered dirs: 30 are read and the title says it stopped at 30 of 31
 *   G6  the character cap stops at a page boundary and the title says so
 *   G7  the immutable URL in a page's heading serves text that contains that page's lines verbatim
 *   G8  every page is kept BYTE FOR BYTE (review: anchors stay verbatim against the real page): a claim on a README's own
 *       "# Heading" line validates and that line is in the page at its URL; a claim on a line the reader ADDED (a page header,
 *       the title) is refused by the anchor check, and the list of them travels into the ingested source
 *   G9  routing: a repo root goes to the GitHub reader, every other link to the page fetcher unchanged
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gitHubRepo, createGitHubFetcher, withGitHub } from '../core/knowledge-extraction-github.mjs';
import { blocksOf, pageOfBlock } from '../core/knowledge-blocks.mjs';
import { validateItem, ingestSource } from '../core/knowledge-extraction.mjs';

const HEADER = /^\f?# \S+ \(https:\/\/[^)]+\)$/;

const SHA = 'a'.repeat(40);
const API = 'https://api.github.com';
const RAW = 'https://raw.githubusercontent.com';
const lesson = (n) => `# Lesson ${n}\n\nLesson ${n} explains one part of how an agent keeps state.\n\n## Setup\n\nInstall the tools for lesson ${n}.`;

/** A fake GitHub behind the fetcher's contract: url → { text } or a thrown "fetch: <status>". */
function fakeGitHub({ dirs = ['01-intro', '02-tools', '03-memory'], extra = [], readme = '# Course\n\nThis course teaches agents.', status = {} } = {}) {
  const calls = [];
  const files = new Map([[`${RAW}/o/r/${SHA}/README.md`, readme]]);
  for (const d of dirs) files.set(`${RAW}/o/r/${SHA}/${d}/README.md`, lesson(d));
  const listing = [{ name: 'README.md', type: 'file' }, { name: 'LICENSE', type: 'file' }, { name: 'images', type: 'dir' },
    ...dirs.map((name) => ({ name, type: 'dir' })), ...extra];
  const fetchSource = async (url) => {
    calls.push(url);
    for (const [prefix, code] of Object.entries(status)) if (url.startsWith(prefix)) throw new Error(`fetch: ${code}`);
    if (url === `${API}/repos/o/r/commits/HEAD` || url === `${API}/repos/o/r/commits/main`) return { text: JSON.stringify({ sha: SHA }), encodingFormat: 'text/plain' };
    if (url === `${API}/repos/o/r/contents/?ref=${SHA}`) return { text: JSON.stringify(listing), encodingFormat: 'text/plain' };
    if (files.has(url)) return { text: files.get(url), encodingFormat: 'text/plain' };
    throw new Error('fetch: 404');
  };
  return { fetchSource, calls, files };
}

test('#2256 G1 which links are a repo root, and which are not', () => {
  assert.deepEqual(gitHubRepo('https://github.com/o/r'), { owner: 'o', repo: 'r', ref: null });
  assert.deepEqual(gitHubRepo('https://github.com/o/r/'), { owner: 'o', repo: 'r', ref: null });
  assert.deepEqual(gitHubRepo('https://github.com/o/r.git'), { owner: 'o', repo: 'r', ref: null });
  assert.deepEqual(gitHubRepo('https://www.github.com/some-org/ai-agents_for.beginners?tab=readme'), { owner: 'some-org', repo: 'ai-agents_for.beginners', ref: null });
  assert.deepEqual(gitHubRepo('https://github.com/o/r/tree/main'), { owner: 'o', repo: 'r', ref: 'main' });
  for (const u of ['https://github.com/o/r/blob/main/README.md', 'https://github.com/o/r/issues/3', 'https://github.com/o/r/tree/main/01-intro',
    'https://github.com/o', 'http://github.com/o/r', 'https://github.com.evil.test/o/r', 'https://gist.github.com/o/r', 'not a url',
    'https://github.com/o/r/tree/ma;in']) assert.equal(gitHubRepo(u), null, u);
});

test('#2256 G2 a README and 3 numbered dirs: 4 pages at one commit, each heading carries its immutable URL, cited by page', async () => {
  const gh = fakeGitHub();
  const r = await createGitHubFetcher({ fetchSource: gh.fetchSource })('https://github.com/o/r');
  const lines = r.text.split('\n');
  assert.equal(lines[0], 'o/r: README + 3 lessons');
  const heads = lines.filter((l) => HEADER.test(l)).map((l) => l.replace(/^\f/, ''));
  assert.deepEqual(heads, [
    `# README.md (${RAW}/o/r/${SHA}/README.md)`,
    `# 01-intro/README.md (${RAW}/o/r/${SHA}/01-intro/README.md)`,
    `# 02-tools/README.md (${RAW}/o/r/${SHA}/02-tools/README.md)`,
    `# 03-memory/README.md (${RAW}/o/r/${SHA}/03-memory/README.md)`,
  ], 'one heading per page, in name order, every one at the same commit');
  assert.ok(!gh.calls.some((u) => /\/images\//.test(u)), 'an unnumbered directory is not read');
  const blocks = blocksOf(r.text);
  const i = blocks.indexOf('Install the tools for lesson 02-tools.');
  assert.ok(i > 0);
  assert.equal(pageOfBlock(blocks, i), 3, 'page 3 = the third header (README, 01-intro, 02-tools), though its README has its own "# Lesson" heading');
  assert.deepEqual(r.synthetic.map((k) => blocks[k].replace(/^\f/, '')), ['o/r: README + 3 lessons', ...heads], 'the title and the headers are the added lines, by index');
  assert.equal(r.encodingFormat, 'text/markdown');
  assert.equal(gh.calls.filter((u) => u.startsWith(API)).length, 2, 'two API calls in all (the commit, the listing): unauthenticated use allows 60 an hour');
});

test('#2256 G3 CONTROL: a repo with no numbered dirs reads just its README', async () => {
  const gh = fakeGitHub({ dirs: [] });
  const r = await createGitHubFetcher({ fetchSource: gh.fetchSource })('https://github.com/o/r/tree/main');
  assert.equal(r.text.split('\n')[0], 'o/r: README');
  assert.equal(r.text.split('\n').filter((l) => HEADER.test(l)).length, 1);
  assert.match(r.text, /This course teaches agents\./);
});

test('#2256 G4 a missing or private repo fails saying so; a rate limit is refused, never empty', async () => {
  await assert.rejects(createGitHubFetcher({ fetchSource: fakeGitHub({ status: { [`${API}/repos/o/r/commits`]: 404 } }).fetchSource })('https://github.com/o/r'),
    /github: o\/r was not found, or is private \(404\)/);
  await assert.rejects(createGitHubFetcher({ fetchSource: fakeGitHub({ status: { [`${API}/repos/o/r/contents`]: 403 } }).fetchSource })('https://github.com/o/r'),
    (e) => /refused/.test(e.message) && /403/.test(e.message) && /re-run/.test(e.message) && !/empty|no README/i.test(e.message));
  await assert.rejects(createGitHubFetcher({ fetchSource: fakeGitHub({ status: { [`${RAW}/o/r/${SHA}/01-intro`]: 429 } }).fetchSource })('https://github.com/o/r'),
    /refused/, 'a page refused mid-read fails the whole read: a course with a hole is not the course');
});

test('#2256 G5 31 numbered dirs: 30 are read and the title says it stopped', async () => {
  const dirs = Array.from({ length: 31 }, (_, i) => `${String(i + 1).padStart(2, '0')}-lesson`);
  const gh = fakeGitHub({ dirs });
  const r = await createGitHubFetcher({ fetchSource: gh.fetchSource })('https://github.com/o/r');
  assert.equal(r.text.split('\n')[0], 'o/r: README + 30 lessons (stopped at 30 of 31 numbered directories)');
  assert.ok(!r.text.includes('31-lesson/README.md'));
  assert.ok(!gh.calls.some((u) => u.includes('31-lesson')), 'the 31st is never fetched');
});

test('#2256 G6 the character cap stops at a page boundary, and the title says so', async () => {
  const gh = fakeGitHub();
  const r = await createGitHubFetcher({ fetchSource: gh.fetchSource, maxChars: 500 })('https://github.com/o/r');
  assert.match(r.text.split('\n')[0], /^o\/r: README( \+ \d lessons?)? \(stopped at \d of 4 pages: character cap 500\)$/);
  assert.ok(r.text.length <= 500, `within the cap: ${r.text.length}`);
  const last = r.text.split('\n').filter((l) => HEADER.test(l)).length;
  assert.ok(last >= 1 && last < 4);
  assert.match(r.text, /Install the tools for lesson|This course teaches agents\./, 'whole pages only: the last kept page ends with its own last line');
});

test('#2256 G7 the URL in each page heading serves that page\'s text verbatim', async () => {
  const gh = fakeGitHub();
  const r = await createGitHubFetcher({ fetchSource: gh.fetchSource })('https://github.com/o/r');
  const blocks = blocksOf(r.text);
  const added = new Set(r.synthetic);
  let url = null; let checked = 0;
  blocks.forEach((b, k) => {
    if (HEADER.test(b)) { url = b.match(/\((https:[^)]+)\)$/)[1]; return; }
    if (added.has(k) || !b.trim()) return;
    assert.ok(gh.files.get(url)?.includes(b), `block ${k} "${b}" is verbatim in ${url}`); checked += 1;
  });
  assert.ok(checked >= 12, `every read line was checked (${checked})`);
});

test('#2256 G8 pages are kept byte for byte: a claim on a README heading validates against the real page; a claim on an added line is refused', async () => {
  const readme = '# Course\n\n```bash\n# install the tools\nnpm i\n```\n\nAfter the fence.';
  const gh = fakeGitHub({ readme });
  const r = await createGitHubFetcher({ fetchSource: gh.fetchSource })('https://github.com/o/r');
  const blocks = blocksOf(r.text);
  assert.ok(r.text.includes(readme), 'the README is in the source exactly as served');
  const h = blocks.indexOf('# Course');
  const onHeading = { block: h, type: 'definition', span: '# Course', subject: 'course', predicate: 'scrum:relatedTo', object: 'agents' };
  assert.deepEqual(validateItem(onHeading, blocks, r.synthetic), { ok: true }, 'a claim on the README\'s own heading line validates');
  assert.ok(gh.files.get(`${RAW}/o/r/${SHA}/README.md`).includes(onHeading.span), 'and its span is in the page at the URL it cites');
  assert.ok(blocks.includes('# install the tools'), 'a fenced line is kept as it is');
  for (const k of r.synthetic) {
    const span = blocks[k].replace(/^\f/, '');
    const v = validateItem({ block: k, type: 'definition', span, subject: 'x', predicate: 'scrum:relatedTo', object: 'y' }, blocks, r.synthetic);
    assert.equal(v.reason, 'synthetic-block', `an added line is never an anchor: ${span.slice(0, 40)}`);
  }
  const src = ingestSource({ text: r.text, url: 'https://github.com/o/r', synthetic: r.synthetic });
  assert.deepEqual(src.synthetic, r.synthetic, 'the added lines travel with the source to the anchor check');
  assert.equal(validateItem({ block: r.synthetic[1], type: 'definition', span: blocks[r.synthetic[1]], subject: 'x', predicate: 'scrum:relatedTo', object: 'y' }, src.blocks).ok, true,
    'CONTROL: without the list, the same added line would have been anchorable (so the refusal above is the list, not the line)');
});

test('#2256 G10 a page with a form feed of its own is refused, never misnumbered', async () => {
  await assert.rejects(createGitHubFetcher({ fetchSource: fakeGitHub({ readme: '# Course\fpage two' }).fetchSource })('https://github.com/o/r'), /form feed/);
});

test('#2256 G9 routing: a repo root reads the repo, every other link its page, unchanged', async () => {
  const seen = [];
  const page = async (u) => { seen.push(['page', u]); return { text: 'page' }; };
  const gh = async (u) => { seen.push(['gh', u]); return { text: 'repo' }; };
  const f = withGitHub(page, gh);
  assert.equal((await f('https://github.com/o/r')).text, 'repo');
  assert.equal((await f('https://github.com/o/r/blob/main/x.md')).text, 'page');
  assert.equal((await f('https://example.test/a')).text, 'page');
  assert.deepEqual(seen.map((s) => s[0]), ['gh', 'page', 'page']);
});
