-- Migrate `rating_snapshots` from daily `day_utc` strings to 4-hourly UTC Unix epoch buckets
-- (`bucket_at`, floored to 14400-second boundaries) so newly launched ladders display intraday
-- trajectories immediately while SVG renderers downsample longer spans smoothly.
CREATE TABLE rating_snapshots_new (
  ladder_id TEXT NOT NULL REFERENCES ladders(id),
  version_id INTEGER NOT NULL REFERENCES agent_versions(id),
  bucket_at INTEGER NOT NULL,
  matches INTEGER NOT NULL,
  elo REAL NOT NULL,
  se REAL NOT NULL,
  lcb REAL NOT NULL,
  gxe REAL NOT NULL,
  rank_current INTEGER,
  rank_min INTEGER,
  rank_max INTEGER,
  rank_best INTEGER,
  PRIMARY KEY (ladder_id, version_id, bucket_at)
);

INSERT INTO rating_snapshots_new (
  ladder_id, version_id, bucket_at, matches,
  elo, se, lcb, gxe, rank_current, rank_min, rank_max, rank_best
)
SELECT
  ladder_id,
  version_id,
  CAST(strftime('%s', day_utc || 'T00:00:00Z') AS INTEGER),
  matches,
  elo,
  se,
  lcb,
  gxe,
  rank_current,
  rank_min,
  rank_max,
  rank_best
FROM rating_snapshots;

DROP TABLE rating_snapshots;
ALTER TABLE rating_snapshots_new RENAME TO rating_snapshots;

CREATE INDEX IF NOT EXISTS idx_rating_snapshots_version ON rating_snapshots(version_id);
