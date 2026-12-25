import {DatabaseSync} from 'node:sqlite';

import * as ratings from '../server/ratings';

export type PokemonColor = 'green' | 'yellow' | 'red' | 'fainted';

export interface PokemonHealth {
  percent: number;
  color: PokemonColor;
}

export interface WinHistoryPoint {
  turn: number;
  p1?: number;
  p2?: number;
  p1Depth?: number;
  p2Depth?: number;
  p1Nodes?: number;
  p2Nodes?: number;
  p1Nps?: number;
  p2Nps?: number;
}

export function serializePokemonHealth(
  pokemon: readonly PokemonHealth[] | undefined
): string | null {
  return pokemon && pokemon.length > 0 ? JSON.stringify(pokemon) : null;
}

export function parsePokemonHealthJson(raw: unknown): PokemonHealth[] | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  const parsed = JSON.parse(raw) as PokemonHealth[];
  return parsed.length > 0 ? parsed : undefined;
}

export function serializeWinHistory(
  history: readonly WinHistoryPoint[] | undefined
): string | null {
  return history && history.length > 0 ? JSON.stringify(history) : null;
}

export function parseWinHistoryJson(raw: unknown): WinHistoryPoint[] | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  const parsed = JSON.parse(raw) as WinHistoryPoint[];
  return parsed.length > 0 ? parsed : undefined;
}

export interface MatchGameSideStats {
  initMillis: number;
  teamPreviewMillis?: number;
  meanTurnMillis: number;
  bankSeconds: number;
  peakRam: number;
  cpuCores?: number;
  gpuPercent?: number;
  pokemon?: PokemonHealth[];
}

export interface MatchGameSideInput {
  peakRam: number;
  bankSeconds: number;
  meanTurnMillis: number;
  initMillis?: number;
  teamPreviewMillis?: number;
  cpuCores?: number;
  gpuPercent?: number;
  pokemon?: PokemonHealth[];
}

export interface MatchGameRow {
  matchId: string;
  gameNumber: number;
  seed: string;
  outcome: ratings.GameOutcome;
  turns: number;
  endReason: string;
  durationMillis?: number;
  p1: MatchGameSideStats;
  p2: MatchGameSideStats;
  winHistory?: WinHistoryPoint[];
}

export interface MatchGameInput {
  gameNumber?: number;
  seed?: string;
  outcome: ratings.GameOutcome;
  turns: number;
  endReason: string;
  durationMillis?: number;
  p1: MatchGameSideInput;
  p2: MatchGameSideInput;
  winHistory?: WinHistoryPoint[];
}

function positiveMetric(v: number | null | undefined): number | undefined {
  return v !== null && v !== undefined && Number.isFinite(v) && v > 0 ? v : undefined;
}

export function mapMatchGameRow(
  r: Record<string, unknown>,
  opts?: {includeWinHistory?: boolean; includePokemon?: boolean; roundTelemetry?: boolean}
): MatchGameRow {
  const includeWinHistory = opts?.includeWinHistory !== false;
  const includePokemon = opts?.includePokemon !== false;
  const roundTelemetry = opts?.roundTelemetry !== false;
  const readSide = (side: 'p1' | 'p2'): MatchGameSideStats => {
    const teamPreviewMillis = (r[`${side}_team_preview_millis`] as number | null) ?? undefined;
    const rawCpu = positiveMetric(r[`${side}_cpu_cores`] as number | null);
    const rawGpu = positiveMetric(r[`${side}_gpu_percent`] as number | null);
    const pokemon = includePokemon ? parsePokemonHealthJson(r[`${side}_pokemon`]) : undefined;
    return {
      initMillis: r[`${side}_init_millis`] as number,
      ...(teamPreviewMillis !== undefined ? {teamPreviewMillis} : {}),
      meanTurnMillis: r[`${side}_mean_turn_millis`] as number,
      bankSeconds: r[`${side}_bank_seconds`] as number,
      peakRam: r[`${side}_peak_ram`] as number,
      ...(rawCpu !== undefined
        ? {cpuCores: roundTelemetry ? Math.round(rawCpu * 10) / 10 : rawCpu}
        : {}),
      ...(rawGpu !== undefined
        ? {gpuPercent: roundTelemetry ? Math.round(rawGpu * 10) / 10 : rawGpu}
        : {}),
      ...(pokemon !== undefined ? {pokemon} : {}),
    };
  };
  const durationMillis = (r.duration_millis as number | null) ?? undefined;
  const winHistory = includeWinHistory ? parseWinHistoryJson(r.win_history) : undefined;
  return {
    matchId: r.match_id as string,
    gameNumber: r.game_number as number,
    seed: r.seed as string,
    outcome: r.outcome as ratings.GameOutcome,
    turns: r.turns as number,
    endReason: r.end_reason as string,
    ...(durationMillis !== undefined ? {durationMillis} : {}),
    p1: readSide('p1'),
    p2: readSide('p2'),
    ...(winHistory !== undefined ? {winHistory} : {}),
  };
}

export function insertMatchGames(
  db: DatabaseSync,
  matchId: string,
  defaultSeed: string,
  games: readonly MatchGameInput[]
) {
  const insert = db.prepare(`
    INSERT INTO match_games (
      match_id, game_number, seed, outcome, turns, end_reason,
      p1_peak_ram, p2_peak_ram, p1_bank_seconds, p2_bank_seconds,
      p1_init_millis, p2_init_millis,
      p1_team_preview_millis, p2_team_preview_millis,
      p1_mean_turn_millis, p2_mean_turn_millis,
      p1_cpu_cores, p2_cpu_cores,
      p1_gpu_percent, p2_gpu_percent,
      p1_pokemon, p2_pokemon, win_history, duration_millis
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (let i = 0; i < games.length; i++) {
    const g = games[i];
    const gameNumber = g.gameNumber ?? i + 1;
    insert.run(
      matchId,
      gameNumber,
      g.seed ?? defaultSeed,
      g.outcome,
      g.turns,
      g.endReason,
      g.p1.peakRam,
      g.p2.peakRam,
      g.p1.bankSeconds,
      g.p2.bankSeconds,
      g.p1.initMillis ?? 0,
      g.p2.initMillis ?? 0,
      g.p1.teamPreviewMillis ?? null,
      g.p2.teamPreviewMillis ?? null,
      g.p1.meanTurnMillis,
      g.p2.meanTurnMillis,
      positiveMetric(g.p1.cpuCores) ?? null,
      positiveMetric(g.p2.cpuCores) ?? null,
      positiveMetric(g.p1.gpuPercent) ?? null,
      positiveMetric(g.p2.gpuPercent) ?? null,
      serializePokemonHealth(g.p1.pokemon),
      serializePokemonHealth(g.p2.pokemon),
      serializeWinHistory(g.winHistory),
      g.durationMillis ?? null
    );
  }
}

export function getMatchGamesForMatches(
  db: DatabaseSync,
  matchIds: readonly string[],
  opts?: {includeWinHistory?: boolean; includePokemon?: boolean; roundTelemetry?: boolean}
): Map<string, MatchGameRow[]> {
  const byMatch = new Map<string, MatchGameRow[]>();
  if (matchIds.length === 0) return byMatch;
  const winCol = opts?.includeWinHistory === false ? '' : ', win_history';
  const pokemonCols = opts?.includePokemon === false ? '' : ', p1_pokemon, p2_pokemon';

  for (let start = 0; start < matchIds.length; start += 500) {
    const chunk = matchIds.slice(start, start + 500);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db.prepare(`
      SELECT
        match_id, game_number, seed, outcome, turns, end_reason,
        p1_peak_ram, p2_peak_ram, p1_bank_seconds, p2_bank_seconds,
        p1_init_millis, p2_init_millis,
        p1_team_preview_millis, p2_team_preview_millis,
        p1_mean_turn_millis, p2_mean_turn_millis,
        p1_cpu_cores, p2_cpu_cores,
        p1_gpu_percent, p2_gpu_percent,
        duration_millis${pokemonCols}${winCol}
      FROM match_games
      WHERE match_id IN (${placeholders})
      ORDER BY match_id ASC, game_number ASC
    `).all(...chunk) as Array<Record<string, unknown>>;
    for (const r of rows) {
      const mapped = mapMatchGameRow(r, opts);
      const list = byMatch.get(mapped.matchId);
      if (list) list.push(mapped);
      else byMatch.set(mapped.matchId, [mapped]);
    }
  }
  return byMatch;
}
