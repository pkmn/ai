-- Drop redundant (tournament_id, status) index already covered as a prefix by
-- idx_tournament_matches_completed(tournament_id, status, completed_at DESC, id DESC).
DROP INDEX IF EXISTS idx_tournament_matches_tournament_status;
