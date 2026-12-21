-- Expand ladder_entry_events.event CHECK constraint to record 'quarantined' transitions so
-- chronological replay (`replayLadderRatings`) reproduces quarantine intervals accurately.
CREATE TABLE ladder_entry_events_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ladder_id TEXT NOT NULL,
  version_id INTEGER NOT NULL,
  event TEXT NOT NULL
    CHECK (event IN ('activated', 'reactivated', 'restored', 'retired', 'quarantined')),
  at INTEGER NOT NULL,
  FOREIGN KEY (ladder_id, version_id)
    REFERENCES ladder_entries(ladder_id, version_id) ON DELETE CASCADE
);

INSERT INTO ladder_entry_events_new (id, ladder_id, version_id, event, at)
SELECT id, ladder_id, version_id, event, at
FROM ladder_entry_events;

DROP TABLE ladder_entry_events;
ALTER TABLE ladder_entry_events_new RENAME TO ladder_entry_events;

CREATE INDEX IF NOT EXISTS idx_ladder_entry_events_ladder_at
  ON ladder_entry_events(ladder_id, at, id);
CREATE INDEX IF NOT EXISTS idx_ladder_entry_events_entry
  ON ladder_entry_events(ladder_id, version_id, at, id);
