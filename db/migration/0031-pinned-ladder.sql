-- Add optional single-ladder matchmaking pin (`pinned_ladder_id`) to singleton `config` row.
ALTER TABLE config ADD COLUMN pinned_ladder_id TEXT REFERENCES ladders(id) ON DELETE SET NULL;
