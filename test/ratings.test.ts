import * as arena from '../server/arena';
import * as matchmaking from '../server/matchmaking';
import * as ratings from '../server/ratings';
import * as mmUi from '../static/ui/matchmaking';
import * as simulate from '../tools/simulate';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function logPosterior(
  theta: Float64Array,
  pairs: ratings.PairMatchCounts[],
  sigmaTau: number,
  tieKappa: number,
  priorEloStd = 350
): number {
  const priorSigma = priorEloStd / ratings.ELO_SCALE;
  const priorPrec = 1 / (priorSigma * priorSigma);
  let val = 0;
  for (const t of theta) {
    val -= 0.5 * priorPrec * t * t;
  }
  for (const p of pairs) {
    const N = p.ww + p.wt + p.split + p.tl + p.ll;
    if (N === 0) continue;
    const m = ratings.matchCategoryMoments(theta[p.i] - theta[p.j], sigmaTau, tieKappa);
    if (p.ww > 0) val += p.ww * Math.log(m.pWW);
    if (p.wt > 0) val += p.wt * Math.log(m.pWT);
    if (p.split > 0) val += p.split * Math.log(m.pSplit);
    if (p.tl > 0) val += p.tl * Math.log(m.pTL);
    if (p.ll > 0) val += p.ll * Math.log(m.pLL);
  }
  return val;
}

const ASYMMETRIC_PAIRS: ratings.PairMatchCounts[] = [
  {i: 0, j: 1, ww: 19, wt: 4, split: 9, tl: 2, ll: 3},
  {i: 0, j: 2, ww: 27, wt: 3, split: 6, tl: 1, ll: 1},
  {i: 0, j: 3, ww: 34, wt: 2, split: 4, tl: 0, ll: 0},
  {i: 1, j: 2, ww: 14, wt: 5, split: 12, tl: 3, ll: 6},
  {i: 1, j: 3, ww: 22, wt: 2, split: 8, tl: 1, ll: 2},
  {i: 2, j: 3, ww: 16, wt: 1, split: 11, tl: 2, ll: 5},
];

describe('Random-Effects Logistic MAP rating solver', () => {
  test('handles empty zero-entry ladders', () => {
    const empty = ratings.computeLadderRatings(0, []);
    expect(empty.elo).toHaveLength(0);
    expect(empty.covariance).toHaveLength(0);
    expect(empty.sigmaTau).toBe(0);
    expect(empty.tieKappa).toBe(0);
  });

  test('keeps zero-match entrants at the N(1500, 350^2) prior', () => {
    const unplayed = ratings.computeLadderRatings(4, [], {anchorIndex: 0});
    for (let i = 0; i < 4; i++) {
      expect(unplayed.theta[i]).toBeCloseTo(0, 10);
      expect(unplayed.elo[i]).toBeCloseTo(1500, 10);
      expect(unplayed.eloStd[i]).toBeCloseTo(350, 8);
      expect(unplayed.ci95[i]).toBeCloseTo(1.96 * 350, 6);
      expect(unplayed.gxe[i]).toBeCloseTo(50, 8);
      for (let j = i + 1; j < 4; j++) {
        expect(ratings.computeLOS(unplayed.theta, unplayed.covariance, 4, i, j))
          .toBeCloseTo(0.5, 10);
      }
    }
    expect(unplayed.sigmaTau).toBe(0);
    expect(unplayed.tieKappa).toBe(0);
  });

  test('reduces identically to independent Bradley-Terry at sigmaTau = 0, tieKappa = 0', () => {
    for (const d of [-3.0, -1.25, -0.4, 0, 0.4, 1.25, 3.0]) {
      const m = ratings.matchCategoryMoments(d, 0, 0);
      const e1 = Math.exp(d);
      const em1 = 1 / e1;
      const Z = e1 + 2 + em1;
      expect(m.pWW).toBeCloseTo(e1 / Z, 10);
      expect(m.pWT).toBe(0);
      expect(m.pSplit).toBeCloseTo(2 / Z, 10);
      expect(m.pTL).toBe(0);
      expect(m.pLL).toBeCloseTo(em1 / Z, 10);
      const mu = (e1 - em1) / Z;
      const v = (e1 + em1) / Z - mu * mu;
      expect(ratings.expectedMatchScore(d, 0, 0)).toBeCloseTo(0.5 + 0.5 * mu, 10);
      expect(ratings.matchScoreVariance(d, 0, 0)).toBeCloseTo(v, 10);
    }
    // Sweep-heavy pairs force sigmaTau = 0 and tieKappa = 0, matching independent BT MAP exactly.
    const btPairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 18, wt: 0, split: 8, tl: 0, ll: 4},
      {i: 1, j: 2, ww: 15, wt: 0, split: 10, tl: 0, ll: 5},
      {i: 0, j: 2, ww: 25, wt: 0, split: 3, tl: 0, ll: 2},
    ];
    const res = ratings.computeLadderRatings(3, btPairs, {anchorIndex: 1});
    expect(res.sigmaTau).toBe(0);
    expect(res.tieKappa).toBe(0);
    // Verify KKT gradient = 0 under exact independent BT log-likelihood (nu0 = 2, nu1 = 0).
    let mean = 0;
    for (let i = 0; i < 3; i++) mean += res.theta[i];
    mean /= 3;
    const t0 = res.theta.map(v => v - mean);
    const priorPrec = 1 / Math.pow(350 / ratings.ELO_SCALE, 2);
    for (let idx = 0; idx < 3; idx++) {
      let g = -priorPrec * t0[idx];
      for (const p of btPairs) {
        if (p.i !== idx && p.j !== idx) continue;
        const d = t0[p.i] - t0[p.j];
        const y = p.ww - p.ll;
        const n = p.ww + p.split + p.ll;
        const mu = (Math.exp(d) - Math.exp(-d)) / (Math.exp(d) + 2 + Math.exp(-d));
        g += (p.i === idx ? 1 : -1) * (y - n * mu);
      }
      expect(Math.abs(g)).toBeLessThan(1e-10);
    }
  });

  test('matches central finite-difference gradient & Hessian across sigmaTau and tieKappa', () => {
    const eps = 1e-5;
    for (const sigmaTau of [0, 0.8, 1.5]) {
      for (const tieKappa of [0, 0.05]) {
        for (const d of [-3.0, -1.0, 0, 1.0, 3.0]) {
          const m = ratings.matchCategoryMoments(d, sigmaTau, tieKappa);
          const mp = ratings.matchCategoryMoments(d + eps, sigmaTau, tieKappa);
          const mm = ratings.matchCategoryMoments(d - eps, sigmaTau, tieKappa);
          expect(m.pWW + m.pWT + m.pSplit + m.pTL + m.pLL).toBeCloseTo(1, 12);
          const cats = tieKappa > 0
            ? (['WW', 'WT', 'Split', 'TL', 'LL'] as const)
            : (['WW', 'Split', 'LL'] as const);
          for (const c of cats) {
            const p = m[`p${c}`];
            const pp = mp[`p${c}`];
            const pm = mm[`p${c}`];
            const fdG = (Math.log(pp) - Math.log(pm)) / (2 * eps);
            const fdH = -(mp[`g${c}`] - mm[`g${c}`]) / (2 * eps);
            expect(Math.abs(m[`g${c}`] - fdG)).toBeLessThan(1e-6);
            expect(Math.abs(m[`h${c}`] - fdH)).toBeLessThan(1e-6);
            expect(p).toBeGreaterThan(0);
          }
        }
      }
    }
  });

  test('preserves strict log-concavity (h_c > 0) across delta and sigmaTau', () => {
    for (const sigmaTau of [0, 0.5, 1.2, 2.0, 3.0]) {
      for (const tieKappa of [0, 0.05, 0.25]) {
        for (let d = -4; d <= 4; d += 0.5) {
          const m = ratings.matchCategoryMoments(d, sigmaTau, tieKappa);
          const curvatures = tieKappa > 0
            ? [m.hWW, m.hWT, m.hSplit, m.hTL, m.hLL]
            : [m.hWW, m.hSplit, m.hLL];
          expect(Math.min(...curvatures)).toBeGreaterThan(0);
        }
      }
    }
  });

  test('satisfies first-order KKT optimality (grad = 0) on asymmetric 5-category data', () => {
    const res = ratings.computeLadderRatings(4, ASYMMETRIC_PAIRS, {anchorIndex: 2});

    let mean = 0;
    for (let i = 0; i < 4; i++) mean += res.theta[i];
    mean /= 4;
    const thetaZeroMean = res.theta.map(v => v - mean);

    const eps = 1e-6;
    for (let i = 0; i < 4; i++) {
      const plus = new Float64Array(thetaZeroMean);
      const minus = new Float64Array(thetaZeroMean);
      plus[i] += eps;
      minus[i] -= eps;
      const fdGrad =
        (logPosterior(plus, ASYMMETRIC_PAIRS, res.sigmaTau, res.tieKappa) -
          logPosterior(minus, ASYMMETRIC_PAIRS, res.sigmaTau, res.tieKappa)) /
        (2 * eps);
      expect(Math.abs(fdGrad)).toBeLessThan(1e-7);
    }
  });

  test('matches finite-difference inverse Hessian on zero-sum contrast vectors', () => {
    const res = ratings.computeLadderRatings(4, ASYMMETRIC_PAIRS, {anchorIndex: 2});

    let mean = 0;
    for (let i = 0; i < 4; i++) mean += res.theta[i];
    mean /= 4;
    const thetaZeroMean = res.theta.map(v => v - mean);

    const eps2 = 1e-4;
    const Hfd = new Float64Array(16);
    const f0 = logPosterior(thetaZeroMean, ASYMMETRIC_PAIRS, res.sigmaTau, res.tieKappa);
    for (let i = 0; i < 4; i++) {
      for (let j = i; j < 4; j++) {
        if (i === j) {
          const p = new Float64Array(thetaZeroMean);
          const m = new Float64Array(thetaZeroMean);
          p[i] += eps2;
          m[i] -= eps2;
          const d2 =
            (logPosterior(p, ASYMMETRIC_PAIRS, res.sigmaTau, res.tieKappa) -
              2 * f0 +
              logPosterior(m, ASYMMETRIC_PAIRS, res.sigmaTau, res.tieKappa)) /
            (eps2 * eps2);
          Hfd[i * 4 + i] = -d2;
        } else {
          const pp = new Float64Array(thetaZeroMean);
          const pm = new Float64Array(thetaZeroMean);
          const mp = new Float64Array(thetaZeroMean);
          const mm = new Float64Array(thetaZeroMean);
          pp[i] += eps2; pp[j] += eps2;
          pm[i] += eps2; pm[j] -= eps2;
          mp[i] -= eps2; mp[j] += eps2;
          mm[i] -= eps2; mm[j] -= eps2;
          const d2 =
            (logPosterior(pp, ASYMMETRIC_PAIRS, res.sigmaTau, res.tieKappa) -
              logPosterior(pm, ASYMMETRIC_PAIRS, res.sigmaTau, res.tieKappa) -
              logPosterior(mp, ASYMMETRIC_PAIRS, res.sigmaTau, res.tieKappa) +
              logPosterior(mm, ASYMMETRIC_PAIRS, res.sigmaTau, res.tieKappa)) /
            (4 * eps2 * eps2);
          Hfd[i * 4 + j] = -d2;
          Hfd[j * 4 + i] = -d2;
        }
      }
    }

    for (let i = 0; i < 4; i++) {
      for (let j = i + 1; j < 4; j++) {
        const v = new Float64Array(4);
        for (let k = 0; k < 4; k++) {
          v[k] = res.covariance[k * 4 + i] - res.covariance[k * 4 + j];
        }
        const Hv = new Float64Array(4);
        for (let r = 0; r < 4; r++) {
          let sum = 0;
          for (let c = 0; c < 4; c++) sum += Hfd[r * 4 + c] * v[c];
          Hv[r] = sum;
        }
        expect(Hv[i] - Hv[j]).toBeCloseTo(2, 4);
      }
    }
  });

  const buildGaussianSpreadPairs = (
    trueElos: readonly number[],
    sigmaTau: number,
    tieKappa: number,
    scale = 10000
  ): ratings.PairMatchCounts[] => {
    const pairs: ratings.PairMatchCounts[] = [];
    for (let i = 0; i < trueElos.length; i++) {
      for (let j = i + 1; j < trueElos.length; j++) {
        const d = (trueElos[i] - trueElos[j]) / ratings.ELO_SCALE;
        const m = ratings.matchCategoryMoments(d, sigmaTau, tieKappa);
        pairs.push({
          i,
          j,
          ww: scale * m.pWW,
          wt: tieKappa > 0 ? scale * m.pWT : 0,
          split: scale * m.pSplit,
          tl: tieKappa > 0 ? scale * m.pTL : 0,
          ll: scale * m.pLL,
        });
      }
    }
    return pairs;
  };

  test('asymptotically recovers ratings with Gaussian team spread (tieKappa = 0)', () => {
    const trueElos = [1300, 1500, 1700, 1900];
    const pairs = buildGaussianSpreadPairs(trueElos, 200 / ratings.ELO_SCALE, 0);
    const res = ratings.computeLadderRatings(4, pairs, {anchorIndex: 1});
    for (let i = 0; i < 4; i++) {
      expect(Math.abs(res.elo[i] - trueElos[i])).toBeLessThan(2);
    }
    expect(Math.abs(res.sigmaTau * ratings.ELO_SCALE - 200)).toBeLessThan(5);
    expect(res.tieKappa).toBe(0);
  });

  test('asymptotically recovers tieKappa alongside sigmaTau on tied matches', () => {
    const trueElos = [1300, 1500, 1700, 1900];
    const trueKappa = 0.08;
    const tiedPairs = buildGaussianSpreadPairs(trueElos, 200 / ratings.ELO_SCALE, trueKappa);
    const resTied = ratings.computeLadderRatings(4, tiedPairs, {anchorIndex: 1});
    for (let i = 0; i < 4; i++) {
      expect(Math.abs(resTied.elo[i] - trueElos[i])).toBeLessThan(2);
    }
    expect(Math.abs(resTied.sigmaTau * ratings.ELO_SCALE - 200)).toBeLessThan(5);
    expect(Math.abs(resTied.tieKappa - trueKappa)).toBeLessThan(0.002);
  });

  test('estimateIndexedParams matches computeLadderRatings hyperparameters', () => {
    const trueElos = [1300, 1500, 1700, 1900];
    const tiedPairs = buildGaussianSpreadPairs(trueElos, 200 / ratings.ELO_SCALE, 0.08);
    const resTied = ratings.computeLadderRatings(4, tiedPairs, {anchorIndex: 1});
    const indexed = ratings.estimateIndexedParams(
      trueElos.map((_, idx) => ({versionId: idx + 1, elo: resTied.elo[idx]})),
      tiedPairs.map(p => ({
        lowVersionId: p.i + 1,
        highVersionId: p.j + 1,
        ww: p.ww,
        wt: p.wt,
        split: p.split,
        tl: p.tl,
        ll: p.ll,
      }))
    );
    expect(Math.abs(indexed.sigmaTau - resTied.sigmaTau)).toBeLessThan(0.01);
    expect(Math.abs(indexed.tieKappa - resTied.tieKappa)).toBeLessThan(0.002);
  });

  test('resists pools sabotage / auto-split inflation on polarizing team matchups', () => {
    const trueElos = [1300, 1500, 1550, 1600, 1650, 1700];
    const tauBig = 500 / ratings.ELO_SCALE;
    const tauSmall = 100 / ratings.ELO_SCALE;
    const scale = 1000;
    const pairs: ratings.PairMatchCounts[] = [];
    for (let i = 0; i < trueElos.length; i++) {
      for (let j = i + 1; j < trueElos.length; j++) {
        const d = (trueElos[i] - trueElos[j]) / ratings.ELO_SCALE;
        const mix = (tau: number, w: number) => {
          const D = 2 * Math.cosh(d) + 2 * Math.cosh(tau);
          return [
            (w * Math.exp(d)) / D,
            (w * 2 * Math.cosh(tau)) / D,
            (w * Math.exp(-d)) / D,
          ];
        };
        const big = mix(tauBig, 1 / 3);
        const small = mix(tauSmall, 2 / 3);
        pairs.push({
          i,
          j,
          ww: scale * (big[0] + small[0]),
          wt: 0,
          split: scale * (big[1] + small[1]),
          tl: 0,
          ll: scale * (big[2] + small[2]),
        });
      }
    }
    const res = ratings.computeLadderRatings(6, pairs, {anchorIndex: 1});
    const saboteurInflation = res.elo[0] - trueElos[0];
    expect(saboteurInflation).toBeLessThan(10);
    expect(saboteurInflation).toBeGreaterThan(-5);
  });

  test('keeps sigmaTau bounded and finite on tiny split-only samples (0W-3T-0L)', () => {
    const res = ratings.computeLadderRatings(2, [
      {i: 0, j: 1, ww: 0, wt: 0, split: 3, tl: 0, ll: 0},
    ], {anchorIndex: 0});
    expect(Number.isFinite(res.sigmaTau)).toBe(true);
    expect(res.sigmaTau).toBeGreaterThan(0);
    expect(res.sigmaTau).toBeLessThan(1.5);
    expect(res.tieKappa).toBe(0);
    expect(res.elo[0]).toBeCloseTo(1500, 8);
    expect(res.elo[1]).toBeCloseTo(1500, 8);
    expect(Number.isFinite(res.eloStd[0])).toBe(true);
    expect(Number.isFinite(res.eloStd[1])).toBe(true);
  });

  test('preserves relative ratings under anchor or warm-start shifts', () => {
    const pairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 24, wt: 2, split: 8, tl: 0, ll: 2},
      {i: 1, j: 2, ww: 20, wt: 1, split: 10, tl: 1, ll: 4},
      {i: 0, j: 2, ww: 30, wt: 0, split: 4, tl: 0, ll: 0},
    ];
    const anchor0 = ratings.computeLadderRatings(3, pairs, {anchorIndex: 0});
    const anchor1 = ratings.computeLadderRatings(3, pairs, {anchorIndex: 1});
    const warmShifted = ratings.computeLadderRatings(3, pairs, {
      anchorIndex: 1,
      warmStartTheta: new Float64Array([4.5, -2.0, -9.0]),
    });

    expect(anchor0.elo[0]).toBeCloseTo(1500, 8);
    expect(anchor1.elo[1]).toBeCloseTo(1500, 8);
    expect(anchor0.elo[0] - anchor0.elo[2]).toBeCloseTo(anchor1.elo[0] - anchor1.elo[2], 8);

    for (let i = 0; i < 3; i++) {
      expect(anchor0.eloStd[i]).toBeCloseTo(anchor1.eloStd[i], 8);
      expect(warmShifted.elo[i]).toBeCloseTo(anchor1.elo[i], 6);
    }
    expect(ratings.computeLOS(anchor0.theta, anchor0.covariance, 3, 0, 2)).toBeCloseTo(
      ratings.computeLOS(anchor1.theta, anchor1.covariance, 3, 0, 2),
      8
    );
  });

  test('is invariant to agent index permutations', () => {
    const pairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 24, wt: 2, split: 8, tl: 0, ll: 2},
      {i: 1, j: 2, ww: 20, wt: 1, split: 10, tl: 1, ll: 4},
      {i: 0, j: 2, ww: 30, wt: 0, split: 4, tl: 0, ll: 0},
    ];
    const forward = ratings.computeLadderRatings(3, pairs, {anchorIndex: 1});
    const reversedPairs: ratings.PairMatchCounts[] = [
      {i: 1, j: 2, ww: 2, wt: 0, split: 8, tl: 2, ll: 24},
      {i: 0, j: 1, ww: 4, wt: 1, split: 10, tl: 1, ll: 20},
      {i: 0, j: 2, ww: 0, wt: 0, split: 4, tl: 0, ll: 30},
    ];
    const rev = ratings.computeLadderRatings(3, reversedPairs, {anchorIndex: 1});
    expect(rev.elo[2]).toBeCloseTo(forward.elo[0], 6);
    expect(rev.elo[1]).toBeCloseTo(forward.elo[1], 6);
    expect(rev.elo[0]).toBeCloseTo(forward.elo[2], 6);
    expect(rev.eloStd[2]).toBeCloseTo(forward.eloStd[0], 6);
    expect(rev.eloStd[0]).toBeCloseTo(forward.eloStd[2], 6);
  });

  test('shrinks posterior SE monotonically with match count', () => {
    const seHistory: number[] = [];
    for (const nMatches of [0, 5, 15, 30, 60, 120]) {
      const pairs: ratings.PairMatchCounts[] = nMatches === 0
        ? []
        : [{
          i: 0,
          j: 1,
          ww: Math.round(0.35 * nMatches),
          wt: 0,
          split: Math.round(0.45 * nMatches),
          tl: 0,
          ll: nMatches - Math.round(0.35 * nMatches) - Math.round(0.45 * nMatches),
        }];
      const res = ratings.computeLadderRatings(2, pairs, {anchorIndex: 1});
      seHistory.push(res.eloStd[0]);
    }
    for (let k = 1; k < seHistory.length; k++) {
      expect(seHistory[k]).toBeLessThan(seHistory[k - 1]);
    }
    expect(seHistory[0]).toBeCloseTo(350, 6);
    expect(seHistory[seHistory.length - 1]).toBeLessThan(20);
  });

  test('isolates zero-match newcomers from settled ratings', () => {
    const basePairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 25, wt: 0, split: 20, tl: 0, ll: 15},
    ];
    const twoAgent = ratings.computeLadderRatings(2, basePairs, {anchorIndex: 1});
    const fiveAgent = ratings.computeLadderRatings(5, basePairs, {anchorIndex: 1});
    expect(fiveAgent.elo[0]).toBeCloseTo(twoAgent.elo[0], 8);
    expect(fiveAgent.eloStd[0]).toBeCloseTo(twoAgent.eloStd[0], 5);
    for (const newcomer of [2, 3, 4]) {
      expect(fiveAgent.eloStd[newcomer]).toBeCloseTo(350, 5);
    }
  });

  test('keeps zero-match newcomers at 1500 Elo on anchored ladders', () => {
    const pairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 5, wt: 0, split: 10, tl: 0, ll: 25},
    ];
    for (const anchorIndex of [0, 1]) {
      const res = ratings.computeLadderRatings(4, pairs, {anchorIndex});
      expect(res.elo[anchorIndex]).toBeCloseTo(1500, 8);
      for (const newcomer of [2, 3]) {
        expect(res.theta[newcomer]).toBeCloseTo(0, 10);
        expect(res.elo[newcomer]).toBeCloseTo(1500, 10);
        expect(res.eloStd[newcomer]).toBeCloseTo(350, 5);
        expect(res.ci95[newcomer]).toBeCloseTo(1.96 * 350, 5);
        expect(res.gxe[newcomer]).toBeCloseTo(50, 8);
        expect(ratings.computeLOS(res.theta, res.covariance, 4, newcomer, anchorIndex))
          .toBeCloseTo(0.5, 10);
      }
    }
  });

  test('recovers ground-truth skills with calibrated 95% CIs in a 10-agent league', () => {
    const rng = mulberry32(0x5eed1234);
    const M = 10;
    const anchorIdx = 5;
    const trueTheta = new Float64Array([1.8, 1.35, 0.95, 0.55, 0.2, 0.0, -0.25, -0.6, -1.05, -1.6]);
    const sigmaTau = 0.6;
    const tieKappa = 0.05;
    const matchesPerPair = 30;
    const pairs: ratings.PairMatchCounts[] = [];

    for (let i = 0; i < M; i++) {
      for (let j = i + 1; j < M; j++) {
        const d = trueTheta[i] - trueTheta[j];
        const m = ratings.matchCategoryMoments(d, sigmaTau, tieKappa);

        let ww = 0;
        let wt = 0;
        let split = 0;
        let tl = 0;
        let ll = 0;
        for (let k = 0; k < matchesPerPair; k++) {
          const u = rng();
          if (u < m.pWW) ww++;
          else if (u < m.pWW + m.pWT) wt++;
          else if (u < m.pWW + m.pWT + m.pSplit) split++;
          else if (u < m.pWW + m.pWT + m.pSplit + m.pTL) tl++;
          else ll++;
        }
        pairs.push({i, j, ww, wt, split, tl, ll});
      }
    }

    const unanchored = ratings.computeLadderRatings(M, pairs);
    const anchored = ratings.computeLadderRatings(M, pairs, {anchorIndex: anchorIdx});
    expect(anchored.elo[anchorIdx]).toBeCloseTo(1500, 8);

    let trueMean = 0;
    for (const t of trueTheta) trueMean += t;
    trueMean /= M;

    let covered = 0;
    let sumSqErr = 0;
    for (let i = 0; i < M; i++) {
      const trueCenteredElo = 1500 + ratings.ELO_SCALE * (trueTheta[i] - trueMean);
      const err = unanchored.elo[i] - trueCenteredElo;
      sumSqErr += err * err;
      if (
        trueCenteredElo >= unanchored.elo[i] - unanchored.ci95[i] &&
        trueCenteredElo <= unanchored.elo[i] + unanchored.ci95[i]
      ) {
        covered++;
      }
      expect(unanchored.eloStd[i]).toBeLessThan(25);
    }
    const rmse = Math.sqrt(sumSqErr / M);
    expect(rmse).toBeLessThan(25);
    expect(covered).toBeGreaterThanOrEqual(9);

    for (let i = 0; i < M - 1; i++) {
      expect(anchored.elo[i]).toBeGreaterThan(anchored.elo[i + 1]);
    }
  });

  test('compensates small-field mean-pinning shrinkage in marginal SE', () => {
    for (const K of [2, 3, 4]) {
      const pairs: ratings.PairMatchCounts[] = [];
      for (let i = 0; i < K; i++) {
        for (let j = i + 1; j < K; j++) {
          pairs.push({i, j, ww: 4, wt: 0, split: 6, tl: 0, ll: 4});
        }
      }
      const res = ratings.computeLadderRatings(K, pairs, {anchorIndex: 0});
      const pairVar =
        res.covariance[0 * K + 0] + res.covariance[1 * K + 1] - 2 * res.covariance[0 * K + 1];
      const pairSeElo = ratings.ELO_SCALE * Math.sqrt(pairVar);
      expect(Math.hypot(res.eloStd[0], res.eloStd[1])).toBeCloseTo(pairSeElo, 2);
    }
  });

  test('prevents low-match newcomers from inflating settled veterans marginal SE', () => {
    const basePairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 20, wt: 0, split: 20, tl: 0, ll: 20},
      {i: 0, j: 2, ww: 20, wt: 0, split: 20, tl: 0, ll: 20},
      {i: 0, j: 3, ww: 20, wt: 0, split: 20, tl: 0, ll: 20},
      {i: 1, j: 2, ww: 20, wt: 0, split: 20, tl: 0, ll: 20},
      {i: 1, j: 3, ww: 20, wt: 0, split: 20, tl: 0, ll: 20},
      {i: 2, j: 3, ww: 20, wt: 0, split: 20, tl: 0, ll: 20},
    ];
    const withoutNewcomer = ratings.computeLadderRatings(4, basePairs, {anchorIndex: 0});
    const withNewcomer = ratings.computeLadderRatings(
      5,
      [...basePairs, {i: 4, j: 0, ww: 3, wt: 0, split: 0, tl: 0, ll: 0}],
      {anchorIndex: 0}
    );
    for (let i = 0; i < 4; i++) {
      expect(Math.abs(withNewcomer.eloStd[i] - withoutNewcomer.eloStd[i])).toBeLessThan(0.5);
    }
    expect(withNewcomer.eloStd[4]).toBeGreaterThan(150);
  });
});

describe('normalCdf, LOS, expectedMatchScore, and rank bounds', () => {
  test('computes accurate normalCdf quantiles with antisymmetry', () => {
    expect(ratings.normalCdf(0)).toBeCloseTo(0.5, 8);
    expect(ratings.normalCdf(1.6448536)).toBeCloseTo(0.95, 6);
    expect(ratings.normalCdf(1.959964)).toBeCloseTo(0.975, 6);
    expect(ratings.normalCdf(3.0)).toBeCloseTo(0.9986501, 6);
    for (const z of [0.1, 0.75, 1.5, 2.4, 4.0]) {
      expect(ratings.normalCdf(z) + ratings.normalCdf(-z)).toBeCloseTo(1.0, 7);
    }
  });

  test('expectedMatchScore increases monotonically with antisymmetry', () => {
    for (const [sigmaTau, tieKappa] of [[0, 0], [0.8, 0.05], [1.6, 0.2]]) {
      expect(ratings.expectedMatchScore(0, sigmaTau, tieKappa)).toBeCloseTo(0.5, 10);
      let prev = ratings.expectedMatchScore(-3, sigmaTau, tieKappa);
      for (const d of [-1.5, -0.5, 0, 0.5, 1.5, 3.0]) {
        const cur = ratings.expectedMatchScore(d, sigmaTau, tieKappa);
        expect(cur).toBeGreaterThan(prev);
        expect(cur).toBeGreaterThan(0);
        expect(cur).toBeLessThan(1);
        expect(cur + ratings.expectedMatchScore(-d, sigmaTau, tieKappa)).toBeCloseTo(1.0, 10);
        prev = cur;
      }
    }
  });

  test('matchScoreVariance is symmetric in delta, shrinks with sigmaTau', () => {
    for (const [sigmaTau, tieKappa] of [[0, 0], [0.8, 0.05], [1.6, 0.2]]) {
      for (const d of [-1.5, -0.5, 0, 0.5, 1.5, 3.0]) {
        const vPos = ratings.matchScoreVariance(d, sigmaTau, tieKappa);
        const vNeg = ratings.matchScoreVariance(-d, sigmaTau, tieKappa);
        expect(vPos).toBeGreaterThan(0);
        expect(vPos).toBeCloseTo(vNeg, 10);
      }
    }
    let prevVar0 = ratings.matchScoreVariance(0, 0, 0);
    expect(prevVar0).toBeCloseTo(0.5, 10);
    for (const s of [0.5, 1.0, 1.5, 2.5]) {
      const curVar0 = ratings.matchScoreVariance(0, s, 0);
      expect(curVar0).toBeLessThan(prevVar0);
      expect(curVar0).toBeGreaterThan(0);
      prevVar0 = curVar0;
    }
    expect(ratings.ELO_SCALE).toBeCloseTo(173.71779276, 6);
    expect(ratings.GXE_C).toBeCloseTo(1.00724e-5, 9);
    expect(ratings.GXE_PRIOR_ELO_STD).toBe(130);
  });

  test('keeps unplayed entrants at 350 Elo SE prior with neutral 50% GXE', () => {
    const res = ratings.computeLadderRatings(
      3,
      [{i: 0, j: 1, ww: 20, wt: 0, split: 10, tl: 0, ll: 5}],
      {anchorIndex: 1}
    );
    expect(res.elo[1]).toBeCloseTo(1500, 6);
    expect(res.eloStd[2]).toBeCloseTo(350, 5);
    expect(res.gxe[2]).toBeCloseTo(50, 6);
  });

  test('centers GXE on played field mean with RD 130', () => {
    const res = ratings.computeLadderRatings(
      3,
      [{i: 0, j: 1, ww: 20, wt: 0, split: 10, tl: 0, ll: 5}],
      {anchorIndex: 1}
    );
    const meanElo = (res.elo[0] + res.elo[1]) / 2;
    const denom0 = 400 * Math.sqrt(
      1 + ratings.GXE_C * (res.eloStd[0] * res.eloStd[0] + 130 * 130)
    );
    const denom1 = 400 * Math.sqrt(
      1 + ratings.GXE_C * (res.eloStd[1] * res.eloStd[1] + 130 * 130)
    );
    expect(res.gxe[0]).toBeCloseTo(
      100 / (1 + Math.pow(10, -(res.elo[0] - meanElo) / denom0)),
      8
    );
    expect(res.gxe[1]).toBeCloseTo(
      100 / (1 + Math.pow(10, -(res.elo[1] - meanElo) / denom1)),
      8
    );
    expect(res.gxe[0]).toBeGreaterThan(50);
    expect(res.gxe[1]).toBeLessThan(50);
    expect(res.gxe[0] + res.gxe[1]).toBeCloseTo(100, 8);
  });

  test('restricts GXE reference mean to played gxePoolIndices', () => {
    const withRetired = ratings.computeLadderRatings(
      3,
      [
        {i: 0, j: 1, ww: 15, wt: 0, split: 10, tl: 0, ll: 5},
        {i: 0, j: 2, ww: 25, wt: 0, split: 2, tl: 0, ll: 0},
      ],
      {anchorIndex: 1, gxePoolIndices: [0, 1]}
    );
    const activeMean = (withRetired.elo[0] + withRetired.elo[1]) / 2;
    const d0 = 400 * Math.sqrt(
      1 + ratings.GXE_C * (withRetired.eloStd[0] * withRetired.eloStd[0] + 130 * 130)
    );
    expect(withRetired.gxe[0]).toBeCloseTo(
      100 / (1 + Math.pow(10, -(withRetired.elo[0] - activeMean) / d0)),
      8
    );
  });

  test('falls back to all played entries when gxePoolIndices is empty', () => {
    const pairs = [
      {i: 0, j: 1, ww: 15, wt: 0, split: 10, tl: 0, ll: 5},
      {i: 0, j: 2, ww: 25, wt: 0, split: 2, tl: 0, ll: 0},
    ];
    const activeOnly = ratings.computeLadderRatings(
      3, pairs, {anchorIndex: 1, gxePoolIndices: [0, 1]}
    );
    const archivedFallback = ratings.computeLadderRatings(
      3, pairs, {anchorIndex: 1, gxePoolIndices: []}
    );
    expect(archivedFallback.gxe[0]).toBeGreaterThan(activeOnly.gxe[0]);
  });

  test('incorporates off-diagonal covariance in pairwise LOS', () => {
    const pairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 24, wt: 0, split: 10, tl: 0, ll: 6},
      {i: 2, j: 3, ww: 24, wt: 0, split: 10, tl: 0, ll: 6},
    ];
    const res = ratings.computeLadderRatings(4, pairs, {anchorIndex: 1});
    const losDirect = ratings.computeLOS(res.theta, res.covariance, 4, 0, 1);
    const losCross = ratings.computeLOS(res.theta, res.covariance, 4, 0, 3);
    expect(losDirect).toBeGreaterThan(losCross);
  });

  test('computes guaranteed 95% confidence rank intervals', () => {
    const theta = new Float64Array([2.0, 0.85, 0.84, 0.0]);
    const cov = new Float64Array(16);
    for (let i = 0; i < 4; i++) cov[i * 4 + i] = 0.01;
    const elo = new Float64Array(4);
    const ci95 = new Float64Array(4);
    for (let i = 0; i < 4; i++) {
      elo[i] = 1500 + ratings.ELO_SCALE * theta[i];
      ci95[i] = 1.96 * ratings.ELO_SCALE * 0.1;
    }

    const bounds = ratings.computeGuaranteedRankBounds(
      [0, 1, 2, 3],
      {theta, covariance: cov, elo, ci95}
    );
    expect([bounds.rankMin[0], bounds.rankMax[0]]).toEqual([1, 1]);
    expect([bounds.rankMin[1], bounds.rankMax[1]]).toEqual([2, 3]);
    expect([bounds.rankMin[2], bounds.rankMax[2]]).toEqual([2, 3]);
    expect([bounds.rankMin[3], bounds.rankMax[3]]).toEqual([4, 4]);
  });

  test('withholds guaranteed #1 bound when marginal CIs overlap despite high correlated LOS',
    () => {
      // Positive off-diagonal covariance makes Var(theta_0 - theta_1) tiny so LOS >= 0.95 while
      // individual marginal 95% intervals [elo - ci95, elo + ci95] still overlap.
      const theta = new Float64Array([0.2, 0.0]);
      const cov = new Float64Array([0.04, 0.038, 0.038, 0.04]);
      const elo = new Float64Array([1500 + ratings.ELO_SCALE * 0.2, 1500]);
      const ci95 = new Float64Array([
        1.96 * ratings.ELO_SCALE * 0.2,
        1.96 * ratings.ELO_SCALE * 0.2,
      ]);
      expect(ratings.computeLOS(theta, cov, 2, 0, 1)).toBeGreaterThan(0.95);
      expect(elo[1] + ci95[1]).toBeGreaterThan(elo[0] - ci95[0]);

      const bounds = ratings.computeGuaranteedRankBounds(
        [0, 1],
        {theta, covariance: cov, elo, ci95}
      );
      expect([bounds.rankMin[0], bounds.rankMax[0]]).toEqual([1, 2]);
      expect([bounds.rankMin[1], bounds.rankMax[1]]).toEqual([1, 2]);
    });
});

describe('streaks, Top-K reign clocks, and active matchmaker', () => {
  test('updates version consecutive win, loss, unbeaten, winless streaks in O(1)', () => {
    const streaks: ratings.StreakState = {
      currentWinStreak: 0,
      currentLossStreak: 0,
      maxWinStreak: 0,
      maxLossStreak: 0,
      currentUnbeatenStreak: 0,
      currentWinlessStreak: 0,
      maxUnbeatenStreak: 0,
      maxWinlessStreak: 0,
    };
    for (const o of ['W', 'W', 'W', 'T', 'L', 'L', 'W'] as const) {
      ratings.applyMatchOutcomeToStreaks(streaks, o);
    }
    expect(streaks).toEqual({
      currentWinStreak: 1,
      currentLossStreak: 0,
      maxWinStreak: 3,
      maxLossStreak: 2,
      currentUnbeatenStreak: 1,
      currentWinlessStreak: 0,
      maxUnbeatenStreak: 4,
      maxWinlessStreak: 3,
    });

    // Ties preserve unbeaten/winless runs and min(unbeaten, winless) tracks trailing ties.
    for (const o of ['T', 'W', 'T', 'T'] as const) {
      ratings.applyMatchOutcomeToStreaks(streaks, o);
    }
    expect(streaks).toEqual({
      currentWinStreak: 0,
      currentLossStreak: 0,
      maxWinStreak: 3,
      maxLossStreak: 2,
      currentUnbeatenStreak: 5,
      currentWinlessStreak: 2,
      maxUnbeatenStreak: 5,
      maxWinlessStreak: 3,
    });
  });

  test('updates signed pairwise streaks with symmetric unbeaten runs in O(1)', () => {
    const pair: ratings.PairwiseStreakState = {
      currentStreak: 0,
      lowMaxWinStreak: 0,
      highMaxWinStreak: 0,
      lowUnbeatenStreak: 0,
      highUnbeatenStreak: 0,
      lowMaxUnbeatenStreak: 0,
      highMaxUnbeatenStreak: 0,
    };
    for (const o of ['W', 'W', 'L', 'L', 'L', 'T', 'W'] as const) {
      ratings.applyPairwiseStreakUpdate(pair, o);
    }
    expect(pair).toEqual({
      currentStreak: 1,
      lowMaxWinStreak: 2,
      highMaxWinStreak: 3,
      lowUnbeatenStreak: 2,
      highUnbeatenStreak: 0,
      lowMaxUnbeatenStreak: 2,
      highMaxUnbeatenStreak: 4,
    });
  });

  test('tracks cumulative Top-K reign clocks across drop-out cycles', () => {
    let clk: ratings.TopKClock = {
      enteredAt: undefined,
      maxStreakSeconds: 0,
      totalSeconds: 0,
    };
    clk = ratings.advanceTopKClock(clk, true, {nowSeconds: 1000, deltaSeconds: 300});
    expect(clk).toEqual({enteredAt: 1000, maxStreakSeconds: 0, totalSeconds: 0});

    clk = ratings.advanceTopKClock(clk, true, {nowSeconds: 1600, deltaSeconds: 600});
    clk = ratings.advanceTopKClock(clk, true, {nowSeconds: 2500, deltaSeconds: 900});
    expect(clk).toEqual({enteredAt: 1000, maxStreakSeconds: 1500, totalSeconds: 1500});

    clk = ratings.advanceTopKClock(clk, false, {nowSeconds: 2800, deltaSeconds: 300});
    expect(clk).toEqual({enteredAt: undefined, maxStreakSeconds: 1800, totalSeconds: 1800});

    clk = ratings.advanceTopKClock(clk, false, {nowSeconds: 3500, deltaSeconds: 700});
    expect(clk).toEqual({enteredAt: undefined, maxStreakSeconds: 1800, totalSeconds: 1800});

    clk = ratings.advanceTopKClock(clk, true, {nowSeconds: 4000, deltaSeconds: 500});
    clk = ratings.advanceTopKClock(clk, true, {nowSeconds: 4500, deltaSeconds: 500});
    expect(clk).toEqual({enteredAt: 4000, maxStreakSeconds: 1800, totalSeconds: 2300});
  });

  test('credits full wall-clock Top-K reign across multi-day intervals', () => {
    let clk = ratings.advanceTopKClock(
      {maxStreakSeconds: 0, totalSeconds: 0},
      true,
      {nowSeconds: 1000, deltaSeconds: 0}
    );
    clk = ratings.advanceTopKClock(clk, true, {
      nowSeconds: 605_800,
      deltaSeconds: 604_800,
    });
    expect(clk.totalSeconds).toBe(604_800);
    expect(clk.maxStreakSeconds).toBe(604_800);
    expect(clk.enteredAt).toBe(1000);
  });

  test('preserves Top-K streak when entering inside a long idle gap', () => {
    // Previous match was at t=0; entrant became #1 via admin event at t=8000; next match at 10000.
    let clk = ratings.advanceTopKClock(
      {maxStreakSeconds: 0, totalSeconds: 0},
      true,
      {nowSeconds: 8000, deltaSeconds: 0, credit: false}
    );
    clk = ratings.advanceTopKClock(clk, true, {
      nowSeconds: 10_000,
      deltaSeconds: 10_000,
    });
    expect(clk.totalSeconds).toBe(2000);
    expect(clk.maxStreakSeconds).toBe(2000);
    expect(clk.enteredAt).toBe(8000);
  });

  test('preserves Top-K enteredAt across zero-credit recomputes before next match', () => {
    let clk = ratings.advanceTopKClock(
      {maxStreakSeconds: 0, totalSeconds: 0},
      true,
      {nowSeconds: 1000, deltaSeconds: 0}
    );
    // Zero-credit admin recompute mid-interval must not shift enteredAt forward.
    clk = ratings.advanceTopKClock(clk, true, {
      nowSeconds: 1500,
      deltaSeconds: 0,
      credit: false,
    });
    expect(clk).toEqual({enteredAt: 1000, maxStreakSeconds: 0, totalSeconds: 0});
    // Next match credits the full 1000s interval cleanly.
    clk = ratings.advanceTopKClock(clk, true, {
      nowSeconds: 2000,
      deltaSeconds: 1000,
    });
    expect(clk).toEqual({enteredAt: 1000, maxStreakSeconds: 1000, totalSeconds: 1000});
  });

  test('throws when no ladder meets minAgents', () => {
    expect(() =>
      ratings.selectNextArenaMatch(
        [{
          id: 'solo',
          activeAgentIndices: [0],
          agentIds: new Int32Array([1]),
          minAgents: 2,
          theta: new Float64Array([0]),
          sigma: new Float64Array([1]),
          agentMatches: new Int32Array([0]),
          pairMatches: new Int32Array([0]),
          lastMatchNumber: 0,
        }],
        0
      )).toThrow(/No ladder meets its minimum distinct active agents/);
  });

  test('prioritizes starved ladders before active-learning triage', () => {
    const ladders: ratings.LadderMatchState[] = [
      {
        id: 'rby',
        activeAgentIndices: [0, 1, 2],
        agentIds: new Int32Array([1, 2, 3, 4]),
        minAgents: 2,
        theta: new Float64Array([0.8, 0.75, 0.0, 0.8]),
        sigma: new Float64Array([0.1, 0.1, 1.8, 2.0]),
        agentMatches: new Int32Array([50, 50, 0, 0]),
        pairMatches: new Int32Array(16),
        lastMatchNumber: 10,
      },
      {
        id: 'sv',
        activeAgentIndices: [0, 1],
        agentIds: new Int32Array([1, 2]),
        minAgents: 2,
        theta: new Float64Array([0.2, 0.0]),
        sigma: new Float64Array([0.15, 0.15]),
        agentMatches: new Int32Array([30, 30]),
        pairMatches: new Int32Array([0, 30, 30, 0]),
        lastMatchNumber: 0,
      },
    ];
    expect(ratings.selectNextArenaMatch(ladders, 10).ladderId).toBe('sv');
  });

  test('excludes retired versions while damping saturated repeat pairings', () => {
    const pairMatches = new Int32Array(16);
    const ladders: ratings.LadderMatchState[] = [{
      id: 'rby',
      activeAgentIndices: [0, 1, 2], // index 3 is retired despite sigma = 2.0
      agentIds: new Int32Array([1, 2, 3, 4]),
      minAgents: 2,
      theta: new Float64Array([0.8, 0.75, 0.0, 0.8]),
      sigma: new Float64Array([0.1, 0.1, 1.8, 2.0]),
      agentMatches: new Int32Array([50, 50, 0, 0]),
      pairMatches,
      lastMatchNumber: 10,
    }];

    const triage = ratings.selectNextArenaMatch(ladders, 11);
    expect([triage.agentI, triage.agentJ]).toContain(2);
    expect([triage.agentI, triage.agentJ]).not.toContain(3);

    pairMatches[0 * 4 + 2] = 40;
    pairMatches[2 * 4 + 0] = 40;
    ladders[0].agentMatches[2] = 40;
    const damped = ratings.selectNextArenaMatch(ladders, 12);
    expect([damped.agentI, damped.agentJ].sort()).toEqual([1, 2]);
  });

  test('gates minAgents strictly on distinct active projects rather than version count', () => {
    expect(() =>
      ratings.selectNextArenaMatch(
        [
          {
            id: 'self-only',
            activeAgentIndices: [0, 1],
            agentIds: new Int32Array([7, 7]),
            minAgents: 2,
            theta: new Float64Array([0, 0]),
            sigma: new Float64Array([2, 2]),
            agentMatches: new Int32Array([0, 0]),
            pairMatches: new Int32Array(4),
            lastMatchNumber: 0,
          },
          {
            id: 'vgc-two-projects-four-versions',
            activeAgentIndices: [0, 1, 2, 3],
            agentIds: new Int32Array([1, 1, 2, 2]),
            minAgents: 4,
            theta: new Float64Array([0, 0, 0, 0]),
            sigma: new Float64Array([2, 2, 2, 2]),
            agentMatches: new Int32Array([0, 0, 0, 0]),
            pairMatches: new Int32Array(16),
            lastMatchNumber: 0,
          },
          {
            id: 'vgc-three-projects-four-versions',
            activeAgentIndices: [0, 1, 2, 3],
            agentIds: new Int32Array([1, 1, 2, 3]),
            minAgents: 4,
            theta: new Float64Array([0, 0, 0, 0]),
            sigma: new Float64Array([2, 2, 2, 2]),
            agentMatches: new Int32Array([0, 0, 0, 0]),
            pairMatches: new Int32Array(16),
            lastMatchNumber: 0,
          },
        ],
        1
      )).toThrow(/No ladder meets its minimum distinct active agents/);
  });

  test('schedules intra-project Champion vs Challenger calibration matches', () => {
    const mixedLadders: ratings.LadderMatchState[] = [
      {
        id: 'vgc-under-min',
        activeAgentIndices: [0, 1, 2],
        agentIds: new Int32Array([1, 2, 3]),
        minAgents: 4,
        theta: new Float64Array([0, 0, 0]),
        sigma: new Float64Array([2, 2, 2]),
        agentMatches: new Int32Array([0, 0, 0]),
        pairMatches: new Int32Array(9),
        lastMatchNumber: 0,
      },
      {
        id: 'rby-family',
        activeAgentIndices: [0, 1, 2],
        agentIds: new Int32Array([10, 10, 20]),
        minAgents: 2,
        theta: new Float64Array([1.2, 1.2, -1.0]),
        sigma: new Float64Array([0.2, 2.0, 0.2]),
        agentMatches: new Int32Array([30, 2, 30]),
        pairMatches: new Int32Array(9),
        lastMatchNumber: 0,
      },
    ];
    const familyChoice = ratings.selectNextArenaMatch(mixedLadders, 5);
    expect(familyChoice.ladderId).toBe('rby-family');
    expect([familyChoice.agentI, familyChoice.agentJ].sort()).toEqual([0, 1]);
  });

  test('steers zero-match newcomers against settled anchors instead of each other', () => {
    const ladders: ratings.LadderMatchState[] = [{
      id: 'sv',
      activeAgentIndices: [0, 1, 2, 3, 4, 5, 6],
      agentIds: new Int32Array([1, 2, 3, 4, 5, 6, 7]),
      minAgents: 2,
      theta: new Float64Array([1.2, 0.9, 0.6, 0.3, 0.0, 0.0, 0.0]),
      sigma: new Float64Array([0.12, 0.12, 0.12, 0.12, 0.12, 2.0, 2.0]),
      agentMatches: new Int32Array([40, 40, 40, 40, 40, 0, 0]),
      pairMatches: new Int32Array(49),
      lastMatchNumber: 0,
    }];
    const choice = ratings.selectNextArenaMatch(ladders, 1);
    expect([choice.agentI, choice.agentJ].sort()).not.toEqual([5, 6]);
  });

  test('prevents early starvation of 1-match entrants on small unsettled ladders', () => {
    const scale = ratings.ELO_SCALE;
    const pairMatches = new Int32Array(49);
    const setPair = (i: number, j: number, count: number) => {
      pairMatches[i * 7 + j] = count;
      pairMatches[j * 7 + i] = count;
    };
    setPair(0, 1, 5);
    setPair(0, 2, 4);
    setPair(1, 2, 3);
    setPair(0, 3, 2);
    setPair(1, 3, 2);
    setPair(0, 6, 1);
    const ladders: ratings.LadderMatchState[] = [{
      id: 'vgc',
      activeAgentIndices: [0, 1, 2, 3, 4, 5, 6],
      agentIds: new Int32Array([1, 2, 3, 4, 5, 6, 7]),
      minAgents: 4,
      theta: new Float64Array([
        (1680 - 1500) / scale,
        (1645 - 1500) / scale,
        (1610 - 1500) / scale,
        0,
        (1409 - 1500) / scale,
        (1398 - 1500) / scale,
        (1240 - 1500) / scale,
      ]),
      sigma: new Float64Array([
        87 / scale,
        93 / scale,
        93 / scale,
        0,
        131 / scale,
        128 / scale,
        214 / scale,
      ]),
      agentMatches: new Int32Array([14, 11, 8, 6, 3, 3, 1]),
      pairMatches,
      lastMatchNumber: 20,
    }];
    const choice = ratings.selectNextArenaMatch(ladders, 23);
    expect([choice.agentI, choice.agentJ]).toContain(6);
  });

  test('does not grant a repeat-match triage cliff when #1 settles before #2', () => {
    const pairMatches = new Int32Array(16);
    pairMatches[0 * 4 + 1] = 12;
    pairMatches[1 * 4 + 0] = 12;
    const beforeSettle: ratings.LadderMatchState = {
      id: 'vgc',
      activeAgentIndices: [0, 1, 2, 3],
      agentIds: new Int32Array([1, 2, 3, 4]),
      minAgents: 2,
      theta: new Float64Array([1.0, 0.9, 0.2, -0.5]),
      sigma: new Float64Array([0.37, 0.38, 0.50, 0.70]),
      agentMatches: new Int32Array([16, 14, 6, 3]),
      pairMatches,
      lastMatchNumber: 20,
    };
    const afterSettle: ratings.LadderMatchState = {
      ...beforeSettle,
      sigma: new Float64Array([0.35, 0.38, 0.50, 0.70]),
    };
    const pickBefore = ratings.selectNextArenaMatch([beforeSettle], 21);
    const pickAfter = ratings.selectNextArenaMatch([afterSettle], 21);
    expect([pickAfter.agentI, pickAfter.agentJ].sort()).not.toEqual([0, 1]);
    expect(pickAfter.priorityScore).toBeLessThanOrEqual(pickBefore.priorityScore + 1e-6);
  });

  test('damps triage bonus by repeat pair count for provisional Top-10 contenders', () => {
    const pairMatches = new Int32Array(16);
    pairMatches[0 * 4 + 2] = 6;
    pairMatches[2 * 4 + 0] = 6;
    const ladder: ratings.LadderMatchState = {
      id: 'vgc',
      activeAgentIndices: [0, 1, 2, 3],
      agentIds: new Int32Array([1, 2, 3, 4]),
      minAgents: 2,
      theta: new Float64Array([1.0, 1.0, 0.9, -0.5]),
      sigma: new Float64Array([0.25, 0.25, 0.50, 0.25]),
      agentMatches: new Int32Array([20, 20, 6, 20]),
      pairMatches,
      lastMatchNumber: 20,
    };
    const pick = ratings.selectNextArenaMatch([ladder], 21);
    expect([pick.agentI, pick.agentJ].sort()).toEqual([1, 2]);
  });

  test('preserves Top-K focus once low-tier entrants pass calibration floor', () => {
    const ladders: ratings.LadderMatchState[] = [{
      id: 'sv',
      activeAgentIndices: [0, 1, 2, 3, 4, 5],
      agentIds: new Int32Array([1, 2, 3, 4, 5, 6]),
      minAgents: 2,
      theta: new Float64Array([1.4, 1.35, 0.6, 0.1, -0.8, -0.85]),
      sigma: new Float64Array([0.22, 0.22, 0.22, 0.22, 0.22, 0.22]),
      agentMatches: new Int32Array([30, 30, 25, 25, 10, 10]),
      pairMatches: new Int32Array(36),
      lastMatchNumber: 50,
    }];
    const choice = ratings.selectNextArenaMatch(ladders, 51);
    expect([choice.agentI, choice.agentJ].sort()).toEqual([0, 1]);
  });

  test('does not starve a dominant provisional #1 on a small ladder', () => {
    const pairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 1, wt: 0, split: 7, tl: 0, ll: 3},
      {i: 0, j: 2, ww: 0, wt: 0, split: 0, tl: 0, ll: 1},
      {i: 1, j: 2, ww: 0, wt: 0, split: 1, tl: 0, ll: 2},
    ];
    const solved = ratings.computeLadderRatings(3, pairs, {anchorIndex: 0});
    const pairMatches = new Int32Array(9);
    const agentMatches = new Int32Array(3);
    for (const p of pairs) {
      const n = p.ww + p.wt + p.split + p.tl + p.ll;
      pairMatches[p.i * 3 + p.j] = n;
      pairMatches[p.j * 3 + p.i] = n;
      agentMatches[p.i] += n;
      agentMatches[p.j] += n;
    }
    const sigma = new Float64Array(3);
    for (let i = 0; i < 3; i++) sigma[i] = solved.eloStd[i] / ratings.ELO_SCALE;

    const pick = ratings.selectNextArenaMatch([{
      id: 'rby',
      activeAgentIndices: [0, 1, 2],
      agentIds: new Int32Array([1, 2, 3]),
      minAgents: 2,
      theta: solved.theta,
      sigma,
      covariance: solved.covariance,
      sigmaTau: solved.sigmaTau,
      tieKappa: solved.tieKappa,
      agentMatches,
      pairMatches,
      lastMatchNumber: 15,
    }], 16);
    expect([pick.agentI, pick.agentJ]).toContain(2);
  });

  test('uses correlated covariance to break isolated top-tier cliques', () => {
    // Top 3 (0, 1, 2) have played 29 matches inside their clique vs sparse bridges to 3..6
    const pairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 5, wt: 0, split: 5, tl: 0, ll: 3},
      {i: 0, j: 2, ww: 3, wt: 0, split: 5, tl: 0, ll: 1},
      {i: 1, j: 2, ww: 4, wt: 0, split: 2, tl: 0, ll: 1},
      {i: 4, j: 3, ww: 0, wt: 0, split: 3, tl: 0, ll: 1},
      {i: 5, j: 6, ww: 2, wt: 0, split: 2, tl: 0, ll: 0},
      {i: 3, j: 5, ww: 2, wt: 0, split: 1, tl: 0, ll: 0},
      {i: 3, j: 2, ww: 0, wt: 0, split: 2, tl: 0, ll: 1},
      {i: 4, j: 5, ww: 1, wt: 0, split: 1, tl: 0, ll: 0},
      {i: 4, j: 0, ww: 0, wt: 0, split: 0, tl: 0, ll: 1},
      {i: 4, j: 1, ww: 0, wt: 0, split: 0, tl: 0, ll: 1},
      {i: 4, j: 6, ww: 0, wt: 0, split: 1, tl: 0, ll: 0},
      {i: 4, j: 2, ww: 0, wt: 0, split: 0, tl: 0, ll: 1},
      {i: 0, j: 6, ww: 1, wt: 0, split: 0, tl: 0, ll: 0},
      {i: 1, j: 3, ww: 1, wt: 0, split: 0, tl: 0, ll: 0},
      {i: 3, j: 6, ww: 0, wt: 0, split: 1, tl: 0, ll: 0},
    ];
    const solved = ratings.computeLadderRatings(7, pairs, {anchorIndex: 4});
    const pairMatches = new Int32Array(49);
    const agentMatches = new Int32Array(7);
    for (const p of pairs) {
      const n = p.ww + p.wt + p.split + p.tl + p.ll;
      pairMatches[p.i * 7 + p.j] = n;
      pairMatches[p.j * 7 + p.i] = n;
      agentMatches[p.i] += n;
      agentMatches[p.j] += n;
    }
    const sigma = new Float64Array(7);
    for (let i = 0; i < 7; i++) sigma[i] = solved.eloStd[i] / ratings.ELO_SCALE;

    const pick = ratings.selectNextArenaMatch([{
      id: 'vgc',
      activeAgentIndices: [0, 1, 2, 3, 4, 5, 6],
      agentIds: new Int32Array([1, 2, 3, 4, 5, 6, 7]),
      minAgents: 4,
      theta: solved.theta,
      sigma,
      covariance: solved.covariance,
      sigmaTau: solved.sigmaTau,
      tieKappa: solved.tieKappa,
      agentMatches,
      pairMatches,
      lastMatchNumber: 52,
    }], 53);
    const topClique = new Set([0, 1, 2]);
    expect(topClique.has(pick.agentI) && topClique.has(pick.agentJ)).toBe(false);
  });

  test('avoids pairing two 0-match newcomers when a played active entrant exists', () => {
    // Entrant 0 has played; entrants 1 and 2 are both 0-match newcomers.
    const withPlayed = ratings.selectNextArenaMatch([{
      id: 'rby',
      activeAgentIndices: [0, 1, 2],
      agentIds: new Int32Array([1, 2, 3]),
      minAgents: 2,
      theta: new Float64Array([0, 0, 0]),
      sigma: new Float64Array([0.3, 2.0, 2.0]),
      agentMatches: new Int32Array([10, 0, 0]),
      pairMatches: new Int32Array(9),
      lastMatchNumber: 5,
    }], 6);
    expect([withPlayed.agentI, withPlayed.agentJ]).toContain(0);

    // When no active entrant has played yet, 0-match newcomers can pair with each other.
    const freshLadder = ratings.selectNextArenaMatch([{
      id: 'rby',
      activeAgentIndices: [0, 1],
      agentIds: new Int32Array([1, 2]),
      minAgents: 2,
      theta: new Float64Array([0, 0]),
      sigma: new Float64Array([2.0, 2.0]),
      agentMatches: new Int32Array([0, 0]),
      pairMatches: new Int32Array(4),
      lastMatchNumber: 0,
    }], 1);
    expect([freshLadder.agentI, freshLadder.agentJ].sort()).toEqual([0, 1]);
  });

  test('computeTournamentRatings solves single-game MAP while preserving unplayed priors', () => {
    expect(ratings.computeTournamentRatings(0, []).elo).toHaveLength(0);

    const games: ratings.TournamentGameInput[] = [
      {i: 0, j: 1, outcome: 'W'},
      {i: 0, j: 1, outcome: 'W'},
      {i: 1, j: 0, outcome: 'L'},
      {i: 0, j: 2, outcome: 'W'},
      {i: 2, j: 0, outcome: 'T'},
      {i: 1, j: 2, outcome: 'W'},
    ];
    const res = ratings.computeTournamentRatings(4, games);
    expect(res.elo[0]).toBeGreaterThan(res.elo[1]);
    expect(res.elo[1]).toBeGreaterThan(res.elo[2]);
    expect(res.elo[3]).toBeCloseTo(1500, 6);
    expect(res.eloStd[3]).toBeCloseTo(350, 4);
  });

  test('computeTournamentRatings is invariant to game order or seat reversal', () => {
    const games: ratings.TournamentGameInput[] = [
      {i: 0, j: 1, outcome: 'W'},
      {i: 0, j: 1, outcome: 'W'},
      {i: 1, j: 0, outcome: 'L'},
      {i: 0, j: 2, outcome: 'W'},
      {i: 2, j: 0, outcome: 'T'},
      {i: 1, j: 2, outcome: 'W'},
    ];
    const res = ratings.computeTournamentRatings(4, games);
    const reversed: ratings.TournamentGameInput[] = games.slice().reverse().map(g => ({
      i: g.j,
      j: g.i,
      outcome: g.outcome === 'W' ? 'L' : g.outcome === 'L' ? 'W' : 'T',
    }));
    const revRes = ratings.computeTournamentRatings(4, reversed);
    for (let k = 0; k < 4; k++) {
      expect(revRes.elo[k]).toBeCloseTo(res.elo[k], 8);
      expect(revRes.eloStd[k]).toBeCloseTo(res.eloStd[k], 8);
    }
  });

  test('computes Kendall tau rank correlation across concordant or discordant rankings', () => {
    expect(simulate.computeKendallTau([1, 2, 3, 4], [10, 20, 30, 40])).toBeCloseTo(1, 8);
    expect(simulate.computeKendallTau([1, 2, 3, 4], [40, 30, 20, 10])).toBeCloseTo(-1, 8);
    expect(simulate.computeKendallTau([1], [1])).toBe(1);
  });

  test('reproduces identical matchmaking simulation trajectories for a fixed seed', () => {
    const a = simulate.runMatchmakingSimulation({
      numLadders: 2,
      agentsPerLadder: 5,
      totalMatches: 40,
      exploit: 0.45,
      seed: 42,
    });
    const b = simulate.runMatchmakingSimulation({
      numLadders: 2,
      agentsPerLadder: 5,
      totalMatches: 40,
      exploit: 0.45,
      seed: 42,
    });
    expect(a).toEqual(b);
    expect(a.kendallTau).toBeGreaterThan(0.5);
    expect(a.minAgentMatches).toBeGreaterThan(0);
  });

  test('sweeps matchmaking parameter grids across multiple seeds', () => {
    const summaries = simulate.sweepMatchmakingParameters({
      numLadders: 2,
      agentsPerLadder: 5,
      totalMatches: 30,
      exploits: [0, 0.75],
      agingRates: [0.5],
      maxWaitCyclesList: [4],
      seeds: [1, 2],
    });
    expect(summaries).toHaveLength(2);
    expect(summaries[0].exploit).toBe(0);
    expect(summaries[1].exploit).toBe(0.75);
    expect(summaries[1].topContenderMatchShare).toBeGreaterThanOrEqual(
      summaries[0].topContenderMatchShare
    );
  });

  test('computeGuaranteedRankBounds is invariant to unsorted repIndices order', () => {
    const res = ratings.computeLadderRatings(3, [
      {i: 0, j: 1, ww: 30, wt: 0, split: 5, tl: 0, ll: 0},
      {i: 0, j: 2, ww: 35, wt: 0, split: 0, tl: 0, ll: 0},
      {i: 1, j: 2, ww: 30, wt: 0, split: 5, tl: 0, ll: 0},
    ]);
    const sorted = ratings.computeGuaranteedRankBounds([0, 1, 2], res);
    const reversed = ratings.computeGuaranteedRankBounds([2, 1, 0], res);
    expect([...reversed.rankMin].reverse()).toEqual([...sorted.rankMin]);
    expect([...reversed.rankMax].reverse()).toEqual([...sorted.rankMax]);
  });

  test('computeLadderRatings ignores self-pairs on single-entry ladders', () => {
    const solo = ratings.computeLadderRatings(1, [
      {i: 0, j: 0, ww: 5, wt: 0, split: 0, tl: 0, ll: 0},
    ]);
    expect(solo.elo[0]).toBe(1500);
    expect(Number.isFinite(solo.eloStd[0])).toBe(true);
    expect(solo.eloStd[0]).toBeCloseTo(350, 4);
    expect(solo.sigmaTau).toBe(0);
    expect(solo.tieKappa).toBe(0);
  });

  const buildNewcomerState = (): ratings.LadderMatchState => ({
    id: 'rby',
    activeAgentIndices: [0, 1, 2],
    agentIds: new Int32Array([1, 2, 3]),
    minAgents: 2,
    theta: new Float64Array([0.5, 0.0, -0.2]),
    sigma: new Float64Array([0.3, 1.8, 1.8]),
    agentMatches: new Int32Array([8, 0, 0]),
    pairMatches: new Int32Array(9),
    residencyMultipliers: new Float64Array([
      1.00, 1.15, 1.05,
      1.15, 1.00, 1.05,
      1.05, 1.05, 1.00,
    ]),
    lastMatchNumber: 4,
  });

  test('evaluateLadderMatchmaking guards 0-match newcomer pairs once any entrant played', () => {
    const ev = ratings.evaluateLadderMatchmaking(buildNewcomerState(), 0.45);
    expect(ev.pairs).toHaveLength(3);
    const newcomerPair = ev.pairs.find(p => p.agentI === 1 && p.agentJ === 2)!;
    expect(newcomerPair.guarded).toBe(true);
    expect(newcomerPair.score).toBe(0);
  });

  test('evaluateLadderMatchmaking allows 0-match pairs when no active entrant has played', () => {
    const state = buildNewcomerState();
    state.agentMatches.fill(0);
    const ev = ratings.evaluateLadderMatchmaking(state, 0.45);
    expect(ev.pairs.every(p => !p.guarded)).toBe(true);
    expect(ev.pairs[0].score).toBeGreaterThan(0);
  });

  test('evaluateLadderMatchmaking multiplies info, focus, repeat, residency into score', () => {
    const ev = ratings.evaluateLadderMatchmaking(buildNewcomerState(), 0.45);
    const best = ev.pairs.find(p => !p.guarded)!;
    expect(best.score).toBeCloseTo(best.info * best.focus * best.repeat * best.residency, 10);
  });

  test('selectNextArenaMatch propagates cross-ladder aging breakdown onto chosen pair', () => {
    const state = buildNewcomerState();
    const best = ratings.evaluateLadderMatchmaking(state, 0.45).pairs.find(p => !p.guarded)!;
    const choice = ratings.selectNextArenaMatch([state], 6, 0.45, 0.5, 4);
    expect(choice.breakdown.aging).toBeCloseTo(1 + 0.5 * (2 / 1), 10);
    expect(choice.breakdown.score).toBeCloseTo(best.score * choice.breakdown.aging, 10);
    expect(choice.breakdown.residency).toBeCloseTo(best.residency, 10);
  });

  test('projectExpectedMatchQueue rolls out 10 steps with expected-Fisher updates', () => {
    const pairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 2, wt: 0, split: 2, tl: 0, ll: 1},
      {i: 1, j: 2, ww: 2, wt: 0, split: 1, tl: 0, ll: 1},
      {i: 0, j: 2, ww: 3, wt: 0, split: 1, tl: 0, ll: 0},
    ];
    const solved = ratings.computeLadderRatings(4, pairs, {anchorIndex: 0});
    const pairMatches = new Int32Array(16);
    const agentMatches = new Int32Array(4);
    for (const p of pairs) {
      const n = p.ww + p.wt + p.split + p.tl + p.ll;
      pairMatches[p.i * 4 + p.j] = n;
      pairMatches[p.j * 4 + p.i] = n;
      agentMatches[p.i] += n;
      agentMatches[p.j] += n;
    }
    const sigma = new Float64Array(4);
    for (let i = 0; i < 4; i++) sigma[i] = solved.eloStd[i] / ratings.ELO_SCALE;
    const state: ratings.LadderMatchState = {
      id: 'vgc',
      activeAgentIndices: [0, 1, 2, 3],
      agentIds: new Int32Array([1, 2, 3, 4]),
      minAgents: 4,
      theta: solved.theta,
      sigma,
      covariance: solved.covariance,
      degree: solved.degree,
      sigmaTau: solved.sigmaTau,
      tieKappa: solved.tieKappa,
      agentMatches,
      pairMatches,
      lastMatchNumber: 10,
    };
    const steps = ratings.projectExpectedMatchQueue([state], 11, 10, 0.45, 0.5, 4);
    expect(steps).toHaveLength(10);
    expect(steps[0].ladderId).toBe('vgc');
    expect(steps[0].breakdown.score).toBeGreaterThan(0);
    expect(steps[9].breakdown.score).toBeGreaterThan(0);
    expect([steps[0].agentI, steps[0].agentJ]).toContain(3);
    const distinctPairs = new Set(steps.map(s => `${s.agentI}-${s.agentJ}`));
    expect(distinctPairs.size).toBeGreaterThanOrEqual(3);
  });

  test('projectExpectedMatchQueue matches direct Hessian re-inversion on newcomer entry', () => {
    const pairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 3, wt: 0, split: 2, tl: 0, ll: 1},
      {i: 1, j: 2, ww: 2, wt: 0, split: 2, tl: 0, ll: 2},
      {i: 0, j: 2, ww: 4, wt: 0, split: 1, tl: 0, ll: 0},
    ];
    const M = 4;
    const solved = ratings.computeLadderRatings(M, pairs, {anchorIndex: 0});
    const pairMatches = new Int32Array(M * M);
    const agentMatches = new Int32Array(M);
    for (const p of pairs) {
      const n = p.ww + p.wt + p.split + p.tl + p.ll;
      pairMatches[p.i * M + p.j] = n;
      pairMatches[p.j * M + p.i] = n;
      agentMatches[p.i] += n;
      agentMatches[p.j] += n;
    }
    const sigma = new Float64Array(M);
    for (let i = 0; i < M; i++) sigma[i] = solved.eloStd[i] / ratings.ELO_SCALE;
    const state: ratings.LadderMatchState = {
      id: 'rby',
      activeAgentIndices: [0, 1, 2, 3],
      agentIds: new Int32Array([1, 2, 3, 4]),
      minAgents: 2,
      theta: solved.theta,
      sigma,
      covariance: solved.covariance,
      degree: solved.degree,
      sigmaTau: solved.sigmaTau,
      tieKappa: solved.tieKappa,
      agentMatches,
      pairMatches,
      lastMatchNumber: 15,
    };
    const steps = ratings.projectExpectedMatchQueue([state], 15, 2, 0.45, 0.5, 4);
    expect([steps[0].agentI, steps[0].agentJ]).toContain(3);

    // Direct 1-step Fisher precision update + gauge re-pin across all 4 now-played entrants.
    const step0 = steps[0];
    const priorSigma = 350 / ratings.ELO_SCALE;
    const priorPrec = 1 / (priorSigma * priorSigma);
    const H = new Float64Array(M * M);
    const deg = new Float64Array(M);
    for (let i = 0; i < M; i++) H[i * M + i] = priorPrec;
    for (const p of pairs) {
      const m = ratings.matchCategoryMoments(
        solved.theta[p.i] - solved.theta[p.j],
        solved.sigmaTau,
        solved.tieKappa
      );
      const w = p.ww * m.hWW + p.wt * m.hWT + p.split * m.hSplit + p.tl * m.hTL + p.ll * m.hLL;
      H[p.i * M + p.i] += w;
      H[p.j * M + p.j] += w;
      H[p.i * M + p.j] -= w;
      H[p.j * M + p.i] -= w;
      deg[p.i] += w;
      deg[p.j] += w;
    }
    const w0 = step0.breakdown.variance;
    H[step0.agentI * M + step0.agentI] += w0;
    H[step0.agentJ * M + step0.agentJ] += w0;
    H[step0.agentI * M + step0.agentJ] -= w0;
    H[step0.agentJ * M + step0.agentI] -= w0;
    deg[step0.agentI] += w0;
    deg[step0.agentJ] += w0;
    const gauge = 1e6 / (M * M);
    for (let i = 0; i < M; i++) {
      for (let j = 0; j < M; j++) H[i * M + j] += gauge;
    }
    // Invert 4x4 H via Gaussian elimination to cross-check Sherman-Morrison + gauge shift.
    const aug = Array.from({length: M}, (_, r) => [
      ...Array.from({length: M}, (__, c) => H[r * M + c]),
      ...Array.from({length: M}, (__, c) => (r === c ? 1 : 0)),
    ]);
    for (let col = 0; col < M; col++) {
      const piv = aug[col][col];
      for (let c = 0; c < 2 * M; c++) aug[col][c] /= piv;
      for (let r = 0; r < M; r++) {
        if (r === col) continue;
        const f = aug[r][col];
        for (let c = 0; c < 2 * M; c++) aug[r][c] -= f * aug[col][c];
      }
    }
    const directCov = new Float64Array(M * M);
    for (let r = 0; r < M; r++) {
      for (let c = 0; c < M; c++) directCov[r * M + c] = aug[r][M + c];
    }
    const s1 = steps[1];
    const directVar =
      directCov[s1.agentI * M + s1.agentI] +
      directCov[s1.agentJ * M + s1.agentJ] -
      2 * directCov[s1.agentI * M + s1.agentJ];
    expect(s1.breakdown.seDiffElo).toBeCloseTo(ratings.ELO_SCALE * Math.sqrt(directVar), 6);
  });

  test('projectExpectedMatchQueue prioritizes starved ladder at maxWaitCycles*K', () => {
    const mkState = (id: string, lastMatchNumber: number, sigmaVal: number) => ({
      id,
      activeAgentIndices: [0, 1],
      agentIds: new Int32Array([1, 2]),
      minAgents: 2,
      theta: new Float64Array([0, 0]),
      sigma: new Float64Array([sigmaVal, sigmaVal]),
      agentMatches: new Int32Array([4, 4]),
      pairMatches: new Int32Array([0, 4, 4, 0]),
      lastMatchNumber,
    });
    // K = 2, maxWaitCycles = 4 => starvation limit is 8. Ladder 'cold' has wait = 8.
    const hot = mkState('hot', 10, 1.5);
    const cold = mkState('cold', 2, 0.2);
    const steps = ratings.projectExpectedMatchQueue([hot, cold], 10, 2, 0.45, 0.5, 4);
    expect(steps[0].ladderId).toBe('cold');
    expect(steps[1].ladderId).toBe('hot');
  });

  test('projectExpectedMatchQueue keeps positive variances without input covariance', () => {
    // Two played veterans plus two unplayed newcomers, with no precomputed covariance matrix.
    // Subtracting gaugeShift from diagonal sigma^2 would drive played diagonals negative and
    // collapse seDiffElo between a played veteran and an unplayed newcomer.
    const state: ratings.LadderMatchState = {
      id: 'diag-only',
      activeAgentIndices: [0, 1, 2, 3],
      agentIds: new Int32Array([1, 2, 3, 4]),
      minAgents: 2,
      theta: new Float64Array([0.5, -0.5, 0, 0]),
      sigma: new Float64Array([0.2, 0.2, 1.0, 1.0]),
      agentMatches: new Int32Array([20, 20, 0, 0]),
      pairMatches: new Int32Array([
        0, 20, 0, 0,
        20, 0, 0, 0,
        0, 0, 0, 0,
        0, 0, 0, 0,
      ]),
      lastMatchNumber: 20,
    };
    const steps = ratings.projectExpectedMatchQueue([state], 20, 4);
    expect(steps).toHaveLength(4);
    for (const s of steps) {
      expect(s.breakdown.seDiffElo).toBeGreaterThan(10);
      expect(s.breakdown.info).toBeGreaterThan(0);
    }
    // Step 1 pairs the second 0-match newcomer (sigma = 1.0 = ~173.7 Elo) against a played veteran.
    expect(steps[1].breakdown.seDiffElo).toBeGreaterThan(150);
  });

  test('estimateMatchInfoPerMatch returns prior at 0 matches', () => {
    expect(ratings.estimateMatchInfoPerMatch(0, 350)).toBeCloseTo(ratings.MATCH_INFO_PRIOR, 10);
  });

  test('estimateMatchInfoPerMatch converges to empirical Fisher info by 25 matches', () => {
    const est = ratings.estimateMatchInfoPerMatch(25, 30);
    expect(est).toBeCloseTo((1 / 900 - 1 / (350 * 350)) / 25, 4);
  });

  test('projectMatchesForCi95 increases monotonically for tighter CI targets', () => {
    const info = ratings.estimateMatchInfoPerMatch(10, 48);
    const to59 = ratings.projectMatchesForCi95(10, 48, info, 59);
    const to40 = ratings.projectMatchesForCi95(10, 48, info, 40);
    const to20 = ratings.projectMatchesForCi95(10, 48, info, 20);
    expect(to59).toBeGreaterThan(0);
    expect(to40).toBeGreaterThan(to59);
    expect(to20).toBeGreaterThan(to40);
  });

  test('projectMatchesForCi95 returns 0 once current CI is within target', () => {
    const info = ratings.estimateMatchInfoPerMatch(50, 18);
    expect(ratings.projectMatchesForCi95(50, 18, info, 40)).toBe(0);
  });

  test('projectEloPrecision includes Ranked ETA for provisional entries', () => {
    const now = 1_762_800_000;
    const proj = ratings.projectEloPrecision({
      matches: 10,
      se: 45,
      matchesPerDay: 5,
      nowSeconds: now,
    });
    expect(proj.ci95).toBe(Math.round(1.96 * 45));
    expect(proj.ranked).toBe(false);
    expect(proj.rankedMatchesNeeded).toBeGreaterThan(0);
    expect(proj.rankedAt).toBe(now + Math.round((proj.rankedMatchesNeeded / 5) * 86400));
    expect(proj.targets.map(t => t.ci95)).toEqual([59, 40, 30, 20]);
  });

  test('projectEloPrecision omits Ranked row once entry is ranked', () => {
    const now = 1_762_800_000;
    const ranked = ratings.projectEloPrecision({
      matches: 40,
      se: 22,
      rankedAt: now - 3600,
      matchesPerDay: 4,
      nowSeconds: now,
    });
    expect(ranked.ranked).toBe(true);
    expect(ranked.rankedMatchesNeeded).toBe(0);
    expect(ranked.targets.map(t => t.ci95)).toEqual([40, 30, 20]);
    expect(ranked.targets[0].matchesNeeded).toBeGreaterThan(0);
  });

  test('projectEloPrecision uses exact RANKED_MAX_SE for Ranked target row', () => {
    const proj = ratings.projectEloPrecision({
      matches: 30,
      se: 30.05,
      matchesPerDay: 2,
      nowSeconds: 1_762_800_000,
    });
    expect(proj.ranked).toBe(false);
    expect(proj.rankedMatchesNeeded).toBeGreaterThan(0);
    expect(proj.targets[0].targetSe).toBe(ratings.RANKED_MAX_SE);
    expect(proj.targets[0].matchesNeeded).toBe(proj.rankedMatchesNeeded);
  });

  test('estimateMatchInfoPerMatch falls back to prior on non-finite inputs', () => {
    expect(ratings.estimateMatchInfoPerMatch(Number.NaN, 30)).toBe(ratings.MATCH_INFO_PRIOR);
    expect(ratings.estimateMatchInfoPerMatch(10, Number.NaN)).toBe(ratings.MATCH_INFO_PRIOR);
    expect(ratings.projectMatchesForCi95(10, Number.NaN, 1e-4, 40)).toBe(0);
  });

  test('exactSlotP1PValue computes exact two-sided McNemar sign-test probabilities', () => {
    expect(ratings.exactSlotP1PValue(0, 0)).toBeUndefined();
    expect(ratings.exactSlotP1PValue(10, 10)).toBe(1);
    expect(ratings.exactSlotP1PValue(1, 0)).toBeCloseTo(1, 12);
    expect(ratings.exactSlotP1PValue(2, 0)).toBeCloseTo(0.5, 12);
    expect(ratings.exactSlotP1PValue(10, 0)).toBeCloseTo(2 / 1024, 12);
    expect(ratings.exactSlotP1PValue(0, 10)).toBeCloseTo(2 / 1024, 12);
    expect(ratings.exactSlotP1PValue(220, 163)).toBeCloseTo(0.00416, 4);
    expect(ratings.exactSlotP1PValue(50_000, 50_000)).toBe(1);
    const largeP = ratings.exactSlotP1PValue(50_500, 49_500);
    expect(largeP).toBeDefined();
    expect(largeP!).toBeGreaterThan(0);
    expect(largeP!).toBeLessThan(0.01);
  });

  test('computeSlotP1Stats handles zero matches, pure sweeps, and skewed splits', () => {
    expect(ratings.computeSlotP1Stats(undefined)).toBeUndefined();
    expect(ratings.computeSlotP1Stats({matches: 0, score: 0, wl: 0, lw: 0})).toBeUndefined();

    const sweepsOnly = ratings.computeSlotP1Stats({matches: 10, score: 10, wl: 0, lw: 0})!;
    expect(sweepsOnly.winPercent).toBeCloseTo(50, 10);
    expect(sweepsOnly.pValue).toBeUndefined();

    const skewed = ratings.computeSlotP1Stats({matches: 20, score: 30, wl: 10, lw: 0})!;
    expect(skewed.winPercent).toBeCloseTo(75, 10);
    expect(skewed.pValue).toBeCloseTo(2 / 1024, 12);
  });

  test('projectArenaEloPrecision converges top-ranked entrants faster than bottom-ranked', () => {
    const now = 1_762_800_000;
    const agents: ratings.PrecisionRolloutAgent[] = [];
    for (let i = 0; i < 12; i++) {
      agents.push({
        versionId: i + 1,
        agentId: i + 1,
        elo: 1800 - i * 55,
        se: 28,
        matches: 40,
        rankedAt: now - 86400,
      });
    }
    const pairMatches: Array<{i: number; j: number; matches: number}> = [];
    for (let i = 0; i < agents.length; i++) {
      for (let j = i + 1; j < agents.length; j++) {
        pairMatches.push({i, j, matches: 3});
      }
    }
    const projected = ratings.projectArenaPrecisionReport({
      ladders: [{
        id: 'rby',
        status: 'active',
        minAgents: 2,
        lastMatchNumber: 100,
        secondsPerMatch: 3600,
        agents,
        pairMatches,
      }],
      globalMatchCount: 100,
      nowSeconds: now,
    }).versions;
    const byVer = projected.get('rby')!;
    const top = byVer.get(1)!;
    const bottom = byVer.get(12)!;
    const top30 = top.targets.find(t => t.ci95 === 30)!;
    const bot30 = bottom.targets.find(t => t.ci95 === 30)!;
    expect(top30.estimatedDays).toBeDefined();
    expect(bot30.estimatedDays).toBeDefined();
    expect(top30.estimatedDays!).toBeLessThan(bot30.estimatedDays! * 0.7);
    expect(top.matchesPerDay!).toBeGreaterThan(bottom.matchesPerDay! * 1.4);
  });

  test('projectArenaEloPrecision captures newcomer burst before post-burst slowdown', () => {
    const now = 1_762_800_000;
    const agents: ratings.PrecisionRolloutAgent[] = [];
    for (let i = 0; i < 10; i++) {
      agents.push({
        versionId: i + 1,
        agentId: i + 1,
        elo: 1750 - i * 50,
        se: 22,
        matches: 80,
        rankedAt: now - 7 * 86400,
      });
    }
    // Bottom-ranked newcomer: huge initial σ (high UCB rank) that collapses after ranking.
    agents.push({
      versionId: 11,
      agentId: 11,
      elo: 1250,
      se: 350,
      matches: 0,
    });
    const projected = ratings.projectArenaPrecisionReport({
      ladders: [{
        id: 'adv',
        status: 'active',
        minAgents: 2,
        lastMatchNumber: 200,
        secondsPerMatch: 1800,
        agents,
        pairMatches: [],
      }],
      globalMatchCount: 200,
      nowSeconds: now,
    }).versions;
    const newcomer = projected.get('adv')!.get(11)!;
    expect(newcomer.ranked).toBe(false);
    expect(newcomer.rankedMatchesNeeded).toBeGreaterThan(25);
    expect(newcomer.rankedDays).toBeDefined();
    expect(newcomer.tailMatchesPerDay).toBeDefined();
    // Initial burst rate exceeds post-burst tail rate once its UCB rank collapses, and early
    // burst points on the curve arrive far faster than the post-burst tail.
    expect(newcomer.matchesPerDay!).toBeGreaterThan(newcomer.tailMatchesPerDay!);
    expect(newcomer.curve?.length).toBeGreaterThan(2);
    const earlyPt = newcomer.curve![1];
    expect(earlyPt.matchesNeeded / earlyPt.estimatedDays!).toBeGreaterThan(
      newcomer.tailMatchesPerDay! * 2
    );

    const midEval = ratings.evaluatePrecisionCurve(newcomer, 35, now);
    const deepEval = ratings.evaluatePrecisionCurve(newcomer, 10, now);
    expect(midEval.matchesNeeded).toBeGreaterThan(0);
    expect(deepEval.matchesNeeded).toBeGreaterThan(midEval.matchesNeeded);
    expect(deepEval.estimatedAt!).toBeGreaterThan(midEval.estimatedAt!);
  });

  test('projectArenaEloPrecision surges capacity to ladder with newcomer under aging', () => {
    const now = 1_762_800_000;
    const rankedField = (baseId: number): ratings.PrecisionRolloutAgent[] => [
      {versionId: baseId, agentId: baseId, elo: 1600, se: 20, matches: 100, rankedAt: now - 86400},
      {
        versionId: baseId + 1,
        agentId: baseId + 1,
        elo: 1500,
        se: 20,
        matches: 100,
        rankedAt: now - 86400,
      },
      {
        versionId: baseId + 2,
        agentId: baseId + 2,
        elo: 1400,
        se: 20,
        matches: 100,
        rankedAt: now - 86400,
      },
    ];
    const rbyAgents = [
      ...rankedField(1),
      {versionId: 4, agentId: 4, elo: 1550, se: 350, matches: 0},
    ];
    const svAgents = rankedField(10);
    const projected = ratings.projectArenaPrecisionReport({
      ladders: [
        {
          id: 'rby',
          status: 'active',
          minAgents: 2,
          lastMatchNumber: 50,
          secondsPerMatch: 3600,
          agents: rbyAgents,
          pairMatches: [],
        },
        {
          id: 'sv',
          status: 'active',
          minAgents: 2,
          lastMatchNumber: 50,
          secondsPerMatch: 3600,
          agents: svAgents,
          pairMatches: [],
        },
      ],
      globalMatchCount: 50,
      nowSeconds: now,
    }).versions;
    const newcomer = projected.get('rby')!.get(4)!;
    // With 24 matches/day arena-wide and cross-ladder surge, newcomer should rank well before
    // a naive 50/50 split would allow.
    expect(newcomer.rankedDays!).toBeLessThan(newcomer.rankedMatchesNeeded / 12);
    expect(projected.get('sv')!.get(10)!.matchesPerDay).toBeGreaterThan(0);
  });

  test('projectArenaEloPrecision continues settling ladders past ranked into normal play', () => {
    const now = 1_762_800_000;
    const projected = ratings.projectArenaPrecisionReport({
      ladders: [{
        id: 'vgc',
        status: 'settling',
        minAgents: 4,
        lastMatchNumber: 20,
        secondsPerMatch: 3600,
        agents: [
          {versionId: 1, agentId: 1, elo: 1600, se: 24, matches: 40, rankedAt: now - 86400},
          {versionId: 2, agentId: 2, elo: 1550, se: 35, matches: 20},
        ],
        pairMatches: [],
      }],
      globalMatchCount: 20,
      nowSeconds: now,
    }).versions;
    const rankedVet = projected.get('vgc')!.get(1)!;
    const provisional = projected.get('vgc')!.get(2)!;
    expect(provisional.rankedAt).toBeDefined();
    // Settling ladders no longer auto-archive once settled, so precision targets continue cleanly.
    const vet20 = rankedVet.targets.find(t => t.ci95 === 20)!;
    expect(vet20.matchesNeeded).toBeGreaterThan(0);
    expect(vet20.estimatedAt).toBeGreaterThan(now);
  });

  test('evaluatePrecisionCurve projects dates past settling until manual archive', () => {
    const now = 1_762_800_000;
    const projected = ratings.projectArenaPrecisionReport({
      ladders: [{
        id: 'vgc',
        status: 'settling',
        minAgents: 4,
        lastMatchNumber: 20,
        secondsPerMatch: 3600,
        agents: [
          {versionId: 1, agentId: 1, elo: 1600, se: 21, matches: 40, rankedAt: now - 86400},
          {versionId: 2, agentId: 2, elo: 1550, se: 40, matches: 15},
        ],
        pairMatches: [],
      }],
      globalMatchCount: 20,
      nowSeconds: now,
    }).versions;
    const rankedVet = projected.get('vgc')!.get(1)!;
    const provisional = projected.get('vgc')!.get(2)!;
    expect(rankedVet.matchesPerDay).toBeGreaterThan(0);
    const evalVet = ratings.evaluatePrecisionCurve(rankedVet, 20, now);
    expect(evalVet.matchesNeeded).toBeGreaterThan(0);
    expect(evalVet.estimatedAt).toBeGreaterThan(now);
    const evalProv = ratings.evaluatePrecisionCurve(provisional, 20, now);
    expect(evalProv.matchesNeeded).toBeGreaterThan(0);
    expect(evalProv.estimatedAt).toBeGreaterThan(now);
  });

  test('projectArenaEloPrecision ignores sub-day 1-match milestones for matchesPerDay', () => {
    const now = 1_762_800_000;
    const projected = ratings.projectArenaPrecisionReport({
      ladders: [{
        id: 'vgc',
        status: 'active',
        minAgents: 2,
        lastMatchNumber: 100,
        secondsPerMatch: 600,
        agents: [
          // Just 1 match away from ±40 (SE ~ 20.41): discrete wait phase must not spike ~/d.
          {versionId: 1, agentId: 1, elo: 1620, se: 20.5, matches: 140, rankedAt: now - 5 * 86400},
          {versionId: 2, agentId: 2, elo: 1610, se: 20.55, matches: 140, rankedAt: now - 5 * 86400},
          {versionId: 3, agentId: 3, elo: 1580, se: 20.6, matches: 140, rankedAt: now - 5 * 86400},
          {versionId: 4, agentId: 4, elo: 1550, se: 20.7, matches: 140, rankedAt: now - 5 * 86400},
          {versionId: 5, agentId: 5, elo: 1500, se: 21.0, matches: 140, rankedAt: now - 5 * 86400},
          {versionId: 6, agentId: 6, elo: 1480, se: 21.2, matches: 140, rankedAt: now - 5 * 86400},
        ],
        pairMatches: [],
      }],
      globalMatchCount: 100,
      nowSeconds: now,
    }).versions;
    const byVer = projected.get('vgc')!;
    const a1 = byVer.get(1)!;
    const a2 = byVer.get(2)!;
    // Ladder runs 144 matches/day (288 agent-matches/day across 6 entrants => ~48/d average).
    // Neither 1-match-away entrant should spike to 100+/d or collapse to <20/d.
    expect(a1.targets.find(t => t.ci95 === 40)!.matchesNeeded).toBeLessThan(10);
    expect(a1.matchesPerDay!).toBeGreaterThan(30);
    expect(a1.matchesPerDay!).toBeLessThan(80);
    expect(Math.abs(a1.matchesPerDay! - a2.matchesPerDay!) / a1.matchesPerDay!).toBeLessThan(0.25);
  });

  test('computeIndexedCovariance matches computeLadderRatings covariance at MAP Elo', () => {
    const pairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 12, wt: 1, split: 14, tl: 0, ll: 6},
      {i: 0, j: 2, ww: 15, wt: 0, split: 10, tl: 1, ll: 4},
      {i: 1, j: 2, ww: 8, wt: 0, split: 12, tl: 0, ll: 9},
      {i: 0, j: 3, ww: 4, wt: 0, split: 6, tl: 0, ll: 5},
    ];
    const solved = ratings.computeLadderRatings(4, pairs, {anchorIndex: 0});
    const entries = [0, 1, 2, 3].map(i => ({versionId: 10 + i, elo: solved.elo[i]}));
    const indexedPairs: ratings.IndexedPairAggregate[] = pairs.map(p => ({
      lowVersionId: 10 + p.i,
      highVersionId: 10 + p.j,
      ww: p.ww,
      wt: p.wt,
      split: p.split,
      tl: p.tl,
      ll: p.ll,
    }));
    const covRes = ratings.computeIndexedCovariance(entries, indexedPairs, {
      sigmaTau: solved.sigmaTau,
      tieKappa: solved.tieKappa,
    });
    for (let i = 0; i < solved.covariance.length; i++) {
      expect(covRes.covariance[i]).toBeCloseTo(solved.covariance[i], 10);
    }
    for (let i = 0; i < solved.degree.length; i++) {
      expect(covRes.degree[i]).toBeCloseTo(solved.degree[i], 10);
    }
  });

  test('projectArenaPrecisionReport keeps retired entries in covariance unscheduled', () => {
    const now = 1_762_800_000;
    const pairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 14, wt: 0, split: 20, tl: 0, ll: 10},
      {i: 0, j: 2, ww: 12, wt: 0, split: 18, tl: 0, ll: 14},
      {i: 1, j: 2, ww: 10, wt: 0, split: 22, tl: 0, ll: 12},
      // Retired version 3 played 15 matches in the historical graph.
      {i: 0, j: 3, ww: 4, wt: 0, split: 7, tl: 0, ll: 4},
    ];
    const solved = ratings.computeLadderRatings(4, pairs, {anchorIndex: 0});
    const report = ratings.projectArenaPrecisionReport({
      ladders: [{
        id: 'rby',
        status: 'active',
        minAgents: 2,
        lastMatchNumber: 150,
        secondsPerMatch: 600,
        sigmaTau: solved.sigmaTau,
        tieKappa: solved.tieKappa,
        covariance: solved.covariance,
        degree: solved.degree,
        agents: [
          {
            versionId: 1, agentId: 1, elo: solved.elo[0], se: solved.eloStd[0],
            matches: 103, rankedAt: now - 86400, isAnchor: true,
          },
          {
            versionId: 2, agentId: 2, elo: solved.elo[1], se: solved.eloStd[1],
            matches: 88, rankedAt: now - 86400,
          },
          {
            versionId: 3, agentId: 3, elo: solved.elo[2], se: solved.eloStd[2],
            matches: 88, rankedAt: now - 86400,
          },
          {
            versionId: 4, agentId: 4, elo: solved.elo[3], se: solved.eloStd[3],
            matches: 15, retired: true,
          },
        ],
        pairMatches: pairs.map(p => ({
          i: p.i, j: p.j, matches: p.ww + p.wt + p.split + p.tl + p.ll,
        })),
      }],
      globalMatchCount: 150,
      nowSeconds: now,
    });
    const byVer = report.versions.get('rby')!;
    expect(byVer.has(4)).toBe(false);
    expect(byVer.has(2)).toBe(true);
    expect(byVer.has(3)).toBe(true);
    const p2 = byVer.get(2)!;
    const t30 = p2.targets.find(t => t.ci95 === 30)!;
    expect(t30.matchesNeeded).toBeGreaterThan(0);
    expect(t30.estimatedDays).toBeGreaterThan(0);
  });

  test('projectArenaPrecisionReport unpins covariance gauge by Fisher degree', () => {
    const now = 1_762_800_000;
    const pairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 15, wt: 0, split: 20, tl: 0, ll: 15},
      {i: 0, j: 2, ww: 15, wt: 0, split: 20, tl: 0, ll: 15},
      {i: 1, j: 2, ww: 15, wt: 0, split: 20, tl: 0, ll: 15},
    ];
    // Vertex 3 has zero edges in the passed graph (e.g. matches were vs. a quarantined build).
    const solved = ratings.computeLadderRatings(4, pairs, {anchorIndex: 0});
    const run = (orphanMatches: number) => ratings.projectArenaPrecisionReport({
      ladders: [{
        id: 'rby',
        status: 'active',
        minAgents: 2,
        lastMatchNumber: 150,
        secondsPerMatch: 600,
        sigmaTau: solved.sigmaTau,
        tieKappa: solved.tieKappa,
        covariance: solved.covariance,
        degree: solved.degree,
        agents: [
          {
            versionId: 1, agentId: 1, elo: solved.elo[0], se: solved.eloStd[0],
            matches: 100, rankedAt: now - 86400, isAnchor: true,
          },
          {
            versionId: 2, agentId: 2, elo: solved.elo[1], se: solved.eloStd[1],
            matches: 100, rankedAt: now - 86400,
          },
          {
            versionId: 3, agentId: 3, elo: solved.elo[2], se: solved.eloStd[2],
            matches: 100, rankedAt: now - 86400,
          },
          {
            versionId: 4, agentId: 4, elo: solved.elo[3], se: solved.eloStd[3],
            matches: orphanMatches,
          },
        ],
        pairMatches: pairs.map(p => ({
          i: p.i, j: p.j, matches: p.ww + p.wt + p.split + p.tl + p.ll,
        })),
      }],
      globalMatchCount: 150,
      nowSeconds: now,
    }).versions.get('rby')!;

    const withZero = run(0);
    const withOrphan = run(5);
    expect(withOrphan.get(4)!.rankedMatchesNeeded).toBe(withZero.get(4)!.rankedMatchesNeeded);
    expect(withOrphan.get(4)!.curve![1].se).toBeCloseTo(withZero.get(4)!.curve![1].se, 8);
    expect(withOrphan.get(2)!.targets[0].matchesNeeded).toBe(
      withZero.get(2)!.targets[0].matchesNeeded
    );
  });

  test('projectArenaPrecisionReport records milestones crossed indirectly via covariance', () => {
    const now = 1_762_800_000;
    // Two tight pairs (0-1, 2-3) linked by a thin bridge (1-3) and 2 direct games (0-2):
    // entrants 0 and 2 start provisional (~30.57 SE). Match 1 pairs 0 vs 2; Match 2 pairs 2 vs 1,
    // indirectly pulling bystander 0 below SE <= 30 and completing settling on that same match.
    const pairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 60, wt: 0, split: 0, tl: 0, ll: 60},
      {i: 2, j: 3, ww: 60, wt: 0, split: 0, tl: 0, ll: 60},
      {i: 1, j: 3, ww: 15, wt: 0, split: 0, tl: 0, ll: 15},
      {i: 0, j: 2, ww: 1, wt: 0, split: 0, tl: 0, ll: 1},
    ];
    const solved = ratings.computeLadderRatings(4, pairs);
    expect(solved.eloStd[0]).toBeGreaterThan(ratings.RANKED_MAX_SE);
    expect(solved.eloStd[2]).toBeGreaterThan(ratings.RANKED_MAX_SE);

    const report = ratings.projectArenaPrecisionReport({
      ladders: [{
        id: 'settle-indirect',
        status: 'settling',
        minAgents: 2,
        lastMatchNumber: 50,
        secondsPerMatch: 600,
        sigmaTau: solved.sigmaTau,
        tieKappa: solved.tieKappa,
        covariance: solved.covariance,
        degree: solved.degree,
        agents: [0, 1, 2, 3].map(i => ({
          versionId: i + 1,
          agentId: i + 1,
          elo: solved.elo[i],
          se: solved.eloStd[i],
          matches: i === 0 || i === 2 ? 122 : 150,
          ...(i === 1 || i === 3 ? {rankedAt: now - 86400} : {}),
        })),
        pairMatches: pairs.map(p => ({i: p.i, j: p.j, matches: p.ww + p.ll})),
      }],
      globalMatchCount: 50,
      nowSeconds: now,
    });

    const settle = report.settling.get('settle-indirect')!;
    const v1 = report.versions.get('settle-indirect')!.get(1)!;
    const v3 = report.versions.get('settle-indirect')!.get(3)!;
    expect(settle.matchesRemaining).toBe(2);
    expect(settle.estimatedAt).toBe(now + 1200);
    // Bystander v1 played only match 1 (1 own match), then crossed Ranked on match 2 indirectly.
    expect(v1.rankedMatchesNeeded).toBe(1);
    expect(v1.rankedAt).toBe(settle.estimatedAt);
    expect(v3.rankedMatchesNeeded).toBe(2);
    expect(v3.rankedAt).toBe(settle.estimatedAt);
  });

  test('projectArenaEloPrecision scales ETA by per-version secondsPerMatch during bursts', () => {
    const now = 1_762_800_000;
    const run = (newcomerSeconds: number) => ratings.projectArenaPrecisionReport({
      ladders: [{
        id: 'rand',
        status: 'active',
        minAgents: 2,
        lastMatchNumber: 100,
        secondsPerMatch: 800,
        agents: [
          {
            versionId: 1, agentId: 1, elo: 1500, se: 24, matches: 80,
            rankedAt: now - 86400, isAnchor: true, secondsPerMatch: 800,
          },
          {
            versionId: 2, agentId: 2, elo: 1550, se: 24, matches: 80,
            rankedAt: now - 86400, secondsPerMatch: 800,
          },
          {
            versionId: 3, agentId: 3, elo: 1520, se: 65, matches: 10,
            secondsPerMatch: newcomerSeconds,
          },
        ],
        pairMatches: [],
      }],
      globalMatchCount: 100,
      nowSeconds: now,
    }).versions.get('rand')!.get(3)!;

    const slow = run(1400);
    const fast = run(400);
    expect(slow.rankedMatchesNeeded).toBe(fast.rankedMatchesNeeded);
    expect(slow.rankedDays!).toBeGreaterThan(fast.rankedDays! * 2.5);
  });

  test('expectedMatchScoreVariance tempers plug-in Fisher info under large uncertainty', () => {
    const vPlugZero = ratings.matchScoreVariance(0, 0.8, 0);
    const vMargZero = ratings.expectedMatchScoreVariance(0, 4.0, 0.8, 0);
    expect(vMargZero).toBeLessThan(vPlugZero);
    expect(ratings.expectedMatchScoreVariance(0, 1e-4, 0.8, 0)).toBeCloseTo(vPlugZero, 12);

    const vPlugExtreme = ratings.matchScoreVariance(3.0, 0.5, 0);
    const vMargExtreme = ratings.expectedMatchScoreVariance(3.0, 2.0, 0.5, 0);
    expect(vMargExtreme).toBeGreaterThan(vPlugExtreme);
  });

  test('projectArenaPrecisionReport marginalizes newcomer Fisher info', () => {
    const now = 1_762_800_000;
    const oppSe = 20;
    const newcomerSe = 350;
    const proj = ratings.projectArenaPrecisionReport({
      ladders: [{
        id: 'rby',
        status: 'active',
        minAgents: 2,
        lastMatchNumber: 50,
        secondsPerMatch: 600,
        agents: [
          {
            versionId: 1, agentId: 1, elo: 1500, se: oppSe, matches: 80,
            rankedAt: now - 86400, isAnchor: true,
          },
          {
            versionId: 2, agentId: 2, elo: 1500, se: oppSe, matches: 80,
            rankedAt: now - 86400,
          },
          {versionId: 3, agentId: 3, elo: 1500, se: newcomerSe, matches: 0},
        ],
        pairMatches: [],
      }],
      globalMatchCount: 50,
      nowSeconds: now,
    }).versions.get('rby')!.get(3)!;

    const varOpp = (oppSe / ratings.ELO_SCALE) ** 2;
    const varNew = (newcomerSe / ratings.ELO_SCALE) ** 2;
    const stepSe = (v: number) =>
      ratings.ELO_SCALE / Math.sqrt(1 / varNew + (3 / 2) * (v / (1 + 0.5 * v * varOpp)));
    const plugInSe1 = stepSe(ratings.matchScoreVariance(0, 0, 0));
    const margSe1 = stepSe(ratings.expectedMatchScoreVariance(0, varNew + varOpp, 0, 0));

    // Match 1 knot must reflect marginalized Fisher info (higher remaining SE than plug-in v(0)).
    expect(proj.curve![1].matchesNeeded).toBe(1);
    expect(proj.curve![1].se).toBeCloseTo(margSe1, 8);
    expect(proj.curve![1].se).toBeGreaterThan(plugInSe1 + 10);
  });

  const buildSettlingGuardState = (): ratings.LadderMatchState => ({
    id: 'vgc-old',
    activeAgentIndices: [0, 1, 2, 3],
    agentIds: new Int32Array([1, 2, 3, 4]),
    minAgents: 2,
    theta: new Float64Array([1.5, 1.4, 0.0, -1.2]),
    sigma: new Float64Array([0.15, 0.15, 0.15, 0.24]),
    agentMatches: new Int32Array([40, 40, 40, 15]),
    pairMatches: new Int32Array(16),
    lastMatchNumber: 5,
    settling: true,
    rankedAgents: new Uint8Array([1, 1, 1, 0]),
  });

  test('evaluateLadderMatchmaking guards ranked-vs-ranked pairs on settling ladders', () => {
    const ev = ratings.evaluateLadderMatchmaking(buildSettlingGuardState());
    const rankedPairs = ev.pairs.filter(p => p.agentI < 3 && p.agentJ < 3);
    expect(rankedPairs).toHaveLength(3);
    for (const p of rankedPairs) {
      expect(p.guarded).toBe(true);
      expect(p.guardReason).toBe('ranked');
      expect(p.score).toBe(0);
    }
  });

  test('selectNextArenaMatch picks provisional entrant on settling ladders', () => {
    const choice = ratings.selectNextArenaMatch([buildSettlingGuardState()], 6);
    expect([choice.agentI, choice.agentJ]).toContain(3);
  });

  test('projectExpectedMatchQueue lifts ranked guard once final settling entrant ranks', () => {
    const almostRanked: ratings.LadderMatchState = {
      ...buildSettlingGuardState(),
      sigma: new Float64Array([0.15, 0.15, 0.15, 30.2 / ratings.ELO_SCALE]),
      agentMatches: new Int32Array([40, 40, 40, 40]),
    };
    const queue = ratings.projectExpectedMatchQueue([almostRanked], 6, 10);
    expect(queue).toHaveLength(10);
    // Step 0 settles the final provisional entrant; subsequent steps lift the guard for top races.
    expect([queue[0].agentI, queue[0].agentJ]).toContain(3);
    expect([queue[1].agentI, queue[1].agentJ]).toEqual([0, 1]);
  });

  test('projectExpectedMatchQueue latches third active entrants and lifts ranked guard', () => {
    const pairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 12, wt: 0, split: 4, tl: 0, ll: 12},
      {i: 0, j: 2, ww: 25, wt: 0, split: 6, tl: 0, ll: 25},
      {i: 1, j: 2, ww: 12, wt: 0, split: 4, tl: 0, ll: 12},
    ];
    const solved = ratings.computeLadderRatings(3, pairs);
    const agentMatches = new Int32Array([84, 56, 84]);
    const pairMatches = new Int32Array([0, 28, 56, 28, 0, 28, 56, 28, 0]);
    const state: ratings.LadderMatchState = {
      id: 'vgc-settle',
      activeAgentIndices: [0, 1, 2],
      agentIds: new Int32Array([1, 2, 3]),
      minAgents: 2,
      theta: solved.theta,
      sigma: Float64Array.from(solved.eloStd, s => s / ratings.ELO_SCALE),
      covariance: solved.covariance,
      degree: solved.degree,
      sigmaTau: solved.sigmaTau,
      tieKappa: solved.tieKappa,
      agentMatches,
      pairMatches,
      lastMatchNumber: 50,
      settling: true,
      // Entrants 0 and 2 both start unlatched with SE <= 30; step 0 picks 0 vs 1 (fewer repeats),
      // latching both 0 and 2 so step 1+ lifts the ranked guard and continues normal matchmaking.
      rankedAgents: new Uint8Array([0, 1, 0]),
    };
    expect(solved.eloStd[0]).toBeLessThanOrEqual(ratings.RANKED_MAX_SE);
    expect(solved.eloStd[2]).toBeLessThanOrEqual(ratings.RANKED_MAX_SE);
    const steps = ratings.projectExpectedMatchQueue([state], 50, 5);
    expect(steps).toHaveLength(5);
    expect([steps[0].agentI, steps[0].agentJ]).toEqual([0, 1]);
    // Step 0 latches 0 and 2 (SE <= 30), lifting the ranked guard so step 1 plays [0, 1] again.
    expect([steps[1].agentI, steps[1].agentJ]).toEqual([0, 1]);
  });

  test('projectArenaPrecisionReport returns fast settling ETA excluding ranked pairs', () => {
    const now = 1_762_800_000;
    const agents: ratings.PrecisionRolloutAgent[] = [];
    for (let i = 0; i < 9; i++) {
      agents.push({
        versionId: i + 1,
        agentId: i + 1,
        elo: 1750 - i * 50,
        se: 25,
        matches: 45,
        rankedAt: now - 86400,
      });
    }
    // Single provisional bottom-ranked entrant: without the ranked-vs-ranked guard this took ~176
    // matches; with the guard it should finish in ~40 matches.
    agents.push({
      versionId: 10,
      agentId: 10,
      elo: 1300,
      se: 42,
      matches: 15,
    });
    const report = ratings.projectArenaPrecisionReport({
      ladders: [{
        id: 'vgc-old',
        status: 'settling',
        minAgents: 4,
        lastMatchNumber: 50,
        secondsPerMatch: 3600,
        agents,
        pairMatches: [],
      }],
      globalMatchCount: 50,
      nowSeconds: now,
      mode: 'settling',
    });
    const eta = report.settling.get('vgc-old')!;
    expect(eta.provisionalCount).toBe(1);
    expect(eta.matchesRemaining).toBeGreaterThanOrEqual(10);
    expect(eta.matchesRemaining).toBeLessThan(65);
    expect(eta.estimatedDays).toBeCloseTo(eta.matchesRemaining / 24, 5);
    expect(eta.estimatedAt).toBe(now + Math.round(eta.estimatedDays! * 86400));
  });

  test('projectArenaPrecisionReport skips unplayable settling pools ladders', () => {
    const now = 1_762_800_000;
    const report = ratings.projectArenaPrecisionReport({
      ladders: [{
        id: 'vgc-underfilled',
        status: 'settling',
        minAgents: 4,
        lastMatchNumber: 10,
        secondsPerMatch: 3600,
        unplayable: true,
        agents: [
          {versionId: 1, agentId: 1, elo: 1600, se: 25, matches: 40, rankedAt: now - 86400},
          {versionId: 2, agentId: 2, elo: 1500, se: 45, matches: 10},
        ],
        pairMatches: [],
      }],
      globalMatchCount: 10,
      nowSeconds: now,
      mode: 'settling',
    });
    const eta = report.settling.get('vgc-underfilled')!;
    expect(eta.provisionalCount).toBe(1);
    expect(eta.matchesRemaining).toBe(0);
    expect(eta.estimatedDays).toBeUndefined();
    expect(eta.estimatedAt).toBeUndefined();
  });

  test('projectArenaPrecisionReport finishes settling rollout in full mode', () => {
    const now = 1_762_800_000;
    const report = ratings.projectArenaPrecisionReport({
      ladders: [{
        id: 'vgc-settle-full',
        status: 'settling',
        minAgents: 2,
        lastMatchNumber: 20,
        secondsPerMatch: 3600,
        agents: [
          {versionId: 1, agentId: 1, elo: 1500, se: 42, matches: 15, isAnchor: true},
          {versionId: 2, agentId: 2, elo: 1600, se: 24, matches: 45, rankedAt: now - 86400},
        ],
        pairMatches: [],
      }],
      globalMatchCount: 20,
      nowSeconds: now,
      targets: [{ci95: 80}],
    });
    const eta = report.settling.get('vgc-settle-full')!;
    expect(eta.provisionalCount).toBe(1);
    expect(eta.matchesRemaining).toBeGreaterThan(0);
    expect(eta.estimatedDays).toBeCloseTo(eta.matchesRemaining / 24, 5);
    expect(eta.estimatedAt).toBe(now + Math.round(eta.estimatedDays! * 86400));
  });

  test('matches client matchmaking simulator solver parity across ladders', () => {
    const mkLadder = (
      id: string,
      name: string,
      pairs: ratings.PairMatchCounts[],
      anchorIndex: number,
      lastMatchNumber: number,
      ratingModel: ratings.RatingModel = 'pair'
    ) => {
      const M = 4;
      const solved = ratings.computeLadderRatings(M, pairs, {anchorIndex, model: ratingModel});
      const agentMatches = new Int32Array(M);
      const pairMatches = new Int32Array(M * M);
      for (const p of pairs) {
        const n = p.ww + p.wt + p.split + p.tl + p.ll;
        agentMatches[p.i] += n;
        agentMatches[p.j] += n;
        pairMatches[p.i * M + p.j] = n;
        pairMatches[p.j * M + p.i] = n;
      }
      const sigma = new Float64Array(M);
      for (let i = 0; i < M; i++) sigma[i] = solved.eloStd[i] / ratings.ELO_SCALE;
      const state: ratings.LadderMatchState = {
        id,
        activeAgentIndices: [0, 1, 2, 3],
        agentIds: new Int32Array([1, 2, 3, 4]),
        minAgents: 2,
        theta: solved.theta,
        sigma,
        covariance: solved.covariance,
        degree: solved.degree,
        ratingModel: solved.model,
        sigmaTau: solved.sigmaTau,
        tieKappa: solved.tieKappa,
        tieNu: solved.tieNu,
        agentMatches,
        pairMatches,
        lastMatchNumber,
      };
      const evaluation = ratings.evaluateLadderMatchmaking(state);
      const wait = Math.max(0, 120 - lastMatchNumber);
      return {
        solved,
        state,
        data: {
          id,
          slot: (id === 'byot' ? 'vgc' : id) as 'rby' | 'vgc' | 'adv',
          name,
          status: 'active' as const,
          activeCount: M,
          agentWeightEpoch: 0,
          ladderMatchCount: pairs.reduce((s, p) => s + p.ww + p.wt + p.split + p.tl + p.ll, 0),
          anchorIndex,
          agents: [0, 1, 2, 3].map(idx => ({
            versionId: idx + 1,
            name: `Agent ${idx}`,
            version: '1.0',
            elo: solved.elo[idx],
            se: solved.eloStd[idx],
            matches: agentMatches[idx],
            hot: idx < 2,
            playable: true,
            ranked: solved.eloStd[idx] <= ratings.RANKED_MAX_SE,
          })),
          pairs,
          matchState: state,
          evaluation,
          aging: {
            lastMatchNumber,
            wait,
            maxWait: ratings.MATCHMAKING_MAX_WAIT_CYCLES * 3,
            multiplier: 1 + ratings.MATCHMAKING_AGING_RATE * (wait / 3),
            starved: false,
          },
          residency: {
            hotCount: 2,
            coldCount: 2,
            unavailableAgents: [],
          },
        },
      };
    };

    const rby = mkLadder('rby', 'RBY', [
      {i: 0, j: 1, ww: 15, wt: 0, split: 6, tl: 0, ll: 4},
      {i: 1, j: 2, ww: 12, wt: 0, split: 7, tl: 0, ll: 5},
      {i: 0, j: 2, ww: 20, wt: 0, split: 3, tl: 0, ll: 1},
    ], 1, 118);
    const vgc = mkLadder('vgc', 'VGC', [
      {i: 0, j: 1, ww: 4, wt: 0, split: 24, tl: 0, ll: 2},
      {i: 1, j: 2, ww: 3, wt: 0, split: 20, tl: 0, ll: 2},
      {i: 0, j: 2, ww: 6, wt: 0, split: 18, tl: 0, ll: 1},
      {i: 2, j: 3, ww: 2, wt: 0, split: 14, tl: 0, ll: 3},
    ], 1, 116);
    const adv = mkLadder('adv', 'ADV', [
      {i: 0, j: 1, ww: 8, wt: 2, split: 16, tl: 1, ll: 3},
      {i: 1, j: 2, ww: 6, wt: 1, split: 14, tl: 2, ll: 4},
      {i: 0, j: 2, ww: 12, wt: 1, split: 10, tl: 0, ll: 1},
    ], 1, 120);
    const byot = mkLadder('byot', 'VGC', [
      {i: 0, j: 1, ww: 10, wt: 0, split: 2, tl: 0, ll: 6},
      {i: 1, j: 2, ww: 7, wt: 0, split: 1, tl: 0, ll: 5},
      {i: 0, j: 2, ww: 12, wt: 0, split: 1, tl: 0, ll: 3},
      {i: 2, j: 3, ww: 5, wt: 0, split: 1, tl: 0, ll: 4},
    ], 1, 117, 'series');

    expect(rby.solved.sigmaTau).toBe(0);
    expect(vgc.solved.sigmaTau).toBeGreaterThan(0.5);
    expect(adv.solved.tieKappa).toBeGreaterThan(0);
    expect(byot.solved.model).toBe('series');
    expect(byot.solved.tieNu).toBeGreaterThan(0);

    const html = String(matchmaking.renderBattlesSection({
      globalMatchCount: 120,
      ladderWeightEpoch: 0,
      ladderWeightStep: 120,
      configuredLadderWeightTotal: 0,
      hasAnyLadderWeight: false,
      configuredNormalBudget: 100,
      effectiveNormalWeight: 100,
      hasResidency: false,
      ladders: [rby.data, vgc.data, adv.data, byot.data],
      playableLadders: [rby.data, vgc.data, adv.data, byot.data],
      exploit: ratings.MATCHMAKING_EXPLOIT,
      agingRate: ratings.MATCHMAKING_AGING_RATE,
      maxWaitCycles: ratings.MATCHMAKING_MAX_WAIT_CYCLES,
    }));
    const dataMatch =
      /<script type="application\/json" id="mm-data">([\s\S]*?)<\/script>/.exec(html);
    const scriptMatch = /<script\b[^>]*>([\s\S]*?)<\/script>\s*<\/section>/.exec(html);
    expect(dataMatch).not.toBeNull();
    expect(scriptMatch).not.toBeNull();

    const payload = JSON.parse(
      dataMatch![1].replace(/\\u003c/g, '<')
    ) as mmUi.MatchmakingClientPayload;
    expect(payload.ladders.find(l => l.id === 'byot')?.ratingModel).toBe('series');
    const serverQueue = ratings.projectExpectedMatchQueue(
      [rby.state, vgc.state, adv.state, byot.state],
      120,
      10
    );
    const clientQueue = mmUi.projectClientMatchmakingQueue(
      payload,
      'all',
      new Array<mmUi.QueueOutcomeMode>(10).fill('E'),
      10
    ).schedule;
    expect(clientQueue).toHaveLength(serverQueue.length);
    for (let s = 0; s < serverQueue.length; s++) {
      expect(clientQueue[s].ladderId).toBe(serverQueue[s].ladderId);
      expect(clientQueue[s].p1.index).toBe(serverQueue[s].agentI);
      expect(clientQueue[s].p2.index).toBe(serverQueue[s].agentJ);
      expect(clientQueue[s].breakdown.variance).toBeCloseTo(serverQueue[s].breakdown.variance, 8);
      expect(clientQueue[s].breakdown.info).toBeCloseTo(serverQueue[s].breakdown.info, 8);
    }
  });

  test('round-trips serialized precision curves through evaluatePrecisionCurve', () => {
    const now = 1_762_800_000;
    const curve: ratings.PrecisionCurvePoint[] = [
      {se: 80, matchesNeeded: 0, estimatedDays: 0},
      {se: 40, matchesNeeded: 12, estimatedDays: 1.5},
      {se: 25, matchesNeeded: 36, estimatedDays: 6.25},
    ];
    const encoded = ratings.serializePrecisionCurve(curve);
    expect(encoded).toBe('80.00,0,0.00;40.00,12,1.50;25.00,36,6.25');
    const parsed = ratings.parsePrecisionCurve(encoded);
    expect(parsed).toEqual(curve);

    const direct = ratings.evaluatePrecisionCurve(
      {se: 80, infoPerMatch: 4e-5, tailInfoPerMatch: 3e-5, tailMatchesPerDay: 4, curve},
      60,
      now
    );
    const fromParsed = ratings.evaluatePrecisionCurve(
      {se: 80, infoPerMatch: 4e-5, tailInfoPerMatch: 3e-5, tailMatchesPerDay: 4, curve: parsed},
      60,
      now
    );
    expect(fromParsed).toEqual(direct);
    expect(fromParsed.matchesNeeded).toBeGreaterThan(12);
    expect(fromParsed.matchesNeeded).toBeLessThan(36);
  });

  test('preserves undefined estimatedDays across precision curve serialization', () => {
    const curve: ratings.PrecisionCurvePoint[] = [
      {se: 80, matchesNeeded: 0},
      {se: 40, matchesNeeded: 12, estimatedDays: 2.5},
    ];
    const encoded = ratings.serializePrecisionCurve(curve);
    expect(encoded).toBe('80.00,0,;40.00,12,2.50');
    const parsed = ratings.parsePrecisionCurve(encoded);
    expect(parsed).toEqual([
      {se: 80, matchesNeeded: 0},
      {se: 40, matchesNeeded: 12, estimatedDays: 2.5},
    ]);
    expect(parsed?.[0].estimatedDays).toBeUndefined();
  });

  test('returns undefined when serializing precision curves shorter than 2 points', () => {
    expect(ratings.serializePrecisionCurve(undefined)).toBeUndefined();
    expect(ratings.serializePrecisionCurve([])).toBeUndefined();
    expect(ratings.serializePrecisionCurve([{se: 50, matchesNeeded: 0}])).toBeUndefined();
    expect(ratings.parsePrecisionCurve(undefined)).toEqual([]);
  });

  test('preserves preceding expected Fisher updates when overriding a later queue step', () => {
    const payload: mmUi.MatchmakingClientPayload = {
      page: 'ladder',
      initialScope: 'rby',
      globalMatchCount: 10,
      hasResidency: false,
      exploit: ratings.MATCHMAKING_EXPLOIT,
      agingRate: ratings.MATCHMAKING_AGING_RATE,
      maxWaitCycles: ratings.MATCHMAKING_MAX_WAIT_CYCLES,
      ladders: [{
        id: 'rby',
        name: 'RBY',
        lastMatchNumber: 10,
        anchorIndex: 0,
        agents: [
          {name: 'Alpha', version: '1.0.0', hot: true, playable: true},
          {name: 'Beta', version: '1.0.0', hot: true, playable: true},
        ],
        pairs: [{i: 0, j: 1, ww: 2, wt: 0, split: 1, tl: 0, ll: 2}],
      }],
    };
    const withoutPriorExpected = mmUi.projectClientMatchmakingQueue(
      payload,
      'rby',
      ['W', 'E'],
      2
    ).schedule;
    const withPriorExpected = mmUi.projectClientMatchmakingQueue(
      payload,
      'rby',
      ['E', 'W', 'E'],
      3
    ).schedule;
    // After 1 expected + 1 realized match on the sole pair, step 2 has strictly less remaining
    // information gain than after 1 realized match alone.
    expect(withPriorExpected[2].breakdown.info).toBeLessThan(
      withoutPriorExpected[1].breakdown.info
    );
  });

  test('projectClientMatchmakingQueue restricts cross-ladder queue to 100%-weighted ladder', () => {
    const payload: mmUi.MatchmakingClientPayload = {
      page: 'battles',
      initialScope: 'all',
      globalMatchCount: 20,
      ladderWeightEpoch: 20,
      configuredLadderWeightTotal: 100,
      hasAnyLadderWeight: true,
      hasResidency: false,
      exploit: ratings.MATCHMAKING_EXPLOIT,
      agingRate: ratings.MATCHMAKING_AGING_RATE,
      maxWaitCycles: ratings.MATCHMAKING_MAX_WAIT_CYCLES,
      ladders: [
        {
          id: 'rby',
          name: 'RBY',
          lastMatchNumber: 0,
          anchorIndex: 0,
          agents: [
            {name: 'Alpha', version: '1.0.0', hot: true, playable: true},
            {name: 'Beta', version: '1.0.0', hot: true, playable: true},
          ],
          pairs: [{i: 0, j: 1, ww: 1, wt: 0, split: 0, tl: 0, ll: 1}],
        },
        {
          id: 'vgc',
          name: 'VGC',
          lastMatchNumber: 20,
          anchorIndex: 0,
          matchmakingWeight: 100,
          agents: [
            {name: 'Alpha', version: '1.0.0', hot: true, playable: true},
            {name: 'Gamma', version: '1.0.0', hot: true, playable: true},
          ],
          pairs: [{i: 0, j: 1, ww: 1, wt: 0, split: 0, tl: 0, ll: 1}],
        },
      ],
    };
    const res = mmUi.projectClientMatchmakingQueue(payload, 'all', [], 4);
    expect(res.schedule).toHaveLength(4);
    expect(res.schedule.every(s => s.ladderId === 'vgc')).toBe(true);
  });

  test('selectWeightedBucket distributes 70/30 smoothly over a 10-step period', () => {
    const buckets = [
      {key: 'A:0', weight: 70, value: 'incin'},
      {key: 'A:1', weight: 30, value: 'chimera'},
    ];
    const seq = Array.from(
      {length: 10},
      (_, step) => ratings.selectWeightedBucket(buckets, step)?.value
    );
    expect(seq.filter(v => v === 'incin')).toHaveLength(7);
    expect(seq.filter(v => v === 'chimera')).toHaveLength(3);
    // Smooth interleaving: Chimera never appears consecutively.
    for (let i = 1; i < seq.length; i++) {
      expect(seq[i] === 'chimera' && seq[i - 1] === 'chimera').toBe(false);
    }
  });

  test('projectExpectedMatchQueue honors 50% ladder share with normal pool', () => {
    const mkState = (id: string, weight?: number): ratings.LadderMatchState => ({
      id,
      activeAgentIndices: [0, 1],
      agentIds: new Int32Array([1, 2]),
      minAgents: 2,
      theta: new Float64Array([0, 0]),
      sigma: new Float64Array([0.5, 0.5]),
      agentMatches: new Int32Array([5, 5]),
      pairMatches: new Int32Array([0, 5, 5, 0]),
      lastMatchNumber: 10,
      ...(weight !== undefined ? {matchmakingWeight: weight} : {}),
    });
    const steps = ratings.projectExpectedMatchQueue(
      [mkState('vgc', 50), mkState('rby'), mkState('rand', 0)],
      10,
      10,
      ratings.MATCHMAKING_EXPLOIT,
      ratings.MATCHMAKING_AGING_RATE,
      ratings.MATCHMAKING_MAX_WAIT_CYCLES,
      {ladderWeightEpoch: 10, configuredLadderWeightTotal: 50, hasAnyLadderWeight: true}
    );
    expect(steps.filter(s => s.ladderId === 'vgc')).toHaveLength(5);
    expect(steps.filter(s => s.ladderId === 'rby')).toHaveLength(5);
    expect(steps.filter(s => s.ladderId === 'rand')).toHaveLength(0);
  });

  test('projectExpectedMatchQueue enforces 70/30 per-ladder featured entrant floors', () => {
    const M = 4;
    const state: ratings.LadderMatchState = {
      id: 'vgc',
      activeAgentIndices: [0, 1, 2, 3],
      agentIds: new Int32Array([1, 2, 3, 4]),
      minAgents: 2,
      theta: new Float64Array([0.2, 0.15, 0.05, 0]),
      sigma: new Float64Array([0.4, 0.4, 0.4, 0.4]),
      agentMatches: new Int32Array([10, 10, 10, 10]),
      pairMatches: new Int32Array(M * M).fill(2),
      lastMatchNumber: 0,
      agentWeights: new Uint8Array([70, 30, 0, 0]),
      agentWeightEpoch: 0,
      ladderMatchCount: 0,
    };
    const steps = ratings.projectExpectedMatchQueue([state], 0, 10);
    expect(steps).toHaveLength(10);
    // Every match features at least one of agent 0 or 1; agent 0 features >= 7 and agent 1 >= 3.
    const count0 = steps.filter(s => s.agentI === 0 || s.agentJ === 0).length;
    const count1 = steps.filter(s => s.agentI === 1 || s.agentJ === 1).length;
    const neither = steps.filter(
      s => s.agentI !== 0 && s.agentJ !== 0 && s.agentI !== 1 && s.agentJ !== 1
    ).length;
    expect(count0).toBeGreaterThanOrEqual(7);
    expect(count1).toBeGreaterThanOrEqual(3);
    expect(neither).toBe(0);
  });

  test('selectNextArenaMatch falls back to normal when weighted agent is unavailable', () => {
    const state: ratings.LadderMatchState = {
      id: 'vgc',
      activeAgentIndices: [1, 2],
      agentIds: new Int32Array([1, 2, 3]),
      minAgents: 2,
      theta: new Float64Array([0.3, 0.1, 0]),
      sigma: new Float64Array([0.5, 0.5, 0.5]),
      agentMatches: new Int32Array([5, 5, 5]),
      pairMatches: new Int32Array(9),
      lastMatchNumber: 0,
      // Agent 0 has 100% weight but is excluded from activeAgentIndices (broken cooldown).
      agentWeights: new Uint8Array([100, 0, 0]),
      agentWeightEpoch: 0,
      ladderMatchCount: 0,
    };
    const choice = ratings.selectNextArenaMatch([state], 0);
    expect(choice.ladderId).toBe('vgc');
    expect([choice.agentI, choice.agentJ].sort()).toEqual([1, 2]);
  });

  test('buildLadderMatchState excludes 0%-paused active entrants from matchmaking pairs', () => {
    const state = arena.buildLadderMatchState({
      ladder: {id: 'vgc', status: 'active', min: 2},
      entries: [
        {
          versionId: 1, agentId: 1, role: 'champion',
          elo: 1700, se: 40, matches: 5, matchmakingWeight: 0,
        },
        {versionId: 2, agentId: 2, role: 'champion', elo: 1600, se: 40, matches: 5},
        {versionId: 3, agentId: 3, role: 'champion', elo: 1500, se: 40, matches: 5},
      ],
      pairs: [],
    });
    expect(state).toBeDefined();
    expect(state!.activeAgentIndices).toEqual([1, 2]);
    const choice = ratings.selectNextArenaMatch([state!], 0);
    expect([choice.agentI, choice.agentJ].sort()).toEqual([1, 2]);
  });

  test('buildLadderMatchState includes quarantined-version pairs in ladderMatchCount', () => {
    const state = arena.buildLadderMatchState({
      ladder: {id: 'vgc', status: 'active', min: 2, agentWeightEpoch: 8},
      entries: [
        {
          versionId: 1, agentId: 1, role: 'champion',
          elo: 1600, se: 40, matches: 5, matchmakingWeight: 50,
        },
        {
          versionId: 2, agentId: 2, role: 'champion',
          elo: 1550, se: 40, matches: 5, matchmakingWeight: 50,
        },
        {versionId: 3, agentId: 3, role: 'champion', elo: 1500, se: 40, matches: 5},
      ],
      pairs: [
        {lowVersionId: 1, highVersionId: 2, ww: 2, wt: 0, split: 0, tl: 0, ll: 1},
        // 5 matches involving quarantined versionId 99 (absent from leaderboard entries).
        {lowVersionId: 1, highVersionId: 99, ww: 3, wt: 0, split: 0, tl: 0, ll: 2},
      ],
    });
    expect(state?.ladderMatchCount).toBe(8);
    // At epoch=8 with 8 matches, step 0 picks index 0, step 1 picks index 1 (never stuck at 0).
    const steps = ratings.projectExpectedMatchQueue([state!], 0, 2);
    expect(steps[0].breakdown.featuredAgentIndex).toBe(0);
    expect(steps[1].breakdown.featuredAgentIndex).toBe(1);
  });

  test('projectClientMatchmakingQueue preserves hidden matches in entrant SWRR step', () => {
    const payload: mmUi.MatchmakingClientPayload = {
      page: 'ladder',
      initialScope: 'vgc',
      globalMatchCount: 10,
      exploit: ratings.MATCHMAKING_EXPLOIT,
      agingRate: ratings.MATCHMAKING_AGING_RATE,
      maxWaitCycles: ratings.MATCHMAKING_MAX_WAIT_CYCLES,
      hasResidency: false,
      ladders: [{
        id: 'vgc',
        name: 'VGC',
        lastMatchNumber: 10,
        anchorIndex: 2,
        agentWeightEpoch: 10,
        ladderMatchCount: 10,
        agents: [
          {name: 'Alpha', version: '1.0', hot: true, playable: true, matchmakingWeight: 50},
          {name: 'Beta', version: '1.0', hot: true, playable: true, matchmakingWeight: 50},
          {name: 'Gamma', version: '1.0', hot: true, playable: true},
        ],
        // Only 4 visible matches (6 hidden from quarantined version); epoch is 10.
        pairs: [{i: 0, j: 1, ww: 2, wt: 0, split: 0, tl: 0, ll: 2}],
      }],
    };
    const res = mmUi.projectClientMatchmakingQueue(payload, 'vgc', ['W', 'E'], 2);
    expect(res.schedule).toHaveLength(2);
    expect(res.schedule[0].breakdown.featuredAgentIndex).toBe(0);
    expect(res.schedule[1].breakdown.featuredAgentIndex).toBe(1);
  });

  test('selectWeightedBucket ignores non-finite weights without hanging', () => {
    const buckets: Array<ratings.WeightedBucket<string>> = [
      {key: 'bad-inf', weight: Infinity, value: 'inf'},
      {key: 'bad-nan', weight: Number.NaN, value: 'nan'},
      {key: 'ok-a', weight: 50, value: 'a'},
      {key: 'ok-b', weight: 50, value: 'b'},
    ];
    expect(ratings.selectWeightedBucket(buckets, 0)?.value).toBe('a');
    expect(ratings.selectWeightedBucket(buckets, 1)?.value).toBe('b');
    expect(ratings.selectWeightedBucket([{key: 'inf', weight: Infinity, value: 'x'}], 0))
      .toBeUndefined();
  });

  test('selectWeightedBucket treats non-finite steps as step 0', () => {
    const buckets: Array<ratings.WeightedBucket<string>> = [
      {key: 'ok-a', weight: 50, value: 'a'},
      {key: 'ok-b', weight: 50, value: 'b'},
    ];
    expect(ratings.selectWeightedBucket(buckets, Number.NaN)?.value).toBe('a');
    expect(ratings.selectWeightedBucket(buckets, Infinity)?.value).toBe('a');
  });

  test('selectFeaturedAgent tie-breaks equal-weight entrants by immutable versionId', () => {
    // Index 0 has higher versionId (20) than index 1 (10), simulating an Elo rank swap.
    const state = arena.buildLadderMatchState({
      ladder: {id: 'vgc', status: 'active', min: 2, agentWeightEpoch: 0},
      entries: [
        {
          versionId: 20, agentId: 2, role: 'champion',
          elo: 1620, se: 40, matches: 5, matchmakingWeight: 50,
        },
        {
          versionId: 10, agentId: 1, role: 'champion',
          elo: 1600, se: 40, matches: 5, matchmakingWeight: 50,
        },
        {versionId: 30, agentId: 3, role: 'champion', elo: 1500, se: 40, matches: 5},
      ],
      pairs: [],
    })!;
    const choice = ratings.selectNextArenaMatch([state], 0);
    // Lower immutable versionId (10, at index 1) wins the step-0 equal-weight tie.
    expect(choice.breakdown.featuredAgentIndex).toBe(1);
  });

  test('projectExpectedMatchQueue interleaves 40% featured entrant with normal pool', () => {
    const M = 4;
    const state: ratings.LadderMatchState = {
      id: 'vgc',
      activeAgentIndices: [0, 1, 2, 3],
      agentIds: new Int32Array([1, 2, 3, 4]),
      minAgents: 2,
      theta: new Float64Array([0.0, 0.25, 0.22, 0.2]),
      sigma: new Float64Array([0.2, 0.6, 0.6, 0.6]),
      agentMatches: new Int32Array([40, 2, 2, 2]),
      pairMatches: new Int32Array(M * M),
      lastMatchNumber: 0,
      agentWeights: new Uint8Array([40, 0, 0, 0]),
      agentWeightEpoch: 0,
      ladderMatchCount: 0,
    };
    const steps = ratings.projectExpectedMatchQueue([state], 0, 10);
    const featured = steps.filter(s => s.breakdown.featuredAgentIndex === 0).length;
    const normal = steps.filter(s => s.breakdown.featuredAgentIndex === undefined).length;
    expect(featured).toBe(4);
    expect(normal).toBe(6);
  });

  test('resolveCrossLadderSchedule redistributes unplayable weighted share to normal pool', () => {
    const normalLadder = {id: 'rby'};
    const schedule = ratings.resolveCrossLadderSchedule([normalLadder], {
      configuredLadderWeightTotal: 50,
      hasAnyLadderWeight: true,
    });
    expect(schedule.hasWeights).toBe(true);
    expect(schedule.configuredNormalBudget).toBe(50);
    expect(schedule.effectiveNormalWeight).toBe(100);
    expect(schedule.weightedBuckets).toHaveLength(1);
    expect(schedule.weightedBuckets[0].key).toBe('~normal');
  });

  test('resolveCrossLadderSchedule keeps normal pool paused when configured total is 100%', () => {
    const playable40 = {id: 'vgc', matchmakingWeight: 40};
    const normalLadder = {id: 'rby'};
    const schedule = ratings.resolveCrossLadderSchedule([playable40, normalLadder], {
      configuredLadderWeightTotal: 100,
      hasAnyLadderWeight: true,
    });
    expect(schedule.configuredNormalBudget).toBe(0);
    expect(schedule.effectiveNormalWeight).toBe(0);
    expect(schedule.weightedBuckets.map(b => b.key)).toEqual(['L:vgc']);
  });

  test('projectArenaPrecisionReport omits calendar ETA for 0%-paused ladders', () => {
    const makeLadder = (id: string, matchmakingWeight?: number): ratings.PrecisionRolloutLadder => {
      const agents: ratings.PrecisionRolloutAgent[] = [
        {versionId: 1, agentId: 1, elo: 1500, se: 120, matches: 2, isAnchor: true},
        {versionId: 2, agentId: 2, elo: 1540, se: 120, matches: 2, isAnchor: false},
        {versionId: 3, agentId: 3, elo: 1480, se: 120, matches: 2, isAnchor: false},
      ];
      return {
        id,
        status: 'active',
        minAgents: 2,
        lastMatchNumber: 0,
        secondsPerMatch: 60,
        ...(matchmakingWeight !== undefined ? {matchmakingWeight} : {}),
        agents,
        pairMatches: [{i: 0, j: 1, matches: 1}, {i: 0, j: 2, matches: 1}],
      };
    };
    const report = ratings.projectArenaPrecisionReport({
      ladders: [makeLadder('rby', 0), makeLadder('sv')],
      globalMatchCount: 4,
      nowSeconds: 1_760_000_000,
      configuredLadderWeightTotal: 0,
      hasAnyLadderWeight: true,
      maxSteps: 400,
    });
    expect(report.versions.get('rby')?.get(2)?.targets[0].estimatedDays).toBeUndefined();
    expect(report.versions.get('sv')?.get(2)?.targets[0].estimatedDays).toBeDefined();
  });

  test('projectArenaPrecisionReport excludes 0%-paused entrants from rollout targets', () => {
    const agents: ratings.PrecisionRolloutAgent[] = [
      {versionId: 1, agentId: 1, elo: 1500, se: 120, matches: 2, isAnchor: true},
      {
        versionId: 2, agentId: 2, elo: 1560, se: 120, matches: 2,
        isAnchor: false, matchmakingWeight: 0,
      },
      {versionId: 3, agentId: 3, elo: 1520, se: 120, matches: 2, isAnchor: false},
    ];
    const report = ratings.projectArenaPrecisionReport({
      ladders: [{
        id: 'rby',
        status: 'active',
        minAgents: 2,
        lastMatchNumber: 0,
        secondsPerMatch: 60,
        agents,
        pairMatches: [{i: 0, j: 1, matches: 1}, {i: 0, j: 2, matches: 1}],
      }],
      globalMatchCount: 2,
      nowSeconds: 1_760_000_000,
      maxSteps: 40,
    });
    expect(report.versions.get('rby')?.get(2)).toBeUndefined();
    expect(report.versions.get('rby')?.get(3)).toBeDefined();
  });

  test('initExpectedProjectionEntry unpins gauge using Fisher degree over match count', () => {
    const res = ratings.computeLadderRatings(3, [
      {i: 0, j: 1, ww: 5, wt: 0, split: 5, tl: 0, ll: 5},
    ]);
    const state: ratings.LadderMatchState = {
      id: 'rby',
      minAgents: 2,
      activeAgentIndices: [0, 1, 2],
      agentIds: new Int32Array([1, 2, 3]),
      theta: res.theta,
      sigma: new Float64Array(Array.from(res.eloStd, s => s / ratings.ELO_SCALE)),
      covariance: res.covariance,
      // Agent 2 has non-zero match count (e.g. only vs quarantined version) but 0 Fisher degree.
      agentMatches: new Int32Array([15, 15, 3]),
      pairMatches: new Int32Array([0, 15, 0, 15, 0, 0, 0, 0, 0]),
      lastMatchNumber: 15,
    };
    const entry = ratings.initExpectedProjectionEntry(state);
    expect(entry.playedCount).toBe(2);
    expect(entry.hasPlayed[2]).toBe(0);
    expect(entry.unpinnedCov[2 * 3 + 0]).toBeCloseTo(0, 6);
  });

  test('projectArenaPrecisionReport keeps paused provisionals unsettled when settling', () => {
    const now = 1_760_000_000;
    const report = ratings.projectArenaPrecisionReport({
      ladders: [{
        id: 'vgc2026',
        status: 'settling',
        minAgents: 2,
        lastMatchNumber: 50,
        secondsPerMatch: 600,
        agents: [
          {versionId: 1, agentId: 1, elo: 1500, se: 20, matches: 60, rankedAt: now - 86400},
          {versionId: 2, agentId: 2, elo: 1540, se: 22, matches: 50, rankedAt: now - 86400},
          {
            versionId: 3, agentId: 3, elo: 1510, se: 95, matches: 5,
            matchmakingWeight: 0,
          },
        ],
        pairMatches: [{i: 0, j: 1, matches: 50}],
      }],
      globalMatchCount: 50,
      nowSeconds: now,
      mode: 'settling',
      maxSteps: 100,
    });
    const eta = report.settling.get('vgc2026')!;
    expect(eta.provisionalCount).toBe(1);
    expect(eta.estimatedDays).toBeUndefined();
  });

  test('projectArenaPrecisionReport excludes anchor from unplayable fallback versions', () => {
    const now = 1_760_000_000;
    const report = ratings.projectArenaPrecisionReport({
      ladders: [{
        id: 'rby',
        status: 'active',
        minAgents: 2,
        lastMatchNumber: 0,
        unplayable: true,
        agents: [
          {versionId: 1, agentId: 1, elo: 1500, se: 40, matches: 10, isAnchor: true},
          {versionId: 2, agentId: 2, elo: 1550, se: 40, matches: 10, isAnchor: false},
        ],
        pairMatches: [],
      }],
      globalMatchCount: 0,
      nowSeconds: now,
    });
    expect(report.versions.get('rby')?.has(1)).toBe(false);
    expect(report.versions.get('rby')?.has(2)).toBe(true);
  });
});

describe('3-outcome Davidson series ladder ratings', () => {
  function seriesLogPosterior(
    theta: Float64Array,
    pairs: ratings.PairMatchCounts[],
    tieNu: number,
    priorEloStd = 350
  ): number {
    const priorSigma = priorEloStd / ratings.ELO_SCALE;
    const priorPrec = 1 / (priorSigma * priorSigma);
    let val = 0;
    for (const t of theta) val -= 0.5 * priorPrec * t * t;
    for (const p of pairs) {
      const n = p.ww + p.split + p.ll;
      if (n === 0) continue;
      const d = theta[p.i] - theta[p.j];
      const eHalf = Math.exp(0.5 * d);
      const eNegHalf = 1 / eHalf;
      const denom = eHalf + eNegHalf + tieNu;
      if (p.ww > 0) val += p.ww * Math.log(eHalf / denom);
      if (p.split > 0) val += p.split * Math.log(tieNu / denom);
      if (p.ll > 0) val += p.ll * Math.log(eNegHalf / denom);
    }
    return val;
  }

  test('maps byot team mode to series rating model', () => {
    expect(ratings.ratingModelForTeamMode('byot')).toBe('series');
    expect(ratings.ratingModelForTeamMode('pools')).toBe('pair');
    expect(ratings.ratingModelForTeamMode('harvested')).toBe('pair');
    expect(ratings.ratingModelForTeamMode('random')).toBe('pair');
  });

  test('verifies series Davidson gradient parity via finite differences', () => {
    const pairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 18, wt: 0, split: 4, tl: 0, ll: 6},
      {i: 0, j: 2, ww: 24, wt: 0, split: 2, tl: 0, ll: 2},
      {i: 1, j: 2, ww: 12, wt: 0, split: 6, tl: 0, ll: 10},
    ];
    const res = ratings.computeLadderRatings(3, pairs, {model: 'series'});
    expect(res.tieNu).toBeGreaterThan(0);
    expect(res.sigmaTau).toBe(0);
    expect(res.tieKappa).toBe(0);

    const eps = 1e-6;
    for (let k = 0; k < 3; k++) {
      const plus = new Float64Array(res.theta);
      const minus = new Float64Array(res.theta);
      plus[k] += eps;
      minus[k] -= eps;
      const grad =
        (seriesLogPosterior(plus, pairs, res.tieNu) -
          seriesLogPosterior(minus, pairs, res.tieNu)) / (2 * eps);
      expect(Math.abs(grad)).toBeLessThan(1e-5);
    }
  });

  test('estimates zero tieNu on tie-free series ladders', () => {
    const pairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 20, wt: 0, split: 0, tl: 0, ll: 10},
      {i: 1, j: 2, ww: 15, wt: 0, split: 0, tl: 0, ll: 5},
    ];
    const res = ratings.computeLadderRatings(3, pairs, {model: 'series', anchorIndex: 1});
    expect(res.tieNu).toBe(0);
    expect(res.elo[1]).toBeCloseTo(1500, 6);
    expect(res.elo[0]).toBeGreaterThan(1500);
    expect(res.elo[2]).toBeLessThan(1500);
  });

  test('keeps unplayed series entrants at 350 SE prior with 50% GXE', () => {
    const pairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 15, wt: 0, split: 2, tl: 0, ll: 5},
    ];
    const res = ratings.computeLadderRatings(3, pairs, {model: 'series', anchorIndex: 1});
    expect(res.elo[1]).toBeCloseTo(1500, 6);
    expect(res.eloStd[2]).toBeCloseTo(350, 5);
    expect(res.gxe[2]).toBeCloseTo(50, 6);
  });

  test('computes symmetric series expected scores with tieNu-shrunk variance', () => {
    expect(ratings.expectedMatchScore(0, 0, 0, 'series', 0)).toBeCloseTo(0.5, 10);
    expect(ratings.expectedMatchScore(0, 0, 0, 'series', 0.4)).toBeCloseTo(0.5, 10);
    expect(
      ratings.expectedMatchScore(1.2, 0, 0, 'series', 0.4) +
        ratings.expectedMatchScore(-1.2, 0, 0, 'series', 0.4)
    ).toBeCloseTo(1, 10);
    expect(ratings.matchScoreVariance(0, 0, 0, 'series', 0)).toBeCloseTo(0.25, 10);
    expect(ratings.matchScoreVariance(0, 0, 0, 'series', 0.4)).toBeLessThan(0.25);
    expect(ratings.matchScoreVariance(0, 0, 0, 'series', 0.4)).toBeGreaterThan(0);
  });

  test('projects series precision rollouts with Davidson Fisher information', () => {
    const now = 1_760_000_000;
    const run = (ratingModel: ratings.RatingModel, tieNu = 0) => {
      const report = ratings.projectArenaPrecisionReport({
        ladders: [{
          id: 'vgc-bo3',
          status: 'active',
          ratingModel,
          tieNu,
          minAgents: 2,
          lastMatchNumber: 10,
          secondsPerMatch: 300,
          agents: [
            {versionId: 1, agentId: 1, elo: 1500, se: 45, matches: 10, isAnchor: true},
            {versionId: 2, agentId: 2, elo: 1540, se: 55, matches: 8, isAnchor: false},
          ],
          pairMatches: [{i: 0, j: 1, matches: 8}],
        }],
        globalMatchCount: 10,
        nowSeconds: now,
        maxSteps: 120,
      });
      return report.versions.get('vgc-bo3')?.get(2)?.targets[0].matchesNeeded ?? 0;
    };
    const pairMatches = run('pair', 0);
    const seriesZeroTie = run('series', 0);
    const seriesHighTie = run('series', 0.8);
    expect(pairMatches).toBeGreaterThan(0);
    expect(seriesZeroTie).toBeGreaterThan(pairMatches);
    expect(seriesHighTie).toBeGreaterThan(seriesZeroTie);
  });

  test('matches finite-difference inverse Hessian on zero-sum contrast vectors', () => {
    const pairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 18, wt: 0, split: 4, tl: 0, ll: 6},
      {i: 0, j: 2, ww: 24, wt: 0, split: 2, tl: 0, ll: 2},
      {i: 1, j: 2, ww: 12, wt: 0, split: 6, tl: 0, ll: 10},
    ];
    const M = 3;
    const res = ratings.computeLadderRatings(M, pairs, {model: 'series', anchorIndex: 1});
    const eps = 1e-4;
    const H = new Float64Array(M * M);
    for (let a = 0; a < M; a++) {
      for (let b = a; b < M; b++) {
        const pp = new Float64Array(res.theta);
        const pm = new Float64Array(res.theta);
        const mp = new Float64Array(res.theta);
        const mm = new Float64Array(res.theta);
        pp[a] += eps;
        pp[b] += eps;
        pm[a] += eps;
        pm[b] -= eps;
        mp[a] -= eps;
        mp[b] += eps;
        mm[a] -= eps;
        mm[b] -= eps;
        const hij = -(
          seriesLogPosterior(pp, pairs, res.tieNu) -
          seriesLogPosterior(pm, pairs, res.tieNu) -
          seriesLogPosterior(mp, pairs, res.tieNu) +
          seriesLogPosterior(mm, pairs, res.tieNu)
        ) / (4 * eps * eps);
        H[a * M + b] = hij;
        H[b * M + a] = hij;
      }
    }
    for (const c of [[1, -1, 0], [1, 0, -1], [0, 1, -1]]) {
      const x = ratings.solveSPDLinearSystem(H, new Float64Array(c), M);
      let fdVar = 0;
      let modelVar = 0;
      for (let a = 0; a < M; a++) {
        fdVar += c[a] * x[a];
        for (let b = 0; b < M; b++) {
          modelVar += c[a] * res.covariance[a * M + b] * c[b];
        }
      }
      expect(modelVar).toBeCloseTo(fdVar, 4);
    }
  });

  test('is invariant to agent index permutation on series ladders', () => {
    const pairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 20, wt: 0, split: 3, tl: 0, ll: 5},
      {i: 0, j: 2, ww: 14, wt: 0, split: 4, tl: 0, ll: 10},
      {i: 1, j: 3, ww: 8, wt: 0, split: 5, tl: 0, ll: 15},
      {i: 2, j: 3, ww: 11, wt: 0, split: 2, tl: 0, ll: 9},
    ];
    const perm = [2, 0, 3, 1];
    const permuted: ratings.PairMatchCounts[] = pairs.map(p => {
      const pi = perm[p.i];
      const pj = perm[p.j];
      return pi < pj
        ? {i: pi, j: pj, ww: p.ww, wt: 0, split: p.split, tl: 0, ll: p.ll}
        : {i: pj, j: pi, ww: p.ll, wt: 0, split: p.split, tl: 0, ll: p.ww};
    });
    const base = ratings.computeLadderRatings(4, pairs, {model: 'series', anchorIndex: 1});
    const next = ratings.computeLadderRatings(4, permuted, {model: 'series', anchorIndex: perm[1]});
    expect(next.tieNu).toBeCloseTo(base.tieNu, 6);
    for (let i = 0; i < 4; i++) {
      expect(next.elo[perm[i]]).toBeCloseTo(base.elo[i], 5);
      expect(next.eloStd[perm[i]]).toBeCloseTo(base.eloStd[i], 5);
      expect(next.gxe[perm[i]]).toBeCloseTo(base.gxe[i], 5);
    }
  });

  test('converges on bipartite series graphs', () => {
    const pairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 2, ww: 15, wt: 0, split: 2, tl: 0, ll: 5},
      {i: 0, j: 3, ww: 18, wt: 0, split: 1, tl: 0, ll: 3},
      {i: 1, j: 2, ww: 10, wt: 0, split: 3, tl: 0, ll: 9},
      {i: 1, j: 3, ww: 13, wt: 0, split: 2, tl: 0, ll: 7},
    ];
    const res = ratings.computeLadderRatings(4, pairs, {model: 'series', anchorIndex: 2});
    expect(res.elo[2]).toBeCloseTo(1500, 6);
    expect(res.elo[0]).toBeGreaterThan(res.elo[1]);
    expect(res.elo[1]).toBeGreaterThan(res.elo[3]);
    for (let k = 0; k < 4; k++) {
      expect(Number.isFinite(res.elo[k])).toBe(true);
      expect(res.eloStd[k]).toBeGreaterThan(0);
    }
  });

  test('converges on disconnected series components', () => {
    const pairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 16, wt: 0, split: 2, tl: 0, ll: 4},
      {i: 2, j: 3, ww: 5, wt: 0, split: 3, tl: 0, ll: 14},
    ];
    const res = ratings.computeLadderRatings(4, pairs, {model: 'series', anchorIndex: 1});
    expect(res.elo[1]).toBeCloseTo(1500, 6);
    expect(res.elo[0]).toBeGreaterThan(res.elo[1]);
    expect(res.elo[3]).toBeGreaterThan(res.elo[2]);
    for (let k = 0; k < 4; k++) {
      expect(Number.isFinite(res.elo[k])).toBe(true);
      expect(res.eloStd[k]).toBeGreaterThan(0);
    }
  });

  test('recovers ground-truth Elo with tieNu from deterministic Monte Carlo series', () => {
    let state = 0x12345678;
    const rand = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 0x100000000;
    };
    const trueElos = [1350, 1500, 1620, 1740];
    const trueNu = 0.5;
    const pairs: ratings.PairMatchCounts[] = [];
    for (let i = 0; i < trueElos.length; i++) {
      for (let j = i + 1; j < trueElos.length; j++) {
        const d = (trueElos[i] - trueElos[j]) / ratings.ELO_SCALE;
        const eHalf = Math.exp(0.5 * d);
        const eNeg = 1 / eHalf;
        const denom = eHalf + eNeg + trueNu;
        const pW = eHalf / denom;
        const pT = trueNu / denom;
        let ww = 0;
        let split = 0;
        let ll = 0;
        for (let m = 0; m < 800; m++) {
          const u = rand();
          if (u < pW) ww++;
          else if (u < pW + pT) split++;
          else ll++;
        }
        pairs.push({i, j, ww, wt: 0, split, tl: 0, ll});
      }
    }
    const res = ratings.computeLadderRatings(4, pairs, {model: 'series', anchorIndex: 1});
    expect(Math.abs(res.tieNu - trueNu)).toBeLessThan(0.12);
    for (let i = 0; i < trueElos.length; i++) {
      expect(Math.abs(res.elo[i] - trueElos[i])).toBeLessThan(35);
    }
  });

  test('handles all-ties series pairs without NaN or divergence', () => {
    const res = ratings.computeLadderRatings(
      2,
      [{i: 0, j: 1, ww: 0, wt: 0, split: 20, tl: 0, ll: 0}],
      {model: 'series', anchorIndex: 0}
    );
    expect(res.elo[0]).toBeCloseTo(1500, 6);
    expect(res.elo[1]).toBeCloseTo(1500, 6);
    expect(Number.isFinite(res.eloStd[1])).toBe(true);
    expect(res.tieNu).toBeGreaterThan(0);
  });

  test('handles empty or single-agent series ladders gracefully', () => {
    const empty = ratings.computeLadderRatings(0, [], {model: 'series'});
    expect(empty.elo).toHaveLength(0);
    expect(empty.tieNu).toBe(0);
    const single = ratings.computeLadderRatings(1, [], {model: 'series'});
    expect(single.elo[0]).toBeCloseTo(1500, 6);
    expect(single.eloStd[0]).toBeCloseTo(350, 6);
    expect(single.gxe[0]).toBeCloseTo(50, 6);
    expect(single.tieNu).toBe(0);
  });

  test('matches indexed param, covariance, solver helpers for series model', () => {
    const pairs: ratings.PairMatchCounts[] = [
      {i: 0, j: 1, ww: 18, wt: 0, split: 4, tl: 0, ll: 6},
      {i: 0, j: 2, ww: 22, wt: 0, split: 2, tl: 0, ll: 4},
      {i: 1, j: 2, ww: 10, wt: 0, split: 5, tl: 0, ll: 11},
    ];
    const direct = ratings.computeLadderRatings(3, pairs, {model: 'series', anchorIndex: 1});
    const indexedPairs = pairs.map(p => ({
      lowVersionId: p.i + 10,
      highVersionId: p.j + 10,
      ww: p.ww,
      wt: 0,
      split: p.split,
      tl: 0,
      ll: p.ll,
    }));
    const entries = [0, 1, 2].map(i => ({
      versionId: i + 10,
      isAnchor: i === 1,
      elo: direct.elo[i],
    }));
    const params = ratings.estimateIndexedParams(entries, indexedPairs, {model: 'series'});
    expect(params.model).toBe('series');
    expect(params.tieNu).toBeCloseTo(direct.tieNu, 5);
    expect(params.sigmaTau).toBe(0);
    expect(params.tieKappa).toBe(0);

    const cov = ratings.computeIndexedCovariance(entries, indexedPairs, params);
    expect(cov.tieNu).toBeCloseTo(direct.tieNu, 5);
    for (let k = 0; k < direct.covariance.length; k++) {
      expect(cov.covariance[k]).toBeCloseTo(direct.covariance[k], 5);
    }

    const solved = ratings.solveIndexedRatings(entries, indexedPairs, {
      model: 'series',
    });
    expect(solved.tieNu).toBeCloseTo(direct.tieNu, 6);
    for (let i = 0; i < 3; i++) {
      expect(solved.theta[i]).toBeCloseTo(direct.theta[i], 5);
    }
  });

  test('converges jointly on wide-spread tied series independent of warm start', () => {
    const trueTheta = new Float64Array([-4, -2, 0, 2, 4]);
    const trueNu = 3.0;
    const pairs: ratings.PairMatchCounts[] = [];
    for (let i = 0; i < 5; i++) {
      for (let j = i + 1; j < 5; j++) {
        const d = trueTheta[i] - trueTheta[j];
        const eHalf = Math.exp(0.5 * d);
        const eNegHalf = 1 / eHalf;
        const denom = eHalf + eNegHalf + trueNu;
        const n = 200;
        const ww = Math.round((n * eHalf) / denom);
        const ll = Math.round((n * eNegHalf) / denom);
        const split = Math.max(0, n - ww - ll);
        pairs.push({i, j, ww, wt: 0, split, tl: 0, ll});
      }
    }
    const cold = ratings.computeLadderRatings(5, pairs, {model: 'series', anchorIndex: 2});
    const warm = ratings.computeLadderRatings(5, pairs, {
      model: 'series',
      anchorIndex: 2,
      warmStartTheta: trueTheta,
    });
    expect(Math.abs(cold.tieNu - warm.tieNu)).toBeLessThan(1e-5);
    for (let i = 0; i < 5; i++) {
      expect(Math.abs(cold.elo[i] - warm.elo[i])).toBeLessThan(1e-3);
    }
    const eps = 1e-6;
    const dNu =
      (seriesLogPosterior(cold.theta, pairs, cold.tieNu + eps) -
        seriesLogPosterior(cold.theta, pairs, cold.tieNu - eps)) / (2 * eps);
    expect(Math.abs(dNu)).toBeLessThan(1e-4);
  });

  test('preserves positive series variance without cancellation at extreme delta', () => {
    const vNoTie = ratings.matchScoreVariance(50, 0, 0, 'series', 0);
    const vWithTie = ratings.matchScoreVariance(50, 0, 0, 'series', 0.5);
    expect(vNoTie).toBeGreaterThan(0);
    expect(vWithTie).toBeGreaterThan(vNoTie);
    const cov = ratings.computeIndexedCovariance(
      [{versionId: 1, elo: 1500}, {versionId: 2, elo: 1500 + 50 * ratings.ELO_SCALE}],
      [{lowVersionId: 1, highVersionId: 2, ww: 10, wt: 0, split: 0, tl: 0, ll: 0}],
      {model: 'series', tieNu: 0}
    );
    expect(cov.degree[0]).toBeGreaterThan(0);
    expect(cov.degree[1]).toBeGreaterThan(0);
  });
});
