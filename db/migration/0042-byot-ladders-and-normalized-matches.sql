-- Expand `ladders.team` CHECK constraint to support `'byot'` (self-provided-team Best-of-N
-- ladders) and rebuild `matches` without the legacy `game1_*` / `game2_*` columns migrated to
-- `match_games` in 0041-match-games.sql.
CREATE TABLE ladders_new (
  id TEXT PRIMARY KEY,
  slot TEXT NOT NULL,
  name TEXT NOT NULL,
  format TEXT NOT NULL,
  version TEXT NOT NULL,
  team TEXT NOT NULL CHECK (team IN ('harvested', 'random', 'pools', 'byot')),
  min INTEGER NOT NULL,
  teams INTEGER,
  discord TEXT,
  status TEXT NOT NULL DEFAULT 'upcoming'
    CHECK (status IN ('upcoming', 'active', 'settling', 'archived')),
  created_at INTEGER NOT NULL,
  archived_at INTEGER,
  matchmaking_weight INTEGER
    CHECK (matchmaking_weight IS NULL OR (matchmaking_weight >= 0 AND matchmaking_weight <= 100)),
  agent_weight_epoch INTEGER NOT NULL DEFAULT 0
);

INSERT INTO ladders_new (
  id, slot, name, format, version, team, min, teams, discord, status,
  created_at, archived_at, matchmaking_weight, agent_weight_epoch
)
SELECT
  id, slot, name, format, version, team, min, teams, discord, status,
  created_at, archived_at, matchmaking_weight, agent_weight_epoch
FROM ladders;

DROP TABLE ladders;
ALTER TABLE ladders_new RENAME TO ladders;

CREATE TABLE matches_new (
  id TEXT PRIMARY KEY,
  ladder_id TEXT NOT NULL REFERENCES ladders(id),
  p1_version_id INTEGER NOT NULL REFERENCES agent_versions(id),
  p2_version_id INTEGER NOT NULL REFERENCES agent_versions(id),
  seed TEXT NOT NULL,
  p1_team_label TEXT,
  p2_team_label TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('W', 'L', 'T')),
  category TEXT NOT NULL CHECK (category != '' AND category NOT GLOB '*[^WLT]*'),
  p1_elo_before REAL,
  p1_elo_after REAL,
  p2_elo_before REAL,
  p2_elo_after REAL,
  started_at INTEGER,
  completed_at INTEGER NOT NULL
);

INSERT INTO matches_new (
  id, ladder_id, p1_version_id, p2_version_id, seed, p1_team_label, p2_team_label,
  outcome, category, p1_elo_before, p1_elo_after, p2_elo_before, p2_elo_after,
  started_at, completed_at
)
SELECT
  id,
  ladder_id,
  p1_version_id,
  p2_version_id,
  seed,
  p1_team_label,
  p2_team_label,
  CASE
    WHEN category IN ('WW', 'WT', 'TW') THEN 'W'
    WHEN category IN ('LL', 'LT', 'TL') THEN 'L'
    ELSE 'T'
  END,
  category,
  p1_elo_before,
  p1_elo_after,
  p2_elo_before,
  p2_elo_after,
  started_at,
  completed_at
FROM matches;

DROP TABLE matches;
ALTER TABLE matches_new RENAME TO matches;

CREATE INDEX IF NOT EXISTS idx_matches_ladder_completed
  ON matches(ladder_id, completed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_matches_completed
  ON matches(completed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_matches_p1_completed
  ON matches(ladder_id, p1_version_id, completed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_matches_p2_completed
  ON matches(ladder_id, p2_version_id, completed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_matches_p1_version
  ON matches(p1_version_id, completed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_matches_p2_version
  ON matches(p2_version_id, completed_at DESC, id DESC);
