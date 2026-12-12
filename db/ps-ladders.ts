import {DatabaseSync} from 'node:sqlite';

export interface Row {
  ladderId: string;
  format: string;
  elo: number;
  rpr: number;
  rprd: number;
  gxe: number;
  username: string;
  fetchedAt: number;
}

interface RawRow {
  ladder_id: string;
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
    format: r.format,
    elo: r.elo,
    rpr: r.rpr,
    rprd: r.rprd,
    gxe: r.gxe,
    username: r.username,
    fetchedAt: r.fetched_at,
  };
}

export function get(db: DatabaseSync, ladderId: string): Row | undefined {
  const row = db.prepare(
    'SELECT ladder_id, format, elo, rpr, rprd, gxe, username, fetched_at ' +
    'FROM ps_ladders WHERE ladder_id = ?'
  ).get(ladderId) as RawRow | undefined;
  return row ? toRow(row) : undefined;
}

export function getAll(db: DatabaseSync): Row[] {
  const rows = db.prepare(
    'SELECT ladder_id, format, elo, rpr, rprd, gxe, username, fetched_at ' +
    'FROM ps_ladders ORDER BY ladder_id ASC'
  ).all() as unknown as RawRow[];
  return rows.map(toRow);
}

export function upsert(db: DatabaseSync, input: Row): void {
  db.prepare(`
    INSERT INTO ps_ladders (ladder_id, format, elo, rpr, rprd, gxe, username, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ladder_id) DO UPDATE SET
      format = excluded.format,
      elo = excluded.elo,
      rpr = excluded.rpr,
      rprd = excluded.rprd,
      gxe = excluded.gxe,
      username = excluded.username,
      fetched_at = excluded.fetched_at
  `).run(
    input.ladderId,
    input.format,
    input.elo,
    input.rpr,
    input.rprd,
    input.gxe,
    input.username,
    input.fetchedAt
  );
}
