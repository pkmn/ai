import {DatabaseSync} from 'node:sqlite';

import * as ratings from '../server/ratings';
import {parsePoolTeamLabel} from '../static/util';

import {ensureAgentLadderStats, updateFamilyStreaksForMatch} from './agent-ladder-stats';
import {getVersionById} from './agent-versions';
import {recomputeLadderRatings} from './ladder-entries';
import * as ladders from './ladders';
import {upsertPairAggregateForMatch} from './pair-aggregates';
import * as poolExposure from './pool-roster-exposure';
import {snapshotBucketAt} from './rating-snapshots';

import {TransactionRunner} from './index';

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

export interface CompletedMatchPayload {
  id: string;
  ladderId: string;
  p1VersionId: number;
  p2VersionId: number;
  seed: string;
  p1TeamLabel?: string;
  p2TeamLabel?: string;
  game1Outcome: ratings.GameOutcome;
  game2Outcome: ratings.GameOutcome;
  category: ratings.MatchCategory;
  game1Turns: number;
  game2Turns: number;
  game1EndReason: string;
  game2EndReason: string;
  p1Game1PeakRam: number;
  p1Game2PeakRam: number;
  p2Game1PeakRam: number;
  p2Game2PeakRam: number;
  p1Game1BankSeconds: number;
  p1Game2BankSeconds: number;
  p2Game1BankSeconds: number;
  p2Game2BankSeconds: number;
  p1Game1MeanTurnMillis: number;
  p1Game2MeanTurnMillis: number;
  p2Game1MeanTurnMillis: number;
  p2Game2MeanTurnMillis: number;
  p1Game1InitMillis?: number;
  p1Game2InitMillis?: number;
  p2Game1InitMillis?: number;
  p2Game2InitMillis?: number;
  p1Game1TeamPreviewMillis?: number;
  p1Game2TeamPreviewMillis?: number;
  p2Game1TeamPreviewMillis?: number;
  p2Game2TeamPreviewMillis?: number;
  p1Game1CpuCores?: number;
  p1Game2CpuCores?: number;
  p2Game1CpuCores?: number;
  p2Game2CpuCores?: number;
  p1Game1GpuPercent?: number;
  p1Game2GpuPercent?: number;
  p2Game1GpuPercent?: number;
  p2Game2GpuPercent?: number;
  p1Game1Pokemon?: PokemonHealth[];
  p1Game2Pokemon?: PokemonHealth[];
  p2Game1Pokemon?: PokemonHealth[];
  p2Game2Pokemon?: PokemonHealth[];
  game1WinHistory?: WinHistoryPoint[];
  game2WinHistory?: WinHistoryPoint[];
  p1Errors?: {
    invalidCantMove: number;
    invalidCantSwitch: number;
    invalidTarget: number;
    invalidOther: number;
    unavailableChoices: number;
  };
  p2Errors?: {
    invalidCantMove: number;
    invalidCantSwitch: number;
    invalidTarget: number;
    invalidOther: number;
    unavailableChoices: number;
  };
  startedAt?: number;
  game1DurationMillis?: number;
  game2DurationMillis?: number;
  completedAt: number;
}

export interface RecordMatchInput {
  match: CompletedMatchPayload;
}

export interface RecentMatchPlayer {
  slug: string;
  name: string;
  version: string;
  teamLabel?: string;
  eloBefore?: number;
  eloAfter?: number;
  initMillis: number;
  teamPreviewMillis?: number;
  meanTurnMillis: number;
  peakRam: number;
  cpuCores?: number;
  gpuPercent?: number;
}

export interface RecentMatchGameStats {
  initMillis: number;
  teamPreviewMillis?: number;
  meanTurnMillis: number;
  bankSeconds: number;
  peakRam: number;
  cpuCores?: number;
  gpuPercent?: number;
  pokemon?: PokemonHealth[];
}

export interface RecentMatchGame {
  gameNumber: 1 | 2;
  outcome: ratings.GameOutcome;
  turns: number;
  endReason: string;
  durationMillis?: number;
  p1: RecentMatchGameStats;
  p2: RecentMatchGameStats;
  winHistory?: WinHistoryPoint[];
}

export interface RecentMatchView {
  id: string;
  ladderId: string;
  ladderName: string;
  ladderStatus: ladders.LadderStatus;
  slot: ladders.LadderSlot;
  format: string;
  teamMode: ladders.TeamMode;
  seed: string;
  category: ratings.MatchCategory;
  p1: RecentMatchPlayer;
  p2: RecentMatchPlayer;
  games: [RecentMatchGame, RecentMatchGame];
  startedAt?: number;
  durationSeconds?: number;
  durationEstimated?: boolean;
  completedAt: number;
}

export function estimateSideGameThinkSeconds(
  turns: number,
  initMillis: number,
  teamPreviewMillis: number | undefined,
  meanTurnMillis: number
): number {
  return Math.max(
    0,
    (initMillis + (teamPreviewMillis ?? 0) + Math.max(0, turns) * meanTurnMillis) / 1000
  );
}

export function resolveMatchDuration(input: {
  startedAt?: number;
  completedAt: number;
  game1DurationMillis?: number;
  game2DurationMillis?: number;
  estimatedSeconds: number;
}): {seconds: number; estimated: boolean} {
  if (
    input.game1DurationMillis !== undefined &&
    input.game2DurationMillis !== undefined &&
    input.game1DurationMillis >= 0 &&
    input.game2DurationMillis >= 0
  ) {
    return {
      seconds: (input.game1DurationMillis + input.game2DurationMillis) / 1000,
      estimated: false,
    };
  }
  if (
    input.startedAt !== undefined &&
    input.completedAt > input.startedAt &&
    input.completedAt - input.startedAt <= 7200
  ) {
    return {
      seconds: input.completedAt - input.startedAt,
      estimated: false,
    };
  }
  return {seconds: Math.max(0, input.estimatedSeconds), estimated: true};
}

function resolveRawMatchTiming(r: Record<string, unknown>): {
  p1ThinkSeconds: number;
  p2ThinkSeconds: number;
  wallSeconds: number;
  wallEstimated: boolean;
} {
  const g1Turns = r.game1_turns as number;
  const g2Turns = r.game2_turns as number;
  const p1ThinkSeconds =
    estimateSideGameThinkSeconds(
      g1Turns,
      r.p1_game1_init_millis as number,
      (r.p1_game1_team_preview_millis as number | null) ?? undefined,
      r.p1_game1_mean_turn_millis as number
    ) +
    estimateSideGameThinkSeconds(
      g2Turns,
      r.p1_game2_init_millis as number,
      (r.p1_game2_team_preview_millis as number | null) ?? undefined,
      r.p1_game2_mean_turn_millis as number
    );
  const p2ThinkSeconds =
    estimateSideGameThinkSeconds(
      g1Turns,
      r.p2_game1_init_millis as number,
      (r.p2_game1_team_preview_millis as number | null) ?? undefined,
      r.p2_game1_mean_turn_millis as number
    ) +
    estimateSideGameThinkSeconds(
      g2Turns,
      r.p2_game2_init_millis as number,
      (r.p2_game2_team_preview_millis as number | null) ?? undefined,
      r.p2_game2_mean_turn_millis as number
    );
  const dur = resolveMatchDuration({
    startedAt: (r.started_at as number | null) ?? undefined,
    completedAt: r.completed_at as number,
    game1DurationMillis: (r.game1_duration_millis as number | null) ?? undefined,
    game2DurationMillis: (r.game2_duration_millis as number | null) ?? undefined,
    estimatedSeconds: p1ThinkSeconds + p2ThinkSeconds,
  });
  return {
    p1ThinkSeconds,
    p2ThinkSeconds,
    wallSeconds: dur.seconds,
    wallEstimated: dur.estimated,
  };
}

export interface MatchesPageQuery {
  slot?: string;
  ladderId?: string;
  agentSlug?: string;
  agentVersion?: string;
  opponentSlug?: string;
  limit?: number;
  offset?: number;
  knownTotal?: number;
}

export interface MatchesPageResult {
  matches: RecentMatchView[];
  total: number;
}

function categoryDeltas(cat: ratings.MatchCategory, invert = false) {
  const base = {
    ww: cat === 'WW' ? 1 : 0,
    wt: cat === 'WT' || cat === 'TW' ? 1 : 0,
    split: cat === 'WL' || cat === 'LW' || cat === 'TT' ? 1 : 0,
    tl: cat === 'TL' || cat === 'LT' ? 1 : 0,
    ll: cat === 'LL' ? 1 : 0,
  };
  return invert
    ? {ww: base.ll, wt: base.tl, split: base.split, tl: base.wt, ll: base.ww}
    : base;
}

function countSideFaults(
  lostG1: boolean,
  lostG2: boolean,
  g1Reason: string,
  g2Reason: string
) {
  let crashes = 0;
  let timeouts = 0;
  let ooms = 0;
  let invalidChoices = 0;
  if (lostG1) {
    if (g1Reason === 'crash') crashes++;
    else if (g1Reason === 'timeout') timeouts++;
    else if (g1Reason === 'oom') ooms++;
    else if (g1Reason === 'invalid-choice') invalidChoices++;
  }
  if (lostG2) {
    if (g2Reason === 'crash') crashes++;
    else if (g2Reason === 'timeout') timeouts++;
    else if (g2Reason === 'oom') ooms++;
    else if (g2Reason === 'invalid-choice') invalidChoices++;
  }
  return {crashes, timeouts, ooms, invalidChoices};
}

function meanOptional(a: number | undefined, b: number | undefined): number | undefined {
  if (a !== undefined && b !== undefined) return (a + b) / 2;
  return a ?? b;
}

function resolvePayloadSideTelemetry(m: CompletedMatchPayload, side: 'p1' | 'p2') {
  const g1Ram = side === 'p1' ? m.p1Game1PeakRam : m.p2Game1PeakRam;
  const g2Ram = side === 'p1' ? m.p1Game2PeakRam : m.p2Game2PeakRam;
  const g1Init = (side === 'p1' ? m.p1Game1InitMillis : m.p2Game1InitMillis) ?? 0;
  const g2Init = (side === 'p1' ? m.p1Game2InitMillis : m.p2Game2InitMillis) ?? 0;
  const g1Tp = side === 'p1' ? m.p1Game1TeamPreviewMillis : m.p2Game1TeamPreviewMillis;
  const g2Tp = side === 'p1' ? m.p1Game2TeamPreviewMillis : m.p2Game2TeamPreviewMillis;
  const g1Turn = side === 'p1' ? m.p1Game1MeanTurnMillis : m.p2Game1MeanTurnMillis;
  const g2Turn = side === 'p1' ? m.p1Game2MeanTurnMillis : m.p2Game2MeanTurnMillis;
  const positiveMetric = (v?: number) =>
    (v !== undefined && Number.isFinite(v) && v > 0 ? v : undefined);
  const g1Cpu = positiveMetric(side === 'p1' ? m.p1Game1CpuCores : m.p2Game1CpuCores);
  const g2Cpu = positiveMetric(side === 'p1' ? m.p1Game2CpuCores : m.p2Game2CpuCores);
  const g1Gpu = positiveMetric(side === 'p1' ? m.p1Game1GpuPercent : m.p2Game1GpuPercent);
  const g2Gpu = positiveMetric(side === 'p1' ? m.p1Game2GpuPercent : m.p2Game2GpuPercent);
  return {
    g1: {
      ram: g1Ram,
      initMillis: g1Init,
      teamPreviewMillis: g1Tp,
      meanTurnMillis: g1Turn,
      cpuCores: g1Cpu,
      gpuPercent: g1Gpu,
    },
    g2: {
      ram: g2Ram,
      initMillis: g2Init,
      teamPreviewMillis: g2Tp,
      meanTurnMillis: g2Turn,
      cpuCores: g2Cpu,
      gpuPercent: g2Gpu,
    },
    peakRam: Math.max(g1Ram, g2Ram),
    meanRam: (g1Ram + g2Ram) / 2,
    initMillis: Math.round((g1Init + g2Init) / 2),
    teamPreviewMillis: meanOptional(g1Tp, g2Tp),
    meanTurnMillis: Math.round((g1Turn + g2Turn) / 2),
    cpuCores: meanOptional(g1Cpu, g2Cpu),
    gpuPercent: meanOptional(g1Gpu, g2Gpu),
  };
}

// Atomically ingests a completed 2-game blind-pair match in a single `BEGIN IMMEDIATE` SQLite
// transaction: deduplicates by `match.id` (so runner outbox retries after tunnel reconnects are
// idempotent), updates per-version and pairwise sufficient statistics, and runs the warm-started
// Newton-Raphson random-effects logistic rating solve. Settling seasons remain `'settling'` until
// an admin explicitly archives them via `setLadderStatus`.
export function recordCompletedMatch(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  input: RecordMatchInput
): {duplicate: boolean; archivedLadder: boolean} {
  const m = input.match;
  return inTransaction(() => {
    const dup = db.prepare('SELECT 1 FROM matches WHERE id = ?').get(m.id);
    if (dup !== undefined) {
      return {duplicate: true, archivedLadder: false};
    }

    const ladder = ladders.getLadder(db, m.ladderId);
    if (!ladder) {
      throw Object.assign(new Error(`Unknown ladderId "${m.ladderId}"`), {status: 404});
    }
    if (ladder.status === 'archived') {
      throw Object.assign(
        new Error(`Ladder "${m.ladderId}" is archived and no longer accepts matches.`),
        {status: 409}
      );
    }
    const v1 = getVersionById(db, m.p1VersionId);
    const v2 = getVersionById(db, m.p2VersionId);
    if (!v1 || !v2) {
      // Return 409 (not 404) so the runner's FIFO outbox treats matches for wiped versions as
      // permanently rejected instead of retrying them forever behind transient proxy-404 logic.
      throw Object.assign(
        new Error(`Unknown versionId in match (${m.p1VersionId} vs ${m.p2VersionId})`),
        {status: 409}
      );
    }

    const prevRow = db.prepare(
      'SELECT MAX(completed_at) AS prev FROM matches WHERE ladder_id = ?'
    ).get(m.ladderId) as {prev: number | null} | undefined;
    const prevMatchSeconds = prevRow?.prev ?? undefined;

    const p1 = resolvePayloadSideTelemetry(m, 'p1');
    const p2 = resolvePayloadSideTelemetry(m, 'p2');

    db.prepare(`
      INSERT INTO matches (
        id, ladder_id, p1_version_id, p2_version_id, seed, p1_team_label, p2_team_label,
        game1_outcome, game2_outcome, category, game1_turns, game2_turns,
        game1_end_reason, game2_end_reason,
        p1_game1_peak_ram, p1_game2_peak_ram, p2_game1_peak_ram, p2_game2_peak_ram,
        p1_game1_bank_seconds, p1_game2_bank_seconds, p2_game1_bank_seconds, p2_game2_bank_seconds,
        p1_game1_init_millis, p1_game2_init_millis, p2_game1_init_millis, p2_game2_init_millis,
        p1_game1_team_preview_millis, p1_game2_team_preview_millis,
        p2_game1_team_preview_millis, p2_game2_team_preview_millis,
        p1_game1_mean_turn_millis, p1_game2_mean_turn_millis,
        p2_game1_mean_turn_millis, p2_game2_mean_turn_millis,
        p1_game1_cpu_cores, p1_game2_cpu_cores,
        p2_game1_cpu_cores, p2_game2_cpu_cores,
        p1_game1_gpu_percent, p1_game2_gpu_percent,
        p2_game1_gpu_percent, p2_game2_gpu_percent,
        p1_game1_pokemon, p1_game2_pokemon,
        p2_game1_pokemon, p2_game2_pokemon,
        game1_win_history, game2_win_history,
        started_at, game1_duration_millis, game2_duration_millis,
        completed_at
      )
      VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
    `).run(
      m.id,
      m.ladderId,
      m.p1VersionId,
      m.p2VersionId,
      m.seed,
      m.p1TeamLabel ?? null,
      m.p2TeamLabel ?? null,
      m.game1Outcome,
      m.game2Outcome,
      m.category,
      m.game1Turns,
      m.game2Turns,
      m.game1EndReason,
      m.game2EndReason,
      p1.g1.ram,
      p1.g2.ram,
      p2.g1.ram,
      p2.g2.ram,
      m.p1Game1BankSeconds,
      m.p1Game2BankSeconds,
      m.p2Game1BankSeconds,
      m.p2Game2BankSeconds,
      p1.g1.initMillis,
      p1.g2.initMillis,
      p2.g1.initMillis,
      p2.g2.initMillis,
      p1.g1.teamPreviewMillis ?? null,
      p1.g2.teamPreviewMillis ?? null,
      p2.g1.teamPreviewMillis ?? null,
      p2.g2.teamPreviewMillis ?? null,
      p1.g1.meanTurnMillis,
      p1.g2.meanTurnMillis,
      p2.g1.meanTurnMillis,
      p2.g2.meanTurnMillis,
      p1.g1.cpuCores ?? null,
      p1.g2.cpuCores ?? null,
      p2.g1.cpuCores ?? null,
      p2.g2.cpuCores ?? null,
      p1.g1.gpuPercent ?? null,
      p1.g2.gpuPercent ?? null,
      p2.g1.gpuPercent ?? null,
      p2.g2.gpuPercent ?? null,
      serializePokemonHealth(m.p1Game1Pokemon),
      serializePokemonHealth(m.p1Game2Pokemon),
      serializePokemonHealth(m.p2Game1Pokemon),
      serializePokemonHealth(m.p2Game2Pokemon),
      serializeWinHistory(m.game1WinHistory),
      serializeWinHistory(m.game2WinHistory),
      m.startedAt ?? null,
      m.game1DurationMillis ?? null,
      m.game2DurationMillis ?? null,
      m.completedAt
    );

    const ensureEntry = db.prepare(`
      INSERT OR IGNORE INTO ladder_entries (ladder_id, version_id, role, started_at)
      VALUES (?, ?, 'champion', ?)
    `);
    ensureEntry.run(m.ladderId, m.p1VersionId, m.completedAt);
    ensureEntry.run(m.ladderId, m.p2VersionId, m.completedAt);

    ensureAgentLadderStats(db, m.ladderId, v1.agentId);
    ensureAgentLadderStats(db, m.ladderId, v2.agentId);

    const ternary = ratings.toTernaryMatchOutcome(m.category);
    const selectEntryCounters = db.prepare(`
      SELECT matches, current_win_streak, current_loss_streak,
             max_win_streak, max_loss_streak,
             current_unbeaten_streak, current_winless_streak,
             max_unbeaten_streak, max_winless_streak,
             mean_init_millis, mean_team_preview_millis, team_preview_matches,
             mean_turn_millis, mean_ram, peak_ram, mean_cpu_cores, cpu_matches,
             mean_gpu_percent, gpu_matches
      FROM ladder_entries
      WHERE ladder_id = ? AND version_id = ?
    `);
    const updateEntryCounters = db.prepare(`
      UPDATE ladder_entries
      SET matches = ?,
          ww = ww + ?,
          wt = wt + ?,
          split = split + ?,
          tl = tl + ?,
          ll = ll + ?,
          current_win_streak = ?,
          current_loss_streak = ?,
          max_win_streak = ?,
          max_loss_streak = ?,
          current_unbeaten_streak = ?,
          current_winless_streak = ?,
          max_unbeaten_streak = ?,
          max_winless_streak = ?,
          crashes = crashes + ?,
          timeouts = timeouts + ?,
          ooms = ooms + ?,
          invalid_choices = invalid_choices + ?,
          invalid_cant_move = invalid_cant_move + ?,
          invalid_cant_switch = invalid_cant_switch + ?,
          invalid_target = invalid_target + ?,
          invalid_other = invalid_other + ?,
          unavailable_choices = unavailable_choices + ?,
          mean_init_millis = ?,
          mean_team_preview_millis = ?,
          team_preview_matches = ?,
          mean_turn_millis = ?,
          mean_ram = ?,
          peak_ram = ?,
          mean_cpu_cores = ?,
          cpu_matches = ?,
          mean_gpu_percent = ?,
          gpu_matches = ?
      WHERE ladder_id = ? AND version_id = ?
    `);

    const applySide = (side: {
      versionId: number;
      invert: boolean;
      outcome: 'W' | 'L' | 'T';
      initMillis: number;
      teamPreviewMillis?: number;
      meanTurnMillis: number;
      meanRam: number;
      peakRam: number;
      cpuCores?: number;
      gpuPercent?: number;
      faults: {crashes: number; timeouts: number; ooms: number; invalidChoices: number};
      errors?: CompletedMatchPayload['p1Errors'];
    }) => {
      const {
        versionId,
        invert,
        outcome,
        initMillis,
        teamPreviewMillis,
        meanTurnMillis,
        meanRam,
        peakRam,
        cpuCores,
        gpuPercent,
        faults,
        errors,
      } = side;
      const cur = selectEntryCounters.get(m.ladderId, versionId) as {
        matches: number;
        current_win_streak: number;
        current_loss_streak: number;
        max_win_streak: number;
        max_loss_streak: number;
        current_unbeaten_streak: number;
        current_winless_streak: number;
        max_unbeaten_streak: number;
        max_winless_streak: number;
        mean_init_millis: number;
        mean_team_preview_millis: number | null;
        team_preview_matches: number;
        mean_turn_millis: number;
        mean_ram: number;
        peak_ram: number;
        mean_cpu_cores: number;
        cpu_matches: number;
        mean_gpu_percent: number;
        gpu_matches: number;
      };
      const streaks: ratings.StreakState = {
        currentWinStreak: cur.current_win_streak,
        currentLossStreak: cur.current_loss_streak,
        maxWinStreak: cur.max_win_streak,
        maxLossStreak: cur.max_loss_streak,
        currentUnbeatenStreak: cur.current_unbeaten_streak,
        currentWinlessStreak: cur.current_winless_streak,
        maxUnbeatenStreak: cur.max_unbeaten_streak,
        maxWinlessStreak: cur.max_winless_streak,
      };
      ratings.applyMatchOutcomeToStreaks(streaks, outcome);
      const d = categoryDeltas(m.category, invert);
      const nextPlayed = cur.matches + 1;
      const nextMeanInit = (cur.mean_init_millis * cur.matches + initMillis) / nextPlayed;
      const nextTpMatches = teamPreviewMillis !== undefined
        ? cur.team_preview_matches + 1
        : cur.team_preview_matches;
      const nextMeanTp = teamPreviewMillis !== undefined
        ? ((cur.mean_team_preview_millis ?? 0) * cur.team_preview_matches + teamPreviewMillis) /
          nextTpMatches
        : cur.mean_team_preview_millis;
      const nextMeanTurn = (cur.mean_turn_millis * cur.matches + meanTurnMillis) / nextPlayed;
      const nextMeanRam = (cur.mean_ram * cur.matches + meanRam) / nextPlayed;
      const nextPeakRam = Math.max(cur.peak_ram, peakRam);
      const hasCpu = cpuCores !== undefined && Number.isFinite(cpuCores) && cpuCores > 0;
      const nextCpuMatches = hasCpu ? cur.cpu_matches + 1 : cur.cpu_matches;
      const nextMeanCpu = hasCpu
        ? (cur.mean_cpu_cores * cur.cpu_matches + cpuCores) / nextCpuMatches
        : cur.mean_cpu_cores;
      const hasGpu = gpuPercent !== undefined && Number.isFinite(gpuPercent) && gpuPercent > 0;
      const nextGpuMatches = hasGpu ? cur.gpu_matches + 1 : cur.gpu_matches;
      const nextMeanGpu = hasGpu
        ? (cur.mean_gpu_percent * cur.gpu_matches + gpuPercent) / nextGpuMatches
        : cur.mean_gpu_percent;

      updateEntryCounters.run(
        nextPlayed,
        d.ww,
        d.wt,
        d.split,
        d.tl,
        d.ll,
        streaks.currentWinStreak,
        streaks.currentLossStreak,
        streaks.maxWinStreak,
        streaks.maxLossStreak,
        streaks.currentUnbeatenStreak,
        streaks.currentWinlessStreak,
        streaks.maxUnbeatenStreak,
        streaks.maxWinlessStreak,
        faults.crashes,
        faults.timeouts,
        faults.ooms,
        faults.invalidChoices,
        errors?.invalidCantMove ?? 0,
        errors?.invalidCantSwitch ?? 0,
        errors?.invalidTarget ?? 0,
        errors?.invalidOther ?? 0,
        errors?.unavailableChoices ?? 0,
        nextMeanInit,
        nextMeanTp,
        nextTpMatches,
        nextMeanTurn,
        nextMeanRam,
        nextPeakRam,
        nextMeanCpu,
        nextCpuMatches,
        nextMeanGpu,
        nextGpuMatches,
        m.ladderId,
        versionId
      );
    };

    applySide({
      versionId: m.p1VersionId,
      invert: false,
      outcome: ternary.p1,
      initMillis: p1.initMillis,
      teamPreviewMillis: p1.teamPreviewMillis,
      meanTurnMillis: p1.meanTurnMillis,
      meanRam: p1.meanRam,
      peakRam: p1.peakRam,
      cpuCores: p1.cpuCores,
      gpuPercent: p1.gpuPercent,
      faults: countSideFaults(
        m.game1Outcome === 'L',
        m.game2Outcome === 'L',
        m.game1EndReason,
        m.game2EndReason
      ),
      errors: m.p1Errors,
    });
    applySide({
      versionId: m.p2VersionId,
      invert: true,
      outcome: ternary.p2,
      initMillis: p2.initMillis,
      teamPreviewMillis: p2.teamPreviewMillis,
      meanTurnMillis: p2.meanTurnMillis,
      meanRam: p2.meanRam,
      peakRam: p2.peakRam,
      cpuCores: p2.cpuCores,
      gpuPercent: p2.gpuPercent,
      faults: countSideFaults(
        m.game1Outcome === 'W',
        m.game2Outcome === 'W',
        m.game1EndReason,
        m.game2EndReason
      ),
      errors: m.p2Errors,
    });

    if (v1.agentId !== v2.agentId) {
      updateFamilyStreaksForMatch(db, m.ladderId, v1.agentId, ternary.p1);
      updateFamilyStreaksForMatch(db, m.ladderId, v2.agentId, ternary.p2);
    }

    const lowVersionId = Math.min(m.p1VersionId, m.p2VersionId);
    const highVersionId = Math.max(m.p1VersionId, m.p2VersionId);
    const p1IsLow = m.p1VersionId === lowVersionId;
    const pairDelta = categoryDeltas(m.category, !p1IsLow);
    const lowOutcome = p1IsLow ? ternary.p1 : ternary.p2;
    const label1Known = parsePoolTeamLabel(m.p1TeamLabel).knownTo;
    const label2Known = parsePoolTeamLabel(m.p2TeamLabel).knownTo;
    const p1Known = label1Known === 'P1' || label2Known === 'P1';
    const p2Known = label1Known === 'P2' || label2Known === 'P2';
    upsertPairAggregateForMatch(
      db,
      m.ladderId,
      lowVersionId,
      highVersionId,
      pairDelta,
      lowOutcome,
      {
        low: (p1IsLow ? p1Known : p2Known) ? 1 : 0,
        high: (p1IsLow ? p2Known : p1Known) ? 1 : 0,
      }
    );

    if (ladder.team === 'pools') {
      poolExposure.recordMatch(db, {
        ladderId: m.ladderId,
        ladderStatus: ladder.status,
        p1VersionId: m.p1VersionId,
        p1AgentId: v1.agentId,
        p2VersionId: m.p2VersionId,
        p2AgentId: v2.agentId,
        p1TeamLabel: m.p1TeamLabel,
        p2TeamLabel: m.p2TeamLabel,
      });
    }

    const selectEntryElo = db.prepare(`
      SELECT elo FROM ladder_entries WHERE ladder_id = ? AND version_id = ?
    `);
    const p1EloBefore = (selectEntryElo.get(m.ladderId, m.p1VersionId) as {elo: number}).elo;
    const p2EloBefore = (selectEntryElo.get(m.ladderId, m.p2VersionId) as {elo: number}).elo;

    const bucketAt = snapshotBucketAt(m.completedAt);
    recomputeLadderRatings(db, m.ladderId, m.completedAt, prevMatchSeconds, bucketAt);

    const p1EloAfter = (selectEntryElo.get(m.ladderId, m.p1VersionId) as {elo: number}).elo;
    const p2EloAfter = (selectEntryElo.get(m.ladderId, m.p2VersionId) as {elo: number}).elo;
    db.prepare(`
      UPDATE matches
      SET p1_elo_before = ?, p1_elo_after = ?, p2_elo_before = ?, p2_elo_after = ?
      WHERE id = ?
    `).run(p1EloBefore, p1EloAfter, p2EloBefore, p2EloAfter, m.id);

    return {duplicate: false, archivedLadder: false};
  });
}

function mapRecentMatchRow(r: Record<string, unknown>): RecentMatchView {
  const readRawMetric = (
    side: 'p1' | 'p2',
    game: 1 | 2,
    suffix: 'cpu_cores' | 'gpu_percent'
  ): number | undefined => {
    const v = (r[`${side}_game${game}_${suffix}`] as number | null) ?? undefined;
    return v !== undefined && v > 0 ? v : undefined;
  };
  const readGameSide = (side: 'p1' | 'p2', game: 1 | 2) => {
    const prefix = `${side}_game${game}`;
    const teamPreviewMillis = (r[`${prefix}_team_preview_millis`] as number | null) ?? undefined;
    const cpuCores = readRawMetric(side, game, 'cpu_cores');
    const gpuPercent = readRawMetric(side, game, 'gpu_percent');
    const pokemon = parsePokemonHealthJson(r[`${prefix}_pokemon`]);
    return {
      initMillis: r[`${prefix}_init_millis`] as number,
      ...(teamPreviewMillis !== undefined ? {teamPreviewMillis} : {}),
      meanTurnMillis: r[`${prefix}_mean_turn_millis`] as number,
      bankSeconds: r[`${prefix}_bank_seconds`] as number,
      peakRam: r[`${prefix}_peak_ram`] as number,
      ...(cpuCores !== undefined ? {cpuCores: Math.round(cpuCores * 10) / 10} : {}),
      ...(gpuPercent !== undefined ? {gpuPercent: Math.round(gpuPercent * 10) / 10} : {}),
      ...(pokemon !== undefined ? {pokemon} : {}),
    };
  };
  const g1P1 = readGameSide('p1', 1);
  const g2P1 = readGameSide('p1', 2);
  const g1P2 = readGameSide('p2', 1);
  const g2P2 = readGameSide('p2', 2);
  const p1TeamPreviewMillis = meanOptional(g1P1.teamPreviewMillis, g2P1.teamPreviewMillis);
  const p2TeamPreviewMillis = meanOptional(g1P2.teamPreviewMillis, g2P2.teamPreviewMillis);
  const p1CpuCores = meanOptional(
    readRawMetric('p1', 1, 'cpu_cores'),
    readRawMetric('p1', 2, 'cpu_cores')
  );
  const p2CpuCores = meanOptional(
    readRawMetric('p2', 1, 'cpu_cores'),
    readRawMetric('p2', 2, 'cpu_cores')
  );
  const p1GpuPercent = meanOptional(
    readRawMetric('p1', 1, 'gpu_percent'),
    readRawMetric('p1', 2, 'gpu_percent')
  );
  const p2GpuPercent = meanOptional(
    readRawMetric('p2', 1, 'gpu_percent'),
    readRawMetric('p2', 2, 'gpu_percent')
  );
  const p1TeamLabel = (r.p1_team_label as string | null) ?? undefined;
  const p2TeamLabel = (r.p2_team_label as string | null) ?? undefined;
  const p1EloBefore = (r.p1_elo_before as number | null) ?? undefined;
  const p1EloAfter = (r.p1_elo_after as number | null) ?? undefined;
  const p2EloBefore = (r.p2_elo_before as number | null) ?? undefined;
  const p2EloAfter = (r.p2_elo_after as number | null) ?? undefined;
  const game1WinHistory = parseWinHistoryJson(r.game1_win_history);
  const game2WinHistory = parseWinHistoryJson(r.game2_win_history);
  const startedAt = (r.started_at as number | null) ?? undefined;
  const game1DurationMillis = (r.game1_duration_millis as number | null) ?? undefined;
  const game2DurationMillis = (r.game2_duration_millis as number | null) ?? undefined;
  const game1Turns = r.game1_turns as number;
  const game2Turns = r.game2_turns as number;
  const completedAt = r.completed_at as number;
  const timing = resolveRawMatchTiming(r);
  return {
    id: r.id as string,
    ladderId: r.ladder_id as string,
    ladderName: r.ladder_name as string,
    ladderStatus: r.ladder_status as ladders.LadderStatus,
    slot: r.slot as ladders.LadderSlot,
    format: r.format as string,
    teamMode: r.team_mode as ladders.TeamMode,
    seed: r.seed as string,
    category: r.category as ratings.MatchCategory,
    p1: {
      slug: r.p1_slug as string,
      name: r.p1_name as string,
      version: r.p1_version as string,
      ...(p1TeamLabel !== undefined ? {teamLabel: p1TeamLabel} : {}),
      ...(p1EloBefore !== undefined ? {eloBefore: Math.round(p1EloBefore)} : {}),
      ...(p1EloAfter !== undefined ? {eloAfter: Math.round(p1EloAfter)} : {}),
      initMillis: Math.round((g1P1.initMillis + g2P1.initMillis) / 2),
      ...(p1TeamPreviewMillis !== undefined
        ? {teamPreviewMillis: Math.round(p1TeamPreviewMillis)}
        : {}),
      meanTurnMillis: Math.round((g1P1.meanTurnMillis + g2P1.meanTurnMillis) / 2),
      peakRam: Math.max(g1P1.peakRam, g2P1.peakRam),
      ...(p1CpuCores !== undefined ? {cpuCores: Math.round(p1CpuCores * 10) / 10} : {}),
      ...(p1GpuPercent !== undefined ? {gpuPercent: Math.round(p1GpuPercent * 10) / 10} : {}),
    },
    p2: {
      slug: r.p2_slug as string,
      name: r.p2_name as string,
      version: r.p2_version as string,
      ...(p2TeamLabel !== undefined ? {teamLabel: p2TeamLabel} : {}),
      ...(p2EloBefore !== undefined ? {eloBefore: Math.round(p2EloBefore)} : {}),
      ...(p2EloAfter !== undefined ? {eloAfter: Math.round(p2EloAfter)} : {}),
      initMillis: Math.round((g1P2.initMillis + g2P2.initMillis) / 2),
      ...(p2TeamPreviewMillis !== undefined
        ? {teamPreviewMillis: Math.round(p2TeamPreviewMillis)}
        : {}),
      meanTurnMillis: Math.round((g1P2.meanTurnMillis + g2P2.meanTurnMillis) / 2),
      peakRam: Math.max(g1P2.peakRam, g2P2.peakRam),
      ...(p2CpuCores !== undefined ? {cpuCores: Math.round(p2CpuCores * 10) / 10} : {}),
      ...(p2GpuPercent !== undefined ? {gpuPercent: Math.round(p2GpuPercent * 10) / 10} : {}),
    },
    games: [
      {
        gameNumber: 1,
        outcome: r.game1_outcome as ratings.GameOutcome,
        turns: game1Turns,
        endReason: r.game1_end_reason as string,
        ...(game1DurationMillis !== undefined ? {durationMillis: game1DurationMillis} : {}),
        p1: g1P1,
        p2: g1P2,
        ...(game1WinHistory !== undefined ? {winHistory: game1WinHistory} : {}),
      },
      {
        gameNumber: 2,
        outcome: r.game2_outcome as ratings.GameOutcome,
        turns: game2Turns,
        endReason: r.game2_end_reason as string,
        ...(game2DurationMillis !== undefined ? {durationMillis: game2DurationMillis} : {}),
        p1: g2P1,
        p2: g2P2,
        ...(game2WinHistory !== undefined ? {winHistory: game2WinHistory} : {}),
      },
    ],
    ...(startedAt !== undefined ? {startedAt} : {}),
    durationSeconds: Math.round(timing.wallSeconds),
    durationEstimated: timing.wallEstimated,
    completedAt,
  };
}

const RECENT_MATCH_SELECT_SQL = `
  SELECT
    m.id,
    m.ladder_id,
    l.name AS ladder_name,
    l.status AS ladder_status,
    l.slot,
    l.format,
    l.team AS team_mode,
    m.seed,
    m.p1_team_label,
    m.p2_team_label,
    a1.slug AS p1_slug,
    a1.name AS p1_name,
    v1.version AS p1_version,
    a2.slug AS p2_slug,
    a2.name AS p2_name,
    v2.version AS p2_version,
    m.game1_outcome,
    m.game2_outcome,
    m.category,
    m.game1_turns,
    m.game2_turns,
    m.game1_end_reason,
    m.game2_end_reason,
    m.p1_game1_init_millis,
    m.p1_game2_init_millis,
    m.p2_game1_init_millis,
    m.p2_game2_init_millis,
    m.p1_game1_team_preview_millis,
    m.p1_game2_team_preview_millis,
    m.p2_game1_team_preview_millis,
    m.p2_game2_team_preview_millis,
    m.p1_game1_mean_turn_millis,
    m.p1_game2_mean_turn_millis,
    m.p2_game1_mean_turn_millis,
    m.p2_game2_mean_turn_millis,
    m.p1_game1_bank_seconds,
    m.p1_game2_bank_seconds,
    m.p2_game1_bank_seconds,
    m.p2_game2_bank_seconds,
    m.p1_game1_peak_ram,
    m.p1_game2_peak_ram,
    m.p2_game1_peak_ram,
    m.p2_game2_peak_ram,
    m.p1_game1_cpu_cores,
    m.p1_game2_cpu_cores,
    m.p2_game1_cpu_cores,
    m.p2_game2_cpu_cores,
    m.p1_game1_gpu_percent,
    m.p1_game2_gpu_percent,
    m.p2_game1_gpu_percent,
    m.p2_game2_gpu_percent,
    m.p1_game1_pokemon,
    m.p1_game2_pokemon,
    m.p2_game1_pokemon,
    m.p2_game2_pokemon,
    m.game1_win_history,
    m.game2_win_history,
    m.p1_elo_before,
    m.p1_elo_after,
    m.p2_elo_before,
    m.p2_elo_after,
    m.started_at,
    m.game1_duration_millis,
    m.game2_duration_millis,
    m.completed_at
  FROM matches m
  JOIN ladders l ON l.id = m.ladder_id
  JOIN agent_versions v1 ON v1.id = m.p1_version_id
  JOIN agents a1 ON a1.id = v1.agent_id
  JOIN agent_versions v2 ON v2.id = m.p2_version_id
  JOIN agents a2 ON a2.id = v2.agent_id
`;

export function getMatch(db: DatabaseSync, id: string): RecentMatchView | undefined {
  const row = db.prepare(`${RECENT_MATCH_SELECT_SQL} WHERE m.id = ?`)
    .get(id) as Record<string, unknown> | undefined;
  return row ? mapRecentMatchRow(row) : undefined;
}

function resolveVersionIdsForSlug(
  db: DatabaseSync,
  slug: string,
  version?: string
): number[] {
  const rows = version !== undefined
    ? (db.prepare(`
        SELECT av.id
        FROM agent_versions av
        JOIN agents a ON a.id = av.agent_id
        WHERE a.slug = ? AND av.version = ?
        ORDER BY av.id ASC
      `).all(slug, version) as Array<{id: number}>)
    : (db.prepare(`
        SELECT av.id
        FROM agent_versions av
        JOIN agents a ON a.id = av.agent_id
        WHERE a.slug = ?
        ORDER BY av.id ASC
      `).all(slug) as Array<{id: number}>);
  return rows.map(r => r.id);
}

export function getMatchesPage(
  db: DatabaseSync,
  query: MatchesPageQuery = {}
): MatchesPageResult {
  const where: string[] = [];
  const params: Array<string | number> = [];

  if (query.slot && query.slot !== 'all') {
    where.push('l.slot = ?');
    params.push(query.slot);
  }

  // Pre-resolve `agent_versions.id` lists and push `m.ladder_id = ?` inside each `OR` branch so
  // SQLite uses `MULTI-INDEX OR` over `idx_matches_p1_completed` + `idx_matches_p2_completed`
  // (or `idx_matches_p1_version` + `idx_matches_p2_version` without a ladder filter) instead of
  // scanning `idx_matches_ladder_completed` across the whole ladder.
  const primaryIds = query.agentSlug
    ? resolveVersionIdsForSlug(db, query.agentSlug, query.agentVersion)
    : undefined;
  const oppIds = query.opponentSlug
    ? resolveVersionIdsForSlug(db, query.opponentSlug)
    : undefined;

  if (primaryIds?.length === 0 || oppIds?.length === 0) {
    return {matches: [], total: 0};
  }

  const inPlaceholders = (ids: number[]) => ids.map(() => '?').join(', ');
  const ladderPrefix = query.ladderId ? 'm.ladder_id = ? AND ' : '';
  const ladderParams = query.ladderId ? [query.ladderId] : [];

  if (primaryIds && oppIds) {
    const pIn = inPlaceholders(primaryIds);
    const oIn = inPlaceholders(oppIds);
    where.push(
      `((${ladderPrefix}m.p1_version_id IN (${pIn}) AND m.p2_version_id IN (${oIn})) OR ` +
      `(${ladderPrefix}m.p2_version_id IN (${pIn}) AND m.p1_version_id IN (${oIn})))`
    );
    params.push(
      ...ladderParams, ...primaryIds, ...oppIds,
      ...ladderParams, ...primaryIds, ...oppIds
    );
  } else if (primaryIds) {
    const pIn = inPlaceholders(primaryIds);
    where.push(
      `((${ladderPrefix}m.p1_version_id IN (${pIn})) OR ` +
      `(${ladderPrefix}m.p2_version_id IN (${pIn})))`
    );
    params.push(...ladderParams, ...primaryIds, ...ladderParams, ...primaryIds);
  } else if (oppIds) {
    const oIn = inPlaceholders(oppIds);
    where.push(
      `((${ladderPrefix}m.p1_version_id IN (${oIn})) OR ` +
      `(${ladderPrefix}m.p2_version_id IN (${oIn})))`
    );
    params.push(...ladderParams, ...oppIds, ...ladderParams, ...oppIds);
  } else if (query.ladderId) {
    where.push('m.ladder_id = ?');
    params.push(query.ladderId);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const total = query.knownTotal ?? (() => {
    const countFromSql = query.slot && query.slot !== 'all'
      ? 'FROM matches m JOIN ladders l ON l.id = m.ladder_id'
      : 'FROM matches m';
    const countRow = db.prepare(`
      SELECT COUNT(*) AS count
      ${countFromSql}
      ${whereSql}
    `).get(...params) as {count: number};
    return countRow.count;
  })();

  const limit = Math.max(1, Math.min(200, Math.trunc(query.limit ?? 25)));
  const offset = Math.max(0, Math.trunc(query.offset ?? 0));

  const rows = db.prepare(`
    ${RECENT_MATCH_SELECT_SQL}
    ${whereSql}
    ORDER BY m.completed_at DESC, m.id DESC
    LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as Array<Record<string, unknown>>;

  return {
    matches: rows.map(mapRecentMatchRow),
    total,
  };
}

export function getMatchCountsBySlot(db: DatabaseSync): Record<string, number> {
  const rows = db.prepare(`
    SELECT l.slot AS slot, SUM(mc.count) AS count
    FROM (
      SELECT ladder_id, COUNT(*) AS count
      FROM matches
      GROUP BY ladder_id
    ) mc
    JOIN ladders l ON l.id = mc.ladder_id
    GROUP BY l.slot
  `).all() as Array<{slot: string; count: number}>;

  const counts: Record<string, number> = {all: 0};
  for (const row of rows) {
    counts[row.slot] = row.count;
    counts.all += row.count;
  }
  return counts;
}

export function getLastCompletedAtByLadder(db: DatabaseSync): Map<string, number> {
  const rows = db.prepare(`
    SELECT ladder_id, MAX(completed_at) AS last_completed_at
    FROM matches
    GROUP BY ladder_id
  `).all() as Array<{ladder_id: string; last_completed_at: number | null}>;
  const map = new Map<string, number>();
  for (const r of rows) {
    if (r.last_completed_at !== null) map.set(r.ladder_id, r.last_completed_at);
  }
  return map;
}

export interface LadderMatchBounds {
  firstAt: number;
  lastAt: number;
}

export function getMatchBoundsByLadder(db: DatabaseSync): Map<string, LadderMatchBounds> {
  const rows = db.prepare(`
    SELECT
      ladder_id,
      MIN(completed_at) AS first_completed_at,
      MAX(completed_at) AS last_completed_at
    FROM matches
    GROUP BY ladder_id
  `).all() as Array<{
    ladder_id: string;
    first_completed_at: number | null;
    last_completed_at: number | null;
  }>;
  const map = new Map<string, LadderMatchBounds>();
  for (const r of rows) {
    if (r.first_completed_at !== null && r.last_completed_at !== null) {
      map.set(r.ladder_id, {firstAt: r.first_completed_at, lastAt: r.last_completed_at});
    }
  }
  return map;
}

export function getMatchBoundsForLadder(
  db: DatabaseSync,
  ladderId: string
): LadderMatchBounds | undefined {
  const first = db.prepare(
    'SELECT completed_at FROM matches WHERE ladder_id = ? ORDER BY completed_at ASC LIMIT 1'
  ).get(ladderId) as {completed_at: number} | undefined;
  if (!first) return undefined;
  const last = db.prepare(
    'SELECT completed_at FROM matches WHERE ladder_id = ? ORDER BY completed_at DESC LIMIT 1'
  ).get(ladderId) as {completed_at: number} | undefined;
  return {firstAt: first.completed_at, lastAt: last?.completed_at ?? first.completed_at};
}

export function getLadderMatchSequenceSummary(
  db: DatabaseSync,
  ladderIds?: readonly string[]
): {globalMatchCount: number; lastMatchByLadder: Record<string, number>} {
  const {total} = db.prepare('SELECT COUNT(*) AS total FROM matches').get() as {total: number};
  if (total === 0) return {globalMatchCount: 0, lastMatchByLadder: {}};

  const ids = ladderIds ?? (db.prepare(
    'SELECT DISTINCT ladder_id FROM matches'
  ).all() as Array<{ladder_id: string}>).map(r => r.ladder_id);

  // Seek each ladder's latest match via `idx_matches_ladder_completed` and count strictly newer
  // matches via `idx_matches_completed`, avoiding a full-table window scan across all history.
  const latestStmt = db.prepare(`
    SELECT completed_at, id FROM matches
    WHERE ladder_id = ?
    ORDER BY completed_at DESC, id DESC
    LIMIT 1
  `);
  const afterStmt = db.prepare(`
    SELECT COUNT(*) AS after_count FROM matches
    WHERE (completed_at, id) > (?, ?)
  `);

  const lastMatchByLadder: Record<string, number> = {};
  for (const ladderId of ids) {
    const latest = latestStmt.get(ladderId) as {completed_at: number; id: string} | undefined;
    if (!latest) continue;
    const {after_count: afterCount} = afterStmt.get(latest.completed_at, latest.id) as {
      after_count: number;
    };
    lastMatchByLadder[ladderId] = total - afterCount;
  }
  return {globalMatchCount: total, lastMatchByLadder};
}

export function getRecentMatches(db: DatabaseSync, limit = 25): RecentMatchView[] {
  const rows = db.prepare(`
    ${RECENT_MATCH_SELECT_SQL}
    ORDER BY m.completed_at DESC, m.id DESC
    LIMIT ?
  `).all(limit) as Array<Record<string, unknown>>;
  return rows.map(mapRecentMatchRow);
}

export function getRecentMatchesForAgentOnLadders(
  db: DatabaseSync,
  agentId: number,
  ladderIds: readonly string[],
  limit = 25
): RecentMatchView[] {
  if (limit <= 0 || ladderIds.length === 0) return [];
  if (ladderIds.length === 1) {
    return getRecentMatchesForAgentOnLadder(db, agentId, ladderIds[0], limit);
  }
  const versionRows = db.prepare(
    'SELECT id FROM agent_versions WHERE agent_id = ? ORDER BY id ASC'
  ).all(agentId) as Array<{id: number}>;
  if (versionRows.length === 0) return [];

  const p1Stmt = db.prepare(`
    SELECT id, completed_at
    FROM matches
    WHERE ladder_id = ? AND p1_version_id = ?
    ORDER BY completed_at DESC, id DESC
    LIMIT ?
  `);
  const p2Stmt = db.prepare(`
    SELECT id, completed_at
    FROM matches
    WHERE ladder_id = ? AND p2_version_id = ?
    ORDER BY completed_at DESC, id DESC
    LIMIT ?
  `);

  const seen = new Map<string, number>();
  for (const ladderId of ladderIds) {
    for (const {id: versionId} of versionRows) {
      for (const r of p1Stmt.all(ladderId, versionId, limit) as Array<{
        id: string;
        completed_at: number;
      }>) {
        seen.set(r.id, r.completed_at);
      }
      for (const r of p2Stmt.all(ladderId, versionId, limit) as Array<{
        id: string;
        completed_at: number;
      }>) {
        seen.set(r.id, r.completed_at);
      }
    }
  }
  if (seen.size === 0) return [];

  const topIds = [...seen.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))
    .slice(0, limit)
    .map(([id]) => id);
  const placeholders = topIds.map(() => '?').join(', ');
  const rows = db.prepare(`
    ${RECENT_MATCH_SELECT_SQL}
    WHERE m.id IN (${placeholders})
    ORDER BY m.completed_at DESC, m.id DESC
  `).all(...topIds) as Array<Record<string, unknown>>;
  return rows.map(mapRecentMatchRow);
}

export function getRecentMatchesForAgentOnLadder(
  db: DatabaseSync,
  agentId: number,
  ladderId: string,
  limit = 25
): RecentMatchView[] {
  if (limit <= 0) return [];
  const versionRows = db.prepare(
    'SELECT id FROM agent_versions WHERE agent_id = ? ORDER BY id ASC'
  ).all(agentId) as Array<{id: number}>;
  if (versionRows.length === 0) return [];

  // Seek covering indexes `idx_matches_p1_completed` / `idx_matches_p2_completed` per version so
  // rare or inactive agents avoid scanning all ladder matches in `idx_matches_ladder_completed`.
  const p1Stmt = db.prepare(`
    SELECT id, completed_at
    FROM matches
    WHERE ladder_id = ? AND p1_version_id = ?
    ORDER BY completed_at DESC, id DESC
    LIMIT ?
  `);
  const p2Stmt = db.prepare(`
    SELECT id, completed_at
    FROM matches
    WHERE ladder_id = ? AND p2_version_id = ?
    ORDER BY completed_at DESC, id DESC
    LIMIT ?
  `);

  const seen = new Map<string, number>();
  for (const {id: versionId} of versionRows) {
    for (const r of p1Stmt.all(ladderId, versionId, limit) as Array<{
      id: string;
      completed_at: number;
    }>) {
      seen.set(r.id, r.completed_at);
    }
    for (const r of p2Stmt.all(ladderId, versionId, limit) as Array<{
      id: string;
      completed_at: number;
    }>) {
      seen.set(r.id, r.completed_at);
    }
  }
  if (seen.size === 0) return [];

  const topIds = [...seen.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))
    .slice(0, limit)
    .map(([id]) => id);
  const placeholders = topIds.map(() => '?').join(', ');
  const rows = db.prepare(`
    ${RECENT_MATCH_SELECT_SQL}
    WHERE m.id IN (${placeholders})
    ORDER BY m.completed_at DESC, m.id DESC
  `).all(...topIds) as Array<Record<string, unknown>>;
  return rows.map(mapRecentMatchRow);
}

export interface RecentFaultSummary {
  matches: number;
  faults: number;
}

export function getRecentFaultSummary(
  db: DatabaseSync,
  now = Math.floor(Date.now() / 1000),
  windowSeconds = 24 * 60 * 60
): RecentFaultSummary {
  const cutoff = now - windowSeconds;
  const row = db.prepare(`
    SELECT
      COUNT(*) AS matches,
      COALESCE(SUM(CASE
        WHEN game1_end_reason IN ('timeout', 'crash', 'oom', 'invalid-choice')
          OR game2_end_reason IN ('timeout', 'crash', 'oom', 'invalid-choice')
        THEN 1 ELSE 0
      END), 0) AS faults
    FROM matches
    WHERE completed_at >= ?
  `).get(cutoff) as {matches: number; faults: number} | undefined;
  return {
    matches: Number(row?.matches ?? 0),
    faults: Number(row?.faults ?? 0),
  };
}

export interface MatchMetricPlayer {
  versionId: number;
  agentId: number;
  slug: string;
  name: string;
  version: string;
  teamLabel?: string;
  eloBefore?: number;
  teamPreviewMillis?: number;
  meanTurnMillis: number;
  thinkSeconds: number;
}

export interface MatchMetricGame {
  outcome: ratings.GameOutcome;
  turns: number;
  endReason: string;
  winHistory?: WinHistoryPoint[];
}

export interface MatchMetricRow {
  id: string;
  ladderId: string;
  slot: ladders.LadderSlot;
  teamMode: ladders.TeamMode;
  p1: MatchMetricPlayer;
  p2: MatchMetricPlayer;
  category: ratings.MatchCategory;
  games: [MatchMetricGame, MatchMetricGame];
  wallSeconds: number;
  wallEstimated: boolean;
  completedAt: number;
}

export function getMatchMetrics(
  db: DatabaseSync,
  opts?: {ladderId?: string; ladderIds?: readonly string[]; includeWinHistory?: boolean}
): MatchMetricRow[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (opts?.ladderId) {
    where.push('m.ladder_id = ?');
    params.push(opts.ladderId);
  } else if (opts?.ladderIds !== undefined) {
    if (opts.ladderIds.length === 0) return [];
    where.push(`m.ladder_id IN (${opts.ladderIds.map(() => '?').join(', ')})`);
    params.push(...opts.ladderIds);
  }
  const includeWinHistory = opts?.includeWinHistory !== false;
  const winHistorySelect = includeWinHistory
    ? 'm.game1_win_history,\n      m.game2_win_history,'
    : '';
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db.prepare(`
    SELECT
      m.id,
      m.ladder_id,
      l.slot,
      l.team AS team_mode,
      m.p1_version_id,
      v1.agent_id AS p1_agent_id,
      a1.slug AS p1_slug,
      a1.name AS p1_name,
      v1.version AS p1_version,
      m.p2_version_id,
      v2.agent_id AS p2_agent_id,
      a2.slug AS p2_slug,
      a2.name AS p2_name,
      v2.version AS p2_version,
      m.p1_team_label,
      m.p2_team_label,
      m.game1_outcome,
      m.game2_outcome,
      m.category,
      m.game1_turns,
      m.game2_turns,
      m.game1_end_reason,
      m.game2_end_reason,
      m.p1_elo_before,
      m.p2_elo_before,
      m.p1_game1_init_millis,
      m.p1_game2_init_millis,
      m.p2_game1_init_millis,
      m.p2_game2_init_millis,
      m.p1_game1_team_preview_millis,
      m.p1_game2_team_preview_millis,
      m.p2_game1_team_preview_millis,
      m.p2_game2_team_preview_millis,
      m.p1_game1_mean_turn_millis,
      m.p1_game2_mean_turn_millis,
      m.p2_game1_mean_turn_millis,
      m.p2_game2_mean_turn_millis,
      ${winHistorySelect}
      m.started_at,
      m.game1_duration_millis,
      m.game2_duration_millis,
      m.completed_at
    FROM matches m
    JOIN ladders l ON l.id = m.ladder_id
    JOIN agent_versions v1 ON v1.id = m.p1_version_id
    JOIN agents a1 ON a1.id = v1.agent_id
    JOIN agent_versions v2 ON v2.id = m.p2_version_id
    JOIN agents a2 ON a2.id = v2.agent_id
    ${whereSql}
    ORDER BY m.completed_at ASC, m.id ASC
  `).all(...params) as Array<Record<string, unknown>>;

  return rows.map(r => {
    const g1Turns = r.game1_turns as number;
    const g2Turns = r.game2_turns as number;
    const p1G1Preview = (r.p1_game1_team_preview_millis as number | null) ?? undefined;
    const p1G2Preview = (r.p1_game2_team_preview_millis as number | null) ?? undefined;
    const p2G1Preview = (r.p2_game1_team_preview_millis as number | null) ?? undefined;
    const p2G2Preview = (r.p2_game2_team_preview_millis as number | null) ?? undefined;
    const p1G1Turn = r.p1_game1_mean_turn_millis as number;
    const p1G2Turn = r.p1_game2_mean_turn_millis as number;
    const p2G1Turn = r.p2_game1_mean_turn_millis as number;
    const p2G2Turn = r.p2_game2_mean_turn_millis as number;
    const timing = resolveRawMatchTiming(r);
    const p1TeamPreviewMillis = meanOptional(p1G1Preview, p1G2Preview);
    const p2TeamPreviewMillis = meanOptional(p2G1Preview, p2G2Preview);
    const completedAt = r.completed_at as number;
    return {
      id: r.id as string,
      ladderId: r.ladder_id as string,
      slot: r.slot as ladders.LadderSlot,
      teamMode: r.team_mode as ladders.TeamMode,
      p1: {
        versionId: r.p1_version_id as number,
        agentId: r.p1_agent_id as number,
        slug: r.p1_slug as string,
        name: r.p1_name as string,
        version: r.p1_version as string,
        teamLabel: (r.p1_team_label as string | null) ?? undefined,
        eloBefore: (r.p1_elo_before as number | null) ?? undefined,
        teamPreviewMillis: p1TeamPreviewMillis,
        meanTurnMillis: (p1G1Turn + p1G2Turn) / 2,
        thinkSeconds: timing.p1ThinkSeconds,
      },
      p2: {
        versionId: r.p2_version_id as number,
        agentId: r.p2_agent_id as number,
        slug: r.p2_slug as string,
        name: r.p2_name as string,
        version: r.p2_version as string,
        teamLabel: (r.p2_team_label as string | null) ?? undefined,
        eloBefore: (r.p2_elo_before as number | null) ?? undefined,
        teamPreviewMillis: p2TeamPreviewMillis,
        meanTurnMillis: (p2G1Turn + p2G2Turn) / 2,
        thinkSeconds: timing.p2ThinkSeconds,
      },
      category: r.category as ratings.MatchCategory,
      games: [
        {
          outcome: r.game1_outcome as ratings.GameOutcome,
          turns: g1Turns,
          endReason: r.game1_end_reason as string,
          winHistory: includeWinHistory ? parseWinHistoryJson(r.game1_win_history) : undefined,
        },
        {
          outcome: r.game2_outcome as ratings.GameOutcome,
          turns: g2Turns,
          endReason: r.game2_end_reason as string,
          winHistory: includeWinHistory ? parseWinHistoryJson(r.game2_win_history) : undefined,
        },
      ],
      wallSeconds: timing.wallSeconds,
      wallEstimated: timing.wallEstimated,
      completedAt,
    };
  });
}

const SQL_MATCH_WALL_SECONDS = `
  CASE
    WHEN game1_duration_millis IS NOT NULL
      AND game2_duration_millis IS NOT NULL
      AND game1_duration_millis >= 0
      AND game2_duration_millis >= 0
      THEN (game1_duration_millis + game2_duration_millis) / 1000.0
    WHEN started_at IS NOT NULL
      AND completed_at > started_at
      AND completed_at - started_at <= 7200
      THEN CAST(completed_at - started_at AS REAL)
    ELSE
      MAX(0.0, (p1_game1_init_millis + COALESCE(p1_game1_team_preview_millis, 0) +
        MAX(0, game1_turns) * p1_game1_mean_turn_millis) / 1000.0) +
      MAX(0.0, (p2_game1_init_millis + COALESCE(p2_game1_team_preview_millis, 0) +
        MAX(0, game1_turns) * p2_game1_mean_turn_millis) / 1000.0) +
      MAX(0.0, (p1_game2_init_millis + COALESCE(p1_game2_team_preview_millis, 0) +
        MAX(0, game2_turns) * p1_game2_mean_turn_millis) / 1000.0) +
      MAX(0.0, (p2_game2_init_millis + COALESCE(p2_game2_team_preview_millis, 0) +
        MAX(0, game2_turns) * p2_game2_mean_turn_millis) / 1000.0)
  END
`;

const sqlCleanGameExpr = (col: string) =>
  `(CASE WHEN LOWER(TRIM(${col})) IN ('win', 'normal', 'turn-limit', 'tie') ` +
  `OR LOWER(TRIM(${col})) GLOB 'tie-[0-9]*-turns' THEN 1 ELSE 0 END)`;

export interface ArenaHubMetrics {
  totalMatches: number;
  matches7d: number;
  firstCompletedAt?: number;
  totalWallSeconds: number;
  cleanGames: number;
}

export function getTotalWallSeconds(
  db: DatabaseSync,
  ladderIds: readonly string[]
): number {
  if (ladderIds.length === 0) return 0;
  const placeholders = ladderIds.map(() => '?').join(', ');
  const row = db.prepare(`
    SELECT COALESCE(SUM(${SQL_MATCH_WALL_SECONDS}), 0) AS total_seconds
    FROM matches
    WHERE ladder_id IN (${placeholders})
  `).get(...ladderIds) as {total_seconds: number} | undefined;
  return Number(row?.total_seconds ?? 0);
}

export function getArenaHubMetrics(
  db: DatabaseSync,
  ladderIds: readonly string[],
  nowSeconds = Math.floor(Date.now() / 1000)
): ArenaHubMetrics {
  if (ladderIds.length === 0) {
    return {totalMatches: 0, matches7d: 0, totalWallSeconds: 0, cleanGames: 0};
  }
  const cutoff7d = nowSeconds - 7 * 86400;
  const placeholders = ladderIds.map(() => '?').join(', ');
  const row = db.prepare(`
    SELECT
      COUNT(*) AS total_matches,
      COALESCE(SUM(CASE WHEN completed_at >= ? THEN 1 ELSE 0 END), 0) AS matches_7d,
      MIN(completed_at) AS first_completed_at,
      COALESCE(SUM(${SQL_MATCH_WALL_SECONDS}), 0) AS total_wall_seconds,
      COALESCE(SUM(${sqlCleanGameExpr('game1_end_reason')} +
        ${sqlCleanGameExpr('game2_end_reason')}), 0) AS clean_games
    FROM matches
    WHERE ladder_id IN (${placeholders})
  `).get(cutoff7d, ...ladderIds) as {
      total_matches: number;
      matches_7d: number;
      first_completed_at: number | null;
      total_wall_seconds: number;
      clean_games: number;
    } | undefined;
  return {
    totalMatches: Number(row?.total_matches ?? 0),
    matches7d: Number(row?.matches_7d ?? 0),
    firstCompletedAt: row?.first_completed_at ?? undefined,
    totalWallSeconds: Number(row?.total_wall_seconds ?? 0),
    cleanGames: Number(row?.clean_games ?? 0),
  };
}

export interface RecentUtilizationSummary {
  matchSeconds: number;
  smokeSeconds: number;
  windowSeconds: number;
  firstMatchAt?: number;
}

export function getRecentUtilizationSummary(
  db: DatabaseSync,
  now = Math.floor(Date.now() / 1000),
  windowSeconds = 24 * 60 * 60
): RecentUtilizationSummary {
  const cutoff = now - windowSeconds;
  const matchRow = db.prepare(`
    SELECT COALESCE(SUM(${SQL_MATCH_WALL_SECONDS}), 0) AS total_seconds
    FROM matches
    WHERE completed_at >= ?
  `).get(cutoff) as {total_seconds: number} | undefined;
  const matchSeconds = Number(matchRow?.total_seconds ?? 0);

  const firstRow = db.prepare(`
    SELECT MIN(completed_at) AS first_at
    FROM matches
  `).get() as {first_at: number | null} | undefined;
  const firstMatchAt = firstRow?.first_at ?? undefined;

  const smokeRow = db.prepare(`
    SELECT COALESCE(SUM(duration_millis), 0) AS total_millis
    FROM smoke_diagnostics
    WHERE created_at >= ?
  `).get(cutoff) as {total_millis: number} | undefined;
  const smokeSeconds = Number(smokeRow?.total_millis ?? 0) / 1000;

  return {
    matchSeconds,
    smokeSeconds,
    windowSeconds,
    ...(firstMatchAt !== undefined ? {firstMatchAt} : {}),
  };
}

export interface LadderThroughputStats {
  ladderMatchesPerDay: number;
  activeCount: number;
  versionMatchesPerDay: Map<number, number>;
}

export function estimateVersionMatchesPerDay(
  tp: LadderThroughputStats,
  versionId: number
): number | undefined {
  return tp.versionMatchesPerDay.get(versionId) ?? (
    tp.ladderMatchesPerDay > 0
      ? tp.ladderMatchesPerDay * (2 / Math.max(2, tp.activeCount))
      : undefined
  );
}

export function getLadderThroughputStats(
  db: DatabaseSync,
  ladderId: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): LadderThroughputStats {
  const activeRow = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ladder_entries
    WHERE ladder_id = ? AND role IN ('champion', 'challenger')
  `).get(ladderId) as {cnt: number} | undefined;
  const activeCount = Number(activeRow?.cnt ?? 0);
  const cutoff7d = nowSeconds - 7 * 86400;
  const ladRow = db.prepare(`
    SELECT
      COUNT(*) AS matches_7d,
      MIN(completed_at) AS first_7d
    FROM matches
    WHERE ladder_id = ? AND completed_at >= ?
  `).get(ladderId, cutoff7d) as {matches_7d: number; first_7d: number | null} | undefined;
  const ladderMatches7d = Number(ladRow?.matches_7d ?? 0);
  const versionMatchesPerDay = new Map<number, number>();
  if (ladderMatches7d <= 0) {
    return {ladderMatchesPerDay: 0, activeCount, versionMatchesPerDay};
  }
  const firstRow = db.prepare(
    'SELECT MIN(completed_at) AS first_at FROM matches WHERE ladder_id = ?'
  ).get(ladderId) as {first_at: number | null} | undefined;
  const ladderFirstAt = firstRow?.first_at ?? ladRow?.first_7d ?? nowSeconds;
  const ladderSpanDays = Math.max(1, Math.min(7, (nowSeconds - ladderFirstAt) / 86400));
  const ladderMatchesPerDay = ladderMatches7d / ladderSpanDays;

  const verRows = db.prepare(`
    SELECT
      v.version_id,
      COUNT(*) AS cnt,
      MIN(v.completed_at) AS first_7d,
      le.started_at AS started_at
    FROM (
      SELECT p1_version_id AS version_id, completed_at
      FROM matches
      WHERE ladder_id = ? AND completed_at >= ?
      UNION ALL
      SELECT p2_version_id AS version_id, completed_at
      FROM matches
      WHERE ladder_id = ? AND completed_at >= ?
    ) v
    LEFT JOIN ladder_entries le
      ON le.ladder_id = ? AND le.version_id = v.version_id
    GROUP BY v.version_id
  `).all(ladderId, cutoff7d, ladderId, cutoff7d, ladderId) as Array<{
    version_id: number;
    cnt: number;
    first_7d: number | null;
    started_at: number | null;
  }>;

  for (const r of verRows) {
    const cnt = Number(r.cnt ?? 0);
    if (cnt <= 0) continue;
    const entryStart = r.started_at !== null && r.started_at > 0
      ? Math.max(ladderFirstAt, r.started_at)
      : ladderFirstAt;
    const effectiveStart = r.first_7d !== null
      ? Math.min(entryStart, r.first_7d)
      : entryStart;
    const span = Math.max(1, Math.min(7, (nowSeconds - effectiveStart) / 86400));
    versionMatchesPerDay.set(r.version_id, cnt / span);
  }
  return {ladderMatchesPerDay, activeCount, versionMatchesPerDay};
}

export interface ArenaThroughputStats {
  totalMatchesPerDay: number;
  fallbackSecondsPerMatch?: number;
  secondsPerMatchByLadder: Map<string, number>;
  secondsPerMatchByVersion: Map<string, Map<number, number>>;
}

const WALL_DURATION_PRIOR_MATCHES = 5;
const VERSION_WALL_PRIOR_MATCHES = 3;

// Measures recent (7-day) arena match throughput and converts per-ladder and per-version empirical
// wall-clock match durations into expected calendar seconds per match (accounting for runner
// overhead/duty cycle via `spanSeconds / totalWallSeconds7d` and shrinking small samples toward
// the arena/ladder mean).
export function getArenaThroughputStats(
  db: DatabaseSync,
  ladderIds: readonly string[],
  nowSeconds = Math.floor(Date.now() / 1000)
): ArenaThroughputStats {
  const cutoff7d = nowSeconds - 7 * 86400;
  const rows = db.prepare(`
    SELECT
      ladder_id,
      COUNT(*) AS cnt,
      COALESCE(SUM(${SQL_MATCH_WALL_SECONDS}), 0) AS wall_seconds,
      MIN(
        CASE
          WHEN started_at IS NOT NULL AND started_at < completed_at
            THEN CAST(started_at AS REAL)
          ELSE completed_at - (${SQL_MATCH_WALL_SECONDS})
        END
      ) AS first_started_at
    FROM matches
    WHERE completed_at >= ?
    GROUP BY ladder_id
  `).all(cutoff7d) as Array<{
    ladder_id: string;
    cnt: number;
    wall_seconds: number;
    first_started_at: number | null;
  }>;

  let totalMatches7d = 0;
  let totalWallSeconds7d = 0;
  let earliestStarted7d: number | undefined;
  const byLadder = new Map<string, {count: number; wallSeconds: number}>();
  for (const r of rows) {
    const count = Number(r.cnt ?? 0);
    const wallSeconds = Math.max(0, Number(r.wall_seconds ?? 0));
    if (count <= 0) continue;
    totalMatches7d += count;
    totalWallSeconds7d += wallSeconds;
    if (r.first_started_at !== null) {
      earliestStarted7d = earliestStarted7d === undefined
        ? r.first_started_at
        : Math.min(earliestStarted7d, r.first_started_at);
    }
    byLadder.set(r.ladder_id, {count, wallSeconds});
  }

  const secondsPerMatchByLadder = new Map<string, number>();
  const secondsPerMatchByVersion = new Map<string, Map<number, number>>();
  if (totalMatches7d <= 0) {
    return {totalMatchesPerDay: 0, secondsPerMatchByLadder, secondsPerMatchByVersion};
  }

  // Avoid scanning historical matches once the arena is older than 7 days: any row with
  // `completed_at < cutoff7d` strictly implies `first_started_at < cutoff7d` (since
  // `SQL_MATCH_WALL_SECONDS >= 0`), so the elapsed span is capped at the full 7-day window.
  const hasOlderMatch = db.prepare(
    'SELECT 1 FROM matches WHERE completed_at < ? LIMIT 1'
  ).get(cutoff7d) !== undefined;
  // Bound elapsed time to the 7-day window without artificially inflating sub-24h cold-start spans
  // (clamping to 1 day would blow up `dutyFactor = spanSeconds / totalWallSeconds7d` by 10-30x on
  // day 1). Flooring at `totalWallSeconds7d` prevents dutyFactor < 1 from clock skew.
  const elapsedSeconds = hasOlderMatch
    ? 7 * 86400
    : Math.min(7 * 86400, Math.max(0, nowSeconds - (earliestStarted7d ?? nowSeconds)));
  const spanSeconds = Math.max(1, totalWallSeconds7d, elapsedSeconds);
  const spanDays = spanSeconds / 86400;
  const totalMatchesPerDay = totalMatches7d / spanDays;
  const fallbackSecondsPerMatch = spanSeconds / totalMatches7d;
  const hasWall = totalWallSeconds7d > 0;
  const meanWallGlobal = hasWall ? totalWallSeconds7d / totalMatches7d : 0;
  const dutyFactor = hasWall ? spanSeconds / totalWallSeconds7d : 0;

  const meanWallByLadder = new Map<string, number>();
  for (const ladderId of ladderIds) {
    const stats = byLadder.get(ladderId);
    if (hasWall && stats && stats.wallSeconds > 0) {
      const meanWall =
        (stats.wallSeconds + WALL_DURATION_PRIOR_MATCHES * meanWallGlobal) /
        (stats.count + WALL_DURATION_PRIOR_MATCHES);
      meanWallByLadder.set(ladderId, meanWall);
      secondsPerMatchByLadder.set(ladderId, meanWall * dutyFactor);
    } else {
      meanWallByLadder.set(ladderId, meanWallGlobal);
      secondsPerMatchByLadder.set(ladderId, fallbackSecondsPerMatch);
    }
  }

  if (hasWall && ladderIds.length > 0) {
    const placeholders = ladderIds.map(() => '?').join(', ');
    const verRows = db.prepare(`
      SELECT ladder_id, version_id, COUNT(*) AS cnt, COALESCE(SUM(wall_s), 0) AS wall_seconds
      FROM (
        SELECT ladder_id, p1_version_id AS version_id, (${SQL_MATCH_WALL_SECONDS}) AS wall_s
        FROM matches
        WHERE completed_at >= ? AND ladder_id IN (${placeholders})
        UNION ALL
        SELECT ladder_id, p2_version_id AS version_id, (${SQL_MATCH_WALL_SECONDS}) AS wall_s
        FROM matches
        WHERE completed_at >= ? AND ladder_id IN (${placeholders})
      )
      GROUP BY ladder_id, version_id
    `).all(cutoff7d, ...ladderIds, cutoff7d, ...ladderIds) as Array<{
      ladder_id: string;
      version_id: number;
      cnt: number;
      wall_seconds: number;
    }>;

    for (const r of verRows) {
      const count = Number(r.cnt ?? 0);
      const wallSeconds = Math.max(0, Number(r.wall_seconds ?? 0));
      const ladderMean = meanWallByLadder.get(r.ladder_id);
      if (count <= 0 || wallSeconds <= 0 || !ladderMean || ladderMean <= 0) continue;
      const shrunkMean =
        (wallSeconds + VERSION_WALL_PRIOR_MATCHES * ladderMean) /
        (count + VERSION_WALL_PRIOR_MATCHES);
      let byVer = secondsPerMatchByVersion.get(r.ladder_id);
      if (!byVer) {
        byVer = new Map<number, number>();
        secondsPerMatchByVersion.set(r.ladder_id, byVer);
      }
      byVer.set(Number(r.version_id), shrunkMean * dutyFactor);
    }
  }

  return {
    totalMatchesPerDay,
    fallbackSecondsPerMatch,
    secondsPerMatchByLadder,
    secondsPerMatchByVersion,
  };
}
