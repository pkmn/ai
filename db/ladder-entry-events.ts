import {DatabaseSync} from 'node:sqlite';

export type LadderEntryEventType =
  'activated' | 'reactivated' | 'restored' | 'retired' | 'quarantined';

export interface LadderEntryEventRow {
  id: number;
  ladderId: string;
  versionId: number;
  event: LadderEntryEventType;
  at: number;
}

export function recordLadderEntryEvent(
  db: DatabaseSync,
  ladderId: string,
  versionId: number,
  event: LadderEntryEventType,
  at: number
) {
  db.prepare(`
    INSERT INTO ladder_entry_events (ladder_id, version_id, event, at)
    VALUES (?, ?, ?, ?)
  `).run(ladderId, versionId, event, at);
}

export function getLadderEntryEvents(
  db: DatabaseSync,
  ladderId: string
): LadderEntryEventRow[] {
  const rows = db.prepare(`
    SELECT id, ladder_id, version_id, event, at
    FROM ladder_entry_events
    WHERE ladder_id = ?
    ORDER BY at ASC, id ASC
  `).all(ladderId) as Array<{
    id: number;
    ladder_id: string;
    version_id: number;
    event: LadderEntryEventType;
    at: number;
  }>;
  return rows.map(r => ({
    id: r.id,
    ladderId: r.ladder_id,
    versionId: r.version_id,
    event: r.event,
    at: r.at,
  }));
}
