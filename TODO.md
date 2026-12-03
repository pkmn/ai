# `pkmn.ai` Planned Work Items

---

## 9. Global Ladder History Chart Controls (`30d` / `90d` / `All`, Version Markers & KotH Banner)

`server/render.tsx` currently renders filter-responsive static SVG history charts for the top 10
entries on `/arena/ladders/:name/`. Add:

1. **Range tabs (`30d` / `90d` / `All`):** Client-side tabs toggling pre-rendered SVG `<g>` layers
   (or filtering snapshot points).
2. **Version milestone markers (`● vX.Y.Z`):** On `#history`, mark UTC days where a newer `version_id`
   becomes a project family's top non-provisional version (`<circle>` + `<title>vX.Y.Z</title>` /
   label).
3. **King of the Hill reign banner:** Compact summary bar below `#history` listing settled `#1` reigns
   (agent, version, start/end dates, consecutive days, peak Elo).
4. **Verification:** Add `tools/shots.tsx` + `docs/TESTING.md` scenarios; verify zero console/page
   errors and zero overflow across `375px`–`desktop` in `npm run shots`.

---

## 10. Profile Multi-Version Convergence Chart (`View B`: Date vs. `Matches 1..N`)

`server/profile.tsx` currently renders only the Version Lineage step chart (`View A`) on
`/projects/:slug/`. Add a view toggle on the `Versions` chart switching between:

1. **Lineage (`View A`):** Chronological version step chart (`rating_elo`, $\pm 1.96\,\text{SE}$ error
   bars, $\Delta\text{Elo}$).
2. **Calendar (`View B — Date`):** Multi-version `rating_snapshots` over `day_utc` with $\pm 95\%$
   confidence ribbons.
3. **Convergence (`View B — Matches 1..N`):** Multi-version `rating_snapshots` aligned at $x = 0$ by
   `matches_played` (`Match 1..N`) to compare convergence speed across versions.

Add `tools/shots.tsx` + `docs/TESTING.md` scenarios and verify via `npm run shots`, `npm run test`,
and `npx vitest run`.

---

## 11. Multi-Mac-Mini Daisy-Chained Arena Architecture (Dynamic Shared Pool)

Scale continuous ladder execution from 1 Mac mini to 2–4 identical Apple Silicon Mac minis sharing
one `/Volumes/Archive` SSD attached to the primary host, giving linear ~2–4× settling throughput
across all ladders while keeping `/Volumes/Archive`, smoke testing, and GCS archival single-owner.

### 1. Physical Topology & Host Roles

- **Homogeneous hardware:** All minis (`mini-1`..`mini-4`) must be identical Mac mini specs so
  ratings remain directly comparable across runners without heterogeneous timer scaling.
- **Thunderbolt Bridge private interconnect (`bridge0`, `10.10.0.0/24`):**
  - Connect minis via short (0.5 m–1 m) Intel-certified Thunderbolt 4/5 cables using the **rear**
    Thunderbolt ports (front USB-C ports are USB 3 only). Assign static IPs on `bridge0`
    (`mini-1` = `10.10.0.1`, `mini-2` = `10.10.0.2`, `mini-3` = `10.10.0.3`, `mini-4` =
    `10.10.0.4`, no DHCP).
  - **Port layout (never form a loop):** `mini-1` has 3 rear Thunderbolt ports (1 for
    `/Volumes/Archive`, 2 free), so 2–3 minis form a direct star (`mini-2 — mini-1 — mini-3`) with
    zero intermediate hops, and 4 minis use a single daisy-chain hop
    (`mini-2 — mini-1 — mini-3 — mini-4`) bridged at L2 by macOS `bridge0`. (Note: in a 4-mini
    chain, rebooting `mini-3` temporarily disconnects `mini-4` from `10.10.0.1`; `mini-4` buffers
    logs locally and keeps playing hot agents until `bridge0` returns.)
  - **Independent WAN/tunnel uplink:** Give each mini LAN Ethernet + its own `ai.pkmn.tunnel`
    (`-L 127.0.0.1:1234:127.0.0.1:1234` to `pkmn.ai`, plus distinct reverse SSH ports `2221`–`2224`
    or `ProxyJump` through `mini-1` over `10.10.0.0/24`). Workers keep claiming and completing
    matches on `pkmn.ai` even while `mini-1` is rebooting or running nightly maintenance.
- **Primary vs. Worker role split (only 2 `.env` vars per host: `ARENA_RUNNER_ID`, `ARENA_ROLE`):**
  - **Primary (`mini-1`, `ARENA_ROLE=primary`):** Owns `/Volumes/Archive`, runs rated matches, and
    is the sole owner of pending submission smoke tests (`processPendingSubmissions`), upstream
    artifact pulls + cold archival (`/Volumes/Archive/cold-agents/`), daily log compression
    (`compressCompletedDays`), `<ladderId>-logs.tar.zst` uploads (`publishLadderArchive`), nightly
    `maintenance.sh` / `archive.sh` (`private/audit`, monthly rollups, GCS `rsync`, SQLite backups),
    and the local Archive Hub daemon (`10.10.0.1:1235`).
  - **Workers (`mini-2`..`mini-4`, `ARENA_ROLE=worker`):** Internal 256 GB SSD only (no external
    drive, no `ai.pkmn.maintenance.plist` archive job, no GCS credentials). Maintain their own
    110 GB native / 32 GB Podman hot cache, pull missing/evicted `.tar.zst` cold agents from
    `http://10.10.0.1:1235`, run rated matches continuously, and push completed `.log` files back
    to `10.10.0.1:1235` via a durable local spool/outbox.

### 2. Archive Hub on Primary (`arena/hub.ts`) — No SMB/NFS

Avoid macOS headless SMB/NFS mounts (stale-mount hangs on reboot, TCC issues on external APFS) and
avoid sharing raw block devices (APFS is single-host). Instead, run a minimal standalone
`LaunchDaemon` (`ai.pkmn.archive-hub.plist`) on `mini-1` under `taskpolicy -b`, bound strictly to
`10.10.0.1:1235` (hardcoded, no URL env vars) and authenticated with `Bearer $ARENA_SECRET`:

- **`GET /cold-agents/:target.tar.zst`** (and `HEAD` with `X-Content-Sha256`): streams static
  bytes directly from `/Volumes/Archive/cold-agents/` via `fs.createReadStream` (minimal CPU/RAM,
  zero decompression on `mini-1`, ~0.2–0.5 s over Thunderbolt for a 500 MiB bundle). Workers verify
  SHA-256 and unpack/load locally onto their own internal NVMe / Podman VM.
- **`PUT /logs/:ladderId/:day/:filename`** (`<matchId>a.log` / `<matchId>b.log`): idempotently
  writes via `writeFileAtomic` into `/Volumes/Archive/logs/<ladderId>/<day>/`.
- **`GET /health`:** reports `/Volumes/Archive` mount state and free bytes.
- **Why standalone from `ai.pkmn.arena`:** Deploying or restarting `ai.pkmn.arena` on `mini-1`
  never interrupts workers pulling cold agents or flushing logs.
- **One-time `authToken` & smoke-test races solved automatically:** Only `mini-1` polls
  `/api/arena/pending-submissions`, runs smoke tests, pulls upstream artifacts, writes
  `/Volumes/Archive/cold-agents/<target>.tar.zst`, and calls `POST /api/arena/artifacts/:id/archived`
  to wipe `auth_token_encoding`. Workers never need upstream URLs or private tokens—they hydrate
  exclusively from `10.10.0.1:1235` once `activatedVersionIds` includes the version (and still prune
  wiped versions via `knownVersionIds`).
- **Worker offline spooling (`arena/db/schema/outbox.sql`):** Add `'archive-log'` queue entries
  (or `/opt/arena/state/log-spool/`) so if `mini-1` is rebooting or in maintenance, workers keep
  playing hot agents and flush buffered `.log` files automatically once `10.10.0.1:1235` returns.
- **UTC day-rollover race guard:** Delay `compressCompletedDays` on `mini-1` until 15 minutes past
  `00:00 UTC` (and after in-flight matches from the prior UTC day complete). If a late spooled
  worker log arrives for an already-compressed `YYYY-MM-DD`, merge/re-pack that day's
  `YYYY-MM/YYYY-MM-DD.tar.zst` instead of leaving a stranded loose directory.

### 3. Server-Side Match Claiming & Concurrency (`server/arena.ts`, `server/ratings.ts`, `db/`)

Move match selection, `matchId` minting, and team sampling off the Mac mini onto `pkmn.ai`:

- **`POST /api/arena/claim-match`:** Accepts `{runnerId, hotVersionIds, unavailableVersionIds}`
  and atomically:
  1. Drops expired leases (default 25 min TTL, refreshed on every runner heartbeat).
  2. Builds `LadderMatchState` for each playable ladder using the requesting runner's residency
     multipliers (`{1.00, 1.05, 1.15}` from `hotVersionIds`) and excluding `unavailableVersionIds`.
  3. **In-flight active-learning adjustment (`selectNextArenaMatch`):** Applies virtual updates for
     all active leases on *other* runners—advancing virtual `globalMatchCount` and per-ladder
     `lastMatchNumber`, incrementing virtual `pairMatches[i, j]`, and damping in-flight
     `(ladderId, i, j)` pairs (plus adding expected Fisher information $v(\Delta; \nu_0, \nu_1)$ to
     a temporary precision/covariance downdate) so two minis never pick the exact same pairing
     simultaneously while still allowing the same agent version to face *different* opponents in
     parallel across minis.
  4. Mints the authoritative monotonic `matchId` (`<ladderId>-<0000001>`) from a server SQLite
     counter table (retiring per-mini `arena/db/ladder-counters.ts` ID minting and eliminating
     duplicate-ID collisions).
  5. Samples the match PRNG seed and teams (accounting for in-flight `pools` roster exposure and
     team-use counts so concurrent VGC matches stay balanced) and returns the full assignment.
- **`POST /api/arena/release-match`:** Explicitly releases a lease if a match aborts with an
  `INFRA_VOID_REASONS` fault before `match-complete`.
- **Server-side auto-quarantine (`db/agent-versions.ts`, `db/matches.ts`):** Move per-version
  `total_games`, `total_faults`, and `consecutive_faults` tracking from each mini's local
  `local_agents` table into `pkmn.ai` SQLite (updated inside `recordCompletedMatch`, reset on
  `unquarantine`) so the 10-consecutive-fault / >20% fault-rate quarantine threshold works
  consistently across all runners instead of fragmenting by host.

### 4. Multi-Runner Live State, UI, Watchdogs & Discord (`server/arena.ts`, `server/render.tsx`, `server/admin.tsx`, `server/discord.ts`)

- **Per-runner state registry (`Map<string, RunnerState>`):** Replace singleton `currentLive`,
  `latestReceivedLive`, `liveSmokeTesting`, `lastArenaSystem`, `livePublishTimer`, and
  `watchdogTimer` in `server/arena.ts` with a map keyed by `runnerId` (included in every heartbeat
  and `match-complete` payload).
  - Each runner gets an independent 15-minute watchdog; a wedged `mini-2` alerts staff naming
    `mini-2` without marking the entire arena stale while `mini-1`/`mini-3`/`mini-4` keep running.
  - Retain per-match `livePrivacyByMatch` jitter/delay identically across concurrent non-`random`
    matches.
- **`/api/live.json`, `/api/battles/stream` & `/arena/battles/`:**
  - Expose `runners` / `liveMatches` sorted deterministically by `runnerId` (mirroring tournament
    multi-table broadcasts), rendering concurrent live match cards (with uppercase `P1`/`P2` labels
    and per-runner live viewers for `random` ladders) cleanly from `375px` to desktop.
- **`/admin` Host Health (`server/admin.tsx`):** Show one system card/row per runner (`mini-1`
  Primary with `/Volumes/Archive`, backup, audit, and GCS status; `mini-2`..`mini-4` Workers with
  CPU/RAM/internal SSD/outbox/heartbeat age/Podman status).
- **Discord notifications (`server/discord.ts`):** Track notified live matches in a bounded
  `Set<string>` of `matchId`s instead of a single `lastNotifiedMatchId` so simultaneous matches
  notify accurately without races.

### 5. Security, Firewall & Operations (`arena/config/`, `arena/scripts/`, `arena/SETUP.md`)

- **`arena/config/pf.anchor`:**
  - Keep `block return out quick from any to any user { 591, 592 }` unchanged (already blocks
    untrusted agents from reaching `10.10.0.0/24`, `lo0`, or WAN).
  - On `mini-1`: allow inbound TCP `1235` on `bridge0` strictly from `10.10.0.0/24`; block `1235`
    on all other interfaces and keep inbound TCP `22` blocked on `! lo0`.
  - On workers: optionally allow inbound TCP `22` on `bridge0` strictly from `10.10.0.1` for
    `ProxyJump` admin access from `mini-1`.
- **Zero-downtime rolling deploys & setup:**
  - Extend `arena/scripts/setup-arena.sh` with `--role=primary|worker` (installing
    `ai.pkmn.archive-hub.plist` and `ai.pkmn.maintenance.plist` on primary only, and configuring
    static `bridge0` IPs and role-appropriate `pf.anchor`).
  - Deploy hosts sequentially (`mini-1`, then `mini-2`..`mini-4`) using existing local
    `deploy.lock` + `match.lock` draining so at least $K - 1$ minis remain playing at all times.

### 6. Verification Plan

- **Unit & integration tests:** Add focused `vitest` tests covering concurrent `claim-match`
  virtual in-flight damping, lease expiry/release, monotonic server-minted `matchId`s, concurrent
  `pools` exposure balancing, server-side cross-runner auto-quarantine, Archive Hub cold-agent
  streaming + SHA-256 verification + offline log spool flush + late-day `.tar.zst` merge, and
  per-runner watchdogs/heartbeats.
- **UI & visual regression:** Update `tools/shots.tsx` and `docs/TESTING.md` with multi-runner
  `/arena/battles/` (2 and 4 concurrent matches, mixed `random` + hidden-team ladders, 1 stale
  runner) and `/admin` multi-host scenarios; verify `npm run shots -- --only battles,admin`
  (`375px`–`desktop`, light & dark) and full `npm test`.

---

## 12. Optional: Migrate `pkmn.ai` VPS to OVHcloud US (`VPS-2 2027`, Vint Hill, VA)

Migrating the current VPS (`1 vCPU` / `1.9 GiB` RAM / `0 B` swap / `49 GB` disk, \$12/mo) to
**OVHcloud US `VPS-2 2027`** in **`US - East - Vint Hill` (VA)** gives **4× the CPU and 4× the
RAM** for less per month:

- **Specs:** 4 vCores / 8 GB RAM / 75 GB NVMe SSD / 1 Gbps unlimited traffic / IPv4 + IPv6 / daily
  automatic backup included / \$0 setup fee.
- **Pricing (verified Dec 2026 on `us.ovhcloud.com`):** **\$10.00/mo** month-to-month (no
  commitment), **\$9.50/mo** on 6-month (\$57.00), or **\$8.50/mo** on 12-month (\$102.00/yr).
  *(Note: `VPS-1` and `VPS-3` are EU-only; select `VPS-2 2027` in `US - East - Vint Hill`.)*

### Phase 1: Provision & Bootstrap the New OVHcloud VPS (Zero Downtime)

1. **Push `main` (`git push`) and order `VPS-2 2027`** on `us.ovhcloud.com` (`US - East - Vint Hill`,
   **Ubuntu 26.04 LTS** — ships **OpenSSL 3.5** + **nginx 1.28** for native `X25519MLKEM768`
   post-quantum origin TLS and **OpenSSH 10.2** for native `mlkem768x25519-sha256` SSH; if
   OVHcloud's order template is still 24.04, run `do-release-upgrade` to 26.04 *before* Step 2;
   attach your rotated **RSA-4096** admin SSH key). Add a temporary `~/.ssh/config` alias
   `Host pkmn-new` pointing at `<NEW_IP>` (OVHcloud Ubuntu images default to the `ubuntu` sudo user;
   run `sudo -i` for the root bootstrap steps in [docs/SETUP.md](docs/SETUP.md)).
2. **Base OS, `pkmn` user, PQC SSH hardening, `ufw`, `tunnel` user, Node, `nginx`, `certbot`:**
   Follow [docs/SETUP.md](docs/SETUP.md) on `pkmn-new` (`adduser pkmn`, `ufw`, `sqlite3`/`zstd`/`git`/`build-essential`,
   `arena-blacklist.conf`, `n` Node LTS matching current `node -v`, `/var/lib/pkmn`, `/etc/sudoers.d/pkmn`):
   - **SSH host keys, PQ KEX & key-type policy:** Regenerate host keys as **RSA-4096** + **ECDSA
     P-384** (dropping legacy DSA and 256-bit ECC `ed25519`/P-256 host keys) and install
     `/etc/ssh/sshd_config.d/10-pqc-hardening.conf` enforcing PQ-only `KexAlgorithms`
     (`mlkem768x25519-sha256,sntrup761x25519-sha512,sntrup761x25519-sha512@openssh.com`) and
     `PubkeyAcceptedAlgorithms rsa-sha2-512,rsa-sha2-256,ecdsa-sha2-nistp384,ecdsa-sha2-nistp521`,
     plus `~pkmn/.ssh/config` with `KexAlgorithms ^mlkem768x25519-sha256,sntrup761x25519-sha512,sntrup761x25519-sha512@openssh.com`.
   - **Audit `~pkmn/.ssh/authorized_keys`:** Populate only the two rotated **RSA-4096** admin laptop
     keys (`13"` and `16"`; do **not** carry over the old VPS's legacy RSA-2048 or Ed25519 keys).
   - **`tunnel` user:** Copy `arena/config/sshd-tunnel.conf` to
     `/etc/ssh/sshd_config.d/arena-tunnel.conf` and authorize `arena`'s pre-generated **RSA-4096**
     tunnel key (`~pkmn/.ssh/id_rsa_tunnel.pub` on `arena`, not the old `id_ed25519_tunnel`) in
     `/etc/ssh/authorized_keys/tunnel`.
   - Add a 2 GB swapfile (optional safety net for bursty builds):
     ```sh
     fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
     echo '/swapfile none swap sw 0 0' >> /etc/fstab
     ```
3. **Clone repos & generate fresh RSA-4096 deploy keys + transfer secrets:**
   - On `pkmn-new` as `pkmn`, generate **fresh RSA-4096** deploy keys (`id_rsa_wiki`,
     `id_rsa_pkmn_private`; do **not** copy old Ed25519 keys from the old VPS), configure them in
     `~pkmn/.ssh/config`, and add their `.pub` keys on GitHub: `pkmn/wiki` (read/write) and
     `pkmn/private` (read-only; see [private/SETUP.md](private/SETUP.md)).
   - While in `pkmn/private` -> **Settings -> Deploy keys**, also add `arena`'s pre-generated
     `~pkmn/.ssh/id_rsa_pkmn_private.pub` (RO), switch `arena`'s `~pkmn/.ssh/config` `IdentityFile`
     from `~/.ssh/id_ed25519_pkmn_private` to `~/.ssh/id_rsa_pkmn_private`, verify
     `ssh arena 'git -C /opt/arena/repo/private fetch --dry-run'`, and revoke `arena`'s old Ed25519
     deploy key.
   - As `pkmn`: clone `pkmn/ai` to `/home/pkmn/ai`, `pkmn/wiki` to `/home/pkmn/ai/wiki`, and
     `pkmn/private` to `/home/pkmn/ai/private`.
   - Copy `.env` (`chmod 600`) from the old VPS to `/home/pkmn/ai/.env`.
   - Run initial compile/submodules/sim setup (`npm install --omit=dev && npm run compile && node build/tools/setup --submodules-only && npm run build`) and install any non-default `sim/<ver>/` directories present on the old VPS.
4. **Configure Nginx & Let's Encrypt P-384 TLS before DNS cutover:**
   - Link `config/nginx.conf`, generate `/etc/nginx/conf.d/cloudflare.conf`, and link
     `private/nginx.conf` if used.
   - To avoid TLS downtime during cutover, either:
     - Temporarily `rsync -a` `/etc/letsencrypt/` from the old VPS so Nginx starts immediately, then
       **right after DNS cutover** force-reissue **both `pkmn.ai` and `pkmn.cc`** off P-256 onto
       **P-384** (`secp384r1`):
       ```sh
       sudo certbot certonly --nginx --force-renewal --key-type ecdsa --elliptic-curve secp384r1 -d pkmn.ai -d www.pkmn.ai
       sudo certbot certonly --nginx --force-renewal --key-type ecdsa --elliptic-curve secp384r1 -d pkmn.cc -d www.pkmn.cc
       sudo nginx -t && sudo service nginx reload
       ```
     - **Or** issue fresh P-384 certs directly on cutover (`certbot --nginx --key-type ecdsa --elliptic-curve secp384r1 -d pkmn.ai -d www.pkmn.ai`, temporarily setting Cloudflare SSL to Full during issuance and immediately restoring **Full (strict)**).
   - Verify `/etc/letsencrypt/renewal/pkmn.{ai,cc}.conf` both record `key_type = ecdsa` and
     `elliptic_curve = secp384r1` so future renewals stay off P-256 (Let's Encrypt's Gen Y `YE*` ->
     `Root YE` -> `ISRG Root X2` chain above the leaf is already P-384).
   - Enable all systemd units under `/home/pkmn/ai/config/*.{service,timer}` (keep
     `pkmn.ai-server` and timers **stopped** until the final DB sync below).

### Phase 2: Coordinated Cutover (Brief Maintenance Window, ~2–3 min)

> [!IMPORTANT]
> Keep the old VPS alive until the Mac mini (`arena`) reverse tunnel is verified on the new VPS —
> `arena` binds `sshd` to `127.0.0.1:22`, so losing the tunnel before switching `/etc/hosts` would
> require LAN access to `arena.local`.

1. **Pause Arena matchmaking cleanly** (per `AGENTS.md`, `maintenance.lock` is PID-checked by `ai.pkmn.arena` — write a live PID, then wait for any active match to finish):
   ```sh
   ssh arena '
     sleep 3600 </dev/null >/dev/null 2>&1 &
     PID=$!
     printf "%s\n" "$PID" > /opt/arena/state/maintenance.lock.tmp.$$ &&
       mv -f /opt/arena/state/maintenance.lock.tmp.$$ /opt/arena/state/maintenance.lock
   '
   # Wait until /opt/arena/state/match.lock clears (verify via /admin or `ssh arena "ls /opt/arena/state"`)
   ```
2. **Put old VPS in maintenance mode and stop writers:**
   ```sh
   ssh pkmn@pkmn.ai 'touch /home/pkmn/ai/.maintenance && sudo service pkmn.ai-server stop'
   ssh pkmn@pkmn.ai 'sudo systemctl stop "pkmn.ai-*.timer"'
   ```
3. **Snapshot & sync authoritative state (SQLite, backups, chat logs, battle logs, wiki):**
   ```sh
   # Consistent SQLite snapshot on old VPS
   ssh pkmn@pkmn.ai 'sqlite3 /var/lib/pkmn/arena.sqlite ".backup /tmp/arena-migrate.sqlite"'
   # Stream from old -> new (via laptop or direct scp)
   scp -3 pkmn@pkmn.ai:/tmp/arena-migrate.sqlite pkmn@pkmn-new:/var/lib/pkmn/arena.sqlite
   ssh pkmn@pkmn-new 'chmod 0600 /var/lib/pkmn/arena.sqlite && rm -f /var/lib/pkmn/arena.sqlite-{wal,shm}'
   # Sync remaining /var/lib/pkmn state (backups, alert-state.json, etc.), chat logs, and battle logs
   # (Run via laptop staging dir or temporary key between hosts, excluding arena.sqlite*)
   rsync -az --exclude 'arena.sqlite*' /var/lib/pkmn/ ...
   rsync -az /home/pkmn/ai/chat/ /home/pkmn/ai/public/arena/ladders/ /home/pkmn/ai/public/arena/tournaments/ ...
   ssh pkmn@pkmn-new 'git -C /home/pkmn/ai/wiki pull --ff-only'
   ```
4. **Start services on `pkmn-new` and smoke-test locally:**
   ```sh
   ssh pkmn@pkmn-new '
     sudo systemctl start pkmn.ai-server "pkmn.ai-*.timer"
     sudo nginx -t && sudo service nginx reload
     curl -fsS http://127.0.0.1:1234/arena.json >/dev/null
     curl -fsS http://127.0.0.1:1234/arena/ >/dev/null
   '
   ```
5. **Switch Mac mini (`arena`) SSH tunnel, rotated tunnel key & PQ `sshd` BEFORE switching laptop/DNS:**
   While `ssh arena` still works through the old VPS (and `maintenance.lock` is held with
   `match.lock` clear — do **not** run `setup-arena.sh` here while holding `maintenance.lock`, since
   `setup-arena.sh` waits on `maintenance.lock`):
   ```sh
   # Inspect new VPS RSA-4096 / ECDSA P-384 host keys on laptop first
   ssh-keyscan -t rsa,ecdsa <NEW_IP>
   # On arena: install updated `sshd-arena.conf` (PQ KEX) & tunnel plist (RSA-4096 `id_rsa_tunnel`
   # + PQ KEX), point `/etc/hosts` + `known_hosts` at `<NEW_IP>`, and reload `ai.pkmn.tunnel`
   ssh -t arena '
     cd /opt/arena/repo && git pull --ff-only origin main
     sudo cp arena/config/sshd-arena.conf /etc/ssh/sshd_config.d/100-arena-hardening.conf
     sudo chown root:wheel /etc/ssh/sshd_config.d/100-arena-hardening.conf && sudo chmod 0644 /etc/ssh/sshd_config.d/100-arena-hardening.conf
     sudo /usr/sbin/sshd -t
     sudo cp arena/config/ai.pkmn.tunnel.plist /Library/LaunchDaemons/ai.pkmn.tunnel.plist
     sudo chown root:wheel /Library/LaunchDaemons/ai.pkmn.tunnel.plist && sudo chmod 0644 /Library/LaunchDaemons/ai.pkmn.tunnel.plist
     sudo sed -i "" "s/.*[[:space:]]pkmn\.ai$/<NEW_IP>\tpkmn.ai/" /etc/hosts
     ssh-keygen -R pkmn.ai && ssh-keyscan -t rsa,ecdsa <NEW_IP> | sed "s/^<NEW_IP>/pkmn.ai/" >> ~/.ssh/known_hosts
     sudo launchctl bootout system/ai.pkmn.tunnel 2>/dev/null || true
     sudo launchctl bootstrap system /Library/LaunchDaemons/ai.pkmn.tunnel.plist
   '
   ```
   Verify the Mac mini tunnel landed on `pkmn-new` (`ssh pkmn@pkmn-new 'ss -ltn | grep 127.0.0.1:2222'`),
   then point your laptop's `~/.ssh/config` `Host pkmn.ai` to `<NEW_IP>` and verify
   `ssh arena 'hostname'` works through the new VPS.
6. **Flip Cloudflare DNS `A` and `AAAA` records** for **both `pkmn.ai` and `pkmn.cc`** (`@`, `www`,
   and `*`) to `<NEW_IP>` (update or remove any stale `AAAA` records; keep `Proxied` and verify
   Cloudflare SSL/TLS stays **Full (strict)** on both zones). Since Cloudflare proxies traffic,
   cutover is effectively instant. If you temporarily copied `/etc/letsencrypt/` in Phase 1 Step 4,
   run the P-384 `certbot certonly --force-renewal` commands for `pkmn.ai` and `pkmn.cc` now.
7. **Resume Arena matchmaking & verify end-to-end (including PQC TLS + SSH):**
   ```sh
   ssh arena '
     PID="$(cat /opt/arena/state/maintenance.lock 2>/dev/null || true)"
     rm -f /opt/arena/state/maintenance.lock
     [[ "$PID" =~ ^[0-9]+$ ]] && kill "$PID" 2>/dev/null || true
   '
   # Verify origin PQ TLS (`X25519MLKEM768`) + P-384 leaf directly against <NEW_IP> (using OpenSSL 3.5+)
   echo | openssl s_client -connect <NEW_IP>:443 -servername pkmn.ai -groups X25519MLKEM768 2>&1 \
     | grep -E 'Negotiated TLS1.3 group|Peer signature|Protocol|Cipher'
   echo | openssl s_client -connect <NEW_IP>:443 -servername pkmn.ai 2>/dev/null \
     | openssl x509 -noout -text | grep -E 'Public-Key:|NIST CURVE|Issuer:'
   # Verify browser -> Cloudflare PQ TLS (`X25519MLKEM768`)
   nscurl --tls-diagnostics https://pkmn.ai
   # Verify PQ SSH KEX (`mlkem768x25519-sha256`) + non-256-bit-ECC host keys on both hops & arena tunnel
   ssh -vv -o BatchMode=yes arena true 2>&1 | grep -E 'kex: (algorithm|host key algorithm):'
   ssh arena 'env -i /usr/bin/ssh -vv -o BatchMode=yes -o PreferredAuthentications=none tunnel@pkmn.ai 2>&1 | grep -E "kex: (algorithm|host key algorithm):"'
   ```
   Check `https://pkmn.ai/arena/`, `https://pkmn.ai/admin/` (VPS telemetry, Arena heartbeat,
   `127.0.0.1:2222` tunnel status, TLS expiry), and Discord sync (`journalctl -fu pkmn.ai-server`).
8. **Decommission old VPS & clean up old keys** after 48–72 hours of clean operation (remove
   `/tmp/arena-migrate.sqlite` first, revoke old Ed25519 deploy keys on GitHub, remove old
   `id_ed25519_tunnel` / `id_ed25519_pkmn_private` on `arena`, and cancel the old droplet).

---

## 13. Admin Cookie Detection & "View As Public" Toggle on Public Pages

For public pages that want to surface additional admin-only controls or diagnostics inline when an
admin is signed in, detect the admin session cookie server-side and render a third `1.5rem × 1.5rem`
SVG icon button directly to the left of `#theme-toggle` inside `#top-controls` (`static/build.tsx`,
`static/style/index.css`) so admins can toggle between admin view and an exact public preview.

### Behavior & Caching

- **Server-side gate:** Check the signed admin session cookie on dynamically rendered routes.
  Never emit admin-only markup or data to unauthenticated / non-admin requests.
- **Cache safety:** Set `Vary: Cookie` and `Cache-Control: private, no-store` on admin-rendered
  responses so admin-only DOM never enters shared proxies or caches.
- **Client toggle (`#view-as-toggle`):** Placed immediately before `#theme-toggle` in
  `#top-controls`, inheriting plain `var(--fg-color)` (no color change on toggle — the open vs.
  slashed eye glyph communicates state). Toggles `aria-pressed`, updates `title`/`aria-label`
  (`Viewing as admin — click to view as public` / `Viewing as public — click to return to admin
  view`), and hides/shows `.admin-only` elements (optionally persisted in `sessionStorage`).

### Exact SVGs (`20 × 20` viewBox, `strokeWidth='2'`, matching `#theme-toggle` and `#account-link`)

**Viewing as admin (open eye):**

```tsx
<svg className='view-as-icon view-as-admin' viewBox='0 0 20 20' aria-hidden='true'>
  <path
    d='M2 10s3-5.5 8-5.5S18 10 18 10s-3 5.5-8 5.5S2 10 2 10Z'
    fill='none'
    stroke='currentColor'
    strokeWidth='2'
    strokeLinejoin='round'
  />
  <circle cx='10' cy='10' r='2.2' fill='currentColor' />
</svg>
```

**Viewing as public (slashed eye):**

```tsx
<svg className='view-as-icon view-as-public' viewBox='0 0 20 20' aria-hidden='true'>
  <path
    d='M2 10s3-5.5 8-5.5S18 10 18 10s-3 5.5-8 5.5S2 10 2 10Z'
    fill='none'
    stroke='currentColor'
    strokeWidth='2'
    strokeLinejoin='round'
  />
  <path
    d='M3.5 16.5L16.5 3.5'
    fill='none'
    stroke='currentColor'
    strokeWidth='2'
    strokeLinecap='round'
  />
</svg>
```

---

## 14. Embeddable Dynamic SVG Rating Badges

Revisit once more Arena competitors maintain public/open-source repositories. Serve lightweight
shields-style dynamic SVG badges (e.g. `GET /projects/:slug/badge.svg?ladder=rby`) rendering an
agent's current active rank and rating (`pkmn.ai RBY | #1 · 1714 ±26`, or `Elo + GXE`) directly
from SQLite standings, with a copyable Markdown snippet on `/projects/:slug/` (or
`/account/`) for embedding in GitHub READMEs and papers.

---

## 15. Post-Quantum Cryptography Follow-Ups (`arena` Host Keys, `ssh-mldsa44-ed25519`, WebPKI MTCs)

Follow-ups to the Dec 2026 PQC hardening pass that are independent of the OVHcloud VPS migration:

1. **Rotate `arena` Mac mini `sshd` host keys off 256-bit ECC:**
   Currently `arena` advertises default `ssh_host_ed25519_key` and P-256 `ssh_host_ecdsa_key`
   alongside its 3072-bit `ssh_host_rsa_key` (low urgency since `arena` `sshd` is loopback-only
   behind the PQ-KEX tunnel). During a maintenance window (`maintenance.lock` held, `match.lock`
   clear): regenerate `/etc/ssh/ssh_host_rsa_key` at 4096-bit and `/etc/ssh/ssh_host_ecdsa_key` at
   P-384, remove `/etc/ssh/ssh_host_ed25519_key*`, pin `HostKey /etc/ssh/ssh_host_rsa_key` +
   `HostKey /etc/ssh/ssh_host_ecdsa_key` in `arena/config/sshd-arena.conf`, and refresh
   `known_hosts` for `[127.0.0.1]:2222` on both admin laptops.
2. **Migrate SSH auth & host keys from RSA-4096 stopgap to hybrid `ssh-mldsa44-ed25519`:**
   Ubuntu 26.04 ships OpenSSH 10.2 (no ML-DSA auth yet), macOS 27 `/usr/bin/ssh` 10.5p1 uses the
   pre-final `@openssh.com` suffix, and GitHub does not yet accept ML-DSA user keys. Once Ubuntu,
   macOS, and GitHub all support finalized OpenSSH 10.6+ `ssh-mldsa44-ed25519`, rotate admin,
   tunnel, deploy, and host keys from RSA-4096 to `ssh-mldsa44-ed25519` and update
   `PubkeyAcceptedAlgorithms` in `docs/SETUP.md`, `arena/config/sshd-arena.conf`, and
   `arena/config/sshd-tunnel.conf`.
3. **Migrate WebPKI certificates (Cloudflare edge & Let's Encrypt origin) to ML-DSA / MTCs:**
   - **Origin (`pkmn.ai` & `pkmn.cc`):** Switch Certbot off the interim P-384 leaf certificates once
     Let's Encrypt ships general-availability Merkle Tree Certificates (MTCs) / ML-DSA ACME
     issuance.
   - **Cloudflare edge:** Track Cloudflare's transition of Universal SSL edge certificates off the
     Google Trust Services WE1 P-256 leaf/intermediate onto P-384 / post-quantum certs (browser ->
     Cloudflare TLS key exchange is already `X25519MLKEM768`).
4. **Retire legacy Ed25519 GitHub Signing keys (when/if 256-bit ECC breaks publicly):**
   Keep historical Ed25519 signing keys only for Verified badges while no practical forgery exists;
   delete them from GitHub **Settings -> SSH and GPG keys -> Signing keys** if a practical 256-bit
   ECC attack becomes public.
