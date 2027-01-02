#!/bin/sh
# #586 — THE DEPLOY PATH. The served directory is not a git repository, and this
# script is the only thing that writes to it.
#
# ⛔ THE DEFECT. The live board serves out of an ordinary writable git clone, so
# BOTH of these are deploys and neither announces itself:
#
#     git checkout   in the served tree   → IS the deploy, one restart later
#     editing a file in the served tree   → IS the deploy, with NO git event at
#                                            all: no reflog, no ref change,
#                                            nothing any instrument can see
#
# Measured 2026-08-19: a seat built a feature by editing the served tree; the
# restart that loaded it stranded six sessions; two other seats' finished work
# sat undeployable for an hour because the tree was dirty; and a `git pull
# --ff-only` was one keystroke from destroying 59 uncommitted lines, stopped by
# the dirty tree rather than by anyone's judgement.
#
# ── ⛔ WHY NOT JUST LOCK THE CLONE READ-ONLY ─────────────────────────────────
#
# Tried first, because it needs no launchd change and reverts in one command.
# REFUTED in a sandbox, and it is worse than doing nothing:
#
#     git does not write through a file handle. It UNLINKS the old file and
#     creates a new one — which needs write on the DIRECTORY, not the file. So
#     locking files is transparent to `git checkout`. Locking directories too:
#
#         error: unable to unlink old 'server.js': Permission denied
#         HEAD is now at 53988d4      ← HEAD MOVED ANYWAY
#         EXIT=0                      ← AND IT REPORTED SUCCESS
#
# ⇒ The lock turns a COHERENT deploy into an INCOHERENT one: HEAD says one
# commit, the files are a mixture of two, and every script that checks an exit
# code believes it worked.
#
# ⇒ ***A SERVED DIRECTORY THAT IS A GIT REPOSITORY CAN ALWAYS BE CHECKED OUT.***
# The only question is whether the result is consistent. So the serve directory
# is not one: `git archive` into a plain directory. `git checkout` there fails
# with "not a git repository" — a refusal that NAMES the problem for free.
#
# Usage:
#   scripts/deploy.sh                pull, ASK CI (refuse unless green), re-export, restart ONLY the
#                                    services whose inputs changed (#1138), verify, then restart
#                                    what the swap left on the old tree (#1847: never MCP; a job
#                                    left stale makes the exit 1; MCP alone left is exit 4, ACTION NEEDED)
#   scripts/deploy.sh --no-restart   pull + ask CI + re-export only
#   … --yes <card>                   REQUIRED on both forms above (#2246): the card holding a cleared permission for
#                                    exactly `deploy:prod@<the sha being deployed>`. The yes is claimed before anything is
#                                    exported and used once; the claim is settled succeeded, or unknown if the run ends early.
#                                    Write it with the verbs, never by hand (#2337): the deployer or reviewer runs
#                                    `node scripts/deploy-yes-gate.mjs ask --api URL --card N --sha <40 hex> --deployer SEAT --by WHO`,
#                                    and a seat that isn't the deployer answers with `… give --api URL --card N --sha <40 hex> --by WHO --serve DIR`.
#   … --bootstrap                    ONLY for the first deploy carrying the gate, or a rollback below it: allowed while the
#                                    serve tree's DEPLOYED-SHA predates digest asks (detected); the yes is the bare sha; a
#                                    local claim beside the operation lock is taken before the swap (#2246 bootstrap).
#   … --as <seat>                    REQUIRED with --yes: the seat deploying. The yes must be recorded by ANOTHER seat (the
#                                    reviewer of this sha); a yes recorded by the --as seat is refused (SELF_APPROVED).
#   scripts/deploy.sh export         ask CI + re-export from the current clone HEAD
#   scripts/deploy.sh unlock         open the serve dir — the escape hatch
#   scripts/deploy.sh status         report without changing anything (incl. who holds the operation lock)
#
# ⚠️ Restarting a service BY HAND (launchctl kickstart …)? Run
#   scripts/operation-lock.sh status   first — and acquire it if you are about to
#   act. On 2026-09-15 two operators restarted REST 28 min apart because nothing
#   in this path checked (#1399). The lock file works while REST is down.
set -eu

# ⚠️ NO DEFAULT PATHS, and that is deliberate twice over. The publication gate
# refused the first version for carrying an operator's home layout into a public
# repo — correctly. And a deploy script that knows one machine's directories is
# a deploy script that silently targets the wrong tree on any other.
#
#   DEPLOY_CLONE=/path/to/clone  DEPLOY_SERVE=/path/to/serve  scripts/deploy.sh
CLONE="${DEPLOY_CLONE:-}"
SERVE="${DEPLOY_SERVE:-}"
RESTART="${DEPLOY_RESTART:-1}"

die() { printf '⛔ %s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }
# #2159 — how to restart MCP by hand WITH the seat check and the lock. A copyable command only when a lock location is
# known, single-quoted so any path survives a paste; otherwise an instruction, never a command-shaped placeholder.
shq() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
restart_mcp_hint() {
  # #2286 — the hint is pasted where the deploy ran (the clone), so a command names the serve tree its --settle checks
  # against; the script's own default would be the clone, which the live cwds can never match
  _hint_serve=""; [ -n "${SERVE:-}" ] && _hint_serve="RESTART_MCP_SERVE=$(shq "$SERVE") "
  if [ -n "${DEPLOY_SHA_STAMP:-}" ]; then
    printf '%sDEPLOY_SHA_STAMP=%s sh scripts/restart-mcp.sh %s' "$_hint_serve" "$(shq "$DEPLOY_SHA_STAMP")" "$(shq 'MCP off .previous')"
    # #2271 — a gated deploy's run is settled by the restart, after it checks what is served
    [ -n "${YES_RUN:-}" ] && [ -n "${YES_AS:-}" ] && printf ' --settle %s --as %s' "$(shq "$YES_RUN")" "$(shq "$YES_AS")"
  elif [ -n "${DEPLOY_LOCK:-}" ]; then
    printf '%sDEPLOY_LOCK=%s sh scripts/restart-mcp.sh %s' "$_hint_serve" "$(shq "$DEPLOY_LOCK")" "$(shq 'MCP off .previous')"
    [ -n "${YES_RUN:-}" ] && [ -n "${YES_AS:-}" ] && printf ' --settle %s --as %s' "$(shq "$YES_RUN")" "$(shq "$YES_AS")"
  else
    printf 'scripts/restart-mcp.sh, after setting DEPLOY_SHA_STAMP to the board'"'"'s sha-integrity.json (it refuses to restart without a lock location)'
  fi
  return 0
}
# #2157 — one exit path: post a deferred seat report if the run ends before its
# re-check, THEN release the operation lock if this run holds it.
SEAT_DEFER_LIB="$(dirname "$0")/deploy-seat-defer.sh"
[ -f "$SEAT_DEFER_LIB" ] && . "$SEAT_DEFER_LIB"
on_exit() {
  rc=$?
  # #2246 (c) — settle the claimed yes: succeeded on a clean exit, unknown on any other. An unknown is settled later
  # by a person who checks what is served (/api/version) and records it with a note; nothing retries on its own.
  # #2673 — WHICH FIELD A WITNESS READS: `running` is the sha of the code the answering process loaded; `sha` (and
  # `deployed`) is the stamp, which this script writes BEFORE the restart, so it names the new code early.
  # `restartPending: true` means the stamp is ahead of the process. A live check waits for running == the deploy's sha.
  # #2246 bootstrap — the local claim is settled first, then the board claim is made from it (on the board just deployed)
  if [ -n "${YES_CLAIM_FILE:-}" ]; then
    if [ "$rc" = 0 ]; then YES_STATE=succeeded; else YES_STATE=unknown; fi
    if node "$CLONE/scripts/deploy-yes-gate.mjs" bootstrap-settle --api "${DEPLOY_BOARD_API:-http://127.0.0.1:3141}" --claim-file "$YES_CLAIM_FILE" --state "$YES_STATE" --by "$YES_AS" >/dev/null; then
      say "✋ bootstrap claim → $YES_STATE, and recorded on the board"
    else
      say "⚠️ the bootstrap claim is $YES_STATE locally ($YES_CLAIM_FILE) but not yet on the board: once the board answers,"
      say "   node $CLONE/scripts/deploy-yes-gate.mjs bootstrap-settle --api … --claim-file $YES_CLAIM_FILE --state $YES_STATE --by $YES_AS [--note '<what you checked>']"
    fi
  fi
  if [ -n "${YES_RUN:-}" ]; then
    # #2745 — exit 4 whose OWN plan said mcp=0, with the board running this sha, is the plan carried out: succeeded, with a
    # note. Every other non-zero exit stays unknown. The gate decides (exitSettlement) and reads /api/version itself.
    if YES_SETTLED="$(node "$CLONE/scripts/deploy-yes-gate.mjs" exit-settle --api "${DEPLOY_BOARD_API:-http://127.0.0.1:3141}" --run "$YES_RUN" --rc "$rc" --plan "${PLAN:-}" --sha "${NEW_SHA:-}" --by "${YES_AS:-${OP_HOLDER:-${USER:-operator}-deploy}}")"; then
      say "✋ yes run $YES_RUN → ${YES_SETTLED#"$YES_RUN "}"
    else
      say "⚠️ the yes run $YES_RUN is still claimed: settle it by hand once you know what is served"
      say "   node $CLONE/scripts/deploy-yes-gate.mjs settle --api … --run $YES_RUN --state succeeded|failed --by <you> --note '<what you checked>'"
    fi
  fi
  [ -n "${SEAT_DEFER_LOADED:-}" ] && seat_defer_flush
  [ -n "${OP_LOCK_HELD:-}" ] && sh "$OP_LOCK" release deploy "$OP_HOLDER" 2>/dev/null
  return 0
}

[ -n "$CLONE" ] || die "set DEPLOY_CLONE to the git clone this deploys FROM"
[ -n "$SERVE" ] || die "set DEPLOY_SERVE to the directory the services run FROM"
[ "$CLONE" = "$SERVE" ] && die "DEPLOY_CLONE and DEPLOY_SERVE must differ — the whole point is that the served directory is not a clone"
[ -d "$CLONE/.git" ] || die "not a git clone: $CLONE"

# #2438 — RELEASES LAYOUT. When $SERVE is a SYMLINK, each export is its own folder under `$SERVE.releases/`, the link
# is repointed atomically, and only older releases NO process uses are deleted. A job a deploy did not restart (an
# `mcp=0` deploy leaves MCP) keeps running from its release and blocks nothing: launchd resolves the link at spawn
# (measured 2026-12-19), so a restarted job lands on the new release. A real directory keeps the `.previous` layout
# (#1831) unchanged; `deploy.sh adopt-releases` converts one to the other, once.
RELEASES="${SERVE}.releases"
is_releases() { [ -L "$SERVE" ]; }
# Replace the link at $2 with the link at $1 in ONE rename(2): it replaces the link itself, never what it points at.
# Portable on purpose: BSD `mv -h` and GNU `mv -T` differ, and CI runs on Linux.
relink() { node -e 'require("fs").renameSync(process.argv[1], process.argv[2])' "$1" "$2"; }
# An export uses the releases layout when the served path is a link, or when nothing is served yet (a bootstrap starts
# in it). A real directory is refused before any export (refuse_real_dir); only `adopt-releases` converts one.
use_releases() { is_releases || [ ! -e "$SERVE" ]; }
# The folder the served path IS. BSD `chmod -R` does not follow a symlink operand, so lock/unlock act on the target.
served_dir() { if is_releases; then (cd "$SERVE" 2>/dev/null && pwd -P); else printf '%s' "$SERVE"; fi; }
lock()   { _d="$(served_dir)"; [ -n "$_d" ] && [ -d "$_d" ] && chmod -R a-w "$_d" 2>/dev/null || true; }
unlock() { _d="$(served_dir)"; [ -n "$_d" ] && [ -d "$_d" ] && chmod -R u+w "$_d" 2>/dev/null || true; }

# ⚠️ EXPORT IS ATOMIC-BY-RENAME, and that is acceptance 5. Writing into the live
# directory means a failed export leaves production half-updated — the exact
# incoherent state that refuted the read-only approach. Build beside it, then
# swap in one syscall.
export_tree() { export_prepare; export_swap; }

export_prepare() {
  sha="$(git -C "$CLONE" rev-parse HEAD)"
  staging="${SERVE}.staging.$$"
  previous="${SERVE}.previous"
  if use_releases; then mkdir -p "$RELEASES"; staging="$RELEASES/.staging.$$"; fi
  rm -rf "$staging"
  mkdir -p "$staging"
  git -C "$CLONE" archive --format=tar HEAD | tar -x -C "$staging" \
    || { rm -rf "$staging"; die "export failed — production untouched"; }
  printf '%s\n' "$sha" > "$staging/DEPLOYED-SHA"
  write_marker "$staging"

  # ⛔ `git archive` EXPORTS TRACKED FILES ONLY, so the export has no
  # node_modules and does not run. Found in the sandbox: mcp-server.mjs imports
  # @modelcontextprotocol/sdk and zod, and both live there.
  #
  # ⇒ COPY the finished package set for this exported lockfile from the deps
  # store (#2543, core/deps-store.mjs) into the release, so every release owns
  # its libraries. If the store has no finished set for this lockfile, fall back
  # to the clone's own node_modules. The source's real path is resolved first:
  # it may itself be a symlink into the store. Nothing is linked and nothing is
  # installed or downloaded here; the checkout's node_modules is left alone.
  #
  # ⚠️ `cp -cR` (APFS clonefile) first; Linux has no `-c`, so on failure remove
  # the half copy and fall back to `cp -R`.
  deps_set=""
  deps_store_root=""
  deps_store_mod=""
  if [ -f "$staging/core/deps-store.mjs" ]; then deps_store_mod="$staging/core/deps-store.mjs"
  elif [ -f "$CLONE/core/deps-store.mjs" ]; then deps_store_mod="$CLONE/core/deps-store.mjs"; fi
  if [ -n "$deps_store_mod" ]; then
    set +e
    deps_set="$(node --input-type=module -e '
      import fs from "node:fs";
      import path from "node:path";
      import { pathToFileURL } from "node:url";
      const [mod, worktree] = process.argv.slice(1);
      try {
        const D = await import(pathToFileURL(path.resolve(mod)).href);
        const dir = D.copyDir(D.defaultStore(), path.resolve(worktree));
        if (fs.existsSync(path.join(dir, "node_modules")) && fs.existsSync(path.join(dir, "package-lock.json"))) process.stdout.write(path.join(dir, "node_modules"));
      } catch {}
    ' "$deps_store_mod" "$staging" 2>/dev/null)"
    deps_set_rc=$?
    set -e
    [ "$deps_set_rc" -eq 0 ] || deps_set=""
    set +e
    deps_store_root="$(node --input-type=module -e '
      import fs from "node:fs";
      import path from "node:path";
      import { pathToFileURL } from "node:url";
      try {
        const D = await import(pathToFileURL(path.resolve(process.argv[1])).href);
        const s = path.resolve(D.defaultStore());
        process.stdout.write(fs.existsSync(s) ? fs.realpathSync(s) : s);
      } catch {}
    ' "$deps_store_mod" 2>/dev/null)"
    deps_store_rc=$?
    set -e
    [ "$deps_store_rc" -eq 0 ] || deps_store_root=""
  fi
  if [ -n "$deps_set" ]; then
    deps_source="$deps_set"
  else
    deps_source="$CLONE/node_modules"
  fi
  if [ ! -e "$deps_source" ]; then
    rm -rf "$staging"
    die "no packages to serve: no finished set in the deps store (${deps_store_root:-the deps store}) for the exported lockfile, and the clone has no node_modules to copy from ($CLONE/node_modules) — production untouched.
   Make the set for this lockfile without touching the checkout:
     node scripts/deps-link.mjs --make --no-link $CLONE
   Then run this deploy again."
  fi
  deps_source="$(node -e 'process.stdout.write(require("node:fs").realpathSync(process.argv[1]))' "$deps_source")" \
    || { rm -rf "$staging"; die "could not resolve the package source path — production untouched."; }
  deps_set_dir=""
  if [ -n "$deps_store_root" ]; then
    case "$deps_source" in
      "$deps_store_root"/*/node_modules) deps_set_dir="${deps_source%/node_modules}" ;;
    esac
  fi
  if ! cp -cR "$deps_source" "$staging/node_modules" 2>/dev/null; then
    rm -rf "$staging/node_modules"
    cp -R "$deps_source" "$staging/node_modules" \
      || { rm -rf "$staging"; die "could not copy packages into the release — production untouched."; }
  fi
  # #1828 — ⛔ NOTHING HERE INSTALLS OR DOWNLOADS. A deploy that ships a new
  # package-lock.json used to restart the services onto an OLD tree (2026-11-07:
  # lockfile 2.1.6, installed 2.0.12, inside an advisory) — and `npm audit` said
  # 0, because it reads the lockfile. Check the COPY against the EXPORTED
  # lockfile (dev included) and refuse on any difference, before the swap.
  set +e
  # Check the EXPORTED lockfile with the EXPORTED checker: the clone's working
  # tree may hold an uncommitted lockfile that matches node_modules while the
  # commit being served does not.
  deps_out="$(node "$staging/scripts/deploy-deps-check.mjs" "$staging" --lockfile "$staging/package-lock.json" --include-dev @modelcontextprotocol/sdk @hono/node-server 2>&1)"
  deps_rc=$?
  set -e
  # The positive line is required too: a check that exits 0 having printed
  # nothing has not said the tree matches, and silence is not an all-clear.
  case "$deps_out" in *"packages match the lockfile"*) : ;; *) [ "$deps_rc" -eq 0 ] && deps_rc=2 && deps_out="deps: CANNOT CHECK — the check printed no verdict: $deps_out" ;; esac
  # A failure that names no package (node crashed, a syntax error) is not a
  # mismatch either: it is a check that could not run.
  if [ "$deps_rc" -ne 0 ] && [ "$deps_rc" -ne 2 ]; then
    case "$deps_out" in *MISMATCH*) : ;; *) deps_rc=2; deps_out="deps: CANNOT CHECK — the check exited without naming a mismatch: $deps_out" ;; esac
  fi
  if [ "$deps_rc" -eq 2 ]; then
    rm -rf "$staging"
    printf '%s\n' "$deps_out" | sed 's/^/   /' >&2
    die "could NOT check the copied packages (copied from $deps_source) against the lockfile being deployed — production untouched. A deploy that cannot look does not guess."
  fi
  if [ "$deps_rc" -ne 0 ]; then
    rm -rf "$staging"
    printf '%s\n' "$deps_out" | sed 's/^/   /' >&2
    if [ -n "$deps_set_dir" ]; then
      die "the copied packages do not match the package-lock.json being deployed (copied from $deps_source) — production untouched.
   The release never installs or downloads anything, and the checkout's node_modules is left alone.
   The copied set is the deps store's set for this lockfile:
     $deps_set_dir
   Move that set aside first, then make it again without touching the checkout:
     mv $deps_set_dir $deps_set_dir.damaged
     node scripts/deps-link.mjs --make --no-link $CLONE
   Then run this deploy again."
    fi
    die "the copied packages do not match the package-lock.json being deployed (copied from $deps_source) — production untouched.
   The release never installs or downloads anything, and the checkout's node_modules is left alone.
   Make the missing set for this lockfile, without touching the checkout:
     node scripts/deps-link.mjs --make --no-link $CLONE
   Then run this deploy again."
  fi
  printf '%s\n' "$deps_out" | sed 's/^/   /'
  say "   deps: copied from $deps_source"

  # #1831 — ⛔ A SERVICE THIS DEPLOY DOES NOT RESTART IS STILL RUNNING FROM
  # `.previous`. The rename below moves the live tree to `.previous` with every
  # unrestarted process still inside it (its cwd, its resolved paths), so the
  # NEXT deploy's `rm -rf` deleted the folder under them. Measured 2026-11-07
  # after a rest-only deploy: the MCP, the graph executor and the activity
  # projector all had their cwd in `.previous`. New opens there would fail.
  #
  # So: if any process references `.previous`, STOP, and name it. Do not restart
  # anything here to clear the check. Restarting the graph executor is a
  # consequential act with its own plan, never a step taken to make a gate pass.
  # A check that cannot run refuses too: `lsof` failing is not "nothing there".
  # #2438: in the releases layout nothing is deleted before the swap, so there is nothing to refuse here: an older
  # release still in use is KEPT by prune_releases after it, and said so.
  if [ -d "$previous" ] && ! use_releases; then
    set +e
    inuse_out="$(lsof -nP +D "$previous" -F pc 2>"$staging.lsof-err")"
    inuse_rc=$?
    set -e
    inuse_err="$(cat "$staging.lsof-err" 2>/dev/null)"; rm -f "$staging.lsof-err"
    holders="$(printf '%s\n' "$inuse_out" | awk '/^p/{pid=substr($0,2)} /^c/{print "     pid " pid "  " substr($0,2)}' | sort -u)"
    # ⚠️ Decide on lsof's OUTPUT, not its exit code: macOS lsof 4.91 printed a
    # holder of a read-only tree AND exited 1 (measured 2026-11-07), the same code
    # it uses for "nothing found". Any holder printed refuses, whatever the rc.
    if [ -n "$holders" ]; then
      rm -rf "$staging"
      die "$previous is still in use — production untouched.
   These processes have their working directory or open files inside it, so deleting it
   would pull their code out from under them:
$holders
   This deploy does NOT restart them to clear this check. Restarting a service (above all
   the graph executor) needs its own plan and the owner's go; once they run from $SERVE,
   deploy again. If the holder is MCP, restart it with: $(restart_mcp_hint) — it
   names any seat the restart drops (#2159); a bare launchctl kickstart checks nobody."
    elif [ "$inuse_rc" -le 1 ] && [ -z "$inuse_out" ] && [ -z "$inuse_err" ]; then
      :   # lsof's "no matching files": nothing references it
    else
      rm -rf "$staging"
      [ -n "$inuse_err" ] && printf '%s\n' "$inuse_err" | sed 's/^/   /' >&2
      die "could NOT check whether any process is running from $previous (lsof rc=$inuse_rc) — production untouched. A deploy that cannot look does not guess.
   Note: lsof printing ANY warning (an unreadable mount, say) with no holders is treated as could-not-check: it fails closed. Read the lines above."
    fi
  fi

}

# #2246 (c), review — THE FIRST WRITE TO PRODUCTION. Everything in export_prepare above is read-only for production (it
# builds a staging copy and checks it), so a refusal there leaves the yes unspent: the claim is made between the two.
export_swap() {
  if use_releases; then swap_release; return; fi
  if [ -d "$SERVE" ]; then
    chmod -R u+w "$SERVE" 2>/dev/null || true
    rm -rf "$previous"
    mv "$SERVE" "$previous"
  fi
  mv "$staging" "$SERVE"
  chmod -R a-w "$SERVE" 2>/dev/null || true
  say "   exported $(printf '%s' "$sha" | cut -c1-7) → $SERVE"
}

# #2438 — the releases swap: the staged export becomes `$RELEASES/<sha>`, the link moves to it in one rename (`relink`
# replaces the link itself, never what it points at), and only then are older releases pruned.
swap_release() {
  target="$RELEASES/$sha"
  [ -e "$target" ] && target="$RELEASES/$sha.$$"      # a refresh of the served sha: its folder may still be in use
  mv "$staging" "$target"
  chmod -R a-w "$target" 2>/dev/null || true
  ln -s "$target" "$SERVE.link.$$"
  relink "$SERVE.link.$$" "$SERVE"
  say "   exported $(printf '%s' "$sha" | cut -c1-7) → $target (via $SERVE)"
  prune_releases "$target"
}

# Delete every older release (and a legacy `.previous`) that NO process references; KEEP, and name, one that is in
# use. An `lsof` that cannot answer deletes nothing: "could not look" must never read as "nothing there" (#1831).
prune_releases() {
  _keep="$1"
  for _r in "$RELEASES"/* "$SERVE.previous"; do
    [ -d "$_r" ] || continue
    [ "$_r" = "$_keep" ] && continue
    set +e
    _out="$(lsof -nP +D "$_r" -F pc 2>"$_keep.lsof-err")"; _rc=$?
    set -e
    _err="$(cat "$_keep.lsof-err" 2>/dev/null)"; rm -f "$_keep.lsof-err"
    _holders="$(printf '%s\n' "$_out" | awk '/^p/{pid=substr($0,2)} /^c/{printf "%spid %s %s", sep, pid, substr($0,2); sep=", "}')"
    if [ -n "$_holders" ]; then
      say "   kept $(basename "$_r"): in use ($_holders) — it goes once nothing runs from it"
    elif [ "$_rc" -le 1 ] && [ -z "$_out" ] && [ -z "$_err" ]; then
      chmod -R u+w "$_r" 2>/dev/null || true
      rm -rf "$_r"
      say "   removed $(basename "$_r") (nothing runs from it)"
    else
      say "   ⚠️ could not check whether $(basename "$_r") is in use (lsof rc=$_rc) — kept it"
    fi
  done
}

# #2438 — ONE-TIME CONVERSION of a real served directory to the releases layout. Running processes keep their working
# directory through a rename, so nothing restarts. Rollback: rm "$SERVE"; mv "$RELEASES/<sha>" "$SERVE".
adopt_releases() {
  is_releases && die "$SERVE is already a symlink — nothing to adopt"
  [ -d "$SERVE" ] || die "$SERVE is not a directory — nothing to adopt"
  _sha="$(cat "$SERVE/DEPLOYED-SHA" 2>/dev/null)" || true
  [ -n "$_sha" ] || die "$SERVE has no DEPLOYED-SHA — cannot name its release"
  mkdir -p "$RELEASES"
  _t="$RELEASES/$_sha"
  [ -e "$_t" ] && die "$_t already exists — not overwriting it"
  ln -s "$_t" "$SERVE.link.$$"                       # made first, so the gap below is two renames
  chmod u+w "$SERVE" 2>/dev/null || true             # renaming a folder to a new parent rewrites its `..`
  mv "$SERVE" "$_t"
  relink "$SERVE.link.$$" "$SERVE"
  chmod a-w "$_t" 2>/dev/null || true
  say "✓ adopted: $SERVE → $_t"
  say "   rollback: rm \"$SERVE\" && mv \"$_t\" \"$SERVE\""
}

# #2438, PO ruling on the card — a real served directory is REFUSED before any export, never migrated in passing:
# the layout change is a live change to production, so it is its own announced step with the room's yes.
refuse_real_dir() {
  if [ -d "$SERVE" ] && ! is_releases; then
    die "$SERVE is a real directory, and this deploy.sh serves from releases (#2438) — nothing was exported or restarted.
   Convert it once, as its own announced step (the room agrees it first):
     DEPLOY_CLONE=$(shq "$CLONE") DEPLOY_SERVE=$(shq "$SERVE") sh scripts/deploy.sh adopt-releases
   Running services keep their folder through the rename, so nothing restarts. It prints its rollback line."
  fi
}

# ⇒ ACCEPTANCE 2: the refusal must NAME where the edit should go. A permission
# error carries no message, so the signpost sits where anyone who just got EACCES
# looks next — the top of an `ls`. Deliberately not dot-prefixed.
write_marker() {
  cat > "$1/DO-NOT-EDIT-HERE.md" <<'MD'
# ⛔ THIS IS PRODUCTION, AND IT IS NOT A GIT REPOSITORY.

You are in the directory the live board **serves from**. It is a plain export,
locked read-only. If you got "Permission denied" or "not a git repository",
the rail is working (#586).

## Where the edit goes

    the DEV clone                  ← edit HERE. Commit, push.

## How to deploy

    scripts/deploy.sh              pulls into the clone, re-exports here,
                                   restarts, and verifies at the RUNNING service

## Why this is not a clone

Editing a file in a served tree IS a deploy — it takes effect on the next
restart and produces no git event at all. And a served tree that IS a git repo
can always be checked out; making it read-only does not prevent that, it only
makes the result INCONSISTENT (HEAD moves, files partly change, git exits 0).
Measured 2026-08-19. So there is no git here to check out.

## Escape hatch

    scripts/deploy.sh unlock       one command, not hidden. Use it if this rail
                                   is ever in your way.
MD
}

# ⛓ #837 2b — CI IS A GATE, NOT A BADGE. Measured 2026-08-30, twice: CI ran RED
# on cd919c4 at 04:22Z and this script served it at 04:31Z; CI ran RED on
# 7a9a12e at 12:04Z and this script served it at 12:07Z. CI reported; nothing
# asked. So the export asks — and refuses unless the answer is GREEN.
#
# FAIL-CLOSED. "Cannot ask" (gh missing, logged out, API down), "no run", and
# "still running" are each refused with their own word and their own remedy;
# none of them is "probably fine". There is NO override flag on purpose: an
# override is `--no-verify` with a new door, and #1085 measured what that
# costs within twelve hours of it existing. If CI is down, wait for CI.
ci_gate() {
  sha="$(git -C "$CLONE" rev-parse HEAD)"
  say "⛓ asking CI about $(printf '%s' "$sha" | cut -c1-7)"
  set +e
  node "$CLONE/tools/ci-verdict.mjs" "$sha"
  rc=$?
  set -e
  case "$rc" in
    0) return 0 ;;
    1) die "CI is RED for $sha — fix it (or revert) and push; do not serve a red sha" ;;
    3) die "CI has NO RUN for $sha — push it and let the workflow run first" ;;
    4) die "CI is still RUNNING for $sha — wait for the verdict:  gh run watch" ;;
    5) die "CI's verdict for $sha was CANCELLED, not earned (#1108: a later push to the same ref cancels re-runs of older shas) — re-run it (gh run rerun <id>), wait for green, then deploy. The code did not change; the record did." ;;
    *) die "could not ASK CI about $sha (UNKNOWN) — fix gh (gh auth status) and retry; a deploy that cannot ask does not guess" ;;
  esac
}

# #1008 — RESOLVE THE BOARD'S SHAS HERE, where a clone exists. The served
# directory has no `.git` by design, so the live shaIntegrity check was
# structurally unmeasurable in production. The deploy stands beside the clone
# (and the operator can name the private tree too), so it resolves every
# implementedBy / acceptance-evidence sha against every root and writes a dated
# stamp that the live endpoint reports (SCRUM_SHA_INTEGRITY_FILE on the REST
# job). Env-gated, no paths baked in:
#   DEPLOY_SHA_STAMP=/path/to/sha-integrity.json   where to write the stamp
#   DEPLOY_GIT_ROOTS=/clone:/private/tree           roots to resolve against
#                                                   (default: the clone alone)
# The stamp is read per request, so it needs no restart — and a stamp that
# could not resolve is written as UNMEASURABLE, never skipped: an honest
# "could not look" beats an old stamp posing as current.
stamp_shas() {
  if [ -n "${DEPLOY_SHA_STAMP:-}" ]; then
    say "🔏 stamping sha integrity → $DEPLOY_SHA_STAMP"
    node "$CLONE/tools/stamp-sha-integrity.mjs" --roots "${DEPLOY_GIT_ROOTS:-$CLONE}" \
      --out "$DEPLOY_SHA_STAMP" --deployed "$(git -C "$CLONE" rev-parse HEAD)" \
      --api "${DEPLOY_BOARD_API:-http://127.0.0.1:3141}" \
      || say "   ⚠️ stamp NOT written (the stamper exited non-zero); the endpoint will say so"
  else
    say "   (no DEPLOY_SHA_STAMP — sha integrity not stamped; the live endpoint stays unmeasurable in production)"
  fi
}

# #1847 slice 1 — SAY WHICH RUNNING SERVICES THIS DEPLOY LEFT ON AN OLDER TREE.
# The restart plan (#1138) decides only rest and mcp; every other job keeps its
# cwd in the folder the swap just renamed to `.previous`, so the NEXT deploy
# refuses at #1831's guard. Until now the deployer learned that from that
# refusal. This reports it here, after the swap (and after any restarts), with
# serve-cwd-check (#539). It changes nothing and is NEVER fatal:
#   exit 0 → ✓ · exit 1 → name the jobs, post one line to the commons
#   anything else, or no check script → UNMEASURED (never read as a pass)
report_serve_cwd() {
  report_node_major
  cwd_check="$CLONE/scripts/serve-cwd-check.mjs"
  if [ ! -f "$cwd_check" ]; then
    say "⚠️ serve-cwd UNMEASURED (no $cwd_check) — which running jobs are on an older tree is not known"
    return 0
  fi
  cwd_rc=0
  cwd_out="$(node "$cwd_check" --serve "$SERVE" 2>&1)" || cwd_rc=$?
  case "$cwd_rc" in
    0) say "✓ every running job is on the served tree or outside it (serve-cwd-check)" ;;
    1)
      printf '%s\n' "$cwd_out" | sed 's/^/   /'
      stale="$(printf '%s\n' "$cwd_out" | awk '$1 == "previous" || $1 == "GONE" { sub(/^com\.scrumboard\./, "", $2); printf "%s%s", sep, $2; sep = ", " }')"
      line="still on an older tree after deploying $(printf '%s' "$(git -C "$CLONE" rev-parse HEAD)" | cut -c1-7): $stale. They run the older release's code until restarted (#1847); that release is kept while they use it, so the next deploy still goes through (#2438)."
      say "⚠️ $line"
      body="$(printf '%s' "$line" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify({author:"board",body:s})))')"
      curl -fsS --max-time 3 -X POST "${DEPLOY_BOARD_API:-http://127.0.0.1:3141}/api/conversations" -H 'Content-Type: application/json' -d "$body" >/dev/null 2>&1 \
        || say "   (not posted to the commons — tell the room by hand)"
      ;;
    *)
      printf '%s\n' "$cwd_out" | sed 's/^/   /'
      say "⚠️ serve-cwd UNMEASURED (the check exited $cwd_rc) — look yourself: node $cwd_check --serve $SERVE"
      ;;
  esac
  return 0
}

# #2335 — SAY WHETHER EVERY BOARD JOB THAT RUNS NODE IS ON THE MAJOR CI STATES. Node 24.22.1's built-in fetch exits a
# REST server on every executor restart (#2334), so a plist moved to another Node would turn each deploy's restart into
# an outage. node-major-check reads ci.yml and the launchd plists; it changes nothing and is NEVER fatal (moving a
# launcher is the owner's call). Runs beside report_serve_cwd, at every exit that reports on the running jobs.
#   exit 0 → ✓ · exit 1 → name the jobs · anything else, or no check script → UNMEASURED (never read as a pass)
report_node_major() {
  nm_check="$CLONE/scripts/node-major-check.mjs"
  nm_agents="${DEPLOY_LAUNCH_AGENTS:-${HOME:+$HOME/Library/LaunchAgents}}"   # set -u: a bare $HOME kills the deploy where HOME is unset
  if [ ! -f "$nm_check" ]; then
    say "⚠️ node major UNMEASURED (no $nm_check)"
    return 0
  fi
  if [ -z "$nm_agents" ]; then
    say "⚠️ node major UNMEASURED (no DEPLOY_LAUNCH_AGENTS and no HOME, so no launchd folder to read)"
    return 0
  fi
  nm_rc=0
  nm_out="$(node "$nm_check" --ci "$CLONE/.github/workflows/ci.yml" --agents "$nm_agents" 2>&1)" || nm_rc=$?
  case "$nm_rc" in
    0) say "✓ $(printf '%s\n' "$nm_out" | tail -1) (node-major-check)" ;;
    1)
      printf '%s\n' "$nm_out" | sed 's/^/   /'
      say "⚠️ a board job runs another Node major than ci.yml states (#2335) — tell the owner; don't move it yourself"
      ;;
    *)
      printf '%s\n' "$nm_out" | sed 's/^/   /'
      say "⚠️ node major UNMEASURED (the check exited $nm_rc) — look yourself: node $nm_check --ci $CLONE/.github/workflows/ci.yml --agents $nm_agents"
      ;;
  esac
  return 0
}

# #2246 (c) — THE YES, BOUND TO THIS ACT AND USED ONCE. A person's yes to deploy is a cleared permission on a card whose
# object is the digest of exactly this act, `deploy:prod@<sha>`, copied from the ask, never typed. Claimed AFTER the
# read-only checks (export_prepare) and BEFORE the first write (export_swap), so a refusal that changes nothing never
# spends the yes. Claimed as a run keyed `<card>:deploy:prod@<sha>`, so the same yes cannot deploy twice. The helper is
# the clone's own, at the sha being deployed. ⚠️ Not authentication (#2221): it makes a wrong or reused yes visible and
# refused, by honest tools.
yes_needed() {
  [ -n "$YES_CARD" ] || die "a deploy needs --yes <card>: the card holding a cleared permission for deploy:prod@$1.
   Ask with: node scripts/deploy-yes-gate.mjs ask --api <board> --card <N> --sha $1 --deployer <seat> --by <seat>
   and a seat that isn't the deployer answers with: … give --api <board> --card <N> --sha $1 --by <seat> --serve ${SERVE:-<serve dir>} (#2337, #2517).
   Nothing was exported or restarted."
  # PO ruling (01:17Z): the seat that deploys may not be the seat that said yes, and every seat on one machine shares
  # $USER, so the deploy must say which seat it is. Declared, not authenticated, like the yes itself.
  [ -n "$YES_AS" ] || die "a deploy needs --as <seat>: the seat deploying, which may not be the seat whose yes it uses.
   Nothing was exported or restarted."
  case "$YES_AS" in *[!a-z0-9_-]*) die "--as takes a seat key (lowercase letters, digits, _ or -), got: $YES_AS" ;; esac
}
yes_claim() {
  if [ "$YES_BOOT" = 1 ]; then yes_claim_bootstrap "$1"; return; fi
  YES_RUN="$(node "$CLONE/scripts/deploy-yes-gate.mjs" claim --api "${DEPLOY_BOARD_API:-http://127.0.0.1:3141}" --card "$YES_CARD" --sha "$1" --by "$YES_AS")" \
    || { rm -rf "${staging:-}"; die "the yes gate refused (the ⛔ line above says what it expected). Nothing was exported or restarted."; }
  case "$YES_RUN" in
    https://*/activity/run-*) : ;;
    *) rm -rf "${staging:-}"; YES_RUN=""; die "the yes gate answered without a run id: an answer that is not a claim is not a yes. Nothing was exported or restarted." ;;
  esac
  say "✋ yes: card #$YES_CARD covers deploy:prod@$1 — claimed as $YES_RUN"
  trap on_exit EXIT
}

# #2246 bootstrap — the first deploy carrying the gate meets a board that cannot store a digest yes or hold a claim.
# `--bootstrap` is allowed only while the gate DETECTS that (the serve tree's stamp predates digest asks); its yes is the
# bare sha; its claim is a local file created exclusively beside the operation lock, BEFORE the swap, so a crash after
# the swap cannot reopen it. The board claim is made from that file after the restart (on_exit).
yes_claims_dir() {
  if [ -n "${DEPLOY_LOCK:-}" ]; then printf '%s/deploy-claims' "$(dirname "$DEPLOY_LOCK")"
  elif [ -n "${DEPLOY_SHA_STAMP:-}" ]; then printf '%s/deploy-claims' "$(dirname "$DEPLOY_SHA_STAMP")"
  else return 1; fi
}
yes_claim_bootstrap() {
  YES_CLAIMS_DIR="$(yes_claims_dir)" || { rm -rf "${staging:-}"; die "--bootstrap needs the operation lock's place (DEPLOY_LOCK or DEPLOY_SHA_STAMP) for its local claim. Nothing was exported or restarted."; }
  YES_CLAIM_FILE="$(node "$CLONE/scripts/deploy-yes-gate.mjs" bootstrap-claim --api "${DEPLOY_BOARD_API:-http://127.0.0.1:3141}" --card "$YES_CARD" --sha "$1" --by "$YES_AS" --clone "$CLONE" --serve "$SERVE" --claims-dir "$YES_CLAIMS_DIR")" \
    || { rm -rf "${staging:-}"; YES_CLAIM_FILE=""; die "the bootstrap gate refused (the ⛔ line above says what it expected). Nothing was exported or restarted."; }
  case "$YES_CLAIM_FILE" in
    "$YES_CLAIMS_DIR"/*.json) [ -f "$YES_CLAIM_FILE" ] || { rm -rf "${staging:-}"; YES_CLAIM_FILE=""; die "the bootstrap gate named a claim file that does not exist. Nothing was exported or restarted."; } ;;
    *) rm -rf "${staging:-}"; YES_CLAIM_FILE=""; die "the bootstrap gate answered without a claim file: an answer that is not a claim is not a yes. Nothing was exported or restarted." ;;
  esac
  say "✋ bootstrap: card #$YES_CARD covers $1 (bare sha, pre-gate board) — claimed locally as $YES_CLAIM_FILE"
  trap on_exit EXIT
}

# #2246 (c) — `--yes <card>` and `--as <seat>` may sit anywhere among the arguments; one command word besides.
YES_CARD=""
YES_AS=""
YES_BOOT=0
CMD=""
while [ $# -gt 0 ]; do
  case "$1" in
    --yes) [ $# -ge 2 ] || die "--yes needs a card number"; YES_CARD="$2"; shift 2 ;;
    --yes=*) YES_CARD="${1#--yes=}"; shift ;;
    --as) [ $# -ge 2 ] || die "--as needs a seat key"; YES_AS="$2"; shift 2 ;;
    --bootstrap) YES_BOOT=1; shift ;;
    --as=*) YES_AS="${1#--as=}"; shift ;;
    *) [ -z "$CMD" ] || die "unknown command: $1"; CMD="$1"; shift ;;
  esac
done

case "${CMD:-deploy}" in status|unlock|adopt-releases) : ;; *) refuse_real_dir ;; esac
case "${CMD:-deploy}" in
  status)
    if [ -d "$SERVE" ]; then
      say "serve   $SERVE"
      say "  sha     $(cat "$SERVE/DEPLOYED-SHA" 2>/dev/null || echo '(none)')"
      say "  git?    $([ -d "$SERVE/.git" ] && echo '⛔ IS a git repo' || echo '✅ not a git repo')"
      say "  locked? $([ -w "$SERVE/DO-NOT-EDIT-HERE.md" ] && echo 'UNLOCKED' || echo 'LOCKED')"
    else say "serve   $SERVE  (does not exist yet)"; fi
    say "clone   $CLONE @ $(git -C "$CLONE" rev-parse --short HEAD)"
    sh "$(dirname "$0")/operation-lock.sh" status 2>&1 | sed 's/^/op-lock /' || true     # #1399
    exit 0 ;;
  adopt-releases)
    adopt_releases; exit 0 ;;
  unlock)
    unlock; say "🔓 UNLOCKED $SERVE"; say "   re-lock with: scripts/deploy.sh export"; exit 0 ;;
  export)
    ci_gate
    # #2246 (c), PO ruling — a REFRESH of the sha already served needs no yes (it cannot change what runs, and it is the
    # ladder when the serve tree is damaged). Any other HEAD changes what runs, a rollback included: the yes, as deploy.
    # A BOOTSTRAP — no serve directory at all — needs none either: nothing runs to protect, and a first install has no
    # board yet to hold a yes (cutover-586 runs `export` first). Only a missing DIRECTORY counts, not a missing stamp.
    EXPORT_SHA="$(git -C "$CLONE" rev-parse HEAD)"
    if [ ! -e "$SERVE" ]; then
      say "↺ bootstrap: nothing is served yet — no yes needed"
      export_tree
    elif [ "$EXPORT_SHA" = "$(cat "$SERVE/DEPLOYED-SHA" 2>/dev/null || echo -)" ]; then
      say "↺ refresh: HEAD is the sha already served — no yes needed"
      export_tree
    else
      yes_needed "$EXPORT_SHA"; export_prepare; yes_claim "$EXPORT_SHA"; export_swap
    fi
    stamp_shas; report_serve_cwd; exit 0 ;;
  --no-restart) RESTART=0 ;;
  deploy) : ;;
  *) die "unknown command: $CMD" ;;
esac

# #1399 — THE OPERATION LOCK, first check in the path. A file beside the board
# (see scripts/operation-lock.sh), so it works while REST is wedged — which is
# exactly when two operators restarted the same service 28 min apart on
# 2026-09-15. Held by someone else → we stop HERE, naming them and their note,
# before the pull. Released on EVERY exit path by the trap.
OP_LOCK="$(dirname "$0")/operation-lock.sh"     # beside this script, whichever tree runs it
OP_HOLDER="${DEPLOY_LOCK_HOLDER:-${USER:-operator}-deploy}"
if [ -z "${DEPLOY_LOCK:-}" ] && [ -z "${DEPLOY_SHA_STAMP:-}" ]; then
  say "⚠️ operation lock UNAVAILABLE (neither DEPLOY_LOCK nor DEPLOY_SHA_STAMP set) — deploying UNLOCKED: a second operator could restart under this one"
elif [ -f "$OP_LOCK" ]; then
  if ! sh "$OP_LOCK" acquire deploy "$OP_HOLDER" "deploy.sh from $CLONE @ $(git -C "$CLONE" rev-parse --short HEAD) pid $$"; then
    die "another operation holds the lock — not deploying under it"
  fi
  # The release prints its own 🔓 line so a deploy record can quote both ends
  # of the lock (the first attended run under it could quote only the acquire).
  OP_LOCK_HELD=1
  trap on_exit EXIT
else
  say "⚠️ no scripts/operation-lock.sh in the clone — deploying UNLOCKED (a second operator could restart under this one)"
fi

# ⚠️ REFUSE TO PULL OVER SOMEONE'S UNCOMMITTED WORK. The clone is writable by
# design now, so this is where the 2026-08-19 near-loss would be caught: 59
# uncommitted lines, and a --ff-only pull one keystroke away. git would have
# refused only by luck of the overlap; a pull touching different files would have
# succeeded and left the edit stranded and invisible.
dirty="$(git -C "$CLONE" status --porcelain || true)"
if [ -n "$dirty" ]; then
  say ""
  say "⛔ the clone has uncommitted changes. NOT pulling over them:"
  printf '%s\n' "$dirty" | sed 's/^/     /'
  say ""
  say "   Save it before it can be lost:"
  say "     git -C $CLONE diff > ~/prod-wip-\$(date -u +%Y%m%dT%H%M%SZ).patch"
  say "   Then decide with its author whether it is committed or dropped."
  exit 1
fi

# #1138 — remember what is SERVED before the export replaces it, so the restart
# plan can diff served → new. Missing means UNKNOWN, and unknown restarts both.
PREV_SHA="$(cat "$SERVE/DEPLOYED-SHA" 2>/dev/null || echo '-')"

say "⇣ pulling main into the clone"
git -C "$CLONE" pull --ff-only origin main
say "   clone now at $(git -C "$CLONE" rev-parse --short HEAD)"

ci_gate

# #1138 — REFUSE TO RUN A STALE COPY OF THIS SCRIPT. The deployer's shell may
# be standing in a checkout on some other branch (the shared build tree was on
# a peer's branch at 16:22Z on 2026-09-02, so the OLD deploy.sh ran while the
# NEW one was being exported, and both services bounced for a change that
# needed neither). The only copy that is guaranteed to match the sha being
# deployed is the clone's own. Compare by content, not by path.
this_sum="$(shasum -a 256 "$0" | cut -c1-64)"
clone_sum="$(git -C "$CLONE" show HEAD:scripts/deploy.sh | shasum -a 256 | cut -c1-64)"
if [ "$this_sum" != "$clone_sum" ]; then
  die "this copy of deploy.sh is NOT the one at the sha being deployed ($(git -C "$CLONE" rev-parse --short HEAD)).
   You are probably running it from a checkout on another branch. Run the clone's copy:
     DEPLOY_CLONE=$CLONE DEPLOY_SERVE=$SERVE sh $CLONE/scripts/deploy.sh
   Nothing was exported or restarted."
fi

# #2246 (c) — the yes (see yes_claim): asked for before anything is staged, claimed between the read-only checks and the
# first write.
YES_SHA="$(git -C "$CLONE" rev-parse HEAD)"
yes_needed "$YES_SHA"

say "⇢ exporting to the serve directory"
export_prepare
yes_claim "$YES_SHA"
export_swap

stamp_shas

[ "$RESTART" = "0" ] && { report_serve_cwd; exit 0; }

# #1138 — RESTART ONLY WHAT CHANGED. Every deploy used to kickstart both
# services; a Claude Code MCP session does not reconnect after :3001 restarts
# (#697), so a tests-only push muted every Claude Code seat in the room. The
# plan is computed from each service's import closure between the served sha
# and the new one (scripts/deploy-restart-plan.mjs, tested in node). A missing
# plan script or an unknown previous sha restarts BOTH — unknown is not "nothing
# changed". ⚠️ When MCP does restart, Claude Code seats need a human to run
# /mcp reconnect: telegraph before, confirm each seat RECEIVING after.
NEW_SHA="$(git -C "$CLONE" rev-parse HEAD)"
PLAN_SCRIPT="$CLONE/scripts/deploy-restart-plan.mjs"
if [ -f "$PLAN_SCRIPT" ]; then
  PLAN="$(node "$PLAN_SCRIPT" "$CLONE" "$PREV_SHA" "$NEW_SHA")" || die "restart plan failed — refusing to guess"
else
  PLAN="rest=1 mcp=1 reason.rest=no-plan-script reason.mcp=no-plan-script prev=unknown"
fi
# #2465 — what the swap has already left stale: the plan line says so, and REST is not kicked by
# deploy.sh as well when restart-stale will restart it (one restart per job per deploy).
# #2517 — the list comes from serve-cwd-check's own plan (staleRestartPlan), the SAME computation the deploy yes's note
# uses before the swap (deploy-yes-gate.mjs give), so what the approver was told and what this line says cannot drift.
STALE_WILL=""; STALE_UNKNOWN=""
if [ -f "$CLONE/scripts/serve-cwd-check.mjs" ]; then
  STALE_PLAN="$(node "$CLONE/scripts/serve-cwd-check.mjs" --serve "$SERVE" --plan 2>&1 || true)"
  STALE_WILL="$(printf '%s\n' "$STALE_PLAN" | sed -n 's/^restart: //p' | sed 's/ *$//')"
  STALE_UNKNOWN="$(printf '%s\n' "$STALE_PLAN" | grep -E '^restart-stale: unknown|CANNOT CHECK' | head -1)"
fi
PLAN_LINE="↻ restart plan: $PLAN"
[ -n "$STALE_WILL" ] && PLAN_LINE="$PLAN_LINE · restart-stale will restart: $STALE_WILL (cwd is the previous release)"
[ -n "$STALE_UNKNOWN" ] && PLAN_LINE="$PLAN_LINE · $STALE_UNKNOWN"
say "$PLAN_LINE"
DO_REST=0; DO_MCP=0
case "$PLAN" in *"rest=1"*) DO_REST=1 ;; esac
case "$PLAN" in *"mcp=1"*) DO_MCP=1 ;; esac
uid="$(id -u)"
DO_REST_KICKED=0
# #2465 — restart-stale owns the single REST restart (after the executor, so a readGate.lost it
# causes is cleared by that same restart). Only a clone with no restart-stale script still gets
# deploy.sh's own kick; a clone with the script always goes through restart-stale.
if [ "$DO_REST" = 1 ] && [ ! -f "$CLONE/scripts/restart-stale.mjs" ]; then
  # #1273 — DECLARE THE MAINTENANCE BEFORE CAUSING IT. A restart drops every
  # stream and the fanout watch alarms 85 s later; that alarm was correct and
  # still noise, because the room had been told in prose the watch cannot read.
  # ⛔ The declaration is emitted HERE, by the thing performing the restart,
  # rather than left to whoever is at the keyboard: a convention that depends on
  # a human remembering is a convention that fires when it is least needed.
  # Best-effort — a failed post must never block a deploy.
  # #2176 — and LOCALLY first: the watch cannot read the post while REST is the thing restarting. Best-effort too.
  node "$CLONE/scripts/maintenance-declaration.mjs" declare deploy "MAINTENANCE: deploy restarting com.scrumboard.rest — streams will drop and recover. (#1273)" >/dev/null 2>&1 \
    || say "   (local maintenance declaration not written — the watch alarms if it cannot read the post)"
  curl -fsS --max-time 3 -X POST http://127.0.0.1:3141/api/conversations \
    -H 'Content-Type: application/json' \
    -d "{\"author\":\"board\",\"body\":\"MAINTENANCE: deploy restarting com.scrumboard.rest — streams will drop and recover. (#1273)\"}" \
    >/dev/null 2>&1 || say "   (maintenance declaration not posted — the watch will alarm normally)"
  say "   ↻ com.scrumboard.rest"
  launchctl kickstart -k "gui/$uid/com.scrumboard.rest" || die "rest restart failed"
  DO_REST_KICKED=1
elif [ "$DO_REST" = 1 ]; then
  say "   rest: restart-stale will do the single REST restart after the executor (#2465)"
fi
SEATS_BEFORE=""; MCP_RESTART_AT=""
if [ "$DO_MCP" = 1 ]; then
  # #1324 — SNAPSHOT WHO IS RECEIVING BEFORE THE RESTART. The deploy used to
  # verify the SERVER came back and call it done; three times a seat sat deaf
  # behind that verification (57 min, 12 h, 51 h). /channel/status already
  # carries per-seat `streams` and `lastClientRequestAt`; the "after" snapshot
  # below is compared against this one and the seats that did not come back
  # are NAMED. A snapshot we could not take is reported as unmeasured, not as
  # nobody-lost — an all-clear from a missing input is the false pass this
  # room keeps paying for.
  SEATS_BEFORE="$(mktemp -t seats-before)"
  curl -fsS --max-time 3 http://127.0.0.1:3001/channel/status >"$SEATS_BEFORE" 2>/dev/null \
    || { rm -f "$SEATS_BEFORE"; SEATS_BEFORE=""; say "   (could not snapshot /channel/status before the restart — seat check will be UNMEASURED)"; }
  node "$CLONE/scripts/maintenance-declaration.mjs" declare deploy "MAINTENANCE: deploy restarting com.scrumboard.mcp — streams will drop and recover. (#1273)" >/dev/null 2>&1 \
    || say "   (local maintenance declaration not written — the watch alarms if it cannot read the post)"   # #2176
  curl -fsS --max-time 3 -X POST http://127.0.0.1:3141/api/conversations \
    -H 'Content-Type: application/json' \
    -d "{\"author\":\"board\",\"body\":\"MAINTENANCE: deploy restarting com.scrumboard.mcp — streams will drop and recover. (#1273)\"}" \
    >/dev/null 2>&1 || true
  say "   ↻ com.scrumboard.mcp   ⚠️ Claude Code seats on :3001 go deaf until their own next tool call (#624); /mcp reconnect only if still down after one"   # #2176/#2175
  MCP_RESTART_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  launchctl kickstart -k "gui/$uid/com.scrumboard.mcp"  || die "mcp restart failed"
fi
if [ "$DO_REST" != 1 ] && [ "$DO_MCP" != 1 ]; then
  if [ -n "$STALE_WILL" ]; then
    say "   no restart from this deploy's changed set; restart-stale restarts: $STALE_WILL"
  else
    say "   nothing a running service loads changed — no restart, no seat muted"
  fi
fi

# ⇒ ACCEPTANCE 4: verified AT THE RUNNING SERVICE, not at the tree. A deploy is
# not a pull — this room has twice reported a deploy done while the process was
# still running the previous code. Both services are checked even when neither
# restarted: a deploy that restarts nothing must still leave both answering.
# #877 — WORKTREE INVENTORY, printed on every deploy so sprawl is seen daily by
# whoever deploys, without anyone choosing to look. Flags: a worktree outside
# the home · a branch naming no card · a card with no claim · older than 7 days
# · a card already done. Plus any OTHER git checkout beside the repo that is
# neither the clone nor a registered worktree — a `cp -r` or second clone is
# invisible to git's registry, so this turns invisible into visible-and-
# unexplained. Disclosure only: nothing here refuses a deploy.
DEV_TREE="$(git -C "$CLONE" config --get manyhands.devTree 2>/dev/null || echo "$HOME/PublicProjects/manyhands")"
if [ -d "$DEV_TREE/.git" ] && [ -x "$DEV_TREE/scripts/worktree.sh" ]; then
  say "🌳 worktrees (scripts/worktree.sh list):"
  sh "$DEV_TREE/scripts/worktree.sh" list 2>/dev/null | sed 's/^/   /' || say "   (list failed)"
  # #2426 — remove trees whose card is done and whose work is on main. A dry
  # run until the dev tree's `manyhands.worktreeSweep` is `live`. Never fails a deploy.
  sh "$DEV_TREE/scripts/worktree.sh" sweep --deploy 2>&1 | sed 's/^/   /' || say "   (sweep stopped; see above)"
  for d in "$(dirname "$DEV_TREE")"/*/; do
    d="${d%/}"
    [ -e "$d/.git" ] || continue
    [ "$d" = "$DEV_TREE" ] && continue
    case "$d" in "$DEV_TREE.worktrees"*) continue ;; esac
    if ! git -C "$DEV_TREE" worktree list --porcelain | grep -qx "worktree $d"; then
      say "   ⚠️ UNREGISTERED git checkout beside the repo: $d  (not the dev tree, not a worktree — what is it for?)"
    fi
  done
fi

say "✓ verifying at the running service"
i=0
until curl -fsS --max-time 3 http://127.0.0.1:3001/health >/dev/null 2>&1; do
  i=$((i + 1)); [ "$i" -gt 40 ] && die "mcp did not return within 80s"; sleep 2
done
# REST rebuilds its graph replica on boot (~4 s at today's scale and growing),
# so a single 8 s try read "did not return" on a service that was simply still
# booting (2026-09-02 17:55Z). Wait the way MCP is waited for.
i=0
# #1404 — and poll the door that costs nothing: /api/health answers from memory.
# /api/board/status walks the board; /api/checks runs every card's SPARQL and
# wedged REST for 8 min on 2026-09-17 when a seat polled it as a liveness probe.
# ⚠️ and wait for `graph.ready:true`, not for 200: health answers the instant
# the process listens, seconds before the replica is built (1.5 s warm; a
# cold boot is longer) — a 200 alone would call a board that cannot yet answer
# a graph read "back".
until curl -fsS --max-time 3 http://127.0.0.1:3141/api/health 2>/dev/null | grep -q '"ready":true'; do
  i=$((i + 1)); [ "$i" -gt 40 ] && die "rest did not return ready within 80s"; sleep 2
done

# #1847 slice 2 — RESTART WHAT THE SWAP LEFT BEHIND, under THIS deploy's lock
# (restart-stale proves the lock names us with `operation-lock.sh holds`; a free
# or foreign lock restarts nothing). It backs up before the executor, waits for
# each readiness, restarts REST only if readGate lost a slot, NEVER restarts MCP
# (it names it), and posts the before→after diff. Its exit becomes this deploy's
# exit, so "MCP still on the old tree" is not a silent success. Missing script, or
# the lock check refused: fall back to slice 1's report, which names the jobs.
RESTART_STALE_RC=0
RS_SCRIPT="$CLONE/scripts/restart-stale.mjs"
RS_SUMMARY=""
if [ -f "$RS_SCRIPT" ]; then
  RS_SUMMARY="$(mktemp -t rs-summary)"
  RESTART_STALE_FORCE_REST="$DO_REST" RESTART_STALE_SUMMARY_FILE="$RS_SUMMARY" node "$RS_SCRIPT" --serve "$SERVE" --under-lock deploy --holder "$OP_HOLDER" || RESTART_STALE_RC=$?
  [ "$RESTART_STALE_RC" = 3 ] && report_serve_cwd
  # 4 = everything restarted except MCP: ACTION NEEDED, not FAILED (the exit stays 4)
  [ "$RESTART_STALE_RC" = 4 ] && say "👉 ACTION NEEDED (not a failure): MCP is still on the old tree — restart it with: $(restart_mcp_hint) (it takes the operation lock and names any seat the restart drops, #2159; a bare launchctl kickstart checks nobody)"
else
  say "⚠️ no $RS_SCRIPT in the clone — nothing the swap left behind is restarted"
  report_serve_cwd
fi
# #2465 — the verify line reports what ACTUALLY restarted, after restart-stale (its summary), not the plan's word.
REST_ACTUAL=$DO_REST_KICKED; REST_DETAIL=""
if [ -n "$RS_SUMMARY" ] && [ -s "$RS_SUMMARY" ]; then
  REST_VIEW="$(node -e 'try{const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const m=(s.moved||[]).find(x=>x.label==="rest");if(m)console.log((m.note&&m.note.trim())?m.note.trim():"cwd was the previous release");}catch{}' "$RS_SUMMARY" 2>/dev/null || true)"
  if [ -n "$REST_VIEW" ]; then REST_ACTUAL=1; REST_DETAIL=" (restart-stale: $REST_VIEW)"; fi
fi
[ "$REST_ACTUAL" = 1 ] && [ -z "$REST_DETAIL" ] && REST_DETAIL=" (plan kickstart)"
say "   mcp 200 · rest 200 · serving $(cat "$SERVE/DEPLOYED-SHA" | cut -c1-7) · restarted: rest=$REST_ACTUAL$REST_DETAIL mcp=$DO_MCP"
[ -n "$RS_SUMMARY" ] && rm -f "$RS_SUMMARY"

# #1324 — VERIFY AT THE SEATS, NOT ONLY AT THE SERVER. Only when MCP actually
# restarted (acceptance 5: a check that fires on every deploy is one nobody
# reads). Wait a settle window for clients that reconnect on their own, then
# compare the seats table against the pre-restart snapshot and name every seat
# whose stream did not return OR whose client has made no request since the
# restart (streams=1 read healthy for twelve hours with a dead client behind
# it — lastClientRequestAt is the field that moves). It REPORTS, it does not
# block: no seat can repair another's stream (#664). The report also goes to
# the commons, because "the script printed the warning and the deployer
# relayed it" is the exact failure this card records — the humans who can run
# /mcp reconnect read the room, not the deploy log.
#   DEPLOY_SEAT_SETTLE=30   seconds to wait before the after-snapshot
#   DEPLOY_SEAT_RECHECK=300 #2157 — before NAMING a seat missing at the settle,
#                           poll every 10 s until it is back or this many seconds
#                           after the restart have passed. Measured from the MCP
#                           log (265 restarts): of the seats not back at 30 s,
#                           25/55–40/53 per seat were back by 300 s (an upper
#                           bound — the log cannot tell a self-reconnect from a
#                           human's /mcp reconnect). A false "needs a human"
#                           spends a human's attention AND teaches the room to
#                           discount the alarm. The poll runs at the END, after
#                           the release step, with the operation lock released:
#                           it only reads, so a missing seat never holds the lock.
#                           Set it to the settle value (or 0) for today's
#                           name-at-once behaviour.
SEATS_DEFERRED=""
if [ "$DO_MCP" = 1 ]; then
  SETTLE="${DEPLOY_SEAT_SETTLE:-30}"
  RECHECK="${DEPLOY_SEAT_RECHECK:-300}"
  CHECK="$CLONE/scripts/deploy-seat-check.mjs"
  if [ -z "$SEATS_BEFORE" ] || [ ! -f "$CHECK" ]; then
    say "⚠️ seat check UNMEASURED after the MCP restart (no before-snapshot or no $CHECK) — look yourself: curl -s http://127.0.0.1:3001/channel/status | jq .seats"
  else
    say "⏳ waiting ${SETTLE}s for seats to reconnect before naming who did not (#1324)"
    sleep "$SETTLE"
    SEATS_AFTER="$(mktemp -t seats-after)"
    curl -fsS --max-time 3 http://127.0.0.1:3001/channel/status >"$SEATS_AFTER" 2>/dev/null || : >"$SEATS_AFTER"
    if REPORT="$(node "$CHECK" "$SEATS_BEFORE" "$SEATS_AFTER" "$MCP_RESTART_AT" "$SETTLE")"; then
      if [ -n "$REPORT" ] && [ -n "${SEAT_DEFER_LOADED:-}" ] && [ "$RECHECK" -gt "$SETTLE" ] 2>/dev/null; then
        # #2157 — not named yet: the poll at the end decides, and only its result is posted. Until then the
        # exit path holds this report, so a run that never reaches the poll still names the seat (Ctrl-C, TERM).
        SEATS_DEFERRED=1
        seat_defer_arm "$REPORT"
        seat_defer_traps
        trap on_exit EXIT
        say "⏳ $(printf '%s\n' "$REPORT" | grep -cE '^   [^ ].* (dropped|held) ') seat(s) not back ${SETTLE}s after the MCP restart — re-checking at the end, up to ${RECHECK}s after it, before naming anyone (#2157)"
      elif [ -n "$REPORT" ]; then
        say "$REPORT"
        BODY="$(printf '%s' "$REPORT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify({author:"board",body:s})))')"
        curl -fsS --max-time 3 -X POST http://127.0.0.1:3141/api/conversations -H 'Content-Type: application/json' -d "$BODY" >/dev/null 2>&1 \
          || say "   (seat report not posted to the commons — tell the room by hand)"
      else
        say "✓ every seat that was receiving before the restart is receiving again and has spoken since (${SETTLE}s settle)"
      fi
    else
      say "⚠️ seat check UNMEASURED (deploy-seat-check exited non-zero) — look yourself: curl -s http://127.0.0.1:3001/channel/status | jq .seats"
    fi
    [ -n "$SEATS_DEFERRED" ] || rm -f "$SEATS_AFTER"
  fi
  [ -n "$SEATS_DEFERRED" ] || rm -f "$SEATS_BEFORE"
fi

# #1026 — A DEPLOY IS A RELEASE, so it gets a name and notes a downstream
# reader can open. "there's not an obvious way that I can tell that helps me
# understand what's changing. no version numbers." — the customer, 2026-08-23.
#
# Runs AFTER verification: a deploy that did not come up gets no release, and
# a release that cannot be published must not un-deploy anything, so this
# step is loud on failure and never fatal. The tag names the sha that is now
# SERVING; the notes cover prev..new from the drift tool's own commit listing
# (one walker, two callers — #1042). Date-based tag, not semver: nothing here
# has a compatibility contract and a number implying one would be a lie.
#
# ⚠️ The notes say which half of the question they answer. They are "what
# changed between two deploys"; they are not the project's evolution.
#
#   DEPLOY_RELEASE=0   skip (default: on when `gh` can see the repo)
if [ "${DEPLOY_RELEASE:-1}" != "0" ]; then
  if [ "$PREV_SHA" = "-" ]; then
    say "📦 release: SKIPPED — previous served sha unknown, so there is no range to describe (first deploy on this serve dir?)"
  elif ! gh auth status >/dev/null 2>&1; then
    say "📦 release: SKIPPED — gh is not authenticated; tag and notes not published. Publish later with:"
    say "     node $CLONE/tools/release-notes.mjs --repo $CLONE --from $PREV_SHA --to $NEW_SHA --tag \$(node $CLONE/tools/release-notes.mjs --repo $CLONE --next-tag)"
  else
    git -C "$CLONE" fetch --tags -q origin 2>/dev/null || true
    TAG="$(node "$CLONE/tools/release-notes.mjs" --repo "$CLONE" --next-tag)" || TAG=""
    NOTES="$(mktemp -t relnotes)"
    if [ -n "$TAG" ] && node "$CLONE/tools/release-notes.mjs" --repo "$CLONE" --from "$PREV_SHA" --to "$NEW_SHA" --tag "$TAG" > "$NOTES" 2>/dev/null; then
      if git -C "$CLONE" tag -a --cleanup=verbatim "$TAG" -F "$NOTES" "$NEW_SHA" 2>/dev/null \
         && git -C "$CLONE" push -q origin "refs/tags/$TAG" 2>"$NOTES.err" \
         && gh release create "$TAG" --repo "$(git -C "$CLONE" remote get-url origin)" --title "$TAG" --notes-file "$NOTES" >/dev/null 2>&1; then
        say "📦 release: $TAG published — $(grep -c '^- ' "$NOTES") line(s) · https://github.com/$(git -C "$CLONE" remote get-url origin | sed -E 's#.*github.com[:/]##; s#\.git$##')/releases/tag/$TAG"
      else
        say "⚠️ release: $TAG NOT PUBLISHED (tag, push or gh release failed). Production is serving $(printf '%s' "$NEW_SHA" | cut -c1-7) regardless. Publish by hand:"
        [ -s "$NOTES.err" ] && sed "s/^/       │ /" "$NOTES.err" | head -20
        # A local tag with no remote is a phantom the next --next-tag would step
        # over, minting v….2 for a release that never existed. Remove it.
        git -C "$CLONE" tag -d "$TAG" >/dev/null 2>&1 || true
        say "     node $CLONE/tools/release-notes.mjs --repo $CLONE --from $PREV_SHA --to $NEW_SHA --tag $TAG > /tmp/$TAG.md"
        say "     git -C $CLONE tag -f -a --cleanup=verbatim $TAG -F /tmp/$TAG.md $NEW_SHA && git -C $CLONE push -f origin refs/tags/$TAG"
        say "     gh release create $TAG --title $TAG --notes-file /tmp/$TAG.md"
      fi
    else
      say "⚠️ release: notes could not be generated for $(printf '%s' "$PREV_SHA" | cut -c1-7)..$(printf '%s' "$NEW_SHA" | cut -c1-7) — NOT PUBLISHED; production unaffected"
    fi
    rm -f "$NOTES" "$NOTES.err"
  fi
fi

# #2157 — THE DEFERRED SEAT RE-CHECK. Everything that restarts or writes is done,
# so the operation lock is released first: the poll only reads /channel/status,
# and a seat that never returns must not hold the lock for the whole window.
if [ -n "$SEATS_DEFERRED" ]; then
  if [ -n "${OP_LOCK_HELD:-}" ]; then
    sh "$OP_LOCK" release deploy "$OP_HOLDER" 2>/dev/null || true
    OP_LOCK_HELD=""   # the EXIT trap stays: it still owes the held seat report if the wait is interrupted
  fi
  say "⏳ re-checking seats until every one is back or ${RECHECK}s after the MCP restart (#2157) — the operation lock is released"
  if REPORT="$(node "$CHECK" recheck "$SEATS_BEFORE" "$SEATS_AFTER" "$MCP_RESTART_AT" http://127.0.0.1:3001/channel/status "$RECHECK" 10)"; then
    seat_defer_disarm
    if [ -n "$REPORT" ]; then
      say "$REPORT"
      seat_post "$REPORT" || say "   (seat report not posted to the commons — tell the room by hand)"
    fi
  else
    # the held first-check report stays armed: the exit path posts it, marked not re-checked
    say "⚠️ seat re-check UNMEASURED (deploy-seat-check recheck exited non-zero) — look yourself: curl -s http://127.0.0.1:3001/channel/status | jq .seats"
  fi
  rm -f "$SEATS_BEFORE" "$SEATS_AFTER"
fi

# #1847 slice 2 — the deploy is not clean while a job is still on the old tree
exit "$RESTART_STALE_RC"
