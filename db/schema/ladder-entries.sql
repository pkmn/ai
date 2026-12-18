-- Per-version competitive state, MAP random-effects logistic ratings, streaks, reign clocks, and
-- runtime telemetry on a single ladder.
--
-- Features: Leaderboard standings (`/arena`, `/arena/<slot>`), Active/Best/All version filtering,
--   2-version Champion + Challenger retention, 1500-Elo rating anchor, provisional gating, and
--   active-learning matchmaking inputs.
-- Relationships: Joins `ladders` and `agent_versions`; updated transactionally alongside `matches`,
--   `pair_aggregates`, `agent_ladder_stats`, and `rating_snapshots` on every completed match.
-- Why standalone: An `agent_version` can compete on multiple ladders with completely independent
--   ratings, roles ('champion'/'challenger'/'retired'/'quarantined'), match counts, and telemetry.
--   Materializing per-version sufficient statistics here ensures `recomputeLadderRatings` runs in
--   O(M^3) over the M <= ~50 entries on a ladder (< 5 ms on 1 vCPU) without scanning `matches`.
CREATE TABLE IF NOT EXISTS ladder_entries (
  -- Ladder epoch on which this version competes.
  ladder_id TEXT NOT NULL REFERENCES ladders(id),
  -- Competing executable agent version.
  version_id INTEGER NOT NULL REFERENCES agent_versions(id),
  -- Matchmaking & leaderboard visibility role ('Champion + Challenger' 2-version retention):
  --   'champion': highest-Elo non-provisional (or highest-Elo provisional) active version for this
  --     agent on this ladder
  --   'challenger': secondary active version (up to 2 non-anchor active versions per agent per
  --     ladder, plus any active 1500-Elo anchor)
  --   'retired': superseded when a 3rd non-anchor version activated (retiring the weakest active
  --     version) or when the season archived; excluded from new matchmaking but kept in the
  --     rating graph to preserve cross-version rating calibration (including archived anchors)
  --   'quarantined': temporarily suspended due to runtime faults; remembers active membership so
  --     `pkmn unquarantine` can restore its active role without reviving previously retired entries
  role TEXT NOT NULL DEFAULT 'champion'
    CHECK (role IN ('champion', 'challenger', 'retired', 'quarantined')),
  -- 1 if this version pins the ladder's 1500.0 Elo translation gauge (`theta_anchor = 0` shift;
  -- `se` and displayed ±CI95 retain full inverse-Hessian uncertainty), else 0.
  -- Orthogonal to `role`: an anchor is never retired by the 2-version per-agent cap and stays in
  -- the rating solve at exact 1500 Elo forever (even after season archival).
  is_anchor INTEGER NOT NULL DEFAULT 0 CHECK (is_anchor IN (0, 1)),
  -- Posterior mode (MAP) random-effects logistic rating on the standard Elo scale (anchor = 1500).
  elo REAL NOT NULL DEFAULT 1500.0,
  -- Posterior standard error SE(R) in Elo points from the inverse Hessian of the MAP objective.
  se REAL NOT NULL DEFAULT 350.0,
  -- Expected win percentage (0..100) against the active ladder field mean (RD = 130), marginalizing SE.
  gxe REAL NOT NULL DEFAULT 50.0,
  -- Peak non-provisional MAP Elo (`ranked_at IS NOT NULL` / `se <= 30`), its concurrent SE, and timestamp.
  max_elo REAL,
  max_elo_se REAL,
  max_elo_at INTEGER,
  -- Peak non-provisional GXE (`ranked_at IS NOT NULL` / `se <= 30`) and Unix timestamp (seconds).
  max_gxe REAL,
  max_gxe_at INTEGER,
  -- Total 2-game blind-pair matches completed on this ladder (`ww + wt + split + tl + ll`).
  matches INTEGER NOT NULL DEFAULT 0,
  -- 5-category blind-pair match counts (`wins = ww + wt`, `losses = ll + tl`, `ties = split`):
  ww INTEGER NOT NULL DEFAULT 0,
  wt INTEGER NOT NULL DEFAULT 0,
  split INTEGER NOT NULL DEFAULT 0,
  tl INTEGER NOT NULL DEFAULT 0,
  ll INTEGER NOT NULL DEFAULT 0,
  -- Consecutive outright match wins/losses; a 1-1 split resets both current streaks to 0.
  current_win_streak INTEGER NOT NULL DEFAULT 0,
  current_loss_streak INTEGER NOT NULL DEFAULT 0,
  max_win_streak INTEGER NOT NULL DEFAULT 0,
  max_loss_streak INTEGER NOT NULL DEFAULT 0,
  -- Official 1-based rank among non-provisional active agents (`ranked_at IS NOT NULL` / `se <= 30`), or NULL.
  rank_current INTEGER,
  -- Best (lowest number) plausible rank at 95% confidence (optimistic +CI95 vs rivals' -CI95).
  rank_min INTEGER,
  -- Worst (highest number) guaranteed rank at 95% confidence (-CI95 vs rivals' +CI95).
  rank_max INTEGER,
  -- Highest (lowest number) official non-provisional rank achieved and timestamp.
  best_rank INTEGER,
  best_rank_at INTEGER,
  -- Unix timestamp (seconds) when this entry first reached `se <= 30.0`, permanently clearing
  -- provisional status (preventing border flickering), unlocking new submissions (after 14d
  -- cooldown), and allowing `'settling'` ladders to archive.
  ranked_at INTEGER,
  -- Cumulative and longest continuous wall-clock reign durations (in seconds, capped at 3600s per
  -- match interval so runner downtime never inflates reigns). All Top-K reigns require non-provisional
  -- rank (`ranked_at IS NOT NULL` / `se <= 30`) and strictly more than K ranked projects on the ladder;
  -- Top-1 checks `rank_current = 1`, while Top-10 / Top-100 require guaranteed 95% confidence (`rank_max <= K`).
  top1_entered_at INTEGER,
  top1_max_streak_seconds INTEGER NOT NULL DEFAULT 0,
  top1_total_seconds INTEGER NOT NULL DEFAULT 0,
  top10_entered_at INTEGER,
  top10_max_streak_seconds INTEGER NOT NULL DEFAULT 0,
  top10_total_seconds INTEGER NOT NULL DEFAULT 0,
  top100_entered_at INTEGER,
  top100_max_streak_seconds INTEGER NOT NULL DEFAULT 0,
  top100_total_seconds INTEGER NOT NULL DEFAULT 0,
  -- Running mean initialization latency before `/ready` in milliseconds on this ladder.
  mean_init_millis REAL NOT NULL DEFAULT 0.0,
  -- Running mean team preview selection time in milliseconds on this ladder, or NULL if none.
  mean_team_preview_millis REAL,
  -- Number of matches on this ladder that recorded a team preview decision for this entry.
  team_preview_matches INTEGER NOT NULL DEFAULT 0,
  -- Running mean decision time per regular turn in milliseconds across all games played on this ladder.
  mean_turn_millis REAL NOT NULL DEFAULT 0.0,
  -- Running mean XNU physical memory footprint (MiB) across all games played on this ladder.
  mean_ram REAL NOT NULL DEFAULT 0.0,
  -- Maximum XNU physical memory footprint (MiB) observed in any match on this ladder.
  peak_ram REAL NOT NULL DEFAULT 0.0,
  -- Cumulative fault counters from match end reasons.
  crashes INTEGER NOT NULL DEFAULT 0,
  timeouts INTEGER NOT NULL DEFAULT 0,
  ooms INTEGER NOT NULL DEFAULT 0,
  -- Unix timestamp (seconds) when this version entered the ladder (retained for future tenure stats).
  started_at INTEGER NOT NULL DEFAULT 0,
  -- Unix timestamp (seconds) when this version transitioned to `role = 'retired'`, or NULL while active.
  retired_at INTEGER,
  -- Running mean host-measured CPU utilization (effective cores) across matches reporting CPU time.
  mean_cpu_cores REAL NOT NULL DEFAULT 0.0,
  -- Number of matches on this ladder that reported CPU utilization for this entry.
  cpu_matches INTEGER NOT NULL DEFAULT 0,
  -- Cumulative invalid-choice forfeits and fixed-enum host-classified protocol errors (stripped of
  -- species/move names; unavailable_choices is informational, not a fault).
  invalid_choices INTEGER NOT NULL DEFAULT 0,
  invalid_cant_move INTEGER NOT NULL DEFAULT 0,
  invalid_cant_switch INTEGER NOT NULL DEFAULT 0,
  invalid_target INTEGER NOT NULL DEFAULT 0,
  invalid_other INTEGER NOT NULL DEFAULT 0,
  unavailable_choices INTEGER NOT NULL DEFAULT 0,
  -- Running mean host-measured Metal GPU utilization (0..100%) across matches reporting GPU time.
  mean_gpu_percent REAL NOT NULL DEFAULT 0.0,
  -- Number of matches on this ladder that reported GPU utilization for this entry.
  gpu_matches INTEGER NOT NULL DEFAULT 0,
  -- Consecutive unbeaten (W/T, reset on L) and winless (L/T, reset on W) match streaks.
  -- min(current_unbeaten_streak, current_winless_streak) equals the trailing consecutive-tie count.
  current_unbeaten_streak INTEGER NOT NULL DEFAULT 0,
  current_winless_streak INTEGER NOT NULL DEFAULT 0,
  max_unbeaten_streak INTEGER NOT NULL DEFAULT 0,
  max_winless_streak INTEGER NOT NULL DEFAULT 0,
  -- Optional operator-assigned percentage share (0..100) of matches on this ladder featuring this
  -- version (0 = paused on this ladder, 1..100 = featured-slot SWRR floor; normal matchmaking
  -- picks opponents). Sum per ladder <= 100.
  matchmaking_weight INTEGER
    CHECK (matchmaking_weight IS NULL OR (matchmaking_weight >= 0 AND matchmaking_weight <= 100)),
  PRIMARY KEY (ladder_id, version_id)
);

CREATE INDEX IF NOT EXISTS idx_ladder_entries_ladder_role
  ON ladder_entries(ladder_id, role);
CREATE INDEX IF NOT EXISTS idx_ladder_entries_version
  ON ladder_entries(version_id);
