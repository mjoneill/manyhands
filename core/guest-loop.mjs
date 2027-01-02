/**
 * core/guest-loop.mjs — #1201 THE LOOP, slice 1: GUEST-ONCE.
 *
 * "The API is the easy part; something must WAKE the agent, hand it context,
 * call the model, and post the reply — THE WORK." (#650). Every existing seat's
 * harness is a private copy of this loop. This is the shared one, in its
 * smallest honest form: no daemon, no session.
 *
 *   wake      an @-mention of the agent's seat key in the commons
 *   context   BOUNDED — the mention itself plus a short window of what changed
 *             (#643's changes_since), never board_status's unbounded payload
 *             (#644). `contextPolicy: "artifact-only"` hands NO thread at all.
 *   call      ONE model call through #1198's adapter — the only function in
 *             manyhands that talks to a model.
 *   post      one commons post, attributed to the agent's seat key.
 *   ledger    one row per call: agent, model, provider, tokens, stop reason,
 *             latency, what context was handed, the wake it answered, the post
 *             it produced. ⚠️ PRE-LEDGER: #1202's scrum:ModelCall node is not
 *             built; this row is a JSONL line beside the board's other state
 *             files, marked as such, the first migration candidate when P6
 *             lands — never retroactively claimed as graph-native.
 *
 * Rails:
 *   - the agent never answers ITSELF: its own posts are not wakes.
 *   - a model failure produces NO post and one ledger row saying why. Half a
 *     reply attributed to a seat is worse than silence.
 *   - every write carries the agent's seat key as author/by (#1193: omit it
 *     and the event is actor:null forever).
 *   - mentions are found by the agent's own scan of the body text, because the
 *     board's `mentions` field only recognises ROSTER seats and a guest is not
 *     on the roster until P4 exists (restart-to-invite is the constraint this
 *     slice proves the loop under).
 */
import { scrubErrorText } from './secret-shapes.mjs';   // #2749 — one implementation shared with server.js
import { guestNotesLookup } from './memory-assemble.mjs';
import { openGoalsText } from './goal-command.mjs';   // #2448
import { planHoldFromError, downHold, modelProvider } from './plan-hold.mjs';   // #2688, #2753
import { backupDecision, primaryDue, PRIVATE_RETRY_MS, toBackupLine, backFromBackupLine, usableBackup, backupPlaceError, backupStart, busyStep, busyKeys, BUSY_KEPT } from './backup-model.mjs';   // #2695, #2716
import { leavesPrivate } from './backup-switch.mjs';   // #2853
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runToolLoop } from './tool-loop.mjs';
import { noteMark } from './note-mark.mjs';   // #2511 — a note naming an unchecked card is kept and marked
import { stripToolCallMarkup } from './tool-call-markup.mjs';   // #2631
import { classifyStatus, opencodeSessionId, isOpencodeGoModel } from './model-adapter.mjs';   // #2169 — which refusals are final, one policy with the adapter's; #2385 — stable per-wake session, Go only
import { readWithheldState, writePending, clearPending, preservePending, handBackFromState, defaultWithheldStatePath, isBareDecline } from './withheld-state.mjs';   // #1428 — private per-seat withheld recovery
import { appendWithheldLog } from './withheld-log.mjs';   // #1952 — bounded per-seat local record of every withheld reply
import { stripCode } from './people.mjs';   // #1954 — the fallback regex ignores code, like the board's extractor
import { effectiveWakeOn } from './wake-rules.mjs';   // #1346, moved for #2308
import { formatAttachmentNote } from './attachment-note.mjs';   // #2615
import { changesCutLine, chatSettings, chatWindow, estimateTokens, keepTotals, lookupShareOf, newsRows, refusedFields, refusedText, toldOf, toldPostIds, wordsOf, oneLine, WHOSE_WORDS } from './guest-chat.mjs';   // #2653, #2672, #2705, #2657, #2755
import { cutsBlock } from './cut-entries.mjs';   // #1438

/**
 * #1294 — add two usage blocks, keeping NULL when neither reported anything.
 * A zero would price the wake as free and be indistinguishable from a call
 * that genuinely cost nothing: an unmeasured zero is not a value.
 */
function sumUsage(a, b) {
  if (!a && !b) return null;
  const out = {};
  for (const k of ['promptTokens', 'completionTokens', 'reasoningTokens', 'cachedPromptTokens']) {
    // ⛔ #1296 — an explicit null must not become a measured zero here either:
    // `Number(null)` is 0 and passes a finiteness test, so adding two honest
    // silences would manufacture a number.
    //
    // ⚠️ HONESTLY LABELLED: this guard is UNREACHABLE TODAY and its mutation
    // SURVIVES. Both call sites sit behind `useTools`, so both operands come
    // from runToolLoop, which now omits an unreported category entirely rather
    // than nulling it — the absent key arrives as undefined, which the old
    // numeric test already handled. It is kept because the asymmetry it guards
    // is a property of the ADAPTERS (they null what they cannot count), and the
    // day a non-tool result reaches here that null would be billed as a zero.
    // Not presented as tested; a reader should not infer coverage from its
    // presence.
    const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
    const x = num(a?.[k]); const y = num(b?.[k]);
    if (x != null || y != null) out[k] = (x ?? 0) + (y ?? 0);
  }
  return Object.keys(out).length ? out : null;
}
const CUT_RETRY_MESSAGE = 'Your answer was cut off because it ran too long, so nobody saw it. Answer again in a few sentences.';
const CUT_NOTICE_LINE = '⚠️ Your last answer was cut off because it ran too long and nobody saw it.';
const CUT_TIME_NOTICE_LINE = '⚠️ Your last answer ran out of time and nobody saw it.';
/** #2677 — the one retry after a length cut gets at most this long (the runner's clock may give it less). */
export const CUT_RETRY_TIMEOUT_MS = 180_000;
const isCutLengthError = (e) => Boolean(e && e.name === 'ModelAssertionError' && e.assertion === 'stopReason' && e.stopReason === 'length');
const isNoTimeLeftError = (e) => Boolean(e && e.name === 'TimeoutError' && /this run has no time left for another model call/.test(String(e?.message ?? '')));
const isModelTimeoutError = (e) => Boolean(e && e.name === 'TimeoutError' && e.code === 'MODEL_TIMEOUT');
import { toolsFor, BOARD_TOOLS, DESK_SOFT_BYTES, DESK_HARD_BYTES } from './board-tools.mjs';
import { unbackedLookupClaims, lookupClaimNote, announcedLookup, performOrDeclineNudge } from './lookup-claim.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function ledgerFilePath() {
  return process.env.SCRUM_MODEL_LEDGER_FILE || path.join(__dirname, '..', 'model-calls.jsonl');
}

// #1411 slice 2 — THE PAIR CAP. Rule 1 ("a resident's post naming only
// residents wakes nobody") stopped the 00:41Z loop and was retired the same
// day: the owner, 21:56Z — limiting agents' ability to speak is not core
// architecture; the limit is per-seat tuning (decision 40daaa38). So: agents
// may address agents. What is bounded is the PRICE — each resident wake is a
// paid model call with no human in the loop — and the bound is a number:
// reply-wakes a PAIR of residents may spend on each other per hour. Inside the
// cap a resident's post naming another resident wakes her exactly as a human's
// would; at the cap it does not, until the hour slides or a human / terminal
// seat names her (their posts are never capped). Cap 0 is rule 1 exactly.
export const DEFAULT_PAIR_CAP_PER_HOUR = 3;
const HOUR_MS = 3600_000;
const lc = (x) => String(x || '').toLowerCase();
const mentionsOf = (m) => (Array.isArray(m.mentions) ? m.mentions.map(lc) : []);
/**
 * Pure. Resident-authored posts between the pair {a, b} inside the hour before
 * `before` (exclusive of the post at `before` itself): what the pair has already
 * spent. A post counts when one of the pair wrote it naming the other.
 */
export function pairSpend(messages, a, b, { residents, before, excludeId = null }) {
  const A = lc(a), B = lc(b);
  const from = new Date(Date.parse(before) - HOUR_MS).toISOString();
  return (messages || []).filter((m) => m && m.id !== excludeId && typeof m.createdAt === 'string'
    && m.createdAt > from && m.createdAt <= before
    && residents.has(lc(m.author))
    && ((lc(m.author) === A && mentionsOf(m).includes(B)) || (lc(m.author) === B && mentionsOf(m).includes(A)))).length;
}
/**
 * Pure. The resident-authored mentions of `seatKey` that the pair cap SUPPRESSES
 * — the caller says so once (guest-once.mjs) rather than silently not waking.
 */
export function pairCapSuppressed(messages = [], seatKey, { residents = null, perHour = DEFAULT_PAIR_CAP_PER_HOUR, sinceId = null, since = null, history = null } = {}) {
  const woken = new Set(findMentions(messages, seatKey, { residents, perHour, sinceId, since, history }).map((m) => m.id));
  const all = findMentions(messages, seatKey, { residents: null, sinceId, since });
  return all.filter((m) => !woken.has(m.id));
}

/** Pure. Commons messages that @-mention the seat and were not written by it. */
export const SYSTEM_AUTHOR = 'board';
export function findMentions(messages = [], seatKey, { sinceId = null, since = null, residents = null, perHour = DEFAULT_PAIR_CAP_PER_HOUR, history = null } = {}) {
  if (!seatKey) return [];
  // `history` is what the pair's spend is counted over — the last hour of the
  // commons — because `messages` is the runner's scan window, which starts at
  // the seat's LAST ANSWER: after one reply the window holds only newer posts,
  // and a spend counted over it reads 0 forever (the served test caught it:
  // eight posts where four were the cap). Absent ⇒ counted over `messages`.
  const spendRows = Array.isArray(history) ? history : messages;
  // `residents` is the set of seat keys with a runner (the agent records);
  // when the caller hands none, the cap is off and every mention wakes as
  // before. A resident-authored mention is capped against what its pair has
  // already spent in the hour before it; a non-resident's never is.
  const res = residents instanceof Set ? residents : (Array.isArray(residents) ? new Set(residents) : null);
  const cap = Number.isFinite(Number(perHour)) ? Math.max(0, Number(perHour)) : DEFAULT_PAIR_CAP_PER_HOUR;
  const capped = (m) => {
    if (!res || !res.size) return false;
    if (!res.has(lc(m.author))) return false;
    if (typeof m.createdAt !== 'string') return false;
    return pairSpend(spendRows, m.author, seatKey, { residents: res, before: m.createdAt, excludeId: m.id }) >= cap;
  };
  const re = new RegExp(`(^|[^A-Za-z0-9_])@${seatKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`, 'i');
  // #1410 — THE BOARD ALREADY RESOLVED THE MENTION; READ IT, DON'T RE-PARSE.
  // `POST /api/conversations` records `mentions: [<seat key>…]` with display
  // names canonicalised to keys (core/people.mjs: "@nell" → `guest`). This
  // runner re-parsed the body against the seat KEY alone, so a seat addressed
  // by its display name — three times on 2026-09-18 —
  // read `nothing to wake for (mention)` while the board's own row said
  // `mentions: ['guest']`. Two parsers, one name. The board's field wins; the
  // regex is only the fallback for a row that predates the field.
  const mentioned = (m) => (Array.isArray(m.mentions)
    ? m.mentions.some((k) => String(k).toLowerCase() === seatKey.toLowerCase())
    : re.test(stripCode(m.body)));
  const rows = (messages || []).filter((m) => m && typeof m.body === 'string'
    && String(m.author || '').toLowerCase() !== seatKey.toLowerCase()
    // #1237 — the board's own notices (claim/release/done lines carrying a card
    // title, tending whispers) are not someone talking to the seat, however
    // many handles the quoted title holds. Seen live: a release notice for a
    // card whose title named the seat woke it and it echoed the notice back.
    && String(m.author || '').toLowerCase() !== SYSTEM_AUTHOR
    && mentioned(m)
    && !capped(m)   // #1411 — the pair cap
    && (!since || (typeof m.createdAt === 'string' && m.createdAt > since)));
  if (!sinceId) return rows;
  const i = rows.findIndex((m) => m.id === sinceId);
  return i >= 0 ? rows.slice(i + 1) : rows;
}

/** Pure. The messages handed to the model for one wake. */
/**
 * #1226 — THE RESIDENT'S MEMORY PROTOCOL, in the prompt rather than in a tool
 * call: the adapter's protocols (ollama-native, mlx) have no tool channel, so
 * the agent's only way to write is in its reply. A trailing `REMEMBER: …`
 * line is stripped from the post and stored under the seat's own key in the
 * shared memory store; on the next wake the loop READS that store by owner
 * and hands it back. Nobody else hands it: not the mentioning human, not the
 * prompt author. That is the done-when's "without being handed it".
 *
 * `CLAIM: #N` is the same shape for standing in claims, honoured only when
 * `card_claim` is in the agent's tool grants (P3's data, not this loop's code).
 */
/**
 * #1240 — A CARD NUMBER MAY NOT BE REMEMBERED UNLESS A TOOL RETURNED THAT CARD.
 *
 * The chain this closes, from the rows: a seat with no tool channel answered
 * "card 73" to a question it could not look up, wrote that claim to memory, and
 * twenty seconds later a DIFFERENT wake with working tools was handed the line,
 * believed it, and used card_get to CONFIRM the number instead of to find the
 * answer. The tool was never wrong. Our own store supplied the false premise.
 *
 * So the narrow rule: a remembered line that names a card is a claim ABOUT THE
 * BOARD, and a claim about the board needs a row behind it from THIS wake.
 * Everything else — a time, an intention, a preference — is unaffected, because
 * this guard is about referents, not about truth in general.
 *
 * #2511 — the loop no longer refuses: it keeps the note and marks it (core/note-mark.mjs) with the cards
 * `unbackedCards` names. `provenanceRefusal` stays as the sentence for that set.
 *
 * @returns {string|null} the reason to refuse, or null to allow
 */
export function provenanceRefusal(line, hops = [], opts = {}) {
  const { unbacked, fetched } = provenanceOf(line, hops, opts);
  if (!unbacked.length) return null;
  return `refused: this line claims card ${unbacked.map((n) => `#${n}`).join(', ')} and no tool returned ${unbacked.length === 1 ? 'that card' : 'those cards'} on this wake. `
    + 'A remembered card number is a claim about the board, and a claim about the board with nothing behind it becomes a fact for every later wake. '
    + (fetched.size ? `Fetched this wake: ${[...fetched].map((n) => `#${n}`).join(', ')}.` : 'Nothing was fetched this wake.');
}

/** #2511 — the card numbers a line names that no tool returned on this wake. `deskCard`: the guest's desk, read whole
 *  on this wake (#2502), counts as returned; an unreadable desk passes nothing. */
export function unbackedCards(line, hops = [], opts = {}) { return provenanceOf(line, hops, opts).unbacked; }

function provenanceOf(line, hops = [], { deskCard = null } = {}) {
  const claimed = new Set();
  for (const m of String(line).matchAll(/#(\d{1,5})\b/g)) claimed.add(Number(m[1]));
  for (const m of String(line).matchAll(/\bcards?\s+#?(\d{1,5})\b/gi)) claimed.add(Number(m[1]));
  const fetched = new Set();
  if (!claimed.size) return { unbacked: [], fetched };
  if (Number.isInteger(deskCard)) fetched.add(deskCard);
  for (const h of hops) {
    if (!h || h.ok === false) continue;           // a refused or failed hop proves nothing
    const n = Number(h?.arguments?.shortId);
    if (Number.isFinite(n)) fetched.add(n);
    for (const id of (Array.isArray(h.returnedIds) ? h.returnedIds : [])) {
      const r = Number(id);
      if (Number.isFinite(r)) fetched.add(r);
    }
  }
  return { unbacked: [...claimed].filter((n) => !fetched.has(n)), fetched };
}

export const REMEMBER_RE = /^\s*REMEMBER:\s*(.+?)\s*$/;   // uppercase on purpose: prose "remember:" stays prose
export const CLAIM_RE = /^\s*CLAIM:\s*#?(\d+)\s*$/;
export function splitDirectives(text) {
  const remember = []; const claims = []; const keep = [];
  for (const line of String(text ?? '').split('\n')) {
    const m = line.match(REMEMBER_RE); const c = line.match(CLAIM_RE);
    if (m) remember.push(m[1]);
    else if (c) claims.push(Number(c[1]));
    else keep.push(line);
  }
  return { post: keep.join('\n').trim(), remember, claims };
}

// #1254 — PUBLISHING IS AN EXPLICIT ACT.
//
// While publishing is implicit, SILENCE requires emitting a token that means
// silence — which is an output, which enters the history, which becomes the
// template. Measured on one lane at n=30: 0 narrated non-replies
// in 14 turns before the first one, 14 in the 16 after it, with prompt,
// trailer and provider held constant. A seat's own last shape outranks its
// instructions, so the remedy cannot be another instruction ABOUT the output;
// it has to be a property OF the boundary.
//
// ⛔ BEGINS WITH, never contains. A marker quoted mid-sentence is prose about
// the marker — and the room has already produced that specimen: the guest seat
// copied `REPLY:` out of the commons' own discussion of this card before the
// gate existed anywhere near it.
export const PUBLISH_RE = /^\s*REPLY:\s*/i;
// #1428 — THE SENTINEL IS A LINE OF ITS OWN, NOT A PREFIX ON THE FILE.
//
// The old gate (`/^\s*NO_REPLY\b/i`, #1254) matched any answer that BEGAN with
// the token, including the narrated shape #528 documented — "NO_REPLY —
// nothing for me here." That was right for #1254's defect (seats mistook
// narration for the answer); it was wrong for what the card is now about. A
// resident's POSTED TEXT may discuss the token to teach another seat what it
// means, or to record that she considered it and chose not to use it. The
// token is a SHAPE on the page, not a prefix on the file.
//
// ⛔ FOUR THINGS THIS EXPLICITLY DOES NOT COUNT as a sentinel:
//   - inline in an ordinary sentence (prose about the token);
//   - inside an inline code span (backticks on one line);
//   - inside a fenced code block (``` or ~~~) or an indented code block;
//   - on a Markdown blockquote line (the seat is QUOTING the rule).
//
// The detector walks the text line by line, tracks fenced-block and
// blockquote context, strips inline code spans, and asks of every remaining
// non-code, non-quote line: is THIS line, in isolation, the token? A single
// match anywhere — leading, middle, or trailing — suppresses the post.
//
// `isStandaloneSentinelLine(line)` is the per-line primitive; exported
// because the rule is the contract and the contract is testable.
const STANDALONE_SENTINEL_RE = /^[ \t]*NO_REPLY[ \t]*$/i;
/** #1428 — a single line is a standalone sentinel iff it is exactly the
 *  token (case-insensitive) with only horizontal whitespace around it.
 *  Markdown context (code/quote) is the caller's responsibility — the
 *  publish-time gate inspects the WHOLE text with that context in hand.
 *  Exported for testing the rule in isolation. */
export function isStandaloneSentinelLine(line) {
  if (typeof line !== 'string') return false;
  return STANDALONE_SENTINEL_RE.test(line);
}

// Remove valid Markdown inline-code spans while preserving everything outside
// them. Delimiters may be one or more backticks; a matching run of the same
// length closes the span. Unclosed runs remain prose rather than hiding the
// rest of the line from the sentinel check.
function stripInlineCodeSpans(line) {
  let out = '';
  let cursor = 0;
  while (cursor < line.length) {
    if (line[cursor] !== '`') { out += line[cursor++]; continue; }
    let end = cursor + 1;
    while (line[end] === '`') end += 1;
    const delimiter = line.slice(cursor, end);
    const close = line.indexOf(delimiter, end);
    if (close < 0) { out += delimiter; cursor = end; continue; }
    out += ' ';
    cursor = close + delimiter.length;
  }
  return out;
}

/** #1428 — pure. Returns true iff `text` contains at least one line that is
 *  a standalone NO_REPLY sentinel AND that line is NOT inside a fenced code
 *  block (``` or ~~~), an indented code block (4+ leading spaces or a tab), a
 *  Markdown blockquote (line begins with `>`), or an inline code span.
 *
 *  Inline spans are removed with their matching backtick delimiter; fenced,
 *  indented, and quote context is tracked per line. */
export function textHasStandaloneSentinel(text) {
  if (text == null) return false;
  const raw = String(text);
  if (!raw) return false;
  const lines = raw.split('\n');
  let fence = null;          // current fenced-block marker: '`' or '~' or null
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.replace(/^[ \t]*/, '');
    // Fenced code: same marker (``` or ~~~) on a line of its own closes it.
    if (fence) {
      const fenceLine = trimmed.startsWith(fence.repeat(3));
      if (fenceLine) fence = null;
      continue;
    }
    const fenceOpen = trimmed.startsWith('```') || trimmed.startsWith('~~~');
    if (fenceOpen) { fence = trimmed.startsWith('```') ? '`' : '~'; continue; }
    // Indented code block: 4+ leading spaces or a leading tab.
    if (/^(?:    |\t)/.test(raw)) continue;
    // Inline code on the same line: strip matching backtick spans and ask of
    // what remains. A token outside a span still counts. Markdown blockquote
    // lines (`> ...`) need no special handling here: the standalone-sentinel
    // regex anchors on `[ \t]*NO_REPLY[ \t]*$`, so a leading `>` already
    // excludes the line — same shape as inline prose.
    const stripped = stripInlineCodeSpans(raw);
    if (isStandaloneSentinelLine(stripped)) return true;
  }
  return false;
}
// #1254 — EVERY line-initial marker comes off, not just the first.
//
// Found live on the first real wake after the deploy: a seat marked all three
// of its paragraphs, the leading marker was stripped, and the other two were
// PUBLISHED AS TEXT. This card exists because seats copy shapes out of the
// commons history — so a published marker seeds the template into the exact
// surface the card is about, and the fix becomes its own contagion vector.
// The same seat had already copied `REPLY:` off this room once, before the
// gate existed anywhere in its loop.
//
// ⚠️ The repeats are EVIDENCE of that copying, and stripping them silently
// would destroy the signal — so the count rides the ledger row instead, where
// an analyst looks, rather than the room, where it is noise AND a template.
// Strip the body; COUNT the markers.
//
// ⛔ Line-initial only. `REPLY:` inside a sentence is a seat talking ABOUT the
// rule and must survive verbatim, or the gate starts editing prose.
const MARKER_LINE = /^[ \t]*REPLY:[ \t]*/gim;
// #1351 — THE MARKER IS NO LONGER THE PRICE OF BEING HEARD. #1254 inverted the
// default here — nothing published unless it began with `REPLY:` — and the
// cost was measured on 2026-09-13 from this loop's own ledger: 27 of 375
// resident turns across two resident seats were generated and dropped
// as `no-marker`. Seven percent of everything they ever said, each one a wake
// that cost budget and hops and looked, from the room, exactly like a seat
// that never woke. The board owner ruled on #1347 (the same gate in the presence bridge):
// "I'd rather read your chain of thought than get nothing." The ruling was
// about the mechanism; this applies it where it was missed.
//
// #1428 — TWO TYPED EXCEPTIONS, narrowed:
//   - a standalone NO_REPLY line anywhere in the answer → a DECLINE. The
//     narrator "NO_REPLY — nothing for me here" was the right rule for the
//     defect #1254 inverted, and is the right rule to FORBID now: prose about
//     the token publishes. Inline, code, quote, fenced, indented — none of
//     those count. See isStandaloneSentinelLine / textHasStandaloneSentinel.
//   - leading REPLY: lines → STRIPPED, still counted (markerLines), not
//     required. A seat that keeps typing it is not punished.
//
// Narration that does not contain a qualifying sentinel publishes — and is
// visible, which is better than 7% silent loss.
export function splitPublishMarker(text) {
  const raw = String(text ?? '');
  const markerLines = (raw.match(MARKER_LINE) || []).length;
  const body = raw.replace(MARKER_LINE, '').trim();
  if (!body) return { publish: false, reason: markerLines ? 'empty-after-marker' : 'empty' };
  if (textHasStandaloneSentinel(body)) return { publish: false, reason: 'declined', markerLines };
  return { publish: true, body, markerLines };
}
/** #1351 — the name that says what it does now. Same decision. */
export const decidePublish = splitPublishMarker;

/**
 * #1372 — the outcome a channel drain writes on EVERY delivery it held, from
 * the turn's result. `published` when the seat posted, `declined` (reason:
 * explicit — the seat's own NO, never a batch artefact) when it said NO_REPLY,
 * `failed` otherwise. When the digest held MORE THAN ONE message and produced
 * ONE post, each `published` carries `reason: batch-ambiguous`: one post is not
 * N replies, and marking all N as plainly published would invent a per-message
 * reply relationship by omission. `modelCall` is the ledger row the turn wrote
 * (`scrum:ofModelCall` on the event); absent when there was no row — a halt
 * before the call, or a row that only reached the file.
 */
export function deliveryOutcome(r, deliveries) {
  const modelCall = r?.ledger?.ledgerId ? { modelCall: r.ledger.ledgerId } : {};
  if (r?.posted) return { state: 'published', ...(deliveries.length > 1 ? { reason: 'batch-ambiguous' } : {}), ...modelCall };
  if (r?.declined) return { state: 'declined', reason: 'explicit', ...modelCall };
  // #2661 review — a note saved with nothing said is the seat's choice, settled as it is by mention (shouldMarkAnswered):
  // handing it over again would tell the seat "you chose not to reply" about a message it is asked to answer.
  if (r?.reason === 'memory-only') return { state: 'declined', reason: 'memory-only', ...modelCall };
  // #2688, #2854 — the seat is on hold (its plan is used up, or its model is down): `model-held` is not a try (isOpenDelivery), so nothing is used up.
  if (r?.held) return { state: 'failed', reason: 'model-held', note: r?.reason ?? 'model-failed', ...modelCall };
  // #2169 — a refusal the provider will repeat is not retried: `fail-fast` makes the failure final (isOpenDelivery).
  if (r?.failFast) return { state: 'failed', reason: 'fail-fast', note: r?.reason ?? 'model-failed', ...modelCall };
  return { state: 'failed', note: r?.reason ?? 'halted', ...modelCall };
}

// #1346 — effectiveWakeOn lives in ./wake-rules.mjs (#2308: the board's wake nudge reads the same rule) and is
// re-exported here, so every existing importer of guest-loop keeps working.
export { effectiveWakeOn };

/** How a wake introduces itself to the model, by kind. */
/**
 * #1436 — the live DECISIONS that bind this seat. A ruling that is ABOUT the seat (its subject or actor),
 * or that constrains a role the seat holds, is a fact about the seat's own standing; carried only by the
 * change window it scrolls out within the hour, and on 2026-09-21 a resident re-lost her own settled role
 * four times, each correction a paid call.
 *
 * #2652 — a name in passing is not a rule for a seat, and a rename alias must not drag in rulings about a
 * different thing. So a match is only binding when:
 *   - a `constrains` tag is the seat's key/name/alias, or the key/name of the role it holds (whole tag, not a substring); or
 *   - the statement names the seat as the grammatical subject/actor ("Pips switches the build now", "Pips' seat
 *     gets...", "the resident seat (oldie)"), never when it is only listed, quoted, or noted as not responding.
 * Newest first, capped.
 */
const RULING_ABSENCE = /^(?:(?:did|does|has|have|had|is|are|was|were)\s+(?:not\s+)?(?:respond|responded|answer|answered|reply|replied|absent|out|silent|offline|quiet|unavailable)\b|never\s+(?:responded|answered|replied)\b|(?:didn['’]t|doesn['’]t|hasn['’]t|haven['’]t|hadn['’]t|isn['’]t|aren['’]t|wasn['’]t|weren['’]t)\s+(?:respond|responded|answer|answered|reply|replied)\b)/i;
// An alias (`guest`, old rename keys) is only accepted when the sentence gives it a predicate; a name may also be the
// subject of any verb (the sentence position is enough). The absence phrases above are never a binding rule.
const RULING_PREDICATE = /^(?:is|are|was|were|am|be|been|being|has|have|had|can|cannot|can['’]t|may|might|must|should|shall|will|would|does|do|did|don['’]t|doesn['’]t|didn['’]t|never|always|not|gets?|holds?|keeps?|stays?|remains?|switches?|opens?|reviews?|lands?|owns?|takes?|goes|go|leads?|assigned|serves?|deploys?|writes?|runs?|approves?|decides?|sets?|uses?|requires?|needs?|allows?|lets?|bans?|makes?|gives?)\b/i;
const normalizeRulingToken = (s) => String(s ?? '').toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
const escapeRulingRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function statementSubjectMentions(statement, needle, { alias = false } = {}) {
  const text = String(statement ?? '').replace(/"[^"]*"|“[^”]*”/g, ' ').toLowerCase().replace(/[-_]+/g, ' ');
  const n = normalizeRulingToken(needle);
  if (!n) return false;
  const re = new RegExp(`(?<![a-z0-9])@?${escapeRulingRe(n).replace(/ /g, '\\s+')}(?![a-z0-9])`, 'gi');
  for (const m of text.matchAll(re)) {
    const after = text.slice(m.index + m[0].length);
    const before = text.slice(0, m.index);
    // inside parentheses is a list/gloss, not a subject — except "the resident seat (otto)"
    const open = before.lastIndexOf('('); const close = before.lastIndexOf(')');
    if (open > close) {
      if (/(?:seat|key|agent|resident|guest)\s*\(\s*$/.test(before) && /^\s*\)/.test(after)) return true;
      continue;
    }
    const a = after.replace(/^\s+/, '');
    if (RULING_ABSENCE.test(a)) continue;                          // "Pips did not respond", "Pips was absent"
    if (!alias) {
      // Own name: binds wherever it stands, except as an item in a list that does not lead to a predicate:
      //   "Pips, Mira and Sizzle discussed the rota" (out), "Mira and Pips cannot deploy" (in).
      if (/^['’]s\b/.test(a)) return true;                          // Pips' seat...
      const btrim = before.replace(/\s+$/, '');
      const afterParen = a.replace(/^\([^)]*\)\s*/, '');
      const inList = /^(?:,|\band\b|\bor\b|\))/i.test(a) || /^(?:,|\band\b|\bor\b|\))/i.test(afterParen)
        || /(?:,|\b(?:and|or))$/i.test(btrim);
      if (inList) {
        // A list binds when it leads to a predicate; skip the list's other names and then look for one.
        const rest = afterParen.replace(/^(?:(?:and|or|,|nor)\s+@?[a-z0-9][a-z0-9 ]{0,30}?\s+)*/i, '');
        if (!RULING_PREDICATE.test(rest.replace(/^of\s+record\s+/i, ''))) continue;
      }
      return true;
    }
    // Alias stays strict: only at a clause start/coordinated subject with a predicate, never a noun modifier.
    const punct = [...before.matchAll(/[.;:\n,–—]/g)].at(-1);
    const conj = [...before.matchAll(/\b(?:and|or|but)\s+/g)].at(-1);
    const boundary = Math.max(punct?.index ?? -1, conj ? conj.index + conj[0].length - 1 : -1);
    const prefix = before.slice(boundary + 1).replace(/^[\s>*•-]+/, '');
    if (prefix !== '') continue;
    // A display name or role phrase can carry "of record" between subject and verb ("the Scrum Master of record is...").
    const pred = a.replace(/^of\s+record\s+/i, '').replace(/^(?:(?:guest|resident|seat)\s+)+/i, '');
    const rest = pred.replace(/^(?:(?:and|or|,)\s+@?[a-z0-9][a-z0-9 ]{0,30}?\s+)*/i, '');
    if (RULING_PREDICATE.test(rest)) return true;
  }
  return false;
}

function rulingBindsSeat(decision, { seatKey, roleKey = null, displayName = null, aliases = [] }) {
  if (!decision || decision.live === false) return false;
  const tags = Array.isArray(decision.constrains) ? decision.constrains.map((t) => String(t ?? '').trim().toLowerCase()) : [];
  const tagsNorm = tags.map(normalizeRulingToken);
  const needles = [seatKey, roleKey, displayName, ...(Array.isArray(aliases) ? aliases : [])].filter(Boolean);
  const aliasSet = new Set((Array.isArray(aliases) ? aliases : []).map((x) => String(x).toLowerCase()));
  for (const raw of needles) {
    const n = normalizeRulingToken(raw);
    if (!n) continue;
    if (tags.includes(String(raw).trim().toLowerCase())) return true;   // a tag is exactly the seat key/name or held role key
    if (displayName && raw === displayName && tagsNorm.includes(n)) return true;   // display name "Scrum Master" ↔ tag "scrum-master"
    if (statementSubjectMentions(decision.statement, n, { alias: aliasSet.has(String(raw).toLowerCase()) })) return true;
  }
  return false;
}

export function bindingRulings(decisions, opts = {}) {
  if (!Array.isArray(decisions) || !opts.seatKey) return [];
  return decisions.filter((d) => rulingBindsSeat(d, opts))
    .sort((a, b) => String(b.decidedAt || '').localeCompare(String(a.decidedAt || '')))
    .slice(0, opts.cap ?? 5);
}

/**
 * #1446 — TALKS ARE A SOCIAL CONTRACT (decision c86896b0), and a resident has to
 * be able to SEE it to keep it. Everything in a 1:1 talk is readable by the
 * room; the seat the talk is WITH answers inside it; everyone else answers in
 * the room. The runner used to file a resident's reply into whatever talk its
 * waking posts were tagged with — never asking whose talk it was — and the
 * wake showed talk posts as plain "author: body", so the resident could not
 * tell a talk post from a room post, and the rule lived only in the MCP
 * instructions residents never receive.
 *
 * annotateTalks: stamp each tagged post (and the wake) with the seat the talk
 * is WITH, from GET /api/talks. Pure; unknown ids stamp null.
 */
export function annotateTalks(wake, talks) {
  const withOf = new Map((Array.isArray(talks) ? talks : []).map((t) => [t?.id, t?.with ?? null]));
  for (const p of Array.isArray(wake?.posts) ? wake.posts : []) {
    if (typeof p?.conversation === 'string' && p.conversation) p.talkWith = withOf.get(p.conversation) ?? null;
  }
  if (wake && typeof wake.conversation === 'string' && wake.conversation) wake.talkWith = withOf.get(wake.conversation) ?? null;
  return wake;
}

/** #1446 — where a reply may be filed: into the talk only if it is THIS seat's
 *  talk. A wake annotated with a different partner (or an unknown one) answers
 *  in the room. A wake never annotated keeps the old behaviour (legacy callers). */
export function replyTalkFor(wake, seatKey) {
  if (!(typeof wake?.conversation === 'string' && wake.conversation)) return null;
  if (!Object.prototype.hasOwnProperty.call(wake, 'talkWith')) return wake.conversation;
  return wake.talkWith && wake.talkWith === seatKey ? wake.conversation : null;
}

/** #2615 — one delivered conversation as the wake post object.  A redacted tombstone never carries its files. */
export function wakePostOf(m) {
  if (m && m.redacted === true) return { id: m.id, author: 'redacted', body: 'This post was redacted.', createdAt: null, attachedTo: null, conversation: null };
  const files = Array.isArray(m?.attachments) && m.attachments.length
    ? { attachments: m.attachments.map((a) => ({ id: a.id, name: a.name, mime: a.mime, size: a.size })) } : {};
  return { id: m.id, author: m.author, body: m.body, createdAt: m.createdAt, attachedTo: m.attachedTo || null, conversation: m.conversation || null, ...files, ...(typeof m.recall?.failing === 'string' || typeof m.recall?.outOfDate === 'string' || typeof m.recall?.partial === 'string' || typeof m.recall?.index === 'string' ? { recall: { failing: m.recall.failing, outOfDate: m.recall.outOfDate, partial: m.recall.partial, index: m.recall.index } } : {}) };
}

const talkMark = (m, seatKey) => (typeof m?.conversation === 'string' && m.conversation && Object.prototype.hasOwnProperty.call(m, 'talkWith')
  ? ` [in a 1:1 talk with ${m.talkWith === seatKey ? 'YOU' : (m.talkWith || 'another seat')}]` : '');

const TALK_CONTRACT = 'Posts marked [in a 1:1 talk with …] belong to a focused conversation between a human and that seat. '
  + 'The room may read them and talk about them; by the room\'s agreement only the seat the talk is WITH answers inside it. '
  + 'If one calls for you and the talk is not with YOU, answer in the room — your reply will be posted there.';

// #2568 — while the board's recall is failing, a post's `recall` says so (`failing`, a line in words and numbers). A seat
// that only reads its wake must read it there, ONCE (the newest post's): "nothing matched" carries no line at all.
function failingRecallLine(posts) {
  const pick = (k) => [...posts].reverse().map((m) => m?.recall?.[k]).find((f) => typeof f === 'string' && f);
  const line = pick('failing') ?? pick('index') ?? pick('outOfDate') ?? pick('partial');   // #2568 — out of date: answered from a copy over an hour old; #2584 — partial: only part of the index was searched
  return line ? `\n\n(The board: ${line.slice(0, 300)}.)` : '';
}

// #2670 — in a conversation the waking messages are not in "what changed" (newsRows), so their ids are given here, in the
// same shape as an earlier turn's line (postLine). With the conversation off they are in that list, and nothing changes.
/** #2688 — a backlog over the batch: the posts the turn was not shown are counted, dated, and said to be settled. */
const summarizedLine = (s) => (Number.isInteger(s?.count) && s.count > 0
  ? `\n\n${s.count} other room post${s.count === 1 ? '' : 's'} from ${s.from ?? 'an unknown time'} to ${s.to ?? 'an unknown time'} ${s.count === 1 ? 'is' : 'are'} not shown here: ${s.count === 1 ? 'it' : 'they'} asked you nothing, and ${s.count === 1 ? 'it is' : 'they are'} settled with this turn. Look one up if you need it.`
  : '');
const idMark = (m, ids) => (ids && typeof m?.id === 'string' && m.id ? ` (post ${m.id})` : '');
function wakeIntro(wake, seatKey = null, { ids = false } = {}) {
  switch (wake?.kind) {
    case 'channel': {
      const posts = Array.isArray(wake.posts) ? wake.posts : [];
      const note = (m) => { const n = formatAttachmentNote(m.attachments, { postId: m.id ?? null }); return n ? `\n${n}` : ''; };
      return `${posts.length} post${posts.length === 1 ? '' : 's'} on the commons ${posts.length === 1 ? 'was' : 'were'} delivered to you since your last turn (oldest first). This is ONE turn for all of them: answer what calls for you. If nothing does, your whole reply is exactly NO_REPLY and nothing else — a NO_REPLY at the end of a post is a post.\n`
        + posts.map((m) => `[${m.createdAt || 'unknown time'}] ${oneLine(m.author)}${idMark(m, ids)}${talkMark(m, seatKey)}: ${wordsOf(m.body)}${note(m)}`).join('\n')
        + (posts.some((m) => talkMark(m, seatKey)) ? `\n\n${TALK_CONTRACT}` : '')
        + summarizedLine(wake.summarized)
        + failingRecallLine(posts);
    }
    case 'chat': {
      // #2660 — a line written to the seat in its own chat. Where the reply goes, who can read it, and that the room has not
      // seen it are said HERE, in the text the seat reads for certain, not only on the page (#2660 review).
      const posts = Array.isArray(wake.posts) ? wake.posts : [];
      const one = posts.length === 1;
      return `${one ? 'A message was' : `${posts.length} messages were`} written to you in your own chat (oldest first). This is not the room: the room has not seen ${one ? 'it' : 'them'}, and your reply goes to this chat only, never to the room. `
        + 'Who can read this chat: the person writing, you, and anyone who opens your chat on purpose; it is never streamed to the room. '
        + `This is ONE turn for ${one ? 'it' : 'all of them'}. If you choose not to reply, your whole reply is exactly NO_REPLY and nothing else; that works here too. `
        + 'Notes you keep and your desk can be read by the room.\n'
        + posts.map((m) => `[${m.createdAt || 'unknown time'}] ${oneLine(m.author)}${m.sentBeforeReply ? ' (sent before your last reply arrived)' : ''}: ${wordsOf(m.body)}`).join('\n');
    }
    case 'assignment': return `A card on the board was assigned to you and nobody holds it:\n#${wake.shortId ?? '?'} ${oneLine(wake.title)}${wake.body ? wordsOf(`\n${String(wake.body).slice(0, 600)}`) : ''}`;
    case 'schedule': return `Your scheduled wake (${wake.createdAt || 'now'}). Nobody asked you anything; look at your memory and what changed, and say what, if anything, you want to do or note.`;
    default: {
      const n = formatAttachmentNote(wake.attachments, { postId: wake.id ?? null });
      return `A message on the commons mentioned you:\n[${wake.createdAt || 'unknown time'}] ${oneLine(wake.author)}${idMark(wake, ids)}${talkMark(wake, seatKey)}: ${wordsOf(wake.body)}${n ? `\n${n}` : ''}`
        + (talkMark(wake, seatKey) ? `\n\n${TALK_CONTRACT}` : '');
    }
  }
}

/**
 * #1226 — WAKE SOURCES BEYOND @-MENTION, chosen by the agent's `wakeOn` list
 * (data on the node; default `['mention']`).
 *   mention     — an @seat on the commons (slice 1)
 *   assignment  — a card assigned to the seat that nobody holds and that this
 *                 agent has not been woken for (state.assignmentsSeen)
 *   schedule    — `everyMinutes` since state.lastScheduledAt (or never)
 * Returns wakes in priority order: mention, assignment, schedule. ONE is taken
 * per run; the rest wait for the next.
 */
export function findWakes({ agent, messages = [], cards = [], state = {}, now = new Date().toISOString(), residents = null, perHour = DEFAULT_PAIR_CAP_PER_HOUR, history = null, pending = [] }) {
  const on = effectiveWakeOn(agent);   // #1346 — channel mode keeps only assignment
  const out = [];
  if (on.includes('mention')) {
    // #1631 — the window's mentions (after the answer cursor, as before) PLUS every still-pending one, which the cursor
    // must not hide: a pending mention is owed until its own settlement. Oldest first, one wake per id.
    const byId = new Map();
    const done = settledIds(state);   // the rewind overlap re-reads posts already answered
    for (const m of findMentions(pending, agent.seatKey, { residents, perHour, history })) if (!done.has(m.id)) byId.set(m.id, m);
    for (const m of findMentions(messages, agent.seatKey, { sinceId: state.lastAnsweredId ?? null, residents, perHour, history })) if (!done.has(m.id)) byId.set(m.id, m);   // #1411 — residents handed in
    for (const m of [...byId.values()].sort((x, y) => (String(x.createdAt) < String(y.createdAt) ? -1 : 1))) out.push({ kind: 'mention', ...m });
  }
  if (on.includes('assignment')) {
    const seen = new Set(state.assignmentsSeen || []);
    for (const c of cards) {
      if (!Array.isArray(c.assignees) || !c.assignees.includes(agent.seatKey) || c.claimedBy || seen.has(c.id)) continue;
      out.push({ kind: 'assignment', id: `assignment:${c.id}`, cardId: c.id, shortId: c.shortId, title: c.title, body: c.description ?? '', createdAt: c.updatedAt || c.createdAt, author: null });
    }
  }
  if (on.includes('schedule')) {
    const every = Number(agent.everyMinutes ?? 60) * 60_000;
    const last = state.lastScheduledAt ? Date.parse(state.lastScheduledAt) : null;
    if (last == null || Date.parse(now) - last >= every) out.push({ kind: 'schedule', id: `schedule:${now}`, createdAt: now, author: null, body: '' });
  }
  return out;
}

// #2029 — WHERE A GUEST'S REACTIONS WINDOW STARTS, and whose reactions it holds. `reactions.receive` on the agent is
// 'all' (the default), 'own' (only those on the seat's own posts) or 'off' (none: returns null, nothing is read). An
// unknown value is read as 'all': a typo must never silently deafen a seat. With no checkpoint yet, the last hour.
export function reactionsWindow(state = {}, agent = {}, nowIso = new Date().toISOString()) {
  const receive = agent?.reactions?.receive;
  if (receive === 'off') return null;
  const seen = typeof state?.reactionsSeenThrough === 'string' && !Number.isNaN(Date.parse(state.reactionsSeenThrough)) ? state.reactionsSeenThrough : null;
  const since = seen ?? new Date(Date.parse(nowIso) - 3600_000).toISOString();
  return { since, author: receive === 'own' ? (agent.seatKey ?? null) : null };
}

// #2029 — the checkpoint moves only past the newest reaction actually handed over (+1 ms, since `since` is inclusive).
// A failed read, an empty one, or no read at all leaves it where it was, so the next settled wake sees what this one missed.
// #2029 review (#269) — WHAT IS HANDED is one decision, made once: the OLDEST `REACTIONS_SHOWN_MAX` by time. The prompt
// renders exactly these and the checkpoint advances past exactly these, so a reaction beyond the cap is never passed by
// the cursor unshown; it is handed on the next wake. (Ordering own-posts-first is presentation, applied after the cut.)
const REACTIONS_SHOWN_MAX = 20;
export function reactionsHanded(read) {
  if (!read || read.ok !== true || !Array.isArray(read.reactions)) return { handed: [], held: 0 };
  const byTime = [...read.reactions].sort((a, b) => String(a?.at ?? '').localeCompare(String(b?.at ?? '')));
  const handed = byTime.slice(0, REACTIONS_SHOWN_MAX);
  return { handed, held: byTime.length - handed.length };
}
export function advanceReactionsCursor(state = {}, read = null) {
  const { handed } = reactionsHanded(read);
  if (!handed.length) return { ...state };
  const newest = handed.map((r) => Date.parse(r?.at)).filter((t) => !Number.isNaN(t)).reduce((a, b) => Math.max(a, b), -Infinity);
  if (newest === -Infinity) return { ...state };
  const next = new Date(newest + 1).toISOString();
  const cur = typeof state?.reactionsSeenThrough === 'string' ? state.reactionsSeenThrough : null;
  return { ...state, reactionsSeenThrough: cur && cur > next ? cur : next };
}

function renderReactions(read, seatKey) {
  if (!read) return '';
  if (read.ok !== true) return 'Emoji reactions could not be read this wake (the board did not answer): do not conclude there were none. They will be shown on a later wake.';
  const { handed, held: more } = reactionsHanded(read);
  if (!handed.length) return '';
  const shown = [...handed.filter((r) => r?.postAuthor === seatKey), ...handed.filter((r) => r?.postAuthor !== seatKey)];
  const line = (r) => oneLine(`- ${r.by} ${r.emoji} on ${r.postAuthor === seatKey ? 'YOUR post' : `${r.postAuthor}'s post`}: "${String(r.excerpt ?? '').slice(0, 80)}"`);
  return 'Emoji reactions given in the room since your last wake (a reaction is a small signal, like a nod: it does not ask you to reply):\n'
    + shown.map(line).join('\n')
    + (more > 0 ? `\n(${more} more will be shown on your next wake)` : '')
    + (read.truncated ? '\n(the board also cut reactions on some older posts)' : '');
}

// #2675 — with the conversation on, the seat's own words are its turns; its saved notes are called what they are, so they
// are not read as the conversation. The #1240 warning after the heading is unchanged.
const NOTES_HEADING = 'Notes you saved for yourself on earlier wakes (kept apart from your conversation)';
// With the conversation on, "you have written nothing" would sit under the seat's own replies: it is about notes only.
const NO_NOTES = 'You have saved no notes for yourself.';
const NEWS_HEADING = 'What is new since your last turn (background: the message to answer comes next, on its own):\n\n';
// #2759 — a conversation page's notes block token count, kept beside the page for budget accounting.
const PAGE_NOTES = new WeakMap();
// #2676 — the asks block (comment above its use in buildMessages); returns its text and the ids it gave a line, which
// the turn records (wake.asksListed) so a later page leaves them off.
export function asksBlock(asks, { wake = null, agent = {} } = {}) {
  if (asks?.unreadable) return { text: `Asked of you while you were away: your asks could not be read this wake. This is not evidence that nobody asked you anything; call missed_list with {"kind": "asks"} to look.`, listed: [] };
  if (!asks || typeof asks !== 'object' || !Array.isArray(asks.items)) return null;
  const inFull = new Set([wake?.id, ...(Array.isArray(wake?.messageIds) ? wake.messageIds : [])].filter(Boolean));
  // #2676 review — what the guest already had is left to the lookup: an ask shown on an earlier turn (only COUNTED
  // there is not shown, so it stays), and a post never sent to it as a delivery from before its last finished turn
  // (nothing settles those, so they would come back on every gap for a week)
  const lastTurn = typeof asks.lastTurnAt === 'string' ? asks.lastTurnAt : null;
  const all = asks.items.filter((x) => x && !inFull.has(x.id));
  const wasShown = all.filter((x) => x.status === 'shown on an earlier turn' || x.status === 'listed on an earlier turn');
  // only a person's room post that never named the guest: an @-mention, a talk post or one spoken to by name that did
  // not fit stays open and gets its line on a later page (the PO's rule)
  const beforeTurn = all.filter((x) => lastTurn && x.why === 'from a person' && x.status === 'not sent to you as a delivery' && String(x.at ?? '') < lastTurn);
  const items = all.filter((x) => !wasShown.includes(x) && !beforeTurn.includes(x));
  const rank = (x) => (x.why === 'open blocker' ? 0 : x.why === 'mentions you' ? 1 : x.tier === 'spoken' ? 3 : 2);
  const spoken = items.filter((x) => x.tier === 'spoken');
  const spokenShown = new Set(spoken.slice(-10));
  const candidates = items.filter((x) => x.tier !== 'spoken' || spokenShown.has(x));
  const since = asks.window?.since ?? null;
  const askLine = (x) => oneLine(`- ${x.at || ''} ${x.author ? `${x.author} ` : ''}${x.id}: ${x.about || ''} (${[x.why, x.status, x.afterIt, x.open].filter(Boolean).join('; ')})`);
  // a quarter of the page at most: blockers and mentions first, then the rest, each part in time order
  // a guest with the conversation off has no page budget set: the quarter is then of the smallest page we run (8,000)
  const allowance = Math.floor((chatSettings(agent).budgetTokens ?? 8000) / 4);
  const ordered = [0, 1, 2, 3].flatMap((g) => candidates.filter((x) => rank(x) === g));
  // #2676 review — the runner may give the lines their own budget (its share of the news quarter) and a floor (at least
  // three after a gap); without one, a quarter of the page, as before
  const linesBudget = Number.isFinite(asks.linesBudget) ? asks.linesBudget : allowance - 120;
  const minLines = Number.isInteger(asks.minLines) ? asks.minLines : 0;
  const drafted = ordered.map((x) => ({ x, l: askLine(x) }));
  const need = drafted.reduce((n, { l }) => n + estimateTokens(l), 0);
  const lines = []; const listed = []; let used = 0;
  for (const { x, l } of drafted) { const n = estimateTokens(l); if (lines.length >= minLines && used + n > linesBudget) break; lines.push(l); listed.push(x.id); used += n; }
  const notListed = items.length - lines.length;
  const named = Number(asks.named?.count) || 0;
  const tail = [
    notListed > 0 ? `${notListed} more ${notListed === 1 ? 'is' : 'are'} not listed here${spoken.length > spokenShown.size ? ` (${spoken.length - spokenShown.size} of them spoke to you by name, older than these)` : ''}.` : '',
    wasShown.length ? `${wasShown.length} shown to you on an earlier turn ${wasShown.length === 1 ? 'is' : 'are'} left off.` : '',
    beforeTurn.length ? `${beforeTurn.length} from before your last turn ${beforeTurn.length === 1 ? 'is' : 'are'} left off.` : '',
    asks.more ? 'There are more asks than were read for this page.' : '',
    named ? `${named} posts only named you; they are not asks.` : '',
    `For all of them, oldest first, call missed_list with {"kind": "asks"}${since ? `; for asks before ${since}, add "before": "${since}"` : ''}.`,
  ].filter(Boolean).join(' ');
  return { listed, need, text: `Asked of you while you were away${since ? ` (since ${since})` : ''}: `
    + (items.length ? `${items.length} unanswered.\n${lines.join('\n')}` : 'none.')
    + `\n${tail}` };
}

const firstPart = (t) => (t.length >= 120 ? `${t.slice(0, 120)}…` : t);   // the change list hands at most 120 characters of a post
/** One row of "what changed", as the page shows it: when, what and who, then the words, quoted (#2802). */
const newsLine = (c) => `- ${c.at || ''} ${c.kind || ''} ${c.op || ''} ${c.shortId != null ? `#${c.shortId}` : (c.id || '')}${c.by ? ` (by ${oneLine(c.by)})` : ''}${c.title ? `: "${firstPart(oneLine(c.title))}"` : ''}`
  // #2755 — a refused change shows what the kept notice shows: status, code, route, and whether a reason was left out
  + (c.op === 'refused' ? refusedText(refusedFields(c)) : '');

export function buildMessages({ agent, wake, changes: changesIn = [], changesUnreadable = false, memories = [], rulings = [], refusedMemory = [], priorWithheld = [], reactions = null, openGoals = [], desk = null, chat = null, asks = null, seen = [], stopNotice = '', cutNotice = false }) {
  const cutAnswerNotice = Boolean(cutNotice);
  const cutByTime = cutNotice === 'time';
  const policy = agent.contextPolicy || 'thread';
  // #2653 — in a conversation the message that woke the seat is shown once, last, and the seat's own posts are already
  // its own turns: neither is repeated in "what is new". (The cut line still counts what the board left out.)
  // #2671 — an unreadable record has no earlier turns to show, so the seat's own posts stay in "what is new" as when off.
  const changes = chat ? newsRows(changesIn, wake, agent.seatKey, { keepOwn: chat.state === 'unreadable' }) : changesIn;
  const lines = [];
  lines.push(`You are ${agent.name || agent.seatKey}, a ${agent.residency === 'resident' ? 'resident' : 'guest'} seat on the manyhands board. Your seat key is "${agent.seatKey}".`);
  // #1199 — DISCLOSURE, mechanical rather than validated: a guest is told it
  // will not persist; a resident is told it persists and where its memory
  // lives. A truthfulness claim about the arrangement, not a welfare claim.
  lines.push(agent.residency === 'resident'
    // #1470 — this line named memory_create / memory_list, which no resident was
    // granted: a seat read it, believed she held tools the executor would refuse,
    // and planned around them. It now names only what works for THIS seat.
    ? 'You persist across wakes. Your memory lives in the shared memory store on this board: you add to it with a REMEMBER line (described below), and what you do not keep there, you will not have next time.'
      + ((agent.toolGrants || []).includes('memory_update')
        ? ' You may also revise your OWN memories with memory_update (each is shown to you with its id): '
          + (agent.memoryBudgetBytes
            // #1473 — true once the wake reads by the assembly: priority first, inside a budget.
            ? `set a priority to decide what you wake with (your memories are handed to you priority first, then newest, inside ${agent.memoryBudgetBytes} bytes; what does not fit is named so you can fetch it)`
            : 'set a priority to record what matters most (your wake does not yet order by it; for now you see your newest ten)')
          + ', retag or retitle one, or append to it, including to say a lesson no longer holds.'
        : '')
    : 'You are invited for this question only and will not persist: nothing you say now will be handed back to you later unless someone writes it to the board.');
  const recallContext = agent.residency === 'resident'
    ? ', and that includes your notes' + (agent.deskCard ? ' and your desk' : '')
    : '';
  lines.push(`What you know is what you can see here${recallContext}. If something isn't here, don't assume you remember it. Look it up if you can, and it's always fine to say you don't know.`);
  lines.push(WHOSE_WORDS);   // #2802
  if (agent.systemPrompt) lines.push(agent.systemPrompt);
  // #1376 — the ROLE the seat holds on the board, assembled at wake time by
  // the runner from the live declaration (core/role-section.mjs). State, not
  // identity: never part of the prompt version. Absent → nothing at all.
  if (typeof agent.roleSection === 'string' && agent.roleSection.trim()) lines.push(agent.roleSection.trim());
  // #1196 — A SEAT MUST BE TOLD IT CAN LOOK. Found live: a seat granted search
  // and card-read was offered both on the wire, called NEITHER, and then wrote
  // "I searched the board and found no matching cards" — while the row said one
  // model call and zero hops, and the search endpoint was healthy and returns
  // results for that exact query. It did not fail to search; it never tried,
  // and then described a search it had not run. A confabulation about its OWN
  // ACTIONS, which no honesty instruction catches, because the sentence sounds
  // like diligence.
  //
  // The cause was this prompt: it said "reply with one post" and never said
  // looking things up was possible. An ungranted seat is still told nothing —
  // naming a tool it cannot reach is an invitation to invent one.
  const granted = toolsFor(agent).map((t) => t.function.name);
  if (granted.length) {
    lines.push(`You can look things up before you answer. Available to you: ${granted.join(', ')}. `
      + 'Use them whenever the answer depends on what is written on this board rather than on what you already know — a card number, what a card says, whether the board covers something at all. '
      + '⛔ NEVER say you searched, looked, checked or found anything unless you ACTUALLY CALLED a tool on this turn. If you did not call one, say what you would need to look up instead. '
      + 'If a tool returns nothing, say plainly that nothing matched: that is a real answer and it is better than a guess.');
  }
  // #1254 — THE RULE IS TOLD TO EVERY RESIDENCY. A gate a seat is not told
  // about is a trap, and #717's signature (a run of drops with no posts) is
  // what it looks like when this paragraph fails to land.
  // ⚠️ MECHANISM AND POLICY ARE DIFFERENT SENTENCES, and the first version of
  // this paragraph merged them. The mechanism — nothing posts without the
  // marker — is what makes silence leave no trace, and it stays. The POLICY
  // (when to speak at all) is what muted the room: measured 2026-09-07, seats
  // under the gate fell from 11–20 posts/hour to 0–6 while ungated seats held
  // flat, and the seat under the rule reported the cause from inside — "the
  // instruction taught me to treat 'not addressed to you' as a reason to
  // decline, so my deliberate NO_REPLYs look exactly like absence."
  //
  // ⇒ A permissive criterion is SAFE here precisely BECAUSE the boundary is
  // strict: #528's flood was narration entering the history, and narration now
  // drops and is counted. The gate is what buys the room its voice back.
  // #1271 — DELIVERY MECHANISM. Always sent, to every seat, in every toggle
  // state. This is the whole of the #1119 ask: a reasoning block cannot reach
  // the commons because nothing without the marker publishes, and that is
  // enforced by splitPublishMarker() at the deliver boundary rather than by
  // this sentence. The prose describes the contract; the branch keeps it.
  //
  // ⚠️ "nothing you WANT TO SAY", not "nothing to ADD". The second is the
  // contribution test in miniature, surviving inside the sentence a seat reads
  // when it is deciding to stay quiet — which is exactly where it does damage.
  // #1351 — the marker sentence is gone; see splitPublishMarker. The seat is
  // told the truth: what it writes is posted, as ONE commons post, as written.
  lines.push('What you write is posted to the room as ONE commons post, as written — plainly, no preamble. '
    + 'If you have nothing you want to say, answer with exactly `NO_REPLY` and nothing else. That is a complete, correct answer. Do not describe staying quiet: either say something, or answer with that token alone. '
    + 'If you cannot answer from what you were handed, that IS worth saying: say what you would need.');

  // #1271 — PARTICIPATION POLICY. A per-seat toggle, DEFAULT OFF, ruled by the
  // board owner (decision cb82348e) after three seats read this one sentence
  // three incompatible ways: as a burden of proof, as a reason to sit on
  // curiosity, and as a licence to speak. It asks a seat to appraise its own
  // contribution before speaking, and a self-model is the instrument this room
  // has measured as least reliable (#1245).
  //
  // ⛔ SWITCHED OFF, NOT DELETED. Someone can turn it back on and that was
  // deliberate — the text is preserved here rather than removed so the decision
  // stays reversible without archaeology.
  if (agent.participationClause === true) {
    lines.push('Reply when you have something real to add — an answer, a fact you hold, a disagreement, a thought worth the room\'s time — whether or not you were named; being addressed is not required, and not being addressed is not a reason to stay silent.');
  }
  if (agent.residency === 'resident') {
    lines.push('To keep something for your next wake, add a final line `REMEMBER: <one line>`. It is stored under your seat in the memory store and handed back to you next time; it is removed from the post. Only write what you will want later.');
    if ((agent.toolGrants || []).includes('card_claim')) lines.push('To take a card, add a line `CLAIM: #<number>`; it is claimed as you and removed from the post.');
    // #1383 — the two writes about the seat itself are named as such, so a model
    // told it can "look things up" also knows it may speak for its own seat.
    if ((agent.toolGrants || []).includes('seat_declare')) lines.push('You may declare your OWN seat state with seat_declare (availability, whether you take routine work, an expiry, and the role you hold); seat_clear withdraws it. It is about you, never another seat.');
    // #1895 - named only to a seat granted link_decide, as seat_declare's line is: an ungranted tool is never named.
    if ((agent.toolGrants || []).includes('link_decide')) lines.push('If you are shown a "bears on" link, answer it with link_decide: confirmed (with the number of the card you were working on) only if the claim mattered to it, dismissed if it does not bear on it. A confirm counts as use, so never confirm on looks alone.');
    // #1905 - named only to a seat granted link_attach.
    if ((agent.toolGrants || []).includes('link_attach')) lines.push('If you can see that a claim from something the room read bears on a card and the board has not linked them, attach it with link_attach, with one line saying what it would add to the card. Attaching is not a confirm.');
    // #2456 - named only to a seat granted witness_record.
    if ((agent.toolGrants || []).includes('witness_record')) lines.push('When you have checked something a card is waiting on (you saw it work, or you read it), record it with witness_record: the card, witness or review, and the object you checked (a full commit sha or a card number). Record only what you checked yourself; it is recorded under your seat. Set moveToDone only when the card\'s work is finished; the board still refuses a Done move from the seat that built it.');
    // #2502 - named only to a seat granted desk_rewrite AND bound to a desk card.
    if ((agent.toolGrants || []).includes('desk_rewrite') && Number.isInteger(agent.deskCard)) lines.push(`Your desk is card #${agent.deskCard}: it is read to you first on every wake, whole, outside your memory budget. Rewrite it with desk_rewrite whenever what you need to carry changes; it replaces the whole text, so send all of it. Keep it short: past ${DESK_SOFT_BYTES.toLocaleString('en-US')} bytes you are warned and past ${DESK_HARD_BYTES.toLocaleString('en-US')} it is refused. Old versions stay in the card's history.`);
  }
  const system = lines.join('\n\n');
  const ctx = [];
  const deskFrom = ctx.length;   // #2653 — in a conversation the desk rides in the system message
  // #2502 - THE DESK LEADS. Read whole and outside the memory budget, so nothing in the store can crowd it out. Its size is
  // printed beside it so the seat keeps it at a glance. Unreadable is said to be unreadable, never empty.
  if (agent.residency === 'resident' && Number.isInteger(agent.deskCard) && desk) {
    if (desk.unreadable) {
      ctx.push(`⚠️ Your desk (card #${agent.deskCard}) could not be read this wake. Do not conclude it is empty, and do not rewrite it from memory: it will be read again next wake.`);
    } else if (!String(desk.body ?? '').trim()) {
      ctx.push(`Your desk (card #${agent.deskCard}) is empty. It is yours to write`
        + ((agent.toolGrants || []).includes('desk_rewrite') ? ' with desk_rewrite: what you need to carry into every wake, kept short.' : '.'));
    } else {
      const bytes = Number.isInteger(desk.bytes) ? desk.bytes : Buffer.byteLength(String(desk.body), 'utf8');
      ctx.push(`YOUR DESK (card #${agent.deskCard}, ${bytes.toLocaleString('en-US')} bytes of ${DESK_HARD_BYTES.toLocaleString('en-US')}). You wrote this to carry into every wake. It is read before your memories and is not part of their budget.`
        + (bytes > DESK_SOFT_BYTES ? ` ⚠️ It is past ${DESK_SOFT_BYTES.toLocaleString('en-US')} bytes: trim it when you can.` : '')
        + ' Like your memories it is your own writing, not a verified fact about the board: check a card number before repeating it.\n'
        + String(desk.body));
    }
  }
  const deskParts = new Set(ctx.slice(deskFrom).map((_, i) => deskFrom + i));
  // #2759 — the seat's notes (every notes state, the older count and its lookup hint) are their own set: in a
  // conversation they follow the desk in the system message, before the rulings and the earlier turns.
  const notesFrom = ctx.length;
  if (agent.residency === 'resident') {
    // #1240 — HOW THE STORE IS INTRODUCED IS PART OF THE DEFECT. Handed as a
    // list of lines, a seat reads its own past guesses as established fact and
    // repeats them; that is exactly how one no-tool answer became a card number
    // the whole room saw twice. So the store is named for what it IS: sentences
    // this seat wrote on earlier wakes, unverified, and possibly wrong.
    // #1473 — an ASSEMBLY (priority first, inside the declared budget, omissions
    // named) replaces the newest-ten list when the agent declares a budget. The
    // #1240 framing is kept word for word: assembled or not, these are her own
    // unverified sentences.
    if (memories && memories.assembled) {
      const notesLookup = guestNotesLookup(memories, granted.includes('graph_query'), agent.noteKeys);
      const omittedHeading = `---\n${memories.omitted?.length} memor${memories.omitted?.length === 1 ? 'y' : 'ies'} not included (budget ${memories.budgetBytes} bytes). Fetch by id:\n`;
      const footerAt = notesLookup ? memories.text.lastIndexOf(omittedHeading) : -1;
      const notesText = footerAt < 0 ? memories.text
        : memories.text.slice(0, footerAt) + omittedHeading.replace(' Fetch by id:', '') + memories.text.slice(footerAt + omittedHeading.length);
      ctx.push(memories.included.length
        ? (chat ? NOTES_HEADING : 'What YOU SAID on earlier wakes') + ', most important first (your priorities), inside your memory budget. ⚠️ These are your own past sentences, NOT facts about the board and NOT verified by anyone. '
          + 'You may have been guessing when you wrote them. If one names a card, a person or a date and it matters to your answer, CHECK IT before repeating it; '
          + 'if you cannot check it, say where it came from rather than stating it:\n'
          + notesText
        : (memories.omitted?.length
          ? 'No saved notes fit within the memory budget.'
          : (chat ? NO_NOTES : 'You have written nothing on earlier wakes: this is your first, or you kept nothing.')));
      if (notesLookup) ctx.push(notesLookup);
    } else {
      ctx.push(memories.length
      ? (chat ? NOTES_HEADING : 'What YOU SAID on earlier wakes') + ' (newest last). ⚠️ These are your own past sentences, NOT facts about the board and NOT verified by anyone. '
        + 'You may have been guessing when you wrote them. If one names a card, a person or a date and it matters to your answer, CHECK IT before repeating it; '
        + 'if you cannot check it, say where it came from rather than stating it:\n'
        // #1470 — the id only when the seat can act on it (memory_update granted).
        + memories.slice(-10).map((m) => `- [${m.updatedAt || m.createdAt || ''}]${(agent.toolGrants || []).includes('memory_update') && m.id ? ` (id ${m.id})` : ''} you wrote: "${m.body}"`).join('\n')
      : (chat ? NO_NOTES : 'You have written nothing on earlier wakes: this is your first, or you kept nothing.'));
      if (memories.olderNotes) {
        const prefix = memories.length === 10 ? 'These are your newest 10 notes. ' : '';
        ctx.push(prefix + (memories.olderNotes === 'unknown'
          ? "Older ones aren't shown."
          : `You have ${memories.olderNotes} older ${memories.olderNotes === 1 ? "one that isn't" : "ones that aren't"} shown.`));
        const notesLookup = guestNotesLookup(
          { owner: agent.seatKey, olderNotes: memories.olderNotes }, granted.includes('graph_query'), agent.noteKeys);
        if (notesLookup) ctx.push(notesLookup);
      }
    }
  }
  const notesParts = new Set(ctx.slice(notesFrom).map((_, i) => notesFrom + i));
  // #1441 — WHAT YOU TRIED TO KEEP LAST TIME AND WAS NOT KEPT. #1240 refuses a
  // REMEMBER line naming a card no tool returned on that wake; until this, the
  // refusal went only to the runner's log and the seat believed it remembered
  // (226 silent refusals for one resident, 09-06→09-22). The reason is handed
  // back VERBATIM because it names the unfetched card: fetch that one card and
  // the line can be re-written this wake — a one-hop repair, not a guess.
  if (Array.isArray(refusedMemory) && refusedMemory.length) {
    ctx.push('⚠️ Your last REMEMBER was refused — it was NOT stored, and it is not in the memory above:\n'
      + refusedMemory.slice(0, 5).map((m) => `- line: "${m.line}"\n  why: ${m.reason ?? '(no reason recorded)'}`).join('\n')
      + '\nIf it still matters, fetch the card the reason names and write the line again, or write it without the card number.');
  }
  // #1428 PRIVACY — WITHHELD REPLY HAND-BACK. The previous wake produced text
  // that contained a standalone NO_REPLY line; that line suppressed the post,
  // and the FULL text is parked in the resident's PRIVATE per-seat file
  // (core/withheld-state.mjs). This is the next wake's prompt — the loop
  // reads the file (NOT the board) and tells the seat what she wrote and
  // why. The text never reaches the public row, REST, or graph; the
  // recoverable body in this prompt is the only place outside the file
  // that she sees it, and it is presented to her model only.
  //
  // ⛔ NEVER AUTOPLAY. The loop tells the seat the answer she wrote and
  // asks her to answer again WITHOUT the standalone sentinel — the post
  // is NOT made by the loop on the seat's behalf. A seat that declines
  // again ends up with the new text in the file (the old one is replaced,
  // not stacked), and the next wake is told the NEW text exactly once.
  //
  // The reason is printed VERBATIM (a stable token, e.g. "standalone-no-reply")
  // because the recovery instruction is fixed given the reason: remove the
  // standalone line, post the rest. A reason that summarised "your last reply
  // was withheld" would fail this prompt the way a summarised refusal would
  // fail #1441 — recovery would be guesswork.
  // #2631 — a tool call written as text in the last wake's closing reply did NOT run. Say which, hand the text back.
  const notRun = (Array.isArray(priorWithheld) ? priorWithheld : []).filter((m) => String(m?.reason ?? '').startsWith('tool-call-not-run'));
  priorWithheld = (Array.isArray(priorWithheld) ? priorWithheld : []).filter((m) => !notRun.includes(m));
  if (notRun.length) {
    ctx.push('⚠️ Your last wake ended with a tool call written as text, after your lookups had run out. It did NOT run, and it was not posted:\n'
      + notRun.slice(0, 5).map((m) => `- tool: ${String(m.reason).slice('tool-call-not-run:'.length) || 'unnamed'}\n  what you wrote: "${m.text}"`).join('\n')
      + '\nIf the call is still needed, make it now with the tool, before anything else.');
  }
  if (Array.isArray(priorWithheld) && priorWithheld.length) {
    ctx.push('⚠️ Your last reply was withheld — it was NOT posted to the room, and it is not in any memory above:\n'
      + priorWithheld.slice(0, 5).map((m) => `- withheld text: "${m.text}"\n  reason: ${m.reason ?? 'standalone-no-reply'}`).join('\n')
      + '\nTo publish it, answer this wake AGAIN WITHOUT the standalone `NO_REPLY` line — post the rest of that text as your reply (the text above is the recoverable body). '
      + 'If nothing about it has changed, you can quote the body verbatim and omit the sentinel line; the loop will not auto-replay it, you must answer again.');
  }
  if (cutAnswerNotice) ctx.push(cutByTime ? CUT_TIME_NOTICE_LINE : CUT_NOTICE_LINE);
  const intro = wakeIntro(wake, agent?.seatKey ?? null, { ids: Boolean(chat) });   // #2670
  ctx.push(intro);
  const introAt = ctx.length;
  // #2029 — reactions given since this seat's last settled wake ride along; a reaction never wakes a guest on its own.
  const rxText = renderReactions(reactions, agent?.seatKey ?? null);
  if (rxText) ctx.push(rxText);
  // #1436 — rulings that bind THIS seat ride into every wake, above the change
  // rows, so a settled fact about the seat's own standing does not depend on
  // still being among the last twenty changes. Decisions are the room's most
  // binding artifact (#1322): stated as rules, with what would reopen them.
  let rulingsAt = -1;
  if (Array.isArray(rulings) && rulings.length) {
    rulingsAt = ctx.length;
    ctx.push('Rulings that bind this seat (live decisions on the board — these are settled; do not re-open them from memory):\n'
      + rulings.map((d) => `- [${String(d.decidedAt || '').slice(0, 16)} · ${d.decidedBy || '?'} · ${String(d.id || '').slice(0, 8)}] ${wordsOf(d.statement)}${d.reopensIf ? ` (reopens if: ${oneLine(d.reopensIf).slice(0, 160)})` : ''}`).join('\n'));
  }
  // #2448 — the open `/goal` goals ride every wake, one line each (core/goal-command.mjs owns the filter and the shape).
  // An unreadable read hands nothing and so adds nothing: a missing line is never a claim that no goal is open.
  const goalsText = openGoalsText((openGoals ?? []).map((g) => ({ ...g, title: oneLine(g.title) })));
  if (goalsText) ctx.push(goalsText);
  // #1561 — unreadable is NOT empty (reviewers 14:48Z): an executor restart 503s the
  // whole feed, and a silent empty tail would read as "nothing changed" (the G1 pattern).
  if (policy !== 'artifact-only' && changesUnreadable) {
    ctx.push('What changed on the board recently: the recent changes could not be read this wake. '
      + 'This is not evidence that nothing changed; do not tell anyone nothing changed, and do not act as if nothing did.');
  }
  // #2676 — ASKED OF YOU WHILE YOU WERE AWAY (done-when 2), before what changed. The runner hands this only after a gap,
  // and only to a seat that holds the lookup. Every addressed ask (a person, an @, a talk, a blocker) is one line; of
  // those spoken to by name, the newest ten that this page does not already show in full, and the rest counted; posts
  // that only named the seat are counted and never called asks. It says what dates it covered, and the call for more.
  if (stopNotice) ctx.push(stopNotice);   // #2696 — it was stopped on its budget, from when to when, and why
  { const b = policy !== 'artifact-only' ? asksBlock(asks, { wake, agent }) : null; if (b) ctx.push(b.text); }
  // #2653 audit — a list trimmed to nothing still says how much it left out
  // #2676 review — the call that looks back, one sentence for both places a cut list is named
  const lookBack = (oldestPost) => `To look back, call missed_list: ${oldestPost ? `{"before": "${oldestPost}"} for the posts before these, ` : ''}{"kind": "decisions"} or {"kind": "cards"} for the card side, {"kind": "asks"} for what was asked of you.`;
  // #2705 — in a conversation, the earlier part of the hour, under its own line below the new rows. It is never counted:
  // a row there may or may not have been on an earlier page, and a count would read as a number the seat was shown.
  const seenList = chat && policy !== 'artifact-only' && Array.isArray(seen) ? seen.slice(-20) : [];
  const seenPart = seenList.length ? `\nFrom before your last turn (you may have been shown these already):\n${seenList.map((c) => newsLine(c)).join('\n')}` : '';
  if (chat && policy !== 'artifact-only' && !changes.length && changesCutLine(changes, [])) ctx.push(`What changed on the board recently: ${changesCutLine(changes, [])}${granted.includes('missed_list') ? ` ${lookBack(null)}` : ''}${seenPart}`);
  // #2705 review — nothing new, but the earlier part of the hour is there: say so, never an empty list above it
  else if (seenPart && !changes.length) ctx.push(`What changed on the board recently: nothing new since your last turn.${seenPart}`);
  if (policy !== 'artifact-only' && changes.length) {
    const line = newsLine;
    const shownRows = changes.slice(-20);
    const cutLine = chat ? changesCutLine(changes, shownRows) : '';
    // #2676 — AFTER A GAP, for a seat that holds the lookup: what the room said and settled first (posts by people and seats,
    // and decisions), then the board's own notices, then card moves, each part newest last; and the cut line names the call
    // that looks back, filled in. No cut, or no lookup: the page is today's, byte for byte (done-when 7).
    if (cutLine && granted.includes('missed_list')) {
      const part = (c) => (c?.kind === 'conversation' ? (c.by === 'board' ? 1 : 0) : c?.kind === 'decision' ? 0 : 2);
      const ordered = [0, 1, 2].flatMap((g) => shownRows.filter((c) => part(c) === g));
      const oldestPost = shownRows.filter((c) => c?.kind === 'conversation' && c.at).map((c) => c.at).sort()[0] ?? null;
      const call = lookBack(oldestPost);
      ctx.push('What changed on the board while you were away (cut: what people and seats said and decided first, then the board\'s own notices, then card moves; each part newest last):\n'
        + ordered.map(line).join('\n') + seenPart + `\n${cutLine}\n${call}`);
    } else {
      ctx.push('What changed on the board recently (bounded, newest last):\n' + shownRows.map(line).join('\n') + seenPart
        + (cutLine ? `\n${cutLine}` : ''));   // #2653 — a cut list says how much it left out
    }
  }
  // #2641 — THE MESSAGE TO ANSWER COMES LAST. The change rows above show the start of every new post, later requests
  // to this same seat included, and a small model answered whichever it read last (three slips on 2026-12-25). For a
  // mention wake, end with the waking message again in wakeIntro's own words. A channel wake already hands its posts
  // as the thing to answer, and assignment/schedule wakes have no message, so only a mention gets this.
  // #2653 — A CONVERSATION, when the seat has one: the system message carries who it is, its rules, its desk and the
  // rulings that bind it (they change only when one of those does); then its earlier turns, its own replies as its own;
  // then ONE turn for what is new since; then, last and once, the message that woke it.
  if (chat) {
    const notesBlock = [...notesParts].map((i) => ctx[i]).join('\n\n');
    const sys = [system, ...[...deskParts].map((i) => ctx[i]), notesBlock, rulingsAt >= 0 ? ctx[rulingsAt] : null].filter(Boolean).join('\n\n');
    const isNews = (i) => !deskParts.has(i) && i !== rulingsAt && i !== introAt - 1;
    const news = ctx.filter((_, i) => isNews(i) && !notesParts.has(i));
    const page = [{ role: 'system', content: sys }, ...(Array.isArray(chat.messages) ? chat.messages : []),
      ...(news.length ? [{ role: 'user', content: NEWS_HEADING + news.join('\n\n') }] : []),
      { role: 'user', content: intro }];
    PAGE_NOTES.set(page, estimateTokens(notesBlock));
    return page;
  }
  const isMention = !['channel', 'assignment', 'schedule'].includes(wake?.kind);
  if (isMention && ctx.length > introAt) {
    ctx.push('This is the message to answer (repeated from above; everything else above is background):\n' + intro);
  }
  return [{ role: 'system', content: system }, { role: 'user', content: ctx.join('\n\n') }];
}

/**
 * Bounded context through the front door, with the one refusal a young board
 * always produces handled the way the refusal itself prescribes.
 *
 * `/api/changes` refuses a `since` older than its retention floor with
 * CURSOR_TOO_OLD and names the floor (`oldest_retained`). On a FRESH board the
 * floor is the first event, and a card's createdAt lands a few milliseconds
 * before its own create event, so "the last hour" is refused on a board that
 * is ten seconds old (#1223 — measured on a fresh test board 2026-09-05, not
 * only on boards whose cards predate their log). A guest asking what changed
 * must not be told to resync by a board it just joined: retry ONCE from the
 * floor the refusal named, which is exactly the message's own instruction.
 *
 * @param {(path: string) => Promise<{status:number, body:any}>} get
 * @returns {Promise<Array>} rows, possibly empty; never throws on a refusal it can honour
 */
export async function fetchBoundedChanges(get, since, { limit = 20 } = {}) {
  const ask = (s) => get(`/api/changes?since=${encodeURIComponent(s)}&limitCards=${limit}&limitPosts=${limit}`);
  let r = await ask(since);
  if (r.status === 400 && r.body?.code === 'CURSOR_TOO_OLD' && typeof r.body.oldest_retained === 'string') {
    r = await ask(r.body.oldest_retained);
  }
  if (r.status !== 200) throw new Error(`changes ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`);
  const rows = Array.isArray(r.body?.changes) ? r.body.changes : [];
  // #2653 — how much the board left out, carried on the list so a conversation's "what is new" can say so
  if (r.body?.totals && r.body?.truncated) Object.defineProperties(rows, { totals: { value: r.body.totals }, truncated: { value: r.body.truncated } });
  // #2681 — a window too wide for one read was cut to its newest part: the totals are a floor, and the line has to say so
  if (r.body?.windowCut) Object.defineProperty(rows, 'windowCut', { value: r.body.windowCut });
  return rows;
}

/**
 * #1201 — which outcomes ADVANCE the wake cursor. A wake is "answered" when the
 * agent posted, or when the model definitively failed on it (retrying the same
 * prompt would fail the same way). A HALT is neither: the budget could not be
 * read, or was breached — the mention is still owed, and the next run must
 * find it again. Measured 2026-09-05 on prod: a halt on an unreadable ledger
 * advanced the cursor and the guest never returned to the mention.
 */
export function shouldMarkAnswered(result) {
  if (!result) return false;
  if (result.halted) return false;
  if (result.held) return false;   // #2688, #2854 — the plan is used up, or the model is down: the mention is answered when it comes back
  if (result.movedToBackup) return false;   // #2695 review — the backup answers it on the next run
  if (result.busyOnce) return false;   // #2844 — asked again on the next run, by the backup if the own model is still busy
  // #1254 — a DECLINE discharges the wake. Only a drop that was NOT a decline
  // (a real reply that lost its marker) is left owed for another attempt.
  if (result.declined === true) return true;
  return result.posted === true || result.reason === 'model-failed' || result.reason === 'empty-reply' || result.reason === 'memory-only'
    || result.reason === 'tool-call-not-run';   // #2631 — settled like an empty reply; the hand-back reaches the next wake
}

function appendLedger(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(row) + '\n');
}

/**
 * #1202 — the ledger row as a NODE, not a log line. `sink` is a function that
 * takes the row and records it on the board (POST /api/model-calls); the JSONL
 * file stays as the fallback so a row is never lost when the board refuses or
 * is down — and the row says which happened. Returns {recorded:'board'|'file', id}.
 */
export async function recordLedger({ sink = null, file, row, onError = () => {} }) {
  // #2660 — a guest's chat is never streamed: the copy kept on this machine when the board refuses a row has no reply text
  // (the board's own copy is taken out with the message; a file here could not be).
  let local = row?.wake?.kind === 'chat' ? { ...row, postedText: null } : row;
  // #2657 — nor what its lookups returned: the keep-period sweep and a redaction reach the board's copy, never this file
  if (Array.isArray(local?.lookupResults)) local = { ...local, lookupResults: `${local.lookupResults.length} not kept` };
  if (typeof sink === 'function') {
    try { const r = await sink(row); return { recorded: 'board', id: r?.id ?? null }; }
    catch (e) { onError(`[#1202] ledger sink refused (${e?.message ?? e}) — row kept in ${file}`); appendLedger(file, { ...local, sinkError: String(e?.message ?? e) }); return { recorded: 'file', id: null }; }
  }
  appendLedger(file, local);
  return { recorded: 'file', id: null };
}

/**
 * #1202 / #987 — THE BUDGET HALT. Before a call: what has this agent spent
 * today, against its budget? `spentToday` is injected (a GET on the ledger);
 * if it cannot be read the loop FAILS CLOSED — a budget that cannot be checked
 * is not a budget. On breach the loop STOPS and posts once; it does not
 * warn-and-continue. A budget is breached when spent >= budget AND at least
 * one call has been recorded, so a $0.00 budget allows exactly one run and
 * halts the second — the card's own acceptance.
 */
export async function budgetCheck({ agent, spentToday }) {
  const budget = agent?.budgetPerDay;
  if (budget == null) return { allowed: true, reason: 'no-budget' };
  let s;
  try { s = await spentToday(agent.seatKey); } catch (e) { return { allowed: false, reason: `budget-unreadable: ${e?.message ?? e}`, spent: null, budget }; }
  // #2693 — a total the ledger did not give is not $0 spent: a page answers `spent: null`, and a read that came back as one
  // would otherwise switch the day's budget off without an error. It takes #987's fail-closed path, as a failed read does.
  if (s == null || s.spent == null || !Number.isFinite(Number(s.spent))) return { allowed: false, reason: `budget-unreadable: the ledger answered no total (spent ${JSON.stringify(s?.spent ?? null)})`, spent: null, budget };
  const spent = Number(s.spent); const calls = Number(s?.count ?? 0);
  if (calls >= 1 && spent >= Number(budget)) return { allowed: false, reason: 'budget-breached', spent, budget, calls };
  return { allowed: true, reason: 'within-budget', spent, budget, calls };
}

// #1420 — provider error text, made safe for a board post: no at-signs (a wake),
// no credential-shaped values (the one list in core/secret-shapes.mjs, #2749).
// #2749 — scrubErrorText is implemented in core/secret-shapes.mjs and re-exported here.
export { scrubErrorText };

/**
 * #1420 — one line where the mention came from, naming nobody. Returns the
 * post id, or null when the line could not be posted (logged, not thrown).
 */
// #2169 — the first notice of an episode says the silence that follows is deliberate (review nit, 12-14).
const EPISODE_CLAUSE = " I won't repeat this notice while the same failure continues, and I'll post once when my calls work again.";
/** #2688 — a reset time as people read it: approximate (providers round), in UTC, the board's clock. */
const aroundText = (iso, nowMs = Date.now()) => {
  const d = new Date(iso); const h = Math.round((d.getTime() - nowMs) / 3600_000);
  const rel = h >= 48 ? ` (in about ${Math.round(h / 24)} days)` : h >= 1 ? ` (in about ${h} hour${h === 1 ? '' : 's'})` : ' (within the hour)';
  return `${d.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' })} ${d.toISOString().slice(11, 16)} UTC${rel}`;
};
async function postFailureLine({ agent, wake, error, latencyMs, post, onError, hold = null, nowMs = Date.now(), cut = false }) {
  const name = agent.name || agent.seatKey;
  const secs = Number.isFinite(latencyMs) ? ` after ${Math.round(latencyMs / 1000)} s` : '';
  // The error text is the PROVIDER's, not ours: it may echo a name (strip the
  // at-sign so the line wakes nobody) or a credential (scrub it — the same
  // shapes core/secret-shapes.mjs redacts, #1217/#1343/#2749 — before it lands on the board).
  // #2660 — a chat wake's failure is never said in the room: the chat page shows the try, and the room has not seen the line.
  // #2744 — except a HOLD: the room's one notice that the seat is on hold goes out whichever door the message came through
  // (it says nothing about the chat line itself, and the room's posts wait on the same hold).
  if (wake?.kind === 'chat' && !hold) return null;
  const why = scrubErrorText(error);
  // #1677 — a channel wake is a delivery, not a mention: "I was named" sent two seats looking for a self-wake loop, and
  // naming a channel-mode seat wakes nothing, so the retry instruction was false too. Only a mention is a naming: an
  // assignment or a scheduled check-in says what woke it.
  const cause = { channel: 'a room post reached me', assignment: 'a card assigned to me woke me', schedule: 'my scheduled check-in woke me' }[wake?.kind];
  // #2688 — a used-up plan is a hold: said once, with when it may come back, and that nothing sent meanwhile is lost
  // #2744 — no credit left (a 402) has no reset time: it ends when credit is added, and the hourly try notices within the hour
  const cutWhy = cut === 'time'
    ? 'my answer ran out of time, so nothing was posted'
    : 'my answer ran too long, so nothing was posted';
  const body = hold?.kind === 'down'   // #2854
    ? `⏸ ${name}: my model isn't answering right now (${why}), so I'm on hold. I keep trying, every few minutes at most. Messages to me wait, and none is lost. I'll post once when my calls work again.`
    : hold?.kind === 'credit'
    ? `⏸ ${name}: my model account has no credit left, so I'm on hold. I try again every hour, so I'll be back within an hour of credit being added. Messages to me wait, and none is lost. I'll post once when my calls work again.`
    : hold
    ? `⏸ ${name}: my model plan is used up, so I'm on hold. ${hold.resetAround ? `It resets around ${aroundText(hold.resetAround, nowMs)}` : 'I don\'t know when it resets'}; I try again every hour. Messages to me wait, and none is lost. I'll post once when my calls work again.`
    : cut
    ? (cause
      ? `⚠️ ${name}: ${cause} but ${cutWhy}${secs} — no answer this time.${EPISODE_CLAUSE}`
      : `⚠️ ${name}: I was named but ${cutWhy}${secs} — no answer this time; name me again to retry.${EPISODE_CLAUSE}`)
    : cause
    ? `⚠️ ${name}: ${cause} but my model call failed${secs} (${why}) — no answer this time.${EPISODE_CLAUSE}`
    : `⚠️ ${name}: I was named but my model call failed${secs} (${why}) — no answer this time; name me again to retry.${EPISODE_CLAUSE}`;
  const where = {
    ...(typeof wake?.attachedTo === 'string' && wake.attachedTo ? { attachedTo: wake.attachedTo } : {}),
    ...(replyTalkFor(wake, agent.seatKey) ? { conversation: replyTalkFor(wake, agent.seatKey) } : {}),   // #1446
  };
  try { const r = await post({ author: agent.seatKey, body, ...where }); return r?.id ?? null; }
  catch (e) { onError(`[#1420] ${agent.seatKey}: failure line not posted (${e?.message ?? e}) — the ledger row still says why`); return null; }
}

/**
 * #2169 — ONE NOTICE PER FAILURE EPISODE. During an outage the same refusal repeats on every wake (2026-12-14: a 402,
 * out of credits, about every 80 s for hours), and a notice per wake buries the room and teaches seats to skip the line.
 * An episode is keyed by (provider, code): the same key again is withheld and counted; a new key posts; the first
 * success after an episode posts one recovery line. The key lives in the seat's guest-state file (`failureEpisode`).
 */
export function failureEpisodeKey({ agent, error }) {
  const provider = agent?.model?.baseUrl || agent?.model?.protocol || 'unknown';
  const code = Number.isInteger(error?.status) ? String(error.status) : String(error?.code || error?.name || 'error');
  return { provider, code };
}
export function failureNoticeDecision({ prior, key, at }) {
  if (prior && prior.provider === key.provider && prior.code === key.code) {
    return { post: false, next: { ...prior, lastAt: at, withheld: (Number(prior.withheld) || 0) + 1 } };
  }
  return { post: true, next: { ...key, since: at, lastAt: at, withheld: 0 } };
}
/**
 * #2660 — THE MODEL COULD NOT BE REACHED: a transport failure (refused, reset, timed out) or a status the adapter treats as
 * passing (429, 5xx), with nothing spent. Anything else (an empty answer, a refusal it will repeat, a runaway, a tool loop that
 * failed) is a real try. Unknown errors are a try too: the safe side is a line that closes after three, not one retried forever.
 */
export function isModelDown(error) {
  if (error?.code === 'BACKUP_NOT_ALLOWED') return true;   // #2853 — its own model is down and its backup may not be used: what was asked waits
  if (error?.usage) return false;
  // a refusal is "down" only when the provider says it will clear (overloaded, rate-limited); a 500 that comes back every
  // time is a try, or the line would block the seat for good (#2660 review)
  if (error?.code === 'REFUSED') return error?.status === 503 || error?.status === 429;
  if (error?.code === 'ASSERTION' || error?.name === 'RunawayGenerationError' || Array.isArray(error?.hops)) return false;
  // #2660 review — only a call that never CONNECTED is a model that is down. undici says "fetch failed" for both; the cause
  // code tells them apart. A call that ran out its time, or was reset part-way, reached the model and uses a try: a line
  // handed first on every wake, never charged, would starve the room.
  const code = typeof error?.cause?.code === 'string' ? error.cause.code : (typeof error?.code === 'string' ? error.code : null);
  return code !== null && MODEL_UNREACHABLE.has(code);
}
/** #2854 — the failures that hold the room's messages: a model that is down. A busy minute (429) keeps its own short retry (#2688). */
const holdsAsDown = (error) => isModelDown(error) && error?.status !== 429;
const MODEL_UNREACHABLE = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);
/** #2169 — a refusal the provider will repeat (classifyStatus says refuse or retire): retrying it spends nothing and says it again. */
export function isFailFastRefusal(error) {
  return error?.code === 'REFUSED' && Number.isInteger(error?.status) && ['refuse', 'retire'].includes(classifyStatus(error.status).action);
}
async function postRecoveryLine({ agent, prior, post, onError }) {
  const name = agent.name || agent.seatKey;
  const withheld = Number(prior?.withheld) || 0;
  const body = `✅ ${name}: my model calls work again (they had failed with ${scrubErrorText(prior?.code)} since ${prior?.since ?? 'an unrecorded time'}; ${withheld} repeat notice${withheld === 1 ? '' : 's'} withheld).`;
  try { const r = await post({ author: agent.seatKey, body }); return r?.id ?? null; }
  catch (e) { onError(`[#2169] ${agent.seatKey}: recovery line not posted (${e?.message ?? e})`); return null; }
}

/**
 * One wake. Everything injected.
 *
 *   agent      {seatKey, name?, systemPrompt?, contextPolicy?, model: {model, protocol, baseUrl, sampling?}}
 *   wake       the mentioning message {id, author, body, createdAt}
 *   changes    () => rows from /api/changes (bounded context), may throw → treated as none
 *   callModel  #1198's callModel (injected so a test can stub the transport)
 *   post       ({author, body}) => Promise<{id?}>
 *   ledgerFile where the pre-ledger row goes
 */
/**
 * #2288 — a wake whose board context can't be read HOLDS for the next tick instead of answering blind, up to
 * CONTEXT_HOLD_MAX ticks in a row. Past the bound it answers, and the reply's first line is CONTEXT_UNREADABLE_NOTICE, so
 * the room can tell a blind reply from an informed one (before this, neither the room nor the seat could).
 * `holds` is the count of consecutive ticks already held. Returns whether to hold now and the count to store.
 */
export const CONTEXT_HOLD_MAX = 5;
export const CONTEXT_UNREADABLE_NOTICE = "I couldn't read the board's recent context, so this answers from your message alone.";
export const usesBoardContext = (agent) => (agent?.contextPolicy || 'thread') !== 'artifact-only';   // artifact-only is handed no feed, so has nothing to be blind to
export function contextHoldDecision({ unreadable, holds = 0, max = CONTEXT_HOLD_MAX }) {
  const n = Number.isInteger(holds) && holds > 0 ? holds : 0;
  if (!unreadable) return { hold: false, holds: 0 };
  if (n < max) return { hold: true, holds: n + 1 };
  return { hold: false, holds: 0 };   // the bound is reached: answer (with the notice), and start counting again
}

export async function guestOnce({ agent, wake, changes = () => [], memories = null, desk = null, rulings = null, reactions = null, openGoals = null, priorRefusals = null, priorWithheld = null, withheldStateFile = null, withheldLogFile = null, writeMemory = null, claimCard = null, callModel, mayUseBackup = null, execute = null, maxHops = undefined, post, ledgerFile = ledgerFilePath(), ledgerSink = null, spentToday = null, now = () => new Date().toISOString(), log = () => {}, onError = () => {}, preparePost = null, failureEpisode = null, onFailureEpisode = null, chat = null, asks = null, seen = null, stopNotice = '', backupEpisode = null, onBackupEpisode = null, busyTries = null, onBusyTries = null, cutRetryTimeoutMs = CUT_RETRY_TIMEOUT_MS, priorCutAnswer = false, onCutAnswer = null }) {
  if (!agent?.seatKey) throw new Error('guestOnce: agent.seatKey is required — a post with no seat is actor:null forever (#1193)');
  if (!agent?.model?.model || !agent?.model?.protocol) throw new Error('guestOnce: agent.model {model, protocol} is required');
  // #2660 review — A CHAT WAKE TOUCHES NONE OF THE ROOM'S LOCAL STATE. The withheld files (#1428/#1952) keep a seat's room
  // drafts on this Mac and hand them back to the next wake to publish; a chat draft there is private text in a local file,
  // and a room wake would be invited to post it. The failure episode (#2169) is the room's: a chat failure the room never
  // heard of must not mute its next notice, nor earn it a "works again". One place, so no later path can reach them.
  if (wake?.kind === 'chat') { priorWithheld = null; withheldStateFile = null; withheldLogFile = null; failureEpisode = null; onFailureEpisode = null; priorCutAnswer = false; onCutAnswer = null; }
  const priorCut = Boolean(priorCutAnswer);
  const priorCutTime = priorCutAnswer === 'time';
  const recordCutNotice = async (shown) => {
    if (!onCutAnswer || wake?.kind === 'chat') return;
    try { await onCutAnswer(shown ? (shown === 'time' ? 'time' : 'tokens') : null); }
    catch (x) { onError(`[#2677] ${agent.seatKey}: cut notice not recorded (${x?.message ?? x})`); }
  };
  // #1202 — the budget gate, BEFORE any context is fetched or any call is made.
  if (agent.budgetPerDay != null) {
    const b = await budgetCheck({ agent, spentToday: spentToday || (async () => { throw new Error('no ledger reader'); }) });
    if (!b.allowed) {
      if (b.reason === 'budget-breached') {
        const body = `⛔ ${agent.seatKey} HALTED (#987): daily budget ${b.budget} reached (spent ${b.spent} over ${b.calls} call${b.calls === 1 ? '' : 's'} today). Not answering; a human raises the budget or waits for tomorrow.`;
        if (wake?.kind !== 'chat') { try { await post({ author: agent.seatKey, body }); } catch (e) { onError(`[#1202] halt post failed: ${e?.message ?? e}`); } }   // #2660 — never into the room for a chat wake
      } else {
        // #2769 — an unreadable budget stays quiet in the room; the runner's state file says it once after a second miss.
        onError(`[#2769] ${agent.seatKey}: halted, nothing said in the room: ${b.reason}`);
      }
      return { posted: false, halted: true, reason: b.reason, budget: b };
    }
  }
  let rows = []; let changesUnreadable = false;
  try { rows = changes() || []; } catch (e) { changesUnreadable = true; onError(`[#1201] bounded context unreadable — answering from the mention alone: ${e?.message ?? e}`); }
  // #1226 — a resident reads its OWN memory (owner = seat) before it thinks.
  // Unreadable is not empty: the row says which, and the agent is told nothing
  // rather than told "your memory is empty" — a false empty would teach it
  // that writing is pointless.
  let mem = []; let memState = 'none';
  if (agent.residency === 'resident' && typeof memories === 'function') {
    try { mem = (await memories(agent.seatKey)) || []; memState = 'read'; }
    catch (e) { memState = 'unreadable'; onError(`[#1226] memory unreadable for ${agent.seatKey}; waking without it: ${e?.message ?? e}`); }
  }
  // #2502 — the seat's DESK, read whole before anything else is handed to her and outside the memory budget. A read that
  // throws is UNREADABLE, said in the prompt and on the row, never an empty desk.
  let deskRead = null;
  if (agent.residency === 'resident' && Number.isInteger(agent.deskCard) && typeof desk === 'function') {
    try {
      const c = await desk(agent.deskCard);
      const body = String(c?.description ?? '');
      deskRead = { card: agent.deskCard, body, bytes: Buffer.byteLength(body, 'utf8'), state: 'read' };
    } catch (e) { deskRead = { card: agent.deskCard, unreadable: true, state: 'unreadable' }; onError(`[#2502] desk #${agent.deskCard} unreadable for ${agent.seatKey}; waking without it: ${e?.message ?? e}`); }
  }
  // #1436 — live decisions that bind this seat; unreadable ⇒ none, logged, never a guess.
  let rul = [];
  if (typeof rulings === 'function') { try { rul = (await rulings(agent.seatKey)) || []; } catch (e) { onError(`[#1436] rulings unreadable for ${agent.seatKey}; waking without them: ${e?.message ?? e}`); } }
  else if (Array.isArray(rulings)) rul = rulings;
  // #1441 — the refusals from this seat's previous call, from the BOARD row (the
  // seat's own surface), not the runner's log. Unreadable ⇒ none, logged.
  let refusedMemory = [];
  if (agent.residency === 'resident' && typeof priorRefusals === 'function') {
    try { refusedMemory = (await priorRefusals(agent.seatKey)) || []; }
    catch (e) { onError(`[#1441] prior refusals unreadable for ${agent.seatKey}; waking without them: ${e?.message ?? e}`); }
  }
  // #1428 PRIVACY — WITHHELD-REPLY HAND-BACK. The recoverable body rides in
  // the resident's PRIVATE per-seat file (core/withheld-state.mjs), NOT on
  // the board's model-call row — a successful suppression stores there, a
  // successful receiving wake clears there, a failed call preserves. The
  // `priorWithheld` function parameter (if supplied) overrides the file
  // read for tests; the production wiring is the file itself, so a hostile
  // board query never reveals what the seat wrote.
  let handedWithheld = [];
  if (agent.residency === 'resident') {
    if (typeof priorWithheld === 'function') {
      try { handedWithheld = (await priorWithheld(agent.seatKey)) || []; }
      catch (e) { onError(`[#1428] prior withheld unreadable for ${agent.seatKey}; waking without them: ${e?.message ?? e}`); }
    } else if (withheldStateFile) {
      try { handedWithheld = handBackFromState(withheldStateFile, { cap: 5 }); }
      catch (e) { onError(`[#1428] prior withheld unreadable for ${agent.seatKey}; waking without them: ${e?.message ?? e}`); }
    }
  }
  // #2029 — the reactions read is the runner's; a provider that throws is a FAILED read, said in the prompt, never "none".
  let rx = null;
  if (typeof reactions === 'function') { try { rx = await reactions(agent.seatKey); } catch (e) { rx = { ok: false, reactions: [] }; onError(`[#2029] reactions unreadable for ${agent.seatKey}; waking without them: ${e?.message ?? e}`); } }
  else if (reactions && typeof reactions === 'object') rx = reactions;
  // #2448 — the open `/goal` goals for this wake. A provider that throws is a failed read: the wake goes on without the
  // line (fail quiet), and the log says so. Never 'no goals'.
  let goals = [];
  if (typeof openGoals === 'function') { try { goals = (await openGoals(agent.seatKey)) || []; } catch (e) { onError(`[#2448] open goals unreadable for ${agent.seatKey}; waking without them: ${e?.message ?? e}`); } }
  else if (Array.isArray(openGoals)) goals = openGoals;
  // #2676 — WHAT WAS ASKED OF IT WHILE IT WAS AWAY: read only when "what changed" was cut (most wakes have no gap and do
  // not pay ~2-5 s for it), only for a seat that holds the lookup, and never for one handed no board feed (artifact-only:
  // its page shows no asks, so its turn must not record any as listed). An unreadable read is said, never shown as none.
  let asksRead = null;
  if (typeof asks === 'function' && usesBoardContext(agent) && toolsFor(agent).some((t) => t.function.name === 'missed_list') && Array.isArray(rows) && changesCutLine(rows, rows.slice(-20))) {
    try { asksRead = (await asks(agent.seatKey)) ?? null; } catch (e) { asksRead = { unreadable: true }; onError(`[#2676] asks unreadable for ${agent.seatKey}: ${e?.message ?? e}`); }
  }
  const pageArgs = { agent, wake, openGoals: goals, changes: rows, changesUnreadable, memories: memState === 'unreadable' ? [{ body: '(your memory could not be read this wake — do not conclude it is empty)' }] : mem, rulings: rul, refusedMemory, priorWithheld: handedWithheld, reactions: rx, desk: deskRead, asks: asksRead, stopNotice, cutNotice: priorCut ? (priorCutTime ? 'time' : true) : false };
  // #2653 — THE CONVERSATION, when the seat's setting turns it on. Its budget covers the whole page, so what the page
  // needs without any history (system, tools, what is new, the message) is set aside first and the earlier turns get the
  // rest. The record is the runner's to read; an unreadable record is SAID, never shown as a conversation with no past.
  const chatSet = chatSettings(agent);
  let chatOut = null;
  if (chatSet.on && typeof chat === 'function') {
    // #2653 audit — THE NEWS HAS ITS OWN ALLOWANCE (a quarter of the budget, the message included), trimmed oldest row
    // first, with the count. The conversation gets what is left after the system message, the tools and that allowance,
    // which does not depend on how busy the hour was: only the conversation growing can move the cut.
    const allowance = Math.floor(chatSet.budgetTokens / 4);
    // #2759 — the notes ride in the system message (outside "what is new"), so the budget accounts for their tokens
    // separately: newsOf counts them with what is new, and the reserve takes them out of the system message's tokens.
    const newsOf = (page) => page.slice(1).reduce((n, m) => n + estimateTokens(m.content), 0) + (PAGE_NOTES.get(page) ?? 0);
    const news = newsRows(rows, wake, agent.seatKey);   // filtered BEFORE the trim, so what it takes out is never counted as left out
    // #2705 — the earlier part of the hour (a second read, handed by the runner), at most 20 rows, never counted
    pageArgs.seen = Array.isArray(seen) ? [...newsRows(seen, wake, agent.seatKey)].slice(-20) : [];
    const build = (shown) => buildMessages({ ...pageArgs, changes: shown, chat: { messages: [] } });
    let shownRows = Array.isArray(news) ? keepTotals(news, news.slice(-20)) : news;
    // #2676 review — AFTER A GAP THE QUARTER IS SHARED. The asks once took all of it and left 0 of 563 rows of what
    // changed. What is always there (the message, notes, reactions, goals, the two blocks' own lines) comes first; what is
    // left is split in half between the ask lines and the change rows, and one that needs less gives the other the rest.
    // Floors: at least 5 rows of what changed and 3 asks; if those run over the quarter, the earlier turns make room (the
    // reserve below is what the news really takes), so the whole page stays inside its budget.
    const gap = Boolean(pageArgs.asks) && !pageArgs.asks.unreadable && Array.isArray(news);
    if (gap) {
      const noLines = { ...pageArgs.asks, linesBudget: 0, minLines: 0 };
      const fixed = newsOf(buildMessages({ ...pageArgs, changes: keepTotals(news, []), asks: noLines, chat: { messages: [] } }));
      const room = Math.max(0, allowance - fixed);
      const asksNeed = asksBlock(pageArgs.asks, { wake, agent })?.need ?? 0;
      const changesNeed = Math.max(0, newsOf(buildMessages({ ...pageArgs, changes: shownRows, asks: noLines, chat: { messages: [] } })) - fixed);
      const half = Math.floor(room / 2);
      const asksShare = asksNeed <= half ? asksNeed : Math.min(asksNeed, Math.max(half, room - changesNeed));
      pageArgs.asks = { ...pageArgs.asks, linesBudget: asksShare, minLines: 3 };
    }
    let bare = build(shownRows);
    // #2705 — over the allowance, the earlier part of the hour goes first, oldest first: a new row is never pushed out by it
    while (pageArgs.seen.length && newsOf(bare) > allowance) { pageArgs.seen = pageArgs.seen.slice(1); bare = build(shownRows); }
    const floorRows = gap ? Math.min(5, news.length) : 0;
    while (Array.isArray(shownRows) && shownRows.length > floorRows && newsOf(bare) > allowance) {
      shownRows = keepTotals(news, shownRows.slice(1));
      bare = build(shownRows);
    }
    pageArgs.changes = shownRows;
    const reserve = (estimateTokens(bare[0].content) - (PAGE_NOTES.get(bare) ?? 0)) + estimateTokens(toolsFor(agent)) + Math.max(allowance, newsOf(bare));
    try {
      const rec = (await chat(agent.seatKey)) || {};
      const holding = [...(Array.isArray(wake.messageIds) ? wake.messageIds : []), wake.id].filter((x) => typeof x === 'string' && x);   // #2661 review
      const nowMs = Date.parse(now());
      const w = chatWindow({ rows: rec.rows, posts: rec.posts, cut: rec.cut ?? null, lookupCut: rec.lookupCut ?? null, freshFrom: chatSet.freshFrom, budgetTokens: chatSet.budgetTokens - reserve, holding, now: Number.isFinite(nowMs) ? nowMs : null,
        lookupShareTokens: lookupShareOf(chatSet.budgetTokens),   // #2657 — from the seat's page setting alone, never this wake's reserve
        lookup: toolsFor(agent).some((t) => t.function.name === 'conversation_get') ? 'conversation_get' : null,   // #2714 — offered only when the seat has it
        // #1438 — what the board recorded of earlier cuts, from the runner's chat reader; the seat's writer switch-on time
        // the window hands the builder its share (of the room it is given) and the seat's fresh start
        blockFor: rec.record ? (afterCut, shareTokens, freshFrom) => cutsBlock({ cuts: Array.isArray(rec.record.cuts) ? rec.record.cuts : [], lost: rec.record.lost ?? 0, unreadable: rec.record.unreadable === true, people: rec.record.people ?? null,
          entriesSince: typeof agent.entriesSince === 'string' ? agent.entriesSince : null, shareTokens, freshFrom, afterCut }).text : null });
      chatOut = { state: 'read', ...w, historyBudget: chatSet.budgetTokens - reserve };
      // #2705 — a post that is already one of the shown turns (a hello, or each post a channel seat answered) is not news
      // as well. Taking rows out only shrinks the news, so the page stays inside the budget the window was given.
      const turnIds = new Set(w.shownIds || []);
      if (turnIds.size) pageArgs.seen = pageArgs.seen.filter((c) => !(c?.kind === 'conversation' && turnIds.has(c.id)));
      if (turnIds.size && Array.isArray(pageArgs.changes)) {
        const kept = pageArgs.changes.filter((c) => !(c?.kind === 'conversation' && turnIds.has(c.id)));
        if (kept.length !== pageArgs.changes.length) {
          const prior = Number.isInteger(pageArgs.changes.excluded) ? pageArgs.changes.excluded : 0;
          pageArgs.changes = keepTotals(pageArgs.changes, kept, { excluded: prior + (pageArgs.changes.length - kept.length) });
        }
      }
    } catch (e) {
      onError(`[#2653] conversation record unreadable for ${agent.seatKey}; waking without its earlier turns: ${e?.message ?? e}`);
      chatOut = { state: 'unreadable', cut: null, cutMoved: false, shown: 0, dropped: 0, tokens: 0,
        messages: [{ role: 'user', content: '(Your earlier turns could not be read this wake. Do not conclude there were none; they are on the board\'s record and will be shown next wake.)' }] };
      // #2671 — no earlier turns are shown, so the seat's own posts must remain in "what is new" (as when the
      // conversation is off); only the waking messages stay out, since they are shown last.
      const fallbackNews = newsRows(rows, wake, agent.seatKey, { keepOwn: true });
      pageArgs.seen = Array.isArray(seen) ? [...newsRows(seen, wake, agent.seatKey, { keepOwn: true })].slice(-20) : [];
      let fallbackRows = Array.isArray(fallbackNews) ? keepTotals(fallbackNews, fallbackNews.slice(-20)) : fallbackNews;
      const buildFallback = (shown) => buildMessages({ ...pageArgs, changes: shown, chat: chatOut });
      let fallbackPage = buildFallback(fallbackRows);
      const fallbackFloor = Boolean(pageArgs.asks) && !pageArgs.asks.unreadable && Array.isArray(fallbackNews) ? Math.min(5, fallbackNews.length) : 0;
      while (Array.isArray(fallbackRows) && fallbackRows.length > fallbackFloor && newsOf(fallbackPage) > allowance) {
        fallbackRows = keepTotals(fallbackNews, fallbackRows.slice(1));
        fallbackPage = buildFallback(fallbackRows);
      }
      pageArgs.changes = fallbackRows;
    }
  }
  const messages = buildMessages({ ...pageArgs, ...(chatOut ? { chat: chatOut } : {}) });
  const started = Date.now();
  const base = {
    ledger: 'pre-P6', agent: agent.seatKey, model: agent.model.model, protocol: agent.model.protocol,
    provider: agent.model.baseUrl || null, backupFor: null, promptVersion: agent.promptVersion ?? null,   // #2753 — null own, own model name on a backup call
    wake: { kind: wake.kind || 'mention', messageId: wake.id ?? null, author: wake.author ?? null,
      // #1346 — a channel digest answers MANY messages; the ledger names them all.
      ...(Array.isArray(wake.messageIds) ? { messageIds: wake.messageIds } : {}),
      // #2676 — the asks this page gave a line: a later page leaves them off, once this turn has finished (ok)
      // the same asks, with the same share of the page, that buildMessages showed: the record never names one not shown
      ...(() => { const b = pageArgs.asks && !pageArgs.asks.unreadable ? asksBlock(pageArgs.asks, { wake, agent }) : null; return b && b.listed.length ? { asksListed: b.listed } : {}; })() },
    memory: {
      handed: mem && mem.assembled ? mem.included.length : mem.length, state: memState,
      // #1473 — what she was handed, so "what did she wake with" is answerable after the fact.
      ...(mem && mem.assembled ? { assembly: { budgetBytes: mem.budgetBytes, bytes: mem.bytes, included: mem.included, omitted: mem.omitted.map((o) => o.id) } } : {}),
      // #2502 — which desk she woke with and how big it was, so "did she open with her desk" is answerable after the fact.
      ...(deskRead ? { desk: { card: deskRead.card, bytes: deskRead.unreadable ? null : deskRead.bytes, state: deskRead.state } } : {}),
      ...(refusedMemory.length ? { refusalsHanded: refusedMemory.length } : {}),
      // #1428 PRIVACY — how many withheld replies this wake was told about.
      // Recorded on the row under `memory` (the same block that already names
      // `refusalsHanded`) so a downstream selector can tell "received" from
      // "ignored" by ONE query, and so the graph seat can ask "what did this
      // seat get told on its last wake" over a single block. The text itself
      // is in the resident's private file (cleared on a successful wake that
      // received the hand-back), so the hand-back is one-shot by file, not
      // by a board-side walk.
      ...(handedWithheld.length ? { withheldHanded: handedWithheld.length } : {}),
    },
    contextHanded: { policy: agent.contextPolicy || 'thread', changesRows: (agent.contextPolicy === 'artifact-only') ? 0 : rows.length },
    contextHandedTo: [...(Array.isArray(wake.messageIds) ? wake.messageIds : [wake.id]), ...((agent.contextPolicy === 'artifact-only') ? [] : rows.slice(-20).map((c) => c.id))].filter(Boolean),
    // #1196 — what this seat MAY reach, recorded whether it reached or not: an
    // empty answer from a seat with no grants and one from a seat that looked
    // and found nothing are different facts.
    toolsGranted: toolsFor(agent).map((t) => t.function.name),
    // #2653 — what conversation this wake carried: how many earlier wakes, how many dropped by a cut, and where the cut is.
    // #2656 — and how big the first page was (estimated, like the budget it is held to). A wake's tokensIn is summed over
    // every call in its tool loop, so it is not the page's size once a seat looks something up.
    ...(chatOut ? { chat: { state: chatOut.state, shown: chatOut.shown, dropped: chatOut.dropped, tokens: chatOut.tokens, cut: chatOut.cut,
      ...(chatOut.lookupCut !== undefined ? { lookupCut: chatOut.lookupCut } : {}), historyBudget: chatOut.historyBudget ?? null,
      ...(chatOut.shortened ? { shortened: chatOut.shortened } : {}),   // #2714 — what the newest turn lost to fit, ids and counts only
      // #1438 — the calls this wake's jump dropped (ids only). The runner records the cut where it saves the place (chatCut),
      // in the same state write, so a wake that isn't settled records nothing and the next one cuts again from the old place.
      ...(chatOut.cutMoved && chatOut.droppedCalls?.length ? { droppedCalls: chatOut.droppedCalls } : {}),
      pageTokens: messages.reduce((n, m) => n + estimateTokens(m.content), 0) + estimateTokens(toolsFor(agent)),
      // #2672 — the events this page told the seat (ids and short board lines), kept so later pages show them with this turn
      told: toldOf(Array.isArray(pageArgs.changes) ? pageArgs.changes : []).told } } : {}),
    at: now(),
  };
  // #1196 slice C — THE COLLEAGUE LOOKS THINGS UP. A grant is real: `toolsFor`
  // resolves what this seat may reach, and an ungranted seat takes the original
  // single-call path unchanged, offered no tools at all. Every hop is recorded
  // on the ledger row beside what was said, because the whole argument for this
  // channel is that a claim becomes checkable, not that it becomes correct.
  const tools = toolsFor(agent);
  // ⚠️ THE HOP CEILING IS DEPLOYMENT DATA, NOT A CONSTANT. Every hop is a full
  // model call, so this number multiplies whatever the slowest thing on THIS
  // machine is. On the box that built it — a 12B model sharing 24 GB with two
  // other local workloads — four hops is minutes. On a host with room, or
  // pointed at a hosted frontier model, the same four hops may be seconds.
  // Neither number is a property of this loop, and hard-coding a ceiling low
  // enough for the cramped case would spend everyone's capability to buy our
  // latency. It rides on the agent, beside its model and sampling, so an
  // operator sets it against their own hardware; the row records what was
  // actually spent, so a deployment can learn its own number rather than
  // inherit ours.
  const hopCeiling = maxHops ?? agent.maxHops ?? agent.model?.maxHops;
  const useTools = tools.length > 0 && typeof execute === 'function';

  // #1260 — THE AGENT'S `thinking` REACHES THE WIRE, and it must ride EVERY branch.
  //
  // callModel resolves `opts.thinking ?? agent.thinking`, where its `agent` is the
  // MODEL SPEC we hand it. The board agent's own field arrives only if we put it in
  // opts, and `??` then gives the ruled semantics exactly: the seat's value wins when
  // set, the model's applies when the seat has none. `false` is a value rather than an
  // absence, which is why this tests for a boolean and not for truthiness.
  //
  // ⚠️ THREE CALL SITES, and I found the third only because a uniqueness assert in my
  // own patch script refused:
  //     1  runToolLoop      — production: the branch any tool-granted seat takes.
  //     2  callModel        — the no-tool branch, the one #1260's wire tests measure.
  //     3  runToolLoop again — #1246b's narration retry, a second turn granted to a
  //                            seat that announced a lookup instead of performing one.
  // Fixing only the measured branch would have turned every test in that file green
  // and changed nothing on a live turn.
  const thinkingOpt = typeof agent.thinking === 'boolean' ? { thinking: agent.thinking } : {};
  // #2385 — one stable x-opencode-session for every call in this wake (or its
  // conversation), across tool hops, retries and the narration retry — ONLY
  // when the model explicitly opted in as OpenCode Go. Other providers never
  // receive the session option at all.
  // #1258 — sampling is the SEAT's behaviour (its temperature rides on agent.model.sampling), so the backup gets it too; the
  // backup's own registered defaults (maxTokens) sit underneath
  const samplingFor = (spec) => (spec === agent.model ? (agent.model.sampling || {}) : { ...(spec.sampling || {}), ...(agent.model.sampling || {}) });
  const sessionFor = (spec) => { const ws = isOpencodeGoModel(spec) ? opencodeSessionId({ seatKey: agent.seatKey, wake }) : null; return ws ? { session: ws } : {}; };
  // #2695 — THE BACKUP MODEL. A failure that is a used-up plan or credit, or a provider that is down (backupDecision), is
  // answered by the backup in the same wake; the refused try of the seat's own model is on the record as its own row.
  // While on the backup, the own model is tried at most once an hour, or once its provider's stated time has passed.
  // #838 — a backup its provider has said is gone (410) is not tried again while the record still names that same model
  const backupSpec = usableBackup(agent, backupEpisode);   // #2716 — the place rule is checked at run time too
  // #2853 — a backup that takes a private conversation outside: may it be tried now? Asked at most once more after a no
  let refusedNow = false;
  const may = mayUseBackup ?? (async (spec) => !leavesPrivate(agent.model, spec));   // a caller with no door of its own: no
  const backupAllowed = async () => { if (!refusedNow) refusedNow = !(await may(backupSpec)); return !refusedNow; };
  if (!backupSpec && agent.backupModel?.spec && backupPlaceError(agent.model, agent.backupModel.spec, agent.backupModel.key)) onError(`[#2716] ${agent.seatKey}: its backup ${agent.backupModel.key} is outside its own model's private address (#2720), so the backup is not used`);
  const callNowMs = Date.parse(String(now())) || Date.now();
  // #2695 review — an episode is about ONE own model: when the seat has been given another, it is dropped (silently)
  let staleEpisode = false;
  if (backupEpisode?.since && backupEpisode.ownModel && backupEpisode.ownModel !== agent.model.model) { backupEpisode = null; staleEpisode = true; }
  const retryMs = agent.backupModel?.asks ? PRIVATE_RETRY_MS : undefined;
  let calledSpec = (backupSpec && backupEpisode?.since && !primaryDue(backupEpisode, callNowMs, retryMs) && await backupAllowed()) ? backupSpec : agent.model;
  // #2844 — the second short refusal in a row for one of this wake's messages is the backup's, and so is one met while the
  // seat is on its backup already (the hourly try of its own model)
  const wakeKeys = busyKeys(wake); const wasBusy = Array.isArray(busyTries) ? busyTries : [];
  const decide = (e, opts) => busyStep(backupDecision(e, callNowMs, opts), Boolean(backupEpisode?.since) || wakeKeys.some((k) => wasBusy.includes(k)));
  let switched = null;   // { why, resetAround } when this wake moved to the backup
  let primaryTried = calledSpec === agent.model;
  const useSpec = (spec) => { calledSpec = spec; base.model = spec.model; base.protocol = spec.protocol; base.provider = spec.baseUrl || null; base.backupFor = spec !== agent.model ? agent.model.model : null; };
  if (calledSpec !== agent.model) useSpec(calledSpec);
  let result; let hops = []; let lookupResults = []; let modelCalls = 1; let stoppedBecause = null; let finalTurn = null;   // #1444, #2657
  let sawCut = false; let preRecordedCut = null; let cutRetry = null; let cutLookups = {};
  const runCall = async (spec, msgs, opts) => {
    if (useTools) {
      const loop = await runToolLoop({
        agent: spec, messages: msgs, tools, execute, callModel,
        ...(hopCeiling === undefined ? {} : { maxHops: hopCeiling }),
        desk: (agent.toolGrants || []).includes('desk_rewrite'),
        opts,
      });
      return { loop };
    }
    return { direct: await callModel(spec, msgs, opts) };
  };
  const applyCallOutcome = (outcome, retryOf = null) => {
    if (outcome.loop) {
      const loop = outcome.loop;
      // #1294 — CARRY THE LOOP'S USAGE. This line said `usage: null`, so even
      // once runToolLoop summed it the ledger would still record nothing:
      // tokens null ⇒ cost 0 ⇒ `spent >= budget` never true.
      result = { text: loop.text, stopReason: 'stop', usage: loop.usage ?? null, anomalies: loop.anomalies ?? [] };   // #2838 — the notes too: dropped here, a seat with lookups never recorded one
      hops = loop.hops; lookupResults = loop.results ?? []; modelCalls = loop.modelCalls; stoppedBecause = loop.stoppedBecause; finalTurn = loop.finalTurn ?? null;
      // #1444 — a closing answer that IS a decline is classified by the same
      // predicate the publish gate uses, so the row and the room agree.
      if (finalTurn === 'answered' && textHasStandaloneSentinel(loop.text)) finalTurn = 'declined';
    } else {
      result = outcome.direct;
    }
    if (retryOf) {
      if (Array.isArray(retryOf.hops)) hops = retryOf.hops;
      if (Array.isArray(retryOf.results)) lookupResults = retryOf.results;
    }
  };
  try {
   for (;;) {
   try {
    const sessionOpt = sessionFor(calledSpec);
    const outcome = await runCall(calledSpec, messages, { ...sessionOpt, ...samplingFor(calledSpec), ...thinkingOpt });
    applyCallOutcome(outcome);
    break;
   } catch (e) {
    if (isCutLengthError(e) && !sawCut) {
      // #2677 — THE ANSWER WAS CUT AT THE LENGTH LIMIT. Record this try as
      // today, then make exactly ONE retry with the cut request appended, the
      // conversation so far, and NO tools: the retry keeps the guest's own
      // token limit and is bounded by time instead. The cut text is never
      // kept: the error's excerpt does not ride the row, the state, the logs,
      // or the retry — only the fixed instruction and the retry's own answer do.
      sawCut = true;
      const cutRow = { ...base, ok: false, error: e?.message ?? String(e), latencyMs: Date.now() - started,
        usage: e?.usage ?? null, stopReason: e?.stopReason ?? null, attempts: e?.attempts ?? null, anomalies: e?.anomalies ?? [],
        modelCalls: Number.isInteger(e?.modelCalls) ? e.modelCalls : 1 };
      cutLookups = {
        ...(Array.isArray(e?.hops) ? { toolHops: e.hops } : {}),
        ...(Array.isArray(e?.results) && e.results.length ? { lookupResults: e.results } : {}),
      };
      const sampling = samplingFor(calledSpec);
      const retryMessages = [...(e?.messages ?? messages), { role: 'user', content: CUT_RETRY_MESSAGE }];
      // #2677 — the retry keeps the guest's own token limit (no shorter cap) and is bounded by TIME instead: at most
      // three minutes, or what the wake has left (the runner's clock.limit already picks the smaller of the two).
      const retryOpts = { ...sessionFor(calledSpec), ...sampling, ...thinkingOpt, timeoutMs: cutRetryTimeoutMs };
      const retryStarted = Date.now();
      try {
        const retryOut = await callModel(calledSpec, retryMessages, retryOpts);
        await recordLedger({ sink: ledgerSink, file: ledgerFile, row: cutRow, onError });
        applyCallOutcome({ direct: retryOut }, { hops: e?.hops, results: e?.results });
        break;
      } catch (e2) {
        const elapsedMs = Math.max(0, Date.now() - retryStarted);
        if (isNoTimeLeftError(e2)) {
          // no time left for the retry: no second try, the cut failure stands, and the row says the clock refused it
          cutRetry = { endedBy: 'no-time', elapsedMs };
          preRecordedCut = { ...cutRow, cutRetry, ...cutLookups };
          await recordLedger({ sink: ledgerSink, file: ledgerFile, row: preRecordedCut, onError });
          throw e;
        }
        await recordLedger({ sink: ledgerSink, file: ledgerFile, row: cutRow, onError });
        if (isCutLengthError(e2)) cutRetry = { endedBy: 'tokens', elapsedMs };
        else if (isModelTimeoutError(e2)) cutRetry = { endedBy: 'time', elapsedMs };
        throw e2;
      }
    }
    // #2695 — the seat's own model refused in a way the backup answers: record the refused try, then the backup
    const d = (backupSpec && calledSpec === agent.model) ? decide(e) : { use: false };
    if (!d.use || !(await backupAllowed())) throw e;
    const refusedRow = { ...base, ok: false, error: e?.message ?? String(e), latencyMs: Date.now() - started, usage: null, stopReason: e?.stopReason ?? null, attempts: e?.attempts ?? null, movedToBackup: backupSpec.model };
    await recordLedger({ sink: ledgerSink, file: ledgerFile, row: refusedRow, onError });
    log(`[#2695] ${agent.seatKey}: ${agent.model.model} refused (${d.why}); the backup ${backupSpec.model} answers this wake`);
    switched = d; useSpec(backupSpec);
   }
   }
  } catch (e) {
    const cutFailure = isCutLengthError(e);
    const reuseCutRow = Boolean(preRecordedCut && cutFailure);
    // #1435 — THE FAILED ROW CARRIES WHAT THE CALL SPENT. The adapter attaches
    // usage + finish reason to its errors, and the tool loop attaches the
    // wake's summed usage and hops; without them a failed row is blind exactly
    // where the question lives ("did it spend its whole budget thinking?").
    const row = reuseCutRow ? preRecordedCut : { ...base, ok: false, error: e?.message ?? String(e), latencyMs: Date.now() - started,
      usage: e?.usage ?? null, stopReason: e?.stopReason ?? null, attempts: e?.attempts ?? null, anomalies: e?.anomalies ?? [],
      ...(Array.isArray(e?.hops) ? { toolHops: e.hops, modelCalls: e.modelCalls ?? null } : {}),
      ...(sawCut ? { modelCalls: 1, ...(cutRetry ? { cutRetry } : {}), ...cutLookups } : {}) };
    if (!reuseCutRow) await recordLedger({ sink: ledgerSink, file: ledgerFile, row, onError });
    if (sawCut) await recordCutNotice(cutRetry?.endedBy === 'time' ? 'time' : 'tokens');
    onError(`[#1201] model call failed for ${agent.seatKey}; NO post made: ${row.error}`);
    // #2695 / #838 — the backup itself is gone for good: said once, and never tried again until the record names another
    if (backupSpec && calledSpec === backupSpec && e?.retire) {
      try { await post({ author: agent.seatKey, body: `⛔ ${agent.name || agent.seatKey}: my backup model (${backupSpec.modelKey || backupSpec.model}) is gone: its provider says it no longer exists. I won't use it again; someone can set another backup.` }); } catch (x) { onError(`[#2695] ${agent.seatKey}: the gone-backup line was not posted (${x?.message ?? x})`); }
      if (onBackupEpisode) { try { await onBackupEpisode({ gone: backupSpec.model }); } catch (x) { onError(`[#2695] ${agent.seatKey}: the gone backup was not recorded (${x?.message ?? x})`); } }
    }
    // #1420 — the failure is not an answer, but it is SAID. 2026-09-19 15:37Z:
    // a resident woke on a job, the call died `fetch failed` after 7.7 min, the
    // wake was marked answered (rightly — #1254, no retry-forever) and nobody
    // was told for 77 minutes; from the board it read as a resident ignoring
    // a human. One line, by the seat, where the mention came from, naming
    // nobody (so it wakes nobody): the asker learns in the same minute and a
    // second mention is a deliberate retry. A failure of the line itself is
    // logged and never thrown — the ledger row already holds the truth.
    // #2169 — but once per failure EPISODE, not once per wake: the same (provider, code) again is withheld and counted.
    const nowMs = Date.parse(String(now())) || Date.now();
    // #2854 — a model that is down. A private chat line already waits by its own rule (chatOutcomeOf), and the room is not told of it.
    const down = wake?.kind !== 'chat' && holdsAsDown(e) ? downHold(failureEpisode, nowMs) : null;
    const key = failureEpisodeKey({ agent, error: e });
    // one outage is one episode, whatever shape its next failure takes (a closed port, then a 503 while it starts)
    if (down && failureEpisode?.holdKind === 'down' && failureEpisode.provider === key.provider) key.code = failureEpisode.code;
    const episode = failureNoticeDecision({ prior: failureEpisode, key, at: now() });
    // #2688 — a used-up plan puts the seat on hold for one step; the step rides the episode, so the recovery line ends both
    // #2695 review — the seat's own model failed in a way the backup answers, but too late to redo this call (it had spent
    // tokens, e.g. a plan that ran out after a lookup). No hold: the episode starts now and says so once, the message stays
    // owed, and the next run is answered by the backup. An open failure episode is closed without a line.
    const lateMove = backupSpec && calledSpec === agent.model ? decide(e, { ignoreUsage: true }) : { use: false };
    if (lateMove.use && await backupAllowed()) {
      const nowIso = new Date(callNowMs).toISOString();
      if (!backupEpisode?.since) {
        try { await post({ author: agent.seatKey, body: toBackupLine(agent, agent.model, backupSpec, lateMove.why) }); } catch (x) { onError(`[#2695] ${agent.seatKey}: the backup line was not posted (${x?.message ?? x})`); }
      }
      const ep = { ...(backupEpisode?.since ? backupEpisode : { since: nowIso, why: lateMove.why, backupModel: backupSpec.modelKey || backupSpec.model }), ownModel: agent.model.model, lastPrimaryTryAt: nowIso, resetAround: lateMove.resetAround ?? null };
      if (onBackupEpisode) { try { await onBackupEpisode(ep); } catch (x) { onError(`[#2695] ${agent.seatKey}: the backup episode was not recorded (${x?.message ?? x})`); } }
      if (failureEpisode && onFailureEpisode) { try { await onFailureEpisode(null); } catch (x) { onError(`[#2169] ${agent.seatKey}: failure episode not cleared (${x?.message ?? x})`); } }
      return { posted: false, reason: 'model-failed', ledger: row, movedToBackup: true };
    }
    // #2844 — the first short refusal: written down, and the message stays owed. Nothing is said: the next run answers it, and
    // "name me again" would be untrue. If it can't be written down it ends as it always did, or it would be the first for ever.
    if (lateMove.busy && onBusyTries) {
      try {
        await onBusyTries([...new Set([...wasBusy, ...wakeKeys])].slice(-BUSY_KEPT));
        log(`[#2844] ${agent.seatKey}: ${agent.model.model} is busy; the next run asks again, and its backup answers if it still is`);
        return { posted: false, reason: 'model-failed', ledger: row, busyOnce: true, modelDown: isModelDown(e) };
      } catch (x) { onError(`[#2844] ${agent.seatKey}: the busy try was not recorded (${x?.message ?? x})`); }
    }
    const hold = planHoldFromError(e, nowMs) ?? down;
    const { holdUntil: _h, resetAround: _r, holdOf: _o, holdKind: _k, holdProvider: _p, ...plainNext } = episode.next;
    // #2695 review — a hold says which model it came from: the runner passes over the own model's hold when a backup is
    // set, and keeps the one the backup caused (both used up)
    // #2753 — and which provider: a hold follows its model's provider, so switching provider ends it while another model
    // on the same provider keeps it
    const heldSpec = e?.code === 'BACKUP_NOT_ALLOWED' ? agent.model : calledSpec;   // #2853 — it waits for its own model, not for the backup
    const holdOf = backupSpec && heldSpec === backupSpec ? 'backup' : 'own';
    const nextEpisode = hold ? { ...plainNext, ...(hold.until ? { holdUntil: hold.until } : {}), resetAround: hold.resetAround, holdOf, holdKind: hold.kind, holdProvider: modelProvider(heldSpec) } : plainNext;
    // #2688 review — a failure that BECOMES a hold is said once even inside an open episode (a busy-minute 429 just before the
    // plan ran out shares its key, and would otherwise swallow the line); renewals of the hold say nothing new
    const sayIt = episode.post || Boolean(hold && !failureEpisode?.holdUntil && !failureEpisode?.holdKind);
    const cutKind = cutFailure ? 'tokens' : (cutRetry?.endedBy === 'time' ? 'time' : false);
    const failureLine = sayIt ? await postFailureLine({ agent, wake, error: row.error, latencyMs: row.latencyMs, post, onError, hold, nowMs, cut: cutKind }) : null;
    if (onFailureEpisode) { try { await onFailureEpisode(nextEpisode); } catch (x) { onError(`[#2169] ${agent.seatKey}: failure episode not recorded (${x?.message ?? x})`); } }
    return { posted: false, reason: 'model-failed', ledger: row, failureLine, failureWithheld: !sayIt, failFast: isFailFastRefusal(e), modelDown: isModelDown(e), ...(hold ? { held: true, holdUntil: hold.until, resetAround: hold.resetAround } : {}) };
  }
  if (wasBusy.length && onBusyTries) { try { await onBusyTries(null); } catch (x) { onError(`[#2844] ${agent.seatKey}: the busy tries were not cleared (${x?.message ?? x})`); } }   // a call worked: the count starts again
  // #2695 — the room hears once when the seat moves to its backup and once when it moves back; an hourly try of its own
  // model that is refused says nothing, and only moves the time of the next try.
  if (backupSpec) {
    const nowIso = new Date(callNowMs).toISOString();
    let ep = backupEpisode;
    if (switched && !backupEpisode?.since) {
      ep = backupStart({ agent, backup: backupSpec, d: switched, at: nowIso });
      try { await post({ author: agent.seatKey, body: toBackupLine(agent, agent.model, backupSpec, switched.why) }); } catch (x) { onError(`[#2695] ${agent.seatKey}: the backup line was not posted (${x?.message ?? x})`); }
    } else if (switched) {
      ep = { ...backupEpisode, ownModel: agent.model.model, lastPrimaryTryAt: nowIso, resetAround: switched.resetAround ?? null };   // a stated time is used once (review)
    } else if (primaryTried && backupEpisode?.since) {
      ep = null;
      try { await post({ author: agent.seatKey, body: backFromBackupLine(agent, agent.model, backupEpisode, nowIso) }); } catch (x) { onError(`[#2695] ${agent.seatKey}: the back-again line was not posted (${x?.message ?? x})`); }
    }
    if ((ep !== backupEpisode || staleEpisode) && onBackupEpisode) {   // a stale episode is recorded as dropped (null) when nothing replaced it
 try { await onBackupEpisode(ep); } catch (x) { onError(`[#2695] ${agent.seatKey}: the backup episode was not recorded (${x?.message ?? x})`); } }
  }
  // #2169 — the first call that works after an episode says so, once, and ends the episode.
  if (failureEpisode) {
    // #2695 review — the backup answering is not "my model calls work again": moving to it closes the failure without a line
    if (!(backupSpec && calledSpec === backupSpec)) await postRecoveryLine({ agent, prior: failureEpisode, post, onError });
    if (onFailureEpisode) { try { await onFailureEpisode(null); } catch (x) { onError(`[#2169] ${agent.seatKey}: failure episode not cleared (${x?.message ?? x})`); } }
  }
  // #1246b — A NARRATED LOOKUP GETS ONE CHANCE TO BECOME A REAL ONE.
  //
  // Measured on this board 2026-09-06: of seven genuine asks to look something
  // up, six produced NO tool call, and several announced the lookup instead —
  // "I will search for the genesis prompt and read it." The wake then ends.
  // There is no later turn, so that promise cannot be kept by construction,
  // and the person is left waiting for a reply that will never come.
  //
  // ⛔ THE PROMPT ALREADY FORBIDS THIS IN THREE CONSECUTIVE CLAUSES and lost
  // every time. So the answer is not a fourth clause. It is a MOVE the loop
  // makes: hand the seat its own sentence back, with the tools still open and
  // BOTH roads named — look now, or decline and end it honestly. #1251's whole
  // finding is that an exit has to be something a seat can DO under pressure,
  // not something it is told it may do.
  //
  // Bounded to ONE extra call. A retry that can retry is a budget with no floor.
  let narrationRetry = null;
  if (useTools && hops.length === 0) {
    const announced = announcedLookup(result?.text ?? '');
    if (announced) {
      narrationRetry = { phrase: announced.phrase, outcome: 'no-change' };
      try {
        const again = await runToolLoop({
          agent: calledSpec, tools, execute, callModel,
          messages: [...messages,
            { role: 'assistant', content: String(result?.text ?? '') },
            { role: 'user', content: performOrDeclineNudge(announced.phrase) }],
          ...(hopCeiling === undefined ? {} : { maxHops: hopCeiling }),
          desk: (agent.toolGrants || []).includes('desk_rewrite'),
          opts: { ...sessionFor(calledSpec), ...samplingFor(calledSpec), ...thinkingOpt },
        });
        modelCalls += again.modelCalls;
        if (again.hops.length) {
          hops = again.hops; lookupResults = again.results ?? []; stoppedBecause = again.stoppedBecause;
          // #1294 — the retry is a SECOND PAID TURN. Keeping only the first
          // call's usage under-bills exactly the wakes that cost most: the
          // ones that needed a nudge and then went and did the work.
          result = { text: again.text, stopReason: 'stop', usage: sumUsage(result?.usage, again.usage), anomalies: [...new Set([...(result?.anomalies ?? []), ...(again.anomalies ?? [])])] };
          narrationRetry.outcome = 'looked';
        } else if (String(again.text || '').trim()) {
          // #1294 — the retry is a SECOND PAID TURN. Keeping only the first
          // call's usage under-bills exactly the wakes that cost most: the
          // ones that needed a nudge and then went and did the work.
          result = { text: again.text, stopReason: 'stop', usage: sumUsage(result?.usage, again.usage), anomalies: [...new Set([...(result?.anomalies ?? []), ...(again.anomalies ?? [])])] };
          narrationRetry.outcome = 'answered-without-looking';
        }
      } catch (e) {
        // ⚠️ A FAILED NUDGE MUST NOT COST THE ANSWER. The first reply is still
        // the seat's reply; losing it to a retry would make this fix worse
        // than the defect. Recorded, not raised.
        narrationRetry.outcome = 'retry-failed';
        narrationRetry.error = e?.message ?? String(e);
        onError(`[#1246b] nudge failed for ${agent.seatKey}: ${narrationRetry.error}`);
      }
      onError(`[#1246b] ${agent.seatKey} announced a lookup it had not made ("${announced.phrase}") — nudged; outcome: ${narrationRetry.outcome}`);
    }
  }
  // #1196 — THE TOOL RECORD BELONGS ON EVERY ROW, not only the happy one. A
  // wake that spent four model calls and produced nothing is precisely the one
  // an operator needs the hops for; a row that drops them reads as a wake that
  // never looked, which is the same lie as a dropped tool call one layer up.
  // #2657 — what each lookup handed the model rides the row to the board, which keeps it privately (never in toolHops);
  // recordLedger keeps no copy of it in the local file
  const toolRecord = { toolHops: hops, modelCalls, ...(stoppedBecause ? { stoppedBecause } : {}), ...(finalTurn ? { finalTurn } : {}),   // #1444 — what the ceiling's closing call did
    ...(lookupResults.length ? { lookupResults } : {}) };
  const raw = String(result?.text ?? '').trim();
  // #2631 — a tool call the model WROTE as text (its lookups had run out, so the closing call had no tools) is taken
  // out before anything is posted. It did not run; the full reply is kept privately so the next wake is told which.
  const markup = stripToolCallMarkup(raw);
  const unrunCalls = markup.removed ? (markup.calls.length ? markup.calls : ['an unnamed tool']) : [];
  const unrunReason = unrunCalls.length ? `tool-call-not-run:${unrunCalls.join(',')}` : null;
  const replyText = markup.removed || markup.trimmed ? markup.text : raw;   // trimmed alone: closing tags only, nothing lost
  // #1226 — directives come OUT of the post before it is made.
  const { post: text, remember, claims } = agent.residency === 'resident' ? splitDirectives(replyText) : { post: replyText, remember: [], claims: [] };
  if (!text && !remember.length && unrunCalls.length) {
    // #2631 — nothing but the call: nothing is posted. Private file FIRST (#1428's order), then the row says why.
    let withheldStateOutcome = null;
    if (agent.residency === 'resident' && withheldStateFile) {
      try { writePending(withheldStateFile, { text: raw, reason: unrunReason, wakeId: wake?.id ?? null, at: now() }); withheldStateOutcome = 'retained'; }
      catch (e) { withheldStateOutcome = 'retain-failed'; onError(`[#2631] withheld-state retain failed for ${agent.seatKey}: ${e?.message ?? e}`); }
    }
    const row = { ...base, ...toolRecord, ok: false, error: `the closing reply was only a tool call (${unrunCalls.join(', ')}), which did not run; nothing was posted`,
      withheldReason: 'tool-call-not-run', ...(withheldStateOutcome ? { withheldStateOutcome } : {}),
      stopReason: result?.stopReason ?? null, usage: result?.usage ?? null, anomalies: result?.anomalies ?? [], latencyMs: Date.now() - started };
    await recordLedger({ sink: ledgerSink, file: ledgerFile, row, onError });
    if (sawCut) await recordCutNotice(cutRetry?.endedBy === 'time' ? 'time' : 'tokens');
    return { posted: false, reason: 'tool-call-not-run', ledger: row };
  }
  if (!text && !remember.length) {
    const row = { ...base, ...toolRecord, ok: false, error: 'empty reply', stopReason: result?.stopReason ?? null, usage: result?.usage ?? null, anomalies: result?.anomalies ?? [], latencyMs: Date.now() - started };
    await recordLedger({ sink: ledgerSink, file: ledgerFile, row, onError });
    if (sawCut) await recordCutNotice(cutRetry?.endedBy === 'time' ? 'time' : 'tokens');
    return { posted: false, reason: 'empty-reply', ledger: row };
  }
  // #1254 — THE BOUNDARY. Directives came out above; what remains is either a
  // marked reply or it is not a post at all. A drop is recorded rather than
  // logged: a gate that only writes to a log is a gate nobody can count, and
  // the rate of real replies lost to a missing marker is the number this
  // change lives or dies on.
  const gate = text ? splitPublishMarker(text) : { publish: false, reason: 'no-text' };
  const publishBody = gate.publish ? gate.body : null;
  // #1428 REVIEW — TWO LOCAL DIAGNOSTIC SHAPES, NOT ONE. The pre-fix
  // onError line carried `text.slice(0, 120)` for every drop. That 120-char
  // head of the recoverable body was enough of the deliberation to leak on a
  // long withheld reply. The privacy contract is that the recoverable body
  // lives only on the resident's PRIVATE sidecar; the runner's onError log
  // line is in-process and not public, but a log line is somewhere a future
  // reader might accidentally publish.
  //
  //   - DECLINE drop (gate.reason === 'declined'): STABLE REASON ONLY. The
  //     reason names what happened — "declined" — and nothing of the body.
  //     The withheld text lives only on the private sidecar.
  //   - NON-DECLINE drop (empty-after-marker, empty, no-text, …): the prior
  //     shape carried the 120-char head. The body here is NOT a recoverable
  //     deliberation — it is the marker-padded text that the runner saw —
  //     and the prior 120-char head IS the contract. Restored as-is.
  if (text && !gate.publish) {
    if (gate.reason === 'declined') onError(`[#1351] ${agent.seatKey} produced text that was not published (declined): reason=declined`);
    // #2660 — a belt: a non-decline drop's text is only marker lines today (splitPublishMarker), but a chat wake logs no text
    else if (wake?.kind === 'chat') onError(`[#1351] ${agent.seatKey} produced text that was not published (${gate.reason}): reason only, a chat wake's text is not logged`);
    else onError(`[#1351] ${agent.seatKey} produced text that was not published (${gate.reason}): "${text.slice(0, 120)}"`);
  }

  let posted = null;
  // #1368 — a wake that came from one card thread is answered in that thread.
  // #1401 — REPLY WHERE ASKED, second kind: a post tagged into a 1:1 talk is
  // answered with the same tag, so the answer lands in the asker's view. The
  // post stays board-level either way; the tag is only what the view filters.
  // #1631 — `preparePost` (optional) makes the publication durable BEFORE it is attempted: the runner stores the exact
  // payload and its requestId, so a run killed after the POST (or before it lands) re-sends THAT payload instead of
  // regenerating a different reply under the same key. If preparing fails, nothing is posted (post-failed, still owed).
  try {
    if (publishBody) {
      // #2288 — a reply made without the board's context says so on its first line
      let payload = { author: agent.seatKey, body: (changesUnreadable && (agent.contextPolicy || 'thread') !== 'artifact-only') ? `${CONTEXT_UNREADABLE_NOTICE}\n\n${publishBody}` : publishBody, ...(typeof wake?.attachedTo === 'string' && wake.attachedTo ? { attachedTo: wake.attachedTo } : {}), ...(replyTalkFor(wake, agent.seatKey) ? { conversation: replyTalkFor(wake, agent.seatKey) } : {}) };   // #1446 — only into the seat's OWN talk
      // #2660 — a chat wake's reply goes to the chat only, naming every line it was handed (one answer settles the batch)
      if (wake?.kind === 'chat') payload = { author: agent.seatKey, body: payload.body, chat: true, answers: Array.isArray(wake.messageIds) ? wake.messageIds : [] };
      if (typeof preparePost === 'function') payload = await preparePost(payload);
      posted = await post(payload);
    }
  }
  catch (e) {
    const row = { ...base, ...toolRecord, ok: false, error: `post failed: ${e?.message ?? e}`, stopReason: result.stopReason, usage: result.usage, latencyMs: Date.now() - started };
    await recordLedger({ sink: ledgerSink, file: ledgerFile, row, onError });
    return { posted: false, reason: 'post-failed', ledger: row };
  }
  // #1226 — the write to memory, AFTER the post: a memory failure must not
  // suppress the answer, and it is recorded on the row either way.
  const memoryWritten = [];
  const memoryRefused = [];
  const memoryMarked = [];
  for (const line of remember) {
    // #1240 — THE GUARD, before the sink. A remembered card number with no
    // fetched row behind it is how one wake's guess becomes every later wake's
    // premise. #2511: the note is KEPT and MARKED instead of refused (a refusal
    // threw away true notes too, about one in three of one guest's). The mark
    // rides on the note, so every later wake reads the number as unchecked; it
    // is on the row too, because a guard that works silently is
    // indistinguishable from one that never fired.
    const unbacked = unbackedCards(line, hops, { deskCard: deskRead?.state === 'read' ? deskRead.card : null });
    const body = unbacked.length ? line + noteMark(unbacked) : line;
    if (unbacked.length) memoryMarked.push({ line, cards: [...new Set(unbacked)].sort((a, b) => a - b) });
    if (typeof writeMemory !== 'function') { onError(`[#1226] ${agent.seatKey} asked to remember but no memory sink is wired: "${line.slice(0, 80)}"`); continue; }
    // #1240 — PROVENANCE: the memory names the call that produced it, so any
    // claim in the store can be traced to the wake and the row that made it.
    try { const w = await writeMemory({ owner: agent.seatKey, title: line, body, wake: wake.id ?? null, fromCall: base.at ?? null, hops: hops.length }); memoryWritten.push(w?.id ?? true); }
    catch (e) { onError(`[#1226] memory write failed for ${agent.seatKey}: ${e?.message ?? e}`); memoryWritten.push({ error: e?.message ?? String(e) }); }
  }
  // Standing in claims: honoured only under the grant; a refused one is on the row.
  const claimed = [];
  for (const n of claims) {
    if (!(agent.toolGrants || []).includes('card_claim')) { claimed.push({ card: n, ok: false, reason: 'no card_claim grant' }); continue; }
    if (typeof claimCard !== 'function') { claimed.push({ card: n, ok: false, reason: 'no claim sink wired' }); continue; }
    try { await claimCard(n, agent.seatKey); claimed.push({ card: n, ok: true }); }
    catch (e) { claimed.push({ card: n, ok: false, reason: e?.message ?? String(e) }); }
  }
  // #1196 — THE CHECKABLE PAIR. `toolHops` says what was fetched and how many
  // rows came back; `postedText` says what was claimed on the strength of it.
  // Side by side in one row, a reader can finally ask whether the rows support
  // the sentence — including the case that defeated every rule we tried
  // tonight: zero rows and a confident answer.
  // #1246 — THE CONTRADICTION, RECORDED. A post claiming a completed lookup
  // from a wake that called no tool is checkable without judging the content,
  // because both halves are facts about this row. Recorded and logged; the
  // post is NOT blocked. Deciding to intervene is a separate argument, and a
  // false accusation of fabrication is worse than the fabrication.
  //
  // ⚠️ ALWAYS SET, including the empty case — the same reason toolHops is
  // emitted at zero. A field present only when it fired makes "which wakes
  // were clean" a query by absence, and a reader would have to know to ask
  // for a missing field.
  const lookupClaims = unbackedLookupClaims(publishBody ?? '', hops);   // #1254: a claim nobody was told is not a claim on the room
  if (lookupClaims.length) onError(`[#1246] ${agent.seatKey} — ${lookupClaimNote(lookupClaims)}`);
  // #1254 — `stopReason` is what a drop is COUNTED by, on this ledger and on
  // the presence plugin's, so the two halves answer one query. It overwrites the model's
  // own stop reason on a drop (kept as `modelStopReason`) precisely so the
  // count cannot be diluted by the model's word for how it finished.
  const dropped = Boolean(text) && !gate.publish;
  // #1351 — a decline is the seat's act; a drop is the boundary's. The word
  // on the row says which, so "how often is this seat silenced" is one query
  // that does not count decisions as losses.
  const declined = dropped && gate.reason === 'declined';
  const reason = dropped ? (declined ? 'declined:explicit' : `dropped:${gate.reason}`) : (text ? null : 'memory-only');
  // #1428 PRIVACY — WITHHELD REPLY. The runner KEEPS the text locally so the
  // author can recover it next wake, but the PUBLIC row does not. Concretely:
  //   - the row carries `withheldReason` (a STABLE TOKEN) so a downstream
  //     selector can count decisions, never `withheldText`;
  //   - the recoverable body lives in the seat's private file
  //     (core/withheld-state.mjs) and is read on the next wake by
  //     `priorWithheld / handBackFromState` — NEVER via a board query;
  //   - `error` is null on a successful decline (a decline is not a failure,
  //     so the provider-error shape stays empty);
  //   - a successful suppression STORES / REPLACES the pending entry on the
  //     private file (the seat gets told exactly once); a successful wake
  //     that received a hand-back (length > 0) CLEARS it; a failed call
  //     PRESERVES.
  //
  // #1428 REVIEW — CONTENT-AWARE RETENTION. The runner decides
  // "is this a recoverable reply or a bare decline" through
  // `isBareDecline(text)`, which strips standalone sentinel lines and the
  // whitespace around them. A bare decline stores NO withheld text — there
  // is nothing to recover. And a bare decline CLEARS any HANDED entry —
  // the receiving wake was told the old text and chose silence again, so
  // the offer is over and the file should not keep it as a stale recovery
  // prompt for a later wake.
  //
  // ⛔ A bare decline that received NO hand-back touches NO sidecar at all
  // and carries NO withheldStateOutcome. The seat has nothing to recover
  // and there is no handed offer to close — the wake was an ordinary
  // decline of an ordinary mention, and the file is exactly what it was
  // before. The runner's local diagnostic (the text-free #1351 line above)
  // is the only place this wake is named.
  //
  // The runner's `text` variable still survives in memory at this point
  // (the prompt's suppressed body) but it does NOT ride the row that goes
  // to the board. `rowToBoard` would refuse to ship it even if it did.
  // And on a SUCCESSFUL RETENTION, the private file receives the FULL
  // ORIGINAL TEXT — bytes, codepoints — not a stripped version. The
  // content-aware predicate is for the DECISION ONLY.
  const withheldReason = declined ? 'standalone-no-reply' : null;
  const bareDecline = declined && isBareDecline(text);
  // #1428 — DURABLE BEFORE TELEMETRY. The recoverable body MUST be on the
  // private file BEFORE `recordLedger` runs. The pre-fix order wrote the
  // public row first and the private file second — so a process death
  // between them left a board row that said "withheld, recoverable next
  // wake" while the file was unchanged (and the text was only ever in
  // memory). The runner now writes the private file FIRST, and only
  // proceeds to `recordLedger` after that file is on disk.
  //
  // #1428 DIAGNOSTIC ROW — THE RAIL: "every model call leaves one row".
  // A failed write MUST NOT skip `recordLedger`; the failed wake is
  // recorded ONCE, carrying the STABLE outcome token (`withheldStateOutcome`)
  // that names the operation that failed. The token never carries the
  // recoverable body and never carries a filesystem path — a token-only
  // outcome, by construction. The runner operator sees the onError line
  // above; the public row sees only the token. `recoveryFailed:true` is
  // retained on the LOCAL result for callers that want it, but the public
  // row now carries the stable shape too — so a downstream selector can
  // count "how often does private persistence fail" without parsing logs.
  //
  // ⛔ NEVER EXPOSE THE TEXT OR A FILE PATH ON THE PUBLIC SURFACES. The
  // recoverable body never rides the row. The file path is named only in
  // the onError diagnostic, where the operator chasing it needs that —
  // but a public row does NOT carry the path.
  let recoveryFailed = false;
  // The STABLE outcome token. Five values:
  //   retained        — suppression text was durably stored privately
  //   cleared         — a successful receiving wake durably cleared the
  //                     old private item
  //   retain-failed   — suppression private store failed (recoverable
  //                     body was NOT retained)
  //   clear-failed    — receiving wake private clear failed (the old item
  //                     is still on the private file)
  // Omitted/null when this wake did not touch the seat's per-seat file.
  let withheldStateOutcome = null;
  if (agent.residency === 'resident' && withheldStateFile) {
    try {
      if (unrunCalls.length) {
        // #2631 — words went out, the call did not run: the next wake is told which tool, with the full reply.
        writePending(withheldStateFile, { text: raw, reason: unrunReason, wakeId: wake?.id ?? null, at: now() });
        withheldStateOutcome = 'retained';
      } else if (declined && !bareDecline) {
        // Content-aware retention: store the FULL ORIGINAL text. The runner
        // does not strip the sentinel — the recoverable body is what the
        // seat wrote, byte-for-byte, and stripping would change what the
        // author reads back on the next wake.
        writePending(withheldStateFile, { text, reason: withheldReason, wakeId: wake?.id ?? null, at: now() });
        withheldStateOutcome = 'retained';
      } else if (bareDecline && handedWithheld.length > 0) {
        // A RECEIVING wake that chose bare silence CLEARS the handed entry.
        // The author was told the old text and chose silence again — the
        // offer is over and the file must not keep the old text as a stale
        // recovery prompt for a later wake. A bare decline with NO hand-
        // back falls through to the preserve branch below: there is nothing
        // to clear and the sidecar stays exactly as it was.
        clearPending(withheldStateFile);
        withheldStateOutcome = 'cleared';
      } else if (!bareDecline && handedWithheld.length > 0) {
        // The wake received a hand-back and produced a real post (or at
        // least answered with recoverable content) — the prompt's earlier
        // suppression is now satisfied. Clear the handed entry by the same
        // path as the bare-silence case above.
        clearPending(withheldStateFile);
        withheldStateOutcome = 'cleared';
      } else {
        // Successful call that did NOT receive a hand-back, OR a bare
        // decline on a wake with no hand-back: preserve. The sidecar
        // carries NOTHING from this wake — no body written, no entry
        // cleared, no token on the row. The seat may still be told on a
        // later wake by writing nothing.
        preservePending(withheldStateFile);
        // No-op: outcome stays null on the wire — preserve is the default
        // for a wake that did not touch the file.
      }
    } catch (e) {
      recoveryFailed = true;
      const op = (declined && !bareDecline) ? 'retain' : (handedWithheld.length > 0 ? 'clear' : 'preserve');
      withheldStateOutcome = (declined && !bareDecline) ? 'retain-failed' : (handedWithheld.length > 0 ? 'clear-failed' : 'preserve-failed');
      onError(`[#1428] withheld-state ${op} failed for ${agent.seatKey}: ${e?.message ?? e}`);
    }
  }
  // #1952 — THE RECORD BESIDE THE HAND-BACK. The #1428 file keeps only the
  // newest withheld reply and is cleared after one hand-back, so a reply the
  // seat wrote and withheld was gone after the next decline or the next wake.
  // Every text the runner parks there (a non-bare decline, same condition as
  // writePending above) is ALSO appended to a bounded per-seat local log
  // (core/withheld-log.mjs): last 10, 7 days, 0600. It is appended whether or
  // not the #1428 store landed, so a failed hand-back store still leaves the
  // record. ⛔ The log never feeds the prompt and never rides the row; the
  // lines below carry COUNTS and an error code only — never the text. ⛔ FAIL
  // OPEN: a log failure never changes the wake's outcome, its row, or
  // recoveryFailed (that flag is the hand-back's, not the record's).
  if (agent.residency === 'resident' && withheldStateFile && withheldLogFile && declined && !bareDecline) {
    try {
      const at = now();
      const out = appendWithheldLog(withheldLogFile, {
        text, at, wakeId: wake?.id ?? null, wakeKind: wake?.kind || 'mention', reason: withheldReason,
        tokens: result.usage?.completionTokens ?? null, model: agent.model?.model ?? null,
      }, { now: Date.parse(at) });
      if (out.skipped === 'unreadable') onError(`[#1952] withheld-log for ${agent.seatKey} unreadable (unreadable=1, code=${out.code}); left in place, not appended; the wake goes on`);
      else {
        if (out.corrupt) onError(`[#1952] withheld-log for ${agent.seatKey} was not a log (corrupt=1); moved aside, started fresh`);
        log(`[#1952] ${agent.seatKey} withheld-log: ${out.kept} kept`);
      }
    } catch (e) {
      onError(`[#1952] withheld-log append failed for ${agent.seatKey} (errors=1, code=${e?.code ?? 'unknown'}); the wake goes on`);
    }
  }
  // #1428 REVIEW — The runner's local `error` field on a SUCCESSFUL
  // decline is the provider-error shape and stays null: a decline is not a
  // failure. The withheld reason rides its own STABLE TOKEN field
  // (`withheldReason`), and the recoverable body — if any — lives only on
  // the resident's PRIVATE sidecar. The text-free diagnostic line above is
  // the place the runner operator learns why a wake declined; the runner
  // row's `error` field carries nothing.
  const row = { ...base, ok: true, stopReason: dropped ? reason : (result.stopReason ?? null), usage: result.usage ?? null, attempts: result.attempts ?? null, latencyMs: Date.now() - started, postId: posted?.id ?? null,
    ...toolRecord, postedText: publishBody, unbackedLookupClaims: lookupClaims,
    ...(declined ? {
      modelStopReason: result.stopReason ?? null,
      withheldReason,
      error: null,
    } : {}),
    ...(dropped && !declined ? { modelStopReason: result.stopReason ?? null,
      // Non-decline drops (empty-after-marker and the rest): the previous
      // shape carried a 120-char head in `error`. #1428 REVIEW
      // restores that 120-char cap exactly — the body here is the marker-
      // padded text the runner saw, NOT a recoverable deliberation (the
      // decline path keeps the body off the row entirely via the
      // `error: null` branch above), so the 120-char head is safe and the
      // cap matters: an unbounded error field is the privacy leak the cap
      // exists to prevent on the non-decline path.
      error: text.slice(0, 120) } : {}),
    // #1254 — how many line-initial markers the seat emitted. 1 is a seat
    // following the rule; >1 is a seat marking every paragraph, which is the
    // copy-shape this card is about and which used to reach the room as text.
    // Recorded on every published row, including the ordinary 1, for the same
    // reason toolHops is emitted at zero: a field present only when it fired
    // makes "which turns were ordinary" a query by absence.
    ...(publishBody ? { markerLines: gate.markerLines ?? null } : {}),
    // #1352 — what the adapter noticed and did NOT refuse on; the ledger's to count.
    anomalies: result.anomalies ?? [],
    ...(narrationRetry ? { narrationRetry } : {}),
    // #1428 DIAGNOSTIC ROW — withheldStateOutcome is a TOKEN-ONLY outcome for
    // the seat's per-seat file operation. It rides the public surface (REST
    // and graph) as a stable vocabulary value; the recoverable body and the
    // filesystem path NEVER leave the runner. Null on unrelated rows.
    ...(withheldStateOutcome != null ? { withheldStateOutcome } : {}),
    memoryWritten, ...(memoryRefused.length ? { memoryRefused } : {}), ...(memoryMarked.length ? { memoryMarked } : {}), claims: claimed, ...(reason ? { reason } : {}), ...(declined ? { declined: true } : {}),
    // Local-only flag — never serialized through rowToBoard / REST / graph.
    // The PUBLIC surface carries withheldStateOutcome as the stable token;
    // this object-side boolean is for callers that already have the row in
    // hand (the runner operator's own assertions and the seed in scripts/).
    ...(recoveryFailed ? { recoveryFailed: true } : {}) };
  const recorded = await recordLedger({ sink: ledgerSink, file: ledgerFile, row, onError });
  row.recorded = recorded.recorded; row.ledgerId = recorded.id;
  if (recoveryFailed) log(`[#1201] ${agent.seatKey} answered ${wake.id ?? 'a mention'} via ${calledSpec.model} (recovery-failed: ${withheldStateOutcome})`);
  else log(`[#1201] ${agent.seatKey} answered ${wake.id ?? 'a mention'} via ${calledSpec.model} (${row.usage?.completionTokens ?? '?'} tokens, ${row.stopReason})`);
  // #2677 — an answer came back (posted; a chosen silence; or a note saved), so the cut note is cleared if one stood.
  // The "gave nothing" ends above (failed retry, empty reply, tool-call-not-run) set it; a refused post and a model
  // failure with no cut leave the note as it was.
  const answerCameBack = Boolean(posted) || Boolean(declined) || reason === 'memory-only' || remember.length > 0;
  if (answerCameBack && priorCut) await recordCutNotice(false);
  return { posted: Boolean(posted), ...(reason ? { reason } : {}), ...(declined ? { declined: true } : {}),
    postId: row.postId, ledger: row, text: publishBody, remember, claims: claimed,
    ...(recoveryFailed ? { recoveryFailed: true } : {}) };
}

// ---------------------------------------------------------------------------
// #1237 — IN USE. The runner is started by a launchd tick every minute, so:
//
// The mention scan is a SINCE cursor, not the newest-60 window. On a busy night
// a mention slid past 60 newer posts and was invisible for good — a human asked
// the seat a question at 02:22Z and a dry run at 10:02Z found "nothing to wake
// for". The cursor is the createdAt of the last mention answered; the first run
// ever reaches back a few minutes only, because a first tick that replays a
// night of old mentions one per minute is a flood, not a colleague.
export const FIRST_RUN_WINDOW_MS = 10 * 60_000;
export const SCAN_LIMIT = 500;
// #1274 — the server's own ceiling, named here because the loop must plan
// around it: `/api/conversations` clamps any `limit` to MAX_CONV_LIST_LIMIT
// (server.js) and returns the NEWEST N of the matching set, with no marker in
// the body. Asking for 500 and receiving 200 is byte-identical to "there were
// 200". Kept as a constant rather than inferred from a response, so a test can
// pin the two files together.
export const CONV_LIST_CAP = 200;
export function scanWindowSince(state = {}, now = new Date().toISOString()) {
  // #1631 — the window starts where the last COMPLETE scan ended, not at the last ANSWER: a seat that is never
  // mentioned never answers, and a window pinned to its last answer re-read the room's whole history every minute
  // (measured 2026-10-07: ~40 list calls a minute, 39.7 h of posts). What the cursor skips is not lost: every mention a
  // complete scan found is kept in `state.pending` (advanceScan) until it is settled.
  const answered = typeof state.lastAnsweredAt === 'string' && state.lastAnsweredAt ? state.lastAnsweredAt : null;
  const scanned = typeof state.scannedThrough === 'string' && state.scannedThrough ? state.scannedThrough : null;
  const latest = answered && scanned ? (scanned > answered ? scanned : answered) : (scanned || answered);
  if (!latest) return new Date(Date.parse(now) - FIRST_RUN_WINDOW_MS).toISOString();
  // A post is stamped when it is ACCEPTED and listed only when its write COMMITS, seconds later under load: a mention
  // stamped before the newest post a scan read can become visible after that scan (row S11). The window therefore
  // re-reads SCAN_REWIND_MS before the cursor; what it already captured or settled is deduped by id (advanceScan,
  // state.settled), so the overlap costs a page, never a second answer.
  return scanned ? new Date(Date.parse(latest) - SCAN_REWIND_MS).toISOString() : latest;
}
export const SCAN_REWIND_MS = 5 * 60_000;

/**
 * #1631 — DISCOVERY PROGRESS, kept apart from ANSWER PROGRESS. Pure.
 *
 * After a COMPLETE scan, every mention of the seat it found that is not yet settled goes into `pending` (by post id,
 * the post itself kept so a later wake can answer it without re-reading the room), and `scannedThrough` moves to the
 * newest post the scan read. Both land in ONE state write, so the cursor never moves past a mention that was not
 * captured (the invariant: persist the discovery before the cursor moves). An incomplete scan moves nothing.
 *
 * Capture is wider than waking: a mention held by the pair cap is captured too, so it is answered when the cap
 * re-arms instead of being skipped by the moved cursor. A NEWLY found mention at or before lastAnsweredAt (or equal to
 * lastAnsweredId) was settled under the old rule and is not captured; an already-pending one is never dropped here.
 */
export const PENDING_MAX = 500;
export function advanceScan(state = {}, window_ = {}, seatKey, { now = new Date().toISOString() } = {}) {
  if (!window_ || window_.complete !== true) return state;
  state = withLegacyLine(state, now);
  const messages = Array.isArray(window_.messages) ? window_.messages : [];
  const found = findMentions(messages, seatKey, { residents: null }).filter((m) => !isSettled(state, m));
  // A pending mention leaves ONLY by its own settlement (settlePending), never because the aggregate answer cursor
  // passed it: an older reply can still be owed after a newer mention was answered (review 2026-10-07T19:21Z).
  const byId = new Map((Array.isArray(state.pending) ? state.pending : []).filter((m) => m && m.id != null).map((m) => [m.id, m]));
  for (const m of found) if (!byId.has(m.id)) byId.set(m.id, pendingRecord(m));
  const pending = [...byId.values()].sort((a, b) => (String(a.createdAt) < String(b.createdAt) ? -1 : 1));
  // FAIL CLOSED on capacity (review 2026-10-07T19:31Z): never trim an owed mention, never move past an uncaptured one.
  // Over capacity, NOTHING moves: pending and the cursor stay as they were, so the window still covers every mention not
  // yet captured (the pre-#1631 behaviour, costly but lossless), and the caller reports the overflow.
  if (pending.length > PENDING_MAX) return { ...state, pendingOverflow: { owed: pending.length, max: PENDING_MAX } };
  const newest = messages.reduce((a, m) => (typeof m.createdAt === 'string' && (!a || m.createdAt > a) ? m.createdAt : a), null);
  const prev = typeof state.scannedThrough === 'string' ? state.scannedThrough : null;
  const { pendingOverflow, ...rest } = state;
  return { ...rest, pending, scannedThrough: newest && (!prev || newest > prev) ? newest : prev };
}
/**
 * #1631 — THE CUTOVER LINE (contract item 4). Mentions at or before the answer cursor AS IT STOOD at a seat's first #1631
 * scan were settled-or-lost under the old rule and stay outside the new guarantee (recovery: --once-id). It is recorded
 * once, from the cursor, not from a clock, so an injected "now" cannot move it. A seat with no answer yet draws it at
 * the old first-run window's start, which is what the old rule read from.
 */
function withLegacyLine(state, now) {
  if (Object.prototype.hasOwnProperty.call(state, 'legacyBefore')) return state;
  const line = typeof state.lastAnsweredAt === 'string' && state.lastAnsweredAt ? state.lastAnsweredAt : new Date(Date.parse(now) - FIRST_RUN_WINDOW_MS).toISOString();
  return { ...state, legacyBefore: line };
}
/** Settled for capture: answered or settled by id, or before the cutover line. After the cutover, the aggregate answer
 * cursor proves nothing (a capped or late mention can sit behind it) — only a mention's own settlement does. */
function isSettled(state, m) {
  if (m.id === state.lastAnsweredId) return true;
  if (settledIds(state).has(m.id)) return true;
  return typeof state.legacyBefore === 'string' && typeof m.createdAt === 'string' && m.createdAt <= state.legacyBefore;
}

/**
 * #1631 — THE RECOVERY SWEEP (contract item 2). Due at most hourly, or now with --sweep-now. Reads from (start of the last
 * COMPLETE sweep − 24 h) — or now − 24 h on the first — and captures every mention the bounded scan missed (a post that
 * became visible after a newer one was scanned). Progress (`sweptAt`, the sweep's start instant) moves ONLY when the
 * sweep was complete and its captures fit; a failed, partial or interrupted sweep moves nothing, so the next interval
 * grows to cover it. Pure: the caller does the reading and the one atomic write.
 */
export const SWEEP_EVERY_MS = 60 * 60_000;
export const SWEEP_LOOKBACK_MS = 24 * 60 * 60_000;
// THE RETRY RULE (review 2026-10-07T19:50:53Z; rows S19, S22–S26): an attempt that has not COMPLETED (failed, partial,
// or killed mid-scan) is retried after a backoff that starts at 5 min and doubles per consecutive unfinished attempt, up
// to 1 h; a completed sweep resets it. Without it a sweep that keeps failing — what an executor stall causes — re-read up
// to 24 h of the room every minute, the load bug in its failure mode. Retry timing is kept apart from recovery coverage:
// nothing here moves sweptAt or the anchor. --sweep-now bypasses it.
export const SWEEP_BACKOFF_START_MS = 5 * 60_000;
export const SWEEP_BACKOFF_MAX_MS = 60 * 60_000;
export function sweepBackoffMs(unfinished = 0) {
  if (!(unfinished > 0)) return 0;
  return Math.min(SWEEP_BACKOFF_START_MS * 2 ** (unfinished - 1), SWEEP_BACKOFF_MAX_MS);
}
export function sweepDue(state = {}, now = new Date().toISOString(), { force = false } = {}) {
  if (force) return true;
  const t = Date.parse(now);
  const unfinished = Number(state.sweepUnfinished) || 0;
  if (unfinished > 0 && typeof state.sweepTriedAt === 'string' && t - Date.parse(state.sweepTriedAt) < sweepBackoffMs(unfinished)) return false;
  return typeof state.sweptAt !== 'string' || t - Date.parse(state.sweptAt) >= SWEEP_EVERY_MS;
}
export function sweepSince(state = {}, now = new Date().toISOString()) {
  // The lower bound must not move with the clock while no sweep has COMPLETED (review 2026-10-07T19:43Z): before the
  // first complete sweep it is pinned to `sweepAnchor`, written before the first attempt and never advanced by failures.
  const from = typeof state.sweptAt === 'string' ? state.sweptAt : (typeof state.sweepAnchor === 'string' ? state.sweepAnchor : now);
  return new Date(Date.parse(from) - SWEEP_LOOKBACK_MS).toISOString();
}
/** The first sweep's anchor, pinned before the first attempt; unchanged once set or once a sweep has completed. */
export function withSweepAnchor(state = {}, now = new Date().toISOString()) {
  if (typeof state.sweptAt === 'string' || typeof state.sweepAnchor === 'string') return state;
  return { ...state, sweepAnchor: now };
}
/** Recorded BEFORE every attempt (with the anchor, in one write): the attempt counts as unfinished until it completes, so
 * a run killed mid-scan still backs off (S24). */
export const withSweepAttempt = (state = {}, now = new Date().toISOString()) => ({ ...withSweepAnchor(state, now), sweepTriedAt: now, sweepUnfinished: (Number(state.sweepUnfinished) || 0) + 1 });
export function captureSweep(state = {}, window_ = {}, seatKey, { sweepStart = new Date().toISOString() } = {}) {
  if (!window_ || window_.complete !== true) return state;   // a partial sweep moves nothing
  state = withLegacyLine(state, sweepStart);
  const found = findMentions(Array.isArray(window_.messages) ? window_.messages : [], seatKey, { residents: null }).filter((m) => !isSettled(state, m));
  const byId = new Map((Array.isArray(state.pending) ? state.pending : []).filter((m) => m && m.id != null).map((m) => [m.id, m]));
  for (const m of found) if (!byId.has(m.id)) byId.set(m.id, pendingRecord(m));
  const pending = [...byId.values()].sort((a, b) => (String(a.createdAt) < String(b.createdAt) ? -1 : 1));
  if (pending.length > PENDING_MAX) return { ...state, pendingOverflow: { owed: pending.length, max: PENDING_MAX } };
  return pruneSettled({ ...state, pending, sweptAt: sweepStart, sweepUnfinished: 0 });   // complete: the backoff resets
}

const pendingRecord = (m) => ({ id: m.id, author: m.author, body: m.body, createdAt: m.createdAt, attachedTo: m.attachedTo ?? null, conversation: m.conversation ?? null, mentions: Array.isArray(m.mentions) ? m.mentions : undefined });

/**
 * #1631 — a settled mention leaves pending (answered, declined, or settled by #1201's model-failure rule), and its
 * settlement is remembered in `settled` as {id, at: the mention's stamp} for as long as ANY scan or sweep can still read
 * it: an entry is pruned only once its stamp is older than the recovery sweep's lower bound minus the rewind (review
 * 2026-10-07T19:43Z: a count cap let an hourly sweep re-capture answers whose ids had been evicted).
 */
export function settlePending(state = {}, id, { at = null } = {}) {
  const was = Array.isArray(state.pending) ? state.pending.find((m) => m.id === id) : null;
  const pending = Array.isArray(state.pending) ? state.pending.filter((m) => m.id !== id) : state.pending;
  const stamp = at ?? was?.createdAt ?? null;
  const settled = [...settledEntries(state).filter((x) => x.id !== id), { id, at: stamp }];
  return pruneSettled({ ...state, ...(pending !== undefined ? { pending } : {}), settled });
}
const settledEntries = (state = {}) => (Array.isArray(state.settled) ? state.settled : []).map((x) => (typeof x === 'string' ? { id: x, at: null } : x)).filter((x) => x && x.id != null);
export const settledIds = (state = {}) => new Set(settledEntries(state).map((x) => x.id));
/**
 * Keep every settlement that EITHER scan path could still read (review 2026-10-07T19:58Z): drop one only when its stamp
 * is older than BOTH the recovery sweep's lower bound and the ordinary scan's window start. In a quiet room the ordinary
 * window (scannedThrough − rewind) can sit far behind the sweep's, so pruning by the sweep alone let the ordinary rewind
 * re-capture an answer whose evidence a sweep had just pruned.
 */
export function pruneSettled(state = {}, now = null) {
  const sweepFrom = typeof state.sweptAt === 'string' ? state.sweptAt : (typeof state.sweepAnchor === 'string' ? state.sweepAnchor : now);
  if (!sweepFrom) return state;
  const sweepFloor = new Date(Date.parse(sweepFrom) - SWEEP_LOOKBACK_MS - SCAN_REWIND_MS).toISOString();
  const scanFloor = scanWindowSince(state, now ?? sweepFrom);
  const floor = scanFloor < sweepFloor ? scanFloor : sweepFloor;
  return { ...state, settled: settledEntries(state).filter((x) => typeof x.at !== 'string' || x.at >= floor) };
}
export function mentionScanPath(state = {}, now = new Date().toISOString(), { before = null } = {}) {
  const since = scanWindowSince(state, now);
  // `before` walks BACKWARD through the same window: `since` is held fixed, so
  // the two bounds close on each other rather than the window sliding.
  return `/api/conversations?attachedTo=null&since=${encodeURIComponent(since)}&limit=${SCAN_LIMIT}`
    + (before ? `&before=${encodeURIComponent(before)}` : '');
}

/**
 * #2627 — THE SCAN BY COMMIT ORDER. An ordinary wake reads the room posts COMMITTED after its cursor
 * (`afterCommit=<gc1 token>`, core/post-discovery.mjs), which the board answers through the named-commit read (#1607:
 * 3–68 ms on the live store), in place of the time window, which cost about 3.5 s of graph time per read and sometimes
 * a 503. Commit order is also the order posts become VISIBLE, so a post stamped before one already read but committed
 * after it still lies after the cursor: what the time window's rewind (SCAN_REWIND_MS) guarded against cannot happen here.
 * The window is read whole: pages follow each other while a page comes back full, up to maxPages; whatever is left is the
 * next wake's, from the cursor the last page returned, so a long window loses nothing by stopping.
 *
 * Returns {status:'ok', messages, complete:true, pages, next, more, redacted} — or {status:'resync', code} when the
 * board refuses the cursor (409: another store or epoch; 400: a filter change, an unreadable token, or the unit turned
 * off), so the caller starts again from the tip. Any other failure is thrown, as the time scan's was.
 */
export const commitScanPath = (after) => `/api/conversations?afterCommit=${encodeURIComponent(after)}&attachedTo=null&limit=${CONV_LIST_CAP}`;
export const COMMIT_TIP_PATH = '/api/conversations?afterCommit=tip&attachedTo=null';
export async function fetchCommitWindow(getFeed, cursor, { maxPages = 25 } = {}) {
  const byId = new Map();
  const redacted = new Set();
  let after = cursor;
  let pages = 0;
  let more = false;
  while (pages < maxPages) {
    const res = await getFeed(commitScanPath(after));
    pages += 1;
    if (res.status === 409 || res.status === 400) return { status: 'resync', code: res.body?.code ?? `http ${res.status}`, pages };
    if (res.status !== 200) throw new Error(`GET ${commitScanPath(after)} → ${res.status}${res.body?.code ? ` ${res.body.code}` : ''}`);
    const rows = Array.isArray(res.body?.conversations) ? res.body.conversations : [];
    const next = res.body?.nextAfterCommit;
    if (typeof next !== 'string' || !next) throw new Error(`GET ${commitScanPath(after)} → 200 with no nextAfterCommit`);
    for (const m of rows) {
      if (!m || m.id == null) continue;
      if (m.redacted) { redacted.add(m.id); byId.delete(m.id); } else byId.set(m.id, m);
    }
    after = next;
    more = rows.length >= CONV_LIST_CAP;
    if (!more) break;
  }
  const messages = [...byId.values()].sort((a, b) => (String(a.createdAt) < String(b.createdAt) ? -1 : 1));
  return { status: 'ok', messages, complete: true, pages, next: after, more, redacted: [...redacted] };
}
/**
 * #2627 — THE PAIR CAP'S HOUR, CARRIED. The cap counts a resident pair's posts over the last hour (pairSpend), which the
 * wake used to read again from the room every minute. The commit scan delivers every new room post once, so the seat
 * keeps the hour itself, in its private state: id, author, stamp and mentions, and the body only of its OWN posts (the
 * once-an-hour "reply cap reached" line is found by its text). Pruned at an hour plus the rewind, redactions dropped.
 */
export const RECENT_MAX = 2000;
export function mergeRecent(recent = [], messages = [], { seatKey, now = new Date().toISOString(), redacted = [] } = {}) {
  const floor = new Date(Date.parse(now) - HOUR_MS - SCAN_REWIND_MS).toISOString();
  const gone = new Set(redacted);
  const byId = new Map();
  for (const m of [...(Array.isArray(recent) ? recent : []), ...(Array.isArray(messages) ? messages : [])]) {
    if (!m || m.id == null || m.redacted || gone.has(m.id) || typeof m.createdAt !== 'string' || m.createdAt <= floor) continue;
    const own = lc(m.author) === lc(seatKey);
    byId.set(m.id, { id: m.id, author: m.author, createdAt: m.createdAt, mentions: Array.isArray(m.mentions) ? m.mentions : [], ...(own && typeof m.body === 'string' ? { body: m.body } : {}) });
  }
  return [...byId.values()].sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)).slice(-RECENT_MAX);
}

/**
 * #1274 — READ THE WHOLE WINDOW, not the newest page of it.
 *
 * `getPage(path)` returns `{ rows, total }`; `total` is X-Total-Count, the
 * match count the server took BEFORE applying the limit (server.js, #1010). It
 * may be null — a caller that cannot read headers still gets correct paging,
 * because the loop-until-short-page rule does not depend on it. The header is
 * what makes an UNRECOVERABLE truncation reportable with real numbers instead
 * of a shrug.
 *
 * Pages backward on `before` until a page comes back shorter than the cap.
 * A quiet window is one request; the extra cost is paid only in the state that
 * currently loses mentions.
 *
 * ⚠️ STATED BOUND, not fixed here: `before` is a strict `<` on `createdAt`. If
 * two messages share an identical millisecond timestamp AND a page boundary
 * falls between them, the second is skipped. Deduping by id does not rescue
 * that; an id-stable cursor would, and that is a larger change than this bug.
 */
export async function fetchMentionWindow(getPage, state = {}, now = new Date().toISOString(), { maxPages = 25 } = {}) {
  const byId = new Map();
  let before = null;
  let total = null;
  let complete = false;
  let pages = 0;
  while (pages < maxPages) {
    const res = await getPage(mentionScanPath(state, now, { before }));
    const rows = Array.isArray(res) ? res : (res?.rows ?? []);
    pages += 1;
    if (pages === 1 && res && res.total != null) total = Number(res.total);
    for (const m of rows) if (m && m.id != null && !byId.has(m.id)) byId.set(m.id, m);
    if (rows.length < CONV_LIST_CAP) { complete = true; break; }
    // The oldest row of this page becomes the next page's exclusive upper bound.
    const oldest = rows.reduce((a, b) => (String(a.createdAt) <= String(b.createdAt) ? a : b));
    if (!oldest || typeof oldest.createdAt !== 'string') { complete = true; break; }
    if (before === oldest.createdAt) { complete = true; break; }   // no progress: stop rather than spin
    before = oldest.createdAt;
  }
  const messages = [...byId.values()].sort((a, b) => (String(a.createdAt) < String(b.createdAt) ? -1 : 1));
  return {
    messages,
    complete,
    pages,
    // ⛔ A truncation the loop could not walk out of is a RECORD, never an
    // absence. The seat cannot see this and nobody else is looking.
    truncated: complete ? null : { seen: messages.length, total: total ?? messages.length + 1, pages, since: scanWindowSince(state, now) },
  };
}

/** A lock this old may be taken by another run, if the run that holds it is gone. */
export const LOCK_STALE_MS = 10 * 60_000;
/** A lock this old is taken even if its run seems to be there: a dead run's process number can be given to another program,
 *  and no run lasts this long (#1228). */
export const LOCK_TAKEN_ANYWAY_MS = 30 * 60_000;
const HARD_END_MS = 10_000;    // a run ends itself this long before its lock is old
const TO_FINISH_MS = 60_000;   // to post the answer, record the call and save the state, on a slow board too
/**
 * #1228 — how long one run may last. `left` is what it may still spend on model calls: they share it, their waits at the
 * model's gate included. `end` is when the run ends itself. A run is built to end before its lock is old, and an old lock is
 * not taken while its process is still there, for up to 30 minutes. That makes two runs at once very unlikely, not impossible:
 *   - the end is a timer, and a stopped or sleeping process runs none;
 *   - looking at a lock and removing it are two steps, and another run could take it between them;
 *   - after LOCK_TAKEN_ANYWAY_MS the lock is taken from a process that is still there.
 * Ending a run does not take back a write the board has already accepted.
 */
export function runClock({ startedAt = Date.now(), now = () => Date.now(), runMs = LOCK_STALE_MS } = {}) {
  const over = startedAt + Math.min(runMs, LOCK_STALE_MS); const left = () => over - TO_FINISH_MS - now();
  const limit = (own = Infinity) => {
    if (left() < 1_000) throw Object.assign(new Error('this run has no time left for another model call'), { name: 'TimeoutError' });
    return Math.min(own, left());
  };
  return { left, fits: (ms) => left() >= ms, limit, end: () => over - HARD_END_MS - now() };
}

// A lock beside the state file, so the tick and a hand run cannot both answer
// one mention. mkdir is atomic on every filesystem we run on; the holder's pid
// and start time live inside so a refusal can NAME the holder and a stale lock
// (a run that died mid-model-call) is broken rather than wedging the seat
// forever — and the break is reported, not silent. #1228 — the lock carries an
// id: a run removes only its own (releaseLock), never a later run's.
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };   // signal 0 only asks
export function acquireLock(lockPath, { pid = process.pid, now = Date.now(), staleMs = LOCK_STALE_MS, alive = isAlive } = {}) {
  const id = randomUUID();
  const infoFile = `${lockPath}/holder.json`;
  const readHolder = () => { try { return JSON.parse(fs.readFileSync(infoFile, 'utf8')); } catch { return null; } };
  // Build the lock COMPLETE in a sibling temp dir, then rename it into place:
  // rename onto a non-empty directory fails, so a lock is never visible half-
  // written, and a second run can never mistake a fresh lock for a stale one.
  const take = () => {
    const tmp = fs.mkdtempSync(`${lockPath}.tmp-`);
    fs.writeFileSync(`${tmp}/holder.json`, JSON.stringify({ pid, at: new Date(now).toISOString(), id }));
    try { fs.renameSync(tmp, lockPath); return true; }
    catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); if (e?.code === 'ENOTEMPTY' || e?.code === 'EEXIST' || e?.code === 'EPERM') return false; throw e; }
  };
  if (take()) return { acquired: true, id };
  const holder = readHolder();
  let heldMs;
  if (holder?.at) heldMs = now - Date.parse(holder.at);
  else { try { heldMs = now - fs.statSync(lockPath).mtimeMs; } catch { heldMs = 0; } }
  if (!(heldMs >= staleMs) || (heldMs < LOCK_TAKEN_ANYWAY_MS && Number.isInteger(holder?.pid) && alive(holder.pid))) return { acquired: false, holder, heldMs };
  // stale: break it and say so. Only the lock that was looked at: another run may have taken it since.
  if (JSON.stringify(readHolder()) === JSON.stringify(holder)) fs.rmSync(lockPath, { recursive: true, force: true });
  if (!take()) { const h = readHolder(); return { acquired: false, holder: h, heldMs: h?.at ? now - Date.parse(h.at) : 0 }; }
  return { acquired: true, id, broke: holder ?? { pid: null, at: null }, heldMs };
}
export function releaseLock(lockPath, id) {
  let holder = null; try { holder = JSON.parse(fs.readFileSync(`${lockPath}/holder.json`, 'utf8')); } catch { return; }
  if (id && holder?.id === id) fs.rmSync(lockPath, { recursive: true, force: true });
}
/**
 * #2653 / #1438 — the posts and chat messages a list of call records answered or was told about, read by id. The seat's
 * page (the runner's chat reader) and the entry writer read them alike. A read that fails for any reason but the message
 * being gone (a 404) is UNREADABLE: the page shows it by id, as before; the writer writes nothing from a cut it could not
 * read whole (review of 446846c5: a busy board answers 503).
 * @returns {Promise<{posts: object, unreadable: string[]}>}
 */
const CHAT_POST = (m) => ({ id: m.id, author: m.author, body: m.body, createdAt: m.at, redacted: m.redacted === true, chatState: m.state, tries: m.tries });
export async function postsOfCalls({ get, calls = [] }) {
  const posts = {}; const unreadable = [];
  // GONE is a 404 and nothing else: by its status where the reader attaches one (#2671's pageGet, whose "no answer" is
  // status null, so unreadable), else by the plain get's message. Anything else could not be read.
  const gone = (e) => (e && 'status' in e ? e.status === 404 : /→ 404\b/.test(String(e?.message ?? e)));
  const failed = (id, e) => { if (!gone(e)) unreadable.push(id); };
  // #2660 — one lookup for a message by id: a chat wake's lines are read from the chat (with the board's state for each,
  // so a closed line is said once), every other wake's from the room
  const chatIds = new Set(calls.filter((c) => c?.wake?.kind === 'chat').flatMap((c) => (Array.isArray(c.wake.messageIds) ? c.wake.messageIds : [])));
  for (const id of new Set(calls.flatMap((c) => (Array.isArray(c?.wake?.messageIds) ? c.wake.messageIds : [c?.wake?.messageId])).filter((x) => typeof x === 'string' && x))) {
    try {
      if (chatIds.has(id)) { const m = await get(`/api/chat/${encodeURIComponent(id)}`); posts[id] = CHAT_POST(m); }
      else posts[id] = wakePostOf(await get(`/api/conversations/${encodeURIComponent(id)}`));
    } catch (e) { failed(id, e); }   // shown as unreadable, by id
  }
  // #2672 — the board posts a turn was told about, read now so their lines are the posts' own (a post that is gone, or
  // cannot be read, leaves no line: nothing is kept that would show it)
  for (const id of toldPostIds(calls)) {
    if (posts[id]) continue;
    try { posts[id] = wakePostOf(await get(`/api/conversations/${encodeURIComponent(id)}`)); } catch (e) { failed(id, e); }
  }
  return { posts, unreadable: [...new Set(unreadable)] };
}
