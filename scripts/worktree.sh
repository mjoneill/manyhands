#!/bin/sh
# #877 — the ONE way to make, list and retire a build worktree.
#
# Every seat builds in her own worktree; the shared dev checkout stays on main
# and refuses seat commits (.githooks/pre-commit). Worktrees live in exactly
# one place, BESIDE the repo and named for it, so no tree-walker inside the
# repo ever sees them and nobody has to remember where to look:
#
#     ~/PublicProjects/manyhands.worktrees/<card>-<slug>/
#
# `list` answers "what is this directory and what is it for" from git and the
# board — card, title, holder, branch, age, dirty — never from memory. A
# worktree whose card has no claim is either abandoned or undeclared, and the
# deploy script flags it daily (scripts/deploy.sh, #877).
#
#   scripts/worktree.sh new  <card> [slug]   create <home>/<card>-<slug> on branch card/<card>-<slug>
#   scripts/worktree.sh done <card>          remove it and prune the registry (refuses if dirty)
#   scripts/worktree.sh done --path <dir>    the same, for exactly that worktree folder (#2425)
#   scripts/worktree.sh adopt <path> <card> [slug]   move a worktree from OUTSIDE the home into it, re-linking node_modules
#   scripts/worktree.sh list                 every worktree on this machine, explained
#   scripts/worktree.sh sweep [--dry-run|--deploy]  remove trees whose card is done and work is on main (#2426)
#   scripts/worktree.sh executor <dir>       link a tree's graph-executor/.venv to the host's venv (#2458)
#   scripts/worktree.sh home                 print the home directory
set -eu
REPO=$(cd "$(dirname "$0")/.." && git rev-parse --path-format=absolute --git-common-dir | sed 's|/\.git$||')
HOME_DIR="${MANYHANDS_WORKTREES:-$(dirname "$REPO")/$(basename "$REPO").worktrees}"
BOARD="${SCRUM_BOARD_URL:-http://localhost:3141}"
say() { printf '%s\n' "$*"; }
die() { printf '⛔ %s\n' "$*" >&2; exit 1; }

# #2458 — link <tree>/graph-executor/.venv to the host's graph-executor venv, so executor-backed test rows RUN in a
# worktree instead of skipping ("skipped locally, ran on CI": 40 surprise failures on 2026-12-19). The python is
# resolved as the leak check resolves it (scripts/leak-check-push.mjs, #2436): GRAPH_EXECUTOR_PYTHON, then the local
# git config key manyhands.graphExecutorPython. The link names the venv ROOT, the python's grandparent, because the
# tests look for graph-executor/.venv/bin/python. With no usable python it WARNS and links nothing: never silent.
link_executor() {
  tree=$1
  [ -d "$tree/graph-executor" ] || return 0
  if [ -e "$tree/graph-executor/.venv" ] || [ -L "$tree/graph-executor/.venv" ]; then
    say "  graph executor: $tree/graph-executor/.venv already there"; return 0
  fi
  py="${GRAPH_EXECUTOR_PYTHON:-}"; from=GRAPH_EXECUTOR_PYTHON
  if [ -z "$py" ]; then py=$(git -C "$REPO" config --get manyhands.graphExecutorPython 2>/dev/null || true); from=manyhands.graphExecutorPython; fi
  if [ -z "$py" ]; then
    say "⚠️  no graph executor named on this host: every executor-backed test row will SKIP in this tree, and only CI will run it."
    say "   fix: git -C $REPO config manyhands.graphExecutorPython <venv>/bin/python   then: scripts/worktree.sh executor $tree"
    return 0
  fi
  if [ ! -f "$py" ]; then
    say "⚠️  $from names $py, which does not exist: executor-backed rows will SKIP in this tree. Nothing linked."
    return 0
  fi
  root=$(dirname "$(dirname "$py")")
  ln -s "$root" "$tree/graph-executor/.venv"
  say "  graph executor: linked graph-executor/.venv -> $root  (from $from)"
}

# #2543 — link <tree>/node_modules to the package copy for the tree's OWN lockfile (scripts/deps-link.mjs). When there is
# no copy yet, or the tree predates the store, it says so and falls back to the primary checkout's node_modules, as
# before, so the tree still resolves; the runner then names the fix if that tree doesn't match.
link_deps() {
  tree=$1
  if [ -f "$tree/package-lock.json" ] && [ -f "$tree/scripts/deps-link.mjs" ] && [ -f "$tree/core/deps-store.mjs" ]; then
    if out=$(node "$tree/scripts/deps-link.mjs" "$tree" 2>&1); then say "  node_modules: $out (#2543)"; return 0; fi
    say "  ⚠️ $out"
    say "  for now linking the primary checkout's node_modules, which may not match this lockfile"
  fi
  if [ -d "$REPO/node_modules" ]; then ln -s "$REPO/node_modules" "$tree/node_modules"; fi
}

card_line() {   # <shortId> → "title · column · holder" from the board; says so when it cannot
  json=$(curl -fsS --max-time 3 "$BOARD/api/cards/$1" 2>/dev/null) || { echo "(board unreachable)"; return 0; }
  printf '%s' "$json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const c=JSON.parse(s);console.log(`${(c.title||"").slice(0,60)} · ${c.column||"?"} · ${c.claimedBy?("held by "+c.claimedBy):"UNCLAIMED"}`)}catch{console.log("(no such card)")}})'
}

# #2424 — every card `list` might name, read ONCE: "<shortId>\t<column>\t<card_line text>"
# per card, paged through GET /api/cards at its 500 ceiling (ascending shortId;
# `before` is exclusive). `list` used to call card_line per tree, and one
# GET /api/cards/:id costs ~0.28 s on prod, so 542 trees held a deploy's
# inventory for minutes. Prints nothing and exits 1 when the board can't be
# read in full: a partial table would call real cards "(no such card)".
card_table() {
  node -e '
    const base = process.argv[1];
    const line = (c) => `${(c.title||"").slice(0,60)} · ${c.column||"?"} · ${c.claimedBy?("held by "+c.claimedBy):"UNCLAIMED"}`;
    (async () => {
      const out = []; let before = "";
      for (;;) {
        const r = await fetch(`${base}/api/cards?fields=shortId,title,column,claimedBy&limit=500${before && "&before=" + before}`, { signal: AbortSignal.timeout(5000) });
        if (!r.ok) process.exit(1);
        const { cards, cardsTotal } = await r.json();
        for (const c of cards) out.push(`${c.shortId}\t${c.column||"?"}\t${line(c)}`);
        if (!cards.length || out.length >= cardsTotal) break;
        before = String(cards[0].shortId);
      }
      process.stdout.write(out.join("\n") + "\n");
    })().catch(() => process.exit(1));
  ' "$BOARD" 2>/dev/null
}

# #1264 — node's own algorithm, as the question the report should have asked:
# walk up from the tree looking for a node_modules that EXISTS. `-e` follows
# symlinks, so a dangling link at the tree root is not a resolution and the walk
# correctly continues past it. No package name is named on purpose — naming one
# would tie this diagnostic to a dependency list that changes for other reasons.
resolves_node_modules() {
  d=$1
  while [ -n "$d" ] && [ "$d" != "/" ]; do
    [ -e "$d/node_modules" ] && return 0
    d=$(dirname "$d")
  done
  [ -e "/node_modules" ]
}

case "${1:-}" in
  home) say "$HOME_DIR" ;;
  new)
    card="${2:-}"; [ -n "$card" ] || die "usage: worktree.sh new <card> [slug]"
    case "$card" in ''|*[!0-9]*) die "card must be a number: got '$card'" ;; esac
    slug="${3:-work}"; slug=$(printf '%s' "$slug" | tr -c 'A-Za-z0-9-\n' '-' | tr -s '-' | sed 's/^-//;s/-$//')
    name="$card-$slug"; dest="$HOME_DIR/$name"; branch="card/$name"
    [ ! -e "$dest" ] || die "$dest already exists — 'worktree.sh list' to see it, 'worktree.sh done $card' to retire it"
    mkdir -p "$HOME_DIR"
    if git -C "$REPO" show-ref --verify --quiet "refs/heads/$branch"; then
      git -C "$REPO" worktree add "$dest" "$branch"
    else
      # Cut from ORIGIN's main, not the dev checkout's. Seats push from
      # worktrees and nobody pulls the dev tree, so its `main` goes stale by
      # every push made since — a fix worktree cut from it patched the wrong
      # tree on 2026-09-13 (#877). If the fetch fails the local ref is the
      # fallback, and the line below says which one it was.
      base=main
      if git -C "$REPO" fetch -q origin main 2>/dev/null; then base=origin/main; else say "⚠️ could not fetch origin — cutting from LOCAL main, which may be stale"; fi
      git -C "$REPO" worktree add -b "$branch" "$dest" "$base"
    fi
    link_deps "$dest"
    say "✓ $dest  on $branch  (from ${base:-$branch} @ $(git -C "$dest" rev-parse --short HEAD))"
    link_executor "$dest"
    say "  card: $(card_line "$card")"
    # The push gate clones by BRANCH NAME to build its snapshot, so `HEAD:main`
    # is refused with "Remote branch HEAD not found" — name the branch.
    say "  build here; push with: git -C $dest push origin $branch:main   (after CI, through the gate)"
    say "  retire with: scripts/worktree.sh done $card" ;;
  done)
    # #2425 — `done --path <dir>` names the tree itself. `done <card>` takes the
    # FIRST <home>/<card>-* folder, so with two trees for one card it can take
    # the wrong one, and a folder with no card prefix can't be named at all.
    if [ "${2:-}" = "--path" ]; then
      [ -n "${3:-}" ] || die "usage: worktree.sh done --path <dir>"
      found=$(cd "$3" 2>/dev/null && pwd -P) || die "no such directory: $3"
      [ "$found" != "$REPO" ] || die "$found is the primary checkout — never removed"
      git -C "$REPO" worktree list --porcelain | grep -qx "worktree $found" \
        || die "$found is not a registered worktree of $REPO — not removing"
      tag=$(basename "$found")
    else
      card="${2:-}"; [ -n "$card" ] || die "usage: worktree.sh done <card> | done --path <dir>"
      found=""
      for d in "$HOME_DIR"/"$card"-*; do [ -d "$d" ] && found="$d" && break; done
      [ -n "$found" ] || die "no worktree for card $card under $HOME_DIR"
      tag="$card"
    fi
    # The branch, read from the registry before the tree goes (it is kept).
    br=$(git -C "$REPO" worktree list --porcelain | awk -v w="worktree $found" '
      $0==w{f=1; next} f&&/^branch /{b=substr($0,8); sub("^refs/heads/","",b); print b; exit} f&&/^$/{exit}')
    # #2430 — an unreadable tree (broken .git link) prints NO porcelain, so this
    # check reads it as clean. That is safe only because `git worktree remove`
    # then refuses it ("is not a .git file"), measured 2026-12-19 with an
    # uncommitted file inside, which survived. Keep that backstop in mind before
    # replacing `worktree remove` below with anything that just deletes.
    dirty=$(git -C "$found" status --porcelain 2>/dev/null | grep -v '^?? node_modules' || true)
    if [ -n "$dirty" ]; then
      say "⛔ $found has uncommitted work — not removing:"; printf '%s\n' "$dirty" | sed 's/^/     /'
      say "   commit it, or save it: git -C $found diff > ~/wip-$tag-$(date -u +%Y%m%dT%H%M%SZ).patch"; exit 1
    fi
    # #2425 — only a LINK is unlinked here. A tree that ran its own `npm ci`
    # holds a real node_modules directory, `rm -f` fails on a directory, and
    # under `set -e` that stopped `done` before it removed anything. A real
    # directory is gitignored residue, which the --force remove below deletes.
    [ -L "$found/node_modules" ] && rm -f "$found/node_modules"
    # #2458 — the venv link points at the HOST's venv: unlink it, so nothing below can reach through it
    [ -L "$found/graph-executor/.venv" ] && rm -f "$found/graph-executor/.venv"
    # The suite leaves READ-ONLY export dirs inside the tree (.scratch-tests/
    # deploy-*/serve, locked by the deploy-drift fixture), and `worktree remove`
    # dies on them with "Permission denied" after unregistering nothing. Unlock
    # first: this tree is clean (checked above) and about to be deleted.
    # DIRECTORIES only: touching file modes flips the executable bit on tracked
    # files and git then reads the clean tree as modified. --force is safe here
    # and only here: our own porcelain check above already refused any real
    # uncommitted work, so what --force deletes is gitignored residue.
    find "$found" -type d -exec chmod u+rwx {} + 2>/dev/null || true
    git -C "$REPO" worktree remove --force "$found"
    git -C "$REPO" worktree prune
    say "✓ removed $found (branch kept: ${br:-none, it was detached})" ;;
  adopt)
    src="${2:-}"; card="${3:-}"; [ -n "$src" ] && [ -n "$card" ] || die "usage: worktree.sh adopt <path> <card> [slug]"
    case "$card" in ''|*[!0-9]*) die "card must be a number: got '$card'" ;; esac
    src=$(cd "$src" 2>/dev/null && pwd -P) || die "no such directory: $2"
    git -C "$REPO" worktree list --porcelain | grep -qx "worktree $src" || die "$src is not a registered worktree of $REPO"
    slug="${4:-work}"; slug=$(printf '%s' "$slug" | tr -c 'A-Za-z0-9-\n' '-' | tr -s '-' | sed 's/^-//;s/-$//')
    dest="$HOME_DIR/$card-$slug"
    [ ! -e "$dest" ] || die "$dest already exists"
    mkdir -p "$HOME_DIR"
    # A RELATIVE node_modules link breaks the moment the tree changes depth
    # (../manyhands/node_modules resolved at sibling depth, not one level down);
    # the symptom is a suite that ERRORS on every import and reads as failing.
    # Drop it before the move and re-link absolute after.
    [ -L "$src/node_modules" ] && rm -f "$src/node_modules"
    git -C "$REPO" worktree move "$src" "$dest"
    link_deps "$dest"
    say "✓ moved $src → $dest  [$(git -C "$dest" branch --show-current)]"
    say "  node_modules → $(readlink "$dest/node_modules")" ;;
  list)
    now=$(date +%s)
    table=$(mktemp "${TMPDIR:-/tmp}/wt-cards.XXXXXX")
    board_ok=1; card_table > "$table" || board_ok=0
    # #2424 — `git status` is the one per-tree cost left (~20 ms each, ~11 s at
    # 541 trees), so it runs 8 at a time into "<path>\t<dirty count>" and the
    # loop below only looks the answer up. Each line is one short printf, so
    # parallel writers can't interleave inside a line.
    dirt=$(mktemp "${TMPDIR:-/tmp}/wt-dirty.XXXXXX"); rows=$(mktemp "${TMPDIR:-/tmp}/wt-rows.XXXXXX")
    trap 'rm -f "$table" "$dirt" "$rows"' EXIT
    git -C "$REPO" worktree list --porcelain | awk '/^worktree /{print substr($0,10)}' | tr '\n' '\0' |
      xargs -0 -P 8 -n 1 sh -c 'if git -C "$1" rev-parse --is-inside-work-tree >/dev/null 2>&1; then n=$(git -C "$1" status --porcelain 2>/dev/null | grep -vc "^?? node_modules" || true); else n="?"; fi; printf "%s\t%s\n" "$1" "$n"' _ > "$dirt"
    # #2424 — each tree's branch comes from the same porcelain listing, not from
    # a `git branch` per tree: "<path>\t<branch>", "(detached)" when detached.
    tab=$(printf '\t')
    git -C "$REPO" worktree list --porcelain | awk '
      /^worktree /{ if (p != "") print p "\t" b; p = substr($0, 10); b = "" }
      /^branch /{ b = substr($0, 8); sub("^refs/heads/", "", b) }
      /^detached$/{ b = "(detached)" }
      END{ if (p != "") print p "\t" b }' | while IFS="$tab" read -r wt br; do
      [ "$wt" = "$REPO" ] && { say "PRIMARY  $wt  [$br]  (the shared dev checkout — seats do not commit here)"; continue; }
      card=$(printf '%s' "$br" | sed -n 's|^card/\([0-9][0-9]*\)-.*|\1|p')
      # mtime portably: GNU stat first (-c fails loudly on BSD), then BSD.
      # BSD-first is wrong: GNU `stat -f` means FILESYSTEM and exits 0.
      mt=$(stat -c %Y "$wt" 2>/dev/null || stat -f %m "$wt" 2>/dev/null || echo "$now")
      age=$(( (now - mt) / 86400 ))
      dirty=$(awk -F'\t' -v w="$wt" '$1==w{print $2; exit}' "$dirt")
      case "$wt" in "$HOME_DIR"/*) where="home" ;; *) where="⚠️ OUTSIDE HOME" ;; esac
      # -e follows the link: a dangling symlink means every import errors and the
      # suite reads as FAILING for a reason that has nothing to do with the code.
      #
      # ⛔ #1264 — BUT THE ABSENCE OF `$wt/node_modules` IS NOT THAT. This was a
      # filesystem test at ONE path printing a claim about node's RESOLUTION, and
      # node walks UP: a worktree nested inside the repo resolves the repo's copy
      # without owning one. Measured on the two trees this line flagged —
      # `require.resolve('oxigraph')` returned the repo's copy and `node --test`
      # passed 7/7 in the tree the report said would ERROR.
      #
      # ⚠️ And it was only ever wrong about hand-made trees, which are the only
      # ones it flags: `new` (:47) symlinks node_modules into every tree IT makes,
      # and those are SIBLINGS of the repo where walking up genuinely misses. So
      # path-exists and resolution agreed for every tree the script owns, and the
      # check had never been wrong about one.
      #
      # ⇒ The false alarm is the expensive direction. Its own words — "suite would
      # ERROR, not fail" — name the failure a reader is right to fear, so believing
      # it means abandoning a control arm that works, and that looks like diligence.
      nm=""; resolves_node_modules "$wt" || nm="  ⚠️ node_modules does not resolve (suite would ERROR, not fail)"
      [ "$dirty" = "?" ] && nm="$nm  ⚠️ git can't read this tree: its state is unknown, not clean (#2430)"
      if [ -z "$card" ]; then info="⚠️ NO CARD in branch name"
      elif [ "$board_ok" = 0 ]; then info="(board unreachable)"
      else info=$(awk -F'\t' -v c="$card" '$1==c{print $3; f=1; exit} END{if(!f) print "(no such card)"}' "$table"); fi
      say "$where  $wt  [$br]  ${age}d  dirty:$dirty  #$card $info$nm"
      printf 'TREE\t%s\n' "$card" >&3
    done 3>>"$rows" > "$rows.out"
    # #2424 — the row list fired on every deploy and nobody read 543 rows, so one
    # line on top says the size against a ceiling (the PO's call: 60 for now,
    # lowered once #2192's prune shows what is kept). Disclosure only.
    ceiling="${WORKTREE_CEILING:-60}"
    n=$(grep -c '^TREE' "$rows" || true)
    if [ "$board_ok" = 1 ]; then
      ndone=$(awk -F'\t' 'NR==FNR{col[$1]=$2; next} $1=="TREE" && ($2 in col) && col[$2]=="done"{k++} END{print k+0}' "$table" "$rows")
    else ndone="?"; fi
    over=""; [ "$n" -gt "$ceiling" ] && over=" ⚠️ over by $((n - ceiling))"
    say "🌳 $n worktrees · $ndone on done cards · ceiling $ceiling$over"
    cat "$rows.out"; rm -f "$rows.out" ;;
  sweep)
    # #2426 — worktrees outlived their cards (545 registered on 2026-12-19, 170
    # on done cards), because the inventory only DISCLOSED them. A tree is
    # removed only when ALL hold, and every other tree is listed, never touched:
    #   · its card, read from its BRANCH (card/N-…), is done on the board;
    #   · it is not locked (`git worktree lock` is an owner's explicit keep);
    #   · it is clean (the same porcelain test `done` uses);
    #   · it is landed: `git cherry origin/main HEAD` prints no `+`, so a
    #     landing that was rebased on push still counts. A stale origin/main
    #     errs safe: an unseen landing reads as unlanded and the tree is kept.
    # Removal goes through `done --path`, one tree at a time, and the FIRST
    # refusal stops the run: no other route, no retry.
    # --deploy is what deploy.sh runs: a dry run until this repo's switch says
    # live. The switch is git config, not an env var, so it holds for every
    # seat that deploys, and turning it on is one visible act (#2192's DONE WHEN).
    dry=0; deploy=0
    case "${2:-}" in
      --dry-run) dry=1 ;;
      --deploy) deploy=1; [ "$(git -C "$REPO" config --get manyhands.worktreeSweep 2>/dev/null)" = live ] || dry=1 ;;
      "") ;;
      *) say "usage: worktree.sh sweep [--dry-run | --deploy]"; exit 2 ;;
    esac
    table=$(mktemp "${TMPDIR:-/tmp}/wt-cards.XXXXXX"); trees=$(mktemp "${TMPDIR:-/tmp}/wt-trees.XXXXXX")
    trap 'rm -f "$table" "$trees"' EXIT
    card_table > "$table" || { say "⛔ board unreachable — card columns can't be read, so nothing removed"; exit 1; }
    git -C "$REPO" worktree list --porcelain | awk '
      function out() { if (p != "") print p "\t" b "\t" l }
      /^worktree /{ out(); p = substr($0, 10); b = ""; l = "" }
      /^branch /{ b = substr($0, 8); sub("^refs/heads/", "", b) }
      /^locked/{ l = "locked" }
      END{ out() }' > "$trees"
    # #2431 — "<resolved target>\t<linker>" for every registered tree whose
    # node_modules is a symlink that still resolves. A tree something links
    # INTO is kept: removing it leaves the linker dangling, and the linker's
    # next suite ERRORs as if its code broke. `new` links only to the primary,
    # so this shape comes from hand-made links.
    inbound=$(mktemp "${TMPDIR:-/tmp}/wt-links.XXXXXX")
    trap 'rm -f "$table" "$trees" "$inbound"' EXIT
    cut -f1 "$trees" | while IFS= read -r w; do
      [ -L "$w/node_modules" ] || continue
      t=$(cd "$w/node_modules" 2>/dev/null && pwd -P) || continue
      printf '%s\t%s\n' "$t" "$w"
    done > "$inbound"
    tab=$(printf '\t'); eligible=0; removed=0; stopped=0
    # Counted up front, so a run that stops early still says "of <all of them>".
    total=$(awk -F'\t' -v r="$REPO" '$1 != r' "$trees" | wc -l | tr -d ' ')
    while IFS="$tab" read -r wt br lk; do
      [ "$wt" = "$REPO" ] && continue
      card=$(printf '%s' "$br" | sed -n 's|^card/\([0-9][0-9]*\)-.*|\1|p')
      why=""
      if [ -z "$card" ]; then why="no card in its branch name"
      elif [ -n "$lk" ]; then why="locked (its owner's keep)"
      else
        col=$(awk -F'\t' -v c="$card" '$1==c{print $2; exit}' "$table")
        real=$(cd "$wt" 2>/dev/null && pwd -P)
        linker=$(awk -F'\t' -v r="$real/" -v me="$wt" 'index($1 "/", r) == 1 && $2 != me { print $2; exit }' "$inbound")
        if [ "$col" != "done" ]; then why="card #$card is ${col:-not on the board}"
        elif [ -n "$linker" ]; then why="linked into by $linker (its node_modules resolves inside this tree)"
        # An unreadable tree is UNKNOWN, never clean: porcelain prints nothing
        # when git fails, which reads exactly like "no changes" (#2430).
        elif ! git -C "$wt" rev-parse --is-inside-work-tree >/dev/null 2>&1; then why="git can't read this tree (state unknown)"
        else
          n=$(git -C "$wt" status --porcelain 2>/dev/null | grep -vc '^?? node_modules' || true)
          if [ "${n:-0}" -gt 0 ]; then why="$n uncommitted change(s)"
          elif ! plus=$(git -C "$wt" cherry origin/main HEAD 2>/dev/null); then why="landing can't be checked (no origin/main)"
          elif printf '%s\n' "$plus" | grep -q '^+'; then why="not landed ($(printf '%s\n' "$plus" | grep -c '^+') commit(s) not on main)"
          fi
        fi
      fi
      if [ -n "$why" ]; then say "keep          $wt  — $why"; continue; fi
      eligible=$((eligible + 1))
      if [ "$dry" = 1 ]; then say "would remove  $wt  (#$card done, clean, landed)"; continue; fi
      if res=$(sh "$0" done --path "$wt" 2>&1); then
        removed=$((removed + 1)); say "$res"
      else
        say "⛔ stopped at $wt — this command was refused, and the run stops here:"
        say "     sh $0 done --path $wt"
        printf '%s\n' "$res" | sed 's/^/     /'
        stopped=1; break
      fi
    done < "$trees"
    if [ "$dry" = 1 ]; then say "🧹 dry run: would remove $eligible of $total (nothing touched)"
      [ "$deploy" = 1 ] && say "   sweeping is off for deploys; to turn it on: git -C $REPO config manyhands.worktreeSweep live"
    else say "🧹 removed $removed of $total"; fi
    [ "$stopped" = 0 ] || exit 1 ;;
  executor)
    [ -n "${2:-}" ] || die "usage: worktree.sh executor <dir>"
    t=$(cd "$2" 2>/dev/null && pwd -P) || die "no such directory: $2"
    link_executor "$t" ;;
  *) sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
