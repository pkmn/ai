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
import * as projects from '../static/projects';
import * as fmt from '../static/ui/format';
import * as profileUi from '../static/ui/profile';
import * as util from '../static/util';

import * as arena from './arena';
import {bundleClient} from './bundle';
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

export type CompareMatchRecord = profileUi.ProfileCompareRecord;
export type CompareSharedOpponent = profileUi.ProfileCompareSharedOpponent;
export type AgentProfileComparePayload = profileUi.ProfileCompareData;

interface LadderProfileClientData {
  ladderId: string;
  slotScope?: string;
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
    <span title={`${days} (${hours})`}>
      {boldDays ? <strong>{days}</strong> : days}
      <span className='muted reign-hours'> ({hours})</span>
    </span>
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

interface StreakCellVersions {
  currentUnbeaten?: string;
  currentWinless?: string;
  currentWin?: string;
  currentLoss?: string;
  maxUnbeaten?: string;
  maxWinless?: string;
  maxWin?: string;
  maxLoss?: string;
}

function buildStreaksRowsHtml(
  s: render.StreakDisplayInput,
  versions?: StreakCellVersions
): string {
  if (s.matches <= 0) return '';
  // Per-cell titles attribute each column's owning version on `All` views; skip the single-timeline
  // row tooltip so opposite live runs from different versions are never merged into one line.
  const tip = versions ? undefined : render.formatStreakTooltip(s);
  const cellTip = (label: string, value: number, version?: string) =>
    value > 0 && version ? `${label}: ${value} on ${version}` : undefined;
  const curW: util.Child = s.currentWinStreak >= 3
    ? <span className='yes'>{s.currentWinStreak}</span>
    : s.currentWinStreak > 0
      ? String(s.currentWinStreak)
      : <span className='muted'>—</span>;
  const curL: util.Child = s.currentLossStreak >= 3
    ? <span className='no'>{s.currentLossStreak}</span>
    : s.currentLossStreak > 0
      ? String(s.currentLossStreak)
      : <span className='muted'>—</span>;
  // Only compare unbeaten vs. winless against each other when they share one timeline (e.g. hiding
  // a trailing tie on a `W, T` run); distinct live versions on the `All` view render independently.
  const distinctCurrentRun =
    versions !== undefined && versions.currentUnbeaten !== versions.currentWinless;
  const showCurU = s.currentUnbeatenStreak > 0 &&
    (distinctCurrentRun || s.currentUnbeatenStreak >= s.currentWinlessStreak);
  const showCurN = s.currentWinlessStreak > 0 &&
    (distinctCurrentRun || s.currentWinlessStreak >= s.currentUnbeatenStreak);
  const curU: util.Child = showCurU
    ? (s.currentUnbeatenStreak >= 3 &&
      (distinctCurrentRun || s.currentUnbeatenStreak > s.currentWinlessStreak)
      ? <span className='yes'>{s.currentUnbeatenStreak}</span>
      : String(s.currentUnbeatenStreak))
    : <span className='muted'>—</span>;
  const curN: util.Child = showCurN
    ? (s.currentWinlessStreak >= 3 &&
      (distinctCurrentRun || s.currentWinlessStreak > s.currentUnbeatenStreak)
      ? <span className='no'>{s.currentWinlessStreak}</span>
      : String(s.currentWinlessStreak))
    : <span className='muted'>—</span>;
  return String(
    <>
      <tr title={tip}>
        <td><strong>Current</strong></td>
        <td
          className='num'
          title={showCurU
            ? cellTip('Current unbeaten streak', s.currentUnbeatenStreak, versions?.currentUnbeaten)
            : undefined}
        >
          {curU}
        </td>
        <td
          className='num'
          title={showCurN
            ? cellTip('Current winless streak', s.currentWinlessStreak, versions?.currentWinless)
            : undefined}
        >
          {curN}
        </td>
        <td
          className='num'
          title={cellTip('Current win streak', s.currentWinStreak, versions?.currentWin)}
        >
          {curW}
        </td>
        <td
          className='num'
          title={cellTip('Current loss streak', s.currentLossStreak, versions?.currentLoss)}
        >
          {curL}
        </td>
      </tr>
      <tr title={tip}>
        <td><strong>Longest</strong></td>
        <td
          className='num'
          title={cellTip('Longest unbeaten streak', s.maxUnbeatenStreak, versions?.maxUnbeaten)}
        >
          {s.maxUnbeatenStreak}
        </td>
        <td
          className='num'
          title={cellTip('Longest winless streak', s.maxWinlessStreak, versions?.maxWinless)}
        >
          {s.maxWinlessStreak}
        </td>
        <td
          className='num'
          title={cellTip('Longest win streak', s.maxWinStreak, versions?.maxWin)}
        >
          {s.maxWinStreak}
        </td>
        <td
          className='num'
          title={cellTip('Longest loss streak', s.maxLossStreak, versions?.maxLoss)}
        >
          {s.maxLossStreak}
        </td>
      </tr>
    </>
  );
}

interface LadderLink {
  href: string;
  name: string;
}

function peakTip(
  label: string,
  version: string | undefined,
  epoch: number | undefined
) {
  if (version) {
    return util.localizedTitle([
      epoch !== undefined
        ? {prefix: `${label} achieved on ${version} · `, epoch, format: 'date'}
        : `${label} achieved on ${version}`,
    ]);
  }
  return epoch !== undefined
    ? util.localizedTitle([{prefix: `${label} achieved `, epoch, format: 'date'}])
    : {};
}

function formatPeakRowHtml(opts: {
  bestRank?: number;
  bestRankAt?: number;
  bestRankVersion?: string;
  maxElo: number;
  maxEloSe: number;
  maxEloAt?: number;
  maxEloVersion?: string;
  maxGxe: number;
  maxGxeAt?: number;
  maxGxeVersion?: string;
}): string {
  const pCi = Math.round(1.96 * opts.maxEloSe);
  const pGxe = opts.maxGxe.toFixed(1);
  const rankTip = opts.bestRank !== undefined
    ? peakTip(`Best rank #${opts.bestRank}`, opts.bestRankVersion, opts.bestRankAt)
    : {};
  const eloTip = peakTip('Peak Elo', opts.maxEloVersion, opts.maxEloAt);
  const gxeTip = peakTip('Peak GXE', opts.maxGxeVersion, opts.maxGxeAt);
  return String(
    <tr>
      <td {...rankTip}>
        {opts.bestRank !== undefined ? (
          <>
            <strong>#{opts.bestRank}</strong>
            {opts.bestRankAt !== undefined && (
              <span className='muted peak-meta'>
                {' · '}
                <util.Time epoch={opts.bestRankAt} format='date' />
              </span>
            )}
          </>
        ) : (
          <span className='muted'>—</span>
        )}
      </td>
      <td className='center' {...eloTip}>
        <strong>{Math.round(opts.maxElo)}</strong> <span className='muted'>±{pCi}</span>
        {opts.maxEloAt !== undefined && (
          <span className='muted peak-meta'>
            {' · '}
            <util.Time epoch={opts.maxEloAt} format='date' />
          </span>
        )}
      </td>
      <td className='num' {...gxeTip}>
        <strong>{pGxe}%</strong>
        {opts.maxGxeAt !== undefined && (
          <span className='muted peak-meta'>
            {' · '}
            <util.Time epoch={opts.maxGxeAt} format='date' />
          </span>
        )}
      </td>
    </tr>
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

  let peak = '';
  if (entry.maxElo !== undefined) {
    peak = formatPeakRowHtml({
      bestRank: entry.bestRank,
      bestRankAt: entry.bestRankAt,
      maxElo: entry.maxElo,
      maxEloSe: entry.maxEloSe ?? entry.se,
      maxEloAt: entry.maxEloAt,
      maxGxe: entry.maxGxe ?? entry.gxe,
      maxGxeAt: entry.maxGxeAt,
    });
  }

  const wins = entry.ww + entry.wt;
  const losses = entry.ll + entry.tl;
  const ties = entry.split;
  const record = String(
    <span title={render.formatMatchRecordTooltip(entry)}>
      {wins}–{ties}–{losses}
    </span>
  );

  const streak = buildStreaksRowsHtml(entry);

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

function projectionKey(ladderId: string, versionId: number): string {
  return `${ladderId}:${versionId}`;
}

function buildAllVersionsDynamicStats(
  entries: db.AgentLadderProfileEntry[],
  liveEntries: readonly db.AgentLadderProfileEntry[],
  familyStats: db.AgentLadderStatsRow | undefined,
  adjacentLos: ReadonlyMap<number, number>,
  ladder: LadderLink,
  projections?: ReadonlyMap<string, ratings.EloPrecisionProjection>
): VersionDynamicStats {
  const activeEntries = entries
    .filter(e => e.role === 'champion' || e.role === 'challenger')
    .sort(compareProfileEntries);
  const rep = activeEntries[0] ?? entries[0];
  const base = buildVersionDynamicStats(
    rep,
    adjacentLos,
    ladder,
    projections?.get(projectionKey(rep.ladderId, rep.versionId))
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
    const bestRankVersion = familyStats.bestRank !== undefined
      ? (entries.find(
        e => e.bestRank === familyStats.bestRank && e.bestRankAt === familyStats.bestRankAt
      ) ?? entries.find(e => e.bestRank === familyStats.bestRank))?.version
      : undefined;
    const maxEloVersion = familyStats.maxEloVersionId !== undefined
      ? entries.find(e => e.versionId === familyStats.maxEloVersionId)?.version
      : undefined;
    const maxGxeVersion = familyStats.maxGxe !== undefined
      ? (entries.find(
        e => e.maxGxeAt !== undefined && e.maxGxeAt === familyStats.maxGxeAt
      ) ?? entries
        .filter(e => e.maxGxe !== undefined)
        .sort((a, b) => (b.maxGxe ?? -1) - (a.maxGxe ?? -1))[0])?.version
      : undefined;
    peak = formatPeakRowHtml({
      bestRank: familyStats.bestRank,
      bestRankAt: familyStats.bestRankAt,
      bestRankVersion,
      maxElo: familyStats.maxElo,
      maxEloSe: familyStats.maxEloSe ?? rep.se,
      maxEloAt: familyStats.maxEloAt,
      maxEloVersion,
      maxGxe: familyStats.maxGxe ?? rep.gxe,
      maxGxeAt: familyStats.maxGxeAt,
      maxGxeVersion,
    });
  }

  const bestStreaks = arenaStats.summarizeBestVersionStreaks(entries, liveEntries);
  const streak = buildStreaksRowsHtml(
    {
      matches: totalPlayed,
      currentWinStreak: bestStreaks.currentWin.value,
      currentLossStreak: bestStreaks.currentLoss.value,
      maxWinStreak: bestStreaks.maxWin.value,
      maxLossStreak: bestStreaks.maxLoss.value,
      currentUnbeatenStreak: bestStreaks.currentUnbeaten.value,
      currentWinlessStreak: bestStreaks.currentWinless.value,
      maxUnbeatenStreak: bestStreaks.maxUnbeaten.value,
      maxWinlessStreak: bestStreaks.maxWinless.value,
    },
    {
      currentUnbeaten: bestStreaks.currentUnbeaten.version,
      currentWinless: bestStreaks.currentWinless.version,
      currentWin: bestStreaks.currentWin.version,
      currentLoss: bestStreaks.currentLoss.version,
      maxUnbeaten: bestStreaks.maxUnbeaten.version,
      maxWinless: bestStreaks.maxWinless.version,
      maxWin: bestStreaks.maxWin.version,
      maxLoss: bestStreaks.maxLoss.version,
    }
  );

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

function shortSeasonTag(seasonName: string, slot: string): string {
  const clean = seasonName.trim();
  const prefix = `${slot.toUpperCase()} `;
  if (clean.toLowerCase() === slot.toLowerCase()) return 'current';
  const stripped = clean.toUpperCase().startsWith(prefix)
    ? clean.slice(prefix.length).trim()
    : clean;
  const paren = /^\((.+)\)$/.exec(stripped);
  return paren ? paren[1].trim() : stripped;
}

interface SeasonMeta {
  name: string;
  createdAt: number;
  archivedAt?: number;
}

function renderVersionsLineageSvg(
  agentName: string,
  ladderKey: string,
  entriesDesc: db.AgentLadderProfileEntry[],
  snapshots: db.LadderSnapshotHistoryRow[],
  nowSec: number,
  seasonMeta?: ReadonlyMap<string, SeasonMeta>
): util.Html | undefined {
  const entriesChron = [...entriesDesc].reverse();
  const isMultiSeason = Boolean(seasonMeta && seasonMeta.size > 1);
  const seriesKeyFor = (ladderId: string, versionId: number) =>
    isMultiSeason ? `${ladderId}:${versionId}` : String(versionId);
  const nowBucket = snapshotBucketAt(nowSec);
  const snapsBySeries = new Map<string, db.LadderSnapshotHistoryRow[]>();
  for (const s of snapshots) {
    const sk = seriesKeyFor(s.ladderId, s.versionId);
    const list = snapsBySeries.get(sk) ?? [];
    list.push(s);
    snapsBySeries.set(sk, list);
  }

  interface LineagePoint {
    bucketAt: number;
    elo: number;
    se: number;
    provisional: boolean;
  }

  const allBucketsSet = new Set<number>();
  const rawPtsBySeries = new Map<string, LineagePoint[]>();
  const earliestBucketByLadder = new Map<string, number>();
  const latestBucketByLadder = new Map<string, number>();

  for (const e of entriesChron) {
    const sk = seriesKeyFor(e.ladderId, e.versionId);
    const sMeta = seasonMeta?.get(e.ladderId);
    const endBucket = sMeta?.archivedAt !== undefined
      ? snapshotBucketAt(sMeta.archivedAt)
      : nowBucket;
    const rawSnaps = (snapsBySeries.get(sk) ?? []).filter(
      r => r.matches > 0 &&
        render.isPlottableHistorySe(r.se, r.rankCurrent) &&
        (sMeta?.archivedAt === undefined || r.bucketAt <= endBucket)
    );
    const pts: LineagePoint[] = rawSnaps.map(r => ({
      bucketAt: r.bucketAt,
      elo: r.elo,
      se: r.se,
      provisional: r.rankCurrent === undefined && r.se > RANKED_MAX_SE,
    }));
    const entryStart = Math.max(
      e.startedAt > 0 ? e.startedAt : e.submittedAt,
      sMeta?.createdAt ?? 0
    );
    const startBucket = Math.min(endBucket, snapshotBucketAt(entryStart));
    const entryProvisional = !isEntryRanked(e);
    const entryPlottable = e.matches > 0 &&
      (!entryProvisional || e.se <= render.HISTORY_PLOT_MAX_SE);
    const isLiveEntry = sMeta?.archivedAt === undefined && e.role !== 'retired';
    if (entryPlottable) {
      if (pts.length === 0) {
        pts.push({bucketAt: startBucket, elo: e.elo, se: e.se, provisional: entryProvisional});
        if (isLiveEntry && endBucket > startBucket) {
          pts.push({bucketAt: endBucket, elo: e.elo, se: e.se, provisional: entryProvisional});
        }
      } else if (isLiveEntry && pts[pts.length - 1].bucketAt < endBucket) {
        pts.push({bucketAt: endBucket, elo: e.elo, se: e.se, provisional: entryProvisional});
      }
    }
    for (const pt of pts) {
      allBucketsSet.add(pt.bucketAt);
      const prevMin = earliestBucketByLadder.get(e.ladderId);
      if (prevMin === undefined || pt.bucketAt < prevMin) {
        earliestBucketByLadder.set(e.ladderId, pt.bucketAt);
      }
      const prevMax = latestBucketByLadder.get(e.ladderId);
      if (prevMax === undefined || pt.bucketAt > prevMax) {
        latestBucketByLadder.set(e.ladderId, pt.bucketAt);
      }
    }
    rawPtsBySeries.set(sk, pts);
  }

  const allBuckets = [...allBucketsSet].sort((a, b) => a - b);
  if (allBuckets.length === 0) return undefined;
  const minBucket = allBuckets[0];
  const maxBucket = allBuckets[allBuckets.length - 1];
  const spanSeconds = Math.max(0, maxBucket - minBucket);

  const ptsBySeries = new Map<string, LineagePoint[]>();
  for (const [sk, pts] of rawPtsBySeries) {
    ptsBySeries.set(sk, render.downsampleHistorySeries(pts, spanSeconds));
  }

  const plottedElos: number[] = [];
  for (const pts of ptsBySeries.values()) {
    for (const pt of pts) plottedElos.push(pt.elo);
  }
  const {min: axisMin, max: axisMax, step} = render.computeEloAxis(plottedElos);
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
  const primaryEntry = activeEntries[0] ?? entriesChron[entriesChron.length - 1];
  const primarySeriesKey = primaryEntry
    ? seriesKeyFor(primaryEntry.ladderId, primaryEntry.versionId)
    : undefined;

  const releaseDividers: util.Html[] = [];
  const xLabels: util.Html[] = [];
  const seenLabelX = new Set<number>();

  const {lines: seasonDividerLines, labels: seasonDividerLabels} = isMultiSeason
    ? render.renderSeasonDividers({
      earliestBucketByLadder,
      latestBucketByLadder,
      seasonStartFor: lid => {
        const s = seasonMeta?.get(lid);
        return s ? snapshotBucketAt(s.createdAt) : undefined;
      },
      labelFor: lid => seasonMeta?.get(lid)?.name,
      minBucket,
      maxBucket,
      xLeft,
      xRight,
      lineY1: 18,
      lineY2: 195,
      labelY: 14,
      mapX,
    })
    : {lines: [], labels: []};

  for (let i = 0; i < entriesChron.length; i++) {
    const e = entriesChron[i];
    const pts = ptsBySeries.get(seriesKeyFor(e.ladderId, e.versionId)) ?? [];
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
  const endTickLabel = maxBucket === nowBucket
    ? 'Today'
    : render.formatShortDay(util.formatUtcDate(maxBucket));
  xLabels.push(<text x={xRight} y='212'>{endTickLabel}</text>);

  const svgDefs: util.Html[] = [];
  const seriesEls: util.Html[] = [];
  const pendingLabels: Array<{
    x: number;
    y: number;
    text: string;
    isPrimary: boolean;
  }> = [];

  for (const e of entriesChron) {
    const sk = seriesKeyFor(e.ladderId, e.versionId);
    const pts = ptsBySeries.get(sk) ?? [];
    if (pts.length === 0) continue;
    const coords = pts.length === 1 && maxBucket <= minBucket
      ? [
        {x: xLeft, y: mapY(pts[0].elo), pt: pts[0]},
        {x: xRight, y: mapY(pts[0].elo), pt: pts[0]},
      ]
      : pts.map(pt => ({x: mapX(pt.bucketAt), y: mapY(pt.elo), pt}));

    const isPrimary = sk === primarySeriesKey;
    const ci = Math.round(1.96 * e.se);
    const band = coords.length >= 2
      ? render.renderConfidenceBand({
        id: `lineage-ci-${ladderKey}-${isMultiSeason ? `${e.ladderId}-` : ''}${e.versionId}`,
        points: coords.map(c => ({
          x: c.x,
          elo: c.pt.elo,
          se: c.pt.se,
          provisional: c.pt.provisional,
        })),
        mapY,
        color: isPrimary ? 'var(--hl-symbol)' : 'currentColor',
        opacity: isPrimary ? 0.1 : 0.06,
      })
      : undefined;
    if (band?.def) svgDefs.push(band.def);
    const linePts = coords.map(c => `${c.x},${c.y}`).join(' ');
    const last = coords[coords.length - 1];
    const seasonTag = isMultiSeason && seasonMeta?.get(e.ladderId)
      ? ` ${shortSeasonTag(seasonMeta.get(e.ladderId)!.name, ladderKey)}`
      : '';
    const labelText = `${e.version}${seasonTag} (${Math.round(e.elo)} ±${ci})`;
    const labelX = Math.min(xRight - 140, Math.max(xLeft + 10, last.x - 135));
    const labelY = Math.max(22, last.y - 10);

    if (isPrimary) {
      if (band) seriesEls.push(band.polygon);
      if (coords.length >= 2) {
        seriesEls.push(
          <polyline
            fill='none'
            stroke='var(--hl-symbol)'
            stroke-width='2.25'
            points={linePts}
          />
        );
      }
      seriesEls.push(<circle cx={last.x} cy={last.y} r='3' fill='var(--hl-symbol)' />);
    } else {
      const op = e.role === 'retired' ? '0.45' : '0.65';
      if (band) seriesEls.push(band.polygon);
      if (coords.length >= 2) {
        seriesEls.push(
          <polyline
            fill='none'
            stroke='currentColor'
            stroke-opacity={op}
            stroke-width='1.6'
            points={linePts}
          />
        );
      }
      seriesEls.push(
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
      if (Math.abs(cur.x - prev.x) < 140 && cur.y - prev.y < 16) {
        cur.y = Math.min(yBottom + 4, prev.y + 16);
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
        {seasonDividerLines.length > 0 && (
          <g stroke='currentColor' stroke-opacity='0.24' stroke-width='1' stroke-dasharray='3,3'>
            {seasonDividerLines}
          </g>
        )}
        {seasonDividerLabels.length > 0 && (
          <g fill='currentColor' fill-opacity='0.5' font-size='10' text-anchor='middle'>
            {seasonDividerLabels}
          </g>
        )}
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
  projections: ReadonlyMap<string, ratings.EloPrecisionProjection>;
  nowSec: number;
  archivedAt?: number;
  seasonMeta?: ReadonlyMap<string, SeasonMeta>;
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
    seasonMeta,
  } = opts;
  const endRefSeconds = archivedAt ?? nowSec;
  const isMultiSeason = Boolean(seasonMeta && seasonMeta.size > 1);
  const entriesChron = [...entriesDesc].reverse();
  const prevEloByKey = new Map<string, number>();
  for (let i = 1; i < entriesChron.length; i++) {
    const prev = entriesChron[i - 1];
    const cur = entriesChron[i];
    if (!isMultiSeason || prev.ladderId === cur.ladderId) {
      prevEloByKey.set(`${cur.ladderId}:${cur.versionId}`, prev.elo);
    }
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
      {renderVersionsLineageSvg(
        agentName, ladderKey, entriesDesc, snapshots, endRefSeconds, seasonMeta
      )}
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
            <th className='num' title='Mean startup initialization time'>Init</th>
            {hasTeamPreview && (
              <th className='num' title='Mean team preview selection time'>Preview</th>
            )}
            <th className='num' title='Mean regular turn decision time'>Turn</th>
            <th className='num' title='Mean physical memory footprint (hover value for peak)'>
              RAM
            </th>
            {hasCpu && (
              <th className='num' title='Mean CPU utilization (effective cores)'>
                CPU
              </th>
            )}
            {hasGpu && (
              <th className='num' title='Mean GPU utilization'>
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
          const isPrimary = activePrimary?.versionId === e.versionId &&
            activePrimary?.ladderId === e.ladderId;
          const isRetired = e.role === 'retired';
          const eloRounded = Math.round(e.elo);
          const ci = Math.round(1.96 * e.se);
          const prevElo = prevEloByKey.get(`${e.ladderId}:${e.versionId}`);
          const sInfo = isMultiSeason ? seasonMeta?.get(e.ladderId) : undefined;
          const rowArchivedAt = sInfo?.archivedAt ?? archivedAt;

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
            let tenureEnd = endRefSeconds;
            if (isRetired && e.retiredAt) {
              tenureParts.push({prefix: 'Retired ', epoch: e.retiredAt, format: 'date'});
              tenureEnd = rowArchivedAt !== undefined
                ? Math.min(e.retiredAt, rowArchivedAt)
                : e.retiredAt;
            } else if (rowArchivedAt !== undefined) {
              tenureParts.push({prefix: 'Archived ', epoch: rowArchivedAt, format: 'date'});
              tenureEnd = rowArchivedAt;
            }
            const tenureDays = Math.max(0, Math.floor((tenureEnd - e.startedAt) / 86400));
            tenureParts.push(`${tenureDays}d on ladder`);
          }
          const submittedTitle: util.LocalizedTitlePart[] = [
            {prefix: 'Submitted ', epoch: e.submittedAt},
            ...tenureParts,
          ];

          const proj = isRetired || rowArchivedAt !== undefined
            ? undefined
            : projections.get(projectionKey(e.ladderId, e.versionId));
          const customDefaultCi = proj
            ? Math.min(350, Math.max(5, Math.floor((proj.ci95 - 1) / 5) * 5))
            : 30;
          const customEval = proj
            ? ratings.evaluatePrecisionCurve(proj, customDefaultCi, nowSec)
            : undefined;
          const customNeeded = customEval?.matchesNeeded ?? 0;
          const customEstAt = customEval?.estimatedAt;
          const curveAttr = ratings.serializePrecisionCurve(proj?.curve);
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
                {sInfo && (
                  <>
                    {' '}
                    <span className='muted' title={sInfo.name}>
                      ({shortSeasonTag(sInfo.name, ladderKey)})
                    </span>
                  </>
                )}
                {isRetired && !sInfo && <> <span className='muted'>(retired)</span></>}
                {isRetired && sInfo && sInfo.archivedAt === undefined && (
                  <> <span className='muted'>retired</span></>
                )}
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
                          title='Retries after unavailable choices (not counted as faults)'
                        >
                          Unavailable choices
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

    const oppHref = render.resolveAgentHref(
      links,
      opp.agentSlug,
      opp.agentName,
      undefined,
      opp.version
    );
    const oppLink = fmt.renderAgentLink(opp.agentName, oppHref, true);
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
      residTip = `Relative outperformance vs. expectation (${residText})`;
    } else if (total >= 10 && resid <= -4.5) {
      residNode = <span className='no'>{residText}</span>;
      residTip = `Relative underperformance vs. expectation (${residText})`;
    }

    const signedCur = isLow ? pair.currentStreak : -pair.currentStreak;
    const maxW = isLow ? pair.lowMaxWinStreak : pair.highMaxWinStreak;
    const maxL = isLow ? pair.highMaxWinStreak : pair.lowMaxWinStreak;
    const curU = isLow ? pair.lowUnbeatenStreak : pair.highUnbeatenStreak;
    const curN = isLow ? pair.highUnbeatenStreak : pair.lowUnbeatenStreak;
    const maxU = isLow ? pair.lowMaxUnbeatenStreak : pair.highMaxUnbeatenStreak;
    const maxN = isLow ? pair.highMaxUnbeatenStreak : pair.lowMaxUnbeatenStreak;
    const streakDisp = render.computeStreakDisplay({
      matches: total,
      currentWinStreak: signedCur > 0 ? signedCur : 0,
      currentLossStreak: signedCur < 0 ? -signedCur : 0,
      maxWinStreak: maxW,
      maxLossStreak: maxL,
      currentUnbeatenStreak: curU,
      currentWinlessStreak: curN,
      maxUnbeatenStreak: maxU,
      maxWinlessStreak: maxN,
    });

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
          {oppLink} <code className='muted'>{opp.version}</code>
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
        <td className='center' data-val={streakDisp.sortVal} title={streakDisp.title}>
          {streakDisp.node}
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
  const thExp = 'Expected score from Elo difference';
  const thDelta = 'Actual Score % - Expected Score %';
  const thStr = render.STREAK_HEADER_TITLE;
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
  const resolveHref = fmt.makeMapHrefResolver(agentLinks);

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
          matches.map((m, idx) => profileUi.renderProfileMatchRowPair({
            match: m,
            agentSlug,
            ladderHash,
            resolveHref,
            nowSeconds: nowSec,
            hidden: idx >= util.TABLE_PAGE_SIZE,
          }))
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

  if (meta) {
    for (const row of [
      projects.renderProjectCompanyRow(meta),
      projects.renderProjectActiveRow(meta),
      projects.renderProjectLicenseRow(meta),
      projects.renderProjectSourceRow(meta),
      projects.renderProjectEngineRow(meta),
      projects.renderProjectLanguageRow(meta),
    ]) {
      if (row) rows.push(row);
    }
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
      <h2><a href='#tournaments' className='subtle'>Tournaments</a></h2>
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
          const formatLabel = shortTournamentFormat(t.tournamentFormat, t.bestOf);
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
              <td><tt title={formatLabel.title}>{formatLabel.label}</tt></td>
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

const logoMetaCache = new Map<
  string,
  {mtimeMs: number; size: number; hash: string; themedSvg: boolean}
>();

function getLogoMeta(filePath: string) {
  let st: fs.Stats;
  try {
    st = fs.statSync(filePath);
  } catch {
    return undefined;
  }
  const hit = logoMetaCache.get(filePath);
  if (hit?.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
  const buf = fs.readFileSync(filePath);
  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
  const themedSvg =
    filePath.toLowerCase().endsWith('.svg') && util.hasSvgColorScheme(buf.toString('utf8'));
  const meta = {mtimeMs: st.mtimeMs, size: st.size, hash, themedSvg};
  logoMetaCache.set(filePath, meta);
  return meta;
}

export interface ResolvedAgentLogo {
  filePath: string;
  fileName: string;
  hash: string;
  href: string;
  lightHref?: string;
  darkHref?: string;
  contentType: string;
}

export function resolveAgentLogo(
  agent: Pick<db.AgentRow, 'slug' | 'logo'>,
  avatarsDir = AVATARS_DIR
): ResolvedAgentLogo | undefined {
  if (!agent.logo) return undefined;
  const filePath = path.join(avatarsDir, agent.logo);
  const meta = getLogoMeta(filePath);
  if (!meta) return undefined;
  const ext = (path.extname(agent.logo) || '.png').toLowerCase();
  const fileName = `${agent.slug}${ext}`;
  return {
    filePath,
    fileName,
    hash: meta.hash,
    href: `/projects/${encodeURIComponent(fileName)}?v=${meta.hash}`,
    ...(meta.themedSvg ? {
      lightHref: `/projects/${encodeURIComponent(`${agent.slug}.light.svg`)}?v=${meta.hash}`,
      darkHref: `/projects/${encodeURIComponent(`${agent.slug}.dark.svg`)}?v=${meta.hash}`,
    } : {}),
    contentType: LOGO_CONTENT_TYPES[ext] ?? 'application/octet-stream',
  };
}

function computeLadderKeys(ladders: db.LadderRow[]): string[] {
  const slotCounts = new Map<db.LadderSlot, number>();
  for (const l of ladders) slotCounts.set(l.slot, (slotCounts.get(l.slot) ?? 0) + 1);
  const usedKeys = new Set<string>();
  return ladders.map(l => {
    const base = (slotCounts.get(l.slot) ?? 0) > 1
      ? l.id.toLowerCase()
      : (l.status !== 'archived' ? l.slot : l.id.toLowerCase());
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
  nowSeconds?: number;
}): AgentProfileDocument {
  const {db, agent, links, avatarsDir = AVATARS_DIR, nowSeconds} = opts;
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
    const liveEntries = l.status === 'archived'
      ? []
      : agentEntries.filter(e => e.role !== 'retired');
    const bestStreaks = arenaStats.summarizeBestVersionStreaks(agentEntries, liveEntries);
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
        currentWinStreak: bestStreaks.currentWin.value,
        currentWinVersion: bestStreaks.currentWin.version,
        currentLossStreak: bestStreaks.currentLoss.value,
        currentLossVersion: bestStreaks.currentLoss.version,
        maxWinStreak: bestStreaks.maxWin.value,
        maxWinVersion: bestStreaks.maxWin.version,
        maxLossStreak: bestStreaks.maxLoss.value,
        maxLossVersion: bestStreaks.maxLoss.version,
        currentUnbeatenStreak: bestStreaks.currentUnbeaten.value,
        currentUnbeatenVersion: bestStreaks.currentUnbeaten.version,
        currentWinlessStreak: bestStreaks.currentWinless.value,
        currentWinlessVersion: bestStreaks.currentWinless.version,
        maxUnbeatenStreak: bestStreaks.maxUnbeaten.value,
        maxUnbeatenVersion: bestStreaks.maxUnbeaten.version,
        maxWinlessStreak: bestStreaks.maxWinless.value,
        maxWinlessVersion: bestStreaks.maxWinless.version,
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
        nowSeconds,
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
        currentWinStreak: e.currentWinStreak,
        currentLossStreak: e.currentLossStreak,
        maxWinStreak: e.maxWinStreak,
        maxLossStreak: e.maxLossStreak,
        currentUnbeatenStreak: e.currentUnbeatenStreak,
        currentWinlessStreak: e.currentWinlessStreak,
        maxUnbeatenStreak: e.maxUnbeatenStreak,
        maxWinlessStreak: e.maxWinlessStreak,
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

function computeActiveProjections(opts: {
  db: db.Database;
  ladder: db.LadderRow;
  agentEntries: readonly db.AgentLadderProfileEntry[];
  allEntries: db.LeaderboardEntryView[];
  loadAllPairs: () => db.PairAggregateRow[];
  params?: {sigmaTau: number; tieKappa: number};
  nowSeconds: number;
}): Map<string, ratings.EloPrecisionProjection> {
  const {db, ladder, agentEntries, allEntries, loadAllPairs, params, nowSeconds} = opts;
  const projections = new Map<string, ratings.EloPrecisionProjection>();
  if (ladder.status !== 'active' && ladder.status !== 'settling') return projections;
  const activeNonAnchor = agentEntries.filter(
    e => (e.role === 'champion' || e.role === 'challenger') && !e.isAnchor
  );
  if (activeNonAnchor.length === 0) return projections;
  const preloaded = new Map([[ladder.id, {
    entries: allEntries,
    pairs: loadAllPairs(),
    ...(params ? {params} : {}),
  }]]);
  const projected = arena.projectArenaLadderPrecision(db, {
    targetLadderIds: new Set([ladder.id]),
    nowSeconds,
    preloaded,
  }).get(ladder.id);
  for (const e of activeNonAnchor) {
    projections.set(
      projectionKey(ladder.id, e.versionId),
      projected?.get(e.versionId) ?? ratings.projectEloPrecision({
        matches: e.matches,
        se: e.se,
        rankedAt: e.rankedAt,
        nowSeconds,
      })
    );
  }
  return projections;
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
  const resolveHref = (
    slug: string,
    name: string,
    _ladder?: db.LadderRow,
    version?: string
  ) => render.resolveAgentHref(ladderLinks, slug, name, undefined, version);

  let cachedLadderParams: {sigmaTau: number; tieKappa: number} | undefined;
  const getLadderParams = () =>
    (cachedLadderParams ??= ratings.estimateIndexedParams(allEntries, loadAllPairs()));

  const projections = computeActiveProjections({
    db,
    ladder: l,
    agentEntries,
    allEntries,
    loadAllPairs,
    params: getLadderParams(),
    nowSeconds: nowSec,
  });

  const liveEntries = l.status === 'archived'
    ? []
    : agentEntries.filter(e => e.role !== 'retired');
  const vstats: Record<string, VersionDynamicStats> = {
    all: buildAllVersionsDynamicStats(
      agentEntries,
      liveEntries,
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
      projections.get(projectionKey(e.ladderId, e.versionId))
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

function mergeAgentLadderStatsAcrossSeasons(
  agentId: number,
  perSeasonStats: ReadonlyArray<db.AgentLadderStatsRow | undefined>
): db.AgentLadderStatsRow | undefined {
  const present = perSeasonStats.filter((s): s is db.AgentLadderStatsRow => s !== undefined);
  if (present.length === 0) return undefined;
  // Ongoing Top-K reign clocks belong strictly to the current ruleset (`perSeasonStats[0]`) and
  // reset across ruleset boundaries; only cumulative reign totals and all-time slot highs carry
  // over from archived rulesets.
  const current = perSeasonStats[0];
  const merged: db.AgentLadderStatsRow = {
    agentId,
    top1EnteredAt: current?.top1EnteredAt,
    top1MaxStreakSeconds: 0,
    top1TotalSeconds: 0,
    top10EnteredAt: current?.top10EnteredAt,
    top10MaxStreakSeconds: 0,
    top10TotalSeconds: 0,
    top100EnteredAt: current?.top100EnteredAt,
    top100MaxStreakSeconds: 0,
    top100TotalSeconds: 0,
  };
  for (const s of present) {
    if (
      s.bestRank !== undefined &&
      (merged.bestRank === undefined || s.bestRank < merged.bestRank)
    ) {
      merged.bestRank = s.bestRank;
      merged.bestRankAt = s.bestRankAt;
    }
    if (s.maxElo !== undefined && (merged.maxElo === undefined || s.maxElo > merged.maxElo)) {
      merged.maxElo = s.maxElo;
      merged.maxEloSe = s.maxEloSe;
      merged.maxEloAt = s.maxEloAt;
      merged.maxEloVersionId = s.maxEloVersionId;
    }
    if (s.maxGxe !== undefined && (merged.maxGxe === undefined || s.maxGxe > merged.maxGxe)) {
      merged.maxGxe = s.maxGxe;
      merged.maxGxeAt = s.maxGxeAt;
    }
    merged.top1MaxStreakSeconds = Math.max(merged.top1MaxStreakSeconds, s.top1MaxStreakSeconds);
    merged.top1TotalSeconds += s.top1TotalSeconds;
    merged.top10MaxStreakSeconds = Math.max(merged.top10MaxStreakSeconds, s.top10MaxStreakSeconds);
    merged.top10TotalSeconds += s.top10TotalSeconds;
    merged.top100MaxStreakSeconds = Math.max(
      merged.top100MaxStreakSeconds,
      s.top100MaxStreakSeconds
    );
    merged.top100TotalSeconds += s.top100TotalSeconds;
  }
  return merged;
}

function buildSlotProfileBundle(opts: {
  db: db.Database;
  agent: db.AgentRow;
  slot: db.LadderSlot;
  seasons: readonly db.LadderRow[];
  isDefault: boolean;
  links: render.AgentLinkContext;
  nowSec: number;
}): LadderProfileBundle {
  const {db, agent, slot, seasons, isDefault, links, nowSec} = opts;
  const {publicDir} = links;
  const primaryLadder = seasons[0];
  const agentLinks: Record<string, string> = {};
  const registerAgentLink = (slug: string, name: string) => {
    if (Object.prototype.hasOwnProperty.call(agentLinks, slug)) return;
    agentLinks[slug] = render.resolveAgentHref(links, slug, name) ?? '';
  };
  registerAgentLink(agent.slug, agent.name);

  const seasonMeta = new Map<string, SeasonMeta>(
    seasons.map(s => [
      s.id,
      {
        name: s.name,
        createdAt: s.createdAt,
        archivedAt: s.status === 'archived' ? s.archivedAt : undefined,
      },
    ])
  );
  const perSeasonData = seasons.map(s => {
    const agentEntries = db.getAgentLadderProfileEntries(agent.id, s.id);
    const allEntries = db.getLeaderboardEntries(s.id);
    const pairs = db.getPairAggregatesForAgentOnLadder(s.id, agent.id);
    const familyStats = db.getAgentLadderStats(s.id, agent.id);
    return {ladder: s, agentEntries, allEntries, pairs, familyStats};
  });

  const allAgentEntries: db.AgentLadderProfileEntry[] = [];
  for (const s of perSeasonData) {
    allAgentEntries.push(...s.agentEntries);
    for (const e of s.allEntries) registerAgentLink(e.agentSlug, e.agentName);
  }
  const snapshots = db.getRatingSnapshotsForLadders(
    seasons.map(s => s.id),
    agent.id
  );
  const recentMatches = db.getRecentMatchesForAgentOnLadders(
    agent.id,
    seasons.map(s => s.id)
  );
  for (const m of recentMatches) {
    registerAgentLink(m.p1.slug, m.p1.name);
    registerAgentLink(m.p2.slug, m.p2.name);
  }
  const enrichedMatches = arena.enrichMatchViews(publicDir, db, recentMatches);

  const primarySeason = perSeasonData.find(s => s.agentEntries.some(e => e.matches > 0)) ??
    perSeasonData[0];
  const primaryAdjacentLos = render.computeAdjacentLosMap(
    primarySeason.allEntries,
    primarySeason.pairs,
    primarySeason.ladder.status,
    {
      targetVersionIds: new Set(primarySeason.agentEntries.map(e => e.versionId)),
      loadAllPairs: () => db.getPairAggregatesForLadder(primarySeason.ladder.id),
    }
  );

  const mergedFamilyStats = mergeAgentLadderStatsAcrossSeasons(
    agent.id,
    perSeasonData.map(s => s.familyStats)
  );

  const oppMap = new Map<string, {slug: string; name: string; count: number}>();
  const oppCounts: Record<string, Record<string, number>> = {all: {all: 0}};
  const uniqueVersions = new Map<string, db.AgentLadderProfileEntry[]>();
  for (const e of allAgentEntries) {
    const list = uniqueVersions.get(e.version) ?? [];
    list.push(e);
    uniqueVersions.set(e.version, list);
    if (!oppCounts[e.version]) oppCounts[e.version] = {all: 0};
  }

  interface AggH2h {
    slug: string;
    name: string;
    version: string;
    elo?: number;
    se?: number;
    ww: number;
    wt: number;
    split: number;
    tl: number;
    ll: number;
    streak?: ReturnType<typeof render.computeStreakDisplay>;
  }
  const aggH2hByOpp = new Map<string, AggH2h>();

  for (const s of perSeasonData) {
    const verById = new Map<number, db.LadderVersionIdentity>();
    const oppEntryByAgent = new Map<number, db.LeaderboardEntryView>();
    for (const e of s.allEntries) {
      verById.set(e.versionId, {
        versionId: e.versionId,
        version: e.version,
        agentId: e.agentId,
        agentSlug: e.agentSlug,
        agentName: e.agentName,
      });
      if (e.agentId !== agent.id && !oppEntryByAgent.has(e.agentId)) {
        oppEntryByAgent.set(e.agentId, e);
      }
      if (e.agentId !== agent.id && !oppMap.has(e.agentSlug)) {
        oppMap.set(e.agentSlug, {slug: e.agentSlug, name: e.agentName, count: 0});
      }
    }
    const missingVerIds = new Set<number>();
    for (const p of s.pairs) {
      if (!verById.has(p.lowVersionId)) missingVerIds.add(p.lowVersionId);
      if (!verById.has(p.highVersionId)) missingVerIds.add(p.highVersionId);
    }
    if (missingVerIds.size > 0) {
      for (const v of db.getVersionIdentitiesByIds([...missingVerIds])) {
        verById.set(v.versionId, v);
      }
    }

    // Sort pairs newest-version-first within each season so cross-ruleset H2H metadata (version,
    // Elo, streak) deterministically reflects the latest matchup rather than SQLite scan order.
    const sortedPairs = [...s.pairs].sort(
      (a, b) =>
        Math.max(b.lowVersionId, b.highVersionId) - Math.max(a.lowVersionId, a.highVersionId) ||
        Math.min(b.lowVersionId, b.highVersionId) - Math.min(a.lowVersionId, a.highVersionId)
    );
    for (const p of sortedPairs) {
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
      const isLow = low.agentId === agent.id;
      const ourEntry = isLow ? low : (high.agentId === agent.id ? high : undefined);
      const oppEntry = isLow ? high : (high.agentId === agent.id ? low : undefined);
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

      const counts = render.perspectiveMatchCounts(p, isLow);
      const curH2h = aggH2hByOpp.get(oppEntry.agentSlug);
      const latestOpp = oppEntryByAgent.get(oppEntry.agentId);
      if (!curH2h) {
        const signedCur = isLow ? p.currentStreak : -p.currentStreak;
        aggH2hByOpp.set(oppEntry.agentSlug, {
          slug: oppEntry.agentSlug,
          name: oppEntry.agentName,
          version: latestOpp?.version ?? oppEntry.version,
          elo: latestOpp?.elo,
          se: latestOpp?.se,
          ww: counts.ww,
          wt: counts.wt,
          split: counts.split,
          tl: counts.tl,
          ll: counts.ll,
          streak: render.computeStreakDisplay({
            matches: count,
            currentWinStreak: signedCur > 0 ? signedCur : 0,
            currentLossStreak: signedCur < 0 ? -signedCur : 0,
            maxWinStreak: isLow ? p.lowMaxWinStreak : p.highMaxWinStreak,
            maxLossStreak: isLow ? p.highMaxWinStreak : p.lowMaxWinStreak,
            currentUnbeatenStreak: isLow ? p.lowUnbeatenStreak : p.highUnbeatenStreak,
            currentWinlessStreak: isLow ? p.highUnbeatenStreak : p.lowUnbeatenStreak,
            maxUnbeatenStreak: isLow ? p.lowMaxUnbeatenStreak : p.highMaxUnbeatenStreak,
            maxWinlessStreak: isLow ? p.highMaxUnbeatenStreak : p.lowMaxUnbeatenStreak,
          }),
        });
      } else {
        curH2h.ww += counts.ww;
        curH2h.wt += counts.wt;
        curH2h.split += counts.split;
        curH2h.tl += counts.tl;
        curH2h.ll += counts.ll;
      }
    }
  }

  const versionKeys = [...uniqueVersions.keys()];
  const optNodes = (
    <>
      <option value='all' selected={true}>All ({versionKeys.length})</option>
      {versionKeys.map(ver => {
        const list = uniqueVersions.get(ver)!;
        const isAnyActive = list.some(e => e.role !== 'retired');
        return <option value={ver}>{ver} ({isAnyActive ? 'active' : 'retired'})</option>;
      })}
    </>
  );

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

  const ladderLink: LadderLink = {
    href: `/arena/ladders/${encodeURIComponent(slot)}/`,
    name: primaryLadder.name,
  };
  const ladderHash = slot;
  const ladderLinks: render.AgentLinkContext = {...links, ladderHash};
  const resolveHref = (
    slug: string,
    name: string,
    _ladder?: db.LadderRow,
    version?: string
  ) => render.resolveAgentHref(ladderLinks, slug, name, undefined, version);

  const currentSeason = perSeasonData[0];
  const projections = computeActiveProjections({
    db,
    ladder: primaryLadder,
    agentEntries: currentSeason.agentEntries,
    allEntries: currentSeason.allEntries,
    loadAllPairs: () => db.getPairAggregatesForLadder(primaryLadder.id),
    nowSeconds: nowSec,
  });

  const liveEntries = currentSeason.ladder.status === 'archived'
    ? []
    : currentSeason.agentEntries.filter(e => e.role !== 'retired');
  const vstats: Record<string, VersionDynamicStats> = {
    all: buildAllVersionsDynamicStats(
      allAgentEntries,
      liveEntries,
      mergedFamilyStats,
      primaryAdjacentLos,
      ladderLink,
      projections
    ),
  };
  const reign: Record<string, string> = {
    all: buildReignRowsHtml(
      mergedFamilyStats ?? {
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

  for (const [ver, list] of uniqueVersions) {
    const latest = list[0];
    const totals: render.MatchRecordCounts = {ww: 0, wt: 0, split: 0, tl: 0, ll: 0};
    let top1EnteredAt: number | undefined;
    let top1Max = 0;
    let top1Total = 0;
    let top10EnteredAt: number | undefined;
    let top10Max = 0;
    let top10Total = 0;
    let top100EnteredAt: number | undefined;
    let top100Max = 0;
    let top100Total = 0;
    for (const e of list) {
      totals.ww += e.ww;
      totals.wt += e.wt;
      totals.split += e.split;
      totals.tl += e.tl;
      totals.ll += e.ll;
      if (top1EnteredAt === undefined && e.top1EnteredAt !== undefined) {
        top1EnteredAt = e.top1EnteredAt;
      }
      top1Max = Math.max(top1Max, e.top1MaxStreakSeconds);
      top1Total += e.top1TotalSeconds;
      if (top10EnteredAt === undefined && e.top10EnteredAt !== undefined) {
        top10EnteredAt = e.top10EnteredAt;
      }
      top10Max = Math.max(top10Max, e.top10MaxStreakSeconds);
      top10Total += e.top10TotalSeconds;
      if (top100EnteredAt === undefined && e.top100EnteredAt !== undefined) {
        top100EnteredAt = e.top100EnteredAt;
      }
      top100Max = Math.max(top100Max, e.top100MaxStreakSeconds);
      top100Total += e.top100TotalSeconds;
    }
    const baseVer = buildVersionDynamicStats(
      latest,
      primaryAdjacentLos,
      ladderLink,
      projections.get(projectionKey(latest.ladderId, latest.versionId))
    );
    const totalW = totals.ww + totals.wt;
    const totalL = totals.ll + totals.tl;
    const totalT = totals.split;
    vstats[ver] = {
      ...baseVer,
      record: String(
        <span title={render.formatMatchRecordTooltip(totals)}>
          {totalW}–{totalT}–{totalL}
        </span>
      ),
    };
    reign[ver] = buildReignRowsHtml(
      {
        top1EnteredAt,
        top1MaxStreakSeconds: top1Max,
        top1TotalSeconds: top1Total,
        top10EnteredAt,
        top10MaxStreakSeconds: top10Max,
        top10TotalSeconds: top10Total,
        top100EnteredAt,
        top100MaxStreakSeconds: top100Max,
        top100TotalSeconds: top100Total,
      },
      nowSec
    );
  }

  const poolSeason = currentSeason.agentEntries.length > 0 ? currentSeason : primarySeason;
  const pool = arenaStats.computeProfilePoolSections({
    db,
    agent,
    ladder: poolSeason.ladder,
    entries: poolSeason.allEntries,
    agentEntries: poolSeason.agentEntries,
    resolveHref,
    nowSeconds: nowSec,
  });

  const versionsPane = renderVersionsPane({
    agentName: agent.name,
    ladderKey: slot,
    isDefault,
    entriesDesc: allAgentEntries,
    snapshots,
    projections,
    nowSec,
    seasonMeta,
  });

  const h2hList = [...aggH2hByOpp.values()].sort(
    (a, b) =>
      (b.ww + b.wt + b.split + b.tl + b.ll) - (a.ww + a.wt + a.split + a.tl + a.ll) ||
      a.name.localeCompare(b.name)
  );
  const matchupsEmpty = h2hList.length === 0;
  const matchupsPane = matchupsEmpty ? (
    <div
      className={isDefault ? 'table-wrap profile-pane' : 'table-wrap profile-pane hide'}
      data-ladder={slot}
      data-empty='true'
    >
      <p className='empty-state muted'>No head-to-head matches yet.</p>
    </div>
  ) : (
    <div className={isDefault ? 'profile-pane' : 'profile-pane hide'} data-ladder={slot}>
      <util.PaginatedTable
        className='h2h-table'
        head={(
          <tr>
            <th className='sortable' data-col='0' data-type='str'>Opponent</th>
            <th className='num sortable' data-col='1' data-type='num'>Elo</th>
            <th
              className='num sortable'
              data-col='2'
              data-type='num'
              title={render.WTL_HEADER_TITLE}
            >
              W–T–L
            </th>
            <th className='num sortable' data-col='3' data-type='num'>Score</th>
            <th
              className='center sortable'
              data-col='4'
              data-type='num'
              title={render.STREAK_HEADER_TITLE}
            >
              Streak
            </th>
          </tr>
        )}
        pager={{
          label: 'Head-to-head pagination',
          total: h2hList.length,
          singular: 'opponent',
          plural: 'opponents',
        }}
      >
        {h2hList.map((o, idx) => {
          const wins = o.ww + o.wt;
          const losses = o.ll + o.tl;
          const ties = o.split;
          const total = wins + losses + ties;
          const scorePercent = total > 0 ? ((wins + 0.5 * ties) / total) * 100 : 0;
          const oppHref = render.resolveAgentHref(
            ladderLinks,
            o.slug,
            o.name,
            undefined,
            o.version
          );
          const oppLink = fmt.renderAgentLink(o.name, oppHref, true);
          const rowCls = idx >= util.TABLE_PAGE_SIZE ? 'opp-row hide' : 'opp-row';
          return (
            <tr
              className={rowCls}
              data-opp={o.slug}
              title={`Click to filter Matches vs. ${o.name}`}
            >
              <td data-val={o.name}>
                {oppLink} <code className='muted'>{o.version}</code>
              </td>
              <td className='num' data-val={o.elo !== undefined ? Math.round(o.elo) : -1}>
                {o.elo !== undefined ? (
                  <>
                    {Math.round(o.elo)}{' '}
                    <span className='muted'>±{Math.round(1.96 * (o.se ?? 0))}</span>
                  </>
                ) : (
                  <span className='muted'>—</span>
                )}
              </td>
              <td className='num' data-val={wins} title={render.formatMatchRecordTooltip(o)}>
                {wins}–{ties}–{losses}
              </td>
              <td className='num' data-val={scorePercent.toFixed(1)}>
                {scorePercent >= 50
                  ? <strong>{scorePercent.toFixed(1)}%</strong>
                  : `${scorePercent.toFixed(1)}%`}
              </td>
              <td
                className='center'
                data-val={o.streak?.sortVal ?? 0}
                title={o.streak?.title}
              >
                {o.streak?.node ?? <span className='muted'>—</span>}
              </td>
            </tr>
          );
        })}
      </util.PaginatedTable>
    </div>
  );

  const matchesPane = renderRecentMatchesPane({
    agentSlug: agent.slug,
    ladderKey: slot,
    ladderHash,
    isDefault,
    matches: enrichedMatches,
    totalMatches: oppCounts.all.all,
    agentLinks,
    nowSec,
  });

  const clientData: LadderProfileClientData = {
    ladderId: primaryLadder.id,
    slotScope: slot,
    ladderHash,
    multiVersion: versionKeys.length > 1,
    optionsHtml: String(optNodes),
    oppOptionsHtml: String(oppOptNodes),
    compareOptionsHtml: String(<option value='none' selected={true}>None</option>),
    hasCompare: false,
    oppCounts,
    vstats,
    reign,
    pool,
  };

  return {
    ladderKey: slot,
    clientData,
    versionsPane,
    matchupsPane,
    matchesPane,
    matchupsEmpty,
    agentLinks,
    latestEntry: allAgentEntries[0],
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
  const slotMatches = ladders.filter(l => l.slot === needle);
  if (slotMatches.length > 1) {
    const bundle = buildSlotProfileBundle({
      db,
      agent,
      slot: slotMatches[0].slot,
      seasons: slotMatches,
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
      links, opp.agentSlug, opp.agentName, arena.ladderKey(l), opp.version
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

function formatList(items: readonly string[]): string {
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

function describeAgentProfile(opts: {
  agent: Pick<db.AgentRow, 'name'>;
  activeEntries: readonly db.ActiveEntryView[];
  orderedSlots: readonly db.LadderSlot[];
  tournamentCount: number;
}): string {
  const {agent, activeEntries, orderedSlots, tournamentCount} = opts;
  const bestBySlot = new Map<db.LadderSlot, db.ActiveEntryView>();
  for (const e of activeEntries) {
    if (e.ladderStatus === 'upcoming' || e.matches <= 0) continue;
    const prev = bestBySlot.get(e.slot);
    if (
      !prev ||
      (isEntryRanked(e) && !isEntryRanked(prev)) ||
      (isEntryRanked(e) === isEntryRanked(prev) && e.elo > prev.elo)
    ) {
      bestBySlot.set(e.slot, e);
    }
  }
  const activeSummary = Array.from(bestBySlot.values()).sort((a, b) => {
    const ar = isEntryRanked(a) ? 0 : 1;
    const br = isEntryRanked(b) ? 0 : 1;
    if (ar !== br) return ar - br;
    if (
      a.rankCurrent !== undefined &&
      b.rankCurrent !== undefined &&
      a.rankCurrent !== b.rankCurrent
    ) {
      return a.rankCurrent - b.rankCurrent;
    }
    return b.elo - a.elo || a.slot.localeCompare(b.slot);
  });
  if (activeSummary.length > 0) {
    const shown = activeSummary.slice(0, 3).map(e => {
      const slot = e.slot.toUpperCase();
      const elo = Math.round(e.elo);
      return isEntryRanked(e) && e.rankCurrent !== undefined
        ? `#${e.rankCurrent} in ${slot} (${elo} Elo)`
        : `${slot} (${elo} Elo)`;
    });
    const list = activeSummary.length > 3 ? shown.join(', ') : formatList(shown);
    if (activeSummary.length > 3) {
      return (
        `${agent.name} — competitive Pokémon AI bot for Pokémon Showdown on pkmn.ai: ${list} ` +
        `across ${activeSummary.length} ladders.`
      );
    }
    const tail = activeSummary.length === 1
      ? 'with rating history, head-to-head matchups, and battle replays.'
      : 'with rating history and battle replays.';
    return (
      `${agent.name} — competitive Pokémon AI bot for Pokémon Showdown on pkmn.ai: ` +
      `${list}, ${tail}`
    );
  }
  if (orderedSlots.length > 0) {
    const noun = orderedSlots.length === 1 ? 'ladder' : 'ladders';
    return (
      `${agent.name} — competitive Pokémon AI bot for Pokémon Showdown on pkmn.ai across ` +
      `${formatList(orderedSlots.map(s => s.toUpperCase()))} ${noun}, with rating history, ` +
      'head-to-head matchups, and battle replays.'
    );
  }
  if (tournamentCount > 0) {
    const noun = tournamentCount === 1 ? 'tournament' : 'tournaments';
    return (
      `${agent.name} — competitive Pokémon AI bot for Pokémon Showdown on pkmn.ai: ` +
      `${tournamentCount} Arena ${noun}, standings, and battle history.`
    );
  }
  return (
    `${agent.name} — competitive Pokémon AI bot for Pokémon Showdown on pkmn.ai, with ` +
    'Arena ladder ratings, tournament results, and battle history.'
  );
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
  const logoStyle = logoSize
    ? {'--logo-w': logoSize.width, '--logo-h': logoSize.height}
    : undefined;
  const renderLogoImg = (className: string, src: string) => (
    <img
      className={className}
      src={src}
      alt={agent.name}
      width={logoSize?.width}
      height={logoSize?.height}
      style={logoStyle}
      fetchpriority='high'
      decoding='async'
    />
  );
  // Pre-resolved light/dark SVG variants avoid `<img>` evaluating `@media (prefers-color-scheme)`
  // against the OS instead of `data-theme` (and WebKit SVG bitmap caching across theme changes).
  const logoNode = resolvedLogo?.lightHref && resolvedLogo.darkHref
    ? (
      <>
        {renderLogoImg('project-logo project-logo-light', resolvedLogo.lightHref)}
        {renderLogoImg('project-logo project-logo-dark', resolvedLogo.darkHref)}
      </>
    )
    : logoHref
      ? renderLogoImg('project-logo', logoHref)
      : undefined;
  // Omit `<link rel="preload">` for themed SVGs so browsers do not warn about preloading the
  // inactive theme variant; both `<img>` tags stay tiny and carry `fetchpriority="high"`.
  const preloadImages = logoHref && !resolvedLogo?.lightHref ? [logoHref] : undefined;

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
          <div className='controls-pickers hide'>
            <div className='ver-picker'>
              <label htmlFor='ver-select' className='muted'>Version</label>
              <select id='ver-select' className='min-select' aria-label='Version'>
                <option value='all'>All (0)</option>
              </select>
            </div>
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
                <td><strong>Telemetry</strong></td>
                <td id='stat-telemetry'><span className='muted'>—</span></td>
              </tr>
            </table>
          </div>

          <div id='profile-peak' className='table-wrap peak-wrap hide'>
            <table>
              <thead>
                <tr>
                  <th>Best Rank</th>
                  <th className='center'>Peak Elo</th>
                  <th className='num'>Peak GXE</th>
                </tr>
              </thead>
              <tbody id='peak-tbody' />
            </table>
          </div>

          <div id='profile-career-grid' className='profile-career-grid hide'>
            <div id='profile-streaks' className='table-wrap streaks hide'>
              <table>
                <thead>
                  <tr>
                    <th>Streaks</th>
                    <th className='num' title='Consecutive matches without a loss (W or T)'>
                      Unbeaten
                    </th>
                    <th className='num' title='Consecutive matches without a win (L or T)'>
                      Winless
                    </th>
                    <th className='num' title='Consecutive outright wins (2–0 or 1.5–0.5)'>Win</th>
                    <th className='num' title='Consecutive outright losses (0–2 or 0.5–1.5)'>
                      Loss
                    </th>
                  </tr>
                </thead>
                <tbody id='streaks-tbody' />
              </table>
            </div>

            <div className='table-wrap reign hide'>
              <table>
                <thead>
                  <tr>
                    <th>Reign</th>
                    <th className='num'>Current</th>
                    <th className='num'>Longest</th>
                    <th className='num'>Total</th>
                  </tr>
                </thead>
                <tbody id='reign-tbody'>
                  {util.raw(emptyReign)}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        {tournamentsSection}

        <p className='empty-state muted'>No <a href='/arena/'>Arena</a> ladder entries yet.</p>

        <section id='versions' className='hide'>
          <h2><a href='#versions' className='subtle'>Versions</a></h2>
          <p className='empty-state muted'>No versions yet.</p>
        </section>

        <section id='pool' className='hide'>
          <h2><a href='#pool' className='subtle'>Team Pool</a></h2>
          <div id='profile-pool' />
        </section>

        <section id='matchups' className='hide'>
          <h2><a href='#matchups' className='subtle'>Head-to-Head</a></h2>
          <p className='empty-state muted'>No head-to-head matches yet.</p>
        </section>

        <section id='matches' className='hide'>
          <div className='matches-header'>
            <h2><a href='#matches' className='subtle'>Matches</a></h2>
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
          <script>{util.raw(bundleClient('client-pager'))}</script>
        )}
      </>
    );
    return renderer.render({
      id: 'agent-profile',
      title: `${agent.name} | pkmn.ai`,
      description: describeAgentProfile({
        agent,
        activeEntries: [],
        orderedSlots: [],
        tournamentCount: tournamentEntries.length,
      }),
      header: profileHeader,
      path: `/projects/${agent.slug}/`,
      style: `${render.ARENA_STYLE}\n${PROFILE_STYLE}`,
      preloadImages,
      content,
    });
  }

  const ladderKeys = computeLadderKeys(ladders);
  const defaultLadder = ladders[0];
  const slotOrder: readonly db.LadderSlot[] = ['rby', 'adv', 'sv', 'rand', 'vgc'];
  const slotLaddersMap = new Map<db.LadderSlot, db.LadderRow[]>();
  const slotSeasonsMap = new Map<
    db.LadderSlot,
    Array<{key: string; id: string; name: string; status: db.LadderStatus}>
  >();
  for (let i = 0; i < ladders.length; i++) {
    const l = ladders[i];
    const rowList = slotLaddersMap.get(l.slot) ?? [];
    rowList.push(l);
    slotLaddersMap.set(l.slot, rowList);
    const list = slotSeasonsMap.get(l.slot) ?? [];
    list.push({key: ladderKeys[i], id: l.id, name: l.name, status: l.status});
    slotSeasonsMap.set(l.slot, list);
  }
  const orderedSlots = Array.from(slotSeasonsMap.keys()).sort((a, b) => {
    const ai = slotOrder.indexOf(a);
    const bi = slotOrder.indexOf(b);
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi) || a.localeCompare(b);
  });
  const slotSeasons: Record<
    string,
    Array<{key: string; id: string; name: string; status: db.LadderStatus}>
  > = {};
  for (const s of orderedSlots) {
    const list = slotSeasonsMap.get(s)!;
    if (list.length > 1) {
      slotSeasons[s] = [
        {key: s, id: s, name: 'All', status: list[0].status},
        ...list,
      ];
    } else {
      slotSeasons[s] = list;
    }
  }

  const formatNavParts: util.Child[] = [];
  for (let i = 0; i < orderedSlots.length; i++) {
    const slot = orderedSlots[i];
    if (i > 0) formatNavParts.push(' — ');
    formatNavParts.push(
      <li>
        <input
          type='radio'
          name='slot'
          id={`lad-${slot}`}
          value={slot}
          checked={slot === defaultLadder.slot}
        />
        <label htmlFor={`lad-${slot}`}>{slot.toUpperCase()}</label>
      </li>
    );
  }
  const defaultSlotSeasons = slotSeasons[defaultLadder.slot];
  const defaultLadderKey = defaultSlotSeasons[0].key;
  const defaultSlotLadders = slotLaddersMap.get(defaultLadder.slot)!;
  const showInitialSeasonPicker =
    defaultSlotSeasons.length > 1 ||
    defaultSlotSeasons[0].name.toLowerCase() !== defaultLadder.slot;

  // Hybrid SSR: render only the default ladder into the initial HTML payload; non-default ladders
  // load lazily via `GET /projects/:slug/ladders/:key.json` when selected or opened via `#<key>`.
  const defaultBundle = defaultSlotLadders.length > 1
    ? buildSlotProfileBundle({
      db,
      agent,
      slot: defaultLadder.slot,
      seasons: defaultSlotLadders,
      isDefault: true,
      links,
      nowSec,
    })
    : buildLadderProfileBundle({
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
        <div
          id='controls-pickers'
          className={
            showInitialSeasonPicker || initialData.multiVersion
              ? 'controls-pickers'
              : 'controls-pickers hide'
          }
        >
          <div
            id='season-picker'
            className={showInitialSeasonPicker ? 'ver-picker' : 'ver-picker hide'}
          >
            <label htmlFor='season-select' className='muted'>Ruleset</label>
            <select id='season-select' className='min-select' aria-label='Ruleset'>
              {defaultSlotSeasons.map(s => (
                <option value={s.key} selected={s.key === defaultLadderKey}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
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
              <td><strong>Matches</strong></td>
              <td id='stat-record'>{util.raw(initStats.record)}</td>
            </tr>
            <tr>
              <td><strong>Telemetry</strong></td>
              <td id='stat-telemetry'>{util.raw(initStats.telemetry)}</td>
            </tr>
          </table>
        </div>

        <div
          id='profile-peak'
          className={initStats.peak ? 'table-wrap peak-wrap' : 'table-wrap peak-wrap hide'}
        >
          <table>
            <thead>
              <tr>
                <th>Best Rank</th>
                <th className='center'>Peak Elo</th>
                <th className='num'>Peak GXE</th>
              </tr>
            </thead>
            <tbody id='peak-tbody'>{util.raw(initStats.peak)}</tbody>
          </table>
        </div>

        <div
          id='profile-career-grid'
          className={
            !initStats.streak && !initialData.reign.all
              ? 'profile-career-grid hide'
              : initStats.streak && initialData.reign.all
                ? 'profile-career-grid two-col'
                : 'profile-career-grid'
          }
        >
          <div
            id='profile-streaks'
            className={initStats.streak ? 'table-wrap streaks' : 'table-wrap streaks hide'}
          >
            <table>
              <thead>
                <tr>
                  <th>Streaks</th>
                  <th className='num' title='Consecutive matches without a loss (W or T)'>
                    Unbeaten
                  </th>
                  <th className='num' title='Consecutive matches without a win (L or T)'>
                    Winless
                  </th>
                  <th className='num' title='Consecutive outright wins (2–0 or 1.5–0.5)'>Win</th>
                  <th className='num' title='Consecutive outright losses (0–2 or 0.5–1.5)'>
                    Loss
                  </th>
                </tr>
              </thead>
              <tbody id='streaks-tbody'>{util.raw(initStats.streak)}</tbody>
            </table>
          </div>

          <div className={initialData.reign.all ? 'table-wrap reign' : 'table-wrap reign hide'}>
            <table>
              <thead>
                <tr>
                  <th>Reign</th>
                  <th className='num'>Current</th>
                  <th className='num'>Longest</th>
                  <th className='num'>Total</th>
                </tr>
              </thead>
              <tbody id='reign-tbody'>
                {util.raw(initialData.reign.all)}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {tournamentsSection}

      <section id='versions'>
        <h2><a href='#versions' className='subtle'>Versions</a></h2>
        {defaultBundle.versionsPane}
      </section>

      <section id='pool' className={initialData.pool.all ? undefined : 'hide'}>
        <h2><a href='#pool' className='subtle'>Team Pool</a></h2>
        <div id='profile-pool'>{util.raw(initialData.pool.all)}</div>
      </section>

      <section id='matchups' className={defaultBundle.matchupsEmpty ? 'hide' : undefined}>
        <div className='matches-header'>
          <h2><a href='#matchups' className='subtle'>Head-to-Head</a></h2>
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
          <h2><a href='#matches' className='subtle'>Matches</a></h2>
          <div className='ver-picker'>
            <label htmlFor='opp-select' className='muted'>Opponent</label>
            <select id='opp-select' className='min-select' aria-label='Opponent'>
              {util.raw(initialData.oppOptionsHtml)}
            </select>
          </div>
        </div>
        {defaultBundle.matchesPane}
      </section>

      <script id='profile-init' type='application/json'>
        {util.raw(util.safeJson({
          profileData: profileDataMap,
          defaultLadderKey,
          slotSeasons,
          agentSlug: agent.slug,
          agentLinks: defaultBundle.agentLinks,
        }))}
      </script>
      <script>{util.raw(bundleClient('client-profile'))}</script>
    </>
  );

  const activeEntries = db.getActiveEntriesForAgent(agent.id);
  return renderer.render({
    id: 'agent-profile',
    title: `${agent.name} | pkmn.ai`,
    description: describeAgentProfile({
      agent,
      activeEntries,
      orderedSlots,
      tournamentCount: tournamentEntries.length,
    }),
    header: profileHeader,
    path: `/projects/${agent.slug}/`,
    style: `${render.ARENA_STYLE}\n${PROFILE_STYLE}`,
    preconnect: [util.SHOWDOWN_ORIGIN],
    preloadImages,
    content,
  });
}
