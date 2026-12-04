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
  settling?: boolean;
  settledAgents?: Uint8Array;
}

export type PairGuardReason = 'newcomer' | 'settled';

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

function pairGuardReason(
  ladder: LadderMatchState,
  hasPlayed: boolean,
  i: number,
  j: number
): PairGuardReason | undefined {
  if (hasPlayed && ladder.agentMatches[i] === 0 && ladder.agentMatches[j] === 0) {
    return 'newcomer';
  }
  if (ladder.settling && ladder.settledAgents?.[i] === 1 && ladder.settledAgents[j] === 1) {
    return 'settled';
  }
  return undefined;
}

function hasSchedulableSettlingWork(ladder: LadderMatchState): boolean {
  if (!ladder.settling || !ladder.settledAgents) return true;
  for (const idx of ladder.activeAgentIndices) {
    if (ladder.settledAgents[idx] === 0) return true;
  }
  return false;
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

function findTopMatchmakingPair(
  ladder: LadderMatchState,
  exploit: number
): ScoredPair | undefined {
  const act = ladder.activeAgentIndices;
  const k = act.length;
  const {topWeight, hasPlayed} = computeLadderTopWeights(ladder, exploit);
  let best: ScoredPair | undefined;
  for (let a = 0; a < k; a++) {
    const i = act[a];
    for (let b = a + 1; b < k; b++) {
      const j = act[b];
      if (pairGuardReason(ladder, hasPlayed, i, j) !== undefined) continue;
      const pair = scoreMatchmakingPair(ladder, topWeight, i, j);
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
  const {rank, ucbRank, topWeight, hasPlayed} = computeLadderTopWeights(ladder, exploit);

  const pairs: ScoredPair[] = [];
  for (let a = 0; a < k; a++) {
    const i = act[a];
    for (let b = a + 1; b < k; b++) {
      const j = act[b];
      const reason = pairGuardReason(ladder, hasPlayed, i, j);
      pairs.push(scoreMatchmakingPair(ladder, topWeight, i, j, reason));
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
    l => countDistinctActiveAgents(l) >= Math.max(2, l.minAgents) && hasSchedulableSettlingWork(l)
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
        ...(l.settledAgents ? {settledAgents: new Uint8Array(l.settledAgents)} : {}),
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

  const out: ProjectedMatchStep[] = [];
  let seq = globalMatchCount;

  for (let s = 0; s < steps; s++) {
    const eligible = clones.filter(c => c.topPair !== undefined);
    const K = eligible.length;
    if (K === 0) break;
    const starved = eligible.filter(c => seq - c.state.lastMatchNumber >= maxWaitCycles * K);
    const pool = starved.length > 0 ? starved : eligible;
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
    if (chosen.settling && chosen.settledAgents) {
      for (const idx of [i, j]) {
        if (
          chosen.settledAgents[idx] === 0 &&
          chosen.agentMatches[idx] >= SETTLED_MIN_MATCHES &&
          chosen.sigma[idx] * ELO_SCALE <= SETTLED_MAX_SE
        ) {
          chosen.settledAgents[idx] = 1;
        }
      }
    }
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
  settled: boolean;
  settlementMatchesNeeded: number;
  settlementDays?: number;
  settlementAt?: number;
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
  settledAt?: number;
  isAnchor?: boolean;
}

export interface PrecisionRolloutLadder {
  id: string;
  status: 'active' | 'settling';
  minAgents: number;
  lastMatchNumber: number;
  secondsPerMatch?: number;
  nu0?: number;
  nu1?: number;
  agents: readonly PrecisionRolloutAgent[];
  pairMatches: ReadonlyArray<{i: number; j: number; matches: number}>;
}

export interface LadderSettlingEta {
  unsettledCount: number;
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

const ROLLOUT_MAX_STEPS = 4000;
const ROLLOUT_MAX_DAYS = 365;
const ROLLOUT_MIN_RATE_SAMPLE_MATCHES = 8;

function defaultPrecisionTargets(settled: boolean): readonly PrecisionTarget[] {
  return settled
    ? [{ci95: 40}, {ci95: 30}, {ci95: 20}]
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

  const spec = opts.targets ?? defaultPrecisionTargets(settled);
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

// Evaluates a custom `ci95` target against a projected precision curve (interpolating linearly in
// Elo precision `1 / se^2` between rollout checkpoints and extrapolating past the final checkpoint
// with the post-burst tail slope).
export function evaluatePrecisionCurve(
  proj: EloPrecisionProjection,
  ci95: number,
  nowSeconds: number
): {matchesNeeded: number; estimatedDays?: number; estimatedAt?: number} {
  if (!Number.isFinite(ci95) || ci95 <= 0) return {matchesNeeded: 0};
  const targetSe = Math.max(1, ci95 / 1.96);
  if (proj.se <= targetSe) return {matchesNeeded: 0, estimatedDays: 0};

  const curve = proj.curve;
  if (!curve || curve.length === 0) {
    const matchesNeeded = projectMatchesForCi95(proj.matches, proj.se, proj.infoPerMatch, ci95);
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
  const tailRate = proj.tailMatchesPerDay ?? proj.matchesPerDay;
  const extraMatches = projectMatchesForCi95(
    proj.matches + last.matchesNeeded,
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
  initSettled: boolean;
  reached: Array<{matchesNeeded: number; estimatedDays?: number} | undefined>;
  pendingTargets: number;
  history: RolloutSample[];
  milestoneFlags: Set<number>;
}

interface SimRolloutLadder {
  ladder: PrecisionRolloutLadder;
  tracked: boolean;
  done: boolean;
  k: number;
  theta: Float64Array;
  sigma: Float64Array;
  varArr: Float64Array;
  tau: Float64Array;
  matches: Int32Array;
  settled: Uint8Array;
  initUnsettledCount: number;
  unsettledCount: number;
  ladderMatchesPlayed: number;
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
    theta,
    sigma,
    varArr,
    matches,
    settled,
    pairMatches,
    vMat,
    rank,
    ucbIdx,
    ucbRank,
    topW,
  } = sim;
  const isSettling = sim.ladder.status === 'settling';
  ucbIdx.sort((a, b) => (theta[b] + 1.5 * sigma[b]) - (theta[a] + 1.5 * sigma[a]) || a - b);
  let hasPlayed = false;
  for (let r = 0; r < k; r++) {
    const idx = ucbIdx[r];
    ucbRank[idx] = r;
    if (matches[idx] > 0) hasPlayed = true;
  }
  const rankSpan = Math.max(12, k - 1);
  for (let i = 0; i < k; i++) {
    const q = Math.min(rank[i], ucbRank[i]) / rankSpan;
    topW[i] = (1 - exploit) + exploit * 4.0 * Math.exp(-3.5 * q);
  }
  let bestScore = -1;
  let bi = -1;
  let bj = -1;
  for (let i = 0; i < k; i++) {
    const wi = topW[i];
    const vi = varArr[i];
    const mi0 = matches[i] === 0;
    const siSettled = isSettling && settled[i] === 1;
    const row = i * k;
    for (let j = i + 1; j < k; j++) {
      if (hasPlayed && mi0 && matches[j] === 0) continue;
      if (siSettled && settled[j] === 1) continue;
      const vij = vMat[row + j];
      const info = 0.5 * Math.log(1 + vij * (vi + varArr[j]));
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

// Fast diagonal-precision cross-ladder matchmaking rollout for Elo convergence and settling ETAs.
//
// Assumes fixed expected ratings (`theta`), no synthetic future entrants/re-uploads, and simulates
// the real active-learning scheduler (`info * sqrt(w_i w_j) * repeat * aging` with `4K` starvation
// and the settling-ladder settled-vs-settled guard) across all playable ladders in one pass. Uses
// the O(1) marginal precision update `dTau_i = (k/(k-1)) * v_ij / (1 + ((k-2)/(k-1)) * v_ij *
// sigma_j^2)`, which matches `computeEffectiveEloStd` leave-one-out gauge scaling across small
// (`k=2` exact) and large fields without O(M^2) covariance matrix updates.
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
  } = opts;

  const versions = new Map<string, Map<number, EloPrecisionProjection>>();
  const settling = new Map<string, LadderSettlingEta>();
  const simLadders: SimRolloutLadder[] = [];

  for (const ladder of ladders) {
    const isTarget = !targetLadderIds || targetLadderIds.has(ladder.id);
    const distinctAgents = new Set<number>();
    for (const a of ladder.agents) distinctAgents.add(a.agentId);
    const minNeeded = ladder.status === 'settling' ? 2 : Math.max(2, ladder.minAgents);
    const k = ladder.agents.length;

    let unsettledCount = 0;
    for (const a of ladder.agents) {
      const isSettled = a.settledAt !== undefined ||
        (a.matches >= SETTLED_MIN_MATCHES && a.se <= SETTLED_MAX_SE);
      if (!isSettled) unsettledCount++;
    }

    const playable =
      k >= 2 &&
      distinctAgents.size >= minNeeded &&
      !(ladder.status === 'settling' && unsettledCount === 0);

    if (!playable) {
      if (isTarget) {
        const byVer = new Map<number, EloPrecisionProjection>();
        for (const a of ladder.agents) {
          byVer.set(
            a.versionId,
            projectEloPrecision({
              matches: a.matches,
              se: a.se,
              settledAt: a.settledAt,
              nowSeconds,
              targets: opts.targets,
            })
          );
        }
        versions.set(ladder.id, byVer);
        if (ladder.status === 'settling') {
          settling.set(ladder.id, {
            unsettledCount,
            matchesRemaining: 0,
            ...(unsettledCount === 0 ? {estimatedDays: 0} : {}),
          });
        }
      }
      continue;
    }

    const nu0 = ladder.nu0 ?? 2.0;
    const nu1 = ladder.nu1 ?? 0;
    const theta = new Float64Array(k);
    const sigma = new Float64Array(k);
    const varArr = new Float64Array(k);
    const tau = new Float64Array(k);
    const matches = new Int32Array(k);
    const settled = new Uint8Array(k);
    const trackers: Array<TrackedRolloutAgent | undefined> = new Array(k);

    for (let i = 0; i < k; i++) {
      const a = ladder.agents[i];
      theta[i] = (a.elo - 1500) / ELO_SCALE;
      const clampedSe = Math.max(1, Math.min(PRIOR_ELO_STD, a.se));
      sigma[i] = clampedSe / ELO_SCALE;
      varArr[i] = sigma[i] * sigma[i];
      tau[i] = 1 / varArr[i];
      matches[i] = a.matches;
      const isSettled = a.settledAt !== undefined ||
        (a.matches >= SETTLED_MIN_MATCHES && a.se <= SETTLED_MAX_SE);
      settled[i] = isSettled ? 1 : 0;

      if (isTarget && !a.isAnchor && mode === 'full') {
        const spec = opts.targets ?? defaultPrecisionTargets(isSettled);
        const reached: Array<{matchesNeeded: number; estimatedDays?: number} | undefined> =
          new Array(spec.length);
        let pendingTargets = 0;
        for (let t = 0; t < spec.length; t++) {
          const target = spec[t];
          const targetSe = target.targetSe ?? target.ci95 / 1.96;
          const minM = target.minMatches ?? 0;
          const alreadyMet = (target.label === 'Settlement' && isSettled) ||
            (a.matches >= minM && a.se <= targetSe);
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
          initSettled: isSettled,
          reached,
          pendingTargets,
          history: [],
          milestoneFlags: new Set<number>(),
        };
      }
    }

    const pairMatches = new Int32Array(k * k);
    for (const p of ladder.pairMatches) {
      if (p.i < 0 || p.i >= k || p.j < 0 || p.j >= k || p.i === p.j || p.matches <= 0) continue;
      pairMatches[p.i * k + p.j] += p.matches;
      pairMatches[p.j * k + p.i] += p.matches;
    }

    const vMat = new Float64Array(k * k);
    for (let i = 0; i < k; i++) {
      for (let j = i + 1; j < k; j++) {
        const v = matchScoreVariance(theta[i] - theta[j], nu0, nu1);
        vMat[i * k + j] = v;
        vMat[j * k + i] = v;
      }
    }

    const byTheta = Array.from({length: k}, (_, i) => i).sort(
      (a, b) => theta[b] - theta[a] || a - b
    );
    const rank = new Int32Array(k);
    for (let r = 0; r < k; r++) rank[byTheta[r]] = r;

    const sim: SimRolloutLadder = {
      ladder,
      tracked: isTarget,
      done: false,
      k,
      theta,
      sigma,
      varArr,
      tau,
      matches,
      settled,
      initUnsettledCount: unsettledCount,
      unsettledCount,
      ladderMatchesPlayed: 0,
      pairMatches,
      vMat,
      rank,
      ucbIdx: Array.from({length: k}, (_, i) => i),
      ucbRank: new Int32Array(k),
      topW: new Float64Array(k),
      cliqueScale: k / (k - 1),
      oppScale: (k - 2) / (k - 1),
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
      if (sim.done) continue;
      if (mode === 'settling') {
        if (sim.ladder.status === 'settling') return false;
        continue;
      }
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
    const active = simLadders.filter(s => !s.done && s.bestI >= 0);
    const K = active.length;
    if (K === 0) break;

    const starved = active.filter(s => seq - s.lastMatchNumber >= maxWaitCycles * K);
    const pool = starved.length > 0 ? starved : active;
    let chosen: SimRolloutLadder | undefined;
    let chosenScore = -1;
    for (const sim of pool) {
      const wait = Math.max(0, seq - sim.lastMatchNumber);
      const aging = 1 + agingRate * (wait / K);
      const score = sim.bestScore * aging;
      if (score > chosenScore) {
        chosenScore = score;
        chosen = sim;
      }
    }
    if (!chosen || chosen.bestI < 0 || chosen.bestJ < 0) break;

    if (hasClock) {
      elapsedSeconds += chosen.ladder.secondsPerMatch!;
      if (elapsedSeconds > maxElapsedSeconds) break;
    }

    const i = chosen.bestI;
    const j = chosen.bestJ;
    const k = chosen.k;
    const vij = chosen.vMat[i * k + j];
    const varI = chosen.varArr[i];
    const varJ = chosen.varArr[j];

    chosen.tau[i] += chosen.cliqueScale * (vij / (1 + chosen.oppScale * vij * varJ));
    chosen.tau[j] += chosen.cliqueScale * (vij / (1 + chosen.oppScale * vij * varI));
    chosen.varArr[i] = 1 / chosen.tau[i];
    chosen.varArr[j] = 1 / chosen.tau[j];
    chosen.sigma[i] = Math.sqrt(chosen.varArr[i]);
    chosen.sigma[j] = Math.sqrt(chosen.varArr[j]);
    chosen.matches[i] += 1;
    chosen.matches[j] += 1;
    chosen.pairMatches[i * k + j] += 1;
    chosen.pairMatches[j * k + i] += 1;
    chosen.ladderMatchesPlayed += 1;

    const daysNow = hasClock ? elapsedSeconds / 86400 : 0;
    for (const idx of [i, j]) {
      const curSe = chosen.sigma[idx] * ELO_SCALE;
      const curMatches = chosen.matches[idx];
      if (!chosen.settled[idx] && curMatches >= SETTLED_MIN_MATCHES && curSe <= SETTLED_MAX_SE) {
        chosen.settled[idx] = 1;
        chosen.unsettledCount--;
      }
      const tr = chosen.trackers[idx];
      if (tr) {
        const added = curMatches - tr.initMatches;
        const sampleIndex = tr.history.length;
        tr.history.push({se: curSe, added, days: daysNow});
        if (tr.pendingTargets > 0) {
          for (let t = 0; t < tr.spec.length; t++) {
            if (tr.reached[t] !== undefined) continue;
            const target = tr.spec[t];
            const targetSe = target.targetSe ?? target.ci95 / 1.96;
            const minM = target.minMatches ?? 0;
            if (curMatches >= minM && curSe <= targetSe) {
              tr.reached[t] = {
                matchesNeeded: added,
                ...(hasClock ? {estimatedDays: daysNow} : {}),
              };
              tr.pendingTargets--;
              tr.milestoneFlags.add(sampleIndex);
            }
          }
        }
      }
    }

    if (chosen.ladder.status === 'settling' && chosen.unsettledCount <= 0) {
      chosen.done = true;
      chosen.settledMatchesRemaining = chosen.ladderMatchesPlayed;
      if (hasClock) chosen.settledAtDays = daysNow;
    }

    seq += 1;
    chosen.lastMatchNumber = seq;
    if (!chosen.done) refreshRolloutTopPair(chosen, exploit);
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
          unsettledCount: sim.initUnsettledCount,
          matchesRemaining: sim.settledMatchesRemaining,
          ...(estimatedDays !== undefined ? {estimatedDays} : {}),
          ...(estimatedAt !== undefined ? {estimatedAt} : {}),
        });
      } else {
        // Settling exceeded rollout cap; extrapolate remaining ladder matches from unsettled
        // entrants.
        let sumExtra = 0;
        let maxExtra = 0;
        for (let i = 0; i < sim.k; i++) {
          if (sim.settled[i] === 1) continue;
          const curSe = sim.sigma[i] * ELO_SCALE;
          const info = estimateMatchInfoPerMatch(sim.matches[i], curSe);
          const extra = projectMatchesForCi95(
            sim.matches[i],
            curSe,
            info,
            SETTLED_MAX_SE * 1.96,
            SETTLED_MIN_MATCHES
          );
          sumExtra += extra;
          if (extra > maxExtra) maxExtra = extra;
        }
        const extraLadderMatches = Math.max(maxExtra, Math.ceil(sumExtra / 2));
        const matchesRemaining = sim.ladderMatchesPlayed + extraLadderMatches;
        const ladderRate = hasClock && sim.ladderMatchesPlayed > 0 && endDays > 0
          ? sim.ladderMatchesPlayed / endDays
          : undefined;
        const estimatedDays = ladderRate !== undefined && extraLadderMatches > 0
          ? endDays + extraLadderMatches / ladderRate
          : undefined;
        const estimatedAt = estimatedDays !== undefined && matchesRemaining > 0
          ? nowSeconds + Math.round(estimatedDays * 86400)
          : undefined;
        settling.set(sim.ladder.id, {
          unsettledCount: sim.initUnsettledCount,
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
      const tailMatchesPerDay = hasClock && !sim.done && tailMatches > 0 && tailDays > 0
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
          const estimatedAt = hit.estimatedDays !== undefined && hit.matchesNeeded > 0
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
          targetSe * 1.96,
          t.minMatches ?? 0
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

      const settlementRow = !tr.initSettled
        ? targets.find(t => t.label === 'Settlement')
        : undefined;
      let settlementMatchesNeeded = 0;
      let settlementDays: number | undefined = tr.initSettled ? 0 : undefined;
      let settlementAt: number | undefined;
      if (!tr.initSettled) {
        if (settlementRow) {
          settlementMatchesNeeded = settlementRow.matchesNeeded;
          settlementDays = settlementRow.estimatedDays;
          settlementAt = settlementRow.estimatedAt;
        } else {
          const extra = projectMatchesForCi95(
            a.matches + lastAdded,
            lastSe,
            tailInfoPerMatch,
            SETTLED_MAX_SE * 1.96,
            SETTLED_MIN_MATCHES
          );
          settlementMatchesNeeded = lastAdded + extra;
          settlementDays = hasClock && tailMatchesPerDay !== undefined && tailMatchesPerDay > 0
            ? lastDays + extra / tailMatchesPerDay
            : undefined;
          settlementAt = settlementDays !== undefined && settlementMatchesNeeded > 0
            ? nowSeconds + Math.round(settlementDays * 86400)
            : undefined;
        }
      }

      const primaryRow = !tr.initSettled && settlementRow && settlementRow.matchesNeeded > 0
        ? settlementRow
        : targets.find(t => t.matchesNeeded > 0 && t.estimatedDays !== undefined);
      const matchesPerDay = primaryRow?.estimatedDays && primaryRow.estimatedDays > 0
        ? primaryRow.matchesNeeded / primaryRow.estimatedDays
        : tailMatchesPerDay;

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
        settled: tr.initSettled,
        settlementMatchesNeeded,
        ...(settlementDays !== undefined ? {settlementDays} : {}),
        ...(settlementAt !== undefined ? {settlementAt} : {}),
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

export function projectArenaEloPrecision(
  opts: ArenaPrecisionRolloutOptions
): Map<string, Map<number, EloPrecisionProjection>> {
  return projectArenaPrecisionReport(opts).versions;
}
