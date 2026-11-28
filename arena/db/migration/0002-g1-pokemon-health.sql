-- Persist sanitized Game 1 final party health orbs on crash-recovery checkpoints so resumed
-- Game 2 matches retain Game 1 HP orbs in live summaries and post-match history.
ALTER TABLE local_matches ADD COLUMN g1_p1_pokemon TEXT;
ALTER TABLE local_matches ADD COLUMN g1_p2_pokemon TEXT;
