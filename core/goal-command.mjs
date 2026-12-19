/**
 * core/goal-command.mjs — #2448: `/goal` in the commons.
 *
 * A post whose body begins `/goal ` is a COMMAND when its author may set a goal, and plain text with a one-line note
 * when they may not, so it is never silently ignored. Pure: the server decides what to write from what this returns.
 *
 *   /goal <text>     set a goal: the server creates a `goal` card holding <text> verbatim, linked to the post
 *   /goal status     read only: the server answers with the open goals this command set
 *   /goal            (nothing after it) a usage note, nothing written
 *   /goal clear [#N] [reason]   (also `drop`, `withdraw`; #2466) withdraw an open goal the owner no longer wants: its
 *                    card goes to Done labelled `withdrawn` with his words, and is counted as withdrawn, never as met
 *
 * WHO MAY SET A GOAL: a seat the roster marks `kind: "human"` (the same test as browser sign-in, #1906). The owner
 * scoped it that way at first (12-19 12:57Z), and today exactly one roster seat is human.
 *
 * ⚠️ THE AUTHOR IS TRUSTED, NOT PROVEN, until the credential door (#310 / #1343) runs `required`. A post's `author` is
 * whatever the caller declared, so anything that can POST can name a human author and set a goal. That is no worse than
 * every other write on the board today, but this rule KEYS on identity, so it says so here: once the door is required,
 * key this on the authenticated principal instead of the declared author.
 */
import { isHumanSeat } from './browser-sessions.mjs';

/** The replay key of the card a `/goal` post creates. Derived from the post alone, so re-running the flow on the same
 *  post returns the same card (#1583's requestId replay) instead of a second one. Fits requestId's 8–64 [A-Za-z0-9-]. */
export function goalRequestId(postId) {
  const clean = String(postId ?? '').replace(/[^A-Za-z0-9-]/g, '');
  return `goal-post-${clean}`.slice(0, 64);
}
/** True for a card this command created (and so for the wake's "open goals" line). Hand-made goal cards are not. */
export const isCommandGoal = (card) => !!card && card.type === 'goal' && typeof card.createRequestId === 'string' && card.createRequestId.startsWith('goal-post-');

const COMMAND = /^\/goal(?=\s|$)/i;

/**
 * @returns null when the post is not a `/goal` command at all;
 *          { kind: 'set', text }           a goal to create, text verbatim (the command and the spacing after it removed)
 *          { kind: 'status' }              a read-only status request
 *          { kind: 'clear', shortId, reason }  withdraw goal #shortId (null: the only open one), reason verbatim or ''
 *          { kind: 'note', note }          the post stays plain text; `note` says why, in one line
 */
export function parseGoalCommand({ author, body, roster }) {
  if (typeof body !== 'string') return null;
  const lead = body.replace(/^\s+/, '');
  if (!COMMAND.test(lead)) return null;
  const text = lead.replace(COMMAND, '').replace(/^\s+/, '').replace(/\s+$/, '');
  const seat = String(author ?? '').trim().toLowerCase();
  if (!isHumanSeat(roster, seat)) {
    return { kind: 'note', note: '`/goal` sets a room goal only for a human seat for now, so this post stays plain text.' };
  }
  if (!text) return { kind: 'note', note: '`/goal` needs the goal after it: `/goal <text>`, or `/goal status` to see the open ones. Nothing was created.' };
  if (/^status$/i.test(text)) return { kind: 'status' };
  const clr = /^(?:clear|drop|withdraw)(?=\s|$)\s*(?:#(\d+)(?=\s|$))?\s*([\s\S]*)$/i.exec(text);
  if (clr) return { kind: 'clear', shortId: clr[1] ? Number(clr[1]) : null, reason: clr[2].trim() };
  return { kind: 'set', text };
}

/** The card a `set` creates. Title from the first line; the description quotes the text verbatim and names the post. */
export function goalCardPayload({ text, author, postId, createdAt }) {
  const first = text.split('\n').find((l) => l.trim()) ?? text;
  const title = `Goal: ${first.trim().length > 110 ? `${first.trim().slice(0, 109)}…` : first.trim()}`;
  const quoted = text.split('\n').map((l) => `> ${l}`).join('\n');
  return {
    title,
    type: 'goal',
    createdBy: author,
    requestId: goalRequestId(postId),
    description: `**Set by ${author} with \`/goal\` in the commons, post ${postId}${createdAt ? ` (${createdAt})` : ''}, verbatim:**\n\n${quoted}\n`,
  };
}

/** #2466 — a command goal the owner withdrew: Done, but not met. The record is the server's, stamped at the move. */
export const isWithdrawnGoal = (card) => isCommandGoal(card) && card.column === 'done' && !!card.goalWithdrawn && typeof card.goalWithdrawn === 'object';

/** The read-only answer to `/goal status`: one line per open command goal, oldest first, then how the closed ones
 *  closed. "Met" is Done and NOT withdrawn (#2466): a withdrawn goal is its own outcome. */
export function goalStatusBody(cards) {
  const mine = (cards || []).filter(isCommandGoal);
  const open = mine.filter((c) => c.column !== 'done').sort((a, b) => (a.shortId ?? 0) - (b.shortId ?? 0));
  const withdrawn = mine.filter(isWithdrawnGoal).length;
  const met = mine.filter((c) => c.column === 'done').length - withdrawn;
  const closed = `Closed: ${met} met, ${withdrawn} withdrawn (met means Done and not withdrawn).`;
  if (!open.length) return `**Open goals:** none. \`/goal <text>\` sets one.\n${closed}`;
  return ['**Open goals** (set with `/goal`, not Done):',
    ...open.map((c) => { const b = openBlockersOf(c); return `- #${c.shortId} ${c.title} [${c.column}]${b.length ? `, blocked on ${b.join(', ')}` : ''}`; }),
    closed].join('\n');
}

/** #2466 — which goal a `clear` means, from the board's cards: { target } to withdraw, or { reply } to post instead and
 *  change nothing. A bare clear means the only open goal; with several it asks; a number must be an OPEN command goal. */
export function goalClearTarget(cards, { shortId }) {
  const open = openGoalsOf(cards);
  if (shortId != null) {
    const t = open.find((c) => c.shortId === shortId);
    return t ? { target: t } : { reply: `#${shortId} is not an open \`/goal\` goal, so nothing was withdrawn. \`/goal status\` lists the open ones.` };
  }
  if (open.length === 1) return { target: open[0] };
  if (!open.length) return { reply: 'There is no open `/goal` goal to withdraw.' };
  return { reply: ['Which goal? Nothing was withdrawn. Say `/goal clear #N` for one of these:',
    ...open.map((c) => `- #${c.shortId} ${c.title}`)].join('\n') };
}

/** What a card is waiting on, open entries only: `blockers` (a card or a person, #881/#2112) and `relationships.blockedBy`. */
function openBlockersOf(card) {
  const out = [];
  for (const b of Array.isArray(card.blockers) ? card.blockers : []) {
    if (!b || (b.status && b.status !== 'open')) continue;
    if (b.card != null) out.push(`#${b.card}`);
    else if (b.person) out.push(String(b.person));
  }
  for (const id of card.relationships?.blockedBy || []) if (!out.includes(`#${id}`)) out.push(`#${id}`);
  return out;
}

/** The open goals this command set (not Done), oldest first. The one filter every wake uses (#2448 item 5). */
export function openGoalsOf(cards) {
  return (cards || []).filter((c) => isCommandGoal(c) && c.column !== 'done').sort((a, b) => (a.shortId ?? 0) - (b.shortId ?? 0));
}
/** THE SHAPE every wake prints (guest-once, the host hook, any seat's own session start): '' when none are open, so a
 *  quiet wake stays quiet. One goal per line: `#<n> <title> [<column>]`. */
export function openGoalsText(goals) {
  if (!goals || !goals.length) return '';
  return ['Open goals (set with `/goal`, not Done):', ...goals.map((g) => `- #${g.shortId} ${g.title} [${g.column}]`)].join('\n');
}

/** Every goal card, read page by page: the card list serves the newest `limit` (ceiling 500) and drops the OLDEST, so a
 *  single read can cut a long-standing goal (#2448 G10). `get(path)` returns the parsed JSON or throws. Throws when a
 *  page does not move, rather than looping or answering short. */
export async function allGoalCards(get) {
  let out = []; let before = null; let total = Infinity;
  for (let guard = 0; guard < 1000 && out.length < total; guard++) {
    const page = await get(`/api/cards?type=goal&limit=500${before != null ? `&before=${before}` : ''}`);
    const cards = Array.isArray(page) ? page : (page?.cards ?? []);
    total = Array.isArray(page) ? cards.length : (page?.cardsTotal ?? cards.length);
    if (!cards.length) break;
    out = cards.concat(out);
    const next = cards[0].shortId;
    if (next === before) throw new Error('the goal-card list did not page');
    before = next;
  }
  return out;
}
