/**
 * #2268 — a Kaggle whitepaper link (kaggle.com/whitepaper-<slug>) is an app shell. Kaggle's app loads the document after
 * the page arrives; the page itself carries only its title and authors in its meta lines. Reading the document would
 * mean driving Kaggle's undocumented internal API with the page's anti-forgery handshake, which the PO ruled out
 * (2026-12-07). So such a share is WITHHELD, said plainly with the title and authors, and never read as a complete
 * 5 KB source. The whitepaper's own PDF link, shared instead, is read through the PDF path.
 *
 * Pure: no network of its own. The page reader it wraps does the one fetch.
 */
import { hollowReason } from './knowledge-blocks.mjs';

const HOSTS = new Set(['kaggle.com', 'www.kaggle.com']);

/** The slug a whitepaper link names, or null. */
export function kaggleWhitepaperSlug(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:' || !HOSTS.has(u.hostname)) return null;
  const m = u.pathname.match(/^\/whitepaper-([a-z0-9]+(?:-[a-z0-9]+)*)\/?$/);
  return m ? m[1] : null;
}

const decode = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
/** A meta tag's content by name or property, decoded, trimmed, at most 200 characters. */
function meta(html, key) {
  for (const tag of String(html).match(/<meta\b[^>]*>/gi) ?? []) {
    const k = tag.match(/\b(?:name|property)\s*=\s*"([^"]*)"/i)?.[1];
    if (k && k.toLowerCase() === key) {
      const c = tag.match(/\bcontent\s*=\s*"([^"]*)"/i)?.[1];
      if (c && c.trim()) return decode(c).replace(/\s+/g, ' ').trim().slice(0, 200);
    }
  }
  return null;
}

/**
 * Route a link: a Kaggle whitepaper is fetched by `page` as usual; if what came back is the app shell (too thin to read,
 * by the same rule intake uses), the share is refused as withheld, naming the title and authors. If Kaggle ever renders
 * the text into the page, it is read as it is. Every other link goes to `page` unchanged.
 */
export function withKaggleWhitepaper(page) {
  return async (url) => {
    if (!kaggleWhitepaperSlug(url)) return page(url);
    const got = await page(url);
    if (got && typeof got.text === 'string' && !hollowReason(got.text)) return got;
    const raw = got?.raw ?? '';
    const title = meta(raw, 'og:title') ?? (String(raw).match(/<title>([^<]*)<\/title>/i)?.[1]?.trim() || null);
    const authors = meta(raw, 'description') ?? meta(raw, 'og:description');
    const what = [title ? `"${decode(title)}"` : null, authors].filter(Boolean).join('; ') || 'no title or authors in the page either';
    throw new Error(`withheld: Kaggle loads this whitepaper in its app, and the page itself carries only the title and authors (${what}). `
      + 'Share the whitepaper\'s own PDF link to have it read.');
  };
}
