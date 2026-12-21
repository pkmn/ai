import {DatabaseSync} from 'node:sqlite';

import {SIM_VERSION, TeamMode} from '../../db/ladders';
import {
  PokemonHealth,
  WinHistoryPoint,
  parsePokemonHealthJson,
  parseWinHistoryJson,
  serializePokemonHealth,
  serializeWinHistory,
} from '../../db/matches';
import {GameOutcome} from '../../server/ratings';

import {ExecutionMode} from './local-agents';

export type CheckpointStatus = 'in-progress' | 'g1-complete' | 'complete' | 'aborted';
export type {GameOutcome, TeamMode};

export interface CheckpointPlayer {
  versionId: number;
  agentId: number;
  slug: string;
  name: string;
  version: string;
  mode: ExecutionMode;
  target: string;
  teamPacked: string;
  teamLabel?: string;
}

export interface CheckpointProtocolErrors {
  invalidCantMove: number;
  invalidCantSwitch: number;
  invalidTarget: number;
  invalidOther: number;
  unavailableChoices: number;
}

export interface CheckpointGameStats {
  bankSeconds: number;
  ram: number;
  initMillis?: number;
  teamPreviewMillis?: number;
  turnMillis: number;
  cpuCores?: number;
  gpuPercent?: number;
  errors?: CheckpointProtocolErrors;
  pokemon?: PokemonHealth[];
}

export interface CheckpointGame1 {
  outcome: GameOutcome;
  turns: number;
  endReason: string;
  durationMillis?: number;
  p1: CheckpointGameStats;
  p2: CheckpointGameStats;
  winHistory?: WinHistoryPoint[];
  completedAt?: number;
}

export interface LocalMatchCheckpoint {
  id: string;
  ladderId: string;
  format: string;
  version: string;
  teamMode: TeamMode;
  seed: string;
  p1: CheckpointPlayer;
  p2: CheckpointPlayer;
  status: CheckpointStatus;
  g1?: CheckpointGame1;
  startedAt: number;
  completedAt?: number;
}

export interface CreateMatchCheckpointInput {
  id: string;
  ladderId: string;
  format: string;
  version?: string;
  teamMode: TeamMode;
  seed: string;
  p1: CheckpointPlayer;
  p2: CheckpointPlayer;
  startedAt?: number;
}

export interface CompleteGame1Input {
  id: string;
  outcome: GameOutcome;
  turns: number;
  endReason: string;
  durationMillis?: number;
  p1: CheckpointGameStats;
  p2: CheckpointGameStats;
  winHistory?: WinHistoryPoint[];
  completedAt?: number;
}

interface RawLocalMatchRow {
  id: string;
  ladder_id: string;
  format: string;
  team_mode: TeamMode;
  p1_version_id: number;
  p1_agent_id: number;
  p1_slug: string;
  p1_name: string;
  p1_version: string;
  p1_mode: ExecutionMode;
  p1_target: string;
  p2_version_id: number;
  p2_agent_id: number;
  p2_slug: string;
  p2_name: string;
  p2_version: string;
  p2_mode: ExecutionMode;
  p2_target: string;
  seed: string;
  p1_team_packed: string;
  p2_team_packed: string;
  p1_team_label: string | null;
  p2_team_label: string | null;
  status: CheckpointStatus;
  g1_outcome: GameOutcome | null;
  g1_turns: number | null;
  g1_end_reason: string | null;
  g1_p1_bank_seconds: number | null;
  g1_p2_bank_seconds: number | null;
  g1_p1_ram: number | null;
  g1_p2_ram: number | null;
  g1_p1_turn_millis: number | null;
  g1_p2_turn_millis: number | null;
  started_at: number;
  g1_completed_at: number | null;
  completed_at: number | null;
  version: string;
  g1_p1_init_millis: number | null;
  g1_p2_init_millis: number | null;
  g1_p1_team_preview_millis: number | null;
  g1_p2_team_preview_millis: number | null;
  g1_p1_pokemon: string | null;
  g1_p2_pokemon: string | null;
  g1_win_history: string | null;
  g1_duration_millis: number | null;
  g1_p1_cpu_cores: number | null;
  g1_p2_cpu_cores: number | null;
  g1_p1_gpu_percent: number | null;
  g1_p2_gpu_percent: number | null;
  g1_p1_errors_json: string | null;
  g1_p2_errors_json: string | null;
}

function parseErrorsJson(raw: string | null): CheckpointProtocolErrors | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<CheckpointProtocolErrors>;
    if (!parsed || typeof parsed !== 'object') return undefined;
    return {
      invalidCantMove: Number(parsed.invalidCantMove) || 0,
      invalidCantSwitch: Number(parsed.invalidCantSwitch) || 0,
      invalidTarget: Number(parsed.invalidTarget) || 0,
      invalidOther: Number(parsed.invalidOther) || 0,
      unavailableChoices: Number(parsed.unavailableChoices) || 0,
    };
  } catch {
    return undefined;
  }
}

function serializeErrorsJson(errors?: CheckpointProtocolErrors): string | null {
  if (!errors) return null;
  if (
    errors.invalidCantMove === 0 &&
    errors.invalidCantSwitch === 0 &&
    errors.invalidTarget === 0 &&
    errors.invalidOther === 0 &&
    errors.unavailableChoices === 0
  ) {
    return null;
  }
  return JSON.stringify(errors);
}

function mapLocalMatchRow(raw: RawLocalMatchRow): LocalMatchCheckpoint {
  const hasG1 = raw.g1_outcome !== null;
  const g1P1Pokemon = parsePokemonHealthJson(raw.g1_p1_pokemon);
  const g1P2Pokemon = parsePokemonHealthJson(raw.g1_p2_pokemon);
  const g1WinHistory = parseWinHistoryJson(raw.g1_win_history);
  return {
    id: raw.id,
    ladderId: raw.ladder_id,
    format: raw.format,
    version: raw.version,
    teamMode: raw.team_mode,
    seed: raw.seed,
    p1: {
      versionId: raw.p1_version_id,
      agentId: raw.p1_agent_id,
      slug: raw.p1_slug,
      name: raw.p1_name,
      version: raw.p1_version,
      mode: raw.p1_mode,
      target: raw.p1_target,
      teamPacked: raw.p1_team_packed,
      teamLabel: raw.p1_team_label ?? undefined,
    },
    p2: {
      versionId: raw.p2_version_id,
      agentId: raw.p2_agent_id,
      slug: raw.p2_slug,
      name: raw.p2_name,
      version: raw.p2_version,
      mode: raw.p2_mode,
      target: raw.p2_target,
      teamPacked: raw.p2_team_packed,
      teamLabel: raw.p2_team_label ?? undefined,
    },
    status: raw.status,
    ...(hasG1
      ? {
        g1: {
          outcome: raw.g1_outcome!,
          turns: raw.g1_turns!,
          endReason: raw.g1_end_reason!,
          ...(raw.g1_duration_millis !== null ? {durationMillis: raw.g1_duration_millis} : {}),
          p1: {
            bankSeconds: raw.g1_p1_bank_seconds!,
            ram: raw.g1_p1_ram!,
            initMillis: raw.g1_p1_init_millis ?? undefined,
            teamPreviewMillis: raw.g1_p1_team_preview_millis ?? undefined,
            turnMillis: raw.g1_p1_turn_millis!,
            ...(raw.g1_p1_cpu_cores !== null ? {cpuCores: raw.g1_p1_cpu_cores} : {}),
            ...(raw.g1_p1_gpu_percent !== null ? {gpuPercent: raw.g1_p1_gpu_percent} : {}),
            ...(parseErrorsJson(raw.g1_p1_errors_json)
              ? {errors: parseErrorsJson(raw.g1_p1_errors_json)}
              : {}),
            ...(g1P1Pokemon !== undefined ? {pokemon: g1P1Pokemon} : {}),
          },
          p2: {
            bankSeconds: raw.g1_p2_bank_seconds!,
            ram: raw.g1_p2_ram!,
            initMillis: raw.g1_p2_init_millis ?? undefined,
            teamPreviewMillis: raw.g1_p2_team_preview_millis ?? undefined,
            turnMillis: raw.g1_p2_turn_millis!,
            ...(raw.g1_p2_cpu_cores !== null ? {cpuCores: raw.g1_p2_cpu_cores} : {}),
            ...(raw.g1_p2_gpu_percent !== null ? {gpuPercent: raw.g1_p2_gpu_percent} : {}),
            ...(parseErrorsJson(raw.g1_p2_errors_json)
              ? {errors: parseErrorsJson(raw.g1_p2_errors_json)}
              : {}),
            ...(g1P2Pokemon !== undefined ? {pokemon: g1P2Pokemon} : {}),
          },
          ...(g1WinHistory !== undefined ? {winHistory: g1WinHistory} : {}),
          completedAt: raw.g1_completed_at ?? undefined,
        },
      }
      : {}),
    startedAt: raw.started_at,
    completedAt: raw.completed_at ?? undefined,
  };
}

export function createMatchCheckpoint(db: DatabaseSync, input: CreateMatchCheckpointInput) {
  const startedAt = input.startedAt ?? Math.floor(Date.now() / 1000);
  db.prepare(`
    INSERT INTO local_matches (
      id, ladder_id, format, version, team_mode,
      p1_version_id, p1_agent_id, p1_slug, p1_name, p1_version, p1_mode, p1_target,
      p2_version_id, p2_agent_id, p2_slug, p2_name, p2_version, p2_mode, p2_target,
      seed, p1_team_packed, p2_team_packed, p1_team_label, p2_team_label,
      status, started_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'in-progress', ?
    )
  `).run(
    input.id,
    input.ladderId,
    input.format,
    input.version ?? SIM_VERSION,
    input.teamMode,
    input.p1.versionId,
    input.p1.agentId,
    input.p1.slug,
    input.p1.name,
    input.p1.version,
    input.p1.mode,
    input.p1.target,
    input.p2.versionId,
    input.p2.agentId,
    input.p2.slug,
    input.p2.name,
    input.p2.version,
    input.p2.mode,
    input.p2.target,
    input.seed,
    input.p1.teamPacked,
    input.p2.teamPacked,
    input.p1.teamLabel ?? null,
    input.p2.teamLabel ?? null,
    startedAt
  );
}

export function checkpointGame1Complete(db: DatabaseSync, input: CompleteGame1Input) {
  const completedAt = input.completedAt ?? Math.floor(Date.now() / 1000);
  db.prepare(`
    UPDATE local_matches
    SET status = 'g1-complete',
        g1_outcome = ?,
        g1_turns = ?,
        g1_end_reason = ?,
        g1_p1_bank_seconds = ?,
        g1_p2_bank_seconds = ?,
        g1_p1_ram = ?,
        g1_p2_ram = ?,
        g1_p1_init_millis = ?,
        g1_p2_init_millis = ?,
        g1_p1_team_preview_millis = ?,
        g1_p2_team_preview_millis = ?,
        g1_p1_turn_millis = ?,
        g1_p2_turn_millis = ?,
        g1_p1_pokemon = ?,
        g1_p2_pokemon = ?,
        g1_win_history = ?,
        g1_duration_millis = ?,
        g1_p1_cpu_cores = ?,
        g1_p2_cpu_cores = ?,
        g1_p1_gpu_percent = ?,
        g1_p2_gpu_percent = ?,
        g1_p1_errors_json = ?,
        g1_p2_errors_json = ?,
        g1_completed_at = ?
    WHERE id = ?
  `).run(
    input.outcome,
    input.turns,
    input.endReason,
    input.p1.bankSeconds,
    input.p2.bankSeconds,
    input.p1.ram,
    input.p2.ram,
    input.p1.initMillis !== undefined ? Math.round(input.p1.initMillis) : null,
    input.p2.initMillis !== undefined ? Math.round(input.p2.initMillis) : null,
    input.p1.teamPreviewMillis !== undefined ? Math.round(input.p1.teamPreviewMillis) : null,
    input.p2.teamPreviewMillis !== undefined ? Math.round(input.p2.teamPreviewMillis) : null,
    input.p1.turnMillis,
    input.p2.turnMillis,
    serializePokemonHealth(input.p1.pokemon),
    serializePokemonHealth(input.p2.pokemon),
    serializeWinHistory(input.winHistory),
    input.durationMillis !== undefined ? Math.max(0, Math.round(input.durationMillis)) : null,
    input.p1.cpuCores ?? null,
    input.p2.cpuCores ?? null,
    input.p1.gpuPercent ?? null,
    input.p2.gpuPercent ?? null,
    serializeErrorsJson(input.p1.errors),
    serializeErrorsJson(input.p2.errors),
    completedAt,
    input.id
  );
}

export function markMatchCheckpointStatus(
  db: DatabaseSync,
  id: string,
  status: CheckpointStatus,
  now = Math.floor(Date.now() / 1000)
) {
  db.prepare(`
    UPDATE local_matches
    SET status = ?,
        completed_at = ?
    WHERE id = ?
  `).run(status, now, id);
}

export function getMatchCheckpoint(
  db: DatabaseSync,
  id: string
): LocalMatchCheckpoint | undefined {
  const raw = db.prepare(
    'SELECT * FROM local_matches WHERE id = ?'
  ).get(id) as RawLocalMatchRow | undefined;
  return raw ? mapLocalMatchRow(raw) : undefined;
}

export function listIncompleteMatchCheckpoints(db: DatabaseSync): LocalMatchCheckpoint[] {
  const rows = db.prepare(`
    SELECT * FROM local_matches
    WHERE status IN ('in-progress', 'g1-complete')
    ORDER BY started_at ASC
  `).all() as unknown as RawLocalMatchRow[];
  return rows.map(mapLocalMatchRow);
}
