/**
 * #2589 / #2581 — what the answer shows. On the newcomers' documents two misses were "the next sentence was stored but not
 * shown", and two agents stopped after board_search's one sentence per idea. So:
 *
 *   X1  board_search's short form shows up to 20 sentences grouped by document, each with its idea and claim, no link lists
 *   X2  …and says in the answer itself that graph_query with the same words gives the full answer
 *   X3  each of the best 3 matches brings the stored sentences beside it (same passage, or the passage before or after),
 *       even when they share no word with the question, in both forms
 *   X4  a neighbour comes only from the same document
 *   X5  neighbours count inside the totals (20 short, 30 full)
 *   X6  the graph read keeps each claim's passage number
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDoor, askDoor, doorClaimsOfRows } from '../core/graph-door.mjs';

const SK = 'http://www.w3.org/2004/02/skos/core#';
const C = (n) => `https://scrumboard.local/concept/${n}`;
const GUIDE = 'https://scrumboard.local/source/guide';
const PAPER = 'https://scrumboard.local/source/paper';
const titles = new Map([[GUIDE, 'The Scrum Guide'], [PAPER, 'A paper about planning']]);
let n = 0;
// a statement read in passage `b` of `src`
const st = (idea, text, src, b) => ({ a: `https://scrumboard.local/assertion/${++n}`, s: C(idea), p: `${SK}note`, o: text, src, x: text, bn: b, st: 'machine-extracted' });

const CAUSE = 'New technology may encourage changes to how the system is run.';
const EFFECT = 'That brings unforeseen ways for the system to fail.';   // shares no word with the question
const BEFORE = 'Operators adapt their practice to each tool they are given.';   // nor this
const FAR = 'Budget reviews happen once a year at the planning meeting.';
const OTHER_DOC = 'In the paper, a planner reorders goals after each failure.';
const base = [
  st('operator-practice', BEFORE, GUIDE, 3),   // an idea name the question doesn't share either: the door matches names too
  st('technology-change', CAUSE, GUIDE, 4),
  st('failure-modes', EFFECT, GUIDE, 5),
  st('budget', FAR, GUIDE, 9),
  st('planner', OTHER_DOC, PAPER, 5),
];
const door = (extra = []) => buildDoor({ claims: [...base, ...extra], titles });
const all = (r) => (r.by_document ? r.by_document.flatMap((d) => d.sentences.map((s) => s.text)) : r.ideas.flatMap((i) => i.from_the_source));

test('X1 the short form shows sentences grouped by document, each with its idea and claim, and no link lists', () => {
  const many = Array.from({ length: 30 }, (_, i) => st(`idea-${i}`, `Backlog refinement note number ${i} for the team.`, [GUIDE, PAPER][i % 2], 20 + i));
  const r = askDoor(door(many), { q: 'backlog refinement', qv: null, short: true });
  assert.ok(Array.isArray(r.by_document), JSON.stringify(Object.keys(r)));
  assert.equal(r.ideas, undefined, 'the short form has no ideas list');
  assert.equal(all(r).length, 20);
  assert.deepEqual(new Set(r.by_document.map((d) => d.source)), new Set(['The Scrum Guide', 'A paper about planning']));
  const one = r.by_document[0].sentences[0];
  assert.deepEqual(Object.keys(one).sort(), ['claim', 'idea', 'status', 'text']);
  assert.ok(!JSON.stringify(r).includes('part_of') && !JSON.stringify(r).includes('leads_to'));
});

test('X2 the short answer says graph_query with the same words gives the full answer', () => {
  const r = askDoor(door(), { q: 'new technology changes', qv: null, short: true });
  assert.match(r.full_answer ?? '', /graph_query/);
  assert.match(r.full_answer, /same words/);
  assert.equal(askDoor(door(), { q: 'new technology changes', qv: null }).full_answer, undefined, 'the full answer does not point to itself');
});

test('X3 the best match brings the stored sentences beside it, though they share no word with the question', () => {
  const alone = askDoor(door(), { q: 'new technology changes', qv: null, sentences: 30 });
  assert.equal(alone.ideas.flatMap((i) => i.from_the_source).length >= 1, true);
  for (const short of [false, true]) {
    const r = askDoor(door(), { q: 'new technology changes', qv: null, short });
    const shown = all(r);
    assert.ok(shown.includes(CAUSE), JSON.stringify(shown));
    assert.ok(shown.includes(EFFECT), `next passage, short=${short}: ${JSON.stringify(shown)}`);
    assert.ok(shown.includes(BEFORE), `previous passage, short=${short}: ${JSON.stringify(shown)}`);
    assert.ok(!shown.includes(FAR), 'a sentence four passages away is not a neighbour');
    assert.ok(shown.indexOf(EFFECT) > shown.indexOf(CAUSE) || r.by_document, 'in the full form the neighbour follows its match');
  }
});

test('X4 a neighbour comes only from the same document', () => {
  const r = askDoor(door(), { q: 'unforeseen ways to fail', qv: null });
  assert.ok(all(r).includes(EFFECT));
  assert.ok(!all(r).includes(OTHER_DOC), JSON.stringify(all(r)));
});

test('X5 neighbours count inside the totals', () => {
  const many = Array.from({ length: 60 }, (_, i) => st(`idea-${i}`, `Backlog refinement note number ${i} for the team.`, [GUIDE, PAPER, 'https://scrumboard.local/source/third'][i % 3], 100 + 3 * i));
  const near = Array.from({ length: 60 }, (_, i) => st(`near-${i}`, `An unrelated neighbouring line ${i}.`, [GUIDE, PAPER, 'https://scrumboard.local/source/third'][i % 3], 101 + 3 * i));
  assert.equal(all(askDoor(door([...many, ...near]), { q: 'backlog refinement', qv: null })).length, 30);
  assert.equal(all(askDoor(door([...many, ...near]), { q: 'backlog refinement', qv: null, short: true })).length, 20);
});

test('X6 the graph read keeps each claim\'s passage number', () => {
  const v = (value) => ({ value });
  const [r] = doorClaimsOfRows([{ a: v('https://scrumboard.local/assertion/z'), s: v(C('x')), p: v(`${SK}note`), o: v(CAUSE), blk: v(`${GUIDE}/block/12`), x: v(CAUSE) }]);
  assert.equal(r.src, GUIDE);
  assert.equal(r.bn, 12);
});

test('X7 neighbours can be turned off per call, so a test can tell the two changes apart', () => {
  const off = all(askDoor(door(), { q: 'new technology changes', qv: null, neighboursOf: 0 }));
  assert.ok(off.includes(CAUSE) && !off.includes(EFFECT) && !off.includes(BEFORE), JSON.stringify(off));
  const offShort = all(askDoor(door(), { q: 'new technology changes', qv: null, short: true, neighboursOf: 0 }));
  assert.ok(!offShort.includes(EFFECT), JSON.stringify(offShort));
});
