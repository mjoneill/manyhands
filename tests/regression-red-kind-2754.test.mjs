/**
 * #2754 — a proof accepted with --allow-load-red keeps its kind and reason in the regression row list; an ordinary
 * proof writes neither field; the record printed for the card keeps its old shape; rows listed before the kind existed
 * stay valid; and the existing readers accept rows with and without the new fields.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { proveRegression } from '../scripts/regression-proof.mjs';
import { runRegressionRows, retiredWithoutTrace } from '../scripts/regression-rows.mjs';
import { regressionRow } from '../core/regression-row.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { patchWithVersion } from './helpers/versioned-patch.mjs';

const ROOT = mkdtempSync(path.join(tmpdir(), 'regression-red-kind-2754-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const ENV = { ...process.env, GIT_AUTHOR_NAME: 'tester', GIT_AUTHOR_EMAIL: 'tester@example.test',
  GIT_COMMITTER_NAME: 'tester', GIT_COMMITTER_EMAIL: 'tester@example.test',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, ...args], { env: ENV, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${args.join(' ')}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const write = (dir, file, text) => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
};
const commit = (dir, message) => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', message);
  return git(dir, 'rev-parse', 'HEAD');
};

const ROW_ORDINARY = '#2754 O1 an ordinary assertion red';
const ROW_LOAD = '#2754 L1 a load red the fix resolves';
const ORDINARY_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isClean } from '../src/check.mjs';
test(${JSON.stringify(ROW_ORDINARY)}, () => { assert.equal(isClean({ exit: 128, out: '' }), false); });
`;
const LOAD_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { helper } from '../src/helper.mjs';
test(${JSON.stringify(ROW_LOAD)}, () => { assert.equal(helper, 1); });
`;

function ordinaryFixture() {
  const repo = mkdtempSync(path.join(ROOT, 'ordinary-'));
  git(repo, 'init', '-q', '-b', 'main');
  write(repo, 'src/check.mjs', 'export const isClean = (r) => r.out === "";\n');
  commit(repo, 'buggy');
  write(repo, 'src/check.mjs', 'export const isClean = (r) => r.exit === 0 && r.out === "";\n');
  write(repo, 'tests/check.test.mjs', ORDINARY_TEST);
  const fix = commit(repo, 'fix');
  return { repo, fix };
}
function loadFixture() {
  const repo = mkdtempSync(path.join(ROOT, 'load-'));
  git(repo, 'init', '-q', '-b', 'main');
  write(repo, 'README.md', 'before the helper exists\n');
  commit(repo, 'before');
  write(repo, 'src/helper.mjs', 'export const helper = 1;\n');
  write(repo, 'tests/check.test.mjs', LOAD_TEST);
  const fix = commit(repo, 'fix');
  return { repo, fix };
}

test('#2754 load: a proof allowed with --allow-load-red persists redKind load and its reason in the proven entry', () => {
  const f = loadFixture();
  const reason = 'the helper is not exported at the parent';
  const r = proveRegression({ repo: f.repo, fix: f.fix, file: 'tests/check.test.mjs', row: ROW_LOAD, card: 2754, allowLoadRed: reason });
  assert.equal(r.ok, true, r.why);
  assert.equal('redKind' in r.record, false, 'the printed record keeps its old shape: the live board refuses redKind');
  assert.equal(r.record.allowLoadRed, reason);
  const doc = JSON.parse(readFileSync(path.join(f.repo, 'scripts', 'regression-rows.json'), 'utf8'));
  const proven = doc.rows.find((e) => e.file === 'tests/check.test.mjs').proven[ROW_LOAD];
  assert.equal(proven.redKind, 'load');
  assert.equal(proven.allowLoadRed, reason);
});

test('#2754 ordinary: an ordinary proof writes neither redKind nor a reason, even if the flag was passed', () => {
  const f = ordinaryFixture();
  for (const allowLoadRed of [null, 'unused on an assertion red']) {
    const r = proveRegression({ repo: f.repo, fix: f.fix, file: 'tests/check.test.mjs', row: ROW_ORDINARY, card: 2754, allowLoadRed });
    assert.equal(r.ok, true, r.why);
    const proven = JSON.parse(readFileSync(path.join(f.repo, 'scripts', 'regression-rows.json'), 'utf8'))
      .rows.find((e) => e.file === 'tests/check.test.mjs').proven[ROW_ORDINARY];
    assert.equal('redKind' in proven, false, 'no kind is written for an ordinary proof');
    assert.equal('allowLoadRed' in proven, false, 'no reason is written for an ordinary proof');
    assert.equal(r.record.redKind, undefined);
    assert.equal(r.record.allowLoadRed, undefined);
  }
});

const FIX = 'a'.repeat(40);
const PARENT = 'b'.repeat(40);
const bug = (regression) => ({ type: 'bug', implementedBy: [FIX], regression });
const PROVEN = { file: 'tests/x.test.mjs', row: '#9 R1 the bug stays fixed', red: PARENT, green: FIX, provenAt: '2026-12-28T00:00:00Z' };

test('#2754 readers: existing regression readers accept rows with and without redKind/allowLoadRed', () => {
  const repo = mkdtempSync(path.join(ROOT, 'readers-'));
  git(repo, 'init', '-q', '-b', 'main');
  const rowOld = '#2754 R1 an old listed row';
  const rowNew = '#2754 R2 a load-kind listed row';
  write(repo, 'tests/fix.test.mjs', `import { test } from 'node:test';
test(${JSON.stringify(rowOld)}, () => {});
test(${JSON.stringify(rowNew)}, () => {});
`);
  const oldProven = { red: PARENT, green: FIX, at: '2026-12-19T00:00:00.000Z' };
  const newProven = { red: PARENT, green: FIX, at: '2026-12-28T00:00:00.000Z', redKind: 'load', allowLoadRed: 'the helper was added by the fix' };
  write(repo, 'scripts/regression-rows.json', `${JSON.stringify({
    rows: [{ file: 'tests/fix.test.mjs', rows: [rowOld, rowNew], cards: { [rowOld]: 1, [rowNew]: 2 },
      proven: { [rowOld]: oldProven, [rowNew]: newProven } }],
  }, null, 2)}\n`);
  const target = commit(repo, 'listed rows');
  const r = runRegressionRows({ repo, target });
  assert.equal(r.ok, true, r.why);
  assert.deepEqual(r.files.flatMap((x) => x.rows.map((y) => y.status)), ['ok', 'ok']);
  const retired = retiredWithoutTrace({ repo, upstream: target, target });
  assert.equal(retired.ok, true, retired.why);

  // The existing Done gate still accepts the printed records for rows listed with and without the fields.
  const listed = { listed: new Set([`tests/fix.test.mjs\u0000${rowOld}`, `tests/fix.test.mjs\u0000${rowNew}`]) };
  assert.deepEqual(regressionRow(bug({ file: 'tests/fix.test.mjs', row: rowOld, red: PARENT, green: FIX, redWhy: 'x', provenAt: '2026-12-19T00:00:00Z' }), listed), []);
  assert.deepEqual(regressionRow(bug({ file: 'tests/fix.test.mjs', row: rowNew, red: PARENT, green: FIX, redWhy: 'x', provenAt: '2026-12-28T00:00:00Z', allowLoadRed: newProven.allowLoadRed }), listed), []);
  // A legacy card proof that carried allowLoadRed before redKind existed is still accepted.
  assert.deepEqual(regressionRow(bug({ ...PROVEN, allowLoadRed: 'the helper was missing at the parent' }), { listed: new Set([`${PROVEN.file}\u0000${PROVEN.row}`]) }), []);
});

test('#2754 server reader: the served list accepts rows with and without redKind/allowLoadRed', async () => {
  const rowOld = '#2754 S1 an old row the bug stays fixed';
  const rowNew = '#2754 S2 a load-kind row the bug stays fixed';
  const oldProven = { red: PARENT, green: FIX, at: '2026-12-19T00:00:00.000Z' };
  const newProven = { red: PARENT, green: FIX, at: '2026-12-28T00:00:00.000Z', redKind: 'load', allowLoadRed: 'the helper was added by the fix' };
  const listFile = path.join(ROOT, 'server-list.json');
  writeFileSync(listFile, JSON.stringify({
    rows: [{ file: 'tests/fix.test.mjs', rows: [rowOld, rowNew], cards: { [rowOld]: 1, [rowNew]: 2 },
      proven: { [rowOld]: oldProven, [rowNew]: newProven } }],
  }));
  const card = (id, shortId, title, order) => ({ id, shortId, title, description: '', type: 'bug', labels: [], assignees: [],
    column: 'planned', order, createdAt: '2026-12-19T00:00:00.000Z', implementedBy: [FIX], relationships: {} });
  const s = await startRestServer({
    board: makeBoardFixture({ cards: [card('rk-1', 1, 'old row', 1), card('rk-2', 2, 'load row', 2)], nextShortId: 3 }),
    env: { REGRESSION_ROWS_FILE: listFile },
  });
  try {
    const saw = { demonstration: 'isolating the regression reader in this fixture' };
    const oldMove = await patchWithVersion(s.baseUrl, 1, { column: 'done', by: 'ada', doneWithout: saw,
      regression: { file: 'tests/fix.test.mjs', row: rowOld, red: PARENT, green: FIX, redWhy: 'failed', provenAt: '2026-12-19T00:00:00Z' } });
    assert.equal(oldMove.status, 200, JSON.stringify(oldMove.body));
    const newMove = await patchWithVersion(s.baseUrl, 2, { column: 'done', by: 'ada', doneWithout: saw,
      regression: { file: 'tests/fix.test.mjs', row: rowNew, red: PARENT, green: FIX, redWhy: 'failed', provenAt: '2026-12-28T00:00:00Z', allowLoadRed: newProven.allowLoadRed } });
    assert.equal(newMove.status, 200, JSON.stringify(newMove.body));
  } finally { await s.stop(); }
});

const BACKFILL_ROW = '#2753 runner: an old own hold (provider recorded, no holdProvider) follows changed or same provider';
const BACKFILL_REASON = 'modelProvider is not exported at the parent; with only scripts/guest-once.mjs put back to f0162cb8, the row fails on its own assertion.';

function assertBackfillDoc(doc) {
  let found = null;
  for (const entry of doc.rows) {
    for (const [name, proven] of Object.entries(entry.proven || {})) {
      if (name === BACKFILL_ROW) { found = proven; continue; }
      if ('redKind' in proven) {
        assert.equal(proven.redKind, 'load', `${entry.file}: ${name} may only carry redKind load`);
        assert.equal(typeof proven.allowLoadRed, 'string', `${entry.file}: ${name} names its load-red reason`);
        assert.ok(proven.allowLoadRed.trim(), `${entry.file}: ${name} keeps a non-empty load-red reason`);
      } else {
        assert.equal('allowLoadRed' in proven, false, `${entry.file}: ${name} keeps no reason without redKind load`);
      }
    }
  }
  assert.ok(found, '#2753 row is present');
  assert.equal(found.redKind, 'load');
  assert.equal(found.allowLoadRed, BACKFILL_REASON);
}

test('#2754 backfill: #2753 has redKind load with the exact reason; other rows are ordinary or valid load-red', () => {
  const doc = JSON.parse(readFileSync(new URL('../scripts/regression-rows.json', import.meta.url), 'utf8'));
  assertBackfillDoc(doc);
});

test('#2754 backfill rule: a second valid load-red row is accepted', () => {
  const doc = { rows: [
    { file: 'tests/hold-follows-provider-2753.test.mjs', rows: [BACKFILL_ROW],
      proven: { [BACKFILL_ROW]: { red: PARENT, green: FIX, at: '2026-12-28T04:40:58.014Z', redKind: 'load', allowLoadRed: BACKFILL_REASON } } },
    { file: 'tests/later.test.mjs', rows: ['#2754 F1 a future valid load-red row'], proven: {
      '#2754 F1 a future valid load-red row': { red: PARENT, green: FIX, at: '2026-12-28T05:00:00.000Z', redKind: 'load', allowLoadRed: 'a new helper is added by the fix' },
    } },
  ] };
  assert.doesNotThrow(() => assertBackfillDoc(doc));
});
