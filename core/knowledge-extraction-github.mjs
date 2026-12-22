/**
 * #2256 slice 3 — a shared GitHub repo is read by its STRUCTURE, not by its landing page: the README, then the README of
 * each top-level directory whose name starts with digits (a course's lessons, in name order, at most MAX_LESSONS), joined
 * into ONE source. One share stays one job, so the job model, its resume path and the per-share cost are unchanged.
 *
 * Every page is read at ONE commit: the ref is resolved to a sha first, and each page comes from raw.githubusercontent.com
 * at that sha. Each page's text is kept BYTE FOR BYTE (review: anchors stay verbatim against the real page), under a header
 * line naming the page and that immutable URL; each page after the first begins with a form feed, so a claim is cited by
 * page number, page k being the k-th header. The header lines and the title are ADDED by this reader, so the fetch returns
 * their block indices as `synthetic` and the anchor check refuses any claim on them: every published span is in the page.
 *
 * Text only: no new parser. Everything goes through the caller's fetcher (the pinned, capped one in production). Two API
 * calls per share (the commit, the root listing): unauthenticated use allows 60 an hour, so a 403 or 429 is a REFUSAL.
 * A repo that is missing or private is a 404 and says so. The joined text is capped (MAX_CHARS) at a page boundary.
 */
import { RERUN_HOW } from './extract-command.mjs';
export const MAX_LESSONS = 30;
export const MAX_CHARS = 1_000_000;
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const REF = /^[A-Za-z0-9_.\/-]{1,200}$/;

/** { owner, repo, ref } for a repo ROOT link (github.com/<o>/<r>, optionally /tree/<ref>), else null. */
export function gitHubRepo(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:' || !['github.com', 'www.github.com'].includes(u.hostname)) return null;
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts.length !== 2 && !(parts.length === 4 && parts[2] === 'tree')) return null;
  const owner = parts[0]; const repo = parts[1].replace(/\.git$/, ''); const ref = parts.length === 4 ? parts[3] : null;
  if (!NAME.test(owner) || !NAME.test(repo) || (ref !== null && !REF.test(ref))) return null;
  return { owner, repo, ref };
}

/** The status in a fetcher's "fetch: 404" error, or null. */
const statusOf = (e) => Number(/\bfetch: (\d{3})\b/.exec(String(e?.message ?? e))?.[1]) || null;

function refusedOrMissing(e, what, slug) {
  const s = statusOf(e);
  if (s === 404) return new Error(`github: ${slug} was not found, or is private (404) — ${what}`);
  if (s === 403 || s === 429) return new Error(`github: refused (${s}, GitHub's limit for unauthenticated reads) while reading ${what} of ${slug}. This is a refusal, not an absence: later, ${RERUN_HOW}`);
  return new Error(`github: could not read ${what} of ${slug}: ${e?.message ?? e}`);
}

/** A fetcher for repo links: { text, encodingFormat, synthetic } — the title line, then each page verbatim under its header. */
export function createGitHubFetcher({ fetchSource, api = 'https://api.github.com', raw = 'https://raw.githubusercontent.com', maxLessons = MAX_LESSONS, maxChars = MAX_CHARS } = {}) {
  if (typeof fetchSource !== 'function') throw new Error('createGitHubFetcher needs the page fetcher');
  return async function readRepo(url) {
    const r = gitHubRepo(url);
    if (!r) throw new Error(`github: not a repo link: ${url}`);
    const slug = `${r.owner}/${r.repo}`;
    const at = async (u, what) => { try { return (await fetchSource(u)).text; } catch (e) { throw refusedOrMissing(e, what, slug); } };
    const json = (t, what) => { try { return JSON.parse(t); } catch { throw new Error(`github: ${what} of ${slug} was not JSON`); } };

    const commit = json(await at(`${api}/repos/${slug}/commits/${encodeURIComponent(r.ref ?? 'HEAD')}`, 'the commit'), 'the commit');
    const sha = commit?.sha;
    if (!/^[0-9a-f]{40}$/.test(String(sha))) throw new Error(`github: no commit sha for ${slug}`);
    const listing = json(await at(`${api}/repos/${slug}/contents/?ref=${sha}`, 'the file list'), 'the file list');
    if (!Array.isArray(listing)) throw new Error(`github: the file list of ${slug} was not a list`);
    const readme = listing.find((x) => x?.type === 'file' && /^readme(\.(md|markdown|txt))?$/i.test(String(x.name)));
    const numbered = listing.filter((x) => x?.type === 'dir' && /^\d/.test(String(x.name)) && NAME.test(String(x.name)))
      .map((x) => x.name).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    const lessons = numbered.slice(0, maxLessons);
    const paths = [...(readme ? [readme.name] : []), ...lessons.map((d) => `${d}/README.md`)];
    if (!paths.length) throw new Error(`github: ${slug} has no README and no numbered lesson directories at ${sha.slice(0, 12)}, so there is nothing to read`);

    const pages = [];
    let size = 0; let stoppedAtCap = false;
    for (const p of paths) {
      const pageUrl = `${raw}/${slug}/${sha}/${p}`;
      let body;
      try { body = (await fetchSource(pageUrl)).text; } catch (e) {
        if (statusOf(e) === 404 && p !== readme?.name) continue;   // a lesson directory without a README.md: nothing of it to read
        throw refusedOrMissing(e, p, slug);
      }
      // a form feed of the page's own would shift every later page number: refuse rather than cite the wrong page
      if (String(body).includes('\f')) throw new Error(`github: ${p} of ${slug} contains a form feed, which would misnumber its pages; it was not read`);
      const header = `# ${p} (${pageUrl})`;
      const cost = header.length + 2 + String(body).length + 2;
      if (size + cost + 200 > maxChars) { stoppedAtCap = true; break; }   // 200: room for the title line
      pages.push({ p, header, body: String(body) }); size += cost;
    }
    if (!pages.length) throw new Error(`github: no page of ${slug} fits the ${maxChars}-character cap`);
    const nLessons = pages.filter((x) => x.p !== readme?.name).length;
    const what = [readme && pages[0]?.p === readme.name ? 'README' : null, nLessons ? `${nLessons} lesson${nLessons === 1 ? '' : 's'}` : null].filter(Boolean).join(' + ');
    const notes = [];
    if (stoppedAtCap) notes.push(`stopped at ${pages.length} of ${paths.length} pages: character cap ${maxChars}`);
    else if (numbered.length > lessons.length) notes.push(`stopped at ${lessons.length} of ${numbered.length} numbered directories`);
    const title = `${slug}: ${what}${notes.length ? ` (${notes.join('; ')})` : ''}`;
    // lines, so the added ones can be named by block index (blocksOf splits on \n; a page's own \r stays inside its lines)
    const lines = [title]; const synthetic = [0];
    // every page after the first starts with a form feed, so a claim's page is a PAGE NUMBER (pageOfBlock, as for a PDF): page k is
    // the k-th header, and the citation survives a README's own top-level heading, which would reset a heading path
    pages.forEach((x, k) => { lines.push(''); synthetic.push(lines.length); lines.push(`${k ? '\f' : ''}${x.header}`, ''); lines.push(...x.body.split('\n')); });
    return { text: lines.join('\n'), encodingFormat: 'text/markdown', synthetic };
  };
}

/** Route a link: a repo root goes to `github`, everything else to `page`, unchanged. */
export function withGitHub(page, github) {
  return async (url) => (gitHubRepo(url) ? github(url) : page(url));
}
