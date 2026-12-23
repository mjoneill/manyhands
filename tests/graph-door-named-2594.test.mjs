/**
 * #2594 — a question that IS an idea's name or one of its everyday words. Asked alone, a single word sits about equally
 * close in meaning to every sentence, so meaning (3 to 1 over shared words) ranked noise first: on the live graph
 * "standup" showed an API reference's "data" and "limit", and the Daily Scrum only 6th or not at all.
 *
 *   N1  a question that is exactly an everyday word puts that idea first, even when other sentences are closer in meaning:
 *       other documents' and its own, on both of the door's paths (a document under 8 sentences with vectors, and over)
 *   N2  the same with the usual question form around it ("what is the … for?")
 *   N3  one word that two documents give to two ideas shows both ideas in the first 10
 *   N4  a question that only CONTAINS the word is ranked as before: the rule is exact, never "contains"
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDoor, askDoor } from '../core/graph-door.mjs';

const SK = 'http://www.w3.org/2004/02/skos/core#';
const C = (n) => `https://scrumboard.local/concept/${n}`;
const GUIDE = 'https://scrumboard.local/source/guide';
const PAPER = 'https://scrumboard.local/source/paper';
const API = 'https://scrumboard.local/source/api';
const API2 = 'https://scrumboard.local/source/api2';
const API3 = 'https://scrumboard.local/source/api3';
const titles = new Map([[GUIDE, 'A guide to running a team'], [PAPER, 'A paper about teams'], [API, 'An API reference'], [API2, 'A second API reference'], [API3, 'A third API reference']]);

const DIM = 8;
const unit = (k, lean = 0) => { const v = new Float32Array(DIM); v[k] = 1; v[0] += lean; return v; };
const QV = unit(0);                  // the question's vector
const NEAR = (i) => unit(1 + (i % 3), 6);   // close to the question in meaning: the noise a one-word question meets
const FAR = unit(7);                 // the right sentence: far in meaning, the only one sharing the word
let n = 0;
const vecs = new Map();
const st = (idea, text, src, v) => { const a = `https://scrumboard.local/assertion/${++n}`; vecs.set(a, v); return { a, s: C(idea), p: `${SK}note`, o: text, src, x: text, st: 'machine-extracted' }; };
const word = (idea, w, der) => ({ a: `https://scrumboard.local/assertion/${++n}`, s: C(idea), p: `${SK}altLabel`, o: w, der, st: 'machine-consolidated' });
const noise = (k, src = API) => Array.from({ length: k }, (_, i) => st(`field-${src.slice(-4)}-${i}`, `Field number ${i} is returned by the endpoint with its value.`, src, NEAR(i)));
// the named idea's own document also holds sentences closer in meaning than the named one. Two shapes, one per path:
// under 8 sentences with vectors its sentences keep the fused order; from 8 its own ranking measures meaning against
// its average, so the close ones must stand out from that average (alternating on the question and off it)
const own = (k) => Array.from({ length: k }, (_, i) => st(`team-habit-${i}`, `Teams keep habit number ${i} going with care and attention.`, GUIDE,
  k < 8 ? (i < 4 ? unit(1, 8) : unit(5 + (i % 2))) : (i % 2 ? unit(0) : unit(4 + (i % 3)))));
const door = (claims) => buildDoor({ claims, titles, vectorOf: (a) => vecs.get(a) ?? null });
const ideasOf = (r) => r.ideas.map((i) => i.id);

const daily = (k = 5) => [
  st('daily-scrum', 'The Daily Scrum is a 15-minute event for the Developers of the Scrum Team.', GUIDE, FAR),
  word('daily-scrum', 'standup', GUIDE),
  ...own(k),
  ...noise(40),
];

for (const k of [5, 20]) test(`N1 a question that is exactly an everyday word puts that idea first, though other sentences are closer in meaning (${k} more in its own document)`, () => {
  const r = askDoor(door(daily(k)), { q: 'standup', qv: QV });
  assert.equal(ideasOf(r)[0], 'concept:daily-scrum', ideasOf(r).slice(0, 5).join(' | '));
});

test('N2 the usual question form around the word ("what is the … for?") does the same', () => {
  const r = askDoor(door(daily()), { q: 'What is the standup for?', qv: QV });
  assert.equal(ideasOf(r)[0], 'concept:daily-scrum', ideasOf(r).slice(0, 5).join(' | '));
});

test('N3 one word that two documents give to two ideas shows both ideas in the first 10', () => {
  const claims = [
    st('sprint-retrospective', 'The Sprint Retrospective concludes the Sprint and plans improvements.', GUIDE, FAR),
    word('sprint-retrospective', 'retro', GUIDE),
    st('team-reflection', 'Teams that reflect together at the end of each cycle improve faster.', PAPER, FAR),
    word('team-reflection', 'retro', PAPER),
    ...noise(40), ...noise(40, API2), ...noise(40, API3),
  ];
  const top = ideasOf(askDoor(door(claims), { q: 'retro', qv: QV })).slice(0, 10);
  assert.ok(top.includes('concept:sprint-retrospective'), top.join(' | '));
  assert.ok(top.includes('concept:team-reflection'), top.join(' | '));
});

test('N4 a question that only contains the word is ranked as before: the rule is exact', () => {
  const d = door(daily());
  const q = 'How long is the standup supposed to run?';
  const before = { ...d, names: new Map() };   // the same door with no names to match
  assert.deepEqual(ideasOf(askDoor(d, { q, qv: QV })), ideasOf(askDoor(before, { q, qv: QV })));
});
