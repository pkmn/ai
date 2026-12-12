import {DatabaseSync} from 'node:sqlite';

export interface PsLadderRow {
  ladderId: string;
  format: string;
  elo: number;
  rpr: number;
  rprd: number;
  gxe: number;
  username: string;
  fetchedAt: number;
}

export type UpsertPsLadderInput = PsLadderRow;

interface RawPsLadderRow {
  ladder_id: string;
  format: string;
  elo: number;
  rpr: number;
  rprd: number;
  gxe: number;
  username: string;
  fetched_at: number;
}

function toPsLadderRow(r: RawPsLadderRow): PsLadderRow {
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

export function getPsLadder(db: DatabaseSync, ladderId: string): PsLadderRow | undefined {
  const row = db.prepare(
    'SELECT ladder_id, format, elo, rpr, rprd, gxe, username, fetched_at ' +
    'FROM ps_ladders WHERE ladder_id = ?'
  ).get(ladderId) as RawPsLadderRow | undefined;
  return row ? toPsLadderRow(row) : undefined;
}

export function getAllPsLadders(db: DatabaseSync): PsLadderRow[] {
  const rows = db.prepare(
    'SELECT ladder_id, format, elo, rpr, rprd, gxe, username, fetched_at ' +
    'FROM ps_ladders ORDER BY ladder_id ASC'
  ).all() as unknown as RawPsLadderRow[];
  return rows.map(toPsLadderRow);
}

export function upsertPsLadder(db: DatabaseSync, input: UpsertPsLadderInput): void {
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
