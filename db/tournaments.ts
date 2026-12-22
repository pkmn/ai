import {DatabaseSync} from 'node:sqlite';

import * as ratings from '../server/ratings';
import {toID} from '../static/util';

import {TeamMode} from './ladders';
import type {TransactionRunner} from './ops/sqlite';

export type TournamentStatus = 'scheduled' | 'running' | 'completed';

export function getTournamentBestOf(
  format: string,
  rulesOrJson: readonly string[] | string = []
): number {
  const [baseFormat, inlineRaw] = format.split('@@@');
  const baseMatch = /bo(\d+)$/.exec(toID(baseFormat));
  if (baseMatch) {
    const n = Number(baseMatch[1]);
    if (Number.isInteger(n) && n >= 1) return n;
  }
  const inlineRules = inlineRaw ? inlineRaw.split(',') : [];
  let rules: readonly string[] = [];
  if (typeof rulesOrJson === 'string') {
    try {
      const parsed = JSON.parse(rulesOrJson) as unknown;
      if (Array.isArray(parsed)) rules = parsed.map(String);
    } catch {}
  } else {
    rules = rulesOrJson;
  }
  for (const r of [...inlineRules, ...rules]) {
    if (r.trim().startsWith('!')) continue;
    const m = /^(?:bestof|bo)(\d+)$/.exec(toID(r));
    if (m) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n >= 1) return n;
    }
  }
  return 1;
}

// Entries close at 00:00:00 UTC strictly before `startsAt`
// (e.g. 2026-11-15T18:00:00Z -> 2026-11-15T00:00:00Z;
//       2026-11-15T00:00:00Z -> 2026-11-14T00:00:00Z).
export function getTournamentClosesAt(startsAt: number): number {
  return Math.floor((startsAt - 1) / 86400) * 86400;
}

export interface TournamentRow {
  id: string;
  name: string;
  format: string;
  version: string;
  team?: TeamMode;
  rules: string[];
  bestOf: number;
  gamesPerMatchup: number;
  batchSize: number;
  superfinalPoints?: number;
  maxEntrants?: number;
  parallelTables: number;
  hardware: string;
  status: TournamentStatus;
  startsAt: number;
  completedAt?: number;
}

export interface UpsertTournamentInput {
  id: string;
  name: string;
  format: string;
  version: string;
  team?: TeamMode;
  rulesJson?: string;
  gamesPerMatchup: number;
  batchSize?: number;
  superfinalPoints?: number;
  maxEntrants?: number;
  parallelTables: number;
  hardware: string;
  status?: TournamentStatus;
  startsAt: number;
  completedAt?: number;
}

interface RawTournamentRow {
  id: string;
  name: string;
  format: string;
  version: string;
  team: TeamMode | null;
  rules_json: string;
  games_per_matchup: number;
  batch_size: number;
  superfinal_points: number | null;
  max_entrants: number | null;
  parallel_tables: number;
  hardware: string;
  status: TournamentStatus;
  starts_at: number;
  completed_at: number | null;
}

function mapTournamentRow(raw: RawTournamentRow): TournamentRow {
  const rules = JSON.parse(raw.rules_json || '[]') as string[];
  return {
    id: raw.id,
    name: raw.name,
    format: raw.format,
    version: raw.version,
    team: raw.team ?? undefined,
    rules,
    bestOf: getTournamentBestOf(raw.format, rules),
    gamesPerMatchup: raw.games_per_matchup,
    batchSize: raw.batch_size,
    superfinalPoints: raw.superfinal_points ?? undefined,
    maxEntrants: raw.max_entrants ?? undefined,
    parallelTables: raw.parallel_tables,
    hardware: raw.hardware,
    status: raw.status,
    startsAt: raw.starts_at,
    completedAt: raw.completed_at ?? undefined,
  };
}

export function upsertTournament(db: DatabaseSync, input: UpsertTournamentInput) {
  const version = input.version.trim();
  if (!version) {
    throw new Error(`Tournament "${input.id}" must specify a @pkmn/sim version`);
  }
  db.prepare(`
    INSERT INTO tournaments (
      id, name, format, version, team, rules_json, games_per_matchup,
      batch_size, superfinal_points, max_entrants, parallel_tables, hardware,
      status, starts_at, completed_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      format = excluded.format,
      version = excluded.version,
      team = excluded.team,
      rules_json = excluded.rules_json,
      games_per_matchup = excluded.games_per_matchup,
      batch_size = excluded.batch_size,
      superfinal_points = excluded.superfinal_points,
      max_entrants = excluded.max_entrants,
      parallel_tables = excluded.parallel_tables,
      hardware = excluded.hardware,
      status = excluded.status,
      starts_at = excluded.starts_at,
      completed_at = excluded.completed_at
  `).run(
    input.id,
    input.name,
    input.format,
    version,
    input.team ?? null,
    input.rulesJson ?? '[]',
    input.gamesPerMatchup,
    input.batchSize ?? 10,
    input.superfinalPoints ?? null,
    input.maxEntrants ?? null,
    input.parallelTables,
    input.hardware,
    input.status ?? 'scheduled',
    input.startsAt,
    input.completedAt ?? null
  );
}

export function getTournaments(db: DatabaseSync): TournamentRow[] {
  const rows = db.prepare(`
    SELECT *
    FROM tournaments
    ORDER BY
      CASE status
        WHEN 'running' THEN 0
        WHEN 'completed' THEN 1
        ELSE 2
      END ASC,
      starts_at DESC,
      id ASC
  `).all() as unknown as RawTournamentRow[];
  return rows.map(mapTournamentRow);
}

export function getTournament(db: DatabaseSync, id: string): TournamentRow | undefined {
  const raw = db.prepare('SELECT * FROM tournaments WHERE id = ?')
    .get(id) as unknown as RawTournamentRow | undefined;
  return raw ? mapTournamentRow(raw) : undefined;
}

export function getRunningTournament(db: DatabaseSync): TournamentRow | undefined {
  const raw = db.prepare(`
    SELECT *
    FROM tournaments
    WHERE status = 'running'
    ORDER BY starts_at DESC, id ASC
    LIMIT 1
  `).get() as unknown as RawTournamentRow | undefined;
  return raw ? mapTournamentRow(raw) : undefined;
}

export function getScheduledTournaments(db: DatabaseSync): TournamentRow[] {
  const rows = db.prepare(`
    SELECT *
    FROM tournaments
    WHERE status = 'scheduled'
    ORDER BY starts_at ASC, id ASC
  `).all() as unknown as RawTournamentRow[];
  return rows.map(mapTournamentRow);
}

// Re-assigns 1-based tournament seeds ordered by pre-tournament ladder Elo on the matching format
// (preferring non-provisional entries over provisional ones, and falling back to registration order
// when an entrant has not played that format on the continuous ladder).
export function seedTournamentEntrants(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  tournamentId: string
): number {
  return inTransaction(() => {
    const tournament = getTournament(db, tournamentId);
    if (!tournament) {
      throw new Error(`Unknown tournament '${tournamentId}'`);
    }
    if (tournament.status !== 'scheduled') {
      throw new Error(
        `Cannot re-seed entrants for tournament '${tournamentId}' in status '${tournament.status}'`
      );
    }
    const baseFormat = toID(tournament.format.split('@@@')[0]);
    const ladderFormat = baseFormat.replace(/bo\d+$/, '') || baseFormat;
    const rows = db.prepare(`
      SELECT
        te.version_id,
        te.seed,
        (
          SELECT MAX(le.elo)
          FROM ladder_entries le
          JOIN agent_versions av ON av.id = le.version_id
          JOIN ladders l ON l.id = le.ladder_id
          WHERE av.agent_id = te.agent_id
            AND l.format IN (?, ?)
            AND le.role IN ('champion', 'challenger')
            AND (le.ranked_at IS NOT NULL OR le.se <= ?)
        ) AS ranked_elo,
        (
          SELECT MAX(le.elo)
          FROM ladder_entries le
          JOIN agent_versions av ON av.id = le.version_id
          JOIN ladders l ON l.id = le.ladder_id
          WHERE av.agent_id = te.agent_id
            AND l.format IN (?, ?)
            AND le.role IN ('champion', 'challenger')
        ) AS any_elo
      FROM tournament_entrants te
      WHERE te.tournament_id = ?
      ORDER BY
        CASE
          WHEN ranked_elo IS NOT NULL THEN 0
          WHEN any_elo IS NOT NULL THEN 1
          ELSE 2
        END ASC,
        COALESCE(ranked_elo, any_elo) DESC,
        te.seed ASC,
        te.version_id ASC
    `).all(
      baseFormat,
      ladderFormat,
      ratings.RANKED_MAX_SE,
      baseFormat,
      ladderFormat,
      tournamentId
    ) as Array<{version_id: number}>;

    const update = db.prepare(
      'UPDATE tournament_entrants SET seed = ? WHERE tournament_id = ? AND version_id = ?'
    );
    rows.forEach((row, idx) => {
      update.run(idx + 1, tournamentId, row.version_id);
    });
    return rows.length;
  });
}
