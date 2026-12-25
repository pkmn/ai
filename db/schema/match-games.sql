-- Individual games within a completed ladder match (2 games for blind-pair mirrors; 1..N games
-- for `byot` Best-of-N series).
--
-- Features: Expandable match detail cards, battle stats/throughput/clean-rate aggregates, and
--   slot-P1 balance diagnostics without fixed `game1_*`/`game2_*` column duplication.
-- Relationships: Child of `matches` (`ON DELETE CASCADE`).
CREATE TABLE IF NOT EXISTS match_games (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  game_number INTEGER NOT NULL CHECK (game_number >= 1),
  -- Deterministic @pkmn/sim PRNG seed used for this game.
  seed TEXT NOT NULL,
  -- Individual game outcome from the match's `p1_version_id` perspective ('W', 'L', or 'T').
  outcome TEXT NOT NULL CHECK (outcome IN ('W', 'L', 'T')),
  -- Turn count for this game.
  turns INTEGER NOT NULL,
  -- Termination reason (e.g. 'win', 'tie', 'turn-limit', 'timeout', 'crash', 'oom',
  -- 'invalid-choice').
  end_reason TEXT NOT NULL,
  -- Peak XNU physical memory footprint (MiB) observed for Match P1 and Match P2 in this game.
  p1_peak_ram REAL NOT NULL,
  p2_peak_ram REAL NOT NULL,
  -- Remaining Showdown chess-clock bank (in seconds) at the end of this game.
  p1_bank_seconds REAL NOT NULL,
  p2_bank_seconds REAL NOT NULL,
  -- Initialization latency before `/ready` or `/utm` (in milliseconds; 0 on Games 2+ of a BoN series).
  p1_init_millis REAL NOT NULL DEFAULT 0.0,
  p2_init_millis REAL NOT NULL DEFAULT 0.0,
  -- Team preview decision latency (in milliseconds), or NULL when format has no team preview.
  p1_team_preview_millis REAL,
  p2_team_preview_millis REAL,
  -- Mean decision latency per regular turn (in milliseconds) in this game.
  p1_mean_turn_millis REAL NOT NULL,
  p2_mean_turn_millis REAL NOT NULL,
  -- Mean host-measured CPU utilization (effective cores) in this game, or NULL when unavailable.
  p1_cpu_cores REAL,
  p2_cpu_cores REAL,
  -- Mean host-measured Metal GPU utilization (0..100%) in this game, or NULL when unused.
  p1_gpu_percent REAL,
  p2_gpu_percent REAL,
  -- Sanitized final party health (`[{"percent":0..100,"color":"green"|"yellow"|"red"|"fainted"}]`,
  -- alive first, fainted last) at the end of this game for Match P1 and Match P2, or NULL.
  p1_pokemon TEXT,
  p2_pokemon TEXT,
  -- Per-turn win probability history (`[{"turn":0,"p1":0.52,"p2":0.48},...]`, Match P1/P2
  -- perspective; jittered and integer-rounded on private ladders), or NULL.
  win_history TEXT,
  -- Wall-clock duration (ms) of this game, or NULL for matches recorded before duration tracking.
  duration_millis INTEGER,
  PRIMARY KEY (match_id, game_number)
);
