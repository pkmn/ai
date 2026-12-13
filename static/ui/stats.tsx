import {Child} from '../dom';

import * as fmt from './format';

export interface StatsLadderEntry {
  slot: string;
  name: string;
  color: string;
}

export interface StatsDailyPoint {
  daySeconds: number;
  byLadder: Record<string, {matches: number; wallSeconds: number}>;
}

export interface StatsAgentRow {
  name: string;
  version: string;
  href?: string;
  elo?: number;
  eloCi?: number;
  matches: number;
  wallSeconds: number;
  sharePercent: number;
  thinkSeconds: number;
  thinkPercent: number;
  meanTurnMillis: number;
  avgTurns: number;
  brier?: number;
  brierDelta?: number;
  cleanPercent: number;
  secondary?: boolean;
  provisional?: boolean;
}

export type MatchRecordKind = 'upset' | 'counterpick' | 'longest-game' | 'fastest-win';

export interface MatchRecordHighlight {
  kind: MatchRecordKind;
  label: string;
  title: string;
  value: string;
  matchId?: string;
  matchHref?: string;
  subject: string;
  subjectHref?: string;
  subjectVersion?: string;
  subjectBold?: boolean;
  opponent?: string;
  opponentHref?: string;
  opponentVersion?: string;
  detail?: string;
  ladderSlot?: string;
  ladderName?: string;
  completedAt?: number;
  upsetWinnerElo?: number;
  upsetLoserElo?: number;
  upsetScore?: string;
}

export interface AgentRecordRow {
  agentId: number;
  slug: string;
  name: string;
  href?: string;
  ladderSlot?: string;
  ladderName?: string;
  active?: boolean;
  best?: boolean;
  peakElo?: number;
  peakEloCi?: number;
  peakEloVersion?: string;
  bestRank?: number;
  bestRankVersion?: string;
  bestRankLadder?: string;
  top1MaxSeconds: number;
  top1TotalSeconds: number;
  top1Live?: boolean;
  maxUnbeatenStreak: number;
  currentUnbeatenStreak: number;
  maxUnbeatenVersion?: string;
  maxUnbeatenLadder?: string;
  maxWinStreak: number;
  maxWinVersion?: string;
  maxWinLadder?: string;
  maxWinlessStreak: number;
  maxWinlessVersion?: string;
  maxWinlessLadder?: string;
  maxLossStreak: number;
  maxLossVersion?: string;
  maxLossLadder?: string;
  matches: number;
  tooltip?: string;
}

export function formatRecordVersionSuffix(version?: string, ladder?: string): string {
  if (version && ladder) return ` on ${version} (${ladder})`;
  if (version) return ` on ${version}`;
  if (ladder) return ` (${ladder})`;
  return '';
}

export interface ArenaStatsPayload {
  rankedMaxSe: number;
  ladders: StatsLadderEntry[];
  daily: StatsDailyPoint[];
  agentsByScope: Record<string, StatsAgentRow[]>;
  recordsByScope: Record<string, AgentRecordRow[]>;
  highlightsByScope: Record<string, MatchRecordHighlight[]>;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatStatsDay(seconds: number): string {
  const d = new Date(seconds * 1000);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

export function dailyMetricValue(
  day: StatsDailyPoint,
  slot: string,
  metric: 'matches' | 'hours'
): number {
  const c = day.byLadder[slot];
  if (!c) return 0;
  return metric === 'hours' ? c.wallSeconds / 3600 : c.matches;
}

const NICE_STEPS = [1, 2, 2.5, 5];
const DECIMAL_HOUR_STEPS = [1, 2, 5];

function niceStep(minStep: number, steps: readonly number[], integer: boolean): number {
  const mag = Math.pow(10, Math.floor(Math.log10(minStep)));
  for (let m = mag; Number.isFinite(m); m *= 10) {
    for (const s of steps) {
      const cand = Math.round(s * m * 1e9) / 1e9;
      if (integer && !Number.isInteger(cand)) continue;
      if (cand >= minStep - 1e-12) return cand;
    }
  }
  return minStep;
}

function niceTicks(
  target: number,
  steps: readonly number[],
  integer: boolean,
  minIntervals: number
): number[] {
  const step = niceStep(target / 5, steps, integer);
  const intervals = Math.max(minIntervals, Math.ceil(target / step - 1e-9));
  return Array.from({length: intervals + 1}, (_, i) => Math.round(i * step * 1e9) / 1e9);
}

function throughputAxis(
  peak: number,
  metric: 'matches' | 'hours'
): {ticks: number[]; decimalHours: boolean} {
  if (metric === 'hours') {
    if (peak > 20 && peak <= 24) return {ticks: [0, 6, 12, 18, 24], decimalHours: false};
    if (peak <= 2.5) {
      return {
        ticks: niceTicks(Math.max(0.4, peak), DECIMAL_HOUR_STEPS, false, 4),
        decimalHours: true,
      };
    }
    return {ticks: niceTicks(Math.max(3, peak), NICE_STEPS, true, 3), decimalHours: false};
  }
  return {ticks: niceTicks(Math.max(4, peak), NICE_STEPS, true, 3), decimalHours: false};
}

export function renderThroughputChartNode(opts: {
  daily: readonly StatsDailyPoint[];
  ladders: readonly StatsLadderEntry[];
  metric: 'matches' | 'hours';
  range: number;
}): {node: Child; slice: StatsDailyPoint[]} {
  const {daily, ladders, metric, range} = opts;
  if (daily.length === 0) {
    return {
      node: <p className='muted empty-state'>No matches recorded yet.</p>,
      slice: [],
    };
  }
  const slice = range > 0 ? daily.slice(-range) : [...daily];
  const totals = slice.map(
    d => ladders.reduce((s, l) => s + dailyMetricValue(d, l.slot, metric), 0)
  );
  const peak = Math.max(0, ...totals);
  const {ticks: tickVals, decimalHours} = throughputAxis(peak, metric);
  const maxVal = tickVals[tickVals.length - 1];

  const W = 780;
  const H = 175;
  const padL = 40;
  const padR = 10;
  const padT = 10;
  const padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const step = plotW / slice.length;
  const barW = Math.max(4, Math.min(28, step - 3));
  const labelEvery = Math.max(1, Math.ceil(slice.length / 7));
  const stackOrder = [...ladders].reverse();

  const ticks = tickVals.map((val, idx) => {
    const y = padT + plotH - (val / maxVal) * plotH;
    const lbl = metric === 'hours'
      ? (idx === 0 ? '0h' : decimalHours ? `${val.toFixed(1)}h` : `${Math.round(val)}h`)
      : String(Math.round(val));
    return (
      <>
        <line
          x1={padL}
          x2={W - padR}
          y1={y.toFixed(1)}
          y2={y.toFixed(1)}
          stroke='currentColor'
          strokeOpacity={idx === 0 ? '0.2' : '0.1'}
          strokeDasharray={idx === 0 ? undefined : '3,3'}
        />
        <text
          x={padL - 6}
          y={(y + 3.5).toFixed(1)}
          textAnchor='end'
          fontSize='11'
          fill='currentColor'
          fillOpacity='0.55'
        >
          {lbl}
        </text>
      </>
    );
  });

  const bars = slice.map((d, idx) => {
    const x = padL + idx * step + (step - barW) / 2;
    const segs: Array<{l: StatsLadderEntry; v: number}> = [];
    for (const l of stackOrder) {
      const v = dailyMetricValue(d, l.slot, metric);
      if (v > 0) segs.push({l, v});
    }
    let cum = 0;
    const segNodes = segs.map((seg, sIdx) => {
      const barH = Math.max(0.8, (seg.v / maxVal) * plotH);
      const y = padT + plotH - ((cum + seg.v) / maxVal) * plotH;
      cum += seg.v;
      if (sIdx === segs.length - 1) {
        const r = Math.min(2.5, barW / 2, barH);
        const x0 = x;
        const x1 = x + barW;
        const y0 = y;
        const y1 = y + barH;
        const path =
          `M${x0.toFixed(1)},${y1.toFixed(1)} V${(y0 + r).toFixed(1)} ` +
          `A${r.toFixed(1)},${r.toFixed(1)} 0 0 1 ${(x0 + r).toFixed(1)},${y0.toFixed(1)} ` +
          `H${(x1 - r).toFixed(1)} ` +
          `A${r.toFixed(1)},${r.toFixed(1)} 0 0 1 ${x1.toFixed(1)},${(y0 + r).toFixed(1)} ` +
          `V${y1.toFixed(1)} Z`;
        return (
          <path
            d={path}
            fill={seg.l.color}
            opacity='0.88'
            data-day={idx}
            className='tp-bar'
          />
        );
      }
      return (
        <rect
          x={x.toFixed(1)}
          y={y.toFixed(1)}
          width={barW.toFixed(1)}
          height={barH.toFixed(1)}
          fill={seg.l.color}
          opacity='0.88'
          data-day={idx}
          className='tp-bar'
        />
      );
    });
    const showLabel =
      idx === slice.length - 1 ||
      (idx % labelEvery === 0 && (slice.length - 1 - idx) * step >= 46);
    return (
      <>
        {segNodes}
        {showLabel && (
          <text
            x={(x + barW / 2).toFixed(1)}
            y={H - 5}
            textAnchor='middle'
            fontSize='11'
            fill='currentColor'
            fillOpacity='0.55'
          >
            {formatStatsDay(d.daySeconds)}
          </text>
        )}
      </>
    );
  });

  return {
    node: (
      <svg viewBox={`0 0 ${W} ${H}`} role='img' aria-label='Daily throughput'>
        {ticks}
        {bars}
      </svg>
    ),
    slice,
  };
}

export function renderThroughputTooltipNode(
  d: StatsDailyPoint,
  ladders: readonly StatsLadderEntry[],
  metric: 'matches' | 'hours'
): Child {
  const tot = ladders.reduce((s, l) => s + dailyMetricValue(d, l.slot, metric), 0);
  const totTxt = metric === 'hours' ? `${tot.toFixed(1)}h` : `${Math.round(tot)} matches`;
  return (
    <>
      <div className='tip-head'>
        <strong>{formatStatsDay(d.daySeconds)}</strong> · {totTxt}
      </div>
      {ladders.map(l => {
        const v = dailyMetricValue(d, l.slot, metric);
        if (v <= 0) return undefined;
        const vTxt = metric === 'hours' ? `${v.toFixed(1)}h` : String(Math.round(v));
        return (
          <div className='tip-row'>
            <span>
              <i className='swatch' style={`background:${l.color}`} />
              {l.name}
            </span>
            <span>{vTxt}</span>
          </div>
        );
      })}
    </>
  );
}

export type ScatterPoint = StatsAgentRow & {elo: number};

export function renderScatterChartNode(opts: {
  rows: readonly StatsAgentRow[];
  ladders: readonly StatsLadderEntry[];
  scope: string;
}): {node: Child | undefined; points: ScatterPoint[]} {
  const {rows, ladders, scope} = opts;
  if (scope === 'all') return {node: undefined, points: []};
  const pts = rows.filter(
    (r): r is ScatterPoint => typeof r.elo === 'number' && r.meanTurnMillis > 0
  );
  if (pts.length === 0) return {node: undefined, points: []};

  const ladder = ladders.find(l => l.slot === scope);
  const frontierColor = ladder?.color || 'var(--hl-symbol)';
  const dotColor = `color-mix(in oklab, ${frontierColor} 45%, var(--bg-color))`;
  const W = 780;
  const H = 195;
  const padL = 44;
  const padR = 24;
  const padT = 14;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const minMillis = Math.max(0.7, Math.min(...pts.map(p => p.meanTurnMillis)) * 0.7);
  const maxMillis = Math.max(minMillis * 4, Math.max(...pts.map(p => p.meanTurnMillis)) * 1.35);
  const minLog = Math.log10(minMillis);
  const maxLog = Math.log10(maxMillis);
  const elos = pts.map(p => p.elo);
  const minElo = Math.floor((Math.min(...elos) - 60) / 100) * 100;
  const maxElo = Math.ceil((Math.max(...elos) + 60) / 100) * 100;
  const logSpan = Math.max(0.01, maxLog - minLog);
  const eloSpan = Math.max(1, maxElo - minElo);
  const xOf = (millis: number) => {
    const frac = (Math.log10(Math.max(minMillis, millis)) - minLog) / logSpan;
    return Math.max(padL, Math.min(padL + plotW, padL + frac * plotW));
  };
  const yOf = (elo: number) => padT + plotH - ((elo - minElo) / eloSpan) * plotH;

  const bySpeed = [...pts].sort(
    (a, b) => a.meanTurnMillis - b.meanTurnMillis || b.elo - a.elo
  );
  const pareto: ScatterPoint[] = [];
  let best = -Infinity;
  for (const p of bySpeed) {
    if (p.elo > best) {
      pareto.push(p);
      best = p.elo;
    }
  }
  const maxWall = Math.max(1, ...pts.map(p => p.wallSeconds));

  const eloStep = maxElo - minElo > 600 ? 200 : 100;
  const eloTicks: number[] = [];
  for (let e = minElo; e <= maxElo; e += eloStep) eloTicks.push(e);

  const millisTicks = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]
    .filter(v => v >= minMillis && v <= maxMillis);

  const placed = pts.map(p => {
    const cx = xOf(p.meanTurnMillis);
    const cy = yOf(p.elo);
    const r = 4 + Math.sqrt(p.wallSeconds / maxWall) * 5;
    return {x: cx - r - 2, y: cy - r - 2, w: (r + 2) * 2, h: (r + 2) * 2};
  });
  const overlaps = (x1: number, y1: number, w1: number, h1: number) => placed.some(
    b => !(x1 + w1 < b.x || x1 > b.x + b.w || y1 + h1 < b.y || y1 > b.y + b.h)
  );
  const nameCounts = new Map<string, number>();
  for (const p of pts) nameCounts.set(p.name, (nameCounts.get(p.name) || 0) + 1);

  const dotNodes = pts.map((p, idx) => {
    const cx = xOf(p.meanTurnMillis);
    const cy = yOf(p.elo);
    const r = 4 + Math.sqrt(p.wallSeconds / maxWall) * 5;
    const isPareto = pareto.includes(p);
    const fill = isPareto ? frontierColor : dotColor;
    const label = (nameCounts.get(p.name) || 0) > 1 ? `${p.name} ${p.version}` : p.name;
    const lw = label.length * 6.6 + 6;
    const lh = 14;
    const cands = [
      {tx: cx + r + 5, ty: cy + 3.5, anchor: 'start', bx: cx + r + 5, by: cy - 7},
      {tx: cx - r - 5, ty: cy + 3.5, anchor: 'end', bx: cx - r - 5 - lw, by: cy - 7},
      {tx: cx, ty: cy - r - 5, anchor: 'middle', bx: cx - lw / 2, by: cy - r - 16},
      {tx: cx, ty: cy + r + 13, anchor: 'middle', bx: cx - lw / 2, by: cy + r + 2},
      {tx: cx + r + 5, ty: cy - r - 3, anchor: 'start', bx: cx + r + 5, by: cy - r - 14},
      {tx: cx - r - 5, ty: cy - r - 3, anchor: 'end', bx: cx - r - 5 - lw, by: cy - r - 14},
      {tx: cx + r + 5, ty: cy + r + 12, anchor: 'start', bx: cx + r + 5, by: cy + r + 1},
      {tx: cx - r - 5, ty: cy + r + 12, anchor: 'end', bx: cx - r - 5 - lw, by: cy + r + 1},
    ].filter(c => c.bx >= padL && c.bx + lw <= W - 4 && c.by >= 2 && c.by + lh <= H - 18);
    const fallbackBx = Math.max(padL, Math.min(W - 4 - lw, cx + r + 4));
    const pick = cands.find(c => !overlaps(c.bx, c.by, lw, lh)) || cands[0] || {
      tx: fallbackBx, ty: cy + 3.5, anchor: 'start', bx: fallbackBx, by: cy - 6,
    };
    placed.push({x: pick.bx, y: pick.by, w: lw, h: lh});
    return (
      <>
        <circle
          cx={cx.toFixed(1)}
          cy={cy.toFixed(1)}
          r={r.toFixed(1)}
          fill={fill}
          fillOpacity={isPareto ? '0.95' : '0.92'}
          stroke='var(--bg-color)'
          strokeWidth='1.5'
          className='sc-dot'
          data-idx={idx}
        />
        <text
          x={pick.tx.toFixed(1)}
          y={pick.ty.toFixed(1)}
          textAnchor={pick.anchor}
          fontSize='11'
          fill='currentColor'
          fillOpacity='0.85'
        >
          {label}
        </text>
      </>
    );
  });

  const poly = pareto.length > 1
    ? pareto.map(p => `${xOf(p.meanTurnMillis).toFixed(1)},${yOf(p.elo).toFixed(1)}`).join(' ')
    : undefined;

  return {
    node: (
      <svg viewBox={`0 0 ${W} ${H}`} role='img' aria-label='Elo vs turn latency'>
        {eloTicks.map(e => {
          const y = yOf(e);
          return (
            <>
              <line
                x1={padL}
                x2={W - padR}
                y1={y.toFixed(1)}
                y2={y.toFixed(1)}
                stroke='currentColor'
                strokeOpacity={e === 1500 ? '0.24' : '0.1'}
                strokeDasharray={e === 1500 ? '4,3' : '2,3'}
              />
              <text
                x={padL - 6}
                y={(y + 3.5).toFixed(1)}
                textAnchor='end'
                fontSize='11'
                fill='currentColor'
                fillOpacity='0.55'
              >
                {e}
              </text>
            </>
          );
        })}
        {millisTicks.map(millis => {
          const x = xOf(millis);
          return (
            <>
              <line
                x1={x.toFixed(1)}
                x2={x.toFixed(1)}
                y1={padT}
                y2={padT + plotH}
                stroke='currentColor'
                strokeOpacity='0.08'
              />
              <text
                x={x.toFixed(1)}
                y={H - 5}
                textAnchor='middle'
                fontSize='11'
                fill='currentColor'
                fillOpacity='0.55'
              >
                {millis}ms
              </text>
            </>
          );
        })}
        {poly && (
          <polyline
            points={poly}
            fill='none'
            stroke={frontierColor}
            strokeWidth='1.5'
            strokeDasharray='4,3'
            opacity='0.8'
          />
        )}
        {dotNodes}
      </svg>
    ),
    points: pts,
  };
}

export function renderScatterTooltipNode(p: ScatterPoint): Child {
  const eloText = typeof p.eloCi === 'number' ? `${p.elo} ±${p.eloCi}` : String(p.elo);
  return (
    <>
      <div className='tip-head'>
        <strong>{p.name}</strong> <code>{p.version}</code>
      </div>
      <div className='tip-row'>
        <span>Elo</span>
        <span>{eloText}</span>
      </div>
      <div className='tip-row'>
        <span>Turn</span>
        <span>{p.meanTurnMillis}ms</span>
      </div>
      <div className='tip-row'>
        <span>Wall / Think</span>
        <span>{fmt.formatHours(p.wallSeconds)} / {fmt.formatHours(p.thinkSeconds)}</span>
      </div>
    </>
  );
}

export function renderStatsAgentRowsNode(opts: {
  rows: readonly StatsAgentRow[];
  sortKey: keyof StatsAgentRow;
  sortDir: number;
  rankedMaxSe: number;
}): Child {
  const {rows, sortKey, sortDir, rankedMaxSe} = opts;
  if (rows.length === 0) {
    return (
      <tr>
        <td colSpan={10} className='muted empty-state'>No matches recorded yet.</td>
      </tr>
    );
  }
  const sorted = [...rows].sort((a, b) => {
    if (sortKey === 'name') {
      return (a.name.localeCompare(b.name) || a.version.localeCompare(b.version)) * sortDir;
    }
    const av = a[sortKey];
    const bv = b[sortKey];
    const na = typeof av === 'number' ? av : (sortDir > 0 ? 1e9 : -1e9);
    const nb = typeof bv === 'number' ? bv : (sortDir > 0 ? 1e9 : -1e9);
    return (na - nb) * sortDir || a.name.localeCompare(b.name) ||
      a.version.localeCompare(b.version);
  });

  return (
    <>
      {sorted.map(a => {
        const isSecondary = Boolean(a.secondary);
        const isProvisional = Boolean(a.provisional);
        const bold = !isSecondary && !isProvisional;
        const rowClasses: string[] = [];
        if (isProvisional) rowClasses.push('provisional');
        if (isSecondary) rowClasses.push('secondary');
        const cleanCls = isSecondary ? '' : (a.cleanPercent >= 99 ? 'yes' : 'warn');
        return (
          <tr
            className={rowClasses.length > 0 ? rowClasses.join(' ') : undefined}
            title={isProvisional ? `Provisional (SE > ${rankedMaxSe} Elo)` : undefined}
          >
            <td>
              {fmt.renderAgentLink(a.name, a.href, bold)}{' '}
              <span className='agent-ver'>
                <code className='muted'>{a.version}</code>
              </span>
            </td>
            <td className='num'>
              {typeof a.elo === 'number' ? (
                <>
                  {bold ? <strong>{a.elo}</strong> : a.elo}
                  {typeof a.eloCi === 'number' && (
                    <> <span className='muted'>±{a.eloCi}</span></>
                  )}
                </>
              ) : (
                <span className='muted'>—</span>
              )}
            </td>
            <td className='num'>{a.matches.toLocaleString('en-US')}</td>
            <td className='num'>
              {bold
                ? <strong>{fmt.formatHours(a.wallSeconds)}</strong>
                : fmt.formatHours(a.wallSeconds)}{' '}
              <span className='muted'>({a.sharePercent.toFixed(1)}%)</span>
            </td>
            <td className='num'>
              {fmt.formatHours(a.thinkSeconds)}{' '}
              <span className='muted'>({Math.round(a.thinkPercent)}%)</span>
            </td>
            <td className='num'>{a.meanTurnMillis}ms</td>
            <td className='num'>{a.avgTurns.toFixed(1)}</td>
            <td className='num'>
              {typeof a.brier === 'number' ? a.brier.toFixed(3) : <span className='muted'>—</span>}
            </td>
            <td className='num'>
              {typeof a.brierDelta === 'number'
                ? fmt.formatSignedBrier(a.brierDelta)
                : <span className='muted'>—</span>}
            </td>
            <td className={cleanCls ? `num ${cleanCls}` : 'num'}>
              {a.cleanPercent.toFixed(1)}%
            </td>
          </tr>
        );
      })}
    </>
  );
}

export function formatReignDuration(seconds: number): string {
  if (seconds <= 0) return '—';
  if (seconds >= 86400) return `${(seconds / 86400).toFixed(1)}d`;
  const hours = Math.max(1, Math.round(seconds / 3600));
  return `${hours}h`;
}

export function renderMatchRecordsRowsNode(opts: {
  highlights: readonly MatchRecordHighlight[];
  showLadder?: boolean;
}): Child {
  const {highlights, showLadder = false} = opts;
  if (highlights.length === 0) {
    return (
      <tr>
        <td colSpan={4} className='muted empty-state'>No records yet.</td>
      </tr>
    );
  }
  return (
    <>
      {highlights.map(rec => {
        const boldSubj = rec.subjectBold !== false;
        const matchBody = rec.matchHref ? (
          <a href={rec.matchHref} className='subtle'>
            {boldSubj ? <strong>{rec.subject}</strong> : rec.subject}
            {rec.subjectVersion && (
              <>
                {' '}
                <code className='muted records-hide-sm'>{rec.subjectVersion}</code>
              </>
            )}
            {rec.opponent && (
              <>
                {' '}
                <span className='muted'>vs.</span>{' '}
                {rec.opponent}
                {rec.opponentVersion && (
                  <>
                    {' '}
                    <code className='muted records-hide-sm'>{rec.opponentVersion}</code>
                  </>
                )}
              </>
            )}
            {rec.detail && (
              <span className='muted records-hide-sm'> ({rec.detail})</span>
            )}
          </a>
        ) : (
          <>
            {fmt.renderAgentLink(rec.subject, rec.subjectHref, boldSubj)}
            {rec.subjectVersion && (
              <>
                {' '}
                <code className='muted records-hide-sm'>{rec.subjectVersion}</code>
              </>
            )}
            {rec.opponent && (
              <>
                {' '}
                <span className='muted'>vs.</span>{' '}
                {fmt.renderAgentLink(rec.opponent, rec.opponentHref, false)}
                {rec.opponentVersion && (
                  <>
                    {' '}
                    <code className='muted records-hide-sm'>{rec.opponentVersion}</code>
                  </>
                )}
              </>
            )}
            {rec.detail && (
              <span className='muted records-hide-sm'> ({rec.detail})</span>
            )}
          </>
        );
        return (
          <tr
            title={rec.title}
            data-upset-winner-elo={
              rec.upsetWinnerElo !== undefined ? String(rec.upsetWinnerElo) : undefined
            }
            data-upset-loser-elo={
              rec.upsetLoserElo !== undefined ? String(rec.upsetLoserElo) : undefined
            }
            data-upset-score={rec.upsetScore}
          >
            <td><strong>{rec.label}</strong></td>
            <td className='num'>{rec.value}</td>
            <td className='record-match-cell'>{matchBody}</td>
            {showLadder ? (
              <td className='num records-hide-sm'>
                {rec.ladderName
                  ? <tt className='muted'>{rec.ladderName}</tt>
                  : <span className='muted'>—</span>}
              </td>
            ) : (
              <td className='num muted records-hide-sm'>
                {rec.completedAt !== undefined ? formatStatsDay(rec.completedAt) : '—'}
              </td>
            )}
          </tr>
        );
      })}
    </>
  );
}

export type AgentRecordSortKey =
  'name' |
  'peakElo' |
  'bestRank' |
  'top1MaxSeconds' |
  'maxUnbeatenStreak' |
  'maxWinStreak' |
  'maxWinlessStreak' |
  'maxLossStreak' |
  'matches';

export function renderAgentRecordRowsNode(opts: {
  rows: readonly AgentRecordRow[];
  sortKey: AgentRecordSortKey;
  sortDir: number;
  showLadder?: boolean;
  includeMatches?: boolean;
  omitEmptyRow?: boolean;
}): Child {
  const {
    rows,
    sortKey,
    sortDir,
    showLadder = false,
    includeMatches = false,
    omitEmptyRow = false,
  } = opts;
  const colSpan = 8 + (showLadder ? 1 : 0) + (includeMatches ? 1 : 0);
  if (rows.length === 0) {
    if (omitEmptyRow) return undefined;
    return (
      <tr>
        <td colSpan={colSpan} className='muted empty-state'>No records yet.</td>
      </tr>
    );
  }
  const sorted = [...rows].sort((a, b) => {
    if (sortKey === 'name') {
      return a.name.localeCompare(b.name) * sortDir;
    }
    const av = a[sortKey];
    const bv = b[sortKey];
    const na = typeof av === 'number' ? av : (sortDir > 0 ? 1e9 : -1e9);
    const nb = typeof bv === 'number' ? bv : (sortDir > 0 ? 1e9 : -1e9);
    return (na - nb) * sortDir || a.name.localeCompare(b.name);
  });

  return (
    <>
      {sorted.map(r => {
        const isRetired = r.active === false;
        const peakEloTitle = r.peakElo !== undefined
          ? `Peak Elo: ${r.peakElo}${r.peakEloCi !== undefined ? ` ±${r.peakEloCi}` : ''}` +
            formatRecordVersionSuffix(r.peakEloVersion)
          : 'Peak Elo: Provisional';
        const bestRankTitle = r.bestRank !== undefined
          ? `Best rank: #${r.bestRank}` +
            formatRecordVersionSuffix(r.bestRankVersion, r.bestRankLadder)
          : undefined;
        const reignTitle = r.top1MaxSeconds > 0
          ? `Longest continuous #1 reign: ${formatReignDuration(r.top1MaxSeconds)}` +
            `${r.top1Live ? ' (ongoing)' : ''} · ` +
            `Total #1: ${formatReignDuration(r.top1TotalSeconds)}`
          : undefined;
        const unbeatenLive = r.maxUnbeatenStreak > 0 &&
          r.currentUnbeatenStreak === r.maxUnbeatenStreak;
        const unbeatenSuffix = formatRecordVersionSuffix(r.maxUnbeatenVersion, r.maxUnbeatenLadder);
        const unbeatenTitle = r.maxUnbeatenStreak > 0
          ? unbeatenLive
            ? `Longest unbeaten streak: ${r.maxUnbeatenStreak}${unbeatenSuffix} (ongoing)`
            : r.currentUnbeatenStreak > 0
              ? `Longest unbeaten streak: ${r.maxUnbeatenStreak}${unbeatenSuffix} · ` +
                `Current: ${r.currentUnbeatenStreak}`
              : `Longest unbeaten streak: ${r.maxUnbeatenStreak}${unbeatenSuffix}`
          : undefined;
        const winlessTitle = r.maxWinlessStreak > 0
          ? `Longest winless streak: ${r.maxWinlessStreak}` +
            formatRecordVersionSuffix(r.maxWinlessVersion, r.maxWinlessLadder)
          : undefined;
        const winTitle = r.maxWinStreak > 0
          ? `Longest win streak: ${r.maxWinStreak}` +
            formatRecordVersionSuffix(r.maxWinVersion, r.maxWinLadder)
          : undefined;
        const lossTitle = r.maxLossStreak > 0
          ? `Longest loss streak: ${r.maxLossStreak}` +
            formatRecordVersionSuffix(r.maxLossVersion, r.maxLossLadder)
          : undefined;
        return (
          <tr
            className={isRetired ? 'secondary hide' : undefined}
            data-active={r.active ? 'true' : undefined}
            data-best={r.best ? 'true' : undefined}
            data-retired={isRetired ? 'true' : undefined}
            data-peak-elo={r.peakElo !== undefined ? String(r.peakElo) : undefined}
            data-peak-elo-ci={r.peakEloCi !== undefined ? String(r.peakEloCi) : undefined}
            data-peak-elo-version={r.peakEloVersion}
            title={r.tooltip}
          >
            <td data-val={r.name.toLowerCase()}>
              {fmt.renderAgentLink(r.name, r.href, !isRetired)}
              {isRetired && (
                <>
                  {' '}
                  <span className='muted'>(retired)</span>
                </>
              )}
            </td>
            {showLadder && (
              <td className='records-hide-sm' data-val={(r.ladderName ?? '').toLowerCase()}>
                {r.ladderName
                  ? <tt className='muted'>{r.ladderName}</tt>
                  : <span className='muted'>—</span>}
              </td>
            )}
            <td
              className='num'
              data-val={r.peakElo !== undefined ? String(r.peakElo) : ''}
              data-peak-elo={r.peakElo !== undefined ? String(r.peakElo) : undefined}
              data-peak-elo-ci={r.peakEloCi !== undefined ? String(r.peakEloCi) : undefined}
              data-peak-elo-version={r.peakEloVersion}
              title={peakEloTitle}
            >
              {r.peakElo !== undefined ? (
                <>
                  <strong className='elo-val'>{r.peakElo}</strong>
                  {r.peakEloCi !== undefined && (
                    <span className='muted records-hide-sm'> ±{r.peakEloCi}</span>
                  )}
                </>
              ) : (
                <span className='muted'>—</span>
              )}
            </td>
            <td
              className='num records-hide-sm'
              data-val={r.bestRank !== undefined ? String(r.bestRank) : ''}
              title={bestRankTitle}
            >
              {r.bestRank !== undefined ? `#${r.bestRank}` : <span className='muted'>—</span>}
            </td>
            <td
              className='num'
              data-val={String(r.top1MaxSeconds)}
              title={reignTitle}
            >
              {r.top1MaxSeconds > 0 ? (
                r.top1Live ? (
                  <span className='yes'>{formatReignDuration(r.top1MaxSeconds)}</span>
                ) : (
                  formatReignDuration(r.top1MaxSeconds)
                )
              ) : (
                <span className='muted'>—</span>
              )}
            </td>
            <td
              className='num'
              data-val={String(r.maxUnbeatenStreak)}
              title={unbeatenTitle}
            >
              {r.maxUnbeatenStreak > 0 ? (
                unbeatenLive
                  ? <span className='yes'>{r.maxUnbeatenStreak}</span>
                  : <strong>{r.maxUnbeatenStreak}</strong>
              ) : (
                <span className='muted'>—</span>
              )}
            </td>
            <td
              className='num records-hide-sm muted'
              data-val={String(r.maxWinlessStreak)}
              title={winlessTitle}
            >
              {r.maxWinlessStreak > 0 ? r.maxWinlessStreak : '—'}
            </td>
            <td className='num' data-val={String(r.maxWinStreak)} title={winTitle}>
              {r.maxWinStreak > 0 ? r.maxWinStreak : <span className='muted'>—</span>}
            </td>
            <td
              className='num records-hide-sm muted'
              data-val={String(r.maxLossStreak)}
              title={lossTitle}
            >
              {r.maxLossStreak > 0 ? r.maxLossStreak : '—'}
            </td>
            {includeMatches && (
              <td className='num records-hide-sm' data-val={String(r.matches)}>
                {r.matches.toLocaleString('en-US')}
              </td>
            )}
          </tr>
        );
      })}
    </>
  );
}
