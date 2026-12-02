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

1. **Order `VPS-2 2027`** on `us.ovhcloud.com` (`US - East - Vint Hill`, Ubuntu 24.04 LTS, attach
   your admin SSH key). Add a temporary `~/.ssh/config` alias `Host pkmn-new` pointing at
   `<NEW_IP>` (OVHcloud Ubuntu images default to the `ubuntu` sudo user; run `sudo -i` for the root
   bootstrap steps in [docs/SETUP.md](docs/SETUP.md)).
2. **Base OS, `pkmn` user, `ufw`, `tunnel` user, Node, `nginx`, `certbot`:**
   Follow [docs/SETUP.md](docs/SETUP.md) on `pkmn-new` (`adduser pkmn`, key-only SSH, `ufw`,
   `sqlite3`/`zstd`/`git`/`build-essential`, `arena-blacklist.conf`, `tunnel` user + copy
   `/etc/ssh/authorized_keys/tunnel` and `/etc/ssh/sshd_config.d/arena-tunnel.conf` from the old
   VPS, `n` Node LTS matching current `node -v`, `/var/lib/pkmn`, `/etc/sudoers.d/pkmn`).
   - Add a 2 GB swapfile (optional safety net for bursty builds):
     ```sh
     fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
     echo '/swapfile none swap sw 0 0' >> /etc/fstab
     ```
3. **Clone repos & transfer deploy keys + secrets:**
   - Generate new SSH deploy keys on `pkmn-new` (or copy existing ones from `~pkmn/.ssh/`) and add
     them to GitHub: `pkmn/wiki` (read/write) and `pkmn/private` (read-only; see
     [private/SETUP.md](private/SETUP.md)).
   - As `pkmn`: clone `pkmn/ai` to `/home/pkmn/ai`, `pkmn/wiki` to `/home/pkmn/ai/wiki`, and
     `pkmn/private` to `/home/pkmn/ai/private`.
   - Copy `.env` (`chmod 600`) from the old VPS to `/home/pkmn/ai/.env`.
   - Run initial compile/submodules/sim setup (`npm install --omit=dev && npm run compile && node build/tools/setup --submodules-only && npm run build`) and install any non-default `sim/<ver>/` directories present on the old VPS.
4. **Configure Nginx & TLS before DNS cutover:**
   - Link `config/nginx.conf`, generate `/etc/nginx/conf.d/cloudflare.conf`, and link
     `private/nginx.conf` if used.
   - To avoid TLS downtime during cutover, either copy `/etc/letsencrypt/` from the old VPS
     (`rsync -a` as root) so Nginx starts immediately with the valid cert, **or** temporarily set
     Cloudflare SSL to Full during cutover and run `certbot --nginx -d pkmn.ai -d www.pkmn.ai`
     right after DNS switches (then switch Cloudflare back to **Full (strict)**).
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
5. **Switch Mac mini (`arena`) SSH tunnel BEFORE switching laptop/DNS:**
   While `ssh arena` still works through the old VPS:
   ```sh
   # Grab new VPS host key (on laptop)
   ssh-keyscan -t ed25519 <NEW_IP>
   # On arena: update /etc/hosts `pkmn.ai` entry to <NEW_IP>, update ~/.ssh/known_hosts for pkmn.ai,
   # and bounce ai.pkmn.tunnel (connection drops briefly as tunnel reconnects to <NEW_IP>)
   ssh -t arena '
     sudo sed -i "" "s/.*[[:space:]]pkmn\.ai$/<NEW_IP>\tpkmn.ai/" /etc/hosts
     ssh-keygen -R pkmn.ai && ssh-keyscan -t ed25519 <NEW_IP> | sed "s/^<NEW_IP>/pkmn.ai/" >> ~/.ssh/known_hosts
     sudo launchctl kickstart -k system/ai.pkmn.tunnel
   '
   ```
   Verify the Mac mini tunnel landed on `pkmn-new` (`ssh pkmn@pkmn-new 'ss -ltn | grep 127.0.0.1:2222'`),
   then point your laptop's `~/.ssh/config` `Host pkmn.ai` to `<NEW_IP>` and verify
   `ssh arena 'hostname'` works through the new VPS.
6. **Flip Cloudflare DNS `A` (and `AAAA`) records** for `pkmn.ai`, `www`, and `*` to `<NEW_IP>`
   (still `Proxied`). Since Cloudflare proxies traffic, cutover is effectively instant.
7. **Resume Arena matchmaking & verify end-to-end:**
   ```sh
   ssh arena '
     PID="$(cat /opt/arena/state/maintenance.lock 2>/dev/null || true)"
     rm -f /opt/arena/state/maintenance.lock
     [[ "$PID" =~ ^[0-9]+$ ]] && kill "$PID" 2>/dev/null || true
   '
   ```
   Check `https://pkmn.ai/arena/`, `https://pkmn.ai/admin/` (VPS telemetry, Arena heartbeat,
   `127.0.0.1:2222` tunnel status, TLS expiry), and Discord sync (`journalctl -fu pkmn.ai-server`).
8. **Decommission old VPS** after 48–72 hours of clean operation (remove `/tmp/arena-migrate.sqlite`
   first, revoke old deploy keys on GitHub, and cancel the old droplet).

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
from SQLite/cached standings, with a copyable Markdown snippet on `/projects/:slug/` (or
`/account/`) for embedding in GitHub READMEs and papers.
