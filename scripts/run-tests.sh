#!/bin/sh
# run-tests.sh — the verdict pipeline, owned by the toolkit (#670).
#
# Two incident classes from one morning motivated this:
#   pipe-masks-exit-code    3 hits: `test | filter && act` puts a filter between
#                           the verdict and the decision; `fail 1` sailed into
#                           two deploys and one confident wrong table.
#   subset-reported-as-suite 4+ hits: 13/13, 25/25, 9/9, 5/5 — all true, all
#                           subset-greens delivered with full-green confidence,
#                           while the full suite sat red for a day.
#
# Contract:
#   - DEFAULT is the FULL suite (tests/*.test.mjs). Narrowing requires naming
#     files, and the output then carries an exclusion banner — a subset-green
#     cannot be read as a suite-green.
#   - The exit code is the runner's own, captured directly. Safe to `&&`-chain
#     BECAUSE the verdict is the exit code, not the stdout.
#   - The summary tail prints unconditionally, pass or fail.
#
# Usage:
#   scripts/run-tests.sh                    # full suite — the only invocation
#                                           # that may be reported as "green"
#   scripts/run-tests.sh tests/foo.test.mjs # subset — banner names the narrowing
#
# #1588 slice 1 — a LOCAL FULL run (no args, not CI) is launch-gated before any deps probe or test launch (after the #2334 Node major choice, so the gate runs under the chosen Node):
#   · launch hours come from the machine setting ~/.config/manyhands/test-hours.json (fixtures
#     use RUN_TESTS_HOURS_FILE): weekdays and weekends, local time. No file means no hours rule
#     and one line says so; an unreadable/invalid file refuses and names it. Outside the hours
#     is refused in one line with exit 75. RUN_TESTS_FORCE_HOURS=1 bypasses hours ONLY and says
#     so (never the lock or host guard). Hours are checked at launch; there is no kill-at-07 deadline.
#   · one atomic host-wide lock (scripts/suite-lock.mjs) shared by every clone/worktree/seat.
#     Success announces the run prelaunch; refusal names the owner and since. Nested wrappers
#     (suite-watch -> this script, or a fixture run inside the suite) inherit a live ancestor's
#     lock through RUN_TESTS_SUITE_LOCK_* env and never double-acquire. CI and explicit file
#     subsets skip both checks unchanged.
#   · release happens after the runner's existing ordered teardown, only after confirming no
#     owned process (including browser descendants) remains. SIGKILL runs no trap; the next
#     full run safely recovers only a dead/unreused owner with zero verified owned leftovers.

# #1672 — the signal traps go in FIRST, before anything is created: a TERM/INT that lands while the script is still
# listing tests or making its temp files would otherwise kill the shell by its default action and leave those files
# (RJ: the runner's own run-tests.* files left in 7 of 300 driver runs, SIGTERM at 10-29 ms, at cee194d). The traps
# only record the signal; every check of `got` below acts on it.
got=''
trap 'got=143' TERM
trap 'got=130' INT

cd "$(dirname "$0")/.." || exit 2
repo_root=$(pwd -P)
lock_owned=0
lock_run_id=''
lock_token=''
suite_token=''

# #1588 — release only after the ordered pipeline/cleanup above has finished, and only after
# suite-lock.mjs verifies no owned descendants remain. EXIT trap covers every exit path after
# acquisition (node/deps refusals, signals, normal verdict); SIGKILL cannot run it by design.
release_suite_lock() {
  [ "${lock_owned:-0}" = "1" ] || return 0
  lock_owned=0
  node "$repo_root/scripts/suite-lock.mjs" release --pid "$$" --run-id "$lock_run_id" --cwd "$repo_root" --wait-ms 1000
}
cleanup_on_exit() {
  rc=$?
  if release_suite_lock; then :; else
    rel=$?
    [ "$rc" -eq 0 ] && rc=$rel
  fi
  exit "$rc"
}
trap cleanup_on_exit EXIT

# #2334: the tests run under the Node MAJOR that CI and the live server run, or not at all. Measured 2026-12-10: the
# default local `node` became 24 while CI and production run 22, and Node 24.22.1's built-in fetch (undici 7.30.1)
# throws `setTypeOfService EINVAL` uncaught when a server fetches an executor that was just killed. graph-slice-routes'
# stop/start rows went red about 1 run in 2 locally and never on CI, so a local red stopped meaning what a CI red
# means. The major is read from ci.yml, so there is one place to change it (#2335). Selection, in order: the `node` on
# PATH if it matches; NODE_FOR_TESTS; Homebrew's node@<major>. The chosen node goes FIRST on PATH, because the test
# helpers start servers as plain `node`. A banner names it either way; if none matches, refuse before any test runs.
# A tree with no ci.yml (the harness's own fixtures copy this script alone) makes no Node claim and is skipped.
# A ci.yml that EXISTS but yields no major refuses: a quoting change there must not switch this guard off silently
# (a review of 5c016b73 found that an unquoted `node-version: 22` did exactly that).
want_major=''
if [ -f .github/workflows/ci.yml ]; then
  want_major=$(sed -n "s/.*node-version: *[\"']\{0,1\}\([0-9][0-9]*\).*/\1/p" .github/workflows/ci.yml | sort -u)
  # #2335 review: two jobs stating different majors state none (scripts/node-major-check.mjs agrees). Refuse.
  if [ "$(printf '%s\n' "$want_major" | grep -c .)" -gt 1 ]; then
    echo "── REFUSED: .github/workflows/ci.yml states more than one Node major ($(printf '%s' "$want_major" | tr '\n' ' ')). Change every node-version line together (#2335). No test has run ──"
    exit 2
  fi
  if [ -z "$want_major" ]; then
    echo "── REFUSED: can't read the Node major from .github/workflows/ci.yml (expected a line like node-version: 22). No test has run (#2334) ──"
    exit 2
  fi
fi
if [ -n "$want_major" ]; then
  major_of() { "$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null; }
  cur_major=$(major_of node)
  test_node=''
  if [ "$cur_major" = "$want_major" ]; then
    test_node=$(command -v node)
  else
    brew_node=''
    command -v brew >/dev/null 2>&1 && brew_node="$(brew --prefix 2>/dev/null)/opt/node@$want_major/bin/node"
    for cand in "${NODE_FOR_TESTS:-}" "$brew_node"; do
      [ -n "$cand" ] || continue
      if [ -x "$cand" ] && [ "$(major_of "$cand")" = "$want_major" ]; then test_node=$cand; break; fi
    done
  fi
  if [ -z "$test_node" ]; then
    echo "── REFUSED: this node is ${cur_major:-unknown}; CI and production run $want_major (.github/workflows/ci.yml). No test has run (#2334) ──"
    echo "── a red under another major can be the RUNTIME, not the code (measured: Node 24's fetch exits a server on an executor restart)"
    echo "── fix: brew install node@$want_major, or NODE_FOR_TESTS=/path/to/node$want_major scripts/run-tests.sh ──"
    exit 2
  fi
  PATH="$(dirname "$test_node"):$PATH"; export PATH
  echo "── node: $test_node $("$test_node" --version) (CI and production run $want_major) ──"
fi

# #1588 slice 1 — launch gate for a LOCAL FULL suite, after Node selection (so the gate runs under
# the chosen Node) and before any deps probe or test launch. CI (CI=true/1) and explicit subsets
# (# > 0) skip the gate entirely, unchanged.
if [ "$#" -eq 0 ]; then
  case "${CI:-}" in
    true|1) : ;;
    *)
      lock_env=$(mktemp "${TMPDIR:-/tmp}/run-tests-lock.XXXXXX") || { echo "# suite lock: REFUSED — could not allocate lock handoff file; nothing was run."; exit 75; }
      node "$repo_root/scripts/suite-lock.mjs" acquire --pid "$$" --cwd "$repo_root" --env-out "$lock_env" || {
        lock_rc=$?
        rm -f "$lock_env"
        exit "$lock_rc"
      }
      lock_run_id=''
      lock_token=''
      lock_inherited='0'
      while IFS='=' read -r k v; do
        case "$k" in
          RUN_ID) lock_run_id=$v ;;
          TOKEN) lock_token=$v ;;
          INHERITED) lock_inherited=$v ;;
        esac
      done < "$lock_env"
      rm -f "$lock_env"
      if [ -z "$lock_run_id" ] || [ -z "$lock_token" ]; then
        echo "# suite lock: REFUSED — acquisition wrote no ownership record; fail-closed, nothing was run."
        exit 75
      fi
      if [ "$lock_inherited" = "1" ]; then
        # Nested wrapper under a live ancestor run: do not double-acquire and do not release.
        # A wrapper such as suite-watch may hand the runner the lock owner's process token.
        suite_token="${RUN_TESTS_SUITE_TOKEN:-}"
      else
        lock_owned=1
        RUN_TESTS_SUITE_LOCK_RUN_ID=$lock_run_id
        export RUN_TESTS_SUITE_LOCK_RUN_ID
        RUN_TESTS_SUITE_LOCK_TOKEN=$lock_token
        export RUN_TESTS_SUITE_LOCK_TOKEN
        suite_token=$lock_token
      fi
      unset RUN_TESTS_SUITE_TOKEN
      if [ -n "$got" ]; then exit "$got"; fi
      ;;
  esac
fi

# #1835: the tests run against THIS tree's node_modules. On a worktree that is usually a symlink to a shared tree,
# and nothing keeps that tree in step with the lockfile. Measured 2026-11-08: the shared tree dated from 08-04 and
# held no @langchain/* at all, so the LangGraph saver files failed to LOAD on every worktree that symlinked it. A
# stale tree's red reads as a code failure. So before any test runs, compare the installed tree with this
# checkout's lockfile, dev packages included (the test tooling is what runs here), and REFUSE on drift, naming the
# fix. A tree with no lockfile makes no dependency claim (the harness's own fixtures copy this script alone), so
# it is skipped, and the output says so. A check that could not run also refuses: an unchecked tree must not read
# as an all-clear.
if [ -f package-lock.json ] && [ -f scripts/deploy-deps-check.mjs ]; then
  deps_out=$(node scripts/deploy-deps-check.mjs . --include-dev 2>&1)
  deps_rc=$?
  case "$deps_out" in *"packages match the lockfile"*) : ;; *) [ "$deps_rc" -eq 0 ] && deps_rc=2 ;; esac
  if [ "$deps_rc" -ne 0 ]; then
    nm=$(cd node_modules 2>/dev/null && pwd -P)
    echo "── REFUSED: node_modules does not match package-lock.json (#1835); no test has run ──"
    echo "$deps_out" | head -20
    echo "── the installed tree is ${nm:-absent}; a red from it would be the TREE, not the code"
    # The two fixes are NOT interchangeable. A symlinked node_modules is SHARED: rebuilding it from THIS branch's
    # lockfile would break every other tree that links it, which is #1835's own failure one step removed. So a
    # linked tree gets its own install, and only a tree that is this checkout's own gets rebuilt in place.
    if [ -L node_modules ]; then
      echo "── node_modules here is a LINK to a shared tree. Do NOT rebuild the shared tree for one branch."
      # #2543: one package copy per lockfile. The link is pointed at the copy for THIS checkout's lockfile; nothing
      # shared is ever rebuilt, so a review pinned to an older lockfile keeps its own copy.
      if [ -f scripts/deps-link.mjs ] && [ -f core/deps-store.mjs ]; then
        echo "── fix: $(node scripts/deps-link.mjs --status 2>&1) (#2543) ──"
      else
        echo "── fix: give this checkout its own tree: rm node_modules (removes the link only) && npm ci"
        echo "── (if the SHARED tree itself is behind main's lockfile, rebuild it beside and swap, and announce first) ──"
      fi
    else
      echo "── fix: npm ci in $(pwd -P) (this checkout's own tree) ──"
    fi
    exit 2
  fi
else
  echo "── deps: not checked (this tree has no package-lock.json, or no checker) ──"
fi

total=$(ls tests/*.test.mjs 2>/dev/null | wc -l | tr -d ' ')
if [ "$#" -eq 0 ]; then
  scope="FULL SUITE ($total files)"
  set -- tests/*.test.mjs
  # #746 — record the first verdict. Opt-IN, and only here: a subset is not a
  # verdict about the suite, which is what the banner below already says.
  RUN_TESTS_LEDGER=full
  export RUN_TESTS_LEDGER
else
  scope="SUBSET: $# of $total files — NOT a full-suite verdict"
  # ⚠️ UNSET, not merely "don't set". `run-tests-helper.test.mjs` runs this
  # script inside the suite, so a full run's environment is INHERITED by the
  # fixture runs — and those fixtures are deliberately red. Without this line a
  # full suite would record `deliberate-red.test.mjs` as a failing file every
  # time the harness tested itself, and the ledger would libel a file that is
  # doing its job. Found in review before it was written, not after.
  unset RUN_TESTS_LEDGER
  unset RUN_TESTS_RUN_ID
  unset RUN_TESTS_PARENT_RUN_ID
fi

# #735 — EMIT AS WE GO, don't buffer to the end.
#
# This used to be `node --test "$@" >"$out" 2>&1`, with every echo below running
# only after node returned. So a run killed by the suite watch's deadline
# emitted NOTHING: the watcher captured 0 bytes, found nothing to parse, and
# posted `RED (summary unparsed)` — which reads as "the output was garbled" and
# sends the reader hunting a broken parser. Measured on the 08-08 09:45Z
# incident: 0 bytes captured, 158,338 bytes of real TAP sitting in $out, where
# `rm -f` had not run either. The diagnosis was on disk the whole time and
# nothing referenced it.
#
# The per-file launcher keeps independent files parallel and puts each completed
# file's TAP on stdout immediately. The temp file is still written for greps.
#
# ⚠️ The exit code is the point of this whole script (see pipe-masks-exit-code
# in the header). In a pipeline `$?` is TEE's status, not node's, and `pipefail`
# is not POSIX. So node's own code is carried out of the pipeline through a
# file — portable, and it keeps the verdict the runner's own.
out=$(mktemp "${TMPDIR:-/tmp}/run-tests.XXXXXX")
rcfile=$(mktemp "${TMPDIR:-/tmp}/run-tests-rc.XXXXXX")
# #1672 — node's pid, written by run-test-files.mjs, so a signal to THIS shell reaches it. A shell does not forward
# signals, and it defers a trap until its FOREGROUND job ends; so the pipeline runs in the background and the shell
# waits on it, which a trap can interrupt. On TERM/INT node runs the same ordered teardown as a normal finish (settle
# the process tree, report, remove the suite folder), and this shell then removes its own temp files.
pidfile=$(mktemp "${TMPDIR:-/tmp}/run-tests-pid.XXXXXX")
RUN_TESTS_PIDFILE=$pidfile
export RUN_TESTS_PIDFILE

# #2539: a test server on a graph store has no backups folder, so two minutes after it starts it would post a warning
# into its own scratch board, and a slow test that counts posts would count one too many. Its own tests set the folder.
export SCRUM_BACKUP_WATCH_DIR=off
# #2530: model calls in tests (and the runners they spawn) check the test model address list, never this machine's
export SCRUM_MODEL_ADDRESSES_FILE="${SCRUM_MODEL_ADDRESSES_FILE:-$(cd "$(dirname "$0")/.." && pwd)/tests/fixtures/model-addresses-test.json}"
# The trap only RECORDS the signal. All the work (wait for node's pid, forward, wait, clean up) runs in the main flow,
# outside the trap: a handler that ran commands could fire before `pipeline=$!` was assigned, and in that window the
# shell was seen to stall inside the handler (#1672 RJ: SIGTERM 30 ms after start hung the run in 2 of 80 tries). With a
# flag, a signal that lands at any point, before the pipeline exists or during `wait`, is seen by the check below.
# a signal that arrived while the temp files were being made: remove them and stop before anything is started
if [ -n "$got" ]; then rm -f "$out" "$rcfile" "$pidfile"; exit "$got"; fi
RUN_TESTS_SUITE_TOKEN="$suite_token" RUN_TESTS_RCFILE="$rcfile" node scripts/run-test-files.mjs "$@" 2>&1 | tee "$out" &
pipeline=$!
while :; do
  if [ -n "$got" ]; then
    # node writes its pid within tens of ms of starting; wait for it (bounded) rather than find nothing to forward
    i=0
    while [ ! -s "$pidfile" ] && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i + 1)); done
    if [ -s "$pidfile" ]; then kill -TERM "$(cat "$pidfile")" 2>/dev/null; fi
    # node now runs its ordered teardown; a second signal can interrupt this wait, so wait until the pipeline is gone
    while kill -0 "$pipeline" 2>/dev/null; do wait "$pipeline" 2>/dev/null; done
    rm -f "$out" "$rcfile" "$pidfile"
    exit "$got"
  fi
  # Poll for the flag instead of blocking in `wait`: a TERM that lands after the check above and before `wait` begins
  # has already run its trap, and a `wait` started after that is not woken by it, so it blocks until the pipeline
  # ends on its own (a lost wakeup; on bash 3.2, a TERM before `wait` left it waiting 6 s for its child; widened between
  # check and wait, 8 of 8 runs hung). The poll sees the flag within one interval; a normal finish is noticed up to 50 ms late.
  while kill -0 "$pipeline" 2>/dev/null && [ -z "$got" ]; do sleep 0.05; done
  [ -n "$got" ] && continue
  # the pipeline has ended: collect it
  wait "$pipeline"
  [ -n "$got" ] || break
done
trap - TERM INT
rc=$(cat "$rcfile" 2>/dev/null || true)
rm -f "$rcfile" "$pidfile"
# The runner writes this from its exit hook; SIGKILL skips the hook and leaves the file empty
# (or unwritable). An empty or non-numeric exit code is a FAILURE, never a pass (#1588 review).
case "$rc" in
  ''|*[!0-9]*)
    echo "── ⛔ FAILED: the test runner ended without a numeric exit code (killed or crashed); treating this run as a failure ──"
    rc=1
    ;;
esac

# The TAP above already carried the counts (we tee it now), so re-printing the
# summary here would DOUBLE it — and the suite watch builds its summary by
# matching every `# tests|pass|fail N` in the output, so a duplicate reads as
# "# tests 749 · # pass 749 · # fail 0 · # tests 749 · ...". Banner only.
echo "── $scope ──"
# #2458 — rows that SKIPPED because this tree has no graph executor were not verified here; CI runs them. Counted, so a
# skip-heavy local run cannot read as a full verdict (40 such rows failed on CI on 2026-12-19, green locally).
noexec=$(grep -cE '^ok .* # SKIP .*(pyoxigraph|no executor python)' "$out" || true)
if [ "${noexec:-0}" -gt 0 ]; then
  echo "── ⚠️ $noexec rows SKIPPED for a missing graph executor: NOT verified in this tree (CI runs them). Link it: scripts/worktree.sh executor . ──"
fi
if [ "$rc" -ne 0 ]; then
  echo "── FAILURES ──"
  grep -B1 -A12 "^not ok" "$out" | head -80
  grep -e "^# ⛔ FILE EXITED" -e "^# ⛔ FILE HUNG" "$out"   # #1864, #2760 — a file that crashed or ran too long, with no failing row
fi
rm -f "$out"

if [ "$#" -ne "$total" ] && [ "$rc" -eq 0 ]; then
  echo "── subset green ≠ suite green: run with no args before reporting green ──"
fi
exit $rc
