/**
 * #2589 slice 3 — the door uses everyday words. A reading suggests words people use for an idea ("demo" for the Sprint
 * Review) that the document itself may never use. Such a word is a claim `idea skos:altLabel "word"` with no passage, tied
 * to the document it was read from by `prov:wasDerivedFrom`.
 *
 *   W1  an everyday word reaches its idea's sentences in its own document
 *   W2  …and only there: the same idea in another document gets no help from it
 *   W3  it is shown apart, in also_called with the claim and status behind it, never as the document's words
 *   W4  a word from another document is not shown on this document's entry
 *   W5  a sentence's own word counts more than an everyday word (weight 0.6)
 *   W6  spell-out leaves a known everyday word alone ("demo" is not read as a longer word)
 *   W7  a withdrawn everyday word holds nothing
 *   W8  an answer shows up to 30 sentences
 *   W9  the graph read carries wasDerivedFrom for a claim with no passage
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDoor, askDoor, doorClaimsQuery, doorClaimsOfRows, EVERYDAY_WEIGHT } from '../core/graph-door.mjs';

const SK = 'http://www.w3.org/2004/02/skos/core#';
const PROV = 'http://www.w3.org/ns/prov#';
const C = (n) => `https://scrumboard.local/concept/${n}`;
const GUIDE = 'https://scrumboard.local/source/guide';
const PAPER = 'https://scrumboard.local/source/paper';
const titles = new Map([[GUIDE, 'The Scrum Guide'], [PAPER, 'A paper about planning']]);
let n = 0;
const said = (s, x, src, extra = {}) => ({ a: `https://scrumboard.local/assertion/${++n}`, s: C(s), p: `${SK}definition`, o: x, src, x, st: 'machine-consolidated', ...extra });
// an everyday word: no passage (no src, no anchor text); its document is `der`
const word = (s, w, der, extra = {}) => ({ a: `https://scrumboard.local/assertion/${++n}`, s: C(s), p: `${SK}altLabel`, o: w, src: null, x: null, der, st: 'machine-extracted', ...extra });

const REVIEW = 'The Sprint Review is the second to last event of the Sprint and is timeboxed to four hours.';
const PAPER_REVIEW = 'A sprint review in this planner checks each subgoal against its output.';
const base = [
  said('sprint-review', REVIEW, GUIDE),
  said('sprint-review', PAPER_REVIEW, PAPER),
  said('daily-scrum', 'The Daily Scrum is a 15-minute event for the Developers.', GUIDE),
];
const door = (extra = []) => buildDoor({ claims: [...base, ...extra], titles });
const entry = (r, idea, source) => r.ideas.find((i) => i.idea === idea && i.source === source);

test('W1 an everyday word reaches its idea\'s sentences in its own document', () => {
  const without = askDoor(door(), { q: 'when is the demo', qv: null });
  assert.equal(without.ideas.length, 0, 'control: no sentence holds "demo"');
  const r = askDoor(door([word('sprint-review', 'demo', GUIDE)]), { q: 'when is the demo', qv: null });
  assert.ok(entry(r, 'sprint review', 'The Scrum Guide'), JSON.stringify(r.ideas));
  assert.deepEqual(entry(r, 'sprint review', 'The Scrum Guide').from_the_source, [REVIEW]);
});

test('W2 the same idea in another document gets no help from it', () => {
  const r = askDoor(door([word('sprint-review', 'demo', GUIDE)]), { q: 'when is the demo', qv: null });
  assert.equal(entry(r, 'sprint review', 'A paper about planning'), undefined, JSON.stringify(r.ideas));
});

test('W3 it is shown apart, with the claim and status behind it, never as the document\'s words', () => {
  const w = word('sprint-review', 'demo', GUIDE);
  const r = askDoor(door([w]), { q: 'when is the demo', qv: null });
  const e = entry(r, 'sprint review', 'The Scrum Guide');
  assert.deepEqual(e.also_called, [{ word: 'demo', claim: w.a, status: 'machine-extracted' }]);
  assert.ok(!e.from_the_source.includes('demo') && !(e.what_it_is ?? []).includes('demo'));
  assert.ok(!e.claims.some((c) => c.claim === w.a), 'the word is not listed as a sentence\'s claim');
  assert.match(r.means, /also_called/);
});

test('W4 a word from another document is not shown on this document\'s entry', () => {
  const r = askDoor(door([word('sprint-review', 'checkpoint', PAPER)]), { q: 'sprint review event timeboxed', qv: null });
  const g = entry(r, 'sprint review', 'The Scrum Guide');
  assert.ok(g, JSON.stringify(r.ideas));
  assert.equal(g.also_called, undefined, JSON.stringify(g));
  const p = askDoor(door([word('sprint-review', 'checkpoint', PAPER)]), { q: 'checkpoint', qv: null });
  assert.equal(entry(p, 'sprint review', 'The Scrum Guide'), undefined);
  assert.ok(entry(p, 'sprint review', 'A paper about planning'), JSON.stringify(p.ideas));
});

test('W5 a sentence\'s own word counts more than an everyday word', () => {
  assert.equal(EVERYDAY_WEIGHT, 0.6);
  const OWN = 'Teams give a demo of the increment to stakeholders at the end of each cycle.';
  // not "demo" alone: a question that IS an everyday word puts that idea first by design (#2594), so the weight is
  // tested where it still decides, a question with one more word that neither sentence holds
  const r = askDoor(door([said('increment', OWN, GUIDE), word('sprint-review', 'demo', GUIDE)]), { q: 'demo day', qv: null });
  const order = r.ideas.flatMap((i) => i.from_the_source);
  assert.ok(order.indexOf(OWN) >= 0 && order.indexOf(REVIEW) >= 0, JSON.stringify(order));
  assert.ok(order.indexOf(OWN) < order.indexOf(REVIEW), JSON.stringify(order));
});

test('W6 spell-out leaves a known everyday word alone', () => {
  const longer = [said('increment', 'Each increment demonstrates progress.', GUIDE), said('increment', 'An increment demonstrates value.', GUIDE)];
  const control = askDoor(door(longer), { q: 'demo', qv: null });
  assert.equal(control.read_as?.demo, 'demonstrates', 'control: an unknown "demo" IS spelled out');
  const r = askDoor(door([...longer, word('sprint-review', 'demo', GUIDE)]), { q: 'demo', qv: null });
  assert.equal(r.read_as, undefined, JSON.stringify(r.read_as));
  assert.ok(entry(r, 'sprint review', 'The Scrum Guide'), JSON.stringify(r.ideas));
});

test('W7 a withdrawn everyday word holds nothing', () => {
  const r = askDoor(door([word('sprint-review', 'demo', GUIDE, { st: 'withdrawn' })]), { q: 'when is the demo', qv: null });
  assert.equal(r.ideas.length, 0, JSON.stringify(r.ideas));
});

test('W8 an answer shows up to 30 sentences', () => {
  // three sources: with one, the interleave plan itself stops at 22 + 5 = 27, whatever the cap
  const srcs = [GUIDE, PAPER, 'https://scrumboard.local/source/third'];
  const many = Array.from({ length: 60 }, (_, i) => said(`idea-${i}`, `Backlog refinement note number ${i} for the team.`, srcs[i % 3]));
  const r = askDoor(door(many), { q: 'backlog refinement', qv: null });
  assert.equal(r.ideas.flatMap((i) => i.from_the_source).length, 30);
  assert.equal(askDoor(door(many), { q: 'backlog refinement', qv: null, sentences: 24 }).ideas.flatMap((i) => i.from_the_source).length, 24, 'control');
});

test('W9 the graph read carries wasDerivedFrom for a claim with no passage', () => {
  assert.match(doorClaimsQuery(), new RegExp(`OPTIONAL \\{ \\?a <${PROV}wasDerivedFrom> \\?der \\}`.replace(/\//g, '\\/')));
  const v = (value) => ({ value });
  const [w, s] = doorClaimsOfRows([
    { a: v('https://scrumboard.local/assertion/w'), s: v(C('sprint-review')), p: v(`${SK}altLabel`), o: v('demo'), der: v(GUIDE) },
    { a: v('https://scrumboard.local/assertion/s'), s: v(C('sprint-review')), p: v(`${SK}definition`), o: v(REVIEW), blk: v(`${GUIDE}/block/3`), x: v(REVIEW), der: v('https://example.org/elsewhere') },
  ]);
  assert.equal(w.src, null, 'no passage, so no source a sentence could be shown under');
  assert.equal(w.der, GUIDE);
  assert.equal(s.src, GUIDE);
});

// a statement (#2589 slice 1): `idea skos:note "the sentence"`, its span the document's raw text for the whole sentence
const statement = (s, sentence, span, src, extra = {}) => ({ a: `https://scrumboard.local/assertion/${++n}`, s: C(s), p: `${SK}note`, o: sentence, src, x: span, st: 'machine-extracted', ...extra });

test('W10 a statement is shown and matched by its stored sentence, whole, with its raw span behind it', () => {
  const SENT = 'The Sprint Review is held at the end of the Sprint to inspect the outcome and decide future adaptations.';
  const SPAN = 'The Sprint Review is held at the end of\nthe Sprint to inspect the out-\ncome and decide future adaptations.';
  const r = askDoor(door([statement('sprint-review', SENT, SPAN, GUIDE)]), { q: 'decide future adaptations', qv: null });
  const e = entry(r, 'sprint review', 'The Scrum Guide');
  assert.ok(e, JSON.stringify(r.ideas));
  assert.ok(e.from_the_source.includes(SENT), JSON.stringify(e.from_the_source));
  assert.ok(!e.from_the_source.includes(SPAN), 'the raw span is not shown in place of the sentence');
  const byOutcome = askDoor(door([statement('sprint-review', SENT, SPAN, GUIDE)]), { q: 'outcome', qv: null });
  assert.ok(entry(byOutcome, 'sprint review', 'The Scrum Guide')?.from_the_source.includes(SENT), 'matched by the sentence\'s words, not the hyphen-broken span');
});

test('W11 a statement with no passage behind it is not shown', () => {
  const r = askDoor(door([statement('sprint-review', 'Reviews happen whenever the team likes.', null, GUIDE), statement('sprint-review', 'Reviews are optional.', 'Reviews are optional.', null)]), { q: 'reviews whenever optional', qv: null });
  assert.equal(r.ideas.flatMap((i) => i.from_the_source).filter((t) => /whenever|optional/.test(t)).length, 0, JSON.stringify(r.ideas));
});
