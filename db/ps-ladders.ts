import {DatabaseSync} from 'node:sqlite';

export interface Snapshot {
  rank: number;
  format: string;
  elo: number;
  rpr: number;
  rprd: number;
  gxe: number;
  username: string;
  fetchedAt: number;
}

export interface Row extends Snapshot {
  ladderId: string;
}

interface RawRow {
  ladder_id: string;
  rank: number;
  format: string;
  elo: number;
  rpr: number;
  rprd: number;
  gxe: number;
  username: string;
  fetched_at: number;
}

function toRow(r: RawRow): Row {
  return {
    ladderId: r.ladder_id,
    rank: r.rank,
    format: r.format,
    elo: r.elo,
    rpr: r.rpr,
    rprd: r.rprd,
    gxe: r.gxe,
    username: r.username,
    fetchedAt: r.fetched_at,
  };
}

export function get(db: DatabaseSync, ladderId: string): Row[] {
  const rows = db.prepare(
    'SELECT ladder_id, rank, format, elo, rpr, rprd, gxe, username, fetched_at ' +
    'FROM ps_ladders WHERE ladder_id = ? ORDER BY rank ASC'
  ).all(ladderId) as unknown as RawRow[];
  return rows.map(toRow);
}

export function getAll(db: DatabaseSync): Row[] {
  const rows = db.prepare(
    'SELECT ladder_id, rank, format, elo, rpr, rprd, gxe, username, fetched_at ' +
    'FROM ps_ladders ORDER BY ladder_id ASC, rank ASC'
  ).all() as unknown as RawRow[];
  return rows.map(toRow);
}

export function upsert(db: DatabaseSync, input: Row): void {
  db.prepare(`
    INSERT INTO ps_ladders (ladder_id, rank, format, elo, rpr, rprd, gxe, username, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ladder_id, rank) DO UPDATE SET
      format = excluded.format,
      elo = excluded.elo,
      rpr = excluded.rpr,
      rprd = excluded.rprd,
      gxe = excluded.gxe,
      username = excluded.username,
      fetched_at = excluded.fetched_at
  `).run(
    input.ladderId,
    input.rank,
    input.format,
    input.elo,
    input.rpr,
    input.rprd,
    input.gxe,
    input.username,
    input.fetchedAt
  );
}

export function replace(db: DatabaseSync, ladderId: string, rows: readonly Snapshot[]): void {
  db.prepare('DELETE FROM ps_ladders WHERE ladder_id = ?').run(ladderId);
  const insert = db.prepare(`
    INSERT INTO ps_ladders (ladder_id, rank, format, elo, rpr, rprd, gxe, username, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of rows) {
    insert.run(
      ladderId,
      row.rank,
      row.format,
      row.elo,
      row.rpr,
      row.rprd,
      row.gxe,
      row.username,
      row.fetchedAt
    );
  }
}
