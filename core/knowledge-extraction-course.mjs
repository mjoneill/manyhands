/**
 * #2266 — a shared course link is read as the COURSE, in the course's own page order. #2256 measured the Hugging Face
 * agents course at 0.03: the extractor read its welcome page, 1 of 74. The course root redirects to its first page, and
 * that page carries the course's index as a `data-props` JSON attribute on the SideMenu element
 * (`chapters[].sections[] {title, id, url}`), which the page fetcher's text drops; so this reader takes the fetcher's
 * `raw` HTML. Every page serves Markdown at `<url>.md`, which is read instead of the rendered page.
 *
 * The output is #2256 slice 3's format (core/knowledge-extraction-github.mjs), so citations work the same way: a title
 * line, then each page BYTE FOR BYTE under a header naming the URL read; each page after the first begins with a form
 * feed, so a claim is cited by page number; the title and headers are returned as `synthetic`, and no claim can anchor on
 * them. Only a course ROOT expands; a link to one page of a course is read as that page. Only pages under
 * /learn/<course>/ on the same host are followed. Caps: pages (100, see MAX_PAGES) and characters (1,000,000, PO 08:43Z),
 * stopping at a page boundary, with the title saying so.
 */
import { RERUN_HOW } from './extract-command.mjs';
// PO ruling (2026-12-07): 100 for a course, not the 30 of a joined repo. The owner asked for sources read in full, and
// stopping at page 30 of 74 is a known partial read; the measured course (74 pages, 437,414 characters, about 37 windows)
// stays under the 1,000,000-character cap and the 100-call run limit, which remain the real bounds on spend.
export const MAX_PAGES = 100;
export const MAX_CHARS = 1_000_000;
// the host refused unpaced page reads (429 around page 60, 2026-12-07); 74 pages at a 0.4 s gap all answered 200
export const PAUSE_MS = 400;
const HOST = 'huggingface.co';
const SLUG = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;

/** { course } for a course ROOT link (https://huggingface.co/learn/<course>, optional trailing slash), else null. */
export function courseRoot(url) {
  let u;
  try { u = new URL(String(url)); } catch { return null; }
  if (u.protocol !== 'https:' || u.hostname !== HOST) return null;
  const m = u.pathname.match(/^\/learn\/([^/]+)\/?$/);
  return m && SLUG.test(m[1]) ? { course: m[1] } : null;
}

const unescapeAttr = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** The course's pages, [{ title, url }] in nav order, from the front page's raw HTML. Only this course; no duplicates. */
export function courseIndex(html, course) {
  const m = /data-target="SideMenu"\s+data-props="([^"]*)"/.exec(String(html ?? ''));
  if (!m) return [];
  let props;
  try { props = JSON.parse(unescapeAttr(m[1])); } catch { return []; }
  const prefix = `/learn/${course}/`;
  const seen = new Set(); const out = [];
  const walk = (items) => {
    for (const x of Array.isArray(items) ? items : []) {
      if (x && typeof x.url === 'string' && x.url.startsWith(prefix) && !/[?#]|\.\./.test(x.url) && !seen.has(x.url)) {
        seen.add(x.url); out.push({ title: String(x.title ?? x.url), url: x.url });
      }
      if (x && Array.isArray(x.sections)) walk(x.sections);
    }
  };
  walk(props?.chapters);
  return out;
}

const statusOf = (e) => Number(/\bfetch: (\d{3})\b/.exec(String(e?.message ?? e))?.[1]) || null;
const limited = (e) => statusOf(e) === 403 || statusOf(e) === 429;
const refusal = (e, what, course) => new Error(`course: refused (${statusOf(e)}, the host's limit) while reading ${what} of ${course}. `
  + `This is a refusal, not a broken course: later, ${RERUN_HOW}`);

/** A fetcher for course roots: { text, encodingFormat, synthetic } — the title line, then each page verbatim under its header. */
export function createCourseFetcher({ fetchSource, maxPages = MAX_PAGES, maxChars = MAX_CHARS, pauseMs = PAUSE_MS } = {}) {
  if (typeof fetchSource !== 'function') throw new Error('createCourseFetcher needs the page fetcher');
  return async function readCourse(url) {
    const r = courseRoot(url);
    if (!r) throw new Error(`course: not a course link: ${url}`);
    let front;
    try { front = await fetchSource(url); } catch (e) {
      if (limited(e)) throw refusal(e, 'the front page', r.course);
      throw new Error(`course: could not read the front page of ${r.course}: ${e?.message ?? e}`);
    }
    const index = courseIndex(front?.raw, r.course);
    if (!index.length) throw new Error(`course: no course index found on the front page of ${r.course}, so its pages are unknown; it was not read as its front page alone`);
    const pages = []; const missing = [];
    let size = 0; let stopped = null;
    for (const entry of index) {
      if (pages.length >= maxPages) { stopped = `page cap ${maxPages}`; break; }
      const pageUrl = `https://${HOST}${entry.url}.md`;
      if (pauseMs > 0) await new Promise((ok) => setTimeout(ok, pauseMs));
      let body;
      try { body = String((await fetchSource(pageUrl)).text ?? ''); } catch (e) {
        if (statusOf(e) === 404) { missing.push(entry.url); continue; }
        if (limited(e)) throw refusal(e, entry.url, r.course);
        throw new Error(`course: could not read ${entry.url} of ${r.course}: ${e?.message ?? e}`);
      }
      // a form feed of the page's own would shift every later page number: refuse rather than cite the wrong page
      if (body.includes('\f')) throw new Error(`course: ${entry.url} contains a form feed, which would misnumber its pages; the course was not read`);
      const header = `# ${entry.title} (${pageUrl})`;
      const cost = header.length + 2 + body.length + 2;
      if (size + cost + 200 > maxChars) { stopped = `character cap ${maxChars}`; break; }   // 200: room for the title line
      pages.push({ header, body }); size += cost;
    }
    if (!pages.length) throw new Error(`course: no page of ${r.course} could be read${missing.length ? ` (${missing.length} missing)` : ''}${stopped ? ` (${stopped})` : ''}`);
    const notes = [];
    if (stopped) notes.push(`stopped at ${pages.length} of ${index.length} pages: ${stopped}`);
    if (missing.length) notes.push(`${missing.length} missing: ${missing.join(', ')}`);
    const title = `${r.course}: ${pages.length} page${pages.length === 1 ? '' : 's'} of the course${notes.length ? ` (${notes.join('; ')})` : ''}`;
    const lines = [title]; const synthetic = [0];
    pages.forEach((x, k) => { lines.push(''); synthetic.push(lines.length); lines.push(`${k ? '\f' : ''}${x.header}`, ''); lines.push(...x.body.split('\n')); });
    return { text: lines.join('\n'), encodingFormat: 'text/markdown', synthetic };
  };
}

/** Route a link: a course root goes to `course`, everything else to `page`, unchanged. */
export function withCourse(page, course) {
  return async (url) => (courseRoot(url) ? course(url) : page(url));
}
