-- Add append-only `ladder_entry_events` lifecycle table for exact Top-K reign replay across
-- retire/reactivate cycles and per-ladder developer reactivation cooldowns, backfilling existing
-- `ladder_entries` start and retirement timestamps.
CREATE TABLE IF NOT EXISTS ladder_entry_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ladder_id TEXT NOT NULL,
  version_id INTEGER NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('activated', 'reactivated', 'restored', 'retired')),
  at INTEGER NOT NULL,
  FOREIGN KEY (ladder_id, version_id)
    REFERENCES ladder_entries(ladder_id, version_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ladder_entry_events_ladder_at
  ON ladder_entry_events(ladder_id, at, id);
CREATE INDEX IF NOT EXISTS idx_ladder_entry_events_entry
  ON ladder_entry_events(ladder_id, version_id, at, id);

INSERT INTO ladder_entry_events (ladder_id, version_id, event, at)
SELECT le.ladder_id, le.version_id, 'activated', le.started_at
FROM ladder_entries le
WHERE NOT EXISTS (
  SELECT 1 FROM ladder_entry_events e
  WHERE e.ladder_id = le.ladder_id AND e.version_id = le.version_id
);

INSERT INTO ladder_entry_events (ladder_id, version_id, event, at)
SELECT le.ladder_id, le.version_id, 'retired', le.retired_at
FROM ladder_entries le
WHERE le.role = 'retired'
  AND le.retired_at IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM ladder_entry_events e
    WHERE e.ladder_id = le.ladder_id
      AND e.version_id = le.version_id
      AND e.event = 'retired'
      AND e.at = le.retired_at
  );
