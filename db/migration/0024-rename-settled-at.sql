-- Rename settled_at to ranked_at now that ranked and settled share a single SE <= 30 gate
-- (latched once reached so ranked entrants never flicker back to provisional).
ALTER TABLE ladder_entries RENAME COLUMN settled_at TO ranked_at;
