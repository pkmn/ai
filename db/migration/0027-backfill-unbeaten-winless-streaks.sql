-- Backfill unbeaten (W/T) and winless (L/T) current & max streaks from historical `matches`.

UPDATE ladder_entries
SET
  current_unbeaten_streak = agg.cur_u,
  current_winless_streak = agg.cur_n,
  max_unbeaten_streak = agg.max_u,
  max_winless_streak = agg.max_n
FROM (
  WITH version_matches AS (
    SELECT
      ladder_id,
      p1_version_id AS version_id,
      completed_at,
      id,
      CASE
        WHEN category IN ('WW', 'WT', 'TW') THEN 'W'
        WHEN category IN ('LL', 'LT', 'TL') THEN 'L'
        ELSE 'T'
      END AS outcome
    FROM matches
    UNION ALL
    SELECT
      ladder_id,
      p2_version_id AS version_id,
      completed_at,
      id,
      CASE
        WHEN category IN ('LL', 'LT', 'TL') THEN 'W'
        WHEN category IN ('WW', 'WT', 'TW') THEN 'L'
        ELSE 'T'
      END AS outcome
    FROM matches
  ),
  ordered AS (
    SELECT
      ladder_id,
      version_id,
      outcome,
      ROW_NUMBER() OVER (PARTITION BY ladder_id, version_id ORDER BY completed_at ASC, id ASC) AS rn,
      COUNT(*) OVER (PARTITION BY ladder_id, version_id) AS total,
      SUM(CASE WHEN outcome = 'L' THEN 1 ELSE 0 END) OVER (
        PARTITION BY ladder_id, version_id ORDER BY completed_at ASC, id ASC
      ) AS u_grp,
      SUM(CASE WHEN outcome = 'W' THEN 1 ELSE 0 END) OVER (
        PARTITION BY ladder_id, version_id ORDER BY completed_at ASC, id ASC
      ) AS n_grp
    FROM version_matches
  ),
  u_runs AS (
    SELECT
      ladder_id,
      version_id,
      SUM(CASE WHEN outcome != 'L' THEN 1 ELSE 0 END) AS run_len,
      MAX(rn) AS last_rn,
      MAX(total) AS total
    FROM ordered
    GROUP BY ladder_id, version_id, u_grp
  ),
  n_runs AS (
    SELECT
      ladder_id,
      version_id,
      SUM(CASE WHEN outcome != 'W' THEN 1 ELSE 0 END) AS run_len,
      MAX(rn) AS last_rn,
      MAX(total) AS total
    FROM ordered
    GROUP BY ladder_id, version_id, n_grp
  )
  SELECT
    u.ladder_id,
    u.version_id,
    MAX(u.run_len) AS max_u,
    MAX(CASE WHEN u.last_rn = u.total THEN u.run_len ELSE 0 END) AS cur_u,
    n.max_n,
    n.cur_n
  FROM u_runs u
  JOIN (
    SELECT
      ladder_id,
      version_id,
      MAX(run_len) AS max_n,
      MAX(CASE WHEN last_rn = total THEN run_len ELSE 0 END) AS cur_n
    FROM n_runs
    GROUP BY ladder_id, version_id
  ) n ON n.ladder_id = u.ladder_id AND n.version_id = u.version_id
  GROUP BY u.ladder_id, u.version_id
) AS agg
WHERE ladder_entries.ladder_id = agg.ladder_id
  AND ladder_entries.version_id = agg.version_id;

UPDATE agent_ladder_stats
SET
  current_unbeaten_streak = agg.cur_u,
  current_winless_streak = agg.cur_n,
  max_unbeaten_streak = agg.max_u,
  max_winless_streak = agg.max_n
FROM (
  WITH agent_matches AS (
    SELECT
      m.ladder_id,
      v1.agent_id,
      m.completed_at,
      m.id,
      CASE
        WHEN m.category IN ('WW', 'WT', 'TW') THEN 'W'
        WHEN m.category IN ('LL', 'LT', 'TL') THEN 'L'
        ELSE 'T'
      END AS outcome
    FROM matches m
    JOIN agent_versions v1 ON v1.id = m.p1_version_id
    JOIN agent_versions v2 ON v2.id = m.p2_version_id
    WHERE v1.agent_id != v2.agent_id
    UNION ALL
    SELECT
      m.ladder_id,
      v2.agent_id,
      m.completed_at,
      m.id,
      CASE
        WHEN m.category IN ('LL', 'LT', 'TL') THEN 'W'
        WHEN m.category IN ('WW', 'WT', 'TW') THEN 'L'
        ELSE 'T'
      END AS outcome
    FROM matches m
    JOIN agent_versions v1 ON v1.id = m.p1_version_id
    JOIN agent_versions v2 ON v2.id = m.p2_version_id
    WHERE v1.agent_id != v2.agent_id
  ),
  ordered AS (
    SELECT
      ladder_id,
      agent_id,
      outcome,
      ROW_NUMBER() OVER (PARTITION BY ladder_id, agent_id ORDER BY completed_at ASC, id ASC) AS rn,
      COUNT(*) OVER (PARTITION BY ladder_id, agent_id) AS total,
      SUM(CASE WHEN outcome = 'L' THEN 1 ELSE 0 END) OVER (
        PARTITION BY ladder_id, agent_id ORDER BY completed_at ASC, id ASC
      ) AS u_grp,
      SUM(CASE WHEN outcome = 'W' THEN 1 ELSE 0 END) OVER (
        PARTITION BY ladder_id, agent_id ORDER BY completed_at ASC, id ASC
      ) AS n_grp
    FROM agent_matches
  ),
  u_runs AS (
    SELECT
      ladder_id,
      agent_id,
      SUM(CASE WHEN outcome != 'L' THEN 1 ELSE 0 END) AS run_len,
      MAX(rn) AS last_rn,
      MAX(total) AS total
    FROM ordered
    GROUP BY ladder_id, agent_id, u_grp
  ),
  n_runs AS (
    SELECT
      ladder_id,
      agent_id,
      SUM(CASE WHEN outcome != 'W' THEN 1 ELSE 0 END) AS run_len,
      MAX(rn) AS last_rn,
      MAX(total) AS total
    FROM ordered
    GROUP BY ladder_id, agent_id, n_grp
  )
  SELECT
    u.ladder_id,
    u.agent_id,
    MAX(u.run_len) AS max_u,
    MAX(CASE WHEN u.last_rn = u.total THEN u.run_len ELSE 0 END) AS cur_u,
    n.max_n,
    n.cur_n
  FROM u_runs u
  JOIN (
    SELECT
      ladder_id,
      agent_id,
      MAX(run_len) AS max_n,
      MAX(CASE WHEN last_rn = total THEN run_len ELSE 0 END) AS cur_n
    FROM n_runs
    GROUP BY ladder_id, agent_id
  ) n ON n.ladder_id = u.ladder_id AND n.agent_id = u.agent_id
  GROUP BY u.ladder_id, u.agent_id
) AS agg
WHERE agent_ladder_stats.ladder_id = agg.ladder_id
  AND agent_ladder_stats.agent_id = agg.agent_id;

UPDATE pair_aggregates
SET
  low_unbeaten_streak = agg.cur_low,
  high_unbeaten_streak = agg.cur_high,
  low_max_unbeaten_streak = agg.max_low,
  high_max_unbeaten_streak = agg.max_high
FROM (
  WITH pair_matches AS (
    SELECT
      ladder_id,
      MIN(p1_version_id, p2_version_id) AS low_version_id,
      MAX(p1_version_id, p2_version_id) AS high_version_id,
      completed_at,
      id,
      CASE
        WHEN p1_version_id < p2_version_id THEN
          CASE
            WHEN category IN ('WW', 'WT', 'TW') THEN 'W'
            WHEN category IN ('LL', 'LT', 'TL') THEN 'L'
            ELSE 'T'
          END
        ELSE
          CASE
            WHEN category IN ('LL', 'LT', 'TL') THEN 'W'
            WHEN category IN ('WW', 'WT', 'TW') THEN 'L'
            ELSE 'T'
          END
      END AS low_outcome
    FROM matches
  ),
  ordered AS (
    SELECT
      ladder_id,
      low_version_id,
      high_version_id,
      low_outcome,
      ROW_NUMBER() OVER (
        PARTITION BY ladder_id, low_version_id, high_version_id ORDER BY completed_at ASC, id ASC
      ) AS rn,
      COUNT(*) OVER (PARTITION BY ladder_id, low_version_id, high_version_id) AS total,
      SUM(CASE WHEN low_outcome = 'L' THEN 1 ELSE 0 END) OVER (
        PARTITION BY ladder_id, low_version_id, high_version_id ORDER BY completed_at ASC, id ASC
      ) AS low_grp,
      SUM(CASE WHEN low_outcome = 'W' THEN 1 ELSE 0 END) OVER (
        PARTITION BY ladder_id, low_version_id, high_version_id ORDER BY completed_at ASC, id ASC
      ) AS high_grp
    FROM pair_matches
  ),
  low_runs AS (
    SELECT
      ladder_id,
      low_version_id,
      high_version_id,
      SUM(CASE WHEN low_outcome != 'L' THEN 1 ELSE 0 END) AS run_len,
      MAX(rn) AS last_rn,
      MAX(total) AS total
    FROM ordered
    GROUP BY ladder_id, low_version_id, high_version_id, low_grp
  ),
  high_runs AS (
    SELECT
      ladder_id,
      low_version_id,
      high_version_id,
      SUM(CASE WHEN low_outcome != 'W' THEN 1 ELSE 0 END) AS run_len,
      MAX(rn) AS last_rn,
      MAX(total) AS total
    FROM ordered
    GROUP BY ladder_id, low_version_id, high_version_id, high_grp
  )
  SELECT
    l.ladder_id,
    l.low_version_id,
    l.high_version_id,
    MAX(l.run_len) AS max_low,
    MAX(CASE WHEN l.last_rn = l.total THEN l.run_len ELSE 0 END) AS cur_low,
    h.max_high,
    h.cur_high
  FROM low_runs l
  JOIN (
    SELECT
      ladder_id,
      low_version_id,
      high_version_id,
      MAX(run_len) AS max_high,
      MAX(CASE WHEN last_rn = total THEN run_len ELSE 0 END) AS cur_high
    FROM high_runs
    GROUP BY ladder_id, low_version_id, high_version_id
  ) h ON h.ladder_id = l.ladder_id
     AND h.low_version_id = l.low_version_id
     AND h.high_version_id = l.high_version_id
  GROUP BY l.ladder_id, l.low_version_id, l.high_version_id
) AS agg
WHERE pair_aggregates.ladder_id = agg.ladder_id
  AND pair_aggregates.low_version_id = agg.low_version_id
  AND pair_aggregates.high_version_id = agg.high_version_id;
