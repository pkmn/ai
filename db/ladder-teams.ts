import {DatabaseSync} from 'node:sqlite';

export function countLadderTeams(db: DatabaseSync, ladderId: string): number {
  const row = db.prepare(
    'SELECT COUNT(*) AS cnt FROM ladder_teams WHERE ladder_id = ?'
  ).get(ladderId) as {cnt: number};
  return row.cnt;
}

export function hasLadderTeams(db: DatabaseSync, ladderId: string): boolean {
  return countLadderTeams(db, ladderId) >= 2;
}

export function getLadderTeams(db: DatabaseSync, ladderId: string): string[] {
  const rows = db.prepare(
    'SELECT packed_team FROM ladder_teams WHERE ladder_id = ? ORDER BY team_index ASC'
  ).all(ladderId) as Array<{packed_team: string}>;
  return rows.map(r => r.packed_team);
}
