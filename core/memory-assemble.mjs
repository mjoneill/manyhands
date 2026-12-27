/**
 * #1406 slice 1 — assemble ONE seat's memories to a byte BUDGET.
 *
 * A session-start hook asks this instead of loading a hand-maintained file of
 * copies: the store stays the only copy, and the ceiling becomes a parameter.
 *
 *   order     priority (p0 → p3, then unset), then newest first
 *   fill      greedy: an entry that does not fit is skipped, and a later,
 *             smaller one may still fit — the output keeps the order
 *   omitted   every skipped memory is NAMED (id + title) in the payload and,
 *             as far as the budget allows, in the text. #1438: a budget can
 *             silently truncate what mattered; naming the loss is what lets
 *             the seat walk back to it by id.
 *   empty     an owner with no memories gets an explicit sentence, never ''
 *   measured  #2511: a note, and a left-out note's footer line, is measured as written,
 *             without its not-looked-up mark (core/note-mark.mjs), so being marked never
 *             changes what fits. The text still carries each mark, so it may run past
 *             the budget by those marks.
 *
 * Pure: no I/O. The caller hands in the wire-shaped memories (memoryToWire).
 */

import { markOf, withoutNoteMark } from './note-mark.mjs';

const RANK = { p0: 0, p1: 1, p2: 2, p3: 3 };
const rank = (m) => (m.priority in RANK ? RANK[m.priority] : 4);
const bytes = (s) => Buffer.byteLength(s, 'utf8');

function render(m, body = m.body) {
  const meta = [m.id, m.priority || 'unset', m.updatedAt ? m.updatedAt.slice(0, 10) : null].filter(Boolean).join(' · ');
  return `## ${m.title}  (${meta})\n${body}\n\n`;
}
// #2511 — the size a note is measured at: as written, without its not-looked-up mark (core/note-mark.mjs). Being
// marked never changes whether a note fits; the text the reader gets still carries the mark.
const measured = (m) => render(m, withoutNoteMark(m.body));

/**
 * @param {Array<{id,title,owner,priority?,body,updatedAt}>} memories
 * @param {{owner: string, budgetBytes: number, tag?: string|null}} opts
 * @returns {{owner, budgetBytes, bytes, text, included: string[], omitted: Array<{id,title}>}}
 */
export function assembleMemories(memories, { owner, budgetBytes, tag = null } = {}) {
  if (typeof owner !== 'string' || !owner) throw new Error('owner is required — whose memories to assemble');
  if (!Number.isInteger(budgetBytes) || budgetBytes <= 0) {
    throw new Error(`budget must be a positive integer number of bytes (got ${JSON.stringify(budgetBytes)})`);
  }

  const mine = memories
    .filter((m) => m.owner === owner)
    // #1473 — an optional tag narrows the SET (a resident's `agent-memory`, her
    // "this belongs in my wake" marker). Filtered out is not omitted: those
    // memories were never candidates, so they are not named in the footer.
    .filter((m) => !tag || (Array.isArray(m.tags) && m.tags.includes(tag)))
    .sort((a, b) => rank(a) - rank(b) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));

  if (mine.length === 0) {
    const sentence = `No memories for ${owner}.\n`;
    const text = bytes(sentence) <= budgetBytes ? sentence : '';   // a budget too small for even this sentence
    return { owner, budgetBytes, bytes: bytes(text), text, included: [], omitted: [] };
  }

  // Everything fits: return it whole. The footer reserve below is held back
  // only when something overflows — held unconditionally, it cost a seat
  // whose memories fit its budget exactly one of them (found in review).
  const pieces = mine.map((m) => render(m));
  const whole = pieces.join('');
  if (bytes(mine.map(measured).join('')) <= budgetBytes) {
    return { owner, budgetBytes, bytes: bytes(whole), text: whole, included: mine.map((m) => m.id), omitted: [] };
  }

  // Something overflows. Reserve room for the omitted footer's head AND its
  // first line up front, so a full body can never crowd out the fact that
  // something was left behind.
  const footerHead = (n) => `---\n${n} memor${n === 1 ? 'y' : 'ies'} not included (budget ${budgetBytes} bytes). Fetch by id:\n`;
  const FIRST_LINE_ALLOWANCE = 120;
  const reserve = bytes(footerHead(mine.length)) + FIRST_LINE_ALLOWANCE;

  const included = [];
  const omitted = [];
  const marks = new Map();   // #2511 — each left-out note's mark, kept off `omitted` (id + title only)
  let body = '';
  let used = 0;   // #2511 — measured as written (see `measured`)
  for (const m of mine) {
    const piece = render(m);
    if (used + bytes(measured(m)) + reserve <= budgetBytes) {
      body += piece;
      used += bytes(measured(m));
      included.push(m.id);
    } else {
      omitted.push({ id: m.id, title: m.title });
      marks.set(m.id, markOf(m.body));
    }
  }

  let text = body;
  if (omitted.length) {
    let footer = footerHead(omitted.length);
    let measuredFooter = bytes(footer);   // #2511 — measured as written, like the notes
    for (const o of omitted) {
      const line = `- ${o.id}  ${o.title}\n`;
      if (used + measuredFooter + bytes(line) > budgetBytes) break;
      measuredFooter += bytes(line);
      footer += `- ${o.id}  ${o.title}${marks.get(o.id)}\n`;   // #2511 — the reader still sees the mark
    }
    if (used + measuredFooter <= budgetBytes) text += footer;
  }
  return { owner, budgetBytes, bytes: bytes(text), text, included, omitted };
}

/** Guest-only guidance; the shared assembly and its byte budget are unchanged. */
export function guestNotesLookup({ owner, omitted, olderNotes }, canSearch, aliases = []) {
  if (!omitted?.length && !olderNotes) return '';
  if (!canSearch || !/^[a-z0-9][a-z0-9_-]*$/i.test(owner ?? '')) return '';
  const keys = [...new Set([owner, ...(Array.isArray(aliases) ? aliases : [])])]
    .filter((key) => typeof key === 'string' && /^[a-z][a-z0-9_-]*$/.test(key));
  if (!keys.length) return '';
  const owners = keys.length > 1 ? `VALUES ?me { ${keys.map((key) => `person:${key}`).join(' ')} } ` : '';
  const ownerTerm = owners ? '?me' : `person:${owner}`;
  return `To look up notes that didn't fit, use graph_query:
SELECT ?when ?note WHERE { ${owners}?m a scrum:Memory ; scrum:owner ${ownerTerm} ; scrum:currentVersion ?v . ?v scrum:body ?note ; schema:dateCreated ?when . FILTER(CONTAINS(?note, "WORD")) } ORDER BY DESC(?when) LIMIT 5
This finds the exact word you type. If it comes back empty, try another word: it doesn't mean you never wrote it.`;
}
