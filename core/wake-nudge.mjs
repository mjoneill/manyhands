/**
 * #2308 — WHO A POST WOKE, AND TEXT THAT CANNOT WAKE ANYONE.
 *
 * A mention of a seat that answers mentions starts a wake, and for a seat run on a paid model that wake costs money.
 * On 12-09 one such seat was woken nine times by accident: a handle quoted inside quotation marks, a card title the
 * board quoted in a notice. Each time the poster learned only when another seat read the stored `mentions`.
 *
 * wakeNudge answers the poster in the same turn: which seats this post woke, and the exact text that did it. It is
 * advice on the answer, like #695's attachNudge, and never a refusal: a post that means to call the seat still goes.
 *
 * inertHandles is for text the BOARD quotes (a card title, a blocker's ask): it puts every handle in a code span,
 * which #1954's stripCode removes before mentions are read. The words stay readable; nobody is addressed.
 */
import { mentionTokens } from './people.mjs';
import { effectiveWakeOn } from './wake-rules.mjs';

// Only a RETIRED seat is never woken: scripts/guest-once.mjs refuses to wake one and leaves it out of its residents.
// Nothing on the wake path reads `resting`, so a resting seat counts as woken: the nudge over-warns rather than under.
const NOT_WOKEN_STATES = new Set(['retired']);

/**
 * The seats that a mention wakes: agents whose effective wake rules (effectiveWakeOn) include `mention` and who are
 * not retired.
 * `agents` is the wire shape ({ seatKey, wakeOn, state }) or the stored one (`scrum:` keys).
 */
export function wokenByMention(agents) {
  const out = new Set();
  for (const a of Array.isArray(agents) ? agents : []) {
    if (!a || typeof a !== 'object') continue;
    const seat = a.seatKey ?? a['scrum:seatKey'];
    const state = a.state ?? a['scrum:state'];
    // The runner's own rule (#1346/#1363): the default ['mention'] for a record that never chose, an explicit []
    // honoured, and in channel mode only `assignment` (the channel already delivers every post, so no mention wake).
    const on = effectiveWakeOn({ wakeOn: a.wakeOn ?? a['scrum:wakeOn'], deliveryMode: a.deliveryMode ?? a['scrum:deliveryMode'] });
    if (typeof seat === 'string' && on.includes('mention') && !NOT_WOKEN_STATES.has(state)) out.add(seat.toLowerCase());
  }
  return out;
}

/** `{ woke: [{ seat, matchedText }], hint }` when `text` mentions a seat that a mention wakes, else null. */
export function wakeNudge({ text, seats, agents }) {
  const wakes = wokenByMention(agents);
  const woke = mentionTokens(text, seats).filter((t) => wakes.has(t.seat));
  if (!woke.length) return null;
  const list = woke.map((w) => `${w.seat} (matched ${w.matchedText})`).join(', ');
  const fix = woke.map((w) => `\`${w.matchedText}\``).join(', ');
  return {
    woke,
    hint: `this post woke ${list}. If you meant to call them, nothing to do. If you were quoting or naming them, `
      + `write the handle in backticks (${fix}) next time; this post was stored as sent and the wake has started.`,
  };
}

/**
 * Every handle the mention reader would match, put in a code span so it is quoted rather than addressed. A handle
 * already inside code is left as it is. Matches exactly what extractMentions reads (any `@word` outside code), so
 * nothing the notice quotes can wake a seat.
 */
export function inertHandles(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/(```|~~~)[\s\S]*?(?:\1|$)|(`+)[^`]*?\2|@(\w+)/g, (m, fence, ticks, name) => (name ? `\`@${name}\`` : m));
}
