#!/usr/bin/env node
/**
 * shipped.mjs — #2332: one call answers "is this commit on main, and is it live?"
 *
 *   node scripts/shipped.mjs <sha> [--repo <dir>] [--remote origin] [--branch main]
 *                                  [--version-url <url>] [--json]
 *
 * Replaces a hand sequence (fetch, merge-base --is-ancestor, curl /api/version, diff) whose every step could be
 * skipped or run against a stale ref. Three rules:
 *   1. It FETCHES first. `<remote>/<branch>` is a local ref; answering from it unfetched is the failure this
 *      exists to remove.
 *   2. A rebased commit ships under another sha. When the sha itself is not an ancestor, the same patch (by
 *      `git patch-id --stable`) on the target's side of the merge-base counts, reported as `as:<sha>`.
 *   3. It never says "no" for something it did not measure. A failed fetch or version read is "unknown", with a
 *      `why`, and exit 3.
 *
 * What "no" and "yes" do NOT mean:
 *   - "no" rules out an ancestor and an IDENTICAL patch only. A change that landed modified (a conflict fix, a
 *     squash) has a different patch-id and reads as "no".
 *   - "yes" is ancestry. A commit that was later reverted still reads as on main and live.
 *
 * Exit: 0 on main and live · 1 on main, not live · 2 not on main · 3 unknown.
 * Output: one human line, or with --json {sha, onMain, live, inLive, fetchedAt, why?}.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function makeGit(repo) {
  return (args, input) => execFileSync('git', ['-C', repo, ...args],
    { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 }).trim();
}

function tryGit(git, args) { try { return { ok: true, out: git(args) }; } catch (e) { return { ok: false, err: e }; } }

function resolve(git, ref) {
  const r = tryGit(git, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return r.ok && r.out ? r.out : null;
}

function patchIds(git, range) {
  const log = tryGit(git, ['log', '-p', '--no-color', '--no-merges', '--format=commit %H', range]);
  if (!log.ok || !log.out) return new Map();
  const out = execFileSync('git', ['patch-id', '--stable'], { input: log.out + '\n', encoding: 'utf8' });
  const m = new Map();
  for (const line of out.split('\n')) { const [pid, c] = line.split(' '); if (pid && c && !m.has(pid)) m.set(pid, c); }
  return m;
}

/** Is `sha` contained in `target`'s history? 'yes' | 'no' | 'as:<sha>'. Both must already resolve. */
export function contains(git, sha, target) {
  if (tryGit(git, ['merge-base', '--is-ancestor', sha, target]).ok) return 'yes';
  const mb = tryGit(git, ['merge-base', sha, target]);
  const own = patchIds(git, `${sha}^!`);
  const [pid] = own.keys();
  if (!pid) return 'no';
  const theirs = patchIds(git, mb.ok && mb.out ? `${mb.out}..${target}` : target);
  const hit = theirs.get(pid);
  return hit ? `as:${hit}` : 'no';
}

export async function readLive(url, timeoutMs = 5000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { ok: false, why: `version read: HTTP ${res.status} from ${url}` };
    const body = await res.json();
    const sha = typeof body?.sha === 'string' ? body.sha : null;
    return sha ? { ok: true, sha } : { ok: false, why: `version read: no "sha" in the body from ${url}` };
  } catch (e) {
    return { ok: false, why: `version read failed at ${url}: ${e.cause?.code || e.name || e.message}` };
  }
}

export async function shipped({ sha, repo, remote = 'origin', branch = 'main', versionUrl }) {
  const git = makeGit(repo);
  const why = [];
  const result = { sha, onMain: 'unknown', live: 'unknown', inLive: 'unknown', fetchedAt: null };

  const fetched = tryGit(git, ['fetch', '-q', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`]);
  if (fetched.ok) result.fetchedAt = new Date().toISOString();
  else why.push(`fetch from ${remote} failed, so ${remote}/${branch} may be stale`);

  const full = resolve(git, sha);
  if (full) result.sha = full;
  else why.push(`${sha} does not resolve to a commit in ${repo}`);

  const main = resolve(git, `refs/remotes/${remote}/${branch}`);
  if (fetched.ok && full && main) result.onMain = contains(git, full, main);

  const live = versionUrl ? await readLive(versionUrl) : { ok: false, why: 'no --version-url given' };
  if (live.ok) {
    result.live = live.sha;
    const liveFull = resolve(git, live.sha);
    if (full && liveFull) result.inLive = contains(git, full, liveFull);
    else if (!liveFull) why.push(`the live sha ${live.sha} is not in ${repo}, even after the fetch`);
  } else why.push(live.why);

  if (why.length) result.why = why.join('; ');
  return result;
}

export function exitCode(r) {
  if (r.onMain === 'unknown') return 3;
  if (r.onMain === 'no') return 2;
  if (r.inLive === 'unknown') return 3;
  if (r.inLive === 'no') return 1;
  return 0;
}

export function humanLine(r) {
  const short = (s) => (s && /^[0-9a-f]{12,}$/.test(s) ? s.slice(0, 8) : s);
  const as = (v) => (v.startsWith('as:') ? ` as ${short(v.slice(3))}` : '');
  const main = r.onMain === 'unknown' ? 'main: UNKNOWN'
    : r.onMain === 'no' ? 'NOT on main (no ancestor, no identical patch)' : `on main${as(r.onMain)}`;
  const live = r.inLive === 'unknown' ? 'live: UNKNOWN'
    : r.inLive === 'no' ? `not live (live is ${short(r.live)})` : `live${as(r.inLive)} (live is ${short(r.live)})`;
  return `${short(r.sha)}: ${main}; ${live}${r.why ? ` (${r.why})` : ''}`;
}

function parseArgs(argv) {
  const o = { json: false, repo: path.resolve(HERE, '..'), remote: 'origin', branch: 'main',
    versionUrl: process.env.SHIPPED_VERSION_URL || `http://localhost:${process.env.SCRUM_PORT || 3141}/api/version` };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--repo') o.repo = path.resolve(argv[++i]);
    else if (a === '--remote') o.remote = argv[++i];
    else if (a === '--branch') o.branch = argv[++i];
    else if (a === '--version-url') o.versionUrl = argv[++i];
    else rest.push(a);
  }
  o.sha = rest[0];
  return o;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const o = parseArgs(process.argv.slice(2));
  if (!o.sha) { process.stderr.write('usage: shipped.mjs <sha> [--repo dir] [--version-url url] [--json]\n'); process.exit(3); }
  const r = await shipped(o);
  process.stdout.write((o.json ? JSON.stringify(r) : humanLine(r)) + '\n');
  process.exit(exitCode(r));
}
