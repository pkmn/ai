-- Normalize per-game ladder match telemetry into `match_games` (additive table + backfill
-- from legacy `matches.game1_*` / `matches.game2_*` columns).
CREATE TABLE IF NOT EXISTS match_games (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  game_number INTEGER NOT NULL CHECK (game_number >= 1),
  seed TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('W', 'L', 'T')),
  turns INTEGER NOT NULL,
  end_reason TEXT NOT NULL,
  p1_peak_ram REAL NOT NULL,
  p2_peak_ram REAL NOT NULL,
  p1_bank_seconds REAL NOT NULL,
  p2_bank_seconds REAL NOT NULL,
  p1_init_millis REAL NOT NULL DEFAULT 0.0,
  p2_init_millis REAL NOT NULL DEFAULT 0.0,
  p1_team_preview_millis REAL,
  p2_team_preview_millis REAL,
  p1_mean_turn_millis REAL NOT NULL,
  p2_mean_turn_millis REAL NOT NULL,
  p1_cpu_cores REAL,
  p2_cpu_cores REAL,
  p1_gpu_percent REAL,
  p2_gpu_percent REAL,
  p1_pokemon TEXT,
  p2_pokemon TEXT,
  win_history TEXT,
  duration_millis INTEGER,
  PRIMARY KEY (match_id, game_number)
);

INSERT OR IGNORE INTO match_games (
  match_id, game_number, seed, outcome, turns, end_reason,
  p1_peak_ram, p2_peak_ram, p1_bank_seconds, p2_bank_seconds,
  p1_init_millis, p2_init_millis, p1_team_preview_millis, p2_team_preview_millis,
  p1_mean_turn_millis, p2_mean_turn_millis, p1_cpu_cores, p2_cpu_cores,
  p1_gpu_percent, p2_gpu_percent, p1_pokemon, p2_pokemon, win_history, duration_millis
)
SELECT
  id, 1, seed, game1_outcome, game1_turns, game1_end_reason,
  p1_game1_peak_ram, p2_game1_peak_ram, p1_game1_bank_seconds, p2_game1_bank_seconds,
  p1_game1_init_millis, p2_game1_init_millis,
  p1_game1_team_preview_millis, p2_game1_team_preview_millis,
  p1_game1_mean_turn_millis, p2_game1_mean_turn_millis,
  p1_game1_cpu_cores, p2_game1_cpu_cores,
  p1_game1_gpu_percent, p2_game1_gpu_percent,
  p1_game1_pokemon, p2_game1_pokemon, game1_win_history, game1_duration_millis
FROM matches;

INSERT OR IGNORE INTO match_games (
  match_id, game_number, seed, outcome, turns, end_reason,
  p1_peak_ram, p2_peak_ram, p1_bank_seconds, p2_bank_seconds,
  p1_init_millis, p2_init_millis, p1_team_preview_millis, p2_team_preview_millis,
  p1_mean_turn_millis, p2_mean_turn_millis, p1_cpu_cores, p2_cpu_cores,
  p1_gpu_percent, p2_gpu_percent, p1_pokemon, p2_pokemon, win_history, duration_millis
)
SELECT
  id, 2, seed, game2_outcome, game2_turns, game2_end_reason,
  p1_game2_peak_ram, p2_game2_peak_ram, p1_game2_bank_seconds, p2_game2_bank_seconds,
  p1_game2_init_millis, p2_game2_init_millis,
  p1_game2_team_preview_millis, p2_game2_team_preview_millis,
  p1_game2_mean_turn_millis, p2_game2_mean_turn_millis,
  p1_game2_cpu_cores, p2_game2_cpu_cores,
  p1_game2_gpu_percent, p2_game2_gpu_percent,
  p1_game2_pokemon, p2_game2_pokemon, game2_win_history, game2_duration_millis
FROM matches;
