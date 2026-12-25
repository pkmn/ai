import {RANKED_MAX_SE, isEntryRanked, snapshotBucketAt} from '../../db';
import type * as db from '../../db';
import * as projects from '../../static/projects';
import * as fmt from '../../static/ui/format';
import * as profileUi from '../../static/ui/profile';
import * as util from '../../static/util';
import * as arena from '../arena';
import * as ratings from '../ratings';
import * as render from '../ui';

import {
  compareProfileEntries,
  projectionKey,
} from './stats';

export function shortSeasonTag(seasonName: string, slot: string): string {
  const clean = seasonName.trim();
  const prefix = `${slot.toUpperCase()} `;
  if (clean.toLowerCase() === slot.toLowerCase()) return 'current';
  const stripped = clean.toUpperCase().startsWith(prefix)
    ? clean.slice(prefix.length).trim()
    : clean;
  const paren = /^\((.+)\)$/.exec(stripped);
  return paren ? paren[1].trim() : stripped;
}

export interface SeasonMeta {
  name: string;
  createdAt: number;
  archivedAt?: number;
  team?: db.TeamMode;
  bestOf?: number;
}

export function renderVersionsLineageSvg(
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

function formatCompactMillis(millis: number): {text: string; title?: string} {
  const rounded = Math.round(millis);
  if (rounded >= 1000) {
    return {
      text: `${(rounded / 1000).toFixed(1)}s`,
      title: `${rounded.toLocaleString('en-US')} ms`,
    };
  }
  return {text: `${rounded}ms`};
}

function formatCompactRam(meanRam: number, peakRam: number): {text: string; title: string} {
  const mean = Math.round(meanRam);
  const peak = Math.round(peakRam);
  const peakTip = `Peak: ${peak.toLocaleString('en-US')} MiB`;
  if (mean >= 1024) {
    return {
      text: `${(mean / 1024).toFixed(1)} GiB`,
      title: `Mean: ${mean.toLocaleString('en-US')} MiB · ${peakTip}`,
    };
  }
  return {text: `${mean.toLocaleString('en-US')} MiB`, title: peakTip};
}

export function renderVersionsPane(opts: {
  agentName: string;
  ladderKey: string;
  isDefault: boolean;
  entriesDesc: db.AgentLadderProfileEntry[];
  snapshots: db.LadderSnapshotHistoryRow[];
  projections: ReadonlyMap<string, ratings.EloPrecisionProjection>;
  nowSec: number;
  archivedAt?: number;
  seasonMeta?: ReadonlyMap<string, SeasonMeta>;
  ladder?: Pick<db.LadderRow, 'team' | 'bestOf'>;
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
    ladder,
  } = opts;
  const hasMixedModes = Boolean(
    seasonMeta &&
    seasonMeta.size > 1 &&
    [...seasonMeta.values()].some(s => s.team === 'byot') &&
    [...seasonMeta.values()].some(s => s.team !== 'byot')
  );
  const versionsWtlHeader = hasMixedModes
    ? 'Match Wins – Ties – Losses'
    : render.wtlHeaderTitle(ladder);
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
        className='versions-table'
        head={(
          <tr>
            <th>Version</th>
            <th className='num'>Elo</th>
            <th className='num' title='Elo improvement over previous version'>
              {'\u0394'} Elo
            </th>
            <th className='num'>GXE</th>
            <th className='num' title={versionsWtlHeader}>W–T–L</th>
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
          const initDisp = formatCompactMillis(e.meanInitMillis);
          const tpDisp = e.meanTeamPreviewMillis !== undefined
            ? formatCompactMillis(e.meanTeamPreviewMillis)
            : {text: '—'};
          const turnDisp = formatCompactMillis(e.meanTurnMillis);
          const ramDisp = formatCompactRam(e.meanRam, e.peakRam);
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
              <td
                className='num'
                title={render.formatMatchRecordTooltip(e, {
                  series: (sInfo?.team ?? ladder?.team) === 'byot',
                  bestOf: sInfo?.bestOf ?? ladder?.bestOf,
                })}
              >
                {wins}–{ties}–{losses}
              </td>
              <td className='num' title={initDisp.title}>{initDisp.text}</td>
              {hasTeamPreview && <td className='num' title={tpDisp.title}>{tpDisp.text}</td>}
              <td className='num' title={turnDisp.title}>{turnDisp.text}</td>
              <td className='num' title={ramDisp.title}>{ramDisp.text}</td>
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

export function renderHeadToHeadPane(opts: {
  agentId: number;
  agentName: string;
  ladderKey: string;
  isDefault: boolean;
  agentEntries: db.AgentLadderProfileEntry[];
  allEntries: db.LeaderboardEntryView[];
  pairs: db.PairAggregateRow[];
  loadAllPairs: () => db.PairAggregateRow[];
  getLadderParams: () => ratings.RatingModelParams;
  links: render.AgentLinkContext;
  ladder?: Pick<db.LadderRow, 'team' | 'bestOf'>;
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
    ladder,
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
  const ladderParams: ratings.RatingModelParams = pairs.length > 0
    ? getLadderParams()
    : {model: 'pair', sigmaTau: 0, tieKappa: 0, tieNu: 0};
  const ratingModel = ladderParams.model ?? 'pair';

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
      ladderParams.sigmaTau ?? 0,
      ladderParams.tieKappa ?? 0,
      ratingModel,
      ladderParams.tieNu ?? 0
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
      fallbackSolve ??= ratings.solveIndexedRatings(allEntries, loadAllPairs(), {
        model: ratingModel,
      });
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

    const wtlTip = render.formatMatchRecordTooltip(counts, {
      series: ratingModel === 'series',
      bestOf: ladder?.bestOf,
    });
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

  const thWtl = render.wtlHeaderTitle(ladder);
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

export function renderRecentMatchesPane(opts: {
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
            <th className='center' title='Match outcome (per-game outcomes)'>Result</th>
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

export function buildProjectMetaRows(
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

export function renderTournamentsSection(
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

