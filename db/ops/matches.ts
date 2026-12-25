import {DatabaseSync} from 'node:sqlite';

import * as ratings from '../../server/ratings';
import {parsePoolTeamLabel, scoreFromCategory} from '../../static/util';
import {ensureAgentLadderStats} from '../agent-ladder-stats';
import {getVersionById} from '../agent-versions';
import * as ladders from '../ladders';
import * as matchGames from '../match-games';
import {CompletedMatchPayload, RecordMatchInput, meanDefined} from '../matches';
import {upsertPairAggregateForMatch} from '../pair-aggregates';
import * as poolExposure from '../pool-roster-exposure';
import {snapshotBucketAt} from '../rating-snapshots';

import {recomputeLadderRatings} from './ratings';
import {TransactionRunner, httpError} from './sqlite';

function countSideFaults(
  games: readonly matchGames.MatchGameInput[],
  side: 'p1' | 'p2'
) {
  let crashes = 0;
  let timeouts = 0;
  let ooms = 0;
  let invalidChoices = 0;
  const losingOutcome: ratings.GameOutcome = side === 'p1' ? 'L' : 'W';
  for (const g of games) {
    if (g.outcome !== losingOutcome) continue;
    if (g.endReason === 'crash') crashes++;
    else if (g.endReason === 'timeout') timeouts++;
    else if (g.endReason === 'oom') ooms++;
    else if (g.endReason === 'invalid-choice') invalidChoices++;
  }
  return {crashes, timeouts, ooms, invalidChoices};
}

function positiveMetric(v: number | undefined): number | undefined {
  return v !== undefined && Number.isFinite(v) && v > 0 ? v : undefined;
}

function resolvePayloadSideTelemetry(
  games: readonly matchGames.MatchGameInput[],
  side: 'p1' | 'p2',
  teamMode: ladders.TeamMode
) {
  const sides = games.map(g => g[side]);
  const rams = sides.map(s => s.peakRam);
  const inits = sides.map(s => s.initMillis ?? 0);
  const tps = sides.map(s => s.teamPreviewMillis);
  const turns = sides.map(s => s.meanTurnMillis);
  const cpus = sides.map(s => positiveMetric(s.cpuCores));
  const gpus = sides.map(s => positiveMetric(s.gpuPercent));
  return {
    peakRam: rams.reduce((max, v) => Math.max(max, v), 0),
    meanRam: meanDefined(rams) ?? 0,
    // `byot` BoN series spawn processes once before Game 1 (Games 2+ have initMillis = 0).
    initMillis: teamMode === 'byot'
      ? Math.round(inits[0] ?? 0)
      : Math.round(meanDefined(inits) ?? 0),
    teamPreviewMillis: meanDefined(tps),
    meanTurnMillis: Math.round(meanDefined(turns) ?? 0),
    cpuCores: meanDefined(cpus),
    gpuPercent: meanDefined(gpus),
  };
}

function matchDeltasForLadder(
  teamMode: ladders.TeamMode,
  outcome: ratings.GameOutcome,
  category: string,
  invert: boolean
): ratings.MatchCategoryDeltas {
  if (teamMode === 'byot') {
    const eff: ratings.GameOutcome = !invert
      ? outcome
      : outcome === 'W' ? 'L' : outcome === 'L' ? 'W' : 'T';
    return {
      ww: eff === 'W' ? 1 : 0,
      wt: 0,
      split: eff === 'T' ? 1 : 0,
      tl: 0,
      ll: eff === 'L' ? 1 : 0,
    };
  }
  return ratings.matchCategoryDeltas(category as ratings.MatchCategory, invert);
}

// Atomically ingests a completed ladder match (2-game blind pair or `byot` Best-of-N series)
// in a single `BEGIN IMMEDIATE` SQLite transaction: deduplicates by `match.id`, persists per-game
// rows in `match_games`, updates per-version and pairwise sufficient statistics, and runs the
// warm-started Newton-Raphson MAP rating solve. Settling seasons remain `'settling'` until an
// admin explicitly archives them via `setLadderStatus`.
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
    if (!m.games || m.games.length === 0) {
      throw httpError(400, `Match "${m.id}" must contain at least 1 game.`);
    }
    if (ladder.team !== 'byot' && m.games.length !== 2) {
      throw httpError(
        400,
        `Blind-pair ladder "${m.ladderId}" requires exactly 2 games (got ${m.games.length}).`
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

    const category = m.category || m.games.map(g => g.outcome).join('');
    const outcome = m.outcome ?? scoreFromCategory(category).outcome;

    const prevRow = db.prepare(
      'SELECT MAX(completed_at) AS prev FROM matches WHERE ladder_id = ?'
    ).get(m.ladderId) as {prev: number | null} | undefined;
    const prevMatchSeconds = prevRow?.prev ?? undefined;

    const p1 = resolvePayloadSideTelemetry(m.games, 'p1', ladder.team);
    const p2 = resolvePayloadSideTelemetry(m.games, 'p2', ladder.team);

    db.prepare(`
      INSERT INTO matches (
        id, ladder_id, p1_version_id, p2_version_id, seed, p1_team_label, p2_team_label,
        outcome, category, started_at, completed_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      m.id,
      m.ladderId,
      m.p1VersionId,
      m.p2VersionId,
      m.seed,
      m.p1TeamLabel ?? null,
      m.p2TeamLabel ?? null,
      outcome,
      category,
      m.startedAt ?? null,
      m.completedAt
    );

    matchGames.insertMatchGames(db, m.id, m.seed, m.games);

    const ensureEntry = db.prepare(`
      INSERT OR IGNORE INTO ladder_entries (ladder_id, version_id, role, started_at)
      VALUES (?, ?, 'champion', ?)
    `);
    ensureEntry.run(m.ladderId, m.p1VersionId, m.completedAt);
    ensureEntry.run(m.ladderId, m.p2VersionId, m.completedAt);

    ensureAgentLadderStats(db, m.ladderId, v1.agentId);
    ensureAgentLadderStats(db, m.ladderId, v2.agentId);

    const ternary: {p1: ratings.TernaryMatchOutcome; p2: ratings.TernaryMatchOutcome} = {
      p1: outcome,
      p2: outcome === 'W' ? 'L' : outcome === 'L' ? 'W' : 'T',
    };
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
        outcome: sideOutcome,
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
      ratings.applyMatchOutcomeToStreaks(streaks, sideOutcome);
      const d = matchDeltasForLadder(ladder.team, outcome, category, invert);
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
      faults: countSideFaults(m.games, 'p1'),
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
      faults: countSideFaults(m.games, 'p2'),
      errors: m.p2Errors,
    });

    const lowVersionId = Math.min(m.p1VersionId, m.p2VersionId);
    const highVersionId = Math.max(m.p1VersionId, m.p2VersionId);
    const p1IsLow = m.p1VersionId === lowVersionId;
    const pairDelta = matchDeltasForLadder(ladder.team, outcome, category, !p1IsLow);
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
