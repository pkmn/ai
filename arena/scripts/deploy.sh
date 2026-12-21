#!/usr/bin/env bash
# arena/scripts/deploy.sh
# Pulls origin/main on the Mac mini Arena runner, pauses new matches via deploy.lock while waiting
# for any in-flight match to finish before mutating the checkout/build, compiles TypeScript, verifies
# the build, and signals `ai.pkmn.arena` with SIGUSR1 before `launchd` respawns it.
set -euxo pipefail

export PATH="/opt/arena/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

command=${1:-reload}

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_DIR"

STATE_DIR="/opt/arena/state"
DEPLOY_LOCK="${STATE_DIR}/deploy.lock"
MATCH_LOCK="${STATE_DIR}/match.lock"
MAINT_LOCK="${STATE_DIR}/maintenance.lock"

pid_alive() {
    local pid="$1"
    [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null
}

cleanup() {
    rm -f "${DEPLOY_LOCK}.tmp.$$"
    if [[ -f "$DEPLOY_LOCK" ]]; then
        local owner=""
        owner="$(cat "$DEPLOY_LOCK" 2>/dev/null || true)"
        if [[ "$owner" == "$$" ]]; then
            rm -f "$DEPLOY_LOCK"
        fi
    fi
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
trap 'exit 129' HUP

# Save our current commit to use for comparison and rollback
HEAD=$(git rev-parse HEAD)

# Fetch and verify fast-forward ancestor before modifying checkout
git fetch origin main
git merge-base --is-ancestor "$HEAD" origin/main

NEEDS_RESTART=0
if [ "${command}" = "restart" ] || ! git diff --quiet "$HEAD" origin/main -- \
    arena/ server/ db/ teams/ static/ \
    package.json teams/package.json tsconfig.json tsconfig.build.json; then
    NEEDS_RESTART=1
fi

NEEDS_COMPILE=0
if [ "$NEEDS_RESTART" -ne 0 ] || [ ! -s build/arena/index.js ]; then
    NEEDS_COMPILE=1
fi

NEEDS_LOCK=0
if [ "$NEEDS_COMPILE" -ne 0 ] || ! git diff --quiet "$HEAD" origin/main -- config/ladders.yml; then
    NEEDS_LOCK=1
fi

# Pause scheduling and wait for any in-flight match or nightly maintenance to finish before
# mutating repo/node_modules/build or installing pinned sim versions.
if [ "$NEEDS_LOCK" -ne 0 ]; then
    mkdir -p "$STATE_DIR"
    if [[ -f "$DEPLOY_LOCK" ]]; then
        EXISTING_PID="$(cat "$DEPLOY_LOCK" 2>/dev/null || true)"
        if pid_alive "$EXISTING_PID"; then
            echo "ERROR: Another deploy (PID ${EXISTING_PID}) is already in progress." >&2
            exit 1
        fi
    fi
    (umask 077 && printf '%s\n' "$$" > "${DEPLOY_LOCK}.tmp.$$")
    mv -f "${DEPLOY_LOCK}.tmp.$$" "$DEPLOY_LOCK"

    set +x
    WAITED=0
    while true; do
        BLOCKER=""
        BLOCKER_PID=""
        if [[ -f "$MATCH_LOCK" ]]; then
            MATCH_PID="$(cat "$MATCH_LOCK" 2>/dev/null || true)"
            if pid_alive "$MATCH_PID"; then
                BLOCKER="in-flight match"
                BLOCKER_PID="$MATCH_PID"
            else
                rm -f "$MATCH_LOCK"
            fi
        fi
        if [[ -z "$BLOCKER" && -f "$MAINT_LOCK" ]]; then
            MAINT_PID="$(cat "$MAINT_LOCK" 2>/dev/null || true)"
            if pid_alive "$MAINT_PID"; then
                BLOCKER="nightly maintenance"
                BLOCKER_PID="$MAINT_PID"
            else
                rm -f "$MAINT_LOCK"
            fi
        fi
        [[ -z "$BLOCKER" ]] && break
        if (( WAITED == 0 || WAITED % 60 == 0 )); then
            echo "Waiting for ${BLOCKER} (PID ${BLOCKER_PID}) to finish before deploying..." >&2
        fi
        sleep 2
        WAITED=$((WAITED + 2))
    done
    set -x
fi

rollback() {
    echo "Arena deploy failed; rolling back to $HEAD" >&2
    trap - ERR
    FAILED_HEAD=$(git rev-parse HEAD)
    if [ "$FAILED_HEAD" != "$HEAD" ]; then
        git reset --hard "$HEAD"
        git diff --quiet "$FAILED_HEAD" -- package.json teams/package.json ||
            npm_config_allow_git=all npm install --omit=dev --silent
        npm run compile
    fi
}
trap rollback ERR

git merge --ff-only origin/main

# Pull private ops/audit repo if cloned into gitignored `private/`
if [[ -d private/.git ]]; then
    git -C private pull --ff-only origin main
fi

if [ "$NEEDS_COMPILE" -ne 0 ]; then
    # Update dependencies if package.json has changed (`npm_config_allow_git=all` for npm 12+)
    git diff --quiet "$HEAD" -- package.json teams/package.json ||
        npm_config_allow_git=all npm install --omit=dev --silent

    # Compile TypeScript
    npm run compile

    # Post-compile smoke verification with automatic rollback on failure
    verify_arena() {
        test -s build/arena/index.js || return 1
        node -e "const a = require('./build/arena'); if (typeof a.runDaemon !== 'function') process.exit(1);"
    }

    verify_arena
fi

# Ensure every @pkmn/sim version pinned in config/ladders.yml is installed
node build/tools/pkmn ensure-sims

# Disarm rollback before checking privileged-helper drift so the new checkout remains on disk
# for an interactive `./arena/scripts/setup-arena.sh` run.
trap - ERR

# Refuse to restart the daemon if Mac mini privileged helpers or system configs changed or
# drifted from their installed copies (`setup-arena.sh` requires interactive `sudo`).
NEEDS_SETUP=0
if ! git diff --quiet "$HEAD" -- \
    arena/bin/limit.c arena/bin/arena arena/bin/baseline \
    arena/config/ arena/scripts/setup-arena.sh; then
    NEEDS_SETUP=1
fi
for pair in \
    "arena/bin/arena:/opt/arena/bin/arena" \
    "arena/bin/baseline:/opt/arena/agents/_baseline/run" \
    "arena/config/sandbox.sb:/opt/arena/etc/sandbox.sb" \
    "arena/config/pf.anchor:/etc/pf.anchors/ai.pkmn.arena" \
    "arena/config/sshd-arena.conf:/etc/ssh/sshd_config.d/100-arena-hardening.conf" \
    "arena/config/ai.pkmn.pf.plist:/Library/LaunchDaemons/ai.pkmn.pf.plist" \
    "arena/config/ai.pkmn.podman.plist:/Library/LaunchDaemons/ai.pkmn.podman.plist" \
    "arena/config/ai.pkmn.arena.plist:/Library/LaunchDaemons/ai.pkmn.arena.plist" \
    "arena/config/ai.pkmn.maintenance.plist:/Library/LaunchDaemons/ai.pkmn.maintenance.plist"; do
    src="${pair%%:*}"
    dst="${pair#*:}"
    if [ ! -f "$dst" ] || ! cmp -s "$src" "$dst"; then
        NEEDS_SETUP=1
    fi
done
if [ ! -x /opt/arena/bin/limit ] || [ arena/bin/limit.c -nt /opt/arena/bin/limit ]; then
    NEEDS_SETUP=1
fi
if [ "$NEEDS_SETUP" -ne 0 ]; then
    echo "ERROR: Privileged Arena helpers/configs changed or differ from installed copies." >&2
    echo "Refusing to restart ai.pkmn.arena against stale host binaries." >&2
    echo "Re-run ./arena/scripts/setup-arena.sh, then restart ai.pkmn.arena:" >&2
    echo "  ./arena/scripts/setup-arena.sh && sudo launchctl kill SIGUSR1 system/ai.pkmn.arena" >&2
    exit 1
fi

# Signal the paused coordinator to exit and respawn via launchd (if Arena files changed)
if [ "$NEEDS_RESTART" -ne 0 ]; then
    sudo -n /bin/launchctl kill SIGUSR1 system/ai.pkmn.arena 2>/dev/null ||
        pkill -USR1 -u "$(id -un)" -f '/build/arena' || true
fi
