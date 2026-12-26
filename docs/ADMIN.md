# Administration

Application-level runbook for **pkmn.ai**: deploys, project onboarding, moderation, `harvested` team
pools, ladder lifecycles/rotations, Discord/wiki admin, and cloud-GPU tournaments. For OS/daemon
setup (`systemd`, `nginx`, `certbot`, backups), see [SETUP.md](SETUP.md).

## 1. Deployments & Operator CLI (`pkmn`)

From your laptop (see `private/SETUP.md` for `pkmn/private` setup):

```sh
npm run deploy          # pull main + private/ on pkmn.ai, rebuild public/, restart pkmn.ai-server
npm run deploy:reload   # same, restarting pkmn.ai-server only if server/db/config/template files changed
npm run deploy:arena    # pull main + private/ on Mac mini arena, compile, verify build/arena, drain via SIGUSR1
```

On `pkmn.ai`, `./deploy` pulls `origin/main`, updates sparse submodules (`teams/pkmn_stuff`), runs
`npm install --omit=dev` if `package.json` changed, reloads `systemd`/`nginx` on `config/` changes,
builds `public/`, and restarts `pkmn.ai-server` as needed. Whenever `pkmn.ai-server` restarts,
`./deploy` creates `/home/pkmn/ai/.maintenance` and removes it once HTTP smoke checks pass so
`nginx` serves `503` `/maintenance.html` (and JSON `503` on `/api/*` and
`*.json`) with `Retry-After: 30` — passed through by Cloudflare instead of a generic `502` error
page. For manual maintenance windows, `touch /home/pkmn/ai/.maintenance` and `rm -f` it afterward
(`./deploy` preserves a pre-existing `.maintenance` file).

### `pkmn` CLI

Run remotely (`ssh pkmn@pkmn.ai 'cd /home/pkmn/ai && npm run pkmn -- <cmd>'`) or locally
(`npm run pkmn -- <cmd>`). Auto-opens `/var/lib/pkmn/arena.sqlite` in prod (or `db/data/arena.sqlite`
locally; pass `MOCK=1` for `.mock/` overlays). SQLite WAL (`busy_timeout = 5000` ms) allows safe
concurrent use alongside `pkmn.ai-server`, which auto-invalidates its ETag cache on WAL advance
(tournament status flips also update the static `#topbar` banner).

| Command | Purpose |
| :--- | :--- |
| `lookup-smogon <user\|slug.id\|id\|url>` | Resolve a Smogon user's immutable XenForo ID and ban status. |
| `sync-projects [--projects <path>] [--offline]` | Sync `arena:` blocks from `static/projects.yml` into `agents`/`developers`. |
| `sync-pools [--format <fmt>] [--live-only]` | Sync dynamic `vgc.bot` team blocklists into `/var/lib/pkmn/pools/vgc.bot/<format>`. |
| `sync-teams [--no-push] [--skip-scrape]` | Scrape, export, prune (`--all-root`), and sync `pkmn/teams` into `/var/lib/pkmn/pools/pkmn/teams`. |
| `reassign-developer <github> <slug\|--none> [...]` | Move/remove a GitHub developer in `projects.yml` + SQLite. |
| `quarantine <slug> <ver> [--reason "..."]` | Quarantine an agent version across ladders and recompute ratings. |
| `unquarantine <slug> <ver>` | Restore a quarantined version and recompute ratings. |
| `retire <ladder_id> <slug> <ver>` | Retire an active non-anchor version on `<ladder_id>` without revoking qualification. |
| `refund-cooldown <slug> [slot\|smoke]` | Clear a specific ladder's 14-day cooldown, the 24h failed smoke budget (`smoke`), or all waivers on `<slug>`. |
| `set-smoke-cadence <n> [--every <k>]` | Set max ladder smoke tests per coordinator cycle (`0` pauses) and cycle interval `k` (default `1`). |
| `weight-ladder [ladder_id\|slot <0..100\|auto> ... \| clear]` | Assign target match shares (`0` pauses, `100` focuses exclusively, sum ≤ `100%`) across active/settling ladders. |
| `weight-agent <ladder_id\|slot> [<slug>@<ver> <0..100\|auto> ... \| clear]` | Assign featured-match shares (`0` pauses on that ladder, `1..100%` reserved floor, sum ≤ `100%`) to active versions on a single ladder. |
| `set-ladders <slug> <slot...\|all\|none>` | Grant or revoke per-slot ladder eligibility (`rby`, `adv`, `sv`, `rand`, `vgc`, `all`, or `none`) for `<slug>`. |
| `set-anchor <ladder_id> <slug> <ver>` | Pin `<slug>@<ver>` to `1500` Elo on `<ladder_id>`, waive its owner's cooldown on that slot, and recompute ratings. |
| `set-ladder-status <ladder_id> <status>` | Set `<ladder_id>` to `upcoming`, `active`, `settling`, or `archived`. |
| `replay-ratings [ladder_id]` | Rebuild derived ratings, ranks, peaks, Top-K reigns, LOS, and 4-hourly snapshots chronologically. |
| `upload-ladder-teams <ladder_id> <file>` | Validate and atomically replace `harvested` teams in `ladder_teams`. |
| `rotate-ladder <old_id> --name "..." [--new <id> ...]` | Transition `<old_id>` to `settling` and optionally stage `<new_id>` as `upcoming`. |
| `install-sim <ver> [--sim <spec> ...]` | Install isolated `@pkmn/sim` under `sim/<ver>/` and verify worker boot. |
| `ensure-sims` | Ensure every `@pkmn/sim` version pinned in `config/ladders.yml` is installed (invoked by deploy scripts). |
| `publish-ladder-archive <ladder_id> <file>` | Publish `<ladder_id>-logs.tar.zst` (`random` or `settling`/`archived` `pools` ladders). |
| `create-tournament <id> --name "..." --format <fmt> --version <ver> ...` | Create/update a tournament (`scheduled`/`running`/`completed`). |
| `seed-tournament <id>` | Lock entrants and assign 1-based Berger seeds by continuous ladder Elo. |
| `set-tournament-status <id> <status>` | Set tournament to `scheduled`, `running` (`#topbar` `● LIVE`), or `completed`. |
| `publish-tournament-archive <id> <archive.tar.zst>` | Publish `<id>-replays.tar.zst` for a `completed` tournament. |
| `announce [--dry-run] [--channel <id>]` | Validate/resolve `@` mentions and post a stdin announcement to Discord (`--dry-run` DMs `staff:`). |
| `notify-staff <msg> [--key <k>] [--detail <t>\|--detail-file <p>]` | Send a cooldown-deduplicated Discord DM alert to configured `staff:` users. |
| `session [--github <login>] [--discord <id>:<name>]` | Mint a signed `pkmn_session` cookie using `SESSION_SECRET`. |

## 2. Project Onboarding & Ownership (`static/projects.yml`)

Every Arena developer needs a Smogon account in good standing and belongs to at most one project.

1. **Resolve XenForo IDs** (uses XenForo API with `SMOGON_TOKEN`, else public profile lookup):
   ```sh
   npm run pkmn -- lookup-smogon pre   # pre.10544 (id=10544, username="pre", banned=false)
   ```
2. **Add an `arena:` block in `static/projects.yml`** (and optional `static/avatars/<slug>.png`; set
   `arena.logo: custom.png` only to override):
   ```yaml
   - name: Foul Play
     active: 2019
     license: GPL-3.0
     source: https://github.com/pmariglia/foul-play
     language: Python
     engine: poke-engine
     platform:
       - name: Pokémon Showdown!
         url: https://github.com/smogon/pokemon-showdown
     arena:
       owners:
         pmariglia: pmariglia.249812
   ```
   - Newly registered projects start `Pending`: unlocks `/account/` (Discord linking + 1 OCI
     entry per `scheduled` tournament) and `/wiki` editing; continuous ladders stay disabled until
     staff grant slots in SQLite.
   - `pkmn set-ladders` grants per-slot eligibility (`rby`, `adv`, `sv`, `rand`, `vgc`, `all`, or
     `none`), preserved across seasonal rotations; revoking a slot only blocks future submissions.
   - Optional `arena.versioning: canonical` marks projects whose named version strings are canonical
     identifiers rather than semver releases (controlling display/sorting on ladder and profile views).
3. **Deploy or sync manually, then grant ladder slots:**
   ```sh
   npm run pkmn -- sync-projects            # verifies Smogon IDs/ban status
   npm run pkmn -- sync-projects --offline  # YAML-only sync
   npm run pkmn -- set-ladders magpie rby adv
   ```

- **Reassign / remove developer** (preserves `projects.yml` formatting; commit & push the diff):
  ```sh
  npm run pkmn -- reassign-developer pmariglia foul-play --smogon pmariglia.249812
  npm run pkmn -- reassign-developer formerdev --none
  ```
- **Disable project:** Remove its `arena:` block and sync/deploy (`agents.status = 'disabled'`;
  history is preserved). Banned Smogon owners (`smogon_standing = 'bad'`) are auto-blocked.

## 3. Moderation: `/admin`, Quarantine, Retire & Cooldowns

Site admins (`ADMINS` in `server/auth.ts`) can inspect and moderate registered projects at `/admin/`
(or `/admin.json`): live VPS & Arena host system telemetry (updated over `/api/admin/stream` SSE
whenever the Arena heartbeats — load, RAM/swap, internal & `/Volumes/Archive` disk usage/I/O,
network health, traffic/SSE viewers, error rates, backups/GCS archive sync, and pending OS updates),
runner health, live smoke-test queue table (currently running diagnostic tests with active target,
phase/turn, elapsed time, and clock/RAM tooltips plus FIFO queued pending submissions, updated
over `/api/admin/stream`) & staged count / configured smoke-test cadence, ladder readiness, 24h
match totals, and per-ladder/aggregate Showdown slot `P1` win-rate + exact two-sided McNemar
`p`-value diagnostics, 24h diagnostic run & submission summary, open `registration`-labeled issues on
`pkmn/ai` (polled every 5 minutes using conditional `ETag`/`If-None-Match` requests and streamed
over `/api/admin/stream` — set optional `GITHUB_TOKEN` in `.env` for higher rate limits), linked
Discord/Smogon standing, inline
per-ladder qualification toggles, cooldowns, `/info` telemetry status dots, CPU/fault/protocol-error
aggregates, inline expandable diagnostic smoke-run replays with `STDERR`/`log` downloads, recent
`pkmn/wiki` git edits (linking to page, revision, and diff for moderation), plus direct actions
(assign percentage matchmaking shares across active/settling ladders or per-ladder active versions, archive a settling ladder, activate
an upcoming ladder once its slot has no live predecessor, refund cooldown, disable/re-enable the
3/24h failed/discarded diagnostic rate limit per project, discard a staged version, wipe an
unplayed version from the DB and runner archives, wipe saved competitor pool teams on an upcoming
ladder, retire an active version on a ladder, quarantine/unquarantine a version).

```sh
npm run pkmn -- quarantine foul-play 1.2.0 --reason "Repeated protocol framing timeouts on SV"
npm run pkmn -- unquarantine foul-play 1.2.0
npm run pkmn -- retire gen1ou20261109 foul-play 1.2.0
npm run pkmn -- refund-cooldown foul-play vgc     # waive one ladder's 14-day cooldown (or `smoke`, or omit for all)
npm run pkmn -- set-smoke-cadence 1 --every 5   # throttle to 1 smoke test every 5 matches
npm run pkmn -- set-smoke-cadence 3             # burst up to 3 smoke tests per cycle
npm run pkmn -- set-smoke-cadence 0             # pause smoke-test ingestion temporarily
```

## 4. Provisioning `harvested` Ladder Teams & Usage Stats

`team: harvested` ladders (`RBY`/`gen1ou20261109`, `ADV`/`gen3ou20261109`, `SV`/`gen9ou20261109`)
store private pools in SQLite (`ladder_teams`). Accepted inputs: Showdown Teambuilder pastes
(`=== [format] Name ===`), blank-line-separated 6-Pokémon sets, or `]`-packed lines.
`validateHarvestedTeams` enforces 6 legal Pokémon per team (`TeamValidator`), canonical sorting
(`@pkmn/sets`), and $\ge 2$ non-mirror distinct 6-species teams:

```sh
# Atomically replace ladder_teams for <ladder_id>
npm run pkmn -- upload-ladder-teams gen1ou20261109 /path/to/gen1ou-teams.txt

# Mac mini pull (ETag / 304 cached; store under 0700 /opt/arena/teams, 0600 files, coordinator-only)
curl -fsS https://pkmn.ai/api/arena/ladders/gen1ou20261109/teams \
  -H "Authorization: Bearer $ARENA_SECRET"
```

Sync read-only era-matched `data.pkmn.cc` stats to `/opt/arena/stats/` (`PKMN_STATS_DIR=/opt/arena/stats`):
`<format>.json` for fixed ladders (`gen1ou`, `gen3ou`, `gen9ou`), full format-scoped hierarchy for
`RAND` (`<format>.json`, `exact/<format>/*`, `full/<format>.json`, `stats/<format>.json`,
`js/<format>.js`), none for `VGC`:

```sh
ssh arena 'mkdir -p /opt/arena/stats'
rsync -avz --delete stats/ arena:/opt/arena/stats/
ssh arena 'chmod -R a+rX,go-w /opt/arena/stats'
# Keep the battle viewer's bundled random-battle tooltips pinned to the same era:
cp stats/stats/gen9randombattle.json static/randbats/gen9randombattle.json
```

> [!NOTE]
> `team: pools` ladders (`VGC`) don't use `ladder_teams`: competitors submit 20-team rosters via
> `/account/`, validated against `pools:` blocklists in `config/ladders.yml` (the `teams/pkmn_stuff`
> submodule plus runtime `pkmn/teams/<format>` synced twice weekly via `pkmn.ai-teams.timer`,
> and runtime `vgc.bot/<format>` synced hourly via `pkmn.ai-pools.timer` and refreshed on-demand
> via `--live-only` before submission into `/var/lib/pkmn/pools/`), stored in `agent_ladder_teams`,
> and pulled by the runner via `GET /api/arena/pending-submissions`.

## 5. Ladder Lifecycle, Anchors, `@pkmn/sim` & Rotation

### Staging & Activating Ladders

Ladders start as `status: upcoming` in `config/ladders.yml`: qualified projects can submit and run
smoke tests (provisional gate disabled), while matchmaking (`getPlayableLadders()`) skips them.

`set-ladder-status <id> active` enforces three preconditions:
1. **Harvested teams** (`team: harvested`): $\ge 2$ non-mirror legal teams in `ladder_teams`.
2. **Minimum active smoke-passed entries:** $\ge 2$ distinct projects (`harvested`/`random`), or
   $\ge 4$ with active pools (`pools`).
3. **1500-Elo anchor:** One active, smoke-passed, non-disabled entry pinned (`is_anchor = 1`).

```sh
npm run pkmn -- upload-ladder-teams gen1ou20261109 gen1ou-teams.txt
npm run pkmn -- set-anchor gen1ou20261109 metamon 1.0.0   # e.g. foul-play 1.0.0 on ADV/SV/RAND/VGC
npm run pkmn -- set-ladder-status gen1ou20261109 active
```

Statuses flow `upcoming -> active -> settling -> archived` (`settling` and `archived` are one-way and
cannot be transitioned backwards via `set-ladder-status` or `rotate-ladder`). Commit the matching
`status:` in `config/ladders.yml` (`syncLadders` never downgrades `active`/`settling`/`archived` ->
`upcoming` or `archived` -> `settling`).

### Installing a New `@pkmn/sim` Version

Omitted `version:` entries default to the installed root `@pkmn/sim` version (`SIM_VERSION`),
while existing ladders explicitly pin their worker version in `config/ladders.yml` and run in
isolated `worker_threads` (`server/sim-worker.ts`). `sim/` is gitignored; both `npm run deploy` and
`arena/scripts/deploy.sh` run `pkmn ensure-sims` automatically to install any missing pinned
registry versions declared in `config/ladders.yml`. Use `pkmn install-sim` manually when staging a
custom tarball or pre-installing a new version on **both** `pkmn.ai` and `arena` before activating a
ladder or tournament:

```sh
npm run pkmn -- install-sim 0.12.0 \
  --dex @pkmn/dex@0.12.0 --mods @pkmn/mods@0.12.0 --randoms @pkmn/randoms@0.12.0

# Or from a git commit tarball:
npm run pkmn -- install-sim vgc-2026-12 --sim https://github.com/pkmn/ps/tarball/<commit-sha>
```

### Rotating a Ladder

Install any new `@pkmn/sim` version on both hosts, configure any new `pools` blocklists in
`config/ladders.yml` (syncing runtime `vgc.bot` / `pkmn/teams` pools if needed), then run:

```sh
npm run pkmn -- rotate-ladder gen9championsvgc2026regmc \
  --name "Reg M-C" \
  --new gen9championsvgc2026regmd --new-name "Reg M-D" \
  --format gen9championsvgc2026regmd --version 0.12.0 --team pools --teams 20
```

Atomically renames the outgoing ladder, transitions it to `settling` (closed to new uploads), and
stages the successor as `upcoming` under the same URL slot. While provisional entries remain
(`ranked_at IS NULL` and `SE > 30`), settling matchmaking prioritizes provisional entries; once all
active entries are ranked, the ladder indicates **Settled** and lifts the ranked-vs-ranked guard so
close top races can play out until an admin explicitly archives it (`set-ladder-status <old_id>
archived` or `/admin`) and activates the successor (`set-ladder-status <new_id> active` or `/admin`).
Use `pkmn weight-ladder <id> 100` (or `/admin`) to focus matchmaking exclusively onto a single active or
settling ladder (or assign partial shares such as `pkmn weight-ladder vgc 50`, `0` to pause a single ladder,
and `pkmn weight-agent <id> <slug>@<ver> 70 ...` for per-ladder version floors; weights auto-clear on archive/retirement/quarantine). Commit the updated `config/ladders.yml` and deploy.

### Replaying Ladder Ratings

After changing rating math, provisional thresholds, Top-$K$ reign rules, or snapshot
bucketing, rebuild derived ratings, ranks, peaks, Top-$K$ clocks, pairwise LOS, and 4-hourly
`rating_snapshots` chronologically from the immutable `matches` ledger (skipping archived ladders):

```sh
npm run pkmn -- replay-ratings            # all active/settling ladders
npm run pkmn -- replay-ratings gen3ou20261109
```

### Pokémon Showdown Human Reference Sync (`ps_ladders`)

In production (`NODE_ENV=production`), `server/showdown.ts` polls
`https://pokemonshowdown.com/ladder/<format>.json` (which excludes `users.group = 10` automated
accounts server-side) on boot and hourly thereafter for all `active` and `settling` ladders, caching
the `#1`, `#10`, and `#100` human snapshots in `ps_ladders` to power the opt-in `PS #1`, `PS #10`,
and `PS #100` anchor presets on ladder pages.
`upcoming` ladders are skipped, `archived` ladders are never re-polled (permanently freezing their
final human references), and transient outages or rotated-out `404` formats retain cached snapshots.

### Publishing Closed `pools` Archives (`<ladder_id>-logs.tar.zst`)

`harvested` ladders never publish logs/teams; `random` ladders publish live `.log.json` replays and
daily rolling `<id>-logs.tar.zst`; `pools` ladders stage `.log.json` files in
`public/arena/ladders/.private/<id>/` while open (`upcoming`/`active`) and promote them—alongside
live battle broadcasts, daily rolling `<id>-logs.tar.zst` (finalized on `archived`), and dynamic
`/arena/ladders/<id>/teams.json`—once `status IN ('settling', 'archived')`:

```sh
# Local on pkmn.ai:
npm run pkmn -- publish-ladder-archive gen9championsvgc2026regmc /tmp/gen9championsvgc2026regmc-logs.tar.zst

# Remote upload from Mac mini:
curl -fsS -X PUT "https://pkmn.ai/api/arena/ladders/gen9championsvgc2026regmc/archive" \
  -H "Authorization: Bearer $ARENA_SECRET" \
  -H "X-Content-SHA256: $(shasum -a 256 gen9championsvgc2026regmc-logs.tar.zst | awk '{print $1}')" \
  --data-binary @gen9championsvgc2026regmc-logs.tar.zst
```

## 6. Discord Sync & Wiki Admin

In production (`NODE_ENV=production`), `server/discord.ts` runs every 60s to:
- Sync `discord_members` (for `/auth/discord/validate` on `/chat/logs` and `/account/` checks).
- Sync native `#1` roles (`config/ladders.yml`), `competitor` role (`config/discord.yml`), and
  partner `vgc.bot`/`pkmn.bot` roles (`VGC_BOT_TOKEN`, resolved by `discordId`, `🤖 <Agent>` role,
  or username).
- Enforce `pins:`, archive `#general` to `chat/logs/YYYY-MM-DD.txt`, sync Guild Scheduled Events
  for tournaments (matched by `/arena/tournaments/<id>/` location URL; requires `Create Events` +
  `Manage Events`), and DM developers on smoke-test pass/failure or quarantine.
- DM `staff:` (6h per-key dedup) on quarantines, stale Arena heartbeats (`> 15m` + recovery), low
  VPS/Arena disk, backup failures, `/Volumes/Archive` unmounts, `.tar.zst`/archive failures, smoke infra
  errors, repeated sync failures, and unexpected `pkmn.ai-server` exits (`ExecStopPost` ->
  `pkmn notify-staff`). Mac mini relays alerts via `POST /api/arena/alert` (`Bearer $ARENA_SECRET`).

Manual one-shot sync: `node --env-file-if-exists=.env build/server/discord`.

**Announcements (`pkmn announce`):** Reads Markdown from stdin to EOF, validates and resolves
`@member` / `@role` mentions (plus `<@id>`, `<@&id>`, `<#id>`) against the live guild, enforces
Discord's 2000-character limit, and posts to `config.channel` (or DMs `staff:` with `--dry-run`):

```sh
# Preview via staff DM first, then post to the guild channel:
npm run pkmn -- announce --dry-run <<'EOF'
**🏛️ Announcement Title**

Body with @Competitor and @pkmn mentions.
EOF
```

**Wiki (`server/wiki.tsx`):** `ADMINS` (in `server/auth.ts`; can edit any project page) and
`AUTHORS` (in `server/wiki.tsx`; GitHub->Smogon display overrides). Project pages support optional
first-line `{% visibility: developers %}` (default), `{% visibility: discord %}`, or
`{% visibility: public %}` (forced for non-project pages).

## 7. Tournament Operations

Tournaments run on ephemeral GCP `g2-standard-16` Spot VMs (`1× L4 24 GB`, `16 vCPUs`,
`64 GB RAM` per agent) with `ARENA_PONDER=1`, public teams, and live `.log.json` replays.

- **Naming & rules:** `Tournament #<N>: <Format>` at `/arena/tournaments/<id>/`. Optional
  `static/tours/<id>.dj` renders beneath the event header in all states (no `.json` endpoint), and
  optional `static/tours/<id>.txt` is served at `/arena/tournaments/<id>/llms.txt`.
- **Submissions:** Both `Pending` and `qualified` projects may submit 1 OCI entry (`package: 'oci'`)
  per `scheduled` tournament, independent of ladder qualification/cooldown/provisional status. Failed smoke
  tests may resubmit immediately. Closes automatically at `00:00:00 UTC` strictly before `startsAt`
  (e.g. `2026-12-12T18:00Z` closes `2026-12-12 00:00Z`; `2026-12-12T00:00Z` closes `2026-12-11 00:00Z`),
  or earlier once `--max-entrants` activated slots are filled.

### 7.1 Schedule (`scheduled`) & Validation Daemon

First install the pinned `@pkmn/sim` version (see Section 5) on both `pkmn.ai` and the GCP
tournament validator/coordinator, finalize `static/tours/1.dj` and `static/tours/1.txt` (and
`FORMAT_TITLES` in `static/ui/format.tsx` if the format ID is new), then create the tournament:

```sh
npm run pkmn -- create-tournament 1 \
  --name "Tournament #1: VGC 2026 Reg M-D OTS (Bo3)" \
  --format gen9championsvgc2026regmdbo3 --version 0.11.3 \
  --games 4 --batch 4 --superfinal 20 --max-entrants 20 --tables <K> \
  --starts 2027-01-30T17:00:00Z --status scheduled
```

Pass `--team harvested|pools|random` for a locked Common Random Numbers $2M$-team book, or omit for
BYOT (`/utm <packed_team>` on first `stdout` line).

While registration is open, run the GCP `linux/amd64` diagnostic validator to pull and smoke-test
pending tournament OCI submissions:

```sh
npm run arena -- validate-tournament 1
```

### 7.2 Seed & Bake Custom Machine Image

Lock entrants and assign 1-based Berger seeds by continuous ladder Elo (ranked ahead of provisional):

```sh
npm run pkmn -- seed-tournament 1
sqlite3 /var/lib/pkmn/arena.sqlite \
  "SELECT seed, agent_id, version_id FROM tournament_entrants WHERE tournament_id = '1' ORDER BY seed"
```

Create a staging VM in `scheibo-com` from the reusable `projects/pkmn-ai/global/images/pkmn-tourney-base`
image (`30 GB` source image pre-baked with Ubuntu 24.04, NVIDIA L4 drivers + `nvidia-persistenced`
/ `nvidia-modprobe -u -c=0` boot oneshot, Node.js 26, `bwrap`, `skopeo`, `umoci`, SSH `MaxSessions`,
and `/usr/local/bin/tourney-{relay,agent}`, resized to `50GB pd-balanced`), bake entrants via
`arena/scripts/bake-image.sh` (pulls pinned `sha256` OCI images, unpacks rootless, verifies 500 MiB
cap, `/utm`, and Turn-1 `bwrap --unshare-all` smoke game, and archives each verified OCI layout to
GCS via `--archive`), then snapshot and delete the staging VM:

```sh
gcloud compute instances create pkmn-tourney-bake --project=scheibo-com --zone=asia-northeast3-a \
  --machine-type=g2-standard-16 --provisioning-model=SPOT --instance-termination-action=DELETE \
  --maintenance-policy=TERMINATE --image=projects/pkmn-ai/global/images/pkmn-tourney-base \
  --boot-disk-type=pd-balanced --boot-disk-size=50GB

# On pkmn-tourney-bake (archive verified entrant OCI layouts to GCS for historical preservation):
./arena/scripts/bake-image.sh /tmp/tournament-1-entrants.tsv \
  --archive gs://pkmn-arena/tournaments/1/agents

# Snapshot & clean up staging VM:
gcloud compute instances stop pkmn-tourney-bake --project=scheibo-com --zone=asia-northeast3-a
gcloud compute images create pkmn-tourney-1 --project=scheibo-com --source-disk=pkmn-tourney-bake \
  --source-disk-zone=asia-northeast3-a --storage-location=us
gcloud compute instances delete pkmn-tourney-bake --project=scheibo-com --zone=asia-northeast3-a --quiet
```

### 7.3 Provision Spot Tables & Go Live (`running`)

Provision $2K$ Spot VMs (`pkmn-t1-table-<1..K>-<a|b>`, TCP `22` restricted to `pkmn.ai` + operator
IPs) from your laptop/devbox across global L4 zones ordered cheapest-Spot-first
(`asia-northeast3-{a,b}`, `asia-south1-{a,b,c}`, `us-east4-{a,c}`, `us-central1-{a,b,c}`,
`us-east1-{b,c,d}`, `us-west1-{a,b,c}`, `europe-west{1,2,3,4,6}-*`,
`northamerica-northeast{1,2}-*`, `us-west4-*`, `asia-{east1,northeast1,southeast1}-*` — booting
from the single `us` custom image incurs zero cross-region image egress fees, and `tourney-relay`
measures turn clocks locally so remote SSH RTT does not affect agent clocks; On-Demand fallback
prioritizes US regions first).

Coordinate the tournament directly from **`pkmn.ai`** (`127.0.0.1:1234` loopback, zero `gcloud`
credentials on the VPS; project-level `ssh-keys` in `scheibo-com` authorize `pkmn@pkmn.ai`'s
dedicated `~/.ssh/id_ed25519_tourney` key on every Spot VM). Always keep SSH `ControlMaster`
sockets in a short path such as `/tmp/pkmn-t1/*.sock` (Linux caps Unix domain socket `sun_path` at
107 bytes):

```sh
# From laptop/devbox:
gcloud compute instances create pkmn-t1-table-1-a --project=scheibo-com --zone=asia-northeast3-a \
  --machine-type=g2-standard-16 \
  --maintenance-policy=TERMINATE --provisioning-model=SPOT \
  --instance-termination-action=DELETE --image=pkmn-tourney-1 \
  --boot-disk-type=pd-balanced --boot-disk-size=50GB

# On pkmn@pkmn.ai — open short-path ControlMaster sockets to each Spot VM:
mkdir -p /tmp/pkmn-t1
ssh -i ~/.ssh/id_ed25519_tourney -o StrictHostKeyChecking=accept-new -o BatchMode=yes \
  -o ServerAliveInterval=5 -o ServerAliveCountMax=2 \
  -M -S /tmp/pkmn-t1/t1a.sock -f -N pkmn@<vm1a-ip>

npm run pkmn -- set-tournament-status 1 running

# Saturday (Stage 1 RR only — pauses cleanly overnight keeping status='running' & turning off live broadcast):
npm run arena -- tournament 1 \
  --table=<vm1a-ip>,/tmp/pkmn-t1/t1a.sock,<vm1b-ip>,/tmp/pkmn-t1/t1b.sock ... --rr-only

# Overnight: close sockets & delete extra RR Spot VMs (tables 2..K), keeping only Table 1 (2 VMs) for Sunday.
# Sunday (Stage 2 Superfinal — automatically skips completed RR matches and runs configured --superfinal):
npm run arena -- tournament 1 \
  --table=<vm1a-ip>,/tmp/pkmn-t1/t1a.sock,<vm1b-ip>,/tmp/pkmn-t1/t1b.sock
```

Going `running` closes registration, activates the `#topbar` `● LIVE` banner, and streams live frames
to `/api/tournaments/1/stream`. Spot preemptions record zero forfeits and exit crash-resumably after
5 retries; provision a replacement Spot VM, open its `ControlMaster` socket, and re-run
`npm run arena -- tournament 1 ...` to replay only the interrupted match with its original PRNG
`seed`.

### 7.4 Complete, Publish Replays & Tear Down (`completed`)

```sh
npm run pkmn -- set-tournament-status 1 completed
npm run pkmn -- publish-tournament-archive 1 /tmp/1-replays.tar.zst

gcloud compute instances list --filter="name~'^pkmn-t1-'" \
  --format="csv[no-heading](name,zone)" | while IFS=, read -r name zone; do
  gcloud compute instances delete "$name" --zone="$zone" --quiet
done
gcloud compute images delete pkmn-tourney-1 --quiet
gcloud compute instances list && gcloud compute disks list   # confirm zero orphans
```

## 8. Host Telemetry & System Metrics (`server/system.ts`)

Both hosts collect unprivileged system telemetry (no `sudo`, compatible with `pkmn.ai-server`'s
`ProtectSystem=strict` / `NoNewPrivileges=yes`). On the VPS, local metrics are sampled on demand
when queried (zero idle overhead). On the Arena Mac mini, there are **zero `setInterval` timers**:
fast host probes (in-process stats + `vm_stat`, `sysctl`, `iostat -Id`, `netstat -ibn`, ~11 ms warm)
piggyback on paused-turn heartbeats (≥ 60s), slower probes (`podman`, `ghcr.io`, one-time
`diskutil`/`route` discovery) run strictly between matches/idle, and daily maintenance (`archive.sh`
+ `softwareupdate`) runs under `ai.pkmn.maintenance.plist` (`10:00 UTC`) while matchmaking is paused
via `maintenance.lock` / `match.lock`. Arena heartbeats only attach `system` when telemetry changes
(or after a drop), and `server/arena.ts` never exposes host telemetry on public `/api/live.json` or
`/api/battles/stream`.

### `pkmn.ai` VPS (`VpsHostMonitor` & `TrafficTracker`)

| Metric | Avg Cost | When Fetched | What It Measures | Concerning Value |
| :--- | :--- | :--- | :--- | :--- |
| **Load & Uptime** | `< 0.1 ms` | On demand (render / SSE ≥ 3s) | `os.loadavg()` (1m/5m/15m), vCPU count, host & Node process uptime. | `load1 > vCPUs` (warn), `> 1.5x vCPUs` (crit), or unexpected process restart. |
| **Memory, Swap & RSS** | `~0.2 ms` | On demand | `/proc/meminfo` (`MemTotal - MemAvailable`), swap used/total, Node RSS. | RAM ≥ 80% (warn) / ≥ 90% (crit), swap ≥ 75%, or steadily climbing RSS. |
| **Disk Usage, I/O & SQLite** | `~0.3 ms` | On demand | `statfsSync('/')`, `/proc/diskstats` R/W MB/s, IOPS & `% busy`, `arena.sqlite` + `-wal` sizes. | `/` ≥ 80% (warn) / ≥ 90% (crit), sustained high `% busy`, or unbounded `-wal` growth. |
| **Internal Network** | `~0.2 ms` | On demand | `/proc/net/tcp` check that Arena reverse SSH tunnel `127.0.0.1:2222` is listening. | Not listening (Mac mini tunnel disconnected). |
| **External Network** | `~0.2 ms` NIC / `~20 ms` probe | NIC on demand; probe every **15m** async | `/proc/net/dev` primary NIC RX/TX rate & error/drop counts; `HEAD https://api.github.com/zen` RTT. | NIC errors `> 0`, probe down/5xx, or RTT `> 500 ms`. |
| **TLS Certificate** | `~1–5 ms` | On boot + every **6h** | `X509Certificate` expiry from `/etc/letsencrypt/live/pkmn.ai/fullchain.pem` or loopback `127.0.0.1:443` (`SNI: pkmn.ai`) TLS handshake when `/etc/letsencrypt` is root-only. | `< 14d` remaining (`snap.certbot.renew.timer` failing or Nginx reload missed; renewals normally run at 30d). |
| **Traffic & Concurrent Users** | `< 0.01 ms`/req | Continuous O(1) middleware (excl. `/api/arena/*` & `/admin*`) | Unique visitors (5m), active SSE viewers (battles/tournaments/admin), req/1m & req/1h, mean & p95 non-SSE latency. | Sudden p95 spike (`> 200–500 ms`) or anomalous req/m flood. |
| **Error Rates & 24h Faults** | `~0.3 ms` | On demand (indexed `matches` scan) | 1h HTTP `5xx`, `4xx`, `429` counts + last `5xx` path; 24h Arena match fault rate (`timeout`/`crash`/`oom`/`invalid-choice`). | Any `5xx > 0`, surge in `429`, or 24h fault rate `> 5%`. |
| **Daily SQLite Backup** | `~0.2 ms` | On boot, then stops once today's `09:50 UTC` backup succeeds; retries every **5m** after `09:50 UTC` | Newest `/var/lib/pkmn/backups/arena-*.sqlite.zst` timestamp, size, and retained count (30d); verified inline (`PRAGMA quick_check`, `zstd -t`), pulled off-site at `10:00 UTC` via `/api/arena/backup` -> `gs://pkmn-arena/db-backups/vps/`, and shown with its own GCS status on the `pkmn.ai` card. | Age `> 26h`, GCS `> 36h`, or `none found` (`pkmn.ai-backup.service` / VPS sync failed). |
| **Pending OS Updates** | `~0.1 ms` | On demand | `/var/lib/update-notifier/updates-available` counts + `/var/run/reboot-required`. | Any pending security updates or `Reboot required`. |

### Arena Host — Mac mini (`ArenaHostMonitor` & `maintenance.sh`)

| Metric | Avg Cost | When Fetched | What It Measures | Concerning Value |
| :--- | :--- | :--- | :--- | :--- |
| **Host, RAM, Disk & NIC** | `~11 ms` warm (`Promise.all`, 4 procs + `~0.04 ms` in-proc) | Between paused turns on heartbeat & between matches (≥ **60s**); `diskutil`/`route` cached once at startup/between matches (`~525 ms`/`~154 ms` cold) | `os.loadavg()`, host/proc uptime, Node RSS, `statfsSync` on `/` & `/Volumes/Archive`, local state DB + `-wal`, outbox count, daemon errors, `vm_stat` real macOS RAM, `sysctl -n vm.swapusage kern.memorystatus_vm_pressure_level`, `iostat -Id` MB/s & IOPS, `netstat -ibn` RX/TX & errors. | `/Volumes/Archive` `UNMOUNTED`, disk/RAM ≥ 80% / ≥ 90%, `load1 > cores`, swap growing, VM pressure `warning`/`critical`, NIC errors `> 0`, `outbox > 0`, or `daemonErrors > 0`. |
| **Internal Tunnel RTT** | `0 ms` overhead | Inline on every `POST /api/arena/heartbeat` | Round-trip latency and reachability over `127.0.0.1:1234` SSH tunnel to `pkmn.ai`. | Tunnel `down`, RTT `> 250 ms`, or last heartbeat `> 15m` (watchdog stale). |
| **External Net & Podman VM** | `~50–150 ms` | Between matches / idle only (≥ **15m**) | `HEAD https://ghcr.io/v2/` RTT + reachability; `podman machine inspect` state for `podman-machine-default`. | `ghcr.io` unreachable (OCI pulls fail) or Podman state `!= running`. |
| **Daily Backup & GCS Archive** | `~1–10 ms` | On boot, then stops once today's `10:00 UTC` run succeeds; retries every **5m** between matches after `10:00 UTC` | `/opt/arena/state/archive-status.json` (written by `archive.sh`) + `/Volumes/Archive/db-backups/` scan for local DB backup, off-site VPS DB pull, & `gcloud storage rsync` status (run `npm run verify -- backup` locally to test full restore). | Any `archiveError`, DB backup `> 26h`, or GCS sync `> 36h`. |
| **Pending macOS Updates** | `5–30s` at `10:00 UTC` (`< 0.1 ms` read) | Once daily in `10:00 UTC` `maintenance.sh` while matches are paused | Non-fatal `softwareupdate --list` stashed in `/opt/arena/state/updates-status.json` (pending count, labels, restart flag). | Updates pending or `Reboot required` (schedule a drain window to apply). |
