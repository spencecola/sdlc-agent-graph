#!/usr/bin/env bash
# One unattended run of the build loop (docs/loop.md). A scheduler (cron, launchd, systemd) calls
# this; so does `sdlc approve` / the served board when the human's move gives the loop work.
# Install the schedule by hand, never from an agent.
#
#   SDLC_ROOT=/path/to/project /path/to/sdlc-agent-graph/scripts/sdlc-loop.sh
#
# It refuses to start rather than guess: no loop worktree, uncommitted changes there, or a main
# branch it cannot merge cleanly all stop the run with a line in the log.
set -euo pipefail
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

# Absolute: the run cd's into the loop worktree, and a relaunch by a relative $0 from there once ran
# the worktree's own older copy, which looked for the worktree inside itself.
SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
PKG="$(cd "$(dirname "$SELF")/.." && pwd)"
ROOT="$(cd "${SDLC_ROOT:-$PWD}" && pwd)"
export SDLC_ROOT="$ROOT"
cd "$ROOT"
cfg() { node "$PKG/bin/sdlc.mjs" config "$1"; }

LOOP="$(node -e 'const p=require("path");console.log(p.resolve(process.argv[1],process.argv[2]))' "$ROOT" "$(cfg loop.worktree)")"
LOGS="$(node -e 'const p=require("path");console.log(p.resolve(process.argv[1],process.argv[2]))' "$ROOT" "$(cfg loop.stateDir)")"
BRANCH="$(cfg loop.branch)"
MAIN="$(cfg loop.mainBranch)"
TODAY="$(date +%F)"
mkdir -p "$LOGS"
exec >>"$LOGS/$TODAY.log" 2>&1
echo "── $(date) ──"

# One run at a time. The human sending a card to In progress or Ready asks for a run (core.mjs
# writes $LOGS/rerun, then starts this script); if one is already going, this one stops and the one
# that is going runs again when it finishes. The lock holds the pid, so a run that was killed does
# not hold it forever.
LOCK="$LOGS/run.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  if kill -0 "$(cat "$LOCK/pid" 2>/dev/null)" 2>/dev/null; then echo "a run is already going; it runs again when it finishes"; exit 0; fi
  echo "a stale lock from a run that is gone; taking it"; rm -rf "$LOCK"; mkdir "$LOCK"
fi
echo $$ >"$LOCK/pid"
# Released before looking for a request, so a request made during the run is never lost: either the
# requester found the lock free and started its own run, or the request is seen here.
trap 'rm -rf "$LOCK"; if [ -e "$LOGS/rerun" ]; then echo "a run was asked for during this one; starting another"; nohup "$SELF" >/dev/null 2>&1 & fi' EXIT
rm -f "$LOGS/rerun"

[ -d "$LOOP" ] || { echo "no loop worktree: sdlc init-loop --base $MAIN --install"; exit 1; }
cd "$LOOP"
echo "node $(node --version)"
[ -z "$(git status --porcelain)" ] || { echo "the loop worktree has uncommitted changes; a person looks first"; exit 1; }
[ "$(git rev-parse --abbrev-ref HEAD)" = "$BRANCH" ] || { echo "the loop worktree is not on $BRANCH"; exit 1; }

# Pick up what the human merged. A fast-forward when the loop's work is already in main; a merge when
# it is not; a conflict stops the run.
git merge --ff-only -q "$MAIN" 2>/dev/null || git merge --no-edit -q "$MAIN" || { git merge --abort; echo "$MAIN does not merge cleanly into $BRANCH"; exit 1; }

# The loop's own environment (loop.env): the prepare commands, the gates and every agent step run in
# it, over this shell's, so the loop never uses a developer's database by accident.
eval "$(node "$PKG/bin/sdlc.mjs" loop-env)"

# The project's own preparation (the loop's own test stack, a build). Refinement needs none of it,
# so a failure only means a build's gates fail and say why.
while IFS= read -r step; do
  [ -n "$step" ] || continue
  echo "prepare: $step"
  bash -c "$step" || echo "prepare failed: $step (refinement runs; a build's gates may fail)"
done < <(cfg loop.prepare)

# The Jira sync (docs/jira.md), when the config asks for a pass around each run: before, so the run
# sees what changed in Jira; after, so Jira sees what the run did. A failed pass is logged, not fatal.
jira_pass() {
  if [ "$(cfg jira.enabled)" = "true" ] && [ "$(cfg jira.syncAroundRun)" = "true" ]; then
    SDLC_JIRA_IN_RUN=1 SDLC_NO_RUN="$1" node "$PKG/bin/sdlc.mjs" jira sync || echo "jira sync failed (exit $?)"
  fi
}
# Before the run, a gate given in Jira needs no new run: this one picks it up.
jira_pass 1

node "$PKG/bin/sdlc.mjs" run --today "$TODAY" --dir "$LOOP" && status=0 || status=$?
jira_pass 0

# A story that reached Demo waits on the human; if the next one is Ready to start, run again for it.
# Only a new start, never a story already in flight, so a story that cannot progress does not loop.
if [ "$status" = 0 ] && node "$PKG/bin/sdlc.mjs" next | grep -q '"state": "ready"'; then
  echo "the next Ready story can start; running again"; touch "$LOGS/rerun"
fi
echo "exit $status"
exit "$status"
