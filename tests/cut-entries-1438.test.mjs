/**
 * #1438 — ONE ENTRY PER CUT, WRITTEN ONCE (core/cut-entries.mjs). Pure: no model call, no board.
 *
 *   C1  THE PAGE NUMBERS ITS TURNS from the current cut: turn 1 is the first shown. The same turns number the same way
 *       on every wake until the next cut (the page only grows at the end).
 *   C2  AN ENTRY IS CHECKED BEFORE IT IS KEPT. Each line cites turns by number; every number must be a turn of THIS cut.
 *       A line citing a turn outside the cut, or citing nothing, refuses the whole entry (the plain marker stays).
 *   C3  A CLOSED REQUEST names an open request and a turn of this cut. A wrong request number or a turn outside the cut
 *       is refused for that closure only: the request stays open, the entry is kept.
 *   C4  THE ENTRY KEEPS IDS, NOT NUMBERS: each cited turn is stored as its call id and time, so the entry still reads
 *       after its numbers are gone.
 *   C5  THE PAGE SHOWS THE NEWEST ENTRIES that fit their share (the newest always, however small the share), oldest of them first, and says how many older ones are
 *       left on the board and from when. A cut whose entry is not written yet shows the plain marker, naming its turns.
 *   C6  THE WRITER'S PAGE reads the newest few entries for context and the open requests by number, and asks only about
 *       this cut's turns.
 *   C6d THE WRITER IS ASKED FOR WHAT IS SETTLED FIRST, with why and its number, and for open requests last, each part with
 *       lines of its own. A request a later turn answered is not open.
 *   C14 PAST 10 OPEN LINES THE CODE COUNTS the rest, from the lines the writer wrote.
 *   C13 A TURN NAMED INSIDE A LINE prints as its call id and time too, like the ones at the line's end.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { numberTurns, checkEntry, entriesBlock, cutsBlock, writerMessages, ENTRY_MAX_SETTLED_LINES, ENTRY_MAX_SETTLED_WORDS, ENTRY_MAX_OPEN_LINES, OPEN_LINE_WORDS, renderEntry } from '../core/cut-entries.mjs';
import { estimateTokens as tokensOf } from '../core/guest-chat.mjs';

const T = (i) => ({ key: { id: `https://scrumboard.local/model-call/c${i}`, at: `2026-12-28T05:${String(i).padStart(2, '0')}:00.000Z` },
  messages: [{ role: 'user', content: `post ${i}` }, { role: 'assistant', content: `reply ${i}` }], tokens: 10, posted: true });

test('C1 THE PAGE NUMBERS ITS TURNS from the current cut, the same way on every wake', () => {
  const a = numberTurns([T(1), T(2), T(3)]);
  assert.match(a[0].messages[0].content, /^\[Turn 1 · 2026-12-28T05:01:00\.000Z\]\n/);
  assert.match(a[2].messages[0].content, /^\[Turn 3 · /);
  assert.equal(a[0].messages[1].content, 'reply 1', 'only the first message of a turn carries the number');
  // the next wake adds a turn at the end: nothing earlier changes
  const b = numberTurns([T(1), T(2), T(3), T(4)]);
  assert.deepEqual(b.slice(0, 3).map((u) => u.messages), a.map((u) => u.messages));
  assert.equal(a[1].number, 2);
});

const cutTurns = [T(4), T(5), T(6)];   // this cut, numbered 1..3 on the page it was cut from
const open = [{ n: 1, who: 'ada', at: '2026-12-27T20:00:00Z', words: 'please read #2721', post: 'p1' },
  { n: 2, who: 'kit', at: '2026-12-28T01:00:00Z', words: 'is the hold over?', post: 'p2' }];

test('C2 AN ENTRY IS CHECKED: every cited turn must be in this cut; one bad line refuses the whole entry', () => {
  const ok = checkEntry('- Kit asked about the hold; I said it ends at 04:15Z. (turns 1, 2)\n- I decided to wait for Pip. (turn 3)', { cutTurns, open: [] });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.lines.length, 2);
  const outside = checkEntry('- Something. (turn 4)', { cutTurns, open: [] });
  assert.equal(outside.ok, false);
  assert.match(outside.reason, /turn 4/);
  const none = checkEntry('- Something with no source.', { cutTurns, open: [] });
  assert.equal(none.ok, false);
  assert.match(none.reason, /cites no turn/);
  assert.equal(checkEntry('', { cutTurns, open: [] }).ok, false, 'an empty entry is refused');
});

test('C3 A CLOSED REQUEST is checked on its own: a wrong one keeps the request open, the entry stays', () => {
  const r = checkEntry('- Ada\'s ask was answered. (turn 2)\nANSWERED: 1 in turn 2\nANSWERED: 7 in turn 2\nANSWERED: 2 in turn 9', { cutTurns, open });
  assert.equal(r.ok, true);
  assert.deepEqual(r.closes.map((c) => [c.n, c.turn.id]), [[1, cutTurns[1].key.id]]);
  assert.equal(r.refusedCloses.length, 2);
  assert.match(r.refusedCloses.map((x) => x.reason).join(' | '), /request 7 is not open.*turn 9 is not in this cut/);
});

test('C4 THE ENTRY KEEPS IDS, NOT NUMBERS', () => {
  const r = checkEntry('- I decided to wait. (turn 3)', { cutTurns, open: [] });
  // the id and time are what it reads by; k is the turn's place in its OWN cut, fixed once the cut is made (a page's turn
  // numbers change at every cut, k never does). The page uses it only to print a run as its first and last.
  assert.deepEqual(r.lines[0].turns, [{ id: cutTurns[2].key.id, at: cutTurns[2].key.at, k: 3 }]);
  assert.equal(r.lines[0].text, 'I decided to wait.', 'the citation is taken off the text and kept as ids');
});

const entry = (i, at) => ({ id: `e${i}`, at, from: `2026-12-28T0${i}:00:00Z`, to: `2026-12-28T0${i}:30:00Z`,
  lines: [{ text: `what happened in cut ${i}`, turns: [{ id: `c${i}`, at: `2026-12-28T0${i}:10:00Z` }] }] });

test('C5 THE PAGE SHOWS THE NEWEST ENTRIES that fit, says what is left on the board, and marks a cut with no entry yet', () => {
  const entries = [entry(1, 'a'), entry(2, 'b'), entry(3, 'c'), entry(4, 'd')];
  const one = entriesBlock({ entries, pending: [], shareTokens: 1000 });
  assert.match(one.text, /cut 1[\s\S]*cut 2[\s\S]*cut 3[\s\S]*cut 4/, 'oldest of those shown first');
  assert.equal(one.shown, 4);
  const small = entriesBlock({ entries, pending: [], shareTokens: 70 });
  assert.ok(small.shown >= 1 && small.shown < 4, `shown ${small.shown}`);
  assert.match(small.text, /cut 4/, 'the newest is the one kept');
  assert.doesNotMatch(small.text, /cut 1\b/);
  assert.match(small.text, new RegExp(`${4 - small.shown} older entr(y|ies) .*on the board.*from 2026-12-28T01:00:00Z`));
  const tiny = entriesBlock({ entries, pending: [], shareTokens: 1 });
  assert.equal(tiny.shown, 1, 'a share smaller than one entry still shows the newest');
  assert.match(tiny.text, /cut 4/);
  const pend = entriesBlock({ entries: [entry(1, 'a')], pending: [{ from: '2026-12-28T06:00:00Z', to: '2026-12-28T06:30:00Z', count: 10 }], shareTokens: 1000 });
  assert.match(pend.text, /10 turns from 2026-12-28T06:00:00Z to 2026-12-28T06:30:00Z were left off; their entry is not written yet\. The board still keeps them\./);
  assert.match(pend.text, /\(c1 at 2026-12-28T01:10:00Z\)/, 'a line names its turns by id and time');
  assert.equal(entriesBlock({ entries: [], pending: [], shareTokens: 1000 }).text, '', 'nothing to say: nothing on the page');
});

test('C6 THE WRITER\'S PAGE: the newest entries for context, open requests by number, only this cut to write about', () => {
  const m = writerMessages({ cutTurns, recent: [entry(2, 'b'), entry(3, 'c')], open });
  const all = m.map((x) => x.content).join('\n');
  assert.match(all, /cut 3/, 'recent entries are given as context');
  assert.match(all, /1\. ada at 2026-12-27T20:00:00Z: "please read #2721"/);
  assert.match(all, /\[Turn 1 · 2026-12-28T05:04:00\.000Z\][\s\S]*\[Turn 3 · /, 'the cut turns are numbered 1..n');
  assert.match(all, /ANSWERED: <request> in turn <n>/);
  assert.match(all, /Write only about turns 1 to 3/);
});

test('C6b THE WRITER IS NEVER TOLD NOTHING IS OPEN when nobody looked, and is asked for what is', () => {
  // the first entry to pass its check left out what was still open: every call had said "There are no open requests."
  for (const o of [undefined, null]) {
    const all = writerMessages({ cutTurns, recent: [], open: o }).map((x) => x.content).join('\n');
    assert.doesNotMatch(all, /no open requests/i, 'nobody looked, so nothing is claimed');
    assert.doesNotMatch(all, /ANSWERED/, 'nor is it told to close a request from a list it was not given');
    assert.match(all, /everything that is still open when the last turn ends, one request or promise to a line of at most 25 words, yours included/, 'a promise nobody asked for is open too');
    assert.match(all, /If none is open, write no such line\./);
    assert.doesNotMatch(all, /null|undefined/);
  }
  const looked = writerMessages({ cutTurns, recent: [], open: [] }).map((x) => x.content).join('\n');
  assert.match(looked, /There are no open requests\./, 'CONTROL: somebody looked and found none: that is said');
  assert.doesNotMatch(looked, /ANSWERED/);
});

test('C6d WHAT IS SETTLED COMES FIRST and WHAT IS OPEN HAS ROOM OF ITS OWN: neither can take the other\'s lines', () => {
  // asked for first and without a limit, open requests took 8 of a scored entry's 12 lines. Held to 4, they could not hold a busy stretch: about 12 things were
  // open, and the entry named 3 and counted "3 more" (2026-12-29)
  const sys = writerMessages({ cutTurns })[0].content;
  const first = sys.indexOf('First, up to 11 lines of what is settled, at most 500 words in all'); const last = sys.indexOf('Last, everything that is still open when the last turn ends');
  assert.ok(first > 0 && last > first, 'the settled lines are asked for before the open ones');
  assert.equal(ENTRY_MAX_SETTLED_LINES, 11); assert.equal(ENTRY_MAX_SETTLED_WORDS, 500);
  assert.match(sys, /Say why in the same line, and copy the number it rests on/);
  assert.match(sys, /A plan that was dropped or changed is a decision too\./);
  assert.match(sys, /List every one, in this order: a person waiting for an answer, then anything with a date or a time on it, then the rest, oldest first\. Do not count or group them\./);
  assert.match(sys, /A request or promise is not open if any later turn below answers or keeps it, whoever did/);
  assert.doesNotMatch(sys, /Start with|If more than|how many more/, 'nothing else asks to come first, and the writer is not asked to count');
});

test('C14 PAST 10 OPEN LINES THE CODE COUNTS: how many more, who owes each and on which card, and their turns, taken from the lines themselves', () => {
  // a count the writer wrote said "3 more" when there were at least 7 (2026-12-29): one that code takes from the list cannot disagree with it
  assert.equal(ENTRY_MAX_OPEN_LINES, 10);
  const turns = [1, 2, 3, 4].map((i) => ({ ...P(i), key: { id: `https://scrumboard.local/model-call/0000000${i}`, at: `2026-12-28T05:0${i}:00.000Z` } }));
  const openLine = (i, turn = 1, card = `#${100 + i}`) => `- OPEN: bo owes part ${i}, asked by ada, ${card} (turn ${turn})`;
  const run = (lines) => { const r = checkEntry(['- bo chose the short list (turn 1)', ...lines].join('\n'), { cutTurns: turns }); assert.equal(r.ok, true, r.reason); return r.lines; };
  const ten = Array.from({ length: 10 }, (_, i) => openLine(i + 1));
  assert.equal(run(ten).length, 11, 'ten open lines are kept whole, beside the settled one');
  assert.ok(!run(ten).some((l) => /more/.test(l.text)), 'and nothing is counted');
  const past = run([...ten, openLine(11, 2, '#7'), openLine(12, 4, '#8 and #7'), '- **OPEN:** kit promised a note (turn 2)']);
  assert.equal(past.length, 12);
  assert.deepEqual(past.slice(1, 11).map((l) => l.text), ten.map((l) => l.replace('- ', '').replace(' (turn 1)', '')), 'the first ten, as written and in the writer\'s order');
  assert.equal(past.at(-1).text, 'OPEN: 3 more: bo on #7, #8 and #7; kit (no card)');
  assert.deepEqual(past.at(-1).turns.map((t) => t.k), [2, 4], 'each of their turns once, in order');
  assert.equal(renderEntry(past).split('\n').at(-1), '- OPEN: 3 more: bo on #7, #8 and #7; kit (no card) (00000002 at 2026-12-28T05:02:00.000Z; 00000004 at 2026-12-28T05:04:00.000Z)');
  assert.equal(run([...ten, openLine(11, 2, '#7')]).at(-1).text, 'OPEN: 1 more: bo on #7');
  assert.equal(run([...ten, '- OPEN: kit promised a note (turn 2)']).at(-1).text, 'OPEN: 1 more: kit (no card)');
  // a scored summary counted 5 more by card alone, so who owed them could not be seen (2026-12-29). The name is the line's own
  // first words, before "owes" or "promised". A line that begins any other way is shown by its own first words, never given a guess
  const who = (line) => run([...ten, `- OPEN: ${line} (turn 2)`]).at(-1).text.replace('OPEN: 1 more: ', '');
  assert.equal(who('Kit Marlow owes ada a date, #7'), 'Kit Marlow on #7');
  assert.equal(who('bo and kit owe ada a read, #7'), 'bo and kit on #7');
  assert.equal(who('kit promises a note once bo owes nothing, #7'), 'kit on #7');
  assert.equal(who('after the restart, kit owes a read, #7'), '"after the restart, kit owes a…" on #7');
  assert.equal(who('#7 still owes a date'), '"#7 still owes a date" on #7');
  assert.equal(who('the "big" one is unanswered'), '"the \'big\' one is unanswered" (no card)');
  assert.equal(who(`${'x'.repeat(300)} waits`), `"${'x'.repeat(40)}…" (no card)`, 'and its first words have a limit');
  assert.equal(who('kit holds the launch until bo answers, #7'), 'kit on #7');
  assert.equal(who('ada asked bo for a date'), '"ada asked bo for a date" (no card)');
  assert.equal(who('bo owes a read of #1, #2, #3, #4 and #1'), 'bo on #1 and #2 and #3 and 1 more');
  // everyone counted is named, grouped to stay short: a summary counted 11, named ten and said "1 not named here" (2026-12-29)
  const busy = [['Ada', '#2780'], ['Bo', '#2780'], ['Ada', '#2780'], ['Bo', '#2780 and #782'], ['ada', '#2780'], ['Ada', '#1438'], ['Ada', '#2634'], ['Bo', '#2780'], ['Bo', '#2783'], ['Bo', ''], ['Bo', '']]
    .map(([w, c]) => `- OPEN: ${w} owes a thing${c ? `, ${c}` : ''} (turn 2)`);
  assert.equal(run([...ten, ...busy]).at(-1).text, 'OPEN: 11 more: Ada on #2780 (3), #1438, #2634; Bo on #2780 (2), #2780 and #782, #2783, 2 with no card', 'a reader asked whose "no card (2)" was');
  assert.equal(run([...ten, ...busy.slice(-2)]).at(-1).text, 'OPEN: 2 more: Bo (2 with no card)');
  assert.equal(run([...ten, ...busy.slice(-3, -1)]).at(-1).text, 'OPEN: 2 more: Bo on #2783, 1 with no card');
  // settled lines are never folded, wherever they stand, and a line that only mentions the word is a settled one
  const settled = Array.from({ length: 12 }, (_, i) => `- the door was left OPEN: ${i} times (turn 3)`);
  assert.equal(run([...ten, openLine(11), ...settled]).length, 1 + 10 + 12 + 1);
  // a bad citation past the tenth still refuses: a line is checked before it is counted
  assert.equal(checkEntry([...ten, openLine(11, 9)].join('\n'), { cutTurns: turns }).fault.code, 'turn-outside');
});

test('C14b THE COUNT LINE HAS A LIMIT TOO: any number of open lines, each within what the writer was told, still passes', () => {
  // it takes the text away, but every card and turn it names is printed: with 16 open it fitted, and nothing held it at 60
  const uuid = (i) => `https://scrumboard.local/model-call/${String(i).padStart(8, '0')}-c788-5cda-bea5-0c013a9c184f`;
  const turns = Array.from({ length: 400 }, (_, i) => ({ ...P(i + 1), key: { id: uuid(i + 1), at: `2026-12-28T${String(5 + Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00.000Z` } }));
  const words = (k) => Array.from({ length: k }, () => 'written').join(' ');
  const settled = Array.from({ length: ENTRY_MAX_SETTLED_LINES }, (_, l) => `- ${words(45)} (turns ${l + 1}, ${l + 101}, ${l + 201})`);
  const openLines = Array.from({ length: 110 }, (_, l) => `- OPEN: Kit Marlow the Younger owes #${1000 + l} #${2000 + l} #${3000 + l} ${words(OPEN_LINE_WORDS - 9)} (turns ${2 * l + 1}, ${2 * l + 180})`);
  const r = checkEntry([...settled, ...openLines].join('\n'), { cutTurns: turns });
  assert.equal(r.ok, true, r.reason);
  const last = r.lines.at(-1);
  assert.equal(last.text, `OPEN: 100 more: Kit Marlow the Younger on ${Array.from({ length: 30 }, (_, i) => `#${1010 + i} and #${2010 + i} and #${3010 + i}`).join(', ')}; and 70 not named here; the first 10 of their 200 turns:`);
  assert.equal(last.turns.length, 10);
  // at the limit nothing is left out, and nothing says so
  const at = checkEntry([...openLines.slice(0, 15)].join('\n'), { cutTurns: turns }).lines.at(-1);
  assert.equal(at.text.match(/ and #3\d+/g).length, 5); assert.doesNotMatch(at.text, /not named/); assert.equal(at.turns.length, 10);
  const many = (k) => checkEntry([...openLines.slice(0, k)].join('\n'), { cutTurns: turns }).lines.at(-1).text;
  assert.doesNotMatch(many(40), /not named/); assert.match(many(41), /; and 1 not named here; the first 10 of their 62 turns:$/);
  // as many different owners as it names, each as long as a name can be, still fit
  const owners = Array.from({ length: 110 }, (_, l) => `- OPEN: ${String.fromCharCode(97 + l % 26, 97 + Math.floor(l / 26))}${'n'.repeat(38)} owes #${1000 + l} #${2000 + l} #${3000 + l} ${words(OPEN_LINE_WORDS - 5)} (turns ${2 * l + 1}, ${2 * l + 180})`);
  const wide = checkEntry([...settled, ...owners].join('\n'), { cutTurns: turns }); assert.equal(wide.ok, true, wide.reason);
  const unread = checkEntry([...settled, ...owners.map((l) => l.replace(' owes ', 'nn, '))].join('\n'), { cutTurns: turns }); assert.equal(unread.ok, true, unread.reason);
  assert.match(unread.lines.at(-1).text, /more: "[a-z]{40}…" on #1010 and /, 'CONTROL: these lines name nobody, and show their own first words');
});

test('C6f A HOLD IS OPEN: who holds what, and whose answer it waits for; what is held is not owed yet', () => {
  // a scored summary said that someone owed the launch, when they had said they were holding it until another answered: a reader would have said "go" (2026-12-29)
  const sys = writerMessages({ cutTurns })[0].content;
  assert.match(sys, /If someone says they are holding something until another person answers, write "- OPEN: <who> holds <what> until <whom> answers, #<card> \(turn N\)": what they hold is not owed yet\./);
  assert.ok(sys.indexOf('- OPEN: <who> holds') > sys.indexOf('Last, everything that is still open'), 'said with the open lines');
});

test('C6e WHO OWES IT, AND WHETHER IT WAS DONE: the writer is told how to read "you", and that a promise is not a deed', () => {
  // two written entries of two named the wrong seat, each from a message that said "you" or "please", and one told a promise as done
  const sys = writerMessages({ cutTurns })[0].content;
  assert.match(sys, /"You", "your" and "please" in a message mean the one it was written to, often named in its first words: check who wrote it and to whom before you name who owes what\./);
  // a step it can take, where "are not done" was only something to remember: a third entry still told a plan as done (2026-12-29)
  assert.match(sys, /For each of these lines, find the turn where it happened\. If that turn only asks for it or promises it \("I'll do it", "that's mine"\), it is not settled: it goes with the OPEN lines, unless a later turn shows it happened\./);
  // a third entry gave the seat its own request to another as its own debt, and joined a push to a yes nobody had asked for (2026-12-29)
  // told to put a card on every line, it put one release's card on three lines that were about the next (2026-12-29)
  assert.match(sys, /Give a card only when a turn names the card for that very thing; otherwise leave it out\./);
  assert.match(sys, /Begin each with who owes it: "- OPEN: <who> owes <what>, asked by <whom>, #<card> \(turn N\)", or "- OPEN: <who> promised <what>, #<card> \(turn N\)"\./);
  assert.match(sys, /When you asked someone for something, they owe it, not you\./);
  assert.match(sys, /Do not say that one thing caused, carried or allowed another unless a turn says so\./);
  // the first two entries on that wording kept 31 of 32 open things. One put a proposal nobody had agreed to under another's name, inside a line about
  // two things that were decided; the other left out a suggestion, and called someone "his" (2026-12-29)
  assert.match(sys, /Name who decided each part of a line: if two people did, write two lines\. A proposal nobody has agreed to yet is open\./);
  assert.match(sys, /A suggestion made to someone \("worth saying in the post", "one line on the card"\) is a request too, until a later turn shows it done, answered or overtaken\./);
  assert.match(sys, /Use people's names: never he, she, his or her\./);
  const at = (words) => { const i = sys.indexOf(words); assert.ok(i >= 0, words); return i; };
  // each stands with the lines it is about: done or not with the settled ones, who owes it with the open ones
  assert.ok(at('First, up to') < at('find the turn where it happened') && at('find the turn where it happened') < at('Last, everything'));
  assert.ok(at('Do not say that one thing') < at('Last, everything') && at('Last, everything') < at('Begin each with who owes it'));
  assert.ok(at('find the turn where it happened') < at('Name who decided each part') && at('Name who decided each part') < at('Last, everything') && at('Last, everything') < at('A suggestion made to someone'));
  assert.ok(at('Last, everything') < at('mean the one it was written to') && at('mean the one it was written to') < at('they owe it, not you'));
});

test('C6c AN OPEN LINE IS AN ORDINARY LINE; one that only says nothing is open is left out, and refuses nothing', () => {
  const kept = checkEntry('- OPEN: ada asked bo for the list, 05:01Z (turn 2)\n- **OPEN:** none of the four asks is answered (turn 3)\n- bo sent it (turn 3)', { cutTurns });
  assert.equal(kept.ok, true, kept.reason);
  assert.deepEqual(kept.lines.map((l) => l.text), ['OPEN: ada asked bo for the list, 05:01Z', '**OPEN:** none of the four asks is answered', 'bo sent it']);
  for (const none of ['- OPEN: none', '- OPEN: none.', '- **OPEN:** none', 'OPEN: nothing', '- OPEN:', '- OPEN: nothing is open (turn 3)', '- OPEN: none (turns 1, 9)']) {
    const r = checkEntry(`${none}\n- bo sent it (turn 3)`, { cutTurns });
    assert.equal(r.ok, true, `${none}: ${r.reason}`);
    assert.deepEqual(r.lines.map((l) => l.text), ['bo sent it'], none);
    assert.equal(r.skipped, 1, 'and it is counted as left out');
  }
  assert.equal(checkEntry('- OPEN: none', { cutTurns }).ok, false, 'an entry that says nothing else is still no entry');
  assert.equal(checkEntry('- OPEN: ada asked bo for the list\n- bo sent it (turn 3)', { cutTurns }).code, 'check-refused', 'CONTROL: a real one still needs its turn');
});

// ── review fixes (early review of 4383091c) ─────────────────────────────────────────────────────────────────────────────
// A turn that posted a reply, and one that posted nothing (a failed or silent wake)
const P = (i, posted = true) => ({ ...T(i), posted });

test('C7 A CLOSURE IS REFUSED for a turn older than the request, or a turn that posted nothing', () => {
  const turns = [P(1), P(2, false), P(3)];   // 05:01, 05:02 (silent), 05:03
  const asked = [{ n: 1, who: 'ada', at: '2026-12-28T05:01:30.000Z', words: 'please look', post: 'p1' }];   // after turn 1, before turn 2
  const r = checkEntry('- I looked. (turn 3)\nANSWERED: 1 in turn 1\nANSWERED: 1 in turn 2', { cutTurns: turns, open: asked });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.closes, [], 'neither closes it');
  assert.deepEqual(r.refusedCloses.map((x) => x.reason), ['turn 1 is from before request 1 was asked', 'turn 2 posted nothing']);
  const good = checkEntry('- I looked. (turn 3)\nANSWERED: 1 in turn 3', { cutTurns: turns, open: asked });
  assert.deepEqual(good.closes.map((c) => c.n), [1], 'CONTROL: a later turn that posted closes it');
});

test('C8 ORDINARY WORDING IS KEPT: a full stop, "turn 2, turn 3", a bulleted or bold ANSWERED, an opening line', () => {
  const turns = [P(1), P(2), P(3)];
  const asked = [{ n: 2, who: 'kit', at: '2026-12-28T05:00:00.000Z', words: 'is it over?', post: 'p2' }];
  const r = checkEntry([
    'Here is my entry:',
    '## Summary',
    '- I waited (turn 3).',
    '- Kit asked and I answered (turn 2, turn 3)',
    '- ANSWERED: 2 in turn 3',
  ].join('\n'), { cutTurns: turns, open: asked });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.lines.map((l) => [l.text, l.turns.length]), [['I waited', 1], ['Kit asked and I answered', 2]]);
  assert.deepEqual(r.closes.map((c) => c.n), [2]);
  assert.equal(r.skipped, 2, 'the opening line and the heading are left out, and counted');
  for (const a of ['ANSWERED: 2 in turn 3.', '**ANSWERED:** 2 in turn 3', '- **ANSWERED: 2 in turn 3**']) {
    assert.deepEqual(checkEntry(`- I answered. (turn 3)\n${a}`, { cutTurns: turns, open: asked }).closes.map((c) => c.n), [2], a);
  }
  assert.equal(checkEntry('- a bullet with no citation\n- I waited. (turn 3)', { cutTurns: turns }).ok, false, 'a bullet with no citation still refuses');
});

test('C9 A CITATION THAT CANNOT BE READ IN FULL refuses the line', () => {
  const turns = [P(1), P(2), P(3)];
  const r = checkEntry('- I waited. (turns 2, 3 1)', { cutTurns: turns });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.match(r.reason, /cannot be read/);
});

test('C10 AN ENTRY HAS A SIZE LIMIT, and the writer is told it', () => {
  const turns = [P(1)];
  const long = `- ${'word '.repeat(12_000)}(turn 1)`;
  const r = checkEntry(long, { cutTurns: turns });
  assert.equal(r.ok, false); assert.match(r.reason, /longer than 3,200 tokens/);
  assert.equal(checkEntry('- short. (turn 1)', { cutTurns: turns }).ok, true, 'CONTROL');
  // the writer is told a limit it can count while writing; the token check is code's own, and not told
  const sys = writerMessages({ cutTurns: turns })[0].content;
  assert.match(sys, /up to 11 lines of what is settled, at most 500 words in all, each one or two sentences/);
  assert.doesNotMatch(sys, /\d,\d{3}|token/);
  // and it is not told that runs are cheaper: a line must say which turns it came from (going back), not the cheapest range
  assert.doesNotMatch(sys, /turns 3-9|cheaper|prints once/);
  assert.match(sys, /name the turns each line comes from/i);
});

test('C10b THE LIMITS AGREE: an entry that uses everything the writer was told passes the size check', () => {
  // the first real entry was refused as too long though it may have followed every instruction (12-28): the writer was told
  // 12 lines, and the check measured tokens it was never told about
  const uuid = (i) => `https://scrumboard.local/model-call/${String(i).padStart(8, '0')}-c788-5cda-bea5-0c013a9c184f`;
  const count = ENTRY_MAX_SETTLED_LINES + ENTRY_MAX_OPEN_LINES + 6;   // six more open than are kept whole
  const turns = Array.from({ length: 3 * count }, (_, i) => ({ ...P(i + 1), key: { id: uuid(i + 1), at: `2026-12-28T${String(5 + Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00.000Z` } }));
  const wordsOf = (l) => (l >= ENTRY_MAX_SETTLED_LINES ? OPEN_LINE_WORDS : Math.floor(ENTRY_MAX_SETTLED_WORDS / ENTRY_MAX_SETTLED_LINES) + (l < ENTRY_MAX_SETTLED_WORDS % ENTRY_MAX_SETTLED_LINES ? 1 : 0));
  // seven letters a word, longer than plain English: card numbers, shas and paths are in these entries too
  const text = Array.from({ length: count }, (_, l) => { const w = Array.from({ length: wordsOf(l) }, () => 'written'); if (l >= ENTRY_MAX_SETTLED_LINES) { w[0] = 'OPEN:'; w[1] = `#${1000 + l}`; } return `- ${w.join(' ')} (turns ${l + 1}, ${l + 1 + count}, ${l + 1 + 2 * count})`; }).join('\n');
  const r = checkEntry(text, { cutTurns: turns });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.lines.length, ENTRY_MAX_SETTLED_LINES + ENTRY_MAX_OPEN_LINES + 1);
  assert.ok(r.lines.slice(0, -1).every((l) => l.turns.length === 3), 'CONTROL: three turns cited on every line, none in a row');
  assert.equal(r.lines.slice(0, ENTRY_MAX_SETTLED_LINES).reduce((k, l) => k + l.text.split(' ').length, 0), ENTRY_MAX_SETTLED_WORDS, 'CONTROL: every word it was allowed');
  // and with a turn named inside every line as well, which prints as an address and a time of its own
  const named = checkEntry(text.split('\n').map((l, i) => l.replace('written', `written in turn ${i + 1}`)).join('\n'), { cutTurns: turns });
  assert.equal(named.ok, true, named.reason);
});

test('C10c A TOO-LONG REFUSAL CARRIES ITS NUMBERS, and only numbers; no other refusal has any', () => {
  const turns = [P(1), P(2), P(3), P(4), P(5)];
  const text = Array.from({ length: 3 }, () => `- ${'written '.repeat(600)}(turns 1, 3, 5)`).join('\n');
  const r = checkEntry(text, { cutTurns: turns });
  assert.equal(r.code, 'too-long');
  assert.deepEqual({ ...r.size, tokens: null }, { tokens: null, words: 1800, lines: 3, cited: 9 });
  assert.ok(r.size.tokens > 3600 && r.size.tokens < 3900, `${r.size.tokens} tokens on the page`);
  // so long that it is never parsed: what can be counted without reading its citations
  const huge = checkEntry(`- ${'word '.repeat(12_000)}(turn 1)`, { cutTurns: turns });
  assert.equal(huge.code, 'too-long'); assert.equal(huge.size.lines, 1); assert.equal(huge.size.cited, null);
  assert.ok(huge.size.tokens > 12_800 && huge.size.words >= 12_000);
  assert.equal(checkEntry('- no citation', { cutTurns: turns }).size, undefined);
});

test('C11 A PAGE UNIT SAYS WHETHER ITS TURN POSTED, so a closure can be checked against the real turn', async () => {
  const { wakeUnit } = await import('../core/guest-chat.mjs');
  const row = (extra) => ({ id: 'call-1', at: '2026-12-28T05:01:00.000Z', wake: { kind: 'mention', messageId: 'q1' }, ...extra });
  const posts = { q1: { id: 'q1', author: 'ada', body: 'question', createdAt: '2026-12-28T05:00:00.000Z' } };
  assert.equal(wakeUnit(row({ ok: true, producedPost: 'r1', postedText: 'answer' }), posts).posted, true);
  assert.equal(wakeUnit(row({ ok: true, producedPost: null }), posts).posted, false, 'a silent turn');
  assert.equal(wakeUnit(row({ ok: false, producedPost: 'r1' }), posts).posted, false, 'a failed turn');
});

// ── review fix: the size the page pays (review of 485254b6) ─────────────────────────────────────────────────────────────
// real-length call addresses: the page shows each cited turn's id and time
const R = (i) => ({ key: { id: `https://scrumboard.local/model-call/${'0'.repeat(8)}-0000-5000-8000-${String(i).padStart(12, '0')}`, at: `2026-12-28T05:${String(i).padStart(2, '0')}:00.000Z` },
  messages: [], tokens: 10, posted: true });

test('C12 THREE OR MORE TURNS IN A ROW show on the page as the first and the last; the entry still keeps every one', () => {
  const turns = Array.from({ length: 11 }, (_, i) => R(i + 1));
  const r = checkEntry('- I worked through the list. (turns 1-11)\n- I answered twice. (turns 2, 3)', { cutTurns: turns });
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
  assert.equal(r.lines[0].turns.length, 11, 'every turn is kept');
  const { text } = entriesBlock({ entries: [{ id: 'e1', from: 'a', to: 'b', lines: r.lines }], shareTokens: 4000 });
  const line = text.split('\n').find((l) => l.includes('worked through'));
  assert.match(line, /000000000001 at 2026-12-28T05:01:00\.000Z to \S*000000000011 at 2026-12-28T05:11:00\.000Z/);
  assert.doesNotMatch(line, /000000000005/, 'the middle of the run is not printed');
  const two = text.split('\n').find((l) => l.includes('answered twice'));
  assert.match(two, /000000000002 at [^;]*; \S*000000000003 at /, 'two in a row are both shown');
});

test('C13 THE SIZE LIMIT MEASURES WHAT THE PAGE SHOWS, not only what the seat wrote', () => {
  const turns = Array.from({ length: 12 }, (_, i) => R(i + 1));
  // short lines, each citing turns that are NOT in a row, so the page prints every address
  const text = Array.from({ length: 12 }, (_, i) => `- note ${i}. (turns 1, 3, 5, 7, 9, 11)`).join('\n');
  const r = checkEntry(text, { cutTurns: turns, maxTokens: 1000 });
  assert.equal(r.ok, false, 'small as written, too big on the page');
  assert.match(r.reason, /on the page/);
  assert.match(r.reason, /12 lines cite 72 turns/, 'its size, for the cut\'s record');
  assert.doesNotMatch(r.reason, /Cite a run/, 'no advice to cite ranges');
  assert.equal(checkEntry('- note. (turns 1, 3, 5)', { cutTurns: turns, maxTokens: 1000 }).ok, true, 'CONTROL');
});

// ── the page step: the block is built from the board's cut records (readCuts), in time order ────────────────────────
const H = (h) => `2026-12-28T${String(h).padStart(2, '0')}:00:00.000Z`;
const cut = (h, state, extra = {}) => ({ iri: `c${h}`, from: H(h), to: H(h).replace(':00:00', ':30:00'), turns: 10, at: H(h).replace(':00:00', ':31:00'), state, text: null, skipped: null, removed: null, ...extra });
const ON = '2026-12-28T00:00:00.000Z';   // the writer was on before every cut here

test('C14 EVERY CUT THE BOARD RECORDED SAYS WHAT BECAME OF IT, in time order: written, waiting, never, or taken out', () => {
  const cuts = [cut(1, 'written', { text: '- what happened (turn 1)' }), cut(2, 'pending'), cut(3, 'skipped', { skipped: { because: 'too-long' } }),
    cut(4, 'taken-out'), cut(5, 'skipped', { skipped: { because: 'carried-gone' } }), cut(6, 'skipped', { skipped: { because: 'check-refused' } })];
  const { text } = cutsBlock({ cuts, shareTokens: 4000, entriesSince: ON });
  const at = (re) => { const m = text.match(re); assert.ok(m, `${re} in:\n${text}`); return m.index; };
  const i1 = at(/10 turns from 2026-12-28T01:00:00\.000Z to 2026-12-28T01:30:00\.000Z, left off and summarized:\n- what happened \(turn 1\)/);
  const i2 = at(/10 turns from 2026-12-28T02:00:00\.000Z to 2026-12-28T02:30:00\.000Z were left off; their entry is not written yet\. The board still keeps them\./);
  const i3 = at(/10 turns from 2026-12-28T03:00:00\.000Z to 2026-12-28T03:30:00\.000Z were left off, and no entry was kept for them \(the entry was too long\)\. The board still keeps them\./);
  const i4 = at(/The entry for 10 turns from 2026-12-28T04:00:00\.000Z to 2026-12-28T04:30:00\.000Z was taken out, because a post or message it drew on was removed\. The board still keeps the turns\./);
  const i5 = at(/no entry was kept for them \(something they carried was taken out\)/);
  const i6 = at(/no entry was kept for them \(the entry did not pass its check\)/);
  assert.deepEqual([i1, i2, i3, i4, i5, i6], [i1, i2, i3, i4, i5, i6].slice().sort((a, b) => a - b), 'oldest first');
  assert.equal(text.match(/not written yet/g).length, 1, 'only the pending one waits');
  assert.doesNotMatch(cutsBlock({ cuts: [cut(7, 'expired')], shareTokens: 4000, entriesSince: ON }).text, /2026-12-28T07/, 'an expired cut says nothing of its own');
});

test('C14b EVERY LINE ABOUT A CUT GIVES ITS TURN COUNT, a written entry too: having a summary does not hide how much was left off', () => {
  const states = [cut(1, 'written', { text: '- x (turn 1)', turns: 17 }), cut(2, 'pending', { turns: 15 }), cut(3, 'skipped', { skipped: { because: 'too-long' }, turns: 13 }), cut(4, 'taken-out', { turns: 11 })];
  for (const c of states) assert.match(cutsBlock({ cuts: [c], shareTokens: 4000, entriesSince: ON }).text, new RegExp(`\\b${c.turns} turns from ${c.from.replace(/\./g, '\\.')} to `), c.state);
  // two written entries side by side stay two, each with its own count
  const two = cutsBlock({ cuts: [cut(1, 'written', { text: '- x (turn 1)', turns: 17 }), cut(2, 'written', { text: '- y (turn 1)', turns: 9 })], shareTokens: 4000, entriesSince: ON }).text;
  assert.deepEqual([...two.matchAll(/(\d+) turns from \S+ to \S+, left off and summarized:/g)].map((m) => Number(m[1])), [17, 9]);
});

test('C15 THE STANDING SENTENCE (the new half only, no date) ends a writer seat\'s block once the page has been cut', () => {
  const sentence = 'If no line above covers a time, those turns were left off without an entry; the board still keeps them.';
  assert.ok(cutsBlock({ cuts: [], shareTokens: 4000, afterCut: true, entriesSince: ON }).text.endsWith(sentence));
  assert.ok(cutsBlock({ cuts: [cut(1, 'pending')], shareTokens: 4000, afterCut: true, entriesSince: ON }).text.endsWith(sentence));
  assert.doesNotMatch(cutsBlock({ cuts: [], shareTokens: 4000, afterCut: true, entriesSince: ON }).text, /\d{4}-\d\d-\d\dT/, 'no date of its own: #2675\'s line gives the one boundary');
  assert.equal(cutsBlock({ cuts: [], shareTokens: 4000, afterCut: false, entriesSince: ON }).text, '', 'the start of the conversation: nothing to say');
});

test('C16 CUTS THE BOARD NEVER RECORDED are counted (cutsLost), beside the standing sentence', () => {
  assert.match(cutsBlock({ cuts: [], shareTokens: 4000, lost: 2, afterCut: true, entriesSince: ON }).text, /2 earlier cuts have no entry: the board never recorded them\./);
  assert.match(cutsBlock({ cuts: [], shareTokens: 4000, lost: 1, afterCut: true, entriesSince: ON }).text, /1 earlier cut has no entry: the board never recorded it\./);
  assert.doesNotMatch(cutsBlock({ cuts: [], shareTokens: 4000, lost: 0, afterCut: true, entriesSince: ON }).text, /never recorded/);
});

test('C17 EVERYTHING COUNTS TOWARD THE SHARE, newest first; one line counts what older is left, of either kind', () => {
  const long = '- ' + 'word '.repeat(290) + '(turn 1)';   // one entry is about 389 tokens with its heading line
  const cuts = [cut(1, 'written', { text: long }), cut(2, 'pending'), cut(3, 'written', { text: long }), cut(4, 'written', { text: long })];
  const b = cutsBlock({ cuts, shareTokens: 800, entriesSince: ON });
  assert.equal(b.shown, 2); assert.equal(b.older, 2);
  assert.match(b.text, /1 older entry and 1 older note about cuts are not shown here; they stay on the board, from 2026-12-28T01:00:00\.000Z to 2026-12-28T02:30:00\.000Z\./);
  assert.doesNotMatch(b.text, /turns from 2026-12-28T01:00|2026-12-28T02:00:00\.000Z to/);
  assert.match(cutsBlock({ cuts: [cut(1, 'written', { text: long })], shareTokens: 1, entriesSince: ON }).text, /10 turns from 2026-12-28T01:00/, 'the newest is always shown');
});

test('C18 NEIGHBOURS IN THE SAME STATE ARE ONE LINE: 200 waiting cuts stay inside the share', () => {
  const cuts = Array.from({ length: 200 }, (_, i) => ({ ...cut(1, 'pending'), iri: `w${i}`, from: new Date(Date.parse(H(1)) + i * 60_000).toISOString(), to: new Date(Date.parse(H(1)) + i * 60_000 + 30_000).toISOString(), at: new Date(Date.parse(H(1)) + i * 60_000 + 40_000).toISOString(), turns: 11 }));
  const b = cutsBlock({ cuts, shareTokens: 1000, afterCut: true, entriesSince: ON });
  assert.ok(tokensOf(b.text) <= 1000, `${tokensOf(b.text)} tokens`);
  assert.match(b.text, new RegExp(`2200 turns in 200 cuts, from ${cuts[0].from.replace(/\./g, '\\.')} to ${cuts[199].to.replace(/\./g, '\\.')}, were left off; their entries are not written yet\\.`));
  assert.equal(b.text.match(/not written yet/g).length, 1);
});

test('C19 A MIXED LIST KEEPS ITS ORDER: only neighbours merge, and skipped ones only with the same reason', () => {
  const sk = (h, why) => cut(h, 'skipped', { skipped: { because: why } });
  const cuts = [cut(1, 'pending'), cut(2, 'pending'), cut(3, 'written', { text: '- x (turn 1)' }), cut(4, 'pending'), sk(5, 'too-long'), sk(6, 'too-long'), sk(7, 'check-refused')];
  const { text } = cutsBlock({ cuts, shareTokens: 4000, entriesSince: ON });
  const order = [/20 turns in 2 cuts, from 2026-12-28T01:00:00\.000Z to 2026-12-28T02:30:00\.000Z, were left off; their entries/, /10 turns from 2026-12-28T03:00:00\.000Z to 2026-12-28T03:30:00\.000Z, left off and summarized:/,
    /10 turns from 2026-12-28T04:00:00\.000Z to 2026-12-28T04:30:00\.000Z were left off; their entry is not/, /20 turns in 2 cuts, from 2026-12-28T05:00:00\.000Z to 2026-12-28T06:30:00\.000Z, were left off, and no entry was kept for them \(the entry was too long\)/,
    /10 turns from 2026-12-28T07:00:00\.000Z .* \(the entry did not pass its check\)/].map((re) => { const m = text.match(re); assert.ok(m, `${re}\n${text}`); return m.index; });
  assert.deepEqual(order, order.slice().sort((a, b) => a - b));
});

test('C20 A SEAT WITH NO WRITER gets an empty block: no marker promises an entry, and the page is today\'s', () => {
  const cuts = [cut(1, 'pending'), cut(2, 'skipped', { skipped: { because: 'too-long' } })];
  // NO WRITER AND NOTHING WRITTEN OR TAKEN OUT: the block is EMPTY, so the page is today's, cut or not (09:09Z)
  assert.equal(cutsBlock({ cuts, shareTokens: 4000, lost: 3, afterCut: true, entriesSince: null }).text, '');
  assert.equal(cutsBlock({ cuts, shareTokens: 4000, lost: 3, afterCut: true, entriesSince: null, unreadable: true }).text, '');
  // the standing sentence's exact words end a writer seat's block (C15 holds them too: a change turns two rows red)
  assert.equal(cutsBlock({ cuts, shareTokens: 4000, afterCut: true, entriesSince: ON }).text.split('\n\n').at(-1), 'If no line above covers a time, those turns were left off without an entry; the board still keeps them.');
  // what was written while a writer was on still shows, and so does a taken-out line
  assert.match(cutsBlock({ cuts: [cut(1, 'written', { text: '- kept (turn 1)' }), cut(2, 'taken-out')], shareTokens: 4000, entriesSince: null }).text, /10 turns from 2026-12-28T01:00[\s\S]*was taken out/);
});

test('C21 THE SWITCH TIME DECIDES: a cut one second before it has no line, one second after has its line', () => {
  const on = '2026-12-28T05:00:00.000Z';
  const early = { ...cut(4, 'pending'), at: '2026-12-28T04:59:59.000Z' };
  // made one second after the switch, though its turns began before it: what decides is when the cut was MADE
  const late = { ...cut(4, 'pending'), iri: 'late', from: '2026-12-28T04:40:00.000Z', to: '2026-12-28T04:59:00.000Z', at: '2026-12-28T05:00:01.000Z' };
  const { text } = cutsBlock({ cuts: [early, late], shareTokens: 4000, entriesSince: on });
  assert.doesNotMatch(text, /2026-12-28T04:00:00\.000Z to/);
  assert.match(text, /10 turns from 2026-12-28T04:40:00\.000Z to 2026-12-28T04:59:00\.000Z were left off; their entry is not written yet/);
});

test('C22 THE HEADING SAYS "SUMMARIES" ONLY ABOVE ONE, and an unreadable record never claims the turns have no entry', () => {
  const head = /These are summaries/;
  assert.doesNotMatch(cutsBlock({ cuts: [cut(1, 'pending')], shareTokens: 4000, afterCut: true, entriesSince: ON }).text, head, 'markers only: no heading');
  assert.match(cutsBlock({ cuts: [cut(1, 'written', { text: '- x (turn 1)' })], shareTokens: 4000, entriesSince: ON }).text, head);
  for (const entriesSince of [ON, null]) {
    const u = cutsBlock({ cuts: [], shareTokens: 4000, afterCut: true, entriesSince, unreadable: true }).text;
    if (entriesSince) assert.ok(u.endsWith("The board's record of earlier cuts could not be read this wake."), u); else assert.equal(u, '');
    assert.doesNotMatch(u, /without an entry/, `${entriesSince}: on that wake nobody knows`);
  }
});

test('C27 A REFUSAL SAYS WHY WITHOUT QUOTING: a fixed code and numbers, the first fault and how many lines had one', () => {
  const turn = (k) => ({ key: { id: `call-${k}`, at: `2026-12-28T10:0${k}:00.000Z` }, posted: true });
  const cutTurns = [turn(1), turn(2), turn(3)];
  const none = { turn: null, turns: null };
  for (const [text, want] of [
    ['- SECRET went out. (turn 1)\n\n- SECRET came back', { code: 'no-citation', line: 2, lines: 2, bad: 1, words: 3, ...none }],
    ['- SECRET went (turn 1), then came back.', { code: 'citation-not-last', line: 1, lines: 1, bad: 1, words: 7, ...none }],
    ['- SECRET went out. **(turn 1)**', { code: 'citation-not-last', line: 1, lines: 1, bad: 1, words: 5, ...none }],
    ['- SECRET went out. (turn 1, at SECRET)', { code: 'citation-unreadable', line: 1, lines: 1, bad: 1, words: 7, ...none }],
    ['- SECRET went out. (turns 1, 4)', { code: 'turn-outside', line: 1, lines: 1, bad: 1, words: 6, turn: 4, turns: 3 }],
    ['- (turn 2)', { code: 'citation-only', line: 1, lines: 1, bad: 1, words: 2, ...none }],
    ['SECRET heading\n- OPEN: none', { code: 'no-lines', line: null, lines: 2, bad: 0, words: null, ...none }],
    ['---\n- SECRET went out. (turn 1)', { code: 'no-citation', line: 1, lines: 2, bad: 1, words: 0, ...none }],
    // a habit and one bad line look different: every line is looked at, and the first fault is the one named
    ['- SECRET (turn 1)\n- SECRET one\n- SECRET two (turn 9)\n- SECRET three', { code: 'no-citation', line: 2, lines: 4, bad: 3, words: 2, ...none }],
  ]) {
    const r = checkEntry(text, { cutTurns });
    assert.equal(r.ok, false, text); assert.equal(r.code, 'check-refused', text);
    assert.deepEqual(r.fault, want, text);
    assert.doesNotMatch(JSON.stringify(r.fault), /SECRET/);
  }
  // the turn it named is said only when it could be a turn's number: digits the writer copied from a message are not
  assert.equal(checkEntry('- SECRET (turn 5550142)', { cutTurns }).fault.turn, null);
  assert.equal(checkEntry('- SECRET (turn 1)', { cutTurns }).fault, undefined, 'CONTROL: an entry that passes has none');
  assert.equal(checkEntry(`- ${'word '.repeat(12_000)}(turn 1)`, { cutTurns }).fault, undefined, 'a too-long one has its size instead');
});

// ── a turn named inside a line (2026-12-29): "(turn 12)" in the middle of a line meant nothing on the page, where turns have no such number ─────────────
test('C13 A TURN NAMED INSIDE A LINE prints as its call id and time, wherever it stands', () => {
  const said = (i) => `0000000${i} at 2026-12-28T05:0${i}:00.000Z`;
  const turns = [1, 2, 3, 4].map((i) => ({ ...P(i), key: { id: `https://scrumboard.local/model-call/0000000${i}`, at: `2026-12-28T05:0${i}:00.000Z` } }));
  const page = (line) => { const r = checkEntry(line, { cutTurns: turns }); assert.equal(r.ok, true, r.reason); return renderEntry(r.lines); };
  assert.equal(page('- OPEN: 3 more: a date (turn 2), a count (turn 3), and a read (turns 1, 4)'),
    `- OPEN: 3 more: a date (${said(2)}), a count (${said(3)}), and a read (${said(1)}; ${said(4)})`);
  assert.equal(page('- Turn 2 asked, and in turn 3 bo said yes (turn 3)'), `- ${said(2)} asked, and in ${said(3)} bo said yes (${said(3)})`);
  assert.equal(page('- bo asked twice (turns 1 and 2), ada once (turns 2-4), kit never (turn 4)'),
    `- bo asked twice (${said(1)}; ${said(2)}), ada once (${said(2)} to ${said(4)}), kit never (${said(4)})`);
  // one turn is one number: what follows it is the sentence's own
  assert.equal(page('- after turn 2, 18 of 18 breaks were caught (turn 3)'), `- after ${said(2)}, 18 of 18 breaks were caught (${said(3)})`);
  // a number that is no turn of this cut is not an address anyone has: it stays as written, and refuses nothing
  for (const l of ['the plan said turn 40', 'it takes turns 9 and 10 to settle', 'a return 2 of the 3', 'the turn at 4']) assert.equal(page(`- ${l} (turn 1)`), `- ${l} (${said(1)})`);
  // the end of the line still has to cite: a turn named only inside it does not count
  assert.equal(checkEntry('- in turn 2 bo said yes', { cutTurns: turns }).fault.code, 'citation-not-last');
});

test('C13b THE WORDS COUNTED ARE THE WRITER\'S, and the size is what the page prints', () => {
  const turns = [1, 2, 3, 4, 5].map(R);
  const plain = checkEntry(`- ${'written '.repeat(1800)}(turn 1)`, { cutTurns: turns }).size; const named = checkEntry(`- ${'turn 2 '.repeat(900)}(turn 1)`, { cutTurns: turns }).size;
  assert.equal(plain.words, 1800); assert.equal(named.words, 1800, 'the address and time are not words anyone wrote');
  assert.ok(named.tokens > 10_000, `each is printed, so each is measured: ${named.tokens}`);
});
