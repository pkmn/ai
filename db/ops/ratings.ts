import {DatabaseSync} from 'node:sqlite';

import * as ratings from '../../server/ratings';
import * as stats from '../agent-ladder-stats';
import {refundAgentLadderCooldown} from '../agent-ladders';
import {
  EntryRole,
  RANKED_MAX_SE,
  isEntryRanked,
  retireActiveLadderEntry,
  trimExcessNonAnchorEntries,
} from '../ladder-entries';
import * as entryEvents from '../ladder-entry-events';
import {getLadder} from '../ladders';
import {loadPairAggregates, updatePairAggregateLos} from '../pair-aggregates';
import {
  RatingSnapshotInput,
  snapshotBucketAt,
  upsertRatingSnapshots,
} from '../rating-snapshots';

import {TransactionRunner, httpError} from './sqlite';

interface EditableLadderEntry {
  versionId: number;
  agentId: number;
  role: EntryRole;
  isAnchor: number;
  elo: number;
  se: number;
  gxe: number;
  rankCurrent?: number;
  rankMin?: number;
  rankMax?: number;
  matches: number;
  bestRank?: number;
  bestRankAt?: number;
  maxElo?: number;
  maxEloSe?: number;
  maxEloAt?: number;
  maxGxe?: number;
  maxGxeAt?: number;
  top1EnteredAt?: number;
  top1MaxStreakSeconds: number;
  top1TotalSeconds: number;
  top10EnteredAt?: number;
  top10MaxStreakSeconds: number;
  top10TotalSeconds: number;
  top100EnteredAt?: number;
  top100MaxStreakSeconds: number;
  top100TotalSeconds: number;
  rankedAt?: number;
}

// Applies a single Random-Effects Logistic MAP solve across all entries on a ladder (active AND
// retired—retired entries remain in the graph so cross-version calibration and retired 1500-Elo
// anchors never drift), then updates Champion/Challenger roles, official Elo ranks among
// non-provisional entries (`SE <= 30`, latched via `ranked_at`), 95% confidence rank intervals,
// peak stats, and Top-1 / Top-10 / Top-100 reign clocks.
function applyRatingsToEntriesAndFamilies(opts: {
  entries: EditableLadderEntry[];
  pairs: ratings.PairMatchCounts[];
  anchorIndex: number;
  nowSec: number;
  prevMatchSec?: number;
  creditClock?: boolean;
  families: Map<number, stats.AgentLadderStatsRow>;
  warmStartTheta: Float64Array;
  model?: ratings.RatingModel;
}): ratings.RatingResult {
  const {
    entries,
    pairs,
    anchorIndex,
    nowSec,
    prevMatchSec,
    creditClock = true,
    families,
    warmStartTheta,
    model = 'pair',
  } = opts;
  const M = entries.length;
  // Credit full wall-clock time between consecutive ladder matches. Zero-credit admin recomputes
  // (`creditClock = false`) leave active `enteredAt` untouched so the next match credits the full
  // interval accurately.
  const deltaSeconds =
    creditClock && prevMatchSec !== undefined ? Math.max(0, nowSec - prevMatchSec) : 0;
  const tick: ratings.ClockTick = {
    nowSeconds: nowSec,
    deltaSeconds,
    credit: creditClock,
  };
  const activeGxePool: number[] = [];
  for (let i = 0; i < M; i++) {
    if (entries[i].role === 'champion' || entries[i].role === 'challenger') {
      activeGxePool.push(i);
    }
  }
  const res = ratings.computeLadderRatings(M, pairs, {
    anchorIndex,
    warmStartTheta,
    gxePoolIndices: activeGxePool,
    model,
  });

  const activeIndicesByAgent = new Map<number, number[]>();
  for (let i = 0; i < M; i++) {
    const v = entries[i];
    v.elo = res.elo[i];
    v.se = res.eloStd[i];
    v.gxe = res.gxe[i];
    if (v.rankedAt === undefined && v.se <= RANKED_MAX_SE) {
      v.rankedAt = nowSec;
    }
    if (v.role === 'champion' || v.role === 'challenger') {
      const list = activeIndicesByAgent.get(v.agentId) ?? [];
      list.push(i);
      activeIndicesByAgent.set(v.agentId, list);
    }
  }

  const compareEntryStandings = (a: number, b: number) =>
    (isEntryRanked(entries[a]) ? 0 : 1) - (isEntryRanked(entries[b]) ? 0 : 1) ||
    entries[b].elo - entries[a].elo ||
    entries[a].se - entries[b].se ||
    entries[a].versionId - entries[b].versionId;

  for (const indices of activeIndicesByAgent.values()) {
    indices.sort(compareEntryStandings);
    entries[indices[0]].role = 'champion';
    for (let k = 1; k < indices.length; k++) {
      entries[indices[k]].role = 'challenger';
    }
  }

  // Only one representative active version per agent (highest non-provisional Elo)
  // receives an official rank so an agent's Challenger cannot occupy a second leaderboard slot.
  const repByAgent = new Map<number, number>();
  for (let i = 0; i < M; i++) {
    const v = entries[i];
    const isActive = v.role === 'champion' || v.role === 'challenger';
    if (!isActive || !isEntryRanked(v)) {
      v.rankCurrent = undefined;
      v.rankMin = undefined;
      v.rankMax = undefined;
      continue;
    }
    const prevIdx = repByAgent.get(v.agentId);
    if (prevIdx === undefined || compareEntryStandings(i, prevIdx) < 0) {
      if (prevIdx !== undefined) {
        entries[prevIdx].rankCurrent = undefined;
        entries[prevIdx].rankMin = undefined;
        entries[prevIdx].rankMax = undefined;
      }
      repByAgent.set(v.agentId, i);
    } else {
      v.rankCurrent = undefined;
      v.rankMin = undefined;
      v.rankMax = undefined;
    }
  }

  const repIndices = [...repByAgent.values()].sort(compareEntryStandings);
  const {rankMin, rankMax} = ratings.computeGuaranteedRankBounds(repIndices, res);

  for (let r = 0; r < repIndices.length; r++) {
    const idx = repIndices[r];
    entries[idx].rankCurrent = r + 1;
    entries[idx].rankMin = rankMin[r];
    entries[idx].rankMax = rankMax[r];
  }

  const rankedCount = repIndices.length;
  const agentIds = new Set<number>();
  for (const v of entries) {
    agentIds.add(v.agentId);
    const isActive = v.role === 'champion' || v.role === 'challenger';
    const isNonProvisional = isActive && isEntryRanked(v);
    if (isNonProvisional) {
      if (v.maxElo === undefined || v.elo > v.maxElo) {
        v.maxElo = v.elo;
        v.maxEloSe = v.se;
        v.maxEloAt = nowSec;
      }
      if (v.maxGxe === undefined || v.gxe > v.maxGxe) {
        v.maxGxe = v.gxe;
        v.maxGxeAt = nowSec;
      }
      if (v.rankCurrent !== undefined && (v.bestRank === undefined || v.rankCurrent < v.bestRank)) {
        v.bestRank = v.rankCurrent;
        v.bestRankAt = nowSec;
      }
    }

    // Top-K reign clocks require non-provisional rank (`ranked_at IS NOT NULL` / `se <= 30`) and
    // strictly more than K ranked projects on the ladder (`rankedCount > K`) so uncontested small
    // fields never accrue reigns. Top-1 uses `rankCurrent === 1` (since two close contenders with
    // overlapping 95% CIs would otherwise leave #1 permanently empty), while Top-10 and Top-100
    // require `rankMax <= K`.
    const inTop1 = v.rankCurrent === 1 && rankedCount > 1;
    const inTop10 = v.rankMax !== undefined && v.rankMax <= 10 && rankedCount > 10;
    const inTop100 = v.rankMax !== undefined && v.rankMax <= 100 && rankedCount > 100;
    ratings.advanceAllTopKClocks(v, {top1: inTop1, top10: inTop10, top100: inTop100}, tick);
  }

  for (const agentId of agentIds) {
    let fam = families.get(agentId);
    if (!fam) {
      fam = stats.createEmptyAgentLadderStats(agentId);
      families.set(agentId, fam);
    }

    for (const v of entries) {
      if (v.agentId !== agentId) continue;
      if (v.maxElo !== undefined && (fam.maxElo === undefined || v.maxElo > fam.maxElo)) {
        fam.maxElo = v.maxElo;
        fam.maxEloSe = v.maxEloSe;
        fam.maxEloAt = v.maxEloAt;
        fam.maxEloVersionId = v.versionId;
      }
      if (v.maxGxe !== undefined && (fam.maxGxe === undefined || v.maxGxe > fam.maxGxe)) {
        fam.maxGxe = v.maxGxe;
        fam.maxGxeAt = v.maxGxeAt;
      }
      if (v.bestRank !== undefined && (fam.bestRank === undefined || v.bestRank < fam.bestRank)) {
        fam.bestRank = v.bestRank;
        fam.bestRankAt = v.bestRankAt;
      }
    }

    const repIdx = repByAgent.get(agentId);
    const rep = repIdx !== undefined ? entries[repIdx] : undefined;
    const inTop1 = rep?.rankCurrent === 1 && rankedCount > 1;
    const inTop10 = rep?.rankMax !== undefined && rep.rankMax <= 10 && rankedCount > 10;
    const inTop100 = rep?.rankMax !== undefined && rep.rankMax <= 100 && rankedCount > 100;
    ratings.advanceAllTopKClocks(fam, {top1: inTop1, top10: inTop10, top100: inTop100}, tick);
  }

  return res;
}

export function recomputeLadderRatings(
  db: DatabaseSync,
  ladderId: string,
  nowSec = Math.floor(Date.now() / 1000),
  prevMatchSec?: number,
  bucketAt?: number
): ratings.RatingResult {
  const ladder = getLadder(db, ladderId);
  const isArchived = ladder?.status === 'archived';
  const rawEntries = db.prepare(`
    SELECT
      le.version_id,
      av.agent_id,
      le.role,
      le.is_anchor,
      le.elo,
      le.se,
      le.gxe,
      le.rank_current,
      le.rank_min,
      le.rank_max,
      le.matches,
      le.best_rank,
      le.best_rank_at,
      le.max_elo,
      le.max_elo_se,
      le.max_elo_at,
      le.max_gxe,
      le.max_gxe_at,
      le.top1_entered_at,
      le.top1_max_streak_seconds,
      le.top1_total_seconds,
      le.top10_entered_at,
      le.top10_max_streak_seconds,
      le.top10_total_seconds,
      le.top100_entered_at,
      le.top100_max_streak_seconds,
      le.top100_total_seconds,
      le.ranked_at
    FROM ladder_entries le
    JOIN agent_versions av ON av.id = le.version_id
    WHERE le.ladder_id = ?
    ORDER BY le.version_id ASC
  `).all(ladderId) as Array<Record<string, unknown>>;

  const entries: EditableLadderEntry[] = [];
  const indexByVersionId = new Map<number, number>();
  let anchorIndex = -1;

  for (let i = 0; i < rawEntries.length; i++) {
    const r = rawEntries[i];
    const versionId = r.version_id as number;
    const isAnchor = r.is_anchor as number;
    indexByVersionId.set(versionId, i);
    if (isAnchor === 1 && anchorIndex === -1) anchorIndex = i;
    entries.push({
      versionId,
      agentId: r.agent_id as number,
      role: r.role as EntryRole,
      isAnchor,
      elo: r.elo as number,
      se: r.se as number,
      gxe: r.gxe as number,
      rankCurrent: (r.rank_current as number | null) ?? undefined,
      rankMin: (r.rank_min as number | null) ?? undefined,
      rankMax: (r.rank_max as number | null) ?? undefined,
      matches: r.matches as number,
      bestRank: (r.best_rank as number | null) ?? undefined,
      bestRankAt: (r.best_rank_at as number | null) ?? undefined,
      maxElo: (r.max_elo as number | null) ?? undefined,
      maxEloSe: (r.max_elo_se as number | null) ?? undefined,
      maxEloAt: (r.max_elo_at as number | null) ?? undefined,
      maxGxe: (r.max_gxe as number | null) ?? undefined,
      maxGxeAt: (r.max_gxe_at as number | null) ?? undefined,
      top1EnteredAt: (r.top1_entered_at as number | null) ?? undefined,
      top1MaxStreakSeconds: r.top1_max_streak_seconds as number,
      top1TotalSeconds: r.top1_total_seconds as number,
      top10EnteredAt: (r.top10_entered_at as number | null) ?? undefined,
      top10MaxStreakSeconds: r.top10_max_streak_seconds as number,
      top10TotalSeconds: r.top10_total_seconds as number,
      top100EnteredAt: (r.top100_entered_at as number | null) ?? undefined,
      top100MaxStreakSeconds: r.top100_max_streak_seconds as number,
      top100TotalSeconds: r.top100_total_seconds as number,
      rankedAt: (r.ranked_at as number | null) ?? undefined,
    });
  }

  const {pairs, pairKeys} = loadPairAggregates(db, ladderId, indexByVersionId);
  const families = stats.loadAgentLadderStatsMap(db, ladderId);
  const warmStart = new Float64Array(entries.map(v => (v.elo - 1500) / ratings.ELO_SCALE));

  const frozenStandings = isArchived
    ? new Map(
      entries.map(v => [
        v.versionId,
        {
          role: v.role,
          gxe: v.gxe,
          maxGxe: v.maxGxe,
          maxGxeAt: v.maxGxeAt,
          rankCurrent: v.rankCurrent,
          rankMin: v.rankMin,
          rankMax: v.rankMax,
          bestRank: v.bestRank,
          bestRankAt: v.bestRankAt,
        },
      ])
    )
    : undefined;

  const lastMatchSec = prevMatchSec ?? (
    db.prepare('SELECT MAX(completed_at) AS ts FROM matches WHERE ladder_id = ?')
      .get(ladderId) as {ts: number | null} | undefined
  )?.ts ?? undefined;

  const model = ratings.ratingModelForTeamMode(ladder?.team);
  const res = applyRatingsToEntriesAndFamilies({
    entries,
    pairs,
    anchorIndex,
    nowSec,
    prevMatchSec: lastMatchSec,
    creditClock: !isArchived && prevMatchSec !== undefined,
    families,
    warmStartTheta: warmStart,
    model,
  });

  if (frozenStandings) {
    for (const v of entries) {
      const snap = frozenStandings.get(v.versionId);
      if (!snap) continue;
      v.role = snap.role;
      v.gxe = snap.gxe;
      v.maxGxe = snap.maxGxe;
      v.maxGxeAt = snap.maxGxeAt;
      v.rankCurrent = snap.rankCurrent;
      v.rankMin = snap.rankMin;
      v.rankMax = snap.rankMax;
      v.bestRank = snap.bestRank;
      v.bestRankAt = snap.bestRankAt;
    }
  }

  persistComputedEntries(db, ladderId, entries);
  updatePairAggregateLos(db, ladderId, pairKeys, res);
  stats.upsertAgentLadderStatsMap(db, ladderId, families);

  if (bucketAt !== undefined) {
    const active = entries.filter(
      v => (v.role === 'champion' || v.role === 'challenger') && v.matches > 0
    );
    if (active.length > 0) {
      upsertRatingSnapshots(db, ladderId, bucketAt, active);
    }
  }

  return res;
}

function persistComputedEntries(
  db: DatabaseSync,
  ladderId: string,
  entries: readonly EditableLadderEntry[]
) {
  const updateEntry = db.prepare(`
    UPDATE ladder_entries
    SET role = ?,
        elo = ?,
        se = ?,
        gxe = ?,
        rank_current = ?,
        rank_min = ?,
        rank_max = ?,
        best_rank = ?,
        best_rank_at = ?,
        max_elo = ?,
        max_elo_se = ?,
        max_elo_at = ?,
        max_gxe = ?,
        max_gxe_at = ?,
        top1_entered_at = ?,
        top1_max_streak_seconds = ?,
        top1_total_seconds = ?,
        top10_entered_at = ?,
        top10_max_streak_seconds = ?,
        top10_total_seconds = ?,
        top100_entered_at = ?,
        top100_max_streak_seconds = ?,
        top100_total_seconds = ?,
        ranked_at = ?
    WHERE ladder_id = ? AND version_id = ?
  `);

  for (const v of entries) {
    updateEntry.run(
      v.role,
      v.elo,
      v.se,
      v.gxe,
      v.rankCurrent ?? null,
      v.rankMin ?? null,
      v.rankMax ?? null,
      v.bestRank ?? null,
      v.bestRankAt ?? null,
      v.maxElo ?? null,
      v.maxEloSe ?? null,
      v.maxEloAt ?? null,
      v.maxGxe ?? null,
      v.maxGxeAt ?? null,
      v.top1EnteredAt ?? null,
      v.top1MaxStreakSeconds,
      v.top1TotalSeconds,
      v.top10EnteredAt ?? null,
      v.top10MaxStreakSeconds,
      v.top10TotalSeconds,
      v.top100EnteredAt ?? null,
      v.top100MaxStreakSeconds,
      v.top100TotalSeconds,
      v.rankedAt ?? null,
      ladderId,
      v.versionId
    );
  }
}

export interface ReplayLadderRatingsResult {
  ladderId: string;
  matchesReplayed: number;
  snapshotsWritten: number;
}

// Rebuilds derived rating, rank, peak, Top-K reign clock, pairwise LOS, and 4-hourly
// `rating_snapshots` state for a non-archived ladder by replaying its immutable `matches` ledger
// chronologically while preserving match counts, streaks, faults, telemetry, and retired/
// quarantined status. Computes the O(N * M^3) replay outside the write lock and acquires
// `BEGIN IMMEDIATE` only to verify no concurrent changes arrived and commit derived tables.
export function replayLadderRatings(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  ladderId: string
): ReplayLadderRatingsResult {
  const readSnapshot = () => {
    const ladder = getLadder(db, ladderId);
    if (!ladder) throw new Error(`Ladder "${ladderId}" not found`);
    if (ladder.status === 'archived') {
      throw new Error(`Cannot replay ratings on archived ladder "${ladderId}"`);
    }
    const rawEntries = db.prepare(`
      SELECT
        le.version_id,
        av.agent_id,
        le.role,
        le.is_anchor,
        le.retired_at
      FROM ladder_entries le
      JOIN agent_versions av ON av.id = le.version_id
      WHERE le.ladder_id = ?
      ORDER BY le.version_id ASC
    `).all(ladderId) as Array<{
      version_id: number;
      agent_id: number;
      role: EntryRole;
      is_anchor: number;
      retired_at: number | null;
    }>;
    const matchRows = db.prepare(`
      SELECT id, p1_version_id, p2_version_id, outcome, category, completed_at
      FROM matches
      WHERE ladder_id = ?
      ORDER BY completed_at ASC, id ASC
    `).all(ladderId) as Array<{
      id: string;
      p1_version_id: number;
      p2_version_id: number;
      outcome: ratings.GameOutcome;
      category: string;
      completed_at: number;
    }>;
    const existingFamilies = stats.loadAgentLadderStatsMap(db, ladderId);
    const events = entryEvents.getLadderEntryEvents(db, ladderId);
    const entryFingerprint = rawEntries
      .map(r => `${r.version_id}:${r.role}:${r.is_anchor}:${r.retired_at ?? ''}`)
      .join(',');
    const eventFingerprint = events
      .map(e => `${e.id}:${e.versionId}:${e.event}:${e.at}`)
      .join(',');
    const fingerprint = `${entryFingerprint}|${eventFingerprint}`;
    const lastMatch = matchRows[matchRows.length - 1];
    return {
      ladderTeam: ladder.team,
      rawEntries,
      matchRows,
      existingFamilies,
      events,
      fingerprint,
      matchCount: matchRows.length,
      lastMatchKey: lastMatch ? `${lastMatch.completed_at}:${lastMatch.id}` : '',
    };
  };

  const computeReplay = (snap: ReturnType<typeof readSnapshot>) => {
    const {ladderTeam, rawEntries, matchRows, existingFamilies, events} = snap;
    const model = ratings.ratingModelForTeamMode(ladderTeam);
    const entries: EditableLadderEntry[] = [];
    const finalRoles: EntryRole[] = [];
    const retiredAtByIdx: Array<number | undefined> = [];
    const indexByVersionId = new Map<number, number>();
    let anchorIndex = -1;

    for (let i = 0; i < rawEntries.length; i++) {
      const r = rawEntries[i];
      indexByVersionId.set(r.version_id, i);
      if (r.is_anchor === 1 && anchorIndex === -1) anchorIndex = i;
      finalRoles.push(r.role);
      retiredAtByIdx.push(r.retired_at ?? undefined);
      entries.push({
        versionId: r.version_id,
        agentId: r.agent_id,
        role: r.role === 'retired' && r.retired_at === null ? 'retired' : 'challenger',
        isAnchor: r.is_anchor,
        elo: 1500,
        se: 350,
        gxe: 50,
        matches: 0,
        top1MaxStreakSeconds: 0,
        top1TotalSeconds: 0,
        top10MaxStreakSeconds: 0,
        top10TotalSeconds: 0,
        top100MaxStreakSeconds: 0,
        top100TotalSeconds: 0,
      });
    }

    const hasEventsByIdx = new Uint8Array(entries.length);
    const hasQuarantineEventByIdx = new Uint8Array(entries.length);
    const transitions: Array<{
      idx: number;
      event: 'retired' | 'quarantined' | 'reactivated' | 'restored';
      at: number;
      id: number;
    }> = [];
    for (const ev of events) {
      const idx = indexByVersionId.get(ev.versionId);
      if (idx === undefined) continue;
      hasEventsByIdx[idx] = 1;
      if (ev.event === 'quarantined') hasQuarantineEventByIdx[idx] = 1;
      if (ev.event !== 'activated') {
        transitions.push({idx, event: ev.event, at: ev.at, id: ev.id});
      }
    }

    // Legacy fallback for pre-migration quarantined entries without a recorded `'quarantined'`
    // event: keep them active during their played career and quarantine after their last match.
    const lastMatchAtByIdx = new Map<number, number>();
    for (const m of matchRows) {
      const i1 = indexByVersionId.get(m.p1_version_id);
      const i2 = indexByVersionId.get(m.p2_version_id);
      if (i1 !== undefined) lastMatchAtByIdx.set(i1, m.completed_at);
      if (i2 !== undefined) lastMatchAtByIdx.set(i2, m.completed_at);
    }
    for (let i = 0; i < entries.length; i++) {
      if (
        finalRoles[i] === 'quarantined' &&
        !hasQuarantineEventByIdx[i] &&
        !lastMatchAtByIdx.has(i)
      ) {
        entries[i].role = 'quarantined';
      }
    }

    const families = new Map<number, stats.AgentLadderStatsRow>();
    for (const agentId of existingFamilies.keys()) {
      families.set(agentId, stats.createEmptyAgentLadderStats(agentId));
    }

    type ReplayPair = ratings.PairMatchCounts & {lowVersionId: number; highVersionId: number};
    const pairMap = new Map<string, ReplayPair>();
    const pairsList: ReplayPair[] = [];
    const warmStartTheta = new Float64Array(entries.length);
    const snapshotsByBucket = new Map<number, Map<number, RatingSnapshotInput>>();
    const matchEloUpdates: Array<{
      id: string;
      p1EloBefore: number;
      p1EloAfter: number;
      p2EloBefore: number;
      p2EloAfter: number;
    }> = [];
    let prevMatchSec: number | undefined;
    let lastRes: ratings.RatingResult | undefined;

    const recordActiveSnapshots = (bucketAt: number) => {
      let bucketMap = snapshotsByBucket.get(bucketAt);
      if (!bucketMap) {
        bucketMap = new Map();
        snapshotsByBucket.set(bucketAt, bucketMap);
      }
      for (const v of entries) {
        if ((v.role === 'champion' || v.role === 'challenger') && v.matches > 0) {
          bucketMap.set(v.versionId, {
            versionId: v.versionId,
            matches: v.matches,
            elo: v.elo,
            se: v.se,
            gxe: v.gxe,
            rankCurrent: v.rankCurrent,
            rankMin: v.rankMin,
            rankMax: v.rankMax,
            bestRank: v.bestRank,
          });
        }
      }
    };

    let transitionPtr = 0;
    let lastTransitionAt: number | undefined;
    const isDeactivatingEvent = (ev: (typeof transitions)[number]) =>
      ev.event === 'retired' || ev.event === 'quarantined';
    const applyTransitionsUpTo = (cutoffAt: number, includeDeactivateAtCutoff: boolean) => {
      while (transitionPtr < transitions.length) {
        const first = transitions[transitionPtr];
        if (first.at > cutoffAt) break;
        if (first.at === cutoffAt && !includeDeactivateAtCutoff && isDeactivatingEvent(first)) {
          break;
        }
        const groupAt = first.at;
        let anyChanged = false;
        while (transitionPtr < transitions.length && transitions[transitionPtr].at === groupAt) {
          const ev = transitions[transitionPtr];
          if (ev.at === cutoffAt && !includeDeactivateAtCutoff && isDeactivatingEvent(ev)) break;
          const nextRole: EntryRole =
            ev.event === 'retired'
              ? 'retired'
              : ev.event === 'quarantined'
                ? 'quarantined'
                : 'challenger';
          if (entries[ev.idx].role !== nextRole) {
            entries[ev.idx].role = nextRole;
            anyChanged = true;
          }
          transitionPtr++;
        }
        if (anyChanged && prevMatchSec !== undefined) {
          lastTransitionAt = groupAt;
          lastRes = applyRatingsToEntriesAndFamilies({
            entries,
            pairs: pairsList,
            anchorIndex,
            nowSec: groupAt,
            prevMatchSec,
            creditClock: false,
            families,
            warmStartTheta,
            model,
          });
          warmStartTheta.set(lastRes.theta);
          recordActiveSnapshots(snapshotBucketAt(groupAt));
        }
      }
    };

    for (const m of matchRows) {
      const idx1 = indexByVersionId.get(m.p1_version_id);
      const idx2 = indexByVersionId.get(m.p2_version_id);
      if (idx1 === undefined || idx2 === undefined) continue;

      applyTransitionsUpTo(m.completed_at, false);

      entries[idx1].matches++;
      entries[idx2].matches++;

      const lowVersionId = Math.min(m.p1_version_id, m.p2_version_id);
      const highVersionId = Math.max(m.p1_version_id, m.p2_version_id);
      const p1IsLow = m.p1_version_id === lowVersionId;
      const lowIdx = p1IsLow ? idx1 : idx2;
      const highIdx = p1IsLow ? idx2 : idx1;
      const key = `${lowIdx}:${highIdx}`;
      let pair = pairMap.get(key);
      if (!pair) {
        pair = {
          i: lowIdx,
          j: highIdx,
          lowVersionId,
          highVersionId,
          ww: 0,
          wt: 0,
          split: 0,
          tl: 0,
          ll: 0,
        };
        pairMap.set(key, pair);
        pairsList.push(pair);
      }

      const d: ratings.MatchCategoryDeltas = model === 'series'
        ? (() => {
          const eff: ratings.GameOutcome = p1IsLow
            ? m.outcome
            : m.outcome === 'W' ? 'L' : m.outcome === 'L' ? 'W' : 'T';
          return {
            ww: eff === 'W' ? 1 : 0,
            wt: 0,
            split: eff === 'T' ? 1 : 0,
            tl: 0,
            ll: eff === 'L' ? 1 : 0,
          };
        })()
        : ratings.matchCategoryDeltas(m.category as ratings.MatchCategory, !p1IsLow);
      pair.ww += d.ww;
      pair.wt += d.wt;
      pair.split += d.split;
      pair.tl += d.tl;
      pair.ll += d.ll;

      for (let eIdx = 0; eIdx < entries.length; eIdx++) {
        if (
          !hasEventsByIdx[eIdx] &&
          finalRoles[eIdx] === 'retired' &&
          retiredAtByIdx[eIdx] !== undefined
        ) {
          entries[eIdx].role = m.completed_at >= retiredAtByIdx[eIdx]! ? 'retired' : 'challenger';
        } else if (finalRoles[eIdx] === 'quarantined' && !hasQuarantineEventByIdx[eIdx]) {
          const lastAt = lastMatchAtByIdx.get(eIdx);
          entries[eIdx].role = lastAt !== undefined && m.completed_at <= lastAt
            ? 'challenger'
            : 'quarantined';
        }
      }

      const p1EloBefore = entries[idx1].elo;
      const p2EloBefore = entries[idx2].elo;

      lastRes = applyRatingsToEntriesAndFamilies({
        entries,
        pairs: pairsList,
        anchorIndex,
        nowSec: m.completed_at,
        prevMatchSec,
        families,
        warmStartTheta,
        model,
      });
      matchEloUpdates.push({
        id: m.id,
        p1EloBefore,
        p1EloAfter: entries[idx1].elo,
        p2EloBefore,
        p2EloAfter: entries[idx2].elo,
      });
      warmStartTheta.set(lastRes.theta);
      prevMatchSec = m.completed_at;
      recordActiveSnapshots(snapshotBucketAt(m.completed_at));
      applyTransitionsUpTo(m.completed_at, true);
    }

    applyTransitionsUpTo(Number.POSITIVE_INFINITY, true);

    let roleChanged = false;
    for (let i = 0; i < entries.length; i++) {
      if (
        (finalRoles[i] === 'retired' || finalRoles[i] === 'quarantined') &&
        entries[i].role !== finalRoles[i]
      ) {
        entries[i].role = finalRoles[i];
        roleChanged = true;
      }
    }

    if (!lastRes || roleChanged) {
      const finalNowSec = Math.max(prevMatchSec ?? 0, lastTransitionAt ?? 0) ||
        Math.floor(Date.now() / 1000);
      lastRes = applyRatingsToEntriesAndFamilies({
        entries,
        pairs: pairsList,
        anchorIndex,
        nowSec: finalNowSec,
        prevMatchSec: undefined,
        creditClock: false,
        families,
        warmStartTheta,
        model,
      });
      if (roleChanged && prevMatchSec !== undefined) {
        recordActiveSnapshots(snapshotBucketAt(finalNowSec));
      }
    }

    return {
      entries,
      pairsList,
      families,
      lastRes,
      snapshotsByBucket,
      matchEloUpdates,
      matchesReplayed: matchRows.length,
    };
  };

  const MAX_OUT_OF_LOCK_RETRIES = 4;
  for (let attempt = 0; attempt <= MAX_OUT_OF_LOCK_RETRIES; attempt++) {
    const preSnap = readSnapshot();
    const preComputed = computeReplay(preSnap);
    const isFinalAttempt = attempt === MAX_OUT_OF_LOCK_RETRIES;

    const result = inTransaction(() => {
      const liveSnap = readSnapshot();
      const unchanged =
        liveSnap.fingerprint === preSnap.fingerprint &&
        liveSnap.matchCount === preSnap.matchCount &&
        liveSnap.lastMatchKey === preSnap.lastMatchKey;
      if (!unchanged && !isFinalAttempt) return undefined;
      const computed = unchanged ? preComputed : computeReplay(liveSnap);

      db.prepare('DELETE FROM rating_snapshots WHERE ladder_id = ?').run(ladderId);
      let snapshotsWritten = 0;
      for (const [bucketAt, bucketMap] of computed.snapshotsByBucket) {
        const rows = [...bucketMap.values()];
        if (rows.length > 0) {
          upsertRatingSnapshots(db, ladderId, bucketAt, rows);
          snapshotsWritten += rows.length;
        }
      }

      persistComputedEntries(db, ladderId, computed.entries);
      updatePairAggregateLos(db, ladderId, computed.pairsList, computed.lastRes);
      stats.upsertAgentLadderStatsMap(db, ladderId, computed.families);

      const updateMatchElo = db.prepare(`
        UPDATE matches
        SET p1_elo_before = ?, p1_elo_after = ?, p2_elo_before = ?, p2_elo_after = ?
        WHERE id = ?
      `);
      for (const u of computed.matchEloUpdates) {
        updateMatchElo.run(u.p1EloBefore, u.p1EloAfter, u.p2EloBefore, u.p2EloAfter, u.id);
      }

      return {
        ladderId,
        matchesReplayed: computed.matchesReplayed,
        snapshotsWritten,
      };
    });
    if (result) return result;
  }
  throw new Error(`Failed to replay ladder "${ladderId}"`);
}

export function setLadderAnchor(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  ladderId: string,
  versionId: number,
  now = Math.floor(Date.now() / 1000)
) {
  inTransaction(() => {
    const ladder = getLadder(db, ladderId);
    if (!ladder) throw new Error(`Ladder "${ladderId}" not found`);
    if (ladder.status === 'archived') {
      throw new Error(`Cannot change anchor on archived ladder "${ladderId}"`);
    }
    const entry = db.prepare(`
      SELECT le.role, le.is_anchor, av.agent_id, av.smoke_status, a.status AS agent_status
      FROM ladder_entries le
      JOIN agent_versions av ON av.id = le.version_id
      JOIN agents a ON a.id = av.agent_id
      WHERE le.ladder_id = ? AND le.version_id = ?
    `).get(ladderId, versionId) as {
      role: EntryRole;
      is_anchor: number;
      agent_id: number;
      smoke_status: string;
      agent_status: string;
    } | undefined;
    if (!entry) {
      throw new Error(`Version ${versionId} has no entry on ladder "${ladderId}"`);
    }

    const prevAnchors = db.prepare(`
      SELECT DISTINCT av.agent_id
      FROM ladder_entries le
      JOIN agent_versions av ON av.id = le.version_id
      WHERE le.ladder_id = ? AND le.is_anchor = 1
    `).all(ladderId) as Array<{agent_id: number}>;

    db.prepare('UPDATE ladder_entries SET is_anchor = 0 WHERE ladder_id = ?').run(ladderId);
    if (
      entry.role === 'retired' &&
      entry.smoke_status === 'passed' &&
      entry.agent_status !== 'disabled'
    ) {
      db.prepare(`
        UPDATE ladder_entries
        SET is_anchor = 1, role = 'challenger', retired_at = NULL
        WHERE ladder_id = ? AND version_id = ?
      `).run(ladderId, versionId);
      entryEvents.recordLadderEntryEvent(db, ladderId, versionId, 'restored', now);
    } else {
      db.prepare(
        'UPDATE ladder_entries SET is_anchor = 1 WHERE ladder_id = ? AND version_id = ?'
      ).run(ladderId, versionId);
    }

    // Waive the 14-day cooldown on this ladder slot when a version is newly marked as the anchor
    // so its owner can immediately upload a competitive entry alongside the fixed anchor slot.
    if (entry.is_anchor === 0) {
      refundAgentLadderCooldown(db, entry.agent_id, ladder.slot, now);
    }

    // If an agent previously held the anchor alongside 2 other active versions, clearing
    // `is_anchor = 0` leaves 3 non-anchor active versions—trim excess back to the 2-version cap.
    for (const prev of prevAnchors) {
      trimExcessNonAnchorEntries(db, {ladderId, agentId: prev.agent_id, maxActive: 2, now});
    }

    recomputeLadderRatings(db, ladderId, now, undefined, snapshotBucketAt(now));
  });
}

// Retires a single active version on one specific ladder without affecting the project's
// per-ladder qualification grants or entries on other ladders. Historical match edges stay intact
// in the Davidson graph while any remaining challenger is promoted to champion on recompute.
export function retireLadderEntry(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  ladderId: string,
  versionId: number,
  now = Math.floor(Date.now() / 1000)
) {
  inTransaction(() => {
    const ladder = getLadder(db, ladderId);
    if (!ladder) {
      throw httpError(404, `Unknown ladder "${ladderId}"`);
    }
    const row = db.prepare(`
      SELECT role, is_anchor, matchmaking_weight
      FROM ladder_entries
      WHERE ladder_id = ? AND version_id = ?
    `).get(ladderId, versionId) as {
      role: EntryRole;
      is_anchor: number;
      matchmaking_weight: number | null;
    } | undefined;
    if (!row) {
      throw httpError(
        404,
        `No ladder entry found on "${ladderId}" for versionId ${versionId}`
      );
    }
    if (row.is_anchor === 1) {
      throw httpError(
        400,
        `Cannot retire the 1500 Elo anchor on "${ladderId}" — assign a new anchor first.`
      );
    }
    if (row.role !== 'champion' && row.role !== 'challenger') {
      throw httpError(
        409,
        `Entry on "${ladderId}" is not active (current role: ${row.role})`
      );
    }

    retireActiveLadderEntry(db, ladderId, versionId, now);

    if (ladder.status !== 'archived') {
      recomputeLadderRatings(db, ladderId, now, undefined, snapshotBucketAt(now));
    }
  });
}
