/**
 * #2544 — push-main never pushes when it was given an option it doesn't know, and `--dry-run` is a real rehearsal:
 * every gate runs, including the pre-push hook (through `git push --dry-run`), and nothing is pushed.
 * #2383 — a refused push shows the gate's finding in full, not only the last 12 lines of git's output.
 *
 * On 12-22 a `--dry-run` that the script did not know was ignored, and the push went to main. Every row here builds a
 * real git fixture (a bare remote and the clone under test), and every refusal row checks that the remote is unchanged
 * AND that the pre-push hook never ran, because "refused" must mean "refused before anything was attempted".
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'push-main.mjs');
const roots = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const ENV = { ...process.env, GIT_AUTHOR_NAME: 'ada', GIT_AUTHOR_EMAIL: 'ada@example.test', GIT_COMMITTER_NAME: 'ada',
  GIT_COMMITTER_EMAIL: 'ada@example.test', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim();
function commit(cwd, file, text, msg) {
  writeFileSync(path.join(cwd, file), text);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', msg);
  return git(cwd, 'rev-parse', 'HEAD');
}

// A bare remote, and the clone under test with main checked out and a two-commit series on `feat`. The pre-push hook
// records that it ran (and what it was given), then says `hookSays` on stderr and exits `hookExit`.
function fixture({ hookExit = 0, hookSays = '  ✔ history gate: 1 ref(s) scanned, nothing new to refuse' } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'push-main-2544-'));
  roots.push(root);
  const remote = path.join(root, 'remote.git'), seed = path.join(root, 'seed'), local = path.join(root, 'local');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'clone', '-q', remote, seed);
  git(seed, 'checkout', '-q', '-b', 'main');
  mkdirSync(path.join(seed, 'scripts'), { recursive: true });
  mkdirSync(path.join(seed, 'tests'), { recursive: true });
  writeFileSync(path.join(seed, 'tests', 'census.test.mjs'), "import { test } from 'node:test';\ntest('C1 the census', () => {});\n");
  writeFileSync(path.join(seed, 'scripts', 'inventory-tests.json'), JSON.stringify({ rows: [{ file: 'tests/census.test.mjs', rows: ['C1'] }] }));
  git(seed, 'add', 'scripts', 'tests');
  const base = commit(seed, 'a.txt', 'one\n', 'base');
  git(seed, 'push', '-q', 'origin', 'main');
  git(root, 'clone', '-q', remote, local);
  git(local, 'checkout', '-q', '-b', 'feat');
  const first = commit(local, 'b.txt', 'test\n', 'first: the failing test');
  const second = commit(local, 'c.txt', 'fix\n', 'second: the fix');
  git(local, 'checkout', '-q', 'main');
  const ran = path.join(root, 'hook-ran.txt');
  const hook = path.join(local, '.git', 'hooks', 'pre-push');
  const said = path.join(root, 'hook-says.txt');
  writeFileSync(said, `${hookSays}\n`);
  writeFileSync(hook, `#!/bin/sh\ncat >> "${ran}"\ncat "${said}" >&2\nexit ${hookExit}\n`);
  chmodSync(hook, 0o755);
  return { root, remote, local, base, first, second, ran };
}
const remoteMain = (f) => git(f.remote, 'rev-parse', 'refs/heads/main');
const localMain = (f) => git(f.local, 'rev-parse', 'refs/heads/main');
const hookRan = (f) => existsSync(f.ran);
const tempBranches = (f) => git(f.local, 'for-each-ref', '--format=%(refname)', 'refs/heads/push-main/');
// exactly the argv given: `{repo}` stands for the fixture's clone, `{sha}` for its series tip
function cli(f, argv, { cwd = f.root } = {}) {
  const args = argv.map((a) => a.replace('{repo}', f.local).replace('{sha}', f.second));
  const r = spawnSync(process.execPath, [CLI, ...args], { env: ENV, encoding: 'utf8', cwd });
  let json = null; try { json = JSON.parse(r.stdout); } catch { /* human output */ }
  return { code: r.status, out: `${r.stdout}${r.stderr}`, json };
}
function assertNothingHappened(f, r, label) {
  assert.equal(remoteMain(f), f.base, `${label}: the remote must be unchanged\n${r.out}`);
  assert.equal(localMain(f), f.base, `${label}: local main must be unchanged`);
  assert.equal(hookRan(f), false, `${label}: the pre-push hook must never have run`);
  assert.equal(tempBranches(f), '', `${label}: no temporary branch is left`);
}

// ── #2544: an option it doesn't know stops it before anything else ────────────────────────────────────────────────────
test('#2544 O1 an unknown option, in any position, exits 2, names the valid options, and touches nothing', () => {
  const shapes = [
    ['{sha}', '--no-such-flag', '--repo', '{repo}'],
    ['--no-such-flag', '{sha}', '--repo', '{repo}'],
    ['{sha}', '--repo', '{repo}', '--no-such-flag'],
    ['{sha}', '--repo', '{repo}', '--dryrun'],           // the near miss: one letter from a real option
    ['{sha}', '--repo', '{repo}', '--dry_run'],
    ['{sha}', '--repo', '{repo}', '-n'],                 // a short flag git knows means dry-run; this tool does not
    ['{sha}', '--repo', '{repo}', '--dry-run=yes'],
  ];
  for (const argv of shapes) {
    const f = fixture();
    const r = cli(f, argv);
    assert.equal(r.code, 2, `${argv.join(' ')} → ${r.code}\n${r.out}`);
    assert.match(r.out, /--dry-run/, 'the refusal lists the valid options');
    const bad = argv.find((a) => a.startsWith('-') && !['--repo'].includes(a));
    assert.ok(r.out.includes(`${bad} is not an option this tool knows`), `the refusal names ${bad} itself, not some other complaint`);
    assert.match(r.out, /nothing was pushed/i);
    assertNothingHappened(f, r, argv.join(' '));
  }
});

test('#2544 O2 an option missing its value, or given another option as its value, exits 2 and touches nothing', () => {
  for (const argv of [
    ['{sha}', '--repo'],
    ['{sha}', '--repo', '{repo}', '--remote'],
    ['{sha}', '--remote', '--dry-run', '--repo', '{repo}'],   // --dry-run must not be swallowed as the remote's name
    ['{sha}', '--repo', '--dry-run'],
  ]) {
    const f = fixture();
    const r = cli(f, argv);
    assert.equal(r.code, 2, `${argv.join(' ')} → ${r.code}\n${r.out}`);
    assertNothingHappened(f, r, argv.join(' '));
  }
});

test('#2544 O3 two targets exit 2 and touch nothing, a word that is also a built-in object name included', () => {
  // review: a lookup table that reads inherited keys took `constructor` or `__proto__` as a known option and ignored it
  for (const second of ['main', 'constructor', 'toString', 'valueOf', '__proto__', 'hasOwnProperty']) {
    const f = fixture();
    const r = cli(f, ['{sha}', '--repo', '{repo}', second]);
    assert.equal(r.code, 2, `${second} → ${r.code}\n${r.out}`);
    assert.match(r.out, /one target only/, `${second}: refused as a second target`);
    assertNothingHappened(f, r, `second target ${second}`);
  }
});

test('#2544 O4 an empty value is refused like a missing one, even run inside a clone the push could reach', () => {
  // review: `--repo "$UNSET"` arrives as "" and path.resolve('') is the current folder, so run from inside the clone
  // it pushed from there. From anywhere else it would fail at the fetch, which is why cwd is the clone here.
  for (const argv of [['{sha}', '--repo', ''], ['{sha}', '--repo', '  '], ['{sha}', '--remote', '', '--repo', '{repo}']]) {
    const f = fixture();
    const r = cli(f, argv, { cwd: f.local });
    assert.equal(r.code, 2, `${JSON.stringify(argv)} → ${r.code}\n${r.out}`);
    assert.match(r.out, /needs a value, and it was given an empty one/);
    assertNothingHappened(f, r, JSON.stringify(argv));
  }
});

// ── #2544: --dry-run is a real rehearsal ──────────────────────────────────────────────────────────────────────────────
test('#2544 D1 --dry-run runs every gate, the pre-push hook included, says what it would push, and pushes nothing', () => {
  const f = fixture();
  const r = cli(f, ['{sha}', '--repo', '{repo}', '--dry-run', '--json']);
  assert.equal(r.code, 0, r.out);
  assert.equal(remoteMain(f), f.base, 'the remote is unchanged');
  assert.equal(localMain(f), f.base, 'local main is unchanged');
  assert.equal(tempBranches(f), '', 'the temporary branch is deleted');
  assert.equal(hookRan(f), true, 'the pre-push hook ran, so the rehearsal saw the real gate');
  assert.match(readFileSync(f.ran, 'utf8'), /^refs\/heads\/push-main\/\S+ \S+ refs\/heads\/main /, 'the hook was given the same named ref a real push gives it');
  assert.equal(r.json.pushed, false);
  assert.equal(r.json.dryRun, true);
  assert.equal(r.json.count, 2);
  assert.ok(r.json.inventory?.ok, 'the census rows ran');
  assert.match(r.json.gate, /history gate: 1 ref\(s\) scanned/, 'the rehearsal carries the gate\'s own words');
  const human = cli(fixture(), ['{sha}', '--repo', '{repo}', '--dry-run']);
  assert.equal(human.code, 0, human.out);
  assert.match(human.out, /^dry run: would push 2 commits /m, 'the human receipt says it is a rehearsal');
  assert.doesNotMatch(human.out, /^pushed /m);
});

test('#2544 D2 --dry-run is refused where a real push is refused, with the same code, and pushes nothing', () => {
  const f = fixture({ hookExit: 1, hookSays: 'x push refused by the history gate — 1 finding(s) that cannot pass:' });
  const r = cli(f, ['{sha}', '--repo', '{repo}', '--dry-run', '--json']);
  assert.equal(r.code, 3, r.out);
  assert.match(r.json.why, /push refused by the history gate/);
  assert.equal(remoteMain(f), f.base);
  assert.equal(localMain(f), f.base);
  const g = fixture();
  const partial = cli(g, [g.first, '--repo', '{repo}', '--dry-run', '--json']);
  assert.equal(partial.code, 2, 'a partial range is refused in a rehearsal too');
  assert.equal(remoteMain(g), g.base);
});

test('#2544 D3 --dry-run with every other option, in every position, never pushes', () => {
  const others = [['--json'], ['--partial'], ['--remote', 'origin'], ['--repo', '{repo}']];
  // every order of the four option groups, with --dry-run inserted at every gap and the sha first, last or between
  const perms = (xs) => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));
  const orders = perms(others).slice(0, 6);   // 6 of 24 orders; the gap and sha positions below are exhaustive per order
  let tried = 0;
  for (const order of orders) {
    const groups = [...order];
    for (let gap = 0; gap <= groups.length; gap++) {
      for (const shaAt of [0, groups.length + 1]) {
        const g = [...groups.slice(0, gap), ['--dry-run'], ...groups.slice(gap)];
        g.splice(shaAt === 0 ? 0 : g.length, 0, ['{sha}']);
        const argv = g.flat();
        const f = fixture();
        const r = cli(f, argv);
        assert.equal(r.code, 0, `${argv.join(' ')} → ${r.code}\n${r.out}`);
        assert.equal(remoteMain(f), f.base, `${argv.join(' ')}: the remote moved`);
        assert.equal(localMain(f), f.base, `${argv.join(' ')}: local main moved`);
        tried++;
      }
    }
  }
  assert.equal(tried, 60);
});

// ── #2383: a refused push shows the finding, not only the tail ───────────────────────────────────────────────────────
// The history gate prints its banner, then the findings, then the escape-hatch text. A tail of 12 lines showed only
// the last part. This is that shape, with a footer longer than 12 lines.
const REFUSAL = [
  '',
  'x push refused by the history gate — 1 finding(s) that cannot pass:',
  '  scanned: 3 commit(s) · 12 blob(s) of 40 object(s)',
  '',
  '  UNCONDITIONAL — a conversation, a board record, or reported speech. Never baselineable, at any age.  [1 finding(s), all shown]',
  '      tests/the-file.test.mjs [contents] "4 turns / 4 speakers"',
  '          …turn: [\'a\'], // in a turn…',
  '',
  ...Array.from({ length: 14 }, (_, i) => `  footer line ${i + 1}: the escape-hatch text the gate prints last`),
].join('\n');

test('#2383 R1 a refused push shows the gate\'s finding lines in full, however long the footer below them', () => {
  const f = fixture({ hookExit: 1, hookSays: REFUSAL });
  const r = cli(f, ['{sha}', '--repo', '{repo}', '--json']);
  assert.equal(r.code, 3, r.out);
  for (const line of ['x push refused by the history gate', 'UNCONDITIONAL — a conversation', 'tests/the-file.test.mjs [contents] "4 turns / 4 speakers"', '…turn: [\'a\']', 'footer line 14']) {
    assert.ok(r.json.why.includes(line), `missing from the refusal: ${line}\n---\n${r.json.why}`);
  }
  assert.equal(remoteMain(f), f.base);
  const human = cli(fixture({ hookExit: 1, hookSays: REFUSAL }), ['{sha}', '--repo', '{repo}']);
  assert.match(human.out, /tests\/the-file\.test\.mjs \[contents\] "4 turns \/ 4 speakers"/, 'and the human output shows it too');
});
