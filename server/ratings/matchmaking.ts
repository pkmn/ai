import {
  ELO_SCALE,
  PRIOR_PRECISION,
  RANKED_MAX_SE,
  RatingModel,
  computeEffectiveEloStd,
} from './linalg';
import {matchScoreVariance} from './model';

export interface LadderMatchState {
  id: string;
  activeAgentIndices: number[];
  agentIds: Int32Array;
  minAgents: number;
  theta: Float64Array;
  sigma: Float64Array;
  covariance?: Float64Array;
  degree?: Float64Array;
  ratingModel?: RatingModel;
  sigmaTau?: number;
  tieKappa?: number;
  tieNu?: number;
  agentMatches: Int32Array;
  pairMatches: Int32Array;
  lastMatchNumber: number;
  residencyMultipliers?: Float64Array;
  settling?: boolean;
  rankedAgents?: Uint8Array;
  matchmakingWeight?: number;
  agentWeights?: Uint8Array;
  versionIds?: Int32Array;
  agentWeightEpoch?: number;
  ladderMatchCount?: number;
}

export interface WeightedBucket<T> {
  key: string;
  weight: number;
  value: T;
}

export interface ArenaScheduleOptions {
  ladderWeightEpoch?: number;
  ladderWeightStep?: number;
  configuredLadderWeightTotal?: number;
  hasAnyLadderWeight?: boolean;
}

export interface CrossLadderSchedule<T extends {id: string; matchmakingWeight?: number}> {
  weightedBuckets: Array<WeightedBucket<T | undefined>>;
  unweighted: T[];
  hasWeights: boolean;
  configuredNormalBudget: number;
  effectiveNormalWeight: number;
}

export type PairGuardReason = 'newcomer' | 'ranked';

export interface ScoredPair {
  agentI: number;
  agentJ: number;
  info: number;
  focus: number;
  repeat: number;
  residency: number;
  score: number;
  pairMatches: number;
  seDiffElo: number;
  variance: number;
  guarded?: boolean;
  guardReason?: PairGuardReason;
  featuredAgentIndex?: number;
  featuredAgentWeight?: number;
}

export interface LadderPairEvaluation {
  rank: Int32Array;
  ucbRank: Int32Array;
  topWeight: Float64Array;
  pairs: ScoredPair[];
  featuredAgent?: {index: number; weight: number};
}

export interface MatchPickBreakdown {
  info: number;
  focus: number;
  repeat: number;
  aging: number;
  residency: number;
  score: number;
  pairMatches: number;
  seDiffElo: number;
  variance: number;
  ladderWeight?: number;
  featuredAgentIndex?: number;
  featuredAgentWeight?: number;
}

export interface NextMatchChoice {
  ladderId: string;
  agentI: number;
  agentJ: number;
  priorityScore: number;
  breakdown: MatchPickBreakdown;
}

export interface ProjectedMatchStep {
  ladderId: string;
  agentI: number;
  agentJ: number;
  breakdown: MatchPickBreakdown;
}

// Active-learning cross-ladder match scheduler.
//
// Scores every candidate `(ladder, agentI, agentJ)` pair by:
//   `score = infoGain * sqrt(topWeight[i] * topWeight[j]) * repeatDamper * agingBoost * residency`
// where:
//   - `infoGain = 0.5 * ln(1 + v(delta; sigmaTau, tieKappa) * varDiff)` is exact Laplace Shannon
//     information gain (D-optimal log-determinant gain) using correlated pairwise variance
//     `varDiff = cov[i,i] + cov[j,j] - 2 * cov[i,j]` when `covariance` is provided (falling
//     back to `sigma[i]^2 + sigma[j]^2` otherwise) and expected Fisher information `v`.
//   - Two 0-match newcomers are not paired against each other while any active entrant has
//     played (`agentMatches > 0`), ensuring newcomers anchor into the existing rating graph.
//   - `topWeight`: top-of-ladder focus using `min(rank, ucbRank)` normalized over
//     `max(12, k - 1)` (4.3x peak-to-floor at `exploit = 0.45`, tuned for 3–20 active versions).
//   - `repeatDamper = 1 / (1 + 0.15 * mij)` spreads games across distinct opponents beyond
//     what correlated covariance already self-damps.
//   - `agingBoost` + hard starvation filtering (`>= maxWaitCycles * K`) guarantees no active
//     ladder goes unscheduled even when another ladder has a burst of new submissions.
function countDistinctActiveAgents(ladder: LadderMatchState): number {
  if (ladder.agentIds.length !== ladder.theta.length) {
    throw new Error(
      `Ladder "${ladder.id}" agentIds length (${ladder.agentIds.length}) ` +
      `must match theta length (${ladder.theta.length})`
    );
  }
  const seen = new Set<number>();
  for (const idx of ladder.activeAgentIndices) {
    seen.add(ladder.agentIds[idx]);
  }
  return seen.size;
}

function computeLadderTopWeights(
  ladder: LadderMatchState,
  exploit: number
): {rank: Int32Array; ucbRank: Int32Array; topWeight: Float64Array; hasPlayed: boolean} {
  const M = ladder.theta.length;
  const act = ladder.activeAgentIndices;
  const k = act.length;
  const {theta, sigma, agentMatches} = ladder;

  const byTheta = act.slice().sort((a, b) => theta[b] - theta[a]);
  const byUCB = act.slice().sort(
    (a, b) => (theta[b] + 1.5 * sigma[b]) - (theta[a] + 1.5 * sigma[a])
  );
  const rank = new Int32Array(M);
  const ucbRank = new Int32Array(M);
  for (let r = 0; r < k; r++) {
    rank[byTheta[r]] = r;
    ucbRank[byUCB[r]] = r;
  }

  const rankSpan = Math.max(12, k - 1);
  const topWeight = new Float64Array(M);
  let hasPlayed = false;
  for (const i of act) {
    if (agentMatches[i] > 0) hasPlayed = true;
    const q = Math.min(rank[i], ucbRank[i]) / rankSpan;
    topWeight[i] = (1 - exploit) + exploit * 4.0 * Math.exp(-3.5 * q);
  }
  return {rank, ucbRank, topWeight, hasPlayed};
}

function hasProvisionalSettlingWork(ladder: LadderMatchState): boolean {
  if (!ladder.settling || !ladder.rankedAgents) return false;
  for (const idx of ladder.activeAgentIndices) {
    if (ladder.rankedAgents[idx] === 0) return true;
  }
  return false;
}

function pairGuardReason(
  ladder: LadderMatchState,
  hasPlayed: boolean,
  guardRanked: boolean,
  i: number,
  j: number
): PairGuardReason | undefined {
  if (hasPlayed && ladder.agentMatches[i] === 0 && ladder.agentMatches[j] === 0) {
    return 'newcomer';
  }
  if (guardRanked && ladder.rankedAgents?.[i] === 1 && ladder.rankedAgents[j] === 1) {
    return 'ranked';
  }
  return undefined;
}

function scoreMatchmakingPair(
  ladder: LadderMatchState,
  topWeight: Float64Array,
  i: number,
  j: number,
  guardReason?: PairGuardReason
): ScoredPair {
  const M = ladder.theta.length;
  const {theta, sigma, covariance, pairMatches} = ladder;
  const model = ladder.ratingModel ?? 'pair';
  const sigmaTau = ladder.sigmaTau ?? 0;
  const tieKappa = ladder.tieKappa ?? 0;
  const tieNu = ladder.tieNu ?? 0;
  const diff = theta[i] - theta[j];
  const varDiff = covariance
    ? Math.max(
      1e-12,
      covariance[i * M + i] + covariance[j * M + j] - 2 * covariance[i * M + j]
    )
    : sigma[i] * sigma[i] + sigma[j] * sigma[j];
  const variance = matchScoreVariance(diff, sigmaTau, tieKappa, model, tieNu);
  const info = 0.5 * Math.log(1 + variance * varDiff);
  const focus = Math.sqrt(topWeight[i] * topWeight[j]);
  const mij = pairMatches[i * M + j];
  const repeat = 1 / (1 + 0.15 * mij);
  const residency = ladder.residencyMultipliers
    ? ladder.residencyMultipliers[i * M + j]
    : 1.0;
  const guarded = guardReason !== undefined;
  const score = guarded ? 0 : info * focus * repeat * residency;
  return {
    agentI: i,
    agentJ: j,
    info,
    focus,
    repeat,
    residency,
    score,
    pairMatches: mij,
    seDiffElo: ELO_SCALE * Math.sqrt(varDiff),
    variance,
    ...(guarded ? {guarded: true, guardReason} : {}),
  };
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.floor(a));
  let y = Math.abs(Math.floor(b));
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

// Deterministic Nginx Smooth Weighted Round-Robin (SWRR).
// Periodic with period `sum(weights) / gcd(weights) <= 100` for integer percentage weights.
// Ties break by higher weight first, then lexicographical `key` (so equal-weight buckets precede
// `'~normal'` at step 0).
export function selectWeightedBucket<T>(
  buckets: readonly WeightedBucket<T>[],
  step: number
): WeightedBucket<T> | undefined {
  const active = buckets.filter(b => Number.isFinite(b.weight) && b.weight > 0);
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  let total = 0;
  let g = active[0].weight;
  for (const b of active) {
    total += b.weight;
    g = gcd(g, b.weight);
  }
  const period = Math.max(1, Math.round(total / g));
  const safeStep = Number.isFinite(step) ? Math.floor(step) : 0;
  const idx = ((safeStep % period) + period) % period;
  const cw = new Float64Array(active.length);
  let picked = 0;
  for (let t = 0; t <= idx; t++) {
    let best = 0;
    for (let i = 0; i < active.length; i++) {
      cw[i] += active[i].weight;
      if (
        cw[i] > cw[best] ||
        (cw[i] === cw[best] && (
          active[i].weight > active[best].weight ||
          (active[i].weight === active[best].weight && active[i].key < active[best].key)
        ))
      ) {
        best = i;
      }
    }
    cw[best] -= total;
    picked = best;
  }
  return active[picked];
}

export function resolveCrossLadderSchedule<T extends {id: string; matchmakingWeight?: number}>(
  playableLadders: readonly T[],
  opts: ArenaScheduleOptions = {}
): CrossLadderSchedule<T> {
  const configuredTotal = opts.configuredLadderWeightTotal ??
    playableLadders.reduce((sum, l) => sum + (l.matchmakingWeight ?? 0), 0);
  const hasWeights =
    configuredTotal > 0 ||
    opts.hasAnyLadderWeight === true ||
    playableLadders.some(l => l.matchmakingWeight !== undefined);

  const weighted = playableLadders.filter(
    l => l.matchmakingWeight !== undefined && l.matchmakingWeight > 0
  );
  const unweighted = playableLadders.filter(l => l.matchmakingWeight === undefined);

  if (!hasWeights) {
    return {
      weightedBuckets: [],
      unweighted,
      hasWeights: false,
      configuredNormalBudget: 100,
      effectiveNormalWeight: 100,
    };
  }

  const configuredNormalBudget = Math.max(0, 100 - configuredTotal);
  const sumPlayableWeighted = weighted.reduce((sum, l) => sum + l.matchmakingWeight!, 0);
  const effectiveNormalWeight = configuredNormalBudget > 0 && unweighted.length > 0
    ? Math.max(0, 100 - sumPlayableWeighted)
    : 0;

  const weightedBuckets: Array<WeightedBucket<T | undefined>> = weighted.map(l => ({
    key: `L:${l.id}`,
    weight: l.matchmakingWeight!,
    value: l,
  }));
  if (effectiveNormalWeight > 0) {
    weightedBuckets.push({key: '~normal', weight: effectiveNormalWeight, value: undefined});
  }

  return {
    weightedBuckets,
    unweighted,
    hasWeights: true,
    configuredNormalBudget,
    effectiveNormalWeight,
  };
}

function inferLadderMatchCount(ladder: LadderMatchState): number {
  if (ladder.ladderMatchCount !== undefined) return ladder.ladderMatchCount;
  const M = ladder.theta.length;
  let total = 0;
  for (let i = 0; i < M; i++) {
    const row = i * M;
    for (let j = i + 1; j < M; j++) total += ladder.pairMatches[row + j];
  }
  return total;
}

function selectFeaturedAgent(
  ladder: LadderMatchState,
  hasPlayed: boolean,
  guardRanked: boolean
): {index: number; weight: number} | undefined {
  const weights = ladder.agentWeights;
  if (!weights) return undefined;
  const act = ladder.activeAgentIndices;
  const buckets: Array<WeightedBucket<{index: number; weight: number} | undefined>> = [];
  let sumPlayable = 0;

  for (const idx of act) {
    const w = weights[idx] ?? 0;
    if (w <= 0) continue;
    let hasOpp = false;
    for (const opp of act) {
      if (opp === idx) continue;
      if (pairGuardReason(ladder, hasPlayed, guardRanked, idx, opp) === undefined) {
        hasOpp = true;
        break;
      }
    }
    if (!hasOpp) continue;
    sumPlayable += w;
    const stableId = ladder.versionIds?.[idx] ?? idx;
    buckets.push({
      key: `A:${String(stableId).padStart(10, '0')}`,
      weight: w,
      value: {index: idx, weight: w},
    });
  }

  // If weighted versions are temporarily unavailable (e.g. broken cooldown on runner), fall back
  // to normal ladder matchmaking rather than stalling the ladder.
  if (sumPlayable === 0) return undefined;

  const normalWeight = Math.max(0, 100 - sumPlayable);
  if (normalWeight > 0) {
    buckets.push({key: '~normal', weight: normalWeight, value: undefined});
  }

  const step = Math.max(0, inferLadderMatchCount(ladder) - (ladder.agentWeightEpoch ?? 0));
  return selectWeightedBucket(buckets, step)?.value;
}

function findTopMatchmakingPair(
  ladder: LadderMatchState,
  exploit: number
): ScoredPair | undefined {
  const act = ladder.activeAgentIndices;
  const k = act.length;
  const {topWeight, hasPlayed} = computeLadderTopWeights(ladder, exploit);
  const guardRanked = hasProvisionalSettlingWork(ladder);
  const featured = selectFeaturedAgent(ladder, hasPlayed, guardRanked);
  let best: ScoredPair | undefined;
  for (let a = 0; a < k; a++) {
    const i = act[a];
    for (let b = a + 1; b < k; b++) {
      const j = act[b];
      if (featured && i !== featured.index && j !== featured.index) continue;
      if (pairGuardReason(ladder, hasPlayed, guardRanked, i, j) !== undefined) continue;
      const pair = scoreMatchmakingPair(ladder, topWeight, i, j);
      if (!best || pair.score > best.score) best = pair;
    }
  }
  if (best && featured) {
    best.featuredAgentIndex = featured.index;
    best.featuredAgentWeight = featured.weight;
  }
  return best;
}

export const MATCHMAKING_EXPLOIT = 0.45;
export const MATCHMAKING_AGING_RATE = 0.50;
export const MATCHMAKING_MAX_WAIT_CYCLES = 4;

export function computeResidencyMatrix(hotFlags: readonly boolean[]): Float64Array {
  const n = hotFlags.length;
  const out = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    out[i * n + i] = 1.0;
    for (let j = i + 1; j < n; j++) {
      const bonus = hotFlags[i] && hotFlags[j]
        ? 1.15
        : (hotFlags[i] || hotFlags[j]) ? 1.05 : 1.00;
      out[i * n + j] = bonus;
      out[j * n + i] = bonus;
    }
  }
  return out;
}

export function toPickBreakdown(
  pair: ScoredPair,
  aging = 1.0,
  ladderWeight?: number
): MatchPickBreakdown {
  return {
    info: pair.info,
    focus: pair.focus,
    repeat: pair.repeat,
    aging,
    residency: pair.residency,
    score: pair.score * aging,
    pairMatches: pair.pairMatches,
    seDiffElo: pair.seDiffElo,
    variance: pair.variance,
    ...(ladderWeight !== undefined ? {ladderWeight} : {}),
    ...(pair.featuredAgentIndex !== undefined
      ? {
        featuredAgentIndex: pair.featuredAgentIndex,
        featuredAgentWeight: pair.featuredAgentWeight,
      }
      : {}),
  };
}

export function evaluateLadderMatchmaking(
  ladder: LadderMatchState,
  exploit = MATCHMAKING_EXPLOIT
): LadderPairEvaluation {
  const act = ladder.activeAgentIndices;
  const k = act.length;
  const {rank, ucbRank, topWeight, hasPlayed} = computeLadderTopWeights(ladder, exploit);
  const guardRanked = hasProvisionalSettlingWork(ladder);
  const featuredAgent = selectFeaturedAgent(ladder, hasPlayed, guardRanked);

  const pairs: ScoredPair[] = [];
  for (let a = 0; a < k; a++) {
    const i = act[a];
    for (let b = a + 1; b < k; b++) {
      const j = act[b];
      const reason = pairGuardReason(ladder, hasPlayed, guardRanked, i, j);
      const scored = scoreMatchmakingPair(ladder, topWeight, i, j, reason);
      if (featuredAgent && (i === featuredAgent.index || j === featuredAgent.index)) {
        scored.featuredAgentIndex = featuredAgent.index;
        scored.featuredAgentWeight = featuredAgent.weight;
      }
      pairs.push(scored);
    }
  }

  pairs.sort((x, y) => {
    const gx = x.guarded ? 1 : 0;
    const gy = y.guarded ? 1 : 0;
    if (gx !== gy) return gx - gy;
    return y.score - x.score;
  });

  return {rank, ucbRank, topWeight, pairs, ...(featuredAgent ? {featuredAgent} : {})};
}

export interface CrossLadderCandidate {
  id: string;
  matchmakingWeight?: number;
  lastMatchNumber: number;
}

export function pickNextCrossLadderCandidate<T extends CrossLadderCandidate>(
  candidates: readonly T[],
  opts: {
    globalMatchCount: number;
    weightStep: number;
    agingRate: number;
    maxWaitCycles: number;
    scheduleOpts: ArenaScheduleOptions;
    getScore: (candidate: T) => number | undefined;
  }
): {
  candidate: T;
  agingBoost: number;
  ladderWeight?: number;
  weightedPick: boolean;
} | undefined {
  const {globalMatchCount, weightStep, agingRate, maxWaitCycles, scheduleOpts, getScore} = opts;
  const schedule = resolveCrossLadderSchedule(candidates, scheduleOpts);
  if (schedule.hasWeights) {
    if (schedule.weightedBuckets.length === 0) return undefined;
    const picked = selectWeightedBucket(schedule.weightedBuckets, weightStep);
    if (!picked) return undefined;
    if (picked.value) {
      return {
        candidate: picked.value,
        agingBoost: 1.0,
        ladderWeight: picked.value.matchmakingWeight,
        weightedPick: true,
      };
    }
  }

  const poolLadders = schedule.hasWeights ? schedule.unweighted : candidates;
  const K = poolLadders.length;
  if (K === 0) return undefined;
  const normalScale = schedule.hasWeights ? schedule.effectiveNormalWeight / 100 : 1.0;
  const maxWait = Math.ceil((maxWaitCycles * K) / normalScale);
  const starved = poolLadders.filter(l => globalMatchCount - l.lastMatchNumber >= maxWait);
  const pool = starved.length > 0 ? starved : poolLadders;

  let best: {candidate: T; agingBoost: number; score: number} | undefined;
  for (const candidate of pool) {
    const baseScore = getScore(candidate);
    if (baseScore === undefined) continue;
    const wait = Math.max(0, globalMatchCount - candidate.lastMatchNumber);
    const agingBoost = 1 + agingRate * ((wait * normalScale) / K);
    const score = baseScore * agingBoost;
    if (!best || score > best.score) {
      best = {candidate, agingBoost, score};
    }
  }
  return best
    ? {candidate: best.candidate, agingBoost: best.agingBoost, weightedPick: false}
    : undefined;
}

export function selectNextArenaMatch(
  ladders: LadderMatchState[],
  globalMatchCount: number,
  exploit = MATCHMAKING_EXPLOIT,
  agingRate = MATCHMAKING_AGING_RATE,
  maxWaitCycles = MATCHMAKING_MAX_WAIT_CYCLES,
  scheduleOpts: ArenaScheduleOptions = {}
): NextMatchChoice {
  const activeLadders = ladders.filter(
    l => countDistinctActiveAgents(l) >= Math.max(2, l.minAgents) && l.matchmakingWeight !== 0
  );
  if (activeLadders.length === 0) {
    throw new Error('No ladder meets its minimum distinct active agents');
  }

  const pairsByLadder = new Map<LadderMatchState, ScoredPair | undefined>();
  const getTopPair = (ladder: LadderMatchState): ScoredPair | undefined => {
    if (!pairsByLadder.has(ladder)) {
      pairsByLadder.set(ladder, findTopMatchmakingPair(ladder, exploit));
    }
    return pairsByLadder.get(ladder);
  };

  const weightStep = scheduleOpts.ladderWeightStep ??
    Math.max(0, globalMatchCount - (scheduleOpts.ladderWeightEpoch ?? 0));
  const picked = pickNextCrossLadderCandidate(activeLadders, {
    globalMatchCount,
    weightStep,
    agingRate,
    maxWaitCycles,
    scheduleOpts,
    getScore: ladder => getTopPair(ladder)?.score,
  });
  if (!picked) {
    throw new Error('No schedulable ladder available under current matchmaking weights');
  }

  const pair = getTopPair(picked.candidate);
  if (!pair) {
    throw new Error(`No eligible matchup on weighted ladder "${picked.candidate.id}"`);
  }
  const breakdown = toPickBreakdown(pair, picked.agingBoost, picked.ladderWeight);
  return {
    ladderId: picked.candidate.id,
    agentI: pair.agentI,
    agentJ: pair.agentJ,
    priorityScore: breakdown.score,
    breakdown,
  };
}

// Applies an exact Sherman-Morrison rank-1 expected-Fisher precision update
// `H_new = H + w (e_i - e_j)(e_i - e_j)^T` directly to the unpinned Laplace covariance `H_0^{-1}`.
export function applyExpectedFisherCovarianceUpdate(
  cov: Float64Array,
  M: number,
  i: number,
  j: number,
  w: number,
  u: Float64Array = new Float64Array(M)
): void {
  for (let k = 0; k < M; k++) {
    u[k] = cov[k * M + i] - cov[k * M + j];
  }
  const d = Math.max(1e-12, u[i] - u[j]);
  const scale = w / (1 + w * d);
  for (let r = 0; r < M; r++) {
    const ur = scale * u[r];
    const row = r * M;
    for (let c = r; c < M; c++) {
      const next = cov[row + c] - ur * u[c];
      cov[row + c] = next;
      cov[c * M + r] = next;
    }
  }
}

// Because the played-set indicator `u` is an exact eigenvector of the unpinned Hessian `H_0` with
// eigenvalue `PRIOR_PRECISION`, pinning `H_pin = H_0 + (1e6 / P^2) u u^T` shifts its inverse by
// exactly `-c * u u^T` where `c = (1e6 / P^2) / (PRIOR_PRECISION * (PRIOR_PRECISION + 1e6 / P))`.
// This lets expected-Fisher rollouts unpin `Sigma_pin -> Sigma_0`, apply exact rank-1 updates even
// as 0-match newcomers enter `u`, and re-pin `Sigma_0 -> Sigma_pin'` in O(M^2) without inverting.
export function gaugeShift(playedCount: number): number {
  if (playedCount <= 0) return 0;
  return (1e6 / (playedCount * playedCount)) /
    (PRIOR_PRECISION * (PRIOR_PRECISION + 1e6 / playedCount));
}

export function writeGaugeAdjustedCovariance(
  src: Float64Array,
  dst: Float64Array,
  M: number,
  hasPlayed: Uint8Array,
  delta: number
): void {
  dst.set(src);
  if (delta === 0) return;
  for (let i = 0; i < M; i++) {
    if (!hasPlayed[i]) continue;
    const row = i * M;
    for (let j = i; j < M; j++) {
      if (!hasPlayed[j]) continue;
      const v = dst[row + j] + delta;
      dst[row + j] = v;
      dst[j * M + i] = v;
    }
  }
}

function initialFisherDegree(l: LadderMatchState): Float64Array {
  if (l.degree) return new Float64Array(l.degree);
  const M = l.theta.length;
  const deg = new Float64Array(M);
  const model = l.ratingModel ?? 'pair';
  const sigmaTau = l.sigmaTau ?? 0;
  const tieKappa = l.tieKappa ?? 0;
  const tieNu = l.tieNu ?? 0;
  for (let i = 0; i < M; i++) {
    for (let j = i + 1; j < M; j++) {
      const n = l.pairMatches[i * M + j];
      if (n <= 0) continue;
      const w = n * matchScoreVariance(l.theta[i] - l.theta[j], sigmaTau, tieKappa, model, tieNu);
      deg[i] += w;
      deg[j] += w;
    }
  }
  return deg;
}

// Matches `assembleLaplaceCovariance`'s gauge vector (`degree[i] > 0`) rather than
// `agentMatches[i] > 0`: an entry whose only prior matches were against a filtered/quarantined
// version has `matches > 0` but `degree === 0` and was never included in the gauge pin.
export function unpinGaugeCovariance(
  sourceCov: Float64Array,
  degree: Float64Array,
  M: number
): {
  cov: Float64Array;
  unpinnedCov: Float64Array;
  hasPlayed: Uint8Array;
  playedCount: number;
} {
  const cov = new Float64Array(sourceCov);
  const unpinnedCov = new Float64Array(M * M);
  const hasPlayed = new Uint8Array(M);
  let playedCount = 0;
  for (let i = 0; i < M; i++) {
    if (degree[i] > 0) {
      hasPlayed[i] = 1;
      playedCount++;
    }
  }
  writeGaugeAdjustedCovariance(cov, unpinnedCov, M, hasPlayed, gaugeShift(playedCount));
  return {cov, unpinnedCov, hasPlayed, playedCount};
}

export interface ExpectedProjectionEntry {
  state: LadderMatchState & {covariance: Float64Array};
  unpinnedCov: Float64Array;
  gaugePinned: boolean;
  hasPlayed: Uint8Array;
  playedCount: number;
  degree: Float64Array;
  topPair?: ScoredPair;
}

export function initExpectedProjectionEntry(
  l: LadderMatchState,
  exploit = MATCHMAKING_EXPLOIT
): ExpectedProjectionEntry {
  const M = l.theta.length;
  const degree = initialFisherDegree(l);
  let cov: Float64Array;
  let unpinnedCov: Float64Array;
  let hasPlayed: Uint8Array;
  let playedCount = 0;
  if (l.covariance) {
    const unpinned = unpinGaugeCovariance(l.covariance, degree, M);
    cov = unpinned.cov;
    unpinnedCov = unpinned.unpinnedCov;
    hasPlayed = unpinned.hasPlayed;
    playedCount = unpinned.playedCount;
  } else {
    hasPlayed = new Uint8Array(M);
    for (let i = 0; i < M; i++) {
      if (degree[i] > 0) {
        hasPlayed[i] = 1;
        playedCount++;
      }
    }
    unpinnedCov = new Float64Array(M * M);
    cov = new Float64Array(M * M);
    for (let i = 0; i < M; i++) {
      const v = l.sigma[i] * l.sigma[i];
      unpinnedCov[i * M + i] = v;
      cov[i * M + i] = v;
    }
  }
  const gaugePinned = l.covariance !== undefined || playedCount === 0;
  const state: LadderMatchState & {covariance: Float64Array} = {
    ...l,
    theta: new Float64Array(l.theta),
    sigma: new Float64Array(l.sigma),
    covariance: cov,
    degree,
    agentMatches: new Int32Array(l.agentMatches),
    pairMatches: new Int32Array(l.pairMatches),
    ...(l.rankedAgents ? {rankedAgents: new Uint8Array(l.rankedAgents)} : {}),
    ...(l.agentWeights ? {agentWeights: new Uint8Array(l.agentWeights)} : {}),
    ...(l.versionIds ? {versionIds: new Int32Array(l.versionIds)} : {}),
    ladderMatchCount: inferLadderMatchCount(l),
  };
  return {
    state,
    unpinnedCov,
    gaugePinned,
    hasPlayed,
    playedCount,
    degree,
    topPair: findTopMatchmakingPair(state, exploit),
  };
}

export function advanceExpectedProjectionEntry(
  entry: ExpectedProjectionEntry,
  i: number,
  j: number,
  variance: number,
  lastMatchNumber: number,
  exploit = MATCHMAKING_EXPLOIT
): void {
  const chosen = entry.state;
  const M = chosen.theta.length;
  applyExpectedFisherCovarianceUpdate(entry.unpinnedCov, M, i, j, variance);
  if (!entry.hasPlayed[i]) {
    entry.hasPlayed[i] = 1;
    entry.playedCount++;
  }
  if (!entry.hasPlayed[j]) {
    entry.hasPlayed[j] = 1;
    entry.playedCount++;
  }
  entry.degree[i] += variance;
  entry.degree[j] += variance;
  if (entry.gaugePinned) {
    writeGaugeAdjustedCovariance(
      entry.unpinnedCov,
      chosen.covariance,
      M,
      entry.hasPlayed,
      -gaugeShift(entry.playedCount)
    );
  } else {
    chosen.covariance.set(entry.unpinnedCov);
  }
  const nextStd = computeEffectiveEloStd(chosen.covariance, entry.degree, M);
  for (let k = 0; k < M; k++) chosen.sigma[k] = nextStd[k] / ELO_SCALE;
  chosen.agentMatches[i] += 1;
  chosen.agentMatches[j] += 1;
  chosen.pairMatches[i * M + j] += 1;
  chosen.pairMatches[j * M + i] += 1;
  if (chosen.settling && chosen.rankedAgents) {
    for (const idx of chosen.activeAgentIndices) {
      if (
        chosen.rankedAgents[idx] === 0 &&
        chosen.sigma[idx] * ELO_SCALE <= RANKED_MAX_SE
      ) {
        chosen.rankedAgents[idx] = 1;
      }
    }
  }
  chosen.lastMatchNumber = lastMatchNumber;
  chosen.ladderMatchCount = (chosen.ladderMatchCount ?? 0) + 1;
  entry.topPair = findTopMatchmakingPair(chosen, exploit);
}

export function projectExpectedMatchQueue(
  ladders: readonly LadderMatchState[],
  globalMatchCount: number,
  steps: number,
  exploit = MATCHMAKING_EXPLOIT,
  agingRate = MATCHMAKING_AGING_RATE,
  maxWaitCycles = MATCHMAKING_MAX_WAIT_CYCLES,
  scheduleOpts: ArenaScheduleOptions = {}
): ProjectedMatchStep[] {
  const clones = ladders
    .filter(
      l => countDistinctActiveAgents(l) >= Math.max(2, l.minAgents) && l.matchmakingWeight !== 0
    )
    .map(l => initExpectedProjectionEntry(l, exploit));
  if (clones.length === 0 || steps <= 0) return [];

  const out: ProjectedMatchStep[] = [];
  let seq = globalMatchCount;
  let weightStep = scheduleOpts.ladderWeightStep ??
    Math.max(0, globalMatchCount - (scheduleOpts.ladderWeightEpoch ?? 0));

  for (let s = 0; s < steps; s++) {
    const eligible = clones.filter(c => c.topPair !== undefined);
    if (eligible.length === 0) break;

    const picked = pickNextCrossLadderCandidate(
      eligible.map(c => ({
        id: c.state.id,
        matchmakingWeight: c.state.matchmakingWeight,
        lastMatchNumber: c.state.lastMatchNumber,
        entry: c,
      })),
      {
        globalMatchCount: seq,
        weightStep,
        agingRate,
        maxWaitCycles,
        scheduleOpts,
        getScore: item => item.entry.topPair?.score,
      }
    );
    if (!picked) break;
    const chosenEntry = picked.candidate.entry;
    const pair = chosenEntry.topPair;
    if (!pair) break;
    out.push({
      ladderId: chosenEntry.state.id,
      agentI: pair.agentI,
      agentJ: pair.agentJ,
      breakdown: toPickBreakdown(pair, picked.agingBoost, picked.ladderWeight),
    });

    if (s + 1 >= steps) break;
    seq += 1;
    weightStep += 1;
    advanceExpectedProjectionEntry(
      chosenEntry,
      pair.agentI,
      pair.agentJ,
      pair.variance,
      seq,
      exploit
    );
  }

  return out;
}
