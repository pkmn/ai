-- Add materialized sufficient statistics for balanced `team = 'pools'` team selection:
--   - L1 (`pair_aggregates.low_known`, `high_known`): per-pair own-team counts (`own` vs `opp`).
--   - L2 (`pool_roster_exposure`): per-(version, active-roster) expected vs. actual exposure deficits.
--   - L3 (`agent_ladder_teams.uses`): per-team play counts for intra-roster without-replacement cycling.
ALTER TABLE pair_aggregates ADD COLUMN low_known INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pair_aggregates ADD COLUMN high_known INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agent_ladder_teams ADD COLUMN uses INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS pool_roster_exposure (
  ladder_id TEXT NOT NULL REFERENCES ladders(id) ON DELETE CASCADE,
  version_id INTEGER NOT NULL REFERENCES agent_versions(id) ON DELETE CASCADE,
  roster_agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  expected_uses REAL NOT NULL DEFAULT 0.0,
  actual_uses INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ladder_id, version_id, roster_agent_id)
);

CREATE INDEX IF NOT EXISTS idx_pool_roster_exposure_roster
  ON pool_roster_exposure(ladder_id, roster_agent_id);
