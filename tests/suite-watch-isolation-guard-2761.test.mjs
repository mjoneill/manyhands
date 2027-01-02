/**
 * #2761 — THE WATCHER'S SECOND LOOK ON A BUSY HOST. A red full run is checked by re-running its failing files on their own
 * (scripts/run-test-files.mjs, a subset). Every local run is now guarded, so on a busy host that second look is refused
 * or self-aborts: exit 75 and the guard's own line. That is not "still red, confirmed": the red still posts, naming its
 * files, but says it is NOT CONFIRMED because the host was busy, and the kept meta.json does not count it as surviving
 * isolation.
 *
 *   W1  second look refused by the guard: the red posts, names the file, says NOT CONFIRMED with the guard's line;
 *       meta.json: survivedIsolation null (neither survived nor a flake), isolationGuarded = the line
 *   W2  CONTROL: a second look that fails for real (exit 1) posts the red with no NOT CONFIRMED, survivedIsolation true
 *   W4  (#2848) the failure is in a file that is no test file by its name, so there is nothing to look at again: the red
 *       posts and says so. It used to start the second look with an empty list, which passed, and the red was dropped.
 *   W3  exit 75 with NO guard line is not the guard: no NOT CONFIRMED (an unknown non-zero is never waived)
 *
 * Fixture helpers are copied from tests/suite-watch-guard-abort-1799.test.mjs (the watch runs against fixture universes:
 * never the live state file, ledger or artifacts).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const run = promisify(execFile);
import { fileURLToPath } from 'node:url';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// the checkout whose watch is under test: this one, unless a mutation run points WATCH_REPO at a mutated copy
const REPO = () => path.resolve(process.env.WATCH_REPO || ROOT);
const WATCH = () => path.join(REPO(), 'scripts', 'suite-watch.mjs');
const REAL_TAP = path.join(ROOT, 'tests', 'fixtures', 'suite-watch-20261008-reduced.tap');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'sw2761-'));
// every fixture universe lives under SCRATCH, so one removal after the file's last row leaves nothing behind (CI fails a NEW tmp leak)
after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));
const LEDGER = path.join(SCRATCH, 'ledger.jsonl'); const ARTIFACTS = path.join(SCRATCH, 'artifacts');

// ---------- TAP synthesis (the shape of the real 10-08 artifact: `# file:` markers, `# Subtest:` lines, yaml blocks) -----------------------------------------
let N = 0; let DIR = '/nowhere';
const yaml = (extra = '', type = 'test', ind = '') => `${ind}  ---\n${ind}  duration_ms: 1.5\n${ind}  type: '${type}'\n${extra}${ind}  ...\n`;
const file = (rel) => `# file: ${rel} complete\n`;
const tOk = (title) => `# Subtest: ${title}\nok ${++N} - ${title}\n${yaml()}`;
const tSkip = (title, reason) => `# Subtest: ${title}\nok ${++N} - ${title} # SKIP ${reason}\n${yaml()}`;
const loc = (rel, ind = '', line = 10) => `${ind}  location: '${DIR}/${rel}:${line}:1'\n${ind}  failureType: 'testCodeFailure'\n${ind}  error: |-\n${ind}    boom\n${ind}  code: 'ERR_ASSERTION'\n`;
const tFail = (title, rel) => `# Subtest: ${title}\nnot ok ${++N} - ${title}\n${yaml(loc(rel))}`;
const tTodo = (title, rel, why = 'owed') => `# Subtest: ${title}\nnot ok ${++N} - ${title} # TODO ${why}\n${yaml(loc(rel))}`;
/** a describe() parent with one failing child: the parent's own row is a WRAPPER (failureType subtestsFailed) and must not be a second failure */
const tNestedFail = (suite, child, rel) => `# Subtest: ${suite}\n    # Subtest: ${child}\n    not ok 1 - ${child}\n${yaml(loc(rel, '    '), 'test', '    ')}    1..1\nnot ok ${++N} - ${suite}\n  ---\n  duration_ms: 2.5\n  type: 'suite'\n  location: '${DIR}/${rel}:3:1'\n  failureType: 'subtestsFailed'\n  error: '1 subtest failed'\n  ...\n`;
function tap(parts, { tests, pass, fail, skipped, todo }) {
  return `TAP version 13\n${parts.join('')}1..${tests}\n# tests ${tests}\n# suites 0\n# pass ${pass}\n# fail ${fail}\n# cancelled 0\n# skipped ${skipped}\n# todo ${todo}\n# duration_ms 1000\n`;
}
const UNAV = 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';

// ---------- the fixture universe + one tick ------------------------------------------------------------------------------------------------------------------
function universe({ isolationCode = 1, isolationScript = null, exclusions = null, required = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(SCRATCH, 'u-')); fs.mkdirSync(path.join(dir, 'tests')); fs.mkdirSync(path.join(dir, 'scripts')); DIR = dir;
  fs.writeFileSync(path.join(dir, 'scripts', 'run-tests.sh'), '#!/bin/sh\ncat "$FAKE_TAP"\nexit "${FAKE_CODE:-0}"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'scripts', 'run-test-files.mjs'), isolationScript ?? `process.exit(${isolationCode});\n`);
  fs.writeFileSync(path.join(dir, 'tests', 'green.test.mjs'), 'import { test } from "node:test"; test("g", () => {});\n');
  if (exclusions != null) fs.writeFileSync(path.join(dir, 'scripts', 'suite-watch-exclusions.json'), typeof exclusions === 'string' ? exclusions : JSON.stringify(exclusions));
  if (required !== false) fs.writeFileSync(path.join(dir, 'scripts', 'suite-watch-required.json'), typeof required === 'string' ? required : JSON.stringify(required));   // an explicit [] by default: every row but the manifest rows is about something else
  return { dir, state: path.join(dir, 'watch.state') };
}
async function tick(u, tapText, code) {
  const tapFile = path.join(u.dir, `fake-${Date.now()}-${Math.random().toString(36).slice(2)}.tap`); fs.writeFileSync(tapFile, tapText);
  const env = { ...process.env, SUITE_WATCH_REPO: u.dir, SUITE_WATCH_STATE: u.state, SUITE_WATCH_DRYRUN: '1', SUITE_WATCH_NO_CLONE: '1', SCRUM_VERDICT_LEDGER: LEDGER, SUITE_WATCH_ARTIFACTS: path.join(u.dir, 'artifacts'), FAKE_TAP: tapFile, FAKE_CODE: String(code),
    // #1588 slice 1 — hermetic local full-suite launch gate for fixture watches.
    RUN_TESTS_SUITE_LOCK_DIR: path.join(SCRATCH, 'suite-lock'), RUN_TESTS_NOW: '2026-12-19T12:00:00' };
  // a fixture run must see ONLY what it sets: a SUITE_WATCH_* variable inherited from the process running the suite (the nightly, or a verification run of the whole suite through the watch) would redirect
  // the fixture's state, coverage or manifests to the OUTER run's files. Found by exactly that: the first real executor-backed run failed T12 because SUITE_WATCH_COVERAGE leaked in.
  for (const k of Object.keys(env)) if (k.startsWith('NODE_TEST') || (k.startsWith('SUITE_WATCH_') && !['SUITE_WATCH_REPO', 'SUITE_WATCH_STATE', 'SUITE_WATCH_DRYRUN', 'SUITE_WATCH_NO_CLONE', 'SUITE_WATCH_ARTIFACTS'].includes(k))) delete env[k]; delete env.NODE_OPTIONS;
  delete env.RUN_TESTS_SUITE_LOCK_RUN_ID; delete env.RUN_TESTS_SUITE_LOCK_TOKEN; delete env.RUN_TESTS_SUITE_TOKEN; delete env.RUN_TESTS_FORCE_HOURS;
  const r = await run(process.execPath, [WATCH()], { env, maxBuffer: 64 * 1024 * 1024 }).catch((e) => e);
  const out = (r.stdout ?? '') + (r.stderr ?? '');
  const posts = [...out.matchAll(/DRYRUN would post: (.*)/g)].map((m) => m[1]);
  const vl = out.split('\n').filter((l) => /\sVERDICT\s/.test(l));
  const v = vl.length === 1 ? Object.fromEntries([...vl[0].matchAll(/(\w[\w-]*)=(\[[^\]]*\]|\S+)/g)].map((m) => [m[1], m[2]])) : null;
  const list = (s) => (s == null ? null : s.replace(/^\[|\]$/g, '').split(',').filter(Boolean));
  return { out, posts, verdictLines: vl, v, failing: list(v?.['failing-files']), todoFiles: list(v?.['todo-files']), code: r.code ?? 0, dir: u.dir };
}
const clean = (n) => ({ tests: n, pass: n, fail: 0, skipped: 0, todo: 0 });
const green = (t) => /suite green — silent/.test(t.out);
const artifactsWith = (pred) => (fs.existsSync(ARTIFACTS) ? fs.readdirSync(ARTIFACTS).map((d) => path.join(ARTIFACTS, d)) : []).filter((d) => fs.existsSync(path.join(d, 'meta.json'))).map((d) => ({ d, meta: JSON.parse(fs.readFileSync(path.join(d, 'meta.json'), 'utf8')) })).filter((x) => pred(x.meta));


const REFUSED_LINE = '# host guard: REFUSED to start: load 12.40 is over the ceiling 10 (provisional: the core count, until #1487 measures it); this host also serves production (#1588, #1487). Nothing was run. Try again when the host is quiet.';
const redTap = () => tap([file('tests/broken.test.mjs'), tFail('breaks', 'tests/broken.test.mjs'), file('tests/green.test.mjs'), tOk('g')], { tests: 2, pass: 1, fail: 1, skipped: 0, todo: 0 });
const metaOf = (u) => {
  const dir = path.join(u.dir, 'artifacts');
  const runs = fs.existsSync(dir) ? fs.readdirSync(dir).filter((d) => fs.existsSync(path.join(dir, d, 'meta.json'))) : [];
  assert.equal(runs.length, 1, 'one kept run');
  return JSON.parse(fs.readFileSync(path.join(dir, runs[0], 'meta.json'), 'utf8'));
};

test('#2761 W1 a second look REFUSED by the host guard: the red posts, unconfirmed, and says the host was busy', async () => {
  const u = universe({ isolationScript: `console.log(${JSON.stringify(REFUSED_LINE)}); process.exit(75);\n` });
  const t = await tick(u, redTap(), 1);
  assert.equal(t.posts.length, 1, t.out.slice(-1500));
  assert.match(t.posts[0], /suite watch: the FULL test suite is RED/);
  assert.match(t.posts[0], /tests\/broken\.test\.mjs/);
  assert.match(t.posts[0], /NOT CONFIRMED: the second look .* was stopped by the host guard because the host was busy — "host guard: REFUSED to start: load 12\.40/);
  // "fully": a second look stopped halfway may have seen the failure again, so the post claims only what is true either way
  assert.match(t.posts[0], /so this red has not been fully checked in isolation\./);
  const m = metaOf(u);
  assert.equal(m.survivedIsolation, null, 'a second look that never ran: not survived, and not a flake (false means that)');
  assert.equal(m.flake, false);
  assert.equal(m.isolationGuarded, REFUSED_LINE);
});

test('#2761 W2 CONTROL: a second look that fails for real posts the red with no NOT CONFIRMED', async () => {
  const u = universe({ isolationCode: 1 });
  const t = await tick(u, redTap(), 1);
  assert.equal(t.posts.length, 1, t.out.slice(-1500));
  assert.doesNotMatch(t.posts[0], /NOT CONFIRMED/);
  const m = metaOf(u);
  assert.equal(m.survivedIsolation, true); assert.equal(m.isolationGuarded, null);
});

test('#2761 W3 exit 75 with no guard line is not the guard: the red is not called unconfirmed', async () => {
  const u = universe({ isolationScript: 'console.log("# something else"); process.exit(75);\n' });
  const t = await tick(u, redTap(), 1);
  assert.equal(t.posts.length, 1, t.out.slice(-1500));
  assert.doesNotMatch(t.posts[0], /NOT CONFIRMED/);
  assert.equal(metaOf(u).survivedIsolation, true);
});

test('#2848 W4 nothing to look at again: the red posts, unconfirmed, and no second look is started', async () => {
  const u = universe({ isolationScript: 'process.exit(0);\n' });   // what an empty list gave: exit 0
  fs.writeFileSync(path.join(u.dir, 'tests', 'shared.rows.mjs'), '');
  const t = await tick(u, tap([file('tests/shared.rows.mjs'), tFail('breaks', 'tests/shared.rows.mjs'), file('tests/green.test.mjs'), tOk('g')], { tests: 2, pass: 1, fail: 1, skipped: 0, todo: 0 }), 1);
  assert.equal(t.posts.length, 1, t.out.slice(-1500));
  assert.match(t.posts[0], /is RED[^]*tests\/shared\.rows\.mjs/);
  assert.match(t.posts[0], /NOT CONFIRMED: there was no second look, because none of the failing files is a test file that can run on its own\./);
  const m = metaOf(u);
  assert.equal(m.flake, false); assert.equal(m.survivedIsolation, false, 'no second look');
});
