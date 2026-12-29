/**
 * #1672 — the suite leaves temp entries behind. Chosen shape (decided in the room, 2026-10-11): the RUNNER owns a private TMPDIR for the whole invocation and removes it after its children
 * have exited; it never removes on a creator's exit, and it REPORTS what it removed. Written BEFORE that is built (RED rows), by a different hand than the fix.
 *
 * The seam: run `sh scripts/run-tests.sh <fixture files>` with an OUTER TMPDIR the row owns (a fresh directory outside the repo), then look at the outer TMPDIR after the runner has exited.
 * The runner's own temp files (`run-tests.*`) are removed by the runner today, so a clean run leaves the outer TMPDIR empty: that is the control, and it passes now.
 *
 *   T0a/T0b CONTROLS   the on-demand per-file detector (scripts/tmp-leak-check-1672.mjs, which answers "which FILE leaks") sees a leaking fixture and a clean one
 *   R0  CONTROL        the runner on a clean fixture exits 0 and leaves the outer TMPDIR empty
 *   RA  light real file  `sh scripts/run-tests.sh tests/executor-meter-1570.test.mjs` REPORTS 0 removed entries (the file leaks 11 when run bare; measured on 69931f0). "Nothing left in the outer TMPDIR"
 *                        would be vacuous here: a backstop leaves it empty even after cleaning up a leak. Only the report can say the file did not leak.
 *   RB0 a store outlives its creator   a store made by a test file that has already ended is still readable by that file's child 2 s later (the runner is running other files), so a cleanup keyed to the
 *                        creator's exit would fail it; nothing is left in the outer TMPDIR when the runner exits
 *   RB  a DETACHED survivor   a test file leaves a detached process (its own session, argv naming a store under TMPDIR) running after it ends: the runner finds it, names its pid in the output, kills it, and
 *                        only then removes the folder. After the runner exits the process is gone and the outer TMPDIR is empty.
 *                        It must also never print the survivor's environment or its full argv (a secret held only in either must not appear in the output).
 *   RC  a killed test    a test file that makes an entry and then SIGKILLs itself: the runner exits non-zero (a killed file is not green) AND the outer TMPDIR is empty
 *   RD  the removal report   the runner prints what it removed, never silently: a clean run says 0 entries; a run whose files left exactly 3 entries (2 directories and a file, 2 KiB of data) says
 *                        3 entries and a byte count of at least 2048, on one line matching /removed N entr../ with a number of bytes. (The wording is mine; the builder may change it if the
 *                        row's regexes change with it, in the same commit.) Whether a nonzero count FAILS the run is not decided yet; no row asserts the exit code of a run that left entries, except RC.
 *   RH  a stranger     a detached process that does NOT carry the runner's ownership token (it is spawned with a minimal environment) and references a store under TMPDIR: it is never killed, the run FAILS,
 *                        the suite folder is RETAINED, and the output prints the pid and the folder path. Nothing is deleted beneath a process the runner cannot prove is its own.
 *   RE  a TERMed runner  SIGTERM to the runner while a test file hangs and has left a detached survivor: the runner is gone within 20 s, the hanging file and the survivor are gone, and no
 *                        `manyhands-suite.*` folder is left behind (the process tree is settled before the folder is removed)
 *
 * The ratchet (decided 16:39Z): each test file gets its OWN sub-TMPDIR inside the suite folder, so leaks are attributed per file on every run. A file that leaves anything fails the run BY NAME unless it is
 * on the checked-in baseline (`scripts/tmp-leak-baseline.json`); a baselined file that leaks is reported and green; a baselined file that now leaves nothing is reported as a candidate for removal and
 * is green too (delisting is a deliberate edit). The rows below need a way to point the runner at THEIR baseline without touching the real one; I specify it as the environment variable TMP_LEAK_BASELINE naming a JSON file that
 * holds an array of test-file paths exactly as given on the runner's command line. That interface is mine; the builder may change it if these rows change with it, in the same commit.
 *   RV  a file the runner stops (#2760)  a hanging file past the per-file limit: the run fails, what it left is said to be from the stop and not a
 *       new leak, a file that leaks by itself beside it still is one, and the FAILURES section names the hung file
 *   RG1 a new leaking file, not on the baseline: the run FAILS and the output names the file, its 3 entries and its bytes (>= 2048)
 *   RG2 a baselined file that leaks: green, still reported by name
 *   RG3 a baselined file that is clean: reported as a "candidate" for removal from the baseline, and the run stays green (decided 16:43Z: a flapping leaker must not block a landing)
 *
 *   RI  another run's files   a second, concurrent run (its own token) finishes while the first run's file is still hanging: the first run's file process is NOT killed and its folder is intact. A guard
 *                        against over-reach: it passes on a runner with no teardown at all, so it means something only against the build (a mutant that matches any token must fail it).
 *   RJ  an early TERM  SIGTERM to the runner at 0, 30, 60, 100, 160 and 250 ms after it starts (before and around the moment its node process has recorded its pid): the runner is gone within 20 s each
 *                        time, no file process or survivor outlives it, and nothing is left in the outer TMPDIR
 *
 *   RK  an argv impostor   a detached process with NO token in its environment whose argv merely contains the text `MANYHANDS_SUITE_RUN=<this run's token>` (it is read from the fixture's own environment)
 *                        is not the runner's: it is never killed. Ownership is the environment entry, not a substring of anything that mentions it.
 *   RM  an env-value impostor   a detached process whose environment holds `OTHER="x MANYHANDS_SUITE_RUN=<this run's token> y"` but NOT the entry itself, and which names a store under the folder in its argv:
 *                        the token text inside another variable's value is not the entry, so it is not the runner's: never killed, the run FAILS, the folder is RETAINED and named
 *   RN  a descendant spawned between inspections   a surviving owned process that keeps spawning new detached owned children every SPAWN_EVERY_MS: whatever the runner inspects, new ones appear after it. The
 *                        property is safety, not a particular remedy: either every process the fixture recorded is gone when the runner exits, or the run FAILED and the suite folder was RETAINED. A folder
 *                        deleted from under a live owned process is the failure.
 *   RN2 a converging tree passes   the same spawner: once its owner is killed no more are made, so the tree CONVERGES. The runner then settles it and the run is a normal one: exit 0, every recorded
 *                        process gone, the suite folder removed. This pins the behaviour the settle loop exists for (a first look that misses a late child must not turn into a failed run); RN alone accepts
 *                        either a pass or a failure with the folder kept, so a runner that only looks once passes RN and fails RN2.
 *   RN3 / RN3p  a slow `ps` (added after Linux CI probe run 38177146225)   RN2 went red on Linux with survivors reported as "still alive after 5000 ms of kills" that carry no "killing it" line: the kill pass names each pid with one `ps` before
 *                        signalling it, and on a slow host that eats the settle bound, so the last look's new owned pids are never signalled. These rows slow only the per-pid naming call (`ps -o comm=`, a shim on PATH, 100 ms) so the same
 *                        thing happens on any host. RN3 (safety, either remedy acceptable): a pid the report calls "still alive after ... ms of kills" had an earlier "killing it" line, and at exit either every recorded process is gone or the
 *                        run failed with the folder retained. NOTE: a head that no longer names pids with `ps` passes these for that reason; the check that they can still fail on such a head is a mutant that restores a per-pid
 *                        naming call before signalling (see the #1672 landing evidence), not anything in this file. RN3p (design pin): the same tree still ends as a normal run (exit 0, all gone, folder removed). Both record the whole run's duration in their messages; RN3p also bounds it.
 *   RO  an owned process with an EMPTY argv[0] and the token as the FIRST environment entry   its argv does not name the folder, so only the environment can identify it. Measured on the macOS helper at c4a767d:
 *                        called directly it reads this process as NOT owned (the empty argv[0] is swallowed as padding, which shifts the split by one and drops the first environment entry). It needs BOTH an empty
 *                        argv[0] and the token first: the runner's own children have the token LAST, and the same process with a normal environment WAS found and killed (measured). The same safety property as
 *                        RN: either it is gone when the runner exits, or the run FAILED and the folder was RETAINED.
 *   RZ  a zombie of an owned process   an owned process whose parent is NOT the runner's (a token-less process that never reaps its children) is killed by the runner and becomes a zombie that stays one
 *                        as long as that parent lives. A zombie holds no file and runs nothing, and `kill(pid, 0)` still answers "alive" for it, so a runner that waits for it to "exit" cannot succeed. The run must END
 *                        as a normal one (exit 0, folder removed). CONTROL: the owned child really is a zombie afterwards, or the row proved nothing. Reproduces a CI-shaped situation (no init to reap orphans) on a
 *                        machine that has one, by giving the zombie a living parent.
 *   RZ2 a zombie that exists BEFORE teardown   the same parent kills its own owned child after a second and still never reaps it, so the zombie is already there while the run is going. The control is
 *                        asserted DURING the run, before the runner's teardown: `kill(pid, 0)` succeeds AND an independent kernel-state read says Z. If the parent reaped it, or was killed before that
 *                        observation, the fixture proved nothing and the row fails on the control. Then the run must end as a normal one (exit 0, folder removed).
 *   RS  a token-less process that is just exiting   a process with no token that names a store under the folder and exits on its own about 600 ms after its file ends: it was alive at the runner's first
 *                        look, but a process that is going away is not a stranger holding the folder. The run is green: exit 0, folder removed, no "not killed"/"retained" line, and the holder is REPORTED, not
 *                        dropped: a `# tmp:` line with its pid saying "observed, then exited". (RH, a stranger that lives for 5 minutes, still fails.)
 *   RT  a signal between the flag check and the wait   the real scripts/run-tests.sh is copied into a universe with a stub `node` and a `sleep 1` is inserted at a MARKER (the first line inside the
 *                        `while :; do` loop after the got-branch's closing `fi`) that first creates a "gap reached" file and then sleeps 2 s; the row sends its TERM only after it has SEEN that file (a handshake,
 *                        not a fixed delay, so a loaded machine cannot make it miss the window), so the TERM lands after the check and before the wait. Required: the runner exits within 5 s,
 *                        nothing survives, nothing is left. If the marker is not found the row FAILS (it never passes without having exercised the window). RT0 is its control, and the reason RT can be
 *                        trusted: the same transform on a MODEL of the earlier structure (check, then a blocking `wait`) must HANG, so the pause does expose the defect.
 *   RU / RU2  an owned child that appears DURING the stranger wait   a token-less process naming a store under the folder keeps the runner waiting for it to go (RS). A copy of the runner's scripts is
 *                        made for the row and ONE line is inserted in its suite-tmp.mjs, just before `const recheckUntil = Date.now() + SETTLE_MS;` (the entry to the stranger wait): it writes a handshake
 *                        file. The stranger polls for that file, then 0.2 s later starts an OWNED child (token passed in as an argument, made the child's whole environment) and exits ~1 s after. So the owned
 *                        child appears AFTER the runner has entered the stranger wait and the stranger is gone before the removal verdict. If the insertion marker is absent the row FAILS loudly.
 *                        RU asserts SAFETY (as RN does): the child is gone when the runner exits, or the run failed and the folder was kept. RU2 pins the DESIGN (report, do not kill): the child is ALIVE when the
 *                        runner exits, the run FAILED, and the folder was RETAINED. Both exist because the two reviewers' instructions crossed; either can be deleted. The control: the same handshake on
 *                        3381d1a (owned lists read before the wait) must fail both.
 *   RL  inspection fails   the runner cannot list processes (a `ps` that exits 1 is first on PATH): it cannot establish that the folder is unused, so the run FAILS, the suite folder is RETAINED and named,
 *                        and the output says inspection failed. macOS only: on Linux the runner reads /proc, which a row cannot make fail, so the row is skipped there with that reason.
 *
 * Not covered: SIGKILL of the runner itself (it leaves one `manyhands-suite.<pid>.*` folder by design, recorded not swept); the browser entry point (`node run-tests.js`); paths outside TMPDIR;
 * a leak that appears only under suite load; and which FILE leaks (scripts/tmp-leak-check-1672.mjs does that, on demand).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withOwned } from './helpers/ready-world-1644.mjs';
import { HAVE_PY } from './helpers/graph-executor-proc.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNNER = path.join(ROOT, 'scripts', 'run-tests.sh');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A process that has exited but not yet been reaped (a zombie: state Z, or X on Linux) answers `kill(pid, 0)` like a live one, yet holds no file and runs nothing; in a container with no init to reap
// orphans it can stay that way indefinitely. "Alive" here means RUNNING, so a zombie is gone. (T0c below pins both halves of that.)
const procState = (pid) => {   // a state letter, 'gone' (no such process), or 'unknown' (could not be read: treated as ALIVE by the caller, the safe direction for a row that asserts nothing survives)
  try {
    if (process.platform === 'linux') {
      try { const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return st.slice(st.lastIndexOf(')') + 2, st.lastIndexOf(')') + 3) || 'unknown'; } catch (e) { return e.code === 'ENOENT' || e.code === 'ESRCH' ? 'gone' : 'unknown'; }
    }
    const r = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().slice(0, 1);
    return r || 'unknown';
  } catch (e) { return e && e.status === 1 ? 'gone' : 'unknown'; }   // ps exits 1 for a pid that does not exist
};
const alive = (pid) => {
  try { process.kill(pid, 0); } catch (e) { if (e.code !== 'EPERM') return false; }
  const state = procState(pid);
  return state !== 'gone' && state !== 'Z' && state !== 'X';
};
/** What a failing row prints of a nested run's output: EVERY runner-report line (`# tmp:`), in order, then the last 300 characters. A bare tail shows that a run kept its folder but not WHY (RN2 on Linux CI, 2026-10-11); the report lines say it. */
const diag = (text) => {
  const lines = String(text).split('\n').filter((l) => /^\s*#?\s*tmp:/.test(l));
  const shown = lines.length > 80 ? [...lines.slice(0, 40), `... ${lines.length - 80} lines omitted ...`, ...lines.slice(-40)] : lines;
  return `\n--- runner report lines (${lines.length}) ---\n${shown.join('\n')}\n--- last 300 characters ---\n${String(text).slice(-300)}`;
};
/** One line per pid: its kernel state and parent, for a row that found processes alive and must say what kind. */
const pidFacts = (pids) => pids.map((pid) => {
  let ppid = '?'; try { ppid = execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || '?'; } catch { /* gone */ }
  return `${pid}:${procState(pid)}:ppid ${ppid}`;
}).join(' ');
/** Pids currently in process group `pgid` (best effort: [] when ps cannot say). */
const groupPids = (pgid) => {
  try { return execFileSync('ps', ['-A', '-o', 'pid=,pgid='], { encoding: 'utf8' }).split('\n').map((l) => l.trim().split(/\s+/).map(Number)).filter((x) => x.length === 2 && x[1] === pgid).map((x) => x[0]); } catch { return []; }
};
/** Wait until none of `pids` is alive, at most `ms`; resolves the ones that still are. A row's cleanup must not return while a process it killed is still dying: the next row, or the runner under test, would see it. */
const waitGone = async (pids, ms = 5000) => { for (let t = 0; t < ms && pids.some(alive); t += 50) await sleep(50); return pids.filter(alive); };
const entries = (dir) => { try { return fs.readdirSync(dir).sort(); } catch { return []; } };
const SKIP_PY = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';

// #2368 — the spawner fixtures outlive their test file on purpose, so each process they make watches the ROW that started it (FIXTURE_GUARD_PID, set by `start()`) and exits once that pid is
// gone: a row SIGKILLed by an aborting outer run (#1588) cannot leave a tree spawning for ever. Unset (NaN), `process.kill` throws a non-ESRCH error and the fixture behaves as before.
const GUARD_TICK = "try { process.kill(+process.env.FIXTURE_GUARD_PID, 0); } catch (e) { if (e.code === 'ESRCH') process.exit(0); }";
// #2761 — THE SPAWNER FIXTURES' RATE. They make processes while the runner's kill passes look for them. This file run alone on a
// 10-core host, 2026-12-28:
//   every 20 ms after a burst of 80:   392 burst processes at once, load 5 to 14, stopped by the host guard both times
//   every 100 ms after a burst of 20:  69 burst processes at once, load 4.1 to 4.8, 33 of 33 rows pass
// At 100 ms and 20 these breaks of the teardown still fail a row: a single kill pass (RN, RN2, RN3, RN3p), a `ps` per pid on
// the kill path (RN3p), a fixture without its row guard (RN4). Before changing either number, rerun those three.
// Not caught at either rate on macOS: the look taken at the settle deadline left unsignalled (#2763).
// A push that changes this file runs it with a bare `node --test`, outside the host guard (scripts/leak-check-push.mjs).
const SPAWN_EVERY_MS = 100;
const BURST = 20;
const GUARDED_SLEEP = `setInterval(() => { ${GUARD_TICK} }, 250); setTimeout(() => {}, 300000)`;
const FIXTURES = {
  'clean.test.mjs': `import { test } from 'node:test'; test('clean', () => {});\n`,
  // two directories (one holding 1 KiB) and a 1 KiB file, all at the top level of TMPDIR
  'leak.test.mjs': `import { test } from 'node:test'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
test('leak', () => {
  const a = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-a-')); fs.writeFileSync(path.join(a, 'data'), 'x'.repeat(1024));
  fs.writeFileSync(path.join(os.tmpdir(), 'fx-b.dat'), 'y'.repeat(1024));
  fs.mkdtempSync(path.join(os.tmpdir(), 'fx-c-'));
});\n`,
  // makes a store with data and ends at once; its non-detached child reads the store 2 s later and records what it saw
  'creator.test.mjs': `import { test } from 'node:test'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process';
test('creator', () => {
  const s = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-store-')); fs.writeFileSync(path.join(s, 'data'), 'present');
  const code = \`setTimeout(() => { let r; try { r = require('fs').readFileSync(\${JSON.stringify(path.join(s, 'data'))}, 'utf8'); } catch (e) { r = 'FAILED ' + e.code; } require('fs').writeFileSync(process.env.RESULT_FILE, r); }, 2000)\`;
  spawn(process.execPath, ['-e', code], { stdio: 'ignore' }).unref();
});\n`,
  // a detached survivor: its own session, argv naming a store under TMPDIR, records its pid, runs for 5 minutes unless killed
  'survivor.test.mjs': `import { test } from 'node:test'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process';
test('survivor', () => {
  const s = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-surv-'));
  const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300000)', '--', '--store', s, '--api-key', process.env.FIXTURE_ARGV_SECRET_1672], { stdio: 'ignore', detached: true });
  fs.writeFileSync(process.env.SURVIVOR_PID_FILE, String(c.pid)); c.unref();
});\n`,
  // a process that is NOT the runner's: detached, a minimal environment (nothing inherited, so no ownership token of any name), argv naming a store under TMPDIR
  'stranger.test.mjs': `import { test } from 'node:test'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process';
test('stranger', () => {
  const s = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-stranger-'));
  const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300000)', '--', '--store', s], { stdio: 'ignore', detached: true, env: { PATH: process.env.PATH } });
  fs.writeFileSync(process.env.STRANGER_PID_FILE, String(c.pid)); c.unref();
});\n`,
  // a process whose environment has NO token but whose argv quotes this run's token (read from the fixture's own environment, which the runner marked)
  'impostor.test.mjs': `import { test } from 'node:test'; import fs from 'node:fs'; import { spawn } from 'node:child_process';
test('impostor', () => {
  const tok = process.env.MANYHANDS_SUITE_RUN;
  if (!tok) throw new Error('CONTROL: the file\\'s own environment carries no MANYHANDS_SUITE_RUN token');
  const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300000)', '--', 'MANYHANDS_SUITE_RUN=' + tok], { stdio: 'ignore', detached: true, env: {} });   // an EMPTY environment: where a parser splits argv from environment by position, the process line then ENDS with the quoted token
  fs.writeFileSync(process.env.IMPOSTOR_PID_FILE, String(c.pid)); c.unref();
});\n`,
  // an environment that quotes the token INSIDE another variable's value (not as an entry of its own), and an argv that names a store under TMPDIR
  'envimpostor.test.mjs': `import { test } from 'node:test'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process';
test('envimpostor', () => {
  const tok = process.env.MANYHANDS_SUITE_RUN;
  if (!tok) throw new Error('CONTROL: the file\\'s own environment carries no MANYHANDS_SUITE_RUN token');
  const s = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-envimp-'));
  const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300000)', '--', '--store', s], { stdio: 'ignore', detached: true, env: { OTHER: 'x MANYHANDS_SUITE_RUN=' + tok + ' y' } });
  fs.writeFileSync(process.env.ENVIMPOSTOR_PID_FILE, String(c.pid)); c.unref();
});\n`,
  // an owned survivor that keeps making new owned (token-inheriting) detached children, each naming a store under TMPDIR; every pid is appended to a file
  'spawner.test.mjs': `import { test } from 'node:test'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process';
test('spawner', () => {
  const s = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-spawner-'));
  const code = \`const { spawn } = require('child_process'), fs = require('fs');
    setInterval(() => { ${GUARD_TICK} const c = spawn(process.execPath, ['-e', ${JSON.stringify(GUARDED_SLEEP)}, '--', '--store', \${JSON.stringify(s)}], { stdio: 'ignore', detached: true }); c.unref(); fs.appendFileSync(process.env.SPAWNED_PIDS_FILE, c.pid + '\\\\n'); }, ${SPAWN_EVERY_MS});\`;
  const sp = spawn(process.execPath, ['-e', code], { stdio: 'ignore', detached: true }); sp.unref();
  fs.writeFileSync(process.env.SPAWNER_PID_FILE, String(sp.pid));
});\n`,
  // BURST sleeping owned children FIRST, then a spawner that keeps making more every SPAWN_EVERY_MS: the spawner has the highest pid of the tree, so a pass that signals in pid order reaches it LAST. Every child pid is appended to SPAWNED_PIDS_FILE (the first BURST lines are the burst).
  'burstspawner.test.mjs': `import { test } from 'node:test'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process';
test('burstspawner', () => {
  const s = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-burst-'));
  for (let i = 0; i < ${BURST}; i++) { const c = spawn(process.execPath, ['-e', ${JSON.stringify(GUARDED_SLEEP)}, '--', '--store', s], { stdio: 'ignore', detached: true }); c.unref(); fs.appendFileSync(process.env.SPAWNED_PIDS_FILE, c.pid + '\\n'); }
  const code = \`const { spawn } = require('child_process'), fs = require('fs');
    setInterval(() => { ${GUARD_TICK} const c = spawn(process.execPath, ['-e', ${JSON.stringify(GUARDED_SLEEP)}, '--', '--store', \${JSON.stringify(s)}], { stdio: 'ignore', detached: true }); c.unref(); fs.appendFileSync(process.env.SPAWNED_PIDS_FILE, c.pid + '\\\\n'); }, ${SPAWN_EVERY_MS});\`;
  const sp = spawn(process.execPath, ['-e', code], { stdio: 'ignore', detached: true }); sp.unref();
  fs.writeFileSync(process.env.SPAWNER_PID_FILE, String(sp.pid));
});\n`,
  // an owned process with an EMPTY argv[0] (inherits the token), whose argv does not name any folder
  'emptyargv0.test.mjs': `import { test } from 'node:test'; import fs from 'node:fs'; import { spawn } from 'node:child_process';
test('emptyargv0', () => {
  const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300000)'], { stdio: 'ignore', detached: true, argv0: '', env: { MANYHANDS_SUITE_RUN: process.env.MANYHANDS_SUITE_RUN } });   // the token is the FIRST (only) environment entry
  fs.writeFileSync(process.env.EMPTYARGV0_PID_FILE, String(c.pid)); c.unref();
});\n`,
  // a token-less python parent that forks an OWNED child (exec'd with the token in its environment) and then never waits for it
  'zombiemaker.test.mjs': `import { test } from 'node:test'; import fs from 'node:fs'; import { spawn } from 'node:child_process';
test('zombiemaker', () => {
  const tok = process.env.MANYHANDS_SUITE_RUN;
  if (!tok) throw new Error('CONTROL: the file\\'s own environment carries no MANYHANDS_SUITE_RUN token');
  const py = 'import os, sys, time\\ntok, node, childfile = sys.argv[1], sys.argv[2], sys.argv[3]\\npid = os.fork()\\nif pid == 0:\\n    os.execve(node, [node, "-e", "setTimeout(() => {}, 300000)"], {"MANYHANDS_SUITE_RUN": tok})\\nopen(childfile, "w").write(str(pid))\\ntime.sleep(300)';
  const p = spawn('/usr/bin/python3', ['-c', py, tok, process.execPath, process.env.ZOMBIE_CHILD_PID_FILE], { stdio: 'ignore', detached: true, env: {} });
  fs.writeFileSync(process.env.ZOMBIE_PARENT_PID_FILE, String(p.pid)); p.unref();
});\n`,
  // as zombiemaker, but the token-less parent kills its owned child itself after a second (still never reaping it): the zombie exists before the runner's teardown
  'zombiemaker2.test.mjs': `import { test } from 'node:test'; import fs from 'node:fs'; import { spawn } from 'node:child_process';
test('zombiemaker2', () => {
  const tok = process.env.MANYHANDS_SUITE_RUN;
  if (!tok) throw new Error('CONTROL: the file\\'s own environment carries no MANYHANDS_SUITE_RUN token');
  const py = 'import os, sys, time\\ntok, node, childfile = sys.argv[1], sys.argv[2], sys.argv[3]\\npid = os.fork()\\nif pid == 0:\\n    os.execve(node, [node, "-e", "setTimeout(() => {}, 300000)"], {"MANYHANDS_SUITE_RUN": tok})\\nopen(childfile, "w").write(str(pid))\\ntime.sleep(1)\\nos.kill(pid, 9)\\ntime.sleep(300)';
  const p = spawn('/usr/bin/python3', ['-c', py, tok, process.execPath, process.env.ZOMBIE_CHILD_PID_FILE], { stdio: 'ignore', detached: true, env: {} });
  fs.writeFileSync(process.env.ZOMBIE_PARENT_PID_FILE, String(p.pid)); p.unref();
});\n`,
  // a token-less process (minimal environment) that names a store under TMPDIR and exits on its own after 600 ms
  'transient.test.mjs': `import { test } from 'node:test'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process';
test('transient', () => {
  const s = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-transient-'));
  const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600)', '--', '--store', s], { stdio: 'ignore', detached: true, env: { PATH: process.env.PATH } });
  fs.writeFileSync(process.env.TRANSIENT_PID_FILE, String(c.pid)); c.unref();
});\n`,
  // a token-less python process that names a store under TMPDIR. It waits for the HANDSHAKE FILE the row's doctored copy of the runner writes on entering the stranger wait, then 0.2 s later starts an
  // OWNED child (token passed in as an argument, made the child's whole environment) and exits ~1 s after that
  'lateowned.test.mjs': `import { test } from 'node:test'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process';
test('lateowned', () => {
  const tok = process.env.MANYHANDS_SUITE_RUN;
  if (!tok) throw new Error('CONTROL: the file\\'s own environment carries no MANYHANDS_SUITE_RUN token');
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-lateowned-'));
  const py = 'import os, sys, time\\ntok, node, childfile, store, waitfile = sys.argv[1:6]\\nt0 = time.time()\\nwhile not os.path.exists(waitfile) and time.time() - t0 < 8:\\n    time.sleep(0.01)\\ntime.sleep(0.2)\\npid = os.fork()\\nif pid == 0:\\n    os.execve(node, [node, "-e", "setTimeout(() => {}, 300000)"], {"MANYHANDS_SUITE_RUN": tok})\\nopen(childfile, "w").write(str(pid))\\ntime.sleep(1.0)';
  const p = spawn('/usr/bin/python3', ['-c', py, tok, process.execPath, process.env.LATE_CHILD_PID_FILE, store, process.env.RU_WAIT_FILE], { stdio: 'ignore', detached: true, env: {} });
  fs.writeFileSync(process.env.LATE_PARENT_PID_FILE, String(p.pid)); p.unref();
});\n`,
  // keeps the runner alive past the child's read
  'holder.test.mjs': `import { test } from 'node:test'; test('holder', async () => { await new Promise((r) => setTimeout(r, 5000)); });\n`,
  'killed.test.mjs': `import { test } from 'node:test'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
test('killed', () => { fs.mkdtempSync(path.join(os.tmpdir(), 'fx-killed-')); process.kill(process.pid, 'SIGKILL'); });\n`,
  'hang.test.mjs': `import { test } from 'node:test'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process';
test('hang', { timeout: 120000 }, async () => {
  const s = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-hang-'));
  const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300000)', '--', '--store', s], { stdio: 'ignore', detached: true }); c.unref();
  fs.writeFileSync(process.env.SURVIVOR_PID_FILE, String(c.pid)); fs.writeFileSync(process.env.PID_FILE, String(process.pid));
  setInterval(() => {}, 1000); await new Promise(() => {});
});\n`,
};

/** Set up a row-owned world: fixtures, an outer TMPDIR, a results directory. Everything is outside the repo and removed when the row ends. */
async function withWorld(body) {
  const stragglers = [];   // pids the row's cleanup killed that were still alive 5 s later: the row fails on them
  const result = await withOwned(async (own) => {
    const base = own.dir('r44u-1672r-');
    const fx = path.join(base, 'fixtures'); const outer = path.join(base, 'outer'); const res = path.join(base, 'res');
    for (const d of [fx, outer, res]) fs.mkdirSync(d);
    for (const [name, src] of Object.entries(FIXTURES)) fs.writeFileSync(path.join(fx, name), src);
    const f = (name) => path.join(fx, name);
    own.adopt(async () => {   // registered first, so it runs LAST: after the spawner itself is killed
      const pids = [];
      try { for (const l of fs.readFileSync(path.join(res, 'spawned.pids'), 'utf8').split('\n')) { if (l) { pids.push(Number(l)); try { process.kill(Number(l), 'SIGKILL'); } catch { /* gone */ } } } } catch { /* none */ }
      const left = await waitGone(pids); if (left.length) stragglers.push(...left);
    });
    // a survivor the runner failed to reap is killed here, by the pid its fixture recorded, never by pattern
    own.adopt(async () => {
      const pids = [];
      for (const n of ['survivor.pid', 'hang-survivor.pid', 'stranger.pid', 'hang.pid', 'impostor.pid', 'envimpostor.pid', 'spawner.pid', 'emptyargv0.pid', 'zombie-parent.pid', 'zombie-child.pid', 'transient.pid', 'late-parent.pid', 'late-child.pid']) {
        try { const pid = Number(fs.readFileSync(path.join(res, n), 'utf8')); pids.push(pid); process.kill(pid, 'SIGKILL'); } catch { /* none, or gone */ }
      }
      const left = await waitGone(pids); if (left.length) stragglers.push(...left);
    });
    /** Start the runner on `files` with TMPDIR = the outer directory. Resolves a handle; `done` settles when the runner has exited. */
    const start = (files, extraEnv = {}, runnerPath = RUNNER) => {
      const env = { ...process.env, TMPDIR: outer, RUN_TESTS_CONCURRENCY: '2', RUN_TESTS_FILE_TIMEOUT_MS: '90000', FIXTURE_GUARD_PID: String(process.pid), ...extraEnv };
      for (const k of ['NODE_TEST_CONTEXT', 'RUN_TESTS_LEDGER', 'RUN_TESTS_RUN_ID', 'RUN_TESTS_PARENT_RUN_ID']) delete env[k];
      const child = spawn('sh', [runnerPath, ...files], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      let output = ''; child.stdout.on('data', (d) => { output += d; }); child.stderr.on('data', (d) => { output += d; });
      // the whole group by the captured pid; the pipes are destroyed too, because an orphan that kept them open would otherwise keep THIS process alive after the row has ended
      own.adopt(async () => {
        const members = groupPids(child.pid);
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
        child.stdout.destroy(); child.stderr.destroy();
        const left = await waitGone([child.pid, ...members]); if (left.length) stragglers.push(...left);   // wait for what we killed: a cleanup that returns while its victims are still dying hands them to the next row or to the runner under test
      });
      const done = new Promise((r) => child.once('exit', (code, sig) => r({ code, sig })));
      return { child, done, out: () => output };
    };
    const baseline = (paths) => { const p = path.join(res, 'baseline.json'); fs.writeFileSync(p, JSON.stringify(paths)); return { TMP_LEAK_BASELINE: p }; };
    return body({ own, base, outer, res, f, start, baseline, left: () => entries(outer) });
  });
  if (stragglers.length) throw new Error(`the row's own cleanup killed ${stragglers.length} process(es) that were still alive 5 s later: ${stragglers.join(' ')}`);
  return result;
}
const finish = async (h, boundMs) => {
  let timer;
  try { return await Promise.race([h.done, new Promise((r) => { timer = setTimeout(() => r({ code: 'TIMEOUT' }), boundMs); })]); } finally { clearTimeout(timer); }
};

test('T0c CONTROL: the rows\' `alive` says a running process is alive and an exited-but-unreaped one (a zombie) is not', { timeout: 30000 }, async () => {
  // a python parent forks a child that exits at once and then does not wait for it for 5 s: the child is a zombie for that time
  const py = spawn('python3', ['-c', 'import os, sys, time\npid = os.fork()\nif pid == 0:\n    os._exit(0)\nprint(pid, flush=True)\ntime.sleep(5)'], { stdio: ['ignore', 'pipe', 'ignore'] });
  let out = ''; py.stdout.on('data', (d) => { out += d; });
  try {
    for (let t = 0; t < 5000 && !out.includes('\n'); t += 50) await sleep(50);
    const zombiePid = Number(out.trim());
    assert.ok(zombiePid > 0, 'CONTROL: the helper forked a child');
    await sleep(300);
    let raw = true; try { process.kill(zombiePid, 0); } catch { raw = false; }
    assert.equal(raw, true, 'CONTROL: plain kill(pid, 0) still answers "alive" for the zombie (this is the trap)');
    assert.equal(alive(zombiePid), false, 'the rows\' alive() reads the zombie as gone');
    assert.equal(alive(py.pid), true, 'and a running process (the zombie\'s parent) as alive');
  } finally { try { py.kill('SIGKILL'); } catch { /* gone */ } }
});

const CHECK = path.join(ROOT, 'scripts', 'tmp-leak-check-1672.mjs');
const runCheck = (file) => new Promise((resolve) => {
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  const c = spawn(process.execPath, [CHECK, '--bound-ms', '60000', file], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
  c.once('exit', (code) => resolve({ code, out }));
});

test('T0a CONTROL: the on-demand detector sees the 3 entries a leaking file leaves, with their bytes, and exits 1', { timeout: 120000 }, () => withWorld(async (w) => {
  const r = await runCheck(w.f('leak.test.mjs'));
  assert.equal(r.code, 1, `a leaking file makes the detector exit 1 (got ${r.code}); output: ${diag(r.out)}`);
  const m = /: (\d+) entr\w+ left, (\d+) bytes/.exec(r.out);
  assert.ok(m && Number(m[1]) === 3 && Number(m[2]) >= 2048, `it reports 3 entries and at least 2048 bytes (got ${m && m[0]}); output: ${diag(r.out)}`);
}));

test('T0b CONTROL: the on-demand detector reports 0 entries for a clean file and exits 0', { timeout: 120000 }, () => withWorld(async (w) => {
  const r = await runCheck(w.f('clean.test.mjs'));
  assert.equal(r.code, 0, `a clean file makes the detector exit 0 (got ${r.code}); output: ${diag(r.out)}`);
  assert.ok(/: 0 entr\w+ left/.test(r.out), `it says 0 entries: ${diag(r.out)}`);
}));

test('R0 CONTROL: the runner on a clean fixture exits 0 and leaves the outer TMPDIR empty', { timeout: 120000 }, () => withWorld(async (w) => {
  const h = w.start([w.f('clean.test.mjs')]);
  const r = await finish(h, 90000);
  assert.equal(r.code, 0, `the runner passes a clean fixture (got ${JSON.stringify(r)}); output tail: ${diag(h.out())}`);
  assert.deepEqual(w.left(), [], 'a clean run leaves nothing in the outer TMPDIR (the runner removes its own temp files)');
}));

const removedLine = (out) => out.split('\n').find((l) => /removed\s+\d+\s+entr/i.test(l));
const removedCount = (line) => Number(/removed\s+(\d+)\s+entr/i.exec(line)[1]);

test('RA the light real file, run through the runner with an EMPTY baseline, passes and reports 0 removed entries', { timeout: 600000, skip: SKIP_PY }, () => withWorld(async (w) => {
  const h = w.start(['tests/executor-meter-1570.test.mjs'], w.baseline([]));
  const r = await finish(h, 540000);
  assert.equal(r.code, 0, `the file passes under the runner with nothing baselined (got ${JSON.stringify(r)}); output tail: ${diag(h.out())}`);
  const line = removedLine(h.out());
  assert.ok(line, `the runner prints a removal line (none found in: ${diag(h.out())})`);
  assert.equal(removedCount(line), 0, `executor-meter-1570 leaves nothing for the runner to remove (it leaks 11 entries when run bare): ${line}`);
  assert.deepEqual(w.left(), [], 'and nothing is left in the outer TMPDIR');
}));

test('RB0 a store outlives its creator: still readable by its child 2 s later, and nothing is left when the runner exits', { timeout: 120000 }, () => withWorld(async (w) => {
  const resultFile = path.join(w.res, 'child-read');
  const h = w.start([w.f('creator.test.mjs'), w.f('holder.test.mjs')], { RESULT_FILE: resultFile });
  const r = await finish(h, 90000);
  assert.notEqual(r.code, 'TIMEOUT', `the runner ends (output tail: ${diag(h.out())})`);
  await sleep(500);
  const seen = fs.existsSync(resultFile) ? fs.readFileSync(resultFile, 'utf8') : '(the child recorded nothing)';
  assert.equal(seen, 'present', 'the store a finished file made was still there when its child read it 2 s later (creator-exit cleanup would have removed it)');
  assert.deepEqual(w.left(), [], 'nothing is left in the outer TMPDIR when the runner exits');
}));

test('RB a detached survivor: the runner finds it, names its pid, kills it, and only then removes the folder', { timeout: 120000 }, () => withWorld(async (w) => {
  const pidFile = path.join(w.res, 'survivor.pid');
  const rnd = () => Math.random().toString(36).slice(2);
  const secret = 'SECRET-ENV-1672-' + rnd();      // lives in every descendant's environment, the survivor's included; the runner must never print an environment
  const argvSecret = 'SECRET-ARGV-1672-' + rnd();  // sits in the survivor's argv; diagnostics show pid, executable and folder-relative path, not the full argv
  const h = w.start([w.f('survivor.test.mjs'), w.f('holder.test.mjs')], { SURVIVOR_PID_FILE: pidFile, FIXTURE_SECRET_1672: secret, FIXTURE_ARGV_SECRET_1672: argvSecret });
  const r = await finish(h, 90000);
  assert.notEqual(r.code, 'TIMEOUT', `the runner ends (output tail: ${diag(h.out())})`);
  assert.ok(fs.existsSync(pidFile), 'CONTROL: the fixture started a detached survivor and recorded its pid');
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  for (let t = 0; t < 5000 && alive(pid); t += 100) await sleep(100);
  assert.equal(alive(pid), false, `the detached survivor ${pid} is gone when the runner exits`);
  assert.ok(new RegExp(`\\b${pid}\\b`).test(h.out()), `the runner names the survivor's pid ${pid} in its output as a leak (output tail: ${diag(h.out())})`);
  assert.equal(h.out().includes(secret), false, 'the runner never prints a descendant\'s environment (a value that only the environment holds does not appear in the output)');
  assert.equal(h.out().includes(argvSecret), false, 'and never its full argv (a value that only the argv holds does not appear in the output)');
  assert.deepEqual(w.left(), [], 'nothing is left in the outer TMPDIR when the runner exits');
}));

test('RC a test file that is SIGKILLed mid-run: the runner exits non-zero and the outer TMPDIR is empty', { timeout: 120000 }, () => withWorld(async (w) => {
  const h = w.start([w.f('killed.test.mjs'), w.f('clean.test.mjs')]);
  const r = await finish(h, 90000);
  assert.ok(r.code !== 0 && r.code !== 'TIMEOUT', `a killed file is not green: the runner exits non-zero (got ${JSON.stringify(r)})`);
  assert.deepEqual(w.left(), [], 'the runner removed what the killed file made');
}));

test('RD the runner reports what it removed: 0 for a clean run, 3 entries and at least 2048 bytes for the (baselined) leak fixture', { timeout: 120000 }, () => withWorld(async (w) => {
  const line = removedLine;
  const clean = w.start([w.f('clean.test.mjs')]); await finish(clean, 90000);
  const cl = line(clean.out());
  assert.ok(cl, `the runner prints a removal line on a clean run (none found in: ${clean.out().slice(-300)})`);
  assert.equal(removedCount(cl), 0, `a clean run removed 0 entries: ${cl}`);
  const leak = w.start([w.f('leak.test.mjs')], w.baseline([w.f('leak.test.mjs')])); await finish(leak, 90000);
  const ll = line(leak.out());
  assert.ok(ll, `the runner prints a removal line when files left entries (none found in: ${leak.out().slice(-300)})`);
  assert.equal(removedCount(ll), 3, `the leak fixture left 3 entries: ${ll}`);
  const bytes = /(\d+)\s*bytes/i.exec(ll);
  assert.ok(bytes && Number(bytes[1]) >= 2048, `the line carries a byte count of at least the 2048 bytes the fixture wrote: ${ll}`);
}));

test('RH a process that is not the runner\'s holds the folder: never killed, the run fails, the folder is retained and named', { timeout: 120000 }, () => withWorld(async (w) => {
  const pidFile = path.join(w.res, 'stranger.pid');
  const h = w.start([w.f('stranger.test.mjs'), w.f('holder.test.mjs')], { STRANGER_PID_FILE: pidFile, ...w.baseline([w.f('stranger.test.mjs')]) });
  const r = await finish(h, 90000);
  assert.notEqual(r.code, 'TIMEOUT', `the runner ends (output tail: ${diag(h.out())})`);
  assert.ok(fs.existsSync(pidFile), 'CONTROL: the fixture started the stranger and recorded its pid');
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  const stillAlive = alive(pid);
  const kept = w.left().filter((n) => n.startsWith('manyhands-suite.'));
  assert.deepEqual({ runFails: r.code !== 0, strangerStillAlive: stillAlive, suiteFolderKept: kept.length === 1, pidNamed: new RegExp(`\\b${pid}\\b`).test(h.out()),
    folderNamed: kept.length === 1 && h.out().includes(kept[0]) }, { runFails: true, strangerStillAlive: true, suiteFolderKept: true, pidNamed: true, folderNamed: true },
  `outer TMPDIR holds ${JSON.stringify(w.left())}; output tail: ${diag(h.out())}`);
}));

test('RI a second run finishing does not kill the first run\'s hanging file (different token) or touch its folder', { timeout: 120000 }, async () => {
  await withWorld(async (a) => {
    await withWorld(async (b) => {
      const pidFile = path.join(a.res, 'hang.pid'); const survPidFile = path.join(a.res, 'hang-survivor.pid');
      const ha = a.start([a.f('hang.test.mjs')], { PID_FILE: pidFile, SURVIVOR_PID_FILE: survPidFile });
      for (let t = 0; t < 30000 && !fs.existsSync(pidFile); t += 100) await sleep(100);
      assert.ok(fs.existsSync(pidFile), 'CONTROL: run A\'s hanging file started');
      const hangPid = Number(fs.readFileSync(pidFile, 'utf8'));
      const hb = b.start([b.f('clean.test.mjs')]);
      const rb = await finish(hb, 60000);
      assert.equal(rb.code, 0, `CONTROL: run B (a clean fixture, its own outer TMPDIR and token) passes (got ${JSON.stringify(rb)})`);
      assert.equal(alive(hangPid), true, 'run A\'s hanging file is still alive after run B has finished and torn down');
      assert.ok(a.left().some((n) => n.startsWith('manyhands-suite.') || n.startsWith('fx-hang-')), `and run A\'s temp space is still there (outer A holds ${JSON.stringify(a.left())})`);
      try { process.kill(ha.child.pid, 'SIGTERM'); } catch { /* gone */ }
      await finish(ha, 20000);
    });
  });
});

test('RJ SIGTERM at 0..250 ms after the runner starts: gone within 20 s, nothing outlives it, nothing left', { timeout: 300000 }, async () => {
  for (const delay of [0, 30, 60, 100, 160, 250]) {
    await withWorld(async (w) => {
      const pidFile = path.join(w.res, 'hang.pid'); const survPidFile = path.join(w.res, 'hang-survivor.pid');
      const h = w.start([w.f('hang.test.mjs')], { PID_FILE: pidFile, SURVIVOR_PID_FILE: survPidFile });
      await sleep(delay);
      try { process.kill(h.child.pid, 'SIGTERM'); } catch { /* gone already */ }
      const r = await finish(h, 20000);
      await sleep(1500);   // a file that was started at the last moment records its pid late
      const pids = [pidFile, survPidFile].filter((p) => fs.existsSync(p)).map((p) => Number(fs.readFileSync(p, 'utf8')));
      assert.deepEqual({ delay, runnerGone: r.code !== 'TIMEOUT', stillAlive: pids.filter(alive), outerLeft: w.left() }, { delay, runnerGone: true, stillAlive: [], outerLeft: [] },
        `SIGTERM ${delay} ms after the runner started`);
    });
  }
});

test('RK a process that only quotes the run\'s token in its argv is not the runner\'s and is never killed', { timeout: 120000 }, () => withWorld(async (w) => {
  const pidFile = path.join(w.res, 'impostor.pid');
  const h = w.start([w.f('impostor.test.mjs'), w.f('holder.test.mjs')], { IMPOSTOR_PID_FILE: pidFile, ...w.baseline([]) });
  const r = await finish(h, 90000);
  assert.notEqual(r.code, 'TIMEOUT', `the runner ends (output tail: ${diag(h.out())})`);
  assert.ok(fs.existsSync(pidFile), `CONTROL: the fixture started the impostor (its file saw the run's token); output tail: ${diag(h.out())}`);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  await sleep(1000);
  assert.equal(alive(pid), true, `the impostor ${pid} (token only in its argv, none in its environment) is still alive after the runner exits: ownership is the environment entry, not any text that mentions it`);
}));

test('RM a process that only quotes the run\'s token inside another variable\'s value is not the runner\'s: never killed, the run fails, the folder is retained and named', { timeout: 120000 }, () => withWorld(async (w) => {
  const pidFile = path.join(w.res, 'envimpostor.pid');
  const h = w.start([w.f('envimpostor.test.mjs'), w.f('holder.test.mjs')], { ENVIMPOSTOR_PID_FILE: pidFile, ...w.baseline([w.f('envimpostor.test.mjs')]) });
  const r = await finish(h, 90000);
  assert.notEqual(r.code, 'TIMEOUT', `the runner ends (output tail: ${diag(h.out())})`);
  assert.ok(fs.existsSync(pidFile), `CONTROL: the fixture started the impostor (its file saw the run's token); output tail: ${diag(h.out())}`);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  const kept = w.left().filter((n) => n.startsWith('manyhands-suite.'));
  assert.deepEqual({ runFails: r.code !== 0, impostorStillAlive: alive(pid), suiteFolderKept: kept.length === 1, pidNamed: new RegExp(`\\b${pid}\\b`).test(h.out()), folderNamed: kept.length === 1 && h.out().includes(kept[0]) },
    { runFails: true, impostorStillAlive: true, suiteFolderKept: true, pidNamed: true, folderNamed: true },
    `outer TMPDIR holds ${JSON.stringify(w.left())}; output tail: ${diag(h.out())}`);
}));

test('RN a descendant spawned between the runner\'s inspections: no owned process outlives the deletion of the folder it uses', { timeout: 120000 }, () => withWorld(async (w) => {
  const spawnerPidFile = path.join(w.res, 'spawner.pid'); const spawnedFile = path.join(w.res, 'spawned.pids');
  const h = w.start([w.f('spawner.test.mjs'), w.f('holder.test.mjs')], { SPAWNER_PID_FILE: spawnerPidFile, SPAWNED_PIDS_FILE: spawnedFile, ...w.baseline([w.f('spawner.test.mjs')]) });
  const r = await finish(h, 90000);
  assert.notEqual(r.code, 'TIMEOUT', `the runner ends (output tail: ${diag(h.out())})`);
  assert.ok(fs.existsSync(spawnerPidFile), 'CONTROL: the fixture started the spawner');
  await sleep(1500);
  const spawnerPid = Number(fs.readFileSync(spawnerPidFile, 'utf8'));
  const spawned = fs.existsSync(spawnedFile) ? fs.readFileSync(spawnedFile, 'utf8').split('\n').filter(Boolean).map(Number) : [];
  assert.ok(spawned.length >= 20, `CONTROL: the spawner made children while the runner ran (${spawned.length})`);
  const aliveNow = [spawnerPid, ...spawned].filter(alive);
  const kept = w.left().filter((n) => n.startsWith('manyhands-suite.'));
  const safe = aliveNow.length === 0 || (r.code !== 0 && kept.length === 1);
  assert.equal(safe, true, `${aliveNow.length} of ${spawned.length + 1} owned processes are still alive after the runner exited (run exit ${JSON.stringify(r)}, suite folder kept: ${kept.length === 1}): the folder was deleted from under them, or the run did not fail`);
}));

test('RN2 a converging tree of owned descendants is settled and the run passes: all gone, exit 0, folder removed', { timeout: 120000 }, () => withWorld(async (w) => {
  const spawnerPidFile = path.join(w.res, 'spawner.pid'); const spawnedFile = path.join(w.res, 'spawned.pids');
  const h = w.start([w.f('spawner.test.mjs'), w.f('holder.test.mjs')], { SPAWNER_PID_FILE: spawnerPidFile, SPAWNED_PIDS_FILE: spawnedFile, ...w.baseline([w.f('spawner.test.mjs')]) });
  const r = await finish(h, 90000);
  assert.notEqual(r.code, 'TIMEOUT', `the runner ends (output tail: ${diag(h.out())})`);
  await sleep(1500);
  const spawnerPid = Number(fs.readFileSync(spawnerPidFile, 'utf8'));
  const spawned = fs.existsSync(spawnedFile) ? fs.readFileSync(spawnedFile, 'utf8').split('\n').filter(Boolean).map(Number) : [];
  assert.ok(spawned.length >= 20, `CONTROL: the spawner made children while the runner ran (${spawned.length})`);
  const kept = w.left().filter((n) => n.startsWith('manyhands-suite.'));
  const aliveNow = [spawnerPid, ...spawned].filter(alive);
  assert.deepEqual({ alive: aliveNow.length, exit: r.code, suiteFolderKept: kept.length === 1 }, { alive: 0, exit: 0, suiteFolderKept: false },
    `a tree that converges once its owner is killed ends as a normal run (alive at the check: ${pidFacts(aliveNow)}; spawner ${spawnerPid}, ${spawned.length} recorded; output: ${diag(h.out())})`);
}));

// RN3/RN3p (added after the Linux CI probe, run 38177146225): RN2's Linux reds had survivors that the report calls "still alive after 5000 ms of kills" but that carry no "killing it" line. The suspect is the cost of the kill pass itself (a
// `ps` per pid to name it, before each kill) pushing the settle loop past its deadline, so that the last look's new owned pids are never signalled. The macOS `ps` is fast enough that RN2 never shows it, so the rows slow the one `ps` call
// the kill pass makes per pid (`-o comm=`) with a shim on PATH that sleeps 100 ms and delegates to the real ps. The slowdown is a property of the row's world, not of any head; every other `ps` call is untouched.
const slowPsShim = (w) => {
  const dir = path.join(w.res, 'slowps'); fs.mkdirSync(dir, { recursive: true });
  const realPs = execFileSync('sh', ['-c', 'command -v ps'], { encoding: 'utf8' }).trim();
  const log = path.join(w.res, 'slowps.calls');
  fs.writeFileSync(path.join(dir, 'ps'), `#!/bin/sh\ncase "$*" in *comm=*) echo x >> "${log}"; sleep 0.1;; esac\nexec "${realPs}" "$@"\n`, { mode: 0o755 });
  return { env: { PATH: `${dir}:${process.env.PATH}` }, calls: () => { try { return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } } };
};
const runSlowSpawner = async (w) => {
  const spawnerPidFile = path.join(w.res, 'spawner.pid'); const spawnedFile = path.join(w.res, 'spawned.pids');
  const shim = slowPsShim(w);
  const t0 = Date.now();
  const h = w.start([w.f('burstspawner.test.mjs'), w.f('holder.test.mjs')], { SPAWNER_PID_FILE: spawnerPidFile, SPAWNED_PIDS_FILE: spawnedFile, ...shim.env, ...w.baseline([w.f('burstspawner.test.mjs')]) });
  const r = await finish(h, 150000);
  const elapsedMs = Date.now() - t0;   // whole run, files included: recorded in every message so a fix that moves the slow naming after the kills is seen to cost what it costs
  assert.notEqual(r.code, 'TIMEOUT', `the runner ends (output: ${diag(h.out())})`);
  await sleep(1500);
  const spawnerPid = Number(fs.readFileSync(spawnerPidFile, 'utf8'));
  const spawned = fs.existsSync(spawnedFile) ? fs.readFileSync(spawnedFile, 'utf8').split('\n').filter(Boolean).map(Number) : [];
  const kept = w.left().filter((n) => n.startsWith('manyhands-suite.'));
  const burst = spawned.slice(0, BURST);
  return { h, r, elapsedMs, burst, spawnerPid, spawned, kept, aliveNow: [spawnerPid, ...spawned].filter(alive), psCalls: shim.calls() };
};

test('RN3 a report never says an owned process "survived kills" that was never sent one, and nothing is deleted from under a live owned process (kill pass slowed by a slow ps)', { timeout: 200000 }, () => withWorld(async (w) => {
  const x = await runSlowSpawner(w);
  assert.ok(x.burst.length === BURST && x.spawnerPid > Math.max(...x.burst), `CONTROL: the spawner (${x.spawnerPid}) has a higher pid than all ${BURST} burst children, so a pid-ordered pass reaches it last`);
  assert.ok(x.spawned.length > BURST, `CONTROL: the spawner kept making children (${x.spawned.length} recorded in all)`);
  const lines = x.h.out().split('\n').filter((l) => /tmp:/.test(l));
  const killing = new Set(); const liars = [];
  for (const l of lines) {
    let m = /owned process pid (\d+)(?: \([^)]*\))? outlived its test file: a leak; killing it/.exec(l); if (m) { killing.add(Number(m[1])); continue; }
    // any wording of "still alive after ...": the claim is that it was signalled and survived
    m = /⛔ owned process pid (\d+)(?: \([^)]*\))? still alive after/.exec(l);
    if (m && !killing.has(Number(m[1]))) liars.push(Number(m[1]));
  }
  assert.deepEqual(liars, [], `every pid the report calls "still alive after ... ms of kills" had an earlier "killing it" line; these did not: ${liars.join(' ')} (alive at the check: ${pidFacts(x.aliveNow)}; recorded ${x.spawned.length}; slow-ps naming calls ${x.psCalls}; run took ${x.elapsedMs} ms; ${diag(x.h.out())})`);
  const safe = x.aliveNow.length === 0 || (x.r.code !== 0 && x.kept.length === 1);
  assert.equal(safe, true, `${x.aliveNow.length} owned processes are alive after the runner exited (exit ${x.r.code}, suite folder kept: ${x.kept.length === 1}, run took ${x.elapsedMs} ms): ${pidFacts(x.aliveNow)}`);
}));

test('RN3p the same tree with a slow ps still ends as a normal run: exit 0, every recorded process gone, folder removed (design pin: the kill pass must not eat the settle bound)', { timeout: 200000 }, () => withWorld(async (w) => {
  const x = await runSlowSpawner(w);
  assert.ok(x.burst.length === BURST && x.spawnerPid > Math.max(...x.burst), `CONTROL: the spawner (${x.spawnerPid}) has a higher pid than all ${BURST} burst children, so a pid-ordered pass reaches it last`);
  assert.ok(x.spawned.length > BURST, `CONTROL: the spawner kept making children (${x.spawned.length} recorded in all)`);
  assert.deepEqual({ alive: x.aliveNow.length, exit: x.r.code, suiteFolderKept: x.kept.length === 1 }, { alive: 0, exit: 0, suiteFolderKept: false },
    `a converging tree must settle even when naming each process is slow (alive at the check: ${pidFacts(x.aliveNow)}; spawner ${x.spawnerPid}, ${x.spawned.length} recorded; slow-ps naming calls ${x.psCalls}; run took ${x.elapsedMs} ms; output: ${diag(x.h.out())})`);
  // design pins (not safety): the kill pass must not fork a naming call per process, and the whole run (this fixture needs ~9 s with a fast ps) must not grow with the number of processes times the cost of naming one
  assert.ok(x.psCalls <= 10, `the run made ${x.psCalls} slow naming calls (cap 10): naming belongs off the kill path`);
  assert.ok(x.elapsedMs < 60000, `the run, naming included, took ${x.elapsedMs} ms (bound 60000): moving the slow lookups after the kills must not make the diagnostic phase unbounded`);
}));

// RN4 (#2368): the spawner fixtures outlive their test file ON PURPOSE (the runner under test must find and kill them), so the only thing that ever stopped them was this row's cleanup or the inner
// runner. When the OUTER suite aborts mid-file (#1588 host guard: SIGKILL to this file's group), neither runs, and a spawner that makes a 5-minute sleeper every 20 ms is orphaned with nothing to stop it:
// measured 2026-12-14 11:05Z, 3,644 sleepers and 3,995 of a 4,000 per-user process limit. The fixture tree must die with the row that started it, which `start()` names in FIXTURE_GUARD_PID.
test('RN4 a spawner tree whose row is killed stops spawning and its sleepers exit: an aborted outer run cannot orphan it', { timeout: 60000 }, () => withWorld(async (w) => {
  const spawnerPidFile = path.join(w.res, 'spawner.pid'); const spawnedFile = path.join(w.res, 'spawned.pids');
  const guard = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore', detached: true }); guard.unref();   // stands in for the row process the outer runner SIGKILLs
  w.own.adopt(async () => { try { process.kill(guard.pid, 'SIGKILL'); } catch { /* gone */ } await waitGone([guard.pid]); });
  const env = { ...process.env, TMPDIR: w.outer, SPAWNER_PID_FILE: spawnerPidFile, SPAWNED_PIDS_FILE: spawnedFile, FIXTURE_GUARD_PID: String(guard.pid) };
  for (const k of ['NODE_TEST_CONTEXT', 'RUN_TESTS_LEDGER', 'RUN_TESTS_RUN_ID', 'RUN_TESTS_PARENT_RUN_ID']) delete env[k];
  execFileSync(process.execPath, ['--test', w.f('burstspawner.test.mjs')], { cwd: ROOT, env, stdio: 'ignore' });
  await sleep(1000);
  const spawnerPid = Number(fs.readFileSync(spawnerPidFile, 'utf8'));
  const before = fs.readFileSync(spawnedFile, 'utf8').split('\n').filter(Boolean).map(Number);
  assert.ok(alive(spawnerPid) && before.length > BURST, `CONTROL: with its row alive the spawner runs and keeps spawning (spawner alive: ${alive(spawnerPid)}, ${before.length} recorded)`);
  process.kill(guard.pid, 'SIGKILL');
  await waitGone([guard.pid]);
  const all = () => [spawnerPid, ...fs.readFileSync(spawnedFile, 'utf8').split('\n').filter(Boolean).map(Number)];
  const left = await waitGone(all(), 5000);
  const recorded = all().length;
  assert.deepEqual(left, [], `${left.length} of ${recorded} fixture processes are still alive 5 s after their row died (${pidFacts(left.slice(0, 5))}): an aborted outer run would orphan them`);
}));

test('RO an owned process with an empty argv[0] is not left alive beneath a deleted folder', { timeout: 120000 }, () => withWorld(async (w) => {
  const pidFile = path.join(w.res, 'emptyargv0.pid');
  const h = w.start([w.f('emptyargv0.test.mjs'), w.f('holder.test.mjs')], { EMPTYARGV0_PID_FILE: pidFile, ...w.baseline([]) });
  const r = await finish(h, 90000);
  assert.notEqual(r.code, 'TIMEOUT', `the runner ends (output tail: ${diag(h.out())})`);
  assert.ok(fs.existsSync(pidFile), 'CONTROL: the fixture started the process');
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  await sleep(1000);
  const kept = w.left().filter((n) => n.startsWith('manyhands-suite.'));
  const safe = !alive(pid) || (r.code !== 0 && kept.length === 1);
  assert.equal(safe, true, `the owned process ${pid} (token in its environment, empty argv[0]) is alive after the runner exited and the run ${r.code === 0 ? 'PASSED' : 'failed'} with the suite folder ${kept.length === 1 ? 'kept' : 'removed'}: owned, and invisible to the inspection`);
}));

test('RZ a zombie of an owned process (its parent keeps it) does not fail the run or keep the folder', { timeout: 120000 }, () => withWorld(async (w) => {
  const parentFile = path.join(w.res, 'zombie-parent.pid'); const childFile = path.join(w.res, 'zombie-child.pid');
  const h = w.start([w.f('zombiemaker.test.mjs'), w.f('holder.test.mjs')], { ZOMBIE_PARENT_PID_FILE: parentFile, ZOMBIE_CHILD_PID_FILE: childFile, ...w.baseline([]) });
  const r = await finish(h, 90000);
  assert.notEqual(r.code, 'TIMEOUT', `the runner ends (output tail: ${diag(h.out())})`);
  assert.ok(fs.existsSync(parentFile) && fs.existsSync(childFile), `CONTROL: the fixture started the parent and its owned child (output tail: ${diag(h.out())})`);
  const child = Number(fs.readFileSync(childFile, 'utf8'));
  await sleep(500);
  assert.equal(procState(child), 'Z', 'CONTROL: the owned child is a ZOMBIE after the run (killed by the runner, kept by its token-less parent); otherwise this row proves nothing');
  assert.deepEqual({ childRunning: alive(child), exit: r.code, suiteFolderKept: w.left().some((n) => n.startsWith('manyhands-suite.')) }, { childRunning: false, exit: 0, suiteFolderKept: false },
    `a zombie holds no file and cannot be killed again, so it must not fail the run (output tail: ${diag(h.out())})`);
}));

test('RZ2 a zombie that already exists before the runner\'s teardown: the control is asserted during the run, and the run still ends as a normal one', { timeout: 120000 }, () => withWorld(async (w) => {
  const parentFile = path.join(w.res, 'zombie-parent.pid'); const childFile = path.join(w.res, 'zombie-child.pid');
  const h = w.start([w.f('zombiemaker2.test.mjs'), w.f('holder.test.mjs')], { ZOMBIE_PARENT_PID_FILE: parentFile, ZOMBIE_CHILD_PID_FILE: childFile, ...w.baseline([]) });
  let sawZombie = false; let sawPlainKillOk = false; let observedAt = null; let ended = false;
  h.done.then(() => { ended = true; });
  for (let t = 0; t < 30000 && !ended && !sawZombie; t += 100) {
    if (fs.existsSync(childFile)) {
      const child = Number(fs.readFileSync(childFile, 'utf8'));
      let k = false; try { process.kill(child, 0); k = true; } catch { /* gone */ }
      if (k && procState(child) === 'Z') { sawZombie = true; sawPlainKillOk = k; observedAt = t; }
    }
    await sleep(100);
  }
  const r = await finish(h, 90000);
  assert.equal(sawZombie && sawPlainKillOk, true, 'CONTROL, asserted DURING the run before the runner\'s teardown: kill(pid, 0) succeeded AND an independent kernel-state read said Z for the owned child; otherwise the fixture proved nothing');
  assert.equal(ended || r.code !== 'TIMEOUT', true, `the runner ends (output tail: ${diag(h.out())})`);
  assert.deepEqual({ exit: r.code, suiteFolderKept: w.left().some((n) => n.startsWith('manyhands-suite.')) }, { exit: 0, suiteFolderKept: false },
    `a zombie that was already there when the teardown started must not fail the run or keep the folder (observed ${observedAt} ms into the run; output tail: ${diag(h.out())})`);
}));

test('RS a token-less process that is exiting on its own is not reported as a stranger, and the run is green', { timeout: 120000 }, () => withWorld(async (w) => {
  const pidFile = path.join(w.res, 'transient.pid');
  const h = w.start([w.f('transient.test.mjs')], { TRANSIENT_PID_FILE: pidFile, ...w.baseline([w.f('transient.test.mjs')]) });
  const r = await finish(h, 90000);
  assert.notEqual(r.code, 'TIMEOUT', `the runner ends (output tail: ${diag(h.out())})`);
  assert.ok(fs.existsSync(pidFile), 'CONTROL: the fixture started the short-lived process');
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  const failLines = h.out().split('\n').filter((l) => /tmp:/.test(l) && /(NOT killed|RETAINED|⛔)/.test(l));
  // reported, not hidden: a holder that was seen and then went away is printed as "observed, then exited" with its pid
  const reported = h.out().split('\n').some((l) => /tmp:/.test(l) && new RegExp(`\\b${pid}\\b`).test(l) && /observed, then exited/i.test(l));
  assert.deepEqual({ exit: r.code, suiteFolderKept: w.left().some((n) => n.startsWith('manyhands-suite.')), failLines: failLines.length, reportedAsObservedThenExited: reported }, { exit: 0, suiteFolderKept: false, failLines: 0, reportedAsObservedThenExited: true },
    `a process that exits by itself within the settle bound is not a stranger, and it is reported, not hidden (output tail: ${diag(h.out())})`);
}));

// ── RT / RT0: the lost-wakeup window, made deterministic with a pause inserted into a COPY of the script (nothing is added to the shipped script)
const STUB_NODE = `#!/bin/sh
# stands in for \`node scripts/run-test-files.mjs\`: records its pid after 40 ms, then waits for TERM
sleep 0.04
[ -n "$RUN_TESTS_PIDFILE" ] && echo $$ > "$RUN_TESTS_PIDFILE"
trap 'exit 143' TERM
while :; do sleep 0.2; done
`;
/** Insert a handshake file and `sleep 2` at the marker: the first line inside the `while :; do` loop after the got-branch's closing `fi`. Throws if the marker is not there. */
function withPauseAtMarker(text) {
  const loop = text.indexOf('\nwhile :; do\n');
  if (loop < 0) throw new Error('MARKER NOT FOUND: no `while :; do` loop in the script');
  const fi = text.indexOf('\n  fi\n', loop);
  if (fi < 0) throw new Error('MARKER NOT FOUND: no got-branch `fi` inside the loop');
  const at = fi + '\n  fi\n'.length;
  // a handshake, not a delay: the script says "gap reached" by creating $RT_GAP_FILE, THEN pauses; the row sends its TERM only after it has seen the file
  return text.slice(0, at) + '  [ -n "$RT_GAP_FILE" ] && : > "$RT_GAP_FILE"   # RT: gap reached\n  sleep 2   # RT: the pause the row sends its TERM into\n' + text.slice(at);
}
// the EARLIER structure, reduced to what matters: check the flag, then block in `wait` (a trap that already ran does not wake a wait that starts after it)
const OLD_STRUCTURE_MODEL = `#!/bin/sh
cd "$(dirname "$0")/.." || exit 2
got=''
trap 'got=143' TERM
trap 'got=130' INT
pidfile=$(mktemp "\${TMPDIR:-/tmp}/run-tests-pid.XXXXXX"); RUN_TESTS_PIDFILE=$pidfile; export RUN_TESTS_PIDFILE
{ node scripts/run-test-files.mjs "$@" 2>&1; } | cat &
pipeline=$!
while :; do
  if [ -n "$got" ]; then
    i=0; while [ ! -s "$pidfile" ] && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i + 1)); done
    if [ -s "$pidfile" ]; then kill -TERM "$(cat "$pidfile")" 2>/dev/null; fi
    while kill -0 "$pipeline" 2>/dev/null; do wait "$pipeline" 2>/dev/null; done
    rm -f "$pidfile"; exit "$got"
  fi
  wait "$pipeline"
  [ -n "$got" ] || break
done
trap - TERM INT
rm -f "$pidfile"
exit 0
`;
/** A universe holding `scriptText` as scripts/run-tests.sh, a stub node first on PATH, and an empty tests/ directory. Resolves { start, ... }: start() runs it and returns { child, done, out, stubPid }. */
async function pausedWorld(body, scriptText) {
  return withWorld(async (w) => {
    const uni = path.join(w.base, 'uni'); fs.mkdirSync(path.join(uni, 'scripts'), { recursive: true }); fs.mkdirSync(path.join(uni, 'tests'));
    const bin = path.join(w.base, 'stubbin'); fs.mkdirSync(bin); fs.writeFileSync(path.join(bin, 'node'), STUB_NODE, { mode: 0o755 });
    const script = path.join(uni, 'scripts', 'run-tests.sh'); fs.writeFileSync(script, scriptText, { mode: 0o755 });
    const gapFile = path.join(w.res, 'gap-reached');
    const run = () => {
      const env = { ...process.env, TMPDIR: w.outer, PATH: `${bin}:${process.env.PATH}`, RT_GAP_FILE: gapFile }; for (const k of ['NODE_TEST_CONTEXT', 'RUN_TESTS_LEDGER', 'RUN_TESTS_PIDFILE']) delete env[k];
      const child = spawn('sh', [script, path.join(w.base, 'a.test.mjs')], { cwd: uni, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = ''; child.stdout.on('data', (d) => { output += d; }); child.stderr.on('data', (d) => { output += d; });
      w.own.adopt(async () => { const members = groupPids(child.pid); try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } child.stdout.destroy(); child.stderr.destroy(); await waitGone([child.pid, ...members]); });
      const done = new Promise((r) => child.once('exit', (code, sig) => r({ code, sig })));
      return { child, done, out: () => output };
    };
    return body({ ...w, run, scriptText, gapFile });
  });
}
/** Start, wait until the stub node has recorded its pid (the runner is past its start-up), send TERM inside the pause, and report. */
async function termInsidePause(pw, exitBoundMs) {
  const h = pw.run();
  for (let t = 0; t < 15000 && !fs.existsSync(pw.gapFile); t += 10) await sleep(10);
  assert.ok(fs.existsSync(pw.gapFile), 'CONTROL: the script reached the marked gap (it created the "gap reached" file); if not, the row exercised nothing');
  // the stub's pid is read BEFORE the TERM, while the file still exists (the runner removes it on the way out): a survivor check that reads it afterwards can only ever see "no file" and pass
  let stubPid = null;
  for (let t = 0; t < 5000 && !stubPid; t += 20) {
    const name = pw.left().find((n) => n.startsWith('run-tests-pid.'));
    const v = name ? Number(fs.readFileSync(path.join(pw.outer, name), 'utf8').trim()) : NaN;
    if (v > 0) stubPid = v; else await sleep(20);
  }
  assert.ok(stubPid > 0 && alive(stubPid), 'CONTROL: the stub node recorded its pid and is running before the TERM is sent');
  try { process.kill(h.child.pid, 'SIGTERM'); } catch { /* gone */ }
  const r = await finish(h, exitBoundMs);
  await sleep(300);
  return { r, h, stubPid, left: pw.left() };
}

test('RT0 CONTROL: the same pause applied to the EARLIER structure (check, then a blocking wait) hangs, so the pause does expose the defect', { timeout: 60000 }, () => pausedWorld(async (pw) => {
  const { r } = await termInsidePause(pw, 4000);
  assert.equal(r.code, 'TIMEOUT', 'the earlier structure does not exit within 4 s of a TERM that lands in the pause: a lost wakeup. (If this ever passes, the model no longer exposes the window and RT proves nothing.)');
}, withPauseAtMarker(OLD_STRUCTURE_MODEL)));

/** Remove the TERM forwarding and the wait-for-the-pipeline loop from a copy of the script, so the runner can exit while the stub node lives. Throws if either anchor is missing. */
function withoutForwarding(text) {
  const fwd = /^\s*if \[ -s "\$pidfile" \]; then kill -TERM "\$\(cat "\$pidfile"\)" 2>\/dev\/null; fi\s*$/m;
  const waitLoop = /^\s*while kill -0 "\$pipeline" 2>\/dev\/null; do wait "\$pipeline" 2>\/dev\/null; done\s*$/m;
  if (!fwd.test(text)) throw new Error('ANCHOR NOT FOUND: the TERM forwarding line');
  if (!waitLoop.test(text)) throw new Error('ANCHOR NOT FOUND: the wait-for-the-pipeline loop');
  return text.replace(fwd, '    : # RT2: forwarding removed').replace(waitLoop, '    : # RT2: wait removed');
}
test('RT2 CONTROL: with the TERM forwarding and the wait removed the runner exits and the stub node SURVIVES, so the survivor check can fail', { timeout: 60000 }, () => {
  const patched = withPauseAtMarker(withoutForwarding(fs.readFileSync(RUNNER, 'utf8')));
  return pausedWorld(async (pw) => {
    const { r, stubPid } = await termInsidePause(pw, 8000);
    assert.notEqual(r.code, 'TIMEOUT', 'the doctored runner exits (it no longer waits for anything)');
    assert.equal(alive(stubPid), true, `the stub node ${stubPid} is still running: a survivor the RT check would catch`);
  }, patched);
});

test('RT a TERM that lands after the flag check and before the wait is still acted on: exit within 5 s, no survivors, no leftovers', { timeout: 60000 }, () => {
  const real = fs.readFileSync(RUNNER, 'utf8');
  const patched = withPauseAtMarker(real);   // throws (the row fails loudly) when the marker is absent
  assert.notEqual(patched, real, 'the pause was inserted');
  return pausedWorld(async (pw) => {
    const { r, stubPid, left } = await termInsidePause(pw, 5000);
    assert.notEqual(r.code, 'TIMEOUT', 'the runner exits within 5 s of a TERM that arrived during the check-to-wait gap');
    assert.equal(alive(stubPid), false, `no survivor: the stub node ${stubPid}, whose pid was read before the TERM, is gone`);
    assert.deepEqual(left, [], 'nothing is left in the outer TMPDIR (the runner\'s own files included)');
  }, patched);
});

/** A copy of the runner's scripts directory with ONE line inserted into its suite-tmp.mjs, just before the stranger wait: it writes $RU_WAIT_FILE. Throws if the marker is not there exactly once. */
function runnerWithHandshake(w) {
  const root = path.join(w.base, 'uni-ru'); fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'scripts'), path.join(root, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'core'), { recursive: true }); fs.copyFileSync(path.join(ROOT, 'core', 'is-main.mjs'), path.join(root, 'core', 'is-main.mjs'));   // #1588 — suite-lock.mjs imports it (#2539)
  const file = path.join(root, 'scripts', 'suite-tmp.mjs');
  const text = fs.readFileSync(file, 'utf8');
  const marker = 'const recheckUntil = Date.now() + SETTLE_MS;';
  if (text.split(marker).length !== 2) throw new Error(`MARKER NOT FOUND exactly once in suite-tmp.mjs: ${marker}`);
  fs.writeFileSync(file, text.replace(marker, `try { fs.writeFileSync(process.env.RU_WAIT_FILE, String(Date.now())); } catch { /* RU handshake */ }\n  ${marker}`));
  return path.join(root, 'scripts', 'run-tests.sh');
}
async function lateOwnedRun(w) {
  const runner = runnerWithHandshake(w);
  const parentFile = path.join(w.res, 'late-parent.pid'); const childFile = path.join(w.res, 'late-child.pid'); const waitFile = path.join(w.res, 'ru-wait');
  const h = w.start([w.f('lateowned.test.mjs')], { LATE_PARENT_PID_FILE: parentFile, LATE_CHILD_PID_FILE: childFile, RU_WAIT_FILE: waitFile, ...w.baseline([w.f('lateowned.test.mjs')]) }, runner);
  const r = await finish(h, 90000);
  assert.notEqual(r.code, 'TIMEOUT', `the runner ends (output tail: ${diag(h.out())})`);
  assert.ok(fs.existsSync(waitFile), 'CONTROL: the runner reached the stranger wait (the handshake file was written)');
  assert.ok(fs.existsSync(childFile), `CONTROL: the stranger started its owned child (output tail: ${diag(h.out())})`);
  assert.ok(fs.statSync(childFile).mtimeMs >= fs.statSync(waitFile).mtimeMs, 'CONTROL, ordering: the owned child was started AFTER the runner entered the stranger wait');
  const child = Number(fs.readFileSync(childFile, 'utf8'));
  await sleep(500);
  const kept = w.left().filter((n) => n.startsWith('manyhands-suite.'));
  return { r, child, childAlive: alive(child), kept: kept.length === 1, out: h.out() };
}
test('RU an owned child that appears after the runner enters the stranger wait is not left alive beneath a deleted folder (safety)', { timeout: 120000 }, () => withWorld(async (w) => {
  const o = await lateOwnedRun(w);
  const safe = !o.childAlive || (o.r.code !== 0 && o.kept);
  assert.equal(safe, true, `the owned child ${o.child} is alive after the runner exited and the run ${o.r.code === 0 ? 'PASSED' : 'failed'} with the suite folder ${o.kept ? 'kept' : 'removed'} (output tail: ${o.out.slice(-500)})`);
}));
test('RU2 the same child: reported, not killed. It is alive when the runner exits, the run FAILED and the folder was RETAINED (the design)', { timeout: 120000 }, () => withWorld(async (w) => {
  const o = await lateOwnedRun(w);
  assert.deepEqual({ childAlive: o.childAlive, runFailed: o.r.code !== 0, folderKept: o.kept }, { childAlive: true, runFailed: true, folderKept: true },
    `the design is report-not-kill: a late owned child keeps the folder and fails the run (output tail: ${o.out.slice(-500)})`);
}));

const ON_MAC = process.platform === 'darwin';
test('RL the runner cannot inspect processes: the run fails, the suite folder is retained and named, and the output says why', { timeout: 120000, skip: ON_MAC ? false : 'UNAVAILABLE: inspection failure can only be injected through `ps` on macOS; on Linux the runner reads /proc' }, () => withWorld(async (w) => {
  const bin = path.join(w.base, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const h = w.start([w.f('clean.test.mjs')], { PATH: `${bin}:${process.env.PATH}`, ...w.baseline([]) });
  const r = await finish(h, 90000);
  const kept = w.left().filter((n) => n.startsWith('manyhands-suite.'));
  const said = h.out().split('\n').some((l) => /tmp:/.test(l) && /(inspect|enumerat|process (table|list)|\bps\b)/i.test(l));
  assert.deepEqual({ runFails: r.code !== 0 && r.code !== 'TIMEOUT', suiteFolderKept: kept.length === 1, folderNamed: kept.length === 1 && h.out().includes(kept[0]), saysInspectionFailed: said },
    { runFails: true, suiteFolderKept: true, folderNamed: true, saysInspectionFailed: true },
    `a runner that cannot list processes cannot know the folder is unused (outer holds ${JSON.stringify(w.left())}; output tail: ${diag(h.out())})`);
}));

const namedLine = (out, name) => out.split('\n').find((l) => l.includes(name) && /\d+\s+entr/i.test(l));

test('RG1 a new leaking file that is not on the baseline fails the run by name, with its entries and bytes', { timeout: 120000 }, () => withWorld(async (w) => {
  const h = w.start([w.f('leak.test.mjs'), w.f('clean.test.mjs')], w.baseline([]));
  const r = await finish(h, 90000);
  assert.ok(r.code !== 0 && r.code !== 'TIMEOUT', `a leaking file that is not baselined fails the run (got ${JSON.stringify(r)})`);
  const line = namedLine(h.out(), 'leak.test.mjs');
  assert.ok(line, `the output names leak.test.mjs with its entry count (output tail: ${diag(h.out())})`);
  assert.equal(Number(/(\d+)\s+entr/i.exec(line)[1]), 3, `the file left 3 entries: ${line}`);
  const bytes = /(\d+)\s*bytes/i.exec(line);
  assert.ok(bytes && Number(bytes[1]) >= 2048, `and at least 2048 bytes: ${line}`);
  assert.equal(h.out().split('\n').some((l) => l.includes('clean.test.mjs') && /fail|leak/i.test(l) && /\d+\s+entr/i.test(l)), false, 'the clean file is not blamed');
  assert.deepEqual(w.left(), [], 'nothing is left in the outer TMPDIR');
}));

test('RG2 a baselined file that leaks is reported by name and the run stays green', { timeout: 120000 }, () => withWorld(async (w) => {
  const h = w.start([w.f('leak.test.mjs')], w.baseline([w.f('leak.test.mjs')]));
  const r = await finish(h, 90000);
  assert.equal(r.code, 0, `a baselined leaker does not fail the run (got ${JSON.stringify(r)}); output tail: ${diag(h.out())}`);
  assert.ok(namedLine(h.out(), 'leak.test.mjs'), `it is still reported by name with its entry count (output tail: ${diag(h.out())})`);
  assert.deepEqual(w.left(), [], 'nothing is left in the outer TMPDIR');
}));

test('RG3 a baselined file that comes back clean is reported as a candidate for removal and does NOT fail the run', { timeout: 120000 }, () => withWorld(async (w) => {
  const h = w.start([w.f('clean.test.mjs')], w.baseline([w.f('clean.test.mjs')]));
  const r = await finish(h, 90000);
  assert.equal(r.code, 0, `a flapping leaker must not block a landing: a stale baseline entry is reported, not failed (got ${JSON.stringify(r)}); output tail: ${diag(h.out())}`);
  assert.ok(h.out().split('\n').some((l) => l.includes('clean.test.mjs') && /candidate/i.test(l)), `the output names clean.test.mjs as a candidate for removal from the baseline (output tail: ${diag(h.out())})`);
}));

test('RV a file the runner stops for running too long: its leftovers are said to be from that, not a new leak, and the FAILURES section names it', { timeout: 120000 }, () => withWorld(async (w) => {
  const h = w.start([w.f('hang.test.mjs'), w.f('leak.test.mjs')], { ...w.baseline([]), PID_FILE: path.join(w.res, 'hang.pid'), SURVIVOR_PID_FILE: path.join(w.res, 'hang-survivor.pid'), RUN_TESTS_FILE_TIMEOUT_MS: '6000' });
  const r = await finish(h, 90000);
  assert.ok(r.code !== 0 && r.code !== 'TIMEOUT', `the run still fails (got ${JSON.stringify(r)})`);
  const said = h.out().split('\n').filter((l) => l.includes('hang.test.mjs') && /\d+\s+entr/i.test(l));
  assert.equal(said.length, 1, `its leftovers are reported once: ${JSON.stringify(said)}`);
  assert.match(said[0], /left 1 entries.*stopped before it could clean up/); assert.doesNotMatch(said[0], /NEW leak/);
  assert.match(namedLine(h.out(), 'leak.test.mjs'), /NEW leak/, 'CONTROL: a file that ended by itself and leaked is still a new leak');
  const failures = h.out().split('── FAILURES ──')[1] ?? '';
  assert.match(failures, /FILE HUNG, killed at 6000ms: .*hang\.test\.mjs/, 'the section a reader looks at names the file, though no row failed');
  assert.deepEqual(w.left(), [], 'nothing is left in the outer TMPDIR');
}));

test('RE SIGTERM to the runner while a file hangs: the runner, the file and its detached survivor are gone within 20 s and no suite folder is left', { timeout: 120000 }, () => withWorld(async (w) => {
  const pidFile = path.join(w.res, 'hang.pid'); const survPidFile = path.join(w.res, 'hang-survivor.pid');
  const h = w.start([w.f('hang.test.mjs')], { PID_FILE: pidFile, SURVIVOR_PID_FILE: survPidFile });
  for (let t = 0; t < 30000 && !fs.existsSync(pidFile); t += 100) await sleep(100);
  assert.ok(fs.existsSync(pidFile), 'CONTROL: the hanging fixture started and recorded its pid');
  const hangPid = Number(fs.readFileSync(pidFile, 'utf8')); const survPid = Number(fs.readFileSync(survPidFile, 'utf8'));
  process.kill(h.child.pid, 'SIGTERM');
  const r = await finish(h, 20000);
  for (let t = 0; t < 5000 && (alive(hangPid) || alive(survPid)); t += 100) await sleep(100);
  const suiteFolders = w.left().filter((n) => n.startsWith('manyhands-suite.'));
  assert.deepEqual({ runnerGone: r.code !== 'TIMEOUT', hangingFileGone: !alive(hangPid), survivorGone: !alive(survPid), suiteFolders, outerLeft: w.left() }, { runnerGone: true, hangingFileGone: true, survivorGone: true, suiteFolders: [], outerLeft: [] },
    'after SIGTERM to the runner (the runner\'s own run-tests.* temp files count: a TERMed run leaves nothing behind either)');
  const said = h.out().split('\n').filter((l) => l.includes('hang.test.mjs') && /\d+\s+entr/i.test(l)).join('\n');
  assert.match(said, /stopped before it could clean up/, 'what the interrupted file left is said to be from the stop'); assert.doesNotMatch(said, /NEW leak/);
}));
