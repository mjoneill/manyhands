/**
 * #2443 — scripts/regression-proof.mjs proves a fix: the named row runs at the fix's PARENT (with the test file copied
 * in from the fix) and must FAIL for the bug's reason, then at the FIX and must PASS. The record it returns carries
 * both shas, so no seat ever types one.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { proveRegression } from '../scripts/regression-proof.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'regression-proof.mjs');
const ROOT = mkdtempSync(path.join(tmpdir(), 'regression-proof-2443-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const git = (cwd, ...a) => spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
const write = (dir, f, t) => { mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); writeFileSync(path.join(dir, f), t); };
const commit = (dir, m) => { git(dir, 'add', '-A'); git(dir, 'commit', '-qm', m); return git(dir, 'rev-parse', 'HEAD').stdout.trim(); };

const ROW = '#1 R1 a broken grep is not read as clean';
const TEST = (extra = '') => `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isClean } from '../src/check.mjs';
${extra}
test(${JSON.stringify(ROW)}, () => { assert.equal(isClean({ exit: 128, out: '' }), false, 'exit 128 is an error, not clean'); });
test('#1 R2 a skipped row', { skip: 'not here' }, () => {});
`;

/** main: buggy src → fix commit (src fixed + the regression test). `fixExtra` lets the fix add a helper the test imports. */
function fixture({ fixedSrc = 'export const isClean = (r) => r.exit === 0 && r.out === "";\n', testText = TEST(), extraFiles = {} } = {}) {
  const repo = mkdtempSync(path.join(ROOT, 'repo-'));
  git(repo, 'init', '-q', '-b', 'main');
  write(repo, 'src/check.mjs', 'export const isClean = (r) => r.out === "";\n');   // the bug: ignores the exit code
  const parent = commit(repo, 'buggy');
  write(repo, 'src/check.mjs', fixedSrc);
  for (const [f, t] of Object.entries(extraFiles)) write(repo, f, t);
  write(repo, 'tests/check.test.mjs', testText);
  const fix = commit(repo, 'fix');
  return { repo, parent, fix };
}

test('#2443 P1 CONTROL: a real regression row proves — red at the parent for the bug\'s reason, green at the fix, shas from git', () => {
  const f = fixture();
  const r = proveRegression({ repo: f.repo, fix: f.fix, file: 'tests/check.test.mjs', row: ROW });
  assert.equal(r.ok, true, r.why);
  assert.equal(r.record.red, f.parent);
  assert.equal(r.record.green, f.fix);
  assert.equal(r.record.file, 'tests/check.test.mjs');
  assert.equal(r.record.row, ROW);
  assert.match(r.record.redWhy, /exit 128 is an error/, 'the failure message is kept, so a witness can judge it');
  assert.ok(r.record.provenAt);
  assert.equal(r.trees.length, 2, 'it extracted the parent and the fix');
  for (const t of r.trees) assert.ok(!existsSync(t), `its extracted tree ${t} is removed`);
});

test('#2443 P2 a row that PASSES at the parent is not a regression test, and is refused', () => {
  const f = fixture({ testText: TEST().replace("exit: 128, out: ''", "exit: 0, out: 'x'") });
  const r = proveRegression({ repo: f.repo, fix: f.fix, file: 'tests/check.test.mjs', row: ROW });
  assert.equal(r.ok, false);
  assert.match(r.why, /passed at the parent/);
});

test('#2443 P3 a row that FAILS at the fix does not prove the fix, and is refused', () => {
  const f = fixture({ fixedSrc: 'export const isClean = (r) => r.out === "";\n' });   // "fix" that fixes nothing
  const r = proveRegression({ repo: f.repo, fix: f.fix, file: 'tests/check.test.mjs', row: ROW });
  assert.equal(r.ok, false);
  assert.match(r.why, /did not pass at the fix/);
});

test('#2443 P4 a row that did not run (wrong name) or was skipped is refused, never read as red or green', () => {
  const f = fixture();
  for (const row of ['#1 R9 no such row', '#1 R2 a skipped row']) {
    const r = proveRegression({ repo: f.repo, fix: f.fix, file: 'tests/check.test.mjs', row });
    assert.equal(r.ok, false, row);
    assert.match(r.why, /did not run|skipped/, row);
  }
});

test('#2443 P5 a red that is only a LOAD error (the test imports what the fix added) is refused unless allowed with a reason', () => {
  const f = fixture({
    testText: TEST("import { helper } from '../src/helper.mjs'; void helper;"),
    extraFiles: { 'src/helper.mjs': 'export const helper = 1;\n' },
  });
  const r = proveRegression({ repo: f.repo, fix: f.fix, file: 'tests/check.test.mjs', row: ROW });
  assert.equal(r.ok, false);
  assert.match(r.why, /load|import/i);
  const allowed = proveRegression({ repo: f.repo, fix: f.fix, file: 'tests/check.test.mjs', row: ROW, allowLoadRed: 'the helper is the fix' });
  assert.equal(allowed.ok, true, allowed.why);
  assert.equal(allowed.record.allowLoadRed, 'the helper is the fix', 'the allowance is recorded, not silent');
});

test('#2443 P6 the CLI prints the record as JSON and exits 0; a refusal exits 2 with the reason', () => {
  const f = fixture();
  const ok = spawnSync(process.execPath, [SCRIPT, '--repo', f.repo, '--fix', f.fix, '--file', 'tests/check.test.mjs', '--row', ROW, '--json'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).record.green, f.fix);
  const bad = spawnSync(process.execPath, [SCRIPT, '--repo', f.repo, '--fix', f.fix, '--file', 'tests/check.test.mjs', '--row', '#1 R9 no such row'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stdout + bad.stderr, /did not run/);
});

// The two halves the mutation pass found unguarded (survivors of `if (false)` on each).
const SRC_HAS_FIX = "readFileSync(new URL('../src/check.mjs', import.meta.url), 'utf8').includes('exit')";

test('#2443 P7 a row SKIPPED at the parent (it only runs once the fix is there) is refused, not read as red', () => {
  const f = fixture({ testText: `import { readFileSync } from 'node:fs';\n${TEST().replace(`test(${JSON.stringify(ROW)}, () =>`, `test(${JSON.stringify(ROW)}, { skip: !${SRC_HAS_FIX} }, () =>`)}` });
  const r = proveRegression({ repo: f.repo, fix: f.fix, file: 'tests/check.test.mjs', row: ROW });
  assert.equal(r.ok, false);
  assert.match(r.why, /skipped at the parent/);
});

test('#2443 P8 a row that never ran at the parent for a reason that is NOT a load error (the file crashed) is refused', () => {
  const f = fixture({ testText: `import { readFileSync } from 'node:fs';\nif (!${SRC_HAS_FIX}) throw new Error('boom: the file gave up before any row');\n${TEST()}` });
  const r = proveRegression({ repo: f.repo, fix: f.fix, file: 'tests/check.test.mjs', row: ROW });
  assert.equal(r.ok, false);
  assert.match(r.why, /did not run at the parent/);
});

test('#2443 P9 with --card, a proven row is APPENDED to scripts/regression-rows.json (idempotently), so it lands in the commit push-main runs', () => {
  const f = fixture();
  const r = proveRegression({ repo: f.repo, fix: f.fix, file: 'tests/check.test.mjs', row: ROW, card: 2430 });
  assert.equal(r.ok, true, r.why);
  const listPath = path.join(f.repo, 'scripts', 'regression-rows.json');
  assert.equal(r.listed, 'scripts/regression-rows.json');
  const read = () => JSON.parse(readFileSync(listPath, 'utf8'));
  const entry = read().rows.find((e) => e.file === 'tests/check.test.mjs');
  assert.deepEqual(entry.rows, [ROW]);
  assert.equal(entry.cards[ROW], 2430);
  assert.equal(entry.proven[ROW].red, f.parent);
  assert.equal(entry.proven[ROW].green, f.fix);
  proveRegression({ repo: f.repo, fix: f.fix, file: 'tests/check.test.mjs', row: ROW, card: 2430 });
  assert.equal(read().rows.find((e) => e.file === 'tests/check.test.mjs').rows.length, 1, 'a second proof does not duplicate the row');
});

test('#2443 P10 a REFUSED proof writes nothing to the list', () => {
  const f = fixture({ fixedSrc: 'export const isClean = (r) => r.out === "";\n' });
  const r = proveRegression({ repo: f.repo, fix: f.fix, file: 'tests/check.test.mjs', row: ROW, card: 2430 });
  assert.equal(r.ok, false);
  assert.equal(existsSync(path.join(f.repo, 'scripts', 'regression-rows.json')), false);
});

test('#2443 P11 a real TypeError from the bug itself ("x is not a function") is a true red, not a load error', () => {
  const f = fixture({ testText: TEST().replace("assert.equal(isClean({ exit: 128, out: '' }), false, 'exit 128 is an error, not clean');",
    "const r = isClean({ exit: 128, out: '' }); if (r) { const notFn = null; notFn(); }") });
  const r = proveRegression({ repo: f.repo, fix: f.fix, file: 'tests/check.test.mjs', row: ROW });
  assert.equal(r.ok, true, r.why);
  assert.match(r.record.redWhy, /not a function/);
});

test('#2457 P12 --card on a row ALREADY listed for another card refuses, naming that card, and writes nothing; the same card stays idempotent', () => {
  const f = fixture();
  const first = proveRegression({ repo: f.repo, fix: f.fix, file: 'tests/check.test.mjs', row: ROW, card: 2439 });
  assert.equal(first.ok, true, first.why);
  const listPath = path.join(f.repo, 'scripts', 'regression-rows.json');
  const before = readFileSync(listPath, 'utf8');
  const other = proveRegression({ repo: f.repo, fix: f.fix, file: 'tests/check.test.mjs', row: ROW, card: 2459 });
  assert.equal(other.ok, false, 'a second card may not take over a listed row');
  assert.equal(other.code, 2);
  assert.match(other.why, /#2439/, 'it names the card the row already belongs to');
  assert.match(other.why, /without --card/, 'and the way through: prove without --card');
  assert.equal(readFileSync(listPath, 'utf8'), before, 'nothing was written');
  const same = proveRegression({ repo: f.repo, fix: f.fix, file: 'tests/check.test.mjs', row: ROW, card: 2439 });
  assert.equal(same.ok, true, 're-proving for the SAME card is still fine');
  assert.equal(JSON.parse(readFileSync(listPath, 'utf8')).rows[0].cards[ROW], 2439);
});
