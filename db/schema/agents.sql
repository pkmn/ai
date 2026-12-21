-- Registered Arena competitor identities synced from `arena:` blocks in static/projects.yml.
--
-- Features: Competitor registration & qualification gating (/account), 14-day submission cooldown
--   tracking, profile pages (/projects/<slug>), and parent identity across versions/ladders/tournaments.
-- Relationships: Parent of developers, agent_ladders, agent_versions, agent_ladder_stats,
--   agent_ladder_teams, and tournament_entrants.
-- Why standalone: A competitor project persists across many submitted executable `agent_versions` and
--   multiple `developers`. Keeping project-level qualification status, logo metadata, and the shared
--   14-day submission cooldown on `agents` prevents team members or version uploads from bypassing
--   project-wide rate limits and links all versions into one lineage.
CREATE TABLE IF NOT EXISTS agents (
  -- Internal surrogate key referenced by child tables so slug/name edits do not cascade strings.
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- URL-safe identifier derived from project name via slugify() (e.g. '0-error', 'foul-play').
  slug TEXT NOT NULL UNIQUE,
  -- Display name from static/projects.yml (max 18 chars, Pokémon Showdown username conventions).
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 18),
  -- Optional filename in static/avatars/ (or build/public) for the project profile logo, or NULL.
  logo TEXT,
  -- Registration & qualification state:
  --   'pending': no ladder slots granted in `agent_ladders` yet; intentionally allowed to edit the
  --     wiki and enter scheduled tournaments, but gated from continuous ladders until staff grant
  --     at least one ladder slot via `pkmn set-ladders` or `/admin`
  --   'qualified': at least one ladder slot granted in `agent_ladders`
  --   'disabled': removed from `arena:` in projects.yml or revoked due to bad Smogon standing
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'qualified', 'disabled')),
  -- Unix timestamp (seconds) up to which staff manually waived the rolling 24h failed/discarded
  -- smoke-test budget via `pkmn refund-cooldown <slug> [smoke]` or `/admin` (per-ladder 14-day
  -- cooldown waivers live on `agent_ladders.cooldown_refunded_at`).
  cooldown_refunded_at INTEGER,
  -- Unix timestamp (seconds) when this agent row was created or last updated.
  updated_at INTEGER NOT NULL,
  -- When 1, bypasses the rolling 24h failed/discarded smoke-test budget (`MAX_FAILED_SMOKE_TESTS`)
  -- on both ladders and tournaments so staff can let specific projects test freely (e.g. before
  -- ladders open). Reset to 0 if the project is disabled.
  unlimited_smoke_tests INTEGER NOT NULL DEFAULT 0 CHECK (unlimited_smoke_tests IN (0, 1)),
  -- Optional declarative versioning policy synced from `arena.versioning` in static/projects.yml.
  -- When 'canonical', ignores user-supplied version labels on tournaments (`T<num>`) and VGC
  -- `Reg <X>-<Y>` ladders (`<XY>-<n>`).
  versioning TEXT CHECK (versioning IS NULL OR versioning IN ('canonical'))
);
