#!/usr/bin/env bash
# arena/scripts/archive.sh
# Daily SQLite WAL-safe .backup + zstd, VPS backup pull, 1st-of-month .tar.zst rollup, and GCS rsync on the Mac mini.
# (Daily `.tar.zst` log compression and `<ladderId>-logs.tar.zst` upload are owned by `arena/coordinator.ts`.)
set -euo pipefail
shopt -s nullglob

if [[ -f /opt/arena/repo/.env ]]; then
  set -a
  # shellcheck disable=SC1091
  source /opt/arena/repo/.env
  set +a
fi

ARCHIVE_ROOT="/Volumes/Archive"
LOG_ROOT="${ARCHIVE_ROOT}/logs"
COLD_DIR="${ARCHIVE_ROOT}/cold-agents"
BACKUP_DIR="${ARCHIVE_ROOT}/db-backups"
VPS_BACKUP_DIR="${BACKUP_DIR}/vps"
STATE_DB="/opt/arena/state/arena.sqlite"
MATCH_LOCK="/opt/arena/state/match.lock"
STATUS_FILE="/opt/arena/state/archive-status.json"
GCS_BUCKET="gs://pkmn-arena"
STAGE_DIR="/Volumes/Staging"
[[ -d "$STAGE_DIR" ]] || STAGE_DIR="${TMPDIR:-/tmp}"

umask 077
ERR_LOG="${STAGE_DIR}/archive-err.$$.log"
VPS_ERR_LOG="${STAGE_DIR}/vps-archive-err.$$.log"
TMP_DB=""
TMP_ZST=""
TMP_VPS_ZST=""
TMP_VPS_DEST=""
BACKUP_AT=""
BACKUP_BYTES=""
VPS_BACKUP_AT=""
VPS_BACKUP_BYTES=""
VPS_BACKUP_NAME=""
VPS_OUT_ZST=""
GCS_SYNCED_AT=""
VPS_GCS_SYNCED_AT=""
VPS_ERR_MSG=""
ARENA_OK=0
GCS_SYNC_ENABLED=0
if command -v gcloud >/dev/null 2>&1 && [[ "${ARENA_GCS_SYNC:-}" == "1" ]]; then
  GCS_SYNC_ENABLED=1
fi
write_status() {
  local err_msg="${1:-}"
  [[ -d "$(dirname "$STATUS_FILE")" ]] || return 0
  command -v node >/dev/null 2>&1 || return 0
  STATUS_FILE="$STATUS_FILE" BACKUP_AT="$BACKUP_AT" BACKUP_BYTES="$BACKUP_BYTES" \
    VPS_BACKUP_AT="$VPS_BACKUP_AT" VPS_BACKUP_BYTES="$VPS_BACKUP_BYTES" \
    GCS_SYNCED_AT="$GCS_SYNCED_AT" VPS_GCS_SYNCED_AT="$VPS_GCS_SYNCED_AT" \
    GCS_SYNC_ENABLED="$GCS_SYNC_ENABLED" \
    VPS_ERR_MSG="$VPS_ERR_MSG" ERR_MSG="$err_msg" node -e '
      const fs = require("fs");
      const file = process.env.STATUS_FILE;
      let prev = {};
      try { prev = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
      const now = Math.floor(Date.now() / 1000);
      const next = {
        ...prev,
        completedAt: now,
        ...(process.env.BACKUP_AT ? {backupAt: Number(process.env.BACKUP_AT)} : {}),
        ...(process.env.BACKUP_BYTES ? {backupBytes: Number(process.env.BACKUP_BYTES)} : {}),
        ...(process.env.VPS_BACKUP_AT ? {vpsBackupAt: Number(process.env.VPS_BACKUP_AT)} : {}),
        ...(process.env.VPS_BACKUP_BYTES ? {vpsBackupBytes: Number(process.env.VPS_BACKUP_BYTES)} : {}),
        ...(process.env.GCS_SYNCED_AT ? {gcsSyncedAt: Number(process.env.GCS_SYNCED_AT)} : {}),
        ...(process.env.VPS_GCS_SYNCED_AT ? {vpsGcsSyncedAt: Number(process.env.VPS_GCS_SYNCED_AT)} : {}),
      };
      const errMsg = (process.env.ERR_MSG || "").trim();
      if (errMsg) {
        next.error = errMsg;
        next.errorAt = now;
      } else {
        delete next.error;
        delete next.errorAt;
      }
      const vpsErrMsg = (process.env.VPS_ERR_MSG || "").trim();
      if (vpsErrMsg) {
        next.vpsError = vpsErrMsg;
        next.vpsErrorAt = now;
      } else if (
        process.env.VPS_GCS_SYNCED_AT ||
        (process.env.GCS_SYNC_ENABLED !== "1" && process.env.VPS_BACKUP_AT)
      ) {
        delete next.vpsError;
        delete next.vpsErrorAt;
      }
      const tmp = `${file}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(next) + "\n", {mode: 0o600});
      fs.renameSync(tmp, file);
    ' >/dev/null 2>&1 || true
}
verify_zst_node() {
  local target="$1"
  TARGET="$target" node -e '
    const fs = require("fs");
    const zlib = require("zlib");
    const stream = require("stream");
    (async () => {
      let bytes = 0;
      const sink = new stream.Writable({
        write(chunk, _enc, cb) {
          bytes += chunk.length;
          cb();
        },
      });
      await stream.promises.pipeline(
        fs.createReadStream(process.env.TARGET),
        zlib.createZstdDecompress(),
        sink
      );
      if (bytes === 0) throw new Error("Decompressed backup is empty");
    })().catch(err => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
  '
}
on_exit() {
  local rc=$?
  exec 2>&3
  if [[ -f "$ERR_LOG" ]]; then
    cat "$ERR_LOG" >&2
  fi
  if [[ "$rc" -ne 0 && "$ARENA_OK" -eq 0 ]]; then
    local detail=""
    if [[ -f "$ERR_LOG" ]]; then
      detail="$(tail -n 5 "$ERR_LOG" 2>/dev/null | tr '\n' ' ' | cut -c1-240 || true)"
    fi
    write_status "${detail:-archive.sh exited ${rc}}"
  fi
  if [[ "$rc" -ne 0 && "$ARENA_OK" -eq 0 && -n "${ARENA_SECRET:-}" ]] && command -v node >/dev/null 2>&1; then
    ARENA_ALERT_RC="$rc" ARENA_ALERT_LOG="$ERR_LOG" node -e '
      const fs = require("fs");
      const url = (process.env.ARENA_SERVER_URL || "http://127.0.0.1:1234").replace(/\/+$/, "");
      const detail = fs.existsSync(process.env.ARENA_ALERT_LOG)
        ? fs.readFileSync(process.env.ARENA_ALERT_LOG, "utf8").trim().slice(-3072)
        : "";
      fetch(`${url}/api/arena/alert`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${process.env.ARENA_SECRET}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          key: "arena-archive",
          message: `Nightly arena archive failed (exit ${process.env.ARENA_ALERT_RC})`,
          ...(detail ? {detail} : {}),
        }),
        signal: AbortSignal.timeout(10000),
      }).catch(() => {});
    ' >/dev/null 2>&1 || true
  fi
  [[ -n "$TMP_DB" ]] && rm -f "$TMP_DB" "${TMP_DB}-shm" "${TMP_DB}-wal" "${TMP_DB}.zst"
  [[ -n "$TMP_ZST" ]] && rm -f "$TMP_ZST"
  [[ -n "$TMP_VPS_ZST" ]] && rm -f "$TMP_VPS_ZST"
  [[ -n "$TMP_VPS_DEST" ]] && rm -f "$TMP_VPS_DEST"
  rm -f "$ERR_LOG" "$VPS_ERR_LOG"
}
exec 3>&2 2>"$ERR_LOG"
trap on_exit EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

# Fail closed if a rated match is actively running so manual/direct invocations (or a wedged
# match that outlasted `maintenance.sh`'s wait) never contend with live battles and still record
# status + fire the staff alert via `on_exit`.
if [[ -f "$MATCH_LOCK" ]]; then
  ACTIVE_MATCH_PID="$(cat "$MATCH_LOCK" 2>/dev/null || true)"
  if [[ "$ACTIVE_MATCH_PID" =~ ^[0-9]+$ ]] && kill -0 "$ACTIVE_MATCH_PID" 2>/dev/null; then
    echo "ERROR: refusing to run archive.sh while rated match (PID ${ACTIVE_MATCH_PID}) holds ${MATCH_LOCK}; run maintenance.sh instead" >&2
    exit 1
  fi
fi

# Guard against silently writing into the internal rootfs if the external APFS drive is unmounted
if [[ "$(uname -s)" == "Darwin" ]]; then
  if ! mount | grep -q " on /Volumes/Archive "; then
    sudo -n /usr/sbin/diskutil mount Archive >/dev/null 2>&1 ||
      /usr/sbin/diskutil mount Archive >/dev/null 2>&1 || true
  fi
  if ! mount | grep -q " on /Volumes/Archive "; then
    echo "ERROR: /Volumes/Archive is not mounted; aborting archive.sh" >&2
    exit 1
  fi
fi

mkdir -p "$LOG_ROOT" "$COLD_DIR" "$BACKUP_DIR" "$VPS_BACKUP_DIR"

# 1. Daily SQLite backup of local Mac mini state DB (/opt/arena/state/arena.sqlite).
# Stage `.backup` + `zstd` on internal `/Volumes/Staging` so non-Apple Homebrew `zstd` never
# touches external USB `/Volumes/Archive` under macOS TCC, then install atomically via `/bin/cp`.
if [[ -f "$STATE_DB" ]]; then
  TODAY="$(date -u +%Y-%m-%d)"
  OUT_ZST="${BACKUP_DIR}/arena-state-${TODAY}.sqlite.zst"
  TMP_DB="${STAGE_DIR}/arena-state-${TODAY}.$$.sqlite"
  TMP_ZST="${OUT_ZST}.tmp.$$"
  ESCAPED_TMP_DB="${TMP_DB//\'/\'\'}"
  sqlite3 -cmd ".timeout 10000" "$STATE_DB" ".backup '${ESCAPED_TMP_DB}'"
  DB_CHECK="$(sqlite3 "$TMP_DB" "PRAGMA quick_check;")"
  if [[ "$DB_CHECK" != "ok" ]]; then
    echo "ERROR: SQLite quick_check failed for ${TMP_DB}: ${DB_CHECK}" >&2
    exit 1
  fi
  rm -f "${TMP_DB}-shm" "${TMP_DB}-wal"
  zstd -19 -q --rm -f "$TMP_DB"
  cp "${TMP_DB}.zst" "$TMP_ZST"
  verify_zst_node "$TMP_ZST"
  mv -f "$TMP_ZST" "$OUT_ZST"
  rm -f "${TMP_DB}.zst"
  TMP_DB=""
  TMP_ZST=""
  BACKUP_AT="$(date -u +%s)"
  BACKUP_BYTES="$(stat -f%z "$OUT_ZST" 2>/dev/null || stat -c%s "$OUT_ZST" 2>/dev/null || echo "")"
  find "$BACKUP_DIR" -maxdepth 1 -name "arena-state-*.sqlite.zst" -mtime +30 -delete
fi

# 1a. Pull the latest verified pkmn.ai VPS SQLite backup over the authenticated tunnel so
# an off-site copy lands on `/Volumes/Archive/db-backups/vps/` and syncs to GCS independently
# of Arena's own backups.
pull_vps_backup() {
  TMP_VPS_ZST="${STAGE_DIR}/vps-backup.$$.sqlite.zst"
  VPS_BACKUP_NAME="$(TMP_VPS_ZST="$TMP_VPS_ZST" node -e '
    const crypto = require("crypto");
    const fs = require("fs");
    const stream = require("stream");
    (async () => {
      const base = (process.env.ARENA_SERVER_URL || "http://127.0.0.1:1234").replace(/\/+$/, "");
      const res = await fetch(`${base}/api/arena/backup`, {
        headers: {authorization: `Bearer ${process.env.ARENA_SECRET}`},
        signal: AbortSignal.timeout(120000),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`GET /api/arena/backup returned ${res.status}: ${body.slice(0, 200)}`);
      }
      const filename = (res.headers.get("x-backup-filename") || "").trim();
      const expectedSha = (res.headers.get("x-content-sha256") || "").trim().toLowerCase();
      if (!filename) {
        throw new Error("Missing X-Backup-Filename header");
      }
      if (!expectedSha) {
        throw new Error("Missing X-Content-SHA256 header");
      }
      if (!res.body) {
        throw new Error("Empty VPS backup response body");
      }
      const hash = crypto.createHash("sha256");
      let bytes = 0;
      const meter = new stream.Transform({
        transform(chunk, _enc, cb) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          hash.update(buf);
          bytes += buf.length;
          cb(null, buf);
        },
      });
      await stream.promises.pipeline(
        stream.Readable.from(res.body),
        meter,
        fs.createWriteStream(process.env.TMP_VPS_ZST, {mode: 0o600})
      );
      if (bytes === 0) {
        throw new Error("Downloaded VPS backup is empty");
      }
      const actualSha = hash.digest("hex");
      if (actualSha !== expectedSha) {
        throw new Error(`VPS backup SHA-256 mismatch (expected ${expectedSha}, got ${actualSha})`);
      }
      process.stdout.write(filename);
    })().catch(err => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
  ')" || return 1
  VPS_OUT_ZST="${VPS_BACKUP_DIR}/${VPS_BACKUP_NAME}"
  TMP_VPS_DEST="${VPS_OUT_ZST}.tmp.$$"
  cp "$TMP_VPS_ZST" "$TMP_VPS_DEST" || return 1
  verify_zst_node "$TMP_VPS_DEST" || return 1
  mv -f "$TMP_VPS_DEST" "$VPS_OUT_ZST" || return 1
  rm -f "$TMP_VPS_ZST" || true
  TMP_VPS_ZST=""
  TMP_VPS_DEST=""
  VPS_BACKUP_AT="$(date -u +%s)"
  VPS_BACKUP_BYTES="$(stat -f%z "$VPS_OUT_ZST" 2>/dev/null || stat -c%s "$VPS_OUT_ZST" 2>/dev/null || echo "")"
  find "$VPS_BACKUP_DIR" -maxdepth 1 -name "arena-*.sqlite.zst" -mtime +30 -delete || return 1
}

if [[ -n "${ARENA_SECRET:-}" ]] && command -v node >/dev/null 2>&1; then
  if ! pull_vps_backup 2>"$VPS_ERR_LOG"; then
    VPS_ERR_MSG="$(tail -n 5 "$VPS_ERR_LOG" 2>/dev/null | tr '\n' ' ' | cut -c1-240 || true)"
    [[ -n "$VPS_ERR_MSG" ]] || VPS_ERR_MSG="VPS backup pull failed"
    [[ -n "$TMP_VPS_ZST" ]] && rm -f "$TMP_VPS_ZST"
    [[ -n "$TMP_VPS_DEST" ]] && rm -f "$TMP_VPS_DEST"
    TMP_VPS_ZST=""
    TMP_VPS_DEST=""
    VPS_OUT_ZST=""
    VPS_BACKUP_NAME=""
  fi
fi

# 1b. Run optional private telemetry audit script before any 1st-of-month `.tar.zst` rollup
# compacts previous-month `YYYY-MM/*.tar.zst` directories (writes `/opt/arena/state/audit-status.json`).
if [[ -x "/opt/arena/repo/private/audit" ]]; then
  "/opt/arena/repo/private/audit" \
    --logs "$LOG_ROOT" \
    --db "$STATE_DB" \
    --out "/opt/arena/state/audit-status.json" \
    --alert || true
fi

# 2. Stream-merge any completed prior month's daily `.tar.zst` files into one solid
# `<YYYY-MM>.tar.zst` via Node's built-in libzstd (TCC-safe on `/Volumes/Archive`). Scanning all
# `YYYY-MM` directories strictly older than the current UTC month ensures a missed or failed
# 1st-of-month run automatically catches up on the next nightly run.
CURRENT_MONTH="$(date -u +%Y-%m)"
for LADDER_DIR in "$LOG_ROOT"/*; do
  [[ -d "$LADDER_DIR" ]] || continue
  for MONTH_DIR in "$LADDER_DIR"/[0-9][0-9][0-9][0-9]-[0-9][0-9]; do
    [[ -d "$MONTH_DIR" ]] || continue
    MONTH_NAME="$(basename "$MONTH_DIR")"
    [[ "$MONTH_NAME" < "$CURRENT_MONTH" ]] || continue
    MONTH_ARCHIVE="${LADDER_DIR}/${MONTH_NAME}.tar.zst"
    if [[ ! -f "$MONTH_ARCHIVE" ]]; then
      DAY_ARCHIVES=("${MONTH_DIR}"/*.tar.zst)
      if (( ${#DAY_ARCHIVES[@]} > 0 )); then
        node /opt/arena/repo/build/arena/archive merge --preset=solid "$MONTH_ARCHIVE" "${DAY_ARCHIVES[@]}"
        if [[ -f "$MONTH_ARCHIVE" ]]; then
          rm -rf "${LADDER_DIR:?}/${MONTH_NAME}"
        fi
      fi
    fi
  done
done

# 3. Sync archives, cold agent bundles, and database backups to Google Cloud Storage
if [[ "$GCS_SYNC_ENABLED" -eq 1 ]]; then
  LATEST_LOG_REL=""
  if command -v node >/dev/null 2>&1; then
    LATEST_LOG_REL="$(LOG_ROOT="$LOG_ROOT" node -e '
      const fs = require("fs");
      const path = require("path");
      const rootDir = process.env.LOG_ROOT;
      let latestRel = "";
      let latestMtime = -1;
      const walk = (dir, relBase) => {
        for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
          const full = path.join(dir, entry.name);
          const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            walk(full, rel);
          } else if (entry.isFile() && (entry.name.endsWith(".tar.zst") || entry.name.endsWith(".log.json"))) {
            const st = fs.statSync(full);
            if (st.mtimeMs > latestMtime) {
              latestMtime = st.mtimeMs;
              latestRel = rel;
            }
          }
        }
      };
      if (fs.existsSync(rootDir)) walk(rootDir, "");
      if (latestRel) process.stdout.write(latestRel);
    ')"
  fi
  gcloud storage rsync -r "$LOG_ROOT" "${GCS_BUCKET}/archives"
  gcloud storage rsync -r "$COLD_DIR" "${GCS_BUCKET}/agents"
  gcloud storage rsync -r "$BACKUP_DIR" "${GCS_BUCKET}/db-backups"
  # Verify today's Arena backup and latest log reached GCS: Python's `os.walk` inside
  # `gcloud storage rsync` silently ignores macOS TCC `EPERM` on `/Volumes/Archive` and exits 0.
  if [[ -n "${OUT_ZST:-}" && -f "$OUT_ZST" ]]; then
    BACKUP_NAME="$(basename "$OUT_ZST")"
    if ! gcloud storage ls "${GCS_BUCKET}/db-backups/${BACKUP_NAME}" >/dev/null 2>&1; then
      echo "ERROR: GCS sync did not upload ${BACKUP_NAME} (check macOS Full Disk Access for gcloud's Python binary)" >&2
      exit 1
    fi
  fi
  if [[ -n "$LATEST_LOG_REL" ]]; then
    if ! gcloud storage ls "${GCS_BUCKET}/archives/${LATEST_LOG_REL}" >/dev/null 2>&1; then
      echo "ERROR: GCS sync did not upload archives/${LATEST_LOG_REL} (check macOS Full Disk Access for gcloud's Python binary)" >&2
      exit 1
    fi
  fi
  GCS_SYNCED_AT="$(date -u +%s)"

  # Independently verify the off-site pkmn.ai VPS backup reached GCS.
  if [[ -z "$VPS_ERR_MSG" && -n "${VPS_OUT_ZST:-}" && -f "$VPS_OUT_ZST" ]]; then
    if gcloud storage ls "${GCS_BUCKET}/db-backups/vps/${VPS_BACKUP_NAME}" >/dev/null 2>&1; then
      VPS_GCS_SYNCED_AT="$(date -u +%s)"
    else
      VPS_ERR_MSG="GCS sync did not upload vps/${VPS_BACKUP_NAME} (check macOS Full Disk Access for gcloud's Python binary)"
    fi
  fi
fi

write_status ""
ARENA_OK=1

if [[ -n "$VPS_ERR_MSG" ]]; then
  if [[ -s "$VPS_ERR_LOG" ]]; then
    cat "$VPS_ERR_LOG" >&2
  else
    echo "ERROR: ${VPS_ERR_MSG}" >&2
  fi
  if [[ -n "${ARENA_SECRET:-}" ]] && command -v node >/dev/null 2>&1; then
    VPS_ALERT_LOG="$VPS_ERR_LOG" VPS_ALERT_MSG="$VPS_ERR_MSG" node -e '
      const fs = require("fs");
      const url = (process.env.ARENA_SERVER_URL || "http://127.0.0.1:1234").replace(/\/+$/, "");
      const logDetail = process.env.VPS_ALERT_LOG && fs.existsSync(process.env.VPS_ALERT_LOG)
        ? fs.readFileSync(process.env.VPS_ALERT_LOG, "utf8").trim()
        : "";
      const detail = (logDetail || process.env.VPS_ALERT_MSG || "").trim().slice(-3072);
      fetch(`${url}/api/arena/alert`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${process.env.ARENA_SECRET}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          key: "vps-archive",
          message: "Nightly VPS off-site backup sync failed",
          ...(detail ? {detail} : {}),
        }),
        signal: AbortSignal.timeout(10000),
      }).catch(() => {});
    ' >/dev/null 2>&1 || true
  fi
  exit 1
fi
