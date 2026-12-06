import type * as arena from '../../server/arena';
import {Child} from '../dom';

export type AiChartMetric = 'win' | 'depth' | 'nodes' | 'nps';

export interface AiWinChartOptions {
  activeTurn?: number;
  interactive?: boolean;
  integerWinPct?: boolean;
  compact?: boolean;
  title?: string;
  metric?: AiChartMetric;
  p1Name?: string;
  p2Name?: string;
}

export interface AiPanelOptions {
  showStrip?: boolean;
  activeTurn?: number;
  interactive?: boolean;
  integerWinPct?: boolean;
  metric?: AiChartMetric;
  p1Version?: string;
  p2Version?: string;
}

export interface AiTurnSnapshot {
  turn: number;
  p1?: arena.PublicAgentInfo;
  p2?: arena.PublicAgentInfo;
}

function formatCompactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function formatWinPct(win: number, integer?: boolean): string {
  return integer ? `${Math.round(win * 100)}%` : `${(win * 100).toFixed(1)}%`;
}

function formatCompactTick(val: number): string {
  return formatCompactCount(val).replace(/\.0+(?=[kM]$)/, '');
}

function cleanAiSlotName(name: string | undefined, slot: 'P1' | 'P2'): string {
  if (!name || name === 'P1' || name === 'P2') return '';
  const suffix = ` (${slot})`;
  return name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
}

function formatAiStripHead(
  name: string | undefined,
  version: string | undefined,
  slot: 'P1' | 'P2'
): Child {
  const clean = cleanAiSlotName(name, slot);
  if (!clean) return <span className='ai-slot-tag'>{slot}</span>;
  return (
    <span className='ai-slot-head'>
      <span className='ai-slot-tag'>{slot}</span>{' '}
      <span className='ai-slot-name'>{clean}</span>
      {version && <> <code className='muted'>{version}</code></>}
    </span>
  );
}

function renderAiStatsNode(
  slot: 'p1' | 'p2',
  info: arena.PublicAgentInfo | undefined,
  opts?: {integerWinPct?: boolean}
): Child {
  if (!info) return <span className='ai-silent'>no evaluation telemetry</span>;
  const parts: Child[] = [];
  if (info.win !== undefined) {
    parts.push(
      <span>
        Win <span className={`ai-win-${slot}`}>{formatWinPct(info.win, opts?.integerWinPct)}</span>
      </span>
    );
  }
  if (info.depth !== undefined) {
    const depthText = info.seldepth !== undefined
      ? `${info.depth}/${info.seldepth}`
      : `${info.depth}`;
    parts.push(<span>Depth <span className='ai-stat-val'>{depthText}</span></span>);
  } else if (info.seldepth !== undefined) {
    parts.push(<span>Seldepth <span className='ai-stat-val'>{info.seldepth}</span></span>);
  }
  if (info.nodes !== undefined) {
    parts.push(
      <span>Nodes <span className='ai-stat-val'>{formatCompactCount(info.nodes)}</span></span>
    );
  }
  if (info.nps !== undefined) {
    parts.push(
      <span>NPS <span className='ai-stat-val'>{formatCompactCount(info.nps)}</span></span>
    );
  }
  if (parts.length === 0) return <span className='ai-silent'>no evaluation telemetry</span>;
  return parts.map((part, idx) => (
    <>
      {idx > 0 && <span className='muted'>·</span>}
      {part}
    </>
  ));
}

export function renderAiStatsHtml(
  slot: 'p1' | 'p2',
  info: arena.PublicAgentInfo | undefined,
  opts?: {integerWinPct?: boolean}
): string {
  return String(renderAiStatsNode(slot, info, opts));
}

function renderAiWinBarNode(
  p1Name: string,
  p2Name: string,
  p1Info: arena.PublicAgentInfo | undefined,
  p2Info: arena.PublicAgentInfo | undefined,
  opts?: {integerWinPct?: boolean}
): Child {
  const p1WinRaw = p1Info?.win;
  const p2WinRaw = p2Info?.win;
  if (p1WinRaw === undefined && p2WinRaw === undefined) return '';
  const integer = opts?.integerWinPct;
  const p1Win = p1WinRaw ?? (1 - p2WinRaw!);
  const p2ViewOfP1 = p2WinRaw !== undefined ? 1 - p2WinRaw : undefined;
  const fillPct = Math.max(3, Math.min(97, p1Win * 100));
  const p1Clean = cleanAiSlotName(p1Name, 'P1');
  const p2Clean = cleanAiSlotName(p2Name, 'P2');
  const p1BarLabel = p1Clean ? `${p1Clean} (P1)` : 'P1';
  const p2BarLabel = p2Clean ? `${p2Clean} (P2)` : 'P2';
  const p1MarkLabel = p1Clean || 'P1';
  const p2MarkLabel = p2Clean || 'P2';
  const tipParts: string[] = [];
  if (p1WinRaw !== undefined) tipParts.push(`${p1BarLabel}: ${formatWinPct(p1WinRaw, integer)}`);
  if (p2WinRaw !== undefined) tipParts.push(`${p2BarLabel}: ${formatWinPct(p2WinRaw, integer)}`);
  return (
    <div className='ai-winbar-track' title={tipParts.join(' · ')}>
      <div className='ai-winbar-fill' style={`width:${fillPct.toFixed(1)}%`} />
      <div className='ai-winbar-mid' title='50%' />
      {p1WinRaw !== undefined && p2ViewOfP1 !== undefined && (
        <div
          className='ai-winbar-mark'
          style={`left:calc(${(p2ViewOfP1 * 100).toFixed(1)}% - 1.5px)`}
          title={
            `${p2MarkLabel} estimate of ${p1MarkLabel} win%: ${formatWinPct(p2ViewOfP1, integer)}`
          }
        />
      )}
    </div>
  );
}

export function renderAiWinBarHtml(
  p1Name: string,
  p2Name: string,
  p1Info: arena.PublicAgentInfo | undefined,
  p2Info: arena.PublicAgentInfo | undefined,
  opts?: {integerWinPct?: boolean}
): string {
  return String(renderAiWinBarNode(p1Name, p2Name, p1Info, p2Info, opts));
}

export function swapWinHistory(
  points: readonly arena.WinHistoryPoint[] | undefined
): arena.WinHistoryPoint[] | undefined {
  if (!points || points.length === 0) return undefined;
  return points.map(pt => ({
    turn: pt.turn,
    ...(pt.p2 !== undefined ? {p1: pt.p2} : {}),
    ...(pt.p1 !== undefined ? {p2: pt.p1} : {}),
    ...(pt.p2Depth !== undefined ? {p1Depth: pt.p2Depth} : {}),
    ...(pt.p1Depth !== undefined ? {p2Depth: pt.p1Depth} : {}),
    ...(pt.p2Nodes !== undefined ? {p1Nodes: pt.p2Nodes} : {}),
    ...(pt.p1Nodes !== undefined ? {p2Nodes: pt.p1Nodes} : {}),
    ...(pt.p2Nps !== undefined ? {p1Nps: pt.p2Nps} : {}),
    ...(pt.p1Nps !== undefined ? {p2Nps: pt.p1Nps} : {}),
  }));
}

interface AiMetricSpec {
  id: AiChartMetric;
  tabLabel: string;
  heading: string;
  ariaLabel: string;
  p1Legend: string;
  p2Legend: string;
  isWin: boolean;
  pickP1: (pt: arena.WinHistoryPoint) => number | undefined;
  pickP2: (pt: arena.WinHistoryPoint) => number | undefined;
  formatTick: (val: number) => string;
  formatTip: (val: number, integer?: boolean) => string;
}

const AI_CHART_METRICS: readonly AiMetricSpec[] = [
  {
    id: 'win',
    tabLabel: 'Win %',
    heading: 'Win probability',
    ariaLabel: 'Win probability by turn',
    p1Legend: 'P1 win%',
    p2Legend: '1−P2 win%',
    isWin: true,
    pickP1: pt => pt.p1,
    pickP2: pt => pt.p2,
    formatTick: val => String(Math.round(val * 100)),
    formatTip: (val, integer) => formatWinPct(val, integer),
  },
  {
    id: 'depth',
    tabLabel: 'Depth',
    heading: 'Search depth',
    ariaLabel: 'Search depth by turn',
    p1Legend: 'P1',
    p2Legend: 'P2',
    isWin: false,
    pickP1: pt => pt.p1Depth,
    pickP2: pt => pt.p2Depth,
    formatTick: val => String(Math.round(val)),
    formatTip: val => String(Math.round(val)),
  },
  {
    id: 'nodes',
    tabLabel: 'Nodes',
    heading: 'Search nodes',
    ariaLabel: 'Search nodes by turn',
    p1Legend: 'P1',
    p2Legend: 'P2',
    isWin: false,
    pickP1: pt => pt.p1Nodes,
    pickP2: pt => pt.p2Nodes,
    formatTick: val => formatCompactTick(val),
    formatTip: val => formatCompactCount(val),
  },
  {
    id: 'nps',
    tabLabel: 'NPS',
    heading: 'Nodes / sec',
    ariaLabel: 'Nodes per second by turn',
    p1Legend: 'P1',
    p2Legend: 'P2',
    isWin: false,
    pickP1: pt => pt.p1Nps,
    pickP2: pt => pt.p2Nps,
    formatTick: val => formatCompactTick(val),
    formatTip: val => formatCompactCount(val),
  },
];

function niceAxisMax(maxVal: number, isDepth: boolean): number {
  if (maxVal <= 0) return isDepth ? 2 : 10;
  if (isDepth) return Math.max(2, Math.ceil(maxVal / 2) * 2);
  if (maxVal < 2) return 2;
  const exp = Math.pow(10, Math.floor(Math.log10(maxVal)));
  const norm = maxVal / exp;
  const nice = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  return nice * exp;
}

function renderAiMetricViewNode(
  spec: AiMetricSpec,
  points: readonly arena.WinHistoryPoint[],
  opts: AiWinChartOptions | undefined,
  hidden: boolean
): Child {
  const hasP1 = points.some(pt => spec.pickP1(pt) !== undefined);
  const hasP2 = points.some(pt => spec.pickP2(pt) !== undefined);
  if (!hasP1 && !hasP2) return '';

  const W = opts?.compact ? 360 : 560;
  const H = 84;
  const padL = spec.isWin ? 28 : 36;
  const padR = 8;
  const padT = 8;
  const padB = 18;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const xFor = (i: number) =>
    padL + (points.length <= 1 ? plotW / 2 : (i / (points.length - 1)) * plotW);

  let yMax = 1;
  if (!spec.isWin) {
    let rawMax = 0;
    for (const pt of points) {
      const a = spec.pickP1(pt);
      const b = spec.pickP2(pt);
      if (a !== undefined && a > rawMax) rawMax = a;
      if (b !== undefined && b > rawMax) rawMax = b;
    }
    yMax = niceAxisMax(rawMax, spec.id === 'depth');
  }
  const yFor = (val: number) =>
    padT + (1 - Math.max(0, Math.min(1, val / yMax))) * plotH;

  const buildPath = (pick: (pt: arena.WinHistoryPoint) => number | undefined): string => {
    let d = '';
    let open = false;
    for (let i = 0; i < points.length; i++) {
      const val = pick(points[i]);
      if (val === undefined) {
        open = false;
        continue;
      }
      d += `${open ? 'L' : 'M'}${xFor(i).toFixed(1)},${yFor(val).toFixed(1)}`;
      open = true;
    }
    return d;
  };

  const p1Path = hasP1 ? buildPath(spec.pickP1) : '';
  const p2Path = hasP2
    ? buildPath(pt => {
      const v = spec.pickP2(pt);
      if (v === undefined) return undefined;
      return spec.isWin ? 1 - v : v;
    })
    : '';

  let activeIdx = points.length - 1;
  if (opts?.activeTurn !== undefined) {
    activeIdx = 0;
    for (let i = 0; i < points.length; i++) {
      if (points[i].turn <= opts.activeTurn) activeIdx = i;
    }
  }
  const curPt = points[activeIdx];
  const curX = xFor(activeIdx);
  const curP1 = spec.pickP1(curPt);
  const curP2Raw = spec.pickP2(curPt);
  const curP2Plot = curP2Raw !== undefined ? (spec.isWin ? 1 - curP2Raw : curP2Raw) : undefined;

  const interactive = Boolean(opts?.interactive);
  const edge = (k: number) =>
    k <= 0
      ? padL
      : k >= points.length
        ? W - padR
        : Number(((xFor(k - 1) + xFor(k)) / 2).toFixed(1));

  const hits = points.map((pt, i) => {
    const cx = xFor(i);
    const x0 = edge(i);
    const x1 = edge(i + 1);
    const rw = Math.max(0.1, x1 - x0);
    const tipParts = [`Turn ${pt.turn}`];
    const v1 = spec.pickP1(pt);
    const v2 = spec.pickP2(pt);
    const p1Text = v1 !== undefined ? spec.formatTip(v1, opts?.integerWinPct) : undefined;
    const p1Y = v1 !== undefined ? yFor(v1).toFixed(1) : undefined;
    if (p1Text !== undefined) tipParts.push(`P1 ${p1Text}`);
    const p2Text = v2 !== undefined ? spec.formatTip(v2, opts?.integerWinPct) : undefined;
    const p2Y = v2 !== undefined ? yFor(spec.isWin ? 1 - v2 : v2).toFixed(1) : undefined;
    if (p2Text !== undefined) tipParts.push(`P2 ${p2Text}`);
    return (
      <rect
        className='ai-chart-hit'
        data-turn={String(pt.turn)}
        data-x={cx.toFixed(1)}
        data-p1={p1Text}
        data-p1-y={p1Y}
        data-p2={p2Text}
        data-p2-y={p2Y}
        data-seek-turn={interactive ? String(pt.turn) : undefined}
        x={x0.toFixed(1)}
        y={String(padT - 4)}
        width={rw.toFixed(1)}
        height={String(plotH + 8)}
        fill='transparent'
        aria-label={tipParts.join(' · ')}
      />
    );
  });

  const firstLabel = `T${points[0].turn}`;
  const lastLabel = `T${points[points.length - 1].turn}`;
  const curLabel = `T${curPt.turn}`;
  const showCurLabel = points.length > 2 && activeIdx > 0 && activeIdx < points.length - 1;

  return (
    <div className={`ai-chart-view${hidden ? ' hide' : ''}`} data-metric={spec.id}>
      <div className='ai-chart-plot'>
        <svg
          className='ai-chart-svg'
          viewBox={`0 0 ${W} ${H}`}
          data-pad-l={String(padL)}
          role='img'
          aria-label={spec.ariaLabel}
        >
          <line
            x1={String(padL)}
            y1={String(yFor(yMax))}
            x2={String(W - padR)}
            y2={String(yFor(yMax))}
            stroke='currentColor'
            strokeOpacity='0.14'
            strokeWidth='1'
          />
          <line
            x1={String(padL)}
            y1={String(yFor(yMax / 2))}
            x2={String(W - padR)}
            y2={String(yFor(yMax / 2))}
            stroke='currentColor'
            strokeOpacity='0.28'
            strokeDasharray='3 3'
            strokeWidth='1'
          />
          <line
            x1={String(padL)}
            y1={String(yFor(0))}
            x2={String(W - padR)}
            y2={String(yFor(0))}
            stroke='currentColor'
            strokeOpacity='0.14'
            strokeWidth='1'
          />
          <text
            x={String(padL - 4)}
            y={String(yFor(yMax) + 3)}
            textAnchor='end'
            fill='currentColor'
            fillOpacity='0.55'
            fontSize='9'
            font-family='monospace'
          >
            {spec.formatTick(yMax)}
          </text>
          <text
            x={String(padL - 4)}
            y={String(yFor(yMax / 2) + 3)}
            textAnchor='end'
            fill='currentColor'
            fillOpacity='0.55'
            fontSize='9'
            font-family='monospace'
          >
            {spec.formatTick(yMax / 2)}
          </text>
          <text
            x={String(padL - 4)}
            y={String(yFor(0) + 3)}
            textAnchor='end'
            fill='currentColor'
            fillOpacity='0.55'
            fontSize='9'
            font-family='monospace'
          >
            0
          </text>
          {p1Path && (
            <path
              d={p1Path}
              fill='none'
              stroke='var(--ai-p1)'
              strokeWidth='2'
              strokeLinejoin='round'
            />
          )}
          {p2Path && (
            <path
              d={p2Path}
              fill='none'
              stroke='var(--ai-p2)'
              strokeWidth='1.75'
              strokeDasharray='4 3'
              strokeLinejoin='round'
            />
          )}
          <line
            x1={curX.toFixed(1)}
            y1={String(padT)}
            x2={curX.toFixed(1)}
            y2={String(H - padB)}
            stroke='currentColor'
            strokeOpacity='0.35'
            strokeWidth='1'
          />
          {curP1 !== undefined && (
            <circle cx={curX.toFixed(1)} cy={yFor(curP1).toFixed(1)} r='3.5' fill='var(--ai-p1)' />
          )}
          {curP2Plot !== undefined && (
            <circle
              cx={curX.toFixed(1)}
              cy={yFor(curP2Plot).toFixed(1)}
              r='3'
              fill='var(--ai-p2)'
            />
          )}
          <g className='ai-chart-hover' visibility='hidden' pointer-events='none'>
            <line
              className='ai-chart-hover-line'
              x1='0'
              y1={String(padT)}
              x2='0'
              y2={String(H - padB)}
              stroke='currentColor'
              strokeOpacity='0.55'
              strokeWidth='1'
            />
            <circle
              className='ai-chart-hover-p1'
              cx='0'
              cy='0'
              r='3.5'
              fill='var(--ai-p1)'
              stroke='var(--bg-color)'
              strokeWidth='1.25'
              visibility='hidden'
            />
            <circle
              className='ai-chart-hover-p2'
              cx='0'
              cy='0'
              r='3'
              fill='var(--ai-p2)'
              stroke='var(--bg-color)'
              strokeWidth='1.25'
              visibility='hidden'
            />
          </g>
          <text
            x={String(padL)}
            y={String(H - 4)}
            fill='currentColor'
            fillOpacity='0.55'
            fontSize='9'
            font-family='monospace'
          >
            {firstLabel}
          </text>
          {showCurLabel && (
            <text
              x={curX.toFixed(1)}
              y={String(H - 4)}
              textAnchor='middle'
              fill='currentColor'
              fontSize='9'
              font-family='monospace'
            >
              {curLabel}
            </text>
          )}
          {points.length > 1 && (
            <text
              x={String(W - padR)}
              y={String(H - 4)}
              textAnchor='end'
              fill='currentColor'
              fillOpacity='0.55'
              fontSize='9'
              font-family='monospace'
            >
              {lastLabel}
            </text>
          )}
          {hits}
        </svg>
        <div className='ai-chart-tip hide' aria-hidden='true' />
      </div>
    </div>
  );
}

function renderAiWinChartNode(
  points: readonly arena.WinHistoryPoint[] | undefined,
  opts?: AiWinChartOptions
): Child {
  if (!points || points.length === 0) return '';
  const available = AI_CHART_METRICS.filter(
    spec => points.some(pt => spec.pickP1(pt) !== undefined || spec.pickP2(pt) !== undefined)
  );
  if (available.length === 0) return '';

  const activeSpec = (opts?.metric
    ? available.find(s => s.id === opts.metric)
    : undefined) ?? available[0];

  const renderLegend = (spec: AiMetricSpec): Child => {
    const hasP1 = points.some(pt => spec.pickP1(pt) !== undefined);
    const hasP2 = points.some(pt => spec.pickP2(pt) !== undefined);
    const p1Clean = cleanAiSlotName(opts?.p1Name, 'P1');
    const p2Clean = cleanAiSlotName(opts?.p2Name, 'P2');
    return (
      <>
        {hasP1 && (
          <span className='ai-legend-item' title={p1Clean ? `P1 (${p1Clean})` : undefined}>
            <span className='ai-swatch-p1' />
            {spec.p1Legend}
          </span>
        )}
        {hasP2 && (
          <span className='ai-legend-item' title={p2Clean ? `P2 (${p2Clean})` : undefined}>
            <span className='ai-swatch-p2' />
            {spec.p2Legend}
          </span>
        )}
      </>
    );
  };

  return (
    <div className='ai-chart'>
      <div className='ai-chart-head' title={opts?.title || undefined}>
        {available.length === 1 ? (
          <span>{activeSpec.heading}</span>
        ) : (
          <span className='ai-metric-tabs'>
            {available.map((s, idx) => (
              <>
                {idx > 0 && <span className='muted'>—</span>}
                <button
                  type='button'
                  className='link-btn ai-metric-btn'
                  data-ai-metric={s.id}
                  aria-pressed={s.id === activeSpec.id ? 'true' : 'false'}
                >
                  {s.tabLabel}
                </button>
              </>
            ))}
          </span>
        )}
        {available.length === 1 ? (
          <span className='ai-chart-legend'>{renderLegend(activeSpec)}</span>
        ) : (
          available.map(s => (
            <span
              className={`ai-chart-legend ai-chart-view${s.id === activeSpec.id ? '' : ' hide'}`}
              data-metric={s.id}
            >
              {renderLegend(s)}
            </span>
          ))
        )}
      </div>
      {available.map(s => renderAiMetricViewNode(s, points, opts, s.id !== activeSpec.id))}
    </div>
  );
}

export function renderAiWinChartHtml(
  points: readonly arena.WinHistoryPoint[] | undefined,
  opts?: AiWinChartOptions
): string {
  return String(renderAiWinChartNode(points, opts));
}

export function renderAiPanelHtml(
  p1Name: string,
  p2Name: string,
  p1Info: arena.PublicAgentInfo | undefined,
  p2Info: arena.PublicAgentInfo | undefined,
  winHistory: readonly arena.WinHistoryPoint[] | undefined,
  opts?: AiPanelOptions
): string {
  const showStrip = opts?.showStrip !== false;
  const hasInfo = Boolean(p1Info || p2Info);
  const hasChart = Boolean(winHistory && winHistory.length > 0);
  if (!hasInfo && !hasChart) return '';
  const p1Clean = cleanAiSlotName(p1Name, 'P1');
  const p2Clean = cleanAiSlotName(p2Name, 'P2');
  const p1Full = p1Clean ? (opts?.p1Version ? `${p1Clean} ${opts.p1Version}` : p1Clean) : '';
  const p2Full = p2Clean ? (opts?.p2Version ? `${p2Clean} ${opts.p2Version}` : p2Clean) : '';
  return String(
    <>
      {showStrip && hasInfo && (
        <div className='ai-strip'>
          <div className='ai-strip-side'>
            {formatAiStripHead(p1Clean, opts?.p1Version, 'P1')}
            {renderAiStatsNode('p1', p1Info, opts)}
          </div>
          <div className='ai-strip-side'>
            {formatAiStripHead(p2Clean, opts?.p2Version, 'P2')}
            {renderAiStatsNode('p2', p2Info, opts)}
          </div>
        </div>
      )}
      {renderAiWinBarNode(p1Full, p2Full, p1Info, p2Info, opts)}
      {renderAiWinChartNode(winHistory, {...opts, p1Name: p1Full, p2Name: p2Full})}
    </>
  );
}

export function buildAiChartHistory(tele: readonly AiTurnSnapshot[]): arena.WinHistoryPoint[] {
  const out: arena.WinHistoryPoint[] = [];
  for (const snap of tele) {
    const pt: arena.WinHistoryPoint = {turn: snap.turn};
    let any = false;
    if (snap.p1?.win !== undefined) { pt.p1 = snap.p1.win; any = true; }
    if (snap.p2?.win !== undefined) { pt.p2 = snap.p2.win; any = true; }
    if (snap.p1?.depth !== undefined) { pt.p1Depth = snap.p1.depth; any = true; }
    if (snap.p2?.depth !== undefined) { pt.p2Depth = snap.p2.depth; any = true; }
    if (snap.p1?.nodes !== undefined) { pt.p1Nodes = snap.p1.nodes; any = true; }
    if (snap.p2?.nodes !== undefined) { pt.p2Nodes = snap.p2.nodes; any = true; }
    if (snap.p1?.nps !== undefined) { pt.p1Nps = snap.p1.nps; any = true; }
    if (snap.p2?.nps !== undefined) { pt.p2Nps = snap.p2.nps; any = true; }
    if (any) out.push(pt);
  }
  return out;
}

export function extractAiTelemetryFromLines(lines: readonly string[]): AiTurnSnapshot[] {
  if (!Array.isArray(lines) || lines.length === 0) return [];
  const byTurn = new Map<number, AiTurnSnapshot>();
  let curTurn = 0;
  for (const rawLine of lines) {
    const line = String(rawLine || '');
    if (line.startsWith('|turn|')) {
      const n = parseInt(line.slice(6), 10);
      if (Number.isInteger(n) && n >= 0) curTurn = n;
      continue;
    }
    if (!line.startsWith('|ai|')) continue;
    const slot = line.slice(4, 6);
    if ((slot !== 'p1' && slot !== 'p2') || line[6] !== '|') continue;
    try {
      const parsed = JSON.parse(line.slice(7)) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const info: arena.PublicAgentInfo = {};
      let hasDisplayField = false;
      for (const k of ['win', 'depth', 'seldepth', 'nodes', 'nps'] as const) {
        if (typeof parsed[k] === 'number') {
          info[k] = parsed[k];
          hasDisplayField = true;
        }
      }
      if (!hasDisplayField) continue;
      let entry = byTurn.get(curTurn);
      if (!entry) {
        entry = {turn: curTurn};
        byTurn.set(curTurn, entry);
      }
      entry[slot] = info;
    } catch {}
  }
  return Array.from(byTurn.values()).sort((a, b) => a.turn - b.turn);
}

export function installAiChartInteraction(): void {
  const win = window as unknown as {__pkmnAiChartHover?: boolean};
  if (win.__pkmnAiChartHover) return;
  win.__pkmnAiChartHover = true;
  let activeHoverPlot: HTMLElement | undefined;
  let activeHoverHit: Element | undefined;

  const clearChartHover = () => {
    if (!activeHoverPlot) return;
    const g = activeHoverPlot.querySelector('.ai-chart-hover');
    const tip = activeHoverPlot.querySelector('.ai-chart-tip');
    if (g) g.setAttribute('visibility', 'hidden');
    if (tip) tip.classList.add('hide');
    activeHoverPlot = undefined;
    activeHoverHit = undefined;
  };

  const showChartHover = (hit: Element) => {
    if (hit === activeHoverHit) return;
    const plot = hit.closest<HTMLElement>('.ai-chart-plot');
    if (!plot) return;
    if (activeHoverPlot && activeHoverPlot !== plot) clearChartHover();
    activeHoverPlot = plot;
    activeHoverHit = hit;
    const svg = plot.querySelector<SVGSVGElement>('.ai-chart-svg');
    const g = plot.querySelector('.ai-chart-hover');
    const tip = plot.querySelector<HTMLElement>('.ai-chart-tip');
    if (!svg || !g || !tip) return;
    const x = hit.getAttribute('data-x');
    const turn = hit.getAttribute('data-turn') ?? '';
    const p1 = hit.getAttribute('data-p1');
    const p1y = hit.getAttribute('data-p1-y');
    const p2 = hit.getAttribute('data-p2');
    const p2y = hit.getAttribute('data-p2-y');
    const line = g.querySelector('.ai-chart-hover-line');
    const c1 = g.querySelector('.ai-chart-hover-p1');
    const c2 = g.querySelector('.ai-chart-hover-p2');
    if (line && x) {
      line.setAttribute('x1', x);
      line.setAttribute('x2', x);
    }
    if (c1) {
      if (p1 && p1y && x) {
        c1.setAttribute('cx', x);
        c1.setAttribute('cy', p1y);
        c1.setAttribute('visibility', 'visible');
      } else {
        c1.setAttribute('visibility', 'hidden');
      }
    }
    if (c2) {
      if (p2 && p2y && x) {
        c2.setAttribute('cx', x);
        c2.setAttribute('cy', p2y);
        c2.setAttribute('visibility', 'visible');
      } else {
        c2.setAttribute('visibility', 'hidden');
      }
    }
    g.setAttribute('visibility', 'visible');
    const tipParts: Child[] = [<span className='ai-chart-tip-turn'>Turn {turn}</span>];
    if (p1) tipParts.push(<span>P1 <span className='ai-win-p1'>{p1}</span></span>);
    if (p2) tipParts.push(<span>P2 <span className='ai-win-p2'>{p2}</span></span>);
    tip.innerHTML = String(
      tipParts.map((part, idx) => (
        <>
          {idx > 0 && <span className='muted'>·</span>}
          {part}
        </>
      ))
    );
    tip.classList.remove('hide');
    const vb = svg.viewBox?.baseVal;
    const svgW = vb?.width ? vb.width : 560;
    const plotW = plot.clientWidth;
    const tipW = tip.offsetWidth;
    const cxPx = (Number(x) / svgW) * plotW;
    const padLVal = Number(svg.getAttribute('data-pad-l')) || 28;
    const padLPx = (padLVal / svgW) * plotW;
    const gap = 8;
    let left = cxPx + gap;
    if (left + tipW > plotW) left = cxPx - gap - tipW;
    const minLeft = padLPx + tipW <= plotW ? padLPx : 0;
    left = Math.max(minLeft, Math.min(plotW - tipW, left));
    tip.style.left = `${Math.round(left)}px`;
  };

  interface ScrubContext {
    pointerId: number;
    left: number;
    width: number;
    svgW: number;
    hits: Array<{el: Element; x: number}>;
  }

  const buildScrubContext = (plot: HTMLElement, pointerId: number): ScrubContext | undefined => {
    const svg = plot.querySelector<SVGSVGElement>('.ai-chart-svg');
    if (!svg) return undefined;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return undefined;
    const vb = svg.viewBox?.baseVal;
    const svgW = vb?.width ? vb.width : 560;
    const hits: Array<{el: Element; x: number}> = [];
    plot.querySelectorAll('.ai-chart-hit').forEach(el => {
      const hx = Number(el.getAttribute('data-x'));
      if (Number.isFinite(hx)) hits.push({el, x: hx});
    });
    return {pointerId, left: rect.left, width: rect.width, svgW, hits};
  };

  const findNearestHit = (ctx: ScrubContext, clientX: number): Element | undefined => {
    const targetX = ((clientX - ctx.left) / ctx.width) * ctx.svgW;
    let best: Element | undefined;
    let bestDist = Infinity;
    for (const hItem of ctx.hits) {
      const dist = Math.abs(hItem.x - targetX);
      if (dist < bestDist) {
        bestDist = dist;
        best = hItem.el;
      }
    }
    return best;
  };

  let scrub: ScrubContext | undefined;

  document.addEventListener('pointerover', ev => {
    if (ev.pointerType === 'touch') return;
    const target = ev.target as Element | null;
    const hit = target?.closest?.('.ai-chart-hit');
    if (hit) {
      showChartHover(hit);
    } else if (activeHoverPlot) {
      clearChartHover();
    }
  });
  document.addEventListener('pointerout', ev => {
    if (ev.pointerType === 'touch') return;
    if (!ev.relatedTarget) clearChartHover();
  });
  document.addEventListener('pointerdown', ev => {
    const target = ev.target as Element | null;
    const plot = target?.closest<HTMLElement>('.ai-chart-plot');
    if (!plot) {
      clearChartHover();
      return;
    }
    if (ev.pointerType === 'mouse') return;
    scrub = buildScrubContext(plot, ev.pointerId);
    const hit = target?.closest?.('.ai-chart-hit') ??
      (scrub ? findNearestHit(scrub, ev.clientX) : undefined);
    if (hit) showChartHover(hit);
  });
  document.addEventListener('pointermove', ev => {
    if (scrub?.pointerId !== ev.pointerId) return;
    const hit = findNearestHit(scrub, ev.clientX);
    if (hit) showChartHover(hit);
  });
  const endScrub = (ev: PointerEvent) => {
    if (scrub?.pointerId === ev.pointerId) {
      scrub = undefined;
    }
  };
  document.addEventListener('pointerup', endScrub);
  document.addEventListener('pointercancel', endScrub);
  document.documentElement.addEventListener('pointerleave', ev => {
    if (ev.pointerType !== 'touch') clearChartHover();
  });
  document.addEventListener('click', ev => {
    const target = ev.target as Element | null;
    const btn = target?.closest?.('.ai-metric-btn');
    if (!btn) return;
    const metric = btn.getAttribute('data-ai-metric');
    const chart = btn.closest('.ai-chart');
    if (!metric || !chart) return;
    clearChartHover();
    chart.querySelectorAll('.ai-metric-btn').forEach(b => {
      b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
    });
    chart.querySelectorAll('.ai-chart-view').forEach(v => {
      v.classList.toggle('hide', v.getAttribute('data-metric') !== metric);
    });
    const panel = chart.closest<HTMLElement>('.ai-panel');
    if (panel) panel.dataset.aiMetric = metric;
  });
}
