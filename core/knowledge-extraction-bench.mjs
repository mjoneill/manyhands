/**
 * #2256 — the bench: re-measure the extractor's headline number H on links already shared, through the production fetch
 * chain and a real extractor, without re-posting anything and without the live graph, the board or the commons.
 *
 * Why it exists: the service extracts a link once. A completed link is never re-run, and a re-run needs its sharer to post
 * it again, so a deploy cannot re-score what was shared before it. The bench reads each link again and scores it the way
 * tools/extract_scorer.py scores the service's own runs.
 *
 * The score is the scorer's formula, unchanged (see scoreText). The one difference is where pages_read comes from: what the
 * reader returned this time (pagesRead), not the benchmark file, which only gives the total.
 *
 * The caller hands in the graph client. The script gives it a THROWAWAY executor on a temporary store; the extractor's
 * checkpoints and publishes land there and are deleted with it. Runs are recorded in memory only.
 */
import crypto from 'node:crypto';
import { createExtractor, ingestSource, MAX_CALLS, checkReasoning } from './knowledge-extraction.mjs';
import { hollowReason } from './knowledge-blocks.mjs';
import { spawnSync } from 'node:child_process';
import { convertFile } from './knowledge-extraction-file.mjs';
import { withheldReason } from './knowledge-extraction-withheld.mjs';

export { withheldReason };

/**
 * #2292 — the bench's one-line verdict. `out` is createBench().run's result. A withheld link is named in the count and
 * left out of every denominator; the clause is absent when nothing was withheld.
 */
export function benchSummary(out, { suffix = '' } = {}) {
  const w = Array.isArray(out?.withheld) ? out.withheld.length : 0;
  const wh = w ? ` (${w} withheld, honestly reported)` : '';
  return out?.complete
    ? `H = ${out.H.toFixed(3)} over ${out.ran} links${wh}, ${out.calls} model calls${suffix}`
    : `INCOMPLETE: ${out.ran} of ${out.n - w} links ran before the ${out.limit}-call limit${wh}; their mean is ${out.Hpartial?.toFixed(3)} (Hpartial, not H)${suffix}`;
}

/** #2292 — H and its bookkeeping over rows: withheld rows (score null, `withheld` set) and not-run rows are left out. */
function tally(sources, complete) {
  const ran = sources.filter((s) => s.score !== null && s.score !== undefined);
  const mean = ran.length ? round3(ran.reduce((a, s) => a + s.score, 0) / ran.length) : null;
  return { H: complete ? mean : null, Hpartial: complete ? null : mean, n: ran.length };
}

/**
 * #2292 — rescore a STORED bench result under the withheld rule, with no model calls: each failed row's recorded `why`
 * is classified again. `pages` may mark a url `readable: true`, which keeps its withheld failure a miss.
 * Returns { old: {H, Hpartial, n}, new: {H, Hpartial, n, withheld: [{url, reason}], wronglyWithheld: [url]} }.
 */
export function rescore(result, pages = {}) {
  const complete = result?.complete !== false;
  const rows = Array.isArray(result?.sources) ? result.sources : [];
  const withheld = []; const wrongly = [];
  const now = rows.map((s) => {
    if (s.score !== 0) return s;
    const w = withheldReason(s.why);
    if (!w) return s;
    if (pages[s.url]?.readable === true) { wrongly.push(s.url); return s; }
    withheld.push({ url: s.url, reason: w });
    return { ...s, score: null };
  });
  return { old: tally(rows, complete), new: { ...tally(now, complete), withheld, wronglyWithheld: wrongly } };
}

/**
 * #2293 — which code a bench result measured: the HEAD of the checkout at `dir`, and whether it differs: any TRACKED
 * file changed (staged or not), or any UNTRACKED CODE file (.mjs .js .cjs .py) present, since a new module the code
 * imports changes what runs (review: the night's own workaround was two untracked modules). Other untracked files
 * (bench output, logs) do not count. Ignored files are never listed. Not a checkout, or git missing:
 * { sha: null, dirty: null, why }, never a guess.
 */
const CODE_FILE = /\.(mjs|js|cjs|py)$/;
export function codeVersion(dir, { env = process.env } = {}) {
  const git = (...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env, timeout: 15_000 });
  const head = git('rev-parse', '--verify', 'HEAD');
  if (head.status !== 0) return { sha: null, dirty: null, why: `git rev-parse failed: ${(head.stderr || head.error?.message || '').trim().split('\n')[0]}` };
  // -z: one NUL-terminated record per path, never quoted; -uall lists an untracked file inside an untracked directory
  const st = git('status', '--porcelain', '-z', '--untracked-files=all');
  if (st.status !== 0) return { sha: head.stdout.trim(), dirty: null, why: `git status failed: ${(st.stderr || '').trim().split('\n')[0]}` };
  const rows = st.stdout.split('\0').filter(Boolean);
  const dirty = rows.some((r) => !r.startsWith('?? ') || CODE_FILE.test(r.slice(3)));
  return { sha: head.stdout.trim(), dirty };
}

export const WINDOW = 3000;
export const MIN_CHARS = 700;
const ENTITY = 'https://scrumboard.local/';

/**
 * The links the service ACCEPTED, from its log (one JSON summary per tick): url → { kind, runId, info }. The scorer's rule:
 * a started or resumed run replaces anything; a failure is kept only where there was nothing, or only a failure.
 */
export function acceptedJobs(logText) {
  const jobs = new Map();
  for (const raw of String(logText).split('\n')) {
    if (!raw.startsWith('{')) continue;
    let j; try { j = JSON.parse(raw); } catch { continue; }
    for (const e of [...(j.started ?? []), ...(j.resumed ?? [])]) jobs.set(e.url, { kind: 'run', runId: e.runId ?? null, info: e.outcome ?? null });
    for (const e of j.failed ?? []) if (!jobs.has(e.url) || jobs.get(e.url).kind === 'failed') jobs.set(e.url, { kind: 'failed', runId: null, info: e.reason ?? null });
  }
  return jobs;
}

/** The scorer's normalization: NFKC, curly quotes and long dashes made plain, whitespace collapsed, lowercase. */
export function norm(s) {
  let t = String(s).normalize('NFKC');
  for (const [a, b] of [['’', "'"], ['‘', "'"], ['“', '"'], ['”', '"'], ['—', '-'], ['–', '-']]) t = t.split(a).join(b);
  return t.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** How many pages the reader returned: a joined source puts one form feed before each page after the first. */
export const pagesRead = (text) => String(text).split('\f').length;

const round3 = (x) => Math.round(x * 1000) / 1000;

/**
 * One source's score, as tools/extract_scorer.py computes it. Lengths and positions are in CODE POINTS, as Python counts
 * them, so a window boundary falls where the scorer's does even in text with characters outside the BMP.
 * `pages` is {read, total, note} for a multi-page source; read is capped at total.
 */
export function scoreText({ text, spans = [], pages = null }) {
  const txt = norm(text);
  const cps = Array.from(txt);
  if (cps.length < MIN_CHARS) return { score: 0, why: `hollow (${cps.length} chars)`, hit: [] };
  const n = Math.max(1, Math.ceil(cps.length / WINDOW));
  const hit = new Set();
  for (const a of spans) {
    const i = txt.indexOf(norm(a));
    if (i >= 0) hit.add(Math.floor(Array.from(txt.slice(0, i)).length / WINDOW));
  }
  let cov = hit.size / n;
  let why = `${hit.size}/${n} windows`;
  if (pages) {
    const read = Math.min(pages.read, pages.total);
    cov *= read / pages.total;
    why += ` × ${read}/${pages.total} pages (${pages.note ?? ''})`;
  }
  return { score: round3(cov), why, hit: [...hit].sort((a, b) => a - b) };
}

/**
 * The bench. `model` is the real adapter (or a fake); every call through it is counted, and once `maxCallsTotal` are spent no
 * further link starts. A link that starts with fewer calls left than one run may make is given only what is left.
 * `pages` maps a url to {total, note} (the benchmark file; its `read` is ignored).
 */
export function createBench({ graphClient, model, registry, fetchSource, readFile = convertFile, modelKey, prompt, pages = {}, maxCallsTotal = 400, windowConcurrency = 1, reasoning = null, now = () => new Date().toISOString(), log = () => {} }) {
  // refused HERE, before any link is fetched or any call spent, exactly as the service's createExtractor refuses them
  if (!Number.isInteger(windowConcurrency) || windowConcurrency < 1) throw new Error(`createBench: windowConcurrency must be a positive integer, got ${JSON.stringify(windowConcurrency)}`);
  checkReasoning(reasoning);
  let calls = 0;
  const counted = { send: async (body) => { calls += 1; return model.send(body); } };
  const spansByRun = new Map();
  // the publish intention carries every span; keep them, and let the write go to the (throwaway) graph as usual
  const graph = new Proxy(graphClient, { get(target, key) {
    if (key === 'update') return async (intention) => {
      if (intention?.kind === 'extraction.publish') spansByRun.set(intention.run, intention.assertions.map((a) => a.span));
      return target.update(intention);
    };
    const v = target[key];
    return typeof v === 'function' ? v.bind(target) : v;
  } });
  const runs = {
    async ensureProcedureVersion() { return `${ENTITY}procedure-version/bench`; },
    async createRun() { return `${ENTITY}activity/bench-run-${crypto.randomUUID()}`; },
    async generated() {},
  };

  async function one(url) {
    // #2292: an entry may carry only `file` or `readable`; it is a multi-page source only when it states a total
    const multi = Number.isInteger(pages[url]?.total) ? { total: pages[url].total, note: pages[url].note } : null;
    // #2292 — a failure that is an honest "I can't get this" leaves H, unless the benchmark says the page IS readable
    const failed = (why, extra = {}) => {
      const w = withheldReason(why);
      if (!w) return { url, score: 0, why, outcome: 'failed', calls: 0, ...extra };
      if (pages[url]?.readable === true) return { url, score: 0, why: `failed: wrongly withheld (the benchmark marks this page readable): ${why.replace(/^failed: /, '')}`, outcome: 'failed', calls: 0, ...extra };
      return { url, score: null, why, withheld: w, outcome: 'withheld', calls: 0, ...extra };
    };
    // #2292 — a file the sharer supplied stands in for its link: it is read in place of the link, which is never fetched
    const file = typeof pages[url]?.file === 'string' ? pages[url].file : null;
    let got;
    if (file) {
      try { const c = readFile(file); got = { text: c.text, encodingFormat: c.from ?? 'text/plain' }; } catch (e) { return { url, score: 0, why: `failed: file ${file}: ${e?.message ?? e}`, outcome: 'failed', calls: 0, readFrom: file }; }
    } else {
      try { got = await fetchSource(url); } catch (e) { return failed(`failed: fetch: ${e?.message ?? e}`); }
    }
    const hollow = hollowReason(got.text);
    if (hollow) return failed(`failed: ${hollow}`, { chars: got.text.length, ...(file ? { readFrom: file } : {}) });
    const left = maxCallsTotal - calls;
    // #2256: the service's extractor settings (#2273 window concurrency, #2276 reasoning), so the bench measures what runs
    const extractor = createExtractor({ graphClient: graph, runs, model: counted, registry, actor: 'extractor', maxCalls: Math.min(MAX_CALLS, left), windowConcurrency, reasoning });
    const source = ingestSource({ text: got.text, url, encodingFormat: got.encodingFormat ?? 'text/plain', synthetic: got.synthetic ?? null, retrievedAt: now(), unreadImages: got.unreadImages ?? null });
    const before = calls;
    let r;
    try { r = await extractor.run({ source, modelKey, prompt }); } catch (e) { return { url, score: 0, why: `failed: run: ${e?.message ?? e}`, outcome: 'failed', calls: calls - before }; }
    const read = pagesRead(got.text);
    const s = scoreText({ text: got.text, spans: spansByRun.get(r.runId) ?? [], pages: multi ? { read, total: multi.total, note: multi.note } : null });
    const cut = r.calls?.stopped && left < MAX_CALLS;
    return { url, score: s.score, why: s.why + (cut ? ' (cut short: the whole-run limit)' : ''), outcome: r.outcome, calls: calls - before, ...(file ? { readFrom: file } : {}),
      windows: r.windows ?? null, published: r.published?.length ?? 0,
      // #2297: the run's own counters, so a re-bench reads repairs and the second look exactly, not from token sizes
      repairs: r.repairs ?? null, gaps: r.gaps ? { found: r.gaps.found, asked: r.gaps.asked, filled: r.gaps.filled, failed: r.gaps.failed, empty: r.gaps.emptyByJudgment?.length ?? 0, ...(r.gaps.skipped ? { skipped: r.gaps.skipped } : {}), ...(r.gaps.capped ? { capped: r.gaps.capped } : {}) } : null, pagesRead: read, chars: got.text.length, cutByRunLimit: Boolean(cut) };
  }

  async function run(urls) {
    const sources = [];
    let complete = true;
    for (const url of urls) {
      if (calls >= maxCallsTotal) {
        complete = false;
        sources.push({ url, score: null, why: `not run: the whole-run limit of ${maxCallsTotal} calls was spent`, outcome: null, calls: 0 });
        continue;
      }
      const row = await one(url);
      if (row.cutByRunLimit) complete = false;
      sources.push(row);
      log(row);
    }
    const t = tally(sources, complete);
    // #2292 — withheld rows are listed, not averaged: `ran` counts the rows H is over
    const withheld = sources.filter((s) => s.outcome === 'withheld').map((s) => ({ url: s.url, reason: s.withheld }));
    return { H: t.H, Hpartial: t.Hpartial, complete, n: sources.length, ran: t.n, withheld, calls, limit: maxCallsTotal, sources };
  }

  return { run, get calls() { return calls; } };
}
