# #2157 — sourced by deploy.sh. THE DEFERRED SEAT REPORT MUST STILL REACH THE ROOM.
#
# deploy.sh defers naming a seat that is missing at the 30 s settle until a
# re-check at the end of the run. If the run never gets there (Ctrl-C during
# the release step or the wait, a TERM, a failed command), the seat that is
# really deaf would otherwise be named NOWHERE — the terminal ⏳ line carries a
# count, not a name, and the humans who can run /mcp reconnect read the room,
# not the deploy log (#1324). So: while a report is armed, the exit path posts
# the FIRST check's report, saying the re-check did not complete. The re-check
# disarms it once its own result has been handled.
#
#   seat_defer_arm "<report>"   hold the first check's report
#   seat_defer_disarm           the re-check handled it
#   seat_defer_flush            on exit: post the held report, once
#   seat_defer_traps            INT/TERM end the run through the EXIT trap
#   seat_post "<text>"          post text to the commons as the board
#   SEAT_DEFER_RUN              what ended first, in the flushed report [the deploy] (#2159: restart-mcp.sh)
SEAT_DEFER_LOADED=1
SEAT_DEFER_REPORT=""
SEAT_DEFER_POST_URL="${SEAT_DEFER_POST_URL:-http://127.0.0.1:3141/api/conversations}"

seat_post() {
  _sp_body="$(printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify({author:"board",body:s})))')" || return 1
  curl -fsS --max-time 3 -X POST "$SEAT_DEFER_POST_URL" -H 'Content-Type: application/json' -d "$_sp_body" >/dev/null 2>&1
}
seat_defer_arm()    { SEAT_DEFER_REPORT="$1"; }
seat_defer_disarm() { SEAT_DEFER_REPORT=""; }
seat_defer_flush() {
  [ -n "$SEAT_DEFER_REPORT" ] || return 0
  _sd_r="$SEAT_DEFER_REPORT"; SEAT_DEFER_REPORT=""
  _sd_r="$_sd_r
   ⚠️ the re-check did not complete (${SEAT_DEFER_RUN:-the deploy} ended first), so these names are from the first check and were not re-checked (#2157)."
  printf '%s\n' "$_sd_r"
  seat_post "$_sd_r" || printf '%s\n' "   (seat report not posted to the commons — tell the room by hand)"
}
seat_defer_traps() { trap 'exit 130' INT; trap 'exit 143' TERM; }
