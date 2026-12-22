#!/usr/bin/env node
/**
 * #1588 slice 1 — THE LOCAL FULL-SUITE LAUNCH LOCK AND LAUNCH-HOURS GATE.
 *
 * What this protects: a full local suite (scripts/run-tests.sh with no file args, the scheduled
 * suite-watch that invokes it, and the local browser-lane entrypoint run-tests.js) is heavy enough to
 * make the host unfit for production and for another run. So:
 *
 *   HOURS  read per machine from ~/.config/manyhands/test-hours.json (override for tests with
 *          RUN_TESTS_HOURS_FILE). The file names the weekdays and weekends windows in local time;
 *          a machine without the file has NO hours rule and one line says so. A file that cannot
 *          be read, parsed or validated refuses the launch and names the file. Hours are checked
 *          at LAUNCH only: this is not a kill-at-07 deadline. RUN_TESTS_FORCE_HOURS=1 bypasses
 *          launch hours only, says so on stdout, and never disables the lock or the host guard.
 *   LOCK   one atomic host-wide lock, shared by every clone, worktree and seat on this Mac. The
 *          default is /private/tmp/manyhands-full-suite.lock on macOS (a fixed host path, never a
 *          checkout-relative or per-tempdir one). Tests override it with RUN_TESTS_SUITE_LOCK_DIR
 *          (directory) or RUN_TESTS_SUITE_LOCK (exact file path).
 *   OWNER  the lock record carries a unique run id, canonical cwd, commit, holder pid and the
 *          holder process's start identity/time, plus an internal process-ownership token used only
 *          to verify that owned descendants are gone. No board token or credential is read, written
 *          or printed here.
 *   CI     CI is unchanged: CI=true/1 skips launch hours and this lock entirely.
 *   SUBSET explicit file arguments to run-tests.sh are unchanged and never take this lock.
 *
 * ATOMICITY AND RECOVERY
 * ----------------------
 * The lock is a file created by hard-linking a complete, fsynced claim file into place (link(2) is
 * atomic and fails EEXIST). There is no empty-file write window. Contenders read the complete record
 * on EEXIST. A live owner is refused by name and since. A dead owner (process gone, zombie, or the
 * pid now belongs to a process with a different start identity — PID reuse is NOT the same run) is
 * recovered under a separate atomic recovery-coordination file (<lock>.recover), so concurrent
 * contenders have exactly one winner. Before removing the dead lock, the recoverer scans for any
 * live process carrying the dead owner's process token: if inspection is unavailable/undecidable or
 * any owned process is alive, it REFUSES and leaves the lock in place (fail-closed, nothing killed).
 * Only after the dead owner and all owned descendants are verified gone does it remove the old lock
 * and try to acquire. The recovery line names the dead owner. Recovery never signals a process.
 *
 * RELEASE
 * -------
 * Only the owning run (run id + holder pid/start identity) may release. Release first verifies via
 * the existing ordered process inspection (scripts/suite-tmp.mjs / proc-env-owned.py on macOS,
 * /proc on Linux) that no live process carries the run's process token — this includes browser
 * descendants, which inherit the token from the test process. If any owned process is alive or the
 * process table cannot be inspected, release REFUSES and the lock is retained. On success the lock
 * is removed and the run is announced as released.
 *
 * FAIL-CLOSED CASES (documented on purpose):
 *   · a lock file that is unreadable, empty or malformed is never auto-removed;
 *   · a holder whose liveness or start identity cannot be determined is treated as alive/unverifiable;
 *   · an owned descendant that is alive (or undecidable) blocks both release and next-run recovery;
 *   · a recovery-coordination file left by a crashed recoverer is not auto-removed — status names it
 *     and it must be removed by hand after checking no owned processes remain;
 *   · SIGKILL of the holder runs no release path: the next run recovers only after the owner process
 *     is gone/never reused AND no owned process remains alive.
 *
 * CLI
 * ---
 *   node scripts/suite-lock.mjs status
 *       Read-only, local, credential-free: prints FREE, or the holder (run id, cwd, commit, pid,
 *       process start, since, lock path) and whether the owner process is alive. Never modifies files.
 *   node scripts/suite-lock.mjs acquire --pid <holder-pid> --cwd <dir> [--run-id <id>]
 *       [--process-token <token>] [--env-out <file>]
 *       Enforces launch hours then takes (or safely inherits) the lock. Exit 0 + announcement lines
 *       on success; exit SUITE_GATE_EXIT (75) + one REFUSED line on refusal. --env-out writes
 *       RUN_ID=, TOKEN=, INHERITED= (safe hex/uuid values) for scripts/run-tests.sh.
 *   node scripts/suite-lock.mjs release --pid <holder-pid> --run-id <id> [--cwd <dir>]
 *       [--wait-ms <ms>]
 *       Verifies ownership and that no owned descendants remain, then removes the lock. Exit 0 on
 *       release (or already-free no-op); nonzero and leaves the lock on refusal.
 *
 * Test seams (documented, no credentials): RUN_TESTS_SUITE_LOCK_DIR / RUN_TESTS_SUITE_LOCK choose
 * the lock path; RUN_TESTS_HOURS_FILE chooses the hours setting file; RUN_TESTS_NOW (ISO local
 * timestamp) stands in for the clock; RUN_TESTS_FORCE_HOURS=1 is the documented hours-only bypass.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ownedProcesses } from './suite-tmp.mjs';

export const SUITE_GATE_EXIT = 75;   // EX_TEMPFAIL: not launched (hours or lock); no test was judged
export const RECOVERY_WAIT_MS = 1000;
const PS = '/bin/ps';
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function isCiEnv(env = process.env) {
  return env.CI === 'true' || env.CI === '1';
}

/** The one host-wide default; every clone/worktree/seat resolves the same path. */
export function defaultLockPath(env = process.env) {
  if (env.RUN_TESTS_SUITE_LOCK) return path.resolve(env.RUN_TESTS_SUITE_LOCK);
  const dir = env.RUN_TESTS_SUITE_LOCK_DIR
    ? path.resolve(env.RUN_TESTS_SUITE_LOCK_DIR)
    : (process.platform === 'darwin' ? '/private/tmp' : '/tmp');
  return path.join(dir, 'manyhands-full-suite.lock');
}

export function resolveNow(env = process.env, fallback = new Date()) {
  if (env.RUN_TESTS_NOW) {
    const d = new Date(env.RUN_TESTS_NOW);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return fallback;
}

/** The per-machine hours setting; also the tests' own path via RUN_TESTS_HOURS_FILE. */
export function defaultHoursPath(env = process.env) {
  if (env.RUN_TESTS_HOURS_FILE) return path.resolve(env.RUN_TESTS_HOURS_FILE);
  return path.join(os.homedir(), '.config', 'manyhands', 'test-hours.json');
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const pad2 = (n) => String(n).padStart(2, '0');
const localStamp = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())} local (${DAYS[d.getDay()]})`;

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const toMinutes = (s) => {
  const m = HHMM_RE.exec(s);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

/**
 * Read the machine's launch-hours setting. Shape:
 *   { "weekdays": "any" | { "start": "HH:MM", "end": "HH:MM" },
 *     "weekends": "any" | { "start": "HH:MM", "end": "HH:MM" } }
 * A window with start > end crosses midnight. No file means no rule; an unreadable, malformed
 * or invalid file is returned as invalid so the caller refuses and names it.
 */
export function readHoursPolicy(env = process.env) {
  const file = defaultHoursPath(env);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return { state: 'none', file };
    return { state: 'invalid', file, why: `cannot read it (${e.code || e.message})` };
  }
  let obj;
  try { obj = JSON.parse(raw); }
  catch (e) { return { state: 'invalid', file, why: `invalid JSON (${e.message})` }; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { state: 'invalid', file, why: 'expected a JSON object' };
  }
  const unknown = Object.keys(obj).filter((k) => k !== 'weekdays' && k !== 'weekends');
  if (unknown.length) return { state: 'invalid', file, why: `unknown key(s): ${unknown.join(', ')}` };
  const parseWindow = (spec, key) => {
    if (spec === 'any') return { any: true, text: 'anytime' };
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new Error(`"${key}" must be "any" or {"start":"HH:MM","end":"HH:MM"}`);
    }
    const extra = Object.keys(spec).filter((k) => k !== 'start' && k !== 'end');
    if (extra.length) throw new Error(`"${key}" has unknown key(s): ${extra.join(', ')}`);
    if (typeof spec.start !== 'string' || typeof spec.end !== 'string') {
      throw new Error(`"${key}" needs "start" and "end" as HH:MM strings`);
    }
    const start = toMinutes(spec.start);
    const end = toMinutes(spec.end);
    if (start === null) throw new Error(`"${key}.start" is not a valid HH:MM time: ${JSON.stringify(spec.start)}`);
    if (end === null) throw new Error(`"${key}.end" is not a valid HH:MM time: ${JSON.stringify(spec.end)}`);
    if (start === end) return { any: true, text: 'anytime' };
    return { any: false, start, end, text: `${spec.start}–${spec.end}` };
  };
  try {
    if (!('weekdays' in obj)) throw new Error('missing "weekdays"');
    if (!('weekends' in obj)) throw new Error('missing "weekends"');
    const weekdays = parseWindow(obj.weekdays, 'weekdays');
    const weekends = parseWindow(obj.weekends, 'weekends');
    return { state: 'set', file, weekdays, weekends };
  } catch (e) {
    return { state: 'invalid', file, why: e.message };
  }
}

function inHoursWindow(rule, minutes) {
  if (rule.any) return true;
  if (rule.start < rule.end) return minutes >= rule.start && minutes < rule.end;
  return minutes >= rule.start || minutes < rule.end;
}

const describeHours = (p) => `weekdays ${p.weekdays.text}, weekends ${p.weekends.text} local`;

/**
 * Launch-hours policy from the machine setting. Returns { allowed, forced, weekend, line }.
 * Weekday/weekend windows are read from the file; a missing file means no hours rule (and one
 * line says so). Force bypasses hours ONLY and says so. An invalid file refuses even when forced.
 */
export function launchHours(now = new Date(), env = process.env) {
  const forceRaw = env.RUN_TESTS_FORCE_HOURS;
  const forced = forceRaw === '1' || forceRaw === 'true';
  const policy = readHoursPolicy(env);
  if (policy.state === 'invalid') {
    return {
      allowed: false, forced: false, weekend: false,
      line: `# suite hours: REFUSED — cannot use launch-hours file ${policy.file}: ${policy.why}; nothing was run.`,
    };
  }
  if (policy.state === 'none') {
    const line = forced
      ? `# suite hours: no rule — ${policy.file} was not found, so there are no launch hours to bypass; RUN_TESTS_FORCE_HOURS=${forceRaw} changes nothing else.`
      : `# suite hours: no rule — ${policy.file} was not found, so local full suites may launch at any time on this machine.`;
    return { allowed: true, forced, weekend: false, line };
  }
  const day = now.getDay();
  const weekend = day === 0 || day === 6;
  const rule = weekend ? policy.weekends : policy.weekdays;
  const inWindow = inHoursWindow(rule, now.getHours() * 60 + now.getMinutes());
  if (forced) {
    return {
      allowed: true, forced: true, weekend,
      line: `# suite hours: FORCED by RUN_TESTS_FORCE_HOURS=${forceRaw} at ${localStamp(now)} — bypasses launch hours ONLY (${describeHours(policy)} per ${policy.file}); the suite lock and host guard still apply.`,
    };
  }
  if (inWindow) return { allowed: true, forced: false, weekend, line: null };
  return {
    allowed: false, forced: false, weekend,
    line: `# suite hours: REFUSED to launch a local full suite at ${localStamp(now)} — allowed ${describeHours(policy)} (per ${policy.file}); set RUN_TESTS_FORCE_HOURS=1 to bypass launch hours only (never the lock or host guard). Nothing was run.`,
  };
}

/** Read a process's start identity/time. Unknown is never treated as gone (fail-closed). */
const DARWIN_PROC_START = `import ctypes, ctypes.util, struct, sys
pid = int(sys.argv[1])
try:
    lib = ctypes.CDLL(ctypes.util.find_library('proc') or '/usr/lib/libproc.dylib')
except Exception:
    print('UNKNOWN'); raise SystemExit(0)
buf = ctypes.create_string_buffer(136)
r = lib.proc_pidinfo(pid, 3, 0, buf, 136)
if r != 136:
    print('NOINFO'); raise SystemExit(0)
raw = buf.raw
status = struct.unpack_from('<I', raw, 4)[0]
sec = struct.unpack_from('<Q', raw, 120)[0]
usec = struct.unpack_from('<Q', raw, 128)[0]
print(('ZOMBIE' if status == 5 else 'ALIVE') + ' %d.%06d' % (sec, usec))
`;

export function probeProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return { state: 'gone', start: null };
  if (process.platform === 'linux') {
    let raw;
    try { raw = fs.readFileSync(`/proc/${pid}/stat`, 'latin1'); }
    catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ESRCH') return { state: 'gone', start: null };
      return { state: 'unknown', start: null, why: e.code || e.message };
    }
    const end = raw.lastIndexOf(')');
    if (end < 0) return { state: 'unknown', start: null, why: 'unparseable /proc stat' };
    const parts = raw.slice(end + 2).trim().split(/\s+/);
    if (parts.length < 20) return { state: 'unknown', start: null, why: 'short /proc stat' };
    const stat = parts[0];
    const startTicks = parts[19];
    let boot = '';
    try { boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { /* optional identity salt */ }
    if (stat === 'Z' || stat === 'X') return { state: 'gone', start: `${boot}:${startTicks}`, zombie: true };
    return { state: 'alive', start: `${boot}:${startTicks}`, stat };
  }
  if (process.platform === 'darwin') {
    // Direct kernel process info (start time with microsecond identity); no ps/PATH dependency.
    const r = spawnSync('/usr/bin/python3', ['-c', DARWIN_PROC_START, String(pid)], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
    });
    const line = String(r.stdout || '').trim();
    if (line === 'ZOMBIE' || /^ZOMBIE /.test(line)) return { state: 'gone', start: line.split(' ')[1] || null, zombie: true };
    if (line.startsWith('ALIVE ')) return { state: 'alive', start: line.slice(6).trim(), stat: 'alive' };
    // NOINFO / UNKNOWN / spawn failure: distinguish only a definite ESRCH; anything else is unknown.
    if (line === 'NOINFO') {
      try { process.kill(pid, 0); }
      catch (e) { if (e.code === 'ESRCH') return { state: 'gone', start: null }; return { state: 'unknown', start: null, why: e.code || e.message }; }
      return { state: 'unknown', start: null, why: 'process info unavailable for a live pid' };
    }
    if (line === 'UNKNOWN' || r.error || r.status !== 0) {
      return { state: 'unknown', start: null, why: r.error?.message || 'process start probe unavailable' };
    }
    return { state: 'unknown', start: null, why: `unparseable process start probe: ${JSON.stringify(line)}` };
  }
  // Portable fallback for other hosts: ps start time plus state.
  const r = spawnSync(PS, ['-o', 'lstart=', '-o', 'stat=', '-p', String(pid)], {
    encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' },
  });
  if (r.error) return { state: 'unknown', start: null, why: r.error.message };
  if (r.status !== 0 || !String(r.stdout || '').trim()) {
    try { process.kill(pid, 0); }
    catch (e) { if (e.code === 'ESRCH') return { state: 'gone', start: null }; return { state: 'unknown', start: null, why: e.code || e.message }; }
    return { state: 'unknown', start: null, why: 'ps returned no row for a live pid' };
  }
  const line = String(r.stdout).trim().split('\n')[0].trim();
  const m = /^(.*\d{4})\s+(\S+)$/.exec(line);
  if (!m) return { state: 'unknown', start: null, why: `unparseable ps row: ${JSON.stringify(line)}` };
  const start = m[1].trim();
  if (m[2].startsWith('Z')) return { state: 'gone', start, zombie: true };
  return { state: 'alive', start, stat: m[2] };
}

function canonicalCwd(cwd) {
  const abs = path.resolve(cwd || process.cwd());
  try { return fs.realpathSync(abs); } catch { return abs; }
}

export function resolveCommit(cwd) {
  for (const git of ['git', '/usr/bin/git']) {
    const r = spawnSync(git, ['-C', cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    if (r.status === 0 && /^[0-9a-f]{40,64}$/i.test(String(r.stdout || '').trim())) return String(r.stdout).trim();
  }
  return 'unknown';
}

function validateOwner(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return 'not a JSON object';
  if (o.schema !== 1) return 'schema is not 1';
  for (const k of ['runId', 'cwd', 'commit', 'runToken', 'processStart', 'acquiredAt']) {
    if (typeof o[k] !== 'string' || !o[k]) return `${k} is missing or not a string`;
  }
  if (!Number.isInteger(o.pid) || o.pid <= 1) return 'pid is not a valid process id';
  return null;
}

function validateRecovery(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return 'not a JSON object';
  if (o.kind !== 'recovery') return 'kind is not recovery';
  if (!Number.isInteger(o.pid) || o.pid <= 1) return 'pid is not a valid process id';
  if (typeof o.processStart !== 'string' || !o.processStart) return 'processStart missing';
  if (typeof o.token !== 'string' || !o.token) return 'token missing';
  return null;
}

function readJsonFile(file, validate) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return { missing: true };
    return { ok: false, why: `unreadable (${e.code || e.message})` };
  }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (e) { return { ok: false, raw, why: `not JSON (${e.message})` }; }
  const why = validate(parsed);
  if (why) return { ok: false, raw, why: `malformed record (${why})` };
  return { ok: true, raw, owner: parsed };
}

function ensureLockDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); }
  catch (e) { return `cannot create lock directory ${dir}: ${e.code || e.message}`; }
  return null;
}

function writeClaimFile(dir, lockPath, content) {
  const tmp = path.join(dir, `.${path.basename(lockPath)}.claim.${process.pid}.${randomUUID()}`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  return tmp;
}

/** Atomic create: link(2) publishes a complete record or fails EEXIST. */
function linkClaim(claim, dest) {
  try { fs.linkSync(claim, dest); return true; }
  catch (e) { if (e.code === 'EEXIST') return false; throw e; }
  finally { try { fs.unlinkSync(claim); } catch { /* already gone */ } }
}

const ownerSummary = (o, lockPath) =>
  `run ${o.runId} · cwd ${o.cwd} · commit ${o.commit} · pid ${o.pid} (start ${o.processStart}) since ${o.acquiredAt} · lock ${lockPath}`;

function refusal(line, extra = {}) {
  const text = line.startsWith('# suite lock:') ? line : `# suite lock: ${line}`;
  return { refused: true, acquired: false, inherited: false, line: text, lines: [text], ...extra };
}

function inspectOwned(runToken) {
  try { return ownedProcesses(runToken); }
  catch (e) { return { ok: false, why: e?.message || String(e) }; }
}

function ownedText(owned) {
  const parts = [];
  if (owned.pids?.length) parts.push(`live owned process(es) ${owned.pids.join(', ')}`);
  if (owned.undecidable?.length) parts.push(`process(es) whose ownership could not be decided ${owned.undecidable.join(', ')}`);
  return parts.join('; ');
}

/**
 * A live ancestor run's lock can be safely reused by nested wrappers (suite-watch invoking
 * run-tests.sh, a full fixture run inside the suite): the record must match both ids and the
 * owner process must still be alive with the recorded start identity.
 */
export function inheritedLock(env = process.env) {
  const runId = env.RUN_TESTS_SUITE_LOCK_RUN_ID;
  const token = env.RUN_TESTS_SUITE_LOCK_TOKEN;
  if (!runId || !token) return null;
  const lockPath = defaultLockPath(env);
  const cur = readJsonFile(lockPath, validateOwner);
  if (!cur.ok) return null;
  const o = cur.owner;
  if (o.runId !== runId || o.runToken !== token) return null;
  const st = probeProcess(o.pid);
  if (st.state !== 'alive' || st.start !== o.processStart) return null;
  return { owner: o, lockPath };
}

/** Lower-level lock acquisition (no hours check): used by openSuiteGate and tests. */
export function acquireSuiteLock({
  cwd = process.cwd(), pid = process.ppid || process.pid, runId = randomUUID(),
  processToken = randomUUID(), env = process.env, now = new Date(),
  waitForRecoveryMs = RECOVERY_WAIT_MS, lockPath = defaultLockPath(env),
} = {}) {
  const dir = path.dirname(lockPath);
  const dirProblem = ensureLockDir(dir);
  if (dirProblem) return refusal(`REFUSED — cannot use lock directory: ${dirProblem}. Nothing was run.`, { kind: 'lock' });
  const holder = probeProcess(pid);
  if (holder.state !== 'alive' || !holder.start) {
    return refusal(`REFUSED — holder process pid ${pid} is not verifiably alive (${holder.why || holder.state}); fail-closed, no lock taken. Nothing was run.`, { kind: 'lock' });
  }
  const canon = canonicalCwd(cwd);
  const record = {
    schema: 1, runId, pid, processStart: holder.start, cwd: canon,
    commit: resolveCommit(canon), runToken: processToken,
    acquiredAt: (now instanceof Date ? now : new Date(now)).toISOString(),
  };
  const body = `${JSON.stringify(record)}\n`;
  const deadline = Date.now() + Math.max(0, waitForRecoveryMs);

  for (;;) {
    let claim;
    try { claim = writeClaimFile(dir, lockPath, body); }
    catch (e) { return refusal(`REFUSED — could not write lock claim in ${dir}: ${e.code || e.message}. Nothing was run.`, { kind: 'lock' }); }
    let linked = false;
    try { linked = linkClaim(claim, lockPath); }
    catch (e) { return refusal(`REFUSED — could not publish lock ${lockPath}: ${e.code || e.message}. Nothing was run.`, { kind: 'lock' }); }
    if (linked) {
      return {
        acquired: true, inherited: false, refused: false, owner: record, runId: record.runId, token: record.runToken, lockPath,
        lines: [`# suite lock: ACQUIRED ${ownerSummary(record, lockPath)}`],
      };
    }

    const cur = readJsonFile(lockPath, validateOwner);
    if (cur.missing) { if (Date.now() < deadline) continue; return refusal('REFUSED — lock changed while inspecting it; try again. Nothing was run.', { kind: 'lock' }); }
    if (!cur.ok) {
      return refusal(`REFUSED — lock exists at ${lockPath} but is ${cur.why}; fail-closed, left in place (verify by hand before removing it). Nothing was run.`, { kind: 'lock' });
    }
    const owner = cur.owner;
    const st = probeProcess(owner.pid);
    if (st.state === 'unknown') {
      return refusal(`REFUSED — cannot verify owner process of ${ownerSummary(owner, lockPath)} (${st.why || 'unknown'}); fail-closed, lock retained. Nothing was run.`, { kind: 'lock' });
    }
    if (st.state === 'alive' && st.start === owner.processStart) {
      return refusal(`REFUSED — held by ${ownerSummary(owner, lockPath)}. Nothing was run.`, { kind: 'lock', holder: owner });
    }
    const deadReason = st.state === 'gone'
      ? 'owner process is gone'
      : (st.state === 'alive' ? 'owner PID was reused by a different process (start identity differs)' : `owner process unverifiable (${st.why || 'unknown'})`);

    // The lock owner is dead/reused. Coordinate stale recovery atomically so only one contender
    // recovers; a live recovery-coordinator is awaited briefly, a dead one fails closed.
    const recoverPath = `${lockPath}.recover`;
    const recovery = {
      kind: 'recovery', pid: process.pid, processStart: probeProcess(process.pid).start || 'unknown',
      token: randomUUID(), at: new Date().toISOString(),
    };
    let recoveryHeld = false;
    try {
      const rclaim = writeClaimFile(dir, recoverPath, `${JSON.stringify(recovery)}\n`);
      recoveryHeld = linkClaim(rclaim, recoverPath);
    } catch (e) {
      return refusal(`REFUSED — could not write stale-recovery coordination in ${dir}: ${e.code || e.message}; fail-closed. Nothing was run.`, { kind: 'lock' });
    }
    if (!recoveryHeld) {
      const rc = readJsonFile(recoverPath, validateRecovery);
      if (rc.ok) {
        const rst = probeProcess(rc.owner.pid);
        if (rst.state === 'alive' && rst.start === rc.owner.processStart) {
          if (Date.now() < deadline) { sleepSync(25); continue; }
          return refusal(`REFUSED — held by ${ownerSummary(owner, lockPath)}; stale recovery is in progress by pid ${rc.owner.pid} since ${rc.owner.at}. Nothing was run.`, { kind: 'lock', holder: owner });
        }
        return refusal(`REFUSED — stale recovery coordination at ${recoverPath} was left by dead pid ${rc.owner.pid} (start ${rc.owner.processStart}, at ${rc.owner.at}); fail-closed: verify no owned processes remain, then remove that file by hand. Lock holder ${ownerSummary(owner, lockPath)}. Nothing was run.`, { kind: 'lock', holder: owner });
      }
      return refusal(`REFUSED — stale recovery coordination at ${recoverPath} is ${rc.missing ? 'missing' : rc.why}; fail-closed: verify no owned processes remain, then remove it by hand. Nothing was run.`, { kind: 'lock' });
    }

    let outcome = null;
    try {
      const again = readJsonFile(lockPath, validateOwner);
      if (again.missing) {
        outcome = null;   // released under us; retry acquire
      } else if (!again.ok) {
        outcome = refusal(`REFUSED — lock at ${lockPath} became ${again.why} during recovery; fail-closed, left in place. Nothing was run.`, { kind: 'lock' });
      } else if (again.raw !== cur.raw) {
        outcome = null;   // changed by another acquirer; inspect the fresh lock on the next pass
      } else {
        const st2 = probeProcess(owner.pid);
        if (st2.state === 'unknown') {
          outcome = refusal(`REFUSED — cannot re-verify dead owner ${ownerSummary(owner, lockPath)} (${st2.why || 'unknown'}); fail-closed, lock retained. Nothing was run.`, { kind: 'lock' });
        } else if (st2.state === 'alive' && st2.start === owner.processStart) {
          outcome = refusal(`REFUSED — held by ${ownerSummary(owner, lockPath)}. Nothing was run.`, { kind: 'lock', holder: owner });
        } else {
          const owned = inspectOwned(owner.runToken);
          if (!owned.ok) {
            outcome = refusal(`REFUSED — lock owner ${ownerSummary(owner, lockPath)} is dead (${deadReason}) but owned-process inspection failed (${owned.why}); fail-closed, not taking over. Nothing was run.`, { kind: 'lock', holder: owner });
          } else if (owned.pids.length || owned.undecidable.length) {
            outcome = refusal(`REFUSED — lock owner ${ownerSummary(owner, lockPath)} is dead (${deadReason}) but ${ownedText(owned)} still alive — cleanup unverified, not taking over; lock retained. Nothing was run.`, { kind: 'lock', holder: owner });
          } else {
            // Verified dead owner and zero owned leftovers: remove the old lock, then compete again.
            try { fs.unlinkSync(lockPath); }
            catch (e) { if (e.code !== 'ENOENT') outcome = refusal(`REFUSED — could not remove stale lock ${lockPath}: ${e.code || e.message}; lock retained. Nothing was run.`, { kind: 'lock', holder: owner }); }
            if (!outcome) {
              let claim2;
              try { claim2 = writeClaimFile(dir, lockPath, body); }
              catch (e) { return refusal(`REFUSED — could not write lock claim after recovery: ${e.code || e.message}. Nothing was run.`, { kind: 'lock' }); }
              let linked2 = false;
              try { linked2 = linkClaim(claim2, lockPath); }
              catch (e) { return refusal(`REFUSED — could not publish lock after recovery: ${e.code || e.message}. Nothing was run.`, { kind: 'lock' }); }
              if (linked2) {
                outcome = {
                  acquired: true, inherited: false, refused: false, owner: record, runId: record.runId, token: record.runToken, lockPath,
                  recovered: { owner, deadReason },
                  lines: [
                    `# suite lock: recovered stale lock from dead owner run ${owner.runId} · cwd ${owner.cwd} · commit ${owner.commit} · pid ${owner.pid} (start ${owner.processStart}) since ${owner.acquiredAt} — ${deadReason}; no owned processes remained`,
                    `# suite lock: ACQUIRED ${ownerSummary(record, lockPath)}`,
                  ],
                };
              } else {
                const fresh = readJsonFile(lockPath, validateOwner);
                if (fresh.ok) outcome = refusal(`REFUSED — held by ${ownerSummary(fresh.owner, lockPath)}. Nothing was run.`, { kind: 'lock', holder: fresh.owner });
                else outcome = refusal(`REFUSED — lock at ${lockPath} was taken during recovery. Nothing was run.`, { kind: 'lock' });
              }
            }
          }
        }
      }
    } finally {
      if (recoveryHeld) {
        const mine = readJsonFile(recoverPath, validateRecovery);
        if (mine.ok && mine.owner.pid === recovery.pid && mine.owner.token === recovery.token) {
          try { fs.unlinkSync(recoverPath); } catch { /* best effort; owner is alive and record matches */ }
        }
      }
    }
    if (outcome) return outcome;
    if (Date.now() >= deadline) return refusal('REFUSED — lock contention during recovery; try again. Nothing was run.', { kind: 'lock' });
  }
}

/** Release only the lock owned by this run, after verifying no owned descendants remain. */
export function releaseSuiteLock({
  runId, pid = process.ppid || process.pid, processToken, cwd, env = process.env,
  waitMs = 0, lockPath = defaultLockPath(env),
} = {}) {
  const cur = readJsonFile(lockPath, validateOwner);
  if (cur.missing) return { released: true, alreadyFree: true, lines: [`# suite lock: release no-op — already free (${lockPath})`] };
  if (!cur.ok) return { released: false, lines: [`# suite lock: RELEASE REFUSED — lock at ${lockPath} is ${cur.why}; left in place.`] };
  const owner = cur.owner;
  if (!runId || owner.runId !== runId) {
    return { released: false, lines: [`# suite lock: RELEASE REFUSED — run ${runId || '(none)'} does not own the lock held by ${ownerSummary(owner, lockPath)}.`] };
  }
  if (processToken && owner.runToken !== processToken) {
    return { released: false, lines: [`# suite lock: RELEASE REFUSED — process token does not match lock owner ${ownerSummary(owner, lockPath)}.`] };
  }
  if (pid != null && owner.pid !== pid) {
    return { released: false, lines: [`# suite lock: RELEASE REFUSED — holder pid ${pid} is not the lock owner ${ownerSummary(owner, lockPath)}.`] };
  }
  const holder = probeProcess(owner.pid);
  if (holder.state !== 'alive' || holder.start !== owner.processStart) {
    return { released: false, lines: [`# suite lock: RELEASE REFUSED — holder identity does not match ${ownerSummary(owner, lockPath)} (${holder.state}${holder.start ? `, start ${holder.start}` : ''}); use next-run recovery instead.`] };
  }

  const deadline = Date.now() + Math.max(0, waitMs);
  let owned;
  for (;;) {
    owned = inspectOwned(owner.runToken);
    if (!owned.ok) break;
    if (!owned.pids.length && !owned.undecidable.length) break;
    if (Date.now() >= deadline) break;
    sleepSync(50);
  }
  if (!owned.ok) {
    return { released: false, leftovers: null, lines: [`# suite lock: RELEASE REFUSED — cleanup could not be verified (owned-process inspection failed: ${owned.why}); lock retained at ${lockPath}.`] };
  }
  if (owned.pids.length || owned.undecidable.length) {
    return { released: false, leftovers: owned.pids, lines: [`# suite lock: RELEASE REFUSED — cleanup not verified: ${ownedText(owned)} remain (including any browser descendants); lock retained at ${lockPath}.`] };
  }
  const again = readJsonFile(lockPath, validateOwner);
  if (!again.ok || again.raw !== cur.raw) {
    return { released: false, lines: [`# suite lock: RELEASE REFUSED — lock at ${lockPath} changed during release; left in place.`] };
  }
  try { fs.unlinkSync(lockPath); }
  catch (e) { return { released: false, lines: [`# suite lock: RELEASE REFUSED — could not remove ${lockPath}: ${e.code || e.message}.`] }; }
  return {
    released: true,
    lines: [`# suite lock: released run ${runId} — cleanup verified: no owned processes remain · lock ${lockPath}`],
  };
}

/** Combine inherited-lock reuse, launch hours and atomic acquisition for one local full-suite launch. */
export function openSuiteGate({
  cwd = process.cwd(), pid = process.ppid || process.pid, runId = randomUUID(),
  processToken = randomUUID(), env = process.env, now = resolveNow(env), commit,
} = {}) {
  if (isCiEnv(env)) {
    return { skipped: true, ci: true, refused: false, acquired: false, inherited: false, lines: [], runId, token: processToken };
  }
  const inherited = inheritedLock(env);
  if (inherited) {
    const o = inherited.owner;
    return {
      skipped: false, refused: false, acquired: false, inherited: true, runId: o.runId, token: o.runToken,
      owner: o, lockPath: inherited.lockPath, commit: o.commit,
      lines: [`# suite lock: inherited from live owning run ${ownerSummary(o, inherited.lockPath)} (nested wrapper: no double-acquire)`],
    };
  }
  const hours = launchHours(now, env);
  if (!hours.allowed) {
    return { skipped: false, refused: true, kind: 'hours', exitCode: SUITE_GATE_EXIT, line: hours.line, lines: [hours.line], runId, token: processToken };
  }
  const lock = acquireSuiteLock({ cwd, pid, runId, processToken, env, now });
  if (lock.refused) return { ...lock, lines: [...(hours.line ? [hours.line] : []), ...lock.lines], line: lock.line };
  return {
    skipped: false, refused: false, acquired: lock.acquired, inherited: false, runId: lock.owner.runId,
    token: lock.owner.runToken, owner: lock.owner, lockPath: lock.lockPath, recovered: lock.recovered || null,
    lines: [...(hours.line ? [hours.line] : []), ...lock.lines],
  };
}

/** Read-only status; never writes, never prints credentials or tokens. */
export function statusSuiteLock({ env = process.env, lockPath = defaultLockPath(env) } = {}) {
  const cur = readJsonFile(lockPath, validateOwner);
  if (cur.missing) return { code: 0, state: 'free', text: `suite lock: FREE — ${lockPath}` };
  if (!cur.ok) return { code: 2, state: 'corrupt', text: `suite lock: CORRUPT — ${lockPath}: ${cur.why}` };
  const o = cur.owner;
  const st = probeProcess(o.pid);
  const liveness = st.state === 'alive' && st.start === o.processStart
    ? 'owner process alive'
    : st.state === 'alive'
      ? `owner process gone or PID reused (live pid ${o.pid} has a different start identity) — next full run may recover after verifying no owned processes remain`
      : st.state === 'gone'
        ? 'owner process gone — next full run may recover after verifying no owned processes remain'
        : `owner process unverifiable (${st.why || 'unknown'}) — fail-closed`;
  let recovery = '';
  const rr = readJsonFile(`${lockPath}.recover`, validateRecovery);
  if (rr.ok) {
    const rst = probeProcess(rr.owner.pid);
    recovery = rst.state === 'alive' && rst.start === rr.owner.processStart
      ? ` · stale recovery in progress by pid ${rr.owner.pid} since ${rr.owner.at}`
      : ` · stale recovery coordination left by dead pid ${rr.owner.pid} (${rr.owner.at}) — remove by hand only after verifying no owned processes remain`;
  } else if (!rr.missing) {
    recovery = ` · recovery coordination at ${lockPath}.recover is ${rr.why} — fail-closed`;
  }
  return {
    code: 0, state: 'held', owner: o,
    text: `suite lock: HELD by run ${o.runId} · cwd ${o.cwd} · commit ${o.commit} · pid ${o.pid} · process start ${o.processStart} · since ${o.acquiredAt} · lock ${lockPath} · ${liveness}${recovery}`,
  };
}

export async function waitForOwnedGone(token, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const owned = inspectOwned(token);
    if (!owned.ok) return owned;
    if (!owned.pids.length && !owned.undecidable.length) return owned;
    if (Date.now() >= deadline) return owned;
    await new Promise((r) => setTimeout(r, 50));
  }
}

// ── CLI ─────────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { out[a.slice(2)] = argv[++i]; }
    else out._.push(a);
  }
  return out;
}

function main(argv) {
  const cmd = argv[0];
  const args = parseArgs(argv.slice(1));
  if (cmd === 'status') {
    const r = statusSuiteLock({});
    console.log(r.text);
    return r.code;
  }
  if (cmd === 'acquire') {
    const pid = args.pid != null ? Number(args.pid) : (process.ppid || process.pid);
    const cwd = args.cwd || process.cwd();
    const gate = openSuiteGate({
      cwd, pid, runId: args['run-id'], processToken: args['process-token'], env: process.env,
    });
    for (const line of gate.lines || [gate.line]) if (line) console.log(line);
    if (gate.refused) return gate.exitCode || SUITE_GATE_EXIT;
    if (args['env-out']) {
      const values = `RUN_ID=${gate.runId}\nTOKEN=${gate.token}\nINHERITED=${gate.inherited ? 1 : 0}\n`;
      try { fs.writeFileSync(args['env-out'], values, { mode: 0o600 }); }
      catch (e) {
        // Fail closed: without ownership handed to the wrapper, release would not run.
        if (gate.acquired) releaseSuiteLock({ runId: gate.runId, pid, processToken: gate.token, cwd, env: process.env });
        console.log(`# suite lock: REFUSED — could not write lock handoff file ${args['env-out']}: ${e.code || e.message}. Nothing was run.`);
        return SUITE_GATE_EXIT;
      }
    }
    return 0;
  }
  if (cmd === 'release') {
    const pid = args.pid != null ? Number(args.pid) : (process.ppid || process.pid);
    const waitMs = Number.isFinite(Number(args['wait-ms'])) ? Number(args['wait-ms']) : 0;
    const r = releaseSuiteLock({
      runId: args['run-id'], pid, processToken: args['process-token'], cwd: args.cwd || process.cwd(),
      env: process.env, waitMs,
    });
    for (const line of r.lines) console.log(line);
    return r.released ? 0 : 1;
  }
  console.error('usage: node scripts/suite-lock.mjs status | acquire --pid <pid> --cwd <dir> [--run-id <id>] [--env-out <file>] | release --pid <pid> --run-id <id> [--wait-ms <ms>]');
  return 2;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (e) { console.error(`# suite lock: REFUSED — internal error: ${e?.message || e}`); process.exitCode = 2; }
}
