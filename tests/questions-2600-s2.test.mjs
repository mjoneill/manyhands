/**
 * #2600 slice 2 — the door searches the everyday questions too, and only when that is safe.
 *
 * A third ranked list beside meaning and words: how close the asker's question is to the closest question a sentence
 * answers, both cut to their first QUESTION_DIMS numbers, at weight QUESTION_WEIGHT. Offline, questions on two documents
 * of eight cost the other six 9 sentences, so the list is used only while every document read in with sentences has its
 * questions and every question has its vector. Otherwise the door ranks exactly as it did, and says why.
 *
 *   T1  with every document's questions indexed, a sentence found by nothing but its question is shown
 *   T2  one document read in without questions: the list is off, the answer is the one a door with no questions gives,
 *       and searched.questionsOff says so
 *   T3  one question without its vector, or with a vector of another size: off, the same way
 *   T4  the asker's vector is cut to the same size: numbers past QUESTION_DIMS change nothing (and never make NaN)
 *   T5  a question whose sentence is not live never ranks anything
 *   T6  the service embeds only the questions the door holds, keeps them cut to QUESTION_DIMS in an index of their own,
 *       and answers by them once they are in
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildDoor, askDoor, ANSWERS_QUESTION, QUESTION_DIMS } from '../core/graph-door.mjs';
import { createDoorService } from '../core/graph-door-service.mjs';

const SK = 'http://www.w3.org/2004/02/skos/core#';
const E = 'https://scrumboard.local/';
const C = (n) => `${E}concept/${n}`;
const GUIDE = `${E}source/guide`; const PAPER = `${E}source/paper`; const OTHER = `${E}source/other`;
const titles = new Map([[GUIDE, 'A guide to running a team'], [PAPER, 'A paper about teams'], [OTHER, 'Another document']]);
const N = QUESTION_DIMS + 76;          // the embedder's full size in these tests
const vec = (n, axes) => { const v = new Float32Array(n); for (const [k, x] of axes) v[k] = x; return v; };
const QV = vec(N, [[0, 1]]);
const TARGET = 'Improvements found by the team are added to the next plan of work.';
let k = 0;
const vecs = new Map(); const qvecs = new Map();
const st = (idea, text, src, v) => { const a = `${E}assertion/s${++k}`; vecs.set(a, v); return { a, s: C(idea), p: `${SK}note`, o: text, src, x: text, st: 'machine-consolidated' }; };
// each document's questions are one finished load (slice 3's gate): the run is named by the document
const runOf = (src) => `${E}run/questions-${src.slice(-5)}`;
const ask = (parent, q, der, v) => { const a = `${E}assertion/q${++k}`; if (v) qvecs.set(a, v); return { a, s: parent, p: ANSWERS_QUESTION, o: q, der, run: runOf(der), st: 'machine-suggested' }; };
// 70 sentences closer in meaning than the target, none sharing its words; the target is far in meaning and shares no word
const noise = (src, n) => Array.from({ length: n }, (_, i) => st(`habit-${src.slice(-5)}-${i}`, `Habit number ${i} of ${src.slice(-5)} keeps going with care.`, src, vec(N, [[0, 1], [2 + (i % 5), 0.3]])));
const G = noise(GUIDE, 35); const P = noise(PAPER, 35);
const T = st('retrospective', TARGET, GUIDE, vec(N, [[9, 1]]));
const FAR_Q = () => vec(QUESTION_DIMS, [[7, 1]]);
const qsFor = (sents, src) => sents.map((s) => ask(s.a, `Question about ${s.o}`, src, FAR_Q()));
const TQ = ask(T.a, 'what do we do with the good ideas from the look-back meeting', GUIDE, vec(QUESTION_DIMS, [[0, 1]]));
const SENTENCES = [...G, T, ...P];
const QUESTIONS = [...qsFor(G, GUIDE), TQ, ...qsFor(P, PAPER)];
const loadsOf = (claims) => { const m = new Map(); for (const c of claims) if (c.p === ANSWERS_QUESTION) m.set(c.der, (m.get(c.der) ?? 0) + 1); return [...m].map(([src, total]) => ({ run: runOf(src), total, src })); };
const door = (claims, qvOf = (a) => qvecs.get(a) ?? null) => buildDoor({ claims, titles, vectorOf: (a) => vecs.get(a) ?? null, questionVectorOf: qvOf, questionLoads: loadsOf(claims) });
const shown = (r) => r.ideas.flatMap((i) => i.from_the_source ?? []);
const Q = 'what happens to the ideas we had';
const ideasOf = (r) => JSON.stringify(r.ideas);

test('T1 every document has its questions, all indexed: a sentence found by nothing but its question is shown', () => {
  const plain = askDoor(door(SENTENCES), { q: Q, qv: QV });
  assert.ok(!shown(plain).includes(TARGET), 'control: without questions the target is not shown');
  const r = askDoor(door([...SENTENCES, ...QUESTIONS]), { q: Q, qv: QV });
  assert.ok(shown(r).includes(TARGET), 'with them it is');
  assert.equal(r.searched.byQuestions, true);
  assert.equal(r.searched.questions, QUESTIONS.length);
  assert.equal(r.searched.questionsOff, undefined);
  assert.ok(!JSON.stringify(r).includes('look-back meeting'), 'a question is used to rank, never shown');
});

test('T2 one document read in without questions: off, ranked as with none, and said', () => {
  const X = noise(OTHER, 3);
  const none = askDoor(door([...SENTENCES, ...X]), { q: Q, qv: QV });
  const r = askDoor(door([...SENTENCES, ...X, ...QUESTIONS]), { q: Q, qv: QV });
  assert.equal(ideasOf(r), ideasOf(none), 'the answer a door with no questions gives');
  assert.equal(r.searched.byQuestions, false);
  assert.match(r.searched.questionsOff, /1 of 3 documents read in have no questions yet/);
});

test('T3 a question without its vector, or with one of another size: off, the same way', () => {
  const none = askDoor(door(SENTENCES), { q: Q, qv: QV });
  const missing = askDoor(door([...SENTENCES, ...QUESTIONS], (a) => (a === TQ.a ? null : qvecs.get(a) ?? null)), { q: Q, qv: QV });
  assert.equal(ideasOf(missing), ideasOf(none));
  assert.match(missing.searched.questionsOff, new RegExp(`1 of ${QUESTIONS.length} questions are not indexed yet`));
  const wrong = askDoor(door([...SENTENCES, ...QUESTIONS], (a) => (a === TQ.a ? vec(N, [[0, 1]]) : qvecs.get(a) ?? null)), { q: Q, qv: QV });
  assert.equal(ideasOf(wrong), ideasOf(none), 'a vector of the full size is not this index\'s');
  assert.match(wrong.searched.questionsOff, /not indexed yet/);
});

test('T4 numbers past QUESTION_DIMS in the asker\'s vector change nothing', () => {
  const d = door([...SENTENCES, ...QUESTIONS]);
  const tail = vec(N, [[0, 1], [QUESTION_DIMS + 3, 0.5]]);   // numbers past the cut (still close enough in meaning to answer)
  const r = askDoor(d, { q: Q, qv: tail });
  const base = askDoor(d, { q: Q, qv: QV });
  assert.ok(shown(r).includes(TARGET), 'the cut vector still finds it (no NaN from a longer asker)');
  assert.equal(r.searched.byQuestions, true);
  assert.ok(shown(base).includes(TARGET));
});

test('T5 a question whose sentence is not live ranks nothing', () => {
  const ghost = ask(`${E}assertion/withdrawn-sentence`, 'what do we do with the good ideas', GUIDE, vec(QUESTION_DIMS, [[0, 1]]));
  const withoutTQ = QUESTIONS.filter((q) => q !== TQ);
  const a = askDoor(door([...SENTENCES, ...withoutTQ]), { q: Q, qv: QV });
  const b = askDoor(door([...SENTENCES, ...withoutTQ, ghost]), { q: Q, qv: QV });
  assert.equal(ideasOf(b), ideasOf(a));
  assert.equal(b.searched.questions, a.searched.questions, 'not even counted');
});

// ── the service: a third index, cut to size, filled off the question's time ──
const lit = (v) => ({ type: 'literal', value: String(v) });
const iri = (v) => ({ type: 'uri', value: v });
const row = (c) => ({ a: iri(c.a), s: iri(c.s), p: iri(c.p), o: lit(c.o),
  ...(c.src ? { blk: iri(`${c.src}/block/1`), x: lit(c.x) } : {}), ...(c.der ? { der: iri(c.der) } : {}), ...(c.run ? { run: iri(c.run) } : {}), st: lit(c.st) });

test('T6 the service embeds only held questions, keeps them cut to QUESTION_DIMS, and answers by them once in', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'q2600s2-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ghost = ask(`${E}assertion/withdrawn-sentence`, 'a question nobody holds', GUIDE, null);
  // the fake embedder: every sentence's own vector; questions by their text
  const byText = new Map(SENTENCES.map((s) => [s.o, vecs.get(s.a)]));
  for (const q of QUESTIONS) byText.set(q.o, (() => { const v = new Float32Array(N); v.set(qvecs.get(q.a)); return v; })());
  const embedded = [];
  const embed = async (texts) => texts.map((tx) => { embedded.push(tx); return Array.from(byText.get(tx) ?? (tx === Q ? QV : vec(N, [[8, 1]]))); });
  const svc = createDoorService({
    readClaims: async () => [...SENTENCES, ...QUESTIONS, ghost].map(row),
    readTitles: async () => [...titles].map(([s, n]) => ({ src: iri(s), name: lit(n) })),
    readQuestionLoads: async () => loadsOf([...QUESTIONS, ghost]).map((l) => ({ run: iri(l.run), total: lit(l.total), src: iri(l.src) })),
    embed, model: 'fake', indexFile: path.join(dir, 'door.jsonl'), deadlineMs: 5000, rebuildEveryMs: 0, fillPauseMs: 0, maxEmbed: 500, log: () => {},
  });
  const first = await svc.ask(Q);
  assert.equal(first.searched.byQuestions, false, 'before the questions are indexed, the list is off');
  assert.match(first.searched.questionsOff ?? '', /not indexed yet/);
  await svc.idle();
  const r = await svc.ask(Q);
  assert.equal(r.searched.byQuestions, true, JSON.stringify(r.searched));
  assert.ok(shown(r).includes(TARGET));
  assert.ok(!embedded.includes('a question nobody holds'), 'a question without a live sentence is never embedded');
  const idx = fs.readFileSync(path.join(dir, 'door.jsonl.questions'), 'utf8');
  assert.ok(idx.length > 0, 'the questions have an index of their own');
  assert.match(idx, new RegExp(`fake#first-${QUESTION_DIMS}`), 'the index records the model and the cut');
  const lines = idx.trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines.some((l) => JSON.stringify(l).includes(`"dims":${QUESTION_DIMS}`)), 'the index records the cut size');
  const lens = lines.filter((l) => l.v64).map((l) => Buffer.from(l.v64, 'base64').length / 4);
  assert.equal(lens.length, QUESTIONS.length, 'every held question, and nothing else');
  assert.ok(lens.every((n) => n === QUESTION_DIMS), `every kept vector is ${QUESTION_DIMS} long: ${[...new Set(lens)]}`);
});
