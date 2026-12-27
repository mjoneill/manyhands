/**
 * #1862 — an extraction run reports itself in the room, so a person can watch it happen and see what it wrote.
 *
 * Two posts per run, never a stream: one when a job starts on a source, one when it ends. The end post says what was
 * written BY TYPE (assertions, distinct concepts, each assertion type, each predicate, rejections by reason), shows a
 * few assertions as edges (subject —predicate→ object), names the run, and gives the graph query that opens exactly
 * that run's assertions. A job that fails gets one post naming the reason and whether it will be retried.
 *
 * Pure text here; the caller posts it. createAnnouncer wraps a `post(body)` so that a report can NEVER fail a job: a
 * post that throws comes back as { ok:false, error }, and the caller counts it.
 *
 * #1852 (supply): the extractor links each run it publishes to our cards (core/knowledge-linking-supply.mjs), and the end
 * post is where a person first sees that. It shows the few strongest proposed links, counts the rest, and points at the
 * run's readable page. A run whose links could not be made says so, with the reason.
 */
import { unreadLine } from './knowledge-unread-images.mjs';
import { withheldReason } from './knowledge-extraction-withheld.mjs';
import { conceptIri } from './knowledge-extraction.mjs';
import { DEFAULT_TEACHING_AUDIENCE, EXTRACT_COMMAND, VALID_FORMS, VISUAL_ITEMS_TEXT, teachingAudienceText } from './extract-command.mjs';
import { provenanceLabel, readingPath } from './extraction-card.mjs';

const SHOWN = 5;
const RS = 'https://scrumboard.local/ns#';

/**
 * The graph_query that opens one run's assertions, with the triple each one quotes UNPACKED into ?s ?p ?o: a triple
 * term in a result column is a 400 on the executor today (#1846), so the query never returns one.
 */
export function ofRunQuery(runId) {
  return `SELECT ?a ?type ?s ?p ?o ?proposed ?passage WHERE { ?a <${RS}ofRun> <${runId}> ; a <${RS}Assertion> ; `
    + `<http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies> ?t . BIND(SUBJECT(?t) AS ?s) BIND(PREDICATE(?t) AS ?p) BIND(OBJECT(?t) AS ?o) `
    + `OPTIONAL { ?a <${RS}assertionType> ?type } OPTIONAL { ?a <${RS}proposedPredicate> ?proposed } OPTIONAL { ?a <${RS}expressedIn> ?passage } }`;
}

const tally = (xs) => {
  const m = new Map();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
};
const fmt = (pairs) => pairs.map(([k, n]) => `${k} ${n}`).join(', ');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function conceptCount(published) {
  const iris = new Set();
  for (const a of published) for (const name of [a.subject, a.object]) {
    if (typeof name !== 'string' || !name.trim()) continue;
    try { iris.add(conceptIri(name)); } catch { /* a nameless concept is not counted */ }
  }
  return iris.size;
}

const VERBS_SHOWN = 3;
/**
 * Count by the predicate actually WRITTEN; a proposed verb is summarised under it, never listed one per entry. On the
 * McKinsey PDF (2026-11-09) all 32 assertions were scrum:relatedTo with 32 different proposals, and listing each one
 * buried the edges. The verbs still appear on the edge lines.
 */
function byPredicate(published) {
  return tally(published.map((a) => a.predicate)).map(([p, n]) => {
    const verbs = published.filter((a) => a.predicate === p && a.proposedPredicate).map((a) => a.proposedPredicate);
    if (!verbs.length) return `${p} ${n}`;
    const distinct = tally(verbs).map(([v]) => v);
    const shown = distinct.slice(0, VERBS_SHOWN).join(', ') + (distinct.length > VERBS_SHOWN ? ', …' : '');
    return `${p} ${n} (${plural(verbs.length, 'proposed verb')}, ${distinct.length} distinct: ${shown})`;
  }).join(', ');
}

/** #2374 slice 2 — the mode as a reader should see it, and the provenance of an ask (never an invented command). */
export function modeLabel(mode) {
  if (mode === 'graph') return 'graph only, as asked';
  if (mode === 'visual') return `teach plus ${VISUAL_ITEMS_TEXT}`;
  if (mode === 'teach') return 'teach';
  return String(mode ?? '');
}
export function startBody({ url, modelKey, jobId, resumed = false, mode = null, command = null, provenance = null, modelNote = null }) {
  const lines = [`🧪 extraction ${resumed ? 'resuming' : 'started'}: ${url}`, `model ${modelKey} · job ${jobId}${resumed ? ' (from its last checkpoint: the model is not asked again)' : ''} (#1862)`];
  if (typeof modelNote === 'string' && modelNote) lines.push(modelNote);   // #2713: which model is tried first, and its backup
  if (mode) lines.push(`mode: ${modeLabel(mode)}`);
  if (command !== null && command !== undefined) lines.push(`typed command: ${command}`);
  else if (provenance) lines.push(`requested via: ${provenanceLabel(provenance)}`);
  return lines.join('\n');
}

const LINKS_SHOWN = 3;
const TITLE_MAX = 60;
const GIST_MAX = 160;
const REASON_MAX = 200;
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const cut = (s, max) => { const t = oneLine(s); return t.length > max ? `${t.slice(0, max).trimEnd()}…` : t; };

/**
 * #1852 — the "may bear on" lines for one run, from what the linking step returned (null: the run was not linked, add nothing).
 * A card is shown once, by its strongest link, and the claim is shown by its GIST: the subject—verb→object triple is already
 * on the edge lines, and it is the gist that was searched. The total is always stated, so three lines never read as "three
 * links". Zero is said with the threshold and the number of claims searched, and a run that could not be linked says "not
 * made" with its reason: "no link" must never be able to mean "never searched" (#1851).
 */
function linkLines(links, runId = null) {
  if (!links || typeof links !== 'object') return [];
  if (links.made !== true) {
    const why = cut(links.reason, REASON_MAX) || 'no reason given';
    // A refusal the tick will try again says so: the links are not made YET. One nobody will retry (a named file has no
    // tick) says how to make them by hand. A refused config stays as it was: it does not fix itself, and it names the file.
    if (links.retry) return [`links: not made yet (${why}); the next ticks retry, up to ${links.retry.max} tries`];
    if (links.retryable === true && runId) return [`links: not made (${why}); make them with ${byHand(runId, links.minScore)}`];
    return [`links: not made (${why})`];
  }
  const all = Array.isArray(links.links) ? links.links : [];
  // #2412 — a run that could not search every claim says how many it missed and how to finish, so "none matched" can never
  // be read off a run that did not look at everything
  const missed = Number.isInteger(links.unsearched) && links.unsearched > 0 ? links.unsearched : 0;
  const finishWith = links.retry ? `; the next ticks retry, up to ${links.retry.max} tries` : runId ? `; finish them with ${byHand(runId, links.minScore)} (it skips links that exist)` : '';
  const missedLine = missed ? [`${plural(missed, 'claim')} ${missed === 1 ? 'was' : 'were'} not searched (${cut(links.unsearchedReason, REASON_MAX) || 'no reason given'})${finishWith}`] : [];
  if (all.length === 0) {
    const at = `at or above ${links.minScore}`;
    if (links.skipped > 0) return [`links: no new ones; ${plural(links.skipped, 'match', 'matches')} ${at} already had a link (proposed, confirmed or dismissed)`, ...missedLine];
    if (missed) return [`links: none of the ${plural((links.assertions ?? 0) - missed, 'searched claim')} matched a card ${at}`, ...missedLine];
    return [`links: none of the ${plural(links.assertions ?? 0, 'claim')} matched a card ${at} (every claim was searched)`];
  }
  const out = [];
  const cards = new Set();
  for (const l of [...all].sort((a, b) => b.score - a.score)) {
    if (cards.has(l.card)) continue;
    cards.add(l.card);
    if (out.length >= LINKS_SHOWN) continue;   // keep counting the cards; show only the first few
    const what = [l.shortId != null ? `#${l.shortId}` : '', cut(l.title, TITLE_MAX)].filter(Boolean).join(' ');
    out.push(`🔗 may bear on ${what || 'a card'}: "${cut(l.gist, GIST_MAX)}"`);
  }
  out.push(`${plural(all.length, 'proposed link')} to ${plural(cards.size, 'card')} (machine guesses; answer them with link_decide)`);
  return [...out, ...missedLine];
}

/**
 * #1852 — where a person reads the run: a page on this board, named by the last segment of the run IRI. It is a PATH, as
 * plain text: the commons renders bold, italic, lists and #NNN card links and nothing else (core/render.mjs), and nothing in
 * the code knows the board's public address, so there is no form of this that would be a link there today.
 */
/** The command that links one run by hand. The threshold is named when the linker got far enough to read it. */
const byHand = (runId, minScore) => `scripts/link-run.mjs --run ${runId}${typeof minScore === 'number' ? ` --min-score ${minScore}` : ''}`;

/**
 * #1852 — the follow-up for a run whose first linking attempt was refused and whose retry got an answer: what the finish
 * post would have carried (the link lines, the total, the page), headed by the source so a reader knows which run it is.
 */
export function linksBody({ url, runId, links, tries, max }) {
  return [`🔗 links, on try ${tries} of ${max}: ${url}`, ...linkLines(links, runId), ...(runId ? [`read it on the board: ${readingPath(runId)}`] : []), '(#1852)'].join('\n');
}

/**
 * #1852 — the one line when the last try was refused too. `unfinished` is a tick that died INSIDE its last try: the links
 * are written in one update, so they are either all there or not at all, and this line must not claim to know which.
 */
export function linksGaveUpBody({ url, runId, reason, tries, minScore, unfinished = false }) {
  if (unfinished) return `⚠️ links not confirmed after ${tries} tries: ${url} (try ${tries} did not finish, so its links may already be written); make sure by hand: ${byHand(runId, minScore)} (it skips links that exist) (#1852)`;
  return `⚠️ links not made after ${tries} tries: ${url} (${cut(reason, REASON_MAX) || 'no reason given'}); make them by hand: ${byHand(runId, minScore)} (#1852)`;
}

/**
 * #2265 — how much was read beside how much was written, so a thin read shows: "read 148,815 characters, 212 claims".
 * A count that was not recorded (a run resumed from a record written before #2265) is said so, never shown as 0.
 */
export function readLine(chars, claims) {
  const k = plural(claims, 'claim');
  return Number.isInteger(chars) && chars >= 0 ? `read ${plural(chars, 'character').replace(/^\d+/, (n) => Number(n).toLocaleString('en-US'))}, ${k}` : `${k} (characters read: not recorded)`;
}

/**
 * #2646 — "extraction finished" reads as "you can ask about this now", and after the quick reading alone it isn't: on
 * 2026-12-25, 13 documents and 208 questions, what `/extract` saves showed a full answer's sentences for 91, against 151
 * once a full reading was added (68280984 on #2580). `fullReading` is what the check found: false (only the quick
 * reading), true (a full reading exists; no line), null (it couldn't tell, said so). Absent means nobody asked: no line.
 */
export const QUICK_READING_LINE = 'This was the quick reading only: plain questions about it will still miss parts of the document. (#2646)';
export const READING_UNKNOWN_LINE = "I couldn't check whether this document has had a full reading, so plain questions may still miss parts of it. (#2646)";

const RS_NS = 'https://scrumboard.local/ns#';
/**
 * #2646 — has the document this run read had a full reading? Its source (the run's prov:used under /source/), a
 * concept-consolidation run that used the same source, and a sentence (skos:note) of that run that still reifies: a
 * withdrawn one moves to scrum:withdrawnReifies, so an undone full reading does not count. Bound by the run, so it is a
 * few-row lookup, not a scan.
 */
export function fullReadingQuery(runId) {
  if (typeof runId !== 'string' || !/^https?:\/\/[^\s<>"{}|\\^`]+$/.test(runId)) throw new Error(`fullReadingQuery needs a run IRI, got ${JSON.stringify(runId)}`);
  return `ASK { <${runId}> <http://www.w3.org/ns/prov#used> ?src . FILTER(STRSTARTS(STR(?src), "https://scrumboard.local/source/")) `
    + `?c <http://www.w3.org/ns/prov#used> ?src ; <${RS_NS}op> "concept-consolidation" . `
    + `?a <${RS_NS}ofRun> ?c ; <http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies> ?t . `
    + 'FILTER(PREDICATE(?t) = <http://www.w3.org/2004/02/skos/core#note>) }';
}
/** #2646 — the check, over a graph client's ask ({ ok, boolean }): true, false, or null when the graph didn't answer. */
export function fullReadingCheck(graphClient) {
  return async (runId) => {
    const r = await graphClient.ask(fullReadingQuery(runId));
    return r?.ok === true && typeof r.boolean === 'boolean' ? r.boolean : null;
  };
}

export function finishBody({ url, result, links = null, chars = null, card = null, cardFailure = null, mode = null, command = null, provenance = null, visuals = false, reused = false, teachingAudience = DEFAULT_TEACHING_AUDIENCE, fullReading = undefined }) {
  const published = Array.isArray(result?.published) ? result.published : [];
  const rejected = Array.isArray(result?.rejected) ? result.rejected : [];
  const outcome = result?.outcome ?? 'unknown';
  const lines = [];
  lines.push(`${published.length ? '✅' : '⚠️'} extraction finished (${outcome}): ${url}`);
  if (published.length && fullReading === false) lines.push(QUICK_READING_LINE);   // #2646
  else if (published.length && fullReading === null) lines.push(READING_UNKNOWN_LINE);
  lines.push(readLine(chars, published.length));
  const unread = unreadLine(result?.unreadImages);   // #2486
  if (unread) lines.push(unread);
  if (published.length) {
    const withEdges = published.filter((a) => a.subject && a.object);
    lines.push(`wrote ${plural(published.length, 'assertion')} about ${plural(conceptCount(published), 'concept')}`
      + ` · by type: ${fmt(tally(published.map((a) => a.type ?? 'untyped')))}`
      + ` · by predicate: ${byPredicate(published)}`);
    if (withEdges.length) {
      for (const a of withEdges.slice(0, SHOWN)) lines.push(`  ${a.subject} —${a.predicate}→ ${a.object} (${a.type ?? 'untyped'}, ${a.proposedPredicate ? `proposed ${a.proposedPredicate}, ` : ''}${Number.isInteger(a.page) ? `page ${a.page}, ` : ''}${typeof a.section === 'string' && a.section ? `§ ${a.section}, ` : ''}block ${a.block})`);   // #1854: a file's claim names its page; #1961: a .docx's, its section
      if (withEdges.length > SHOWN) lines.push(`  …and ${withEdges.length - SHOWN} more`);
    }
  } else {
    lines.push('nothing was written to the graph.');
  }
  if (rejected.length) lines.push(`${rejected.length} rejected: ${fmt(tally(rejected.map((r) => r.reason ?? 'unknown')))}`);
  const c = result?.counters;
  if (c && typeof c === 'object') {
    const proposals = Number.isInteger(result?.proposals) ? `${result.proposals} proposed · ` : '';
    // #2297: { asked, fixed, notAsked }; a checkpoint from before it carries the plain count of calls
    const rp = result?.repairs;
    const repairs = Number.isInteger(rp) ? rp
      : rp && Number.isInteger(rp.asked) ? `${rp.asked} asked, ${rp.fixed ?? 0} fixed${rp.notAsked ? `, ${rp.notAsked} not asked` : ''}` : 'not counted';
    // #1867: the main call's finish reason, when the provider gave one ("stop" = the model finished on its own)
    const finish = typeof result?.stopReason === 'string' ? ` · model finished: ${result.stopReason}` : '';
    lines.push(`${proposals}span repairs ${repairs} · span inventions ${c.spanInventions ?? 0} · provider failures ${c.providerFailures ?? 0}${finish}`);
  }
  const ml = modelsLine(result?.models);   // #2713
  if (ml) lines.push(ml);
  // #2291: the pages the first reading left unclaimed, what a second look found, and what it judged empty. Shown only when
  // there was something to look at, so a short source's post is unchanged.
  const g = result?.gaps;
  if (g && typeof g === 'object' && Number.isInteger(g.found) && g.found > 0) {
    const empty = Array.isArray(g.emptyByJudgment) ? g.emptyByJudgment.length : 0;
    // the ranges, so a reader can open the blocks and tell "rightly empty" from "missed" (review 8620eb9c)
    const ranges = empty ? ` (blocks ${g.emptyByJudgment.slice(0, 6).map((e) => `${e.from}–${e.to - 1}`).join(', ')}${empty > 6 ? `, …${empty - 6} more` : ''})` : '';
    lines.push(`second look at ${plural(g.found, 'unclaimed stretch', 'unclaimed stretches')}: ${g.filled ?? 0} gave claims · ${empty} read and judged empty${ranges}`
      + `${g.failed ? ` · ${g.failed} failed` : ''}${g.capped ? ` · ⚠️ ${g.capped}` : ''}`);
  }
  // #1870: the warning keys on the same verdict the failure count used, so a MISSING finish reason (finished:false) is
  // called out too, not left as an unexplained "provider failures 1".
  const unfinished = result?.finished === false || (typeof result?.stopReason === 'string' && result.stopReason !== 'stop');
  if (unfinished) {
    const why = typeof result?.stopReason === 'string' ? `"${result.stopReason}"` : 'no finish reason';
    lines.push(`⚠️ the model's answer did not finish (${why}), so none of it was used. This is not "the source had nothing more to say".`);
  }
  lines.push(...linkLines(links, result?.runId ?? null));
  if (reused) lines.push(`reused the successful run${result?.runId ? ` ${result.runId}` : ''}; no new fetch or extraction.`);
  if (mode === 'graph') lines.push('graph only, as asked: no research card was created.');
  else if (mode === 'teach' || mode === 'visual') {
    const who = teachingAudienceText(teachingAudience);
    lines.push(`teaching: concept-first teaching for ${who}${mode === 'visual' ? ` plus ${VISUAL_ITEMS_TEXT}` : ''}`);
    if (visuals || mode === 'visual') lines.push(`requested visuals: ${VISUAL_ITEMS_TEXT}`);
    if (card) lines.push(`research card: #${card.shortId} (Planned${card.replayed ? ', existing card reused' : ', created'})`);
    else if (cardFailure) lines.push(`research card: not created (${cardFailure.reason})`);
    else if (result?.outcome === 'failed') lines.push('research card: none (no card on a failed run)');
  }
  if (command !== null && command !== undefined) lines.push(`typed command: ${command}`);
  else if (provenance) lines.push(`requested via: ${provenanceLabel(provenance)}`);
  if (result?.runId) {
    lines.push(`run ${result.runId}`);
    lines.push(`open it with graph_query: ${ofRunQuery(result.runId)}`);
    if (links) lines.push(`read it on the board: ${readingPath(result.runId)}`);
  }
  lines.push('(#1862)');
  return lines.join('\n');
}

/** `retryHow` says how a retry happens when it is not the tick (a file is resumed only by running it again, #1854). */
/**
 * #2713 — the model that actually read the document, from the calls this run made (core/extract-backup-model.mjs), and in
 * plain words why any model that never answered failed. Nothing for a run whose client keeps no call log.
 */
export function modelsLine(models) {
  if (!models || typeof models !== 'object') return null;
  const answered = Array.isArray(models.answered) ? models.answered : [];
  const failed = Array.isArray(models.failed) ? models.failed : [];
  const why = (f) => `${f.key}: ${f.why}`;
  if (!answered.length && !failed.length) return null;
  if (!answered.length) return `no model answered. ${failed.length > 1 ? 'Both failed' : 'It failed'}: ${failed.map(why).join('; ')}.`;
  const read = `read by ${answered.join(' and ')}`;
  return failed.length ? `${read} (${failed.map(why).join('; ')})` : read;
}

export function failBody({ url, reason, retry = false, retryHow = null }) {
  // #2292 — an honest "I can't get this" is not a failure, and sharing it again cannot help: say so, in the owner's own
  // phrasing (12-07), and name the route that works: since #2296, /extract reads an attached file.
  const withheld = retry ? null : withheldReason(reason);
  if (withheld) return `🚫 ${url}\nI'm sorry, I can't get this resource with my tools (${withheld}). Sharing it again won't help. If you have the file, attach it to a new post that starts with ${EXTRACT_COMMAND} and I'll read it.\n(detail: ${String(reason).trim()}) (#1862, #2292)`;
  const pending = `still pending: ${retryHow || 'the next tick resumes it from its checkpoint'}.`;
  return `❌ extraction failed: ${url}\n${reason}\n${retry ? pending : 'not retried until someone shares it again.'} (#1862)`;
}

/** #2374 slice 2 — one reply for a refused command or `--open`: the reason and the valid forms, nothing fetched or run. */
export function noticeBody({ url = null, reason = 'not run', forms = VALID_FORMS, kindDetail = null }) {
  // #2644 — a file that can't be read, beside a link that IS being tried, is not a refusal: heading it "not started"
  // told the sharer the link had failed too (12-25). Say what is still happening, and leave out the forms.
  if (kindDetail === 'file-skipped') return [`⚠️ attached file not read${url ? `, still trying the link: ${url}` : ''}`, reason, '(#2296)'].join('\n');
  return [`⚠️ extraction not started${url ? `: ${url}` : ''}`, reason, forms, '(#2374)'].join('\n');
}

/** #2296 slice 2 review — a plain note about work that WAS done (a file read, or already read): never headed "not started". */
export function noteBody({ reason = '' }) {
  return [`📄 ${reason}`, '(#2296)'].join('\n');
}

const BODIES = { start: startBody, finish: finishBody, fail: failBody, links: linksBody, 'links-gave-up': linksGaveUpBody, notice: noticeBody, note: noteBody };

/** Wrap a `post(body)` so that reporting never fails a job: every outcome is RETURNED, nothing is thrown. */
export function createAnnouncer({ post, fullReading = null, fullReadingTimeoutMs = 5000, modelNote = null }) {
  if (typeof post !== 'function') throw new Error('createAnnouncer needs post(body)');
  // #2646 — a finish post asks whether its document has had a full reading. Whatever the check does (throws, hangs, answers
  // junk, or the run has no id), the post still goes out, saying it couldn't tell: the check never holds a report back.
  const askFull = async (runId) => {
    if (typeof runId !== 'string' || !runId) return null;
    let timer;
    try {
      const r = await Promise.race([fullReading(runId), new Promise((res) => { timer = setTimeout(() => res(null), fullReadingTimeoutMs); })]);
      return typeof r === 'boolean' ? r : null;
    } catch { return null; } finally { clearTimeout(timer); }
  };
  return async function announce(event) {
    const make = BODIES[event?.kind];
    if (!make) return { ok: false, error: `unknown report kind ${JSON.stringify(event?.kind)}` };
    if (event.kind === 'finish' && typeof fullReading === 'function') event = { ...event, fullReading: await askFull(event.result?.runId) };
    if (event.kind === 'start' && typeof modelNote === 'function') { try { event = { ...event, modelNote: modelNote() }; } catch { /* the post goes out without it */ } }   // #2713
    let body;
    try { body = make(event); } catch (e) { return { ok: false, error: `format: ${e?.message ?? e}` }; }
    try { const r = await post(body); return { ok: true, id: r?.id ?? null }; } catch (e) { return { ok: false, error: String(e?.message ?? e) }; }
  };
}
