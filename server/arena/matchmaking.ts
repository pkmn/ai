import type * as db from '../../db';
import {isEntryRanked} from '../../db/ladder-entries';
import * as ratings from '../ratings';

import {SchedulerSnapshot} from './types';

export interface LadderMatchStateInput {
  ladder: Pick<db.LadderRow, 'id' | 'status' | 'min'> & {
    team?: db.TeamMode;
    matchmakingWeight?: number;
    agentWeightEpoch?: number;
  };
  entries: ReadonlyArray<{
    versionId: number;
    agentId: number;
    role: string;
    elo: number;
    se: number;
    matches: number;
    rankedAt?: number;
    matchmakingWeight?: number;
  }>;
  pairs: ReadonlyArray<{
    lowVersionId: number;
    highVersionId: number;
    ww: number;
    wt: number;
    split: number;
    tl: number;
    ll: number;
  }>;
  lastMatchNumber?: number;
  rosterAgentIds?: ReadonlySet<number>;
  unavailableVersionIds?: ReadonlySet<number>;
  residencyMultipliers?: Float64Array;
}

export function buildLadderMatchState(
  input: LadderMatchStateInput
): ratings.LadderMatchState | undefined {
  const {
    ladder,
    entries,
    pairs,
    lastMatchNumber = 0,
    rosterAgentIds,
    unavailableVersionIds,
    residencyMultipliers,
  } = input;
  if (ladder.status !== 'active' && ladder.status !== 'settling') return undefined;
  const isPlayableEntry = (e: (typeof entries)[number]) =>
    e.role !== 'retired' && e.role !== 'quarantined' &&
    e.matchmakingWeight !== 0 &&
    (!rosterAgentIds || rosterAgentIds.has(e.agentId)) &&
    !unavailableVersionIds?.has(e.versionId);
  const activeEntries = entries.filter(isPlayableEntry);
  const distinctAgents = new Set(activeEntries.map(e => e.agentId));
  const minActiveAgents = ladder.status === 'settling' ? 2 : Math.max(2, ladder.min);
  if (distinctAgents.size < minActiveAgents) return undefined;
  if (rosterAgentIds && rosterAgentIds.size < Math.max(2, ladder.min)) return undefined;

  const M = entries.length;
  const indexByVersion = new Map<number, number>();
  const activeIndices: number[] = [];
  const agentIds = new Int32Array(M);
  const versionIds = new Int32Array(M);
  const theta = new Float64Array(M);
  const sigma = new Float64Array(M);
  const agentMatches = new Int32Array(M);
  const pairMatches = new Int32Array(M * M);

  // Guard ranked-vs-ranked pairs while provisional entries remain on a settling ladder; once all
  // active entries are ranked (settled), lift the guard so close top races keep playing out until
  // an admin manually archives the season.
  const isSettling = ladder.status === 'settling' && activeEntries.some(e => !isEntryRanked(e));
  const rankedAgents = isSettling ? new Uint8Array(M) : undefined;
  let agentWeights: Uint8Array | undefined;

  for (let i = 0; i < M; i++) {
    const e = entries[i];
    indexByVersion.set(e.versionId, i);
    if (isPlayableEntry(e)) activeIndices.push(i);
    agentIds[i] = e.agentId;
    versionIds[i] = e.versionId;
    theta[i] = (e.elo - 1500) / ratings.ELO_SCALE;
    sigma[i] = e.se / ratings.ELO_SCALE;
    agentMatches[i] = e.matches;
    if (rankedAgents && isEntryRanked(e)) {
      rankedAgents[i] = 1;
    }
    if (e.matchmakingWeight !== undefined && e.matchmakingWeight > 0) {
      if (!agentWeights) agentWeights = new Uint8Array(M);
      agentWeights[i] = e.matchmakingWeight;
    }
  }

  const pairCounts: ratings.PairMatchCounts[] = [];
  let ladderMatchCount = 0;
  for (const pair of pairs) {
    const count = pair.ww + pair.wt + pair.split + pair.tl + pair.ll;
    ladderMatchCount += count;
    const i = indexByVersion.get(pair.lowVersionId);
    const j = indexByVersion.get(pair.highVersionId);
    if (i !== undefined && j !== undefined) {
      pairMatches[i * M + j] = count;
      pairMatches[j * M + i] = count;
      if (count > 0) {
        pairCounts.push({
          i,
          j,
          ww: pair.ww,
          wt: pair.wt,
          split: pair.split,
          tl: pair.tl,
          ll: pair.ll,
        });
      }
    }
  }

  const ratingModel = ratings.ratingModelForTeamMode(ladder.team);
  const solved = pairCounts.length > 0
    ? ratings.computeIndexedCovariance(entries, pairs, {model: ratingModel})
    : undefined;

  return {
    id: ladder.id,
    activeAgentIndices: activeIndices,
    agentIds,
    minAgents: minActiveAgents,
    theta,
    sigma,
    covariance: solved?.covariance,
    degree: solved?.degree,
    ratingModel,
    sigmaTau: solved?.sigmaTau,
    tieKappa: solved?.tieKappa,
    tieNu: solved?.tieNu,
    agentMatches,
    pairMatches,
    lastMatchNumber,
    residencyMultipliers,
    ...(isSettling ? {settling: true, rankedAgents} : {}),
    ...(ladder.matchmakingWeight !== undefined
      ? {matchmakingWeight: ladder.matchmakingWeight}
      : {}),
    ...(agentWeights ? {agentWeights, versionIds} : {}),
    ...(ladder.agentWeightEpoch !== undefined ? {agentWeightEpoch: ladder.agentWeightEpoch} : {}),
    ladderMatchCount,
  };
}

export interface MatchmakingAgentData {
  versionId: number;
  name: string;
  version: string;
  href?: string;
  elo: number;
  se: number;
  matches: number;
  hot: boolean;
  playable: boolean;
  pausedByWeight?: boolean;
  unavailable?: boolean;
  ranked: boolean;
  matchmakingWeight?: number;
}

export interface MatchmakingLadderAging {
  lastMatchNumber: number;
  wait: number;
  maxWait: number;
  multiplier: number;
  starved: boolean;
}

export interface MatchmakingLadderResidency {
  hotCount: number;
  coldCount: number;
  unavailableAgents: Array<{name: string; version: string}>;
}

export interface MatchmakingLadderSummary {
  id: string;
  slot: db.LadderSlot;
  name: string;
  status: db.LadderStatus;
  activeCount: number;
  matchmakingWeight?: number;
  agentWeightEpoch: number;
  ladderMatchCount: number;
  pausedByWeight?: boolean;
  aging: MatchmakingLadderAging;
  residency: MatchmakingLadderResidency;
  anchorIndex: number;
  agents: MatchmakingAgentData[];
  pairs: ratings.PairMatchCounts[];
  matchState?: ratings.LadderMatchState;
  evaluation?: ratings.LadderPairEvaluation;
  topPair?: {
    agentI: number;
    agentJ: number;
    breakdown: ratings.MatchPickBreakdown;
  };
}

export interface MatchmakingSnapshot {
  globalMatchCount: number;
  ladderWeightEpoch: number;
  ladderWeightStep: number;
  configuredLadderWeightTotal: number;
  hasAnyLadderWeight: boolean;
  configuredNormalBudget: number;
  effectiveNormalWeight: number;
  exploit: number;
  agingRate: number;
  maxWaitCycles: number;
  hasResidency: boolean;
  ladders: MatchmakingLadderSummary[];
  playableLadders: MatchmakingLadderSummary[];
  nextGlobalLadderId?: string;
}

export function loadPlayablePoolsRoster(
  database: db.Database,
  ladder: Pick<db.LadderRow, 'id' | 'status' | 'team'>,
  entries: ReadonlyArray<{role: db.EntryRole; agentId: number}>
): db.LadderRosterEntry[] | undefined {
  if (ladder.team !== 'pools') return undefined;
  const playableAgents = new Set(entries.filter(e => e.role !== 'retired').map(e => e.agentId));
  return database.getPlayableRosterForLadder(ladder.id, ladder.status, playableAgents);
}

function summarizeLadderWeights(
  candidateLadders: ReadonlyArray<{matchmakingWeight?: number}>
): {configuredLadderWeightTotal: number; hasAnyLadderWeight: boolean} {
  const configuredLadderWeightTotal = candidateLadders.reduce(
    (sum, l) => sum + (l.matchmakingWeight ?? 0),
    0
  );
  const hasAnyLadderWeight =
    configuredLadderWeightTotal > 0 ||
    candidateLadders.some(l => l.matchmakingWeight !== undefined);
  return {configuredLadderWeightTotal, hasAnyLadderWeight};
}

export function buildMatchmakingSnapshot(
  database: db.Database,
  opts: {
    scheduler?: SchedulerSnapshot;
    resolveHref?: (
      slug: string,
      name: string,
      ladder: db.LadderRow,
      version?: string
    ) => string | undefined;
    ladders?: readonly db.LadderRow[];
    includeAging?: boolean;
    preloaded?: ReadonlyMap<string, {
      entries: db.LeaderboardEntryView[];
      pairs: db.PairAggregateRow[];
    }>;
  } = {}
): MatchmakingSnapshot {
  const {scheduler, resolveHref, preloaded} = opts;
  const includeAging = opts.includeAging ?? true;
  const ladderWeightEpoch = database.getLadderWeightEpoch();
  const currentLadders = opts.ladders ?? database.getPlayableLadders();
  const candidateLadders = currentLadders.filter(
    l => l.status === 'active' || l.status === 'settling'
  );
  const seqFallback = includeAging && !scheduler && candidateLadders.length > 0
    ? database.getLadderMatchSequenceSummary(candidateLadders.map(l => l.id))
    : undefined;
  const globalMatchCount = includeAging
    ? (scheduler?.globalMatchCount ?? seqFallback?.globalMatchCount ?? 0)
    : 0;
  const vpsGlobalMatchCount = seqFallback?.globalMatchCount ?? database.getTotalMatchCount();
  const ladderWeightStep = Math.max(0, vpsGlobalMatchCount - ladderWeightEpoch);
  const lastMatchByLadder = includeAging
    ? (scheduler?.lastMatchByLadder ?? seqFallback?.lastMatchByLadder ?? {})
    : {};
  const hotSet = scheduler ? new Set(scheduler.hotVersionIds) : undefined;
  const unavailSet = scheduler ? new Set(scheduler.unavailableVersionIds) : undefined;

  const ladders: MatchmakingLadderSummary[] = [];

  for (const ladder of candidateLadders) {
    const cached = preloaded?.get(ladder.id);
    const entries = cached?.entries ?? database.getLeaderboardEntries(ladder.id);
    const pairAggs = cached?.pairs ?? database.getPairAggregatesForLadder(ladder.id);
    const roster = loadPlayablePoolsRoster(database, ladder, entries);
    const rosterIds = roster ? new Set(roster.map(r => r.agentId)) : undefined;

    const indexByVersion = new Map<number, number>();
    let anchorIndex = -1;
    let hotCount = 0;
    let coldCount = 0;
    const unavailableAgents: Array<{name: string; version: string}> = [];

    const agents: MatchmakingAgentData[] = entries.map((e, idx) => {
      indexByVersion.set(e.versionId, idx);
      if (e.isAnchor) anchorIndex = idx;
      const inRoster = !rosterIds || rosterIds.has(e.agentId);
      const roleActive = e.role === 'champion' || e.role === 'challenger';
      const available = !unavailSet?.has(e.versionId);
      const pausedByWeight = roleActive && inRoster && available && e.matchmakingWeight === 0;
      const playable = roleActive && inRoster && available && !pausedByWeight;
      const hot = hotSet ? hotSet.has(e.versionId) : true;
      if (roleActive && inRoster) {
        if (!available) {
          unavailableAgents.push({name: e.agentName, version: e.version});
        } else if (hotSet !== undefined) {
          if (hot) hotCount++;
          else coldCount++;
        }
      }
      return {
        versionId: e.versionId,
        name: e.agentName,
        version: e.version,
        ...(resolveHref ? {href: resolveHref(e.agentSlug, e.agentName, ladder, e.version)} : {}),
        elo: e.elo,
        se: e.se,
        matches: e.matches,
        hot,
        playable,
        ...(pausedByWeight ? {pausedByWeight: true} : {}),
        ...(roleActive && inRoster && !available ? {unavailable: true} : {}),
        ranked: isEntryRanked(e),
        ...(e.matchmakingWeight !== undefined ? {matchmakingWeight: e.matchmakingWeight} : {}),
      };
    });

    const pairs: ratings.PairMatchCounts[] = [];
    let ladderMatchCount = 0;
    for (const p of pairAggs) {
      const n = p.ww + p.wt + p.split + p.tl + p.ll;
      if (n === 0) continue;
      ladderMatchCount += n;
      const i = indexByVersion.get(p.lowVersionId);
      const j = indexByVersion.get(p.highVersionId);
      if (i === undefined || j === undefined) continue;
      pairs.push({i, j, ww: p.ww, wt: p.wt, split: p.split, tl: p.tl, ll: p.ll});
    }

    const lastMatchNumber = lastMatchByLadder[ladder.id] ?? 0;
    const residencyMultipliers = hotSet
      ? ratings.computeResidencyMatrix(agents.map(a => a.hot))
      : undefined;
    const matchState = buildLadderMatchState({
      ladder,
      entries,
      pairs: pairAggs,
      lastMatchNumber,
      rosterAgentIds: rosterIds,
      unavailableVersionIds: unavailSet,
      residencyMultipliers,
    });
    const evaluation = matchState
      ? ratings.evaluateLadderMatchmaking(matchState, ratings.MATCHMAKING_EXPLOIT)
      : undefined;

    ladders.push({
      id: ladder.id,
      slot: ladder.slot,
      name: ladder.name,
      status: ladder.status,
      activeCount: matchState ? matchState.activeAgentIndices.length : 0,
      ...(ladder.matchmakingWeight !== undefined
        ? {matchmakingWeight: ladder.matchmakingWeight}
        : {}),
      agentWeightEpoch: ladder.agentWeightEpoch,
      ladderMatchCount,
      aging: {
        lastMatchNumber,
        wait: 0,
        maxWait: 0,
        multiplier: 1.0,
        starved: false,
      },
      residency: {
        hotCount,
        coldCount,
        unavailableAgents,
      },
      anchorIndex,
      agents,
      pairs,
      matchState,
      evaluation,
    });
  }

  const {configuredLadderWeightTotal, hasAnyLadderWeight} =
    summarizeLadderWeights(candidateLadders);
  const playableLadders = ladders.filter(l => l.matchState && l.evaluation);
  const schedule = ratings.resolveCrossLadderSchedule(
    playableLadders.filter(l => l.matchmakingWeight !== 0),
    {ladderWeightEpoch, configuredLadderWeightTotal, hasAnyLadderWeight}
  );
  const normalK = schedule.hasWeights ? schedule.unweighted.length : playableLadders.length;
  const normalScale = schedule.hasWeights ? schedule.effectiveNormalWeight / 100 : 1.0;
  const maxWait = normalK > 0 && normalScale > 0
    ? Math.ceil((ratings.MATCHMAKING_MAX_WAIT_CYCLES * normalK) / normalScale)
    : 0;

  for (const l of ladders) {
    if (
      l.matchmakingWeight === 0 ||
      (schedule.hasWeights &&
        l.matchmakingWeight === undefined &&
        schedule.configuredNormalBudget === 0)
    ) {
      l.pausedByWeight = true;
    }
  }

  for (const l of playableLadders) {
    const isNormalPool = !schedule.hasWeights || (
      l.matchmakingWeight === undefined && schedule.effectiveNormalWeight > 0
    );
    const wait = Math.max(0, globalMatchCount - l.aging.lastMatchNumber);
    const aging = isNormalPool && normalK > 0 && normalScale > 0
      ? 1 + ratings.MATCHMAKING_AGING_RATE * ((wait * normalScale) / normalK)
      : 1.0;
    l.aging.wait = wait;
    l.aging.maxWait = isNormalPool ? maxWait : 0;
    l.aging.multiplier = aging;
    l.aging.starved = isNormalPool && maxWait > 0 && wait >= maxWait;

    const featured = l.evaluation!.featuredAgent;
    const bestPair = featured
      ? l.evaluation!.pairs.find(
        p => !p.guarded && (p.agentI === featured.index || p.agentJ === featured.index)
      )
      : l.evaluation!.pairs.find(p => !p.guarded);
    if (bestPair) {
      l.topPair = {
        agentI: bestPair.agentI,
        agentJ: bestPair.agentJ,
        breakdown: ratings.toPickBreakdown(
          bestPair,
          aging,
          l.matchmakingWeight !== undefined && l.matchmakingWeight > 0
            ? l.matchmakingWeight
            : undefined
        ),
      };
    }
  }

  let nextGlobalLadderId: string | undefined;
  if (includeAging && playableLadders.length > 0) {
    let pickNormal = !schedule.hasWeights;
    if (schedule.hasWeights && schedule.weightedBuckets.length > 0) {
      const picked = ratings.selectWeightedBucket(
        schedule.weightedBuckets,
        ladderWeightStep
      );
      if (picked?.value) {
        if (picked.value.topPair) nextGlobalLadderId = picked.value.id;
      } else if (picked) {
        pickNormal = true;
      }
    }
    if (pickNormal) {
      const normalLadders = schedule.hasWeights ? schedule.unweighted : playableLadders;
      const starved = normalLadders.filter(l => l.aging.starved);
      const pool = starved.length > 0 ? starved : normalLadders;
      let bestScore = -1;
      for (const l of pool) {
        if (!l.topPair) continue;
        if (l.topPair.breakdown.score > bestScore) {
          bestScore = l.topPair.breakdown.score;
          nextGlobalLadderId = l.id;
        }
      }
    }
  }

  return {
    globalMatchCount,
    ladderWeightEpoch,
    ladderWeightStep,
    configuredLadderWeightTotal,
    hasAnyLadderWeight: schedule.hasWeights,
    configuredNormalBudget: schedule.configuredNormalBudget,
    effectiveNormalWeight: schedule.effectiveNormalWeight,
    exploit: ratings.MATCHMAKING_EXPLOIT,
    agingRate: ratings.MATCHMAKING_AGING_RATE,
    maxWaitCycles: ratings.MATCHMAKING_MAX_WAIT_CYCLES,
    hasResidency: hotSet !== undefined,
    ladders,
    playableLadders,
    nextGlobalLadderId,
  };
}

export interface PreloadedLadderData {
  entries: db.LeaderboardEntryView[];
  pairs: db.PairAggregateRow[];
  params?: ratings.RatingModelParams;
}

export function projectArenaPrecision(
  database: db.Database,
  opts: {
    targetLadderIds?: ReadonlySet<string>;
    nowSeconds: number;
    mode?: 'full' | 'settling';
    preloaded?: ReadonlyMap<string, PreloadedLadderData>;
  }
): ratings.ArenaPrecisionReport {
  const {targetLadderIds, nowSeconds, mode = 'full', preloaded} = opts;
  const allPlayable = database.getPlayableLadders().filter(
    l => l.status === 'active' || l.status === 'settling'
  );
  const candidateLadders = allPlayable;
  if (candidateLadders.length === 0) {
    return {versions: new Map(), settling: new Map()};
  }
  if (targetLadderIds && !candidateLadders.some(l => targetLadderIds.has(l.id))) {
    return {versions: new Map(), settling: new Map()};
  }

  const ladderWeightEpoch = database.getLadderWeightEpoch();
  const {configuredLadderWeightTotal, hasAnyLadderWeight} =
    summarizeLadderWeights(candidateLadders);

  const candidateIds = candidateLadders.map(l => l.id);
  const seqSummary = database.getLadderMatchSequenceSummary(candidateIds);
  const throughput = database.getArenaThroughputStats(candidateIds, nowSeconds);
  const rolloutLadders: ratings.PrecisionRolloutLadder[] = [];

  for (const ladder of candidateLadders) {
    const cached = preloaded?.get(ladder.id);
    const entries = cached?.entries ?? database.getLeaderboardEntries(ladder.id);
    const pairAggs = cached?.pairs ?? database.getPairAggregatesForLadder(ladder.id);
    const roster = loadPlayablePoolsRoster(database, ladder, entries);
    const rosterIds = roster ? new Set(roster.map(r => r.agentId)) : undefined;

    const secondsByVersion = throughput.secondsPerMatchByVersion.get(ladder.id);
    const indexByVersion = new Map<number, number>();
    const agents: ratings.PrecisionRolloutAgent[] = [];
    for (const e of entries) {
      const active =
        (e.role === 'champion' || e.role === 'challenger') &&
        (!rosterIds || rosterIds.has(e.agentId));
      const versionSeconds = secondsByVersion?.get(e.versionId);
      indexByVersion.set(e.versionId, agents.length);
      agents.push({
        versionId: e.versionId,
        agentId: e.agentId,
        elo: e.elo,
        se: e.se,
        matches: e.matches,
        ...(e.rankedAt !== undefined ? {rankedAt: e.rankedAt} : {}),
        isAnchor: e.isAnchor,
        ...(!active ? {retired: true} : {}),
        ...(versionSeconds !== undefined ? {secondsPerMatch: versionSeconds} : {}),
        ...(e.matchmakingWeight !== undefined ? {matchmakingWeight: e.matchmakingWeight} : {}),
      });
    }

    const pairMatches: Array<{i: number; j: number; matches: number}> = [];
    let ladderMatchCount = 0;
    for (const p of pairAggs) {
      const n = p.ww + p.wt + p.split + p.tl + p.ll;
      if (n <= 0) continue;
      ladderMatchCount += n;
      const i = indexByVersion.get(p.lowVersionId);
      const j = indexByVersion.get(p.highVersionId);
      if (i === undefined || j === undefined || i === j) continue;
      pairMatches.push({i, j, matches: n});
    }

    const ratingModel = ratings.ratingModelForTeamMode(ladder.team);
    const {covariance, degree, sigmaTau, tieKappa, tieNu} = ratings.computeIndexedCovariance(
      entries,
      pairAggs,
      cached?.params
        ? {...cached.params, model: cached.params.model ?? ratingModel}
        : {model: ratingModel}
    );
    const secondsPerMatch = throughput.secondsPerMatchByLadder.get(ladder.id);

    const unplayable = rosterIds !== undefined && rosterIds.size < Math.max(2, ladder.min);
    rolloutLadders.push({
      id: ladder.id,
      status: ladder.status as 'active' | 'settling',
      minAgents: ladder.min,
      lastMatchNumber: seqSummary.lastMatchByLadder[ladder.id] ?? 0,
      ...(secondsPerMatch !== undefined ? {secondsPerMatch} : {}),
      ...(unplayable ? {unplayable: true} : {}),
      ...(ladder.matchmakingWeight !== undefined
        ? {matchmakingWeight: ladder.matchmakingWeight}
        : {}),
      agentWeightEpoch: ladder.agentWeightEpoch,
      ladderMatchCount,
      ratingModel,
      sigmaTau,
      tieKappa,
      tieNu,
      agents,
      pairMatches,
      covariance,
      degree,
    });
  }

  return ratings.projectArenaPrecisionReport({
    ladders: rolloutLadders,
    globalMatchCount: seqSummary.globalMatchCount,
    nowSeconds,
    targetLadderIds,
    mode,
    ladderWeightEpoch,
    configuredLadderWeightTotal,
    hasAnyLadderWeight,
  });
}

export function projectArenaLadderPrecision(
  database: db.Database,
  opts: {
    targetLadderIds?: ReadonlySet<string>;
    nowSeconds: number;
    preloaded?: ReadonlyMap<string, PreloadedLadderData>;
  }
): Map<string, Map<number, ratings.EloPrecisionProjection>> {
  return projectArenaPrecision(database, opts).versions;
}

export function projectArenaSettlingEtas(
  database: db.Database,
  opts: {
    targetLadderIds?: ReadonlySet<string>;
    nowSeconds: number;
    preloaded?: ReadonlyMap<string, PreloadedLadderData>;
  }
): Map<string, ratings.LadderSettlingEta> {
  return projectArenaPrecision(database, {...opts, mode: 'settling'}).settling;
}
