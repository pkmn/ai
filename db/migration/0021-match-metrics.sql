-- Persist wall-clock match timing on each completed match.
ALTER TABLE matches ADD COLUMN started_at INTEGER;
ALTER TABLE matches ADD COLUMN game1_duration_millis INTEGER;
ALTER TABLE matches ADD COLUMN game2_duration_millis INTEGER;
