#!/usr/bin/env node
/**
 * #2600 slice 3 — load everyday questions into the graph, one document at a time, each document one finished load.
 *
 *   node scripts/question-load.mjs --sentences <file|dir> --questions <file|dir> --actor <person IRI>
 *        [--at <ISO>] [--chunk N] [--source <IRI or the first characters of its id>] [--write]
 *
 * Inputs are the question writer's files: sentences [{ "i": "<id>", "s": "<sentence>" }] and questions
 * [{ "i": "<id>", "q": ["…", …] }]. A directory means every *.json in it. Neither names a claim or a document, so each
 * sentence is matched by its text to the live statement claims: one claim per sentence per document, in every
 * document the sentence was read in.
 *
 * Default is DRY-RUN and never writes. It reads the graph (SCRUM_GRAPH_EXECUTOR_URL, SCRUM_GRAPH_DATASET_ID) and
 * prints, per document: its status, how many sentences and questions it would load, and every question dropped with
 * the writer's reason; then every sentence that matched no claim, every document read in that would get no questions
 * (the question list stays off while one has none), and how long indexing the questions would take at the door's pace.
 *
 * Status, per document: new · loaded (this same input is already a finished load: nothing to write) · resume (this
 * same input was stopped part way: --write finishes it, with the same --at) · other-load (the document already has
 * questions from another input: refused; withdraw that load first) · nothing-to-write.
 *
 * --source keeps the plan to one document. Without it, a sentence that is in two documents loads into both, so a new
 * document that quotes one sentence of a loaded document reaches that document too, which is other-load, and --write
 * refuses everything. With it, matches in other documents are left out and listed under leftOut. It refuses a text
 * that names no document read in, or more than one.
 *
 * To withdraw a load (to replace a document's questions, or to take them back): an other-load document's `undo` is the
 * command, with its run filled in. It is consolidation-reading's own undo, which withdraws every question of that run;
 * without --write it previews:
 *   node scripts/consolidation-reading.mjs --undo --run <run IRI> --actor <person IRI> --at <ISO> --write
 * The door then has no questions for that document, so the question list stays off until it gets a finished load again.
 *
 * --write needs an explicit --at, and refuses everything if any document is other-load. It writes the documents in
 * order and stops at the first failure; a failed write rolls its own run back (consolidation-reading), and a run left
 * part way keeps the question list off until it is finished or withdrawn (core/graph-door.mjs, the finished-load gate).
 * Exit: 0 done (or a clean dry run) · 1 refused or a write failed · 2 usage.
 */
import fs from 'node:fs';
import path from 'node:path';
import { planQuestionLoads, fitLoad, questionRunFor, statementsQuery, statementsOfRows, questionLoadsLiveQuery, readParents, applyQuestions } from '../core/question-reading.mjs';
import { doorQuestionLoadsQuery, doorQuestionLoadsOfRows } from '../core/graph-door.mjs';
import { DOOR_FILL_BATCH, DOOR_FILL_PAUSE_MS, DOOR_FILL_MAX_BATCHES } from '../core/graph-door-service.mjs';
import { createGraphClient } from '../core/graph-client.mjs';

/** How to withdraw a load in the way: the consolidation command's own undo, which takes every question of that run. */
const undoCommand = (run, actor) => `node scripts/consolidation-reading.mjs --undo --run ${run} --actor ${actor} --at <ISO time> --write`;

class ExitError extends Error { constructor(code) { super(`exit ${code}`); this.code = code; } }
const fail = (m, code = 2) => { console.error(`question-load: ${m}`); throw new ExitError(code); };

function readRows(p, what) {
  let files;
  try { files = fs.statSync(p).isDirectory() ? fs.readdirSync(p).filter((f) => f.endsWith('.json')).sort().map((f) => path.join(p, f)) : [p]; }
  catch (e) { fail(`${what}: cannot read ${p} (${e.code ?? e.message})`); }
  const rows = [];
  for (const f of files) {
    let j; try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { fail(`${what}: ${f} is not JSON (${e.message})`); }
    if (!Array.isArray(j)) fail(`${what}: ${f} must hold an array`);
    rows.push(...j);
  }
  return rows;
}

async function main() {
  const args = process.argv.slice(2);
  // a flag with nothing after it (or another flag) is refused: read as "not given", --source would quietly cover every document
  const opt = (k) => {
    const i = args.indexOf(k); if (i < 0) return null;
    const v = args[i + 1]; if (!v || !v.trim() || v.startsWith('--')) fail(`${k} needs a value`);
    return v;
  };
  const has = (k) => args.includes(k);
  if (has('--help') || has('-h')) { console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0]); return; }
  const WRITE = has('--write');
  const at = opt('--at');
  if (WRITE && !at) fail('--write needs --at <ISO time>; a default would stamp a time nothing happened at');
  const actor = opt('--actor');
  if (!actor || !/^https:\/\/scrumboard\.local\/person\/[a-z0-9][a-z0-9_-]*$/.test(actor)) fail('--actor <https://scrumboard.local/person/...> is required');
  const chunk = opt('--chunk') ? Number(opt('--chunk')) : 200;
  if (!Number.isInteger(chunk) || chunk < 1) fail('--chunk must be a whole number');
  if (!opt('--sentences') || !opt('--questions')) fail('--sentences and --questions are required');
  const sentences = readRows(opt('--sentences'), '--sentences');
  const questions = readRows(opt('--questions'), '--questions');
  const url = process.env.SCRUM_GRAPH_EXECUTOR_URL; const ds = process.env.SCRUM_GRAPH_DATASET_ID;
  if (!url || !ds) fail('SCRUM_GRAPH_EXECUTOR_URL and SCRUM_GRAPH_DATASET_ID are needed: the sentences are matched against the graph');
  const client = createGraphClient({ baseUrl: url, expectedDatasetId: ds, timeoutMs: 120_000, label: 'question-load' });
  const read = async (sparql, what) => { const r = await client.query(sparql); if (!r.ok) fail(`${what} could not be read: ${r.reason}`, 1); return r.rows; };

  const statements = statementsOfRows(await read(statementsQuery(), 'the statement claims'));
  // --source keeps the load to one document: a sentence it shares with a loaded document then does not reach that one
  const readInAll = [...new Set(statements.map((s) => s.source))].sort();
  let only = null;
  if (opt('--source')) {
    const want = opt('--source');
    const hits = readInAll.filter((src) => src.startsWith(want) || src.slice(src.lastIndexOf('/') + 1).startsWith(want));
    if (!hits.length) fail(`--source ${want}: no document read in has that IRI or id`);
    if (hits.length > 1) fail(`--source ${want}: more than one document starts that way (${hits.length}); give more of it`);
    only = hits[0];
  }
  let plan; try { plan = planQuestionLoads({ sentences, questions, statements }); } catch (e) { fail(e.message); }
  const elsewhere = only ? plan.loads.filter((l) => l.source !== only).map((l) => ({ source: l.source, questions: l.questions.reduce((n, e) => n + e.ask.length, 0) })) : [];
  if (only) plan = { ...plan, loads: plan.loads.filter((l) => l.source === only) };
  const live = new Map(); // source → Map run → live question claims
  for (const r of await read(questionLoadsLiveQuery(), 'the loaded questions')) {
    const src = r.src?.value; if (!src) continue;
    if (!live.has(src)) live.set(src, new Map());
    live.get(src).set(r.run?.value ?? null, Number(r.n?.value));
  }
  const finished = new Map(doorQuestionLoadsOfRows(await read(doorQuestionLoadsQuery(), 'the finished loads')).map((l) => [l.run, l]));
  const stamp = at ?? new Date().toISOString();

  const documents = [];
  for (const load of plan.loads) {
    const run = questionRunFor(load);
    const parents = await readParents({ client, parents: load.questions.map((e) => e.parent) });
    const { prepared, dropped } = fitLoad({ load, parents, run, actor, at: stamp, chunk });
    const runs = live.get(load.source) ?? new Map();
    const others = [...runs.keys()].filter((r) => r !== run);
    const mine = runs.get(run) ?? 0;
    const n = prepared.ok ? prepared.assertions.length : 0;
    const status = others.length ? 'other-load'
      : !prepared.ok ? 'nothing-to-write'
        : mine && finished.get(run)?.total === mine && mine === n ? 'loaded'
          : mine ? 'resume' : 'new';
    documents.push({ source: load.source, status, run, sentences: prepared.ok ? prepared.counts.parents : 0, questions: n, dropped,
      ...(others.length ? { otherRuns: others, undo: others.length === 1 ? undoCommand(others[0], actor) : others.map((r) => undoCommand(r, actor)) } : {}), prepared });
  }
  const loadedSources = new Set([...documents.map((d) => d.source), ...[...finished.values()].map((l) => l.src)]);
  const readIn = readInAll;
  const withoutQuestions = readIn.filter((s) => !loadedSources.has(s));
  const toIndex = documents.filter((d) => d.status === 'new' || d.status === 'resume').reduce((n, d) => n + d.questions, 0);
  const batches = Math.ceil(toIndex / DOOR_FILL_BATCH);
  const report = (extra) => ({
    ...extra,
    documents: documents.map(({ prepared, ...d }) => d),
    ...(only ? { source: only, leftOut: elsewhere } : {}),
    unattached: plan.unattached,
    documentsWithoutQuestions: withoutQuestions,
    ...(withoutQuestions.length ? { notice: `${withoutQuestions.length} of ${readIn.length} documents read in would have no questions: the question list stays off until each has a finished load` } : {}),
    totals: { documents: documents.length, questions: documents.reduce((n, d) => n + d.questions, 0), dropped: documents.reduce((n, d) => n + d.dropped.length, 0),
      unattachedSentences: plan.unattached.length, unattachedQuestions: plan.unattached.reduce((n, u) => n + u.questions.length, 0) },
    indexing: { questions: toIndex, batches, pace: `${DOOR_FILL_BATCH} a batch, ${DOOR_FILL_PAUSE_MS / 1000} s between`,
      estimate: `about ${Math.round(batches * (DOOR_FILL_PAUSE_MS + 2000) / 60000)} min of embedder time at the door's pace (2 s a batch assumed): an estimate, not a measurement; the question list stays off until it is done`,
      ...(batches > DOOR_FILL_MAX_BATCHES ? { warning: `${batches} batches is more than one fill's ${DOOR_FILL_MAX_BATCHES}: indexing finishes over more than one fill` } : {}) },
  });

  if (!WRITE) { console.log(JSON.stringify(report({ dryRun: true, at: at ?? null }), null, 1)); return; }
  if (documents.some((d) => d.status === 'other-load')) {
    console.log(JSON.stringify(report({ dryRun: false, ok: false, refused: 'a document already has questions from another input; nothing was written' }), null, 1));
    throw new ExitError(1);
  }
  let failed = false;
  for (const d of documents) {
    if (failed) { d.outcome = 'NOT-REACHED'; continue; }
    if (d.status !== 'new' && d.status !== 'resume') { d.outcome = d.status === 'loaded' ? 'ALREADY-LOADED' : 'SKIPPED'; continue; }
    try {
      const r = await applyQuestions({ client, prepared: d.prepared, at, chunk });
      d.outcome = r.ok ? 'APPLIED' : (r.outcome ?? 'FAILED');
      if (!r.ok) { d.reason = r.reason ?? r.refusal ?? null; failed = true; }
    } catch (e) { d.outcome = 'FAILED'; d.reason = e.message; failed = true; }
  }
  console.log(JSON.stringify(report({ dryRun: false, ok: !failed, at }), null, 1));
  if (failed) throw new ExitError(1);
}

main().catch((e) => { if (e instanceof ExitError) { process.exitCode = e.code; return; } console.error(`question-load: ${e?.stack ?? e}`); process.exitCode = 1; });
