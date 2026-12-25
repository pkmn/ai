import {
  ELO_SCALE,
  PRIOR_ELO_STD,
  RANKED_MAX_SE,
  RatingModel,
  computeEffectiveEloStd,
} from './linalg';
import {
  MATCHMAKING_AGING_RATE,
  MATCHMAKING_EXPLOIT,
  MATCHMAKING_MAX_WAIT_CYCLES,
  WeightedBucket,
  applyExpectedFisherCovarianceUpdate,
  gaugeShift,
  pickNextCrossLadderCandidate,
  selectWeightedBucket,
  unpinGaugeCovariance,
  writeGaugeAdjustedCovariance,
} from './matchmaking';
import {matchScoreVariance} from './model';

export const MATCH_INFO_PRIOR = 1 / (154 * 154);

export interface PrecisionTarget {
  label?: string;
  ci95: number;
  targetSe?: number;
}

export interface PrecisionProjectionRow {
  label?: string;
  ci95: number;
  targetSe: number;
  matchesNeeded: number;
  estimatedDays?: number;
  estimatedAt?: number;
}

export interface PrecisionCurvePoint {
  se: number;
  matchesNeeded: number;
  estimatedDays?: number;
}

export interface EloPrecisionProjection {
  matches: number;
  se: number;
  ci95: number;
  infoPerMatch: number;
  matchesPerDay?: number;
  ranked: boolean;
  rankedMatchesNeeded: number;
  rankedDays?: number;
  rankedAt?: number;
  targets: PrecisionProjectionRow[];
  curve?: PrecisionCurvePoint[];
  tailInfoPerMatch?: number;
  tailMatchesPerDay?: number;
}

export interface PrecisionRolloutAgent {
  versionId: number;
  agentId: number;
  elo: number;
  se: number;
  matches: number;
  rankedAt?: number;
  isAnchor?: boolean;
  retired?: boolean;
  secondsPerMatch?: number;
  matchmakingWeight?: number;
}

export interface PrecisionRolloutLadder {
  id: string;
  status: 'active' | 'settling';
  minAgents: number;
  lastMatchNumber: number;
  secondsPerMatch?: number;
  ratingModel?: RatingModel;
  sigmaTau?: number;
  tieKappa?: number;
  tieNu?: number;
  unplayable?: boolean;
  agents: readonly PrecisionRolloutAgent[];
  pairMatches: ReadonlyArray<{i: number; j: number; matches: number}>;
  covariance?: Float64Array;
  degree?: Float64Array;
  matchmakingWeight?: number;
  agentWeightEpoch?: number;
  ladderMatchCount?: number;
}

export interface LadderSettlingEta {
  provisionalCount: number;
  matchesRemaining: number;
  estimatedDays?: number;
  estimatedAt?: number;
}

export interface ArenaPrecisionReport {
  versions: Map<string, Map<number, EloPrecisionProjection>>;
  settling: Map<string, LadderSettlingEta>;
}

export interface ArenaPrecisionRolloutOptions {
  ladders: readonly PrecisionRolloutLadder[];
  globalMatchCount: number;
  nowSeconds: number;
  targetLadderIds?: ReadonlySet<string>;
  targets?: readonly PrecisionTarget[];
  mode?: 'full' | 'settling';
  exploit?: number;
  agingRate?: number;
  maxWaitCycles?: number;
  maxSteps?: number;
  maxDays?: number;
  ladderWeightEpoch?: number;
  configuredLadderWeightTotal?: number;
  hasAnyLadderWeight?: boolean;
}

export function estimateMatchInfoPerMatch(matches: number, se: number): number {
  if (!Number.isFinite(matches) || !Number.isFinite(se) || matches <= 0) return MATCH_INFO_PRIOR;
  const priorPrec = 1 / (PRIOR_ELO_STD * PRIOR_ELO_STD);
  const clampedSe = Math.max(1, Math.min(PRIOR_ELO_STD, se));
  const precNow = 1 / (clampedSe * clampedSe);
  if (precNow <= priorPrec) return MATCH_INFO_PRIOR;
  const empirical = (precNow - priorPrec) / matches;
  // Blend empirical Fisher precision toward the baseline prior over the first 10 matches.
  const weight = Math.min(1, matches / 10);
  return Math.max(1e-6, weight * empirical + (1 - weight) * MATCH_INFO_PRIOR);
}

export function projectMatchesForCi95(
  matches: number,
  se: number,
  infoPerMatch: number,
  ci95: number
): number {
  if (
    !Number.isFinite(matches) ||
    !Number.isFinite(se) ||
    !Number.isFinite(infoPerMatch) ||
    !Number.isFinite(ci95)
  ) {
    return 0;
  }
  const targetSe = Math.max(1, ci95 / 1.96);
  const precNow = 1 / Math.max(1, se * se);
  const precTarget = 1 / (targetSe * targetSe);
  return precTarget > precNow
    ? Math.ceil((precTarget - precNow) / Math.max(1e-6, infoPerMatch))
    : 0;
}

const ROLLOUT_MAX_STEPS = 4000;
const ROLLOUT_MAX_DAYS = 365;
const ROLLOUT_MIN_RATE_SAMPLE_MATCHES = 8;
const ROLLOUT_MIN_RATE_HORIZON_MATCHES = 10;
const ROLLOUT_MIN_RATE_HORIZON_DAYS = 1;

function defaultPrecisionTargets(ranked: boolean): readonly PrecisionTarget[] {
  return ranked
    ? [{ci95: 40}, {ci95: 30}, {ci95: 20}]
    : [
      {
        label: 'Ranked',
        ci95: Math.round(RANKED_MAX_SE * 1.96),
        targetSe: RANKED_MAX_SE,
      },
      {ci95: 40},
      {ci95: 30},
      {ci95: 20},
    ];
}

export function projectEloPrecision(opts: {
  matches: number;
  se: number;
  rankedAt?: number;
  matchesPerDay?: number;
  nowSeconds: number;
  targets?: readonly PrecisionTarget[];
}): EloPrecisionProjection {
  const {matches, se, rankedAt: latchedRankedAt, matchesPerDay, nowSeconds} = opts;
  const infoPerMatch = estimateMatchInfoPerMatch(matches, se);
  const ranked = latchedRankedAt !== undefined || se <= RANKED_MAX_SE;
  const rate = matchesPerDay !== undefined && Number.isFinite(matchesPerDay) && matchesPerDay > 0
    ? matchesPerDay
    : undefined;

  const rankedMatchesNeeded = ranked
    ? 0
    : projectMatchesForCi95(matches, se, infoPerMatch, RANKED_MAX_SE * 1.96);
  const rankedDays = rate !== undefined && rankedMatchesNeeded > 0
    ? rankedMatchesNeeded / rate
    : ranked
      ? 0
      : undefined;
  const rankedAt = rankedDays !== undefined && rankedMatchesNeeded > 0
    ? nowSeconds + Math.round(rankedDays * 86400)
    : undefined;

  const spec = opts.targets ?? defaultPrecisionTargets(ranked);
  const targets: PrecisionProjectionRow[] = spec.map(t => {
    const targetSe = t.targetSe ?? t.ci95 / 1.96;
    const matchesNeeded = t.label === 'Ranked' && ranked
      ? 0
      : projectMatchesForCi95(matches, se, infoPerMatch, targetSe * 1.96);
    const estimatedDays = rate !== undefined && matchesNeeded > 0
      ? matchesNeeded / rate
      : matchesNeeded === 0
        ? 0
        : undefined;
    const estimatedAt = estimatedDays !== undefined && matchesNeeded > 0
      ? nowSeconds + Math.round(estimatedDays * 86400)
      : undefined;
    return {
      ...(t.label ? {label: t.label} : {}),
      ci95: t.ci95,
      targetSe,
      matchesNeeded,
      ...(estimatedDays !== undefined ? {estimatedDays} : {}),
      ...(estimatedAt !== undefined ? {estimatedAt} : {}),
    };
  });

  return {
    matches,
    se,
    ci95: Math.round(1.96 * se),
    infoPerMatch,
    ...(rate !== undefined ? {matchesPerDay: rate} : {}),
    ranked,
    rankedMatchesNeeded,
    ...(rankedDays !== undefined ? {rankedDays} : {}),
    ...(rankedAt !== undefined ? {rankedAt} : {}),
    targets,
  };
}

export interface PrecisionCurveInput {
  se: number;
  matches?: number;
  infoPerMatch: number;
  matchesPerDay?: number;
  curve?: readonly PrecisionCurvePoint[];
  tailInfoPerMatch?: number;
  tailMatchesPerDay?: number;
}

export function serializePrecisionCurve(
  curve: readonly PrecisionCurvePoint[] | undefined
): string | undefined {
  if (!curve || curve.length <= 1) return undefined;
  return curve.map(pt => {
    const days = pt.estimatedDays !== undefined ? pt.estimatedDays.toFixed(2) : '';
    return `${pt.se.toFixed(2)},${pt.matchesNeeded},${days}`;
  }).join(';');
}

export function parsePrecisionCurve(raw: string | undefined): PrecisionCurvePoint[] {
  if (!raw) return [];
  return raw.split(';').map(s => {
    const p = s.split(',');
    const estimatedDays = p[2] === '' || p[2] === undefined ? undefined : Number(p[2]);
    return {
      se: Number(p[0]),
      matchesNeeded: Number(p[1]),
      ...(estimatedDays !== undefined && Number.isFinite(estimatedDays) ? {estimatedDays} : {}),
    };
  }).filter(pt => Number.isFinite(pt.se) && Number.isFinite(pt.matchesNeeded));
}

// Evaluates a custom `ci95` target against a projected precision curve (interpolating linearly in
// Elo precision `1 / se^2` between rollout checkpoints and extrapolating past the final checkpoint
// with the post-burst tail slope).
export function evaluatePrecisionCurve(
  proj: PrecisionCurveInput,
  ci95: number,
  nowSeconds: number
): {matchesNeeded: number; estimatedDays?: number; estimatedAt?: number} {
  if (!Number.isFinite(ci95) || ci95 <= 0) return {matchesNeeded: 0};
  const targetSe = Math.max(1, ci95 / 1.96);
  if (proj.se <= targetSe) return {matchesNeeded: 0, estimatedDays: 0};

  const baseMatches = proj.matches ?? 0;
  const curve = proj.curve;
  if (!curve || curve.length === 0) {
    const matchesNeeded = projectMatchesForCi95(baseMatches, proj.se, proj.infoPerMatch, ci95);
    const estimatedDays = proj.matchesPerDay && matchesNeeded > 0
      ? matchesNeeded / proj.matchesPerDay
      : matchesNeeded === 0
        ? 0
        : undefined;
    const estimatedAt = estimatedDays !== undefined && matchesNeeded > 0
      ? nowSeconds + Math.round(estimatedDays * 86400)
      : undefined;
    return {
      matchesNeeded,
      ...(estimatedDays !== undefined ? {estimatedDays} : {}),
      ...(estimatedAt !== undefined ? {estimatedAt} : {}),
    };
  }

  const targetPrec = 1 / (targetSe * targetSe);
  for (let i = 1; i < curve.length; i++) {
    const prev = curve[i - 1];
    const curr = curve[i];
    if (curr.se <= targetSe) {
      const prevPrec = 1 / Math.max(1, prev.se * prev.se);
      const currPrec = 1 / Math.max(1, curr.se * curr.se);
      const frac = currPrec > prevPrec
        ? Math.max(0, Math.min(1, (targetPrec - prevPrec) / (currPrec - prevPrec)))
        : 1;
      const matchesNeeded = Math.max(
        1,
        Math.ceil(prev.matchesNeeded + frac * (curr.matchesNeeded - prev.matchesNeeded))
      );
      const estimatedDays = prev.estimatedDays !== undefined && curr.estimatedDays !== undefined
        ? prev.estimatedDays + frac * (curr.estimatedDays - prev.estimatedDays)
        : undefined;
      const estimatedAt = estimatedDays !== undefined
        ? nowSeconds + Math.round(estimatedDays * 86400)
        : undefined;
      return {
        matchesNeeded,
        ...(estimatedDays !== undefined ? {estimatedDays} : {}),
        ...(estimatedAt !== undefined ? {estimatedAt} : {}),
      };
    }
  }

  const last = curve[curve.length - 1];
  const tailInfo = proj.tailInfoPerMatch ?? proj.infoPerMatch;
  const tailRate = proj.tailMatchesPerDay;
  const extraMatches = projectMatchesForCi95(
    baseMatches + last.matchesNeeded,
    last.se,
    tailInfo,
    ci95
  );
  const matchesNeeded = last.matchesNeeded + extraMatches;
  const estimatedDays = last.estimatedDays !== undefined && tailRate !== undefined && tailRate > 0
    ? last.estimatedDays + extraMatches / tailRate
    : undefined;
  const estimatedAt = estimatedDays !== undefined && matchesNeeded > 0
    ? nowSeconds + Math.round(estimatedDays * 86400)
    : undefined;
  return {
    matchesNeeded,
    ...(estimatedDays !== undefined ? {estimatedDays} : {}),
    ...(estimatedAt !== undefined ? {estimatedAt} : {}),
  };
}

interface RolloutSample {
  se: number;
  added: number;
  days: number;
}

interface TrackedRolloutAgent {
  spec: readonly PrecisionTarget[];
  initMatches: number;
  initSe: number;
  initRanked: boolean;
  reached: Array<{matchesNeeded: number; estimatedDays?: number} | undefined>;
  pendingTargets: number;
  history: RolloutSample[];
  milestoneFlags: Set<number>;
}

const SQRT3 = Math.sqrt(3);

// 3-point Gauss-Hermite expectation of per-match Fisher information `E[v(Delta)]` over
// `Delta ~ N(delta, varDiff)` (nodes `delta +/- sqrt(3 * varDiff)` with weights 1/6, 2/3, 1/6).
// Prevents plug-in `v(delta_hat)` from over-crediting 0-match newcomers at `delta = 0` or
// under-crediting transiently extreme early ratings.
export function expectedMatchScoreVariance(
  delta: number,
  varDiff: number,
  sigmaTau = 0,
  tieKappa = 0,
  vCenter?: number,
  model: RatingModel = 'pair',
  tieNu = 0
): number {
  const v0 = vCenter ?? matchScoreVariance(delta, sigmaTau, tieKappa, model, tieNu);
  if (varDiff <= 1e-3) return v0;
  const sd = Math.sqrt(varDiff) * SQRT3;
  return (
    (2 / 3) * v0 +
    (1 / 6) * (
      matchScoreVariance(delta - sd, sigmaTau, tieKappa, model, tieNu) +
      matchScoreVariance(delta + sd, sigmaTau, tieKappa, model, tieNu)
    )
  );
}

interface SimRolloutLadder {
  ladder: PrecisionRolloutLadder;
  tracked: boolean;
  k: number;
  activeIndices: number[];
  ratingModel: RatingModel;
  sigmaTau: number;
  tieKappa: number;
  tieNu: number;
  theta: Float64Array;
  sigma: Float64Array;
  varArr: Float64Array;
  tau: Float64Array;
  cov?: Float64Array;
  unpinnedCov?: Float64Array;
  degree?: Float64Array;
  hasPlayed?: Uint8Array;
  playedCount: number;
  uScratch?: Float64Array;
  seScratch?: Float64Array;
  swScratch?: Float64Array;
  matches: Int32Array;
  ranked: Uint8Array;
  initProvisionalCount: number;
  provisionalCount: number;
  activeProvisionalCount: number;
  pausedProvisionalCount: number;
  initLadderMatches: number;
  ladderMatchesPlayed: number;
  agentWeightEpoch: number;
  agentWeights?: Uint8Array;
  matchmakingWeight?: number;
  id: string;
  settledMatchesRemaining?: number;
  settledAtDays?: number;
  pairMatches: Int32Array;
  vMat: Float64Array;
  rank: Int32Array;
  ucbIdx: number[];
  ucbRank: Int32Array;
  topW: Float64Array;
  cliqueScale: number;
  oppScale: number;
  lastMatchNumber: number;
  bestI: number;
  bestJ: number;
  bestScore: number;
  trackers: Array<TrackedRolloutAgent | undefined>;
}

function refreshRolloutTopPair(sim: SimRolloutLadder, exploit: number): void {
  const {
    k,
    activeIndices,
    theta,
    sigma,
    varArr,
    cov,
    matches,
    ranked,
    pairMatches,
    vMat,
    rank,
    ucbIdx,
    ucbRank,
    topW,
  } = sim;
  const kActive = activeIndices.length;
  const isSettling = sim.ladder.status === 'settling' && sim.activeProvisionalCount > 0;
  ucbIdx.sort((a, b) => (theta[b] + 1.5 * sigma[b]) - (theta[a] + 1.5 * sigma[a]) || a - b);
  let hasPlayed = false;
  for (let r = 0; r < kActive; r++) {
    const idx = ucbIdx[r];
    ucbRank[idx] = r;
    if (matches[idx] > 0) hasPlayed = true;
  }
  const rankSpan = Math.max(12, kActive - 1);
  for (let a = 0; a < kActive; a++) {
    const i = activeIndices[a];
    const q = Math.min(rank[i], ucbRank[i]) / rankSpan;
    topW[i] = (1 - exploit) + exploit * 4.0 * Math.exp(-3.5 * q);
  }

  let featuredIdx = -1;
  if (sim.agentWeights) {
    const buckets: Array<WeightedBucket<number | undefined>> = [];
    let sumPlayable = 0;
    for (let a = 0; a < kActive; a++) {
      const i = activeIndices[a];
      const w = sim.agentWeights[i] ?? 0;
      if (w <= 0) continue;
      const mi0 = matches[i] === 0;
      const siRanked = isSettling && ranked[i] === 1;
      let hasOpp = false;
      for (let b = 0; b < kActive; b++) {
        const j = activeIndices[b];
        if (j === i) continue;
        if (hasPlayed && mi0 && matches[j] === 0) continue;
        if (siRanked && ranked[j] === 1) continue;
        hasOpp = true;
        break;
      }
      if (!hasOpp) continue;
      sumPlayable += w;
      const stableId = sim.ladder.agents[i]?.versionId ?? i;
      buckets.push({key: `A:${String(stableId).padStart(10, '0')}`, weight: w, value: i});
    }
    if (sumPlayable > 0) {
      const normalW = Math.max(0, 100 - sumPlayable);
      if (normalW > 0) buckets.push({key: '~normal', weight: normalW, value: undefined});
      const step = Math.max(
        0,
        sim.initLadderMatches + sim.ladderMatchesPlayed - sim.agentWeightEpoch
      );
      const picked = selectWeightedBucket(buckets, step)?.value;
      if (picked !== undefined) featuredIdx = picked;
    }
  }

  let bestScore = -1;
  let bi = -1;
  let bj = -1;
  for (let a = 0; a < kActive; a++) {
    const i = activeIndices[a];
    const wi = topW[i];
    const vi = varArr[i];
    const mi0 = matches[i] === 0;
    const siRanked = isSettling && ranked[i] === 1;
    const row = i * k;
    for (let b = a + 1; b < kActive; b++) {
      const j = activeIndices[b];
      if (featuredIdx >= 0 && i !== featuredIdx && j !== featuredIdx) continue;
      if (hasPlayed && mi0 && matches[j] === 0) continue;
      if (siRanked && ranked[j] === 1) continue;
      const vij = vMat[row + j];
      const varDiff = cov
        ? Math.max(1e-12, cov[row + i] + cov[j * k + j] - 2 * cov[row + j])
        : vi + varArr[j];
      const info = 0.5 * Math.log(1 + vij * varDiff);
      const score = (info * Math.sqrt(wi * topW[j])) / (1 + 0.15 * pairMatches[row + j]);
      if (score > bestScore) {
        bestScore = score;
        bi = i;
        bj = j;
      }
    }
  }
  sim.bestI = bi;
  sim.bestJ = bj;
  sim.bestScore = bestScore;
}

// Cross-ladder expected-Fisher matchmaking rollout for Elo convergence and settling ETAs.
//
// Assumes fixed expected ratings (`theta`), no synthetic future entrants/re-uploads, and simulates
// the real active-learning scheduler (`info * sqrt(w_i w_j) * repeat * aging` with `4K` starvation
// and the settling-ladder ranked-vs-ranked guard) across all playable ladders in one pass. When
// `ladder.covariance` is supplied, uses exact gauge-unpinned Sherman-Morrison covariance updates
// and `computeEffectiveEloStd` over the full graph (including retired entries) with cached `vMat`;
// otherwise falls back to the O(1) diagonal precision update for synthetic callers without a
// full covariance matrix.
export function projectArenaPrecisionReport(
  opts: ArenaPrecisionRolloutOptions
): ArenaPrecisionReport {
  const {
    ladders,
    globalMatchCount,
    nowSeconds,
    targetLadderIds,
    mode = 'full',
    exploit = MATCHMAKING_EXPLOIT,
    agingRate = MATCHMAKING_AGING_RATE,
    maxWaitCycles = MATCHMAKING_MAX_WAIT_CYCLES,
    maxSteps = ROLLOUT_MAX_STEPS,
    maxDays = ROLLOUT_MAX_DAYS,
    ladderWeightEpoch = 0,
  } = opts;

  const configuredLadderWeightTotal = opts.configuredLadderWeightTotal ??
    ladders.reduce((sum, l) => sum + (l.matchmakingWeight ?? 0), 0);
  const hasAnyLadderWeight =
    opts.hasAnyLadderWeight === true ||
    configuredLadderWeightTotal > 0 ||
    ladders.some(l => l.matchmakingWeight !== undefined);
  const configuredNormalBudget = Math.max(0, 100 - configuredLadderWeightTotal);

  const versions = new Map<string, Map<number, EloPrecisionProjection>>();
  const settling = new Map<string, LadderSettlingEta>();
  const simLadders: SimRolloutLadder[] = [];

  for (const ladder of ladders) {
    const isTarget = !targetLadderIds || targetLadderIds.has(ladder.id);
    const k = ladder.agents.length;
    const activeIndices: number[] = [];
    const distinctAgents = new Set<number>();
    let activeProvisionalCount = 0;
    let pausedProvisionalCount = 0;
    for (let i = 0; i < k; i++) {
      const a = ladder.agents[i];
      if (a.retired) continue;
      const isRanked = a.rankedAt !== undefined || a.se <= RANKED_MAX_SE;
      if (a.matchmakingWeight === 0) {
        if (!isRanked) pausedProvisionalCount++;
        continue;
      }
      activeIndices.push(i);
      distinctAgents.add(a.agentId);
      if (!isRanked) activeProvisionalCount++;
    }
    const provisionalCount = activeProvisionalCount + pausedProvisionalCount;
    const kActive = activeIndices.length;
    const minNeeded = ladder.status === 'settling' ? 2 : Math.max(2, ladder.minAgents);

    const pausedByWeight =
      ladder.matchmakingWeight === 0 ||
      (
        hasAnyLadderWeight &&
        ladder.matchmakingWeight === undefined &&
        configuredNormalBudget === 0
      );

    const playable =
      !ladder.unplayable &&
      !pausedByWeight &&
      kActive >= 2 &&
      distinctAgents.size >= minNeeded;

    if (!playable) {
      if (isTarget) {
        const byVer = new Map<number, EloPrecisionProjection>();
        for (const idx of activeIndices) {
          const a = ladder.agents[idx];
          if (a.isAnchor) continue;
          byVer.set(
            a.versionId,
            projectEloPrecision({
              matches: a.matches,
              se: a.se,
              rankedAt: a.rankedAt,
              nowSeconds,
              targets: opts.targets,
            })
          );
        }
        versions.set(ladder.id, byVer);
        if (ladder.status === 'settling') {
          settling.set(ladder.id, {
            provisionalCount,
            matchesRemaining: 0,
            ...(provisionalCount === 0 ? {estimatedDays: 0} : {}),
          });
        }
      }
      continue;
    }

    const ratingModel: RatingModel = ladder.ratingModel ?? 'pair';
    const sigmaTau = ladder.sigmaTau ?? 0;
    const tieKappa = ladder.tieKappa ?? 0;
    const tieNu = ladder.tieNu ?? 0;
    const theta = new Float64Array(k);
    const sigma = new Float64Array(k);
    const varArr = new Float64Array(k);
    const tau = new Float64Array(k);
    const matches = new Int32Array(k);
    const ranked = new Uint8Array(k);
    const trackers: Array<TrackedRolloutAgent | undefined> = new Array(k);

    for (let i = 0; i < k; i++) {
      const a = ladder.agents[i];
      theta[i] = (a.elo - 1500) / ELO_SCALE;
      const clampedSe = Math.max(1, Math.min(PRIOR_ELO_STD, a.se));
      sigma[i] = clampedSe / ELO_SCALE;
      varArr[i] = sigma[i] * sigma[i];
      tau[i] = 1 / varArr[i];
      matches[i] = a.matches;
      const isRanked = a.rankedAt !== undefined || a.se <= RANKED_MAX_SE;
      ranked[i] = isRanked ? 1 : 0;

      if (isTarget && !a.retired && a.matchmakingWeight !== 0 && !a.isAnchor && mode === 'full') {
        const spec = opts.targets ?? defaultPrecisionTargets(isRanked);
        const reached: Array<{matchesNeeded: number; estimatedDays?: number} | undefined> =
          new Array(spec.length);
        let pendingTargets = 0;
        for (let t = 0; t < spec.length; t++) {
          const target = spec[t];
          const targetSe = target.targetSe ?? target.ci95 / 1.96;
          const alreadyMet = (target.label === 'Ranked' && isRanked) || a.se <= targetSe;
          if (alreadyMet) {
            reached[t] = {matchesNeeded: 0, estimatedDays: 0};
          } else {
            pendingTargets++;
          }
        }
        trackers[i] = {
          spec,
          initMatches: a.matches,
          initSe: clampedSe,
          initRanked: isRanked,
          reached,
          pendingTargets,
          history: [],
          milestoneFlags: new Set<number>(),
        };
      }
    }

    const pairMatches = new Int32Array(k * k);
    let totalLadderMatches = 0;
    for (const p of ladder.pairMatches) {
      if (p.i < 0 || p.i >= k || p.j < 0 || p.j >= k || p.i === p.j || p.matches <= 0) continue;
      pairMatches[p.i * k + p.j] += p.matches;
      pairMatches[p.j * k + p.i] += p.matches;
      totalLadderMatches += p.matches;
    }

    let agentWeights: Uint8Array | undefined;
    for (let i = 0; i < k; i++) {
      const w = ladder.agents[i].matchmakingWeight;
      if (w !== undefined && w > 0) {
        if (!agentWeights) agentWeights = new Uint8Array(k);
        agentWeights[i] = w;
      }
    }

    const vMat = new Float64Array(k * k);
    for (let i = 0; i < k; i++) {
      for (let j = i + 1; j < k; j++) {
        const v = matchScoreVariance(theta[i] - theta[j], sigmaTau, tieKappa, ratingModel, tieNu);
        vMat[i * k + j] = v;
        vMat[j * k + i] = v;
      }
    }

    let cov: Float64Array | undefined;
    let unpinnedCov: Float64Array | undefined;
    let degree: Float64Array | undefined;
    let hasPlayed: Uint8Array | undefined;
    let playedCount = 0;
    let uScratch: Float64Array | undefined;
    let seScratch: Float64Array | undefined;
    let swScratch: Float64Array | undefined;
    if (ladder.covariance?.length === k * k) {
      if (ladder.degree?.length === k) {
        degree = new Float64Array(ladder.degree);
      } else {
        degree = new Float64Array(k);
        for (let i = 0; i < k; i++) {
          for (let j = i + 1; j < k; j++) {
            const n = pairMatches[i * k + j];
            if (n <= 0) continue;
            const w = n * vMat[i * k + j];
            degree[i] += w;
            degree[j] += w;
          }
        }
      }
      const unpinned = unpinGaugeCovariance(ladder.covariance, degree, k);
      cov = unpinned.cov;
      unpinnedCov = unpinned.unpinnedCov;
      hasPlayed = unpinned.hasPlayed;
      playedCount = unpinned.playedCount;
      uScratch = new Float64Array(k);
      seScratch = new Float64Array(k);
      swScratch = new Float64Array(k);
    }

    const byTheta = activeIndices.slice().sort((a, b) => theta[b] - theta[a] || a - b);
    const rank = new Int32Array(k);
    for (let r = 0; r < kActive; r++) rank[byTheta[r]] = r;

    const sim: SimRolloutLadder = {
      ladder,
      tracked: isTarget,
      k,
      activeIndices,
      ratingModel,
      sigmaTau,
      tieKappa,
      tieNu,
      theta,
      sigma,
      varArr,
      tau,
      ...(cov ? {cov, unpinnedCov, degree, hasPlayed, uScratch, seScratch, swScratch} : {}),
      playedCount,
      matches,
      ranked,
      initProvisionalCount: provisionalCount,
      provisionalCount,
      activeProvisionalCount,
      pausedProvisionalCount,
      initLadderMatches: ladder.ladderMatchCount ?? totalLadderMatches,
      ladderMatchesPlayed: 0,
      agentWeightEpoch: ladder.agentWeightEpoch ?? 0,
      ...(agentWeights ? {agentWeights} : {}),
      ...(ladder.matchmakingWeight !== undefined
        ? {matchmakingWeight: ladder.matchmakingWeight}
        : {}),
      id: ladder.id,
      ...(ladder.status === 'settling' && provisionalCount === 0
        ? {settledMatchesRemaining: 0, settledAtDays: 0}
        : {}),
      pairMatches,
      vMat,
      rank,
      ucbIdx: activeIndices.slice(),
      ucbRank: new Int32Array(k),
      topW: new Float64Array(k),
      cliqueScale: kActive / (kActive - 1),
      oppScale: (kActive - 2) / (kActive - 1),
      lastMatchNumber: ladder.lastMatchNumber,
      bestI: -1,
      bestJ: -1,
      bestScore: -1,
      trackers,
    };
    refreshRolloutTopPair(sim, exploit);
    simLadders.push(sim);
  }

  const trackedSims = simLadders.filter(s => s.tracked);
  if (trackedSims.length === 0) return {versions, settling};

  const hasClock = simLadders.every(
    s => s.ladder.secondsPerMatch !== undefined &&
      Number.isFinite(s.ladder.secondsPerMatch) &&
      s.ladder.secondsPerMatch > 0
  );

  const allTrackedSatisfied = (): boolean => {
    for (const sim of trackedSims) {
      if (
        sim.ladder.status === 'settling' &&
        sim.settledMatchesRemaining === undefined &&
        sim.activeProvisionalCount > 0
      ) {
        return false;
      }
      if (mode === 'settling') continue;
      for (const tr of sim.trackers) {
        if (!tr) continue;
        if (tr.pendingTargets > 0) return false;
        if (tr.history.length < ROLLOUT_MIN_RATE_SAMPLE_MATCHES) return false;
      }
    }
    return true;
  };

  let seq = globalMatchCount;
  let elapsedSeconds = 0;
  const maxElapsedSeconds = maxDays * 86400;

  for (let step = 0; step < maxSteps; step++) {
    if (allTrackedSatisfied()) break;
    const active = simLadders.filter(s => s.bestI >= 0);
    if (active.length === 0) break;

    const picked = pickNextCrossLadderCandidate(active, {
      globalMatchCount: seq,
      weightStep: Math.max(0, seq - ladderWeightEpoch),
      agingRate,
      maxWaitCycles,
      scheduleOpts: {
        ladderWeightEpoch,
        configuredLadderWeightTotal,
        hasAnyLadderWeight,
      },
      getScore: sim => sim.bestScore,
    });
    const chosen = picked?.candidate;
    if (!chosen || chosen.bestI < 0 || chosen.bestJ < 0) break;

    const i = chosen.bestI;
    const j = chosen.bestJ;
    const k = chosen.k;

    if (hasClock) {
      const ladderSeconds = chosen.ladder.secondsPerMatch!;
      const si = chosen.ladder.agents[i].secondsPerMatch;
      const sj = chosen.ladder.agents[j].secondsPerMatch;
      const sumSeconds = (si ?? ladderSeconds) + (sj ?? ladderSeconds) - ladderSeconds;
      const matchSeconds = si !== undefined || sj !== undefined
        ? Math.max(0.25 * ladderSeconds, Math.min(3.0 * ladderSeconds, sumSeconds))
        : ladderSeconds;
      elapsedSeconds += matchSeconds;
      if (elapsedSeconds > maxElapsedSeconds) break;
    }

    const v0 = chosen.vMat[i * k + j];
    const varDiff = chosen.cov
      ? Math.max(1e-12, chosen.cov[i * k + i] + chosen.cov[j * k + j] - 2 * chosen.cov[i * k + j])
      : chosen.varArr[i] + chosen.varArr[j];
    const vij = expectedMatchScoreVariance(
      chosen.theta[i] - chosen.theta[j],
      varDiff,
      chosen.sigmaTau,
      chosen.tieKappa,
      v0,
      chosen.ratingModel,
      chosen.tieNu
    );

    if (chosen.cov && chosen.unpinnedCov && chosen.degree && chosen.hasPlayed) {
      applyExpectedFisherCovarianceUpdate(chosen.unpinnedCov, k, i, j, vij, chosen.uScratch);
      if (!chosen.hasPlayed[i]) {
        chosen.hasPlayed[i] = 1;
        chosen.playedCount++;
      }
      if (!chosen.hasPlayed[j]) {
        chosen.hasPlayed[j] = 1;
        chosen.playedCount++;
      }
      chosen.degree[i] += vij;
      chosen.degree[j] += vij;
      writeGaugeAdjustedCovariance(
        chosen.unpinnedCov,
        chosen.cov,
        k,
        chosen.hasPlayed,
        -gaugeShift(chosen.playedCount)
      );
      const nextStd = computeEffectiveEloStd(
        chosen.cov,
        chosen.degree,
        k,
        chosen.seScratch,
        chosen.swScratch
      );
      for (let m = 0; m < k; m++) {
        const s = nextStd[m] / ELO_SCALE;
        chosen.sigma[m] = s;
        chosen.varArr[m] = s * s;
      }
    } else {
      const varI = chosen.varArr[i];
      const varJ = chosen.varArr[j];
      chosen.tau[i] += chosen.cliqueScale * (vij / (1 + chosen.oppScale * vij * varJ));
      chosen.tau[j] += chosen.cliqueScale * (vij / (1 + chosen.oppScale * vij * varI));
      chosen.varArr[i] = 1 / chosen.tau[i];
      chosen.varArr[j] = 1 / chosen.tau[j];
      chosen.sigma[i] = Math.sqrt(chosen.varArr[i]);
      chosen.sigma[j] = Math.sqrt(chosen.varArr[j]);
    }
    chosen.matches[i] += 1;
    chosen.matches[j] += 1;
    chosen.pairMatches[i * k + j] += 1;
    chosen.pairMatches[j * k + i] += 1;
    chosen.ladderMatchesPlayed += 1;

    const daysNow = hasClock ? elapsedSeconds / 86400 : 0;
    const touched = chosen.cov ? chosen.activeIndices : [i, j];
    for (const idx of touched) {
      const curSe = chosen.sigma[idx] * ELO_SCALE;
      if (!chosen.ranked[idx] && curSe <= RANKED_MAX_SE) {
        chosen.ranked[idx] = 1;
        chosen.provisionalCount--;
        chosen.activeProvisionalCount--;
      }
      const tr = chosen.trackers[idx];
      if (!tr) continue;
      const isParticipant = idx === i || idx === j;
      const added = chosen.matches[idx] - tr.initMatches;
      let sampleIndex: number | undefined;
      if (isParticipant) {
        sampleIndex = tr.history.length;
        tr.history.push({se: curSe, added, days: daysNow});
      }
      if (tr.pendingTargets > 0) {
        for (let t = 0; t < tr.spec.length; t++) {
          if (tr.reached[t] !== undefined) continue;
          const target = tr.spec[t];
          const targetSe = target.targetSe ?? target.ci95 / 1.96;
          if (curSe <= targetSe) {
            tr.reached[t] = {
              matchesNeeded: added,
              ...(hasClock ? {estimatedDays: daysNow} : {}),
            };
            tr.pendingTargets--;
            if (sampleIndex === undefined) {
              sampleIndex = tr.history.length;
              tr.history.push({se: curSe, added, days: daysNow});
            }
            tr.milestoneFlags.add(sampleIndex);
          }
        }
      }
    }

    if (
      chosen.ladder.status === 'settling' &&
      chosen.provisionalCount <= 0 &&
      chosen.settledMatchesRemaining === undefined
    ) {
      chosen.settledMatchesRemaining = chosen.ladderMatchesPlayed;
      if (hasClock) chosen.settledAtDays = daysNow;
    }

    seq += 1;
    chosen.lastMatchNumber = seq;
    refreshRolloutTopPair(chosen, exploit);
  }

  const endDays = hasClock ? elapsedSeconds / 86400 : 0;

  for (const sim of trackedSims) {
    if (sim.ladder.status === 'settling') {
      if (sim.settledMatchesRemaining !== undefined) {
        const estimatedDays = sim.settledAtDays;
        const estimatedAt = estimatedDays !== undefined && sim.settledMatchesRemaining > 0
          ? nowSeconds + Math.round(estimatedDays * 86400)
          : undefined;
        settling.set(sim.ladder.id, {
          provisionalCount: sim.initProvisionalCount,
          matchesRemaining: sim.settledMatchesRemaining,
          ...(estimatedDays !== undefined ? {estimatedDays} : {}),
          ...(estimatedAt !== undefined ? {estimatedAt} : {}),
        });
      } else {
        // Settling exceeded rollout cap; extrapolate remaining ladder matches from provisional
        // entrants.
        let sumExtra = 0;
        let maxExtra = 0;
        for (const i of sim.activeIndices) {
          if (sim.ranked[i] === 1) continue;
          const curSe = sim.sigma[i] * ELO_SCALE;
          const info = estimateMatchInfoPerMatch(sim.matches[i], curSe);
          const extra = projectMatchesForCi95(
            sim.matches[i],
            curSe,
            info,
            RANKED_MAX_SE * 1.96
          );
          sumExtra += extra;
          if (extra > maxExtra) maxExtra = extra;
        }
        const extraLadderMatches = Math.max(maxExtra, Math.ceil(sumExtra / 2));
        const matchesRemaining = sim.ladderMatchesPlayed + extraLadderMatches;
        const ladderRate = hasClock && sim.ladderMatchesPlayed > 0 && endDays > 0
          ? sim.ladderMatchesPlayed / endDays
          : undefined;
        const estimatedDays =
          sim.pausedProvisionalCount === 0 && ladderRate !== undefined && extraLadderMatches > 0
            ? endDays + extraLadderMatches / ladderRate
            : undefined;
        const estimatedAt = estimatedDays !== undefined && matchesRemaining > 0
          ? nowSeconds + Math.round(estimatedDays * 86400)
          : undefined;
        settling.set(sim.ladder.id, {
          provisionalCount: sim.initProvisionalCount,
          matchesRemaining,
          ...(estimatedDays !== undefined ? {estimatedDays} : {}),
          ...(estimatedAt !== undefined ? {estimatedAt} : {}),
        });
      }
    }

    if (mode === 'settling') continue;

    const byVer = new Map<number, EloPrecisionProjection>();
    for (let i = 0; i < sim.k; i++) {
      const a = sim.ladder.agents[i];
      const tr = sim.trackers[i];
      if (!tr) continue;

      const hist = tr.history;
      const initPrecElo = 1 / Math.max(1, tr.initSe * tr.initSe);
      const last = hist.length > 0 ? hist[hist.length - 1] : undefined;
      const midIdx = hist.length >= 2 ? Math.floor(hist.length / 2) : -1;
      const mid = midIdx >= 0 ? hist[midIdx] : undefined;

      const baseSe = mid ? mid.se : tr.initSe;
      const baseAdded = mid ? mid.added : 0;
      const baseDays = mid ? mid.days : 0;
      const tailMatches = last ? last.added - baseAdded : 0;
      const tailPrecDiff = last
        ? 1 / Math.max(1, last.se * last.se) - 1 / Math.max(1, baseSe * baseSe)
        : 0;
      const fallbackInfo = estimateMatchInfoPerMatch(a.matches, a.se);
      const tailInfoPerMatch = tailMatches > 0 && tailPrecDiff > 0
        ? Math.max(1e-6, tailPrecDiff / tailMatches)
        : fallbackInfo;
      const tailDays = last ? last.days - baseDays : 0;
      const tailMatchesPerDay = hasClock && tailMatches > 0 && tailDays > 0
        ? tailMatches / tailDays
        : undefined;

      const lastAdded = last ? last.added : 0;
      const lastSe = last ? last.se : tr.initSe;
      const lastDays = last ? last.days : 0;
      const overallPrecDiff = last ? 1 / Math.max(1, last.se * last.se) - initPrecElo : 0;
      const infoPerMatch = lastAdded > 0 && overallPrecDiff > 0
        ? Math.max(1e-6, overallPrecDiff / lastAdded)
        : tailInfoPerMatch;

      const targets: PrecisionProjectionRow[] = tr.spec.map((t, idx) => {
        const targetSe = t.targetSe ?? t.ci95 / 1.96;
        const hit = tr.reached[idx];
        if (hit !== undefined) {
          const estimatedAt = hit.estimatedDays !== undefined &&
            (hit.matchesNeeded > 0 || hit.estimatedDays > 0)
            ? nowSeconds + Math.round(hit.estimatedDays * 86400)
            : undefined;
          return {
            ...(t.label ? {label: t.label} : {}),
            ci95: t.ci95,
            targetSe,
            matchesNeeded: hit.matchesNeeded,
            ...(hit.estimatedDays !== undefined ? {estimatedDays: hit.estimatedDays} : {}),
            ...(estimatedAt !== undefined ? {estimatedAt} : {}),
          };
        }
        const extraMatches = projectMatchesForCi95(
          a.matches + lastAdded,
          lastSe,
          tailInfoPerMatch,
          targetSe * 1.96
        );
        const matchesNeeded = lastAdded + extraMatches;
        const estimatedDays = hasClock && tailMatchesPerDay !== undefined && tailMatchesPerDay > 0
          ? lastDays + extraMatches / tailMatchesPerDay
          : undefined;
        const estimatedAt = estimatedDays !== undefined && matchesNeeded > 0
          ? nowSeconds + Math.round(estimatedDays * 86400)
          : undefined;
        return {
          ...(t.label ? {label: t.label} : {}),
          ci95: t.ci95,
          targetSe,
          matchesNeeded,
          ...(estimatedDays !== undefined ? {estimatedDays} : {}),
          ...(estimatedAt !== undefined ? {estimatedAt} : {}),
        };
      });

      const rankedRow = !tr.initRanked
        ? targets.find(t => t.label === 'Ranked')
        : undefined;
      let rankedMatchesNeeded = 0;
      let rankedDays: number | undefined = tr.initRanked ? 0 : undefined;
      let rankedAt: number | undefined;
      if (!tr.initRanked) {
        if (rankedRow) {
          rankedMatchesNeeded = rankedRow.matchesNeeded;
          rankedDays = rankedRow.estimatedDays;
          rankedAt = rankedRow.estimatedAt;
        } else {
          const extra = projectMatchesForCi95(
            a.matches + lastAdded,
            lastSe,
            tailInfoPerMatch,
            RANKED_MAX_SE * 1.96
          );
          rankedMatchesNeeded = lastAdded + extra;
          rankedDays = hasClock && tailMatchesPerDay !== undefined && tailMatchesPerDay > 0
            ? lastDays + extra / tailMatchesPerDay
            : undefined;
          rankedAt = rankedDays !== undefined && rankedMatchesNeeded > 0
            ? nowSeconds + Math.round(rankedDays * 86400)
            : undefined;
        }
      }

      const isStableRateRow = (
        t: PrecisionProjectionRow | undefined
      ): t is PrecisionProjectionRow =>
        t !== undefined &&
        t.matchesNeeded > 0 &&
        t.estimatedDays !== undefined &&
        t.estimatedDays > 0 &&
        (
          t.matchesNeeded >= ROLLOUT_MIN_RATE_HORIZON_MATCHES ||
          t.estimatedDays >= ROLLOUT_MIN_RATE_HORIZON_DAYS
        );
      const stableRow = !tr.initRanked && isStableRateRow(rankedRow)
        ? rankedRow
        : targets.find(isStableRateRow);
      const fallbackRow = !tr.initRanked && rankedRow && rankedRow.matchesNeeded > 0
        ? rankedRow
        : targets.find(t => t.matchesNeeded > 0 && t.estimatedDays !== undefined);
      const matchesPerDay = stableRow?.estimatedDays
        ? stableRow.matchesNeeded / stableRow.estimatedDays
        : tailMatchesPerDay !== undefined
          ? tailMatchesPerDay
          : fallbackRow?.estimatedDays && fallbackRow.estimatedDays > 0
            ? fallbackRow.matchesNeeded / fallbackRow.estimatedDays
            : undefined;

      // Compact monotonic SE curve for client-side custom ±CI interpolation (~10–20 knots).
      const curve: PrecisionCurvePoint[] = [
        {se: tr.initSe, matchesNeeded: 0, ...(hasClock ? {estimatedDays: 0} : {})},
      ];
      let lastCurveSe = tr.initSe;
      for (let h = 0; h < hist.length; h++) {
        const pt = hist[h];
        const isLast = h === hist.length - 1;
        if (isLast || tr.milestoneFlags.has(h) || pt.se <= lastCurveSe * 0.88) {
          if (pt.se < lastCurveSe - 1e-6) {
            curve.push({
              se: pt.se,
              matchesNeeded: pt.added,
              ...(hasClock ? {estimatedDays: pt.days} : {}),
            });
            lastCurveSe = pt.se;
          }
        }
      }

      byVer.set(a.versionId, {
        matches: a.matches,
        se: a.se,
        ci95: Math.round(1.96 * a.se),
        infoPerMatch,
        ...(matchesPerDay !== undefined ? {matchesPerDay} : {}),
        ranked: tr.initRanked,
        rankedMatchesNeeded,
        ...(rankedDays !== undefined ? {rankedDays} : {}),
        ...(rankedAt !== undefined ? {rankedAt} : {}),
        targets,
        curve,
        tailInfoPerMatch,
        ...(tailMatchesPerDay !== undefined ? {tailMatchesPerDay} : {}),
      });
    }
    versions.set(sim.ladder.id, byVer);
  }

  return {versions, settling};
}
