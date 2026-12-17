import {Child, Html} from '../dom';

import * as fmt from './format';

// Shared rating-scale math and SVG history chart renderer used identically by Node SSR
// (`server/render.tsx`) and browser client recalc (`static/ui/client-ladder.ts`).

export const ARENA_ANCHOR_ELO = 1500;
export const PS_BASE_ELO = 1000;
export const GXE_PRIOR_RD = 130;
export const MIN_ANCHOR_ELO = 1000;
export const MAX_ANCHOR_ELO = 3500;
// Same logistic-normal constant as `server/ratings.ts` and Pokémon Showdown's `api/src/ladder.ts`.
export const GXE_C = (3 * Math.LN10 * Math.LN10) / (400 * 400 * Math.PI * Math.PI);
export const RANKED_MAX_SE = 30;

export interface PsLadderReference {
  rank: number;
  format: string;
  elo: number;
  rpr: number;
  gxe: number;
  username: string;
  fetchedAt?: number;
}

export function clampAnchorElo(value: number): number {
  if (!Number.isFinite(value)) return ARENA_ANCHOR_ELO;
  return Math.max(MIN_ANCHOR_ELO, Math.min(MAX_ANCHOR_ELO, Math.round(value)));
}

// Maps an anchor Elo override onto Pokémon Showdown's Glicko-1 `rpr` scale using cached human
// ladder checkpoints (#100, #10, #1) anchored at PS's 0-game starting baseline (1000 Elo -> 1500
// rpr, 50.0% GXE):
//   - Valid checkpoints (`elo > 1000`, `rpr > 1500`) are sorted by ascending Elo and passed
//     through pool-adjacent-violators (PAVA) so non-monotonic individual `rpr` values across
//     ranks never cause GXE to decrease as anchor Elo rises.
//   - Between checkpoints (and from 1000 up to the lowest checkpoint), interpolates linearly;
//     below 1000 slopes 1:1 from `(1000, 1500)`.
//   - Above the highest checkpoint (`#1`), extrapolates with the overall `(1000, 1500) -> #1`
//     slope capped at 1 so steep low-Elo formats don't explode above PS #1.
//   - When no valid PS checkpoints exist, falls back to 1:1 mapping (`rpr = anchorElo`).
export function computePsAnchorRpr(
  anchorElo: number,
  psRefs?: readonly PsLadderReference[]
): number {
  const valid = (psRefs ?? [])
    .filter(ref => ref.elo > PS_BASE_ELO && ref.rpr > ARENA_ANCHOR_ELO)
    .sort((a, b) => a.elo - b.elo || b.rank - a.rank);
  if (valid.length === 0) return anchorElo;

  if (anchorElo <= PS_BASE_ELO) {
    return ARENA_ANCHOR_ELO + (anchorElo - PS_BASE_ELO);
  }

  const grouped: Array<{elo: number; rprSum: number; count: number}> = [];
  for (const ref of valid) {
    const prev = grouped[grouped.length - 1];
    if (prev?.elo === ref.elo) {
      prev.rprSum += ref.rpr;
      prev.count++;
    } else {
      grouped.push({elo: ref.elo, rprSum: ref.rpr, count: 1});
    }
  }

  const blocks: Array<{elos: number[]; rprSum: number; count: number}> = [
    {elos: [PS_BASE_ELO], rprSum: ARENA_ANCHOR_ELO, count: 1},
  ];
  for (const g of grouped) {
    blocks.push({elos: [g.elo], rprSum: g.rprSum, count: g.count});
    while (blocks.length >= 2) {
      const prev = blocks[blocks.length - 2];
      const cur = blocks[blocks.length - 1];
      if (prev.rprSum / prev.count <= cur.rprSum / cur.count) break;
      prev.elos.push(...cur.elos);
      prev.rprSum += cur.rprSum;
      prev.count += cur.count;
      blocks.pop();
    }
  }

  const knots: Array<{elo: number; rpr: number}> = [];
  for (const block of blocks) {
    const rpr = block.rprSum / block.count;
    for (const elo of block.elos) {
      knots.push({elo, rpr});
    }
  }

  for (let i = 1; i < knots.length; i++) {
    const a = knots[i - 1];
    const b = knots[i];
    if (anchorElo <= b.elo) {
      if (b.elo === a.elo) return b.rpr;
      return a.rpr + ((anchorElo - a.elo) * (b.rpr - a.rpr)) / (b.elo - a.elo);
    }
  }

  const top = knots[knots.length - 1];
  const topSlope = Math.min((top.rpr - ARENA_ANCHOR_ELO) / (top.elo - PS_BASE_ELO), 1);
  return top.rpr + (anchorElo - top.elo) * topSlope;
}

export function computeScaledElo(
  baseElo: number,
  anchorElo: number,
  hasPlayed = true
): number {
  if (!hasPlayed || anchorElo === ARENA_ANCHOR_ELO) return baseElo;
  return baseElo + (anchorElo - ARENA_ANCHOR_ELO);
}

export function computeScaledGxe(
  baseElo: number,
  se: number,
  anchorElo: number,
  psRefs?: readonly PsLadderReference[],
  hasPlayed = true
): number {
  if (!hasPlayed) return 50;
  const rAnchor = computePsAnchorRpr(anchorElo, psRefs);
  const r = rAnchor + (baseElo - ARENA_ANCHOR_ELO);
  const denom = 400 * Math.sqrt(1 + GXE_C * (se * se + GXE_PRIOR_RD * GXE_PRIOR_RD));
  return 100 / (1 + Math.pow(10, (ARENA_ANCHOR_ELO - r) / denom));
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatShortDay(dayUtc: string): string {
  const parts = dayUtc.split('-');
  if (parts.length !== 3) return dayUtc;
  const m = MONTHS[Number(parts[1]) - 1];
  const d = Number(parts[2]);
  return m && Number.isFinite(d) ? `${m} ${d}` : dayUtc;
}

function formatHistoryTick(epochSeconds: number, showTime: boolean): string {
  const day = formatShortDay(fmt.formatUtcDate(epochSeconds));
  if (!showTime) return day;
  const hh = String(new Date(epochSeconds * 1000).getUTCHours()).padStart(2, '0');
  return `${day} ${hh}:00`;
}

const HISTORY_NARROW_CHARS = 'ilIjtfr.,:;!\'| ()[]/-';
const HISTORY_WIDE_CHARS = 'MW@%…';

export function estimateLabelWidth(text: string, bold: boolean): number {
  // Approximate rendered SVG width (viewBox units at font-size 10.5) for proportional sans-serif
  // fonts (Roboto / Helvetica Neue / Arial), with small headroom for cross-OS metric variance.
  let width = 0;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (HISTORY_NARROW_CHARS.includes(ch)) {
      width += 3.5;
    } else if (HISTORY_WIDE_CHARS.includes(ch) || code >= 0x2e80) {
      width += 10.2;
    } else if ((code >= 65 && code <= 90) || ch === 'm' || ch === 'w') {
      width += 7.6;
    } else {
      width += 5.9;
    }
  }
  return Math.ceil(width * (bold ? 1.07 : 1));
}

export interface EloAxis {
  min: number;
  max: number;
  step: number;
}

export function computeEloAxis(elos: Iterable<number>, anchorElo = ARENA_ANCHOR_ELO): EloAxis {
  let minPt = Infinity;
  let maxPt = -Infinity;
  for (const elo of elos) {
    if (elo < minPt) minPt = elo;
    if (elo > maxPt) maxPt = elo;
  }
  const anchorLo = Math.floor((anchorElo - 100) / 100) * 100;
  const anchorHi = Math.ceil((anchorElo + 100) / 100) * 100;
  if (!Number.isFinite(minPt) || !Number.isFinite(maxPt)) {
    return {min: anchorLo, max: anchorHi, step: 100};
  }
  // Pad by 15 Elo so curves near a gridline keep breathing room without tripping an extra band.
  const pad = 15;
  let min = Math.floor(Math.min(anchorElo, minPt - pad) / 100) * 100;
  let max = Math.ceil(Math.max(anchorElo, maxPt + pad) / 100) * 100;
  if (max - min < 200) {
    min = Math.min(min, anchorLo);
    max = Math.max(max, anchorHi);
  }
  if (max - min <= 600) {
    return {min, max, step: 100};
  }
  // Above a 600-Elo spread, switch to 200-Elo ticks anchored on the anchor's 100-Elo band
  // (e.g., ..., 1300, 1500, 1700, ... when anchored at 1500) so tick labels never crowd the plot.
  const step = 200;
  const base = Math.round(anchorElo / 100) * 100;
  min = base - Math.ceil(Math.max(0, base - Math.min(anchorElo, minPt - pad)) / step) * step;
  max = base + Math.ceil(Math.max(0, Math.max(anchorElo, maxPt + pad) - base) / step) * step;
  return {min, max, step};
}

export interface ConfidenceBandPoint {
  x: number;
  elo: number;
  se: number;
  provisional: boolean;
}

export function renderConfidenceBand(opts: {
  id: string;
  points: readonly ConfidenceBandPoint[];
  mapY: (elo: number) => number;
  color: string;
  opacity: number;
}): {def?: Html; polygon: Html} {
  const {id, points, mapY, color, opacity} = opts;
  const upper = points.map(p => `${p.x},${mapY(p.elo + 1.96 * p.se)}`);
  const lower = [...points].reverse().map(p => `${p.x},${mapY(p.elo - 1.96 * p.se)}`);
  const polyPts = [...upper, ...lower].join(' ');

  const isProvisional = (p: ConfidenceBandPoint): boolean => p.provisional && p.se > RANKED_MAX_SE;
  const precisionOpacity = (se: number): number => {
    const ratio = RANKED_MAX_SE / se;
    return opacity * ratio * ratio;
  };
  const roundOpacity = (op: number): string => String(Math.round(op * 10000) / 10000);

  const x0 = points[0].x;
  const x1 = points[points.length - 1].x;
  const firstRankedIdx = points.findIndex(p => !isProvisional(p));
  const uniformProvisional =
    firstRankedIdx < 0 && points.every(p => Math.abs(p.se - points[0].se) < 1e-4);
  const allProvisionalEndOpacity =
    firstRankedIdx < 0 ? precisionOpacity(points[points.length - 1].se) : opacity;

  // Fade provisional bands linearly from `0` at the left edge of the plotted series so bands never
  // start with a hard vertical cliff even when an agent crosses `HISTORY_PLOT_MAX_SE` mid-bucket.
  // Graduated series ramp linearly to full `opacity` at the first ranked point; still-provisional
  // series ramp to their endpoint's `(RANKED_MAX_SE / se)^2` precision opacity (keeping uniform-SE
  // stubs as a faint flat fill so single-bucket curves remain visible).
  const opacities = points.map((p, idx) => {
    if (!isProvisional(p)) return opacity;
    if (firstRankedIdx > 0 && idx < firstRankedIdx) {
      const fadeSpan = points[firstRankedIdx].x - x0;
      return fadeSpan > 0 ? opacity * ((p.x - x0) / fadeSpan) : opacity;
    }
    if (firstRankedIdx < 0) {
      if (uniformProvisional || x1 <= x0) return precisionOpacity(p.se);
      return allProvisionalEndOpacity * ((p.x - x0) / (x1 - x0));
    }
    return precisionOpacity(p.se);
  });

  const allEqual = opacities.every(op => Math.abs(op - opacities[0]) < 1e-4);
  if (allEqual || x1 <= x0) {
    return {
      polygon: (
        <polygon points={polyPts} fill={color} fill-opacity={roundOpacity(opacities[0])} />
      ),
    };
  }

  const keyStops: Array<{x: number; op: number}> = [{x: points[0].x, op: opacities[0]}];
  for (let i = 1; i < points.length - 1; i++) {
    const prev = keyStops[keyStops.length - 1];
    const next = {x: points[i + 1].x, op: opacities[i + 1]};
    const dx = next.x - prev.x;
    const expected = dx > 0
      ? prev.op + ((points[i].x - prev.x) / dx) * (next.op - prev.op)
      : prev.op;
    if (Math.abs(opacities[i] - expected) > 1e-4) {
      keyStops.push({x: points[i].x, op: opacities[i]});
    }
  }
  keyStops.push({x: points[points.length - 1].x, op: opacities[points.length - 1]});

  const span = x1 - x0;
  const stops = keyStops.map(s => {
    const offset = `${Math.round(((s.x - x0) / span) * 10000) / 100}%`;
    return <stop offset={offset} stop-color={color} stop-opacity={roundOpacity(s.op)} />;
  });

  return {
    def: (
      <linearGradient id={id} x1='0%' y1='0%' x2='100%' y2='0%'>
        {stops}
      </linearGradient>
    ),
    polygon: <polygon points={polyPts} fill={`url(#${id})`} />,
  };
}

export function renderSeasonDividers(opts: {
  earliestBucketByLadder: ReadonlyMap<string, number>;
  latestBucketByLadder?: ReadonlyMap<string, number>;
  seasonStartFor?: (ladderId: string) => number | undefined;
  labelFor: (ladderId: string) => string | undefined;
  minBucket: number;
  maxBucket: number;
  xLeft: number;
  xRight: number;
  lineY1: number;
  lineY2: number;
  labelY: number;
  mapX: (bucketAt: number) => number;
}): {lines: Child[]; labels: Child[]} {
  const {
    earliestBucketByLadder, latestBucketByLadder, seasonStartFor, labelFor, minBucket, maxBucket,
    xLeft, xRight, lineY1, lineY2, labelY, mapX,
  } = opts;
  const lines: Child[] = [];
  const labels: Child[] = [];
  if (earliestBucketByLadder.size <= 1) return {lines, labels};
  const orderedSeasons = [...earliestBucketByLadder.entries()].sort((a, b) => a[1] - b[1]);
  const dividers = orderedSeasons.map(([lid, bAt], idx) => {
    if (idx === 0) return {lid, bAt, x: xLeft};
    // Place the changeover divider at the new ruleset's actual start boundary (when it lies cleanly
    // between the previous ruleset's end and the new ruleset's first plottable snapshot) so the
    // initial provisional ramp sits inside the new ruleset's span rather than the old one's.
    const prevLast = latestBucketByLadder?.get(orderedSeasons[idx - 1][0]);
    const rawStart = seasonStartFor?.(lid);
    const dividerBucket = rawStart !== undefined &&
      rawStart <= bAt &&
      (prevLast === undefined || rawStart >= prevLast)
      ? rawStart
      : bAt;
    return {lid, bAt: dividerBucket, x: mapX(dividerBucket)};
  });
  for (let sIdx = 0; sIdx < dividers.length; sIdx++) {
    const {lid, bAt, x} = dividers[sIdx];
    if (sIdx > 0 && bAt > minBucket && bAt < maxBucket) {
      lines.push(<line x1={x} y1={lineY1} x2={x} y2={lineY2} />);
    }
    const label = labelFor(lid);
    if (!label) continue;
    const spanStart = sIdx === 0 ? xLeft : x;
    const spanEnd = sIdx + 1 < dividers.length ? dividers[sIdx + 1].x : xRight;
    const spanWidth = spanEnd - spanStart;
    const estWidth = estimateLabelWidth(label, false);
    if (spanWidth >= estWidth + 8) {
      const half = estWidth / 2;
      const labelXPos = Math.max(
        spanStart + half + 4,
        Math.min(spanEnd - half - 4, (spanStart + spanEnd) / 2)
      );
      labels.push(<text x={Math.round(labelXPos * 10) / 10} y={labelY}>{label}</text>);
    }
  }
  return {lines, labels};
}

export interface PointSpec {
  ladderId?: string;
  bucketAt: number;
  versionId?: number;
  version?: string;
  elo: number;
  se: number;
  provisional: boolean;
}

export interface SeriesSpec {
  displayName: string;
  versionSuffix: string;
  color: string;
  bold: boolean;
  retired: boolean;
  points: PointSpec[];
}

export interface SeasonSpec {
  id: string;
  name: string;
  earliestBucket: number;
  latestBucket: number;
  startBucket?: number;
}

export interface Spec {
  ladderId: string;
  mode: string;
  ariaLabel: string;
  minBucket: number;
  maxBucket: number;
  nowBucket: number;
  allBuckets: number[];
  showTime: boolean;
  isArchived: boolean;
  stitchByAgent: boolean;
  series: SeriesSpec[];
  seasons?: SeasonSpec[];
}

export function renderNode(
  spec: Spec,
  anchorElo = ARENA_ANCHOR_ELO
): Html {
  const delta = anchorElo - ARENA_ANCHOR_ELO;
  const plottedElos: number[] = [];
  for (const s of spec.series) {
    for (const pt of s.points) plottedElos.push(pt.elo + delta);
  }
  const {min: axisMin, max: axisMax, step: axisStep} = computeEloAxis(plottedElos, anchorElo);

  const labelTextByIndex = new Map<number, string>();
  let maxLabelWidth = 0;
  for (let aIdx = 0; aIdx < spec.series.length; aIdx++) {
    const s = spec.series[aIdx];
    if (s.points.length === 0) continue;
    const lastElo = s.points[s.points.length - 1].elo + delta;
    const text = `${s.displayName}${s.versionSuffix} (${Math.round(lastElo)})`;
    labelTextByIndex.set(aIdx, text);
    const width = estimateLabelWidth(text, s.bold);
    if (width > maxLabelWidth) maxLabelWidth = width;
  }

  const chartWidth = 760;
  const labelGap = 7;
  const rightPad = 4;
  const yTop = 25;
  const yBottom = 205;
  const xLeft = 45;
  // Reserve only the right-hand gutter needed by this chart's actual series labels (capped so
  // wide names still leave room for the plot and short names keep the rightmost X tick in-bounds).
  const xRight = Math.max(560, Math.min(715, chartWidth - labelGap - maxLabelWidth - rightPad));
  const labelX = xRight + labelGap;

  const {minBucket, maxBucket, nowBucket, allBuckets, showTime, isArchived, stitchByAgent} = spec;
  const mapX = (bucketAt: number): number => {
    if (maxBucket <= minBucket) return xRight;
    const frac = (bucketAt - minBucket) / (maxBucket - minBucket);
    return Math.round((xLeft + frac * (xRight - xLeft)) * 10) / 10;
  };
  const mapY = (elo: number): number => {
    const clamped = Math.max(axisMin, Math.min(axisMax, elo));
    const frac = (axisMax - clamped) / Math.max(1, axisMax - axisMin);
    return Math.round((yTop + frac * (yBottom - yTop)) * 10) / 10;
  };

  const gridLines: Child[] = [];
  const yLabels: Child[] = [];
  let hasAnchorTick = false;
  for (let tick = axisMax; tick >= axisMin; tick -= axisStep) {
    const y = mapY(tick);
    if (tick === anchorElo) {
      hasAnchorTick = true;
      gridLines.push(
        <line
          x1={xLeft}
          y1={y}
          x2={xRight}
          y2={y}
          stroke-opacity='0.28'
          stroke-dasharray='3,3'
        />
      );
    } else {
      gridLines.push(<line x1={xLeft} y1={y} x2={xRight} y2={y} />);
    }
    yLabels.push(<text x='38' y={y + 4}>{tick}</text>);
  }
  if (!hasAnchorTick && anchorElo >= axisMin && anchorElo <= axisMax) {
    const ay = mapY(anchorElo);
    gridLines.push(
      <line
        x1={xLeft}
        y1={ay}
        x2={xRight}
        y2={ay}
        stroke-opacity='0.28'
        stroke-dasharray='3,3'
      />
    );
  }
  gridLines.push(<line x1={xLeft} y1='215' x2={xRight} y2='215' />);

  const xLabels: Child[] = [];
  if (maxBucket <= minBucket) {
    xLabels.push(<text x={xLeft} y='234'>{formatHistoryTick(minBucket, false)}</text>);
    const endLabel = isArchived ? formatHistoryTick(nowBucket, false) : 'Today';
    xLabels.push(<text x={xRight} y='234'>{endLabel}</text>);
  } else {
    const seenTickX = new Set<number>();
    const minTickGap = showTime ? 95 : 55;
    const tickCount = Math.min(5, allBuckets.length);
    for (let k = 0; k < tickCount; k++) {
      const targetSeconds = minBucket + (k / (tickCount - 1)) * (maxBucket - minBucket);
      let bestBucket = allBuckets[0];
      let bestDist = Infinity;
      for (const b of allBuckets) {
        const dist = Math.abs(b - targetSeconds);
        if (dist < bestDist) {
          bestDist = dist;
          bestBucket = b;
        }
      }
      const x = mapX(bestBucket);
      if ([...seenTickX].some(prevX => Math.abs(prevX - x) < minTickGap)) continue;
      seenTickX.add(x);
      const isEndNow =
        !isArchived && bestBucket === nowBucket && bestBucket === allBuckets[allBuckets.length - 1];
      const label = isEndNow
        ? (showTime ? 'Now' : 'Today')
        : formatHistoryTick(bestBucket, showTime);
      xLabels.push(<text x={x} y='234'>{label}</text>);
    }
  }

  interface LabelSpec {
    y: number;
    text: string;
    color: string;
    bold: boolean;
    retired: boolean;
  }

  const labelSpecs: LabelSpec[] = [];
  const svgDefs: Child[] = [];
  const svgElements: Child[] = [];
  const ciLeaderIdx = spec.series.findIndex(s => s.points.length >= 2);

  const ptLadder = (pt: PointSpec): string => pt.ladderId ?? spec.ladderId;

  for (let aIdx = spec.series.length - 1; aIdx >= 0; aIdx--) {
    const s = spec.series[aIdx];
    const pts = s.points;
    if (pts.length === 0) continue;
    const color = s.color;

    const coords = pts.length === 1 && maxBucket <= minBucket
      ? [
        {x: xLeft, y: mapY(pts[0].elo + delta), pt: pts[0]},
        {x: xRight, y: mapY(pts[0].elo + delta), pt: pts[0]},
      ]
      : pts.map(pt => ({x: mapX(pt.bucketAt), y: mapY(pt.elo + delta), pt}));

    if (aIdx === ciLeaderIdx && coords.length >= 2) {
      const seasonSegments: Array<typeof coords> = [];
      for (const c of coords) {
        const lastSeg = seasonSegments[seasonSegments.length - 1];
        if (lastSeg && ptLadder(lastSeg[0].pt) === ptLadder(c.pt)) {
          lastSeg.push(c);
        } else {
          seasonSegments.push([c]);
        }
      }
      seasonSegments.forEach((seg, segIdx) => {
        if (seg.length < 2) return;
        const band = renderConfidenceBand({
          id: seasonSegments.length > 1
            ? `history-ci-${spec.ladderId}-${spec.mode}-${segIdx}`
            : `history-ci-${spec.ladderId}-${spec.mode}`,
          points: seg.map(c => ({
            x: c.x,
            elo: c.pt.elo + delta,
            se: c.pt.se,
            provisional: c.pt.provisional,
          })),
          mapY,
          color,
          opacity: 0.1,
        });
        if (band.def) svgDefs.push(band.def);
        svgElements.push(band.polygon);
      });
    }

    const strokeW = aIdx === 0 ? '2.25' : aIdx === 1 ? '1.85' : '1.65';
    const isRetiredLine = s.retired;
    if (coords.length >= 2) {
      const runs: Array<{provisional: boolean; coords: typeof coords}> = [];
      for (let k = 1; k < coords.length; k++) {
        if (ptLadder(coords[k].pt) !== ptLadder(coords[k - 1].pt)) continue;
        const segProvisional = coords[k - 1].pt.provisional || coords[k].pt.provisional;
        const lastRun = runs[runs.length - 1];
        if (
          lastRun?.provisional === segProvisional &&
          lastRun.coords[lastRun.coords.length - 1] === coords[k - 1]
        ) {
          lastRun.coords.push(coords[k]);
        } else {
          runs.push({provisional: segProvisional, coords: [coords[k - 1], coords[k]]});
        }
      }
      for (const run of runs) {
        const polyPts = run.coords.map(c => `${c.x},${c.y}`).join(' ');
        // Dotted (`0.1,4.5` with round caps) marks provisional segments; dashed (`5,3`) marks
        // retired versions so the two states remain visually distinct when both appear.
        const dashArray = run.provisional
          ? '0.1,4.5'
          : isRetiredLine
            ? '5,3'
            : undefined;
        const strokeOpacity = isRetiredLine
          ? '0.65'
          : run.provisional
            ? '0.8'
            : undefined;
        svgElements.push(
          <polyline
            fill='none'
            stroke={color}
            stroke-width={strokeW}
            stroke-dasharray={dashArray}
            stroke-linecap={run.provisional ? 'round' : undefined}
            stroke-opacity={strokeOpacity}
            points={polyPts}
          />
        );
      }
      const singleSeasonBuckets = new Set(runs.flatMap(r => r.coords));
      for (const c of coords) {
        if (singleSeasonBuckets.has(c)) continue;
        svgElements.push(
          <circle
            cx={c.x}
            cy={c.y}
            r='3'
            fill={color}
            fill-opacity={isRetiredLine ? '0.65' : c.pt.provisional ? '0.8' : undefined}
          />
        );
      }
    } else {
      svgElements.push(
        <circle
          cx={coords[0].x}
          cy={coords[0].y}
          r='3'
          fill={color}
          fill-opacity={isRetiredLine ? '0.65' : coords[0].pt.provisional ? '0.8' : undefined}
        />
      );
    }

    if (stitchByAgent) {
      for (let k = 1; k < pts.length; k++) {
        if (
          ptLadder(pts[k]) === ptLadder(pts[k - 1]) &&
          pts[k].versionId !== pts[k - 1].versionId
        ) {
          const cx = mapX(pts[k].bucketAt);
          const cy = mapY(pts[k].elo + delta);
          svgElements.push(
            <circle cx={cx} cy={cy} r='2.5' fill={color}>
              <title>{pts[k].version ?? ''}</title>
            </circle>
          );
        }
      }
    }

    const lastCoord = coords[coords.length - 1];
    if (aIdx === 0 && coords.length >= 2) {
      svgElements.push(
        <circle
          cx={lastCoord.x}
          cy={lastCoord.y}
          r='3'
          fill={color}
          fill-opacity={isRetiredLine ? '0.65' : lastCoord.pt.provisional ? '0.8' : undefined}
        />
      );
    }

    labelSpecs.push({
      y: lastCoord.y + 3,
      text: labelTextByIndex.get(aIdx)!,
      color,
      bold: s.bold,
      retired: isRetiredLine,
    });
  }

  labelSpecs.sort((a, b) => a.y - b.y);
  const minGap = 12.5;
  for (let i = 1; i < labelSpecs.length; i++) {
    if (labelSpecs[i].y - labelSpecs[i - 1].y < minGap) {
      labelSpecs[i].y = labelSpecs[i - 1].y + minGap;
    }
  }
  if (labelSpecs.length > 0 && labelSpecs[labelSpecs.length - 1].y > 214) {
    labelSpecs[labelSpecs.length - 1].y = 214;
    for (let i = labelSpecs.length - 2; i >= 0; i--) {
      if (labelSpecs[i + 1].y - labelSpecs[i].y < minGap) {
        labelSpecs[i].y = Math.max(18, labelSpecs[i + 1].y - minGap);
      }
    }
  }

  const labelEls = labelSpecs.map(l => (
    <text
      x={labelX}
      y={Math.round(l.y * 10) / 10}
      fill={l.color}
      fill-opacity={l.retired ? '0.75' : undefined}
      font-size='10.5'
      font-weight={l.bold ? 'bold' : undefined}
    >
      {l.text}
    </text>
  ));

  const seasonDividers = spec.seasons && spec.seasons.length > 1
    ? (() => {
      const earliest = new Map<string, number>();
      const latest = new Map<string, number>();
      const startMap = new Map<string, number>();
      const nameMap = new Map<string, string>();
      for (const s of spec.seasons) {
        earliest.set(s.id, s.earliestBucket);
        latest.set(s.id, s.latestBucket);
        if (s.startBucket !== undefined) startMap.set(s.id, s.startBucket);
        nameMap.set(s.id, s.name);
      }
      return renderSeasonDividers({
        earliestBucketByLadder: earliest,
        latestBucketByLadder: latest,
        seasonStartFor: lid => startMap.get(lid),
        labelFor: lid => nameMap.get(lid),
        minBucket,
        maxBucket,
        xLeft,
        xRight,
        lineY1: yTop - 6,
        lineY2: yBottom + 10,
        labelY: yTop - 10,
        mapX,
      });
    })()
    : {lines: [], labels: []};

  return (
    <figure className='chart'>
      <svg viewBox={`0 0 ${chartWidth} 245`} role='img' aria-label={spec.ariaLabel}>
        {svgDefs.length > 0 && <defs>{svgDefs}</defs>}
        <g stroke='currentColor' stroke-opacity='0.12' stroke-width='1'>
          {gridLines}
        </g>
        {seasonDividers.lines.length > 0 && (
          <g stroke='currentColor' stroke-opacity='0.24' stroke-width='1' stroke-dasharray='3,3'>
            {seasonDividers.lines}
          </g>
        )}
        {seasonDividers.labels.length > 0 && (
          <g fill='currentColor' fill-opacity='0.5' font-size='10' text-anchor='middle'>
            {seasonDividers.labels}
          </g>
        )}
        <g fill='currentColor' fill-opacity='0.5' font-size='11' text-anchor='end'>
          {yLabels}
        </g>
        <g fill='currentColor' fill-opacity='0.5' font-size='11' text-anchor='middle'>
          {xLabels}
        </g>
        {svgElements}
        {labelEls}
      </svg>
    </figure>
  );
}
