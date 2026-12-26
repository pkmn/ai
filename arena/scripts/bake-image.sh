#!/usr/bin/env bash
# arena/scripts/bake-image.sh
# Runs on a temporary GCP Staging VM (`g2-standard-16` with 50 GB `pd-balanced`) to unpack all
# qualified tournament `linux/amd64` OCI images into `/opt/arena/agents/<id>` via `skopeo` + `umoci`,
# compile `tourney-relay`, install `tourney-agent`, and smoke-test every entrant inside `bwrap`.
#
# Usage:
#   bake-image.sh <entrants-manifest.tsv> [--archive <gs://bucket/prefix>]
# where each line in <entrants-manifest.tsv> is:
#   <agent_id>\t<oci_image_url>\t<expected_sha256>[,<optional_auth_token>]
# When `--archive` is provided, each verified OCI layout is compressed with `zstd -19` and uploaded
# to `<gs://bucket/prefix>/<agent_id>.oci.tar.zst` after its smoke test passes.
set -euo pipefail

USAGE="Usage: bake-image.sh <entrants-manifest.tsv> [--archive <gs://bucket/prefix>]"
MANIFEST=""
ARCHIVE_GCS=""
while (( $# > 0 )); do
  case "$1" in
    --archive)
      [[ $# -ge 2 ]] || { echo "$USAGE" >&2; exit 2; }
      ARCHIVE_GCS="$2"
      shift 2
      ;;
    --archive=*)
      ARCHIVE_GCS="${1#--archive=}"
      shift
      ;;
    -h|--help)
      echo "$USAGE"
      exit 0
      ;;
    -*)
      echo "ERROR: Unknown option '$1'" >&2
      echo "$USAGE" >&2
      exit 2
      ;;
    *)
      if [[ -n "$MANIFEST" ]]; then
        echo "ERROR: Unexpected positional argument '$1'" >&2
        echo "$USAGE" >&2
        exit 2
      fi
      MANIFEST="$1"
      shift
      ;;
  esac
done
if [[ -z "$MANIFEST" ]]; then
  echo "$USAGE" >&2
  exit 2
fi
if [[ -n "$ARCHIVE_GCS" && "$ARCHIVE_GCS" != gs://* ]]; then
  echo "ERROR: --archive must be a gs:// URI (got '${ARCHIVE_GCS}')" >&2
  exit 2
fi
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ARENA_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_DIR="$(cd "${ARENA_DIR}/.." && pwd)"
BAKE_CLI="${REPO_DIR}/build/arena/bake.js"
if [[ ! -f "$BAKE_CLI" ]]; then
  echo "ERROR: Compiled OCI bake helper missing at ${BAKE_CLI} (run 'npm run compile' first)" >&2
  exit 1
fi

sudo apt-get update -y
sudo apt-get install -y bubblewrap skopeo umoci jq util-linux zstd gcc libc6-dev curl

echo "==> Blocking uncommon kernel socket modules (sctp, dccp, rds, tipc) in /etc/modprobe.d/arena-blacklist.conf"
# Prevent unprivileged `bwrap` entrants from auto-loading kernel socket modules via `request_module`
# (e.g. CVE-2026-64564 / CVE-2026-72447) during smoke tests and on snapshotted Spot Worker VMs.
sudo tee /etc/modprobe.d/arena-blacklist.conf >/dev/null <<'EOF'
install sctp /bin/false
blacklist sctp
install dccp /bin/false
blacklist dccp
install rds /bin/false
blacklist rds
install tipc /bin/false
blacklist tipc
EOF
sudo chmod 0644 /etc/modprobe.d/arena-blacklist.conf
sudo modprobe -r sctp dccp rds tipc 2>/dev/null || true
if lsmod | awk '{print $1}' | grep -qxE 'sctp|dccp|rds|tipc'; then
  echo "ERROR: Blocked kernel socket module remains loaded on staging VM" >&2
  exit 1
fi

echo "==> Compiling /usr/local/bin/tourney-relay and installing /usr/local/bin/tourney-agent"
RELAY_BUILD_DIR="$(mktemp -d /tmp/tourney-relay-build.XXXXXX)"
chmod 0700 "$RELAY_BUILD_DIR"
gcc -O2 -Wall -Wextra -o "${RELAY_BUILD_DIR}/tourney-relay" "${ARENA_DIR}/bin/tourney-relay.c"
sudo install -o root -g root -m 0755 "${RELAY_BUILD_DIR}/tourney-relay" /usr/local/bin/tourney-relay
rm -rf "$RELAY_BUILD_DIR"
sudo install -o root -g root -m 0755 "${ARENA_DIR}/bin/tourney-agent" /usr/local/bin/tourney-agent

sudo mkdir -p /opt/arena/agents /opt/arena/stats
sudo chown -R "$(id -u):$(id -g)" /opt/arena/agents
sudo chmod 0755 /opt/arena/stats

smoke_test_agent() {
  local agent_id="$1"
  local smoke_req="$2"
  local fifo_dir in_fifo out_fifo agent_pid
  fifo_dir="$(mktemp -d /tmp/tourney-smoke.XXXXXX)"
  chmod 0700 "$fifo_dir"
  in_fifo="${fifo_dir}/in"
  out_fifo="${fifo_dir}/out"
  mkfifo "$in_fifo" "$out_fifo"

  # Keep stdin open via FIFO FD 3 so `tourney-relay` does not trigger its 100 ms stdin-EOF
  # SIGKILL while the agent is still booting (up to 60s `/ready` or `/utm` grace + 60s Turn 1).
  timeout 120s /usr/local/bin/tourney-agent "$agent_id" <"$in_fifo" >"$out_fifo" 2>/dev/null &
  agent_pid=$!

  exec 3>"$in_fifo"
  exec 4<"$out_fifo"

  local first_line="" reply_line="" line="" trimmed="" lines=0 rem=0 deadline=0
  deadline=$(( SECONDS + 60 ))
  while (( lines < 64 )); do
    rem=$(( deadline - SECONDS ))
    (( rem > 0 )) || break
    IFS= read -r -t "$rem" line <&4 || break
    line="${line%$'\r'}"
    trimmed="${line#"${line%%[![:space:]]*}"}"
    trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"
    lines=$(( lines + 1 ))
    if [[ "$trimmed" == "/ready" || "$trimmed" == "/utm "* ]]; then
      first_line="$trimmed"
      break
    fi
  done

  if [[ -n "$first_line" ]]; then
    printf '%s\n' "$smoke_req" >&3 || true
    lines=0
    deadline=$(( SECONDS + 60 ))
    while (( lines < 64 )); do
      rem=$(( deadline - SECONDS ))
      (( rem > 0 )) || break
      IFS= read -r -t "$rem" line <&4 || break
      line="${line%$'\r'}"
      trimmed="${line#"${line%%[![:space:]]*}"}"
      trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"
      lines=$(( lines + 1 ))
      if [[ -n "$trimmed" && "$trimmed" != "/ready" && "$trimmed" != "/info "* && "$trimmed" != "|c|"* && "$trimmed" != "/c "* ]]; then
        reply_line="$trimmed"
        break
      fi
    done
  fi

  exec 3>&- || true
  exec 4<&- || true
  kill "$agent_pid" 2>/dev/null || true
  wait "$agent_pid" 2>/dev/null || true
  rm -rf "$fifo_dir"

  if [[ -n "$reply_line" ]]; then
    SMOKE_OUT="${first_line} -> ${reply_line}"
    return 0
  fi
  return 1
}

while IFS=$'\t' read -r AGENT_ID IMAGE_URL SHA_AND_CREDS; do
  [[ -z "$AGENT_ID" || "$AGENT_ID" =~ ^# ]] && continue
  if [[ ! "$AGENT_ID" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]*$ || "$AGENT_ID" == *..* ]]; then
    echo "ERROR: Invalid agent_id '${AGENT_ID}'" >&2
    exit 1
  fi
  EXPECTED_SHA="${SHA_AND_CREDS%%,*}"
  CREDS=""
  if [[ "$SHA_AND_CREDS" == *,* ]]; then
    CREDS="${SHA_AND_CREDS#*,}"
  fi

  CLEAN_IMAGE="${IMAGE_URL#docker://}"

  echo "==> Baking entrant ${AGENT_ID} from ${CLEAN_IMAGE}"
  WORK_DIR="$(mktemp -d "/tmp/oci-${AGENT_ID}-XXXXXX")"
  chmod 0700 "$WORK_DIR"
  DEST_DIR="/opt/arena/agents/${AGENT_ID}"
  sudo rm -rf "$DEST_DIR"

  # 1-3. Pull, verify registry allowlist / manifest digest / layers / apparent 500 MiB cap /
  # symlink-safe mountpoints, synthesize /.arena-run if needed, and unpack via compiled TS helper.
  BAKE_ARGS=(--agent-id "$AGENT_ID" --image "$CLEAN_IMAGE")
  if [[ -n "$EXPECTED_SHA" ]]; then
    BAKE_ARGS+=(--sha256 "$EXPECTED_SHA")
  fi
  if [[ -n "$CREDS" ]]; then
    TOKEN_FILE="${WORK_DIR}/auth.token"
    (umask 077 && printf '%s' "$CREDS" > "$TOKEN_FILE")
    BAKE_ARGS+=(--auth-token-file "$TOKEN_FILE")
  fi
  if [[ -n "$ARCHIVE_GCS" ]]; then
    BAKE_ARGS+=(--layout-out "${WORK_DIR}/layout")
  fi
  BAKE_JSON="$(node "$BAKE_CLI" "${BAKE_ARGS[@]}")" || {
    rm -rf "$WORK_DIR"
    exit 1
  }
  rm -f "${WORK_DIR}/auth.token"
  TARGET_SHA="$(printf '%s' "$BAKE_JSON" | jq -r '.sha256')"

  sudo chown -R root:root "$DEST_DIR"
  sudo chmod -R a+rX,u+w,go-w "$DEST_DIR"

  # 4. Smoke test inside rootless bubblewrap (`/ready` or `/utm` -> dummy Turn-1 Showdown request)
  SMOKE_REQ='|request|{"active":[{"moves":[{"move":"Tackle","id":"tackle","pp":35,"maxpp":35,"target":"normal","disabled":false}]}],"side":{"name":"Agent A","id":"p1","pokemon":[{"ident":"p1: Pikachu","details":"Pikachu, L50","condition":"100/100","active":true,"stats":{"atk":55,"def":40,"spa":50,"spd":50,"spe":90},"moves":["tackle"],"baseAbility":"static","item":"","pokeball":"pokeball"}]},"rqid":1}'
  SMOKE_OUT=""
  if ! smoke_test_agent "$AGENT_ID" "$SMOKE_REQ"; then
    echo "ERROR: ${AGENT_ID} failed bwrap smoke test (missing /ready or /utm -> Turn-1 choice)" >&2
    sudo rm -rf "$DEST_DIR"
    rm -rf "$WORK_DIR"
    exit 1
  fi

  # 5. Archive verified OCI layout to GCS for historical preservation once smoke test passes
  if [[ -n "$ARCHIVE_GCS" ]]; then
    ARCHIVE_ZST="${WORK_DIR}/${AGENT_ID}.oci.tar.zst"
    tar -cf - -C "$WORK_DIR" layout | zstd -19 -f -o "$ARCHIVE_ZST"
    gcloud storage cp "$ARCHIVE_ZST" "${ARCHIVE_GCS%/}/${AGENT_ID}.oci.tar.zst"
  fi
  rm -rf "$WORK_DIR"
  echo "    OK (${AGENT_ID} responded: ${SMOKE_OUT}, verified digest: ${TARGET_SHA})"
done < "$MANIFEST"

sudo sync
echo "==> All tournament agents unpacked and verified in /opt/arena/agents/."
