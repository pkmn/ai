import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import {
  AVATARS_DIR,
  RANKED_MAX_SE,
  isEntryRanked,
  snapshotBucketAt,
} from '../db';
import type * as db from '../db';
import {Renderer, header, injectLiveBanner} from '../static/build';
import * as util from '../static/util';

import * as arena from './arena';
import * as ratings from './ratings';
import * as render from './render';
import * as arenaStats from './stats';

const PROFILE_STYLE = fs.readFileSync(util.root('static', 'style', 'profile.css'), 'utf8');

interface VersionDynamicStats {
  rank: string;
  elo: string;
  gxe: string;
  peak: string;
  record: string;
  streak: string;
  telemetry: string;
}

export interface CompareMatchRecord {
  wins: number;
  ties: number;
  losses: number;
  scorePct: number;
}

export interface CompareSharedOpponent {
  versionId: number;
  slug: string;
  name: string;
  version: string;
  href: string;
  elo: number;
  ci: number;
  rep: CompareMatchRecord;
  target: CompareMatchRecord;
}

export interface AgentProfileComparePayload {
  repLabel: string;
  repName: string;
  repVersion: string;
  repElo: number;
  repSe: number;
  targetLabel: string;
  targetName: string;
  targetVersion: string;
  targetRetired?: boolean;
  targetElo: number;
  targetSe: number;
  diffSe?: number;
  direct?: CompareMatchRecord;
  los?: number;
  shared: CompareSharedOpponent[];
}

interface LadderProfileClientData {
  ladderId: string;
  ladderHash: string;
  multiVersion: boolean;
  optionsHtml: string;
  oppOptionsHtml: string;
  compareOptionsHtml: string;
  hasCompare: boolean;
  oppCounts: Record<string, Record<string, number>>;
  vstats: Record<string, VersionDynamicStats>;
  reign: Record<string, string>;
  pool: Record<string, string>;
}

function formatDurationCell(seconds: number, boldDays = false): util.Html {
  if (seconds <= 0) {
    return <span className='muted'>—</span>;
  }
  const days = `${(seconds / 86400).toFixed(1)}d`;
  const hours = `${Math.round(seconds / 3600).toLocaleString('en-US')}h`;
  return (
    <>
      {boldDays ? <strong>{days}</strong> : days} <span className='muted'>({hours})</span>
    </>
  );
}

// Computes live, longest, and cumulative Top 1 / Top 10 / Top 100 reign durations.
// If the entrant currently occupies a tier (`top*_entered_at` is set), the ongoing reign since the
// last match (`nowSec - enteredAt`) is compared against `maxStreakSeconds`; `totalSeconds` already
// accumulates elapsed intervals on every `recomputeLadderRatings` pass.
function buildReignRowsHtml(
  stats: {
    top1EnteredAt?: number;
    top1MaxStreakSeconds: number;
    top1TotalSeconds: number;
    top10EnteredAt?: number;
    top10MaxStreakSeconds: number;
    top10TotalSeconds: number;
    top100EnteredAt?: number;
    top100MaxStreakSeconds: number;
    top100TotalSeconds: number;
  },
  nowSec: number
): string {
  const cur1 = stats.top1EnteredAt !== undefined
    ? Math.max(0, nowSec - stats.top1EnteredAt)
    : 0;
  const max1 = Math.max(stats.top1MaxStreakSeconds, cur1);
  const tot1 = stats.top1TotalSeconds;
  const has1 = cur1 > 0 || max1 > 0 || tot1 > 0;

  const cur10 = stats.top10EnteredAt !== undefined
    ? Math.max(0, nowSec - stats.top10EnteredAt)
    : 0;
  const max10 = Math.max(stats.top10MaxStreakSeconds, cur10);
  const tot10 = stats.top10TotalSeconds;
  const has10 = cur10 > 0 || max10 > 0 || tot10 > 0;

  const cur100 = stats.top100EnteredAt !== undefined
    ? Math.max(0, nowSec - stats.top100EnteredAt)
    : 0;
  const max100 = Math.max(stats.top100MaxStreakSeconds, cur100);
  const tot100 = stats.top100TotalSeconds;
  const has100 = cur100 > 0 || max100 > 0 || tot100 > 0;

  if (!has1 && !has10 && !has100) return '';

  const t1Tip = 'Official #1 (rank = 1, > 1 ranked)';
  const t10Tip = 'Guaranteed Top 10 at 95% confidence (> 10 ranked)';
  const t100Tip = 'Guaranteed Top 100 at 95% confidence (> 100 ranked)';

  return String(
    <>
      {has1 && (
        <tr>
          <td title={t1Tip}><strong>Top 1</strong></td>
          <td className='num'>{formatDurationCell(cur1, cur1 > 0)}</td>
          <td className='num'>{formatDurationCell(max1)}</td>
          <td className='num'>{formatDurationCell(tot1)}</td>
        </tr>
      )}
      {has10 && (
        <tr>
          <td title={t10Tip}><strong>Top 10</strong></td>
          <td className='num'>{formatDurationCell(cur10, cur10 > 0)}</td>
          <td className='num'>{formatDurationCell(max10)}</td>
          <td className='num'>{formatDurationCell(tot10)}</td>
        </tr>
      )}
      {has100 && (
        <tr>
          <td title={t100Tip}><strong>Top 100</strong></td>
          <td className='num'>{formatDurationCell(cur100, cur100 > 0)}</td>
          <td className='num'>{formatDurationCell(max100)}</td>
          <td className='num'>{formatDurationCell(tot100)}</td>
        </tr>
      )}
    </>
  );
}

function formatCurStreakNode(winStreak: number, lossStreak: number, played: number): util.Child {
  if (winStreak >= 3) return <span className='yes'>W{winStreak}</span>;
  if (winStreak >= 1) return `W${winStreak}`;
  if (lossStreak >= 3) return <span className='no'>L{lossStreak}</span>;
  if (lossStreak >= 1) return `L${lossStreak}`;
  if (played > 0) return 'T1';
  return <span className='muted'>—</span>;
}

interface LadderLink {
  href: string;
  name: string;
}

function formatPeakHtml(opts: {
  bestRank?: number;
  bestRankAt?: number;
  maxElo: number;
  maxEloSe: number;
  maxEloAt?: number;
  maxEloVersion?: string;
  maxGxe: number;
  maxGxeAt?: number;
}): string {
  const pCi = Math.round(1.96 * opts.maxEloSe);
  const pGxe = opts.maxGxe.toFixed(1);
  const rankTip = opts.bestRank !== undefined && opts.bestRankAt !== undefined
    ? util.localizedTitle([
      {prefix: `Best rank #${opts.bestRank} achieved `, epoch: opts.bestRankAt, format: 'date'},
    ])
    : {};
  const eloParts: util.LocalizedTitlePart[] = [];
  if (opts.maxEloVersion) {
    eloParts.push(
      opts.maxEloAt !== undefined
        ? {
          prefix: `Peak Elo achieved on ${opts.maxEloVersion} · `,
          epoch: opts.maxEloAt,
          format: 'date',
        }
        : `Peak Elo achieved on ${opts.maxEloVersion}`
    );
  } else if (opts.maxEloAt !== undefined) {
    eloParts.push({prefix: 'Peak Elo achieved ', epoch: opts.maxEloAt, format: 'date'});
  }
  const eloTip = util.localizedTitle(eloParts);
  const gxeTip = opts.maxGxeAt !== undefined
    ? util.localizedTitle([{prefix: 'Peak GXE achieved ', epoch: opts.maxGxeAt, format: 'date'}])
    : {};
  return String(
    <>
      {opts.bestRank !== undefined && (
        <>
          <span {...rankTip}><strong>#{opts.bestRank}</strong></span>
          {' · '}
        </>
      )}
      <span {...eloTip}>
        {Math.round(opts.maxElo)} <span className='muted'>±{pCi}</span>
      </span>{' '}
      <span className='muted' {...gxeTip}>({pGxe}% GXE)</span>
    </>
  );
}

function compareProfileEntries(
  a: db.AgentLadderProfileEntry,
  b: db.AgentLadderProfileEntry
): number {
  return (
    (isEntryRanked(a) ? 0 : 1) - (isEntryRanked(b) ? 0 : 1) ||
    b.elo - a.elo ||
    a.se - b.se ||
    a.versionId - b.versionId
  );
}

function buildVersionDynamicStats(
  entry: db.AgentLadderProfileEntry,
  adjacentLos: ReadonlyMap<number, number>,
  ladder: LadderLink,
  projection?: ratings.EloPrecisionProjection
): VersionDynamicStats {
  const isProvisional = entry.role !== 'retired' && !isEntryRanked(entry);
  const ladderTip = `View ${ladder.name} ladder`;
  let rank: string;
  if (entry.role === 'retired') {
    rank = String(
      <span className='muted'>
        — (
        <a href={ladder.href} title={ladderTip}>retired</a>
        {entry.retiredAt ? (
          <>
            {' '}
            <util.Time
              epoch={entry.retiredAt}
              format='date'
              title={[{prefix: 'Retired ', epoch: entry.retiredAt}]}
            />
          </>
        ) : undefined}
        )
      </span>
    );
  } else if (entry.rankCurrent !== undefined && !isProvisional) {
    const nextRank = entry.rankCurrent + 1;
    const los = adjacentLos.get(entry.versionId);
    const rangeNote = (
      entry.rankMin !== undefined &&
      entry.rankMax !== undefined &&
      entry.rankMin < entry.rankMax
    )
      ? ` [${entry.rankMin}–${entry.rankMax}]`
      : '';
    const losNote = los !== undefined
      ? ` · LOS ${(los * 100).toFixed(1)}% vs. #${nextRank}`
      : '';
    rank = String(
      <>
        <a href={ladder.href} title={ladderTip}><strong>#{entry.rankCurrent}</strong></a>
        {Boolean(rangeNote || losNote) && (
          <> <span className='muted'>{rangeNote}{losNote}</span></>
        )}
      </>
    );
  } else if (isProvisional) {
    const provHint = projection && !projection.ranked
      ? (
        <>
          {' '}
          <span className='muted'>
            (SE {Math.ceil(entry.se)} → ≤{RANKED_MAX_SE}
            {projection.rankedAt !== undefined && (
              <> · est. <util.Time epoch={projection.rankedAt} format='date' /></>
            )}
            )
          </span>
        </>
      )
      : undefined;
    rank = String(
      <>
        <a href={ladder.href} title={ladderTip}>Provisional</a>
        {provHint}
      </>
    );
  } else {
    rank = String(
      <span className='muted'>— (<a href={ladder.href} title={ladderTip}>active</a>)</span>
    );
  }

  const eloRounded = Math.round(entry.elo);
  const ci = Math.round(1.96 * entry.se);
  const elo = String(<><strong>{eloRounded}</strong> <span className='muted'>±{ci}</span></>);
  const gxe = `${entry.gxe.toFixed(1)}%`;

  let peak: string;
  if (entry.maxElo !== undefined) {
    peak = formatPeakHtml({
      bestRank: entry.bestRank,
      bestRankAt: entry.bestRankAt,
      maxElo: entry.maxElo,
      maxEloSe: entry.maxEloSe ?? entry.se,
      maxEloAt: entry.maxEloAt,
      maxGxe: entry.maxGxe ?? entry.gxe,
      maxGxeAt: entry.maxGxeAt,
    });
  } else {
    peak = String(<span className='muted'>{entry.role === 'retired' ? '—' : 'Provisional'}</span>);
  }

  const wins = entry.ww + entry.wt;
  const losses = entry.ll + entry.tl;
  const ties = entry.split;
  const record = String(
    <span title={render.formatMatchRecordTooltip(entry)}>
      {wins}–{ties}–{losses}
    </span>
  );

  const curNode = formatCurStreakNode(
    entry.currentWinStreak,
    entry.currentLossStreak,
    entry.matches
  );
  const streak = String(
    <>
      {curNode} <span className='muted'>(max {entry.maxWinStreak}W / {entry.maxLossStreak}L)</span>
    </>
  );

  const initMillis = Math.round(entry.meanInitMillis);
  const turnMillis = Math.round(entry.meanTurnMillis);
  const meanRamText = Math.round(entry.meanRam).toLocaleString('en-US');
  const hasTp = entry.meanTeamPreviewMillis !== undefined;
  const hasCpu = entry.cpuMatches > 0 && entry.meanCpuCores > 0;
  const hasGpu = entry.gpuMatches > 0 && Math.round(entry.meanGpuPercent) > 0;
  const telemetry = String(
    <span className='telemetry-summary'>
      <span className='telemetry-group'>
        <span>{turnMillis} ms/turn</span>
        <span className='muted'>
          (
          {initMillis} ms init
          {hasTp && ` · ${Math.round(entry.meanTeamPreviewMillis!)} ms preview`}
          )
        </span>
      </span>
      <span className='telemetry-group'>
        <span>RAM {meanRamText} MiB</span>
        {hasCpu && <span>{entry.meanCpuCores.toFixed(1)} CPU</span>}
        {hasGpu && <span>{Math.round(entry.meanGpuPercent)}% GPU</span>}
      </span>
    </span>
  );

  return {
    rank,
    elo,
    gxe,
    peak,
    record,
    streak,
    telemetry,
  };
}

function buildAllVersionsDynamicStats(
  entries: db.AgentLadderProfileEntry[],
  familyStats: db.AgentLadderStatsRow | undefined,
  adjacentLos: ReadonlyMap<number, number>,
  ladder: LadderLink,
  projections?: ReadonlyMap<number, ratings.EloPrecisionProjection>
): VersionDynamicStats {
  const activeEntries = entries
    .filter(e => e.role === 'champion' || e.role === 'challenger')
    .sort(compareProfileEntries);
  const rep = activeEntries[0] ?? entries[0];
  const base = buildVersionDynamicStats(
    rep,
    adjacentLos,
    ladder,
    projections?.get(rep.versionId)
  );

  const totals: render.MatchRecordCounts = {ww: 0, wt: 0, split: 0, tl: 0, ll: 0};
  let totalPlayed = 0;
  for (const e of entries) {
    totals.ww += e.ww;
    totals.wt += e.wt;
    totals.split += e.split;
    totals.tl += e.tl;
    totals.ll += e.ll;
    totalPlayed += e.matches;
  }
  const totalW = totals.ww + totals.wt;
  const totalL = totals.ll + totals.tl;
  const totalT = totals.split;

  let peak = base.peak;
  if (familyStats?.maxElo !== undefined) {
    const maxEloVersion = familyStats.maxEloVersionId !== undefined
      ? entries.find(e => e.versionId === familyStats.maxEloVersionId)?.version
      : undefined;
    peak = formatPeakHtml({
      bestRank: familyStats.bestRank,
      bestRankAt: familyStats.bestRankAt,
      maxElo: familyStats.maxElo,
      maxEloSe: familyStats.maxEloSe ?? rep.se,
      maxEloAt: familyStats.maxEloAt,
      maxEloVersion,
      maxGxe: familyStats.maxGxe ?? rep.gxe,
      maxGxeAt: familyStats.maxGxeAt,
    });
  }

  let streak = base.streak;
  if (familyStats) {
    const curNode = formatCurStreakNode(
      familyStats.currentWinStreak,
      familyStats.currentLossStreak,
      totalPlayed
    );
    streak = String(
      <>
        {curNode}{' '}
        <span className='muted'>
          (max {familyStats.maxWinStreak}W / {familyStats.maxLossStreak}L)
        </span>
      </>
    );
  }

  return {
    rank: base.rank,
    elo: base.elo,
    gxe: base.gxe,
    peak,
    record: String(
      <span title={render.formatMatchRecordTooltip(totals)}>
        {totalW}–{totalT}–{totalL}
      </span>
    ),
    streak,
    telemetry: base.telemetry,
  };
}

function renderVersionsLineageSvg(
  agentName: string,
  ladderKey: string,
  entriesDesc: db.AgentLadderProfileEntry[],
  snapshots: db.LadderSnapshotHistoryRow[],
  nowSec: number
): util.Html | undefined {
  const entriesChron = [...entriesDesc].reverse();
  const nowBucket = snapshotBucketAt(nowSec);
  const snapsByVer = new Map<number, db.LadderSnapshotHistoryRow[]>();
  for (const s of snapshots) {
    const list = snapsByVer.get(s.versionId) ?? [];
    list.push(s);
    snapsByVer.set(s.versionId, list);
  }

  interface LineagePoint {
    bucketAt: number;
    elo: number;
    se: number;
    provisional: boolean;
  }

  const allBucketsSet = new Set<number>();
  const rawPtsByVer = new Map<number, LineagePoint[]>();

  for (const e of entriesChron) {
    const rawSnaps = (snapsByVer.get(e.versionId) ?? []).filter(
      r => r.matches > 0 && render.isPlottableHistorySe(r.se, r.rankCurrent)
    );
    const pts: LineagePoint[] = rawSnaps.map(r => ({
      bucketAt: r.bucketAt,
      elo: r.elo,
      se: r.se,
      provisional: r.rankCurrent === undefined && r.se > RANKED_MAX_SE,
    }));
    const startBucket = snapshotBucketAt(e.submittedAt);
    const entryProvisional = !isEntryRanked(e);
    const entryPlottable = !entryProvisional || e.se <= render.HISTORY_PLOT_MAX_SE;
    if (entryPlottable) {
      if (pts.length === 0) {
        pts.push({bucketAt: startBucket, elo: e.elo, se: e.se, provisional: entryProvisional});
        if (e.role !== 'retired' && nowBucket > startBucket) {
          pts.push({bucketAt: nowBucket, elo: e.elo, se: e.se, provisional: entryProvisional});
        }
      } else if (e.role !== 'retired' && pts[pts.length - 1].bucketAt < nowBucket) {
        pts.push({bucketAt: nowBucket, elo: e.elo, se: e.se, provisional: entryProvisional});
      }
    }
    for (const pt of pts) allBucketsSet.add(pt.bucketAt);
    rawPtsByVer.set(e.versionId, pts);
  }

  const allBuckets = [...allBucketsSet].sort((a, b) => a - b);
  if (allBuckets.length === 0) return undefined;
  const minBucket = allBuckets[0];
  const maxBucket = allBuckets[allBuckets.length - 1];
  const spanSeconds = Math.max(0, maxBucket - minBucket);

  const ptsByVer = new Map<number, LineagePoint[]>();
  for (const [verId, pts] of rawPtsByVer) {
    ptsByVer.set(verId, render.downsampleHistorySeries(pts, spanSeconds));
  }

  let minElo = 1500;
  let maxElo = 1750;
  for (const pts of ptsByVer.values()) {
    for (const pt of pts) {
      if (pt.elo - 40 < minElo) minElo = pt.elo - 40;
      if (pt.elo + 40 > maxElo) maxElo = pt.elo + 40;
    }
  }
  const axisMin = Math.min(1400, Math.floor(minElo / 100) * 100);
  const axisMax = Math.max(1800, Math.ceil(maxElo / 100) * 100);
  const xLeft = 45;
  const xRight = 720;
  const yTop = 25;
  const yBottom = 185;

  // Map bucket timestamps proportionally by UTC seconds rather than array index so irregular
  // release cadence (e.g. rapid patch followed by weeks of steady play) is true to calendar time.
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

  const gridLines: util.Html[] = [];
  const yLabels: util.Html[] = [];
  const step = axisMax - axisMin > 500 ? 150 : 100;
  for (let tick = axisMax; tick >= axisMin; tick -= step) {
    const y = mapY(tick);
    gridLines.push(
      <line
        x1={xLeft}
        y1={y}
        x2={xRight}
        y2={y}
        stroke-opacity={tick === 1500 ? '0.3' : undefined}
        stroke-dasharray={tick === 1500 ? '3,3' : undefined}
      />
    );
    yLabels.push(<text x='38' y={y + 4}>{tick}</text>);
  }

  const activeEntries = entriesChron
    .filter(e => e.role === 'champion' || e.role === 'challenger')
    .sort(compareProfileEntries);
  const primaryVerId = (activeEntries[0] ?? entriesChron[entriesChron.length - 1])?.versionId;

  const releaseDividers: util.Html[] = [];
  const xLabels: util.Html[] = [];
  const seenLabelX = new Set<number>();

  for (let i = 0; i < entriesChron.length; i++) {
    const e = entriesChron[i];
    const pts = ptsByVer.get(e.versionId) ?? [];
    if (pts.length === 0) continue;
    const x0 = pts.length === 1 && entriesChron.length === 1 ? xLeft : mapX(pts[0].bucketAt);
    if (i > 0 && x0 > xLeft + 25 && x0 < xRight - 25) {
      releaseDividers.push(<line x1={x0} y1='18' x2={x0} y2='195' />);
    }
    const nearExisting = [...seenLabelX].some(prevX => Math.abs(prevX - x0) < 75);
    if (!nearExisting && x0 < xRight - 55) {
      seenLabelX.add(x0);
      const dayLabel =
        `${render.formatShortDay(util.formatUtcDate(pts[0].bucketAt))} (${e.version})`;
      xLabels.push(<text x={x0} y='212'>{dayLabel}</text>);
    }
  }
  xLabels.push(<text x={xRight} y='212'>Today</text>);

  const svgDefs: util.Html[] = [];
  const seriesEls: util.Html[] = [];
  const pendingLabels: Array<{
    x: number;
    y: number;
    text: string;
    isPrimary: boolean;
  }> = [];

  for (const e of entriesChron) {
    const pts = ptsByVer.get(e.versionId) ?? [];
    if (pts.length === 0) continue;
    const coords = pts.length === 1
      ? [
        {x: xLeft, y: mapY(pts[0].elo), pt: pts[0]},
        {x: xRight, y: mapY(pts[0].elo), pt: pts[0]},
      ]
      : pts.map(pt => ({x: mapX(pt.bucketAt), y: mapY(pt.elo), pt}));

    const isPrimary = e.versionId === primaryVerId;
    const ci = Math.round(1.96 * e.se);
    const band = render.renderConfidenceBand({
      id: `lineage-ci-${ladderKey}-${e.versionId}`,
      points: coords.map(c => ({
        x: c.x,
        elo: c.pt.elo,
        se: c.pt.se,
        provisional: c.pt.provisional,
      })),
      mapY,
      color: isPrimary ? 'var(--hl-symbol)' : 'currentColor',
      opacity: isPrimary ? 0.1 : 0.06,
    });
    if (band.def) svgDefs.push(band.def);
    const linePts = coords.map(c => `${c.x},${c.y}`).join(' ');
    const last = coords[coords.length - 1];
    const labelText = `${e.version} (${Math.round(e.elo)} ±${ci})`;
    const labelX = Math.min(xRight - 115, Math.max(xLeft + 10, last.x - 110));
    const labelY = Math.max(22, last.y - 10);

    if (isPrimary) {
      seriesEls.push(
        band.polygon,
        <polyline
          fill='none'
          stroke='var(--hl-symbol)'
          stroke-width='2.25'
          points={linePts}
        />,
        <circle cx={last.x} cy={last.y} r='3' fill='var(--hl-symbol)' />
      );
    } else {
      const op = e.role === 'retired' ? '0.45' : '0.65';
      seriesEls.push(
        band.polygon,
        <polyline
          fill='none'
          stroke='currentColor'
          stroke-opacity={op}
          stroke-width='1.6'
          points={linePts}
        />,
        <circle cx={last.x} cy={last.y} r='2.5' fill='currentColor' fill-opacity={op} />
      );
    }
    pendingLabels.push({x: labelX, y: labelY, text: labelText, isPrimary});
  }

  pendingLabels.sort((a, b) => a.y - b.y || Number(b.isPrimary) - Number(a.isPrimary));
  for (let i = 1; i < pendingLabels.length; i++) {
    const cur = pendingLabels[i];
    for (let j = 0; j < i; j++) {
      const prev = pendingLabels[j];
      if (Math.abs(cur.x - prev.x) < 115 && cur.y - prev.y < 14) {
        cur.y = Math.min(yBottom + 4, prev.y + 14);
      }
    }
  }
  for (const lbl of pendingLabels) {
    if (lbl.isPrimary) {
      seriesEls.push(
        <text
          x={lbl.x}
          y={lbl.y}
          fill='var(--hl-symbol)'
          font-size='11'
          font-weight='bold'
        >
          {lbl.text}
        </text>
      );
    } else {
      seriesEls.push(
        <text x={lbl.x} y={lbl.y} fill='currentColor' fill-opacity='0.6' font-size='11'>
          {lbl.text}
        </text>
      );
    }
  }

  return (
    <figure className='chart'>
      <svg
        viewBox='0 0 760 220'
        role='img'
        aria-label={`${agentName} Version Lineage and Rating Convergence`}
      >
        {svgDefs.length > 0 && <defs>{svgDefs}</defs>}
        <g stroke='currentColor' stroke-opacity='0.12' stroke-width='1'>
          {gridLines}
        </g>
        {releaseDividers.length > 0 && (
          <g stroke='currentColor' stroke-opacity='0.2' stroke-width='1' stroke-dasharray='2,3'>
            {releaseDividers}
          </g>
        )}
        <g fill='currentColor' fill-opacity='0.5' font-size='11' text-anchor='end'>
          {yLabels}
        </g>
        <g fill='currentColor' fill-opacity='0.5' font-size='11' text-anchor='middle'>
          {xLabels}
        </g>
        {seriesEls}
      </svg>
    </figure>
  );
}

function renderVersionsPane(opts: {
  agentName: string;
  ladderKey: string;
  isDefault: boolean;
  entriesDesc: db.AgentLadderProfileEntry[];
  snapshots: db.LadderSnapshotHistoryRow[];
  projections: ReadonlyMap<number, ratings.EloPrecisionProjection>;
  nowSec: number;
  archivedAt?: number;
}): util.Html {
  const {
    agentName,
    ladderKey,
    isDefault,
    entriesDesc,
    snapshots,
    projections,
    nowSec,
    archivedAt,
  } = opts;
  const endRefSec = archivedAt ?? nowSec;
  const entriesChron = [...entriesDesc].reverse();
  const prevEloByVer = new Map<number, number>();
  for (let i = 1; i < entriesChron.length; i++) {
    prevEloByVer.set(entriesChron[i].versionId, entriesChron[i - 1].elo);
  }

  const activePrimary = entriesDesc
    .filter(e => e.role === 'champion' || e.role === 'challenger')
    .sort(compareProfileEntries)[0];
  const hasTeamPreview = entriesDesc.some(e => e.meanTeamPreviewMillis !== undefined);
  const hasCpu = entriesDesc.some(e => e.cpuMatches > 0 && e.meanCpuCores > 0);
  const hasGpu = entriesDesc.some(e => e.gpuMatches > 0 && Math.round(e.meanGpuPercent) > 0);
  const colCount = 9 + (hasTeamPreview ? 1 : 0) + (hasCpu ? 1 : 0) + (hasGpu ? 1 : 0);

  const renderCount = (n: number, isFault = true): util.Html => (
    n > 0
      ? (isFault ? <strong className='no'>{n}</strong> : <strong>{n}</strong>)
      : <span className='muted'>0</span>
  );

  return (
    <div className={isDefault ? 'profile-pane' : 'profile-pane hide'} data-ladder={ladderKey}>
      {renderVersionsLineageSvg(agentName, ladderKey, entriesDesc, snapshots, endRefSec)}
      <util.PaginatedTable
        head={(
          <tr>
            <th>Version</th>
            <th className='num'>Elo</th>
            <th className='num' title='Elo improvement over previous version'>
              {'\u0394'} Elo
            </th>
            <th className='num'>GXE</th>
            <th className='num' title={render.WTL_HEADER_TITLE}>W–T–L</th>
            <th className='num' title='Mean /ready initialization time'>Init</th>
            {hasTeamPreview && (
              <th className='num' title='Mean team preview selection time'>Preview</th>
            )}
            <th className='num' title='Mean regular turn decision time'>Turn</th>
            <th className='num' title='Mean / Peak XNU physical memory footprint'>RAM</th>
            {hasCpu && (
              <th className='num' title='Mean host-measured CPU utilization (effective cores)'>
                CPU
              </th>
            )}
            {hasGpu && (
              <th className='num' title='Mean host-measured Metal GPU utilization'>
                GPU
              </th>
            )}
            <th className='num'>Submitted</th>
          </tr>
        )}
        pager={{
          label: 'Versions pagination',
          total: entriesDesc.length,
          singular: 'version',
          plural: 'versions',
        }}
      >
        {entriesDesc.flatMap((e, idx) => {
          const isPrimary = activePrimary?.versionId === e.versionId;
          const isRetired = e.role === 'retired';
          const eloRounded = Math.round(e.elo);
          const ci = Math.round(1.96 * e.se);
          const prevElo = prevEloByVer.get(e.versionId);

          let deltaCell: util.Html;
          if (prevElo === undefined) {
            deltaCell = <td className='num muted'>—</td>;
          } else {
            const diff = Math.round(e.elo) - Math.round(prevElo);
            if (diff > 0) {
              deltaCell = <td className='num'><span className='yes'>+{diff}</span></td>;
            } else if (diff < 0) {
              deltaCell = <td className='num'><span className='no'>{diff}</span></td>;
            } else {
              deltaCell = <td className='num muted'>0</td>;
            }
          }

          const wins = e.ww + e.wt;
          const losses = e.ll + e.tl;
          const ties = e.split;
          const initText = `${Math.round(e.meanInitMillis)} ms`;
          const tpText = e.meanTeamPreviewMillis !== undefined
            ? `${Math.round(e.meanTeamPreviewMillis)} ms`
            : '—';
          const turnText = `${Math.round(e.meanTurnMillis)} ms`;
          const meanRamText = `${Math.round(e.meanRam).toLocaleString('en-US')} MiB`;
          const peakRamTip = `Peak: ${Math.round(e.peakRam).toLocaleString('en-US')} MiB`;
          const hasRowCpu = e.cpuMatches > 0 && e.meanCpuCores > 0;
          const hasRowGpu = e.gpuMatches > 0 && Math.round(e.meanGpuPercent) > 0;
          const cpuText = hasRowCpu ? e.meanCpuCores.toFixed(1) : '—';
          const gpuText = hasRowGpu ? `${Math.round(e.meanGpuPercent)}%` : '—';
          const totalFaults = e.crashes + e.timeouts + e.ooms + e.invalidChoices;
          const invalidTotal =
            e.invalidCantMove + e.invalidCantSwitch + e.invalidTarget + e.invalidOther;
          const classes: string[] = ['battle-row'];
          if (isRetired) classes.push('secondary');
          if (idx >= util.TABLE_PAGE_SIZE) classes.push('hide');

          const tenureParts: util.LocalizedTitlePart[] = [];
          if (e.startedAt > 0) {
            tenureParts.push({prefix: 'Entered ladder ', epoch: e.startedAt, format: 'date'});
            let tenureEnd = endRefSec;
            if (isRetired && e.retiredAt) {
              tenureParts.push({prefix: 'Retired ', epoch: e.retiredAt, format: 'date'});
              tenureEnd = archivedAt !== undefined
                ? Math.min(e.retiredAt, archivedAt)
                : e.retiredAt;
            } else if (archivedAt !== undefined) {
              tenureParts.push({prefix: 'Archived ', epoch: archivedAt, format: 'date'});
            }
            const tenureDays = Math.max(0, Math.floor((tenureEnd - e.startedAt) / 86400));
            tenureParts.push(`${tenureDays}d on ladder`);
          }
          const submittedTitle: util.LocalizedTitlePart[] = [
            {prefix: 'Submitted ', epoch: e.submittedAt},
            ...tenureParts,
          ];

          const proj = projections.get(e.versionId);
          const customDefaultCi = proj
            ? Math.min(350, Math.max(5, Math.floor((proj.ci95 - 1) / 5) * 5))
            : 30;
          const customEval = proj
            ? ratings.evaluatePrecisionCurve(proj, customDefaultCi, nowSec)
            : undefined;
          const customNeeded = customEval?.matchesNeeded ?? 0;
          const customEstAt = customEval?.estimatedAt;
          const curveAttr = proj?.curve && proj.curve.length > 1
            ? proj.curve.map(pt => {
              const days = pt.estimatedDays !== undefined ? pt.estimatedDays.toFixed(2) : '';
              return `${pt.se.toFixed(2)},${pt.matchesNeeded},${days}`;
            }).join(';')
            : undefined;
          const tailInfo = proj?.tailInfoPerMatch ?? proj?.infoPerMatch;
          const tailRate = proj?.curve && proj.curve.length > 0
            ? proj.tailMatchesPerDay
            : proj?.matchesPerDay;
          const detailGridClass = proj ? 'battle-detail-grid precision-grid' : 'battle-detail-grid';

          return [
            <tr
              className={classes.join(' ')}
              tabIndex={0}
              data-vrow={e.version}
              aria-expanded='false'
            >
              <td {...util.localizedTitle(tenureParts)}>
                <span className='battle-toggle' aria-hidden='true'>▸</span>
                {isPrimary
                  ? <code><strong>{e.version}</strong></code>
                  : <code>{e.version}</code>}
                {util.renderInfoDot(e.infoStatus)}
                {isRetired && <> <span className='muted'>(retired)</span></>}
              </td>
              <td className='num'>
                {isPrimary ? <strong>{eloRounded}</strong> : eloRounded}{' '}
                <span className='muted'>±{ci}</span>
              </td>
              {deltaCell}
              <td className='num'>{e.gxe.toFixed(1)}%</td>
              <td className='num' title={render.formatMatchRecordTooltip(e)}>
                {wins}–{ties}–{losses}
              </td>
              <td className='num'>{initText}</td>
              {hasTeamPreview && <td className='num'>{tpText}</td>}
              <td className='num'>{turnText}</td>
              <td className='num' title={peakRamTip}>{meanRamText}</td>
              {hasCpu && (
                <td className={hasRowCpu ? 'num' : 'num muted'}>{cpuText}</td>
              )}
              {hasGpu && (
                <td className={hasRowGpu ? 'num' : 'num muted'}>
                  {gpuText}
                </td>
              )}
              <td className='num muted'>
                <util.Time
                  epoch={e.submittedAt}
                  format='date'
                  title={submittedTitle}
                />
              </td>
            </tr>,
            <tr className='battle-detail-row hide'>
              <td colSpan={colCount}>
                <div className='battle-detail'>
                  <div className={detailGridClass}>
                    <div className='battle-detail-card'>
                      <div className='battle-detail-title'>
                        <span>Game Faults</span>
                        <span className='battle-detail-sub'>
                          {renderCount(totalFaults)}
                        </span>
                      </div>
                      <div className='battle-detail-line'>
                        <span className='muted'>Crashes</span>
                        <span>{renderCount(e.crashes)}</span>
                      </div>
                      <div className='battle-detail-line'>
                        <span className='muted'>Timeouts</span>
                        <span>{renderCount(e.timeouts)}</span>
                      </div>
                      <div className='battle-detail-line'>
                        <span className='muted'>OOMs</span>
                        <span>{renderCount(e.ooms)}</span>
                      </div>
                      <div className='battle-detail-line'>
                        <span className='muted'>Invalid choice</span>
                        <span>{renderCount(e.invalidChoices)}</span>
                      </div>
                    </div>
                    <div className='battle-detail-card'>
                      <div className='battle-detail-title'>
                        <span>Protocol Errors</span>
                        <span className='battle-detail-sub'>
                          {renderCount(invalidTotal)}
                        </span>
                      </div>
                      <div className='battle-detail-line'>
                        <span className='muted'>Can&apos;t move</span>
                        <span>{renderCount(e.invalidCantMove)}</span>
                      </div>
                      <div className='battle-detail-line'>
                        <span className='muted'>Can&apos;t switch</span>
                        <span>{renderCount(e.invalidCantSwitch)}</span>
                      </div>
                      <div className='battle-detail-line'>
                        <span className='muted'>Invalid target</span>
                        <span>{renderCount(e.invalidTarget)}</span>
                      </div>
                      <div className='battle-detail-line'>
                        <span className='muted'>Other invalid</span>
                        <span>{renderCount(e.invalidOther)}</span>
                      </div>
                      <div className='battle-detail-line'>
                        <span
                          className='muted'
                          title={
                            'Informational [Unavailable choice] retries ' +
                                '(not counted as faults)'
                          }
                        >
                          Unavailable choices (info)
                        </span>
                        <span>{renderCount(e.unavailableChoices, false)}</span>
                      </div>
                    </div>
                    {proj && (
                      <div className='battle-detail-card'>
                        <div className='battle-detail-title'>
                          <span>Precision ETA</span>
                          <span className='battle-detail-sub'>
                            {proj.matchesPerDay !== undefined
                              ? `~${proj.matchesPerDay.toFixed(1)}/d`
                              : (proj.ranked
                                ? 'Ranked'
                                : `SE ${Math.ceil(e.se)} → ≤${RANKED_MAX_SE}`)}
                          </span>
                        </div>
                        {proj.targets.map(t => (
                          <div className='battle-detail-line'>
                            <span className='muted'>
                              ±{t.ci95} Elo{t.label ? ` (${t.label})` : ''}
                            </span>
                            <span>
                              {t.matchesNeeded === 0 ? (
                                <span className='yes'>Reached</span>
                              ) : (
                                <>
                                  <strong>+{t.matchesNeeded}</strong>
                                  {t.estimatedAt !== undefined && (
                                    <>
                                      {' '}
                                      <span className='muted'>
                                        (<util.Time epoch={t.estimatedAt} format='date' />)
                                      </span>
                                    </>
                                  )}
                                </>
                              )}
                            </span>
                          </div>
                        ))}
                        <div className='battle-detail-line precision-custom-line'>
                          <label className='muted'>
                            ±
                            <input
                              type='number'
                              className='precision-ci-input'
                              min={5}
                              max={350}
                              step={5}
                              value={customDefaultCi}
                              aria-label='Target 95% confidence interval in Elo'
                              data-se={e.se.toFixed(3)}
                              data-info={(tailInfo ?? proj.infoPerMatch).toExponential(6)}
                              data-rate={tailRate?.toFixed(4) ?? ''}
                              data-curve={curveAttr}
                              data-now={nowSec}
                            />{' '}
                            Elo
                          </label>
                          <span className='precision-custom-out'>
                            {customNeeded === 0 ? (
                              <span className='yes'>Reached</span>
                            ) : (
                              <>
                                <strong>+{customNeeded}</strong>
                                {customEstAt !== undefined && (
                                  <>
                                    {' '}
                                    <span className='muted'>
                                      (<util.Time epoch={customEstAt} format='date' />)
                                    </span>
                                  </>
                                )}
                              </>
                            )}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </td>
            </tr>,
          ];
        })}
      </util.PaginatedTable>
    </div>
  );
}

function renderHeadToHeadPane(opts: {
  agentId: number;
  agentName: string;
  ladderKey: string;
  isDefault: boolean;
  agentEntries: db.AgentLadderProfileEntry[];
  allEntries: db.LeaderboardEntryView[];
  pairs: db.PairAggregateRow[];
  loadAllPairs: () => db.PairAggregateRow[];
  getLadderParams: () => {sigmaTau: number; tieKappa: number};
  links: render.AgentLinkContext;
}): {
  pane: util.Html;
  empty: boolean;
  compareOptionsHtml: string;
  hasCompare: boolean;
} {
  const {
    agentId,
    agentName,
    ladderKey,
    isDefault,
    agentEntries,
    allEntries,
    pairs,
    loadAllPairs,
    getLadderParams,
    links,
  } = opts;
  const noneOpt = String(<option value='none' selected={true}>None</option>);
  const emptyPane = (
    <div
      className={isDefault ? 'table-wrap profile-pane' : 'table-wrap profile-pane hide'}
      data-ladder={ladderKey}
      data-empty='true'
    >
      <p className='empty-state muted'>No head-to-head matches yet.</p>
    </div>
  );

  const activeEntries = agentEntries
    .filter(e => e.role === 'champion' || e.role === 'challenger')
    .sort(compareProfileEntries);
  const rep = activeEntries[0] ?? agentEntries[0];
  if (!rep) return {pane: emptyPane, empty: true, compareOptionsHtml: noneOpt, hasCompare: false};

  const pairMap = new Map<string, db.PairAggregateRow>();
  for (const p of pairs) {
    pairMap.set(`${p.lowVersionId}:${p.highVersionId}`, p);
  }

  // Pick each opponent agent's primary active (or top) version that has played against `rep`.
  const oppCandidates = allEntries.filter(e => e.agentId !== agentId);
  const seenOppAgents = new Set<number>();
  const h2hRows: util.Html[] = [];

  let fallbackSolve: ReturnType<typeof ratings.solveIndexedRatings> | undefined;
  const ladderParams = pairs.length > 0 ? getLadderParams() : {sigmaTau: 0, tieKappa: 0};

  for (const opp of oppCandidates) {
    if (seenOppAgents.has(opp.agentId)) continue;
    const lowId = Math.min(rep.versionId, opp.versionId);
    const highId = Math.max(rep.versionId, opp.versionId);
    const pair = pairMap.get(`${lowId}:${highId}`);
    if (!pair) continue;

    const isLow = rep.versionId === lowId;
    const counts = render.perspectiveMatchCounts(pair, isLow);
    const wins = counts.ww + counts.wt;
    const losses = counts.ll + counts.tl;
    const ties = counts.split;
    const total = wins + losses + ties;
    if (total === 0) continue;

    seenOppAgents.add(opp.agentId);

    const oppHref = render.resolveAgentHref(links, opp.agentSlug, opp.agentName);
    const oppLink = render.formatAgentLink(opp.agentName, oppHref, true);
    const oppElo = Math.round(opp.elo);
    const oppCi = Math.round(1.96 * opp.se);

    const scorePct = ((wins + 0.5 * ties) / total) * 100;
    const deltaTheta = (rep.elo - opp.elo) / ratings.ELO_SCALE;
    const expPct = ratings.expectedMatchScore(
      deltaTheta,
      ladderParams.sigmaTau,
      ladderParams.tieKappa
    ) * 100;
    const resid = scorePct - expPct;
    const residSign = resid > 0 ? '+' : '';
    const residText = `${residSign}${resid.toFixed(1)}%`;
    let residNode: util.Child = residText;
    let residTip: string | undefined;
    // Gate stylistic Best Matchup / Nemesis highlighting on >= 10 paired matches so tiny early
    // samples (e.g. 1-0 = +50% over expectation) don't masquerade as non-transitive counterpicks.
    if (total >= 10 && resid >= 4.5) {
      residNode = <span className='yes'>{residText}</span>;
      residTip = `Best Matchup (${residText} over expectation)`;
    } else if (total >= 10 && resid <= -4.5) {
      residNode = <span className='no'>{residText}</span>;
      residTip = `Relative underperformance vs. expectation (${residText})`;
    }

    const signedCur = isLow ? pair.currentStreak : -pair.currentStreak;
    const maxW = isLow ? pair.lowMaxWinStreak : pair.highMaxWinStreak;
    const maxL = isLow ? pair.highMaxWinStreak : pair.lowMaxWinStreak;
    let curStrNode: util.Child;
    if (signedCur >= 3) curStrNode = <span className='yes'>W{signedCur}</span>;
    else if (signedCur >= 1) curStrNode = `W${signedCur}`;
    else if (signedCur <= -3) curStrNode = <span className='no'>L{-signedCur}</span>;
    else if (signedCur <= -1) curStrNode = `L${-signedCur}`;
    else curStrNode = 'T1';

    let losVal = pair.lowLos !== undefined
      ? (isLow ? pair.lowLos : 1 - pair.lowLos)
      : undefined;
    if (losVal === undefined) {
      fallbackSolve ??= ratings.solveIndexedRatings(allEntries, loadAllPairs());
      const idxUs = fallbackSolve.indexByVer.get(rep.versionId);
      const idxOpp = fallbackSolve.indexByVer.get(opp.versionId);
      if (idxUs !== undefined && idxOpp !== undefined) {
        losVal = ratings.computeLOS(
          fallbackSolve.theta,
          fallbackSolve.covariance,
          fallbackSolve.indexByVer.size,
          idxUs,
          idxOpp
        );
      }
    }
    const losPct = losVal !== undefined ? losVal * 100 : 50;

    const wtlTip = render.formatMatchRecordTooltip(counts);
    const rowCls = h2hRows.length >= util.TABLE_PAGE_SIZE ? 'opp-row hide' : 'opp-row';

    h2hRows.push(
      <tr
        className={rowCls}
        data-opp={opp.agentSlug}
        title={`Click to filter Matches vs. ${opp.agentName}`}
      >
        <td data-val={opp.agentName}>
          {util.raw(oppLink)} <code className='muted'>{opp.version}</code>
        </td>
        <td className='num' data-val={oppElo}>
          {oppElo} <span className='muted'>±{oppCi}</span>
        </td>
        <td className='num' data-val={wins} title={wtlTip}>
          {wins}–{ties}–{losses}
        </td>
        <td className='num' data-val={scorePct.toFixed(1)}>
          {scorePct >= 50
            ? <strong>{scorePct.toFixed(1)}%</strong>
            : `${scorePct.toFixed(1)}%`}
        </td>
        <td className='num muted' data-val={expPct.toFixed(1)}>
          {expPct.toFixed(1)}%
        </td>
        <td className='num' data-val={resid.toFixed(1)} title={residTip}>
          {residNode}
        </td>
        <td className='center' data-val={signedCur}>
          {curStrNode} <span className='muted'>({maxW}W/{maxL}L)</span>
        </td>
        <td className='num' data-val={losPct.toFixed(1)}>
          {losPct.toFixed(1)}%
        </td>
      </tr>
    );
  }

  if (h2hRows.length === 0) {
    return {pane: emptyPane, empty: true, compareOptionsHtml: noneOpt, hasCompare: false};
  }

  // List Compare candidates directly from already-loaded ladder entries (other versions of this
  // project first, then primary versions of rivals); full common-opponent comparison is fetched
  // on demand via `/projects/:slug/compare.json` so profile SSR never scans full `pair_aggregates`.
  const cmpOptNodes: util.Child[] = [<option value='none' selected={true}>None</option>];
  const seenCandVer = new Set<number>([rep.versionId]);
  for (const e of agentEntries) {
    if (seenCandVer.has(e.versionId) || e.matches <= 0) continue;
    seenCandVer.add(e.versionId);
    const suffix = e.role === 'retired' ? ' (retired)' : '';
    cmpOptNodes.push(<option value={String(e.versionId)}>{agentName} {e.version}{suffix}</option>);
  }
  const seenRivalAgent = new Set<number>();
  for (const e of oppCandidates) {
    if (seenRivalAgent.has(e.agentId) || seenCandVer.has(e.versionId) || e.matches <= 0) continue;
    seenRivalAgent.add(e.agentId);
    seenCandVer.add(e.versionId);
    cmpOptNodes.push(<option value={String(e.versionId)}>{e.agentName} {e.version}</option>);
  }
  const compareOptionsHtml = String(<>{cmpOptNodes}</>);
  const hasCompare = cmpOptNodes.length > 1;

  const thWtl = render.WTL_HEADER_TITLE;
  const thExp = 'Expected Score %';
  const thDelta = 'Actual Score % - Expected Score %';
  const thStr = 'Current streak (Longest Win / Loss streak vs. Opponent)';
  const thLos = 'Pairwise Likelihood of Superiority';

  return {
    empty: false,
    compareOptionsHtml,
    hasCompare,
    pane: (
      <div className={isDefault ? 'profile-pane' : 'profile-pane hide'} data-ladder={ladderKey}>
        <util.PaginatedTable
          className='h2h-table'
          head={(
            <tr>
              <th className='sortable' data-col='0' data-type='str'>Opponent</th>
              <th className='num sortable' data-col='1' data-type='num'>Elo</th>
              <th className='num sortable' data-col='2' data-type='num' title={thWtl}>
                W–T–L
              </th>
              <th className='num sortable' data-col='3' data-type='num'>Score</th>
              <th className='num sortable' data-col='4' data-type='num' title={thExp}>
                Expected
              </th>
              <th className='num sortable' data-col='5' data-type='num' title={thDelta}>
                {'\u0394'}
              </th>
              <th className='center sortable' data-col='6' data-type='num' title={thStr}>
                Streak
              </th>
              <th className='num sortable' data-col='7' data-type='num' title={thLos}>
                LOS
              </th>
            </tr>
          )}
          pager={{
            label: 'Head-to-head pagination',
            total: h2hRows.length,
            singular: 'opponent',
            plural: 'opponents',
          }}
        >
          {h2hRows}
        </util.PaginatedTable>
      </div>
    ),
  };
}

function invertCategory(cat: db.RecentMatchView['category']): string {
  const flip = (c: string) => (c === 'W' ? 'L' : c === 'L' ? 'W' : 'T');
  return `${flip(cat[0])}${flip(cat[1])}`;
}

function renderRecentMatchesPane(opts: {
  agentSlug: string;
  ladderKey: string;
  ladderHash: string;
  isDefault: boolean;
  matches: arena.BattleHistoryEntry[];
  totalMatches: number;
  agentLinks: Readonly<Record<string, string>>;
  nowSec: number;
}): util.Html {
  const {
    agentSlug,
    ladderKey,
    ladderHash,
    isDefault,
    matches,
    totalMatches,
    agentLinks,
    nowSec,
  } = opts;

  return (
    <div className={isDefault ? 'profile-pane' : 'profile-pane hide'} data-ladder={ladderKey}>
      <util.PaginatedTable
        className='matches-table'
        head={(
          <tr>
            <th>Match</th>
            <th>Version</th>
            <th>Opponent</th>
            <th className='center' title='Match Outcome (Game 1 / Game 2 Outcomes)'>Result</th>
            <th className='num'>Completed</th>
          </tr>
        )}
        pager={{
          label: 'Matches pagination',
          total: totalMatches,
          singular: 'match',
          plural: 'matches',
          prevLabel: '\u2190 Newer',
          nextLabel: 'Older \u2192',
          server: true,
        }}
      >
        {matches.length === 0 ? (
          <tr><td colSpan={5} className='center muted'>No completed matches yet.</td></tr>
        ) : (
          matches.map((m, idx) => {
            const weAreP1 = m.p1.slug === agentSlug;
            const ourSide = weAreP1 ? m.p1 : m.p2;
            const oppSide = weAreP1 ? m.p2 : m.p1;
            const ternary = ratings.toTernaryMatchOutcome(m.category);
            const ourOutcome = weAreP1 ? ternary.p1 : ternary.p2;
            const ourCat = weAreP1 ? m.category : invertCategory(m.category);

            let resNode: util.Html;
            if (ourOutcome === 'W') {
              resNode = (
                <><span className='yes'>W</span> <span className='muted'>({ourCat})</span></>
              );
            } else if (ourOutcome === 'L') {
              resNode = (
                <><span className='no'>L</span> <span className='muted'>({ourCat})</span></>
              );
            } else {
              resNode = <>T <span className='muted'>({ourCat})</span></>;
            }

            const rawOppHref = agentLinks[oppSide.slug];
            const oppHref = rawOppHref && ladderHash && !rawOppHref.includes('#')
              ? `${rawOppHref}#${encodeURIComponent(ladderHash)}`
              : rawOppHref;
            const rel = render.formatRelativeTime(nowSec, m.completedAt);
            const detailHtml = render.battleInlineDetailHtml(m, {
              hideLadder: true,
              perspectiveSlot: weAreP1 ? 'p1' : 'p2',
            });
            const rowCls = idx >= util.TABLE_PAGE_SIZE ? 'battle-row hide' : 'battle-row';

            return (
              <>
                <tr
                  className={rowCls}
                  data-ver={ourSide.version}
                  data-opp={oppSide.slug}
                  tabIndex={0}
                  aria-expanded='false'
                >
                  <td>
                    <span className='battle-toggle' aria-hidden='true'>{'\u25b8'}</span>
                    <code>{m.id}</code>
                  </td>
                  <td>
                    <code>{ourSide.version}</code>
                    {render.renderEloDeltaNode(ourSide)}
                  </td>
                  <td>
                    {util.raw(render.formatAgentLink(oppSide.name, oppHref, false))}{' '}
                    <code className='muted'>{oppSide.version}</code>
                    {render.renderEloDeltaNode(oppSide)}
                  </td>
                  <td className='center'>{resNode}</td>
                  <td
                    className='num muted'
                    data-ts={m.completedAt}
                    {...util.localizedTitle([{epoch: m.completedAt}])}
                  >
                    {rel}
                  </td>
                </tr>
                <tr className='battle-detail-row hide' data-detail-for={m.id}>
                  <td colSpan={5}>{util.raw(detailHtml)}</td>
                </tr>
              </>
            );
          })
        )}
      </util.PaginatedTable>
    </div>
  );
}

function buildProjectMetaRows(
  db: db.Database,
  agent: db.AgentRow,
  meta: render.ProjectMeta | undefined,
  latestEntry: db.AgentLadderArtifact | undefined,
  wikiHref?: string
): util.Html[] {
  const rows: util.Html[] = [];
  const devs = db.getDevelopersForAgent(agent.id);
  if (devs.length > 0) {
    rows.push(
      <tr>
        <td><strong>Author</strong></td>
        <td>
          {devs.map((d, i) => [
            i > 0 && ', ',
            <a href={`https://www.smogon.com/forums/members/${d.smogonId}/`} className='subtle'>
              {d.smogonUsername}
            </a>,
          ])}
        </td>
      </tr>
    );
  }

  if (meta?.company) {
    const companyNode = typeof meta.company === 'string'
      ? meta.company
      : meta.company.url
        ? <a href={meta.company.url} className='subtle'>{meta.company.name}</a>
        : meta.company.name;
    rows.push(<tr><td><strong>Company</strong></td><td>{companyNode}</td></tr>);
  }

  if (meta?.active !== undefined) {
    const activeNode = Array.isArray(meta.active)
      ? (meta.active[0] === meta.active[1]
        ? `${meta.active[0]}`
        : `${meta.active[0]} – ${meta.active[1]}`)
      : <>{meta.active} – <em>present</em></>;
    rows.push(<tr><td><strong>Active</strong></td><td>{activeNode}</td></tr>);
  }

  if (meta?.license) {
    rows.push(<tr><td><strong>License</strong></td><td><tt>{meta.license}</tt></td></tr>);
  } else if (meta?.source) {
    rows.push(<tr><td><strong>License</strong></td><td>None</td></tr>);
  }

  if (meta?.source) {
    const identifier = /^https:\/\/git(hub|lab)\.com\//.test(meta.source)
      ? meta.source.slice(19)
      : meta.source;
    rows.push(
      <tr>
        <td><strong>Source</strong></td>
        <td><a href={meta.source}>{identifier}</a></td>
      </tr>
    );
  }

  if (meta?.engine) {
    const renderEngine = (e: string | {name: string; url: string}) =>
      typeof e === 'string' ? e : <a href={e.url} className='subtle'>{e.name}</a>;
    const engNode = Array.isArray(meta.engine)
      ? meta.engine.map((e, i) => [i > 0 && ', ', renderEngine(e)])
      : renderEngine(meta.engine);
    rows.push(<tr><td><strong>Engine</strong></td><td>{engNode}</td></tr>);
  }

  if (meta?.language) {
    const langText = Array.isArray(meta.language)
      ? meta.language.join(', ')
      : meta.language;
    rows.push(<tr><td><strong>Language</strong></td><td>{langText}</td></tr>);
  }

  if (latestEntry) {
    const pkgNode = latestEntry.package === 'bundle'
      ? <><tt>darwin/arm64</tt> bundle</>
      : <><tt>linux/arm64</tt> OCI</>;
    rows.push(
      <tr>
        <td><strong>Artifact</strong></td>
        <td>
          {pkgNode}
          {latestEntry.unpackedBytes !== undefined && (
            <>
              {' '}
              <span className='muted'>
                ({Math.round(latestEntry.unpackedBytes / (1024 * 1024))} MiB)
              </span>
            </>
          )}
        </td>
      </tr>
    );
  }

  if (wikiHref) {
    rows.push(
      <tr>
        <td><strong>Wiki</strong></td>
        <td><a href={wikiHref}>{agent.name}</a></td>
      </tr>
    );
  }

  return rows;
}

function shortTournamentFormat(format: string, bestOf: number): {label: string; title: string} {
  const full = render.FORMAT_TITLES[format] ?? format;
  const suffix = bestOf > 1 ? ` Bo${bestOf}` : '';
  if (format.startsWith('gen1ou')) return {label: `RBY${suffix}`, title: full};
  if (format.startsWith('gen3ou')) return {label: `ADV${suffix}`, title: full};
  if (format.startsWith('gen9ou')) return {label: `SV${suffix}`, title: full};
  if (format.startsWith('gen9random')) return {label: `RAND${suffix}`, title: full};
  if (format.includes('vgc')) return {label: `VGC${suffix}`, title: full};
  return {label: `${format}${suffix}`, title: full};
}

function renderTournamentsSection(
  entries: readonly db.AgentTournamentEntryView[]
): util.Child {
  if (entries.length === 0) return undefined;
  return (
    <section id='tournaments'>
      <h3><a href='#tournaments' className='subtle'>Tournaments</a></h3>
      <util.PaginatedTable
        head={(
          <tr>
            <th>Event</th>
            <th>Format</th>
            <th>Version</th>
            <th>Finish</th>
            <th className='num'>Elo</th>
            <th className='num' title={render.WTL_HEADER_TITLE}>W–T–L</th>
            <th className='num' title='Round-Robin points'>Points</th>
            <th className='num'>Date</th>
          </tr>
        )}
        pager={{
          id: 'tournaments-pager',
          label: 'Tournaments pagination',
          total: entries.length,
          singular: 'tournament',
          plural: 'tournaments',
        }}
      >
        {entries.map((t, idx) => {
          const href = `/arena/tournaments/${encodeURIComponent(t.tournamentId)}/`;
          const fmt = shortTournamentFormat(t.tournamentFormat, t.bestOf);
          const isScheduled = t.tournamentStatus === 'scheduled';
          const isRunning = t.tournamentStatus === 'running';
          const isWinner = t.tournamentStatus === 'completed' && t.finalRank === 1;
          const played = t.gameWins + t.gameTies + t.gameLosses;
          const maxRr = Math.max(1, (t.entrantCount - 1) * t.gamesPerMatchup);
          const sfNote = t.superfinal
            ? (
              <>
                {' '}
                <span className='muted'>
                  (SF {t.superfinal.wins}–{t.superfinal.ties > 0
                    ? `${t.superfinal.ties}–`
                    : ''}{t.superfinal.losses})
                </span>
              </>
            )
            : undefined;
          let finishNode: util.Child;
          if (t.tournamentStatus === 'completed' && t.finalRank !== undefined) {
            finishNode = (
              <>
                {t.finalRank === 1 ? (
                  <strong className='yes'>#{t.finalRank}</strong>
                ) : t.finalRank <= 3 ? (
                  <strong>#{t.finalRank}</strong>
                ) : (
                  `#${t.finalRank}`
                )}
                {sfNote}
              </>
            );
          } else if (isRunning) {
            finishNode = (
              <>
                <span className='yes'>Live</span>
                {sfNote}
              </>
            );
          } else {
            finishNode = <span className='muted'>Entered</span>;
          }
          const eloNode: util.Child = !isScheduled && played > 0
            ? (
              <>
                {Math.round(t.elo)}{' '}
                <span className='muted'>±{Math.round(1.96 * t.se)}</span>
              </>
            )
            : <span className='muted'>—</span>;
          const wtlNode: util.Child = !isScheduled && played > 0
            ? `${t.gameWins}–${t.gameTies}–${t.gameLosses}`
            : <span className='muted'>—</span>;
          const ptsNode: util.Child = !isScheduled && played > 0
            ? (
              <>
                {t.points.toFixed(1)} <span className='muted'>/ {maxRr}</span>
              </>
            )
            : <span className='muted'>—</span>;
          const dateEpoch = t.completedAt ?? t.startsAt;

          return (
            <tr className={idx >= util.TABLE_PAGE_SIZE ? 'hide' : undefined}>
              <td>
                <a href={href} className='subtle'>
                  {isWinner || isRunning ? <strong>{t.tournamentName}</strong> : t.tournamentName}
                </a>
              </td>
              <td><tt title={fmt.title}>{fmt.label}</tt></td>
              <td><code>{t.version}</code></td>
              <td>{finishNode}</td>
              <td className='num'>{eloNode}</td>
              <td className='num'>{wtlNode}</td>
              <td
                className='num'
                title={!isScheduled && played > 0
                  ? `Sonneborn-Berger: ${Math.round(t.sonnebornBerger)}`
                  : undefined}
              >
                {ptsNode}
              </td>
              <td className='num muted'>
                <util.Time
                  epoch={dateEpoch}
                  format='date'
                  title={[{prefix: t.completedAt ? 'Completed ' : 'Starts ', epoch: dateEpoch}]}
                />
              </td>
            </tr>
          );
        })}
      </util.PaginatedTable>
    </section>
  );
}

function buildProfileScript(
  profileDataMap: Record<string, LadderProfileClientData>,
  defaultLadderKey: string,
  agentSlug: string,
  agentLinks: Readonly<Record<string, string>>
): string {
  return `
  document.addEventListener('DOMContentLoaded', () => {
    const profileData = ${render.safeInlineJson(profileDataMap)};
    const agentSlug = ${render.safeInlineJson(agentSlug)};
    const agentLinks = ${render.safeInlineJson(agentLinks)};
    const formatTitles = ${render.safeInlineJson(render.FORMAT_TITLES)};
    const ladderRadios = document.querySelectorAll('input[name="ladder"]');
    const verSelect = document.getElementById('ver-select');
    const verPicker = document.getElementById('ver-picker');
    const verSep = document.getElementById('ver-sep');
    const oppSelect = document.getElementById('opp-select');
    const cmpSelect = document.getElementById('cmp-select');
    const cmpPicker = document.getElementById('cmp-picker');
    const cmpSummary = document.getElementById('cmp-summary');
    const reignWrap = document.querySelector('.table-wrap.reign');
    let reignTbody = document.getElementById('reign-tbody');
    const ensureReignTbody = () => {
      if (reignTbody) return reignTbody;
      const tbl = reignWrap ? reignWrap.querySelector('table') : null;
      if (!tbl) return null;
      const tb = document.createElement('tbody');
      tb.id = 'reign-tbody';
      tbl.appendChild(tb);
      reignTbody = tb;
      return tb;
    };
    const hasOwn = Object.prototype.hasOwnProperty;
    const versionsSec = document.getElementById('versions');
    const matchupsSec = document.getElementById('matchups');
    const matchesSec = document.getElementById('matches');
    const knownLadders = new Set(Array.from(ladderRadios).map(r => r.value));
    const ladderAliases = Object.create(null);
    ladderRadios.forEach(r => {
      ladderAliases[r.value] = r.value;
    });
    ladderRadios.forEach(r => {
      const lid = r.dataset.ladderId;
      if (lid && !hasOwn.call(ladderAliases, lid)) ladderAliases[lid] = r.value;
    });
    ladderRadios.forEach(r => {
      const slot = r.dataset.ladderSlot;
      if (slot && !hasOwn.call(ladderAliases, slot)) ladderAliases[slot] = r.value;
    });
    const pendingLadderFetches = Object.create(null);
    let curLad = ${render.safeInlineJson(defaultLadderKey)};
    let curVer = 'all';
    let curOpp = 'all';
    let curCmp = 'none';
    let matchPage = 1;
    let matchFetchSeq = 0;
    let compareFetchSeq = 0;
    let ladderSwitchSeq = 0;
    const pageSize = 25;
    const panePagers = new WeakMap();
    const initialMatchHtml = Object.create(null);
    const initialH2hHtml = Object.create(null);

    ${render.buildBattleDetailClientJs()}

    const invertCat = cat => {
      if (cat === 'WW') return 'LL';
      if (cat === 'LL') return 'WW';
      if (cat === 'WT') return 'LT';
      if (cat === 'TW') return 'TL';
      if (cat === 'TL') return 'TW';
      if (cat === 'LT') return 'WT';
      if (cat === 'WL') return 'LW';
      if (cat === 'LW') return 'WL';
      return 'TT';
    };

    const renderProfileMatchPair = (m, nowSec, expanded) => {
      const bothOurs = m.p1.slug === agentSlug && m.p2.slug === agentSlug;
      const weAreP1 = (bothOurs && curVer !== 'all')
        ? m.p1.version === curVer
        : m.p1.slug === agentSlug;
      const ourSide = weAreP1 ? m.p1 : m.p2;
      const oppSide = weAreP1 ? m.p2 : m.p1;
      const ourCat = weAreP1 ? m.category : invertCat(m.category);
      let resHtml;
      if (ourCat === 'WW' || ourCat === 'WT' || ourCat === 'TW') {
        resHtml = '<span class="yes">W</span> <span class="muted">(' + esc(ourCat) + ')</span>';
      } else if (ourCat === 'LL' || ourCat === 'LT' || ourCat === 'TL') {
        resHtml = '<span class="no">L</span> <span class="muted">(' + esc(ourCat) + ')</span>';
      } else {
        resHtml = 'T <span class="muted">(' + esc(ourCat) + ')</span>';
      }

      const tsTitle = localTimestamp(m.completedAt);
      const rel = relTime(nowSec, m.completedAt);

      const tr = document.createElement('tr');
      tr.className = 'battle-row' + (expanded ? ' expanded' : '');
      tr.dataset.ver = ourSide.version;
      tr.dataset.opp = oppSide.slug;
      tr.tabIndex = 0;
      tr.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      const ladData = profileData[curLad];
      const ladHash = (ladData && ladData.ladderHash) || curLad;
      tr.innerHTML =
        '<td><span class="battle-toggle" aria-hidden="true">&#9656;</span><code>' +
        esc(m.id) + '</code></td>' +
        '<td><code>' + esc(ourSide.version) + '</code>' + formatEloDeltaHtml(ourSide) + '</td>' +
        '<td>' + renderAgent(oppSide, false, ladHash) + formatEloDeltaHtml(oppSide) + '</td>' +
        '<td class="center">' + resHtml + '</td>' +
        '<td class="num muted" title="' + esc(tsTitle) +
        '" data-ts="' + m.completedAt + '">' + esc(rel) + '</td>';

      const detailTr = document.createElement('tr');
      detailTr.className = 'battle-detail-row' + (expanded ? '' : ' hide');
      detailTr.dataset.detailFor = m.id;
      detailTr.innerHTML = '<td colspan="5">' +
        renderMatchDetailHtml(m, true, weAreP1 ? 'p1' : 'p2') + '</td>';
      if (expanded) {
        const slot = detailTr.querySelector('.battle-detail[data-match-id]');
        if (slot) void loadRowReplay(slot, 1);
      }
      return [tr, detailTr];
    };

    const renderMatchesList = (tbody, matches, nowSec) => {
      if (!tbody) return;
      if (!matches || matches.length === 0) {
        if (curVer !== 'all' || curOpp !== 'all') {
          tbody.innerHTML =
            '<tr class="empty-filter-row"><td colspan="5" class="center muted">' +
            'No matching battles.</td></tr>';
        } else {
          tbody.innerHTML =
            '<tr><td colspan="5" class="center muted">No completed matches yet.</td></tr>';
        }
        return;
      }
      const frag = document.createDocumentFragment();
      for (const m of matches) {
        const pair = renderProfileMatchPair(m, nowSec, false);
        frag.appendChild(pair[0]);
        frag.appendChild(pair[1]);
      }
      tbody.innerHTML = '';
      tbody.appendChild(frag);
    };

    ${util.UPDATE_TABLE_PAGER_SCRIPT}

    const updatePagerControls = (pager, page, total) => {
      updateTablePager(pager, page, total, pageSize);
    };

    const wireVersionsOrMatchupsPane = pane => {
      const pager = pane.querySelector('.pager[data-table-pager]');
      if (!pane.querySelector('tbody') || !pager) return;
      let page = 1;
      const apply = () => {
        const curTbody = pane.querySelector('tbody');
        if (!curTbody) return;
        const rows = Array.from(curTbody.querySelectorAll('tr:not(.battle-detail-row)'));
        const total = rows.length;
        const totalPages = Math.max(1, Math.ceil(total / pageSize));
        if (page > totalPages) page = totalPages;
        if (page < 1) page = 1;
        const start = (page - 1) * pageSize;
        rows.forEach((row, idx) => {
          const hidden = idx < start || idx >= start + pageSize;
          row.classList.toggle('hide', hidden);
          const detail = row.nextElementSibling;
          if (hidden && detail && detail.classList.contains('battle-detail-row')) {
            row.classList.remove('expanded');
            row.setAttribute('aria-expanded', 'false');
            detail.classList.add('hide');
          }
        });
        updatePagerControls(pager, page, total);
      };
      const prevBtn = pager.querySelector('[data-pager-prev]');
      const nextBtn = pager.querySelector('[data-pager-next]');
      if (prevBtn) {
        prevBtn.addEventListener('click', () => {
          if (page > 1) {
            page--;
            apply();
          }
        });
      }
      if (nextBtn) {
        nextBtn.addEventListener('click', () => {
          page++;
          apply();
        });
      }
      panePagers.set(pane, {
        reset: () => {
          page = 1;
          apply();
        },
      });
    };

    const wireH2hTable = table => {
      const headers = table.querySelectorAll('th.sortable');
      let sortCol = -1;
      let sortAsc = false;
      headers.forEach(th => th.addEventListener('click', () => {
        const col = Number(th.dataset.col);
        const isNum = th.dataset.type === 'num';
        sortAsc = sortCol === col ? !sortAsc : !isNum;
        sortCol = col;
        const tbody = table.querySelector('tbody');
        const rows = Array.from(tbody.querySelectorAll('tr'));
        rows.sort((a, b) => {
          const av = a.children[col].dataset.val || '';
          const bv = b.children[col].dataset.val || '';
          const cmp = isNum ? Number(av) - Number(bv) : av.localeCompare(bv);
          if (cmp !== 0) return sortAsc ? cmp : -cmp;
          return (a.children[0].textContent || '').localeCompare(b.children[0].textContent || '');
        });
        rows.forEach(row => tbody.appendChild(row));
        const pane = table.closest('.profile-pane');
        const ctrl = pane ? panePagers.get(pane) : undefined;
        if (ctrl) ctrl.reset();
      }));
    };

    document.querySelectorAll('#versions .profile-pane, #matchups .profile-pane, #tournaments')
      .forEach(wireVersionsOrMatchupsPane);
    document.querySelectorAll('.h2h-table').forEach(wireH2hTable);

    const captureDefaultH2h = ladKey => {
      if (initialH2hHtml[ladKey] || !matchupsSec) return;
      const tbl = matchupsSec.querySelector(
        '.profile-pane[data-ladder="' + ladKey + '"] .h2h-table'
      );
      if (tbl) initialH2hHtml[ladKey] = tbl.innerHTML;
    };
    captureDefaultH2h(curLad);

    const applyCompare = async targetKey => {
      curCmp = targetKey || 'none';
      const seq = ++compareFetchSeq;
      const fetchLad = curLad;
      const ladData = profileData[curLad];
      const pane = matchupsSec
        ? matchupsSec.querySelector('.profile-pane[data-ladder="' + curLad + '"]')
        : null;
      const tbl = pane ? pane.querySelector('.h2h-table') : null;
      if (!tbl || !ladData) {
        if (cmpSummary) {
          cmpSummary.innerHTML = '';
          cmpSummary.classList.add('hide');
        }
        return;
      }
      captureDefaultH2h(curLad);
      if (curCmp === 'none') {
        if (initialH2hHtml[curLad]) {
          tbl.innerHTML = initialH2hHtml[curLad];
          wireH2hTable(tbl);
        }
        if (cmpSummary) {
          cmpSummary.innerHTML = '';
          cmpSummary.classList.add('hide');
        }
        const ctrl = panePagers.get(pane);
        if (ctrl) ctrl.reset();
        tbl.querySelectorAll('tr.opp-row').forEach(row => {
          row.classList.toggle('active-opp', curOpp !== 'all' && row.dataset.opp === curOpp);
        });
        return;
      }

      let data = null;
      try {
        const url = '/projects/' + encodeURIComponent(agentSlug) +
          '/compare.json?ladder=' + encodeURIComponent(fetchLad) +
          '&target=' + encodeURIComponent(curCmp);
        const res = await fetch(url, {
          cache: 'no-cache',
          headers: {Accept: 'application/json'},
        });
        if (res.ok) data = await res.json();
      } catch {}
      if (seq !== compareFetchSeq || curLad !== fetchLad || curCmp !== targetKey || !data) {
        return;
      }

      const shared = (data.shared || []).map(opp => ({
        opp,
        edge: opp.rep.scorePct - opp.target.scorePct,
      }));
      const dElo = data.repElo - data.targetElo;
      const seDiff = typeof data.diffSe === 'number'
        ? data.diffSe
        : Math.sqrt(data.repSe * data.repSe + data.targetSe * data.targetSe);
      const ciDiff = Math.round(1.96 * seDiff);
      const dEloStr = (dElo >= 0 ? '+' : '') + dElo + ' ±' + ciDiff + ' Elo';
      const summaryParts = [
        'vs. <strong>' + esc(data.targetLabel) + '</strong>: <strong>' + esc(dEloStr) + '</strong>',
      ];
      if (typeof data.los === 'number') {
        summaryParts.push('LOS <strong>' + data.los.toFixed(1) + '%</strong>');
      }
      if (data.direct) {
        const d = data.direct;
        summaryParts.push(
          'Direct ' + d.wins + '–' + d.ties + '–' + d.losses +
          ' (' + d.scorePct.toFixed(1) + '%)'
        );
      }
      let bodyHtml = '';
      let footHtml = '';
      if (shared.length > 0) {
        const meanA = shared.reduce((s, r) => s + r.opp.rep.scorePct, 0) / shared.length;
        const meanB = shared.reduce((s, r) => s + r.opp.target.scorePct, 0) / shared.length;
        const meanEdge = meanA - meanB;
        const eSign = meanEdge >= 0 ? '+' : '';
        const eCls = meanEdge >= 3 ? 'yes' : (meanEdge <= -3 ? 'no' : '');
        const eHtml = eCls
          ? '<span class="' + eCls + '">' + eSign + meanEdge.toFixed(1) + '%</span>'
          : (eSign + meanEdge.toFixed(1) + '%');
        summaryParts.push(
          'Common opp ' + eHtml + ' (' + shared.length + ' shared)'
        );

        bodyHtml = shared.map(r => {
          const opp = r.opp;
          const a = opp.rep;
          const b = opp.target;
          const nA = a.wins + a.ties + a.losses;
          const nB = b.wins + b.ties + b.losses;
          const oppLink = opp.href
            ? '<a href="' + esc(opp.href) + '" class="subtle"><strong>' +
              esc(opp.name) + '</strong></a>'
            : '<strong>' + esc(opp.name) + '</strong>';
          const edgeStr = (r.edge >= 0 ? '+' : '') + r.edge.toFixed(1) + '%';
          const edgeCls = r.edge >= 3 ? 'yes' : (r.edge <= -3 ? 'no' : '');
          const edgeHtml = edgeCls
            ? '<span class="' + edgeCls + '">' + edgeStr + '</span>'
            : edgeStr;
          const aHtml = a.scorePct >= 50
            ? '<strong>' + a.scorePct.toFixed(1) + '%</strong>'
            : (a.scorePct.toFixed(1) + '%');
          const bHtml = b.scorePct >= 50
            ? '<strong>' + b.scorePct.toFixed(1) + '%</strong>'
            : (b.scorePct.toFixed(1) + '%');
          const activeCls = curOpp !== 'all' && opp.slug === curOpp ? ' active-opp' : '';
          return '<tr class="opp-row' + activeCls + '" data-opp="' + esc(opp.slug) +
            '" title="Click to filter Matches vs. ' + esc(opp.name) + '">' +
            '<td data-val="' + esc(opp.name) + '">' + oppLink +
              ' <code class="muted">' + esc(opp.version) + '</code></td>' +
            '<td class="num" data-val="' + opp.elo + '">' + opp.elo +
              ' <span class="muted">±' + opp.ci + '</span></td>' +
            '<td class="num" data-val="' + a.scorePct.toFixed(1) + '" title="' +
              a.wins + '–' + a.ties + '–' + a.losses + '">' + aHtml +
              ' <span class="muted">(' + nA + ')</span></td>' +
            '<td class="num" data-val="' + b.scorePct.toFixed(1) + '" title="' +
              b.wins + '–' + b.ties + '–' + b.losses + '">' + bHtml +
              ' <span class="muted">(' + nB + ')</span></td>' +
            '<td class="num" data-val="' + r.edge.toFixed(1) + '">' + edgeHtml + '</td>' +
          '</tr>';
        }).join('');
        footHtml =
          '<tfoot><tr class="h2h-mean-row">' +
            '<td colspan="2">Mean <span class="muted">(' + shared.length + ' shared)</span></td>' +
            '<td class="num">' + meanA.toFixed(1) + '%</td>' +
            '<td class="num">' + meanB.toFixed(1) + '%</td>' +
            '<td class="num">' + eHtml + '</td>' +
          '</tr></tfoot>';
      } else {
        bodyHtml =
          '<tr><td colspan="5" class="muted empty-state">No shared opponents yet.</td></tr>';
      }
      const formatCompareHeader = (name, version, retired) =>
        esc(name) +
        ' <code class="muted">' + esc(version) + '</code>' +
        (retired ? ' <span class="muted">(retired)</span>' : '');
      tbl.innerHTML =
        '<thead><tr>' +
          '<th class="sortable" data-col="0" data-type="str">Shared Opponent</th>' +
          '<th class="num sortable" data-col="1" data-type="num">Elo</th>' +
          '<th class="num sortable" data-col="2" data-type="num">' +
            formatCompareHeader(data.repName, data.repVersion, false) + '</th>' +
          '<th class="num sortable" data-col="3" data-type="num">' +
            formatCompareHeader(data.targetName, data.targetVersion, data.targetRetired) +
          '</th>' +
          '<th class="num sortable" data-col="4" data-type="num" title="Score A - Score B">' +
            'Edge</th>' +
        '</tr></thead><tbody>' + bodyHtml + '</tbody>' + footHtml;
      wireH2hTable(tbl);
      if (cmpSummary) {
        cmpSummary.innerHTML = summaryParts.join(' <span class="muted">·</span> ');
        cmpSummary.classList.remove('hide');
      }
      const ctrl = panePagers.get(pane);
      if (ctrl) ctrl.reset();
    };

    const applyMatchesPager = async scrollMatches => {
      const ladData = profileData[curLad];
      const activeMatchPane = document.querySelector(
        '#matches .profile-pane[data-ladder="' + curLad + '"]'
      );
      if (!ladData || !activeMatchPane) return;
      const tbody = activeMatchPane.querySelector('tbody');
      const pager = activeMatchPane.querySelector('.pager[data-table-pager]');
      const vCounts = (ladData.oppCounts && ladData.oppCounts[curVer]) ||
        (ladData.oppCounts && ladData.oppCounts.all) ||
        Object.create(null);

      if (oppSelect) {
        Array.from(oppSelect.options).forEach(opt => {
          const count = opt.value === 'all' ? (vCounts.all || 0) : (vCounts[opt.value] || 0);
          const idx = opt.textContent.lastIndexOf(' (');
          if (idx >= 0) {
            opt.textContent = opt.textContent.slice(0, idx) + ' (' + count + ')';
          }
        });
      }

      const expectedTotal = curOpp === 'all' ? (vCounts.all || 0) : (vCounts[curOpp] || 0);
      const totalPages = Math.max(1, Math.ceil(expectedTotal / pageSize));
      if (matchPage > totalPages) matchPage = totalPages;
      if (matchPage < 1) matchPage = 1;

      const seq = ++matchFetchSeq;

      if (curVer === 'all' && curOpp === 'all' && matchPage === 1 && initialMatchHtml[curLad]) {
        if (tbody) tbody.innerHTML = initialMatchHtml[curLad];
        updatePagerControls(pager, 1, expectedTotal);
        if (scrollMatches && matchesSec) matchesSec.scrollIntoView();
        return;
      }

      if (expectedTotal === 0) {
        renderMatchesList(tbody, [], Math.floor(Date.now() / 1000));
        updatePagerControls(pager, 1, 0);
        if (scrollMatches && matchesSec) matchesSec.scrollIntoView();
        return;
      }

      updatePagerControls(pager, matchPage, expectedTotal);

      try {
        let qs = '?ladder=' + encodeURIComponent(ladData.ladderId) +
          '&agent=' + encodeURIComponent(agentSlug) +
          '&page=' + matchPage +
          '&limit=' + pageSize;
        if (curVer !== 'all') qs += '&version=' + encodeURIComponent(curVer);
        if (curOpp !== 'all') qs += '&vs=' + encodeURIComponent(curOpp);
        const res = await fetch('/api/battles.json' + qs, {
          cache: 'no-cache',
          headers: {Accept: 'application/json'},
        });
        if (!res.ok) return;
        const data = await res.json();
        if (seq !== matchFetchSeq) return;
        renderMatchesList(tbody, data.matches || [], Math.floor(Date.now() / 1000));
        const total = data.total !== undefined ? data.total : expectedTotal;
        updatePagerControls(pager, data.page || matchPage, total);
        if (scrollMatches && matchesSec) matchesSec.scrollIntoView();
      } catch {}
    };

    const wireMatchesPane = pane => {
      const lad = pane.dataset.ladder;
      const tbody = pane.querySelector('tbody');
      if (lad && tbody) {
        initialMatchHtml[lad] = tbody.innerHTML;
      }
      const pager = pane.querySelector('.pager[data-table-pager]');
      if (!pager) return;
      const prevBtn = pager.querySelector('[data-pager-prev]');
      const nextBtn = pager.querySelector('[data-pager-next]');
      if (prevBtn) {
        prevBtn.addEventListener('click', () => {
          if (matchPage > 1) {
            matchPage--;
            void applyMatchesPager(true);
          }
        });
      }
      if (nextBtn) {
        nextBtn.addEventListener('click', () => {
          matchPage++;
          void applyMatchesPager(true);
        });
      }
    };

    document.querySelectorAll('#matches .profile-pane').forEach(wireMatchesPane);

    const syncUrl = hashOverride => {
      if (!history.replaceState) return;
      const url = new URL(location.href);
      if (curVer && curVer !== 'all') {
        url.searchParams.set('v', curVer);
      } else {
        url.searchParams.delete('v');
      }
      if (curOpp && curOpp !== 'all') {
        url.searchParams.set('vs', curOpp);
      } else {
        url.searchParams.delete('vs');
      }
      const nextHash = hashOverride !== undefined ? hashOverride : location.hash;
      history.replaceState(null, '', url.pathname + url.search + nextHash);
    };

    const applyStats = ver => {
      curVer = ver || 'all';
      matchPage = 1;
      const ladData = profileData[curLad];
      if (!ladData) return;
      const s = ladData.vstats[curVer] || ladData.vstats.all;
      if (s) {
        const rankEl = document.getElementById('stat-rank');
        rankEl.innerHTML = s.rank;
        pkmnTime.localize(rankEl);
        document.getElementById('stat-elo').innerHTML = s.elo;
        document.getElementById('stat-gxe').innerHTML = s.gxe;
        const peakEl = document.getElementById('stat-peak');
        peakEl.innerHTML = s.peak;
        pkmnTime.localize(peakEl);
        document.getElementById('stat-record').innerHTML = s.record;
        document.getElementById('stat-streak').innerHTML = s.streak;
        document.getElementById('stat-telemetry').innerHTML = s.telemetry;
      }
      const poolEl = document.getElementById('profile-pool');
      if (poolEl) {
        const poolHtml = ladData.pool
          ? (ladData.pool[curVer] !== undefined ? ladData.pool[curVer] : (ladData.pool.all || ''))
          : '';
        poolEl.innerHTML = poolHtml;
        poolEl.classList.toggle('hide', !poolHtml);
      }
      const reignHtml = ladData.reign
        ? (ladData.reign[curVer] !== undefined ? ladData.reign[curVer] : (ladData.reign.all || ''))
        : '';
      const tbody = reignHtml ? ensureReignTbody() : reignTbody;
      if (tbody) {
        tbody.innerHTML = reignHtml;
      }
      if (reignWrap) {
        reignWrap.classList.toggle('hide', !reignHtml);
      }
      void applyMatchesPager(false);
      if (matchupsSec) {
        matchupsSec.querySelectorAll('tr.opp-row').forEach(row => {
          row.classList.toggle('active-opp', curOpp !== 'all' && row.dataset.opp === curOpp);
        });
      }
    };

    const appendPaneHtml = (sec, html) => {
      if (!sec || !html) return null;
      const tmp = document.createElement('div');
      tmp.innerHTML = html;
      const pane = tmp.firstElementChild;
      if (!pane) return null;
      sec.appendChild(pane);
      return pane;
    };

    const mountLadderPayload = (ladKey, payload) => {
      if (hasOwn.call(profileData, ladKey)) return;
      if (payload.agentLinks) {
        for (const k of Object.keys(payload.agentLinks)) {
          if (!hasOwn.call(agentLinks, k)) agentLinks[k] = payload.agentLinks[k];
        }
      }
      profileData[ladKey] = payload.clientData;
      const vPane = appendPaneHtml(versionsSec, payload.versionsPaneHtml);
      if (vPane) {
        pkmnTime.localize(vPane);
        wireVersionsOrMatchupsPane(vPane);
      }
      const hPane = appendPaneHtml(matchupsSec, payload.matchupsPaneHtml);
      if (hPane) {
        pkmnTime.localize(hPane);
        wireVersionsOrMatchupsPane(hPane);
        hPane.querySelectorAll('.h2h-table').forEach(wireH2hTable);
      }
      const mPane = appendPaneHtml(matchesSec, payload.matchesPaneHtml);
      if (mPane) {
        pkmnTime.localize(mPane);
        wireMatchesPane(mPane);
      }
    };

    const showLadder = ladKey => {
      const ladData = profileData[ladKey];
      if (!ladData) return;
      curLad = ladKey;
      curVer = 'all';
      curOpp = 'all';
      ladderRadios.forEach(r => {
        r.checked = r.value === ladKey;
      });
      document.querySelectorAll('.profile-pane').forEach(p => {
        const isCurrent = p.dataset.ladder === ladKey;
        p.classList.toggle('hide', !isCurrent);
        if (isCurrent) {
          const ctrl = panePagers.get(p);
          if (ctrl) ctrl.reset();
        }
      });
      if (matchupsSec) {
        const mp = matchupsSec.querySelector('.profile-pane[data-ladder="' + ladKey + '"]');
        matchupsSec.classList.toggle('hide', !mp || mp.dataset.empty === 'true');
      }
      if (verSelect) {
        verSelect.innerHTML = ladData.optionsHtml;
        verSelect.value = 'all';
      }
      if (verPicker) verPicker.classList.toggle('hide', !ladData.multiVersion);
      if (verSep) verSep.classList.toggle('hide', !ladData.multiVersion);
      if (oppSelect && ladData.oppOptionsHtml) {
        oppSelect.innerHTML = ladData.oppOptionsHtml;
        oppSelect.value = 'all';
      }
      curCmp = 'none';
      if (cmpSelect) {
        cmpSelect.innerHTML = ladData.compareOptionsHtml || '<option value="none">None</option>';
        cmpSelect.value = 'none';
      }
      if (cmpPicker) cmpPicker.classList.toggle('hide', !ladData.hasCompare);
      void applyCompare('none');
      applyStats('all');
    };

    const applyLadder = async ladKey => {
      if (!knownLadders.has(ladKey)) return false;
      const seq = ++ladderSwitchSeq;
      if (hasOwn.call(profileData, ladKey)) {
        showLadder(ladKey);
        return true;
      }
      ladderRadios.forEach(r => {
        if (r.value === ladKey) r.checked = true;
      });
      try {
        if (!pendingLadderFetches[ladKey]) {
          const url = '/projects/' + encodeURIComponent(agentSlug) +
            '/ladders/' + encodeURIComponent(ladKey) + '.json';
          pendingLadderFetches[ladKey] = fetch(url, {
            cache: 'no-cache',
            headers: {Accept: 'application/json'},
          }).then(res => (res.ok ? res.json() : null)).finally(() => {
            delete pendingLadderFetches[ladKey];
          });
        }
        const payload = await pendingLadderFetches[ladKey];
        if (payload && payload.clientData) {
          mountLadderPayload(ladKey, payload);
        }
      } catch {}
      if (seq !== ladderSwitchSeq) return false;
      if (!hasOwn.call(profileData, ladKey)) {
        ladderRadios.forEach(r => {
          r.checked = r.value === curLad;
        });
        return false;
      }
      showLadder(ladKey);
      return true;
    };

    if (verSelect) {
      verSelect.addEventListener('change', () => {
        applyStats(verSelect.value);
        syncUrl();
      });
    }

    if (oppSelect) {
      oppSelect.addEventListener('change', () => {
        curOpp = oppSelect.value || 'all';
        applyStats(curVer);
        syncUrl();
      });
    }

    if (cmpSelect) {
      cmpSelect.addEventListener('change', () => {
        void applyCompare(cmpSelect.value || 'none');
      });
    }

    ladderRadios.forEach(r => r.addEventListener('change', () => {
      void applyLadder(r.value).then(ok => {
        if (ok && curLad === r.value) syncUrl('#' + r.value);
      });
    }));

    const applyHash = async () => {
      if (!location.hash) return;
      let hashKey = '';
      try {
        hashKey = decodeURIComponent(location.hash.slice(1)).toLowerCase();
      } catch {
        return;
      }
      const targetLad = hasOwn.call(ladderAliases, hashKey) ? ladderAliases[hashKey] : '';
      if (targetLad) {
        await applyLadder(targetLad);
      }
    };
    window.addEventListener('hashchange', () => { void applyHash(); });

    const applyInitParams = () => {
      const params = new URLSearchParams(location.search);
      let changed = false;
      const initVer = params.get('v');
      if (initVer && verSelect) {
        const matchVer = Array.from(verSelect.options).find(o => o.value === initVer);
        if (matchVer) {
          curVer = initVer;
          verSelect.value = initVer;
          changed = true;
        }
      }
      const initVs = params.get('vs');
      if (initVs && oppSelect) {
        const matchOpt = Array.from(oppSelect.options).find(o => o.value === initVs);
        if (matchOpt) {
          curOpp = initVs;
          oppSelect.value = initVs;
          changed = true;
        }
      }
      if (changed) applyStats(curVer);
    };
    if (location.hash) {
      void applyHash().then(applyInitParams);
    } else {
      applyInitParams();
    }

    if (versionsSec) {
      const toggleVersionRow = row => {
        const detail = row.nextElementSibling;
        if (!detail || !detail.classList.contains('battle-detail-row')) return;
        const open = !detail.classList.toggle('hide');
        row.classList.toggle('expanded', open);
        row.setAttribute('aria-expanded', open ? 'true' : 'false');
      };
      versionsSec.addEventListener('click', e => {
        if (e.target.closest('a,button,th,input,label')) return;
        const row = e.target.closest('tr.battle-row[data-vrow]');
        if (row) toggleVersionRow(row);
      });
      versionsSec.addEventListener('keydown', e => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        if (e.target.closest('a,button,th,input,label')) return;
        const row = e.target.closest('tr.battle-row[data-vrow]');
        if (!row) return;
        e.preventDefault();
        toggleVersionRow(row);
      });
      versionsSec.addEventListener('input', e => {
        const inp = e.target && e.target.closest ? e.target.closest('.precision-ci-input') : null;
        if (!inp) return;
        const line = inp.closest('.precision-custom-line');
        const out = line ? line.querySelector('.precision-custom-out') : null;
        if (!out) return;
        const ciVal = Number(inp.value);
        if (!Number.isFinite(ciVal) || ciVal < 5 || ciVal > 350) {
          out.innerHTML = '<span class="muted">—</span>';
          return;
        }
        const seNow = Number(inp.dataset.se) || 350;
        const info = Number(inp.dataset.info) || 4.2e-5;
        const rate = Number(inp.dataset.rate) || 0;
        const nowTs = Number(inp.dataset.now) || Math.floor(Date.now() / 1000);
        const seT = Math.max(1, ciVal / 1.96);
        if (seNow <= seT) {
          out.innerHTML = '<span class="yes">Reached</span>';
          return;
        }
        const precT = 1 / (seT * seT);
        let need = 0;
        let estDays = null;
        const rawCurve = inp.dataset.curve || '';
        const pts = rawCurve ? rawCurve.split(';').map(s => {
          const p = s.split(',');
          return {se: Number(p[0]), m: Number(p[1]), d: p[2] === '' ? null : Number(p[2])};
        }).filter(pt => Number.isFinite(pt.se) && Number.isFinite(pt.m)) : [];
        if (pts.length > 1) {
          let hit = false;
          for (let i = 1; i < pts.length; i++) {
            const prev = pts[i - 1], curr = pts[i];
            if (curr.se <= seT) {
              const p0 = 1 / Math.max(1, prev.se * prev.se);
              const p1 = 1 / Math.max(1, curr.se * curr.se);
              const f = p1 > p0 ? Math.max(0, Math.min(1, (precT - p0) / (p1 - p0))) : 1;
              need = Math.max(1, Math.ceil(prev.m + f * (curr.m - prev.m)));
              if (prev.d !== null && curr.d !== null) estDays = prev.d + f * (curr.d - prev.d);
              hit = true;
              break;
            }
          }
          if (!hit) {
            const last = pts[pts.length - 1];
            const precLast = 1 / Math.max(1, last.se * last.se);
            const extra = precT > precLast
              ? Math.ceil((precT - precLast) / Math.max(1e-6, info))
              : 0;
            need = last.m + extra;
            if (last.d !== null && rate > 0) estDays = last.d + extra / rate;
          }
        } else {
          const precNow = 1 / Math.max(1, seNow * seNow);
          need = precT > precNow ? Math.ceil((precT - precNow) / Math.max(1e-6, info)) : 0;
          if (rate > 0 && need > 0) estDays = need / rate;
        }
        if (need <= 0) {
          out.innerHTML = '<span class="yes">Reached</span>';
          return;
        }
        let html = '<strong>+' + need + '</strong>';
        if (estDays !== null && Number.isFinite(estDays) && estDays > 0) {
          const estEpoch = nowTs + Math.round(estDays * 86400);
          const d = new Date(estEpoch * 1000);
          const pad2 = n => (n < 10 ? '0' : '') + n;
          const dateStr = d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
          html += ' <span class="muted">(' + esc(dateStr) + ')</span>';
        }
        out.innerHTML = html;
      });
    }

    if (matchupsSec) {
      matchupsSec.addEventListener('click', e => {
        if (e.target.closest('a') || e.target.closest('th')) return;
        const row = e.target.closest('tr.opp-row');
        if (!row || !row.dataset.opp) return;
        const nextOpp = curOpp === row.dataset.opp ? 'all' : row.dataset.opp;
        curOpp = nextOpp;
        if (oppSelect) oppSelect.value = nextOpp;
        applyStats(curVer);
        syncUrl();
        if (nextOpp !== 'all' && matchesSec) {
          matchesSec.scrollIntoView({behavior: 'smooth'});
        }
      });
    }

    if (matchesSec) {
      const toggleMatchRow = row => {
        const detail = row.nextElementSibling;
        if (!detail || !detail.classList.contains('battle-detail-row')) return;
        const open = !detail.classList.toggle('hide');
        row.classList.toggle('expanded', open);
        row.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (open) {
          const slot = detail.querySelector('.battle-detail[data-match-id]');
          if (slot && !slot._loadedLogUrl) {
            void loadRowReplay(slot, 1);
          }
        }
      };
      matchesSec.addEventListener('click', e => {
        const replayLink = e.target.closest('a[data-replay-log]');
        if (replayLink) {
          const detailRow = replayLink.closest('tr.battle-detail-row');
          const slot = detailRow
            ? detailRow.querySelector('.battle-detail[data-match-id]')
            : undefined;
          if (slot) {
            e.preventDefault();
            const gNum = Number(replayLink.getAttribute('data-replay-game')) || 1;
            void loadRowReplay(slot, gNum);
            return;
          }
        }
        if (e.target.closest('a')) return;
        const row = e.target.closest('tr.battle-row');
        if (row) toggleMatchRow(row);
      });
      matchesSec.addEventListener('keydown', e => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const row = e.target.closest('tr.battle-row');
        if (row && e.target === row) {
          e.preventDefault();
          toggleMatchRow(row);
        }
      });
    }

    setInterval(() => {
      const nowSec = Math.floor(Date.now() / 1000);
      document.querySelectorAll('td[data-ts]').forEach(el => {
        const ts = Number(el.getAttribute('data-ts'));
        if (ts > 0) el.textContent = relTime(nowSec, ts);
      });
    }, 30000);
  });
`;
}

export interface AgentProfileDocument {
  slug: string;
  name: string;
  status: db.AgentRow['status'];
  logoHref?: string;
  owners: Array<{github: string; smogon?: string; smogonId?: number}>;
  metadata?: render.ProjectMeta;
  ladders: unknown[];
  tournaments: unknown[];
}

const LOGO_CONTENT_TYPES: Record<string, string> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const logoHashCache = new Map<string, {mtimeMs: number; size: number; hash: string}>();

function getLogoHash(filePath: string): string | undefined {
  let st: fs.Stats;
  try {
    st = fs.statSync(filePath);
  } catch {
    return undefined;
  }
  const hit = logoHashCache.get(filePath);
  if (hit?.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.hash;
  const hash = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
    .slice(0, 8);
  logoHashCache.set(filePath, {mtimeMs: st.mtimeMs, size: st.size, hash});
  return hash;
}

export interface ResolvedAgentLogo {
  filePath: string;
  fileName: string;
  hash: string;
  href: string;
  contentType: string;
}

export function resolveAgentLogo(
  agent: Pick<db.AgentRow, 'slug' | 'logo'>,
  avatarsDir = AVATARS_DIR
): ResolvedAgentLogo | undefined {
  if (!agent.logo) return undefined;
  const filePath = path.join(avatarsDir, agent.logo);
  const hash = getLogoHash(filePath);
  if (!hash) return undefined;
  const ext = (path.extname(agent.logo) || '.png').toLowerCase();
  const fileName = `${agent.slug}${ext}`;
  return {
    filePath,
    fileName,
    hash,
    href: `/projects/${encodeURIComponent(fileName)}?v=${hash}`,
    contentType: LOGO_CONTENT_TYPES[ext] ?? 'application/octet-stream',
  };
}

function computeLadderKeys(ladders: db.LadderRow[]): string[] {
  const usedKeys = new Set<string>();
  return ladders.map(l => {
    const base = l.status !== 'archived' ? l.slot : l.id.toLowerCase();
    const key = usedKeys.has(base) ? l.id.toLowerCase() : base;
    usedKeys.add(key);
    return key;
  });
}

export function buildAgentProfileDocument(opts: {
  db: db.Database;
  agent: db.AgentRow;
  links: render.AgentLinkContext;
  avatarsDir?: string;
}): AgentProfileDocument {
  const {db, agent, links, avatarsDir = AVATARS_DIR} = opts;
  const {publicDir, projectMeta} = links;
  const ladders = db.getAgentParticipatedLadders(agent.id);
  const logoHref = resolveAgentLogo(agent, avatarsDir)?.href;
  const owners = db.getDevelopersForAgent(agent.id).map(d => ({
    github: d.githubLogin,
    smogon: d.smogonUsername,
    smogonId: d.smogonId,
  }));
  const meta = projectMeta.get(agent.name);
  const ladderKeys = computeLadderKeys(ladders);

  const ladderJsonList = ladders.map((l, i) => {
    const agentEntries = db.getAgentLadderProfileEntries(agent.id, l.id);
    const familyStats = db.getAgentLadderStats(l.id, agent.id);
    const recentMatches = arena.enrichMatchViews(
      publicDir, db, db.getRecentMatchesForAgentOnLadder(agent.id, l.id)
    );
    const statsJson = familyStats
      ? {
        bestRank: familyStats.bestRank,
        bestRankAt: familyStats.bestRankAt,
        maxElo: familyStats.maxElo !== undefined ? Math.round(familyStats.maxElo) : undefined,
        maxEloSe: familyStats.maxEloSe !== undefined
          ? Math.round(familyStats.maxEloSe * 10) / 10
          : undefined,
        maxEloAt: familyStats.maxEloAt,
        maxEloVersion: familyStats.maxEloVersionId !== undefined
          ? agentEntries.find(e => e.versionId === familyStats.maxEloVersionId)?.version
          : undefined,
        maxGxe: familyStats.maxGxe !== undefined
          ? Math.round(familyStats.maxGxe * 10) / 10
          : undefined,
        maxGxeAt: familyStats.maxGxeAt,
        currentWinStreak: familyStats.currentWinStreak,
        currentLossStreak: familyStats.currentLossStreak,
        maxWinStreak: familyStats.maxWinStreak,
        maxLossStreak: familyStats.maxLossStreak,
        reign: {
          top1: {
            enteredAt: familyStats.top1EnteredAt,
            maxStreakSeconds: familyStats.top1MaxStreakSeconds,
            totalSeconds: familyStats.top1TotalSeconds,
          },
          top10: {
            enteredAt: familyStats.top10EnteredAt,
            maxStreakSeconds: familyStats.top10MaxStreakSeconds,
            totalSeconds: familyStats.top10TotalSeconds,
          },
          top100: {
            enteredAt: familyStats.top100EnteredAt,
            maxStreakSeconds: familyStats.top100MaxStreakSeconds,
            totalSeconds: familyStats.top100TotalSeconds,
          },
        },
      }
      : undefined;
    const ladderMetrics = l.status !== 'upcoming' && agentEntries.some(e => e.matches > 0)
      ? arenaStats.computeAgentLadder({
        db,
        agent,
        ladder: l,
        entries: db.getLeaderboardEntries(l.id),
      })
      : undefined;
    return {
      key: ladderKeys[i],
      id: l.id,
      slot: l.slot,
      name: l.name,
      format: l.format,
      team: l.team,
      status: l.status,
      ...(statsJson ? {stats: statsJson} : {}),
      ...(ladderMetrics ? {metrics: ladderMetrics} : {}),
      versions: agentEntries.map(e => ({
        version: e.version,
        package: e.package,
        role: e.role,
        isAnchor: e.isAnchor,
        elo: Math.round(e.elo),
        se: Math.round(e.se * 10) / 10,
        gxe: Math.round(e.gxe * 10) / 10,
        rankCurrent: e.rankCurrent,
        bestRank: e.bestRank,
        maxElo: e.maxElo !== undefined ? Math.round(e.maxElo) : undefined,
        matches: e.matches,
        wins: e.ww + e.wt,
        losses: e.ll + e.tl,
        ties: e.split,
        meanInitMillis: Math.round(e.meanInitMillis),
        ...(e.meanTeamPreviewMillis !== undefined
          ? {meanTeamPreviewMillis: Math.round(e.meanTeamPreviewMillis)}
          : {}),
        meanTurnMillis: Math.round(e.meanTurnMillis),
        meanRam: Math.round(e.meanRam),
        peakRam: Math.round(e.peakRam),
        ...(e.cpuMatches > 0 ? {meanCpuCores: Math.round(e.meanCpuCores * 10) / 10} : {}),
        ...(e.gpuMatches > 0 ? {meanGpuPercent: Math.round(e.meanGpuPercent * 10) / 10} : {}),
        ...(e.infoStatus !== undefined ? {infoStatus: e.infoStatus} : {}),
        faults: {
          crashes: e.crashes,
          timeouts: e.timeouts,
          ooms: e.ooms,
          invalidChoices: e.invalidChoices,
          invalidCantMove: e.invalidCantMove,
          invalidCantSwitch: e.invalidCantSwitch,
          invalidTarget: e.invalidTarget,
          invalidOther: e.invalidOther,
          unavailableChoices: e.unavailableChoices,
        },
        maxWinStreak: e.maxWinStreak,
        maxLossStreak: e.maxLossStreak,
        submittedAt: e.submittedAt,
        rankedAt: e.rankedAt,
        retiredAt: e.retiredAt,
      })),
      recentMatches,
    };
  });

  const tournaments = db.getTournamentEntriesForAgent(agent.id).map(t => ({
    id: t.tournamentId,
    name: t.tournamentName,
    format: t.tournamentFormat,
    bestOf: t.bestOf,
    status: t.tournamentStatus,
    version: t.version,
    seed: t.seed,
    entrantCount: t.entrantCount,
    gamesPerMatchup: t.gamesPerMatchup,
    points: t.points,
    sonnebornBerger: t.sonnebornBerger,
    gameWins: t.gameWins,
    gameTies: t.gameTies,
    gameLosses: t.gameLosses,
    elo: Math.round(t.elo),
    se: Math.round(t.se * 10) / 10,
    ...(t.finalRank !== undefined ? {finalRank: t.finalRank} : {}),
    ...(t.superfinal ? {superfinal: t.superfinal} : {}),
    startsAt: t.startsAt,
    ...(t.completedAt !== undefined ? {completedAt: t.completedAt} : {}),
  }));

  return {
    slug: agent.slug,
    name: agent.name,
    status: agent.status,
    logoHref,
    owners,
    metadata: meta,
    ladders: ladderJsonList,
    tournaments,
  };
}

export interface AgentProfileLadderPayload {
  ladderKey: string;
  clientData: LadderProfileClientData;
  versionsPaneHtml: string;
  matchupsPaneHtml: string;
  matchesPaneHtml: string;
  matchupsEmpty: boolean;
  agentLinks: Record<string, string>;
}

interface LadderProfileBundle {
  ladderKey: string;
  clientData: LadderProfileClientData;
  versionsPane: util.Html;
  matchupsPane: util.Html;
  matchesPane: util.Html;
  matchupsEmpty: boolean;
  agentLinks: Record<string, string>;
  latestEntry?: db.AgentLadderProfileEntry;
}

function buildLadderProfileBundle(opts: {
  db: db.Database;
  agent: db.AgentRow;
  ladder: db.LadderRow;
  ladderKey: string;
  isDefault: boolean;
  links: render.AgentLinkContext;
  nowSec: number;
}): LadderProfileBundle {
  const {db, agent, ladder: l, ladderKey: lKey, isDefault, links, nowSec} = opts;
  const {publicDir} = links;
  const agentLinks: Record<string, string> = {};
  const registerAgentLink = (slug: string, name: string) => {
    if (Object.prototype.hasOwnProperty.call(agentLinks, slug)) return;
    agentLinks[slug] = render.resolveAgentHref(links, slug, name) ?? '';
  };
  registerAgentLink(agent.slug, agent.name);

  const agentEntries = db.getAgentLadderProfileEntries(agent.id, l.id);
  const allEntries = db.getLeaderboardEntries(l.id);
  const pairs = db.getPairAggregatesForAgentOnLadder(l.id, agent.id);
  const snapshots = db.getRatingSnapshotsForLadder(l.id, agent.id);
  const familyStats = db.getAgentLadderStats(l.id, agent.id);
  const recentMatches = db.getRecentMatchesForAgentOnLadder(agent.id, l.id);
  let allPairs: db.PairAggregateRow[] | undefined;
  const loadAllPairs = () => (allPairs ??= db.getPairAggregatesForLadder(l.id));
  const adjacentLos = render.computeAdjacentLosMap(allEntries, pairs, l.status, {
    targetVersionIds: new Set(agentEntries.map(e => e.versionId)),
    loadAllPairs,
  });

  for (const e of allEntries) {
    registerAgentLink(e.agentSlug, e.agentName);
  }
  for (const m of recentMatches) {
    registerAgentLink(m.p1.slug, m.p1.name);
    registerAgentLink(m.p2.slug, m.p2.name);
  }

  const enrichedMatches = arena.enrichMatchViews(publicDir, db, recentMatches);

  const optNodes = (
    <>
      <option value='all' selected={true}>All ({agentEntries.length})</option>
      {agentEntries.map(e => {
        const stateTag = e.role === 'retired' ? 'retired' : 'active';
        return <option value={e.version}>{e.version} ({stateTag})</option>;
      })}
    </>
  );

  const verById = new Map<number, db.LadderVersionIdentity>();
  const oppMap = new Map<string, {slug: string; name: string; count: number}>();
  for (const e of allEntries) {
    verById.set(e.versionId, {
      versionId: e.versionId,
      version: e.version,
      agentId: e.agentId,
      agentSlug: e.agentSlug,
      agentName: e.agentName,
    });
    if (e.agentId !== agent.id && !oppMap.has(e.agentSlug)) {
      oppMap.set(e.agentSlug, {slug: e.agentSlug, name: e.agentName, count: 0});
    }
  }
  const missingVerIds = new Set<number>();
  for (const p of pairs) {
    if (!verById.has(p.lowVersionId)) missingVerIds.add(p.lowVersionId);
    if (!verById.has(p.highVersionId)) missingVerIds.add(p.highVersionId);
  }
  if (missingVerIds.size > 0) {
    for (const v of db.getVersionIdentitiesByIds([...missingVerIds])) {
      verById.set(v.versionId, v);
    }
  }

  const oppCounts: Record<string, Record<string, number>> = {
    all: {all: 0},
  };
  for (const e of agentEntries) {
    oppCounts[e.version] = {all: 0};
  }

  for (const p of pairs) {
    const count = p.ww + p.wt + p.split + p.tl + p.ll;
    if (count <= 0) continue;
    const low = verById.get(p.lowVersionId);
    const high = verById.get(p.highVersionId);
    if (!low || !high) continue;
    if (low.agentId === agent.id && high.agentId === agent.id) {
      oppCounts.all.all += count;
      const lowBucket = oppCounts[low.version] ?? (oppCounts[low.version] = {all: 0});
      lowBucket.all += count;
      if (high.version !== low.version) {
        const highBucket = oppCounts[high.version] ?? (oppCounts[high.version] = {all: 0});
        highBucket.all += count;
      }
      continue;
    }
    const ourEntry = low.agentId === agent.id
      ? low
      : (high.agentId === agent.id ? high : undefined);
    const oppEntry = low.agentId === agent.id
      ? high
      : (high.agentId === agent.id ? low : undefined);
    if (!ourEntry || !oppEntry) continue;

    oppCounts.all.all += count;
    oppCounts.all[oppEntry.agentSlug] = (oppCounts.all[oppEntry.agentSlug] ?? 0) + count;

    const verBucket = oppCounts[ourEntry.version] ?? (oppCounts[ourEntry.version] = {all: 0});
    verBucket.all += count;
    verBucket[oppEntry.agentSlug] = (verBucket[oppEntry.agentSlug] ?? 0) + count;

    const oppRec = oppMap.get(oppEntry.agentSlug);
    if (oppRec) {
      oppRec.count += count;
    } else {
      oppMap.set(oppEntry.agentSlug, {
        slug: oppEntry.agentSlug,
        name: oppEntry.agentName,
        count,
      });
    }
  }

  const sortedOpps = [...oppMap.values()].sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name)
  );
  const oppOptNodes = (
    <>
      <option value='all' selected={true}>All ({oppCounts.all.all})</option>
      {sortedOpps.map(o => (
        <option value={o.slug}>{o.name} ({o.count})</option>
      ))}
    </>
  );

  const ladderLink: LadderLink = {href: arena.ladderHref(l), name: l.name};
  const ladderHash = arena.ladderKey(l).toLowerCase();
  const ladderLinks: render.AgentLinkContext = {...links, ladderHash};
  const resolveHref = (slug: string, name: string) =>
    render.resolveAgentHref(ladderLinks, slug, name);

  let cachedLadderParams: {sigmaTau: number; tieKappa: number} | undefined;
  const getLadderParams = () =>
    (cachedLadderParams ??= ratings.estimateIndexedParams(allEntries, loadAllPairs()));

  const projections = new Map<number, ratings.EloPrecisionProjection>();
  if (l.status === 'active' || l.status === 'settling') {
    const activeNonAnchor = agentEntries.filter(
      e => (e.role === 'champion' || e.role === 'challenger') && !e.isAnchor
    );
    if (activeNonAnchor.length > 0) {
      const preloaded = new Map([[l.id, {
        entries: allEntries,
        pairs: loadAllPairs(),
        params: getLadderParams(),
      }]]);
      const projected = arena.projectArenaLadderPrecision(db, {
        targetLadderIds: new Set([l.id]),
        nowSeconds: nowSec,
        preloaded,
      }).get(l.id);
      for (const e of activeNonAnchor) {
        projections.set(
          e.versionId,
          projected?.get(e.versionId) ?? ratings.projectEloPrecision({
            matches: e.matches,
            se: e.se,
            rankedAt: e.rankedAt,
            nowSeconds: nowSec,
          })
        );
      }
    }
  }

  const vstats: Record<string, VersionDynamicStats> = {
    all: buildAllVersionsDynamicStats(
      agentEntries,
      familyStats,
      adjacentLos,
      ladderLink,
      projections
    ),
  };
  const pool = arenaStats.computeProfilePoolSections({
    db,
    agent,
    ladder: l,
    entries: allEntries,
    agentEntries,
    resolveHref,
    nowSeconds: nowSec,
  });
  const reign: Record<string, string> = {
    all: buildReignRowsHtml(
      familyStats ?? {
        top1MaxStreakSeconds: 0,
        top1TotalSeconds: 0,
        top10MaxStreakSeconds: 0,
        top10TotalSeconds: 0,
        top100MaxStreakSeconds: 0,
        top100TotalSeconds: 0,
      },
      nowSec
    ),
  };

  for (const e of agentEntries) {
    vstats[e.version] = buildVersionDynamicStats(
      e,
      adjacentLos,
      ladderLink,
      projections.get(e.versionId)
    );
    reign[e.version] = buildReignRowsHtml(
      {
        top1EnteredAt: e.top1EnteredAt,
        top1MaxStreakSeconds: e.top1MaxStreakSeconds,
        top1TotalSeconds: e.top1TotalSeconds,
        top10EnteredAt: e.top10EnteredAt,
        top10MaxStreakSeconds: e.top10MaxStreakSeconds,
        top10TotalSeconds: e.top10TotalSeconds,
        top100EnteredAt: e.top100EnteredAt,
        top100MaxStreakSeconds: e.top100MaxStreakSeconds,
        top100TotalSeconds: e.top100TotalSeconds,
      },
      nowSec
    );
  }

  const versionsPane = renderVersionsPane({
    agentName: agent.name,
    ladderKey: lKey,
    isDefault,
    entriesDesc: agentEntries,
    snapshots,
    projections,
    nowSec,
    archivedAt: l.status === 'archived' ? l.archivedAt : undefined,
  });
  const h2hRes = renderHeadToHeadPane({
    agentId: agent.id,
    agentName: agent.name,
    ladderKey: lKey,
    isDefault,
    agentEntries,
    allEntries,
    pairs,
    loadAllPairs,
    getLadderParams,
    links: ladderLinks,
  });

  const clientData: LadderProfileClientData = {
    ladderId: l.id,
    ladderHash,
    multiVersion: agentEntries.length > 1,
    optionsHtml: String(optNodes),
    oppOptionsHtml: String(oppOptNodes),
    compareOptionsHtml: h2hRes.compareOptionsHtml,
    hasCompare: h2hRes.hasCompare,
    oppCounts,
    vstats,
    reign,
    pool,
  };
  const matchesPane = renderRecentMatchesPane({
    agentSlug: agent.slug,
    ladderKey: lKey,
    ladderHash,
    isDefault,
    matches: enrichedMatches,
    totalMatches: oppCounts.all.all,
    agentLinks,
    nowSec,
  });

  return {
    ladderKey: lKey,
    clientData,
    versionsPane,
    matchupsPane: h2hRes.pane,
    matchesPane,
    matchupsEmpty: h2hRes.empty,
    agentLinks,
    latestEntry: agentEntries[0],
  };
}

export function buildAgentProfileLadderPayload(opts: {
  db: db.Database;
  agent: db.AgentRow;
  ladderKey: string;
  links: render.AgentLinkContext;
  nowSec: number;
}): AgentProfileLadderPayload | undefined {
  const {db, agent, ladderKey, links, nowSec} = opts;
  const ladders = db.getAgentParticipatedLadders(agent.id);
  if (ladders.length === 0) return undefined;
  const ladderKeys = computeLadderKeys(ladders);
  const needle = ladderKey.toLowerCase();
  const idx = ladderKeys.findIndex(k => k === needle);
  if (idx < 0) return undefined;
  const bundle = buildLadderProfileBundle({
    db,
    agent,
    ladder: ladders[idx],
    ladderKey: ladderKeys[idx],
    isDefault: false,
    links,
    nowSec,
  });
  return {
    ladderKey: bundle.ladderKey,
    clientData: bundle.clientData,
    versionsPaneHtml: String(bundle.versionsPane),
    matchupsPaneHtml: String(bundle.matchupsPane),
    matchesPaneHtml: String(bundle.matchesPane),
    matchupsEmpty: bundle.matchupsEmpty,
    agentLinks: bundle.agentLinks,
  };
}

export function buildAgentProfileComparePayload(opts: {
  db: db.Database;
  agent: db.AgentRow;
  ladderKey: string;
  targetVersionId: number;
  links: render.AgentLinkContext;
}): AgentProfileComparePayload | undefined {
  const {db, agent, ladderKey, targetVersionId, links} = opts;
  const ladders = db.getAgentParticipatedLadders(agent.id);
  if (ladders.length === 0) return undefined;
  const ladderKeys = computeLadderKeys(ladders);
  const idx = ladderKeys.findIndex(k => k === ladderKey.toLowerCase());
  if (idx < 0) return undefined;
  const l = ladders[idx];

  const agentEntries = db.getAgentLadderProfileEntries(agent.id, l.id);
  const activeEntries = agentEntries
    .filter(e => e.role === 'champion' || e.role === 'challenger')
    .sort(compareProfileEntries);
  const rep = activeEntries[0] ?? agentEntries[0];
  if (!rep || targetVersionId === rep.versionId) return undefined;

  const allEntries = db.getLeaderboardEntries(l.id);
  const target = allEntries.find(e => e.versionId === targetVersionId && e.matches > 0);
  if (!target) return undefined;

  const allPairsList = db.getPairAggregatesForLadder(l.id);
  const fullPairMap = new Map<string, db.PairAggregateRow>();
  for (const p of allPairsList) {
    fullPairMap.set(`${p.lowVersionId}:${p.highVersionId}`, p);
  }

  const recordFor = (aVer: number, bVer: number): CompareMatchRecord | undefined => {
    const low = Math.min(aVer, bVer);
    const high = Math.max(aVer, bVer);
    const p = fullPairMap.get(`${low}:${high}`);
    if (!p) return undefined;
    const counts = render.perspectiveMatchCounts(p, aVer === low);
    const wins = counts.ww + counts.wt;
    const losses = counts.ll + counts.tl;
    const ties = counts.split;
    const total = wins + losses + ties;
    if (total <= 0) return undefined;
    return {
      wins,
      ties,
      losses,
      scorePct: Math.round(((wins + 0.5 * ties) / total) * 1000) / 10,
    };
  };

  const seenOppAgents = new Set<number>();
  const shared: CompareSharedOpponent[] = [];
  for (const opp of allEntries) {
    if (opp.agentId === agent.id || opp.versionId === target.versionId) continue;
    if (seenOppAgents.has(opp.agentId)) continue;
    const repRec = recordFor(rep.versionId, opp.versionId);
    if (!repRec) continue;
    seenOppAgents.add(opp.agentId);
    const targetRec = recordFor(target.versionId, opp.versionId);
    if (!targetRec) continue;
    const oppHref = render.resolveAgentHref(
      links, opp.agentSlug, opp.agentName, arena.ladderKey(l)
    );
    shared.push({
      versionId: opp.versionId,
      slug: opp.agentSlug,
      name: opp.agentName,
      version: opp.version,
      href: oppHref ?? '',
      elo: Math.round(opp.elo),
      ci: Math.round(1.96 * opp.se),
      rep: repRec,
      target: targetRec,
    });
  }

  const dLow = Math.min(rep.versionId, target.versionId);
  const dHigh = Math.max(rep.versionId, target.versionId);
  const dPair = fullPairMap.get(`${dLow}:${dHigh}`);
  const direct = recordFor(rep.versionId, target.versionId);
  const solved = ratings.solveIndexedRatings(allEntries, allPairsList);
  const idxUs = solved.indexByVer.get(rep.versionId);
  const idxThem = solved.indexByVer.get(target.versionId);
  let diffSe: number | undefined;
  let losVal: number | undefined;
  if (idxUs !== undefined && idxThem !== undefined) {
    const n = solved.indexByVer.size;
    const varDiff =
      solved.covariance[idxUs * n + idxUs] +
      solved.covariance[idxThem * n + idxThem] -
      2 * solved.covariance[idxUs * n + idxThem];
    diffSe = ratings.ELO_SCALE * Math.sqrt(Math.max(0, varDiff));
    losVal = dPair?.lowLos !== undefined
      ? (rep.versionId === dLow ? dPair.lowLos : 1 - dPair.lowLos)
      : ratings.computeLOS(solved.theta, solved.covariance, n, idxUs, idxThem);
  } else if (dPair?.lowLos !== undefined) {
    losVal = rep.versionId === dLow ? dPair.lowLos : 1 - dPair.lowLos;
  }

  const targetRetired = target.agentId === agent.id && target.role === 'retired';
  const targetSuffix = targetRetired ? ' (retired)' : '';
  return {
    repLabel: `${agent.name} ${rep.version}`,
    repName: agent.name,
    repVersion: rep.version,
    repElo: Math.round(rep.elo),
    repSe: Math.round(rep.se * 10) / 10,
    targetLabel: `${target.agentName} ${target.version}${targetSuffix}`,
    targetName: target.agentName,
    targetVersion: target.version,
    ...(targetRetired ? {targetRetired: true} : {}),
    targetElo: Math.round(target.elo),
    targetSe: Math.round(target.se * 10) / 10,
    ...(diffSe !== undefined ? {diffSe: Math.round(diffSe * 10) / 10} : {}),
    ...(direct ? {direct} : {}),
    ...(losVal !== undefined ? {los: Math.round(losVal * 1000) / 10} : {}),
    shared,
  };
}

export function renderAgentProfileHtml(opts: {
  db: db.Database;
  renderer: Renderer;
  agent: db.AgentRow;
  links: render.AgentLinkContext;
  avatarsDir?: string;
  liveTournament?: {id: string; name: string};
  wikiHref?: string;
  nowSec: number;
}): string {
  const {
    db,
    renderer,
    agent,
    links,
    avatarsDir = AVATARS_DIR,
    liveTournament,
    wikiHref,
    nowSec,
  } = opts;
  const {projectMeta, logoSizes} = links;

  const ladders = db.getAgentParticipatedLadders(agent.id);
  const resolvedLogo = resolveAgentLogo(agent, avatarsDir);
  const logoHref = resolvedLogo?.href;
  const logoSize = logoSizes?.get(agent.name);
  const logoNode = logoHref
    ? <img
      className='project-logo'
      src={logoHref}
      alt={agent.name}
      width={logoSize?.width}
      height={logoSize?.height}
      style={logoSize ? {'--logo-w': logoSize.width, '--logo-h': logoSize.height} : undefined}
      fetchpriority='high'
      decoding='async'
    />
    : undefined;

  const meta = projectMeta.get(agent.name);
  const siteLink = meta?.site ? (
    <a href={meta.site} className='subtle' title='Project Homepage'>
      {util.raw(util.EXT_ICON)}
    </a>
  ) : undefined;
  const profileHeader = injectLiveBanner(
    header(<>{agent.name}{siteLink}</>),
    liveTournament
  );

  const tournamentEntries = db.getTournamentEntriesForAgent(agent.id);
  const tournamentsSection = renderTournamentsSection(tournamentEntries);

  if (ladders.length === 0) {
    const statusNote = agent.status === 'pending' ? 'Pending qualification' : 'No active entries';
    const emptyReign = buildReignRowsHtml(
      {
        top1MaxStreakSeconds: 0,
        top1TotalSeconds: 0,
        top10MaxStreakSeconds: 0,
        top10TotalSeconds: 0,
        top100MaxStreakSeconds: 0,
        top100TotalSeconds: 0,
      },
      nowSec
    );
    const content = (
      <>
        {logoNode}
        <div className='controls-bar hide'>
          <nav aria-label='Format'>
            <ul>
              <li><span className='muted'>—</span></li>
            </ul>
          </nav>
          <span className='muted'>·</span>
          <div className='ver-picker'>
            <label htmlFor='ver-select' className='muted'>Version</label>
            <select id='ver-select' className='min-select' aria-label='Version'>
              <option value='all'>All (0)</option>
            </select>
          </div>
        </div>

        <section id='overview'>
          <div className='grid-2'>
            <table className='kv'>
              {buildProjectMetaRows(db, agent, meta, undefined, wikiHref)}
            </table>

            <table className='kv'>
              <tr>
                <td><strong>Rank</strong></td>
                <td id='stat-rank'><span className='muted'>— ({statusNote})</span></td>
              </tr>
              <tr>
                <td><strong>Elo</strong></td>
                <td id='stat-elo'><span className='muted'>—</span></td>
              </tr>
              <tr>
                <td><strong>GXE</strong></td>
                <td id='stat-gxe'><span className='muted'>—</span></td>
              </tr>
              <tr>
                <td><strong>Peak</strong></td>
                <td id='stat-peak'><span className='muted'>—</span></td>
              </tr>
              <tr>
                <td><strong>Matches</strong></td>
                <td id='stat-record'>
                  <span
                    className='muted'
                    title={render.formatMatchRecordTooltip({ww: 0, wt: 0, split: 0, tl: 0, ll: 0})}
                  >
                    0–0–0
                  </span>
                </td>
              </tr>
              <tr>
                <td><strong>Streak</strong></td>
                <td id='stat-streak'><span className='muted'>—</span></td>
              </tr>
              <tr>
                <td><strong>Telemetry</strong></td>
                <td id='stat-telemetry'><span className='muted'>—</span></td>
              </tr>
            </table>
          </div>

          <div id='profile-pool' className='hide' />

          <div className='table-wrap reign hide'>
            <table>
              <thead>
                <tr>
                  <th>Reign</th>
                  <th className='num'>Current Streak</th>
                  <th className='num'>Longest Streak</th>
                  <th className='num'>Total Duration</th>
                </tr>
              </thead>
              <tbody id='reign-tbody'>
                {util.raw(emptyReign)}
              </tbody>
            </table>
          </div>
        </section>

        {tournamentsSection}

        <p className='empty-state muted'>No <a href='/arena/'>Arena</a> ladder entries yet.</p>

        <section id='versions' className='hide'>
          <h3><a href='#versions' className='subtle'>Versions</a></h3>
          <p className='empty-state muted'>No versions yet.</p>
        </section>

        <section id='matchups' className='hide'>
          <h3><a href='#matchups' className='subtle'>Head-to-Head</a></h3>
          <p className='empty-state muted'>No head-to-head matches yet.</p>
        </section>

        <section id='matches' className='hide'>
          <div className='matches-header'>
            <h3><a href='#matches' className='subtle'>Matches</a></h3>
            <div className='ver-picker'>
              <label htmlFor='opp-select' className='muted'>Opponent</label>
              <select id='opp-select' className='min-select' aria-label='Opponent'>
                <option value='all'>All (0)</option>
              </select>
            </div>
          </div>
          <p className='empty-state muted'>No completed matches yet.</p>
        </section>

        {tournamentEntries.length > util.TABLE_PAGE_SIZE && (
          <script>{util.TABLE_PAGER_SCRIPT}</script>
        )}
      </>
    );
    return renderer.render({
      id: 'agent-profile',
      title: `${agent.name} | pkmn.ai`,
      header: profileHeader,
      path: `/projects/${agent.slug}/`,
      style: `${render.ARENA_STYLE}\n${PROFILE_STYLE}`,
      preloadImages: logoHref ? [logoHref] : undefined,
      content,
    });
  }

  const ladderKeys = computeLadderKeys(ladders);
  const defaultLadderKey = ladderKeys[0];
  const formatNavParts: util.Child[] = [];
  for (let i = 0; i < ladders.length; i++) {
    const l = ladders[i];
    const lKey = ladderKeys[i];
    if (i > 0) formatNavParts.push(' — ');
    formatNavParts.push(
      <li>
        <input
          type='radio'
          name='ladder'
          id={`lad-${lKey}`}
          value={lKey}
          data-ladder-id={l.id.toLowerCase()}
          data-ladder-slot={l.slot}
          checked={i === 0}
        />
        <label htmlFor={`lad-${lKey}`}>{l.name}</label>
      </li>
    );
  }

  // Hybrid SSR: render only the default ladder into the initial HTML payload; non-default ladders
  // load lazily via `GET /projects/:slug/ladders/:key.json` when selected or opened via `#<key>`.
  const defaultBundle = buildLadderProfileBundle({
    db,
    agent,
    ladder: ladders[0],
    ladderKey: defaultLadderKey,
    isDefault: true,
    links,
    nowSec,
  });
  const latestArtifact = ladders.length > 1
    ? db.getLatestAgentLadderArtifact(agent.id)
    : defaultBundle.latestEntry;
  const profileDataMap: Record<string, LadderProfileClientData> = {
    [defaultLadderKey]: defaultBundle.clientData,
  };
  const initialData = defaultBundle.clientData;
  const initStats = initialData.vstats.all;
  const content = (
    <>
      {logoNode}
      <div className='controls-bar'>
        <nav aria-label='Format'>
          <ul>{formatNavParts}</ul>
        </nav>
        <span id='ver-sep' className={initialData.multiVersion ? 'muted' : 'muted hide'}>·</span>
        <div
          id='ver-picker'
          className={initialData.multiVersion ? 'ver-picker' : 'ver-picker hide'}
        >
          <label htmlFor='ver-select' className='muted'>Version</label>
          <select id='ver-select' className='min-select' aria-label='Version'>
            {util.raw(initialData.optionsHtml)}
          </select>
        </div>
      </div>

      <section id='overview'>
        <div className='grid-2'>
          <table className='kv'>
            {buildProjectMetaRows(db, agent, meta, latestArtifact, wikiHref)}
          </table>

          <table className='kv'>
            <tr>
              <td><strong>Rank</strong></td>
              <td id='stat-rank'>{util.raw(initStats.rank)}</td>
            </tr>
            <tr><td><strong>Elo</strong></td><td id='stat-elo'>{util.raw(initStats.elo)}</td></tr>
            <tr><td><strong>GXE</strong></td><td id='stat-gxe'>{util.raw(initStats.gxe)}</td></tr>
            <tr>
              <td><strong>Peak</strong></td>
              <td id='stat-peak'>{util.raw(initStats.peak)}</td>
            </tr>
            <tr>
              <td><strong>Matches</strong></td>
              <td id='stat-record'>{util.raw(initStats.record)}</td>
            </tr>
            <tr>
              <td><strong>Streak</strong></td>
              <td id='stat-streak'>{util.raw(initStats.streak)}</td>
            </tr>
            <tr>
              <td><strong>Telemetry</strong></td>
              <td id='stat-telemetry'>{util.raw(initStats.telemetry)}</td>
            </tr>
          </table>
        </div>

        <div id='profile-pool' className={initialData.pool.all ? undefined : 'hide'}>
          {util.raw(initialData.pool.all)}
        </div>

        <div className={initialData.reign.all ? 'table-wrap reign' : 'table-wrap reign hide'}>
          <table>
            <thead>
              <tr>
                <th>Reign</th>
                <th className='num'>Current Streak</th>
                <th className='num'>Longest Streak</th>
                <th className='num'>Total Duration</th>
              </tr>
            </thead>
            <tbody id='reign-tbody'>
              {util.raw(initialData.reign.all)}
            </tbody>
          </table>
        </div>
      </section>

      {tournamentsSection}

      <section id='versions'>
        <h3><a href='#versions' className='subtle'>Versions</a></h3>
        {defaultBundle.versionsPane}
      </section>

      <section id='matchups' className={defaultBundle.matchupsEmpty ? 'hide' : undefined}>
        <div className='matches-header'>
          <h3><a href='#matchups' className='subtle'>Head-to-Head</a></h3>
          <div
            id='cmp-picker'
            className={initialData.hasCompare ? 'ver-picker' : 'ver-picker hide'}
          >
            <label htmlFor='cmp-select' className='muted'>Compare</label>
            <select id='cmp-select' className='min-select' aria-label='Compare'>
              {util.raw(initialData.compareOptionsHtml)}
            </select>
          </div>
        </div>
        <p id='cmp-summary' className='cmp-summary muted hide' />
        {defaultBundle.matchupsPane}
      </section>

      <section id='matches'>
        <div className='matches-header'>
          <h3><a href='#matches' className='subtle'>Matches</a></h3>
          <div className='ver-picker'>
            <label htmlFor='opp-select' className='muted'>Opponent</label>
            <select id='opp-select' className='min-select' aria-label='Opponent'>
              {util.raw(initialData.oppOptionsHtml)}
            </select>
          </div>
        </div>
        {defaultBundle.matchesPane}
      </section>

      <script>
        {buildProfileScript(profileDataMap, defaultLadderKey, agent.slug, defaultBundle.agentLinks)}
      </script>
    </>
  );

  return renderer.render({
    id: 'agent-profile',
    title: `${agent.name} | pkmn.ai`,
    header: profileHeader,
    path: `/projects/${agent.slug}/`,
    style: `${render.ARENA_STYLE}\n${PROFILE_STYLE}`,
    preconnect: [util.SHOWDOWN_ORIGIN],
    preloadImages: logoHref ? [logoHref] : undefined,
    content,
  });
}
