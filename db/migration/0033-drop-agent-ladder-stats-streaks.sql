-- Drop unused cross-version streak columns from agent_ladder_stats now that
-- profile and records streaks are computed per version from ladder_entries.
ALTER TABLE agent_ladder_stats DROP COLUMN current_win_streak;
ALTER TABLE agent_ladder_stats DROP COLUMN current_loss_streak;
ALTER TABLE agent_ladder_stats DROP COLUMN max_win_streak;
ALTER TABLE agent_ladder_stats DROP COLUMN max_loss_streak;
ALTER TABLE agent_ladder_stats DROP COLUMN current_unbeaten_streak;
ALTER TABLE agent_ladder_stats DROP COLUMN current_winless_streak;
ALTER TABLE agent_ladder_stats DROP COLUMN max_unbeaten_streak;
ALTER TABLE agent_ladder_stats DROP COLUMN max_winless_streak;
