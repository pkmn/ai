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
     `(ladderId, i, j)` pairs (plus adding expected Fisher information $v(\Delta; \sigma_\tau, \kappa)$ to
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

---

## 16. Elo Precision Projections: Modeling Recently-Active Version Re-Uploads

`ratings.projectArenaEloPrecision` (`server/ratings.ts`) and `arena.projectArenaLadderPrecision`
(`server/arena.ts`) currently simulate the active-learning cross-ladder scheduler over the
*current* active roster with fixed expected ratings and no synthetic future submissions. If real
ladder convergence slows noticeably because active competitors keep uploading fresh challengers
every 14 days, extend the rollout to model **recently-active re-uploads** without triggering a
day-0 thundering herd from idle/parked projects:

1. **Eligibility & active-project filter (`server/arena.ts` -> `PrecisionRolloutLadder`):**
   - Pass each project's latest activated submission timestamp on each ladder (`lastActivatedAt`,
     respecting `cooldown_refunded_at` via the same query shape as `loadPerLadderBlocks` in
     `db/agent-versions.ts`).
   - Only mark a project as an **active uploader** on ladder `L` if it is currently within its
     14-day cooldown (`nowSeconds < lastActivatedAt + COOLDOWN_SECONDS`) or activated a version on
     `L` within a recent activity window (e.g., 30 days). Idle/parked baselines that have not
     uploaded recently stay static instead of dumping simultaneous `σ = 350` newcomers at `t = 0`.
2. **Event injection inside `projectArenaEloPrecision` (`server/ratings.ts`):**
   - Track per-`(ladder, agentId)` `nextEligibleAt = lastActivatedAt + COOLDOWN_SECONDS` (and
     re-arm `nextEligibleAt = simTime + COOLDOWN_SECONDS` after each synthetic upload).
   - At each rollout step (after advancing `elapsedSeconds` and updating ranked flags), for
     every active-uploader project on an `'active'` ladder where `simTime >= nextEligibleAt` AND
     all of its active versions on that ladder are ranked (`se <= 30`):
     - **2-version cap (`static/rules.dj`):** If the project already has 2 active non-anchor
       versions on that ladder, retire the lower-standing version (provisional first, then lower
       `elo`) so at most 2 versions remain active per project.
     - **Same-strength challenger spawn:** Insert a synthetic challenger with `theta` equal to the
       project's champion `theta`, `se = 350`, `matches = 0`, and zero `pairMatches` (precomputing
       its `v(Δ)` row/column once in `O(k)`), and refresh `topPair` on that ladder.
3. **Self-supersession handling for the projected version:**
   - At identical `elo`, a ranked *champion* has smaller `se` (and wins the tiebreaker) so it
     survives its own project's future uploads, whereas a newer *challenger* with larger `se`
     (or still provisional) would be retired once its project uploads a 3rd version. Either skip
     synthetic re-uploads for the specific project currently being inspected (when answering "if
     I leave this version running") or stop tracking once retired and surface a `"likely
     superseded"` note in the UI.
4. **Verification:**
   - Unit tests in `test/ratings.test.ts` confirming: (a) recently-active rivals slow down
     bottom-ranked veterans' `±30`/`±20` ETAs compared to a static field, (b) idle projects
     outside the activity window never spawn day-0 newcomers, and (c) `projectArenaEloPrecision`
     stays under ~10 ms for 5 ladders × 20 active agents.

---

## 17. Client UI (`static/ui/`) Consolidation & Simplification

Isomorphic bundling (`server/bundle.ts` + `static/ui/`) eliminated SSR-vs-client markup and solver
duplication across dynamic pages, leaving ~5.8k lines of browser controller code (`static/ui/client-*.ts`)
that was moved mostly 1:1 out of inline `<script>` template strings. Follow-up passes to cut
remaining duplication and boilerplate inside `static/ui/` and `server/`:

1. **Factor out repeated inline-confirmation builders in `static/ui/client-admin.ts`:**
   - The `retire`, `discard`, `wipe`/`wipe-pool`, and `quarantine` action handlers (~185 lines)
     each manually hide sibling buttons, construct `confirmBtn`/`cancelBtn` (and optional reason
     input), wire `cleanup()`, disable buttons during `postJson`, and reload or surface errors.
   - Extract one `mountInlineConfirm({group, confirmLabel, danger, reasonPlaceholder?, onConfirm})`
     helper and share `postJson` across `client-admin.ts`, `client-account.ts`, and
     `client-survey.ts`.
2. **Convert `static/ui/client-stats.ts` string-built SVG & table rows to TSX (`static/ui/stats.tsx`):**
   - `renderThroughput`, `renderScatter`, and `renderAgents` (~370 lines) still build raw HTML/SVG
     strings via string concatenation instead of reusing `static/dom.ts` JSX and `fmt.renderAgentLink`.
   - Move them to typed TSX components in `static/ui/stats.tsx` (and optionally SSR the default
     `All` tab in `server/stats.tsx` so `/arena/stats/` renders immediately before JS runs).
3. **Share precision curve interpolation between `server/ratings.ts` and `static/ui/client-profile.ts`:**
   - The custom CI input handler in `static/ui/client-profile.ts` (`precision-ci-input`, ~75 lines)
     re-implements piecewise inverse-variance (`1 / se^2`) interpolation and tail extrapolation over
     serialized curve points.
   - Extract that interpolation into a pure exported helper in `server/ratings.ts` and import it
     directly from `client-profile.ts` (matching how `static/ui/matchmaking.tsx` reuses
     `server/ratings.ts` directly).
4. **Consolidate repeated DOM/SSE controller plumbing across `static/ui/client-*.ts`:**
   - **Expandable table rows:** Unify click + `Enter`/`Space` toggle delegation duplicated across
     `toggleVersionRow` (`client-profile.ts`), `toggleProjectRow` (`client-admin.ts`), queue detail
     rows (`client-matchmaking.ts`), and `bindBattleTableInteractions` (`viewer-bridge.ts`).
   - **Relative & localized timestamp sweeps:** Share the periodic `td[data-ts]` relative-time
     refresher (`client-battles.ts`, `client-profile.ts`, `client-tournament.ts`) and localized
     `<time data-epoch>` DOM sweeper (`localizeNode` in `client-admin.ts` and static page scripts).
   - **SSE lifecycle & background catch-up:** Consolidate `EventSource` setup, polling fallback,
     and `visibilitychange`/`pageshow` reconnect handling across `client-battles.ts`,
     `client-tournament.ts`, `client-account.ts`, and `client-admin.ts`.
5. **Remove remaining `util.raw(render.formatAgentLink(...))` bridges in `server/`:**
   - Replace the 13 `util.raw(render.formatAgentLink(...))` calls in `server/tournaments.tsx` (plus
     the remaining call sites in `server/profile.tsx` and `server/render.tsx`) with direct
     `fmt.renderAgentLink(...)` JSX nodes, then delete `formatAgentLink` and redundant pass-through
     re-exports in `server/render.tsx`.
6. **Evaluate external content-hashed UI bundles vs. inline `<script>` embedding (`server/bundle.ts`):**
   - `bundleClient(entryName)` currently inlines each minified IIFE into SSR HTML (zero extra RTTs,
     zero Nginx config changes, transparent to `tmpPublic` tests). If HTML payload size becomes
     meaningful on mobile, consider serving content-hashed `/arena/assets/<entry>-<hash>.js` with
     `Cache-Control: public, max-age=31536000, immutable` (or esbuild code-splitting for shared
     chunks like `format.tsx` and `ratings.ts`).
