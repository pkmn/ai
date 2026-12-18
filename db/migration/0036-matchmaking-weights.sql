-- Add generalized percentage matchmaking weights on ladders and ladder_entries (0..100),
-- plus epoch match counters on config and ladders so SWRR schedules start cleanly on edits.
ALTER TABLE ladders ADD COLUMN matchmaking_weight INTEGER
  CHECK (matchmaking_weight IS NULL OR (matchmaking_weight >= 0 AND matchmaking_weight <= 100));
ALTER TABLE ladders ADD COLUMN agent_weight_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ladder_entries ADD COLUMN matchmaking_weight INTEGER
  CHECK (matchmaking_weight IS NULL OR (matchmaking_weight >= 0 AND matchmaking_weight <= 100));
ALTER TABLE config ADD COLUMN ladder_weight_epoch INTEGER NOT NULL DEFAULT 0;
