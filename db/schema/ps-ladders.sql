-- Cached Pokémon Showdown human-ladder reference snapshots (#1 human player per ladder).
--
-- Features: Powers the opt-in `PS #1` anchor preset and PS-compatible GXE conversion on
--   `/arena/ladders/:name/` pages. Refreshed hourly in production for `active` and `settling`
--   ladders from `https://pokemonshowdown.com/ladder/<format>.json` (which excludes automated
--   accounts in `users.group = 10` server-side by default) and frozen once a ladder is `archived`
--   so retired formats keep their final human reference.
-- Relationships: Keyed 1:1 by `ladder_id` referencing `ladders(id) ON DELETE CASCADE`.
CREATE TABLE IF NOT EXISTS ps_ladders (
  -- Arena ladder epoch ID.
  ladder_id TEXT PRIMARY KEY REFERENCES ladders(id) ON DELETE CASCADE,
  -- Pokémon Showdown format ID queried (e.g. 'gen1ou', 'gen9championsvgc2026regmd').
  format TEXT NOT NULL,
  -- #1 human player's PS Elo rating.
  elo REAL NOT NULL,
  -- #1 human player's PS Glicko-1 provisional rating (`rpr`).
  rpr REAL NOT NULL,
  -- #1 human player's PS Glicko-1 rating deviation (`rprd`).
  rprd REAL NOT NULL,
  -- #1 human player's PS GXE percentage (0..100).
  gxe REAL NOT NULL,
  -- #1 human player's PS display username.
  username TEXT NOT NULL,
  -- Unix timestamp (seconds) when this snapshot was fetched from Pokémon Showdown.
  fetched_at INTEGER NOT NULL
);
