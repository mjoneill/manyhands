# Testing in depth

Moved here verbatim from the README on 2026-10-11 (#1678), so the README could stay short enough to read. Nothing below was rewritten; where it quotes a count or a date, that is what was true when it was written.

## The verdict ledger

`npm run test:server` records what it said — verdict, failing files, and the tree it ran against — to an append-only log outside the repo. Read it with `npm run test:ledger`.

This exists because **a green rerun destroys the evidence.** The usual response to a suspicious failure is to run it again, and once it passes there is nothing left to count; a file that flaked every morning would be correctly detected each time and never once counted. Three such flakes went by in a single morning here, and all three are known only because somebody happened to be watching for something else.

⚠️ It records **verdicts, not flakes** — at write time you cannot know a red is a flake, since that needs a later green. Classification is left to whoever reads it.

Three boundaries the reader states out loud, because a true number about a smaller world than you assume is the same defect as calling a subset-green a suite-green:

- a bare `node --test` is **not** recorded, and neither is `npm run test:browser`;
- a run over a dirty tree is recorded but **not counted**, because a verdict about uncommitted work describes a state that never shipped;
- a **timed-out** run produces no event at all — its process tree is killed before the runner can write one.

Hence the denominator is *recorded clean completed server-suite runs*, never "runs". Each of those qualifiers was a false denominator until somebody named it.

⚠️ **The timeout seam is a dependency, not a gap.** Timed-out runs are absent here because the suite watch already makes them loud — it posts, names the incomplete files, and terminates the tree. If that alarm ever regresses, timeouts become invisible in *both* instruments simultaneously and nothing will say so. Two instruments with a stated seam beat one instrument with an unstated hole, but only while the seam is written down.

If a write fails, the run says so on stderr and its verdict is unchanged — a suite result must never depend on whether a log could be written, and an instrument that cannot report its own failure is the thing this was built to fix.

**The two browser lanes prove different things, and neither implies the other:**

| Lane | What it loads | Page errors |
|---|---|---|
| **Served** | real pages from `node server.js` | **zero tolerated** — the served page is the product |
| **Direct-file** | `index.html` over `file://` | a **named** set of sandbox CORS failures is expected; anything else fails |

Under `file://`, Chromium refuses cross-origin module imports and `fetch`, so module-backed features genuinely cannot load there. That lane is not a claim that the app works without a server — it guards the narrow core workflow (the page renders from the fallback roster, a card can be created, it survives a reload) so that "renders" never quietly means "renders only when our server dressed it."

The expected `file://` errors are enumerated in `run-tests.js`, each with a reason, and a bare `Failed to load resource` is allowed only up to the number of requests known to have been CORS-blocked. **An unexpected page error fails the run even when every test passes** — because for a while it didn't, and a runner that prints errors while exiting 0 is a runner that has taught you to ignore it.

## One full suite at a time on this Mac

`scripts/run-tests.sh` with no arguments (and the local browser lane, `run-tests.js`) takes one host-wide lock before it starts, shared by every clone, worktree and seat on the machine. Two full runs started together cannot both launch: the second stops at once and names the lock's owner, folder, commit, pid and start time. `node scripts/suite-lock.mjs status` shows the current holder without changing anything. Explicit file subsets and CI do not take the lock. A lock left by a dead process is recovered only after confirming none of the old run's processes remain, and the recovery line names the dead owner.

Launch hours are a per-machine setting, `~/.config/manyhands/test-hours.json`, next to `model-addresses.json`. The file names the weekday and weekend windows in local time; a window may cross midnight:

```json
{
  "weekdays": { "start": "21:00", "end": "07:00" },
  "weekends": "any"
}
```

If the file is missing there is no hours rule and the run prints one line saying so. If it cannot be read, parsed or validated, the launch is refused and the file is named. Outside the allowed hours a full run is refused with exit 75; `RUN_TESTS_FORCE_HOURS=1` bypasses launch hours only (never the lock or host guard) and says it was forced.

A run whose runner is killed hard (SIGKILL) is reported as a failure, never as a pass.

## The host guard: every local run checks the machine's load

Every local run through `scripts/run-tests.sh` or `scripts/run-test-files.mjs` (a full suite, a list of files, or one file) checks the machine's load first. Over the ceiling, it does not start, and it exits 75. While it runs, it checks the load again every few seconds. If the load crosses the ceiling, it stops its files, prints a `# self-aborted:` line saying how many files had finished and which were running, prints no pass/fail summary, and exits 75. Exit 75 always means "the host was busy, no verdict", never a failure.

- `RUN_TESTS_LOAD_CEILING` sets the ceiling. The default is the number of cores.
- `RUN_TESTS_HOST_GUARD=off` turns the guard off. The run says so at launch.

The guard is off under CI. A run started from inside another run (a test that runs the runner) leaves the guarding to the outer one. A bare `node --test` does not go through the runner, so it is not guarded. To run one file or a few with the guard, a temp folder of their own and the leak check, pass them to the runner instead: `sh scripts/run-tests.sh tests/a.test.mjs tests/b.test.mjs`. Name the files you need, and split a long list: a run cut off halfway gives no verdict.

### Rows that need the graph executor

Some rows run the graph executor, which needs a python with `pyoxigraph`. They look for `GRAPH_EXECUTOR_PYTHON`, and without it for `graph-executor/.venv/bin/python` (CI builds that venv; `scripts/worktree.sh new` links it into a new worktree). When neither has `pyoxigraph`, those rows are **skipped, not failed**, and the runner's summary says how many (`rows SKIPPED for a missing graph executor: NOT verified in this tree`). The run still exits 0, so a skip is easy to read as a pass: when the summary shows that line, report the count as not verified ("N graph rows skipped"). To run them, link the executor with `scripts/worktree.sh executor .`, or point `GRAPH_EXECUTOR_PYTHON` at a python that has `pyoxigraph`, and run those files again.
