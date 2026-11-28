-- 4-hourly UTC rating and rank time-series snapshots for every version on a ladder.
--
-- Features: Multi-agent rating history SVG charts on ladder pages (`/arena/ladders/<slot>#history`)
--   and version lineage trajectories on agent profile pages (`/projects/<slug>#versions`).
-- Relationships: Joins `ladders` and `agent_versions`; upserted idempotently per `(ladder_id,
--   version_id, bucket_at)` whenever `recomputeLadderRatings` runs.
-- Why standalone: `ladder_entries` only stores the latest posterior rating (retroactively updated
--   across the entire connected graph as opponents recalibrate). Recording one compact row per
--   4-hour UTC bucket preserves historical Elo/SE/LCB/rank trajectories for charts without bloating
--   the database with a per-match rating log; SVG renderers downsample longer spans automatically.
CREATE TABLE IF NOT EXISTS rating_snapshots (
  -- Ladder epoch for this snapshot.
  ladder_id TEXT NOT NULL REFERENCES ladders(id),
  -- Agent version whose bucket-end rating is recorded.
  version_id INTEGER NOT NULL REFERENCES agent_versions(id),
  -- UTC Unix timestamp (seconds) floored to 4-hour boundaries (`floor(ts / 14400) * 14400`).
  -- Multiple matches in the same 4-hour window overwrite that bucket's row so storage stays
  -- bounded at <= 2,190 rows/version/year while early ladders show rich intraday trajectories.
  bucket_at INTEGER NOT NULL,
  -- Cumulative 2-game matches completed by `version_id` on `ladder_id` as of this snapshot.
  matches INTEGER NOT NULL,
  -- Snapshot MAP Generalized Davidson Elo, Standard Error, Conservative LCB, and GXE.
  elo REAL NOT NULL,
  se REAL NOT NULL,
  lcb REAL NOT NULL,
  gxe REAL NOT NULL,
  -- Snapshot official rank, 95% confidence rank interval `[rank_min, rank_max]`, and career best rank
  -- (retained for future historical rank-band visualizations; do not delete).
  rank_current INTEGER,
  rank_min INTEGER,
  rank_max INTEGER,
  rank_best INTEGER,
  PRIMARY KEY (ladder_id, version_id, bucket_at)
);

CREATE INDEX IF NOT EXISTS idx_rating_snapshots_version ON rating_snapshots(version_id);
