// Whole-history MAP rating engine (Random-Effects Logistic for 2-game blind pairs and 3-outcome
// Davidson for `byot` Best-of-N series), Likelihood of Superiority (LOS) rank intervals,
// streak/top-K clock helpers, and active-learning match scheduler.
//
// Why whole-history MAP over sequential Elo/Glicko:
//   1. On 2-game seat-swapped mirror/pool ladders (`model = 'pair'`, categories `WW`, `WT`/`TW`,
//      split `WL`/`LW`/`TT`, `TL`/`LT`, `LL`), integrating a per-match latent team-matchup
//      advantage `tau ~ N(0, sigmaTau^2)` over 2 swapped games models heterogeneous team pools
//      without compressing wide rating spans, reduces identically to independent Bradley-Terry
//      when `sigmaTau = 0`, and models rare single-game ties via `tieKappa >= 0`.
//   2. On `byot` Best-of-N series ladders (`model = 'series'`), agents bring their own teams with
//      no team swap, so each series yields a single 3-outcome result (`W`, `T`, `L`) modeled by a
//      whole-history Davidson likelihood with learned tie parameter `tieNu >= 0`.
//   3. Whole-history MAP estimation over all `(version_i, version_j)` pair counts eliminates
//      path dependence (match order never changes ratings) and yields the exact joint Laplace
//      covariance matrix `Sigma = H^{-1}`, which is required for correlated pairwise LOS
//      `Var(theta_i - theta_j) = Sigma_ii + Sigma_jj - 2 Sigma_ij`.

export const ELO_SCALE = 400 / Math.LN10;
// Logistic-normal scale factor `3 (ln 10)^2 / (400^2 pi^2)` used to integrate a logistic
// win-probability curve against a Gaussian opponent + posterior rating distribution for GXE.
export const GXE_C = (3 * Math.LN10 * Math.LN10) / (400 * 400 * Math.PI * Math.PI);
export const PRIOR_ELO_STD = 350;
// Opponent-pool spread for GXE (matching PS's `GLICKO_RD_MAX = 130` and the ~1400–2000 Elo
// qualified Arena field), kept decoupled from the weakly informative `350` MAP prior.
export const GXE_PRIOR_ELO_STD = 130;
export const PRIOR_PRECISION = 1 / ((PRIOR_ELO_STD / ELO_SCALE) * (PRIOR_ELO_STD / ELO_SCALE));
export const RANKED_MAX_SE = 30;

export type GameOutcome = 'W' | 'L' | 'T';
export type MatchCategory = 'WW' | 'WT' | 'TW' | 'WL' | 'LW' | 'TT' | 'TL' | 'LT' | 'LL';
export type TernaryMatchOutcome = 'W' | 'L' | 'T';
export type RatingModel = 'pair' | 'series';

export interface RatingModelParams {
  model?: RatingModel;
  sigmaTau?: number;
  tieKappa?: number;
  tieNu?: number;
}

export function ratingModelForTeamMode(teamMode?: string): RatingModel {
  return teamMode === 'byot' ? 'series' : 'pair';
}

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
  model: RatingModel;
  sigmaTau: number;
  tieKappa: number;
  tieNu: number;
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

export function invertSPDMatrix(A: Float64Array, M: number): Float64Array {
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

export interface PairDerivativeTerm {
  i: number;
  j: number;
}

export interface LaplaceSolveOptions<T extends PairDerivativeTerm> {
  count: number;
  priorPrecision: number;
  theta: Float64Array;
  pairs: readonly T[];
  evalTerm: (pair: T, delta: number) => {ll: number; g: number; w: number};
  minHessianWeight?: number;
}

export interface NewtonScratch {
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

export function runPairwiseNewton<T extends PairDerivativeTerm>(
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

export function solvePairwiseLaplace<T extends PairDerivativeTerm>(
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

export function assembleLaplaceCovariance<T extends PairDerivativeTerm>(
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
export function computeEffectiveEloStd(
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

