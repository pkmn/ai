-- Drop unused `developers.verified_at` column (removed from declarative schema).
ALTER TABLE developers DROP COLUMN verified_at;
