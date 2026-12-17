#!/usr/bin/env node
/**
 * #2256 — re-measure the extractor's headline number H on the links already shared, without re-posting them.
 *
 * Reads the accepted links from the service's log (the scorer's rule: the last outcome wins), reads each one again through
 * the production fetch chain (core/knowledge-extraction-sources.mjs), extracts it with a real extractor and the registered
 * model, and scores it with tools/extract_scorer.py's formula (core/knowledge-extraction-bench.mjs). Prints one line per
 * link and H, and writes the whole result as JSON with --out.
 *
 * What it touches: the sources (each link is fetched again), the model provider (unless --dry-run), and a THROWAWAY graph
 * executor on a temporary store that is deleted when the bench ends. It never writes to the live graph, and never posts to
 * the commons. It reads the board's model and predicate registries (GET). With SCRUM_SEAT_TOKEN_FILE set, every model call
 * is also recorded in the board's model-call ledger, as the service records its own; without it, only in --out's ledger file.
 *
 * Bounds: one run makes at most 100 model calls (the extractor's own limit), and the whole bench stops starting links once
 * --max-calls are spent (default 400). A bench stopped that way gives no H: it says it is incomplete and gives the mean of
 * the links that ran as Hpartial.
 *
 * Usage:
 *   GRAPH_EXECUTOR_PYTHON=… [OPENROUTER_API_KEY=…] node scripts/extract-bench.mjs [--dry-run] [--log FILE] [--pages FILE]
 *        [--only URL …] [--max-calls N] [--out FILE]
 *   --dry-run   no key, no paid call: a stand-in model anchors one claim per window. For checking the plumbing, not a score.
 *   --log       the service's stdout log (default ~/.claude/extractor.out.log)
 *   --pages     the benchmark file: {url: {total, note}} for multi-page sources (its "read" is ignored: read is measured)
 *   --only      bench just these links (repeatable); they need not be in the log
 *   --rescore   #2292: rescore a STORED --out file under the withheld rule and print old rule vs new. No model call, no
 *               executor, no board, no key. --pages may mark a url {readable: true} (a withheld result there stays a miss).
 *   --pages     entries may also carry {file: PATH}: the file is read in place of the link (a withheld link's supplied file),
 *               and {readable: true}: withholding that link is wrong, so it scores 0 (#2292)
 * Environment (names, never values): OPENROUTER_API_KEY, SCRUM_BOARD_URL, SCRUM_EXTRACT_MODEL_KEY, SCRUM_EXTRACT_PROMPT,
 * SCRUM_EXTRACT_YTDLP, SCRUM_SEAT_TOKEN_FILE, GRAPH_EXECUTOR_PYTHON. Exits 2 naming what is missing, before any network call.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGraphClient } from '../core/graph-client.mjs';
import { DEFAULT_PROMPT, extractorRegistry } from '../core/knowledge-extraction.mjs';
import { createOpenRouterModel, createRestBoard, extractTimeoutMs, extractWindowConcurrency, extractReasoning, extractApiKeyEnv, checkKeyForRecord } from '../core/knowledge-extraction-adapters.mjs';
import { createSourceFetcher } from '../core/knowledge-extraction-sources.mjs';
import { acceptedJobs, createBench, codeVersion, rescore, benchSummary } from '../core/knowledge-extraction-bench.mjs';
// the executor's startup contract (ready line, kill on a failed start, lock released on exit) lives with the tests that pin it
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from '../tests/helpers/graph-executor-proc.mjs';

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, dflt = null) => { const i = argv.indexOf(name); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt; };
const many = (name) => argv.flatMap((a, i) => (a === name && i + 1 < argv.length ? [argv[i + 1]] : []));
const die = (msg) => { console.error(`extract-bench: ${msg}`); process.exit(2); };

const DRY = flag('--dry-run');
const LOG = opt('--log', path.join(os.homedir(), '.claude', 'extractor.out.log'));
const PAGES = opt('--pages');
const OUT = opt('--out');
const ONLY = many('--only');
const MAX = Number(opt('--max-calls', '400'));
if (!Number.isInteger(MAX) || MAX < 1) die(`--max-calls must be a positive integer, got ${opt('--max-calls')}`);
// #2292 — rescore a stored result and stop: nothing below this (key, python, board, model) is needed or touched
const RESCORE = opt('--rescore');
if (RESCORE) {
  let stored, pg = {};
  try { stored = JSON.parse(fs.readFileSync(RESCORE, 'utf8')); } catch (e) { die(`--rescore ${RESCORE} unreadable or not JSON (${e.code || e.message})`); }
  if (PAGES) { try { pg = JSON.parse(fs.readFileSync(PAGES, 'utf8')); } catch (e) { die(`--pages ${PAGES} unreadable or not JSON (${e.code || e.message})`); } }
  const r = rescore(stored, pg);
  const h = (t) => (t.H !== null ? `H = ${t.H.toFixed(3)}` : `Hpartial = ${t.Hpartial?.toFixed(3)} (incomplete)`);
  console.log(`${RESCORE}${stored.sha ? ` (code ${String(stored.sha).slice(0, 8)}${stored.dirty ? ' dirty' : ''})` : ' (code not recorded)'}`);
  console.log(`old rule: ${h(r.old)} over ${r.old.n}`);
  console.log(`new rule: ${h(r.new)} over ${r.new.n}; ${r.new.withheld.length} withheld, honestly reported`);
  for (const w of r.new.withheld) console.log(`  ${w.url}  ${w.reason}`);
  if (r.new.wronglyWithheld.length) console.log(`wrongly withheld (marked readable, still a miss): ${r.new.wronglyWithheld.join(' ')}`);
  process.exit(0);
}
let KEY_ENV; try { KEY_ENV = extractApiKeyEnv(); } catch (e) { die(e.message); }   // #2395
const apiKey = DRY ? null : (process.env[KEY_ENV] ?? '').trim();
if (!DRY && !apiKey) die(`${KEY_ENV} is not set (or pass --dry-run to check the plumbing without a model)`);
if (!HAVE_PY) die(`no python with pyoxigraph at ${PY}: set GRAPH_EXECUTOR_PYTHON`);
const BOARD = (process.env.SCRUM_BOARD_URL || 'http://127.0.0.1:3141').replace(/\/$/, '');
const MODEL_KEY = (process.env.SCRUM_EXTRACT_MODEL_KEY || 'deepseek-v4-flash').trim();
const PROMPT = process.env.SCRUM_EXTRACT_PROMPT || DEFAULT_PROMPT;
let token = null;
if (process.env.SCRUM_SEAT_TOKEN_FILE) {
  try { token = fs.readFileSync(process.env.SCRUM_SEAT_TOKEN_FILE, 'utf8').trim() || null; } catch (e) { die(`SCRUM_SEAT_TOKEN_FILE unreadable (${e.code || 'error'})`); }
  if (!token) die('SCRUM_SEAT_TOKEN_FILE is empty');
}

let urls;
if (ONLY.length) urls = ONLY;
else {
  let text; try { text = fs.readFileSync(LOG, 'utf8'); } catch (e) { die(`--log ${LOG} unreadable (${e.code || 'error'})`); }
  urls = [...acceptedJobs(text).keys()].sort();
}
let pages = {};
if (PAGES) { try { pages = JSON.parse(fs.readFileSync(PAGES, 'utf8')); } catch (e) { die(`--pages ${PAGES} unreadable or not JSON (${e.code || e.message})`); } }
for (const u of Object.keys(pages)) if (!urls.includes(u)) console.error(`extract-bench: note: ${u} is in --pages but not among the links benched`);

const getJson = async (p) => {
  const r = await fetch(`${BOARD}${p}`, { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`GET ${p} → ${r.status}`);
  return r.json();
};

/** --dry-run's stand-in: one claim per window, anchored on the first block of three or more words. */
const standIn = { async send(body) {
  const lines = body.messages[1].content.split('\n').map((l) => l.match(/^\[(\d+)\] (.*)$/)).filter(Boolean);
  const m = lines.find(([, , t]) => t.trim().split(/\s+/).length >= 3);
  const items = m ? [{ block: Number(m[1]), type: 'definition', span: m[2].trim().split(/\s+/).slice(0, 5).join(' '), subject: 'dry run', predicate: 'scrum:relatedTo', object: 'dry run' }] : [];
  return { status: 200, json: { title: 'dry run', synopsis: 'dry run', items }, stopReason: 'stop', finished: true };
} };

async function main() {
  // #2293 — read BEFORE the run: the result names the code that was loaded, not whatever the tree holds when it ends
  const CODE = codeVersion(path.join(path.dirname(new URL(import.meta.url).pathname), '..'));
  const codeTag = CODE.sha ? `code ${CODE.sha.slice(0, 8)} ${CODE.dirty === null ? 'dirty?' : CODE.dirty ? 'dirty' : 'clean'}` : `code unknown (${CODE.why})`;
  const predicates = await getJson('/api/predicates');
  const registry = extractorRegistry(predicates);   // the service's registry: unscoped predicates only (#2278), so the bench's prompt is the service's
  if (!registry.has('scrum:relatedTo')) die('the registry does not hold scrum:relatedTo');
  let model = standIn, modelId = 'dry-run';
  const ledgerRows = [];
  if (!DRY) {
    const models = await getJson('/api/models');
    const entry = (Array.isArray(models) ? models : []).find((m) => m.key === MODEL_KEY);
    if (!entry?.model || !entry?.baseUrl) die(`no usable registered model with key ${JSON.stringify(MODEL_KEY)}`);
    try { checkKeyForRecord(KEY_ENV, entry); } catch (e) { die(e.message); }   // #2395
    const board = token ? createRestBoard({ baseUrl: BOARD, token, by: 'extractor' }) : null;
    const ledger = { async recordModelCall(row) { ledgerRows.push(row); if (board) await board.recordModelCall(row); } };
    model = createOpenRouterModel({ apiKey, baseUrl: entry.baseUrl, modelId: entry.model, record: entry, ledger, by: 'extractor', timeoutMs: extractTimeoutMs() });   // as the service (#2259)
    modelId = entry.model;
  }

  const store = tmpStore('kx-bench-');
  const exec = await startExecutor({ store, datasetId: 'kx-bench', create: true });
  const stop = async () => { await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); };
  process.on('SIGINT', () => { stop().finally(() => process.exit(130)); });
  try {
    const graphClient = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-bench', timeoutMs: 60_000, label: 'extract-bench' });
    const fetchSource = createSourceFetcher({ ytdlp: process.env.SCRUM_EXTRACT_YTDLP || 'yt-dlp' });
    const bench = createBench({ graphClient, model, registry, fetchSource, modelKey: MODEL_KEY, prompt: PROMPT, pages, maxCallsTotal: MAX,
      windowConcurrency: extractWindowConcurrency(), reasoning: extractReasoning(),   // the service's settings, from the same env (#2273, #2276)
      log: (r) => console.error(`  ${r.score === null ? ' -  ' : r.score.toFixed(2)}  ${String(r.calls).padStart(3)} calls  ${r.url.slice(0, 70)}  ${r.why.slice(0, 90)}`) });
    console.error(`extract-bench: ${urls.length} links, model ${DRY ? 'DRY RUN (stand-in)' : modelId}, at most ${MAX} calls`);
    const out = await bench.run(urls);
    const result = { at: new Date().toISOString(), sha: CODE.sha, dirty: CODE.dirty, ...(CODE.why ? { codeWhy: CODE.why } : {}), dryRun: DRY, modelKey: MODEL_KEY, model: modelId, ...out,
      tokens: { in: ledgerRows.reduce((a, r) => a + (r.tokensIn ?? 0), 0), out: ledgerRows.reduce((a, r) => a + (r.tokensOut ?? 0), 0) }, ledger: ledgerRows };
    if (OUT) fs.writeFileSync(OUT, `${JSON.stringify(result, null, 1)}\n`);
    for (const s of [...out.sources].sort((a, b) => (a.score ?? -1) - (b.score ?? -1))) console.log(`${s.score === null ? ' -  ' : s.score.toFixed(2)}  ${s.url.slice(0, 80).padEnd(80)}  ${s.why}`);
    console.log(`\n${benchSummary(out, { suffix: `, ${codeTag}${DRY ? '   (DRY RUN: a stand-in model, not a score)' : ''}` })}`);
    for (const w of out.withheld ?? []) console.log(`withheld: ${w.url.slice(0, 80)}  ${w.reason}`);
  } finally { await stop(); }
}

main().catch((e) => {
  console.error(`extract-bench: ${String(e?.message ?? e).replace(/Bearer \S+/g, 'Bearer [redacted]')}`);
  process.exit(1);
});
