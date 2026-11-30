-- Backfill per-pair known-team counts (`low_known`, `high_known`) from historical `pools` matches.
UPDATE pair_aggregates
SET
  low_known = COALESCE((
    SELECT SUM(
      CASE
        WHEN (m.p1_version_id = pair_aggregates.low_version_id
              AND (m.p1_team_label = 'P1' OR m.p1_team_label LIKE 'P1:%'
                OR m.p2_team_label = 'P1' OR m.p2_team_label LIKE 'P1:%'))
          OR (m.p2_version_id = pair_aggregates.low_version_id
              AND (m.p1_team_label = 'P2' OR m.p1_team_label LIKE 'P2:%'
                OR m.p2_team_label = 'P2' OR m.p2_team_label LIKE 'P2:%'))
        THEN 1 ELSE 0
      END
    )
    FROM matches m
    WHERE m.ladder_id = pair_aggregates.ladder_id
      AND (
        (m.p1_version_id = pair_aggregates.low_version_id
          AND m.p2_version_id = pair_aggregates.high_version_id)
        OR (m.p1_version_id = pair_aggregates.high_version_id
          AND m.p2_version_id = pair_aggregates.low_version_id)
      )
      AND (m.p1_team_label IS NOT NULL OR m.p2_team_label IS NOT NULL)
  ), 0),
  high_known = COALESCE((
    SELECT SUM(
      CASE
        WHEN (m.p1_version_id = pair_aggregates.high_version_id
              AND (m.p1_team_label = 'P1' OR m.p1_team_label LIKE 'P1:%'
                OR m.p2_team_label = 'P1' OR m.p2_team_label LIKE 'P1:%'))
          OR (m.p2_version_id = pair_aggregates.high_version_id
              AND (m.p1_team_label = 'P2' OR m.p1_team_label LIKE 'P2:%'
                OR m.p2_team_label = 'P2' OR m.p2_team_label LIKE 'P2:%'))
        THEN 1 ELSE 0
      END
    )
    FROM matches m
    WHERE m.ladder_id = pair_aggregates.ladder_id
      AND (
        (m.p1_version_id = pair_aggregates.low_version_id
          AND m.p2_version_id = pair_aggregates.high_version_id)
        OR (m.p1_version_id = pair_aggregates.high_version_id
          AND m.p2_version_id = pair_aggregates.low_version_id)
      )
      AND (m.p1_team_label IS NOT NULL OR m.p2_team_label IS NOT NULL)
  ), 0)
WHERE EXISTS (
  SELECT 1 FROM ladders l
  WHERE l.id = pair_aggregates.ladder_id AND l.team = 'pools'
);
