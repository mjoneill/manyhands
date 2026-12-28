#!/bin/sh
# #2159 — RESTART MCP BY HAND WITH THE SAME SEAT CHECK A DEPLOY RUNS.
#
# deploy.sh names every seat its MCP restart drops (#1324), re-checking a seat
# missing at the settle before it asks a human (#2157). But when MCP is stuck on
# the old tree, deploy.sh's own advice was "kickstart it by hand" — and a bare
# `launchctl kickstart` runs no seat check at all. On 2026-11-30 a hand kickstart
# at 21:08:12Z dropped a seat; the deploy that followed took its before-snapshot
# AFTER that, so it reported "every seat is receiving again" while one seat sat
# deaf, and nobody was told.
#
# This script is the hand restart. It takes the before-snapshot, restarts MCP,
# and reports exactly as deploy.sh does: a seat missing at the settle is polled
# until it is back or the window ends, a seat that came back is reported once as
# "reconnected after Ns", and a seat still missing is named to the room, which is
# where the humans who can run /mcp reconnect read.
#
# Usage (from a deploy clone or the serve tree):
#   DEPLOY_SHA_STAMP=<stamp> sh scripts/restart-mcp.sh ["why"]     refuses without DEPLOY_SHA_STAMP or DEPLOY_LOCK
#
# Environment (defaults in brackets):
#   DEPLOY_LOCK / DEPLOY_SHA_STAMP  where the operation lock lives (see operation-lock.sh); neither = REFUSE
#   RESTART_MCP_UNLOCKED     [unset] 1 = restart without the lock when neither is set (said aloud)
#   RESTART_MCP_STATUS_URL   [http://127.0.0.1:3001/channel/status]
#   SEAT_DEFER_POST_URL      [http://127.0.0.1:3141/api/conversations]  where the room is told
#   RESTART_MCP_KICK         [launchctl kickstart -k gui/<uid>/com.scrumboard.mcp]
#   RESTART_MCP_SETTLE       [30]   seconds before the first check
#   RESTART_MCP_RECHECK      [300]  seconds after the restart before a missing seat is named
#   RESTART_MCP_INTERVAL     [10]   seconds between re-check polls
#   RESTART_MCP_HOLDER       [$USER-restart-mcp]
#   RESTART_MCP_BOARD_API    [http://127.0.0.1:3141]  where --settle reads /api/version and the run
#   RESTART_MCP_SERVE        [$DEPLOY_SERVE, else the tree this script lives in]  the serve tree REST and MCP must run from
#   RESTART_MCP_CWD_CMD      [launchctl + lsof]  a command printing the working directory of "$1" (rest|mcp)
#
# #2271 — `--settle <run id> --as <seat>` (deploy.sh prints both at exit 4): after the restart, the deploy's run, left
# `unknown` because MCP was still on the old tree, is moved to succeeded ONLY if the board serves the run's sha and both
# REST and MCP run from the serve tree. Any failed check leaves it unknown and says which. --settle needs --as.
#
# #2748 — arguments are checked before the lock: unknown hyphen-starting options, a second reason, or another option
# where --settle/--as expect their value are refused with exit 2 and "Nothing was restarted."
#
# Exit: 0 checked (whatever the check found — it reports, it does not block);
#       1 the lock is held by someone else, or the restart itself failed;
#       3 the seat check could not be measured (said in the room, too).
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/deploy-seat-defer.sh"
SEAT_DEFER_RUN="the hand restart"
CHECK="$HERE/deploy-seat-check.mjs"
OP_LOCK="$HERE/operation-lock.sh"
STATUS_URL="${RESTART_MCP_STATUS_URL:-http://127.0.0.1:3001/channel/status}"
KICK="${RESTART_MCP_KICK:-launchctl kickstart -k gui/$(id -u)/com.scrumboard.mcp}"
SETTLE="${RESTART_MCP_SETTLE:-30}"
RECHECK="${RESTART_MCP_RECHECK:-300}"
INTERVAL="${RESTART_MCP_INTERVAL:-10}"
HOLDER="${RESTART_MCP_HOLDER:-${USER:-operator}-restart-mcp}"
# the reason is the one argument that is not --settle/--as (it may sit anywhere among them)
SETTLE_RUN=""; SETTLE_AS=""; WHY=""; WHY_SEEN=""
VALID_OPTIONS="--settle <run id>, --as <seat>, or one reason"
refuse_args() {
  printf '⛔ %s (valid options: %s). Nothing was restarted.\n' "$1" "$VALID_OPTIONS"
  exit 2
}
while [ $# -gt 0 ]; do
  case "$1" in
    --settle)
      [ $# -ge 2 ] || refuse_args "--settle needs the deploy's run id"
      case "$2" in -*) refuse_args "--settle needs the deploy's run id, not another option: $2" ;; esac
      SETTLE_RUN="$2"; shift 2 ;;
    --as)
      [ $# -ge 2 ] || refuse_args "--as needs a seat key"
      case "$2" in -*) refuse_args "--as needs a seat key, not another option: $2" ;; esac
      SETTLE_AS="$2"; shift 2 ;;
    -*)
      refuse_args "unknown option: $1" ;;
    *)
      [ -z "$WHY_SEEN" ] || refuse_args "a second reason was given: $1"
      WHY="$1"; WHY_SEEN=1; shift ;;
  esac
done
WHY="${WHY:-hand restart}"
if [ -n "$SETTLE_RUN" ] && [ -z "$SETTLE_AS" ]; then
  printf '%s\n' "⛔ --settle needs --as <seat>: the run's outcome is recorded under the seat that checked it. Nothing was restarted."
  exit 2
fi
RESTARTED=""

say() { printf '%s\n' "$*"; }
LOCK_HELD=""
BEFORE=""; AFTER=""
release_lock() {
  [ -n "$LOCK_HELD" ] || return 0
  sh "$OP_LOCK" release mcp-restart "$HOLDER" >/dev/null 2>&1 || true
  LOCK_HELD=""
}
# #2271 — the working directory of com.scrumboard.<label>, or nothing if it cannot be read
cwd_of() {
  if [ -n "${RESTART_MCP_CWD_CMD:-}" ]; then sh -c "$RESTART_MCP_CWD_CMD" cwd "$1" 2>/dev/null; return 0; fi
  _pid="$(launchctl list 2>/dev/null | awk -v l="com.scrumboard.$1" '$3 == l { print $1 }')"
  case "$_pid" in ''|-) return 0 ;; esac
  lsof -a -p "$_pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p'
}
settle_run() {
  [ -n "$SETTLE_RUN" ] && [ -n "$RESTARTED" ] || return 0
  # #2286 — the tree this script lives in is only the last resort: pasted where the deploy ran, that is the deploy
  # clone, and the live cwds can never match it. DEPLOY_SERVE is the serve tree the deploy itself was told.
  _serve="${RESTART_MCP_SERVE:-${DEPLOY_SERVE:-$(cd "$HERE/.." && pwd)}}"
  if node "$HERE/deploy-yes-gate.mjs" settle-checked --api "${RESTART_MCP_BOARD_API:-http://127.0.0.1:3141}" --run "$SETTLE_RUN" --by "$SETTLE_AS" \
       --serve "$_serve" --rest-cwd "$(cwd_of rest)" --mcp-cwd "$(cwd_of mcp)" >/dev/null; then
    say "✋ deploy run $SETTLE_RUN → succeeded: the board serves its sha and REST and MCP run from $_serve (#2271)"
  else
    say "⚠️ deploy run $SETTLE_RUN left unknown (the ⛔ line above says which check failed); settle it by hand once you know what is served"
  fi
}
on_exit() {
  settle_run
  seat_defer_flush
  release_lock
  [ -n "$BEFORE" ] && rm -f "$BEFORE"
  [ -n "$AFTER" ] && rm -f "$AFTER"
}
trap on_exit EXIT
seat_defer_traps

unmeasured() {
  _u="⚠️ MCP was restarted by hand at ${RESTART_AT:-an unknown time} (${HOLDER}), and the seat check is UNMEASURED: $1. Every Claude Code seat: if posts stop reaching you, a human at your terminal runs /mcp reconnect (#2159, #1324)."
  say "$_u"
  seat_post "$_u" || say "   (not posted to the commons — tell the room by hand)"
  exit 3
}

# The lock first, as deploy.sh does: two operators restarting the same service unseen is #1399.
# Without a lock location it REFUSES (unlike deploy.sh, which warns and goes on): an unlocked hand restart can land in
# the middle of a deploy, which is the race the lock exists for. RESTART_MCP_UNLOCKED=1 is the said-aloud override.
if [ -z "${DEPLOY_LOCK:-}" ] && [ -z "${DEPLOY_SHA_STAMP:-}" ]; then
  if [ "${RESTART_MCP_UNLOCKED:-}" != 1 ]; then
    say "⛔ operation lock UNAVAILABLE: set DEPLOY_SHA_STAMP (the lock lives beside the stamp) or DEPLOY_LOCK, so this restart cannot overlap a deploy (#1399). Nothing was restarted. RESTART_MCP_UNLOCKED=1 restarts without the lock."
    exit 1
  fi
  say "⚠️ operation lock UNAVAILABLE and RESTART_MCP_UNLOCKED=1 — restarting UNLOCKED"
elif sh "$OP_LOCK" acquire mcp-restart "$HOLDER" "restart-mcp.sh: $WHY"; then
  LOCK_HELD=1
else
  exit 1
fi

# The before-snapshot. A restart is still allowed without one (a wedged MCP is exactly when you need
# it), but then nobody can be named, so the room is told the check is unmeasured.
BEFORE="$(mktemp -t seats-before.XXXXXX)"
curl -fsS --max-time 3 "$STATUS_URL" >"$BEFORE" 2>/dev/null || : >"$BEFORE"

MAINT_TEXT="MAINTENANCE: restarting com.scrumboard.mcp by hand (${HOLDER}: ${WHY}). Claude Code streams will drop; this restart names any seat that does not come back (#2159)."
# #2176 — declared LOCALLY too, so the fanout watch can read it without REST. Best-effort, like the post.
node "$HERE/maintenance-declaration.mjs" declare restart-mcp "$MAINT_TEXT" >/dev/null 2>&1 \
  || say "   (local maintenance declaration not written — the watch alarms if it cannot read the post)"
seat_post "$MAINT_TEXT" \
  || say "   (maintenance notice not posted to the commons)"
RESTART_AT="$(node -e 'process.stdout.write(new Date().toISOString())')"
if ! sh -c "$KICK"; then
  say "⛔ the restart command failed: $KICK"
  exit 1
fi
RESTARTED=1
say "↻ MCP restarted at $RESTART_AT"

[ -s "$BEFORE" ] || unmeasured "there was no before-snapshot ($STATUS_URL could not be read before the restart)"

say "⏳ waiting ${SETTLE}s for seats to reconnect before naming who did not (#1324)"
sleep "$SETTLE"
AFTER="$(mktemp -t seats-after.XXXXXX)"
curl -fsS --max-time 3 "$STATUS_URL" >"$AFTER" 2>/dev/null || : >"$AFTER"
REPORT="$(node "$CHECK" "$BEFORE" "$AFTER" "$RESTART_AT" "$SETTLE")" \
  || unmeasured "the first check could not read the seats table"

if [ -z "$REPORT" ]; then
  say "✓ every seat that was receiving before the restart is receiving again and has spoken since (${SETTLE}s settle)"
  exit 0
fi

# Someone is missing at the settle. Hold that report (an interrupted wait still names them), release
# the lock (the poll only reads), and re-check before asking a human (#2157).
seat_defer_arm "$REPORT"
release_lock
say "⏳ $(printf '%s\n' "$REPORT" | grep -cE '^   [^ ].* (dropped|held) ') seat(s) not back ${SETTLE}s after the restart — re-checking up to ${RECHECK}s after it before naming anyone (#2157)"
if FINAL="$(node "$CHECK" recheck "$BEFORE" "$AFTER" "$RESTART_AT" "$STATUS_URL" "$RECHECK" "$INTERVAL")"; then
  seat_defer_disarm
  if [ -n "$FINAL" ]; then
    say "$FINAL"
    seat_post "$FINAL" || say "   (seat report not posted to the commons — tell the room by hand)"
  fi
  exit 0
fi
say "⚠️ seat re-check UNMEASURED — the first check's names are posted instead"
exit 3
