-- Persist Game 1 wall-clock duration (ms) across g1-complete crash-recovery checkpoints.
ALTER TABLE local_matches ADD COLUMN g1_duration_millis INTEGER;
