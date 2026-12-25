import {
  ELO_SCALE,
  GXE_C,
  GXE_PRIOR_ELO_STD,
  GameOutcome,
  MatchCategory,
  NewtonScratch,
  PRIOR_PRECISION,
  PairMatchCounts,
  PairwiseStreakState,
  RatingModel,
  RatingModelParams,
  RatingResult,
  StreakState,
  TernaryMatchOutcome,
  assembleLaplaceCovariance,
  computeEffectiveEloStd,
  runPairwiseNewton,
  solvePairwiseLaplace,
} from './linalg';

// Half-Normal prior scale on latent team-matchup spread `sigmaTau` (~217 Elo) so tiny split-heavy
// samples stay bounded while 90+ match ladders track the MLE within a few Elo.
const PRIOR_TEAM_STD = 1.25;
const MAX_SIGMA_TAU = 3.0;
const MAX_TIE_KAPPA = 2.5;
const MAX_TIE_NU = 4.0;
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

export interface RatingOptions {
  anchorIndex?: number;
  warmStartTheta?: Float64Array;
  // Indices defining the reference opponent pool whose played Elo mean centers GXE.
  // Defaults to all played entries (and falls back to all played entries if empty, e.g. archived).
  gxePoolIndices?: readonly number[];
  model?: RatingModel;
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

function evalSeriesTerm(
  p: PairMatchCounts,
  delta: number,
  tieNu: number,
  logNu: number
): {ll: number; g: number; w: number} {
  const wins = p.ww + p.wt;
  const ties = p.split;
  const losses = p.ll + p.tl;
  const n = wins + ties + losses;
  const y = 0.5 * (wins - losses);
  const u = Math.abs(delta);
  const eh = Math.exp(-0.5 * u);
  const eu = eh * eh;
  const D = 1 + eu + tieNu * eh;
  const pW = Math.exp(0.5 * (delta - u)) / D;
  const pL = Math.exp(0.5 * (-delta - u)) / D;
  const pT = (tieNu * eh) / D;
  const mu = 0.5 * (pW - pL);
  // Cancellation-free variance: `0.25*(pW+pL) - 0.25*(pW-pL)^2 = pW*pL + 0.25*(pW+pL)*pT`.
  const v = pW * pL + 0.25 * (pW + pL) * pT;
  const ll = y * delta - n * (0.5 * u + Math.log(D)) + (ties > 0 && tieNu > 0 ? ties * logNu : 0);
  return {ll, g: y - n * mu, w: Math.max(1e-12 * n, n * v)};
}

function optimizeDavidsonNu(pairs: PairMatchCounts[], theta: Float64Array): number {
  let totalTies = 0;
  let totalMatches = 0;
  for (const p of pairs) {
    totalTies += p.split;
    totalMatches += p.ww + p.wt + p.split + p.tl + p.ll;
  }
  if (totalTies <= 0 || totalMatches <= 0) return 0;
  if (totalTies >= totalMatches) return MAX_TIE_NU;

  const expectedTiesAt = (nu: number): number => {
    let sum = 0;
    for (const p of pairs) {
      const n = p.ww + p.wt + p.split + p.tl + p.ll;
      if (n <= 0) continue;
      const u = Math.abs(theta[p.i] - theta[p.j]);
      const eh = Math.exp(-0.5 * u);
      const D = 1 + eh * eh + nu * eh;
      sum += n * ((nu * eh) / D);
    }
    return sum;
  };

  if (expectedTiesAt(MAX_TIE_NU) <= totalTies) return MAX_TIE_NU;
  let lo = 0;
  let hi = MAX_TIE_NU;
  for (let iter = 0; iter < 48; iter++) {
    const mid = 0.5 * (lo + hi);
    if (expectedTiesAt(mid) < totalTies) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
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
    model = 'pair',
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
      model,
      sigmaTau: 0,
      tieKappa: 0,
      tieNu: 0,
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
  let tieNu = 0;
  let covariance: Float64Array;
  let hasPlayed: Uint8Array;
  let degree: Float64Array;

  if (model === 'series') {
    if (activePairs.length > 0 && totalSplits > 0) {
      const buf: NewtonScratch = {
        grad: new Float64Array(M),
        H: new Float64Array(M * M),
        L: new Float64Array(M * M),
        step: new Float64Array(M),
        scratch: new Float64Array(M),
        cand: new Float64Array(M),
      };
      tieNu = optimizeDavidsonNu(activePairs, theta);
      for (let cycle = 0; cycle < 48; cycle++) {
        const logNu = tieNu > 0 ? Math.log(tieNu) : -Infinity;
        runPairwiseNewton({
          count: M,
          priorPrecision: PRIOR_PRECISION,
          theta,
          pairs: activePairs,
          evalTerm: (p, delta) => evalSeriesTerm(p, delta, tieNu, logNu),
          tol: 1e-10,
          buf,
        });
        const nextNu = optimizeDavidsonNu(activePairs, theta);
        const changed = Math.abs(nextNu - tieNu) > 1e-7 * Math.max(1, tieNu);
        tieNu = nextNu;
        if (!changed) break;
      }
    }
    const finalLogNu = tieNu > 0 ? Math.log(tieNu) : -Infinity;
    ({covariance, hasPlayed, degree} = solvePairwiseLaplace({
      count: M,
      priorPrecision: PRIOR_PRECISION,
      theta,
      pairs: activePairs,
      evalTerm: (p, delta) => evalSeriesTerm(p, delta, tieNu, finalLogNu),
    }));
  } else {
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
    ({covariance, hasPlayed, degree} = solvePairwiseLaplace({
      count: M,
      priorPrecision: PRIOR_PRECISION,
      theta,
      pairs: activePairs,
      evalTerm: (p, delta) =>
        evalPairTerm(p, delta, finalLoops, cTau, cHalf, tieKappa, finalLogKappa),
    }));
  }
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

  return {theta, elo, eloStd, ci95, gxe, covariance, degree, model, sigmaTau, tieKappa, tieNu};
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

function seriesMoments(delta: number, tieNu = 0): {expectedScore: number; variance: number} {
  const u = Math.abs(delta);
  const eh = Math.exp(-0.5 * u);
  const D = 1 + eh * eh + tieNu * eh;
  const pW = Math.exp(0.5 * (delta - u)) / D;
  const pL = Math.exp(0.5 * (-delta - u)) / D;
  const pT = (tieNu * eh) / D;
  return {
    expectedScore: 0.5 + 0.5 * (pW - pL),
    variance: pW * pL + 0.25 * (pW + pL) * pT,
  };
}

export function expectedMatchScore(
  delta: number,
  sigmaTau = 0,
  tieKappa = 0,
  model: RatingModel = 'pair',
  tieNu = 0
): number {
  if (model === 'series') return seriesMoments(delta, tieNu).expectedScore;
  const m = matchCategoryMoments(delta, sigmaTau, tieKappa);
  return 0.5 + 0.5 * (m.pWW - m.pLL) + 0.25 * (m.pWT - m.pTL);
}

// Expected Fisher information per match `E[-d^2 log P / d delta^2] = sum_c P_c * g_c^2`.
export function matchScoreVariance(
  delta: number,
  sigmaTau = 0,
  tieKappa = 0,
  model: RatingModel = 'pair',
  tieNu = 0
): number {
  if (model === 'series') return seriesMoments(delta, tieNu).variance;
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

export function matchOutcomeDeltas(
  model: RatingModel,
  outcome: GameOutcome,
  category: string,
  invert = false
): MatchCategoryDeltas {
  if (model === 'series') {
    const eff: GameOutcome = !invert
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
  return matchCategoryDeltas(category as MatchCategory, invert);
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
  credit?: boolean;
}

export function advanceTopKClock(
  clock: TopKClock,
  qualifiesNow: boolean,
  tick: ClockTick
): TopKClock {
  const {enteredAt} = clock;
  const {nowSeconds, deltaSeconds, credit = true} = tick;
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
    if (elapsedSinceEntry > nextMax) nextMax = elapsedSinceEntry;
    nextEntered = qualifiesNow ? enteredAt : undefined;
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
  pairs: readonly IndexedPairAggregate[],
  options?: {model?: RatingModel}
): {
  indexByVer: Map<number, number>;
  theta: Float64Array;
  covariance: Float64Array;
  model: RatingModel;
  sigmaTau: number;
  tieKappa: number;
  tieNu: number;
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
    model: options?.model,
  });
  return {
    indexByVer,
    theta: solved.theta,
    covariance: solved.covariance,
    model: solved.model,
    sigmaTau: solved.sigmaTau,
    tieKappa: solved.tieKappa,
    tieNu: solved.tieNu,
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

// Fast fixed-theta MAP estimation of rating nuisance parameters from DB-stored ratings + pairs.
export function estimateIndexedParams(
  entries: ReadonlyArray<{versionId: number; elo: number}>,
  pairs: readonly IndexedPairAggregate[],
  options?: {model?: RatingModel}
): Required<RatingModelParams> {
  const model = options?.model ?? 'pair';
  if (entries.length === 0 || pairs.length === 0) {
    return {model, sigmaTau: 0, tieKappa: 0, tieNu: 0};
  }
  const {theta, indexedPairs} = indexEntriesAndPairs(entries, pairs);
  if (model === 'series') {
    return {model, sigmaTau: 0, tieKappa: 0, tieNu: optimizeDavidsonNu(indexedPairs, theta)};
  }
  const {sigmaTau, tieKappa} = estimateParamsAtTheta(indexedPairs, theta);
  return {model, sigmaTau, tieKappa, tieNu: 0};
}

// Fast single-inversion Laplace covariance & Fisher degree at DB-stored MAP ratings (`theta`),
// avoiding Newton/profile re-optimization when ratings are already persisted.
export function computeIndexedCovariance(
  entries: ReadonlyArray<{versionId: number; elo: number}>,
  pairs: readonly IndexedPairAggregate[],
  params?: RatingModelParams
): {
  covariance: Float64Array;
  degree: Float64Array;
  model: RatingModel;
  sigmaTau: number;
  tieKappa: number;
  tieNu: number;
} {
  const model = params?.model ?? 'pair';
  const M = entries.length;
  if (M === 0) {
    return {
      covariance: new Float64Array(0),
      degree: new Float64Array(0),
      model,
      sigmaTau: 0,
      tieKappa: 0,
      tieNu: 0,
    };
  }
  const {theta, indexedPairs} = indexEntriesAndPairs(entries, pairs);
  if (model === 'series') {
    const tieNu = params?.tieNu ?? optimizeDavidsonNu(indexedPairs, theta);
    const logNu = tieNu > 0 ? Math.log(tieNu) : -Infinity;
    const {covariance, degree} = assembleLaplaceCovariance(
      M,
      PRIOR_PRECISION,
      theta,
      indexedPairs,
      (p, delta) => evalSeriesTerm(p, delta, tieNu, logNu)
    );
    return {covariance, degree, model, sigmaTau: 0, tieKappa: 0, tieNu};
  }
  const resolved = params?.sigmaTau !== undefined && params.tieKappa !== undefined
    ? {sigmaTau: params.sigmaTau, tieKappa: params.tieKappa}
    : estimateParamsAtTheta(indexedPairs, theta);
  const {sigmaTau, tieKappa} = resolved;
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
  return {covariance, degree, model, sigmaTau, tieKappa, tieNu: 0};
}

// Baseline per-match Elo precision gain (~1 / 154^2 Elo^-2) used to stabilize small-sample
// SE/CI projections before a version accumulates enough matches to measure its own empirical slope.

export interface SlotP1Counts {
  matches: number;
  games?: number;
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
  const games = counts.games && counts.games > 0 ? counts.games : counts.matches * 2;
  const pValue = exactSlotP1PValue(counts.wl, counts.lw);
  return {
    ...counts,
    games,
    winPercent: (counts.score / games) * 100,
    ...(pValue !== undefined ? {pValue} : {}),
  };
}

