-- Add unbeaten (W/T) and winless (L/T) streak columns across per-version entries,
-- cross-version career stats, and pairwise head-to-head aggregates.
ALTER TABLE ladder_entries ADD COLUMN current_unbeaten_streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ladder_entries ADD COLUMN current_winless_streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ladder_entries ADD COLUMN max_unbeaten_streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ladder_entries ADD COLUMN max_winless_streak INTEGER NOT NULL DEFAULT 0;

ALTER TABLE agent_ladder_stats ADD COLUMN current_unbeaten_streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agent_ladder_stats ADD COLUMN current_winless_streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agent_ladder_stats ADD COLUMN max_unbeaten_streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agent_ladder_stats ADD COLUMN max_winless_streak INTEGER NOT NULL DEFAULT 0;

ALTER TABLE pair_aggregates ADD COLUMN low_unbeaten_streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pair_aggregates ADD COLUMN high_unbeaten_streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pair_aggregates ADD COLUMN low_max_unbeaten_streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pair_aggregates ADD COLUMN high_max_unbeaten_streak INTEGER NOT NULL DEFAULT 0;
