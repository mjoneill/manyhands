/**
 * #2656 — A GUEST SEAT'S CHAT, AS A PERSON SEES IT. Pure: call records and posts in, a view model out. The page
 * (seat-chat.html) only lays this out, with textContent, so a post or a lookup argument is shown as text and never run.
 *
 * Everything here is already on the board: the seat's call records (what woke it, its lookups, its reply, the numbers)
 * and the posts those records answered. Nothing new is stored, and what is not kept is said plainly ("thought for 4,794
 * tokens; the text wasn't kept").
 *
 * "Can see back to": the newest call record says what conversation its wake carried (#2653: how many earlier wakes were
 * shown, the cut). The line goes above the oldest turn that wake could see; turns above it are still readable by us.
 */

import { isTurn, lastFailedFor } from './guest-chat.mjs';
import { planHoldFromCall } from './plan-hold.mjs';   // #2688

const isTurnRow = (r) => r && typeof r === 'object' && typeof r.at === 'string';

export function wakeIdsOf(row) {
  const w = row?.wake || {};
  if (Array.isArray(w.messageIds) && w.messageIds.length) return w.messageIds.filter((x) => typeof x === 'string' && x);
  return typeof w.messageId === 'string' && w.messageId && !w.messageId.startsWith('channel:') ? [w.messageId] : [];
}

/** A post as the chat shows it: a redacted post never shows its text; an unreadable one says so. */
export function chatPost(id, posts) {
  const p = posts instanceof Map ? posts.get(id) : posts?.[id];
  if (!p) return { id, unreadable: true, text: '(this message could not be read)' };
  if (p.redacted === true) return { id, redacted: true, author: null, at: p.createdAt ?? null, text: p.chat === true ? 'This message was taken out.' : 'This post was redacted.' };
  return { id, author: p.author ?? '?', at: p.createdAt ?? null, text: String(p.body ?? '') };
}

/**
 * #2660 — what a line written to the seat says about itself, under it, until its answer is shown: it waits (and how many
 * tries it has had), it was read and let go, or it could not be answered. An answered line needs none: its reply is there.
 */
export function chatLineLabel(m, name) {
  if (!m || m.state == null || m.state === 'replied') return null;
  if (m.state === 'silent') return 'read, no reply';
  if (m.state === 'closed') return `couldn't be answered, tried ${m.tries} time${m.tries === 1 ? '' : 's'}`;
  const tries = Number(m.tries) || 0;
  return `waiting for ${name}${tries ? ` · tried ${tries === 1 ? 'once' : `${tries} times`}` : ''}`;
}

/**
 * #2729 — THE NOTES A WAKE TRIED TO KEEP AND COULD NOT, read from the call record. Two shapes live on the row:
 *   `memoryRefused`  a line the #1240 guard refused (rows written before #2511 began KEEPING AND MARKING such
 *                    lines): `{ line, reason }`. A refused line was NOT stored, so it is shown as an unkept note;
 *   `memoryWritten`  one entry per REMEMBER line, and on the wire a failed save is the STRINGIFIED `{ error }`
 *                    object the runner pushed when the write threw. Any other entry is a KEPT id — including an
 *                    id that happens to read like a note with the unchecked mark; only an object carrying `error`
 *                    is a failure (the same rule core/model-call-row.mjs refusalsSince uses).
 * Missing text or reason is left null here; the page says "not recorded" rather than guessing.
 */
export function notesOf(row) {
  const unkept = [];
  for (const m of (Array.isArray(row?.memoryRefused) ? row.memoryRefused : [])) {
    if (!m || typeof m !== 'object') continue;
    unkept.push({ why: 'refused', text: (typeof m.line === 'string' && m.line) || null, reason: (typeof m.reason === 'string' && m.reason) || null });
  }
  const kept = [];
  for (const m of (Array.isArray(row?.memoryWritten) ? row.memoryWritten : [])) {
    const failure = saveFailure(m);
    if (failure) unkept.push({ why: 'save-failed', text: null, reason: failure });
    else kept.push(savedId(m));
  }
  return { unkept, kept };
}

/** The error a saved-memory entry carries, or null when the entry is a kept id. */
export function saveFailure(m) {
  if (typeof m === 'string') {
    try { const o = JSON.parse(m); return o && typeof o === 'object' && !Array.isArray(o) && o.error ? String(o.error) : null; } catch { return null; }
  }
  return m && typeof m === 'object' && !Array.isArray(m) && m.error ? String(m.error) : null;
}
const savedId = (m) => (typeof m === 'string' ? m : (m && typeof m === 'object' && m.id != null ? String(m.id) : 'not recorded'));

const WITHHELD_STATE_FAILED = new Set(['retain-failed', 'clear-failed']);

/**
 * #2729 — WHERE A TURN'S REPLY WAS HELD. A reply is held ONLY when the withheld-state write FAILED —
 * `withheldStateOutcome` is `retain-failed` or `clear-failed` (the recoverable text could not be stored, or the
 * private item could not be cleared). A deliberate decline (`stopReason: declined:explicit`,
 * `withheldReason: standalone-no-reply`) is NOT a failure and is not held. A MISSING outcome is not a hold: absence is
 * never read as a reason. The lookup ceiling (#1444) is NOT a hold either: a wake that stopped there still wrote a
 * complete final answer, and a reply that really was cut fails the wake, which the page already says.
 */
export function heldOf(row) {
  const outcome = typeof row?.withheldStateOutcome === 'string' ? row.withheldStateOutcome : null;
  return WITHHELD_STATE_FAILED.has(outcome) ? { outcome, reason: (typeof row?.withheldReason === 'string' && row.withheldReason) || null } : null;
}

/** #2729 — an unkept note's line, with its reason: absent text or reason is SAID ("not recorded"), never guessed. */
export function unkeptNoteLine(n) {
  const text = n?.why === 'save-failed' ? "its text wasn't kept" : (n?.text || 'not recorded');
  return `Note not kept: ${text} (reason: ${n?.reason || 'not recorded'})`;
}

/**
 * #2729 — the plain-words line under a reply whose withheld-state write failed. The withheld text is NEVER
 * reconstructed. A `clear-failed` could not clear an earlier unsent reply; anything else (a `retain-failed`) could not
 * save what was written before the seat chose not to reply.
 */
export function heldLine(held) {
  return held?.outcome === 'clear-failed'
    ? "An earlier unsent reply couldn't be cleared, so it may come back again."
    : "What was written before choosing not to reply couldn't be saved, so it won't come back next time.";
}

/** The numbers under one reply. What the record does not hold is null, and the page says "not recorded". */
export function turnMeta(row, agent = {}) {
  const hops = Array.isArray(row.toolHops) ? row.toolHops : [];
  return {
    latencyMs: row.latencyMs ?? null, tokensIn: row.tokensIn ?? null, tokensOut: row.tokensOut ?? null,
    cachedPromptTokens: row.cachedPromptTokens ?? null, reasoningTokens: row.reasoningTokens ?? null,
    lookups: { used: hops.length, limit: Number.isInteger(agent?.maxHops) ? agent.maxHops : null },
    model: row.model ?? null, promptVersion: row.promptVersion ?? null,
    cost: row.cost ?? null, costMeasured: row.costMeasured === true,
  };
}

/** One call record as a turn of the chat. */
export function chatTurn(row, posts, agent = {}) {
  const hops = (Array.isArray(row.toolHops) ? row.toolHops : []).map((h) => ({
    name: typeof h?.name === 'string' ? h.name : 'unknown',
    asked: h?.arguments ?? null,
    ok: h?.ok === true, rows: Number.isInteger(h?.rowCount) ? h.rowCount : 0,
    // #2729 — a failed lookup says WHY, in the record's own words (the error is on the board); never its result text.
    error: typeof h?.error === 'string' && h.error ? h.error : null,
  }));
  const reply = typeof row.postedText === 'string' && row.postedText.trim()
    ? { postId: row.producedPost ?? null, text: row.postedText }
    : null;
  // A turn that posted nothing says why, in the record's own words, never as an empty reply.
  // #2660 — a chat wake says it in the chat's words: a decline is "read, no reply" (never the token), a failure says only that this wake didn't answer (a model that is down uses no try)
  const chat = row.wake?.kind === 'chat';
  const none = reply ? null : chat && row.ok === false ? `not answered this time: ${row.error || 'the call failed'}`
    // #2661 — the seat's own NO_REPLY reads the same in the room and in its chat, and as the seat's history says it
    : row.withheldReason === 'standalone-no-reply' ? 'read, no reply'
    // #2660 review — a wake that worked and posted nothing, whose lines the board settled as a silence (a note saved)
    : chat && row.ok === true && wakeIdsOf(row).length && wakeIdsOf(row).every((id) => (posts instanceof Map ? posts.get(id) : posts?.[id])?.state === 'silent') ? 'read, no reply'
    : (row.ok === false ? `no reply: ${row.error || 'the call failed'}`
    : row.withheldReason ? `no reply: ${row.withheldReason}`
    // a reply was posted but its text is not on the record (a redaction removes it, #2656 done-when)
    : typeof row.producedPost === 'string' && row.producedPost ? "a reply was posted; its text isn't on the record (it may have been redacted)"
    : 'no reply was posted');
  const reasoning = Number.isFinite(row.reasoningTokens) && row.reasoningTokens > 0 ? `thought for ${row.reasoningTokens.toLocaleString('en-US')} tokens; the text wasn't kept` : null;
  const notes = notesOf(row);   // #2729 — unkept notes and their reasons (kept ids are classified, not listed)
  const held = heldOf(row);   // #2729 — a reply whose withheld-state write failed
  return {
    id: row.id ?? null, at: row.at, kind: row.wake?.kind ?? null,
    asked: wakeIdsOf(row).map((id) => chatPost(id, posts)),
    hops, reply, none, reasoning, notes, held,
    meta: turnMeta(row, agent),
  };
}

/**
 * The whole view. `rows` any order (newest-first from the board is fine); `agent` the seat's record.
 * @returns {{ turns, fullness, view, mode }}
 */
export function chatView({ rows = [], posts = {}, agent = {} } = {}) {
  const ordered = (Array.isArray(rows) ? rows : []).filter(isTurnRow)
    .sort((a, b) => String(a.at).localeCompare(String(b.at)) || String(a.id).localeCompare(String(b.id)));
  const turns = ordered.map((r) => chatTurn(r, posts, agent));
  // #2660 review — a line the board closed says so on the turn that closed it: the newest failed try of those lines
  const get = (id) => (posts instanceof Map ? posts.get(id) : posts?.[id]) ?? null;
  for (const r of lastFailedFor(ordered, (id) => get(id)?.state === 'closed')) {
    const i = ordered.findIndex((o) => o === r || (o.id === r.id && o.at === r.at));
    const tries = Math.max(...r.closes.map((id) => Number(get(id)?.tries) || 0));
    if (i >= 0) turns[i] = { ...turns[i], none: `couldn't be answered, tried ${tries} time${tries === 1 ? '' : 's'} (last: ${r.error || 'the call failed'})` };
  }
  const newest = ordered.at(-1) ?? null;
  const budget = Number.isInteger(agent?.chatBudgetTokens) && agent.chatBudgetTokens > 0 ? agent.chatBudgetTokens : null;
  const mode = budget ? 'conversation' : 'fresh-page';
  // How full: the newest wake's real prompt size (the model's own count) against the seat's budget; and the
  // conversation's share, which the record carries as an estimate.
  // The window is read from the newest wake that recorded one (a failed call may not have).
  const windowRow = [...ordered].reverse().find((r) => r.chat && typeof r.chat === 'object') ?? null;
  const c = windowRow?.chat ?? null;
  // The first page's size: the model's own count when the wake made one call, else the runner's estimate (tokensIn is
  // summed over every call of a tool loop, so a wake that looked something up would read as over budget).
  const oneCall = newest && (newest.modelCalls == null || newest.modelCalls === 1) && Number.isFinite(newest.tokensIn);
  const pageTokens = windowRow === newest && Number.isFinite(c?.pageTokens) && !oneCall ? c.pageTokens : (oneCall ? newest.tokensIn : null);
  const fullness = {
    pageTokens, estimated: pageTokens != null && !oneCall, budget,
    pct: budget && pageTokens != null ? Math.round((pageTokens / budget) * 100) : null,
    conversationTokens: c?.tokens ?? null, conversationRoom: c?.historyBudget ?? null,
    state: c?.state ?? null,
  };
  // Where the newest wake's view began: it was shown `c.shown` earlier wakes that posted a reply.
  let view = null;
  if (windowRow && c && Number.isInteger(c.shown)) {
    // The same rule the window used to count turns (core/guest-chat.mjs isTurn), over the rows before that wake.
    const at = windowRow.at;
    const earlier = turns.filter((t, i) => ordered[i].at < at && isTurn(ordered[i]));
    // Not all of them loaded yet: say so, never mark the oldest loaded turn as where the view began.
    const firstSeen = c.shown > 0 && earlier.length >= c.shown ? earlier[earlier.length - c.shown] : null;
    view = {
      shown: c.shown, at: windowRow.at,
      from: firstSeen ? firstSeen.at : null, fromTurnId: firstSeen ? firstSeen.id : null,
      cut: c.cut ?? null, unreadable: c.state === 'unreadable',
    };
  }
  return { turns, fullness, view, mode };
}

/** "pip can see back to 14:11 today: 4 earlier turns." — or what is true instead. */
export function viewLine(name, view, mode, { fmt = (t) => t } = {}) {
  if (mode !== 'conversation') return `${name} has no conversation: each wake starts from a blank page.`;
  if (!view) return `The newest wake did not record what ${name} could see.`;
  if (view.unreadable) return `On the newest wake ${name}'s earlier turns could not be read, so ${name} saw none of them.`;
  if (!view.shown) return `On the newest wake ${name} could see none of its earlier turns.`;
  if (!view.from) return `On the newest wake ${name} could see ${view.shown} earlier turn${view.shown === 1 ? '' : 's'}, older than this page has loaded.`;
  return `${name} can see back to ${fmt(view.from)}: ${view.shown} earlier turn${view.shown === 1 ? '' : 's'}.`;
}

/** What the seat is doing now, from what the board holds: an open delivery, or a mention newer than its newest record. */
export function seatStatus({ deliveries = [], mentions = [], newestAt = null, fmt = (t) => t, lastCall = null, now = Date.now(), stopped = null } = {}) {
  const open = (Array.isArray(deliveries) ? deliveries : []).filter((d) => ['claimed', 'turn-started'].includes(d?.state));
  if (open.some((d) => d.state === 'turn-started')) return { state: 'working', text: 'working: its model is answering' };
  if (open.length) return { state: 'starting', text: 'starting a turn' };
  // #2688 — the model plan is used up: say so, and that what is written here waits (the newest call's row says it)
  const hold = planHoldFromCall(lastCall, now);
  if (hold) return { state: 'on-hold', text: `${hold.resetAround ? `On hold until around ${fmt(hold.resetAround)}` : 'On hold, and it is not known when it ends'}: the model plan is used up. Messages here wait and none is lost.` };
  if (stopped) return stopped;   // #2696 — stopped on its budget: say why, where it would only say "waiting"
  const waiting = (Array.isArray(mentions) ? mentions : []).filter((m) => typeof m?.createdAt === 'string' && (!newestAt || m.createdAt > newestAt));
  if (waiting.length) return { state: 'waiting', text: `${waiting.length} message${waiting.length === 1 ? '' : 's'} waiting since ${fmt(waiting.map((m) => m.createdAt).sort()[0])}` };
  return { state: 'idle', text: 'idle' };
}
