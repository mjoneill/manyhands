/**
 * #2581 — what board_search's short answer shows. In a test on two new documents, agents stopped after board_search's one
 * sentence per idea, with lookups left. So:
 *
 *   S1  the short form shows up to 20 sentences grouped by document, each with its idea and claim, and no link lists
 *   S2  it says in the answer itself that graph_query with the same words gives the full answer
 *   S3  the totals hold: 20 short, 30 full
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDoor, askDoor } from '../core/graph-door.mjs';

const SK = 'http://www.w3.org/2004/02/skos/core#';
const C = (n) => `https://scrumboard.local/concept/${n}`;
const GUIDE = 'https://scrumboard.local/source/guide';
const PAPER = 'https://scrumboard.local/source/paper';
const THIRD = 'https://scrumboard.local/source/third';
const titles = new Map([[GUIDE, 'The Scrum Guide'], [PAPER, 'A paper about planning']]);
let n = 0;
const st = (idea, text, src) => ({ a: `https://scrumboard.local/assertion/${++n}`, s: C(idea), p: `${SK}note`, o: text, src, x: text, st: 'machine-extracted' });
const many = (k, srcs) => Array.from({ length: k }, (_, i) => st(`idea-${i}`, `Backlog refinement note number ${i} for the team.`, srcs[i % srcs.length]));
const door = (claims) => buildDoor({ claims, titles });
const all = (r) => (r.by_document ? r.by_document.flatMap((d) => d.sentences.map((s) => s.text)) : r.ideas.flatMap((i) => i.from_the_source));

test('S1 the short form shows sentences grouped by document, each with its idea and claim, and no link lists', () => {
  const r = askDoor(door(many(30, [GUIDE, PAPER])), { q: 'backlog refinement', qv: null, short: true });
  assert.ok(Array.isArray(r.by_document), JSON.stringify(Object.keys(r)));
  assert.equal(r.ideas, undefined, 'the short form has no ideas list');
  assert.equal(all(r).length, 20);
  assert.deepEqual(new Set(r.by_document.map((d) => d.source)), new Set(['The Scrum Guide', 'A paper about planning']));
  assert.deepEqual(Object.keys(r.by_document[0].sentences[0]).sort(), ['claim', 'idea', 'status', 'text']);
  assert.ok(!JSON.stringify(r).includes('part_of') && !JSON.stringify(r).includes('leads_to'));
});

test('S2 the short answer says graph_query with the same words gives the full answer', () => {
  const d = door(many(5, [GUIDE]));
  const r = askDoor(d, { q: 'backlog refinement', qv: null, short: true });
  assert.match(r.full_answer ?? '', /graph_query/);
  assert.match(r.full_answer, /same words/);
  assert.equal(askDoor(d, { q: 'backlog refinement', qv: null }).full_answer, undefined, 'the full answer does not point to itself');
});

test('S3 the totals hold: 20 short, 30 full', () => {
  const d = door(many(60, [GUIDE, PAPER, THIRD]));
  assert.equal(all(askDoor(d, { q: 'backlog refinement', qv: null, short: true })).length, 20);
  assert.equal(all(askDoor(d, { q: 'backlog refinement', qv: null })).length, 30);
});
