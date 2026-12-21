#!/usr/bin/env bash
# arena/scripts/maintenance.sh
# Nightly 10:00 UTC maintenance wrapper invoked by `ai.pkmn.maintenance.plist`:
#   1. Acquires `/opt/arena/state/maintenance.lock` (PID-checked) so `ai.pkmn.arena` holds off
#      starting new matches while sending idle heartbeats.
#   2. Waits for any in-flight match (`/opt/arena/state/match.lock`) to finish cleanly.
#   3. Runs `archive.sh` (SQLite backup, monthly tar rollup, GCS rsync).
#   4. Runs a non-fatal macOS `softwareupdate --list` check and stashes the result in
#      `/opt/arena/state/updates-status.json` so `softwareupdated` never wakes mid-match.
set -euo pipefail

export PATH="/opt/arena/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

if [[ -f /opt/arena/repo/.env ]]; then
  set -a
  # shellcheck disable=SC1091
  source /opt/arena/repo/.env
  set +a
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE_DIR="/opt/arena/state"
MAINT_LOCK="${STATE_DIR}/maintenance.lock"
MATCH_LOCK="${STATE_DIR}/match.lock"
DEPLOY_LOCK="${STATE_DIR}/deploy.lock"
UPDATES_FILE="${STATE_DIR}/updates-status.json"
MAX_WAIT_SECONDS=900
CHILD_PID=""

umask 077
mkdir -p "$STATE_DIR"

pid_alive() {
  local pid="$1"
  [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null
}

release_maint_lock() {
  if [[ -f "$MAINT_LOCK" ]]; then
    local owner=""
    owner="$(cat "$MAINT_LOCK" 2>/dev/null || true)"
    if [[ "$owner" == "$$" ]]; then
      rm -f "$MAINT_LOCK"
    fi
  fi
}

acquire_maint_lock() {
  printf '%s\n' "$$" > "${MAINT_LOCK}.tmp.$$"
  mv -f "${MAINT_LOCK}.tmp.$$" "$MAINT_LOCK"
}

cleanup() {
  if [[ -n "$CHILD_PID" ]] && pid_alive "$CHILD_PID"; then
    kill -TERM "$CHILD_PID" 2>/dev/null || true
  fi
  release_maint_lock
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

# Signal `ai.pkmn.arena` to pause scheduling new matches until this maintenance window finishes.
acquire_maint_lock

# Wait for any in-flight match or deploy to finish (clearing stale locks whose PID is gone).
# Yield `maintenance.lock` while a live `deploy.lock` is present so `deploy.sh` (which waits on
# `maintenance.lock`) cannot AB-BA deadlock; `deploy.lock` itself keeps scheduling paused.
WAITED=0
while true; do
  BLOCKER=""
  BLOCKER_PID=""
  if [[ -f "$MATCH_LOCK" ]]; then
    MATCH_PID="$(cat "$MATCH_LOCK" 2>/dev/null || true)"
    if pid_alive "$MATCH_PID"; then
      BLOCKER="match.lock"
      BLOCKER_PID="$MATCH_PID"
    else
      rm -f "$MATCH_LOCK"
    fi
  fi
  if [[ -z "$BLOCKER" && -f "$DEPLOY_LOCK" ]]; then
    DEPLOY_PID="$(cat "$DEPLOY_LOCK" 2>/dev/null || true)"
    if pid_alive "$DEPLOY_PID"; then
      release_maint_lock
      BLOCKER="deploy.lock"
      BLOCKER_PID="$DEPLOY_PID"
    else
      rm -f "$DEPLOY_LOCK"
    fi
  fi
  if [[ -z "$BLOCKER" ]]; then
    if [[ ! -f "$MAINT_LOCK" ]]; then
      acquire_maint_lock
      continue
    fi
    break
  fi
  if (( WAITED >= MAX_WAIT_SECONDS )); then
    acquire_maint_lock
    echo "WARNING: ${BLOCKER} (PID ${BLOCKER_PID}) still held after ${MAX_WAIT_SECONDS}s; proceeding" >&2
    break
  fi
  sleep 2
  WAITED=$((WAITED + 2))
done

ARCHIVE_RC=0
"${SCRIPT_DIR}/archive.sh" &
CHILD_PID=$!
wait "$CHILD_PID" || ARCHIVE_RC=$?
CHILD_PID=""

# Non-fatal macOS Software Update check (separated from archive.sh; never fails the archive job).
# Bounded to 120s so a hanging Apple CDN never wedges maintenance.lock.
REPO_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
if [[ "$(uname -s)" == "Darwin" ]] && [[ -x /usr/sbin/softwareupdate ]] && command -v node >/dev/null 2>&1; then
  REPO_DIR="$REPO_DIR" UPDATES_FILE="$UPDATES_FILE" node -e '
    const {spawnSync} = require("child_process");
    const fs = require("fs");
    const path = require("path");
    const {parseMacSoftwareUpdate} = require(
      path.join(process.env.REPO_DIR, "build", "server", "system")
    );
    const res = spawnSync("/usr/sbin/softwareupdate", ["--list"], {
      encoding: "utf8",
      timeout: 120_000,
      killSignal: "SIGKILL",
    });
    const sw = `${res.stdout || ""}\n${res.stderr || ""}`;
    if (res.error || !/No new software available|\*\s*Label:/i.test(sw)) process.exit(0);
    const payload = parseMacSoftwareUpdate(sw, Math.floor(Date.now() / 1000));
    const file = process.env.UPDATES_FILE;
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(payload) + "\n", {mode: 0o600});
    fs.renameSync(tmp, file);
  ' >/dev/null || true
fi

exit "$ARCHIVE_RC"
