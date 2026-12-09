-- Append-only active/retired lifecycle event log for `ladder_entries`.
--
-- Features: Exact chronological Top-K reign clock replay across retire/reactivate cycles
--   (`replayLadderRatings`) and per-ladder 14-day cooldown tracking on developer reactivations
--   without mutating `agent_versions.activated_at` across unrelated ladders.
-- Relationships: Foreign-keyed to `ladder_entries(ladder_id, version_id)` (`ON DELETE CASCADE`).
CREATE TABLE IF NOT EXISTS ladder_entry_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ladder_id TEXT NOT NULL,
  version_id INTEGER NOT NULL,
  -- 'activated': initial enrollment when a version first enters this ladder
  -- 'reactivated': developer reactivation of a previously retired version (starts 14d cooldown)
  -- 'restored': staff/anchor/unquarantine restoration (no developer submission cooldown)
  -- 'retired': voluntary, replacement, staff, or archival retirement from active matchmaking
  event TEXT NOT NULL CHECK (event IN ('activated', 'reactivated', 'restored', 'retired')),
  -- Unix timestamp (seconds) when the transition occurred.
  at INTEGER NOT NULL,
  FOREIGN KEY (ladder_id, version_id)
    REFERENCES ladder_entries(ladder_id, version_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ladder_entry_events_ladder_at
  ON ladder_entry_events(ladder_id, at, id);
CREATE INDEX IF NOT EXISTS idx_ladder_entry_events_entry
  ON ladder_entry_events(ladder_id, version_id, at, id);
