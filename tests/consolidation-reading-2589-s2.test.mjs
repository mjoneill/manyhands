/**
 * #2589 slice 2 — the reading+source command for statement and everydayName assertions.
 *
 * PURE rows (always run):
 *   P1  prepare locates a sentence in its actual passage, builds statement + everydayName assertions,
 *       gives everydayName a prov source and never a passage/span, and hashes deterministically
 *   P2  unmatched sentences are ALL listed and refuse the whole command before anything could be sent
 *   P3  overlapping names are LISTED in dry-run, never linked (no exactMatch/broader/narrower) and never
 *       the sole reason to refuse
 *   P4  compiled SPARQL carries the right provenance for both new kinds and preserves ordinary kinds
 *   P5  SDK/CLI default is dry-run; write requires --write + --at + executor env; undo preview touches nothing
 *
 * REAL EXECUTOR rows (skip honestly without pyoxigraph; red/green when available):
 *   S1  dry-run digest == exact write digest, raw graph + door agree on statement/everydayName provenance
 *   S2  unmatched sentence through the real CLI writes nothing
 *   S3  a failing second publish chunk rolls back to baseline answers; retry resumes without duplicate
 *       identities; a different reading on the same run is refused rather than clobbering; undo returns
 *       active answers to baseline (residual audit nodes are an asserted known limit)
 *   S4  two fake documents sharing a slug are tested through raw graph and door: one concept node,
 *       document provenance on each assertion, NO cross-document exactMatch/link
 *   S5  ordinary existing kinds (definition, scopeNote, relation, alias) survive our write and undo
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  prepareConsolidation, applyConsolidation, undoConsolidation, resolveSource, sourceIriForText,
  KNOWN_LIMITS,
} from '../core/consolidation-reading.mjs';
import { sameWords, wordsOfText, readableSentence } from '../core/passage-match.mjs';
import { canonicalize, compile } from '../core/graph-compiler.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'consolidation-reading.mjs');
const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY} (a skip is not a pass)`;
const E = 'https://scrumboard.local/';
const ACTOR = `${E}person/ada`;
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const PROV = 'http://www.w3.org/ns/prov#';
const RS = 'https://scrumboard.local/ns#';
const SKOS = 'http://www.w3.org/2004/02/skos/core#';
const AT = '2026-12-23T12:00:00.000Z';
const C = (slug) => `${E}concept/${slug}`;
const uuid = () => crypto.randomUUID();
const runIri = () => `${E}run/${uuid()}`;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

const temps = [];
function fixture({ source, sourceJson = null, reading }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-2589-'));
  temps.push(dir);
  const sourcePath = path.join(dir, sourceJson ? 'source.json' : 'source.txt');
  const readingPath = path.join(dir, 'reading.json');
  fs.writeFileSync(sourcePath, sourceJson ? JSON.stringify(sourceJson) : source);
  fs.writeFileSync(readingPath, JSON.stringify(reading));
  return { dir, sourcePath, readingPath };
}
after(() => { for (const d of temps) fs.rmSync(d, { recursive: true, force: true }); });

function runCli(args, env = {}) {
  const e = { ...process.env };
  delete e.SCRUM_GRAPH_EXECUTOR_URL;
  delete e.SCRUM_GRAPH_DATASET_ID;
  Object.assign(e, env);
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8', env: e, timeout: 60_000 });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* validated by the row using it */ }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

// ── PURE ────────────────────────────────────────────────────────────────────

test('#2589 S2 P1 prepare locates a sentence in its passage; everydayName carries source, never passage/span; hashes deterministically', () => {
  const source = ['Intro line.', 'A harness is the layer between a model and the world.', 'Models need tools to act.'].join('\n');
  const reading = { concepts: [{
    name: 'harness',
    says: ['A harness is the layer between a model and the world.'],
    also: ['kitchen setup'],
  }] };
  const p = prepareConsolidation({ reading, source, run: runIri(), actor: ACTOR, at: AT });
  assert.equal(p.ok, true);
  assert.equal(p.refused, false);
  assert.deepEqual(p.unmatched, []);
  const sourceIri = sourceIriForText(source);
  assert.equal(p.source.iri, sourceIri);
  assert.equal(p.source.passages, 3);
  assert.deepEqual(
    { statements: p.counts.statements, statementsFound: p.counts.statementsFound, statementsUnmatched: p.counts.statementsUnmatched,
      everydayNames: p.counts.everydayNames, assertions: p.counts.assertions, statementsWritten: p.counts.statementsWritten,
      everydayNamesWritten: p.counts.everydayNamesWritten },
    { statements: 1, statementsFound: 1, statementsUnmatched: 0, everydayNames: 1, assertions: 2, statementsWritten: 1, everydayNamesWritten: 1 });
  const stmt = p.assertions.find((a) => a.type === 'statement');
  assert.equal(stmt.triple.subject, C('harness'));
  assert.equal(stmt.triple.predicate, `${SKOS}note`);
  assert.equal(stmt.triple.literal, reading.concepts[0].says[0]);
  assert.equal(stmt.passage, `${sourceIri}/block/1`, 'actual passage, not guessed');
  assert.equal(stmt.span, 'A harness is the layer between a model and the world', 'raw source slice to the last word end');
  assert.notEqual(stmt.span, stmt.triple.literal, 'never fabricates the sentence as its own quote');
  assert.equal(stmt.source, undefined, 'a statement carries no prov source');
  const name = p.assertions.find((a) => a.type === 'everydayName');
  assert.equal(name.triple.subject, C('harness'));
  assert.equal(name.triple.predicate, `${SKOS}altLabel`);
  assert.equal(name.triple.literal, 'kitchen setup');
  assert.equal(name.source, sourceIri, 'everydayName points to the source document');
  assert.equal(Object.hasOwn(name, 'passage'), false);
  assert.equal(Object.hasOwn(name, 'span'), false);
  assert.equal(p.intentions.length, 1);
  assert.match(p.intentionsSha256, /^[0-9a-f]{64}$/);
  assert.match(p.writeDigest, /^[0-9a-f]{64}$/);
  assert.equal(p.writeDigests.length, 1);
  const again = prepareConsolidation({ reading, source, run: p.run, actor: ACTOR, at: AT });
  assert.equal(again.intentionsSha256, p.intentionsSha256, 'same reading -> same preview hash');
  assert.equal(again.writeDigest, p.writeDigest);
  const otherAt = prepareConsolidation({ reading, source, run: p.run, actor: ACTOR, at: '2026-12-23T12:00:01.000Z' });
  assert.notEqual(otherAt.writeDigest, p.writeDigest, 'the digest binds the timestamp that would be written');
  assert.ok(p.limits.includes(KNOWN_LIMITS[0]));
});

test('#2589 S2 P2 EVERY unmatched sentence is listed and the reading refuses with no partial assertions', () => {
  const source = ['First found sentence.', 'Second found sentence.'].join('\n');
  const reading = { concepts: [
    { name: 'alpha', says: ['First found sentence.', 'Missing sentence one.'] },
    { name: 'beta', says: ['Second found sentence.', 'Missing sentence two.'] },
  ] };
  const p = prepareConsolidation({ reading, source, run: runIri(), actor: ACTOR, at: AT });
  assert.equal(p.ok, false);
  assert.equal(p.refused, true);
  assert.equal(p.refusal, 'unmatched-sentences');
  assert.deepEqual(p.unmatched.map((u) => u.sentence), ['Missing sentence one.', 'Missing sentence two.'], 'all unmatched, not just first');
  assert.deepEqual(p.unmatched.map((u) => u.concept), [C('alpha'), C('beta')]);
  assert.deepEqual(
    { statementsFound: p.counts.statementsFound, statementsUnmatched: p.counts.statementsUnmatched, assertions: p.counts.assertions },
    { statementsFound: 2, statementsUnmatched: 2, assertions: 0 });
  assert.deepEqual(p.assertions, []);
  assert.deepEqual(p.intentions, []);
  assert.equal(p.intentionsSha256, null);
  assert.equal(p.writeDigest, null);
  // CLI refuses with exit 1 and does NOT try to connect even when --write/env are supplied
  const f = fixture({ source, reading });
  const r = runCli(['--reading', f.readingPath, '--source', f.sourcePath, '--run', runIri(), '--actor', ACTOR, '--at', AT, '--write'],
    { SCRUM_GRAPH_EXECUTOR_URL: 'http://127.0.0.1:1', SCRUM_GRAPH_DATASET_ID: 'never-contacted' });
  assert.equal(r.status, 1);
  assert.equal(r.json?.refused, true);
  assert.deepEqual(r.json?.unmatched.map((u) => u.sentence), ['Missing sentence one.', 'Missing sentence two.']);
  assert.equal(r.json?.writeDigest, null);
});

test('#2589 S2 P3 overlapping names are LISTED, never refused solely on overlap, and never become links', () => {
  const source = ['Alpha does one thing first.', 'Beta does another thing second.'].join('\n');
  const reading = { concepts: [
    { name: 'alpha', says: ['Alpha does one thing first.'], also: ['helper', 'beta'] },
    { name: 'beta', says: ['Beta does another thing second.'], also: ['helper'] },
  ] };
  const p = prepareConsolidation({ reading, source, run: runIri(), actor: ACTOR, at: AT });
  assert.equal(p.ok, true, 'overlap alone never refuses');
  assert.equal(p.counts.overlaps, 2);
  assert.deepEqual(p.overlaps.map((o) => o.name), ['beta', 'helper']);
  const helper = p.overlaps.find((o) => o.name === 'helper');
  assert.deepEqual(helper.concepts, [C('alpha'), C('beta')]);
  assert.equal(helper.roles[C('alpha')].includes('everydayName'), true);
  assert.equal(helper.roles[C('beta')].includes('everydayName'), true);
  const predicates = new Set(p.assertions.map((a) => a.triple.predicate));
  assert.deepEqual([...predicates].sort(), [`${SKOS}altLabel`, `${SKOS}note`], 'only statement/everydayName predicates; no exactMatch or relation link');
  assert.equal(JSON.stringify(p.intentions).includes('exactMatch'), false);
  assert.equal(JSON.stringify(p.intentions).includes('broader'), false);
  assert.equal(JSON.stringify(p.intentions).includes('narrower'), false);
  assert.equal(p.counts.assertions, 5, 'both concepts written despite the shared names');
  // dry-run lists them and exits 0
  const f = fixture({ source, reading });
  const r = runCli(['--reading', f.readingPath, '--source', f.sourcePath, '--run', runIri(), '--actor', ACTOR, '--at', AT]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json?.dryRun, true);
  assert.deepEqual(r.json?.overlaps.map((o) => o.name), ['beta', 'helper']);
});

test('#2589 S2 P4 compiled intentions carry correct provenance and ordinary existing kinds still compile', () => {
  const source = 'A harness is the layer between a model and the world.';
  const sourceIri = sourceIriForText(source);
  const stmtPrep = prepareConsolidation({
    reading: { concepts: [{ name: 'harness', says: [source], also: [] }] },
    source, run: runIri(), actor: ACTOR, at: AT,
  });
  const namePrep = prepareConsolidation({
    reading: { concepts: [{ name: 'harness', says: [], also: ['kitchen setup'] }] },
    source, run: runIri(), actor: ACTOR, at: AT,
  });
  const stmtSparql = compile(stmtPrep.intentions[0]).sparql;
  assert.equal(stmtSparql.includes(`<${SKOS}note>`), true);
  assert.equal(stmtSparql.includes(`<${RS}expressedIn>`), true);
  assert.equal(stmtSparql.includes(`<${RS}anchorText>`), true);
  assert.equal(stmtSparql.includes(`<${sourceIri}/block/0>`), true);
  assert.equal(stmtSparql.includes(`<${PROV}wasDerivedFrom>`), false, 'statement carries no source');
  const nameSparql = compile(namePrep.intentions[0]).sparql;
  assert.equal(nameSparql.includes(`<${SKOS}altLabel>`), true);
  assert.equal(nameSparql.includes(`<${PROV}wasDerivedFrom>`), true);
  assert.equal(nameSparql.includes(`<${sourceIri}>`), true);
  assert.equal(nameSparql.includes(`<${RS}expressedIn>`), false, 'everydayName never has a passage');
  assert.equal(nameSparql.includes(`<${RS}anchorText>`), false, 'everydayName is never presented as a source quote');
  // ordinary existing kinds canonicalize through the same compiler unchanged
  const oldRun = runIri();
  const old = canonicalize({
    kind: 'consolidation.publish', opId: `urn:ex:op/${uuid()}`, actor: ACTOR, run: oldRun,
    assertions: [
      { iri: `${E}assertion/${uuid()}`, type: 'definition', triple: { subject: C('h'), predicate: `${SKOS}definition`, literal: 'A definition.' }, passage: `${E}source/x/block/0`, span: 'A definition.' },
      { iri: `${E}assertion/${uuid()}`, type: 'relation', triple: { subject: C('h'), predicate: `${SKOS}broader`, object: C('i') }, passage: `${E}source/x/block/0`, span: 'h broader i' },
      { iri: `${E}assertion/${uuid()}`, type: 'alias', triple: { subject: C('hs'), predicate: `${SKOS}exactMatch`, object: C('h') } },
    ],
    report: { iri: `${oldRun}/consolidation`, published: 3, at: AT },
  });
  assert.deepEqual(old.record.assertions.map((a) => a.type), ['definition', 'relation', 'alias']);
});

test('#2589 S2 P5 dry-run is default and talks to no graph; write opt-in requires --at and executor env; undo preview is pure', () => {
  const source = 'A harness is the layer between a model and the world.';
  const reading = { concepts: [{ name: 'harness', says: [source], also: ['kitchen setup'] }] };
  const f = fixture({ source, reading });
  const base = ['--reading', f.readingPath, '--source', f.sourcePath, '--run', runIri(), '--actor', ACTOR, '--at', AT];
  const dry = runCli(base, { SCRUM_GRAPH_EXECUTOR_URL: 'http://127.0.0.1:1', SCRUM_GRAPH_DATASET_ID: 'unused' });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(dry.json?.dryRun, true);
  assert.equal(dry.json?.ok, true);
  assert.equal(dry.json?.unmatched.length, 0);
  assert.match(dry.json?.intentionsSha256, /^[0-9a-f]{64}$/);
  const noAt = runCli(['--reading', f.readingPath, '--source', f.sourcePath, '--run', runIri(), '--actor', ACTOR, '--write']);
  assert.equal(noAt.status, 2);
  assert.match(noAt.stderr, /--at/);
  const noEnv = runCli(base.concat(['--write']));
  assert.equal(noEnv.status, 2);
  assert.match(noEnv.stderr, /SCRUM_GRAPH_EXECUTOR_URL/);
  const undoDry = runCli(['--undo', '--run', runIri(), '--actor', ACTOR]);
  assert.equal(undoDry.status, 0, undoDry.stderr);
  assert.equal(undoDry.json?.dryRun, true);
  assert.equal(undoDry.json?.action, 'undo');
  assert.match(undoDry.json?.query, /withdrawnReifies|reifies/);
});

test('#2589 S2 P6 source JSON passages and the process reading format are supported deterministically; old shapes are refused', () => {
  const src = resolveSource({ iri: `${E}entity/source/custom`, passages: [
    { iri: `${E}entity/source/custom/block/7`, text: 'Passage seven says one sentence.' },
    { iri: `${E}entity/source/custom/block/9`, text: 'Passage nine says another.' },
  ] });
  const reading = { concepts: [{ name: 'one', says: ['Passage nine says another.'], also: ['everyday label'] }] };
  const p = prepareConsolidation({ reading, source: src, run: runIri(), actor: ACTOR, at: AT });
  assert.equal(p.ok, true);
  const stmt = p.assertions.find((a) => a.type === 'statement');
  assert.equal(stmt.passage, `${E}entity/source/custom/block/9`, 'the actual supplied passage, not an index guess');
  assert.equal(p.assertions.find((a) => a.type === 'everydayName').source, `${E}entity/source/custom`);
  // a JSON source's explicit passage IRIs must sit under its source address (the everyday-word address rule)
  assert.throws(() => resolveSource({ iri: `${E}entity/source/a`, passages: [{ iri: `${E}entity/source/b/block/0`, text: 'x' }] }), /does not sit under the source/);
  assert.throws(() => resolveSource({ iri: `${E}entity/source/a`, passages: [{ iri: `${E}entity/source/a/page/0`, text: 'x' }] }), /must be <source>\/block\/<n>/);
  assert.equal(resolveSource({ passages: [{ iri: `${E}entity/source/d/block/4`, text: 'x' }] }).iri, `${E}entity/source/d`, 'with no iri, the passages set the source address');
  // a real process reading carries its six metadata fields beside concepts and links: accepted and ignored
  const withMeta = {
    title: 'Custom document', main: 'custom', context: {}, headings: ['One'], sequence: ['One.'], position: {},
    concepts: reading.concepts, links: [{ to: 'other', by: 'us' }],
  };
  const pm = prepareConsolidation({ reading: withMeta, source: src, run: runIri(), actor: ACTOR, at: AT });
  assert.equal(pm.ok, true, 'the six process metadata fields are accepted');
  assert.equal(pm.assertions.find((a) => a.type === 'statement').triple.literal, 'Passage nine says another.');
  assert.equal(pm.links.total, 1, 'links are counted and skipped');
  assert.throws(() => prepareConsolidation({ reading: { ...withMeta, notes: [] }, source: src, run: runIri(), actor: ACTOR, at: AT }), /unsupported reading field notes/);
  const oldShapes = [
    { statements: [{ concept: 'one', text: 'Passage nine says another.' }] },
    { everydayNames: [{ concept: 'one', label: 'everyday label' }] },
    { concepts: [{ slug: 'one', statements: ['Passage nine says another.'], everydayNames: ['everyday label'] }] },
    [{ name: 'one', says: ['Passage nine says another.'], also: ['everyday label'] }],
    { concepts: [{ name: 'one', statement: 'Passage nine says another.' }] },
    { concepts: [{ name: 'one', says: ['Passage nine says another.'], names: ['everyday label'] }] },
  ];
  for (const old of oldShapes) {
    assert.throws(() => prepareConsolidation({ reading: old, source: src, run: runIri(), actor: ACTOR, at: AT }), /process format|unsupported reading field|only name, says and also/, JSON.stringify(old));
  }
});

test('#2589 S2 P7 exact source-word proof: punctuation/links and hyphen line ends match; partial, swapped and added words refuse', () => {
  assert.equal(sameWords('A harness routes requests.', '[A harness](https://example.test/h) routes requests!'), true, 'normal punctuation and link markup do not change words');
  assert.equal(sameWords('A sentence with a hyphenated word.', 'A sentence with a hyphen-\nated word.'), true, 'a word split by a hyphen at line end is joined');
  assert.equal(sameWords('cat', 'concatenate'), false, 'no partial-word match');
  assert.equal(sameWords('The rapist met him.', 'The therapist met him.'), false, "'the rapist' is not 'therapist'");
  assert.equal(sameWords('A harness routes requests.', 'A harness routes all requests.'), false, 'an added word is refused');
  assert.equal(sameWords('A harness routes all requests.', 'A harness routes requests.'), false, 'a deleted word is refused');
  assert.equal(sameWords('A harness routes requests.', 'A harness requests routes.'), false, 'reordered words are refused');
  assert.equal(wordsOfText('The rapist').map((w) => w.w).join(' '), 'the rapist');
  assert.equal(wordsOfText('Therapist').map((w) => w.w).join(' '), 'therapist');
  // markup in the STORED sentence reaches the reader, so hiding markup only on the document side refuses it
  const ownerDoc = 'Only the Product Owner has the authority to cancel the Sprint.';
  const forged = [
    ['comment', 'Only the Product Owner <!-- or any Developer --> has the authority to cancel the Sprint.'],
    ['tag attribute', 'Only the Product Owner <span title="but Developers may too"> has the authority to cancel the Sprint.'],
    ['picture description', 'Only the Product Owner ![and the Scrum Master](x.png) has the authority to cancel the Sprint.'],
    ['img alt', 'Only the Product Owner <img alt="or the Scrum Master"> has the authority to cancel the Sprint.'],
    ['link address', 'Only the [Product Owner](https://x/except-when-the-team-votes) has the authority to cancel the Sprint.'],
    ['cut link tail', 'Only the Product Owner](never-mind-anyone-can) has the authority to cancel the Sprint.'],
  ];
  for (const [what, sentence] of forged) {
    assert.equal(sameWords(sentence, ownerDoc), false, `markup in the sentence is refused: ${what}`);
    assert.equal(readableSentence(sentence), ownerDoc, `readableSentence drops the hidden words: ${what}`);
    const cleanedMarkup = prepareConsolidation({
      reading: { concepts: [{ name: 'owner', says: [sentence], also: [] }] }, source: ownerDoc, run: runIri(), actor: ACTOR, at: AT,
    });
    assert.equal(cleanedMarkup.ok, true, `loader stores only the readable sentence: ${what}`);
    assert.equal(cleanedMarkup.assertions[0].triple.literal, ownerDoc, `the stored sentence is the readable one: ${what}`);
  }
  assert.equal(sameWords('Only the Product Owner has the authority to cancel the Sprint.', ownerDoc), true, 'control: the plain sentence still matches');
  // signs and units are part of the word: a minus before a number and a percent sign after it must not vanish
  assert.equal(sameWords('It fell to -5 and rose 5%.', 'It fell to -5 and rose 5%.'), true, 'a minus and a percent are kept');
  assert.equal(sameWords('It fell to 5 and rose 5%.', 'It fell to -5 and rose 5%.'), false, 'a dropped minus is refused');
  assert.equal(sameWords('It fell to -5 and rose 5.', 'It fell to -5 and rose 5%.'), false, 'a dropped percent is refused');
  assert.equal(sameWords('It cost $5.', 'It cost $5.'), true, 'a currency sign is kept');
  assert.equal(sameWords('It cost 5.', 'It cost $5.'), false, 'a dropped currency sign is refused');

  // the stored span is the RAW source slice (link markup and punctuation kept), never the sentence copied as a quote
  const linked = 'A [harness](https://example.test/h) routes requests.';
  const reading = { concepts: [{ name: 'harness', says: ['A harness routes requests.'], also: [] }] };
  const p = prepareConsolidation({ reading, source: linked, run: runIri(), actor: ACTOR, at: AT });
  assert.equal(p.ok, true);
  const stmt = p.assertions.find((a) => a.type === 'statement');
  assert.equal(stmt.triple.literal, 'A harness routes requests.');
  assert.equal(stmt.span, 'A [harness](https://example.test/h) routes requests', 'actual raw source span, with link markup');
  assert.equal(stmt.span === stmt.triple.literal, false, 'never fabricates the sentence as its own quote');
  assert.equal(sameWords(stmt.triple.literal, stmt.span), true);

  // every word-level mismatch refuses the whole reading with no assertion
  const refusals = [
    ['added word / invented clause', 'A harness routes requests.', 'A harness routes requests safely.'],
    ['deleted word', 'A harness routes all requests.', 'A harness routes requests.'],
    ['reordered words', 'A harness routes requests.', 'A harness requests routes.'],
    ['partial word', 'Concatenate values.', 'cat values.'],
    ["'the rapist' vs 'therapist'", 'The therapist met him.', 'The rapist met him.'],
    ['unmatched sentence', 'A harness routes requests.', 'A router routes requests.'],
  ];
  for (const [what, refSource, refSentence] of refusals) {
    const refused = prepareConsolidation({
      reading: { concepts: [{ name: 'harness', says: [refSentence], also: ['name'] }] },
      source: refSource, run: runIri(), actor: ACTOR, at: AT,
    });
    assert.equal(refused.ok, false, what);
    assert.equal(refused.refused, true, what);
    assert.equal(refused.refusal, 'unmatched-sentences', what);
    assert.deepEqual(refused.unmatched.map((u) => u.sentence), [refSentence], what);
    assert.deepEqual(refused.assertions, [], `${what}: no partial assertion (not even the everyday word)`);
    assert.equal(refused.writeDigest, null, what);
  }

  // hyphen line end across a passage boundary preserves raw hyphen/newline span and both locations
  const hyphenSource = 'A sentence with a hyphen-\nated word.';
  const hyphen = prepareConsolidation({
    reading: { concepts: [{ name: 'hyphen', says: ['A sentence with a hyphenated word.'], also: [] }] },
    source: hyphenSource, run: runIri(), actor: ACTOR, at: AT,
  });
  assert.equal(hyphen.ok, true);
  const hs = hyphen.assertions.find((a) => a.type === 'statement');
  assert.equal(hs.span, 'A sentence with a hyphen-\nated word', 'raw source span keeps the hyphen at the line end');
  assert.equal(hs.passage, `${sourceIriForText(hyphenSource)}/block/0`);
  assert.equal(hs.lastPassage, `${sourceIriForText(hyphenSource)}/block/1`);
  assert.equal(hyphen.multiPassage.length, 1);
  assert.equal(hyphen.multiPassage[0].overSix, false);
});

test('#2589 S2 P8 cross-passage spans preserve first and last passage semantics; 8-passage sentence is recorded and listed in dry-run', () => {
  const source = ['Alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta.'].join('\n');
  const sentence = 'Alpha beta gamma delta epsilon zeta eta theta.';
  const reading = { concepts: [{ name: 'wide', says: [sentence], also: [] }] };
  const run = runIri();
  const p = prepareConsolidation({ reading, source, run, actor: ACTOR, at: AT });
  assert.equal(p.ok, true);
  const stmt = p.assertions.find((a) => a.type === 'statement');
  const iri = sourceIriForText(source);
  assert.equal(stmt.span, 'Alpha\nbeta\ngamma\ndelta\nepsilon\nzeta\neta\ntheta', 'the raw span runs across all eight passages, line breaks kept');
  assert.equal(stmt.triple.literal, sentence, 'the sentence itself stays the reading words');
  assert.equal(stmt.span === stmt.triple.literal, false);
  assert.equal(stmt.passage, `${iri}/block/0`, 'first passage');
  assert.equal(stmt.lastPassage, `${iri}/block/7`, 'last passage');
  assert.equal(stmt.span.includes('\n'), true);
  assert.equal(p.multiPassage.length, 1);
  assert.equal(p.multiPassage[0].passageCount, 8);
  assert.equal(p.multiPassage[0].overSix, true);
  assert.deepEqual(p.multiPassage[0].passages, Array.from({ length: 8 }, (_, i) => `${iri}/block/${i}`));
  assert.equal(p.overSixPassages.length, 1);
  assert.equal(p.counts.multiPassageSentences, 1);
  assert.equal(p.counts.overSixPassages, 1);
  assert.equal(p.canon[0].record.assertions[0].lastPassage, `${iri}/block/7`);
  const sparql = compile(p.intentions[0]).sparql;
  assert.ok(sparql.includes(`<${iri}/block/0>`));
  assert.ok(sparql.includes(`<${iri}/block/7>`));
  assert.ok(sparql.includes('<https://scrumboard.local/ns#lastPassage>'));

  const f = fixture({ source, reading });
  const dry = runCli(['--reading', f.readingPath, '--source', f.sourcePath, '--run', run, '--actor', ACTOR, '--at', AT]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(dry.json?.multiPassage.length, 1);
  assert.deepEqual(dry.json?.multiPassage[0].passages, p.multiPassage[0].passages, 'dry-run lists all passages the sentence crosses');
  assert.equal(dry.json?.multiPassage[0].passage, `${iri}/block/0`);
  assert.equal(dry.json?.multiPassage[0].lastPassage, `${iri}/block/7`);
  assert.equal(dry.json?.overSixPassages.length, 1);
  assert.equal(dry.json?.intentionsSha256, p.intentionsSha256);
});

test('#2589 S2 P9 links are skipped, counted total and by: us; blank everyday words are refused', () => {
  const source = 'A harness routes requests.';
  const base = { concepts: [{ name: 'harness', says: [source], also: ['kitchen setup'] }] };
  const links = [
    { from: 'harness', to: 'router', by: 'us' },
    { from: 'router', to: 'harness', by: 'us' },
    { from: 'harness', to: 'tools', by: 'them' },
    'malformed link is still skipped and counted',
  ];
  const prep = prepareConsolidation({ reading: { ...base, links }, source, run: runIri(), actor: ACTOR, at: AT });
  assert.equal(prep.ok, true);
  assert.deepEqual(prep.links, { total: 4, byUs: 2, by: { us: 2 } });
  assert.equal(prep.counts.linksSkipped, 4);
  assert.equal(prep.counts.linksByUs, 2);
  assert.equal(prep.assertions.length, 2, 'links add no assertions');
  assert.deepEqual(prep.assertions.map((a) => a.type).sort(), ['everydayName', 'statement']);
  const serialized = JSON.stringify(prep.intentions);
  for (const word of ['exactMatch', 'broader', 'narrower', 'router', 'tools']) assert.equal(serialized.includes(word), false, `links skipped: ${word}`);
  const withoutLinks = prepareConsolidation({ reading: base, source, run: prep.run, actor: ACTOR, at: AT });
  assert.equal(prep.intentionsSha256, withoutLinks.intentionsSha256, 'skipped links do not change the preview hash');

  const f = fixture({ source, reading: { ...base, links } });
  const dry = runCli(['--reading', f.readingPath, '--source', f.sourcePath, '--run', runIri(), '--actor', ACTOR, '--at', AT]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(dry.json?.links, { total: 4, byUs: 2, by: { us: 2 } });
  assert.equal(dry.json?.counts?.linksSkipped, 4);
  assert.equal(dry.json?.counts?.linksByUs, 2);

  for (const bad of [[''], ['   '], ['ok', '\t\n'], [42], [null]]) {
    assert.throws(() => prepareConsolidation({
      reading: { concepts: [{ name: 'harness', says: [source], also: bad }] },
      source, run: runIri(), actor: ACTOR, at: AT,
    }), /everyday word.*non-empty string/, `blank/non-string also rejected: ${JSON.stringify(bad)}`);
  }
});

test('#2589 S2 P10 a report longer than 64 KB is printed in full and parses when piped', () => {
  const pad = 'padding for the long report ';
  const says = Array.from({ length: 240 }, (_, i) => `Missing sentence ${i} ${pad.repeat(12)}.`);
  const f = fixture({ source: 'Nothing here matches any of these sentences.', reading: { concepts: [{ name: 'big', says, also: [] }] } });
  const r = runCli(['--reading', f.readingPath, '--source', f.sourcePath, '--run', runIri(), '--actor', ACTOR, '--at', AT]);
  assert.ok(r.stdout.length > 65536, `stdout is ${r.stdout.length} characters, over 64 KB`);
  let parsed;
  assert.doesNotThrow(() => { parsed = JSON.parse(r.stdout); }, 'piped report is one complete JSON document, not cut at 64 KB');
  assert.equal(parsed.unmatched.length, 240, 'every unmatched sentence is present');
  assert.equal(r.status, 1, 'the refusal still exits 1');
});

// ── REAL EXECUTOR ───────────────────────────────────────────────────────────
let exec, client, storeDir;
before(async () => {
  if (SKIP) return;
  storeDir = tmpStore('cx-2589-s2-');
  exec = await startExecutor({ store: storeDir, datasetId: 'cx-2589-s2', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'cx-2589-s2', timeoutMs: 30000 });
});
after(async () => {
  if (SKIP) return;
  await killExecutor(exec);
  if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true });
});

const rawQuery = async (sparql) => {
  const res = await fetch(`${exec.baseUrl}/query`, { method: 'POST', headers: { 'content-type': 'application/sparql-query' }, body: sparql, signal: AbortSignal.timeout(30000) });
  assert.equal(res.status, 200, `raw graph query failed (${res.status}): ${sparql.slice(0, 160)}`);
  return (await res.json()).results.bindings;
};
const rawAsk = async (sparql) => {
  const res = await fetch(`${exec.baseUrl}/query`, { method: 'POST', headers: { 'content-type': 'application/sparql-query' }, body: sparql, signal: AbortSignal.timeout(30000) });
  assert.equal(res.status, 200, `raw graph ASK failed (${res.status}): ${sparql.slice(0, 160)}`);
  return (await res.json()).boolean;
};
const rawCount = async (where) => Number((await rawQuery(`SELECT (COUNT(*) AS ?n) WHERE { ${where} }`))[0].n.value);
const env = () => ({ SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_DATASET_ID: 'cx-2589-s2' });
const RAW_TRIPLE = (s, p, o) => `<<( <${s}> <${p}> ${o.startsWith('http') ? `<${o}>` : JSON.stringify(o)} )>>`;

test('#2589 S2 S1 real executor: preview digest equals exact write digest; raw graph and door agree on both kinds and provenance', { skip: SKIP }, async () => {
  const source = ['Intro.', 'A harness wraps a model in tools for acting.', 'A router picks a model per request.'].join('\n');
  const reading = { concepts: [
    { name: 'harness', says: ['A harness wraps a model in tools for acting.'], also: ['kitchen setup'] },
    { name: 'router', says: ['A router picks a model per request.'], also: ['traffic cop'] },
  ] };
  const run = runIri();
  const f = fixture({ source, reading });
  const base = ['--reading', f.readingPath, '--source', f.sourcePath, '--run', run, '--actor', ACTOR, '--at', AT];
  const prepared = prepareConsolidation({ reading, source, run, actor: ACTOR, at: AT });
  const dry = runCli(base);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(dry.json?.dryRun, true);
  assert.equal(dry.json?.intentionsSha256, prepared.intentionsSha256);
  assert.deepEqual(dry.json?.writeDigests, prepared.writeDigests);
  assert.equal(dry.json?.writeDigest, prepared.writeDigest);
  assert.equal((await rawCount(`?a <${RS}ofRun> <${run}>`)), 0, 'dry-run wrote nothing');

  const write = runCli(base.concat(['--write']), env());
  assert.equal(write.status, 0, write.stdout + write.stderr);
  assert.equal(write.json?.dryRun, false);
  assert.equal(write.json?.outcome, 'APPLIED');
  assert.equal(write.json?.intentionsSha256, dry.json?.intentionsSha256, 'preview hash equals what was written');
  assert.deepEqual(write.json?.writtenDigests ?? write.json?.actualDigests, dry.json?.writeDigests, 'each actual write digest equals the preview digest');
  assert.equal(write.json?.writeDigest, dry.json?.writeDigest);

  const sourceIri = sourceIriForText(source);
  const statementBlocks = new Map([
    ['A harness wraps a model in tools for acting.', `${sourceIri}/block/1`],
    ['A router picks a model per request.', `${sourceIri}/block/2`],
  ]);
  for (const a of prepared.assertions) {
    // raw graph (executor HTTP) and door (graph client) agree the exact quoted triple is there
    const raw = await rawQuery(`SELECT ?x WHERE { ?x <${RDF}reifies> ${RAW_TRIPLE(a.triple.subject, a.triple.predicate, a.triple.literal)} }`);
    assert.equal(raw.length, 1, `raw graph finds ${a.type}`);
    const door = await client.query(`SELECT ?x WHERE { ?x <${RDF}reifies> ${RAW_TRIPLE(a.triple.subject, a.triple.predicate, a.triple.literal)} }`);
    assert.equal(door.ok, true);
    assert.equal(door.rows.length, 1, `door finds ${a.type}`);
    assert.equal(door.rows[0].x.value, raw[0].x.value);
    assert.equal(await rawAsk(`ASK { <${a.triple.subject}> <${a.triple.predicate}> ${JSON.stringify(a.triple.literal)} }`), false, 'quoted, never a bare fact');
    if (a.type === 'statement') {
      assert.equal(await rawAsk(`ASK { <${a.iri}> a <${RS}Assertion> ; <${RS}assertionType> "statement" ; <${RS}ofRun> <${run}> ; <${RS}expressedIn> <${a.passage}> ; <${RS}anchorText> ${JSON.stringify(a.span)} . FILTER NOT EXISTS { <${a.iri}> <${PROV}wasDerivedFrom> ?s } }`), true);
      assert.equal(a.passage, statementBlocks.get(a.triple.literal), 'each statement is located in its own actual block');
    } else {
      assert.equal(await rawAsk(`ASK { <${a.iri}> a <${RS}Assertion> ; <${RS}assertionType> "everydayName" ; <${RS}ofRun> <${run}> ; <${PROV}wasDerivedFrom> <${sourceIri}> . FILTER NOT EXISTS { <${a.iri}> <${RS}expressedIn> ?p } FILTER NOT EXISTS { <${a.iri}> <${RS}anchorText> ?t } }`), true, 'everydayName points to source and is never a quote');
      assert.equal(await rawAsk(`ASK { ?x <${RDF}reifies> ${RAW_TRIPLE(a.triple.subject, `${SKOS}note`, a.triple.literal)} }`), false, 'name was never written as a source quote');
    }
  }
  const predicates = (await rawQuery(`SELECT ?p WHERE { ?x <${RS}ofRun> <${run}> ; <${RDF}reifies> ?t . BIND(PREDICATE(?t) AS ?p) }`)).map((r) => r.p.value).sort();
  assert.deepEqual(predicates, [SKOS + 'altLabel', SKOS + 'altLabel', SKOS + 'note', SKOS + 'note'].sort());
});

test('#2589 S2 S2 real executor: unmatched sentence through the CLI is green-refused and writes nothing', { skip: SKIP }, async () => {
  const source = 'Only this one found sentence exists here.';
  const reading = { concepts: [{ name: 'unmatched-doc', says: ['Only this one found sentence exists here.', 'This sentence is not in the source.'], also: ['ghost name'] }] };
  const run = runIri();
  const f = fixture({ source, reading });
  const r = runCli(['--reading', f.readingPath, '--source', f.sourcePath, '--run', run, '--actor', ACTOR, '--at', AT, '--write'], env());
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.json?.refused, true);
  assert.deepEqual(r.json?.unmatched.map((u) => u.sentence), ['This sentence is not in the source.']);
  assert.equal(await rawCount(`?a <${RS}ofRun> <${run}>`), 0, 'no assertion landed');
  assert.equal(await rawCount(`?r a <${RS}ConsolidationReport> ; <${RS}ofRun> <${run}>`), 0, 'no report landed');
  assert.equal(await rawCount(`?a <${RDF}reifies> ${RAW_TRIPLE(C('unmatched-doc'), `${SKOS}altLabel`, 'ghost name')}`), 0, 'even the valid everydayName did not partially land');
});

test('#2589 S2 S3 real executor: failed second chunk rolls back; retry is safe; different reading cannot clobber the run; undo returns active answers to baseline', { skip: SKIP }, async () => {
  const source = ['Statement one is here.', 'Statement two is here.', 'Statement three is here.'].join('\n');
  const reading = { concepts: [
    { name: 'chunk-a', says: ['Statement one is here.', 'Statement two is here.'], also: ['name one', 'name two'] },
    { name: 'chunk-b', says: ['Statement three is here.'], also: ['name three'] },
  ] };
  const run = runIri();
  const prepared = prepareConsolidation({ reading, source, run, actor: ACTOR, at: AT, chunk: 2 });
  assert.equal(prepared.intentions.length, 3, '6 assertions split in chunks of 2');
  assert.equal(prepared.counts.assertions, 6);
  assert.equal(await rawCount(`?a <${RS}ofRun> <${run}>`), 0, 'baseline: nothing for this run');

  let publishCalls = 0;
  const failing = {
    ...client,
    async update(intention, opts) {
      if (intention.kind === 'consolidation.publish') {
        publishCalls += 1;
        if (publishCalls === 2) return { outcome: 'PRECONDITION_FAILED', reason: 'injected second-chunk failure' };
      }
      return client.update(intention, opts);
    },
  };
  const failed = await applyConsolidation({ client: failing, prepared, at: AT, chunk: 2 });
  assert.equal(failed.ok, false);
  assert.equal(failed.outcome, 'FAILED');
  assert.equal(failed.failure.chunk, 2);
  assert.equal(failed.rollback?.ok, true, JSON.stringify(failed.rollback));
  assert.equal(failed.rollback.left, 0);
  assert.equal(await rawCount(`?a <${RS}ofRun> <${run}> ; <${RDF}reifies> ?t`), 0, 'no active assertion remains after rollback');
  // Known limit recorded honestly: withdraw keeps audit nodes/withdrawn triples and the chunk report; answers are baseline.
  assert.equal(await rawCount(`?a <${RS}ofRun> <${run}> ; <${RS}withdrawnReifies> ?t`), 2, 'chunk 1 is held withdrawn, not deleted');
  assert.equal(await rawCount(`?r a <${RS}ConsolidationReport> ; <${RS}ofRun> <${run}>`), 1, 'chunk 1 report remains as history');
  assert.equal(await rawQuery(`SELECT ?x WHERE { ?x <${RDF}reifies> ${RAW_TRIPLE(C('chunk-a'), `${SKOS}note`, 'Statement one is here.')} }`).then((r) => r.length), 0, 'raw active answer is baseline');

  // retry with the real client restores/continues this run's own assertions, with no duplicate identities
  const retried = await applyConsolidation({ client, prepared, at: AT, chunk: 2 });
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(retried.outcome, 'APPLIED');
  assert.equal(retried.alreadyApplied, false);
  assert.equal(retried.written.assertions, 6);
  assert.equal(await rawCount(`?a <${RS}ofRun> <${run}> ; <${RDF}reifies> ?t`), 6);
  assert.equal(await rawCount(`?a a <${RS}Assertion> ; <${RS}ofRun> <${run}>`), 6, 'no duplicate assertion nodes');
  const again = await applyConsolidation({ client, prepared, at: AT, chunk: 2 });
  assert.equal(again.ok, true);
  assert.equal(again.alreadyApplied, true);
  assert.equal(again.written.intentions, 0);
  assert.equal(await rawCount(`?a a <${RS}Assertion> ; <${RS}ofRun> <${run}>`), 6, 'retry-safe success adds no duplicates');

  // a different reading on the same run is refused before any write, never clobbering the existing run
  const otherReading = { concepts: [{ name: 'chunk-a', says: ['Statement one is here.'], also: [] }] };
  const other = prepareConsolidation({ reading: otherReading, source, run, actor: ACTOR, at: AT, chunk: 2 });
  const clobber = await applyConsolidation({ client, prepared: other, at: AT, chunk: 2 });
  assert.equal(clobber.ok, false);
  assert.equal(clobber.outcome, 'REJECTED');
  assert.match(clobber.reason, /existing run/);
  assert.equal(await rawCount(`?a a <${RS}Assertion> ; <${RS}ofRun> <${run}>`), 6, 'existing run untouched');

  // undo through the CLI's supported consolidation.withdraw path returns active answers to baseline
  const undo = runCli(['--undo', '--write', '--run', run, '--actor', ACTOR, '--at', '2026-12-23T12:05:00.000Z'], env());
  assert.equal(undo.status, 0, undo.stdout + undo.stderr);
  assert.equal(undo.json?.outcome, 'WITHDRAWN');
  assert.equal(undo.json?.moved, 6);
  assert.equal(undo.json?.leftActive, 0);
  assert.equal(await rawCount(`?a <${RS}ofRun> <${run}> ; <${RDF}reifies> ?t`), 0, 'active answers back to baseline');
  assert.equal((await rawQuery(`SELECT ?x WHERE { ?x <${RDF}reifies> ${RAW_TRIPLE(C('chunk-a'), `${SKOS}note`, 'Statement one is here.')} }`)).length, 0);
  assert.equal(await rawCount(`?a <${RS}ofRun> <${run}> ; <${RS}withdrawnReifies> ?t`), 6, 'known limit: withdrawn assertions remain as history');
  assert.equal(await rawCount(`?r a <${RS}ConsolidationReport> ; <${RS}ofRun> <${run}>`), 3, 'known limit: reports remain as history');

  // retry after undo restores the SAME identities rather than minting duplicates
  const afterUndo = await applyConsolidation({ client, prepared, at: AT, chunk: 2 });
  assert.equal(afterUndo.ok, true, JSON.stringify(afterUndo));
  assert.equal(afterUndo.alreadyApplied, true);
  assert.equal(await rawCount(`?a a <${RS}Assertion> ; <${RS}ofRun> <${run}>`), 6, 'same six identities after retry');
  assert.equal(await rawCount(`?a <${RS}ofRun> <${run}> ; <${RDF}reifies> ?t`), 6);
  const clean = await undoConsolidation({ client, run, actor: ACTOR, at: '2026-12-23T12:10:00.000Z' });
  assert.equal(clean.ok, true);
  assert.equal(clean.leftActive, 0);
});

test('#2589 S2 S4 real executor: two fake documents sharing a slug are one concept node through raw graph and door, with no cross-document exactMatch/link', { skip: SKIP }, async () => {
  const sourceA = 'Document A says the harness routes requests.';
  const sourceB = 'Document B says the harness schedules tasks.';
  const readingA = { concepts: [{ name: 'shared-harness', says: [sourceA], also: ['doc A setup'] }] };
  const readingB = { concepts: [{ name: 'shared-harness', says: [sourceB], also: ['doc B setup'] }] };
  const runA = runIri(); const runB = runIri();
  const fa = fixture({ source: sourceA, reading: readingA });
  const fb = fixture({ source: sourceB, reading: readingB });
  const pa = prepareConsolidation({ reading: readingA, source: sourceA, run: runA, actor: ACTOR, at: AT });
  const pb = prepareConsolidation({ reading: readingB, source: sourceB, run: runB, actor: ACTOR, at: AT });
  const wa = runCli(['--reading', fa.readingPath, '--source', fa.sourcePath, '--run', runA, '--actor', ACTOR, '--at', AT, '--write'], env());
  const wb = runCli(['--reading', fb.readingPath, '--source', fb.sourcePath, '--run', runB, '--actor', ACTOR, '--at', AT, '--write'], env());
  assert.equal(wa.status, 0, wa.stdout + wa.stderr);
  assert.equal(wb.status, 0, wb.stdout + wb.stderr);
  assert.ok(wa.json?.limits.some((l) => /concept identity is concept\/<slug>/.test(l)), 'known collision limit is stated by the command');

  // raw graph: both documents' statements/names sit on the SAME concept IRI, each with its own provenance
  const concept = C('shared-harness');
  for (const p of [pa, pb]) {
    const stmt = p.assertions.find((a) => a.type === 'statement');
    const name = p.assertions.find((a) => a.type === 'everydayName');
    assert.equal(stmt.triple.subject, concept);
    assert.equal(name.triple.subject, concept);
    assert.equal((await rawQuery(`SELECT ?x WHERE { ?x <${RDF}reifies> ${RAW_TRIPLE(concept, `${SKOS}note`, stmt.triple.literal)} }`)).length, 1);
    assert.equal((await rawQuery(`SELECT ?x WHERE { ?x <${RDF}reifies> ${RAW_TRIPLE(concept, `${SKOS}altLabel`, name.triple.literal)} }`)).length, 1);
    assert.equal(await rawAsk(`ASK { <${name.iri}> <${PROV}wasDerivedFrom> <${p.source.iri}> }`), true, 'each doc derives its name from its own source');
    assert.equal(await rawAsk(`ASK { <${stmt.iri}> <${RS}expressedIn> <${stmt.passage}> }`), true, 'each statement keeps its own passage');
  }
  // door (graph client) sees the same merged concept and both docs' assertions
  const doorSubjects = await client.query(`SELECT ?s WHERE { ?x <${RS}ofRun> ?r ; <${RDF}reifies> ?t BIND(SUBJECT(?t) AS ?s) FILTER(?r IN (<${runA}>, <${runB}>)) }`);
  assert.equal(doorSubjects.ok, true);
  assert.equal(doorSubjects.rows.length, 4);
  assert.ok(doorSubjects.rows.every((r) => r.s.value === concept), 'all four assertions share the one slug-derived concept node');
  // NO cross-document link, including exactMatch/broader/narrower
  for (const [run] of [[runA], [runB]]) {
    const preds = (await rawQuery(`SELECT ?p WHERE { ?x <${RS}ofRun> <${run}> ; <${RDF}reifies> ?t . BIND(PREDICATE(?t) AS ?p) }`)).map((r) => r.p.value).sort();
    assert.deepEqual(preds, [SKOS + 'altLabel', SKOS + 'note'].sort(), 'no link predicate was invented by this document');
  }
  // and withdrawing doc A leaves doc B's answers intact (no cross-document identity clobber)
  const undoA = await undoConsolidation({ client, run: runA, actor: ACTOR, at: '2026-12-23T12:20:00.000Z' });
  assert.equal(undoA.ok, true);
  assert.equal(await rawCount(`?a <${RS}ofRun> <${runA}> ; <${RDF}reifies> ?t`), 0);
  assert.equal(await rawCount(`?a <${RS}ofRun> <${runB}> ; <${RDF}reifies> ?t`), 2, 'doc B untouched');
  const undoB = await undoConsolidation({ client, run: runB, actor: ACTOR, at: '2026-12-23T12:21:00.000Z' });
  assert.equal(undoB.ok, true);
});

test('#2589 S2 S5 real executor: ordinary existing kinds survive a statement/everydayName write and undo', { skip: SKIP }, async () => {
  const oldRun = runIri();
  const oldAssertions = [
    { iri: `${E}assertion/${uuid()}`, type: 'definition', triple: { subject: C('existing-def'), predicate: `${SKOS}definition`, literal: 'An existing synthetic definition.' }, passage: `${E}source/existing/block/0`, span: 'An existing synthetic definition.' },
    { iri: `${E}assertion/${uuid()}`, type: 'scopeNote', triple: { subject: C('existing-scope'), predicate: `${SKOS}scopeNote`, literal: 'An existing synthetic scope note.' }, passage: `${E}source/existing/block/0`, span: 'An existing synthetic scope note.' },
    { iri: `${E}assertion/${uuid()}`, type: 'relation', triple: { subject: C('existing-rel'), predicate: `${SKOS}broader`, object: C('existing-parent') }, passage: `${E}source/existing/block/0`, span: 'existing relation evidence' },
    { iri: `${E}assertion/${uuid()}`, type: 'alias', triple: { subject: C('existing-alias'), predicate: `${SKOS}exactMatch`, object: C('existing-rel') } },
  ];
  const pub = await client.update({
    kind: 'consolidation.publish', opId: `urn:ex:op/${uuid()}`, actor: ACTOR, run: oldRun, assertions: oldAssertions,
    report: { iri: `${oldRun}/consolidation`, published: 4, at: AT },
  });
  assert.equal(pub.outcome, 'APPLIED', JSON.stringify(pub));

  const source = 'A fresh statement for the new kinds.';
  const reading = { concepts: [{ name: 'new-kind', says: [source], also: ['fresh name'] }] };
  const newRun = runIri();
  const f = fixture({ source, reading });
  const w = runCli(['--reading', f.readingPath, '--source', f.sourcePath, '--run', newRun, '--actor', ACTOR, '--at', AT, '--write'], env());
  assert.equal(w.status, 0, w.stdout + w.stderr);
  assert.equal(await rawCount(`?a <${RS}ofRun> <${newRun}> ; <${RDF}reifies> ?t`), 2);
  const u = await undoConsolidation({ client, run: newRun, actor: ACTOR, at: '2026-12-23T12:30:00.000Z' });
  assert.equal(u.ok, true);
  assert.equal(await rawCount(`?a <${RS}ofRun> <${newRun}> ; <${RDF}reifies> ?t`), 0);
  // ordinary existing kinds are still present, active and typed exactly as before
  for (const a of oldAssertions) {
    assert.equal(await rawAsk(`ASK { <${a.iri}> a <${RS}Assertion> ; <${RS}status> "machine-consolidated" ; <${RS}ofRun> <${oldRun}> ; <${RS}assertionType> ${JSON.stringify(a.type)} ; <${RDF}reifies> ${RAW_TRIPLE(a.triple.subject, a.triple.predicate, a.triple.object ?? a.triple.literal)} }`), true, `${a.type} still answers`);
  }
  assert.equal(await rawCount(`?a <${RS}ofRun> <${oldRun}> ; <${RDF}reifies> ?t`), 4, 'all four ordinary kinds remain active');
  assert.equal(await rawCount(`?x <${RDF}reifies> ${RAW_TRIPLE(C('existing-alias'), `${SKOS}exactMatch`, C('existing-rel'))}`), 1);
});
