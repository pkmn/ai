# Database Schema (`db/schema/`)

The **pkmn.ai** server stores all account, ladder, rating, Discord, and tournament state in one local
SQLite database (`/var/lib/pkmn/arena.sqlite` in prod, `db/data/arena.sqlite` in dev), accessed
synchronously via Node's `node:sqlite` (`DatabaseSync`) in WAL mode.

## Design Invariants

1. **Config-Driven Identity, DB-Driven State:** [`config/ladders.yml`](../../config/ladders.yml) and
   [`static/projects.yml`](../../static/projects.yml) (`arena:` blocks) bootstrap
   [`ladders`](ladders.sql), [`agents`](agents.sql), and [`developers`](developers.sql). Runtime
   state (OAuth links, encrypted pull tokens, smoke tests, matches, Davidson ratings, reigns, Discord
   flags) lives only in SQLite.
2. **Bounded $O(M^3)$ Reads:** Completed ladder matches write to [`matches`](matches.sql) and
   [`match_games`](match-games.sql), and atomically update materialized summaries in
   [`ladder_entries`](ladder-entries.sql), [`pair_aggregates`](pair-aggregates.sql),
   [`agent_ladder_stats`](agent-ladder-stats.sql),
   [`pool_roster_exposure`](pool-roster-exposure.sql), and
   [`rating_snapshots`](rating-snapshots.sql). Rating solves, match scheduling, and page renders
   read only those compact tables ($M$ entries, $\le \binom{M}{2}$ pairs), never scanning `matches`.
3. **Anti-Scouting Boundary:** Public ladder rows store no battle logs, replays, or raw species
   ([`agent_ladder_teams`](agent-ladder-teams.sql) is internal; [`matches`](matches.sql) stores
   anonymized provenance like `'0 ERROR Team #4'`). Conversely, [`tournament_matches`](tournament-matches.sql)
   stores public `p1_team`/`p2_team` sheets and [`tournament_games`](tournament-games.sql) stores
   per-game outcomes, telemetry, and `.log.json` replay IDs.
4. **Units & Casing:** Durations use `_millis` or `_seconds`; timestamps (`*_at`) are Unix epoch
   seconds (`INTEGER`); memory (`*ram`) is MiB. `db/*.ts` translates SQL `snake_case`/`NULL` at the
   row boundary to `camelCase`/`undefined`.

## Entity-Relationship Diagram

```mermaid
erDiagram
    agents ||--o{ developers : "has owners"
    agents ||--o{ agent_ladders : "qualified for slots"
    agents ||--o{ agent_versions : "submits"
    agents ||--o{ agent_ladder_teams : "stages/activates pool"
    agents ||--o{ agent_ladder_stats : "accumulates career"
    agents ||--o{ pool_roster_exposure : "roster dealt to versions"
    agents ||--o{ tournament_entrants : "enters (max 1)"
    agents ||--o{ discord_watches : "watched by Discord users"
    agents ||--o{ eligibility_notifications : "tracks eligibility DMs"

    developers ||--o{ agent_versions : "submitted by"

    ladders ||--o{ ladder_teams : "stores harvested pool"
    ladders ||--o{ agent_ladder_teams : "scopes pool"
    ladders ||--o{ ladder_entries : "ranks versions"
    ladder_entries ||--o{ ladder_entry_events : "logs active/retired"
    ladders ||--o{ agent_ladder_stats : "scopes career"
    ladders ||--o{ matches : "records matches"
    matches ||--o{ match_games : "contains games"
    ladders ||--o{ pair_aggregates : "aggregates H2H"
    ladders ||--o{ pool_roster_exposure : "tracks pools exposure"
    ladders ||--o{ rating_snapshots : "tracks 4h Elo"
    ladders ||--o{ ps_ladders : "caches PS #1/#10/#100"
    ladders ||--o{ discord_watches : "scopes watch"
    ladders ||--o{ eligibility_notifications : "tracks eligibility DMs"

    agent_versions ||--o{ ladder_entries : "competes in"
    agent_versions ||--o{ smoke_diagnostics : "stores diagnostics"
    agent_versions ||--o{ matches : "plays p1 / p2"
    agent_versions ||--o{ pair_aggregates : "low / high pair"
    agent_versions ||--o{ pool_roster_exposure : "sees competitor rosters"
    agent_versions ||--o{ rating_snapshots : "4h snapshot"
    agent_versions ||--o{ agent_ladder_stats : "max_elo_version_id"
    agent_versions ||--o{ tournament_entrants : "frozen version"
    agent_versions ||--o{ tournament_matches : "plays p1 / p2"

    tournaments ||--o{ tournament_entrants : "locks roster"
    tournaments ||--o{ tournament_matches : "schedules matches"
    tournaments ||--o{ discord_watches : "scopes watch"
    tournament_matches ||--o{ tournament_games : "contains games"
```

## Tables

| Table | File | Role |
|---|---|---|
| `schema_migrations` | [`schema-migrations.sql`](schema-migrations.sql) | Applied `db/migration/NNNN-*.sql` scripts. |
| `config` | [`config.sql`](config.sql) | Singleton operator-tunable Arena coordinator settings (smoke-test cadence). |
| `ladders` | [`ladders.sql`](ladders.sql) | Permanent/seasonal epochs (`id` decoupled from URL `slot` for rotation). |
| `agents` | [`agents.sql`](agents.sql) | Registered `projects.yml` Arena projects, derived qualification status, optional declarative `versioning`, 24h smoke-limit waiver/override. |
| `agent_ladders` | [`agent-ladders.sql`](agent-ladders.sql) | Per-slot ladder qualification grants (`rby`/`adv`/`sv`/`rand`/`vgc`) and 14-day cooldown waivers in SQLite. |
| `developers` | [`developers.sql`](developers.sql) | Co-owners with globally `UNIQUE` GitHub, Smogon, and Discord IDs (1 project/human). |
| `discord_members` | [`discord-members.sql`](discord-members.sql) | Guild cache backing sub-ms `/auth/discord/validate` for `/chat/logs/`. |
| `discord_watches` | [`discord-watches.sql`](discord-watches.sql) | One-shot Discord `/watch` live match/tournament DM subscriptions. |
| `eligibility_notifications` | [`eligibility-notifications.sql`](eligibility-notifications.sql) | Per-`(agent_id, ladder_id)` upload-eligibility Discord DM markers keyed by latest activated version. |
| `survey_responses` | [`survey-responses.sql`](survey-responses.sql) | Editable per-Discord-member format-interest survey responses for `/arena/survey/`. |
| `agent_versions` | [`agent-versions.sql`](agent-versions.sql) | Bundles/OCI images, one-time encrypted pull tokens, diagnostic/staged/activation lifecycle, DM state. |
| `smoke_diagnostics` | [`smoke-diagnostics.sql`](smoke-diagnostics.sql) | Private per-format self-play diagnostic replays (with `|ai|`), bounded 64 KiB `p1`/`p2` `stderr`, and CPU/GPU/RAM metrics. |
| `ladder_teams` | [`ladder-teams.sql`](ladder-teams.sql) | Private `harvested` team pools uploaded via `pkmn upload-ladder-teams` for fixed ladders (`RBY`/`ADV`/`SV`). |
| `agent_ladder_teams` | [`agent-ladder-teams.sql`](agent-ladder-teams.sql) | Saved/pending/active 20-team rosters and per-team play counts per `(agent_id, ladder_id)` for `pools` ladders. |
| `ladder_entries` | [`ladder-entries.sql`](ladder-entries.sql) | Per-version MAP ratings, roles (`champion`/`challenger`/`retired`/`quarantined`), 1500 anchors, CPU/GPU/fault aggregates, streaks, reigns. |
| `ladder_entry_events` | [`ladder-entry-events.sql`](ladder-entry-events.sql) | Append-only active/retired/quarantined/restored transition log for exact Top-$K$ clock replay. |
| `agent_ladder_stats` | [`agent-ladder-stats.sql`](agent-ladder-stats.sql) | Cross-version career peaks and unbroken Top-$K$ reigns per ladder. |
| `matches` | [`matches.sql`](matches.sql) | Append-only ledger of completed 2-game blind-pair and `byot` Best-of-$N$ series matches. |
| `match_games` | [`match-games.sql`](match-games.sql) | Normalized per-game outcomes, turns, telemetry, health bars, and win-probability curves for each `matches` row. |
| `pair_aggregates` | [`pair-aggregates.sql`](pair-aggregates.sql) | Canonical `low < high` 5-category pair counts (`ww/wt/split/tl/ll`; `ww/split/ll` for `byot` series), H2H streaks, LOS, and `pools` own-team counts (`low_known`/`high_known`). |
| `pool_roster_exposure` | [`pool-roster-exposure.sql`](pool-roster-exposure.sql) | Per-`(version_id, roster_agent_id)` expected vs. actual roster exposure counts for balanced `pools` team selection. |
| `rating_snapshots` | [`rating-snapshots.sql`](rating-snapshots.sql) | 4-hourly UTC Elo/SE/GXE/rank snapshots for rating charts. |
| `ps_ladders` | [`ps-ladders.sql`](ps-ladders.sql) | Cached Pokémon Showdown #1/#10/#100 human-ladder reference snapshots (Elo, Glicko `rpr`/`rprd`, GXE) per ladder, frozen on archival. |
| `tournaments` | [`tournaments.sql`](tournaments.sql) | Cloud-GPU tournament configs, hardware specs, schedule lifecycle. |
| `tournament_entrants` | [`tournament-entrants.sql`](tournament-entrants.sql) | Locked rosters (1 version/agent), match points, Sonneborn-Berger tiebreakers. |
| `tournament_matches` | [`tournament-matches.sql`](tournament-matches.sql) | Round Robin / Superfinal matches, public packed teams, series outcomes. |
| `tournament_games` | [`tournament-games.sql`](tournament-games.sql) | Per-game outcomes (1 for Bo1, up to $N$ for Bo$N$), telemetry, `.log.json` replay IDs. |
