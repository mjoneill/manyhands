/**
 * #1438 — ONE ENTRY PER CUT, WRITTEN ONCE.
 *
 * When a guest's conversation outgrows its page, its oldest turns are cut (core/guest-chat.mjs, #2653). This module is
 * the part of the cut's entry that needs no model and no board: how turns are numbered, how an entry the seat wrote is
 * checked before it is kept, what the page shows of the entries, and what the writer is handed.
 *
 *   - Turns are numbered from the current cut: turn 1 is the first shown. The page only changes at a cut, so the numbers
 *     hold from wake to wake until then.
 *   - An entry is written ONCE from its own cut's turns and never rewritten (a summary of a summary fades). The writer
 *     reads the newest few entries for context, but every line it writes must cite turns of THIS cut, by number.
 *   - Code, not the model, keeps what matters: each cited number is turned into the turn's call id and time, so the entry
 *     still reads after its numbers are gone. A line citing a turn outside the cut, or citing nothing, refuses the entry.
 *   - A closed request ("ANSWERED: 2 in turn 7") is checked on its own. A wrong one is refused and the request stays open:
 *     the worst case is a request that stays too long, never one that quietly disappears.
 */
import { estimateTokens } from './guest-chat.mjs';

const head = (n, at) => `[Turn ${n} · ${at}]`;

/** The units of a page (wakeUnit output), each opened with its number and time. Pure: same units, same text. */
export function numberTurns(units = []) {
  return units.map((u, i) => {
    const messages = (u.messages ?? []).map((m) => ({ ...m }));
    if (messages.length) messages[0] = { ...messages[0], content: `${head(i + 1, u.key?.at ?? 'unknown time')}\n${messages[0].content ?? ''}` };
    return { ...u, number: i + 1, messages };
  });
}

// A line's citation: "(turn 2)", "(turns 2, 3)", "(turn 2, turn 3)", "(turns 1-3)", with an optional full stop after it
const CITE = /\((turns?\s+[^)]*)\)\s*[.;]?\s*$/i;
// "ANSWERED: 2 in turn 3", bulleted, in bold, or with a full stop: the marks are taken off before it is read
const ANSWERED = /^ANSWERED:\s*(\d+)\s+in\s+turn\s+(\d+)$/i;
// "OPEN: none", with or without a citation: the writer saying that nothing is open. There is nothing in it to keep or to check
const NOTHING_OPEN = /^OPEN:\s*(?:none|nothing|nothing (?:is )?open|n\/a|[-–—])?$/i;
// a bullet is "- ", "• " or a single "* "; "**" opens bold, not a bullet
const BULLET = /^(?:[-•]|\*(?!\*))\s*/;
const unmark = (s) => s.replace(BULLET, '').replace(/\*\*|__/g, '').trim().replace(/[.;]\s*$/, '').trim();
// What the writer is told: limits it can count while writing.
// What is settled and what is open have lines of their own, so neither takes the other's. Asked for first and without a limit,
// the open ones took 8 of 12 lines in the scored entry, and the decisions its readers looked for were not in it (2026-12-28).
// Held to 4 of 15, they could not hold a busy stretch: about 12 things were open, and the entry named 3 (2026-12-29).
export const ENTRY_MAX_SETTLED_LINES = 11;
export const ENTRY_MAX_SETTLED_WORDS = 500;
export const OPEN_LINE_WORDS = 25;
// How many open lines are kept whole. The writer lists every open thing and is not told this: code turns the rest into one
// line, so its count cannot disagree with the list. What the writer never listed, no code here can count.
export const ENTRY_MAX_OPEN_LINES = 10;
// What the check measures: the entry as the page prints it, every cited turn written out as its call id and time. It must
// leave room for all the writer was told (row C10b). At 1,000 it did not: 12 lines of 45 words citing two turns each are
// 1,106 tokens, and the first real entry was refused (2026-12-28).
export const ENTRY_MAX_TOKENS = 3200;

// A turn named inside a line: "turn 12", "turns 2, 3", "turns 2-4". "turn" takes one number (or a range) and "turns" a list, so
// what follows "turn 2, 18 of 18" is left to its sentence.
const NAMED_INSIDE = /\b(?:turn\s+(\d+(?:\s*[–-]\s*\d+)?)|turns\s+(\d+(?:\s*(?:[–-]|,\s*and\b|,|\band\b)\s*\d+)*))\b/gi;

const IS_OPEN = /^OPEN:/i;
const NAMED_MAX = 30;    // how many of the lines the count line names, and how many turns it gives: each is printed, so both have a
const TURNS_MAX = 10;    // limit. The first is far past what a cut holds (18 things were open in a busy one, 2026-12-29)
const CARDS_EACH = 3;    // and how many cards of one line
const FIRST_WORDS = 6;
// who owes an open line, as the writer is told to begin it: "<who> owes …", "<who> promised …", "<who> holds …". A name has no digit, comma or
// other mark in it; a line that begins any other way is shown by its own first words, never given a name that was only near
const OWER = /^([^\d#,;:()]{1,40}?)\s+(?:still\s+)?(?:owes?|owed|promise[sd]?|holds?)\b/i;
function owedBy(line) {
  const said = unmark(line.text).replace(IS_OPEN, '').trim();
  const name = said.match(OWER)?.[1];
  if (name) return name;
  const words = said.split(/\s+/); const first = words.slice(0, FIRST_WORDS).join(' ').slice(0, 40);
  return `"${first.replace(/"/g, "'")}${first.length < words.join(' ').length ? '…' : ''}"`;
}
function cardsOf(line) {
  const cards = [...new Set(line.text.match(/#\d+\b/g) ?? [])];
  return [...cards.slice(0, CARDS_EACH), ...(cards.length > CARDS_EACH ? [`${cards.length - CARDS_EACH} more`] : [])].join(' and ');
}
/** Every line by who owes it, in the order they first come: "kit on #7 (3), #8; bo (no card)". A number is how many lines say the same. */
function byOwer(lines) {
  const owers = new Map();
  for (const l of lines) {
    const who = owedBy(l); const key = who.toLowerCase();
    if (!owers.has(key)) owers.set(key, { who, cards: new Map() });
    const { cards } = owers.get(key); const c = cardsOf(l); cards.set(c, (cards.get(c) ?? 0) + 1);
  }
  return [...owers.values()].map(({ who, cards }) => {
    const none = cards.get('') ?? 0; cards.delete('');
    if (!cards.size) return `${who} (${none > 1 ? `${none} with ` : ''}no card)`;
    return `${who} on ${[...[...cards].map(([c, n]) => (n > 1 ? `${c} (${n})` : c)), ...(none ? [`${none} with no card`] : [])].join(', ')}`;
  }).join('; ');
}
/** The open lines past the first ENTRY_MAX_OPEN_LINES as one: how many, who owes each and on which card, and their turns. The rest as they are. */
function countOpenPast(lines) {
  const past = lines.filter((l) => IS_OPEN.test(unmark(l.text))).slice(ENTRY_MAX_OPEN_LINES);
  if (!past.length) return lines;
  const rest = Math.max(0, past.length - NAMED_MAX);
  const each = `${byOwer(past.slice(0, NAMED_MAX))}${rest ? `; and ${rest} not named here` : ''}`;
  const turns = [...new Map(past.flatMap((l) => l.turns).map((t) => [t.k, t])).values()].sort((a, b) => a.k - b.k);
  return [...lines.filter((l) => !past.includes(l)), { text: `OPEN: ${past.length} more: ${each}${turns.length > TURNS_MAX ? `; the first ${TURNS_MAX} of their ${turns.length} turns:` : ''}`, turns: turns.slice(0, TURNS_MAX) }];
}

/** The numbers a citation names, or null when any part of it can't be read (a part we can't read refuses the line). */
function citedNumbers(inner) {
  const out = [];
  for (const raw of inner.split(/\s*(?:,|\band\b)\s*/)) {
    const part = raw.replace(/^turns?\s+/i, '').trim();
    if (!part) continue;
    const r = part.match(/^(\d+)\s*[–-]\s*(\d+)$/);
    if (r) { for (let k = Number(r[1]); k <= Number(r[2]) && out.length < 200; k++) out.push(k); }
    else if (/^\d+$/.test(part)) out.push(Number(part));
    else return null;
  }
  return out.length ? [...new Set(out)].sort((a, b) => a - b) : null;
}

/** #1438 — the rules an entry can break ('check-refused'), as fixed codes: 'citation-not-last' names a turn, but not where one is read. */
export const ENTRY_FAULTS = Object.freeze(['no-citation', 'citation-not-last', 'citation-unreadable', 'turn-outside', 'citation-only', 'no-lines']);
const NAMES_A_TURN = /\bturns?\s+\d/i;
const TURN_SAID_MAX = 9999;   // past this the digits are not a turn's number but something copied, so they are not repeated

/**
 * Check an entry the seat wrote.
 * @param {string} text        the model's entry: lines starting "- ", each ending "(turn N)" / "(turns N, M)"; plus any
 *                             "ANSWERED: <request> in turn <n>" lines. A line that is neither a bullet nor cited (an
 *                             opening line, a heading) is left out and counted; a bullet with no citation refuses.
 * @param {object} o
 * @param {object[]} o.cutTurns  the cut's units, oldest first (their numbers are 1..n), each with `posted`: did it reply
 * @param {object[]} o.open      the open requests, each {n, who, at, words, post}
 * @returns {{ok:true, lines:{text, turns:{id,at}[]}[], closes:{n, turn:{id,at}}[], refusedCloses:{line, reason}[], skipped}
 *          | {ok:false, code, reason, size?:{tokens, words, lines, cited}, fault?:{code, line, lines, bad, words, turn, turns}}}
 *          size: a 'too-long' refusal's numbers. fault: a 'check-refused' one's: which rule (ENTRY_FAULTS) the first bad line
 *          broke, that line's place and how many words it has, how many lines there were and how many were bad, and for
 *          'turn-outside' the turn it named and how many the cut has. `reason` quotes the entry; neither of these does.
 */
export function checkEntry(text, { cutTurns = [], open = [], maxTokens = ENTRY_MAX_TOKENS } = {}) {
  // a loose guard on what was written, so a huge text is not parsed; the limit itself is on what the page shows (below)
  // #1438 — every refusal carries a fixed code beside its reason: 'too-long' or 'check-refused' (the cut's skip record)
  const no = (code, reason, size) => ({ ok: false, code, reason, ...(size ? { size } : {}) });
  const faults = []; let at = 0;   // `at`: the line being read, blank ones not counted
  const fault = (code, body, reason, { turn = null, turns = null } = {}) => faults.push({ reason, code, line: at, words: body.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length, turn, turns });
  const countWords = (s) => s.split(/\s+/).filter(Boolean).length;
  const written = estimateTokens(String(text ?? ''));
  if (written > maxTokens * 4) {
    // never parsed, so its citations are not counted
    return no('too-long', `the entry is longer than ${maxTokens.toLocaleString('en-US')} tokens`,
      { tokens: written, words: countWords(String(text)), lines: String(text).split('\n').filter((l) => l.trim()).length, cited: null });
  }
  const unitOf = (k) => (Number.isInteger(k) && k >= 1 && k <= cutTurns.length ? cutTurns[k - 1] : null);
  const turnOf = (k) => unitOf(k)?.key ?? null;
  const openBy = new Map(open.map((r) => [r.n, r]));
  // a turn named inside a line is printed as its call id and time too: turns have no numbers on the page, so "(turn 12)"
  // there pointed at nothing (2026-12-29). A number that is no turn of this cut stays as written: that is no address at all
  const citedTurns = (ks) => ks.map((k) => ({ id: turnOf(k).id, at: turnOf(k).at, k }));
  const withAddresses = (s) => s.replace(NAMED_INSIDE, (m, single, list) => {
    const ks = citedNumbers(single ?? list);
    return ks?.every(turnOf) ? turnsText(citedTurns(ks)) : m;
  });
  const read = []; const closes = []; const refusedCloses = []; let skipped = 0; let wordsWritten = 0;
  for (const raw of String(text ?? '').split('\n')) {
    const s = raw.trim();
    if (!s) continue;
    at += 1;
    const a = unmark(s).match(ANSWERED);
    if (a) {
      const n = Number(a[1]); const k = Number(a[2]); const u = unitOf(k); const req = openBy.get(n);
      if (!req) refusedCloses.push({ line: s, reason: `request ${n} is not open` });
      else if (!u) refusedCloses.push({ line: s, reason: `turn ${k} is not in this cut` });
      // a turn from before the request was asked can't have answered it, and neither can one that posted nothing
      else if (Date.parse(u.key?.at) < Date.parse(req.at)) refusedCloses.push({ line: s, reason: `turn ${k} is from before request ${n} was asked` });
      else if (u.posted !== true) refusedCloses.push({ line: s, reason: `turn ${k} posted nothing` });
      else if (!closes.some((c) => c.n === n)) closes.push({ n, turn: { id: u.key.id, at: u.key.at } });
      continue;
    }
    // left out, and it refuses nothing: the writer is told to write no such line, and one that does anyway has not made the
    // rest of its entry wrong (each entry is one paid try)
    if (NOTHING_OPEN.test(unmark(unmark(s).replace(CITE, '')))) { skipped += 1; continue; }
    const bullet = BULLET.test(s);
    const body = s.replace(BULLET, '');
    const c = body.match(CITE);
    if (!c) {
      if (!bullet) { skipped += 1; continue; }   // an opening line or a heading: left out, and counted
      fault(NAMES_A_TURN.test(body) ? 'citation-not-last' : 'no-citation', body, `a line cites no turn: "${body.slice(0, 80)}"`);
      continue;
    }
    const ks = citedNumbers(c[1]);
    if (!ks) { fault('citation-unreadable', body, `a line's citation cannot be read in full: "(${c[1].slice(0, 40)})"`); continue; }
    const bad = ks.find((k) => !turnOf(k));
    if (bad != null) {
      fault('turn-outside', body, `a line cites turn ${bad}, which is not in this cut (turns 1 to ${cutTurns.length})`, { turn: bad <= TURN_SAID_MAX ? bad : null, turns: cutTurns.length });
      continue;
    }
    const words = body.slice(0, c.index).trim();
    if (!words) { fault('citation-only', body, 'a line has a citation and no words'); continue; }
    // each turn keeps its place in the cut (k), so the page can print a run as its first and last
    read.push({ text: withAddresses(words), turns: citedTurns(ks) }); wordsWritten += countWords(words);
  }
  const lines = countOpenPast(read);
  if (faults.length || !lines.length) {
    const { reason, ...first } = faults[0] ?? { reason: 'the entry has no lines', code: 'no-lines', line: null, words: null, turn: null, turns: null };
    return { ...no('check-refused', reason), fault: { ...first, lines: at, bad: faults.length } };
  }
  // the limit is what the page pays: each cited turn's address and time is printed
  const onPage = estimateTokens(lines.map(lineText).join('\n'));
  if (onPage > maxTokens) {
    // its size, for the cut's record (the writer gets one try, so this reaches the record, not the writer)
    const cited = lines.reduce((k, l) => k + l.turns.length, 0);
    return no('too-long', `the entry is ${onPage.toLocaleString('en-US')} tokens on the page, more than ${maxTokens.toLocaleString('en-US')}: its ${lines.length} lines cite ${cited} turns, and each turn cited prints as its call id and time.`,
      { tokens: onPage, words: wordsWritten, lines: lines.length, cited });
  }
  return { ok: true, lines, closes, refusedCloses, skipped };
}

const shortId = (id) => String(id ?? '').split('/').pop() || 'unknown';
const one = (t) => `${shortId(t.id)} at ${t.at}`;
/** A line's turns as the page prints them: three or more in a row in the cut (by k) as the first and the last. */
function turnsText(turns) {
  const out = []; let i = 0;
  while (i < turns.length) {
    let j = i;
    while (j + 1 < turns.length && Number.isInteger(turns[j].k) && turns[j + 1].k === turns[j].k + 1) j++;
    if (j - i >= 2) { out.push(`${one(turns[i])} to ${one(turns[j])}`); i = j + 1; } else { out.push(one(turns[i])); i += 1; }
  }
  return out.join('; ');
}
const lineText = (l) => `- ${l.text} (${turnsText(l.turns)})`;
/** #1438 — what the board keeps of a checked entry: its lines, each with the call ids and times of its turns. */
export const renderEntry = (lines) => lines.map(lineText).join('\n');
// an entry as checked ({lines}) or as the board kept it ({text}, readCuts' written cuts), under its time range
const entryText = (e) => [`From ${e.from} to ${e.to}:`, ...(Array.isArray(e.lines) ? e.lines.map(lineText) : [String(e.text ?? '')])].join('\n');

/**
 * What the page shows of the entries: the newest that fit `shareTokens`, oldest of them first; how many older entries
 * stay on the board and from when; and a plain marker for each cut whose entry is not written yet.
 * @param {object} o
 * @param {object[]} o.entries  kept entries, oldest first: {id, from, to, lines:[{text, turns:[{id, at}]}]}
 * @param {object[]} o.pending  cuts with no entry yet, oldest first: {from, to, count}
 */
export function entriesBlock({ entries = [], pending = [], shareTokens = 0 } = {}) {
  const share = Math.max(0, Number(shareTokens) || 0);
  const shown = [];
  let used = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const t = entryText(entries[i]); const cost = estimateTokens(t);
    if (shown.length && used + cost > share) break;   // the newest is always shown
    shown.unshift(t); used += cost;
  }
  const older = entries.length - shown.length;
  const parts = [];
  if (older > 0) parts.push(`${older} older entr${older === 1 ? 'y is' : 'ies are'} not shown here; they stay on the board, from ${entries[0].from}.`);
  parts.push(...shown);
  for (const p of pending) parts.push(`${p.count} turns from ${p.from} to ${p.to} were left off; their entry is not written yet. The board still keeps them.`);
  if (!parts.length) return { text: '', shown: 0, older: 0 };
  return { text: `(What happened before the turns below, kept by the board as one entry per cut. These are summaries, not anyone's words.)\n\n${parts.join('\n\n')}`, shown: shown.length, older };
}

/**
 * The writer's page: recent entries for context, open requests by number, and this cut's turns numbered 1..n.
 * `open` is a list somebody read, or null when nobody looked. Then the page says nothing about open requests: it used to
 * say there were none, on every call, and the first entry to pass left out what was still open (2026-12-28).
 */
export function writerMessages({ cutTurns = [], recent = [], open = null } = {}) {
  const openRead = Array.isArray(open);
  const n = cutTurns.length;
  const sys = [
    'You are writing one short entry about your own earlier turns, which are about to leave your page. It is written once and never rewritten.',
    `Write only about turns 1 to ${n} below. Earlier entries are given for context only: do not repeat them.`,
    'Write lines starting "- ". End every line with the turns it comes from, like "(turn 2)" or "(turns 2, 3)". A line without one is refused, and so is a turn number outside 1 to ' + n + '.',
    `First, up to ${ENTRY_MAX_SETTLED_LINES} lines of what is settled, at most ${ENTRY_MAX_SETTLED_WORDS} words in all, each one or two sentences: what was decided, found or done, by whom, and on which card. Say why in the same line, and copy the number it rests on (a count, a measurement, a commit id). A plan that was dropped or changed is a decision too. Say "said" for what someone only said. Do not say that one thing caused, carried or allowed another unless a turn says so.`,
    `For each of these lines, find the turn where it happened. If that turn only asks for it or promises it ("I'll do it", "that's mine"), it is not settled: it goes with the OPEN lines, unless a later turn shows it happened. Name who decided each part of a line: if two people did, write two lines. A proposal nobody has agreed to yet is open.`,
    `Last, everything that is still open when the last turn ends, one request or promise to a line of at most ${OPEN_LINE_WORDS} words, yours included. Begin each with who owes it: "- OPEN: <who> owes <what>, asked by <whom>, #<card> (turn N)", or "- OPEN: <who> promised <what>, #<card> (turn N)". If someone says they are holding something until another person answers, write "- OPEN: <who> holds <what> until <whom> answers, #<card> (turn N)": what they hold is not owed yet. Give a card only when a turn names the card for that very thing; otherwise leave it out. List every one, in this order: a person waiting for an answer, then anything with a date or a time on it, then the rest, oldest first. Do not count or group them. If none is open, write no such line.`,
    'A request or promise is not open if any later turn below answers or keeps it, whoever did: look for that before you write the line. If only a part was done, name only the part that is left. A suggestion made to someone ("worth saying in the post", "one line on the card") is a request too, until a later turn shows it done, answered or overtaken.',
    '"You", "your" and "please" in a message mean the one it was written to, often named in its first words: check who wrote it and to whom before you name who owes what. When you asked someone for something, they owe it, not you. Use people\'s names: never he, she, his or her.',
    ...(openRead && open.length ? ['If a turn below answered one of the open requests, add a line: ANSWERED: <request> in turn <n>.'] : []),
    // a limit the writer can count while writing (it gets one try); the page-size check stays code's own (ENTRY_MAX_TOKENS).
    // Not told that a run of turns prints cheaper: a line must say which turns it came from, so it can be gone back to.
    'Write nothing else, and name the turns each line comes from.',
  ].join('\n');
  const ctx = recent.length ? `Earlier entries (context only):\n\n${recent.map(entryText).join('\n\n')}` : 'There are no earlier entries.';
  const req = !openRead ? null : open.length ? `Open requests:\n${open.map((r) => `${r.n}. ${r.who} at ${r.at}: "${r.words}" (post ${r.post})`).join('\n')}` : 'There are no open requests.';
  // a lookup the seat made is on the reply's tool calls, not in its words: said as one line, so the writer can name what
  // was done (its result follows as the board's line about it)
  const argsOf = (a) => (typeof a === 'string' ? a : a == null ? '' : JSON.stringify(a));
  const looked = (m) => (Array.isArray(m.tool_calls) ? m.tool_calls : [])
    .map((t) => `You looked up: ${t.name ?? t.function?.name ?? 'a tool'} ${argsOf(t.arguments ?? t.function?.arguments).slice(0, 200)}`.trim());
  const said = (m) => [...(m.role === 'assistant' && String(m.content ?? '').trim() ? [`You: ${m.content}`] : m.role === 'assistant' ? [] : [`To you: ${m.content}`]), ...looked(m)];
  const turns = numberTurns(cutTurns).flatMap((u) => u.messages).flatMap(said).join('\n\n');
  return [{ role: 'system', content: sys }, { role: 'user', content: [ctx, req, `The turns to write about:\n\n${turns}`].filter((x) => x !== null).join('\n\n') }];
}

// ── the page step: the block built from the board's own cut records (readCuts) ─────────────────────────────────────
const NEVER_WHY = Object.freeze({ 'carried-gone': 'something they carried was taken out', 'too-long': 'the entry was too long', 'check-refused': 'the entry did not pass its check',
  'turns-unmatched': 'their turns could not be found on the board as they were cut',
  'no-answer': 'the writer gave no usable answer' });

/**
 * #1438 — WHAT THE PAGE SAYS OF EVERY CUT THE BOARD RECORDED, oldest first, so each item says its from and to and a gap
 * can be seen (the page never has to detect one):
 *   written    its entry, under its turn count and time range (the count shows whether or not there is a summary)
 *   pending    the plain marker: left off, entry not written yet
 *   skipped    left off, and no entry was kept, with why (final: never said to be waiting)
 *   taken-out  the entry was taken out because a post or message it drew on was removed
 *   expired    nothing of its own (the standing sentence covers it)
 * Neighbours in the same state are ONE line (skipped ones only with the same reason too): until the writer is on, every
 * cut is a marker, and 200 of them one by one were 7,224 tokens (review of 725f81b6). Then EVERYTHING counts toward
 * `shareTokens`, newest first; the newest item is always shown, and one line counts what older is left on the board.
 * Then `lost` (cuts the board never recorded) and, where a writer is on and the page has been cut (`afterCut`), the
 * standing sentence, or on an unreadable record the line saying so. With no writer and nothing written or taken out to
 * show, the block is EMPTY: the page is byte for byte today's, cut or not (09:09Z).
 * ONLY CUTS THE WRITER WILL COVER GET A MARKER (decided 09:04Z, no backlog): `entriesSince` is when the seat's writer was
 * switched on (null: no writer). A pending or skipped cut gets a line only if it was made at or after it; an earlier one
 * gets none, and the standing sentence covers it truthfully. Written entries and taken-out lines always count. Switched
 * off and on again, the time is the new one, so what was left waiting from before goes quiet.
 * @param {object} o
 * @param {object[]} o.cuts  readCuts' cuts, oldest first
 */
export function cutsBlock({ cuts = [], shareTokens = 0, lost = 0, afterCut = false, entriesSince = null, unreadable = false, freshFrom = null, people = null } = {}) {
  // THE STANDING SENTENCE, the half that is new (09:09Z): #2675's line below already says the oldest turns were left off
  // and gives the one boundary, so this names no date of its own. Only where a writer is on and the page has been cut;
  // on an unreadable record it is replaced by saying so, since on that wake nobody knows whether those turns have an entry.
  const writerOn = typeof entriesSince === 'string' && Number.isFinite(Date.parse(entriesSince));
  const standing = writerOn && afterCut ? (unreadable ? "The board's record of earlier cuts could not be read this wake."
    : 'If no line above covers a time, those turns were left off without an entry; the board still keeps them.') : null;
  // the heading says the block holds summaries, so it is there only when one is shown: a guest with no writer read it
  // first, above a page with none (review of a0a4d952)
  const wrap = (parts, withEntry) => (parts.length ? `${withEntry ? "(What happened before the turns below, kept by the board as one entry per cut. These are summaries, not anyone's words.)\n\n" : ''}${parts.join('\n\n')}` : '');
  const since = typeof entriesSince === 'string' && Number.isFinite(Date.parse(entriesSince)) ? Date.parse(entriesSince) : null;
  const covered = (c) => since !== null && Date.parse(c.at) >= since;   // the writer was on when this cut was made
  // A FRESH START HOLDS FOR ENTRIES: a cut whose turns all end at or before it gives nothing (a guest who asked to start
  // over is not handed the old conversation in summary). The count of cuts never recorded cannot be dated, so it is not
  // said after a fresh start either (review of 7fb7212b).
  const fresh = typeof freshFrom === 'string' && Number.isFinite(Date.parse(freshFrom)) ? Date.parse(freshFrom) : null;
  const afterFresh = (c) => fresh === null || Date.parse(c.to) > fresh;
  const said = (c) => c && c.state !== 'expired' && afterFresh(c) && ((c.state === 'pending' || c.state === 'skipped') ? covered(c) : true);
  // group: written cuts stand alone; neighbours in the same marker state (and reason) are one item
  const groups = [];
  for (const c of cuts.filter(said)) {
    const key = c.state === 'written' ? null : `${c.state}|${c.state === 'skipped' ? (c.skipped?.because ?? '') : ''}`;
    const last = groups.at(-1);
    if (key && last?.key === key) { last.cuts.push(c); continue; }
    groups.push({ key, state: c.state, cuts: [c] });
  }
  const textOf = (g) => {
    const first = g.cuts[0]; const lastC = g.cuts.at(-1);
    const n = g.cuts.reduce((k, c) => k + (Number(c.turns) || 0), 0);
    const span = g.cuts.length === 1 ? `${n} turns from ${first.from} to ${lastC.to}` : `${n} turns in ${g.cuts.length} cuts, from ${first.from} to ${lastC.to},`;
    const many = g.cuts.length > 1;
    if (g.state === 'written') return `${span}, left off and summarized:\n${first.text ?? ''}`;   // written cuts are never merged: one cut's span
    if (g.state === 'pending') return `${span} were left off; ${many ? 'their entries are' : 'their entry is'} not written yet. The board still keeps them.`;
    if (g.state === 'skipped') return `${span} were left off, and no entry was kept for them (${NEVER_WHY[first.skipped?.because] ?? 'no reason was recorded'}). The board still keeps them.`;
    return `The ${many ? 'entries' : 'entry'} for ${span} ${many ? 'were' : 'was'} taken out, because a post or message ${many ? 'they' : 'it'} drew on was removed. The board still keeps the turns.`;
  };
  const share = Math.max(0, Number(shareTokens) || 0);
  // #2787 — what a person said comes ON TOP of the share, not out of it: on real pages it took the room of a whole older
  // summary (about 16 turns) for a few hundred tokens of quotes. Its limit follows the share, so a small page gives less.
  const words = (from) => (since === null ? '' : people?.unreadable ? 'What people said in turns that were left off could not be read this wake. The board still keeps it.' : personWords(people, { fresh, max: Math.min(WORDS_MAX, Math.floor(share * WORDS_PER_SHARE_TOKEN)), openIn: openTurns(from.filter((g) => g.state === 'written').map((g) => g.cuts[0].text)) }));
  const shown = new Set();
  let used = 0;
  for (let i = groups.length - 1; i >= 0; i--) {
    const cost = estimateTokens(textOf(groups[i]));
    if (shown.size && used + cost > share) break;   // the newest is always shown
    shown.add(groups[i]); used += cost;
  }
  const hidden = groups.filter((g) => !shown.has(g));
  const parts = [];
  if (hidden.length) {
    const e = hidden.filter((g) => g.state === 'written').length; const m = hidden.length - e;
    const what = [e ? `${e} older entr${e === 1 ? 'y' : 'ies'}` : null, m ? `${m} older note${m === 1 ? '' : 's'} about cuts` : null].filter(Boolean).join(' and ');
    const end = hidden.at(-1).cuts.at(-1).to;
    parts.push(`${what} ${hidden.length === 1 ? 'is' : 'are'} not shown here; ${hidden.length === 1 ? 'it stays' : 'they stay'} on the board, from ${hidden[0].cuts[0].from} to ${end}.`);
  }
  for (const g of groups) if (shown.has(g)) parts.push(textOf(g));
  // the count of cuts never recorded, and an unreadable record, are only said where the writer would have covered them
  const k = since !== null && fresh === null && Number.isInteger(lost) && lost > 0 ? lost : 0;
  if (k) parts.push(`${k} earlier cut${k === 1 ? ' has' : 's have'} no entry: the board never recorded ${k === 1 ? 'it' : 'them'}.`);
  if (standing) parts.push(standing);
  const shownEntries = [...shown].filter((g) => g.state === 'written').length;
  // #2787 — a summary from before the board kept which post woke a turn has no quotes: said, so that an open line with no
  // words under it does not look like a fault. It gives the time of the first TURN with quotes, as the summaries above give
  // theirs: the time a cut was recorded is on no page, and is later than its turns. The line goes with the last such summary.
  const bare = [...shown].some((g) => g.state === 'written' && g.cuts[0].keptWakes === false);
  const first = cuts.find((c) => c.keptWakes === true);
  const start = since !== null && people && !people.unreadable && bare
    ? `Quotes of what people said start with ${first ? `the turns from ${first.from}` : 'the next cut'}; a summary of earlier turns has none here. The board still keeps the posts.` : '';
  return { text: [wrap(parts, shownEntries > 0), words([...shown]), start].filter(Boolean).join('\n\n'), shown: shownEntries, older: hidden.length };
}

/** #2787 — the most the copy of people's posts takes on the page, in characters, and the most of one post. */
export const WORDS_MAX = 3000;
export const WORDS_POST_MAX = 800;
const WORDS_PER_SHARE_TOKEN = 0.4;   // 3,000 characters from a share of 7,500 tokens up, about a tenth of the share below it

const ADDRESSES = /([A-Za-z0-9._:-]+) at (\d{4}-\d\d-\d\dT[\d:.]+Z)(?: to [A-Za-z0-9._:-]+ at (\d{4}-\d\d-\d\dT[\d:.]+Z))?/g;
/** The turns that the open lines of these kept summaries name (as renderEntry writes them), as a test of one call. */
function openTurns(texts) {
  const ids = new Set(); const runs = [];
  for (const line of texts.flatMap((x) => String(x ?? '').split('\n'))) {
    if (!IS_OPEN.test(unmark(line.replace(BULLET, '')))) continue;
    // a run is printed as its first and last turn, so it covers every turn between them
    for (const [, id, from, to] of line.matchAll(ADDRESSES)) { if (to) runs.push([Date.parse(from), Date.parse(to)]); else ids.add(id); }
  }
  return (c) => ids.has(shortId(c.id)) || runs.some(([a, b]) => Date.parse(c.at) >= a && Date.parse(c.at) <= b);
}

/** One post as a quote: every line of it behind ">", and nothing else is. A long one is cut at a word, said outside it. */
function quoted(p) {
  const all = [...String(p.text ?? '')]; const n = Number.isInteger(p.chars) ? p.chars : all.length;
  let body = all.join(''); let cutLine = '';
  if (n > WORDS_POST_MAX) {
    const head = all.slice(0, WORDS_POST_MAX).join('');
    // back to the last whole word, unless the limit falls right after one
    body = /\s/.test(all[WORDS_POST_MAX] ?? '') ? head : (head.match(/^[\s\S]*\S(?=\s)/)?.[0] ?? head);
    cutLine = `\n[cut here: the first ${[...body].length.toLocaleString('en-US')} of ${n.toLocaleString('en-US')} characters; the rest is in the post]`;
  }
  return `${p.name} at ${p.at} (post ${p.post}):\n${body.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n')}${cutLine}`;
}

/**
 * #2787 — WHAT PEOPLE SAID IN TURNS THAT WERE CUT, WORD FOR WORD. Code copies; no model picks, shortens or rewords. The room
 * is spent on the posts from turns that a summary on the page lists as open (`openIn`), newest first, and what is left on
 * the newest others: a fresh thank-you never pushes off a request that is still open. A summary can miss a request and
 * nothing here can tell that one was answered, so an answered one may stay until it is pushed off.
 * @param {object} people  readPersonWords' {posts: [{post, name, at, text, chars, calls: [{id, at}]}], total}
 */
function personWords(people, { fresh = null, max = WORDS_MAX, openIn = () => false } = {}) {
  const said = (Array.isArray(people?.posts) ? people.posts : []).filter((p) => fresh === null || p.calls.some((c) => Date.parse(c.at) > fresh))
    .map((p) => ({ p, open: p.calls.some(openIn), text: quoted(p) })).sort((a, b) => Date.parse(b.p.at) - Date.parse(a.p.at));
  if (!said.length) return '';
  const kept = new Set(); let used = 0;
  for (const list of [said.filter((x) => x.open), said.filter((x) => !x.open)]) {
    for (const x of list) {
      if (used + x.text.length > max) break;   // the older ones of the list stay on the board
      kept.add(x); used += x.text.length;
    }
  }
  const older = (fresh === null && Number.isInteger(people.total) ? Math.max(people.total, said.length) : said.length) - kept.size;
  const openLeft = said.filter((x) => x.open && !kept.has(x)).length;
  // printed in the order the room was spent: what is open first, then the rest, each oldest first
  const part = (open) => said.filter((x) => kept.has(x) && x.open === open).reverse().map((x) => x.text);
  const [first, rest] = [part(true), part(false)];
  const shown = [...(first.length ? ['From turns a summary above lists as open:', ...first] : []), ...(first.length && rest.length ? ['The newest of the others:'] : []), ...rest];
  return ["(What people said in turns that were left off, word for word. These are quotes copied by the board, not summaries.)", ...shown,
    ...(older ? [`${older} older post${older === 1 ? '' : 's'} not shown${openLeft ? `, ${openLeft} of them from turns a summary lists as open` : ''}. The board still keeps ${older === 1 ? 'it' : 'them'}.`] : [])].join('\n\n');
}
