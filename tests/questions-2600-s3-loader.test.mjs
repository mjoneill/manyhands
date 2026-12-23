/**
 * #2600 slice 3, second part — the loader: everyday questions written for sentences, matched to the board's own
 * sentence claims by their text, and written one document at a time, each document as one finished load.
 *
 * The question files name a sentence by an id and its text, never by a claim or a document, so the loader finds every
 * live statement claim whose sentence is that text. A sentence held by several claims in one document gets its
 * questions once, on one claim (the first IRI, so a rerun picks the same one); a sentence read in two documents gets
 * them in each.
 *
 *   P1  matching: one claim per sentence per document; a sentence in two documents is in both; unmatched are listed
 *   P2  a question the writer would refuse is dropped and listed, and the rest of its document still loads
 *   P3  a load's run is named by its document and its questions, so a rerun of the same input is the same run
 *   P4  REAL EXECUTOR, the command: a dry run writes nothing and lists what a write would do; --write loads every
 *       document as one finished load, the door turns the list on; the same input again writes nothing; another
 *       input for a loaded document is refused, not added
 *   P5  --write without --at is refused before anything is read
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { planQuestionLoads, fitLoad, questionRunFor, statementsQuery, statementsOfRows } from '../core/question-reading.mjs';
import { prepareConsolidation, applyConsolidation, sourceIriForText } from '../core/consolidation-reading.mjs';
import { buildDoor, doorClaimsQuery, doorClaimsOfRows, doorQuestionLoadsQuery, doorQuestionLoadsOfRows, QUESTION_DIMS } from '../core/graph-door.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';

const run$ = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'question-load.mjs');
const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY} (a skip is not a pass)`;
const E = 'https://scrumboard.local/';
const ACTOR = `${E}person/ada`;
const AT = '2026-12-23T12:00:00.000Z';
const SA = `${E}source/doc-a`; const SB = `${E}source/doc-b`;
const st = (a, sentence, source) => ({ a: `${E}assertion/${a}`, sentence, source });

test('P1 one claim per sentence per document; a sentence in two documents is in both; unmatched listed', () => {
  const statements = [st('a2', 'Shared sentence here.', SA), st('a1', 'Shared sentence here.', SA), st('b1', 'Shared  sentence here.', SB),
    st('a3', 'Only in alpha.', SA)];
  const sentences = [{ i: 'x-1', s: 'Shared sentence here.' }, { i: 'x-2', s: 'Only in alpha.' }, { i: 'x-3', s: 'Nowhere on the board.' }, { i: 'x-4', s: 'Only in alpha.' }];
  const questions = [{ i: 'x-1', q: ['What is shared?'] }, { i: 'x-2', q: ['What is alpha?'] }, { i: 'x-3', q: ['Lost?'] }, { i: 'x-4', q: [] }];
  const p = planQuestionLoads({ sentences, questions, statements });
  const bySrc = new Map(p.loads.map((l) => [l.source, l]));
  assert.deepEqual([...bySrc.keys()].sort(), [SA, SB]);
  assert.deepEqual(bySrc.get(SA).questions, [{ parent: `${E}assertion/a1`, ask: ['What is shared?'] }, { parent: `${E}assertion/a3`, ask: ['What is alpha?'] }],
    'the first claim IRI of two holding the sentence, and an id with no questions adds nothing');
  assert.deepEqual(bySrc.get(SB).questions, [{ parent: `${E}assertion/b1`, ask: ['What is shared?'] }], 'whitespace does not stop a match');
  assert.deepEqual(p.unattached, [{ i: 'x-3', sentence: 'Nowhere on the board.', questions: ['Lost?'] }]);
  assert.throws(() => planQuestionLoads({ sentences, questions: [{ i: 'x-9', q: ['Who?'] }], statements }), /x-9/, 'a question for an unknown id is an input error');
});

test('P2 a question the writer would refuse is dropped and listed; the rest of the document loads', () => {
  const parents = new Map([[`${E}assertion/a1`, { type: 'statement', predicate: 'http://www.w3.org/2004/02/skos/core#note', sentence: 'The quick brown fox jumps over the lazy dog every single day.', source: SA }]]);
  const load = { source: SA, questions: [{ parent: `${E}assertion/a1`, ask: ['What does the fox do?', 'what does the FOX do', 'The quick brown fox jumps over the lazy dog every day?'] }] };
  const f = fitLoad({ load, parents, run: questionRunFor(load), actor: ACTOR, at: AT });
  assert.equal(f.prepared.ok, true);
  assert.deepEqual(f.prepared.assertions.map((a) => a.triple.literal), ['What does the fox do?']);
  assert.deepEqual(f.dropped.map((d) => d.reason).sort(), ['quotes its sentence (8 words in a row)', 'the same question twice on one sentence']);
  const gone = fitLoad({ load: { source: SA, questions: [{ parent: `${E}assertion/zz`, ask: ['Why?'] }] }, parents, run: questionRunFor(load), actor: ACTOR, at: AT });
  assert.equal(gone.prepared.ok, false, 'nothing left to write');
  assert.equal(gone.dropped.length, 1);
});

test('P3 the run is named by the document and its questions', () => {
  const a = { source: SA, questions: [{ parent: `${E}assertion/a1`, ask: ['Q?'] }] };
  assert.equal(questionRunFor(a), questionRunFor(structuredClone(a)));
  assert.notEqual(questionRunFor(a), questionRunFor({ ...a, source: SB }));
  assert.notEqual(questionRunFor(a), questionRunFor({ source: SA, questions: [{ parent: `${E}assertion/a1`, ask: ['Q2?'] }] }));
  assert.match(questionRunFor(a), /^https:\/\/scrumboard\.local\/run\/questions-[0-9a-f]{32}$/);
});

// ── REAL EXECUTOR ───────────────────────────────────────────────────────────
let exec, client, storeDir, dir;
const DS = 'cx-2600-load';
before(async () => {
  if (SKIP) return;
  storeDir = tmpStore('cx-2600-load-');
  exec = await startExecutor({ store: storeDir, datasetId: DS, create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: DS, timeoutMs: 30000 });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'q2600-'));
});
after(async () => { if (SKIP) return; await killExecutor(exec); for (const d of [storeDir, dir]) if (d) fs.rmSync(d, { recursive: true, force: true }); });
const q = async (sparql) => { const r = await client.query(sparql); assert.equal(r.ok, true, r.reason); return r.rows; };
const cli = (args, env = {}) => run$(process.execPath, [CLI, ...args], { env: { ...process.env, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_DATASET_ID: DS, ...env } })
  .then((r) => ({ code: 0, out: JSON.parse(r.stdout) }), (e) => ({ code: e.code, out: e.stdout ? JSON.parse(e.stdout) : null, err: e.stderr }));
const nAssertions = async () => Number((await q(`SELECT (COUNT(?a) AS ?n) WHERE { ?a a <${E}ns#Assertion> }`))[0].n.value);
const write = (name, rows) => { const p = path.join(dir, name); fs.writeFileSync(p, JSON.stringify(rows)); return p; };

test('P4 real executor: dry run writes nothing; --write loads each document finished; again writes nothing; another input is refused', { skip: SKIP }, async () => {
  const docs = [['Delta one is a sentence.', 'Delta two is a sentence.'], ['Echo one is a sentence.', 'Delta two is a sentence.']];
  for (const lines of docs) {
    const source = lines.join('\n');
    const sp = prepareConsolidation({ reading: { concepts: [{ name: `c-${crypto.randomUUID().slice(0, 6)}`, says: lines }] }, source, run: `${E}run/${crypto.randomUUID()}`, actor: ACTOR, at: AT });
    assert.equal((await applyConsolidation({ client, prepared: sp, at: AT })).ok, true);
  }
  const [srcD, srcE] = docs.map((l) => sourceIriForText(l.join('\n')));
  const ins = write('in.json', [{ i: 's-1', s: 'Delta one is a sentence.' }, { i: 's-2', s: 'Delta two is a sentence.' }, { i: 's-3', s: 'Echo one is a sentence.' }, { i: 's-4', s: 'Not read in anywhere.' }]);
  const outs = write('out.json', [{ i: 's-1', q: ['What is delta one?'] }, { i: 's-2', q: ['What is delta two?', 'Which delta is second?'] }, { i: 's-3', q: ['What is echo?'] }, { i: 's-4', q: ['Gone?'] }]);

  const before0 = await nAssertions();
  const dry = await cli(['--sentences', ins, '--questions', outs, '--actor', ACTOR]);
  assert.equal(dry.code, 0, dry.err);
  assert.equal(dry.out.dryRun, true);
  assert.equal(await nAssertions(), before0, 'a dry run writes nothing');
  const plan = new Map(dry.out.documents.map((d) => [d.source, d]));
  assert.deepEqual([plan.get(srcD).questions, plan.get(srcE).questions], [3, 3], 'the shared sentence is in both documents');
  assert.deepEqual([plan.get(srcD).status, plan.get(srcE).status], ['new', 'new']);
  assert.deepEqual(dry.out.unattached.map((u) => u.i), ['s-4']);
  assert.equal(dry.out.totals.questions, 6);

  const w = await cli(['--sentences', ins, '--questions', outs, '--actor', ACTOR, '--at', AT, '--write']);
  assert.equal(w.code, 0, JSON.stringify(w.out ?? w.err));
  assert.deepEqual(w.out.documents.map((d) => d.outcome), ['APPLIED', 'APPLIED']);
  assert.equal(await nAssertions(), before0 + 6);
  const loads = doorQuestionLoadsOfRows(await q(doorQuestionLoadsQuery()));
  assert.deepEqual(loads.map((l) => [l.src, l.total]).sort(), [[srcD, 3], [srcE, 3]].sort(), 'each document is one finished load');
  const v = new Float32Array(QUESTION_DIMS); v[0] = 1;
  const door = buildDoor({ claims: doorClaimsOfRows(await q(doorClaimsQuery())), questionLoads: loads, questionVectorOf: () => v });
  assert.equal(door.questionsOn, true, door.questionsOff);

  const again = await cli(['--sentences', ins, '--questions', outs, '--actor', ACTOR, '--at', AT, '--write']);
  assert.equal(again.code, 0, JSON.stringify(again.out ?? again.err));
  assert.deepEqual(again.out.documents.map((d) => d.status), ['loaded', 'loaded']);
  assert.equal(await nAssertions(), before0 + 6, 'the same input again writes nothing');

  const outs2 = write('out2.json', [{ i: 's-1', q: ['A different question about delta one?'] }]);
  const other = await cli(['--sentences', ins, '--questions', outs2, '--actor', ACTOR, '--at', AT, '--write']);
  assert.equal(other.code, 1);
  const od = other.out.documents.find((d) => d.source === srcD);
  assert.equal(od.status, 'other-load');
  assert.equal(od.otherRuns.length, 1);
  assert.equal(od.undo, `node scripts/consolidation-reading.mjs --undo --run ${od.otherRuns[0]} --actor ${ACTOR} --at <ISO time> --write`,
    'the refusal says how to withdraw the load that is in the way');
  assert.equal(await nAssertions(), before0 + 6, 'nothing is added beside a finished load');

  // the printed undo works as printed: it takes the load away, and the other input then loads in its place
  const [, script, ...undoArgs] = od.undo.replace('<ISO time>', AT).split(' ');
  const u = await run$(process.execPath, [path.join(ROOT, script), ...undoArgs], { env: { ...process.env, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_DATASET_ID: DS } })
    .then(() => 0, (e) => e.code);
  assert.equal(u, 0);
  const swapped = await cli(['--sentences', ins, '--questions', outs2, '--actor', ACTOR, '--at', AT, '--write']);
  assert.equal(swapped.code, 0, JSON.stringify(swapped.out ?? swapped.err));
  assert.equal(swapped.out.documents.find((d) => d.source === srcD).outcome, 'APPLIED');
});

test('P6 --source keeps the load to one document, so a sentence quoted from a loaded document does not block it', { skip: SKIP }, async () => {
  const add = async (lines) => {
    const source = lines.join('\n');
    const sp = prepareConsolidation({ reading: { concepts: [{ name: `c-${crypto.randomUUID().slice(0, 6)}`, says: lines }] }, source, run: `${E}run/${crypto.randomUUID()}`, actor: ACTOR, at: AT });
    assert.equal((await applyConsolidation({ client, prepared: sp, at: AT })).ok, true);
    return sourceIriForText(source);
  };
  const srcF = await add(['Foxtrot one is its own.', 'A shared golf line is here.']);
  const insF = write('inF.json', [{ i: 'f-1', s: 'Foxtrot one is its own.' }, { i: 'f-2', s: 'A shared golf line is here.' }]);
  const outF = write('outF.json', [{ i: 'f-1', q: ['What is foxtrot?'] }, { i: 'f-2', q: ['What is shared?'] }]);
  const f = await cli(['--sentences', insF, '--questions', outF, '--actor', ACTOR, '--at', AT, '--write', '--source', srcF]);
  assert.equal(f.code, 0, JSON.stringify(f.out ?? f.err));
  // a new document quotes one of F's sentences
  const srcG = await add(['Golf two belongs to golf.', 'A shared golf line is here.']);
  const insG = write('inG.json', [{ i: 'g-1', s: 'Golf two belongs to golf.' }, { i: 'g-2', s: 'A shared golf line is here.' }]);
  const outG = write('outG.json', [{ i: 'g-1', q: ['What is golf two?'] }, { i: 'g-2', q: ['Which line is shared by golf?'] }]);
  const all = await cli(['--sentences', insG, '--questions', outG, '--actor', ACTOR, '--at', AT, '--write']);
  assert.equal(all.code, 1, 'without --source the plan reaches F, which is loaded, so everything is refused');
  assert.equal(all.out.documents.find((d) => d.source === srcF).status, 'other-load');
  const n0 = await nAssertions();
  const g = await cli(['--sentences', insG, '--questions', outG, '--actor', ACTOR, '--at', AT, '--write', '--source', srcG.slice(`${E}source/`.length, `${E}source/`.length + 12)]);
  assert.equal(g.code, 0, JSON.stringify(g.out ?? g.err));
  assert.deepEqual(g.out.documents.map((d) => [d.source, d.outcome]), [[srcG, 'APPLIED']], 'only G, by the first characters of its id');
  assert.equal(await nAssertions(), n0 + 2);
  const none = await cli(['--sentences', insG, '--questions', outG, '--actor', ACTOR, '--source', 'ffffffffffffffffffff0000']);
  assert.equal(none.code, 2); assert.match(none.err, /no document/);
  const many = await cli(['--sentences', insG, '--questions', outG, '--actor', ACTOR, '--source', `${E}source/`]);
  assert.equal(many.code, 2); assert.match(many.err, /more than one document/);
});

test('P7 a flag with nothing after it is refused, never read as not given', { skip: SKIP }, async () => {
  const ins = write('in7.json', [{ i: 'h-1', s: 'Hotel is a sentence.' }]); const outs = write('out7.json', [{ i: 'h-1', q: ['What is hotel?'] }]);
  for (const flag of ['--source', '--at', '--chunk']) {
    const r = await cli(['--sentences', ins, '--questions', outs, '--actor', ACTOR, flag]);
    assert.equal(r.code, 2, `${flag} last`); assert.match(r.err, new RegExp(`${flag} needs a value`));
    const r2 = await cli(['--sentences', ins, '--questions', outs, flag, '--actor', ACTOR]);
    assert.equal(r2.code, 2, `${flag} followed by another flag`); assert.match(r2.err, new RegExp(`${flag} needs a value`));
    const r3 = await cli(['--sentences', ins, '--questions', outs, '--actor', ACTOR, flag, '']);
    assert.equal(r3.code, 2, `${flag} ""`); assert.match(r3.err, new RegExp(`${flag} needs a value`));
  }
});

test('P5 --write without --at is refused before anything is read', { skip: SKIP }, async () => {
  const r = await cli(['--sentences', '/nonexistent', '--questions', '/nonexistent', '--actor', ACTOR, '--write']);
  assert.equal(r.code, 2);
  assert.match(r.err, /--at/);
});
