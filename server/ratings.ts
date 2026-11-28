// Whole-history Generalized Davidson rating engine, Likelihood of Superiority (LOS) rank
// intervals, streak/top-K clock helpers, and active-learning match scheduler.
//
// Why Generalized Davidson instead of sequential Elo/Glicko:
//   1. Every Arena match is a 2-game seat-swapped mirror/pool series (`WW`, `WT`/`TW`,
//      split `WL`/`LW`/`TT`, `TL`/`LT`, `LL`). Collapsing 2-0 sweeps and 1-1 splits into
//      independent Bernoulli games ignores within-match correlation (e.g. symmetric team/lead
//      matchups that frequently split 1-1).
//   2. Whole-history MAP estimation over all `(version_i, version_j)` pair counts eliminates
//      path dependence (match order never changes ratings) and yields the exact joint Laplace
//      covariance matrix `Sigma = H^{-1}`, which is required for correlated pairwise LOS
//      `Var(theta_i - theta_j) = Sigma_ii + Sigma_jj - 2 Sigma_ij`.

export const ELO_SCALE = 400 / Math.LN10;
// Logistic-normal scale factor `3 (ln 10)^2 / (400^2 pi^2)` used to integrate a logistic
// win-probability curve against a Gaussian opponent + posterior rating distribution for GXE.
export const GXE_C = (3 * Math.LN10 * Math.LN10) / (400 * 400 * Math.PI * Math.PI);

export type GameOutcome = 'W' | 'L' | 'T';
export type MatchCategory = 'WW' | 'WT' | 'TW' | 'WL' | 'LW' | 'TT' | 'TL' | 'LT' | 'LL';
export type TernaryMatchOutcome = 'W' | 'L' | 'T';

export interface PairMatchCounts {
  i: number;
  j: number;
  ww: number;
  wt: number;
  split: number;
  tl: number;
  ll: number;
}

export interface RatingResult {
  theta: Float64Array;
  elo: Float64Array;
  eloStd: Float64Array;
  ci95: Float64Array;
  eloLcb: Float64Array;
  eloUcb: Float64Array;
  gxe: Float64Array;
  covariance: Float64Array;
  nu0: number;
  nu1: number;
}

export interface StreakState {
  currentWinStreak: number;
  currentLossStreak: number;
  maxWinStreak: number;
  maxLossStreak: number;
}

export interface PairwiseStreakState {
  currentStreak: number;
  lowMaxWinStreak: number;
  highMaxWinStreak: number;
}

export interface LadderMatchState {
  id: string;
  activeAgentIndices: number[];
  agentIds: Int32Array;
  minAgents: number;
  theta: Float64Array;
  sigma: Float64Array;
  agentMatches: Int32Array;
  pairMatches: Int32Array;
  lastMatchNumber: number;
  residencyMultipliers?: Float64Array;
}

export interface NextMatchChoice {
  ladderId: string;
  agentI: number;
  agentJ: number;
  priorityScore: number;
}

export interface TournamentGameInput {
  i: number;
  j: number;
  outcome: GameOutcome;
}

export interface TournamentRatingResult {
  theta: Float64Array;
  elo: Float64Array;
  eloStd: Float64Array;
  covariance: Float64Array;
  nu: number;
}

function choleskyDecompose(A: Float64Array, M: number, L: Float64Array): void {
  L.fill(0);
  for (let i = 0; i < M; i++) {
    for (let j = 0; j <= i; j++) {
      let sum = A[i * M + j];
      for (let k = 0; k < j; k++) sum -= L[i * M + k] * L[j * M + k];
      L[i * M + j] = i === j ? Math.sqrt(Math.max(sum, 1e-12)) : sum / L[j * M + j];
    }
  }
}

function solveCholesky(
  L: Float64Array,
  b: Float64Array,
  M: number,
  out: Float64Array,
  scratch: Float64Array
): void {
  for (let i = 0; i < M; i++) {
    let sum = b[i];
    for (let k = 0; k < i; k++) sum -= L[i * M + k] * scratch[k];
    scratch[i] = sum / L[i * M + i];
  }
  for (let i = M - 1; i >= 0; i--) {
    let sum = scratch[i];
    for (let k = i + 1; k < M; k++) sum -= L[k * M + i] * out[k];
    out[i] = sum / L[i * M + i];
  }
}

function invertSPDMatrix(A: Float64Array, M: number): Float64Array {
  const L = new Float64Array(M * M);
  choleskyDecompose(A, M, L);
  const Linv = new Float64Array(M * M);
  for (let i = 0; i < M; i++) {
    Linv[i * M + i] = 1 / L[i * M + i];
    for (let j = 0; j < i; j++) {
      let sum = 0;
      for (let k = j; k < i; k++) sum -= L[i * M + k] * Linv[k * M + j];
      Linv[i * M + j] = sum / L[i * M + i];
    }
  }
  const inv = new Float64Array(M * M);
  for (let i = 0; i < M; i++) {
    for (let j = 0; j <= i; j++) {
      let sum = 0;
      for (let k = i; k < M; k++) sum += Linv[k * M + i] * Linv[k * M + j];
      inv[i * M + j] = sum;
      inv[j * M + i] = sum;
    }
  }
  return inv;
}

interface PairDerivativeTerm {
  i: number;
  j: number;
}

interface LaplaceSolveOptions<T extends PairDerivativeTerm> {
  count: number;
  priorPrecision: number;
  theta: Float64Array;
  pairs: readonly T[];
  evalTerm: (pair: T, delta: number) => {ll: number; g: number; w: number};
  minHessianWeight?: number;
}

function solvePairwiseLaplace<T extends PairDerivativeTerm>(
  opts: LaplaceSolveOptions<T>
): {covariance: Float64Array; hasPlayed: Uint8Array; playedCount: number; degree: Float64Array} {
  const {
    count: M,
    priorPrecision,
    theta,
    pairs,
    evalTerm,
    minHessianWeight = 0,
  } = opts;
  const evalLogPosterior = (x: Float64Array): number => {
    let val = 0;
    for (let i = 0; i < M; i++) val -= 0.5 * priorPrecision * x[i] * x[i];
    for (const p of pairs) {
      val += evalTerm(p, x[p.i] - x[p.j]).ll;
    }
    return val;
  };

  const grad = new Float64Array(M);
  const H = new Float64Array(M * M);
  const L = new Float64Array(M * M);
  const step = new Float64Array(M);
  const scratch = new Float64Array(M);
  const cand = new Float64Array(M);

  // Full-matrix Cholesky Newton method with backtracking line search.
  // Unlike diagonal Jacobi updates (which oscillate on bipartite match graphs where
  // lambda_max(D^{-1} H) ~= 2), exact Newton converges quadratically to < 1e-12 in 4-6 steps.
  for (let iter = 0; iter < 25; iter++) {
    H.fill(0);
    let obj = 0;
    for (let i = 0; i < M; i++) {
      grad[i] = -priorPrecision * theta[i];
      H[i * M + i] = priorPrecision;
      obj -= 0.5 * priorPrecision * theta[i] * theta[i];
    }

    for (const p of pairs) {
      const {i, j} = p;
      const {ll, g, w} = evalTerm(p, theta[i] - theta[j]);
      obj += ll;
      grad[i] += g;
      grad[j] -= g;
      H[i * M + i] += w;
      H[j * M + j] += w;
      H[i * M + j] -= w;
      H[j * M + i] -= w;
    }

    let maxGrad = 0;
    for (let i = 0; i < M; i++) {
      const ag = Math.abs(grad[i]);
      if (ag > maxGrad) maxGrad = ag;
    }
    if (maxGrad < 1e-12) break;

    choleskyDecompose(H, M, L);
    solveCholesky(L, grad, M, step, scratch);

    let alpha = 1.0;
    while (alpha > 1e-6) {
      for (let i = 0; i < M; i++) cand[i] = theta[i] + alpha * step[i];
      if (evalLogPosterior(cand) >= obj - 1e-12) break;
      alpha *= 0.5;
    }

    let maxStep = 0;
    for (let i = 0; i < M; i++) {
      const d = alpha * step[i];
      theta[i] += d;
      if (Math.abs(d) > maxStep) maxStep = Math.abs(d);
    }
    if (maxStep < 1e-12) break;
  }

  // Assemble the exact negative Hessian at the converged MAP optimum for Laplace covariance.
  H.fill(0);
  const hasPlayed = new Uint8Array(M);
  const degree = new Float64Array(M);
  for (let i = 0; i < M; i++) H[i * M + i] = priorPrecision;

  for (const p of pairs) {
    const {i, j} = p;
    const rawW = evalTerm(p, theta[i] - theta[j]).w;
    const w = minHessianWeight > 0 ? Math.max(minHessianWeight, rawW) : rawW;
    H[i * M + i] += w;
    H[j * M + j] += w;
    H[i * M + j] -= w;
    H[j * M + i] -= w;
    degree[i] += w;
    degree[j] += w;
    hasPlayed[i] = 1;
    hasPlayed[j] = 1;
  }

  // Pairwise match outcomes depend only on `theta_i - theta_j`, so the indicator vector `u`
  // (`u_i = 1/K` on the `K` versions with >0 matches, `0` on 0-match versions) is an exact
  // eigenvector of `H` (`H u = priorPrecision * u`). Pinning `u^T theta = 0` removes ONLY that
  // global shift eigenvalue while keeping 0-match versions at `priorEloStd` (350 Elo) and leaving
  // every orthogonal subspace — and therefore every pairwise variance `Var(theta_i - theta_j)` —
  // 100% exact.
  let playedCount = 0;
  for (let i = 0; i < M; i++) playedCount += hasPlayed[i];
  if (playedCount > 0) {
    const gaugeTerm = 1e6 / (playedCount * playedCount);
    for (let i = 0; i < M; i++) {
      if (!hasPlayed[i]) continue;
      for (let j = 0; j < M; j++) {
        if (!hasPlayed[j]) continue;
        H[i * M + j] += gaugeTerm;
      }
    }
  }

  return {covariance: invertSPDMatrix(H, M), hasPlayed, playedCount, degree};
}

// Converts the exact mean-pinned Laplace covariance `Sigma` into an independent-equivalent
// marginal Elo SE for each entrant without modifying `Sigma` (so pairwise `computeLOS` stays
// 100% exact). Reading `Var(theta_i - w^(-i)^T theta) / (1 + ||w^(-i)||^2)` with Fisher-degree
// leave-one-out weights `w^(-i)_k = degree[k] / (D - degree[i])` simultaneously:
//   1. Compensates `(K - 1) / K` small-field mean-pinning shrinkage (matching `Var(theta_i -
//      theta_j) = SE_i^2 + SE_j^2` on symmetric K-cliques and staying continuous with the 350 Elo
//      prior as matches -> 0).
//   2. Prevents a noisy low-match newcomer (`degree << D`) from polluting settled veterans' SEs
//      the way unweighted mean-pinning does.
// Using `e_i - w^(-i) = (D / (D - d_i)) * (e_i - w)` computes all M entries in O(M^2).
function computeEffectiveEloStd(
  covariance: Float64Array,
  degree: Float64Array,
  M: number
): Float64Array {
  const eloStd = new Float64Array(M);
  let D = 0;
  let S2 = 0;
  for (let i = 0; i < M; i++) {
    const d = degree[i];
    D += d;
    S2 += d * d;
  }

  const Sw = new Float64Array(M);
  let wSw = 0;
  if (D > 0) {
    const invD = 1 / D;
    for (let i = 0; i < M; i++) {
      let sum = 0;
      const row = i * M;
      for (let k = 0; k < M; k++) {
        const dk = degree[k];
        if (dk > 0) sum += covariance[row + k] * (dk * invD);
      }
      Sw[i] = sum;
      if (degree[i] > 0) wSw += (degree[i] * invD) * sum;
    }
  }

  for (let i = 0; i < M; i++) {
    const d = degree[i];
    const rem = D - d;
    if (d > 0 && rem > 0) {
      const quad = covariance[i * M + i] - 2 * Sw[i] + wSw;
      const denom = rem * rem + Math.max(0, S2 - d * d);
      eloStd[i] = ELO_SCALE * Math.sqrt(Math.max(0, (D * D * quad) / denom));
    } else {
      eloStd[i] = ELO_SCALE * Math.sqrt(Math.max(0, covariance[i * M + i]));
    }
  }
  return eloStd;
}

export interface DavidsonOptions {
  anchorIndex?: number;
  warmStartTheta?: Float64Array;
}

export function computeDavidsonRatings(
  numAgents: number,
  pairs: PairMatchCounts[],
  options: DavidsonOptions = {}
): RatingResult {
  const {
    anchorIndex = -1,
    warmStartTheta,
  } = options;
  const anchorElo = 1500;
  const priorEloStd = 350;
  const M = numAgents;
  if (M === 0) {
    return {
      theta: new Float64Array(0),
      elo: new Float64Array(0),
      eloStd: new Float64Array(0),
      ci95: new Float64Array(0),
      eloLcb: new Float64Array(0),
      eloUcb: new Float64Array(0),
      gxe: new Float64Array(0),
      covariance: new Float64Array(0),
      nu0: 2.0,
      nu1: 0,
    };
  }

  const theta = warmStartTheta?.length === M
    ? new Float64Array(warmStartTheta)
    : new Float64Array(M);
  let initSum = 0;
  for (let i = 0; i < M; i++) initSum += theta[i];
  const initMean = initSum / M;
  for (let i = 0; i < M; i++) theta[i] -= initMean;

  const priorSigma = priorEloStd / ELO_SCALE;
  const priorPrecision = 1 / (priorSigma * priorSigma);

  let totalSweeps = 0;
  let totalHalf = 0;
  let totalSplits = 0;
  for (const p of pairs) {
    totalSweeps += p.ww + p.ll;
    totalHalf += p.wt + p.tl;
    totalSplits += p.split;
  }
  // `nu0 = 2.0` corresponds to two independent Bradley-Terry games (`(e^{d/2} + e^{-d/2})^2 =
  // e^d + 2 + e^{-d}`). Clamping `nu0 >= 2.0` prevents noisy small samples from under-weighting
  // 1-1 splits while preserving strict log-concavity (`v(delta) > 0`) of the 5-category
  // exponential family (`+1`, `+0.5`, `0`, `-0.5`, `-1`). `nu1` empirically estimates rare
  // single-game ties (`WT`/`TW` and `TL`/`LT`).
  const nu0 = Math.max(2.0, (2 * (totalSplits + 1)) / (totalSweeps + 1));
  const nu1 = totalHalf / (totalSweeps + 1);

  const activePairs: Array<{i: number; j: number; n: number; y: number}> = [];
  for (const p of pairs) {
    const n = p.ww + p.wt + p.split + p.tl + p.ll;
    if (n === 0) continue;
    activePairs.push({i: p.i, j: p.j, n, y: p.ww + 0.5 * p.wt - 0.5 * p.tl - p.ll});
  }

  const {covariance, hasPlayed, degree} = solvePairwiseLaplace({
    count: M,
    priorPrecision,
    theta,
    pairs: activePairs,
    evalTerm: (p, delta) => {
      const e1 = Math.exp(delta);
      const em1 = 1 / e1;
      const eh = Math.exp(0.5 * delta);
      const emh = 1 / eh;
      const Z = e1 + nu1 * eh + nu0 + nu1 * emh + em1;
      const p1 = e1 / Z;
      const pm1 = em1 / Z;
      const ph = (nu1 * eh) / Z;
      const pmh = (nu1 * emh) / Z;
      const mu = (p1 - pm1) + 0.5 * (ph - pmh);
      const v = (p1 + pm1) + 0.25 * (ph + pmh) - mu * mu;
      return {
        ll: p.y * delta - p.n * Math.log(Z),
        g: p.y - p.n * mu,
        w: p.n * v,
      };
    },
  });
  const anchorOffset = anchorIndex >= 0 && anchorIndex < M ? theta[anchorIndex] : 0;

  const elo = new Float64Array(M);
  const eloStd = computeEffectiveEloStd(covariance, degree, M);
  const ci95 = new Float64Array(M);
  const eloLcb = new Float64Array(M);
  const eloUcb = new Float64Array(M);
  const gxe = new Float64Array(M);

  for (let i = 0; i < M; i++) {
    // Keep 0-match entrants at the N(1500, 350^2) prior instead of shifting them by the
    // played-field anchor offset.
    const centeredTheta = hasPlayed[i] ? theta[i] - anchorOffset : 0;
    theta[i] = centeredTheta;
    elo[i] = anchorElo + ELO_SCALE * centeredTheta;
    ci95[i] = 1.96 * eloStd[i];
    eloLcb[i] = elo[i] - ci95[i];
    eloUcb[i] = elo[i] + ci95[i];
    const denom = 400 * Math.sqrt(1 + GXE_C * (eloStd[i] * eloStd[i] + priorEloStd * priorEloStd));
    gxe[i] = 100 / (1 + Math.pow(10, -(elo[i] - anchorElo) / denom));
  }

  return {theta, elo, eloStd, ci95, eloLcb, eloUcb, gxe, covariance, nu0, nu1};
}

export function expectedMatchScore(delta: number, nu0 = 2.0, nu1 = 0): number {
  const e1 = Math.exp(delta);
  const em1 = 1 / e1;
  const eh = Math.exp(0.5 * delta);
  const emh = 1 / eh;
  const Z = e1 + nu1 * eh + nu0 + nu1 * emh + em1;
  const mu = ((e1 - em1) + 0.5 * nu1 * (eh - emh)) / Z;
  return 0.5 + 0.5 * mu;
}

export function normalCdf(z: number): number {
  if (z === 0) return 0.5;
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989422804014327 * Math.exp(-0.5 * z * z);
  const poly = 0.31938153 + t * (
    -0.356563782 + t * (1.781477937 + t * (-1.821255978 + 1.330274429 * t))
  );
  const p = d * t * poly;
  return z > 0 ? 1 - p : p;
}

export function computeLOS(
  theta: Float64Array,
  cov: Float64Array,
  M: number,
  i: number,
  j: number
): number {
  if (i === j) return 0.5;
  const varDiff = Math.max(1e-12, cov[i * M + i] + cov[j * M + j] - 2 * cov[i * M + j]);
  return normalCdf((theta[i] - theta[j]) / Math.sqrt(varDiff));
}

// Computes guaranteed rank intervals `[rankMin, rankMax]` among primary family representatives.
// Competitor `j` is counted as "definitely above" `i` only when BOTH `P(theta_j > theta_i) >= 0.95`
// (correlated LOS) AND `eloLcb[j] > eloUcb[i]` (non-overlapping marginal 95% intervals), and as
// "plausibly above" `i` whenever `j` is NOT definitely below `i` (exact De Morgan negation:
// `losIJ < 0.95 || eloUcb[j] >= eloLcb[i]`), so `[rankMin, rankMax]` never contradicts a rival's
// bounds and only settles (`[1, 1]`) once both pairwise and marginal uncertainty agree.
export interface RankBoundsPosterior {
  theta: Float64Array;
  covariance: Float64Array;
  eloLcb: Float64Array;
  eloUcb: Float64Array;
}

export function computeGuaranteedRankBounds(
  repIndices: readonly number[],
  posterior: RankBoundsPosterior
): {rankMin: Int32Array; rankMax: Int32Array} {
  const losThreshold = 0.95;
  const {theta, covariance: cov, eloLcb, eloUcb} = posterior;
  const M = theta.length;
  const B = repIndices.length;
  const definitelyAbove = new Int32Array(B);
  const plausiblyAbove = new Int32Array(B);

  for (let a = 0; a < B; a++) {
    const i = repIndices[a];
    for (let b = a + 1; b < B; b++) {
      const j = repIndices[b];
      const losAB = computeLOS(theta, cov, M, i, j);
      const losBA = 1 - losAB;

      const bDefAboveA = losBA >= losThreshold && eloLcb[j] > eloUcb[i];
      if (bDefAboveA) definitelyAbove[a]++;
      if (bDefAboveA || losAB < losThreshold || eloUcb[j] >= eloLcb[i]) {
        plausiblyAbove[a]++;
      }

      if (losAB >= losThreshold && eloLcb[i] > eloUcb[j]) {
        definitelyAbove[b]++;
      }
      plausiblyAbove[b]++;
    }
  }

  const rankMin = new Int32Array(B);
  const rankMax = new Int32Array(B);
  for (let a = 0; a < B; a++) {
    rankMin[a] = 1 + definitelyAbove[a];
    rankMax[a] = 1 + plausiblyAbove[a];
  }
  return {rankMin, rankMax};
}

export function toTernaryMatchOutcome(
  matchCategory: MatchCategory
): {p1: TernaryMatchOutcome; p2: TernaryMatchOutcome} {
  if (matchCategory === 'WW' || matchCategory === 'WT' || matchCategory === 'TW') {
    return {p1: 'W', p2: 'L'};
  }
  if (matchCategory === 'LL' || matchCategory === 'LT' || matchCategory === 'TL') {
    return {p1: 'L', p2: 'W'};
  }
  return {p1: 'T', p2: 'T'};
}

export function applyMatchOutcomeToStreaks(
  row: StreakState,
  outcome: TernaryMatchOutcome
): void {
  if (outcome === 'W') {
    row.currentWinStreak += 1;
    row.currentLossStreak = 0;
    if (row.currentWinStreak > row.maxWinStreak) row.maxWinStreak = row.currentWinStreak;
  } else if (outcome === 'L') {
    row.currentLossStreak += 1;
    row.currentWinStreak = 0;
    if (row.currentLossStreak > row.maxLossStreak) row.maxLossStreak = row.currentLossStreak;
  } else {
    row.currentWinStreak = 0;
    row.currentLossStreak = 0;
  }
}

export function applyPairwiseStreakUpdate(
  pairRow: PairwiseStreakState,
  lowOutcome: TernaryMatchOutcome
): void {
  if (lowOutcome === 'W') {
    pairRow.currentStreak = pairRow.currentStreak > 0 ? pairRow.currentStreak + 1 : 1;
    if (pairRow.currentStreak > pairRow.lowMaxWinStreak) {
      pairRow.lowMaxWinStreak = pairRow.currentStreak;
    }
  } else if (lowOutcome === 'L') {
    pairRow.currentStreak = pairRow.currentStreak < 0 ? pairRow.currentStreak - 1 : -1;
    const highStreak = -pairRow.currentStreak;
    if (highStreak > pairRow.highMaxWinStreak) {
      pairRow.highMaxWinStreak = highStreak;
    }
  } else {
    pairRow.currentStreak = 0;
  }
}

export interface TopKClock {
  enteredAt?: number;
  maxStreakSeconds: number;
  totalSeconds: number;
}

export interface ClockTick {
  nowSeconds: number;
  deltaSeconds: number;
  uncountedSeconds?: number;
}

export function advanceTopKClock(
  clock: TopKClock,
  qualifiesNow: boolean,
  tick: ClockTick
): TopKClock {
  const {enteredAt} = clock;
  const {nowSeconds, deltaSeconds, uncountedSeconds = 0} = tick;
  let nextEntered = enteredAt;
  let nextMax = clock.maxStreakSeconds;
  let nextTotal = clock.totalSeconds;

  if (enteredAt !== undefined) {
    nextTotal += deltaSeconds;
    const effectiveEntered = Math.max(
      Math.min(nowSeconds, enteredAt + Math.max(0, uncountedSeconds)),
      nowSeconds - nextTotal
    );
    const currentRunSeconds = Math.max(0, nowSeconds - effectiveEntered);
    if (currentRunSeconds > nextMax) nextMax = currentRunSeconds;
    nextEntered = qualifiesNow ? effectiveEntered : undefined;
  } else if (qualifiesNow) {
    nextEntered = nowSeconds;
  }

  return {enteredAt: nextEntered, maxStreakSeconds: nextMax, totalSeconds: nextTotal};
}

// Active-learning cross-ladder match scheduler.
//
// Scores every candidate `(ladder, agentI, agentJ)` pair by:
//   `score = infoGain * withinWeight * repeatDamper * agingBoost * residency`
// where:
//   - `infoGain = 0.5 * ln(1 + 4 p (1 - p) (sigma_i^2 + sigma_j^2))` is expected Shannon
//     information gain on `theta_i - theta_j`.
//   - `withinWeight` combines:
//     * `topWeight`: exponential top-of-ladder focus using `min(rank, ucbRank)` normalized over
//       `max(20, k - 1)` so small ladders (k < 20) do not compress ranks 4-6 straight to the floor.
//     * `overlap`: posterior rating proximity.
//     * `triageBonus`: steers 0- and 1-match newcomers against established opponents (`>= 2`
//       matches, even before anyone has settled) and provisional Top-10 contenders (`< 10`
//       matches, `sigma > 0.36`) against settled anchors, damped by `1 / (1 + mij)` so settling
//       at the top never causes a repeat-match cliff.
//     * `underplay`: provisional per-agent anti-starvation floor boosting agents lagging behind
//       `min(medianMatches, 8)` (capped at 2.5x, decaying to 1.0x once past 8 matches so
//       settled low-tier agents do not siphon steady-state Top-K bandwidth).
//   - `repeatDamper = 1 / (1 + 0.25 * mij)` spreads games across distinct pairs.
//   - `agingBoost` + hard starvation filtering (`>= maxWaitCycles * K`) guarantees no active
//     ladder goes unscheduled even when another ladder has a burst of new submissions.
export function countDistinctActiveAgents(ladder: LadderMatchState): number {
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

export function selectNextArenaMatch(
  ladders: LadderMatchState[],
  globalMatchCount: number,
  exploit = 0.45,
  agingRate = 0.50,
  maxWaitCycles = 4
): NextMatchChoice {
  const activeLadders = ladders.filter(
    l => countDistinctActiveAgents(l) >= Math.max(2, l.minAgents)
  );
  if (activeLadders.length === 0) {
    throw new Error('No ladder meets its minimum distinct active agents');
  }
  const K = activeLadders.length;

  const starved = activeLadders.filter(
    l => globalMatchCount - l.lastMatchNumber >= maxWaitCycles * K
  );
  const candidates = starved.length > 0 ? starved : activeLadders;

  let best: NextMatchChoice | undefined;

  for (const ladder of candidates) {
    const M = ladder.theta.length;
    const act = ladder.activeAgentIndices;
    const k = act.length;
    const {theta, sigma, agentMatches, pairMatches} = ladder;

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

    const rankSpan = Math.max(20, k - 1);
    const topWeight = new Float64Array(M);
    for (const i of act) {
      const q = Math.min(rank[i], ucbRank[i]) / rankSpan;
      topWeight[i] = (1 - exploit) + exploit * 20.0 * Math.exp(-5.5 * q);
    }

    const thetaTop10 = theta[byTheta[Math.min(k - 1, 9)]];
    const thetaTop5 = theta[byTheta[Math.min(k - 1, 4)]];
    const unsettledTop = new Uint8Array(M);
    for (const i of act) {
      const ucb90 = theta[i] + 1.28 * sigma[i];
      if (exploit > 0 && sigma[i] > 0.36 && ucb90 >= thetaTop10) {
        unsettledTop[i] = 1;
      }
    }

    const sortedMatches = act.map(i => agentMatches[i]).sort((a, b) => a - b);
    const medianMatches = sortedMatches[Math.floor(k / 2)];
    const calibrationTarget = Math.min(medianMatches, 8);
    const underplayBoost = new Float64Array(M);
    for (const i of act) {
      const deficit = calibrationTarget - agentMatches[i];
      underplayBoost[i] = deficit > 0
        ? Math.min(2.5, 1 + 0.8 * (deficit / (agentMatches[i] + 2)))
        : 1.0;
    }

    const matchesWaiting = Math.max(0, globalMatchCount - ladder.lastMatchNumber);
    const agingBoost = 1 + agingRate * (matchesWaiting / K);

    for (let a = 0; a < k; a++) {
      const i = act[a];
      for (let b = a + 1; b < k; b++) {
        const j = act[b];
        const diff = theta[i] - theta[j];
        const varSum = sigma[i] * sigma[i] + sigma[j] * sigma[j];

        const p = 1 / (1 + Math.exp(-diff));
        const infoGain = 0.5 * Math.log(1 + 4 * p * (1 - p) * varSum);
        const overlap = 0.20 + 3.5 * Math.exp(-(diff * diff) / (2 * (varSum + 0.04)));
        const mij = pairMatches[i * M + j];

        let triageBonus = 1.0;
        const isNewI = agentMatches[i] < 2;
        const isNewJ = agentMatches[j] < 2;
        let challenger = -1;
        let anchor = -1;
        if (isNewI !== isNewJ) {
          challenger = isNewI ? i : j;
          anchor = isNewI ? j : i;
        } else if (!isNewI && !isNewJ && unsettledTop[i] !== unsettledTop[j]) {
          const candidate = unsettledTop[i] ? i : j;
          if (agentMatches[candidate] < 10) {
            challenger = candidate;
            anchor = unsettledTop[i] ? j : i;
          }
        }
        if (challenger !== -1) {
          const target =
            agentMatches[challenger] === 0 ? thetaTop5
            : agentMatches[challenger] === 1 ? thetaTop10
            : Math.max(thetaTop10, theta[challenger]);
          triageBonus = 1.0 + (2.0 * Math.exp(-Math.abs(theta[anchor] - target))) / (1 + mij);
        }

        const underplay = Math.max(underplayBoost[i], underplayBoost[j]);
        const withinWeight =
          Math.sqrt(topWeight[i] * topWeight[j]) * overlap * triageBonus * underplay;
        const repeatDamper = 1 / (1 + 0.25 * mij);
        const residency = ladder.residencyMultipliers
          ? ladder.residencyMultipliers[i * M + j]
          : 1.0;
        const score = infoGain * withinWeight * repeatDamper * agingBoost * residency;

        if (!best || score > best.priorityScore) {
          best = {ladderId: ladder.id, agentI: i, agentJ: j, priorityScore: score};
        }
      }
    }
  }
  return best!;
}

// Whole-history 3-outcome Davidson MAP solver (`W`, `T`, `L`) for standalone BYOT tournament
// games (`P(W) = e^{d/2}/Z`, `P(T) = nu/Z`, `P(L) = e^{-d/2}/Z`, `Z = e^{d/2} + nu + e^{-d/2}`).
export function computeTournamentRatings(
  numEntrants: number,
  games: TournamentGameInput[]
): TournamentRatingResult {
  const anchorIndex = -1;
  const centerElo = 1500;
  const priorEloStd = 350;
  const M = numEntrants;
  if (M === 0) {
    return {
      theta: new Float64Array(0),
      elo: new Float64Array(0),
      eloStd: new Float64Array(0),
      covariance: new Float64Array(0),
      nu: 0,
    };
  }

  const priorSigma = priorEloStd / ELO_SCALE;
  const priorPrecision = 1 / (priorSigma * priorSigma);

  let totalGames = 0;
  let tieGames = 0;
  const pairMap = new Map<number, {i: number; j: number; n: number; y: number}>();
  for (const g of games) {
    if (g.i === g.j || g.i < 0 || g.i >= M || g.j < 0 || g.j >= M) continue;
    totalGames++;
    if (g.outcome === 'T') tieGames++;
    const low = Math.min(g.i, g.j);
    const high = Math.max(g.i, g.j);
    const key = low * M + high;
    const sign = g.i === low ? 1 : -1;
    const y = g.outcome === 'W' ? 0.5 * sign : g.outcome === 'L' ? -0.5 * sign : 0;
    const existing = pairMap.get(key);
    if (existing) {
      existing.n += 1;
      existing.y += y;
    } else {
      pairMap.set(key, {i: low, j: high, n: 1, y});
    }
  }

  const tieRate = totalGames > 0 ? Math.min(0.5, tieGames / totalGames) : 0;
  const nu = tieRate > 0 ? (2 * tieRate) / (1 - tieRate) : 0;
  const pairs = Array.from(pairMap.values());

  const theta = new Float64Array(M);
  const {covariance, hasPlayed, playedCount, degree} = solvePairwiseLaplace({
    count: M,
    priorPrecision,
    theta,
    pairs,
    evalTerm: (p, delta) => {
      const eh = Math.exp(0.5 * delta);
      const emh = 1 / eh;
      const Z = eh + emh + nu;
      const pW = eh / Z;
      const pL = emh / Z;
      const mu = 0.5 * (pW - pL);
      const v = 0.25 * (pW + pL) - mu * mu;
      return {
        ll: p.y * delta - p.n * Math.log(Z),
        g: p.y - p.n * mu,
        w: p.n * v,
      };
    },
    minHessianWeight: 1e-9,
  });
  let offset = 0;
  if (anchorIndex >= 0 && anchorIndex < M) {
    offset = theta[anchorIndex];
  } else if (playedCount > 0) {
    let sum = 0;
    for (let i = 0; i < M; i++) {
      if (hasPlayed[i]) sum += theta[i];
    }
    offset = sum / playedCount;
  }

  const elo = new Float64Array(M);
  const eloStd = computeEffectiveEloStd(covariance, degree, M);
  for (let i = 0; i < M; i++) {
    const centered = theta[i] - offset;
    theta[i] = centered;
    elo[i] = centerElo + ELO_SCALE * centered;
  }

  return {theta, elo, eloStd, covariance, nu};
}

export function solveIndexedDavidson(
  entries: ReadonlyArray<{versionId: number; isAnchor: boolean; elo: number}>,
  pairs: ReadonlyArray<{
    lowVersionId: number;
    highVersionId: number;
    ww: number;
    wt: number;
    split: number;
    tl: number;
    ll: number;
  }>
): {indexByVer: Map<number, number>; theta: Float64Array; covariance: Float64Array} {
  const indexByVer = new Map<number, number>();
  let anchorIdx = -1;
  for (let i = 0; i < entries.length; i++) {
    indexByVer.set(entries[i].versionId, i);
    if (entries[i].isAnchor && anchorIdx === -1) anchorIdx = i;
  }
  const indexedPairs: PairMatchCounts[] = [];
  for (const p of pairs) {
    const idxLow = indexByVer.get(p.lowVersionId);
    const idxHigh = indexByVer.get(p.highVersionId);
    if (idxLow === undefined || idxHigh === undefined) continue;
    indexedPairs.push({
      i: idxLow,
      j: idxHigh,
      ww: p.ww,
      wt: p.wt,
      split: p.split,
      tl: p.tl,
      ll: p.ll,
    });
  }
  const warm = new Float64Array(entries.map(e => (e.elo - 1500) / ELO_SCALE));
  const solved = computeDavidsonRatings(entries.length, indexedPairs, {
    anchorIndex: anchorIdx,
    warmStartTheta: warm,
  });
  return {indexByVer, theta: solved.theta, covariance: solved.covariance};
}
