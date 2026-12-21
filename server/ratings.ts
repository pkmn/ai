// Whole-history Random-Effects Logistic rating engine, Likelihood of Superiority (LOS) rank
// intervals, streak/top-K clock helpers, and active-learning match scheduler.
//
// Why Random-Effects Logistic instead of sequential Elo/Glicko or fixed-nu0 Davidson:
//   1. Every Arena match is a 2-game seat-swapped mirror/pool series (`WW`, `WT`/`TW`,
//      split `WL`/`LW`/`TT`, `TL`/`LT`, `LL`). Integrating a per-match latent team-matchup
//      advantage `tau ~ N(0, sigmaTau^2)` over 2 swapped games models heterogeneous team pools
//      without compressing wide rating spans, reduces identically to independent Bradley-Terry
//      when `sigmaTau = 0`, and models rare single-game ties via `tieKappa >= 0`.
//   2. Whole-history MAP estimation over all `(version_i, version_j)` pair counts eliminates
//      path dependence (match order never changes ratings) and yields the exact joint Laplace
//      covariance matrix `Sigma = H^{-1}`, which is required for correlated pairwise LOS
//      `Var(theta_i - theta_j) = Sigma_ii + Sigma_jj - 2 Sigma_ij`.

export const ELO_SCALE = 400 / Math.LN10;
// Logistic-normal scale factor `3 (ln 10)^2 / (400^2 pi^2)` used to integrate a logistic
// win-probability curve against a Gaussian opponent + posterior rating distribution for GXE.
export const GXE_C = (3 * Math.LN10 * Math.LN10) / (400 * 400 * Math.PI * Math.PI);
const PRIOR_ELO_STD = 350;
// Opponent-pool spread for GXE (matching PS's `GLICKO_RD_MAX = 130` and the ~1400–2000 Elo
// qualified Arena field), kept decoupled from the weakly informative `350` MAP prior.
export const GXE_PRIOR_ELO_STD = 130;
const PRIOR_PRECISION = 1 / ((PRIOR_ELO_STD / ELO_SCALE) * (PRIOR_ELO_STD / ELO_SCALE));
// Half-Normal prior scale on latent team-matchup spread `sigmaTau` (~217 Elo) so tiny split-heavy
// samples stay bounded while 90+ match ladders track the MLE within a few Elo.
const PRIOR_TEAM_STD = 1.25;
const MAX_SIGMA_TAU = 3.0;
const MAX_TIE_KAPPA = 2.5;
const SIGMA_TAU_GRID = [0, 0.25, 0.5, 0.75, 1.0, 1.5, 2.0, 2.5, 3.0];
const GOLDEN_RATIO = (Math.sqrt(5) - 1) / 2;

// Fixed 41-point odd Gaussian quadrature grid over `z in [-6, 6]`, folded by even symmetry onto
// `[0, 6]` (21 half-grid nodes) and normalized so `sum(QUAD_W) === 1`.
const QUAD_HALF_POINTS = 21;
const QUAD_Z = new Float64Array(QUAD_HALF_POINTS);
const QUAD_W = new Float64Array(QUAD_HALF_POINTS);
{
  let weightSum = 0;
  for (let k = 0; k < QUAD_HALF_POINTS; k++) {
    const z = (k * 6) / (QUAD_HALF_POINTS - 1);
    QUAD_Z[k] = z;
    const w = (k === 0 ? 1 : 2) * Math.exp(-0.5 * z * z);
    QUAD_W[k] = w;
    weightSum += w;
  }
  for (let k = 0; k < QUAD_HALF_POINTS; k++) QUAD_W[k] /= weightSum;
}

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
  gxe: Float64Array;
  covariance: Float64Array;
  degree: Float64Array;
  sigmaTau: number;
  tieKappa: number;
}

export interface StreakState {
  currentWinStreak: number;
  currentLossStreak: number;
  maxWinStreak: number;
  maxLossStreak: number;
  currentUnbeatenStreak: number;
  currentWinlessStreak: number;
  maxUnbeatenStreak: number;
  maxWinlessStreak: number;
}

export interface PairwiseStreakState {
  currentStreak: number;
  lowMaxWinStreak: number;
  highMaxWinStreak: number;
  // By symmetry between low and high: low's unbeaten run is high's winless run, and vice versa.
  lowUnbeatenStreak: number;
  highUnbeatenStreak: number;
  lowMaxUnbeatenStreak: number;
  highMaxUnbeatenStreak: number;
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
  sigmaTau?: number;
  tieKappa?: number;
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

export function solveSPDLinearSystem(
  A: Float64Array,
  b: Float64Array,
  n: number
): Float64Array {
  const L = new Float64Array(n * n);
  const scratch = new Float64Array(n);
  const out = new Float64Array(n);
  choleskyDecompose(A, n, L);
  solveCholesky(L, b, n, out, scratch);
  return out;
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

interface NewtonScratch {
  grad: Float64Array;
  H: Float64Array;
  L: Float64Array;
  step: Float64Array;
  scratch: Float64Array;
  cand: Float64Array;
}

interface PairwiseNewtonOptions<T extends PairDerivativeTerm> {
  count: number;
  priorPrecision: number;
  theta: Float64Array;
  pairs: readonly T[];
  evalTerm: (pair: T, delta: number) => {ll: number; g: number; w: number};
  evalLogLik?: (pair: T, delta: number) => number;
  tol: number;
  buf?: NewtonScratch;
}

function runPairwiseNewton<T extends PairDerivativeTerm>(
  opts: PairwiseNewtonOptions<T>
): {obj: number; H: Float64Array} {
  const {
    count: M,
    priorPrecision,
    theta,
    pairs,
    evalTerm,
    evalLogLik,
    tol,
  } = opts;
  const grad = opts.buf?.grad ?? new Float64Array(M);
  const H = opts.buf?.H ?? new Float64Array(M * M);
  const L = opts.buf?.L ?? new Float64Array(M * M);
  const step = opts.buf?.step ?? new Float64Array(M);
  const scratch = opts.buf?.scratch ?? new Float64Array(M);
  const cand = opts.buf?.cand ?? new Float64Array(M);

  const evalObj = (x: Float64Array): number => {
    let val = 0;
    for (let i = 0; i < M; i++) val -= 0.5 * priorPrecision * x[i] * x[i];
    for (const p of pairs) {
      const delta = x[p.i] - x[p.j];
      val += evalLogLik ? evalLogLik(p, delta) : evalTerm(p, delta).ll;
    }
    return val;
  };

  // Full-matrix Cholesky Newton method with backtracking line search.
  // Unlike diagonal Jacobi updates (which oscillate on bipartite match graphs where
  // lambda_max(D^{-1} H) ~= 2), exact Newton converges quadratically to < 1e-12 in 4-6 steps.
  let lastObj = 0;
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
    lastObj = obj;

    let maxGrad = 0;
    for (let i = 0; i < M; i++) {
      const ag = Math.abs(grad[i]);
      if (ag > maxGrad) maxGrad = ag;
    }
    if (maxGrad < tol) break;

    choleskyDecompose(H, M, L);
    solveCholesky(L, grad, M, step, scratch);

    let alpha = 1.0;
    let candObj = obj;
    let accepted = false;
    while (alpha > 1e-6) {
      for (let i = 0; i < M; i++) cand[i] = theta[i] + alpha * step[i];
      candObj = evalObj(cand);
      if (candObj >= obj - 1e-12) {
        accepted = true;
        break;
      }
      alpha *= 0.5;
    }

    let maxStep = 0;
    for (let i = 0; i < M; i++) {
      const d = alpha * step[i];
      theta[i] += d;
      if (Math.abs(d) > maxStep) maxStep = Math.abs(d);
    }
    lastObj = accepted ? candObj : evalObj(theta);
    if (maxStep < tol) break;
  }

  return {obj: lastObj, H};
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
  const {H} = runPairwiseNewton({
    count: M,
    priorPrecision,
    theta,
    pairs,
    evalTerm,
    tol: 1e-12,
  });
  return assembleLaplaceCovariance(M, priorPrecision, theta, pairs, evalTerm, minHessianWeight, H);
}

function assembleLaplaceCovariance<T extends PairDerivativeTerm>(
  M: number,
  priorPrecision: number,
  theta: Float64Array,
  pairs: readonly T[],
  evalTerm: (pair: T, delta: number) => {w: number},
  minHessianWeight = 0,
  H: Float64Array = new Float64Array(M * M)
): {covariance: Float64Array; hasPlayed: Uint8Array; playedCount: number; degree: Float64Array} {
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
  M: number,
  eloStd: Float64Array = new Float64Array(M),
  Sw: Float64Array = new Float64Array(M)
): Float64Array {
  let D = 0;
  let S2 = 0;
  for (let i = 0; i < M; i++) {
    const d = degree[i];
    D += d;
    S2 += d * d;
  }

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
  } else {
    Sw.fill(0);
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

export interface RatingOptions {
  anchorIndex?: number;
  warmStartTheta?: Float64Array;
  // Indices defining the reference opponent pool whose played Elo mean centers GXE.
  // Defaults to all played entries (and falls back to all played entries if empty, e.g. archived).
  gxePoolIndices?: readonly number[];
}

export interface MatchCategoryMoments {
  pWW: number;
  pWT: number;
  pSplit: number;
  pTL: number;
  pLL: number;
  gWW: number;
  gWT: number;
  gSplit: number;
  gTL: number;
  gLL: number;
  hWW: number;
  hWT: number;
  hSplit: number;
  hTL: number;
  hLL: number;
}

function fillQuadratureNodes(
  sigmaTau: number,
  cTau: Float64Array,
  cHalf: Float64Array
): number {
  if (sigmaTau <= 0) {
    cTau[0] = 2;
    cHalf[0] = 2;
    return 1;
  }
  for (let k = 0; k < QUAD_HALF_POINTS; k++) {
    const tau = sigmaTau * QUAD_Z[k];
    cTau[k] = tau === 0 ? 2 : 2 * Math.cosh(tau);
    cHalf[k] = tau === 0 ? 2 : 2 * Math.cosh(0.5 * tau);
  }
  return QUAD_HALF_POINTS;
}

function evalPairLogLik(
  p: PairMatchCounts,
  delta: number,
  loops: number,
  cTau: Float64Array,
  cHalf: Float64Array,
  tieKappa: number,
  logKappa: number
): number {
  const u = Math.abs(delta);
  const emh = Math.exp(-0.5 * u);
  const emu = emh * emh;
  const em2u = emu * emu;
  const twoCoshD = 1 + em2u;
  const twoCoshHalf = emh * (1 + emu);
  const k2 = tieKappa * tieKappa;
  const hasHalf = tieKappa > 0 && (p.wt > 0 || p.tl > 0);

  let A = 0;
  let B = 0;
  let C = 0;
  for (let k = 0; k < loops; k++) {
    const w = loops === 1 ? 1 : QUAD_W[k];
    const splitNum = cTau[k] + k2;
    const q = 1 / (twoCoshD + tieKappa * cHalf[k] * twoCoshHalf + splitNum * emu);
    A += w * q;
    if (hasHalf) B += w * cHalf[k] * q;
    C += w * splitNum * q;
  }

  let ll = 0;
  if (p.ww > 0 || p.ll > 0) {
    const logA = Math.log(A);
    if (p.ww > 0) ll += p.ww * (delta - u + logA);
    if (p.ll > 0) ll += p.ll * (-delta - u + logA);
  }
  if (p.split > 0) ll += p.split * (-u + Math.log(C));
  if (hasHalf) {
    const logB = Math.log(B);
    if (p.wt > 0) ll += p.wt * (logKappa + 0.5 * delta - u + logB);
    if (p.tl > 0) ll += p.tl * (logKappa - 0.5 * delta - u + logB);
  }
  return ll;
}

function evalPairTerm(
  p: PairMatchCounts,
  delta: number,
  loops: number,
  cTau: Float64Array,
  cHalf: Float64Array,
  tieKappa: number,
  logKappa: number
): {ll: number; g: number; w: number} {
  const u = Math.abs(delta);
  const s = delta >= 0 ? 1 : -1;
  const emh = Math.exp(-0.5 * u);
  const emu = emh * emh;
  const em2u = emu * emu;
  const twoCoshD = 1 + em2u;
  const twoSinhD = s * (1 - em2u);
  const twoCoshHalf = emh * (1 + emu);
  const twoSinhHalf = s * emh * (1 - emu);
  const k2 = tieKappa * tieKappa;
  const hasHalf = tieKappa > 0 && (p.wt > 0 || p.tl > 0);

  let A = 0;
  let Ap = 0;
  let App = 0;
  let B = 0;
  let Bp = 0;
  let Bpp = 0;
  let C = 0;
  let Cp = 0;
  let Cpp = 0;

  for (let k = 0; k < loops; k++) {
    const w = loops === 1 ? 1 : QUAD_W[k];
    const splitNum = cTau[k] + k2;
    const kc = tieKappa * cHalf[k];
    const D = twoCoshD + kc * twoCoshHalf + splitNum * emu;
    const Dp = twoSinhD + 0.5 * kc * twoSinhHalf;
    const Dpp = twoCoshD + 0.25 * kc * twoCoshHalf;
    const q = 1 / D;
    const q2 = q * q;
    const qp = -Dp * q2;
    const qpp = (2 * Dp * Dp * q - Dpp) * q2;

    A += w * q;
    Ap += w * qp;
    App += w * qpp;
    if (hasHalf) {
      const wc = w * cHalf[k];
      B += wc * q;
      Bp += wc * qp;
      Bpp += wc * qpp;
    }
    const ws = w * splitNum;
    C += ws * q;
    Cp += ws * qp;
    Cpp += ws * qpp;
  }

  let ll = 0;
  let g = 0;
  let w = 0;
  if (p.ww > 0 || p.ll > 0) {
    const logA = Math.log(A);
    const gA = Ap / A;
    const hA = gA * gA - App / A;
    if (p.ww > 0) {
      ll += p.ww * (delta - u + logA);
      g += p.ww * (1 + gA);
      w += p.ww * hA;
    }
    if (p.ll > 0) {
      ll += p.ll * (-delta - u + logA);
      g += p.ll * (-1 + gA);
      w += p.ll * hA;
    }
  }
  if (p.split > 0) {
    const gC = Cp / C;
    const hC = gC * gC - Cpp / C;
    ll += p.split * (-u + Math.log(C));
    g += p.split * gC;
    w += p.split * hC;
  }
  if (hasHalf) {
    const logB = Math.log(B);
    const gB = Bp / B;
    const hB = gB * gB - Bpp / B;
    if (p.wt > 0) {
      ll += p.wt * (logKappa + 0.5 * delta - u + logB);
      g += p.wt * (0.5 + gB);
      w += p.wt * hB;
    }
    if (p.tl > 0) {
      ll += p.tl * (logKappa - 0.5 * delta - u + logB);
      g += p.tl * (-0.5 + gB);
      w += p.tl * hB;
    }
  }
  const n = p.ww + p.wt + p.split + p.tl + p.ll;
  return {ll, g, w: Math.max(1e-12 * n, w)};
}

function evalDataLogLik(
  pairs: readonly PairMatchCounts[],
  theta: Float64Array,
  loops: number,
  cTau: Float64Array,
  cHalf: Float64Array,
  tieKappa: number
): number {
  const logKappa = tieKappa > 0 ? Math.log(tieKappa) : -Infinity;
  let total = 0;
  for (const p of pairs) {
    total += evalPairLogLik(p, theta[p.i] - theta[p.j], loops, cTau, cHalf, tieKappa, logKappa);
  }
  return total;
}

function optimizeTieKappa(
  pairs: readonly PairMatchCounts[],
  theta: Float64Array,
  loops: number,
  cTau: Float64Array,
  cHalf: Float64Array
): number {
  let lo = Math.log(1e-6);
  let hi = Math.log(MAX_TIE_KAPPA);
  let x1 = hi - GOLDEN_RATIO * (hi - lo);
  let x2 = lo + GOLDEN_RATIO * (hi - lo);
  let f1 = evalDataLogLik(pairs, theta, loops, cTau, cHalf, Math.exp(x1));
  let f2 = evalDataLogLik(pairs, theta, loops, cTau, cHalf, Math.exp(x2));
  for (let iter = 0; iter < 28; iter++) {
    if (f1 < f2) {
      lo = x1;
      x1 = x2;
      f1 = f2;
      x2 = lo + GOLDEN_RATIO * (hi - lo);
      f2 = evalDataLogLik(pairs, theta, loops, cTau, cHalf, Math.exp(x2));
    } else {
      hi = x2;
      x2 = x1;
      f2 = f1;
      x1 = hi - GOLDEN_RATIO * (hi - lo);
      f1 = evalDataLogLik(pairs, theta, loops, cTau, cHalf, Math.exp(x1));
    }
  }
  return Math.exp(0.5 * (lo + hi));
}

function solveThetaProfileObjective(
  M: number,
  pairs: readonly PairMatchCounts[],
  theta: Float64Array,
  sigmaTau: number,
  tieKappa: number,
  cTau: Float64Array,
  cHalf: Float64Array,
  buf: NewtonScratch
): number {
  const loops = fillQuadratureNodes(sigmaTau, cTau, cHalf);
  const logKappa = tieKappa > 0 ? Math.log(tieKappa) : -Infinity;
  const {obj} = runPairwiseNewton({
    count: M,
    priorPrecision: PRIOR_PRECISION,
    theta,
    pairs,
    evalTerm: (p, delta) => evalPairTerm(p, delta, loops, cTau, cHalf, tieKappa, logKappa),
    evalLogLik: (p, delta) => evalPairLogLik(p, delta, loops, cTau, cHalf, tieKappa, logKappa),
    tol: 1e-6,
    buf,
  });
  return obj - 0.5 * (sigmaTau / PRIOR_TEAM_STD) * (sigmaTau / PRIOR_TEAM_STD);
}

function optimizeSigmaTauProfile(
  M: number,
  pairs: readonly PairMatchCounts[],
  initTheta: Float64Array,
  tieKappa: number,
  cTau: Float64Array,
  cHalf: Float64Array,
  buf: NewtonScratch
): {sigmaTau: number; theta: Float64Array} {
  const work = new Float64Array(initTheta);
  const zeroTheta = new Float64Array(M);
  const bestTheta = new Float64Array(M);
  let zeroVal = -Infinity;
  let bestVal = -Infinity;
  let bestIdx = 0;

  for (let idx = 0; idx < SIGMA_TAU_GRID.length; idx++) {
    const s = SIGMA_TAU_GRID[idx];
    const val = solveThetaProfileObjective(M, pairs, work, s, tieKappa, cTau, cHalf, buf);
    if (idx === 0) {
      zeroVal = val;
      zeroTheta.set(work);
    }
    if (val > bestVal) {
      bestVal = val;
      bestIdx = idx;
      bestTheta.set(work);
    }
  }

  let lo = bestIdx === 0 ? 0 : SIGMA_TAU_GRID[bestIdx - 1];
  let hi = bestIdx === SIGMA_TAU_GRID.length - 1 ? MAX_SIGMA_TAU : SIGMA_TAU_GRID[bestIdx + 1];
  let x1 = hi - GOLDEN_RATIO * (hi - lo);
  let x2 = lo + GOLDEN_RATIO * (hi - lo);
  const t1 = new Float64Array(bestTheta);
  const t2 = new Float64Array(bestTheta);
  let f1 = solveThetaProfileObjective(M, pairs, t1, x1, tieKappa, cTau, cHalf, buf);
  let f2 = solveThetaProfileObjective(M, pairs, t2, x2, tieKappa, cTau, cHalf, buf);

  while (hi - lo > 1e-3) {
    if (f1 < f2) {
      lo = x1;
      x1 = x2;
      f1 = f2;
      t1.set(t2);
      x2 = lo + GOLDEN_RATIO * (hi - lo);
      f2 = solveThetaProfileObjective(M, pairs, t2, x2, tieKappa, cTau, cHalf, buf);
    } else {
      hi = x2;
      x2 = x1;
      f2 = f1;
      t2.set(t1);
      x1 = hi - GOLDEN_RATIO * (hi - lo);
      f1 = solveThetaProfileObjective(M, pairs, t1, x1, tieKappa, cTau, cHalf, buf);
    }
  }

  const candSigma = 0.5 * (lo + hi);
  const candTheta = new Float64Array(f1 >= f2 ? t1 : t2);
  const candVal = solveThetaProfileObjective(
    M,
    pairs,
    candTheta,
    candSigma,
    tieKappa,
    cTau,
    cHalf,
    buf
  );
  if (zeroVal >= candVal) {
    return {sigmaTau: 0, theta: zeroTheta};
  }
  return {sigmaTau: candSigma, theta: candTheta};
}

function estimateParamsAtTheta(
  pairs: readonly PairMatchCounts[],
  theta: Float64Array
): {sigmaTau: number; tieKappa: number} {
  if (pairs.length === 0) return {sigmaTau: 0, tieKappa: 0};
  let totalSweeps = 0;
  let totalHalf = 0;
  let totalSplits = 0;
  for (const p of pairs) {
    totalSweeps += p.ww + p.ll;
    totalHalf += p.wt + p.tl;
    totalSplits += p.split;
  }

  const cTau = new Float64Array(QUAD_HALF_POINTS);
  const cHalf = new Float64Array(QUAD_HALF_POINTS);
  const evalSigma = (s: number, kappa: number): number => {
    const loops = fillQuadratureNodes(s, cTau, cHalf);
    return evalDataLogLik(pairs, theta, loops, cTau, cHalf, kappa) -
      0.5 * (s / PRIOR_TEAM_STD) * (s / PRIOR_TEAM_STD);
  };
  const searchSigma = (kappa: number): number => {
    let zeroVal = -Infinity;
    let bestVal = -Infinity;
    let bestIdx = 0;
    for (let idx = 0; idx < SIGMA_TAU_GRID.length; idx++) {
      const val = evalSigma(SIGMA_TAU_GRID[idx], kappa);
      if (idx === 0) zeroVal = val;
      if (val > bestVal) {
        bestVal = val;
        bestIdx = idx;
      }
    }
    let lo = bestIdx === 0 ? 0 : SIGMA_TAU_GRID[bestIdx - 1];
    let hi = bestIdx === SIGMA_TAU_GRID.length - 1 ? MAX_SIGMA_TAU : SIGMA_TAU_GRID[bestIdx + 1];
    let x1 = hi - GOLDEN_RATIO * (hi - lo);
    let x2 = lo + GOLDEN_RATIO * (hi - lo);
    let f1 = evalSigma(x1, kappa);
    let f2 = evalSigma(x2, kappa);
    while (hi - lo > 1e-3) {
      if (f1 < f2) {
        lo = x1;
        x1 = x2;
        f1 = f2;
        x2 = lo + GOLDEN_RATIO * (hi - lo);
        f2 = evalSigma(x2, kappa);
      } else {
        hi = x2;
        x2 = x1;
        f2 = f1;
        x1 = hi - GOLDEN_RATIO * (hi - lo);
        f1 = evalSigma(x1, kappa);
      }
    }
    const mid = 0.5 * (lo + hi);
    return zeroVal >= evalSigma(mid, kappa) ? 0 : mid;
  };

  let tieKappa = totalHalf > 0
    ? Math.min(2.0, Math.max(1e-4, totalHalf / Math.max(1, 2 * (totalSweeps + totalSplits))))
    : 0;
  let sigmaTau = searchSigma(tieKappa);
  if (totalHalf > 0) {
    const loops = fillQuadratureNodes(sigmaTau, cTau, cHalf);
    const nextKappa = optimizeTieKappa(pairs, theta, loops, cTau, cHalf);
    if (Math.abs(nextKappa - tieKappa) > 1e-4 * Math.max(1, tieKappa)) {
      tieKappa = nextKappa;
      sigmaTau = searchSigma(tieKappa);
      const loops2 = fillQuadratureNodes(sigmaTau, cTau, cHalf);
      tieKappa = optimizeTieKappa(pairs, theta, loops2, cTau, cHalf);
    } else {
      tieKappa = nextKappa;
    }
  }
  return {sigmaTau, tieKappa};
}

export function computeLadderRatings(
  numAgents: number,
  pairs: PairMatchCounts[],
  options: RatingOptions = {}
): RatingResult {
  const {
    anchorIndex = -1,
    warmStartTheta,
    gxePoolIndices,
  } = options;
  const anchorElo = 1500;
  const M = numAgents;
  if (M === 0) {
    return {
      theta: new Float64Array(0),
      elo: new Float64Array(0),
      eloStd: new Float64Array(0),
      ci95: new Float64Array(0),
      gxe: new Float64Array(0),
      covariance: new Float64Array(0),
      degree: new Float64Array(0),
      sigmaTau: 0,
      tieKappa: 0,
    };
  }

  const theta = warmStartTheta?.length === M
    ? new Float64Array(warmStartTheta)
    : new Float64Array(M);
  let initSum = 0;
  for (let i = 0; i < M; i++) initSum += theta[i];
  const initMean = initSum / M;
  for (let i = 0; i < M; i++) theta[i] -= initMean;

  let totalSweeps = 0;
  let totalHalf = 0;
  let totalSplits = 0;
  const activePairs: PairMatchCounts[] = [];
  for (const p of pairs) {
    if (p.i === p.j || p.i < 0 || p.i >= M || p.j < 0 || p.j >= M) continue;
    const n = p.ww + p.wt + p.split + p.tl + p.ll;
    if (n === 0) continue;
    totalSweeps += p.ww + p.ll;
    totalHalf += p.wt + p.tl;
    totalSplits += p.split;
    activePairs.push(p);
  }

  let sigmaTau = 0;
  let tieKappa = 0;
  const cTau = new Float64Array(QUAD_HALF_POINTS);
  const cHalf = new Float64Array(QUAD_HALF_POINTS);

  if (activePairs.length > 0) {
    const buf: NewtonScratch = {
      grad: new Float64Array(M),
      H: new Float64Array(M * M),
      L: new Float64Array(M * M),
      step: new Float64Array(M),
      scratch: new Float64Array(M),
      cand: new Float64Array(M),
    };
    if (totalHalf > 0) {
      tieKappa = Math.min(
        2.0,
        Math.max(1e-4, totalHalf / Math.max(1, 2 * (totalSweeps + totalSplits)))
      );
    }
    const pass1 = optimizeSigmaTauProfile(M, activePairs, theta, tieKappa, cTau, cHalf, buf);
    sigmaTau = pass1.sigmaTau;
    theta.set(pass1.theta);

    if (totalHalf > 0) {
      for (let cycle = 0; cycle < 2; cycle++) {
        const loops = fillQuadratureNodes(sigmaTau, cTau, cHalf);
        const nextKappa = optimizeTieKappa(activePairs, theta, loops, cTau, cHalf);
        const changed = Math.abs(nextKappa - tieKappa) > 1e-4 * Math.max(1, tieKappa);
        tieKappa = nextKappa;
        if (!changed) break;
        const pass2 = optimizeSigmaTauProfile(M, activePairs, theta, tieKappa, cTau, cHalf, buf);
        sigmaTau = pass2.sigmaTau;
        theta.set(pass2.theta);
      }
    }
  }

  const finalLoops = fillQuadratureNodes(sigmaTau, cTau, cHalf);
  const finalLogKappa = tieKappa > 0 ? Math.log(tieKappa) : -Infinity;
  const {covariance, hasPlayed, degree} = solvePairwiseLaplace({
    count: M,
    priorPrecision: PRIOR_PRECISION,
    theta,
    pairs: activePairs,
    evalTerm: (p, delta) =>
      evalPairTerm(p, delta, finalLoops, cTau, cHalf, tieKappa, finalLogKappa),
  });
  const anchorOffset = anchorIndex >= 0 && anchorIndex < M ? theta[anchorIndex] : 0;

  const elo = new Float64Array(M);
  const eloStd = computeEffectiveEloStd(covariance, degree, M);
  const ci95 = new Float64Array(M);
  const gxe = new Float64Array(M);

  for (let i = 0; i < M; i++) {
    // Keep 0-match entrants at the N(1500, 350^2) prior instead of shifting them by the
    // played-field anchor offset.
    const centeredTheta = hasPlayed[i] ? theta[i] - anchorOffset : 0;
    theta[i] = centeredTheta;
    elo[i] = anchorElo + ELO_SCALE * centeredTheta;
    ci95[i] = 1.96 * eloStd[i];
  }

  let gxePoolSum = 0;
  let gxePoolCount = 0;
  if (gxePoolIndices) {
    for (const i of gxePoolIndices) {
      if (i >= 0 && i < M && hasPlayed[i]) {
        gxePoolSum += elo[i];
        gxePoolCount++;
      }
    }
  }
  if (gxePoolCount === 0) {
    for (let i = 0; i < M; i++) {
      if (hasPlayed[i]) {
        gxePoolSum += elo[i];
        gxePoolCount++;
      }
    }
  }
  const gxeMeanElo = gxePoolCount > 0 ? gxePoolSum / gxePoolCount : anchorElo;

  for (let i = 0; i < M; i++) {
    if (!hasPlayed[i]) {
      gxe[i] = 50;
      continue;
    }
    const denom = 400 * Math.sqrt(
      1 + GXE_C * (eloStd[i] * eloStd[i] + GXE_PRIOR_ELO_STD * GXE_PRIOR_ELO_STD)
    );
    gxe[i] = 100 / (1 + Math.pow(10, -(elo[i] - gxeMeanElo) / denom));
  }

  return {theta, elo, eloStd, ci95, gxe, covariance, degree, sigmaTau, tieKappa};
}

export function matchCategoryMoments(
  delta: number,
  sigmaTau = 0,
  tieKappa = 0
): MatchCategoryMoments {
  const u = Math.abs(delta);
  const s = delta >= 0 ? 1 : -1;
  const emh = Math.exp(-0.5 * u);
  const emu = emh * emh;
  const em2u = emu * emu;
  const twoCoshD = 1 + em2u;
  const twoSinhD = s * (1 - em2u);
  const twoCoshHalf = emh * (1 + emu);
  const twoSinhHalf = s * emh * (1 - emu);
  const k2 = tieKappa * tieKappa;
  const loops = sigmaTau > 0 ? QUAD_HALF_POINTS : 1;

  let A = 0;
  let Ap = 0;
  let App = 0;
  let B = 0;
  let Bp = 0;
  let Bpp = 0;
  let C = 0;
  let Cp = 0;
  let Cpp = 0;

  for (let k = 0; k < loops; k++) {
    const w = loops === 1 ? 1 : QUAD_W[k];
    const tau = loops === 1 ? 0 : sigmaTau * QUAD_Z[k];
    const cTau = tau === 0 ? 2 : 2 * Math.cosh(tau);
    const cHalf = tau === 0 ? 2 : 2 * Math.cosh(0.5 * tau);
    const splitNum = cTau + k2;
    const kc = tieKappa * cHalf;
    const D = twoCoshD + kc * twoCoshHalf + splitNum * emu;
    const Dp = twoSinhD + 0.5 * kc * twoSinhHalf;
    const Dpp = twoCoshD + 0.25 * kc * twoCoshHalf;
    const q = 1 / D;
    const q2 = q * q;
    const qp = -Dp * q2;
    const qpp = (2 * Dp * Dp * q - Dpp) * q2;

    A += w * q;
    Ap += w * qp;
    App += w * qpp;
    if (tieKappa > 0) {
      const wc = w * cHalf;
      B += wc * q;
      Bp += wc * qp;
      Bpp += wc * qpp;
    }
    const ws = w * splitNum;
    C += ws * q;
    Cp += ws * qp;
    Cpp += ws * qpp;
  }

  const gA = Ap / A;
  const hA = gA * gA - App / A;
  const gSplit = Cp / C;
  const hSplit = gSplit * gSplit - Cpp / C;
  const pWW = Math.exp(delta - u) * A;
  const pLL = Math.exp(-delta - u) * A;
  const pSplit = Math.exp(-u) * C;

  let pWT = 0;
  let pTL = 0;
  let gWT = 0;
  let gTL = 0;
  let hWT = 0;
  let hTL = 0;
  if (tieKappa > 0) {
    const gB = Bp / B;
    const hB = gB * gB - Bpp / B;
    pWT = tieKappa * Math.exp(0.5 * delta - u) * B;
    pTL = tieKappa * Math.exp(-0.5 * delta - u) * B;
    gWT = 0.5 + gB;
    gTL = -0.5 + gB;
    hWT = hB;
    hTL = hB;
  }

  return {
    pWW,
    pWT,
    pSplit,
    pTL,
    pLL,
    gWW: 1 + gA,
    gWT,
    gSplit,
    gTL,
    gLL: -1 + gA,
    hWW: hA,
    hWT,
    hSplit,
    hTL,
    hLL: hA,
  };
}

export function expectedMatchScore(delta: number, sigmaTau = 0, tieKappa = 0): number {
  const m = matchCategoryMoments(delta, sigmaTau, tieKappa);
  return 0.5 + 0.5 * (m.pWW - m.pLL) + 0.25 * (m.pWT - m.pTL);
}

// Expected Fisher information per match `E[-d^2 log P / d delta^2] = sum_c P_c * g_c^2`.
export function matchScoreVariance(delta: number, sigmaTau = 0, tieKappa = 0): number {
  const m = matchCategoryMoments(delta, sigmaTau, tieKappa);
  return (
    m.pWW * m.gWW * m.gWW +
    m.pSplit * m.gSplit * m.gSplit +
    m.pLL * m.gLL * m.gLL +
    (tieKappa > 0 ? m.pWT * m.gWT * m.gWT + m.pTL * m.gTL * m.gTL : 0)
  );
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
// (correlated LOS) AND `elo[j] - ci95[j] > elo[i] + ci95[i]` (non-overlapping marginal 95%
// intervals), and as "plausibly above" `i` whenever `j` is NOT definitely below `i` (exact De
// Morgan negation: `losIJ < 0.95 || elo[j] + ci95[j] >= elo[i] - ci95[i]`), so `[rankMin, rankMax]`
// never contradicts a rival's bounds and only settles (`[1, 1]`) once both pairwise and marginal
// uncertainty agree.
export interface RankBoundsPosterior {
  theta: Float64Array;
  covariance: Float64Array;
  elo: Float64Array;
  ci95: Float64Array;
}

export function computeGuaranteedRankBounds(
  repIndices: readonly number[],
  posterior: RankBoundsPosterior
): {rankMin: Int32Array; rankMax: Int32Array} {
  const losThreshold = 0.95;
  const {theta, covariance: cov, elo, ci95} = posterior;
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

      const aDefAboveB = losAB >= losThreshold && (elo[i] - ci95[i]) > (elo[j] + ci95[j]);
      const bDefAboveA = losBA >= losThreshold && (elo[j] - ci95[j]) > (elo[i] + ci95[i]);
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

export interface MatchCategoryDeltas {
  ww: number;
  wt: number;
  split: number;
  tl: number;
  ll: number;
}

export function matchCategoryDeltas(
  cat: MatchCategory,
  invert = false
): MatchCategoryDeltas {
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

export function applyMatchOutcomeToStreaks(
  row: StreakState,
  outcome: TernaryMatchOutcome
): void {
  if (outcome === 'W') {
    row.currentWinStreak += 1;
    row.currentLossStreak = 0;
    if (row.currentWinStreak > row.maxWinStreak) row.maxWinStreak = row.currentWinStreak;
    row.currentUnbeatenStreak += 1;
    row.currentWinlessStreak = 0;
    if (row.currentUnbeatenStreak > row.maxUnbeatenStreak) {
      row.maxUnbeatenStreak = row.currentUnbeatenStreak;
    }
  } else if (outcome === 'L') {
    row.currentLossStreak += 1;
    row.currentWinStreak = 0;
    if (row.currentLossStreak > row.maxLossStreak) row.maxLossStreak = row.currentLossStreak;
    row.currentWinlessStreak += 1;
    row.currentUnbeatenStreak = 0;
    if (row.currentWinlessStreak > row.maxWinlessStreak) {
      row.maxWinlessStreak = row.currentWinlessStreak;
    }
  } else {
    row.currentWinStreak = 0;
    row.currentLossStreak = 0;
    row.currentUnbeatenStreak += 1;
    row.currentWinlessStreak += 1;
    if (row.currentUnbeatenStreak > row.maxUnbeatenStreak) {
      row.maxUnbeatenStreak = row.currentUnbeatenStreak;
    }
    if (row.currentWinlessStreak > row.maxWinlessStreak) {
      row.maxWinlessStreak = row.currentWinlessStreak;
    }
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
    pairRow.lowUnbeatenStreak += 1;
    pairRow.highUnbeatenStreak = 0;
    if (pairRow.lowUnbeatenStreak > pairRow.lowMaxUnbeatenStreak) {
      pairRow.lowMaxUnbeatenStreak = pairRow.lowUnbeatenStreak;
    }
  } else if (lowOutcome === 'L') {
    pairRow.currentStreak = pairRow.currentStreak < 0 ? pairRow.currentStreak - 1 : -1;
    const highStreak = -pairRow.currentStreak;
    if (highStreak > pairRow.highMaxWinStreak) {
      pairRow.highMaxWinStreak = highStreak;
    }
    pairRow.highUnbeatenStreak += 1;
    pairRow.lowUnbeatenStreak = 0;
    if (pairRow.highUnbeatenStreak > pairRow.highMaxUnbeatenStreak) {
      pairRow.highMaxUnbeatenStreak = pairRow.highUnbeatenStreak;
    }
  } else {
    pairRow.currentStreak = 0;
    pairRow.lowUnbeatenStreak += 1;
    pairRow.highUnbeatenStreak += 1;
    if (pairRow.lowUnbeatenStreak > pairRow.lowMaxUnbeatenStreak) {
      pairRow.lowMaxUnbeatenStreak = pairRow.lowUnbeatenStreak;
    }
    if (pairRow.highUnbeatenStreak > pairRow.highMaxUnbeatenStreak) {
      pairRow.highMaxUnbeatenStreak = pairRow.highUnbeatenStreak;
    }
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
  credit?: boolean;
}

export function advanceTopKClock(
  clock: TopKClock,
  qualifiesNow: boolean,
  tick: ClockTick
): TopKClock {
  const {enteredAt} = clock;
  const {nowSeconds, deltaSeconds, uncountedSeconds = 0, credit = true} = tick;
  let nextEntered = enteredAt;
  let nextMax = clock.maxStreakSeconds;
  let nextTotal = clock.totalSeconds;

  if (!credit) {
    if (enteredAt !== undefined) {
      nextEntered = qualifiesNow ? enteredAt : undefined;
    } else if (qualifiesNow) {
      nextEntered = nowSeconds;
    }
    return {enteredAt: nextEntered, maxStreakSeconds: nextMax, totalSeconds: nextTotal};
  }

  if (enteredAt !== undefined) {
    const elapsedSinceEntry = Math.max(0, nowSeconds - enteredAt);
    const creditedDelta = Math.min(deltaSeconds, elapsedSinceEntry);
    nextTotal += creditedDelta;
    const entryUncounted = Math.min(
      Math.max(0, uncountedSeconds),
      elapsedSinceEntry - creditedDelta
    );
    const effectiveEntered = Math.max(
      Math.min(nowSeconds, enteredAt + entryUncounted),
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

export interface TopKClockSet {
  top1EnteredAt?: number;
  top1MaxStreakSeconds: number;
  top1TotalSeconds: number;
  top10EnteredAt?: number;
  top10MaxStreakSeconds: number;
  top10TotalSeconds: number;
  top100EnteredAt?: number;
  top100MaxStreakSeconds: number;
  top100TotalSeconds: number;
}

export function advanceAllTopKClocks(
  target: TopKClockSet,
  active: {top1: boolean; top10: boolean; top100: boolean},
  tick: ClockTick
): void {
  const c1 = advanceTopKClock(
    {
      enteredAt: target.top1EnteredAt,
      maxStreakSeconds: target.top1MaxStreakSeconds,
      totalSeconds: target.top1TotalSeconds,
    },
    active.top1,
    tick
  );
  target.top1EnteredAt = c1.enteredAt;
  target.top1MaxStreakSeconds = c1.maxStreakSeconds;
  target.top1TotalSeconds = c1.totalSeconds;

  const c10 = advanceTopKClock(
    {
      enteredAt: target.top10EnteredAt,
      maxStreakSeconds: target.top10MaxStreakSeconds,
      totalSeconds: target.top10TotalSeconds,
    },
    active.top10,
    tick
  );
  target.top10EnteredAt = c10.enteredAt;
  target.top10MaxStreakSeconds = c10.maxStreakSeconds;
  target.top10TotalSeconds = c10.totalSeconds;

  const c100 = advanceTopKClock(
    {
      enteredAt: target.top100EnteredAt,
      maxStreakSeconds: target.top100MaxStreakSeconds,
      totalSeconds: target.top100TotalSeconds,
    },
    active.top100,
    tick
  );
  target.top100EnteredAt = c100.enteredAt;
  target.top100MaxStreakSeconds = c100.maxStreakSeconds;
  target.top100TotalSeconds = c100.totalSeconds;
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
  const sigmaTau = ladder.sigmaTau ?? 0;
  const tieKappa = ladder.tieKappa ?? 0;
  const diff = theta[i] - theta[j];
  const varDiff = covariance
    ? Math.max(
      1e-12,
      covariance[i * M + i] + covariance[j * M + j] - 2 * covariance[i * M + j]
    )
    : sigma[i] * sigma[i] + sigma[j] * sigma[j];
  const variance = matchScoreVariance(diff, sigmaTau, tieKappa);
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

interface CrossLadderCandidate {
  id: string;
  matchmakingWeight?: number;
  lastMatchNumber: number;
}

function pickNextCrossLadderCandidate<T extends CrossLadderCandidate>(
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
function applyExpectedFisherCovarianceUpdate(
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
  const sigmaTau = l.sigmaTau ?? 0;
  const tieKappa = l.tieKappa ?? 0;
  for (let i = 0; i < M; i++) {
    for (let j = i + 1; j < M; j++) {
      const n = l.pairMatches[i * M + j];
      if (n <= 0) continue;
      const w = n * matchScoreVariance(l.theta[i] - l.theta[j], sigmaTau, tieKappa);
      deg[i] += w;
      deg[j] += w;
    }
  }
  return deg;
}

// Matches `assembleLaplaceCovariance`'s gauge vector (`degree[i] > 0`) rather than
// `agentMatches[i] > 0`: an entry whose only prior matches were against a filtered/quarantined
// version has `matches > 0` but `degree === 0` and was never included in the gauge pin.
function unpinGaugeCovariance(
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

// Whole-history 3-outcome Davidson MAP solver (`W`, `T`, `L`) for standalone BYOT tournament
// games (`P(W) = e^{d/2}/Z`, `P(T) = nu/Z`, `P(L) = e^{-d/2}/Z`, `Z = e^{d/2} + nu + e^{-d/2}`).
export function computeTournamentRatings(
  numEntrants: number,
  games: TournamentGameInput[]
): TournamentRatingResult {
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
  if (playedCount > 0) {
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

export interface IndexedPairAggregate {
  lowVersionId: number;
  highVersionId: number;
  ww: number;
  wt: number;
  split: number;
  tl: number;
  ll: number;
}

export function solveIndexedRatings(
  entries: ReadonlyArray<{versionId: number; isAnchor: boolean; elo: number}>,
  pairs: readonly IndexedPairAggregate[]
): {
  indexByVer: Map<number, number>;
  theta: Float64Array;
  covariance: Float64Array;
  sigmaTau: number;
  tieKappa: number;
} {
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
  const solved = computeLadderRatings(entries.length, indexedPairs, {
    anchorIndex: anchorIdx,
    warmStartTheta: warm,
  });
  return {
    indexByVer,
    theta: solved.theta,
    covariance: solved.covariance,
    sigmaTau: solved.sigmaTau,
    tieKappa: solved.tieKappa,
  };
}

function indexEntriesAndPairs(
  entries: ReadonlyArray<{versionId: number; elo: number}>,
  pairs: readonly IndexedPairAggregate[]
): {theta: Float64Array; indexedPairs: PairMatchCounts[]} {
  const indexByVersion = new Map<number, number>();
  const theta = new Float64Array(entries.length);
  for (let i = 0; i < entries.length; i++) {
    indexByVersion.set(entries[i].versionId, i);
    theta[i] = (entries[i].elo - 1500) / ELO_SCALE;
  }
  const indexedPairs: PairMatchCounts[] = [];
  for (const p of pairs) {
    const idxLow = indexByVersion.get(p.lowVersionId);
    const idxHigh = indexByVersion.get(p.highVersionId);
    if (idxLow === undefined || idxHigh === undefined || idxLow === idxHigh) continue;
    if (p.ww + p.wt + p.split + p.tl + p.ll === 0) continue;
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
  return {theta, indexedPairs};
}

// Fast fixed-theta MAP estimation of `(sigmaTau, tieKappa)` from DB-stored ratings + pair counts.
export function estimateIndexedParams(
  entries: ReadonlyArray<{versionId: number; elo: number}>,
  pairs: readonly IndexedPairAggregate[]
): {sigmaTau: number; tieKappa: number} {
  if (entries.length === 0 || pairs.length === 0) return {sigmaTau: 0, tieKappa: 0};
  const {theta, indexedPairs} = indexEntriesAndPairs(entries, pairs);
  return estimateParamsAtTheta(indexedPairs, theta);
}

// Fast single-inversion Laplace covariance & Fisher degree at DB-stored MAP ratings (`theta`),
// avoiding Newton/profile re-optimization when ratings are already persisted.
export function computeIndexedCovariance(
  entries: ReadonlyArray<{versionId: number; elo: number}>,
  pairs: readonly IndexedPairAggregate[],
  params?: {sigmaTau: number; tieKappa: number}
): {covariance: Float64Array; degree: Float64Array; sigmaTau: number; tieKappa: number} {
  const M = entries.length;
  if (M === 0) {
    return {
      covariance: new Float64Array(0),
      degree: new Float64Array(0),
      sigmaTau: 0,
      tieKappa: 0,
    };
  }
  const {theta, indexedPairs} = indexEntriesAndPairs(entries, pairs);
  const {sigmaTau, tieKappa} = params ?? estimateParamsAtTheta(indexedPairs, theta);
  const cTau = new Float64Array(QUAD_HALF_POINTS);
  const cHalf = new Float64Array(QUAD_HALF_POINTS);
  const loops = fillQuadratureNodes(sigmaTau, cTau, cHalf);
  const logKappa = tieKappa > 0 ? Math.log(tieKappa) : -Infinity;
  const {covariance, degree} = assembleLaplaceCovariance(
    M,
    PRIOR_PRECISION,
    theta,
    indexedPairs,
    (p, delta) => evalPairTerm(p, delta, loops, cTau, cHalf, tieKappa, logKappa)
  );
  return {covariance, degree, sigmaTau, tieKappa};
}

// Baseline per-match Elo precision gain (~1 / 154^2 Elo^-2) used to stabilize small-sample
// SE/CI projections before a version accumulates enough matches to measure its own empirical slope.
export const MATCH_INFO_PRIOR = 1 / (154 * 154);
export const RANKED_MAX_SE = 30;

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
  sigmaTau?: number;
  tieKappa?: number;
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
  vCenter?: number
): number {
  const v0 = vCenter ?? matchScoreVariance(delta, sigmaTau, tieKappa);
  if (varDiff <= 1e-3) return v0;
  const sd = Math.sqrt(varDiff) * SQRT3;
  return (
    (2 / 3) * v0 +
    (1 / 6) * (
      matchScoreVariance(delta - sd, sigmaTau, tieKappa) +
      matchScoreVariance(delta + sd, sigmaTau, tieKappa)
    )
  );
}

interface SimRolloutLadder {
  ladder: PrecisionRolloutLadder;
  tracked: boolean;
  k: number;
  activeIndices: number[];
  sigmaTau: number;
  tieKappa: number;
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

    const sigmaTau = ladder.sigmaTau ?? 0;
    const tieKappa = ladder.tieKappa ?? 0;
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
        const v = matchScoreVariance(theta[i] - theta[j], sigmaTau, tieKappa);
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
      sigmaTau,
      tieKappa,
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
      v0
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
