/**
 * #746 — the verdict ledger's own controls.
 *
 * THE PROMISE THIS FILE EXISTS TO PIN: the first red verdict survives isolation
 * triage and every later green rerun. That is not a property of a data
 * structure, it is a property of a SEQUENCE — red, then green, then look — so
 * the central test performs the sequence rather than asserting a shape.
 *
 * The motivating measurement (2026-08-09):
 *
 *   09:17  full suite   771 tests, 1 failed — #291/#303-1
 *   09:18  isolation    commons-e2e 15/15
 *   09:19  full rerun   771/771
 *   09:21  full rerun   771/771
 *
 * ⇒ "the only surviving record of the red is this card, because I typed it here
 *   by hand." The rerun is the standard response to a suspected flake AND the
 *   thing that destroys the evidence.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isAttributable, readLedger, readVerdicts, summarize,
} from '../scripts/verdict-ledger.mjs';

const run = promisify(execFile);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** A fixture repo shaped like ours: scripts/ + tests/, no git, no server. */
function universe(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger746-'));
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.mkdirSync(path.join(dir, 'tests'));
  for (const name of ['run-tests.sh', 'run-test-files.mjs', 'verdict-ledger.mjs', 'suite-tmp.mjs', 'proc-env-owned.py', 'host-guard.mjs', 'suite-lock.mjs']) {   // #1672/#1588 — runner imports suite-tmp and host-guard, and full runs take the launch gate
    fs.copyFileSync(path.join(ROOT, 'scripts', name), path.join(dir, 'scripts', name));
  }
  fs.mkdirSync(path.join(dir, 'core'), { recursive: true }); fs.copyFileSync(path.join(ROOT, 'core', 'is-main.mjs'), path.join(dir, 'core', 'is-main.mjs'));   // #1588 — suite-lock.mjs imports it (#2539)
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, 'tests', name), body);
  }
  return { dir, ledger: path.join(dir, 'ledger.jsonl') };
}

/** Commit the fixture, so its runs are attributable and enter the denominator. */
function commitUniverse(dir) {
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args],
    { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
  git('init', '-q');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ledger.jsonl\n');
  git('add', '-A');
  git('commit', '-qm', 'fixture');
}

const GREEN = 'import { test } from "node:test"; test("g", () => {});\n';
const RED = 'import { test } from "node:test"; import a from "node:assert/strict";'
  + ' test("r", () => a.equal(1, 2));\n';

const LOCK_SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger746-lock-'));
const LOAD_PROBE = path.join(LOCK_SCRATCH, 'load');
fs.writeFileSync(LOAD_PROBE, '0');
const HOURS_FILE = path.join(LOCK_SCRATCH, 'test-hours.json');
fs.writeFileSync(HOURS_FILE, JSON.stringify({ weekdays: { start: '21:00', end: '07:00' }, weekends: 'any' }));
after(() => fs.rmSync(LOCK_SCRATCH, { recursive: true, force: true }));

function baseEnv(ledger, extra = {}) {
  const env = {
    ...process.env, SCRUM_VERDICT_LEDGER: ledger, ...extra,
    // #1588 slice 1 — hermetic launch gate for fixture runs, never the real lock/hours/host load.
    RUN_TESTS_SUITE_LOCK_DIR: path.join(LOCK_SCRATCH, 'suite-lock'),
    RUN_TESTS_NOW: '2026-12-19T12:00:00',
    RUN_TESTS_HOURS_FILE: HOURS_FILE,
    RUN_TESTS_LOAD_PROBE: LOAD_PROBE,
    RUN_TESTS_LOAD_CEILING: '100',
  };
  for (const k of Object.keys(env)) if (k.startsWith('NODE_TEST')) delete env[k];
  delete env.NODE_OPTIONS;
  delete env.RUN_TESTS_SUITE_LOCK_RUN_ID;
  delete env.RUN_TESTS_SUITE_LOCK_TOKEN;
  delete env.RUN_TESTS_SUITE_TOKEN;
  delete env.RUN_TESTS_FORCE_HOURS;
  delete env.RUN_TESTS_HOURS_FILE;
  env.RUN_TESTS_HOURS_FILE = HOURS_FILE;
  return env;
}

async function suite({ dir, ledger }, args = [], extraEnv = {}) {
  try {
    await run('sh', [path.join(dir, 'scripts', 'run-tests.sh'), ...args], { env: baseEnv(ledger, extraEnv) });
  } catch { /* red runs exit nonzero; the verdict is the ledger's business here */ }
  return readVerdicts(ledger);
}

test('#746 a full run records one verdict naming the failing file', async () => {
  const u = universe({ 'a-green.test.mjs': GREEN, 'b-red.test.mjs': RED });
  const entries = await suite(u);

  assert.equal(entries.length, 1, `exactly one event per run: ${JSON.stringify(entries)}`);
  assert.equal(entries[0].scope, 'full');
  assert.equal(entries[0].verdict, 'red');
  assert.deepEqual(entries[0].failed, ['tests/b-red.test.mjs'],
    'the failing FILE is the datum — a count alone cannot be attributed to anything');
  assert.equal(entries[0].fileCount, 2);
});

test('#746 a subset run records NOTHING — a subset is not a verdict about the suite', async () => {
  const u = universe({ 'a-green.test.mjs': GREEN, 'b-red.test.mjs': RED });
  const entries = await suite(u, ['tests/b-red.test.mjs']);
  assert.deepEqual(entries, [], 'a named-file run must not enter the trend');
});

/**
 * ⚠️ THE HOLE REVIEW NAMED BEFORE IT SHIPPED. `run-tests-helper.test.mjs` runs
 * this same script INSIDE the suite, so a full run's environment is inherited by
 * its fixture invocations — and those fixtures are deliberately red. "Don't set
 * it on the subset path" is not the same statement as "it is absent"; only an
 * explicit `unset` makes them the same.
 *
 * Without the unset this test fails and the live ledger fills with
 * `deliberate-red.test.mjs` — the counter's first act would be to libel a file
 * for doing exactly its job.
 */
test('#746 an INHERITED full-run env does not leak into a subset run', async () => {
  const u = universe({ 'a-green.test.mjs': GREEN, 'b-red.test.mjs': RED });
  const entries = await suite(u, ['tests/b-red.test.mjs'], {
    RUN_TESTS_LEDGER: 'full',            // as if a parent full run exported it
    RUN_TESTS_RUN_ID: 'parent-run-id',
  });
  assert.deepEqual(entries, [],
    'the subset path must UNSET the gate, not merely decline to set it');
});

/**
 * THE CARD'S PROMISE, performed rather than asserted. The exact sequence:
 * red, then triage-green, then green again — and the red must still be there.
 */
test('#746 a green rerun does not erase the red that preceded it', async () => {
  const u = universe({ 'a-green.test.mjs': GREEN, 'flaky.test.mjs': RED });
  commitUniverse(u.dir);

  const afterRed = await suite(u);
  assert.equal(afterRed.at(-1).verdict, 'red', 'setup: the first run must be red');

  // "Pass this time", the way a flake does on a rerun. Committed, so all three
  // runs stay attributable and the denominator means what it says.
  fs.writeFileSync(path.join(u.dir, 'tests', 'flaky.test.mjs'), GREEN);
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-aqm', 'pass'],
    { cwd: u.dir, stdio: ['ignore', 'pipe', 'ignore'] });
  await suite(u);
  const entries = await suite(u);

  assert.equal(entries.length, 3, 'three runs, three immutable events');
  assert.equal(entries[0].verdict, 'red', 'THE PROMISE: the first red is still on record');
  assert.deepEqual(entries[0].failed, ['tests/flaky.test.mjs'],
    'and it still names the file — this is the fact two green reruns destroyed');
  assert.deepEqual(entries.slice(1).map((e) => e.verdict), ['green', 'green']);

  const summary = summarize(entries);
  assert.equal(summary.recordedRuns, 3);
  assert.deepEqual(summary.files, [{ file: 'tests/flaky.test.mjs', count: 1, ofRecordedRuns: 3 }],
    'red in 1 of 3 RECORDED runs — the denominator is recorded runs, never runs');
});

test('#746 the isolation rerun appends its own event linked to the parent, never an edit', async () => {
  const u = universe({ 'a-green.test.mjs': GREEN, 'b-red.test.mjs': RED });
  const first = await suite(u, [], { RUN_TESTS_RUN_ID: 'run-one' });
  assert.equal(first.length, 1);

  // The watcher's isolation rerun: a SUBSET that opts in explicitly, because it
  // is the event that turns a red into a flake.
  try {
    await run(process.execPath, [path.join(u.dir, 'scripts', 'run-test-files.mjs'), 'tests/b-red.test.mjs'], {
      cwd: u.dir,
      env: baseEnv(u.ledger, { RUN_TESTS_LEDGER: 'isolation', RUN_TESTS_PARENT_RUN_ID: 'run-one' }),
    });
  } catch { /* still red in isolation */ }

  const entries = readVerdicts(u.ledger);
  assert.equal(entries.length, 2, 'two events — the first is never rewritten');
  assert.deepEqual(entries[0], first[0], 'the original event is byte-identical afterwards');
  assert.equal(entries[1].scope, 'isolation');
  assert.equal(entries[1].parentRunId, 'run-one', 'the link is carried, not parsed out of output');
  assert.notEqual(entries[1].runId, 'run-one', 'the child mints its own id');
});

test('#746 isolation events are excluded from the run denominator', async () => {
  // A rerun is not another run of the suite; counting it would inflate the
  // denominator with exactly the events that follow a red, making flakes look
  // rarer the more carefully they were triaged.
  const clean = { startCommit: 'aaaaaaa', startDirty: false, endCommit: 'aaaaaaa', endDirty: false };
  const entries = [
    { scope: 'full', verdict: 'red', failed: ['tests/x.test.mjs'], ...clean },
    { scope: 'isolation', verdict: 'green', failed: [], ...clean },
    { scope: 'full', verdict: 'green', failed: [], ...clean },
  ];
  const summary = summarize(entries);
  assert.equal(summary.recordedRuns, 2, 'two full runs, not three events');
  assert.deepEqual(summary.files, [{ file: 'tests/x.test.mjs', count: 1, ofRecordedRuns: 2 }]);
});

test('#746 a dirty run is recorded but kept OUT of the clean denominator', () => {
  const clean = { startCommit: 'aaaaaaa', startDirty: false, endCommit: 'aaaaaaa', endDirty: false };
  const summary = summarize([
    { scope: 'full', verdict: 'red', failed: ['tests/x.test.mjs'], ...clean },
    { scope: 'full', verdict: 'red', failed: ['tests/x.test.mjs'], ...clean, startDirty: true },
  ]);
  assert.equal(summary.recordedRuns, 1, 'only the attributable run counts');
  assert.equal(summary.unattributableRuns, 1, 'but the other is still recorded and reported');
  assert.deepEqual(summary.files, [{ file: 'tests/x.test.mjs', count: 1, ofRecordedRuns: 1 }],
    'a dirty red must not inflate a file\'s count against a clean denominator');
});

/**
 * A ledger that can fail a suite run would be a worse defect than the silence it
 * replaces: the verdict must never depend on whether a directory was writable.
 */
/**
 * ⚠️ A failed write must be LOUD as well as harmless. The first version asserted
 * only that the suite stayed green — which a ledger that silently wrote nothing
 * also satisfies. "No record, no diagnostic, confident green" is precisely the
 * silence this card exists to remove, and the instrument had recreated it
 * pointing at itself. Non-interference is necessary; visibility is the property.
 */
test('#746 a FAILED ledger write is announced, and still does not change the verdict', async () => {
  const u = universe({ 'a-green.test.mjs': GREEN });
  const blocked = path.join(u.dir, 'nope');
  fs.writeFileSync(blocked, 'I am a file, not a directory');

  const { stdout } = await run('sh', [path.join(u.dir, 'scripts', 'run-tests.sh')], {
    env: baseEnv(path.join(blocked, 'ledger.jsonl')),
  });
  assert.match(stdout, /WARNING: verdict ledger write FAILED/,
    'a write that did not happen must say so; otherwise the run reads as recorded');
  assert.match(stdout, /NOT recorded/, 'and it must say what the consequence is');
  assert.match(stdout, /# fail 0/, 'while the green run is still green and still reports');
  assert.equal(fs.readFileSync(blocked, 'utf8'), 'I am a file, not a directory',
    'and nothing was clobbered trying');
});

test('#746 a successful run says nothing about the ledger — the warning is not noise', async () => {
  // Anti-vacuity for the test above: if the warning printed unconditionally it
  // would match there and mean nothing.
  const u = universe({ 'a-green.test.mjs': GREEN });
  const { stdout } = await run('sh', [path.join(u.dir, 'scripts', 'run-tests.sh')], {
    env: baseEnv(u.ledger),
  });
  assert.doesNotMatch(stdout, /WARNING: verdict ledger/,
    'a warning that always fires cannot distinguish a failed write from a good one');
});

test('#746 malformed lines are REPORTED, and the valid ones are still read', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger746-bad-'));
  const ledger = path.join(dir, 'ledger.jsonl');
  const clean = { startCommit: 'aaaaaaa', startDirty: false, endCommit: 'aaaaaaa', endDirty: false };
  fs.writeFileSync(ledger, [
    'this line is not json',
    JSON.stringify({
      at: '2026-08-09T15:00:00.000Z', scope: 'full', verdict: 'red', failed: ['tests/x.test.mjs'], ...clean,
    }),
    '{"truncated":',
  ].join('\n') + '\n');

  const { entries, malformed } = readLedger(ledger);
  assert.equal(entries.length, 1, 'a damaged file must not cost the readable lines');
  assert.equal(malformed, 2, 'and the damage is counted, not swallowed');

  const { stdout } = await run(process.execPath, [path.join(ROOT, 'scripts', 'verdict-report.mjs')], {
    env: { ...process.env, SCRUM_VERDICT_LEDGER: ledger },
  });
  assert.match(stdout, /2 line\(s\) in the ledger could not be parsed/,
    'the reader must surface the damage before any count built on top of it');
  assert.match(stdout, /lower bound, not a measurement/, 'and say what that does to the number');
  assert.match(stdout, /red in\s+1 of 1 recorded runs/, 'while still reporting what it could read');
});

test('#746 a malformed-ONLY ledger never claims to hold nothing', async () => {
  // The exact input that produced "No recorded server-suite runs yet" while the
  // file held two lines. Fixing the unattributable case had not fixed the class.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger746-allbad-'));
  const ledger = path.join(dir, 'ledger.jsonl');
  fs.writeFileSync(ledger, 'not json\n{"also not\n');

  const { stdout } = await run(process.execPath, [path.join(ROOT, 'scripts', 'verdict-report.mjs')], {
    env: { ...process.env, SCRUM_VERDICT_LEDGER: ledger },
  });
  assert.match(stdout, /2 line\(s\) in the ledger could not be parsed/);
  assert.doesNotMatch(stdout, /The ledger is empty|No ledger file yet/,
    'a file with unreadable content is not an empty one, and must not be reported as one');
});

/**
 * ⚠️ EXCLUSION MUST NOT HIDE ITS OWN CONTENTS. Measured on the live ledger: one
 * red on record, all of it unattributable, and the reader said
 *
 *     13 recorded CLEAN COMPLETED server-suite run(s) — 0 red.
 *     ⚠️ 3 further completed run(s) recorded but NOT counted: the tree was dirty…
 *     No file has failed in any recorded clean completed run.
 *
 * Every sentence individually true; the composite answers "have we had any
 * reds?" with a confident no. The exclusion REASON was reported and the
 * exclusion's CONTENTS were not — which is the same rule one remove out, because
 * "No file has failed" is what a person reads and the qualifier is doing
 * load-bearing work the eye skips.
 */
test('#746 when EVERY red is unattributable, the reader still reveals reds exist', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger746-hidden-'));
  const ledger = path.join(dir, 'ledger.jsonl');
  const clean = { startCommit: 'aaaaaaa', startDirty: false, endCommit: 'aaaaaaa', endDirty: false };
  fs.writeFileSync(ledger, [
    JSON.stringify({ at: '2026-08-09T14:00:00.000Z', scope: 'full', verdict: 'green', failed: [], ...clean }),
    // the only red on record, and it is excluded from the count
    JSON.stringify({
      at: '2026-08-09T14:29:57.325Z', scope: 'full', verdict: 'red', failed: [], startCommit: null, startDirty: null, endCommit: null, endDirty: null,
    }),
  ].join('\n') + '\n');

  const { stdout } = await run(process.execPath, [path.join(ROOT, 'scripts', 'verdict-report.mjs')], {
    env: { ...process.env, SCRUM_VERDICT_LEDGER: ledger },
  });
  assert.match(stdout, /1 of them RED/,
    'a red that exists must be visible even when it cannot be counted');
  assert.match(stdout, /Excluded from the count, not from the record/,
    'and the distinction must be stated, because exclusion is not deletion');
});

test('#746 the uncounted line is informative when there is NO bad news either', async () => {
  // Anti-vacuity for the test above: a line that only appears when reds exist
  // teaches the reader nothing about the case where none do.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger746-nored-'));
  const ledger = path.join(dir, 'ledger.jsonl');
  fs.writeFileSync(ledger, `${JSON.stringify({
    at: '2026-08-09T14:00:00.000Z', scope: 'full', verdict: 'green', failed: [], startDirty: true,
  })}\n`);
  const { stdout } = await run(process.execPath, [path.join(ROOT, 'scripts', 'verdict-report.mjs')], {
    env: { ...process.env, SCRUM_VERDICT_LEDGER: ledger },
  });
  assert.match(stdout, /none of them red/, 'silence about reds is not the same as saying there are none');
});

/**
 * ⚠️ "Could not open" is not "does not exist". A directory at the ledger path
 * produced "No ledger file yet — nothing has been recorded", which aims the
 * reader at the hook when the answer is at the path. Only ENOENT supports the
 * missing claim.
 */
test('#746 an unreadable ledger reports the READ ERROR, not "missing" or "empty"', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger746-unreadable-'));
  const asDirectory = path.join(dir, 'ledger.jsonl');
  fs.mkdirSync(asDirectory);

  const { readError, missing } = readLedger(asDirectory);
  assert.equal(missing, false, 'the path exists — it is simply not a readable file');
  assert.ok(readError, `the error must be carried, got ${JSON.stringify(readError)}`);

  const { stdout } = await run(process.execPath, [path.join(ROOT, 'scripts', 'verdict-report.mjs')], {
    env: { ...process.env, SCRUM_VERDICT_LEDGER: asDirectory },
  });
  assert.match(stdout, /could not be READ/, 'the reader must say it could not read the file');
  assert.doesNotMatch(stdout, /No ledger file yet|The ledger is empty/,
    'and must not claim absence or emptiness for a path it simply could not open');
});

test('#746 a missing ledger and an empty one are different claims', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger746-missing-'));
  const absent = await run(process.execPath, [path.join(ROOT, 'scripts', 'verdict-report.mjs')], {
    env: { ...process.env, SCRUM_VERDICT_LEDGER: path.join(dir, 'nothing-here.jsonl') },
  });
  assert.match(absent.stdout, /No ledger file yet/, 'nothing has ever been written');

  const empty = path.join(dir, 'empty.jsonl');
  fs.writeFileSync(empty, '');
  const blank = await run(process.execPath, [path.join(ROOT, 'scripts', 'verdict-report.mjs')], {
    env: { ...process.env, SCRUM_VERDICT_LEDGER: empty },
  });
  assert.match(blank.stdout, /The ledger is empty/,
    'a file that exists and holds nothing is a different fact from no file at all');
});

test('#746 the reader states the TIMEOUT seam, not just the coverage boundary', async () => {
  // The dependency on #735 is load-bearing and invisible: timed-out runs are
  // absent here BECAUSE that alarm is loud. If it regresses, both instruments go
  // quiet together, so the seam is written where a reader meets the number.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger746-seam-'));
  const ledger = path.join(dir, 'ledger.jsonl');
  fs.writeFileSync(ledger, '');
  const { stdout } = await run(process.execPath, [path.join(ROOT, 'scripts', 'verdict-report.mjs')], {
    env: { ...process.env, SCRUM_VERDICT_LEDGER: ledger },
  });
  assert.match(stdout, /COMPLETED/, 'the denominator names completion, not merely recording');
  assert.match(stdout, /TIMED-OUT runs \(no event is written; #735's alarm owns those\)/,
    'and the seam is stated, so a regression in #735 is not silently a hole here too');
});

/**
 * A verdict about a commit and a verdict about somebody's half-applied work are
 * different objects, and nothing in a suite's output distinguishes them. A
 * steward measuring this repo mid-build got 771 tests / 11 failures, then 779 /
 * 0, minutes apart, and was one sentence from reporting the first as a defect.
 * The count moving is what gave it away — the runner said nothing.
 */
test('#746 provenance is sampled at BOTH boundaries and gates attributability', async () => {
  const u = universe({ 'a-green.test.mjs': GREEN });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args],
    { cwd: u.dir, stdio: ['ignore', 'pipe', 'ignore'] });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'fixture');

  const clean = (await suite(u)).at(-1);
  assert.equal(clean.startDirty, false, 'a committed tree is clean at the start');
  assert.equal(clean.endDirty, false, 'and at the end');
  assert.equal(clean.startCommit, clean.endCommit, 'the tree did not move under the run');
  assert.ok(isAttributable(clean), 'so the verdict is attributable to an exact tree');

  fs.writeFileSync(path.join(u.dir, 'tests', 'a-green.test.mjs'), `${GREEN}// edited\n`);
  const dirty = (await suite(u)).at(-1);
  assert.equal(dirty.startDirty, true, 'uncommitted work must be recorded, not silently absorbed');
  assert.equal(dirty.startCommit, clean.startCommit,
    'the SHA alone cannot tell these two apart — which is why dirty is recorded beside it');
  assert.equal(isAttributable(dirty), false, 'and it is NOT attributable to that SHA');
});

/**
 * ⚠️ The case a start-only check gets wrong. A tree that is clean when the run
 * begins and edited while it executes yields a verdict about neither state — and
 * a one-boundary check declares it attributable. This is not hypothetical: it is
 * the window a steward's 70-second run sat inside while this repo was being
 * edited continuously for eighteen minutes.
 */
test('#746 a tree that moves DURING the run is not attributable', () => {
  assert.equal(isAttributable({
    startCommit: 'aaaaaaa', startDirty: false, endCommit: 'bbbbbbb', endDirty: false,
  }), false, 'the commit changed under the run');
  assert.equal(isAttributable({
    startCommit: 'aaaaaaa', startDirty: false, endCommit: 'aaaaaaa', endDirty: true,
  }), false, 'clean at the start is not clean — a start-only check would pass this');
  assert.equal(isAttributable({
    startCommit: 'aaaaaaa', startDirty: false, endCommit: 'aaaaaaa', endDirty: false,
  }), true, 'ANTI-VACUITY: the attributable case must still be attributable');
});

test('#746 a non-git tree is unknown, and unknown is never clean', async () => {
  const u = universe({ 'a-green.test.mjs': GREEN });
  const entry = (await suite(u)).at(-1);
  assert.equal(entry.startDirty, null, 'unknown must not be reported as clean');
  assert.equal(entry.startCommit, null);
  assert.equal(isAttributable(entry), false, 'and it cannot enter the clean denominator');
});

/**
 * ⚠️ A reader that hides the record it exists to surface. Written to gate on the
 * ATTRIBUTABLE count, `verdict-report` printed "No recorded server-suite runs
 * yet" while sitting on three real events — so the first person to read it would
 * have concluded the hook was not firing and gone looking for a bug in the
 * runner. Found by running the reader against the live ledger instead of a
 * fixture; every fixture I had used happened to contain a clean run.
 */
test('#746 the reader never reports "no runs" while holding unattributable ones', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger746-report-'));
  const ledger = path.join(dir, 'ledger.jsonl');
  fs.writeFileSync(ledger, `${JSON.stringify({
    at: '2026-08-09T14:29:57.325Z',
    scope: 'full',
    verdict: 'red',
    failed: ['tests/x.test.mjs'],
    startCommit: 'aaaaaaa',
    startDirty: true,
    endCommit: 'aaaaaaa',
    endDirty: true,
  })}\n`);

  const { stdout } = await run(process.execPath, [path.join(ROOT, 'scripts', 'verdict-report.mjs')], {
    env: { ...process.env, SCRUM_VERDICT_LEDGER: ledger },
  });
  // Intent: it holds a run, so it must not claim emptiness, and must say what it
  // has and why that run is excluded. Re-derived when the denominator gained the
  // "completed" qualifier — the property is unchanged, the wording is not.
  assert.doesNotMatch(stdout, /The ledger is empty|No ledger file yet/,
    'the ledger holds a run; saying otherwise sends the reader hunting a hook that works');
  assert.match(stdout, /1 further completed run\(s\) recorded but NOT counted/,
    'it must say what it has and why the count excludes it');
});

test('#746 the reader states the boundary and never says a bare "runs"', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger746-words-'));
  const ledger = path.join(dir, 'ledger.jsonl');
  const clean = { startCommit: 'aaaaaaa', startDirty: false, endCommit: 'aaaaaaa', endDirty: false };
  fs.writeFileSync(ledger, `${JSON.stringify({
    at: '2026-08-09T15:00:00.000Z', scope: 'full', verdict: 'red', failed: ['tests/x.test.mjs'], ...clean,
  })}\n`);

  const { stdout } = await run(process.execPath, [path.join(ROOT, 'scripts', 'verdict-report.mjs')], {
    env: { ...process.env, SCRUM_VERDICT_LEDGER: ledger },
  });
  assert.match(stdout, /recorded CLEAN COMPLETED server-suite run/,
    'the denominator must name itself — "N runs" is a claim about a bigger world than the file describes');
  assert.match(stdout, /NOT covered: bare `node --test`/,
    'the coverage boundary is stated in the output, not only on the card');
  assert.match(stdout, /red in\s+1 of 1 recorded runs/, 'and the per-file count is against that denominator');
});

test('#746 ANTI-VACUITY: the fixture universe can actually write a ledger', async () => {
  // If the universe were mis-wired — a missing script, an unresolvable import —
  // every "records nothing" assertion above would pass for the wrong reason.
  const u = universe({ 'a-green.test.mjs': GREEN });
  const entries = await suite(u);
  assert.equal(entries.length, 1, 'the positive control must produce an event');
  assert.equal(entries[0].verdict, 'green');
});
