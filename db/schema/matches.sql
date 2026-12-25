-- Append-only ledger of completed ladder matches (2-game blind pairs and `byot` Best-of-N series).
-- Individual games and per-game telemetry live in `match_games`.
--
-- Features: Recent match feeds (`/arena/battles`, `/api/live.json`, `/projects/<slug>#matches`),
--   idempotent match ingestion (`POST /api/arena/match-complete` deduplicates on `id`), and audit
--   verification of sufficient statistics in `ladder_entries` and `pair_aggregates`.
-- Relationships: References `ladders` and the two competing `agent_versions` (`p1_version_id`,
--   `p2_version_id`). Parent of `match_games`.
-- Why standalone: Blind-pair ladders play 2 games with swapped teams (`(T1, T2)` then `(T2, T1)`
--   on the same PRNG seed) while `byot` ladders play a single Best-of-N series where each agent
--   supplies its own team via `/utm <packed_team>`. Storing one row per rated match in `matches`
--   and 1..N per-game rows in `match_games` avoids fixed column duplication while keeping battle
--   logs and team sheets out of SQLite so competitors cannot scout active private ladders.
CREATE TABLE IF NOT EXISTS matches (
  -- Globally unique match identifier assigned by the Arena runner (e.g. 'gen1ou-0000999').
  id TEXT PRIMARY KEY,
  -- Ladder epoch on which this match was played.
  ladder_id TEXT NOT NULL REFERENCES ladders(id),
  -- Agent version assigned to Match P1 (Showdown P1 in blind-pair Game 1 and P2 in Game 2;
  -- Showdown P1 across all games of an `byot` Best-of-N series). `outcome` and `category` are
  -- recorded from `p1_version_id`'s perspective.
  p1_version_id INTEGER NOT NULL REFERENCES agent_versions(id),
  -- Agent version assigned to Match P2.
  p2_version_id INTEGER NOT NULL REFERENCES agent_versions(id),
  -- Base deterministic @pkmn/sim PRNG seed for this match (shared across Games 1 & 2 for
  -- blind pairs; per-game seeds in `match_games` derive from this seed for Best-of-N series).
  seed TEXT NOT NULL,
  -- Optional anonymized team short-hash labels on `pools` ladders (e.g. 'b7b8bb1cbc73' when drawn
  -- from a third-party competitor's pool, or 'P1:16d479804e3d' / 'P2:16d479804e3d' when drawn from
  -- Match Player 1's or Match Player 2's submitted pool; at most one team in a match can belong to
  -- either active player), or NULL on `random` / `harvested` / `byot` ladders.
  p1_team_label TEXT,
  p2_team_label TEXT,
  -- Authoritative match-level outcome from `p1_version_id`'s perspective ('W', 'L', or 'T').
  outcome TEXT NOT NULL CHECK (outcome IN ('W', 'L', 'T')),
  -- Per-game outcome sequence from `p1_version_id`'s perspective:
  --   2-game blind-pair ladders: 'WW', 'WT', 'TW', 'WL', 'LW', 'TT', 'TL', 'LT', 'LL'
  --   `byot` Best-of-N series: e.g. 'WW', 'WLW', 'LWW', 'WLL', 'LWL', 'LL', 'W', 'L', 'T'
  category TEXT NOT NULL CHECK (category != '' AND category NOT GLOB '*[^WLT]*'),
  -- Point-in-time MAP Elo ratings for Player 1 and Player 2 immediately before and after this
  -- match was ingested into the ladder graph, or NULL prior to replay/backfill.
  p1_elo_before REAL,
  p1_elo_after REAL,
  p2_elo_before REAL,
  p2_elo_after REAL,
  -- Unix timestamp (seconds) when Game 1 started (or NULL for pre-duration matches) and when
  -- the final game completed.
  started_at INTEGER,
  completed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_matches_ladder_completed
  ON matches(ladder_id, completed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_matches_completed
  ON matches(completed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_matches_p1_completed
  ON matches(ladder_id, p1_version_id, completed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_matches_p2_completed
  ON matches(ladder_id, p2_version_id, completed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_matches_p1_version
  ON matches(p1_version_id, completed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_matches_p2_version
  ON matches(p2_version_id, completed_at DESC, id DESC);
