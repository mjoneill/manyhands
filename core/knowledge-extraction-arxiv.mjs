/**
 * #2181 — an arXiv /abs/ link is a page ABOUT a paper: its abstract and metadata. Run 0969e539 (12-02) read that page
 * and called AutoGen "complete" with 7 assertions. The extractor reads the work instead: /html/<id> (arXiv's rendering
 * of the paper), else /pdf/<id> through the fetcher's PDF path (#1854, #2256). arXiv answers 404 at /html/ for a paper
 * it has no HTML for (measured 2026-12-07 on hep-th/9711200).
 *
 * If neither can be read, the share FAILS, naming both. The abstract page is never read in their place: a run on it
 * would publish a Source that looks like the paper, which is the failure this card exists to stop.
 */

const HOSTS = new Set(['arxiv.org', 'www.arxiv.org', 'export.arxiv.org']);
// new-style 2308.08155(v2), old-style hep-th/9711200(v1) or math.AG/0101001
const ID = /^(\d{4}\.\d{4,5}(?:v\d+)?|[a-z][a-z-]*(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)$/;

/** The paper behind an arXiv /abs/ link, as { id, html, pdf }; null for anything that isn't one. */
export function arxivWorkUrls(urlText) {
  let u;
  try { u = new URL(String(urlText)); } catch { return null; }
  if (!['https:', 'http:'].includes(u.protocol) || !HOSTS.has(u.hostname.toLowerCase())) return null;
  const m = u.pathname.match(/^\/abs\/(.+?)\/?$/);
  if (!m || !ID.test(m[1])) return null;
  return { id: m[1], html: `https://arxiv.org/html/${m[1]}`, pdf: `https://arxiv.org/pdf/${m[1]}` };
}

/** Wrap the page fetcher: an /abs/ link is read from the paper; every other link goes to `page` unchanged. */
export function withArxiv(page) {
  return async (url) => {
    const w = arxivWorkUrls(url);
    if (!w) return page(url);
    let htmlWhy;
    try { const got = await page(w.html); return { ...got, finalUrl: got.finalUrl ?? w.html }; } catch (e) { htmlWhy = e?.message ?? String(e); }
    try { const got = await page(w.pdf); return { ...got, finalUrl: got.finalUrl ?? w.pdf }; } catch (e) {
      throw new Error(`arXiv ${w.id}: the paper could not be read, as HTML (${w.html}: ${htmlWhy}) or as a PDF (${w.pdf}: ${e?.message ?? e}); `
        + 'the abstract page is not read in its place');
    }
  };
}
