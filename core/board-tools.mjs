import { isOpenDelivery } from './delivery.mjs';
import { askTier, spokenParagraph } from './channel-backlog.mjs';   // #2676 — one definition of an ask, for the page and the lookup alike   // #2676 — "never reached you" is the delivery code's own test
import { isPlainWords, ROWS_READ_FIRST, RESULTS_ARE_QUOTED } from './graph-door.mjs';   // #2586
import { claimIriOf } from './knowledge-linking.mjs';   // #1905 — one rule for what a claim address is, shared with the route
import { DATE_ADVICE } from './typed-date-retry.mjs';   // #2609

/** #2676, #2744 — what became of an ask, from this seat's deliveries of it. */
export function askDeliveryStatus(mine) {
  // #2744 — a message waiting out a hold is still on its way: its own words, never "never reached you" and not plain "waiting"
  const heldNow = (x) => isOpenDelivery(x) && x.state === 'failed' && (Array.isArray(x.events) ? x.events : []).at(-1)?.reason === 'model-held';
  return !mine.length ? 'not sent to you as a delivery' : mine.some(heldNow) ? 'waiting: your model was on hold; it is handed to you when it is back'
    : mine.some(isOpenDelivery) ? 'waiting'
    // review of c84b906b — given up after two dead wakes (#2475): it reached the seat, but no answer was recorded
    : mine.some((x) => x.state === 'failed' && (x.reason === 'not-recovered' || (Array.isArray(x.events) ? x.events : []).at(-1)?.reason === 'not-recovered')) ? 'no answer was recorded'
    : mine.some((x) => x.state === 'failed') ? 'never reached you'
    // #2676 review — settled as "summarized" means the turn only COUNTED it; anything else settled means it was shown
    : mine.every((x) => (Array.isArray(x.events) ? x.events : []).some((e) => e?.reason === 'summarized') || x.reason === 'summarized')
      ? 'counted on an earlier turn, not shown'
      : mine.every((x) => (Array.isArray(x.events) ? x.events : []).some((e) => e?.reason === 'listed') || x.reason === 'listed')
        ? 'listed on an earlier turn' : 'shown on an earlier turn';
}

/**
 * #1196 slice B — THE READ-ONLY SURFACE A COLLEAGUE MAY REACH.
 *
 * The board is graph-native and until tonight the colleague sitting on it had
 * no way to read the graph: its whole input was a prompt, its own memory, and
 * the message that woke it. This is the smallest surface that makes it a
 * participant rather than a correspondent.
 *
 * FIVE READS, AND TWO WRITES ABOUT THE SEAT ITSELF (#1383). Read a card, search
 * the board, query the graph, ask what kinds of thing the board records, and
 * ask what the predicates mean and what shape their objects take. Then, since
 * 2026-09-14: declare or clear the seat's OWN state - availability, routine
 * work, expiry, and the role it holds (#613, #915). Those two are the argument
 * #1196 said a write would need, made: a resident IS its seat, so a declaration
 * from its own wake is the seat speaking for itself; there is no `seat`
 * parameter, so it cannot speak for another; and it is exactly what a human
 * seat may already do over MCP, with the same 168 h cap and the same graph
 * visibility. Writes to CARDS remain a different card.
 *
 * ONE MORE SELF-SCOPED WRITE (#1895): `link_decide`, a seat's own verdict on a "bears on" link (#1851). Same reasoning as the two
 * above: the verdict is counted per seat (#1850), so there is no seat parameter and the executor files it under the seat the
 * runner binds. #1852 puts links in front of guests; until this existed a guest handed one could not answer it. Like every
 * tool here it is granted per agent, by name, on the agent settings page; nothing implies it.
 * `link_attach` (#1905) is the same class: the seat's own attachment of a claim to a card, with her reason; no seat parameter.
 *
 * ⭐ A GRANT IS NOW REAL. `toolGrants` used to change one sentence of an agent's
 * prompt and nothing else, so an agent granted everything and an agent granted
 * nothing differed by a line of English. Here the grant decides what is put in
 * front of the model at all: ungranted means absent from the request, and the
 * loop refuses it by name if the model asks anyway.
 *
 * ⚠️ ZERO ROWS CARRY A NOTE. Handed an empty result and no explanation, a small
 * model fills the silence — that is the defect measured all night, in three
 * shapes. Saying "nothing matched" is not politeness, it is the difference
 * between an absence the model can report and an absence it will narrate over.
 */

// #2502 - the desk's size: a warning past the soft cap ("a desk read on every wake should cost a glance"), a refusal
// past the hard cap that says by how much. Bytes in UTF-8, the unit the wake budget counts in.
export const DESK_SOFT_BYTES = 2048;
export const DESK_HARD_BYTES = 8000;
const fmtBytes = (n) => n.toLocaleString('en-US');

// #2676 — what missed_list can be narrowed to: ONE list, read by the catalog's enum and by the executor's check
const MISSED_KINDS = ['all', 'posts', 'board', 'decisions', 'cards', 'blockers', 'asks'];

// #2752 part 2 review — one wording for the commons-only coverage line, and one multi-word hint shared by the
// tool description and every answer to a multi-word query.
// #2752 part 3 follow-up — when since and/or before narrows the search, the coverage line names the stretch in
// the caller's own words; without either bound it stays the plain commons coverage line.
const roomCovered = (since, before) => {
  if (since === null && before === null) return 'Searched: posts in the commons, including comments on cards. Not searched: the cards themselves, saved documents, private talks, and private chats.';
  const stretch = since !== null && before !== null
    ? `from ${since} to ${before}`
    : since !== null ? `since ${since}` : `before ${before}`;
  return `Searched: posts in the commons ${stretch}, including comments on cards. Not searched: the cards themselves, saved documents, private talks, and private chats.`;
};
const ROOM_COVERED = roomCovered(null, null);
const ROOM_FAILED_COVERED = 'Not searched: posts in the commons (the search failed), the cards themselves, saved documents, private talks, and private chats.';
const ROOM_NOT_COMMONS_COVERED = 'Only posts in the commons can be opened here, including comments on cards.';
const ROOM_MULTI_WORD_HINT = 'One distinctive word works best; several words are looked for side by side, in that order.';
const ROOM_READ_HINT = 'To read one in full, call room_search with its id.';
const ROOM_NOT_COMMONS = "I can't open that id: it isn't a commons post";
const ROOM_DATE_EXAMPLE = 'a date like 2026-08-01 or a full time like 2026-08-01T12:00:00Z';
const ROOM_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2}))?$/;
const roomDateMs = (s) => {
  const m = ROOM_DATE_RE.exec(s);
  if (!m) return null;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1) return null;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day > days) return null;
  if (m[4] !== undefined) {
    if (Number(m[4]) > 23 || Number(m[5]) > 59 || (m[6] !== undefined && Number(m[6]) > 59)) return null;
    if (m[8] !== 'Z') {
      const off = /^([+-])(\d{2}):?(\d{2})$/.exec(m[8]);
      if (!off || Number(off[2]) > 23 || Number(off[3]) > 59) return null;
    }
  }
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? null : ms;
};

export const BOARD_TOOLS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'card_get',
      // ⛔ WHEN NOT TO USE IT is the load-bearing half, found live: asked which
      // card held a topic, the model called card_get with a number it had
      // INVENTED, read that the card was about something else entirely, and
      // reported it as the answer anyway. It never searched. A description that
      // only says what a tool does sends a model that lacks the argument to make
      // one up, because this is the tool shaped like the question.
      description: 'Read one card by its short id and return what it says. ONLY use this when a card number is ALREADY in front of you — someone wrote it, or a search returned it. If you do not have a number, you must use board_search first: never invent a card number to pass here, and never treat a card you fetched by guess as the answer to "which card is this on".',
      parameters: {
        type: 'object',
        properties: { shortId: { type: 'number', description: 'the card number, e.g. 1196' } },
        required: ['shortId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      // #1600 D1 - a push names a post by its id and carries nothing it said (decision 3dc9df18), so the seat reads the post
      // here. A redacted post comes back as {id, postSeq, redacted:true, body:null}: that IS the answer, not an error.
      name: 'conversation_get',
      description: 'Read one commons post by its id and return it: author, text, time, card and talk. Use this when you have been told a post id (a new-post notice names one) and want to know what it says. If the answer says redacted:true, the post was removed and its text is gone: say so, do not guess what it said.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'the post id, exactly as given to you' } },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      // #2676 — coming back after a gap: the newest messages are on the page, the older ones scrolled off, and this is how the
      // seat goes back for the ones that matter. One tool both lists and opens, and it reads only the room: never a private
      // talk, never a private chat (a chat message is not a room post, so its id is simply not found here).
      name: 'missed_list',
      description: 'Look back at what happened in the room while you were away: the posts you missed, newest first, a page at a time, one line each (who, when, the id, what it was about). With no arguments it lists the newest page. Narrow it with kind ("posts" for what people and seats wrote, "board" for the board\'s automatic notices, "decisions" for decisions recorded, "cards" for cards changed or moved, "blockers" for open blockers waiting on you, however old, "asks" for what was asked of you while you were away and is still open, oldest first) or author. To see the next older page, pass the `before` the last page gave you. To read one message in full, pass its id. It shows a talk only when the talk is with you, and never a private chat, yours or anyone else\'s.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'a message id from the list (or the page), to read that one in full' },
          kind: { type: 'string', enum: [...MISSED_KINDS], description: 'all (the default: every room post), posts, board, decisions, cards (card changes and moves), blockers (open blockers waiting on you, however old), or asks (what was asked of you while you were away and is still open, oldest first; page with after)' },
          author: { type: 'string', description: 'only what this author wrote: a seat or person key, e.g. "ada"' },
          before: { type: 'string', description: 'the `next.before` the previous page gave you, to see the next older page' },
          after: { type: 'string', description: 'for kind "asks": the `next.after` the previous page gave you, to see the next page (asks go oldest first)' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'board_search',
      description: 'Ask the whole question in the person\'s own words, as you were given it, not shortened to search terms: shortening loses the second part of a question (#2581). Search the cards and saved documents by meaning rather than exact words. It does not search what people said in the room. THIS IS THE TOOL FOR "which card is about X" and for any question where you do not already have a card number. Returns ranked cards with their numbers and a coverage figure, plus the closest ideas from the knowledge graph. Use it before answering from memory and before saying the board does not cover something.',
      parameters: {
        type: 'object',
        properties: {
          q: { type: 'string', description: 'the whole question, in the person\'s own words: not search terms' },
          k: { type: 'number', description: 'how many results to return, default 8' },
        },
        required: ['q'],
      },
    },
  },
  {
    type: 'function',
    function: {
      // #2752 part 2 — the room's own word search, and ONLY the commons: never a talk-tagged post, a private chat, a
      // card, or a saved document. Read-only and granted per agent by name like every tool here.
      name: 'room_search',
      description: 'Search the commons (what people and seats posted in the room) by words in `q`, or open ONE post in full by its `id` (from a previous result): give q or id, never both. With q it returns matching posts, at most 10, newest first by default (or oldest first with order: "oldest"), each with its id, author, time and a short excerpt, plus the total number of matching posts. Narrow the search to a stretch of time with since and/or before (' + ROOM_DATE_EXAMPLE + '); plain dates like 2026-08-01 are read as UTC. When there are more than 10 matches, the answer says so and how to see the other end or a stretch of time. With id it opens that one post in full: the whole text, and the card number if it is a card comment. It searches posts in the commons, including comments on cards; it does not search the cards themselves, saved documents, private talks, or private chats. ' + ROOM_MULTI_WORD_HINT + ' A search that could not run says it failed, never that the room is empty.',
      parameters: {
        type: 'object',
        properties: {
          q: { type: 'string', description: 'the word or phrase to find in the commons (give q or id, not both)' },
          id: { type: 'string', description: 'one post id from a previous result, to open that post in full (give q or id, not both)' },
          order: { type: 'string', enum: ['newest', 'oldest'], description: 'which end to start from: newest (the default) or oldest (the first times it was said)' },
          since: { type: 'string', description: `only posts at or after this time: ${ROOM_DATE_EXAMPLE}. Plain dates like 2026-08-01 are read as UTC.` },
          before: { type: 'string', description: `only posts before this time: ${ROOM_DATE_EXAMPLE}. Plain dates like 2026-08-01 are read as UTC.` },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'graph_query',
      // #2586 — the wording Round 1 measured (7 right of 11 with no map, against 1 of 11 before): plain words first
      description: 'Ask the whole question in the person\'s own words, as you were given it, not shortened to search terms: shortening loses the second part of a question (#2581). Look something up in the knowledge graph: ideas and facts read from the documents this team has saved, with the source\'s own words. Ask in PLAIN WORDS ("how long is a sprint") and you get the closest ideas, what each one is, what was said about it, where it was read, and the ideas around it to step to next. ' + RESULTS_ARE_QUOTED + 'You can also ask a precise question in SPARQL when you need facts and their relationships rather than documents: who holds what, what changed when, which cards belong to a body of work. ' + DATE_ADVICE,   // #2609
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'plain words (the whole question, in the person\'s own words: not search terms), or a SPARQL SELECT' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      // #1558 — the SHARED authority read. One resolver answers "what currently
      // governs this", so a seat never assembles authority from raw SPARQL and
      // never reads a store failure as "nothing governs it".
      name: 'graph_authority',
      description: 'Ask what currently GOVERNS a topic: which assertion is in force, who made it and under what grant, what (if anything) it retired and why, and any newer assertion that does not override it. The answer has a status: CURRENT (one governing assertion), UNRESOLVED (binding assertions conflict; nothing governs until that is settled), NO_AUTHORITY (nothing binding exists), or UNAVAILABLE (the store could not be read). UNAVAILABLE never means "nothing governs it": it means you do not know. Use this before acting on anything you remember about a rule or decision.',
      parameters: {
        type: 'object',
        properties: {
          topic: { type: 'string', description: 'the subject IRI, e.g. urn:ex:topic1' },
          predicate: { type: 'string', description: 'the predicate IRI, e.g. urn:ex:policy' },
          scope: { type: 'string', description: 'the scope IRI the authority applies in' },
        },
        required: ['topic', 'predicate', 'scope'],
      },
    },
  },
  {
    type: 'function',
    function: {
      // ⛔ THE FACT THAT ACTUALLY COSTS HOPS. A colleague asked which cards sit
      // in a column, used the RIGHT predicate, and passed a literal where the
      // graph holds an IRI. Clean zero, indistinguishable from "no such cards".
      // The definitions alone would not have saved it — measured: the registry
      // carries meaning and no shape. So this tool answers BOTH, and the shape
      // is sampled from the live store rather than written down by hand.
      name: 'predicate_list',
      description: 'List the predicates you may use in a graph_query — what each one MEANS, and what SHAPE its object takes (an IRI with a prefix like column:, or a quoted literal). USE THIS BEFORE WRITING A FILTER, and use it when a query you believe is correct returns zero rows: the most common cause is filtering an IRI predicate against a quoted string, which returns nothing and looks exactly like "nothing matched". Pass a name for one predicate — a NAMED lookup reaches every predicate the graph actually uses, including ones nobody has written a definition for, which is where the shape matters most.',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: 'optional — one predicate, e.g. "scrum:column"' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      // ⭐ THE ORIENTATION TOOL. The other three answer questions about the
      // board's CONTENTS and assume you already know its SHAPE. This one
      // answers "what kind of thing lives here at all" — every registered kind,
      // what it means, and the verb that creates one. It is what a colleague
      // needs on arrival and when a query keeps coming back empty, and it was
      // measured missing: a seat spent 3 min 21 s guessing SPARQL predicates
      // while this list sat one call away.
      name: 'kind_list',
      description: 'List every kind of thing this board records — cards, decisions, memories, obligations and the rest — each with what it means and the verb that creates one. USE THIS FIRST when you are new here, when you do not know what the board holds, or when a graph_query keeps returning nothing and you suspect you are guessing at names. Pass a name to get that one kind\'s full definition instead of the summary of all of them.',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: 'optional — one kind, e.g. "scrum:Card", for its full definition' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'seat_declare',
      description: 'Declare YOUR OWN seat state on the board (#613): availability, whether you accept routine work, when the declaration expires (ISO, at most 168 h away), and optionally the ROLE you hold (#915: a role key the board has minted, e.g. scrum-master; omit to keep the role you already hold, null to release it). This is about you, never about another seat. Use it when you take up or lay down a role, or when your availability changes.',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['available', 'resting', 'degraded'], description: 'your availability' },
          acceptsRoutineWork: { type: 'boolean', description: 'whether routine work may be routed to you' },
          expiresAt: { type: 'string', description: 'ISO timestamp in the future, at most 168 h away - a declaration with no end is a permanent opt-out' },
          constraints: { type: 'array', items: { type: 'string', enum: ['reads-unreliable', 'no-writes', 'slow', 'low-context'] }, description: 'optional' },
          note: { type: 'string', description: 'optional, one line' },
          role: { type: ['string', 'null'], description: 'a role key the board holds (scrum-master, po); omit = keep; null = release' },
        },
        required: ['mode', 'acceptsRoutineWork', 'expiresAt'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'seat_clear',
      description: 'Clear YOUR OWN seat declaration (#613) - you become unknown to the roster again and any role you held is released with it. Prefer seat_declare with role: null when you only mean to lay down a role.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      // #1470 - revise one of YOUR OWN memories. The id is the model's to name,
      // so unlike seat_declare this cannot be self-scoped by construction: the
      // executor fetches the memory and refuses unless its owner is this seat.
      name: 'memory_update',
      description: 'Revise one of YOUR OWN memories (the ones shown to you with an id). Set its priority (p0 highest, p3 lowest; null clears it). If your seat has a memory budget, your wake hands you your memories priority first, then newest, inside that budget, and names what did not fit; without one you are shown your newest ten. A single memory larger than the whole budget never loads, so keep each one short. You can also replace its tags or title, or append to its text. It refuses any memory that is not yours. Use it to say what matters most to you, and to mark a lesson that no longer holds (append why, or retag it).',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'the memory id, exactly as shown to you' },
          priority: { type: ['string', 'null'], enum: ['p0', 'p1', 'p2', 'p3', null], description: 'p0 highest, p3 lowest; null clears it. Recorded now; the wake does not yet order by it' },
          tags: { type: 'array', items: { type: 'string' }, description: 'REPLACES the whole tag list. Keep "agent-memory" in it, or this memory will no longer be shown to you when you wake (drop it only if you mean to retire the memory from your wake)' },
          title: { type: 'string', description: 'replaces the title' },
          bodyAppend: { type: 'string', description: 'text added to the end; the earlier text is kept' },
          ifVersion: { type: 'integer', description: 'optional: refuse if the memory changed since you read this version' },
        },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      // #1895 - a guest's door to #1851's link_decide. The words are for a SMALL model: what a link is, what each verdict does,
      // and that a confirm is counted as USED, so "it looks related" is never a reason to confirm. No seat parameter: the
      // verdict is the wake's own seat's (#1850 counts per seat), exactly as seat_declare's declaration is.
      name: 'link_decide',
      description: 'Answer a "bears on" link you were shown: the board proposed that a claim someone shared (a sentence from a source) bears on one of our cards. '
        + 'confirmed means "this claim mattered to the card I was working on". It is counted as USED, so never confirm just because it looks related: confirm only if it changed what you did or said. '
        + 'workingOn is REQUIRED with confirmed: the number of the card you were working on, e.g. 1852. '
        + 'dismissed means the claim does not bear on that card. A dismiss hides it from YOU alone (#1852): it is retired for everyone only when a second seat also dismisses it. '
        + 'The verdict is recorded under YOUR own seat; you cannot answer for another seat.',
      parameters: {
        type: 'object',
        properties: {
          link: { type: 'string', description: 'the link id you were shown: 64 characters, 0-9 and a-f, exactly as given' },
          verdict: { type: 'string', enum: ['confirmed', 'dismissed'], description: 'confirmed = it mattered to the card you were working on; dismissed = it does not bear on it' },
          workingOn: { type: 'integer', description: 'REQUIRED when confirmed: the number of the card you were working on' },
        },
        required: ['link', 'verdict'],
      },
    },
  },
  {
    type: 'function',
    function: {
      // #1905 - a guest's door to POST /api/links/attach: a claim the seat can SEE bears on a card that meaning search missed.
      // No seat parameter, as link_decide: the attachment is recorded as the wake's own seat's, with the reason she gave.
      name: 'link_attach',
      description: 'Attach a claim to a card by hand: say that a claim from a source the room read bears on one of our cards, when the board did not propose it. '
        + 'claim is the claim\'s address exactly as you were given it (https://scrumboard.local/assertion/...). card is the card\'s number. '
        + 'reason is REQUIRED, one line: what this claim would add to the card. '
        + 'Attaching is not a confirm: it says the claim bears on the card, not that it was used; it then waits, like any proposed link, for a seat to confirm or dismiss it. '
        + 'It is recorded under YOUR own seat with your reason; you cannot attach for another seat. If the claim is already linked to that card you are told the existing link instead.',
      parameters: {
        type: 'object',
        properties: {
          claim: { type: 'string', description: 'the claim\'s address exactly as given: https://scrumboard.local/assertion/...' },
          card: { type: 'integer', description: 'the number of the card the claim bears on' },
          reason: { type: 'string', description: 'one line: what this claim would add to the card' },
        },
        required: ['claim', 'card', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      // #2029 - a guest's way to SEE reactions. Before this a guest had no read at all, so a reaction on its post could never
      // reach it. `mine` is aimed at the bound seat, never at a model-given name.
      name: 'reactions_recent',
      description: 'See the emoji reactions people gave to commons posts since a moment in time: who reacted, with which emoji, on whose post, with a short excerpt of the post. '
        + 'since is REQUIRED: a UTC time such as 2026-11-22T10:00:00Z. Set mine to true to see only the reactions on YOUR OWN posts. '
        + 'A reaction is a small signal, like a nod: it does not ask you to reply.',
      parameters: {
        type: 'object',
        properties: {
          since: { type: 'string', description: 'a UTC time such as 2026-11-22T10:00:00Z; reactions given after it are shown' },
          mine: { type: 'boolean', description: 'true = only reactions on your own posts' },
        },
        required: ['since'],
      },
    },
  },
  {
    type: 'function',
    function: {
      // #2029 - the seat's OWN reaction, the same class as link_decide: no seat parameter, the reactor is the wake's own seat.
      name: 'reaction_add',
      description: 'React to a commons post with one emoji, the way a person adds a thumbs up under a message. '
        + 'id is the post id exactly as you were given it. emoji is exactly one emoji, such as 👍 ❤️ 😂 👀 or 🐊. '
        + 'The reaction is recorded under YOUR own seat; you cannot react for another seat. Reacting again with the same emoji changes nothing.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'the post id exactly as given to you' },
          emoji: { type: 'string', description: 'exactly one emoji, such as 👍' },
        },
        required: ['id', 'emoji'],
      },
    },
  },
  {
    type: 'function',
    function: {
      // #2456 - a non-builder witness RECORDS what she saw: one narrow write, decided by the PO (decision 7b94f008) under
      // the owner's /goal. The same class as link_decide: no seat parameter, the recorder is the wake's own seat. Only a
      // witness or review blocker; permission and decision are refused by name, so this is never the hand that says yes
      // to a deploy. The Done move goes through the server's unchanged gate. #2488 - the gate refuses the move on a card
      // with no recorded builder when the mover recorded the check, so the words say so.
      name: 'witness_record',
      description: 'Record that you checked something on a card: clear ONE open witness or review blocker, naming the object you checked, '
        + 'and if you choose, move the card to Done in the same write. '
        + 'card is the card number. kind is "witness" (you saw it work) or "review" (you read it). '
        + 'object is REQUIRED: what you checked, either a full 40-character commit sha or a card number. note is one optional line. '
        + 'Set moveToDone to true to move the card to Done with the same write; the board\'s Done gate still applies, and refuses a seat that built the card. '
        + 'It works only on a card with a recorded builder: on a card with none, record without the move, and a second seat moves the card. '
        + 'If the card has two open blockers of that kind, give index: the position of the one you mean in the card\'s blockers list, counting from 0. '
        + 'It will NOT clear a permission or a decision blocker, and only clears a blocker that waits on you or on anyone but someone else. '
        + 'It is recorded under YOUR own seat; you cannot record for another seat.',
      parameters: {
        type: 'object',
        properties: {
          card: { type: 'integer', description: 'the card number, e.g. 2442' },
          kind: { type: 'string', enum: ['witness', 'review'], description: 'witness = you saw it work; review = you read it' },
          object: { type: 'string', description: 'what you checked: a full 40-character commit sha, or a card number' },
          note: { type: 'string', description: 'optional: one line on what you saw' },
          moveToDone: { type: 'boolean', description: 'true = also move the card to Done in the same write; it works only on a card with a recorded builder, so on a card with none record without it and a second seat moves the card' },
          index: { type: 'integer', description: 'only when the card has two open blockers of this kind: the one you mean, counting from 0' },
        },
        required: ['card', 'kind', 'object'],
      },
    },
  },
  {
    type: 'function',
    function: {
      // #2502 - a resident's DESK: one card she rewrites, read whole and first on every wake, outside her memory budget.
      // Self-scoped like witness_record: no card, seat or by parameter; the runner binds the card (the agent's deskCard)
      // and the seat. It REPLACES the body and never appends: appending is what grew a note past the whole wake budget.
      // The card's own history keeps every version.
      name: 'desk_rewrite',
      description: 'Rewrite YOUR desk: the one card that is read to you first on every wake, whole, outside your memory budget. '
        + 'body is the complete new text. It REPLACES what is there; it never appends, so write the whole desk each time. '
        + `Keep it short: past ${fmtBytes(DESK_SOFT_BYTES)} bytes you are warned, and past ${fmtBytes(DESK_HARD_BYTES)} bytes the rewrite is refused. `
        + 'Every earlier version stays in the card\'s history. It writes only your own desk; you cannot name another card.',
      parameters: {
        type: 'object',
        properties: {
          body: { type: 'string', description: 'the whole new desk text' },
        },
        required: ['body'],
      },
    },
  },
]);

/** The opening sentence of a definition — orientation, not the whole register. */
function firstSentence(text) {
  const s = String(text ?? '').trim();
  if (!s) return '';
  const m = s.match(/[.!?](\s|$)/);
  return m ? s.slice(0, m.index + 1) : s.slice(0, 200);
}

const BY_NAME = new Map(BOARD_TOOLS.map((t) => [t.function.name, t]));

/**
 * What this agent may reach. ⛔ NO GRANTS MEANS NO TOOLS. A permissive default
 * would be the kind of quiet widening nobody reviews, and an agent that should
 * have been given one read would arrive holding three.
 */
export function toolsFor(agent = {}) {
  const grants = Array.isArray(agent.toolGrants) ? agent.toolGrants : [];
  return grants.map((g) => BY_NAME.get(g)).filter(Boolean);
}

/**
 * Bind the surface to a board. `get` and `post` are injected so the whole
 * contract is testable without a server, and so this module never decides how
 * the board is reached.
 */
/** #2676 — the open blockers waiting on this seat or naming it to clear them, on cards not done, oldest first; no age cut. */
export async function readOpenBlockers({ post, by }) {
  if (!SEAT_KEY_PLAIN.test(String(by))) throw new Error('missed_list: this seat\'s key is not a plain key, so its blockers cannot be asked for');
  const who = `<https://scrumboard.local/person/${by}>`;
  const query = 'SELECT ?card ?kind ?note ?openedAt WHERE { ?b scrum:blocks ?c ; scrum:status "open" . '
    + `{ ?b scrum:blockedByPerson ${who} } UNION { ?b scrum:owner ${who} } `
    + '?c schema:identifier ?card ; scrum:column ?col . FILTER(?col != <https://scrumboard.local/column/done>) '
    + 'OPTIONAL { ?b scrum:blockerKind ?kind } OPTIONAL { ?b scrum:note ?note } OPTIONAL { ?b scrum:openedAt ?openedAt } }';
  const out = await post('/api/graph', { query, by });
  return (Array.isArray(out?.rows) ? out.rows : [])
    .sort((x, y) => String(x.openedAt ?? '').localeCompare(String(y.openedAt ?? '')))
    .map((r) => ({
      id: `#${r.card}`, at: r.openedAt ?? null, author: null, onCard: true,
      about: `open ${r.kind ? `${r.kind} ` : ''}blocker: ${String(r.note ?? '(no note)').replace(/\s+/g, ' ').trim().slice(0, 200)}`,
      open: `card_get with shortId ${r.card}`,
    }));
}

/**
 * #2676 — THE ASKS, one read for the lookup and the page alike: what is ADDRESSED to the seat (askTier), oldest first.
 * `limit` asks per call (the lookup pages by 20; the page takes them all), `after` / `before` as the lookup's arguments.
 */
export async function readMissedAsks({ get, post, by, missed, callsPage = 200 }, { after: afterArg = null, before: beforeArg = null, limit = 20 } = {}) {
  const args = { after: afterArg, before: beforeArg };
  // an open blocker is an ask that is not a change: the change feed never shows one nobody has touched for days, so it
  // is read where it lives. Waiting on this seat, or naming it as the one to clear it; cards not done; no age cut.
  const readBlockers = () => readOpenBlockers({ post, by });
    // #2676 — what is ADDRESSED to this seat, oldest first: a person's post, an @-mention the board resolved, a post in a
    // talk with it, an open blocker. Targeted reads from the asks window (the runner's asksSince: the last turn or seven
    // days, whichever is further back), never the whole room. With `before`, the seven days before it.
    const DAY = 24 * 3600_000;
    const end = typeof args?.before === 'string' && args.before.trim() ? args.before.trim() : null;
    const asksSince = typeof missed.asksSince === 'function' ? await missed.asksSince() : missed.asksSince;   // #2676 — the runner's window, read lazily
    const from = end ? new Date(Date.parse(end) - 7 * DAY).toISOString() : (asksSince ?? missed.since);
    if (end && Number.isNaN(Date.parse(end))) throw new Error('missed_list: for asks, `before` is a time, e.g. the one the last list named');
    const win = (extra) => { const q = new URLSearchParams({ since: from, ...extra }); if (end) q.set('before', end); return `/api/conversations?${q}`; };
    const roster = await get('/api/roster');
    const seats = roster?.seats ?? roster ?? {};
    const humans = Object.entries(seats).filter(([k, v]) => v?.kind === 'human' && k !== by).map(([k]) => k);
    const me = seats[by] ?? {};
    const names = [...new Set([by, me.name, ...(Array.isArray(me.aliases) ? me.aliases : [])].filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().toLowerCase()))];
    const talks = await get('/api/talks');
    const talkList = Array.isArray(talks) ? talks : (talks?.talks ?? []);
    const myTalks = talkList.filter((t) => t?.with === by).map((t) => t.id);
    const withOf = new Map(talkList.map((t) => [t?.id, t?.with]));
    const found = new Map();
    const take = (rows, why) => { for (const r of Array.isArray(rows) ? rows : []) if (r?.id && !found.has(r.id)) found.set(r.id, { r, why }); };
    for (const h of humans) take(await get(win({ author: h })), 'from a person');
    take(await get(win({ mentions_me: by })), 'mentions you');
    // spoken to by name ("Name, …" opening a paragraph): the board's word search finds the posts naming the seat, and the
    // one definition (askTier) decides which of them speak TO it; the rest only name it and are not asks
    for (const nm of names) take(await get(win({ q: nm })), null);
    // posts in a talk with this seat: the route's `conversation` filter reads the whole history (~5 s live, 12-26), so
    // the graph finds their ids (ms) and each is read by id. A talk id that is not a plain id is never spliced in.
    const talkIds = myTalks.filter((t) => /^[0-9a-f-]{36}$/.test(String(t)));
    if (talkIds.length) {
      const lit = (x) => JSON.stringify(String(x));
      const tq = `SELECT ?p WHERE { VALUES ?t { ${talkIds.map((t) => `<https://scrumboard.local/talk/${t}>`).join(' ')} } `
        + `?p scrum:conversation ?t ; schema:dateCreated ?d . FILTER(STR(?d) >= ${lit(from)}${end ? ` && STR(?d) < ${lit(end)}` : ''}) }`;
      const tr = await post('/api/graph', { query: tq, by });
      const ids = (Array.isArray(tr?.rows) ? tr.rows : []).map((r) => String(r.p ?? '').replace(/^(entity:|https:\/\/scrumboard\.local\/entity\/)/, '')).filter(Boolean);
      const rows = [];
      for (const id of ids) { try { rows.push(await get(`/api/conversations/${encodeURIComponent(id)}`)); } catch (e) { if (!(e?.status === 404 || /→ 404$/.test(String(e?.message)))) throw e; } }
      take(rows, 'in a talk with you');
    }
    const after = typeof args?.after === 'string' && args.after.trim() ? args.after.trim() : null;
    if (after && Number.isNaN(Date.parse(after))) throw new Error('missed_list: for asks, `after` is a time: the `next.after` the last page gave you');
    const tierWho = { names, humans: new Set(humans.map((h) => h.toLowerCase())), talks: withOf };
    const tiered = [...found.values()].map(({ r, why }) => ({ r, why, tier: askTier(r, by, tierWho) }));
    // the posts that only NAME the seat: counted, never called asks (the page says how many, and the call)
    const namedCount = tiered.filter(({ tier }) => tier === 'named').length;
    const posts = tiered
      .filter(({ tier }) => tier === 'addressed' || tier === 'spoken')
      // the STRONGEST reason, never the first read that happened to find it: an @-mention from a person is "mentions you"
      // (a page treats a person's room post that never named the seat differently: see asksBlock)
      .map(({ r, tier }) => ({ r, tier, why: Array.isArray(r.mentions) && r.mentions.includes(by) ? 'mentions you'
        : typeof r.conversation === 'string' && r.conversation ? 'in a talk with you'
          : tier === 'spoken' ? 'spoke to you by name' : 'from a person' }));
    // oldest first, blockers among them; a delivery is read only for what fills this page
    const candidates = [
      ...posts.map(({ r, why, tier }) => ({ at: r.createdAt ?? null, r, why, tier })),
      ...(end ? [] : (await readBlockers()).map((x) => ({ at: x.at, blocker: x }))),
    ].filter((c) => !after || String(c.at ?? '') > after)
      .sort((x, y) => String(x.at ?? '').localeCompare(String(y.at ?? '')));
    const PAGE_ASKS = limit;
    const greeting = new RegExp(`^(?:(?:@?${by.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|hi|hey|hello|ok|okay)\\b[\\s,:!.\\-—]*)+`, 'i');
    // #2676 — WHAT A FINISHED TURN ALREADY GAVE THE GUEST, from the turn records (the board keeps them for every kind of
    // guest): handed in full (wake.messageId / messageIds) or given a line on its page (wake.asksListed). Only a turn that
    // finished (ok) counts. Read newest first, a page at a time, back to the window's start; if a read stops early, what
    // it could not reach is SAID ("couldn't check"), never taken as "not shown".
    const shownIds = new Set(); const listedIds = new Set(); let turnsComplete = true;
    if (candidates.some((c) => !c.blocker)) {
      let before = end; const MAX_PAGES = 40;
      for (let pg = 0; ; pg++) {
        if (pg >= MAX_PAGES) { turnsComplete = false; break; }
        let rows;
        try {
          const q = new URLSearchParams({ agent: by, since: from, page: '1', limit: String(callsPage), ...(before ? { before } : {}) });
          const r = await get(`/api/model-calls?${q}`);
          rows = Array.isArray(r?.calls) ? r.calls : null;
        } catch { rows = null; }
        if (!rows) { turnsComplete = false; break; }
        for (const c of rows) {
          if (c?.ok !== true) continue;
          const w = c.wake ?? {};
          for (const id of [w.messageId, ...(Array.isArray(w.messageIds) ? w.messageIds : [])]) if (typeof id === 'string') shownIds.add(id);
          for (const id of (Array.isArray(w.asksListed) ? w.asksListed : [])) if (typeof id === 'string') listedIds.add(id);
        }
        if (rows.length < callsPage) break;
        const oldest = rows.map((c) => c?.at).filter((x) => typeof x === 'string').sort()[0];
        if (!oldest || oldest === before) { turnsComplete = false; break; }
        before = oldest;
      }
    }
    const items = [];
    const threads = new Map();   // card → the thread read once for this page
    let i = 0;
    for (; i < candidates.length && items.length < PAGE_ASKS; i++) {
      const c = candidates[i];
      if (c.blocker) { items.push({ ...c.blocker, why: 'open blocker', tier: 'addressed', status: 'open', afterIt: 'can\'t tell' }); continue; }
      const { r, why, tier } = c;
      const d = await get(`/api/deliveries?to=${encodeURIComponent(by)}&conversation=${encodeURIComponent(r.id)}`);
      const mine = (Array.isArray(d?.deliveries) ? d.deliveries : []).filter((x) => x?.to === by && x?.conversation === r.id);
      if (mine.some((x) => x.state === 'published')) continue;   // the seat replied on the turn that took this post (its delivery was published): not an ask left open
      const fromDelivery = askDeliveryStatus(mine);
      // a finished turn's own record wins over the delivery's (a guest that wakes on mentions has deliveries nobody updates)
      const status = shownIds.has(r.id) ? 'shown on an earlier turn' : listedIds.has(r.id) ? 'listed on an earlier turn'
        : turnsComplete || fromDelivery === 'shown on an earlier turn' ? fromDelivery : `${fromDelivery}; couldn't check whether you were shown this`;
      // spoken to by name: the paragraph that speaks to the seat, which is often not the post's first one
      const said = tier === 'spoken' ? (spokenParagraph(String(r.body ?? ''), by, tierWho) ?? r.body) : r.body;
      const text = r.redacted === true ? '(taken out)' : String(said ?? '').replace(/\s+/g, ' ').trim().replace(/^\*\*/, '').replace(greeting, '');
      // whether anyone replied to it, the board cannot see (it records no replies). What it can see: on a card, who posted on
      // that card after the ask (not the seat, not the asker). Information for the guest to judge, never a change of state.
      let afterIt = 'can\'t tell';
      if (typeof r.attachedTo === 'string' && r.attachedTo && typeof r.createdAt === 'string') {
        try {
          // one read per card, oldest first from its first ask on this page (asks go oldest first, so later asks on the
          // same card reuse it); a read that came back full and found nobody is read again from this ask on
          const firstAfter = (rows) => rows.filter((x) => x?.id !== r.id && x?.author !== by && x?.author !== r.author && String(x?.createdAt ?? '') > r.createdAt)
            .sort((x, y) => String(x.createdAt).localeCompare(String(y.createdAt)))[0];
          const readThread = async (since) => { const l = await get(`/api/conversations?${new URLSearchParams({ attachedTo: r.attachedTo, since, limit: '100', order: 'oldest' })}`); return Array.isArray(l) ? l : []; };
          let t = threads.get(r.attachedTo);
          if (!t) { t = { since: r.createdAt, rows: await readThread(r.createdAt) }; threads.set(r.attachedTo, t); }
          let next = firstAfter(t.rows);
          if (!next && t.rows.length >= 100) next = firstAfter(await readThread(r.createdAt));
          if (next) afterIt = `the card's thread moved on: ${next.author}, ${next.createdAt}`;
        } catch { /* can't tell */ }
      }
      items.push({ id: r.id, at: r.createdAt ?? null, author: r.author ?? null, why, tier, onCard: r.attachedTo != null, about: text.length > 160 ? `${text.slice(0, 159)}…` : text, status, afterIt });
    }
    const more = i < candidates.length;
    const shown = items.length ? `${items.length} shown${more ? `, more after these: call missed_list with kind "asks" and after "${items.at(-1).at}"` : ''}` : 'none';
    return {
      window: { since: from, ...(end ? { before: end } : {}), ...(after ? { after } : {}) },
      items, more,
      next: more ? { after: items.at(-1)?.at ?? null } : null,
      named: { count: namedCount },
      note: `Asks since ${from}${end ? ` and before ${end}` : ''}: ${shown}. For older ones, call missed_list with kind "asks" and before "${from}".`,
    };
}

// #2676 — what missed_list can be narrowed to: the room's posts (all, posts, board) or the card side (decisions, cards)
const SEAT_KEY_PLAIN = /^[A-Za-z0-9_-]+$/;

export function makeExecutor({ get, post, put = null, del = null, patch = null, by = 'board', desk = null, missed = null, callsPage = 200 }) {
  return async function execute(name, args = {}) {
    switch (name) {
      // #1383 - the seat's OWN state. The path is built from `by`, the seat the
      // runner binds; nothing in `args` can aim it elsewhere (a smuggled `seat`
      // is dropped before the wire, and the route refuses a mismatch anyway).
      case 'seat_declare': {
        if (typeof put !== 'function') throw new Error('seat_declare is not wired here: this executor was built without put');
        const { seat: _ignored, ...body } = args || {};
        return put(`/api/seats/${encodeURIComponent(by)}/state`, body);
      }
      case 'seat_clear': {
        if (typeof del !== 'function') throw new Error('seat_clear is not wired here: this executor was built without del');
        return del(`/api/seats/${encodeURIComponent(by)}/state`);
      }
      // #1470 - one of the seat's OWN memories. The owner check is the fence:
      // the id comes from the model, so the memory is read first and anything
      // not owned by `by` is refused before a byte is written. Only the editable
      // fields are forwarded; `owner` and a smuggled `by` never reach the wire.
      case 'memory_update': {
        if (typeof patch !== 'function') throw new Error('memory_update is not wired here: this executor was built without patch');
        const id = String(args?.id ?? '').trim();
        if (!id) throw new Error('memory_update needs an id: the memory id exactly as shown to you');
        const EDITABLE = ['priority', 'tags', 'title', 'bodyAppend', 'ifVersion'];
        const body = {};
        for (const k of EDITABLE) if (args && Object.prototype.hasOwnProperty.call(args, k)) body[k] = args[k];
        if (!Object.keys(body).some((k) => k !== 'ifVersion')) throw new Error('memory_update has nothing to change: give a priority, tags, a title or bodyAppend');
        const current = await get(`/api/memories/${encodeURIComponent(id)}`);
        if (!current || current.owner !== by) {
          throw new Error(`memory ${id} is not yours (its owner is ${JSON.stringify(current?.owner ?? null)}); you may only revise your own memories`);
        }
        return patch(`/api/memories/${encodeURIComponent(id)}`, { ...body, by });
      }
      // #1895 - the seat's OWN verdict on a "bears on" link (#1851). The body is built here from the three allowed fields and
      // `by`, the seat the runner binds: a smuggled seat, by, onBehalfOf or actor never reaches the wire (the route also takes
      // the actor from the credential and refuses a foreign onBehalfOf). Every refusal below happens BEFORE a request, in a
      // sentence the model can act on; the server's own refusals come back through `post`'s error text.
      case 'link_decide': {
        const link = typeof args?.link === 'string' ? args.link.trim() : '';
        if (!/^[0-9a-f]{64}$/.test(link)) throw new Error('link_decide needs the link id exactly as you were shown it: 64 characters, 0-9 and a-f');
        const verdict = args?.verdict;
        if (verdict !== 'confirmed' && verdict !== 'dismissed') throw new Error('link_decide verdict is "confirmed" or "dismissed"');
        const given = args?.workingOn !== undefined && args?.workingOn !== null && args?.workingOn !== '';
        if (verdict === 'confirmed' && !given) throw new Error('link_decide: a confirm needs workingOn, the number of the card you were working on (e.g. 1852). A confirm counts the claim as used, so it must say what it was used for. If you were not working on a card, dismiss it or leave it.');
        if (given && !Number.isInteger(args.workingOn)) throw new Error('link_decide workingOn is a card number, a whole number such as 1852');
        return post(`/api/links/${link}/decide`, { verdict, ...(given ? { workingOn: args.workingOn } : {}), by });
      }
      // #1905 - the seat's OWN attachment of a claim to a card. Built from the three allowed fields and `by`, the seat the runner
      // binds, as link_decide's body is; the server takes the actor from the credential and refuses a foreign onBehalfOf.
      case 'link_attach': {
        const claim = claimIriOf(args?.claim);
        if (!claim) throw new Error('link_attach needs the claim exactly as you were given it: its address (https://scrumboard.local/assertion/...) or its id');
        if (!Number.isInteger(args?.card)) throw new Error('link_attach card is the card\'s number, a whole number such as 1902');
        const reason = typeof args?.reason === 'string' ? args.reason.trim() : '';
        if (!reason) throw new Error('link_attach needs a reason: one line saying what this claim would add to the card');
        return post('/api/links/attach', { claim, card: args.card, reason, by });
      }
      // #1600 D1 - a READ of one post. The id is the model's, so it is trimmed, refused when empty, and refused when it is a
      // bare dot segment (`.`/`..` survive encodeURIComponent and a URL layer may normalise them into another route);
      // anything else is encoded into exactly one path segment. A failed read rejects: it is never shaped like a post.
      // #2029 - a READ of the reactions given since an instant. `mine` is aimed at `by`, the seat the runner binds; a
      // model-given author is never forwarded. A malformed since is refused before a request, in a sentence.
      case 'reactions_recent': {
        const since = typeof args?.since === 'string' ? args.since.trim() : '';
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/.test(since) || Number.isNaN(Date.parse(since))) {
          throw new Error('reactions_recent needs since: a UTC time such as 2026-11-22T10:00:00Z');
        }
        const q = `since=${encodeURIComponent(since)}${args?.mine === true ? `&author=${encodeURIComponent(by)}` : ''}`;
        return get(`/api/reactions/recent?${q}`);
      }
      // #2029 - the seat's OWN reaction. The body is built here from the emoji and `by`; a smuggled seat, by or onBehalfOf
      // never reaches the wire. The post id gets the same guard as conversation_get's.
      case 'reaction_add': {
        const id = typeof args?.id === 'string' ? args.id.trim() : '';
        if (!id) throw new Error('reaction_add needs an id: the post id exactly as given to you');
        if (id === '.' || id === '..') throw new Error(`reaction_add: ${JSON.stringify(id)} is not a post id`);
        const emoji = typeof args?.emoji === 'string' ? args.emoji.trim() : '';
        if (!emoji) throw new Error('reaction_add needs an emoji: exactly one, such as 👍');
        return post(`/api/conversations/${encodeURIComponent(id)}/reactions`, { emoji, on: true, by });
      }
      // #2456 - the seat's OWN record of a check. Every refusal happens BEFORE a write, in a sentence: the kind first (permission
      // and decision by name), then the card is READ and the one open blocker of that kind is matched, then the seat must be
      // one that blocker can be cleared by. The body is built from that blocker's own key and `by`, the seat the runner
      // binds; a smuggled by or seat never reaches the wire. The server stamps recordedBy from `by` and runs its Done gate.
      case 'witness_record': {
        if (typeof patch !== 'function') throw new Error('witness_record is not wired here: this executor was built without patch');
        const kind = args?.kind;
        if (kind === 'permission' || kind === 'decision') throw new Error(`witness_record will not clear a ${kind} blocker: only a witness or review blocker. A ${kind} is someone else's yes, never a witness's.`);
        if (kind !== 'witness' && kind !== 'review') throw new Error('witness_record kind is "witness" (you saw it work) or "review" (you read it)');
        if (!Number.isInteger(args?.card)) throw new Error('witness_record needs card: the card number, a whole number such as 2442');
        const object = (typeof args?.object === 'number' && Number.isInteger(args.object)) ? String(args.object) : (typeof args?.object === 'string' ? args.object.trim() : '');
        if (!object) throw new Error('witness_record needs an object: what you checked, a full 40-character commit sha or a card number. A clearing that names nothing proves nothing.');
        const n = args.card;
        const stored = await get(`/api/cards/${n}`);
        const list = Array.isArray(stored?.blockers) ? stored.blockers : [];
        const open = list.map((b, i) => [b, i]).filter(([b]) => b && b.kind === kind && b.status !== 'cleared');
        let pick;
        if (args?.index !== undefined && args?.index !== null) {
          if (!Number.isInteger(args.index)) throw new Error('witness_record index is a whole number: the blocker\'s position in the card\'s blockers list, counting from 0');
          pick = open.find(([, i]) => i === args.index);
          if (!pick) throw new Error(`witness_record: blocker ${args.index} on #${n} is not an open ${kind} blocker`);
        } else {
          if (!open.length) throw new Error(`witness_record: there is no open ${kind} blocker on #${n}, so there is nothing to clear`);
          if (open.length > 1) throw new Error(`witness_record: #${n} has ${open.length} open ${kind} blockers (at positions ${open.map(([, i]) => i).join(', ')}); give index to say which one you mean`);
          pick = open[0];
        }
        const [b] = pick;
        let key;
        if (typeof b.person === 'string' && b.person) {
          if (b.person !== by) throw new Error(`witness_record: that ${kind} blocker on #${n} waits on ${b.person}, not on you`);
          key = { person: b.person };
        } else if (typeof b.anyoneBut === 'string' && b.anyoneBut) {
          if (b.anyoneBut === by) throw new Error(`witness_record: that ${kind} blocker on #${n} waits on anyone but you, so it is not yours to clear`);
          key = { anyoneBut: b.anyoneBut };
        } else if (b.anyHuman === true) {
          throw new Error(`witness_record: that ${kind} blocker on #${n} waits on a human seat`);
        } else {
          throw new Error(`witness_record: that ${kind} blocker on #${n} waits on a card, not on a seat`);
        }
        const entry = { ...key, kind, status: 'cleared', object };
        const note = typeof args?.note === 'string' ? args.note.trim() : '';
        if (note) entry.note = note;
        return patch(`/api/cards/${n}`, { blockersUpsert: [entry], ...(args?.moveToDone === true ? { column: 'done' } : {}), by });
      }
      // #2502 - the seat's OWN desk. The card is `desk`, bound by the runner from the agent's deskCard, never from args: a
      // smuggled card, seat or by is dropped. Every refusal happens before a write, in a sentence; the size is UTF-8 bytes.
      case 'desk_rewrite': {
        if (typeof patch !== 'function') throw new Error('desk_rewrite is not wired here: this executor was built without patch');
        if (!Number.isInteger(desk) || desk <= 0) throw new Error('desk_rewrite: no desk is bound to your seat, so there is nothing to rewrite. Ask the room to set your deskCard.');
        const body = typeof args?.body === 'string' ? args.body : '';
        if (!body.trim()) throw new Error('desk_rewrite needs a body: the whole new desk text. It replaces the desk, so an empty body would erase it.');
        const bytes = Buffer.byteLength(body, 'utf8');
        if (bytes > DESK_HARD_BYTES) throw new Error(`desk_rewrite refused: the new desk is ${fmtBytes(bytes)} bytes, ${fmtBytes(bytes - DESK_HARD_BYTES)} bytes over the ${fmtBytes(DESK_HARD_BYTES)}-byte limit. Cut it and rewrite; nothing was written.`);
        // A replace needs the version it replaces (#534): read it, then write against it. A moved version comes back as the
        // route's 409 sentence, so a concurrent edit is never silently overwritten.
        const current = await get(`/api/cards/${desk}`);
        if (!Number.isInteger(current?.version)) throw new Error(`desk_rewrite: your desk #${desk} could not be read, so it was not rewritten`);
        const written = await patch(`/api/cards/${desk}`, { description: body, ifVersion: current.version, by });
        return {
          rewritten: true, card: desk, bytes, version: written?.version ?? null,
          ...(bytes > DESK_SOFT_BYTES ? { warning: `your desk is ${fmtBytes(bytes)} bytes, past the ${fmtBytes(DESK_SOFT_BYTES)}-byte line; it is read on every wake, so trim it when you can` } : {}),
        };
      }
      case 'conversation_get': {
        const id = typeof args?.id === 'string' ? args.id.trim() : '';
        if (!id) throw new Error('conversation_get needs an id: the post id exactly as given to you');
        if (id === '.' || id === '..') throw new Error(`conversation_get: ${JSON.stringify(id)} is not a post id`);
        return get(`/api/conversations/${encodeURIComponent(id)}`);
      }
      case 'missed_list': {
        // #2676 — the window is the runner's to give (where this seat was last here); without it there is nothing to look in
        if (!missed || typeof missed.since !== 'string' || !missed.since) throw new Error('missed_list is not wired here: this executor was built without the window you missed');
        // an open blocker is an ask that is not a change: the change feed never shows one nobody has touched for days, so it
        // is read where it lives. Waiting on this seat, or naming it as the one to clear it; cards not done; no age cut.
        const readBlockers = () => readOpenBlockers({ post, by });
        const talkWith = async (talkId) => {
          const t = await get('/api/talks');
          const found = (Array.isArray(t) ? t : (t?.talks ?? [])).find((x) => x?.id === talkId);
          return found?.with ?? null;
        };
        if (args?.id !== undefined && args?.id !== null) {
          const id = typeof args.id === 'string' ? args.id.trim() : '';
          if (!id) throw new Error('missed_list needs an id that names a message, exactly as the list gave it');
          if (id === '.' || id === '..') throw new Error(`missed_list: ${JSON.stringify(id)} is not a message id`);
          let p;
          try { p = await get(`/api/conversations/${encodeURIComponent(id)}`); }
          catch (e) {
            // only a 404 is "not found": an unreadable board is an error, never an absence
            if (e?.status === 404 || /→ 404$/.test(String(e?.message))) return { id, found: false };
            throw e;
          }
          // a talk is readable by the room (decision c86896b0), but the lookup opens what was sent to THIS seat: a talk with it
          // opens; a talk between other seats is refused and NOTHING of it comes back (not its text, author or talk), and so is
          // one whose seat could not be read: never a guess
          if (p && typeof p.conversation === 'string' && p.conversation) {
            let withSeat;
            try { withSeat = await talkWith(p.conversation); } catch { return { id, found: true, refused: 'this message is in a talk, and whose talk it is could not be read just now; try again later' }; }
            if (withSeat !== by) return { id, found: true, refused: 'this message is in a talk between other seats; the lookup opens what was sent to you' };
            return p;
          }
          // what was missed: a post inside the window, or one the board holds a record of SENDING to this seat, however old (a
          // delivery does not age out as the window moves with every read, so what the page listed yesterday still opens today)
          if (p && typeof p.createdAt === 'string' && p.createdAt < missed.since) {
            const d = await get(`/api/deliveries?to=${encodeURIComponent(by)}&conversation=${encodeURIComponent(id)}`);
            const sent = Array.isArray(d?.deliveries) && d.deliveries.some((x) => x?.to === by && x?.conversation === id);
            if (!sent) return { id, found: true, refused: `this message is from before you were away (before ${missed.since}) and was never sent to you; the lookup opens what you missed` };
          }
          return p;
        }
        const kind = args?.kind ?? 'all';
        if (!MISSED_KINDS.includes(kind)) throw new Error(`missed_list: kind must be one of ${MISSED_KINDS.map((k) => `"${k}"`).join(', ')}, not ${JSON.stringify(String(kind).slice(0, 40))}`);
        const author = kind === 'board' ? 'board' : (typeof args?.author === 'string' && args.author.trim() ? args.author.trim() : null);
        const before = typeof args?.before === 'string' && args.before.trim() ? args.before.trim() : (typeof missed.before === 'string' ? missed.before : null);
        const PAGE = 20;
        if (kind === 'asks') return readMissedAsks({ get, post, by, missed, callsPage }, { after: args?.after ?? null, before: args?.before ?? null });
        if (kind === 'blockers') return { items: await readBlockers(), more: false, next: null };
        if (kind === 'decisions' || kind === 'cards') {
          // decisions and card changes are on the card side of the board's change feed, paged by the feed's own cursor. The
          // feed also carries posts (read above, where a talk can be left out), memories and refusals: none of those is listed.
          const fq = new URLSearchParams({ since: missed.since, order: 'desc', limitCards: String(PAGE), limitPosts: '1' });
          if (args?.before) fq.set('before', before);
          const f = await get(`/api/changes?${fq}`);
          const want = kind === 'decisions' ? 'decision' : 'card';
          const rows = (Array.isArray(f?.changes) ? f.changes : [])
            .filter((c) => c?.kind === want && c?.op !== 'refused' && (!author || c?.by === author))
            .sort((x, y) => String(y.at ?? '').localeCompare(String(x.at ?? '')));
          const more = f?.truncated?.cards === true && typeof f?.nextBefore === 'string';
          return {
            window: { since: missed.since },
            items: rows.map((c) => ({
              id: want === 'card' && c.shortId != null ? `#${c.shortId}` : c.id,
              at: c.at ?? null, author: c.by ?? null, onCard: want === 'card',
              about: want === 'card' ? `${c.op ?? 'changed'}: ${String(c.title ?? '').slice(0, 120)}${c.column ? ` (now in ${c.column})` : ''}` : String(c.title ?? '').slice(0, 160),
            })),
            more,
            next: more ? { before: f.nextBefore } : null,
          };
        }
        const q = new URLSearchParams({ since: missed.since, limit: String(PAGE + 1) });
        if (before) q.set('before', before);
        if (author) q.set('author', author);
        const got = await get(`/api/conversations?${q}`);
        // the board answers the NEWEST matches, oldest first within them (measured live, 12-26): sort before cutting the page,
        // or the page would drop the newest row and the next page would start at the wrong end
        const rows = (Array.isArray(got) ? got : []).slice().sort((x, y) => String(y?.createdAt ?? '').localeCompare(String(x?.createdAt ?? '')));
        const page = rows.slice(0, PAGE);
        // a post in a talk is listed only when the talk is WITH this seat; if the talks cannot be read, no talk post is listed
        let talkOf = () => null;
        if (page.some((r) => typeof r?.conversation === 'string' && r.conversation)) {
          try { const t = await get('/api/talks'); const m = new Map((Array.isArray(t) ? t : (t?.talks ?? [])).map((x) => [x?.id, x?.with])); talkOf = (c) => m.get(c) ?? null; } catch { /* none listed */ }
        }
        const kept = page.filter((r) => (!(typeof r?.conversation === 'string' && r.conversation) || talkOf(r.conversation) === by) && r?.author !== by && !(kind === 'posts' && r?.author === 'board'));
        const about = (r) => {
          if (r?.redacted === true) return '(taken out)';
          const t = String(r?.body ?? '').replace(/\s+/g, ' ').trim();
          return t.length > 160 ? `${t.slice(0, 159)}…` : t;
        };
        const more = rows.length > PAGE;
        return {
          window: { since: missed.since, ...(before ? { before } : {}) },
          items: kept.map((r) => ({ id: r.id, at: r.createdAt ?? null, author: r.author ?? null, onCard: r.attachedTo != null, about: about(r) })),
          more,
          // the next page starts below the oldest row READ, kept or not, so a row left out can never repeat or skip a page
          next: more ? { before: page.at(-1)?.createdAt ?? null } : null,
        };
      }
      case 'card_get': {
        const id = args?.shortId;
        if (id === undefined || id === null || id === '') {
          throw new Error('card_get needs a shortId — the card number, e.g. {"shortId": 1196}');
        }
        return get(`/api/cards/${encodeURIComponent(id)}`);
      }
      case 'board_search': {
        const q = String(args?.q ?? '').trim();
        if (!q) throw new Error('board_search needs a q — what you are looking for, in words');
        const k = Number.isFinite(Number(args?.k)) ? Number(args.k) : 8;
        // ⚠️ POST, not GET, and `by` is not optional decoration: without it the
        // search log records actor null forever, and "who asked this" is the
        // question the log exists to answer.
        const out = await post('/api/search', { q, k, by });
        const results = Array.isArray(out?.results) ? out.results : [];
        if (out?.available === false) {
          const reason = out?.reason === undefined || out?.reason === null || !String(out.reason).trim() ? 'no reason given' : String(out.reason);
          return {
            covered: 'Not searched: the cards, the saved documents, and what people said in the room (posts).',
            ...out,
            results: [],
            note: `The search could not run: ${reason}. This says nothing about what the board holds. Try again later.`,
          };
        }
        const cov = out?.coverage;
        const indexedStill = typeof cov?.indexed === 'number' && typeof cov?.total === 'number' && cov.indexed < cov.total
          ? ` ${cov.total - cov.indexed} new or edited ones are still being indexed, so their latest words may be missed.`
          : '';
        const covered = (out?.sources?.unsearched === true
          ? 'Searched: the cards. Not searched: the saved documents (they could not be read this time), and what people said in the room (posts).'
          : 'Searched: the cards and the saved documents. Not searched: what people said in the room (posts).') + indexedStill;
        if (results.length) return { covered, ...out };
        const note = out?.sources?.unsearched === true
          ? `No card matched ${JSON.stringify(q)}. The saved documents could not be read this time, and people may still have talked about it in the room, which this tool does not search.`
          : `No card or saved document matched ${JSON.stringify(q)}. People may still have talked about it in the room, which this tool does not search.`;
        return { covered, ...out, results, note };
      }
      case 'room_search': {
        // #2752 part 2 — READ-ONLY word search over commons posts only, or open ONE commons post by id. With q, the
        // route enforces commons-only BEFORE its count and limit (`commonsOnly=1`), so talk posts can never crowd out a
        // commons match, and `includeTotal=1` asks for the matching total in the same answer (X-Total-Count stays on
        // the route for every other caller). With id, `commonsOnly=1` makes the single-post route refuse a talk post
        // and an unknown id alike, before giving any of it.
        const q = String(args?.q ?? '').trim();
        const id = typeof args?.id === 'string' ? args.id.trim() : (args?.id === undefined || args?.id === null ? '' : String(args.id).trim());
        if (q && id) throw new Error('room_search takes words (q) or a post id (id), not both');
        if (!q && !id) throw new Error('room_search needs words (q) or a post id (id)');
        // #2752 part 3 — search order and time window are validated HERE, before any request: the route turns some
        // malformed values into an unfiltered search instead of refusing them, and a bad filter must never do that.
        const rawOrder = args?.order;
        const order = rawOrder === undefined || rawOrder === null ? 'newest' : (typeof rawOrder === 'string' ? rawOrder.trim() : rawOrder);
        if (order !== 'newest' && order !== 'oldest') throw new Error('order must be newest or oldest');
        const roomDate = (name) => {
          const raw = args?.[name];
          if (raw === undefined || raw === null) return null;
          if (typeof raw !== 'string') throw new Error(`${name} must be ${ROOM_DATE_EXAMPLE}`);
          const value = raw.trim();
          const ms = roomDateMs(value);
          if (ms === null) throw new Error(`${name} must be ${ROOM_DATE_EXAMPLE}`);
          // #2752 part 3 follow-up — the board compares since/before as text, so send one UTC ISO form (with milliseconds);
          // keep `value` for the coverage line, which echoes what the caller sent.
          return { value, ms, utc: new Date(ms).toISOString() };
        };
        const since = roomDate('since');
        const before = roomDate('before');
        if (since !== null && before !== null && since.ms >= before.ms) {
          throw new Error('since must be earlier than before');
        }
        const attachedOf = (p) => (typeof p?.attachedTo === 'string' && p.attachedTo && p.attachedTo !== 'null' ? p.attachedTo : null);
        if (id) {
          // #2752 part 2 review — only an HTTP 404 (or an older server handing back a talk-tagged or taken-out post) means
          // the id is not a commons post we can open; trying again won't help, so that answer carries no retry hint. A
          // missing, failed or malformed reply is a failed READ, like the word search's failed() answer, and says to try again later.
          const notCommons = () => ({
            covered: ROOM_NOT_COMMONS_COVERED,
            failed: true,
            error: ROOM_NOT_COMMONS,
            total: null,
            results: [],
            note: ROOM_NOT_COMMONS,
          });
          const failedRead = (reason) => ({
            covered: ROOM_FAILED_COVERED,
            failed: true,
            error: reason,
            total: null,
            results: [],
            note: `The room search failed: ${reason}. This says nothing about what is in the commons. Try again later.`,
          });
          if (id === '.' || id === '..') return notCommons();
          let post;
          try {
            post = await get(`/api/conversations/${encodeURIComponent(id)}?commonsOnly=1`);
          } catch (e) {
            const reason = String(e?.message ?? e);
            if (e?.status === 404 || /→ 404\b/.test(reason)) return notCommons();
            return failedRead(reason);
          }
          if (!post || typeof post !== 'object' || Array.isArray(post)) return failedRead('the board answered without a post');
          if (typeof post.error === 'string' && post.error.trim()) return failedRead(post.error.trim());
          // fail closed on an older server that ignored commonsOnly and handed back a talk-tagged or taken-out post
          if (typeof post.conversation === 'string' && post.conversation) return notCommons();
          if (post.redacted === true) return notCommons();
          const attachedTo = attachedOf(post);
          let card;
          if (attachedTo) {
            try {
              const found = await get(`/api/cards/${encodeURIComponent(attachedTo)}`);
              if (found && found.shortId !== undefined && found.shortId !== null) card = found.shortId;
            } catch { /* leave card off this post */ }
          }
          const whole = post.redacted === true ? '(taken out)' : (typeof post.body === 'string' ? post.body : post.body == null ? '' : String(post.body));
          const LIMIT = 8000;
          let text = whole;
          let cut = false;
          if (whole.length > LIMIT) {
            let end = LIMIT;
            const c = whole.charCodeAt(end - 1);
            const next = whole.charCodeAt(end);
            if (c >= 0xD800 && c <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) end -= 1;
            text = whole.slice(0, end);
            cut = true;
          }
          return {
            covered: ROOM_COVERED,
            id: post.id ?? id,
            author: post.author ?? null,
            at: post.createdAt ?? null,
            ...(card !== undefined ? { card } : {}),
            text,
            ...(cut ? {
              truncated: true,
              wholeLength: whole.length,
              note: `The post is longer than 8,000 characters; the text is cut at 8,000 of ${whole.length.toLocaleString('en-US')} characters (truncated: true).`,
            } : {}),
          };
        }
        const covered = roomCovered(since?.value ?? null, before?.value ?? null);
        const multiWord = q.split(/\s+/).length > 1;
        const hint = multiWord ? { hint: ROOM_MULTI_WORD_HINT } : {};
        const failed = (reason) => ({
          covered: ROOM_FAILED_COVERED,
          failed: true,
          error: reason,
          total: null,
          results: [],
          ...hint,
          note: `The room search failed: ${reason}. This says nothing about what is in the commons. Try again later.`,
        });
        let out;
        try {
          const params = new URLSearchParams({ q, limit: '10', commonsOnly: '1', includeTotal: '1', order });
          if (since !== null) params.set('since', since.utc);
          if (before !== null) params.set('before', before.utc);
          out = await get(`/api/conversations?${params}`);
        } catch (e) {
          return failed(String(e?.message ?? e));
        }
        // #2752 part 2 follow-up — FAIL CLOSED on every envelope this request did not ask for. It asked for
        // commonsOnly=1 and includeTotal=1, so only { conversations: [...<=10], total: non-negative integer } is an
        // answer; a bare array is an older server that may hand back a talk post, and a missing total must never be
        // inferred from a truncated list. Say the search failed, with no results and no total, and say what was missed.
        if (!out || typeof out !== 'object' || Array.isArray(out)) {
          const reason = Array.isArray(out)
            ? 'the board answered with a bare list instead of the requested { conversations, total } envelope'
            : out && typeof out === 'object' && typeof out.error === 'string' && out.error.trim()
              ? out.error.trim()
              : 'the board answered without the requested { conversations, total } envelope';
          return failed(reason);
        }
        if (typeof out.error === 'string' && out.error.trim()) return failed(out.error.trim());
        if (!Array.isArray(out.conversations)) return failed('the board answered without a list of posts');
        if (!Number.isSafeInteger(out.total) || out.total < 0) {
          return failed('the board answered without a non-negative integer total');
        }
        const total = out.total;
        const posts = out.conversations;
        if (posts.length > 10 || posts.length !== Math.min(total, 10)) {
          return failed(`the board answered with ${posts.length} posts for a total of ${total}, which cannot be a complete page of up to 10`);
        }
        // #2752 part 2 follow-up — an excerpt is at most 160 UTF-16 units, never splits a surrogate pair, and
        // centres on the first case-insensitive body hit; an author/display-name-only match opens the body.
        const EXCERPT_MAX = 160;
        const isHigh = (c) => c >= 0xD800 && c <= 0xDBFF;
        const isLow = (c) => c >= 0xDC00 && c <= 0xDFFF;
        const cutEnd = (s, end) => (end > 0 && end < s.length && isHigh(s.charCodeAt(end - 1)) && isLow(s.charCodeAt(end)) ? end - 1 : end);
        const cutStart = (s, start) => (start > 0 && start < s.length && isHigh(s.charCodeAt(start - 1)) && isLow(s.charCodeAt(start)) ? start + 1 : start);
        const excerpt = (body) => {
          const t = String(body ?? '').replace(/\s+/g, ' ').trim();
          if (t.length <= EXCERPT_MAX) return t;
          const needle = q.toLowerCase();
          const at = t.toLowerCase().indexOf(needle);
          if (at < 0) return `${t.slice(0, cutEnd(t, EXCERPT_MAX - 1))}…`;
          const budget = EXCERPT_MAX - 2;   // one ellipsis per cut edge
          const center = at + Math.floor(Math.min(needle.length, budget) / 2);
          let start = Math.max(0, Math.floor(center - budget / 2));
          let end = Math.min(t.length, start + budget);
          if (end - start < budget) start = Math.max(0, end - budget);
          const leftCut = start > 0;
          const rightCut = end < t.length;
          const spare = EXCERPT_MAX - (leftCut ? 1 : 0) - (rightCut ? 1 : 0) - (end - start);
          if (spare > 0) {
            if (leftCut && !rightCut) start = Math.max(0, start - spare);
            else end = Math.min(t.length, end + spare);
          }
          const from = cutStart(t, start);
          const to = cutEnd(t, end);
          return `${from > 0 ? '…' : ''}${t.slice(from, to)}${to < t.length ? '…' : ''}`;
        };
        // #2752 part 2 review — comments on a card carry its card number. Resolve each distinct attachedTo once; a
        // failed or shortId-less lookup just leaves that result without a card, never failing the whole search.
        const distinctAttached = [...new Set(posts.map(attachedOf).filter(Boolean))];
        const cardByAttached = new Map();
        await Promise.all(distinctAttached.map(async (attachedTo) => {
          try {
            const card = await get(`/api/cards/${encodeURIComponent(attachedTo)}`);
            if (card && card.shortId !== undefined && card.shortId !== null) cardByAttached.set(attachedTo, card.shortId);
          } catch { /* leave card off this result */ }
        }));
        const ordered = order === 'oldest' ? posts.slice() : posts.slice(-10).slice().reverse();
        const results = ordered.map((p) => {
          const attachedTo = attachedOf(p);
          return {
            id: p?.id ?? null,
            author: p?.author ?? null,
            at: p?.createdAt ?? null,
            excerpt: p?.redacted === true ? '(taken out)' : excerpt(p?.body),
            ...(attachedTo && cardByAttached.has(attachedTo) ? { card: cardByAttached.get(attachedTo) } : {}),
          };
        });
        let more;
        if (total > results.length) {
          const times = results.map((r) => r.at).filter((t) => typeof t === 'string' && t);
          const first = times.length ? times.reduce((a, b) => (b < a ? b : a)) : null;
          const last = times.length ? times.reduce((a, b) => (b > a ? b : a)) : null;
          const span = first !== null && last !== null ? `, from ${first} to ${last}` : '';
          const which = order === 'oldest' ? 'oldest' : 'newest';
          const other = order === 'oldest' ? 'newest' : 'oldest';
          const stretch = since !== null || before !== null ? ' in that stretch' : '';
          const otherEnd = order === 'oldest' ? 'latest' : 'first';
          more = `These are the ${which} 10 of ${total}${stretch}${span}. For the ${otherEnd} ones, search again with order: ${other}. For a stretch of time, add since and before.`;
        }
        return {
          covered,
          total,
          results,
          ...(results.length > 0 ? { readHint: ROOM_READ_HINT } : {}),
          ...hint,
          ...(more !== undefined ? { more } : {}),
          ...(total === 0 ? { note: `No commons post matched ${JSON.stringify(q)}${since !== null || before !== null ? ' in that stretch' : ''}.` } : {}),
        };
      }
      case 'graph_query': {
        const query = String(args?.query ?? '').trim();
        if (!query) throw new Error('graph_query needs a query — plain words, or a SPARQL SELECT');
        // #2586 — text that is not SPARQL is a question in plain words: the door answers it
        if (isPlainWords(query)) return post('/api/door', { query, by });
        const out = { read_first: ROWS_READ_FIRST, ...await post('/api/graph', { query, by }) };   // #2613
        // ⛔ THE ANSWER IS IN `rows`. This read `bindings` — a name the route has
        // never used — so the check found an empty array on EVERY call and
        // attached "matched nothing" to results that had matched plenty. The
        // model was handed rows and a note contradicting them. Same family as
        // the three defects of 2026-09-06: a field read by a name nothing
        // writes, accepted in silence. Read the name the route answers with.
        const rows = Array.isArray(out?.rows) ? out.rows : [];
        return rows.length ? out : { ...out, rows, note: 'the query ran and matched nothing. That is an answer, not a failure. If you are guessing at names, call kind_list to see what this board actually records.' };
      }
      case 'graph_authority': {
        const q = new URLSearchParams();
        for (const k of ['topic', 'predicate', 'scope']) {
          const v = String(args?.[k] ?? '').trim();
          if (!v) throw new Error(`graph_authority needs a ${k}`);
          q.set(k, v);
        }
        // ⛔ A failed read is UNAVAILABLE, never an exception the model narrates
        // over and never an empty answer: the route says 503 when no resolver
        // is installed, and a transport failure means the same thing.
        try {
          return await get(`/api/graph/authority?${q}`);
        } catch (e) {
          return { status: 'UNAVAILABLE', reason: String(e?.message || e), note: 'the authority could not be read. That is NOT "nothing governs it": you do not know what governs it.' };
        }
      }
      case 'predicate_list': {
        const wanted = String(args?.name ?? '').trim();
        const path = wanted
          ? `/api/predicates?shapes=true&name=${encodeURIComponent(wanted)}`
          : '/api/predicates?shapes=true';
        const all = await get(path);
        const list = Array.isArray(all) ? all : (Array.isArray(all?.predicates) ? all.predicates : []);
        if (wanted && !list.length) {
          return { name: wanted, found: false, note: `nothing in this graph uses ${JSON.stringify(wanted)} — it is neither registered nor emitted. A graph_query naming it will be refused rather than answered, so this is worth knowing before you write one.` };
        }
        return { predicates: list, note: 'objectShape is SAMPLED from the live graph, not declared. shape "iri" means filter against the prefixed form; "literal" means a quoted string; "none" means registered but never used, which is not the same as a literal.' };
      }
      case 'kind_list': {
        const all = await get('/api/kinds?declared=true');
        const kinds = Array.isArray(all) ? all : (Array.isArray(all?.kinds) ? all.kinds : []);
        const wanted = String(args?.name ?? '').trim();
        if (wanted) {
          const one = kinds.find((k) => k?.name === wanted);
          if (!one) {
            return { name: wanted, found: false, note: `no kind named ${JSON.stringify(wanted)} is registered. That is an answer: this board does not record such a thing. The registered names are: ${kinds.map((k) => k.name).join(', ')}` };
          }
          return one;
        }
        // ⚠️ SUMMARISED ON PURPOSE. The full register is ~18 KB of prose and a
        // small model spends its whole budget reading it. One sentence each
        // plus the creating verb is what orientation needs; `name` fetches the
        // rest for the one kind that turned out to matter.
        return {
          kinds: kinds.map((k) => ({ name: k?.name, createdBy: k?.createdBy ?? null, definition: firstSentence(k?.definition) })),
          note: 'One sentence each. Call kind_list again with a name for that kind\'s full definition.',
        };
      }
      default:
        throw new Error(`no such tool ${JSON.stringify(name)} — this seat can reach: ${[...BY_NAME.keys()].join(', ')}`);
    }
  };
}
