-- Cached Pokémon Showdown human-ladder reference snapshots (#1, #10, #100 human players per ladder).
--
-- Features: Powers the opt-in `PS #1`, `PS #10`, and `PS #100` anchor presets and PS-compatible
--   GXE conversion on `/arena/ladders/:name/` pages. Refreshed hourly in production for `active`
--   and `settling` ladders from `https://pokemonshowdown.com/ladder/<format>.json` (which excludes
--   automated accounts in `users.group = 10` server-side by default) and frozen once a ladder is
--   `archived` so retired formats keep their final human references.
-- Relationships: Keyed by `(ladder_id, rank)` referencing `ladders(id) ON DELETE CASCADE`.
CREATE TABLE IF NOT EXISTS ps_ladders (
  -- Arena ladder epoch ID.
  ladder_id TEXT NOT NULL REFERENCES ladders(id) ON DELETE CASCADE,
  -- 1-indexed human ladder rank cached (1, 10, 100).
  rank INTEGER NOT NULL CHECK (rank >= 1),
  -- Pokémon Showdown format ID queried (e.g. 'gen1ou', 'gen9championsvgc2026regmd').
  format TEXT NOT NULL,
  -- Player's PS Elo rating.
  elo REAL NOT NULL,
  -- Player's PS Glicko-1 provisional rating (`rpr`).
  rpr REAL NOT NULL,
  -- Player's PS Glicko-1 rating deviation (`rprd`).
  rprd REAL NOT NULL,
  -- Player's PS GXE percentage (0..100).
  gxe REAL NOT NULL,
  -- Player's PS display username.
  username TEXT NOT NULL,
  -- Unix timestamp (seconds) when this snapshot was fetched from Pokémon Showdown.
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (ladder_id, rank)
);
