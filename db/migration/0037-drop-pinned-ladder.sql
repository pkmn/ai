-- Migrate any active single-ladder pin (`config.pinned_ladder_id`) to `ladders.matchmaking_weight = 100`
-- and rebuild `config` without `pinned_ladder_id` (SQLite cannot DROP a FOREIGN KEY column in-place).
UPDATE ladders
SET matchmaking_weight = 100
WHERE id = (SELECT pinned_ladder_id FROM config WHERE id = 1)
  AND status IN ('active', 'settling');

CREATE TABLE config_new (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  smoke_tests_per_cycle INTEGER NOT NULL DEFAULT 1 CHECK (smoke_tests_per_cycle >= 0),
  smoke_test_cycle_interval INTEGER NOT NULL DEFAULT 1 CHECK (smoke_test_cycle_interval >= 1),
  updated_at INTEGER NOT NULL,
  ladder_weight_epoch INTEGER NOT NULL DEFAULT 0
);
INSERT INTO config_new (
  id, smoke_tests_per_cycle, smoke_test_cycle_interval, updated_at, ladder_weight_epoch
)
SELECT id, smoke_tests_per_cycle, smoke_test_cycle_interval, updated_at, ladder_weight_epoch
FROM config;
DROP TABLE config;
ALTER TABLE config_new RENAME TO config;
