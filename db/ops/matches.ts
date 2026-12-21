import {DatabaseSync} from 'node:sqlite';

import * as ratings from '../../server/ratings';
import {parsePoolTeamLabel} from '../../static/util';
import {ensureAgentLadderStats} from '../agent-ladder-stats';
import {getVersionById} from '../agent-versions';
import * as ladders from '../ladders';
import {
  CompletedMatchPayload,
  RecordMatchInput,
  meanOptional,
  serializePokemonHealth,
  serializeWinHistory,
} from '../matches';
import {upsertPairAggregateForMatch} from '../pair-aggregates';
import * as poolExposure from '../pool-roster-exposure';
import {snapshotBucketAt} from '../rating-snapshots';

import {recomputeLadderRatings} from './ratings';
import {httpError} from './sqlite';
import type {TransactionRunner} from './tx';

const categoryDeltas = ratings.matchCategoryDeltas;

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
): {duplicate: boolean} {
  const m = input.match;
  return inTransaction(() => {
    const dup = db.prepare('SELECT 1 FROM matches WHERE id = ?').get(m.id);
    if (dup !== undefined) {
      return {duplicate: true};
    }

    const ladder = ladders.getLadder(db, m.ladderId);
    if (!ladder) {
      throw httpError(404, `Unknown ladderId "${m.ladderId}"`);
    }
    if (ladder.status === 'archived') {
      throw httpError(
        409,
        `Ladder "${m.ladderId}" is archived and no longer accepts matches.`
      );
    }
    const v1 = getVersionById(db, m.p1VersionId);
    const v2 = getVersionById(db, m.p2VersionId);
    if (!v1 || !v2) {
      // Return 409 (not 404) so the runner's FIFO outbox treats matches for wiped versions as
      // permanently rejected instead of retrying them forever behind transient proxy-404 logic.
      throw httpError(
        409,
        `Unknown versionId in match (${m.p1VersionId} vs ${m.p2VersionId})`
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

    return {duplicate: false};
  });
}
