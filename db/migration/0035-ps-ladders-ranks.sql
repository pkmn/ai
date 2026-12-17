-- Extend `ps_ladders` primary key from `ladder_id` to `(ladder_id, rank)` so #1, #10, and #100
-- human-ladder reference snapshots are cached per ladder (existing rows backfill at rank 1).
CREATE TABLE ps_ladders_new (
  ladder_id TEXT NOT NULL REFERENCES ladders(id) ON DELETE CASCADE,
  rank INTEGER NOT NULL CHECK (rank >= 1),
  format TEXT NOT NULL,
  elo REAL NOT NULL,
  rpr REAL NOT NULL,
  rprd REAL NOT NULL,
  gxe REAL NOT NULL,
  username TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (ladder_id, rank)
);
INSERT INTO ps_ladders_new (
  ladder_id, rank, format, elo, rpr, rprd, gxe, username, fetched_at
)
SELECT ladder_id, 1, format, elo, rpr, rprd, gxe, username, fetched_at
FROM ps_ladders;
DROP TABLE ps_ladders;
ALTER TABLE ps_ladders_new RENAME TO ps_ladders;
