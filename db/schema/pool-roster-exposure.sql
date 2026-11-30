-- Materialized per-(version, active-roster) expected vs. actual exposure counts for `team = 'pools'`
-- ladders (Per-Version Deficit L2 balancing).
--
-- Features: Online deficit-minimizing third-party roster selection in `samplePoolsPair`
--   (`server/teams.ts`), ensuring each version sees an even spread across all active competitor
--   rosters within its 25-match settlement window while remaining exact across late joiners,
--   retirements, and quarantine/unquarantine transitions.
-- Relationships: Joins `ladders`, `agent_versions` (`version_id`), and `agents` (`roster_agent_id`).
--   Updated atomically in `recordCompletedMatch` alongside `pair_aggregates` and `agent_ladder_teams`.
-- Why standalone: Summing `expected_uses - actual_uses` across all versions for a given
--   `roster_agent_id` also yields `2 * (global_expected - global_actual)` for free, avoiding a
--   second global roster table while keeping `GET /api/arena/ladders` O(active_versions * N)
--   instead of scanning `matches`.
CREATE TABLE IF NOT EXISTS pool_roster_exposure (
  -- Seasonal `pools`-mode ladder epoch.
  ladder_id TEXT NOT NULL REFERENCES ladders(id) ON DELETE CASCADE,
  -- Competing agent version whose roster exposure is tracked.
  version_id INTEGER NOT NULL REFERENCES agent_versions(id) ON DELETE CASCADE,
  -- Active project whose submitted team roster was eligible in matches played by `version_id`.
  roster_agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  -- Cumulative expected appearances of `roster_agent_id` in matches played by `version_id`
  -- (`+2/N` per inter-project match; `0` for self and `+2/(N-1)` for others on intra-project matches).
  expected_uses REAL NOT NULL DEFAULT 0.0,
  -- Cumulative actual matches played by `version_id` in which a team from `roster_agent_id` was dealt.
  actual_uses INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ladder_id, version_id, roster_agent_id)
);

CREATE INDEX IF NOT EXISTS idx_pool_roster_exposure_roster
  ON pool_roster_exposure(ladder_id, roster_agent_id);
