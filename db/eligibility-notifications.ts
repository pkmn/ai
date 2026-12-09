import {DatabaseSync} from 'node:sqlite';

import {TransactionRunner} from './index';

export interface Target {
  ladderId: string;
  afterVersionId: number;
}

export function getLatestActivatedVersionId(
  db: DatabaseSync,
  agentId: number,
  ladderId: string
): number {
  const row = db.prepare(`
    SELECT av.id
    FROM ladder_entries le
    JOIN agent_versions av ON av.id = le.version_id
    WHERE le.ladder_id = ?
      AND av.agent_id = ?
      AND (
        av.smoke_status = 'passed'
        OR (av.smoke_status = 'quarantined' AND av.activated_at IS NOT NULL)
      )
    ORDER BY
      MAX(
        COALESCE(av.activated_at, av.submitted_at),
        COALESCE(
          (
            SELECT MAX(e.at)
            FROM ladder_entry_events e
            WHERE e.ladder_id = le.ladder_id
              AND e.version_id = le.version_id
              AND e.event = 'reactivated'
          ),
          0
        )
      ) DESC,
      av.id DESC
    LIMIT 1
  `).get(ladderId, agentId) as {id: number} | undefined;
  return row?.id ?? 0;
}

export function getAllLatestActivatedVersionIds(db: DatabaseSync): Map<string, number> {
  const rows = db.prepare(`
    SELECT agent_id, ladder_id, id
    FROM (
      SELECT av.agent_id,
             le.ladder_id,
             av.id,
             ROW_NUMBER() OVER (
               PARTITION BY av.agent_id, le.ladder_id
               ORDER BY
                 MAX(
                   COALESCE(av.activated_at, av.submitted_at),
                   COALESCE(
                     (
                       SELECT MAX(e.at)
                       FROM ladder_entry_events e
                       WHERE e.ladder_id = le.ladder_id
                         AND e.version_id = le.version_id
                         AND e.event = 'reactivated'
                     ),
                     0
                   )
                 ) DESC,
                 av.id DESC
             ) AS rn
      FROM ladder_entries le
      JOIN agent_versions av ON av.id = le.version_id
      WHERE av.smoke_status = 'passed'
         OR (av.smoke_status = 'quarantined' AND av.activated_at IS NOT NULL)
    )
    WHERE rn = 1
  `).all() as Array<{agent_id: number; ladder_id: string; id: number}>;
  return new Map(rows.map(r => [`${r.agent_id}:${r.ladder_id}`, r.id]));
}

export function clearForAgentLadder(db: DatabaseSync, agentId: number, ladderId: string) {
  db.prepare(
    'DELETE FROM eligibility_notifications WHERE agent_id = ? AND ladder_id = ?'
  ).run(agentId, ladderId);
}

export function getAllRecorded(db: DatabaseSync): Map<number, Map<string, number>> {
  const rows = db.prepare(`
    SELECT agent_id, ladder_id, after_version_id
    FROM eligibility_notifications
  `).all() as Array<{agent_id: number; ladder_id: string; after_version_id: number}>;
  const byAgent = new Map<number, Map<string, number>>();
  for (const r of rows) {
    let agentMap = byAgent.get(r.agent_id);
    if (!agentMap) {
      agentMap = new Map();
      byAgent.set(r.agent_id, agentMap);
    }
    agentMap.set(r.ladder_id, r.after_version_id);
  }
  return byAgent;
}

function upsertTargets(
  db: DatabaseSync,
  agentId: number,
  targets: readonly Target[],
  now = Math.floor(Date.now() / 1000)
) {
  if (!targets.length) return;
  const stmt = db.prepare(`
    INSERT INTO eligibility_notifications (agent_id, ladder_id, after_version_id, notified_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(agent_id, ladder_id) DO UPDATE SET
      after_version_id = excluded.after_version_id,
      notified_at = excluded.notified_at
  `);
  for (const target of targets) {
    stmt.run(agentId, target.ladderId, target.afterVersionId, now);
  }
}

export function markNotified(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  agentId: number,
  targets: readonly Target[],
  now = Math.floor(Date.now() / 1000)
) {
  if (!targets.length) return;
  inTransaction(() => {
    upsertTargets(db, agentId, targets, now);
  });
}

// Records current eligibility markers inside an active transaction when a developer submits to
// ladders before the 60s Discord sync runs, preventing a spurious eligibility DM if that
// submission fails or is discarded during diagnostic testing.
export function markCurrentLaddersNotified(
  db: DatabaseSync,
  agentId: number,
  ladderIds: readonly string[],
  now = Math.floor(Date.now() / 1000)
) {
  if (!ladderIds.length) return;
  const targets: Target[] = ladderIds.map(ladderId => ({
    ladderId,
    afterVersionId: getLatestActivatedVersionId(db, agentId, ladderId),
  }));
  upsertTargets(db, agentId, targets, now);
}
