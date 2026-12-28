/**
 * #1588 — the HOST-PRESERVATION guard for a full test suite on a host that is also running production.
 *
 * Measured 2026-10-27 (#1487): concurrent test load on this host made production card reads time out (503) while the
 * executor's /health still answered. The suite lock (#1283) orders runs that take it; this guard protects the host from
 * load the lock never sees (another session's tests, a heavy build). Two halves, one rule:
 *
 *   LAUNCH   load already over the ceiling → the run does not start (exit 75), and says why in one line
 *   MID-RUN  load over the ceiling for two consecutive samples → the run SELF-ABORTS through the runner's ordered
 *            teardown (exit 75), with a line that cannot be mistaken for a hang-kill, a duration cap, or a verdict
 *
 * ⚠️ The ceiling is PROVISIONAL: the host's core count, until #1487's unmeasured cell (a throttled full suite ALONE on a
 * quiet host) gives a measured number. Override with RUN_TESTS_LOAD_CEILING. It is never tuned to make one night pass.
 *
 * #2761 — ON FOR EVERY LOCAL RUN, whatever its list or concurrency: the ceiling counts the host's load, and a subset of
 * 77 files, or 111 run one at a time, loads it as surely as a full suite (12-28: load 9–12 while board reads timed out).
 * Off under CI (a CI runner shares its host with no production), off when RUN_TESTS_HOST_GUARD=off (said aloud at launch,
 * never silent), and off for a run started INSIDE another run: the runner marks each test file it starts with
 * RUN_TESTS_GUARDED_BY=<its pid>, and a run whose marker names one of ITS OWN ANCESTORS leaves the guarding to that outer
 * run (said aloud). A marker naming anything else (a leftover in someone's shell, a process that merely happens to be
 * alive) is ignored and said so: only ancestry switches the guard off. A bare `node --test` never passes through here.
 * Test seam: RUN_TESTS_LOAD_PROBE names a file whose number is read as the 1-minute load instead of os.loadavg().
 */
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

export const HOST_GUARD_EXIT = 75;   // EX_TEMPFAIL: the host was not fit for the run; nothing about the code was judged

/** The pids above this process, nearest first (from `ps`, so a leftover env value cannot stand in for one). */
export function ancestorPids(start = process.ppid, { max = 64 } = {}) {
  const out = [];
  let pid = start;
  while (Number.isInteger(pid) && pid > 1 && out.length < max && !out.includes(pid)) {
    out.push(pid);
    let next = NaN;
    try { next = Number(String(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).trim()); } catch { break; }
    pid = next;
  }
  return out;
}

export const GUARDED_BY_VAR = 'RUN_TESTS_GUARDED_BY';

export function hostGuardConfig(env = process.env, cores = os.availableParallelism(), { ancestors = () => ancestorPids() } = {}) {
  const ci = env.CI === 'true' || env.CI === '1';
  const off = env.RUN_TESTS_HOST_GUARD === 'off';
  const markerRaw = env[GUARDED_BY_VAR];
  const marker = markerRaw != null && /^\d+$/.test(String(markerRaw).trim()) ? Number(String(markerRaw).trim()) : null;
  const outer = !ci && !off && marker != null && ancestors().includes(marker) ? marker : null;
  const staleMarker = markerRaw != null && String(markerRaw) !== '' && outer == null && !ci && !off ? String(markerRaw) : null;
  const requested = Number(env.RUN_TESTS_LOAD_CEILING);
  const ceiling = Number.isFinite(requested) && requested > 0 ? requested : cores;
  const interval = Number(env.RUN_TESTS_LOAD_INTERVAL_MS);
  return {
    enabled: !ci && !off && outer == null,
    why: ci ? 'CI' : off ? 'RUN_TESTS_HOST_GUARD=off' : outer != null ? 'nested' : null,
    outer,
    staleMarker,
    ceiling,
    provisional: !(Number.isFinite(requested) && requested > 0),
    intervalMs: Number.isFinite(interval) && interval >= 50 ? interval : 5000,
    probe: env.RUN_TESTS_LOAD_PROBE || null,
  };
}

/** the 1-minute load average, or the test probe's number */
export function sampleLoad(cfg) {
  if (cfg.probe) {
    const n = Number(String(fs.readFileSync(cfg.probe, 'utf8')).trim());
    if (Number.isFinite(n)) return n;
  }
  return os.loadavg()[0];
}

const ceilingText = (cfg) => `${cfg.ceiling}${cfg.provisional ? ' (provisional: the core count, until #1487 measures it)' : ''}`;

// #2761 — where the run was when the guard stopped it: how many files had finished, and which were running then (the
// spike's likeliest source). Said only when the runner hands its counts in.
function filesText(files) {
  if (typeof files !== 'function') return '';
  let f; try { f = files(); } catch { return ''; }
  if (!f || !Number.isInteger(f.done) || !Number.isInteger(f.total)) return '';
  const running = Array.isArray(f.running) && f.running.length ? `; running then: ${f.running.join(', ')}` : '';
  return ` Files: ${f.done} of ${f.total} finished${running}.`;
}

/** LAUNCH: a line to print, and whether to refuse. */
export function launchCheck(cfg) {
  if (!cfg.enabled) {
    if (cfg.why === 'RUN_TESTS_HOST_GUARD=off') return { refuse: false, line: '# host guard: OFF (RUN_TESTS_HOST_GUARD=off): this run has no host-load protection' };
    if (cfg.why === 'nested') return { refuse: false, line: `# host guard: the outer run guards (pid ${cfg.outer}): this run was started inside it` };
    return { refuse: false, line: null };
  }
  const load = sampleLoad(cfg);
  const stale = cfg.staleMarker != null ? `# host guard: ignored ${GUARDED_BY_VAR}=${cfg.staleMarker}: not one of this run's parents, so it does not switch the guard off\n` : '';
  const r = launchLine(cfg, load);
  return { refuse: r.refuse, line: `${stale}${r.line}` };
}
function launchLine(cfg, load) {
  if (load > cfg.ceiling) {
    return { refuse: true, line: `# host guard: REFUSED to start: load ${load.toFixed(2)} is over the ceiling ${ceilingText(cfg)} (#1588, #1487). Nothing was run. A busy machine makes tests fail for no reason, and slows a board running on it. Try again when it's quieter, raise RUN_TESTS_LOAD_CEILING, or set RUN_TESTS_HOST_GUARD=off.` };
  }
  return { refuse: false, line: `# host guard: on, load ${load.toFixed(2)}, ceiling ${ceilingText(cfg)}, sampled every ${cfg.intervalMs} ms` };
}

/**
 * MID-RUN: sample on an interval; two consecutive samples over the ceiling call `abort(line)` once.
 * Returns a stop function. The timer never holds the process open.
 */
export function startGuard(cfg, { abort, rowsRun = () => 0, files = null, now = () => new Date().toISOString(), sample = () => sampleLoad(cfg) }) {
  if (!cfg.enabled) return () => {};
  let over = 0, fired = false;
  const t = setInterval(() => {
    if (fired) return;
    let load;
    try { load = sample(); } catch { return; }
    over = load > cfg.ceiling ? over + 1 : 0;
    if (over >= 2) {
      fired = true;
      clearInterval(t);
      abort(`# self-aborted: load crossed ${load.toFixed(2)} at ${now()} (ceiling ${ceilingText(cfg)}), rows run ${rowsRun()}, host-preservation guard (#1588). This run is INCOMPLETE: no verdict, and its rows are not full-suite evidence.${filesText(files)}`);
    }
  }, cfg.intervalMs);
  t.unref();
  return () => clearInterval(t);
}
