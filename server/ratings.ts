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
  degree: Float64Array;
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
  covariance?: Float64Array;
  degree?: Float64Array;
  nu0?: number;
  nu1?: number;
  agentMatches: Int32Array;
  pairMatches: Int32Array;
  lastMatchNumber: number;
  residencyMultipliers?: Float64Array;
}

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
}

export interface LadderPairEvaluation {
  rank: Int32Array;
  ucbRank: Int32Array;
  topWeight: Float64Array;
  pairs: ScoredPair[];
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
      degree: new Float64Array(0),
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
    if (p.i === p.j || p.i < 0 || p.i >= M || p.j < 0 || p.j >= M) continue;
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
      const {logZ, mu, v} = davidsonMatchMoments(delta, nu0, nu1);
      return {
        ll: p.y * delta - p.n * logZ,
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

  return {theta, elo, eloStd, ci95, eloLcb, eloUcb, gxe, covariance, degree, nu0, nu1};
}

function davidsonMatchMoments(
  delta: number,
  nu0: number,
  nu1: number
): {logZ: number; mu: number; v: number} {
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
  return {logZ: Math.log(Z), mu, v};
}

export function expectedMatchScore(delta: number, nu0 = 2.0, nu1 = 0): number {
  return 0.5 + 0.5 * davidsonMatchMoments(delta, nu0, nu1).mu;
}

export function matchScoreVariance(delta: number, nu0 = 2.0, nu1 = 0): number {
  return davidsonMatchMoments(delta, nu0, nu1).v;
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

      const aDefAboveB = losAB >= losThreshold && eloLcb[i] > eloUcb[j];
      const bDefAboveA = losBA >= losThreshold && eloLcb[j] > eloUcb[i];
      if (bDefAboveA) definitelyAbove[a]++;
      if (!aDefAboveB) plausiblyAbove[a]++;
      if (aDefAboveB) definitelyAbove[b]++;
      if (!bDefAboveA) plausiblyAbove[b]++;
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
//   `score = infoGain * sqrt(topWeight[i] * topWeight[j]) * repeatDamper * agingBoost * residency`
// where:
//   - `infoGain = 0.5 * ln(1 + v(delta; nu0, nu1) * varDiff)` is exact Laplace Shannon
//     information gain (D-optimal log-determinant gain) using correlated pairwise variance
//     `varDiff = cov[i,i] + cov[j,j] - 2 * cov[i,j]` when `covariance` is provided (falling
//     back to `sigma[i]^2 + sigma[j]^2` otherwise) and exact Davidson match-score variance `v`.
//   - Two 0-match newcomers are not paired against each other while any active entrant has
//     played (`agentMatches > 0`), ensuring newcomers anchor into the existing rating graph.
//   - `topWeight`: top-of-ladder focus using `min(rank, ucbRank)` normalized over
//     `max(12, k - 1)` (4.3x peak-to-floor at `exploit = 0.45`, tuned for 3–20 active versions).
//   - `repeatDamper = 1 / (1 + 0.15 * mij)` spreads games across distinct opponents beyond
//     what correlated covariance already self-damps.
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

function scoreMatchmakingPair(
  ladder: LadderMatchState,
  topWeight: Float64Array,
  i: number,
  j: number,
  guarded: boolean
): ScoredPair {
  const M = ladder.theta.length;
  const {theta, sigma, covariance, pairMatches} = ladder;
  const nu0 = ladder.nu0 ?? 2.0;
  const nu1 = ladder.nu1 ?? 0;
  const diff = theta[i] - theta[j];
  const varDiff = covariance
    ? Math.max(
      1e-12,
      covariance[i * M + i] + covariance[j * M + j] - 2 * covariance[i * M + j]
    )
    : sigma[i] * sigma[i] + sigma[j] * sigma[j];
  const variance = matchScoreVariance(diff, nu0, nu1);
  const info = 0.5 * Math.log(1 + variance * varDiff);
  const focus = Math.sqrt(topWeight[i] * topWeight[j]);
  const mij = pairMatches[i * M + j];
  const repeat = 1 / (1 + 0.15 * mij);
  const residency = ladder.residencyMultipliers
    ? ladder.residencyMultipliers[i * M + j]
    : 1.0;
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
    ...(guarded ? {guarded: true} : {}),
  };
}

function findTopMatchmakingPair(
  ladder: LadderMatchState,
  exploit: number
): ScoredPair | undefined {
  const act = ladder.activeAgentIndices;
  const k = act.length;
  const {agentMatches} = ladder;
  const {topWeight, hasPlayed} = computeLadderTopWeights(ladder, exploit);
  let best: ScoredPair | undefined;
  for (let a = 0; a < k; a++) {
    const i = act[a];
    for (let b = a + 1; b < k; b++) {
      const j = act[b];
      if (hasPlayed && agentMatches[i] === 0 && agentMatches[j] === 0) continue;
      const pair = scoreMatchmakingPair(ladder, topWeight, i, j, false);
      if (!best || pair.score > best.score) best = pair;
    }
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

export function toPickBreakdown(pair: ScoredPair, aging = 1.0): MatchPickBreakdown {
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
  };
}

export function evaluateLadderMatchmaking(
  ladder: LadderMatchState,
  exploit = MATCHMAKING_EXPLOIT
): LadderPairEvaluation {
  const act = ladder.activeAgentIndices;
  const k = act.length;
  const {agentMatches} = ladder;
  const {rank, ucbRank, topWeight, hasPlayed} = computeLadderTopWeights(ladder, exploit);

  const pairs: ScoredPair[] = [];
  for (let a = 0; a < k; a++) {
    const i = act[a];
    for (let b = a + 1; b < k; b++) {
      const j = act[b];
      const guarded = hasPlayed && agentMatches[i] === 0 && agentMatches[j] === 0;
      pairs.push(scoreMatchmakingPair(ladder, topWeight, i, j, guarded));
    }
  }

  pairs.sort((x, y) => {
    const gx = x.guarded ? 1 : 0;
    const gy = y.guarded ? 1 : 0;
    if (gx !== gy) return gx - gy;
    return y.score - x.score;
  });

  return {rank, ucbRank, topWeight, pairs};
}

export function selectNextArenaMatch(
  ladders: LadderMatchState[],
  globalMatchCount: number,
  exploit = MATCHMAKING_EXPLOIT,
  agingRate = MATCHMAKING_AGING_RATE,
  maxWaitCycles = MATCHMAKING_MAX_WAIT_CYCLES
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
    const pair = findTopMatchmakingPair(ladder, exploit);
    if (!pair) continue;
    const matchesWaiting = Math.max(0, globalMatchCount - ladder.lastMatchNumber);
    const agingBoost = 1 + agingRate * (matchesWaiting / K);
    const breakdown = toPickBreakdown(pair, agingBoost);
    if (!best || breakdown.score > best.priorityScore) {
      best = {
        ladderId: ladder.id,
        agentI: pair.agentI,
        agentJ: pair.agentJ,
        priorityScore: breakdown.score,
        breakdown,
      };
    }
  }
  return best!;
}

// Applies an exact Sherman-Morrison rank-1 expected-Fisher precision update
// `H_new = H + w (e_i - e_j)(e_i - e_j)^T` directly to the unpinned Laplace covariance `H_0^{-1}`.
function applyExpectedFisherCovarianceUpdate(
  cov: Float64Array,
  M: number,
  i: number,
  j: number,
  w: number
): void {
  const u = new Float64Array(M);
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

const PRIOR_PRECISION = 1 / ((350 / ELO_SCALE) * (350 / ELO_SCALE));

// Because the played-set indicator `u` is an exact eigenvector of the unpinned Hessian `H_0` with
// eigenvalue `PRIOR_PRECISION`, pinning `H_pin = H_0 + (1e6 / P^2) u u^T` shifts its inverse by
// exactly `-c * u u^T` where `c = (1e6 / P^2) / (PRIOR_PRECISION * (PRIOR_PRECISION + 1e6 / P))`.
// This lets expected-Fisher rollouts unpin `Sigma_pin -> Sigma_0`, apply exact rank-1 updates even
// as 0-match newcomers enter `u`, and re-pin `Sigma_0 -> Sigma_pin'` in O(M^2) without inverting.
function gaugeShift(playedCount: number): number {
  if (playedCount <= 0) return 0;
  return (1e6 / (playedCount * playedCount)) /
    (PRIOR_PRECISION * (PRIOR_PRECISION + 1e6 / playedCount));
}

function writeGaugeAdjustedCovariance(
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
  const nu0 = l.nu0 ?? 2.0;
  const nu1 = l.nu1 ?? 0;
  for (let i = 0; i < M; i++) {
    for (let j = i + 1; j < M; j++) {
      const n = l.pairMatches[i * M + j];
      if (n <= 0) continue;
      const w = n * matchScoreVariance(l.theta[i] - l.theta[j], nu0, nu1);
      deg[i] += w;
      deg[j] += w;
    }
  }
  return deg;
}

export function projectExpectedMatchQueue(
  ladders: readonly LadderMatchState[],
  globalMatchCount: number,
  steps: number,
  exploit = MATCHMAKING_EXPLOIT,
  agingRate = MATCHMAKING_AGING_RATE,
  maxWaitCycles = MATCHMAKING_MAX_WAIT_CYCLES
): ProjectedMatchStep[] {
  const clones = ladders
    .filter(l => countDistinctActiveAgents(l) >= Math.max(2, l.minAgents))
    .map(l => {
      const M = l.theta.length;
      const hasPlayed = new Uint8Array(M);
      let playedCount = 0;
      for (let i = 0; i < M; i++) {
        if (l.agentMatches[i] > 0) {
          hasPlayed[i] = 1;
          playedCount++;
        }
      }
      const unpinnedCov = new Float64Array(M * M);
      const cov = new Float64Array(M * M);
      if (l.covariance) {
        cov.set(l.covariance);
        writeGaugeAdjustedCovariance(
          l.covariance,
          unpinnedCov,
          M,
          hasPlayed,
          gaugeShift(playedCount)
        );
      } else {
        for (let i = 0; i < M; i++) {
          const v = l.sigma[i] * l.sigma[i];
          unpinnedCov[i * M + i] = v;
          cov[i * M + i] = v;
        }
      }
      const degree = initialFisherDegree(l);
      const state: LadderMatchState & {covariance: Float64Array} = {
        ...l,
        theta: new Float64Array(l.theta),
        sigma: new Float64Array(l.sigma),
        covariance: cov,
        degree,
        agentMatches: new Int32Array(l.agentMatches),
        pairMatches: new Int32Array(l.pairMatches),
      };
      return {
        state,
        unpinnedCov,
        hasPlayed,
        playedCount,
        degree,
        topPair: findTopMatchmakingPair(state, exploit),
      };
    });
  if (clones.length === 0 || steps <= 0) return [];

  const K = clones.length;
  const out: ProjectedMatchStep[] = [];
  let seq = globalMatchCount;

  for (let s = 0; s < steps; s++) {
    const starved = clones.filter(c => seq - c.state.lastMatchNumber >= maxWaitCycles * K);
    const pool = starved.length > 0 ? starved : clones;
    let best: {
      entry: (typeof clones)[number];
      pair: ScoredPair;
      aging: number;
      score: number;
    } | undefined;
    for (const entry of pool) {
      const pair = entry.topPair;
      if (!pair) continue;
      const wait = Math.max(0, seq - entry.state.lastMatchNumber);
      const aging = 1 + agingRate * (wait / K);
      const score = pair.score * aging;
      if (!best || score > best.score) {
        best = {entry, pair, aging, score};
      }
    }
    if (!best) break;
    const {entry, pair, aging} = best;
    const chosen = entry.state;
    out.push({
      ladderId: chosen.id,
      agentI: pair.agentI,
      agentJ: pair.agentJ,
      breakdown: toPickBreakdown(pair, aging),
    });

    if (s + 1 >= steps) break;
    const M = chosen.theta.length;
    const i = pair.agentI;
    const j = pair.agentJ;
    const w = pair.variance;
    applyExpectedFisherCovarianceUpdate(entry.unpinnedCov, M, i, j, w);
    if (!entry.hasPlayed[i]) {
      entry.hasPlayed[i] = 1;
      entry.playedCount++;
    }
    if (!entry.hasPlayed[j]) {
      entry.hasPlayed[j] = 1;
      entry.playedCount++;
    }
    entry.degree[i] += w;
    entry.degree[j] += w;
    writeGaugeAdjustedCovariance(
      entry.unpinnedCov,
      chosen.covariance,
      M,
      entry.hasPlayed,
      -gaugeShift(entry.playedCount)
    );
    const nextStd = computeEffectiveEloStd(chosen.covariance, entry.degree, M);
    for (let k = 0; k < M; k++) chosen.sigma[k] = nextStd[k] / ELO_SCALE;
    chosen.agentMatches[i] += 1;
    chosen.agentMatches[j] += 1;
    chosen.pairMatches[i * M + j] += 1;
    chosen.pairMatches[j * M + i] += 1;
    seq += 1;
    chosen.lastMatchNumber = seq;
    entry.topPair = findTopMatchmakingPair(chosen, exploit);
  }

  return out;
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

  return {theta, elo, eloStd, covariance};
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

// Baseline per-match Davidson Elo precision gain (~1 / 154^2 Elo^-2) used to stabilize small-sample
// SE/CI projections before a version accumulates enough matches to measure its own empirical slope.
export const MATCH_INFO_PRIOR = 1 / (154 * 154);
export const SETTLED_MIN_MATCHES = 25;
export const SETTLED_MAX_SE = 30;
const PRIOR_ELO_STD = 350;

export interface PrecisionTarget {
  label?: string;
  ci95: number;
  targetSe?: number;
  minMatches?: number;
}

export interface PrecisionProjectionRow {
  label?: string;
  ci95: number;
  targetSe: number;
  matchesNeeded: number;
  estimatedDays?: number;
  estimatedAt?: number;
}

export interface EloPrecisionProjection {
  matches: number;
  se: number;
  ci95: number;
  infoPerMatch: number;
  matchesPerDay?: number;
  settled: boolean;
  settlementMatchesNeeded: number;
  settlementDays?: number;
  settlementAt?: number;
  targets: PrecisionProjectionRow[];
}

export function estimateMatchInfoPerMatch(matches: number, se: number): number {
  if (!Number.isFinite(matches) || !Number.isFinite(se) || matches <= 0) return MATCH_INFO_PRIOR;
  const priorPrec = 1 / (PRIOR_ELO_STD * PRIOR_ELO_STD);
  const clampedSe = Math.max(1, Math.min(PRIOR_ELO_STD, se));
  const precNow = 1 / (clampedSe * clampedSe);
  if (precNow <= priorPrec) return MATCH_INFO_PRIOR;
  const empirical = (precNow - priorPrec) / matches;
  // Blend empirical Fisher precision toward the canonical Davidson prior over the first 10 matches.
  const weight = Math.min(1, matches / 10);
  return Math.max(1e-6, weight * empirical + (1 - weight) * MATCH_INFO_PRIOR);
}

export function projectMatchesForCi95(
  matches: number,
  se: number,
  infoPerMatch: number,
  ci95: number,
  minMatches = 0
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
  const neededForSe = precTarget > precNow
    ? Math.ceil((precTarget - precNow) / Math.max(1e-6, infoPerMatch))
    : 0;
  return Math.max(0, minMatches - matches, neededForSe);
}

export function projectEloPrecision(opts: {
  matches: number;
  se: number;
  settledAt?: number;
  matchesPerDay?: number;
  nowSeconds: number;
  targets?: readonly PrecisionTarget[];
}): EloPrecisionProjection {
  const {matches, se, settledAt, matchesPerDay, nowSeconds} = opts;
  const infoPerMatch = estimateMatchInfoPerMatch(matches, se);
  const settled = settledAt !== undefined || (
    matches >= SETTLED_MIN_MATCHES && se <= SETTLED_MAX_SE
  );
  const rate = matchesPerDay !== undefined && Number.isFinite(matchesPerDay) && matchesPerDay > 0
    ? matchesPerDay
    : undefined;

  const settlementMatchesNeeded = settled
    ? 0
    : projectMatchesForCi95(matches, se, infoPerMatch, SETTLED_MAX_SE * 1.96, SETTLED_MIN_MATCHES);
  const settlementDays = rate !== undefined && settlementMatchesNeeded > 0
    ? settlementMatchesNeeded / rate
    : settled
      ? 0
      : undefined;
  const settlementAt = settlementDays !== undefined && settlementMatchesNeeded > 0
    ? nowSeconds + Math.round(settlementDays * 86400)
    : undefined;

  const defaultTargets: readonly PrecisionTarget[] = settled
    ? [
      {ci95: 40},
      {ci95: 30},
      {ci95: 20},
    ]
    : [
      {
        label: 'Settlement',
        ci95: Math.round(SETTLED_MAX_SE * 1.96),
        targetSe: SETTLED_MAX_SE,
        minMatches: SETTLED_MIN_MATCHES,
      },
      {ci95: 40},
      {ci95: 30},
      {ci95: 20},
    ];
  const spec = opts.targets ?? defaultTargets;
  const targets: PrecisionProjectionRow[] = spec.map(t => {
    const targetSe = t.targetSe ?? t.ci95 / 1.96;
    const matchesNeeded = t.label === 'Settlement' && settled
      ? 0
      : projectMatchesForCi95(matches, se, infoPerMatch, targetSe * 1.96, t.minMatches ?? 0);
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
    settled,
    settlementMatchesNeeded,
    ...(settlementDays !== undefined ? {settlementDays} : {}),
    ...(settlementAt !== undefined ? {settlementAt} : {}),
    targets,
  };
}

export interface SlotP1Counts {
  matches: number;
  score: number;
  wl: number;
  lw: number;
}

export interface SlotP1Stats extends SlotP1Counts {
  winPercent: number;
  pValue?: number;
}

const LANCZOS_COEFFS = [
  0.9999999999998099,
  676.5203681218851,
  -1259.1392167224028,
  771.3234287776531,
  -176.6150291621406,
  12.507343278686905,
  -0.13857109526572012,
  9.984369578019572e-6,
  1.5056327351493116e-7,
];

function logGamma(z: number): number {
  const x = z - 1;
  let sum = LANCZOS_COEFFS[0];
  for (let i = 1; i < LANCZOS_COEFFS.length; i++) {
    sum += LANCZOS_COEFFS[i] / (x + i);
  }
  const t = x + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(sum);
}

// Exact two-sided McNemar / sign-test p-value on discordant 2-game splits (`WL` vs. `LW`).
// Because Game 2 swaps seats and teams, sweeps (`WW`/`LL`) contribute 1/2 identically and team
// matchup strength correlates G1 & G2; conditioning on `WL + LW` makes each split an independent
// fair coin flip under the null of slot P1/P2 exchangeability regardless of split rate.
export function exactSlotP1PValue(wl: number, lw: number): number | undefined {
  const n = wl + lw;
  if (n <= 0) return undefined;
  const k = Math.max(wl, lw);
  if (k * 2 === n) return 1;
  const logPeak = logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1) - n * Math.LN2;
  let term = Math.exp(logPeak);
  if (term === 0) return 0;
  let tail = term;
  for (let i = k; i < n; i++) {
    term *= (n - i) / (i + 1);
    tail += term;
    if (term <= tail * 1e-15) break;
  }
  return Math.min(1, 2 * tail);
}

export function computeSlotP1Stats(counts: SlotP1Counts | undefined): SlotP1Stats | undefined {
  if (!counts || counts.matches <= 0) return undefined;
  const pValue = exactSlotP1PValue(counts.wl, counts.lw);
  return {
    ...counts,
    winPercent: (counts.score / (counts.matches * 2)) * 100,
    ...(pValue !== undefined ? {pValue} : {}),
  };
}
