-- Persist Game 1 win probability history on crash-recovery checkpoints so resumed Game 2 matches
-- retain Game 1's win% chart in the completed match payload.
ALTER TABLE local_matches ADD COLUMN g1_win_history TEXT;
