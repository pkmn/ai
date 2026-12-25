import {RANKED_MAX_SE, isEntryRanked} from '../../db';
import type * as db from '../../db';
import * as profileUi from '../../static/ui/profile';
import * as util from '../../static/util';
import * as ratings from '../ratings';
import * as arenaStats from '../stats';
import * as render from '../ui';

export interface VersionDynamicStats {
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

export interface LadderProfileClientData {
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

export function formatDurationCell(seconds: number, boldDays = false): util.Html {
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

export interface ReignStats {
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

export const EMPTY_REIGN_STATS: ReignStats = {
  top1MaxStreakSeconds: 0,
  top1TotalSeconds: 0,
  top10MaxStreakSeconds: 0,
  top10TotalSeconds: 0,
  top100MaxStreakSeconds: 0,
  top100TotalSeconds: 0,
};

export function mergeReignStats(list: readonly ReignStats[]): ReignStats {
  const merged: ReignStats = {...EMPTY_REIGN_STATS};
  for (const e of list) {
    if (merged.top1EnteredAt === undefined && e.top1EnteredAt !== undefined) {
      merged.top1EnteredAt = e.top1EnteredAt;
    }
    merged.top1MaxStreakSeconds = Math.max(merged.top1MaxStreakSeconds, e.top1MaxStreakSeconds);
    merged.top1TotalSeconds += e.top1TotalSeconds;
    if (merged.top10EnteredAt === undefined && e.top10EnteredAt !== undefined) {
      merged.top10EnteredAt = e.top10EnteredAt;
    }
    merged.top10MaxStreakSeconds = Math.max(merged.top10MaxStreakSeconds, e.top10MaxStreakSeconds);
    merged.top10TotalSeconds += e.top10TotalSeconds;
    if (merged.top100EnteredAt === undefined && e.top100EnteredAt !== undefined) {
      merged.top100EnteredAt = e.top100EnteredAt;
    }
    merged.top100MaxStreakSeconds = Math.max(
      merged.top100MaxStreakSeconds,
      e.top100MaxStreakSeconds
    );
    merged.top100TotalSeconds += e.top100TotalSeconds;
  }
  return merged;
}

// Computes live, longest, and cumulative Top 1 / Top 10 / Top 100 reign durations.
// If the entrant currently occupies a tier (`top*_entered_at` is set), the ongoing reign since the
// last match (`nowSec - enteredAt`) is compared against `maxStreakSeconds`; `totalSeconds` already
// accumulates elapsed intervals on every `recomputeLadderRatings` pass.
export function buildReignRowsHtml(stats: ReignStats, nowSec: number): string {
  const tiers = [
    {
      label: 'Top 1',
      tip: 'Official #1 (rank = 1, > 1 ranked)',
      enteredAt: stats.top1EnteredAt,
      maxStreak: stats.top1MaxStreakSeconds,
      total: stats.top1TotalSeconds,
    },
    {
      label: 'Top 10',
      tip: 'Guaranteed Top 10 at 95% confidence (> 10 ranked)',
      enteredAt: stats.top10EnteredAt,
      maxStreak: stats.top10MaxStreakSeconds,
      total: stats.top10TotalSeconds,
    },
    {
      label: 'Top 100',
      tip: 'Guaranteed Top 100 at 95% confidence (> 100 ranked)',
      enteredAt: stats.top100EnteredAt,
      maxStreak: stats.top100MaxStreakSeconds,
      total: stats.top100TotalSeconds,
    },
  ].map(t => {
    const cur = t.enteredAt !== undefined ? Math.max(0, nowSec - t.enteredAt) : 0;
    const max = Math.max(t.maxStreak, cur);
    const total = Math.max(t.total, max);
    return {label: t.label, tip: t.tip, cur, max, total};
  }).filter(t => t.cur > 0 || t.max > 0 || t.total > 0);

  if (!tiers.length) return '';

  return String(
    <>
      {tiers.map(t => (
        <tr>
          <td title={t.tip}><strong>{t.label}</strong></td>
          <td className='num'>{formatDurationCell(t.cur, t.cur > 0)}</td>
          <td className='num'>{formatDurationCell(t.max)}</td>
          <td className='num'>{formatDurationCell(t.total)}</td>
        </tr>
      ))}
    </>
  );
}

export interface StreakCellVersions {
  currentUnbeaten?: string;
  currentWinless?: string;
  currentWin?: string;
  currentLoss?: string;
  maxUnbeaten?: string;
  maxWinless?: string;
  maxWin?: string;
  maxLoss?: string;
}

export function buildStreaksRowsHtml(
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

export interface LadderLink {
  href: string;
  name: string;
  team?: db.TeamMode;
  bestOf?: number;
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

export function formatPeakRowHtml(opts: {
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

export function compareProfileEntries(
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

export function buildVersionDynamicStats(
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
  const recordOpts: render.MatchRecordTooltipOptions | undefined = ladder.team === 'byot'
    ? {series: true, bestOf: ladder.bestOf}
    : undefined;
  const record = String(
    <span title={render.formatMatchRecordTooltip(entry, recordOpts)}>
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

export function projectionKey(ladderId: string, versionId: number): string {
  return `${ladderId}:${versionId}`;
}

export function buildAllVersionsDynamicStats(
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

  const recordOpts: render.MatchRecordTooltipOptions | undefined = ladder.team === 'byot'
    ? {series: true, bestOf: ladder.bestOf}
    : undefined;
  return {
    rank: base.rank,
    elo: base.elo,
    gxe: base.gxe,
    peak,
    record: String(
      <span title={render.formatMatchRecordTooltip(totals, recordOpts)}>
        {totalW}–{totalT}–{totalL}
      </span>
    ),
    streak,
    telemetry: base.telemetry,
  };
}

