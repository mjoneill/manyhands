#!/usr/bin/env node
/**
 * push-main.mjs — #2331: one command does the manyhands push to main.
 *
 *   node scripts/push-main.mjs <sha|branch> [--repo <dir>] [--remote origin] [--partial] [--dry-run] [--json]
 *
 * It replaces a hand sequence that went wrong twice on 2026-12-10: a partial range reached main (a red test without
 * its fix, ~30 s), and a `HEAD:main` refspec the pre-push gate could not scan. It does ONLY what the gate cannot:
 *
 *   1. Fetch, then refuse unless <remote>/main is an ancestor of the target ("rebase first"). Never force.
 *   2. Partial-range guard: refuse if a local branch contains the target and continues past it with commits that are
 *      not on <remote>/main. It names the branch and the count. --partial overrides it when that IS what you mean.
 *   2b. Census rows (#2401): run the rows listed in scripts/inventory-tests.json against the target's own tree, and
 *      refuse on any that does not pass. A feature can break a registry or manifest census by NOT touching it, so its own
 *      tests stay green and CI goes red; twice in 36 h (12-17, 12-19). See inventory-check.mjs.
 *   2c. Temp leaks (#2434): run the #1672 detector on each test file the push adds or modifies, in the target's own tree,
 *      and refuse a new leak (one not on scripts/tmp-leak-baseline.json). See leak-check-push.mjs for its limits.
 *   2d. Regression rows (#2443): run the rows scripts/regression-proof.mjs proved (scripts/regression-rows.json) at the
 *      target, and refuse a row that fails, no longer runs, or left the list without a `regression-retired: #N <why>`
 *      line in the range. A fixed bug stays fixed only while its test keeps running. See regression-rows.mjs.
 *   3. Push through a NAMED temporary branch (refs/heads/push-main/<short>), so the pre-push gate receives a ref it
 *      can clone and scan. Local main is not touched until the remote has accepted.
 *   4. On success, fast-forward local main (in whichever worktree has it checked out), then read back with #2332.
 *
 * It does NOT repeat the gate's checks (names, attribution trailers, credentials). The gate runs on every push and is
 * the authority; a second copy of its rules here would be a rule that can drift from it. Never --no-verify.
 *
 * #2544 — an option it doesn't know, an option missing its value, or a second target stops it before it does anything
 * (exit 2). On 12-22 an unknown `--dry-run` was ignored and the push went to main. `--dry-run` is now a real rehearsal:
 * every step above runs, the pre-push gate included (through `git push --dry-run`, which runs the hook with the same
 * named ref), and nothing is pushed, fetched afterwards or moved locally.
 * #2383 — a refused push shows git's output from the gate's banner down, in full. The gate prints its findings first
 * and its escape-hatch text last, so the old 12-line tail showed exactly the wrong part.
 *
 * Exit: 0 pushed, or nothing to push · 2 refused before pushing · 3 the push was refused · 4 could not measure.
 */
import { isMain } from '../core/is-main.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contains } from './shipped.mjs';
import { runInventory, summaryLine } from './inventory-check.mjs';
import { runLeakCheck, summaryLine as leakLine } from './leak-check-push.mjs';
import { runRegressionRows, retiredWithoutTrace } from './regression-rows.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function makeGit(repo) {
  return (...args) => execFileSync('git', ['-C', repo, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim();
}
function tryGit(git, ...args) { try { return { ok: true, out: git(...args) }; } catch (e) { return { ok: false, err: e }; } }
const short = (s) => (s ? s.slice(0, 8) : s);

/** Local branches that contain `target` and continue past it with commits not on `upstream`. */
export function continuations(git, target, upstream) {
  const r = tryGit(git, 'for-each-ref', '--format=%(refname:short) %(objectname)', '--contains', target, 'refs/heads/');
  if (!r.ok || !r.out) return [];
  const out = [];
  for (const line of r.out.split('\n')) {
    const [name, tip] = line.split(' ');
    if (!name || tip === target || name.startsWith('push-main/')) continue;
    const ahead = Number(tryGit(git, 'rev-list', '--count', `${target}..${tip}`, '--not', upstream).out || 0);
    if (ahead > 0) out.push({ branch: name, more: ahead });
  }
  return out;
}

/** The worktree that has `main` checked out, or null. */
function mainWorktree(git) {
  const r = tryGit(git, 'worktree', 'list', '--porcelain');
  if (!r.ok) return null;
  let cur = null;
  for (const line of r.out.split('\n')) {
    if (line.startsWith('worktree ')) cur = line.slice(9);
    else if (line === 'branch refs/heads/main') return cur;
  }
  return null;
}

export function pushMain({ target, repo, remote = 'origin', partial = false, dryRun = false }) {
  const git = makeGit(repo);
  const res = { target, pushed: false, count: 0, range: [], onMain: 'unknown', newMain: null, ...(dryRun ? { dryRun: true } : {}) };
  const refuse = (code, why) => ({ ...res, code, why });

  if (!tryGit(git, 'fetch', '-q', remote, `+refs/heads/main:refs/remotes/${remote}/main`).ok) {
    return refuse(4, `fetch from ${remote} failed, so ${remote}/main may be stale: nothing was pushed`);
  }
  const sha = tryGit(git, 'rev-parse', '--verify', '--quiet', `${target}^{commit}`);
  if (!sha.ok || !sha.out) return refuse(2, `${target} does not resolve to a commit in ${repo}`);
  res.target = sha.out;
  const upstream = `refs/remotes/${remote}/main`;
  const up = git('rev-parse', upstream);

  if (!tryGit(git, 'merge-base', '--is-ancestor', up, res.target).ok) {
    return refuse(2, `${remote}/main (${short(up)}) is not an ancestor of ${short(res.target)}: rebase onto ${remote}/main first. Nothing was pushed, and this tool never forces.`);
  }
  res.range = (git('rev-list', '--reverse', `${up}..${res.target}`) || '').split('\n').filter(Boolean);
  res.count = res.range.length;
  if (res.count === 0) return { ...res, code: 0, onMain: 'yes', newMain: up, why: `${short(res.target)} is already on ${remote}/main: nothing to push` };

  if (!partial) {
    const cont = continuations(git, res.target, upstream);
    if (cont.length) {
      const list = cont.map((c) => `${c.branch} has ${c.more} more commit${c.more === 1 ? '' : 's'} after it`).join('; ');
      return refuse(2, `partial range: ${short(res.target)} is not the end of its series (${list}). Push the branch tip, or pass --partial if you mean only this much.`);
    }
  }

  const inv = runInventory({ repo, target: res.target });
  res.inventory = { ok: inv.ok, ms: inv.ms, summary: summaryLine(inv), files: inv.files };
  if (!inv.ok) {
    return refuse(inv.code, inv.code === 4
      ? `the census check could not run, so nothing was pushed: ${inv.why}`
      : `the census rows refused ${short(res.target)}, so nothing was pushed:\n${inv.why}`);
  }
  // #2443 — proven regression rows keep running: each listed row passes at the target, and none left the list untraced.
  const reg = runRegressionRows({ repo, target: res.target });
  const gone = retiredWithoutTrace({ repo, upstream: up, target: res.target });
  res.regression = { ok: reg.ok && gone.ok, ms: reg.ms, summary: summaryLine(reg), files: reg.files, retired: gone.retired };
  if (!reg.ok) {
    return refuse(reg.code, reg.code === 4
      ? `the regression-row check could not run, so nothing was pushed: ${reg.why}`
      : `a proven regression row refused ${short(res.target)}, so nothing was pushed (a fixed bug came back?):\n${reg.why}`);
  }
  if (!gone.ok) return refuse(2, `a regression row was removed, so nothing was pushed:\n${gone.why}`);
  const leaks = runLeakCheck({ repo, target: res.target, upstream: up });
  res.leaks = { ok: leaks.ok, ms: leaks.ms, summary: leakLine(leaks), files: leaks.files };
  if (!leaks.ok) {
    return refuse(leaks.code, leaks.code === 4
      ? `the temp-leak check could not run, so nothing was pushed: ${leaks.why}`
      : `the temp-leak check refused ${short(res.target)}, so nothing was pushed:\n${leaks.why}`);
  }

  const temp = `push-main/${short(res.target)}`;
  git('branch', '-f', temp, res.target);
  let push;
  try {
    push = spawnSync('git', ['-C', repo, 'push', ...(dryRun ? ['--dry-run'] : []), remote, `refs/heads/${temp}:refs/heads/main`], { encoding: 'utf8' });
  } finally {
    tryGit(git, 'branch', '-D', temp);
  }
  if (push.status !== 0) {
    return refuse(3, `the push was refused, and local main was not moved:\n${refusalWords(`${push.stderr || ''}${push.stdout || ''}`)}`);
  }
  // The gate's own verdict, so a witness reads it directly. The first push with this tool (0e8745e7) swallowed it,
  // which left "the gate accepted" as an inference from the push succeeding.
  const said = `${push.stderr || ''}`.split('\n').map((l) => l.trim()).filter((l) => /gate/i.test(l));
  res.gate = said.length ? said.slice(-3).join(' | ') : 'no gate output (is the pre-push hook installed?)';
  if (dryRun) return { ...res, code: 0, why: `dry run: nothing was pushed, and local main was not moved` };
  res.pushed = true;
  // #2543 — whoever lands a lockfile change makes its package copy (scripts/deps-link.mjs --make), so the next worktree
  // only links. Said here, on the receipt of the push that carried the change; this tool installs nothing itself.
  res.lockfileChanged = lockfileChanged(repo, up, res.target);

  tryGit(git, 'fetch', '-q', remote, `+refs/heads/main:refs/remotes/${remote}/main`);
  res.newMain = git('rev-parse', upstream);
  // shipped.mjs's helpers take git args as ONE array (git(args, input)); this file's git is variadic.
  const gitArr = (args, input) => execFileSync('git', ['-C', repo, ...args],
    { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 }).trim();
  res.onMain = contains(gitArr, res.target, upstream);

  // Move local main ONLY forward, and only if it holds nothing the push did not carry. A review of 3f5a72a7 found:
  // an unguarded update-ref here left a local-only commit reachable from no branch, with exit 0 and no word.
  const old = tryGit(git, 'rev-parse', '--verify', '--quiet', 'refs/heads/main').out;
  if (old && !tryGit(git, 'merge-base', '--is-ancestor', old, res.target).ok) {
    const n = Number(tryGit(git, 'rev-list', '--count', `${res.target}..${old}`).out || 0);
    res.why = `local main has ${n} commit${n === 1 ? '' : 's'} not in what was pushed; left alone at ${short(old)}`;
    return { ...res, code: 0 };
  }
  const wt = mainWorktree(git);
  const ff = wt
    ? tryGit(makeGit(wt), 'merge', '--ff-only', '-q', res.target)
    : tryGit(git, 'update-ref', 'refs/heads/main', res.target, ...(old ? [old] : []));   // old value: atomic, or refused
  if (!ff.ok) res.why = `pushed, but local main was not fast-forwarded (${wt ? `in ${wt}` : 'no worktree has main'}): run git merge --ff-only ${short(res.target)} there`;
  return { ...res, code: 0 };
}

/**
 * #2543 — did package-lock.json change between two commits? `git diff --quiet` exits 0 (same) or 1 (differs); anything
 * else means git couldn't compare (an unknown commit, say), and that is null, never "changed" (review of 31674c23).
 */
export function lockfileChanged(repo, from, to) {
  const r = spawnSync('git', ['-C', repo, 'diff', '--quiet', from, to, '--', 'package-lock.json'], { stdio: 'ignore' });
  return r.status === 1 ? true : r.status === 0 ? false : null;
}

/**
 * #2383 — what to show of a refused push: from the first gate banner ("push refused by …") to the end, in full, because
 * the gate prints its findings straight after the banner and its escape-hatch text last. With no banner (git's own
 * refusals, a hook that printed something else) the whole output, which is short.
 */
export function refusalWords(text) {
  const lines = String(text).trim().split('\n');
  const at = lines.findIndex((l) => /push refused by/i.test(l));
  return (at > 0 ? lines.slice(at) : lines).join('\n');
}

export function humanLine(r) {
  if (r.code !== 0) return `push-main refused (${r.code}): ${r.why}`;
  if (r.dryRun && r.count > 0) {
    return `dry run: would push ${r.count} commit${r.count === 1 ? '' : 's'} ${short(r.range[0])}..${short(r.target)} (nothing was pushed, and local main was not moved)\n  gate: ${r.gate}${r.inventory ? `\n  inventory: ${r.inventory.summary}` : ''}${r.leaks ? `\n  leaks: ${r.leaks.summary}` : ''}`;
  }
  if (!r.pushed) return r.why;
  const as = r.onMain.startsWith?.('as:') ? ` as ${short(r.onMain.slice(3))}` : '';
  return `pushed ${r.count} commit${r.count === 1 ? '' : 's'} ${short(r.range[0])}..${short(r.target)}; main is now ${short(r.newMain)}; ${r.onMain === 'yes' || as ? `on main${as}` : `read-back: ${r.onMain}`}${r.why ? ` (${r.why})` : ''}\n  gate: ${r.gate}${r.inventory ? `\n  inventory: ${r.inventory.summary}` : ''}${r.leaks ? `\n  leaks: ${r.leaks.summary}` : ''}${r.lockfileChanged === true ? '\n  package-lock.json changed: make its package copy now: node scripts/deps-link.mjs --make (#2543), in a checkout of the new main' : r.lockfileChanged === null ? '\n  package-lock.json: could not tell whether this push changed it; if it did, run node scripts/deps-link.mjs --make (#2543)' : ''}`;
}

const USAGE = 'usage: push-main.mjs <sha|branch> [--repo <dir>] [--remote <name>] [--partial] [--dry-run] [--json]';
const FLAGS = { '--json': 'json', '--partial': 'partial', '--dry-run': 'dryRun' };
const VALUED = { '--repo': 'repo', '--remote': 'remote' };

/**
 * #2544 — the whole argument list is read before anything runs, and anything it doesn't know is an error: an unknown
 * option (a near miss like `--dryrun` included), an option with no value or with another option as its value, a second
 * target. Returns { error } for those, so the caller stops before the first fetch.
 */
export function parseArgs(argv) {
  const o = { json: false, partial: false, dryRun: false, repo: path.resolve(HERE, '..'), remote: 'origin' };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // review: own keys only, so a stray `constructor` or `__proto__` is not a known option inherited from Object
    if (Object.hasOwn(FLAGS, a)) o[FLAGS[a]] = true;
    else if (Object.hasOwn(VALUED, a)) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('-')) return { ...o, error: `${a} needs a value${v === undefined ? '' : `, and ${v} is an option`}` };
      // review: `--repo "$UNSET"` arrives as an empty value, and path.resolve('') is the current folder
      if (!v.trim()) return { ...o, error: `${a} needs a value, and it was given an empty one` };
      o[VALUED[a]] = VALUED[a] === 'repo' ? path.resolve(v) : v;
      i++;
    } else if (a.startsWith('-')) return { ...o, error: `${a} is not an option this tool knows` };
    else rest.push(a);
  }
  if (rest.length > 1) return { ...o, error: `one target only, and this was given ${rest.length}: ${rest.join(' ')}` };
  o.target = rest[0];
  return o;
}

if (isMain(import.meta.url)) {
  const o = parseArgs(process.argv.slice(2));
  if (o.error) { process.stderr.write(`push-main refused (2): ${o.error}. Nothing was pushed.\n${USAGE}\n`); process.exit(2); }
  if (!o.target) { process.stderr.write(`${USAGE}\n`); process.exit(4); }
  const r = pushMain(o);
  process.stdout.write((o.json ? JSON.stringify(r) : humanLine(r)) + '\n');
  process.exit(r.code);
}
