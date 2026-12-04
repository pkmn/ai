-- Drop lower confidence bound (LCB) columns now that ladder standings, peak records,
-- and rating snapshots order directly by MAP Davidson Elo.
ALTER TABLE ladder_entries DROP COLUMN lcb;
ALTER TABLE ladder_entries DROP COLUMN max_lcb;
ALTER TABLE agent_ladder_stats DROP COLUMN max_lcb;
ALTER TABLE rating_snapshots DROP COLUMN lcb;
