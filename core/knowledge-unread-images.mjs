/**
 * #2486 — what a reading could NOT read: a source's images. The extractor reads text, so a screenshot of a headline, a
 * tweet or a slide has nothing in it to read, and a run that skipped them is not complete. This module only COUNTS
 * them, so the run can say "partial" and name them. Reading them needs a vision model, which is a separate fork and the
 * owner's gate (#1854).
 */
import { mainContentHtml } from './knowledge-extraction-fetch.mjs';

// page furniture an article's text never depends on: by its file, class or alt text, or because it is drawn tiny
const FURNITURE = /(icon|logo|avatar|emoji|badge|sprite|spinner|pixel|tracking|\.svg(\?|$|"|'))/i;
const SMALL_PX = 48;
const attr = (tag, name) => (tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i')) || []).slice(1).find((v) => v != null) ?? null;

/** The content images in the article the extractor reads (mainContentHtml), never the page around it. */
export function htmlContentImages(html) {
  const kept = mainContentHtml(String(html ?? ''));
  let n = 0;
  for (const m of kept.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    if (FURNITURE.test(tag)) continue;
    const w = Number(attr(tag, 'width')); const h = Number(attr(tag, 'height'));
    if ((w > 0 && w < SMALL_PX) || (h > 0 && h < SMALL_PX)) continue;
    n += 1;
  }
  return n;
}

/** `pdfimages -list` → { count, pages }: one row per image; a soft mask or a stencil is part of an image, not one. */
export function pdfImagePages(listText) {
  const pages = new Set(); let count = 0;
  for (const line of String(listText ?? '').split('\n')) {
    const m = line.match(/^\s*(\d+)\s+\d+\s+(\S+)\s+(\d+)\s+(\d+)/);
    if (!m || m[2] !== 'image') continue;
    if (Number(m[3]) < SMALL_PX || Number(m[4]) < SMALL_PX) continue;   // an avatar or a logo, not a picture of the work
    count += 1; pages.add(Number(m[1]));
  }
  return { count, pages: [...pages].sort((a, b) => a - b) };
}

/** [2,3,4,6,7,8] → "2–4, 6–8" */
function ranges(pages) {
  const out = [];
  for (let i = 0; i < pages.length; i++) {
    let j = i;
    while (j + 1 < pages.length && pages[j + 1] === pages[j] + 1) j += 1;
    out.push(j > i ? `${pages[i]}–${pages[j]}` : `${pages[i]}`);
    i = j;
  }
  return out.join(', ');
}

/** The finish post's line, or null when nothing went unread. */
const uncounted = (u) => u && u.count === null && typeof u.uncounted === 'string' && u.uncounted.length > 0;

export function unreadLine(u) {
  if (uncounted(u)) return `images could not be counted (${u.uncounted}): the text was read, any pictures were not (#2486)`;
  const count = Number.isInteger(u?.count) ? u.count : 0;
  if (count <= 0) return null;
  const pages = Array.isArray(u.pages) ? u.pages.filter(Number.isInteger) : [];
  const where = pages.length ? ` (${pages.length === 1 ? 'page' : 'pages'} ${ranges(pages)})` : '';
  const one = count === 1;
  return `${count} ${one ? 'image' : 'images'} unread${where}: the text was read, the ${one ? 'picture was' : 'pictures were'} not (#2486)`;
}

/** A count worth carrying: { count, pages? } when at least one image went unread, else undefined. */
export function unreadOrNothing(u) {
  if (uncounted(u)) return { count: null, uncounted: u.uncounted };
  if (!u || !Number.isInteger(u.count) || u.count <= 0) return undefined;
  return Array.isArray(u.pages) && u.pages.length ? { count: u.count, pages: [...u.pages] } : { count: u.count };
}
