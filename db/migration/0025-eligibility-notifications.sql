-- Add per-(agent, ladder) upload-eligibility DM tracking and backfill currently eligible open
-- ladders so enabling eligibility DMs does not retroactively alert existing competitors.
CREATE TABLE IF NOT EXISTS eligibility_notifications (
  agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  ladder_id TEXT NOT NULL REFERENCES ladders(id) ON DELETE CASCADE,
  after_version_id INTEGER NOT NULL DEFAULT 0 CHECK (after_version_id >= 0),
  notified_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, ladder_id)
);

INSERT OR IGNORE INTO eligibility_notifications (
  agent_id,
  ladder_id,
  after_version_id,
  notified_at
)
SELECT
  a.id,
  l.id,
  COALESCE((
    SELECT av.id
    FROM ladder_entries le
    JOIN agent_versions av ON av.id = le.version_id
    WHERE le.ladder_id = l.id
      AND av.agent_id = a.id
      AND (
        av.smoke_status = 'passed'
        OR (av.smoke_status = 'quarantined' AND av.activated_at IS NOT NULL)
      )
    ORDER BY COALESCE(av.activated_at, av.submitted_at) DESC, av.id DESC
    LIMIT 1
  ), 0),
  CAST(strftime('%s', 'now') AS INTEGER)
FROM agents a
JOIN agent_ladders al ON al.agent_id = a.id
JOIN ladders l ON l.slot = al.slot
WHERE a.status = 'qualified'
  AND l.status IN ('upcoming', 'active')
  AND NOT EXISTS (
    SELECT 1 FROM developers d
    WHERE d.agent_id = a.id AND d.smogon_standing = 'bad'
  )
  AND NOT (
    l.status != 'upcoming' AND EXISTS (
      SELECT 1
      FROM ladder_entries le
      JOIN agent_versions av ON av.id = le.version_id
      WHERE le.ladder_id = l.id
        AND av.agent_id = a.id
        AND le.role IN ('champion', 'challenger')
        AND le.ranked_at IS NULL
        AND le.se > 30.0
    )
  )
  AND NOT EXISTS (
    SELECT 1
    FROM ladder_entries le
    JOIN agent_versions av ON av.id = le.version_id
    WHERE le.ladder_id = l.id
      AND av.agent_id = a.id
      AND (
        av.smoke_status = 'passed'
        OR (av.smoke_status = 'quarantined' AND av.activated_at IS NOT NULL)
      )
      AND COALESCE(av.activated_at, av.submitted_at) > MAX(
        CAST(strftime('%s', 'now') AS INTEGER) - 1209600,
        COALESCE(a.cooldown_refunded_at, 0)
      )
  );
