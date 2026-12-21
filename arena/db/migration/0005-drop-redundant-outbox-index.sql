-- Drop redundant index on INTEGER PRIMARY KEY column `id` (already the rowid B-tree).
DROP INDEX IF EXISTS idx_outbox_created;
