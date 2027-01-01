#!/usr/bin/env node
/**
 * tools/ci-verdict.mjs — #837 2b: "is this sha GREEN in CI?", fail-closed.
 *
 * The hole, measured twice on 2026-08-30: CI ran RED on cd919c4 at 04:22Z and
 * deploy.sh served it at 04:31Z; CI ran RED on 7a9a12e at 12:04Z and deploy.sh
 * served it at 12:07Z — the second time by the seat building the fix. CI
 * REPORTS; nothing ASKED. This is the asking.
 *
 * ⛔ FAIL-CLOSED, and every non-green outcome is a DIFFERENT exit code with a
 * different remedy, because "cannot tell" and "red" and "not finished" are
 * opposite facts and a gate that renders them alike trains the bypass:
 *
 *     0  GREEN     our own test run is among the runs, and every run concluded success
 *     1  RED       a completed run concluded failure/cancelled/timed_out
 *     2  UNKNOWN   `gh` missing, not authenticated, or the API errored —
 *                  the gate could not ask. Not "no news is good news".
 *     3  NO RUN    CI has no run for this sha (not pushed? workflow off?), or only
 *                  other runs are listed, such as the code scan (#2828)
 *     4  PENDING   a run exists and has not completed — wait, don't guess
 *     5  CANCELLED the verdict was DESTROYED, not earned: ci.yml's
 *                  cancel-in-progress is keyed on the REF, so any push to
 *                  main cancels a re-run of any OLDER sha, and a re-run
 *                  OVERWRITES that sha's conclusion (#1108). The code did not
 *                  change; the record did. Remedy: re-run, then deploy.
 *                  (The original attempt survives: gh run view --attempt 1.)
 *
 * There is deliberately NO override flag. The 2026-08-30 history (#1085) is
 * what an override does within twelve hours of existing. If CI is down, the
 * remedy is to wait for CI, or to fix CI — printed, not hidden.
 *
 * Pure half exported for tests: `verdict(runs)` over the JSON `gh run list`
 * returns. The shell half is `gh run list --commit <sha> --json …`; the binary
 * is overridable (CI_VERDICT_GH) so a test can stand in a fake.
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXIT = { GREEN: 0, RED: 1, UNKNOWN: 2, NO_RUN: 3, PENDING: 4, CANCELLED: 5 };
// #2828 — our own tests, by the `name:` of .github/workflows/ci.yml. GitHub's code scan is a run on the same sha too, and
// it finishes long before the tests, so "every run passed" can be true before the tests have started.
export const OWN_WORKFLOW = 'CI';
const names = (runs) => [...new Set(runs.map((r) => r.workflowName || 'unnamed run'))].join(', ');

/** Decide from the runs `gh run list --commit <sha>` returned. */
export function verdict(runs) {
  if (!Array.isArray(runs)) return { code: EXIT.UNKNOWN, why: 'gh returned something that is not a run list' };
  if (runs.length === 0) return { code: EXIT.NO_RUN, why: 'CI has no run for this sha — was it pushed? is the workflow enabled?' };
  const pending = runs.filter((r) => r.status !== 'completed');
  if (pending.length) {
    return { code: EXIT.PENDING, why: `${pending.length} run(s) not finished (${pending.map((r) => r.status).join(', ')}) — wait for the verdict`, runs: pending };
  }
  const red = runs.filter((r) => r.conclusion !== 'success' && r.conclusion !== 'cancelled');
  if (red.length) {
    return { code: EXIT.RED, why: `${red.length} run(s) concluded ${[...new Set(red.map((r) => r.conclusion))].join('/')}: ${names(red)}`, runs: red };
  }
  const cancelled = runs.filter((r) => r.conclusion === 'cancelled');
  if (cancelled.length) {
    return { code: EXIT.CANCELLED, why: `${cancelled.length} run(s) CANCELLED — the verdict was destroyed, not earned (a later push to the same ref cancels re-runs of older shas, #1108). Re-run it: gh run rerun ${cancelled[0].databaseId ?? '<id>'}`, runs: cancelled };
  }
  const own = runs.find((r) => r.workflowName === OWN_WORKFLOW);
  if (!own) return { code: EXIT.NO_RUN, why: `no run of our own tests (${OWN_WORKFLOW}) for this sha yet, only ${names(runs)}. Not ready: a passed scan says nothing about the tests`, runs };
  return { code: EXIT.GREEN, why: `${OWN_WORKFLOW} run ${own.databaseId ?? '?'} passed; ${runs.length} run(s), all success`, runs };
}

// #1141 — gh resolves the REPOSITORY from its working directory, and deploy.sh
// invoked this tool from wherever the operator stood. From any other checkout
// gh answered "no git remotes found" and the deploy refused: a correct refusal
// to the wrong question. So the question is asked from the repository this
// tool lives in — tools/.. — never from the caller's cwd.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Ask gh, from the repository root. Any failure to ask is UNKNOWN, never a pass. */
export function askGh(sha, { gh = process.env.CI_VERDICT_GH || 'gh', cwd = REPO_ROOT } = {}) {
  if (!/^[0-9a-f]{40}$/.test(sha)) return { code: EXIT.UNKNOWN, why: `not a full 40-char sha: ${JSON.stringify(sha)} — gh matches on the full sha only` };
  const r = spawnSync(gh, ['run', 'list', '--commit', sha, '--limit', '10', '--json', 'databaseId,status,conclusion,workflowName,url'], { encoding: 'utf8', cwd });
  if (r.error) return { code: EXIT.UNKNOWN, why: `could not run ${gh}: ${r.error.message}` };
  if (r.status !== 0) return { code: EXIT.UNKNOWN, why: `${gh} exited ${r.status}: ${(r.stderr || '').trim().split('\n')[0] || '(no stderr)'}` };
  let runs;
  try { runs = JSON.parse(r.stdout); } catch (e) { return { code: EXIT.UNKNOWN, why: `${gh} output was not JSON: ${e.message}` }; }
  return verdict(runs);
}

const NAME = { 0: 'GREEN', 1: 'RED', 2: 'UNKNOWN', 3: 'NO RUN', 4: 'PENDING', 5: 'CANCELLED' };

/**
 * #2336 — `--wait`: re-ask until the verdict is final or the cap runs out, spaced, and never the thing that drains the
 * API quota. On 12-09 three `gh run watch` sessions took the account to 0/5000 (#2314); hand-written `sleep N` then
 * guessed N, and twice on 12-10 the guess landed on PENDING.
 *   - Gaps start at 2 min and stretch to 5, so a 45-minute wait is about a dozen checks of one `run list` each.
 *   - Before each wait it reads `gh api rate_limit` (free: it does not count against the quota). Under 200 left, it
 *     stops and says so: PENDING, with the budget and the reset time named.
 *   - PENDING (and NO RUN: a push takes a few seconds to register a run) keep waiting; every other code is final.
 *     At the cap the answer is PENDING, never green.
 * `now`, `sleep` and `log` are injectable so a test can run a 45-minute wait instantly.
 */
// #1793 — the server job may run 60 minutes (it was 45), so a wait started at push must outlast it: 65, not inside
// the run's own range (12-27: a watcher that stopped at 45 had its stop taken for the run's end)
export const WAIT_DEFAULT_MINUTES = 65;
const GAPS_MIN = [2, 2, 3, 3, 4, 5];
const LOW_BUDGET = 200;
const NO_RUN_GRACE_MS = 5 * 60_000;
export async function waitVerdict(sha, { gh = process.env.CI_VERDICT_GH || 'gh', cwd = REPO_ROOT, maxMinutes = WAIT_DEFAULT_MINUTES,
  now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = (l) => process.stdout.write(l + '\n') } = {}) {
  const start = now();
  const deadline = start + maxMinutes * 60_000;
  const hhmm = (t) => new Date(t).toISOString().slice(11, 16) + 'Z';
  for (let i = 0; ; i++) {
    const v = askGh(sha, { gh, cwd });
    const run = (v.runs || []).find((r) => r.status !== 'completed') || (v.runs || [])[0];
    log(`${hhmm(now())} ${NAME[v.code].toLowerCase()}${run ? ` (run ${run.databaseId ?? '?'} ${run.status})` : ''}`);
    if (v.code === EXIT.UNKNOWN) return { ...v, stopped: true, why: `${v.why} (one failed ask, not CI's verdict: rerun the wait)` };
    if (v.code !== EXIT.PENDING && v.code !== EXIT.NO_RUN) return v;
    const gap = GAPS_MIN[Math.min(i, GAPS_MIN.length - 1)] * 60_000;
    // A run registers within seconds of a push. NO RUN that outlasts the next check past 5 minutes means nothing is
    // coming (never pushed, no workflow, CI off), so say NO RUN then, never PENDING at the cap (review of b3c91826).
    if (v.code === EXIT.NO_RUN && now() + gap - start > NO_RUN_GRACE_MS) return { ...v, why: `no CI run appeared within ${NO_RUN_GRACE_MS / 60_000} min of waiting (${v.why})` };
    if (now() + gap > deadline) return { ...v, code: EXIT.PENDING, stopped: true, why: `still pending after ${maxMinutes} min (${v.why})` };
    const rl = spawnSync(gh, ['api', 'rate_limit'], { encoding: 'utf8', cwd });
    let core = null;
    try { core = JSON.parse(rl.stdout).resources.core; } catch { /* unreadable ⇒ do not keep spending blind */ }
    if (!core || typeof core.remaining !== 'number') return { ...v, code: EXIT.PENDING, stopped: true, why: `could not read the API budget (gh api rate_limit), so the wait stopped rather than spend blind` };
    if (core.remaining < LOW_BUDGET) return { ...v, code: EXIT.PENDING, stopped: true, why: `API budget low: ${core.remaining} left, resets ${hhmm(core.reset * 1000)}; the wait stopped` };
    await sleep(gap);
  }
}

/**
 * #2025 — `--explain`: say WHY a sha is red, from its failed logs and its diff (tools/ci-diagnose.mjs).
 * The exit code is still the gate's, from the runs alone: explaining never turns a red into anything else.
 * Read-only: gh run list / run view / api GET, and git diff / grep. It never pushes, reruns or deploys.
 * The diff base is `base` if given, else the base of the PR that carries the sha; with neither, nothing is
 * attributed to the diff, and the explanation says so.
 */
export async function explain(sha, { gh = process.env.CI_VERDICT_GH || 'gh', git = process.env.CI_VERDICT_GIT || 'git', cwd = REPO_ROOT, base = null } = {}) {
  const { diagnose, formatDiagnosis, tokens } = await import('./ci-diagnose.mjs');
  const run = (bin, args) => spawnSync(bin, args, { encoding: 'utf8', cwd, maxBuffer: 256 * 1024 * 1024 });
  const notes = [];
  if (!/^[0-9a-f]{40}$/.test(sha)) return { code: EXIT.UNKNOWN, text: `not a full 40-char sha: ${JSON.stringify(sha)}` };
  const r = run(gh, ['run', 'list', '--commit', sha, '--limit', '10', '--json', 'databaseId,status,conclusion,workflowName,url,attempt,event']);
  if (r.error || r.status !== 0) return { code: EXIT.UNKNOWN, text: `could not ask ${gh}: ${r.error?.message || (r.stderr || '').trim().split('\n')[0]}` };
  let runs;
  try { runs = JSON.parse(r.stdout); } catch (e) { return { code: EXIT.UNKNOWN, text: `${gh} output was not JSON: ${e.message}` }; }
  const gate = verdict(runs);
  const failedLogs = [];
  let diffFiles = [];
  let diffRead = false; // #2073: true only once git has actually read the diff
  let newTokens = [];
  // #2025 — `run list` shows only each run's LATEST attempt. A rerun that passed hides the red attempt before it, and
  // that red-then-green is the commonest flake signal there is. So the earlier attempts are asked for by number.
  const history = [];
  if (gate.code === EXIT.RED || gate.code === EXIT.GREEN) {
    for (const x of runs) {
      for (let n = 1; n < (x.attempt ?? 1); n++) {
        const v = run(gh, ['run', 'view', String(x.databaseId), '--attempt', String(n), '--json', 'status,conclusion,attempt']);
        let at = null;
        try { at = v.status === 0 ? JSON.parse(v.stdout) : null; } catch { at = null; }
        if (!at) { notes.push(`could not read attempt ${n} of run ${x.databaseId}`); continue; }
        history.push({ ...x, attempt: n, status: at.status, conclusion: at.conclusion });
        if (at.status === 'completed' && at.conclusion === 'failure') {
          const l = run(gh, ['run', 'view', String(x.databaseId), '--attempt', String(n), '--log-failed']);
          if (l.status === 0) failedLogs.push({ runId: x.databaseId, attempt: n, text: l.stdout });
          else notes.push(`could not read the failed log of run ${x.databaseId} attempt ${n}`);
        }
      }
    }
  }
  if (gate.code === EXIT.RED || failedLogs.length) {
    if (gate.code === EXIT.RED) for (const x of gate.runs) {
      const l = run(gh, ['run', 'view', String(x.databaseId), '--log-failed']);
      if (l.status === 0) failedLogs.push({ runId: x.databaseId, attempt: x.attempt ?? null, text: l.stdout });
      else notes.push(`could not read the failed log of run ${x.databaseId}`);
    }
    if (!base) {
      const p = run(gh, ['api', `repos/{owner}/{repo}/commits/${sha}/pulls`, '--jq', '.[0].base.sha // empty']);
      base = p.status === 0 && /^[0-9a-f]{40}$/.test(p.stdout.trim()) ? p.stdout.trim() : null;
    }
    if (base) {
      const names = run(git, ['diff', '--name-only', base, sha]);
      const diff = run(git, ['diff', '-U0', base, sha]);
      const tree = run(git, ['grep', '-h', '-I', '-e', '', base]);
      if (names.status === 0 && diff.status === 0 && tree.status <= 1) {
        diffFiles = names.stdout.split('\n').filter(Boolean);
        diffRead = true;
        const added = diff.stdout.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1)).join('\n');
        const had = tokens(tree.stdout);
        newTokens = [...tokens(added)].filter((t) => !had.has(t));
      } else notes.push(`git could not diff ${base.slice(0, 7)}..${sha.slice(0, 7)} here (fetch both?), so nothing is attributed to the diff`);
    } else notes.push('no PR carries this sha and no --base was given, so nothing is attributed to the diff');
  }
  // #2025 — a file that EXITED may run rows that live in a module it imports (#1760 split files). Its relative imports
  // are read at the sha, so a row located in that module can explain the exit. Unreadable here ⇒ nothing is linked.
  const { parseFailedLog } = await import('./ci-diagnose.mjs');
  const importsOf = {};
  for (const file of new Set(failedLogs.flatMap((l) => parseFailedLog(l.text).fileExited.map((e) => e.file)))) {
    const shown = run(git, ['show', `${sha}:${file}`]);
    if (shown.status !== 0) continue;
    const dir = path.posix.dirname(file);
    importsOf[file] = [...shown.stdout.matchAll(/^\s*(?:import|export)\b[^'"\n]*?(?:from\s*)?['"](\.{1,2}\/[^'"?]+)(?:\?[^'"]*)?['"]/gm)]
      .map((m) => path.posix.normalize(path.posix.join(dir, m[1])));
  }
  const d = diagnose({ sha, base, runs: [...runs, ...history], failedLogs, diffFiles, diffRead, newTokens, importsOf });
  return { code: gate.code, diagnosis: d, text: [formatDiagnosis(d), ...notes.map((n) => `(${n})`)].join('\n') };
}

function main(argv) {
  const sha = argv[2];
  if (!sha) { process.stderr.write('usage: ci-verdict.mjs <full-sha> [--explain [--base <sha>]] [--wait [--max <minutes>]]\n'); return EXIT.UNKNOWN; }
  if (argv.includes('--wait')) {
    const i = argv.indexOf('--max');
    const maxMinutes = i > 0 ? Number(argv[i + 1]) : WAIT_DEFAULT_MINUTES;
    if (!Number.isFinite(maxMinutes) || maxMinutes < 0) { process.stderr.write('--max takes a number of minutes\n'); return EXIT.UNKNOWN; }
    return waitVerdict(sha, { maxMinutes }).then((v) => {
      // #1793 — the last line says which it is: a wait that gave up has NO result, and must not read like one
      const head = v.stopped ? `no result yet: I stopped watching, and the run may still be going (${v.why})`
        : v.code === EXIT.NO_RUN ? v.why : `the run's result: ${v.why}`;
      const lines = [`   ci ${NAME[v.code]} — ${head}`];
      for (const run of v.runs || []) lines.push(`      ${run.workflowName || 'run'} ${run.status}/${run.conclusion || '—'} ${run.url || ''}`);
      process.stdout.write(lines.join('\n') + '\n');
      return v.code;
    });
  }
  if (argv.includes('--explain')) {
    const i = argv.indexOf('--base');
    return explain(sha, { base: i > 0 ? argv[i + 1] : null }).then((x) => { process.stdout.write(x.text + '\n'); return x.code; });
  }
  const v = askGh(sha);
  const lines = [`   ci ${NAME[v.code]} — ${v.why}`];
  for (const run of v.runs || []) lines.push(`      ${run.workflowName || 'run'} ${run.status}/${run.conclusion || '—'} ${run.url || ''}`);
  process.stdout.write(lines.join('\n') + '\n');
  return v.code;
}

import { realpathSync } from 'node:fs';
const isMain = (() => { try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } })();
if (isMain) Promise.resolve(main(process.argv)).then((code) => process.exit(code));
