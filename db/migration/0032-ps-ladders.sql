-- Add `ps_ladders` table caching Pokémon Showdown #1 human-ladder reference snapshots per ladder.
CREATE TABLE IF NOT EXISTS ps_ladders (
  ladder_id TEXT PRIMARY KEY REFERENCES ladders(id) ON DELETE CASCADE,
  format TEXT NOT NULL,
  elo REAL NOT NULL,
  rpr REAL NOT NULL,
  rprd REAL NOT NULL,
  gxe REAL NOT NULL,
  username TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
