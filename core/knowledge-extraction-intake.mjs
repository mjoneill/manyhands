/**
 * #1810 PR B — the intake (R9): a share in the commons queues ONE job, and no seat touches it.
 *
 * Production creates posts through the graph unit, so REST's post handler is the wrong seam. The service POLLS: one
 * tick reads the posts since its cursor — on a graph-served board the commit cursor (#1574: `GET
 * /api/conversations?afterCommit=<token>&limit=N` → `{conversations, nextAfterCommit}`, fenced by the executor's
 * incarnation), on a document-served board the post-sequence cursor (#1592: `afterSeq=<token>` → `{conversations,
 * nextAfterSeq}`); the family is chosen once, by asking the board (`afterCommit=tip`; 400 GRAPH_DISCOVERY_OFF means
 * document-served), and recorded in the state file as `mode`. A fresh install begins at the HEAD (tip / tail=1), never
 * at `start`: the first live tick (2026-11-08, #1837) showed that a graph-served board mints a new afterSeq epoch on
 * every read, so a saved `ps1.` token is always refused and the board's own advice, "resync from afterSeq=start", would
 * page the whole commons and pay for every link ever shared. A refused cursor re-seeds at the head and ANNOUNCES the
 * skipped window (state file, stderr, one commons post by this seat) so a share made in it can be asked for again.
 * It finds `https://` links in posts that ASK for a read (#2374: a post starting `/extract`, see askedToExtract) by a
 * CONFIGURED SHARER (the PO's ruling, 51192:
 * what the owner shares, not what seats post all night; the roster cannot tell a person from a seat, so the list is
 * configuration the owner sets), and for each URL it has not seen starts a LangGraph job whose thread id is derived
 * from the URL. The saver's state IS the queue and the dedupe: a finished job reads back with its outcome and is
 * skipped. The cursor persists in a state file, so a post is read once.
 *
 * A job that DIES mid-run is not forgotten (51192 finding 1): it goes on the state file's PENDING list before it runs,
 * and every tick first RESUMES what is pending (from the saver's checkpoint, so the model is not asked again) before
 * reading new posts. A pending job that fails to resume three ticks running is dropped as failed, with its reason, and
 * kept in the state file under `dropped` (#2396). That log holds the newest MAX_DROPPED; an older drop is evicted.
 *
 * The bytes a source fetched are kept on disk under `sourcesDir` (pointer + hash: the graph never holds them), and
 * the Source carries `prov:wasDerivedFrom` the FIRST post that shared it. A URL whose fetch fails is a failed job for
 * this tick, recorded with its reason and not retried until someone shares it again.
 *
 * #2374 slice 2: `/extract` and 📚 default to teach, `--visual` adds the configured visuals, `--graph` extracts
 * without a card, and unknown/conflicting flags or `--open` get one valid-forms reply with no fetch/run. A successful
 * teach/visual run creates one Planned research card for the configured teaching audience (default "the board's owner")
 * via POST /api/cards with a requestId derived from the original source jobIdFor(url); pending card work (a failed/lost
 * create reply) is persisted and retried a bounded number of times without re-extraction, while a permanent 4xx drops
 * it and still posts the one result naming why; the card receipt is part of the one result post.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractFile } from './knowledge-extraction-file.mjs';
import { DEFAULT_MAX_BYTES } from './knowledge-extraction-fetch.mjs';
import { ingestSource } from './knowledge-extraction.mjs';
import { hollowReason, HOLLOW_MIN_CHARS } from './knowledge-blocks.mjs';
import { linkPublished, linkAgain, linkSummary } from './knowledge-linking-supply.mjs';
import { DEFAULT_TEACHING_AUDIENCE, EXTRACT_COMMAND, EXTRACT_HOW, parseExtractCommand, teachingAudienceText, validForms, VALID_FORMS, VISUAL_ITEMS } from './extract-command.mjs';
import { cardRequestIdFor, researchCardPayload } from './extraction-card.mjs';

export { parseExtractCommand, VALID_FORMS, cardRequestIdFor };

export const NON_SOURCE_AUTHORS = Object.freeze(['board', 'system']);
/** #2296 slice 2 — the attached files a sharer's /extract reads, by the attachment id's extension, and the most it downloads. */
export const FILE_KINDS = Object.freeze(['.md', '.txt', '.pdf', '.docx']);
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** A text file, and any file's converted text, is held to the limit a fetched page has (review: 20 MB of text is ~1,700 paid calls). */
export const MAX_TEXT_BYTES = DEFAULT_MAX_BYTES;
const TEXT_KINDS = new Set(['.md', '.txt']);
/** #2296 slice 3 — how a reply and a card name an attached file: its kind and its cleaned name (safeFileName), never the raw poster text. */
const KIND_NAMES = { '.md': 'Markdown file', '.txt': 'text file', '.pdf': 'PDF', '.docx': 'Word file' };
const FILE_RETRY_HOW = 'put a 📚 on the post to try again: it resumes from the checkpoint';
const ATTACHMENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;   // a plain file name, as the board issues them: never a path
/** The attachments a file job can read: a plain id whose extension is one of FILE_KINDS. */
const readableOf = (atts) => (Array.isArray(atts) ? atts : []).filter((a) => ATTACHMENT_ID_RE.test(String(a?.id ?? '')) && FILE_KINDS.includes(path.extname(String(a.id)).toLowerCase()));
/** #2296 slice 3 — the most characters of an attached file's name that are ever shown. */
export const MAX_FILE_NAME_CHARS = 100;
/** Keep letters, digits and combining marks of any language, spaces, and . _ - ( ) ; every other character becomes _ (#2296 slice 3). */
const NAME_KEEP_RE = /[^\p{L}\p{M}\p{N} ._()\-]/gu;
/**
 * #2296 slice 3 — a display name for an attached file, made safe to repeat in the room and on a card. The attachment's
 * own `name` (what the poster called it) is first normalized to NFC, then kept only from after the last / or \, every
 * character that is not a letter, digit or combining mark (any language), a space, or . _ - ( ) becomes _, runs of spaces
 * become one, and the ends are trimmed; at most MAX_FILE_NAME_CHARS characters are kept, with the file extension
 * preserved. Normalizing first means a decomposed letter (a plain letter plus its combining mark) comes out composed
 * instead of with the mark replaced by _; keeping combining marks (\\p{M}) means a script that writes its vowels as
 * marks is not damaged. A missing or non-string name, or one left with no letter or digit, falls back to the attachment
 * id. This is DISPLAY text only: fetching, the temp file's path, the job id, the card's key and what is sent to the
 * model still use the id, never this (#2296 slice 3, item 3).
 */
export function safeFileName(attachment) {
  const id = attachment?.id == null ? '' : String(attachment.id);
  const raw = attachment?.name;
  if (typeof raw !== 'string') return id;
  const tail = String(raw).normalize('NFC').split(/[/\\]/).pop() ?? '';
  let name = tail.replace(NAME_KEEP_RE, '_').replace(/ +/g, ' ').trim();
  if (name.length > MAX_FILE_NAME_CHARS) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot) : '';   // keep the extension: everything from the last dot that is not the first character
    name = ext.length >= MAX_FILE_NAME_CHARS ? cutAt(name, MAX_FILE_NAME_CHARS)
      : cutAt(name.slice(0, name.length - ext.length), MAX_FILE_NAME_CHARS - ext.length).replace(/ +$/, '') + ext;
  }
  return /[\p{L}\p{N}]/u.test(name) ? name : id;
}
/** The first `max` UTF-16 units of `s`, never ending in a lone high surrogate (a split astral character). */
function cutAt(s, max) {
  let out = s.slice(0, max);
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xD800 && last <= 0xDBFF) out = out.slice(0, -1);
  return out;
}
export const MAX_RESUME_ATTEMPTS = 3;
/** #2396 — how many given-up jobs the state file remembers under `dropped`, newest last. */
export const MAX_DROPPED = 50;
const ENTITY = 'https://scrumboard.local/entity/';
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** The https links in a text, in order, deduplicated, trailing punctuation stripped. http:// only when a caller says so. */
export function linksOf(text, { allowHttp = false } = {}) {
  const out = [];
  const re = allowHttp ? /https?:\/\/[^\s<>()[\]"']+/g : /https:\/\/[^\s<>()[\]"']+/g;   // a loopback test site; production never sets it
  for (const m of String(text ?? '').matchAll(re)) {
    const url = m[0].replace(/[.,;:!?]+$/, '');
    if (url.length > 'https://'.length && !out.includes(url)) out.push(url);
  }
  return out;
}
export const jobIdFor = (url) => `job-${sha256(url)}`;

/**
 * #2374 — the extractor reads a link only when someone ASKS it to. Until this, every https link a configured sharer posted
 * became a paid extraction; on 2026-12-22 the owner wrote "not for extraction" beside a link and it was extracted anyway.
 * A post asks ONLY when it STARTS with the command (a leading word, so it works from every client with no client change;
 * one constant, so a real client slash command can replace it later), or when a sharer reacts 📚 to it (readBooks, in
 * the tick). Nothing in the prose asks: the old phrases fired by accident on the very sentences that dread them ("can
 * you check if we've run this through the process? … for fear of starting the process", 12-20; "no need to re-run
 * this one"), and the owner asked for a command so nothing runs unintentionally (12-22). A re-run is a command too:
 * `/extract re-run <url>`; the word alone does nothing.
 */
export { EXTRACT_COMMAND };
/** #2374 — the one-tap ask: a 📚 reaction by a configured sharer on a post with a link. */
export const BOOKS = '📚';
const COMMAND_RE = new RegExp(`^\\s*${EXTRACT_COMMAND.replace('/', '\\/')}(?=\\s|$)`, 'i');
export function askedToExtract(body) {
  return COMMAND_RE.test(String(body ?? ''));
}
/**
 * #2374 — our OWN pages are never sources, even when asked: a claude.ai artifact is a page we derived from sources the graph
 * already holds (extracting it files our synthesis as outside material: the two 12-15 misfires), and the board, localhost
 * and loopback are us. An unparseable link is not this rule's: the fetcher refuses it with its own reason.
 * `allowLoopback` is the intake's `allowHttp`: the one flag that already says "a test site on loopback is a source"
 * (production never sets it), so loopback and the board's host are left to it then. A claude.ai artifact is refused always.
 */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
export function ownPage(url, { boardUrl = null, allowLoopback = false } = {}) {
  let u; try { u = new URL(url); } catch { return false; }
  const host = u.hostname.toLowerCase();
  if (host === 'claude.ai' && u.pathname.startsWith('/artifact/')) return true;
  if (allowLoopback) return false;
  if (LOOPBACK.has(host)) return true;
  if (boardUrl) { try { if (new URL(boardUrl).hostname.toLowerCase() === host) return true; } catch { /* no board host to compare */ } }
  return false;
}
/**
 * #1841: a sharer's post saying "re-run" (since #2374, `/extract re-run <url>`: the command is what asks) asks for ONE fresh attempt at a link whose job FAILED. Attempts are `.r1`, `.r2`, …
 * up to MAX_RERUNS. #1900: the same post also covers a PARTIAL job (some items rejected), ONCE: that re-run closes the
 * chain whatever it ends, so a partial job's re-run that fails does NOT open the failed budget (the conservative reading:
 * one paid call, not up to MAX_RERUNS). It takes one of the MAX_RERUNS slots like any re-run. A COMPLETE job is never re-run.
 */
export const RERUN_RE = /\bre-?run\b/i;
export const MAX_RERUNS = 3;
/**
 * #1852 — a published run whose linking was REFUSED (the search or the graph did not answer) is tried again by later ticks.
 * The embedding model is evicted whenever another local model loads (#1530), so that refusal recurs, and it recurs when the
 * room is busy. Three tries in all, the first attempt included; at most two retries per tick, so a backlog of refused runs
 * cannot hold up the links shared in the room.
 */
export const MAX_LINK_TRIES = 3;
export const MAX_LINK_RETRIES_PER_TICK = 2;
/** #2374 slice 2 — a research-card create is tried at most this many times, first try included, across restarts. */
export const MAX_CARD_TRIES = 3;

/**
 * Keep a fetched source on disk: its text as <hash>.txt (what the Source points at) and, for an HTML page, the raw page
 * as <hash>.html under the SAME hash (#2290), so a later change to how a page becomes text can be measured on exactly
 * what was fetched. The first fetch is the record: neither file is ever rewritten, but a missing .html is added.
 */
export function keepSource({ sourcesDir, text, raw = null }) {
  fs.mkdirSync(sourcesDir, { recursive: true });
  const h = sha256(text);
  const file = path.join(sourcesDir, `${h}.txt`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, text);
  if (typeof raw === 'string') {
    const page = path.join(sourcesDir, `${h}.html`);
    if (!fs.existsSync(page)) fs.writeFileSync(page, raw);
  }
  return `file://${path.resolve(file)}`;
}

export function createIntake({ boardUrl, token = null, stateFile, sourcesDir, fetchSource, extractor, modelKey, prompt, sharers, limit = 200, allowHttp = false, fetchImpl = fetch, now = () => new Date().toISOString(), actor = 'extractor', log = (line) => process.stderr.write(`${line}\n`), report = null, link = null, minTextChars = HOLLOW_MIN_CHARS, teachingAudience = DEFAULT_TEACHING_AUDIENCE } = {}) {
  for (const [k, v] of Object.entries({ boardUrl, stateFile, sourcesDir, fetchSource, extractor, modelKey })) if (!v) throw new Error(`createIntake needs ${k}`);
  if (typeof prompt !== 'string') throw new Error('createIntake needs the prompt text');
  if (!(sharers instanceof Set) || sharers.size === 0) throw new Error('createIntake needs sharers: the configured set of authors whose links become jobs (the PO\'s ruling, 51192). Empty means nobody, so nothing would ever run; refusing to construct.');
  // The configured teaching audience is user-facing card/report text. Refuse a non-string without echoing its value; blank falls back.
  if (typeof teachingAudience !== 'string') throw new Error('createIntake needs teachingAudience to be a string');
  const TEACHING_AUDIENCE = teachingAudienceText(teachingAudience);
  const FORMS = validForms(TEACHING_AUDIENCE);
  const base = String(boardUrl).replace(/\/$/, '');
  // #1862 — an optional run reporter (core/knowledge-extraction-report.mjs createAnnouncer). Absent: the tick posts no
  // run reports, as before. Present: one report when a job starts (or resumes), one when it ends or fails. A report can
  // NEVER fail a job: a throw or an { ok:false } is counted in the tick's reportErrors and the job carries on.
  let reportErrors = 0;
  async function tell(event) {
    if (typeof report !== 'function') return;
    try { const r = await report(event); if (r && r.ok === false) reportErrors += 1; } catch { reportErrors += 1; }
  }
  const withReports = (o) => (typeof report === 'function' ? { ...o, reportErrors } : o);
  // #1852 — an optional linker (core/knowledge-linking-supply.mjs createRunLinker). Absent: no run is linked, as before.
  // Present: a run that published is linked to our cards BEFORE its finish report, so the report can show the links. A run
  // is never failed by its linking: linkPublished returns the reason instead, and the job's entry in the summary carries it.
  async function finished(url, r, chars = null, ctx = {}) {
    let links = await linkPublished(link, r);
    if (links) {
      // #1852: a refusal that trying again could cure is OWED. It goes on the queue before the finish report, and the report
      // says "not made yet". A run already queued (its tick died after queuing it, and the job was resumed) is one more try
      // of the same entry, never a second entry. Anything else (made, or a refused config) owes nothing.
      const had = linkQueue.find((e) => e.runId === r.runId);
      const tries = (had?.tries ?? 0) + 1;
      // #2412: a PARTIAL run (made, but some claims unsearched) is owed too: what it found is written, the rest is retried
      const owed = (links.made !== true || links.partial === true) && links.retryable === true && tries < MAX_LINK_TRIES;
      const entry = owed ? { runId: r.runId, url, tries, lastReason: links.reason ?? links.unsearchedReason, firstRefusedAt: had?.firstRefusedAt ?? now() } : null;
      if (had || entry) saveLinkQueue(had ? linkQueue.flatMap((e) => (e.runId === r.runId ? (entry ? [entry] : []) : [e])) : [...linkQueue, entry]);
      if (entry) links = { ...links, retry: { max: MAX_LINK_TRIES } };
    }
    // #2374 slice 2 — a teach/visual success carries pending card work that was persisted before the link attempt; update
    // its links and try the card. A transient failure leaves the work pending (no result post until it settles), a
    // permanent refusal or exhausted retries drops it and posts the one result saying the card was not created and why;
    // a graph-only run never creates a card: its result says so plainly.
    const ask = ctx.ask ?? null;
    const cardWork = ctx.cardWork ?? null;
    let card = null;
    if (cardWork) {
      if (links) { cardWork.links = links; saveState(); }
      const res = await finishCardWork(cardWork);
      card = res.ok ? res.card : res.dropped ? { notCreated: true, reason: res.reason } : { pending: true, error: res.error };
    } else {
      await tell({ kind: 'finish', url, result: r, ...(Number.isInteger(chars) ? { chars } : {}), ...(links ? { links } : {}),
        ...(ask ? { ...(ask.mode ? { mode: ask.mode, visuals: ask.mode === 'visual' } : {}), ...(ask.command !== undefined ? { command: ask.command } : {}), provenance: ask.provenance, ...(ctx.reused ? { reused: true } : {}) } : {}), teachingAudience: TEACHING_AUDIENCE });   // #2265
    }
    return { ...(links ? { links: linkSummary(links) } : {}), ...(ask ? { ...(ask.mode ? { mode: ask.mode } : {}), ...(ask.command !== undefined ? { command: ask.command } : {}), provenance: ask.provenance } : {}), ...(card ? { card } : {}) };
  }

  /**
   * #1852 — retry the runs whose links are owed, before anything else this tick does: oldest first, at most
   * MAX_LINK_RETRIES_PER_TICK. Every entry ends with exactly ONE post: its links, or one line saying they were not made.
   *   - A try is COUNTED IN THE FILE BEFORE IT IS MADE. A tick killed inside a try has spent it, so a linker that kills the
   *     tick cannot be retried forever (the retries run first: a loop here would stop the whole service).
   *   - The entry LEAVES THE FILE BEFORE ITS POST IS SENT. A tick that dies between the two posts nothing twice; the price is
   *     that a follow-up the board refuses is lost (counted in reportErrors), as a refused finish report is.
   *   - Links written by a try whose tick died before saving are not written twice: the next try finds their span keys,
   *     proposes nothing new, and its one post says "no new ones".
   */
  async function retryLinks() {
    const out = [];
    if (typeof link !== 'function') return out;
    const without = (runId) => linkQueue.filter((e) => e.runId !== runId);
    for (const e of linkQueue.slice(0, MAX_LINK_RETRIES_PER_TICK)) {
      if (e.tries >= MAX_LINK_TRIES) {
        // only a tick that died inside the last try leaves this: that try may have written the links, so nothing is claimed
        saveLinkQueue(without(e.runId));
        await tell({ kind: 'links-gave-up', url: e.url, runId: e.runId, reason: e.lastReason, tries: e.tries, unfinished: true });
        out.push({ runId: e.runId, url: e.url, try: e.tries, made: false, reason: `try ${e.tries} did not finish`, gaveUp: true });
        continue;
      }
      const tries = e.tries + 1;
      saveLinkQueue(linkQueue.map((x) => (x.runId === e.runId ? { ...x, tries, trying: true } : x)));
      const r = await linkAgain(link, e.runId);
      // #2412: a partial retry is finished only on its last try; before that it stays queued, like a refusal, and says nothing
      if (r.made === true && (r.partial !== true || tries >= MAX_LINK_TRIES)) {
        saveLinkQueue(without(e.runId));
        await tell({ kind: 'links', url: e.url, runId: e.runId, links: r, tries, max: MAX_LINK_TRIES });
        out.push({ runId: e.runId, url: e.url, try: tries, ...linkSummary(r) });
      } else if (tries >= MAX_LINK_TRIES) {
        saveLinkQueue(without(e.runId));
        await tell({ kind: 'links-gave-up', url: e.url, runId: e.runId, reason: r.reason, tries, ...(typeof r.minScore === 'number' ? { minScore: r.minScore } : {}) });
        out.push({ runId: e.runId, url: e.url, try: tries, made: false, reason: r.reason, gaveUp: true });
      } else {
        const reason = r.reason ?? r.unsearchedReason;
        saveLinkQueue(linkQueue.map((x) => (x.runId === e.runId ? { runId: x.runId, url: x.url, tries, lastReason: reason, firstRefusedAt: x.firstRefusedAt } : x)));
        out.push({ runId: e.runId, url: e.url, try: tries, made: r.made === true, ...(r.partial === true ? { partial: true, unsearched: r.unsearched } : {}), reason, gaveUp: false });
      }
    }
    return out;
  }
  // the tick's JSON line says what it retried and what is still owed, so the log alone shows it
  const withLinks = (o, linkRetries) => (typeof link === 'function' ? { ...o, linkRetries, pendingLinks: linkQueue.length } : o);
  const headers = () => ({ ...(token ? { Authorization: `Bearer ${token}` } : {}) });

  /**
   * The cursor and its FAMILY. `commit` = the graph path's afterCommit (#1574: the executor's commitSeq, fenced by its
   * incarnation; the only discovery position on a graph-served board). `seq` = the document path's afterSeq (#1592),
   * which a graph-served board cannot hold (#1837: a new epoch per read). A file without a cursor, or holding the
   * word "start", has none: "start" would page the whole commons from post 1 and pay for every link ever shared.
   */
  function readState() {
    try {
      const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const cursor = typeof s.cursor === 'string' && s.cursor && s.cursor !== 'start' ? s.cursor : null;
      const mode = s.mode === 'commit' || s.mode === 'seq' ? s.mode : (cursor && cursor.startsWith('ps1.') ? 'seq' : cursor && /^g[bc]1\./.test(cursor) ? 'commit' : null);
      // #1852: pendingLinks is absent in a file written before it existed, and reads as none. An entry that is not one is dropped.
      const pendingLinks = (Array.isArray(s.pendingLinks) ? s.pendingLinks : []).filter((e) => e && typeof e.runId === 'string' && e.runId && typeof e.url === 'string' && Number.isInteger(e.tries) && e.tries >= 1);
      // #2396: the jobs given up, newest last. An entry that is not one is dropped; a file written before it existed has none.
      const dropped = (Array.isArray(s.dropped) ? s.dropped : []).filter((e) => e && typeof e.jobId === 'string' && typeof e.url === 'string');
      const books = typeof s.booksSince === 'string' && !Number.isNaN(Date.parse(s.booksSince)) ? s.booksSince : null;   // #2374
      const seen = books && Array.isArray(s.booksSeen) ? s.booksSeen.filter((k) => typeof k === 'string') : [];
      // #2374 slice 2 — per-source run/card state and pending card work; absent in an older file, read as empty.
      const jobs = s.jobs && typeof s.jobs === 'object' && !Array.isArray(s.jobs)
        ? Object.fromEntries(Object.entries(s.jobs).filter(([k, v]) => typeof k === 'string' && v && typeof v === 'object' && !Array.isArray(v))) : {};
      const pendingCards = (Array.isArray(s.pendingCards) ? s.pendingCards : []).filter((e) => e && typeof e.key === 'string' && typeof e.jobId === 'string' && typeof e.url === 'string' && typeof e.runId === 'string' && (e.mode === 'teach' || e.mode === 'visual'))
        .map((e) => ({ ...e, attempts: Number.isInteger(e.attempts) && e.attempts >= 0 ? e.attempts : 0 }));
      return { cursor: mode ? cursor : null, mode, pending: Array.isArray(s.pending) ? s.pending : [], resyncs: Array.isArray(s.resyncs) ? s.resyncs : [], updatedAt: typeof s.updatedAt === 'string' ? s.updatedAt : null, lastReadAt: typeof s.lastReadAt === 'string' ? s.lastReadAt : null, pendingLinks, dropped, booksSince: books, booksSeen: seen, jobs, pendingCards };
    } catch { return { cursor: null, mode: null, pending: [], resyncs: [], updatedAt: null, lastReadAt: null, pendingLinks: [], dropped: [], booksSince: null, booksSeen: [], jobs: {}, pendingCards: [] }; }
  }
  /**
   * #1852 — the runs whose links are still owed, oldest first: { runId, url, tries, lastReason, firstRefusedAt } and, while a
   * try is being made, trying:true. It lives in this state file, beside the cursor: loaded when a tick begins, and written by
   * EVERY writeState, so no caller can drop it. The key is written only while the list is not empty, so a tick with nothing
   * owed writes the file it always wrote. The reader before this change ignores the key; its WRITER drops it, so going back
   * to that code forgets the owed retries (the runs stay published; scripts/link-run.mjs links them by hand).
   */
  let linkQueue = [];
  // #2396 — the given-up jobs, held like linkQueue: loaded when a tick begins and written by EVERY writeState, so a caller
  // that builds its own state object cannot erase the record of what was dropped. Bounded at MAX_DROPPED, newest last.
  let droppedLog = [];
  // #2374 — the 📚 reaction cursor: an ISO instant. Held like linkQueue, so every writeState keeps it.
  let booksSince = null;
  // review 7918ff5e — the board answers reactions AT OR AFTER `since`, so the last one read comes back on the next tick. The
  // reactions already handled at exactly booksSince are kept here (as keys) and skipped, so each is acted on once; a
  // millisecond added to the cursor instead could lose a second reaction made in that same millisecond.
  let booksSeen = [];
  let lastWritten = null;
  // #2374 slice 2 — durable per-source run metadata and pending card work. Held like linkQueue, so every writeState keeps them.
  let jobs = {};
  let pendingCards = [];
  let cardTouched = [];
  function writeState(st) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.tmp`;
    const { updatedAt: _stamp, pendingLinks: _own, dropped: _log, jobs: _jobs, pendingCards: _cards, ...rest } = st;
    const { booksSince: _books, booksSeen: _seen, ...kept } = rest;
    lastWritten = kept;
    fs.writeFileSync(tmp, JSON.stringify({ ...kept, ...(Object.keys(jobs).length ? { jobs } : {}), ...(pendingCards.length ? { pendingCards } : {}), ...(linkQueue.length ? { pendingLinks: linkQueue } : {}), ...(droppedLog.length ? { dropped: droppedLog } : {}), ...(booksSince ? { booksSince } : {}), ...(booksSeen.length ? { booksSeen } : {}), updatedAt: now() }, null, 2));
    fs.renameSync(tmp, stateFile);
  }
  /** Save the queue alone: the file's other fields exactly as this tick last wrote (or read) them. */
  const saveLinkQueue = (next) => { linkQueue = next; writeState(lastWritten); };
  const saveState = () => writeState(lastWritten);
  const patchJob = (baseId, patch) => { jobs = { ...jobs, [baseId]: { ...(jobs[baseId] ?? {}), ...patch } }; };
  const askMeta = (ask) => ({ ...(ask.mode ? { mode: ask.mode } : {}), ...(ask.command !== undefined ? { command: ask.command } : {}), provenance: ask.provenance, visuals: ask.mode === 'visual', at: now() });

  function makeCardWork({ baseId, url, runId, outcome, result, chars = null, ask, reused = false, rerunOf = null }) {
    return {
      key: `card-${crypto.randomUUID()}`, jobId: baseId, url, runId, outcome, result,
      ...(Number.isInteger(chars) ? { chars } : {}), mode: ask.mode,
      ...(ask.command !== undefined ? { command: ask.command } : {}),
      provenance: ask.provenance, visuals: ask.mode === 'visual', cardRequestId: cardRequestIdFor(url),
      attempts: 0,
      ...(reused ? { reused: true } : {}), ...(rerunOf ? { rerunOf } : {}), at: now(),
    };
  }
  /** Record one finished extraction run's exact command/mode/provenance in the state file, and queue card work when due. */
  function setRunRecord(baseId, url, jobId, r, ask, { chars = null, rerunOf = null, allowCard = true } = {}) {
    const prev = jobs[baseId] ?? {};
    const next = { ...prev, url, jobId: baseId, runJobId: jobId, runId: r.runId, outcome: r.outcome,
      provenance: ask.provenance, result: r, lastAsk: askMeta(ask), updatedAt: now(), ...(rerunOf ? { rerunOf } : {}) };
    if (ask.mode) next.mode = ask.mode; else delete next.mode;
    if (ask.command !== undefined) next.command = ask.command; else delete next.command;
    if (r.outcome === 'complete' || r.outcome === 'partial') next.successfulRunId = r.runId;
    jobs = { ...jobs, [baseId]: next };
    return allowCard && (ask.mode === 'teach' || ask.mode === 'visual') && (r.outcome === 'complete' || r.outcome === 'partial')
      ? makeCardWork({ baseId, url, runId: r.runId, outcome: r.outcome, result: r, chars, ask, rerunOf }) : null;
  }
  /**
   * POST the stable research card. Only transport failures, HTTP 408/429 and 5xx are retryable; a permanent 4xx (or an
   * unusable reply) is not. The reason is a safe local phrase with the status code, never an arbitrary response body.
   */
  async function postResearchCard(entry) {
    const requestId = entry.cardRequestId ?? cardRequestIdFor(entry.url);
    const payload = researchCardPayload({ url: entry.url, runId: entry.runId, mode: entry.mode, command: entry.command, provenance: entry.provenance, actor, requestId, teachingAudience: TEACHING_AUDIENCE, ...(entry.file ? { file: entry.file } : {}) });
    try {
      const res = await fetchImpl(`${base}/api/cards`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers() }, body: JSON.stringify(payload) });
      let data = null; try { data = await res.json(); } catch { data = null; }
      if (!res.ok) {
        const status = Number(res.status);
        const retryable = status === 408 || status === 429 || (status >= 500 && status < 600);
        return { ok: false, retryable, permanent: status >= 400 && status < 500 && !retryable, error: `POST /api/cards → HTTP ${status}` };
      }
      if (!data || data.id == null || data.shortId == null) return { ok: false, retryable: false, permanent: false, error: 'POST /api/cards answered without a card id/shortId' };
      return { ok: true, card: { id: data.id, shortId: data.shortId, replayed: data.replayed === true } };
    } catch { return { ok: false, retryable: true, error: 'POST /api/cards: transport error' }; }
  }
  function rememberCard(entry, card) {
    patchJob(entry.jobId, { cardRequestId: entry.cardRequestId ?? cardRequestIdFor(entry.url), card: { id: card.id, shortId: card.shortId }, cardMode: entry.mode, updatedAt: now(),
      ...(entry.mode === 'visual' ? { requestedVisuals: [...VISUAL_ITEMS] } : {}) });
  }
  /**
   * Drop pending card work and post the one result saying the card was not created and why. Called for a permanent
   * refusal, an exhausted retry budget, or a state file whose counted last try already used the budget.
   */
  async function dropCardWork(entry, reason, attempts, permanent) {
    pendingCards = pendingCards.filter((x) => x.key !== entry.key);
    patchJob(entry.jobId, { cardError: reason, cardAttempts: attempts, updatedAt: now() });
    saveState();
    await tell({ kind: 'finish', url: entry.url, result: entry.result, ...(Number.isInteger(entry.chars) ? { chars: entry.chars } : {}), ...(entry.links ? { links: entry.links } : {}),
      cardFailure: { reason, attempts, permanent }, mode: entry.mode, ...(entry.command !== undefined ? { command: entry.command } : {}), provenance: entry.provenance, visuals: entry.mode === 'visual', ...(entry.reused ? { reused: true } : {}), teachingAudience: TEACHING_AUDIENCE });
    cardTouched.push({ url: entry.url, jobId: entry.jobId, runId: entry.runId, mode: entry.mode, notCreated: true, reason, attempts, ...(entry.reused ? { reused: true } : {}) });
    return { ok: false, dropped: true, error: reason, reason };
  }
  /**
   * Try (or replay) the stable card, counting the attempt in the file BEFORE the request. On success the work clears
   * and the one result posts with the receipt; on a permanent refusal or the last allowed try it clears and posts the
   * one result naming why the card was not created; otherwise it stays pending for the next tick/restart.
   */
  async function finishCardWork(entry) {
    const prior = Number.isInteger(entry.attempts) ? entry.attempts : 0;
    if (prior >= MAX_CARD_TRIES) {
      // A tick that died inside its last counted try leaves this: the request may have run, so no further attempt is made.
      return dropCardWork(entry, `${entry.lastError ?? 'POST /api/cards: last try did not finish'} (gave up after ${prior} tries)`, prior, false);
    }
    const attempt = prior + 1;
    const counted = { ...entry, attempts: attempt };
    pendingCards = pendingCards.map((x) => (x.key === entry.key ? counted : x));
    saveState();
    const made = await postResearchCard(counted);
    if (made.ok) {
      rememberCard(counted, made.card);
      pendingCards = pendingCards.filter((x) => x.key !== entry.key);
      saveState();
      await tell({ kind: 'finish', url: counted.url, result: counted.result, ...(Number.isInteger(counted.chars) ? { chars: counted.chars } : {}), ...(counted.links ? { links: counted.links } : {}),
        card: made.card, mode: counted.mode, ...(counted.command !== undefined ? { command: counted.command } : {}), provenance: counted.provenance, visuals: counted.mode === 'visual', ...(counted.reused ? { reused: true } : {}), teachingAudience: TEACHING_AUDIENCE });
      cardTouched.push({ url: counted.url, jobId: counted.jobId, runId: counted.runId, mode: counted.mode, shortId: made.card.shortId, replayed: made.card.replayed, ...(counted.reused ? { reused: true } : {}) });
      return { ok: true, card: made.card };
    }
    const retryable = made.retryable === true;
    if (!retryable || attempt >= MAX_CARD_TRIES) {
      const reason = retryable ? `${made.error} (gave up after ${attempt} tries)`
        : `${made.error} (${made.permanent ? 'permanent refusal' : 'not retryable'}; not retried)`;
      return dropCardWork(counted, reason, attempt, !retryable);
    }
    pendingCards = pendingCards.map((x) => (x.key === entry.key ? { ...counted, lastError: made.error } : x));
    saveState();
    log(`extract-once: research card still pending for ${counted.url}: ${made.error} (try ${attempt} of ${MAX_CARD_TRIES})`);
    return { ok: false, pending: true, error: made.error, attempts: attempt };
  }
  /** Pending card work from an earlier tick/restart: retry the same stable requestId and post its result once settled, never re-extract. */
  async function drainPendingCards() {
    for (const entry of [...pendingCards]) {
      if (!pendingCards.some((x) => x.key === entry.key)) continue;
      await finishCardWork(entry);
    }
  }

  async function get(qs) {
    const res = await fetchImpl(`${base}/api/conversations?${qs}`, { headers: headers() });
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    return { status: res.status, ok: res.ok, body };
  }

  /**
   * The HEAD: where a cursor-less intake begins, and where a refused one resumes. The graph path first (tip = the live
   * head, nothing before it is read); only the one answer that means "this board is document-served" (400
   * GRAPH_DISCOVERY_OFF) falls through to the document path's tail. Any other failure is a throw: a server error must
   * never degrade onto the cursor family we left. Never `start`, on either path.
   */
  async function head() {
    const tip = await get('afterCommit=tip&limit=1');
    if (tip.ok) {
      if (typeof tip.body?.nextAfterCommit !== 'string') throw new Error('the commit-mode listing did not answer {conversations, nextAfterCommit}');
      return { mode: 'commit', cursor: tip.body.nextAfterCommit };
    }
    if (!(tip.status === 400 && tip.body?.code === 'GRAPH_DISCOVERY_OFF')) throw new Error(`GET /api/conversations (afterCommit=tip) → ${tip.status}${tip.body?.code ? ` ${tip.body.code}` : ''}`);
    const tail = await get('tail=1');
    if (!tail.ok) throw new Error(`GET /api/conversations (tail=1) → ${tail.status}${tail.body?.code ? ` ${tail.body.code}` : ''}`);
    if (typeof tail.body?.nextAfterSeq !== 'string') throw new Error('the seq-mode listing did not answer {conversations, nextAfterSeq}');
    return { mode: 'seq', cursor: tail.body.nextAfterSeq };
  }

  /** One page after the cursor, in its family. A 409 is the board refusing the cursor (epoch changed, token fenced): reported, never resolved here. */
  async function page({ mode, cursor }) {
    const param = mode === 'commit' ? 'afterCommit' : 'afterSeq';
    const r = await get(`${param}=${encodeURIComponent(cursor)}&limit=${limit}`);
    if (r.status === 409) return { refused: { status: 409, code: r.body?.code ?? null, error: r.body?.error ?? null } };
    if (!r.ok) throw new Error(`GET /api/conversations (${param}) → ${r.status}${r.body?.code ? ` ${r.body.code}` : ''}`);
    const next = mode === 'commit' ? r.body?.nextAfterCommit : r.body?.nextAfterSeq;
    if (!r.body || !Array.isArray(r.body.conversations) || typeof next !== 'string') throw new Error(`the ${mode}-mode listing did not answer {conversations, ${mode === 'commit' ? 'nextAfterCommit' : 'nextAfterSeq'}}`);
    return { conversations: r.body.conversations, next };
  }

  /**
   * A refused cursor: re-seed at the head and SAY SO. Every post between the last good read and now is never read, so
   * the window is written to the state file, to stderr, and to the commons as this seat, saying what to post to have it read. The
   * board's own advice ("resync from start") is not taken: that is the whole-history page, paid for.
   */
  async function resync(st, refused) {
    const h = await head();
    // the window opens at the last successful READ (`lastReadAt`), never at the file's last write: an owed-notice retry
    // or a pending-job record also writes the file, and a window measured from those would understate itself
    const record = { at: now(), from: st.cursor, to: h.cursor, mode: h.mode, reason: `${refused.status}${refused.code ? ` ${refused.code}` : ''}`, skippedSince: st.lastReadAt ?? st.updatedAt ?? null, announced: false, announcedAt: null };
    log(`extract-once: the board refused the saved cursor (${record.reason}); re-seeded at the head (${h.mode}). Posts since ${record.skippedSince ?? 'an unknown time'} were not read; a link shared in that window needs re-sharing.`);
    await announce(record);
    return { ...h, record };
  }

  /**
   * The notice is OWED until the board takes it: a record stays `announced:false` in the state file and is retried at
   * the start of every tick (the commons cue is the recovery; a line in a file is not). Delivered once, never again.
   */
  async function announce(record) {
    const since = record.skippedSince ?? 'an unknown time';
    const delayed = record.announcedAttempts ? ' (this notice was delayed: the board refused it when the window opened)' : '';
    record.announcedAttempts = (record.announcedAttempts ?? 0) + 1;
    try {
      const res = await fetchImpl(`${base}/api/conversations`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers() }, body: JSON.stringify({ author: actor, body: `Extraction skipped a window: the board refused my saved cursor (${record.reason}) and I resumed at the head at ${record.at}. Posts since ${since} were not read. If you shared a link in that window, ${EXTRACT_HOW} to have it read; nothing already queued was lost.${delayed}` }) });
      if (res.status === 201) { record.announced = true; record.announcedAt = now(); }
      else log(`extract-once: the skip notice was refused by the board (${res.status}); it stays owed and is retried next tick`);
    } catch (e) { log(`extract-once: the skip notice could not be posted (${e?.message ?? e}); it stays owed and is retried next tick`); }
    return record.announced === true;
  }

  /** Keep the fetched bytes on disk; the Source points at them and carries their hash. */
  const keep = (text, raw) => keepSource({ sourcesDir, text, raw });

  async function tick() {
    let st = readState();
    reportErrors = 0;
    linkQueue = st.pendingLinks;
    droppedLog = st.dropped;
    booksSince = st.booksSince;
    booksSeen = st.booksSeen;
    jobs = st.jobs;
    pendingCards = st.pendingCards;
    cardTouched = [];
    lastWritten = { cursor: st.cursor, mode: st.mode, pending: st.pending, resyncs: st.resyncs, lastReadAt: st.lastReadAt };
    const started = [], skipped = [], failed = [], resumed = [], notices = [], fileRuns = [];
    let pending = [...st.pending];
    const withCards = (o) => ({ ...o, ...(cardTouched.length ? { cards: cardTouched } : {}), ...(pendingCards.length ? { pendingCards: pendingCards.length } : {}) });

    // 0. NO CURSOR (a fresh install, or a file saying "start"): begin at the head. Nothing before this moment is read.
    if (!st.cursor) {
      const h = await head();
      st = { ...st, mode: h.mode, cursor: h.cursor, lastReadAt: now() };   // the seed is a read of the head
      writeState({ cursor: st.cursor, mode: st.mode, pending, resyncs: st.resyncs, lastReadAt: st.lastReadAt });
    }

    // 0b. OWED NOTICES first: a skipped window whose commons post failed is announced before anything else is read
    const announced = [];
    for (const r of st.resyncs) {
      if (r.announced === true) continue;
      if (await announce(r)) announced.push(r.at);
      writeState({ cursor: st.cursor, mode: st.mode, pending, resyncs: st.resyncs, lastReadAt: st.lastReadAt });
    }

    // 0c. #1852/#2374 slice 2 — LINKS OWED and PENDING CARD WORK from earlier ticks go first: free/idempotent and never re-extracted
    const linkRetries = await retryLinks();
    await drainPendingCards();

    // 1. RESUME what died mid-run, before anything new: the checkpoint has the model's answer, so this costs no model call
    for (const p of st.pending) {
      try {
        // Pre-slice-2 pending jobs have no stored mode: finish extraction without inventing a teach/card request.
        const storedMode = p.mode === 'teach' || p.mode === 'visual' || p.mode === 'graph' ? p.mode : null;
        const ask = { mode: storedMode, visuals: storedMode === 'visual',
          ...(p.command !== undefined ? { command: p.command } : {}),
          provenance: p.provenance ?? { kind: 'post', post: p.postId ?? null, postId: p.postId ?? null } };
        await tell({ kind: 'start', url: p.url, modelKey, jobId: p.jobId, resumed: true, ...(ask.mode ? { mode: ask.mode } : {}), ...(ask.command !== undefined ? { command: ask.command } : {}), provenance: ask.provenance });
        const r = await extractor.resume({ jobId: p.jobId });
        const baseId = jobIdFor(p.url);
        const cardWork = setRunRecord(baseId, p.url, p.jobId, r, ask, { chars: p.chars, rerunOf: p.rerunOf ?? null });
        pending = pending.filter((x) => x.jobId !== p.jobId);
        if (cardWork) pendingCards = [...pendingCards, cardWork];
        writeState({ cursor: st.cursor, mode: st.mode, pending, resyncs: st.resyncs, lastReadAt: st.lastReadAt });
        const linked = await finished(p.url, r, p.chars, { ask, cardWork, baseId });
        resumed.push({ url: p.url, jobId: p.jobId, runId: r.runId, outcome: r.outcome, published: r.published.length, rejected: r.rejected.length, ...(ask.mode ? { mode: ask.mode } : {}), ...(ask.command !== undefined ? { command: ask.command } : {}), provenance: ask.provenance, ...linked });
      } catch (e) {
        // #2396: the RESUMES are counted on their own. `attempts` starts at 1 for the run itself, so giving up at
        // attempts >= MAX gave a job one resume fewer than MAX; resumeFailures counts only the resumes that failed.
        const attempts = (p.attempts ?? 1) + 1;
        const resumeFailures = (p.resumeFailures ?? 0) + 1;
        if (resumeFailures >= MAX_RESUME_ATTEMPTS) {
          failed.push({ url: p.url, jobId: p.jobId, reason: `resume gave up after ${resumeFailures} failed resumes: ${e?.message ?? e}` });
          pending = pending.filter((x) => x.jobId !== p.jobId);
          droppedLog = [...droppedLog, { jobId: p.jobId, url: p.url, postId: p.postId ?? null, reason: failed.at(-1).reason, at: now() }].slice(-MAX_DROPPED);
          await tell({ kind: 'fail', url: p.url, reason: failed.at(-1).reason, retry: false });
        } else {
          failed.push({ url: p.url, jobId: p.jobId, reason: `resume: ${e?.message ?? e} (failed resume ${resumeFailures} of ${MAX_RESUME_ATTEMPTS}, still pending)` });
          pending = pending.map((x) => (x.jobId === p.jobId ? { ...x, attempts, resumeFailures } : x));
          await tell({ kind: 'fail', url: p.url, reason: failed.at(-1).reason, retry: true });
        }
      }
      writeState({ cursor: st.cursor, mode: st.mode, pending, resyncs: st.resyncs, lastReadAt: st.lastReadAt });
    }

    // 2. NEW posts since the cursor — or, if the board refuses the cursor, re-seed at the head and report the window
    // #2396: a read that fails here (the page, or a refused cursor's re-seed) must not throw the tick away. The resumes
    // above already happened and are already in the file; the summary is the only record of their reasons, so it is
    // returned with `readError` and the cursor unmoved.
    const readFailed = (e) => {
      log(`[#2396] extract: the board read failed after the resumes: ${e?.message ?? e}`);
      return withCards(withReports(withLinks({ started, resumed, skipped, failed, notices, pending: pending.length, cursor: st.cursor, mode: st.mode, read: 0, announced, readError: String(e?.message ?? e) }, linkRetries)));
    };
    let got;
    try { got = await page(st); } catch (e) { return readFailed(e); }
    if (got.refused) {
      let r;
      try { r = await resync(st, got.refused); } catch (e) { return readFailed(e); }
      const resyncs = [...st.resyncs, r.record];
      writeState({ cursor: r.cursor, mode: r.mode, pending, resyncs, lastReadAt: r.record.at });   // the re-seed read the head
      if (r.record.announced) announced.push(r.record.at);
      return withCards(withReports(withLinks({ started, resumed, skipped, failed, notices, pending: pending.length, cursor: r.cursor, mode: r.mode, read: 0, resync: r.record, announced }, linkRetries)));
    }
    const { conversations, next } = got;
    /**
     * #2296 slice 2 — a sharer's /extract on attached files: each one goes through the same file job a named file does
     * (core/knowledge-extraction-file.mjs: the job id from its bytes, so asking again costs nothing; the PDF converted in its
     * sandbox). It is fetched from our own board's attachment route into a private folder that is removed after the run.
     * A reply names the attachment by its own cleaned name (safeFileName), never by the raw poster text; the id still
     * fetches it, names its temp file and keys its job. The graph gets what the file says.
     * #2296 slice 3 — a teach/visual ask gets what a link gets: one Planned research card, through the same card work (so a
     * card POST that fails in transit is retried next tick, and a refusal is said once). The card is keyed on the file's
     * BYTES (urn:sha256), so the same file attached again under another id replays the same card. Its finish report is held
     * and posted once, by the card work, with the card's receipt in it — as a link's is.
     */
    async function filesFor(post, readable, ask, rerun = false) {
      const mode = ask.mode;
      const teach = mode === 'teach' || mode === 'visual';
      let saved = false, already = false;
      // #2296 slice 3 — the display label for each file: its cleaned name in backticks, or, when two files in THIS post
      // share that cleaned name, the id too so the two are still told apart (item 4). The id is only for display here.
      const nameCounts = new Map();
      for (const a of readable) { const n = safeFileName(a); nameCounts.set(n, (nameCounts.get(n) ?? 0) + 1); }
      const nameLabel = (a) => { const n = safeFileName(a); return nameCounts.get(n) > 1 ? `\`${n}\` (${String(a.id)})` : `\`${n}\``; };
      const say = async (kind, reason, how = 'notice') => {
        await tell({ kind: how, url: null, postId: post.id, reason, forms: FORMS, kindDetail: kind });
        notices.push({ postId: post.id, reason, kind });
      };
      for (const a of readable) {
        const id = String(a.id);
        const label = nameLabel(a);
        const cap = TEXT_KINDS.has(path.extname(id).toLowerCase()) ? MAX_TEXT_BYTES : MAX_FILE_BYTES;
        const mb = (n) => `${Math.round((n / 1e6) * 10) / 10} MB`;
        if (Number(a.size) > cap) { await say('file-too-big', `${label} is too big to read: ${mb(Number(a.size))}, and the limit for this kind is ${mb(cap)}.`); continue; }
        let dir = null;
        try {
          let bytes;
          try {
            const g = await fetchImpl(`${base}/api/attachments/${encodeURIComponent(id)}`, { headers: headers() });
            if (!g.ok) throw new Error(`GET → ${g.status}`);
            bytes = Buffer.from(await g.arrayBuffer());
          } catch (e) {
            const reason = `I could not get the attached file (${label}): ${e?.message ?? e}`;
            failed.push({ url: label, jobId: null, reason });
            await tell({ kind: 'fail', url: label, reason, retry: false });
            continue;
          }
          if (bytes.length > cap) { await say('file-too-big', `${label} is too big to read: ${mb(bytes.length)}, and the limit for this kind is ${mb(cap)}.`); continue; }
          dir = fs.mkdtempSync(path.join(os.tmpdir(), 'extract-attachment-'));
          const file = path.join(dir, id);
          fs.writeFileSync(file, bytes, { mode: 0o600 });
          const urn = `urn:sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
          let told = false;
          let held = null;   // a teach ask's finish report: posted once, by the card work, with the card in it
          const runOnce = (jobSuffix = '') => extractFile({ file, extractor, sourcesDir, modelKey, prompt, askedIn: post.id, link, now,
            retryHow: FILE_RETRY_HOW, maxTextBytes: MAX_TEXT_BYTES, jobSuffix, labelName: label,
            report: async (e) => { told = true; if (teach && e?.kind === 'finish') { held = e; return; } await tell(e); } });
          let r;
          try {
            r = await runOnce();
            // a re-run asked for is a fresh attempt at a job whose every attempt FAILED (.r1, .r2 … as for a link); one that ever
            // completed or partly completed is never re-run
            for (let n = 1; rerun && r?.skipped === 'known: failed' && n <= MAX_RERUNS; n += 1) r = await runOnce(`.r${n}`);
            // no re-run asked: a FAILED first attempt may since have been saved by a re-run. Read the re-runs' saved state, start
            // nothing, so the reply says what is true (review 7b771cb4)
            for (let n = 1; !rerun && r?.skipped === 'known: failed' && n <= MAX_RERUNS; n += 1) {
              const k = await extractor.state({ jobId: `${r.jobId}.r${n}` });
              if (k?.outcome === 'complete' || k?.outcome === 'partial') r = { ...r, jobId: `${r.jobId}.r${n}`, runId: k.runId ?? null, skipped: `known: ${k.outcome}` };
              else if (!k?.outcome) break;
            }
          } catch (e) {
            const reason = `${label} could not be read: ${e?.message ?? e}`;
            failed.push({ url: label, jobId: null, reason });
            if (!told) await tell({ kind: 'fail', url: label, reason, retry: false });   // a run that started has reported its own failure
            continue;
          }
          fileRuns.push({ postId: post.id, attachment: id, jobId: r.jobId, runId: r.runId ?? null, ...(r.outcome ? { outcome: r.outcome } : {}), ...(r.skipped ? { skipped: r.skipped } : {}),
            ...(r.published ? { published: r.published.length } : {}) });
          const ok = r.outcome === 'complete' || r.outcome === 'partial';
          const known = r.skipped === 'known: complete' || r.skipped === 'known: partial';
          if (ok) saved = true;
          else if (known) already = true;
          if (teach && (ok || known)) {
            let result = held?.result ?? null;
            if (!result) {   // an earlier read: its saved result, read from the job's state, never re-run
              const k = await extractor.state({ jobId: r.jobId });
              const v = k?.values?.result && typeof k.values.result === 'object' ? k.values.result : {};
              result = { ...v, runId: r.runId, outcome: ok ? r.outcome : r.skipped.slice('known: '.length),
                published: Array.isArray(v.published) ? v.published : [], rejected: Array.isArray(v.rejected) ? v.rejected : [] };
            }
            // the card is KEYED on the bytes (the same file under another id replays it) and NAMED for this attachment by
            // its cleaned name, so the result, a refusal and a later retry all say which file they are about (#2296 slice 3)
            const named = `${KIND_NAMES[path.extname(id).toLowerCase()] ?? 'file'} ${nameLabel(a)}, attached to post ${post.id}`;
            const work = { ...makeCardWork({ baseId: r.jobId.replace(/\.r\d+$/, ''), url: named, runId: r.runId, outcome: result.outcome, result, ask, reused: !ok }),
              cardRequestId: cardRequestIdFor(urn), file: { urn }, ...(held?.links ? { links: held.links } : {}) };
            held = null;
            pendingCards = [...pendingCards, work];
            saveState();
            await finishCardWork(work);
          }
          if (held) await tell(held);   // a teach ask whose run made nothing still gets its result
          else if (r.skipped === 'known: failed') {
            await say('file-failed-before', rerun
              ? `Every read of ${label} has failed, ${MAX_RERUNS} re-runs included, so nothing was saved and it is not tried again.`
              : `An earlier read of ${label} failed, so nothing was saved. To try again, post \`${EXTRACT_COMMAND} re-run\` with the file attached.`);
          }
        } finally {
          if (dir) fs.rmSync(dir, { recursive: true, force: true });
        }
      }
      // a graph-only ask for a file already read: nothing new ran, so nothing else would say so
      if (!teach && already && !saved) await say('file-known', 'I had already read this file and saved what it says, so nothing new was read.', 'note');
    }
    /** #2374 — the jobs for one post's links, asked for (by its words, or by a 📚 on it): the same path either way. */
    async function jobsFor(post, links, asksRerun, ask) {
      for (const url of links) {
        let jobId = jobIdFor(url);
        const baseJobId = jobId;
        if (ownPage(url, { boardUrl: base, allowLoopback: allowHttp })) { skipped.push({ url, jobId, reason: 'our own page: never a source, even when asked' }); continue; }
        const handleKey = `${baseJobId}|${asksRerun ? 'rerun' : 'run'}|${ask.mode}`;
        if (handledThisTick.has(handleKey) || seenThisTick.has(jobId)) { skipped.push({ url, jobId, reason: 'same tick: already handled' }); continue; }
        handledThisTick.set(handleKey, true);
        let known = await extractor.state({ jobId });
        let rerunOf = null;

        // #2374 slice 2 — a later teach/visual request for a source whose base run already SUCCEEDED reuses that run: no
        // fetch, no model call, no extraction. It asks POST /api/cards with the stable original-jobId requestId (creating
        // the card after a graph-only run, or replaying the existing card for a later request/mode) and posts one result.
        if ((known.outcome === 'complete' || known.outcome === 'partial') && !asksRerun && (ask.mode === 'teach' || ask.mode === 'visual')) {
          const jobRec = jobs[baseJobId] ?? {};
          const runId = known.runId ?? jobRec.runId;
          const outcome = known.outcome;
          const sameRun = jobRec.runId === runId && jobRec.result && typeof jobRec.result === 'object';
          const result = sameRun ? jobRec.result : {
            ...(known.values?.result && typeof known.values.result === 'object' ? known.values.result : {}),
            runId, outcome,
            published: Array.isArray(known.values?.result?.published) ? known.values.result.published : [],
            rejected: Array.isArray(known.values?.result?.rejected) ? known.values.result.rejected : [],
          };
          if (!jobs[baseJobId]) patchJob(baseJobId, { url, jobId: baseJobId, runId, outcome, result, updatedAt: now() });
          patchJob(baseJobId, { lastAsk: askMeta(ask) });
          const cardWork = makeCardWork({ baseId: baseJobId, url, runId, outcome, result, ask, reused: true });
          pendingCards = [...pendingCards, cardWork];
          saveState();
          const res = await finishCardWork(cardWork);
          skipped.push({ url, jobId: baseJobId, reason: `known: ${outcome}`, card: res.ok ? res.card : res.dropped ? { notCreated: true, reason: res.reason } : { pending: true }, mode: ask.mode,
            ...(ask.command !== undefined ? { command: ask.command } : {}), provenance: ask.provenance });
          continue;
        }

        if (known.outcome && asksRerun) {
          // walk the attempts: the base job, then .r1, .r2 … The first attempt with no outcome is where this one goes,
          // but only while every attempt before it FAILED, or the one before it was PARTIAL and is the first partial in
          // the chain (#1900: a partial job is re-run once, and that re-run closes the chain whatever it ends). A link
          // that once COMPLETED is never re-run.
          let last = known; let target = null; let partialRerun = false;
          for (let n = 1; n <= MAX_RERUNS; n += 1) {
            if (partialRerun) break;                          // the partial's one re-run is spent: partial again, or failed
            if (last.outcome === 'partial') partialRerun = true;   // slot n is the partial's one re-run
            else if (last.outcome !== 'failed') break;        // complete (or unknown): never re-run
            const k = await extractor.state({ jobId: `${jobIdFor(url)}.r${n}` });
            if (!k.outcome) { target = { jobId: `${jobIdFor(url)}.r${n}`, k }; break; }
            last = k;
          }
          if (!target) {
            const why = last.outcome === 'complete' ? `known: complete; a re-run is only for a failed job, or once for a partial job`
              : partialRerun ? `re-run refused: a partial job is re-run once, and its re-run ended ${last.outcome}`
              : last.outcome === 'failed' ? `re-run refused: ${MAX_RERUNS} re-runs already failed`
              : last.outcome === 'partial' ? `re-run refused: all ${MAX_RERUNS} re-runs used`
              : `known: ${last.outcome}; a re-run is only for a failed job, or once for a partial job`;
            skipped.push({ url, jobId, reason: why }); continue;
          }
          rerunOf = last.runId; jobId = target.jobId; known = target.k; seenThisTick.add(jobId);
        }
        if (known.outcome) { skipped.push({ url, jobId, reason: `known: ${known.outcome}` }); continue; }
        if (Array.isArray(known.next) && known.next.length) { skipped.push({ url, jobId, reason: `in progress: next ${known.next.join(',')}` }); continue; }
        let got;
        try { got = await fetchSource(url); } catch (e) { failed.push({ url, jobId, reason: `fetch: ${e?.message ?? e}` }); await tell({ kind: 'fail', url, reason: failed.at(-1).reason, retry: false }); continue; }
        if (!got || typeof got.text !== 'string') { failed.push({ url, jobId, reason: 'fetch: no text' }); await tell({ kind: 'fail', url, reason: 'fetch: no text', retry: false }); continue; }
        // #2256 slice 1: page chrome is not the thing that was shared. A text too thin to read fails HERE, before any run or
        // model call, and says so: it was 4 of 47 shares (video footers, script-rendered titles), each "complete" with junk claims.
        // a sharer's `/extract re-run` is the way past it: they have looked, and the short text IS the source (review 5d5b255a)
        const hollow = asksRerun ? null : hollowReason(got.text, { minChars: minTextChars });
        if (hollow) { failed.push({ url, jobId, reason: hollow }); await tell({ kind: 'fail', url, reason: hollow, retry: false }); continue; }
        const contentUrl = keep(got.text, got.raw);
        const source = ingestSource({ text: got.text, url, contentUrl, encodingFormat: got.encodingFormat ?? 'text/plain', synthetic: got.synthetic ?? null, retrievedAt: now(), retrievedFrom: got.finalUrl ?? null, wasDerivedFrom: `${ENTITY}${post.id}`, unreadImages: got.unreadImages ?? null });
        // PENDING before the run, so a death mid-run leaves a record the next tick resumes from
        // #2265: the length read goes in the record too, so a resumed run's finish post can still say it
        pending = [...pending, { jobId, url, postId: post.id, since: now(), attempts: 1, chars: got.text.length,
          mode: ask.mode, ...(ask.command !== undefined ? { command: ask.command } : {}), provenance: ask.provenance, ...(rerunOf ? { rerunOf } : {}) }];
        writeState({ cursor: st.cursor, mode: st.mode, pending, resyncs: st.resyncs, lastReadAt: st.lastReadAt });
        await tell({ kind: 'start', url, modelKey, jobId, mode: ask.mode, ...(ask.command !== undefined ? { command: ask.command } : {}), provenance: ask.provenance });
        try {
          const r = await extractor.run({ source, modelKey, prompt, jobId });
          const entry = { url, jobId, runId: r.runId, ...(rerunOf ? { rerunOf } : {}), outcome: r.outcome, published: r.published.length, rejected: r.rejected.length,
            mode: ask.mode, ...(ask.command !== undefined ? { command: ask.command } : {}), provenance: ask.provenance };
          started.push(entry);
          const cardWork = setRunRecord(baseJobId, url, jobId, r, ask, { chars: got.text.length, rerunOf });
          pending = pending.filter((x) => x.jobId !== jobId);
          if (cardWork) pendingCards = [...pendingCards, cardWork];
          writeState({ cursor: st.cursor, mode: st.mode, pending, resyncs: st.resyncs, lastReadAt: st.lastReadAt });
          Object.assign(entry, await finished(url, r, got.text.length, { ask, cardWork, baseId: baseJobId }));
        } catch (e) { failed.push({ url, jobId, reason: `run: ${e?.message ?? e} (pending: the next tick resumes it)` }); await tell({ kind: 'fail', url, reason: failed.at(-1).reason, retry: true }); }
      }
    }
    /**
     * #2374 — read the 📚 reactions since the reaction cursor. One by a configured sharer asks for the post it is on: its
     * links take the same path as a post that asked in words (its author need not be a sharer: the reactor is the one
     * asking). A board that cannot answer is reported in the summary as `booksError` and the cursor stays, so the next
     * tick reads the same window again; a job already known is skipped as known, so a window read twice costs nothing.
     */
    async function readBooks() {
      if (!booksSince) { booksSince = now(); return { seeded: booksSince }; }
      let res, body = null;
      try {
        res = await fetchImpl(`${base}/api/reactions/recent?since=${encodeURIComponent(booksSince)}`, { headers: headers() });
        try { body = await res.json(); } catch { body = null; }
      } catch (e) { return { error: `reactions: ${e?.message ?? e}` }; }
      if (!res.ok || !Array.isArray(body?.reactions)) return { error: `reactions: GET /api/reactions/recent → ${res.status}${body?.code ? ` ${body.code}` : ''}` };
      if (body.enabled === false) return { error: 'reactions: this board does not record reactions' };
      const keyOf = (r) => `${r?.post}|${r?.emoji}|${r?.by}|${r?.at}`;
      const seenAtCursor = new Set(booksSeen);
      let latest = booksSince; let asked = 0; let again = 0;
      const atLatest = new Set(booksSeen);
      for (const r of body.reactions) {
        const at = typeof r?.at === 'string' ? r.at : null;
        if (at === booksSince && seenAtCursor.has(keyOf(r))) { again += 1; continue; }   // handled on an earlier tick
        if (at && at > latest) { latest = at; atLatest.clear(); }
        if (at && at === latest) atLatest.add(keyOf(r));
        if (r?.emoji !== BOOKS || !sharers.has(String(r.by ?? ''))) continue;
        // one post's failure is that post's: a network error here must not throw out of the tick before the state is saved,
        // or every reaction in the window (failure notices included) is acted on again next tick (review 7918ff5e)
        try {
          const g = await fetchImpl(`${base}/api/conversations/${encodeURIComponent(r.post)}`, { headers: headers() });
          if (!g.ok) { failed.push({ url: null, jobId: null, reason: `📚 on post ${r.post}: GET → ${g.status}` }); continue; }
          const post = await g.json();
          const links = linksOf(post?.body, { allowHttp });
          // #2296 slice 2 — a 📚 on a post with attached files reads them as /extract would (teach: each file gets its card). It is how a sharer asks again for a post the cursor has already passed.
          const books = readableOf(post?.attachments);
          if (books.length) { asked += 1; await filesFor({ ...post, id: String(post?.id ?? r.post) }, books, { mode: 'teach', visuals: false,
            provenance: { kind: 'reaction', emoji: BOOKS, post: r.post, postId: r.post, by: String(r.by ?? ''), at: r.at ?? null } }); }
          if (!links.length) { if (!books.length) skipped.push({ url: null, jobId: null, reason: `📚 on post ${r.post}: it has no link` }); continue; }
          if (!books.length) asked += 1;
          // #2374 slice 2 — a 📚 defaults to teach, carries reaction provenance, and never invents a typed command.
          await jobsFor(post, links, false, { mode: 'teach', visuals: false,
            provenance: { kind: 'reaction', emoji: BOOKS, post: r.post, postId: r.post, by: String(r.by ?? ''), at: r.at ?? null } });
        } catch (e) { failed.push({ url: null, jobId: null, reason: `📚 on post ${r.post}: ${e?.message ?? e}` }); }
      }
      booksSince = latest;
      booksSeen = [...atLatest];
      // the board keeps at most its newest reacted-to posts per answer: a long window (the extractor was down) can lose a 📚,
      // and the cursor has moved past it. Said in the summary, never silent (review 4ed6d05c).
      return { read: body.reactions.length, asked, ...(again ? { again } : {}), ...(body.truncated === true ? { truncated: true, postsDropped: body.postsDropped ?? null } : {}) };
    }
    const readAt = now();   // the READ happened now; the runs below can take minutes, and the window must open here, not after them
    const seenThisTick = new Set(pending.map((p) => p.jobId));
    const handledThisTick = new Map();
    for (const post of conversations) {
      const author = String(post.author ?? '');
      if (NON_SOURCE_AUTHORS.includes(author)) continue;
      const links = linksOf(post.body, { allowHttp });
      const asked = askedToExtract(post.body);
      const sharer = sharers.has(author);
      // #2374 slice 2 — a sharer's /extract with unknown/conflicting flags or --open gets ONE reply with the valid forms,
      // before any fetch or run, even when it carries more than one link. Non-sharers stay silent as slice 1 requires.
      if (asked && sharer) {
        const parsed = parseExtractCommand(post.body, { forms: FORMS, links });
        if (!parsed?.ok) {
          const reason = parsed?.reason ?? 'not a valid /extract command';
          const command = parsed?.command ?? null;
          await tell({ kind: 'notice', url: links[0] ?? null, postId: post.id, reason, forms: FORMS, ...(command ? { command } : {}), kindDetail: parsed?.kind ?? 'invalid' });
          notices.push({ postId: post.id, reason, kind: parsed?.kind ?? 'invalid', ...(command ? { command } : {}), ...(links[0] ? { url: links[0] } : {}) });
          for (const url of links) skipped.push({ url, jobId: jobIdFor(url), reason: `not run: ${reason}` });
          continue;
        }
        // #2296 slice 1 — a sharer asked: what it cannot read is said, once, never skipped in silence (12-24: an attached
        // markdown file was passed over with no word). Intake reads https links only. A file that is NOT read keeps only
        // the fact of a file, never its name; when it IS read, slice 3 names it by its cleaned name (safeFileName). The
        // commit feed carries no attachments (post-discovery.mjs shape), so the post itself is read once here. A read that
        // fails is UNKNOWN, never "no file" (review on #2296).
        let atts = Array.isArray(post.attachments) ? post.attachments : null;
        if (atts === null) {
          try {
            const g = await fetchImpl(`${base}/api/conversations/${encodeURIComponent(post.id)}`, { headers: headers() });
            const got = g.ok ? (await g.json())?.attachments : undefined;
            atts = Array.isArray(got) ? got : null;   // an answer with no list is unknown too
          } catch { atts = null; }
        }
        const files = atts === null ? null : atts.length;
        const readable = readableOf(atts);
        const unread = files === null ? 0 : files - readable.length;
        const fileWords = (n) => (n === 1 ? 'an attached file' : `${n} attached files`);
        const kinds = `I read ${FILE_KINDS.slice(0, -1).join(', ')} and ${FILE_KINDS.at(-1)}.`;
        const notReadYet = `Attached files of ${unread === 1 ? 'that kind are' : 'those kinds are'} not read yet (#2296): ${kinds}`;
        let say = null;
        if (files === null) {
          say = { kind: 'attachment-check-failed', reason: `I could not check this post for attached files, so none was read. ${kinds} ${links.length ? 'The link is handled on its own, and its result is posted separately.' : `Put the https link after ${EXTRACT_COMMAND}, or ask again.`}` };
        } else if (unread && (links.length || readable.length)) {
          say = { kind: 'file-skipped', reason: `This post also has ${fileWords(unread)} I can't read. ${notReadYet} ${links.length ? "I'm still trying the link, and its result is posted separately." : 'The files I can read are handled on their own, and their result is posted separately.'}` };
        } else if (unread) {
          say = { kind: 'file-not-read', reason: `This post has ${fileWords(unread)} and no link. ${notReadYet} Put a link to the page in the post to have it read.` };
        } else if (!links.length && !readable.length) {
          say = { kind: 'nothing-to-read', reason: `This post has no link, so there was nothing to read. Put the https link after ${EXTRACT_COMMAND}.` };
        }
        if (say) {
          await tell({ kind: 'notice', url: links[0] ?? null, postId: post.id, reason: say.reason, forms: FORMS, kindDetail: say.kind });
          notices.push({ postId: post.id, reason: say.reason, kind: say.kind });
        }
        if (readable.length) await filesFor(post, readable, { mode: parsed.mode, visuals: parsed.visuals, command: parsed.command,
          provenance: { kind: 'post', post: post.id, postId: post.id, author } }, parsed.rerun === true);
        if (!links.length) continue;
        await jobsFor(post, links, parsed.rerun === true, {
          mode: parsed.mode, visuals: parsed.visuals, command: parsed.command,
          provenance: { kind: 'post', post: post.id, postId: post.id, author },
        });
        continue;
      }
      if (!links.length) continue;
      if (!sharer) { for (const url of links) skipped.push({ url, jobId: jobIdFor(url), reason: 'author is not a configured sharer' }); continue; }
      // #2374: an unasked link is SILENT: skipped with its reason in the tick's summary, never fetched, never reported
      if (!asked) { for (const url of links) skipped.push({ url, jobId: jobIdFor(url), reason: `not asked: start the post with ${EXTRACT_COMMAND} to have it read` }); continue; }
    }
    // 3. #2374 — a 📚 reaction by a configured sharer asks for a read of the post it is on: a link shared in passing that
    // turned out to matter. The cursor is its own (an instant); a fresh one starts NOW, so old reactions are never paid for.
    const books = await readBooks();
    writeState({ cursor: next, mode: st.mode, pending, resyncs: st.resyncs, lastReadAt: readAt });   // a successful read, stamped when it happened
    return withCards(withReports(withLinks({ started, resumed, skipped, failed, notices, ...(fileRuns.length ? { files: fileRuns } : {}), pending: pending.length, cursor: next, mode: st.mode, read: conversations.length, announced, books: books.error ? { error: books.error } : books }, linkRetries)));
  }

  /**
   * #2396 item 6 — resume ONE named job by hand (scripts/extract-once.mjs --resume <jobId>), from its checkpoint, with NO
   * model call: refused unless the checkpoint stops before `publish`, i.e. after the model's answers were kept. A job may be
   * pending, dropped, or in neither list (12-17's .r1 was dropped before `dropped` existed): the checkpoint is what makes it
   * resumable, and its url is read from the list or else from the checkpointed source. Announced like a tick's resume. On
   * success the job leaves `pending`, and a `dropped` record is kept and marked with when it was resumed and the run it became.
   * Returns { ok, ... } and never throws for a refusal; a failed resume leaves the state file as it was.
   */
  async function resumeByHand(jobId) {
    if (typeof jobId !== 'string' || !jobId) throw new Error('resumeByHand needs a jobId');
    const st = readState();
    reportErrors = 0;
    linkQueue = st.pendingLinks;
    droppedLog = st.dropped;
    booksSince = st.booksSince;
    booksSeen = st.booksSeen;
    jobs = st.jobs;
    pendingCards = st.pendingCards;
    cardTouched = [];
    lastWritten = { cursor: st.cursor, mode: st.mode, pending: st.pending, resyncs: st.resyncs, lastReadAt: st.lastReadAt };
    const snap = await extractor.state({ jobId });
    if (!snap?.runId) return { ok: false, jobId, reason: 'no checkpoint for this job: it never reached the model, so there is nothing to resume (sharing the link runs it)' };
    const next = Array.isArray(snap.next) ? [...snap.next] : [];
    if (next.length === 0) return { ok: false, jobId, runId: snap.runId, reason: 'this job already finished: there is nothing to resume' };
    if (next.length !== 1 || next[0] !== 'publish') {
      return { ok: false, jobId, runId: snap.runId, reason: `this job's checkpoint is before the model's answers (next: ${next.join(', ')}): resuming it would ask the model again, which a hand resume never does` };
    }
    const queued = st.pending.find((p) => p.jobId === jobId) ?? null;
    const gaveUp = st.dropped.find((d) => d.jobId === jobId) ?? null;
    const url = queued?.url ?? gaveUp?.url ?? snap.values?.source?.url ?? null;
    // Pre-slice-2 pending/dropped jobs carry no stored mode: finish the extraction with no card, never a guessed teach.
    const storedMode = queued?.mode === 'teach' || queued?.mode === 'visual' || queued?.mode === 'graph' ? queued.mode : null;
    const ask = { mode: storedMode, visuals: storedMode === 'visual',
      ...(queued?.command !== undefined ? { command: queued.command } : {}),
      provenance: queued?.provenance ?? { kind: 'hand-resume', jobId } };
    await tell({ kind: 'start', url, modelKey, jobId, resumed: true, ...(ask.mode ? { mode: ask.mode } : {}), ...(ask.command !== undefined ? { command: ask.command } : {}), provenance: ask.provenance });
    let r;
    try { r = await extractor.resume({ jobId }); } catch (e) {
      const reason = `hand resume: ${e?.message ?? e}`;
      await tell({ kind: 'fail', url, reason, retry: false });
      return withReports({ ok: false, jobId, url, runId: snap.runId, reason });
    }
    const baseId = jobIdFor(url);
    const cardWork = setRunRecord(baseId, url, jobId, r, ask, { chars: queued?.chars ?? null, rerunOf: queued?.rerunOf ?? null });
    if (cardWork) pendingCards = [...pendingCards, cardWork];
    droppedLog = droppedLog.map((d) => (d.jobId === jobId ? { ...d, resumedAt: now(), runId: r.runId } : d));
    writeState({ cursor: st.cursor, mode: st.mode, pending: st.pending.filter((p) => p.jobId !== jobId), resyncs: st.resyncs, lastReadAt: st.lastReadAt });
    const linked = await finished(url, r, queued?.chars ?? null, { ask, cardWork, baseId });
    writeState({ cursor: st.cursor, mode: st.mode, pending: st.pending.filter((p) => p.jobId !== jobId), resyncs: st.resyncs, lastReadAt: st.lastReadAt });
    return withReports({ ok: true, jobId, url, runId: r.runId, outcome: r.outcome, published: r.published.length, rejected: r.rejected.length, ...linked });
  }

  return { tick, readState, resumeByHand };
}
