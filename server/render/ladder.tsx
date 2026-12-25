import {Team} from '@pkmn/sets';

import {RANKED_MAX_SE, isEntryRanked, snapshotBucketAt} from '../../db';
import type * as db from '../../db';
import * as build from '../../static/build';
import * as fmt from '../../static/ui/format';
import * as historyChart from '../../static/ui/history-chart';
import * as util from '../../static/util';
import {getDex, hashTeam} from '../../teams';
import * as arena from '../arena';
import {renderClientScript} from '../bundle';
import * as matchmaking from '../matchmaking';
import * as ratings from '../ratings';
import * as stats from '../stats';
import * as ui from '../ui';

const {
  ARENA_STYLE,
  FORMAT_TITLES,
  HISTORY_PLOT_MAX_SE,
  STREAK_HEADER_TITLE,
  computeAdjacentLosMap,
  computeStreakDisplay,
  downsampleHistorySeries,
  formatMatchRecordTooltip,
  isPlottableHistorySe,
  perspectiveMatchCounts,
  resolveAgentHref,
  wtlHeaderTitle,
} = ui;
type AgentLinkContext = ui.AgentLinkContext;

const renderAgentLink = fmt.renderAgentLink;

const SERIES_COLORS = [
  'var(--hl-symbol)',
  'var(--hl-string)',
  'var(--hl-name)',
  'var(--hl-keyword)',
  'var(--orb-yellow)',
  'var(--hl-literal)',
  'var(--chart-7)',
  'var(--chart-8)',
  'var(--chart-9)',
  'var(--chart-10)',
];

type LadderVersionMode = 'active' | 'best' | 'all';
const LADDER_VERSION_MODES: readonly LadderVersionMode[] = ['active', 'best', 'all'];
const LADDER_VISUAL_LIMIT = SERIES_COLORS.length;

export interface StandingsEntry {
  rank?: number;
  rankMin?: number;
  rankMax?: number;
  slug: string;
  name: string;
  version: string;
  role: 'champion' | 'challenger' | 'retired';
  isAnchor: boolean;
  provisional: boolean;
  elo: number;
  se: number;
  ci95: number;
  gxe: number;
  wins: number;
  losses: number;
  ties: number;
  matches: number;
  streak: string;
  losNext?: number;
}

export interface StandingsLadder {
  id: string;
  slot: db.LadderSlot;
  name: string;
  format: string;
  team: db.TeamMode;
  status: db.LadderStatus;
  archivedAt?: number;
  archiveHref?: string;
  teamsHref?: string;
  standings: StandingsEntry[];
}

export interface PairingAgentSummary {
  slug?: string;
  name?: string;
  version?: string;
}

export interface LadderPairingSummary {
  low: PairingAgentSummary;
  high: PairingAgentSummary;
  ww: number;
  wt: number;
  split: number;
  tl: number;
  ll: number;
  matches: number;
  lowLos?: number;
}

export interface LadderSnapshotPoint {
  bucketAt: number;
  slug: string;
  name: string;
  version: string;
  elo: number;
  se: number;
  matches: number;
}

export interface ExpectedOpenAfterSummary {
  ladderId: string;
  name: string;
  href: string;
  settled: boolean;
  settlingEta?: ratings.LadderSettlingEta;
}

export interface LadderDocument extends StandingsLadder {
  pairings: LadderPairingSummary[];
  snapshots: LadderSnapshotPoint[];
  stats?: stats.LadderData;
  settled?: boolean;
  settlingEta?: ratings.LadderSettlingEta;
  expectedOpenAfter?: ExpectedOpenAfterSummary;
}

export interface ArchivedLadderSummary {
  id: string;
  slot: db.LadderSlot;
  name: string;
  format: string;
  team: db.TeamMode;
  status: 'settling' | 'archived';
  settled?: boolean;
  archivedAt?: number;
  settlingEta?: ratings.LadderSettlingEta;
  href: string;
  archiveHref?: string;
  teamsHref?: string;
  winner?: {
    slug: string;
    name: string;
    version: string;
    elo: number;
    ci95: number;
    gxe: number;
    wins: number;
    losses: number;
    ties: number;
  };
}

export interface ArenaTournamentSummary {
  id: string;
  name: string;
  format: string;
  status: db.TournamentStatus;
  startsAt: number;
  closesAt: number;
  completedAt?: number;
  href: string;
  archiveHref?: string;
  winner?: {
    slug: string;
    name: string;
    version: string;
    elo: number;
    ci95: number;
    points: number;
    wins: number;
    losses: number;
    ties: number;
  };
}

export interface StandingsDocument {
  updatedAt: number;
  ladders: Record<string, StandingsLadder>;
  archivedLadders: ArchivedLadderSummary[];
  tournaments: ArenaTournamentSummary[];
}

export interface LadderTeamsDocument {
  ladderId: string;
  name: string;
  format: string;
  archivedAt?: number;
  entrants: Array<{
    slug: string;
    name: string;
    submittedAt: number;
    teams: Array<{
      index: number;
      hash: string;
      packed: string;
      paste: string;
    }>;
  }>;
}

export function buildLadderTeamsDocument(
  db: db.Database,
  ladder: db.LadderRow
): LadderTeamsDocument {
  const dex = getDex(ladder.format);
  const roster = db.getActiveRosterForLadder(ladder.id);
  return {
    ladderId: ladder.id,
    name: ladder.name,
    format: ladder.format,
    archivedAt: ladder.archivedAt,
    entrants: roster.map(r => ({
      slug: r.agentSlug,
      name: r.agentName,
      submittedAt: r.submittedAt,
      teams: r.teams.map(t => ({
        index: t.index,
        hash: hashTeam(t.packed),
        packed: t.packed,
        paste: Team.unpack(t.packed, dex)?.export() ?? '',
      })),
    })),
  };
}

export function isLadderLiveMatch(
  ladder: Pick<db.LadderRow, 'id' | 'slot' | 'status'>,
  liveMatch?: arena.LiveMatch
): boolean {
  return ladder.status !== 'upcoming' && ladder.status !== 'archived' &&
    liveMatch !== undefined &&
    (liveMatch.ladderId ? liveMatch.ladderId === ladder.id : liveMatch.slot === ladder.slot);
}

function selectLadderEntriesForMode(
  classified: readonly arena.ClassifiedLadderEntry[],
  mode: LadderVersionMode,
  limit = LADDER_VISUAL_LIMIT
): arena.ClassifiedLadderEntry[] {
  const out: arena.ClassifiedLadderEntry[] = [];
  for (const item of classified) {
    if (item.entry.matches <= 0) continue;
    if (mode === 'active' && !item.isEffectiveActive) continue;
    if (mode === 'best' && !item.isBestOverall) continue;
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

function truncateHistoryLabel(name: string, maxChars: number): string {
  return name.length > maxChars ? `${name.slice(0, maxChars - 1)}…` : name;
}

function isLadderSettledWithEta(
  db: db.Database,
  ladder: db.LadderRow,
  eta: ratings.LadderSettlingEta | undefined
): boolean {
  if (ladder.status !== 'settling') return false;
  return eta ? eta.provisionalCount === 0 : db.isLadderSettled(ladder);
}

function renderHistorySection(
  ladder: db.LadderRow,
  selected: readonly arena.ClassifiedLadderEntry[],
  snapshots: readonly db.LadderSnapshotHistoryRow[],
  nowSec: number,
  mode: LadderVersionMode,
  slotSeasons?: readonly db.LadderRow[]
): {node: util.Child; isEmpty: boolean; spec?: historyChart.Spec} {
  const isArchived = ladder.status === 'archived';
  const isSlotHistory = Boolean(slotSeasons && slotSeasons.length > 1);
  if (selected.length === 0) {
    return {
      node: <p className='empty-state muted'>No rating history yet.</p>,
      isEmpty: true,
    };
  }

  const stitchByAgent = mode === 'best' || (isSlotHistory && mode === 'active');
  const endRefSeconds = isArchived ? (ladder.archivedAt ?? nowSec) : nowSec;
  const nowBucket = snapshotBucketAt(endRefSeconds);
  const seasonById = new Map<string, db.LadderRow>(
    (slotSeasons ?? [ladder]).map(s => [s.id, s])
  );
  const seasonOrder = new Map<string, number>();
  [...(slotSeasons ?? [ladder])]
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .forEach((s, idx) => seasonOrder.set(s.id, idx));
  const compareSeasonPoints = (a: PlottedPoint, b: PlottedPoint) =>
    a.bucketAt - b.bucketAt ||
    (seasonOrder.get(a.ladderId) ?? 0) - (seasonOrder.get(b.ladderId) ?? 0) ||
    a.ladderId.localeCompare(b.ladderId);
  const snapsByKey = new Map<number, db.LadderSnapshotHistoryRow[]>();
  for (const s of snapshots) {
    if (s.matches <= 0) continue;
    const key = stitchByAgent ? s.agentId : s.versionId;
    const list = snapsByKey.get(key) ?? [];
    list.push(s);
    snapsByKey.set(key, list);
  }

  interface PlottedPoint {
    ladderId: string;
    bucketAt: number;
    versionId: number;
    version: string;
    elo: number;
    se: number;
    provisional: boolean;
  }

  const isProvisionalPoint = (se: number, rankCurrent?: number): boolean =>
    rankCurrent === undefined && se > RANKED_MAX_SE;

  const rawSeriesByKey = new Map<number, PlottedPoint[]>();
  const allBucketsSet = new Set<number>();
  const earliestBucketByLadder = new Map<string, number>();
  const latestBucketByLadder = new Map<string, number>();

  for (const item of selected) {
    const e = item.entry;
    const key = stitchByAgent ? e.agentId : e.versionId;
    const raw = snapsByKey.get(key) ?? [];

    const bySeasonBucket = new Map<string, PlottedPoint>();
    for (const r of raw) {
      if (!isPlottableHistorySe(r.se, r.rankCurrent)) continue;
      const provisional = isProvisionalPoint(r.se, r.rankCurrent);
      const bk = isSlotHistory ? `${r.ladderId}:${r.bucketAt}` : String(r.bucketAt);
      const prev = bySeasonBucket.get(bk);
      // In stitched `best` mode, prefer ranked snapshots over a newly submitted provisional
      // version in the same bucket so early low-match spikes don't override a ranked curve.
      const beatsPrev =
        !prev ||
        (prev.provisional !== provisional ? !provisional : r.elo > prev.elo);
      if (beatsPrev) {
        bySeasonBucket.set(bk, {
          ladderId: r.ladderId,
          bucketAt: r.bucketAt,
          versionId: r.versionId,
          version: r.version,
          elo: r.elo,
          se: r.se,
          provisional,
        });
      }
    }

    // Keep live/stitched curves reaching `nowBucket` at current Elo once the entry clears the
    // history SE gate, while letting retired versions end at their last recorded snapshot.
    const entryPlottable = isEntryRanked(e) || e.se <= HISTORY_PLOT_MAX_SE;
    const entryLadder = seasonById.get(e.ladderId) ?? ladder;
    const entrySeasonArchived = entryLadder.status === 'archived';
    const shouldExtendToNow =
      entryPlottable &&
      !entrySeasonArchived &&
      (stitchByAgent || !item.isRetired || bySeasonBucket.size === 0);
    if (shouldExtendToNow) {
      const targetBucket = !entrySeasonArchived && item.isRetired && e.retiredAt !== undefined
        ? snapshotBucketAt(e.retiredAt)
        : nowBucket;
      const bk = isSlotHistory ? `${e.ladderId}:${targetBucket}` : String(targetBucket);
      bySeasonBucket.set(bk, {
        ladderId: e.ladderId,
        bucketAt: targetBucket,
        versionId: e.versionId,
        version: e.version,
        elo: e.elo,
        se: e.se,
        provisional: !isEntryRanked(e),
      });
    } else if (entryPlottable && entrySeasonArchived && bySeasonBucket.size === 0) {
      const targetBucket = snapshotBucketAt(entryLadder.archivedAt ?? endRefSeconds);
      const bk = isSlotHistory ? `${e.ladderId}:${targetBucket}` : String(targetBucket);
      bySeasonBucket.set(bk, {
        ladderId: e.ladderId,
        bucketAt: targetBucket,
        versionId: e.versionId,
        version: e.version,
        elo: e.elo,
        se: e.se,
        provisional: !isEntryRanked(e),
      });
    }

    const pts = [...bySeasonBucket.values()].sort(compareSeasonPoints);
    for (const pt of pts) {
      allBucketsSet.add(pt.bucketAt);
      const prevMin = earliestBucketByLadder.get(pt.ladderId);
      if (prevMin === undefined || pt.bucketAt < prevMin) {
        earliestBucketByLadder.set(pt.ladderId, pt.bucketAt);
      }
      const prevMax = latestBucketByLadder.get(pt.ladderId);
      if (prevMax === undefined || pt.bucketAt > prevMax) {
        latestBucketByLadder.set(pt.ladderId, pt.bucketAt);
      }
    }
    rawSeriesByKey.set(key, pts);
  }

  const allBuckets = [...allBucketsSet].sort((a, b) => a - b);
  if (allBuckets.length === 0) {
    return {
      node: <p className='empty-state muted'>No rating history yet.</p>,
      isEmpty: true,
    };
  }
  const minBucket = allBuckets[0];
  const maxBucket = allBuckets[allBuckets.length - 1];
  const spanSeconds = Math.max(0, maxBucket - minBucket);
  const showTime = spanSeconds > 0 && spanSeconds < 48 * 3600;

  const seriesByKey = new Map<number, PlottedPoint[]>();
  for (const [key, pts] of rawSeriesByKey) {
    if (!isSlotHistory) {
      seriesByKey.set(key, downsampleHistorySeries(pts, spanSeconds));
    } else {
      const bySeason = new Map<string, PlottedPoint[]>();
      for (const pt of pts) {
        const list = bySeason.get(pt.ladderId) ?? [];
        list.push(pt);
        bySeason.set(pt.ladderId, list);
      }
      const combined: PlottedPoint[] = [];
      for (const sPts of bySeason.values()) {
        combined.push(...downsampleHistorySeries(sPts, spanSeconds));
      }
      combined.sort(compareSeasonPoints);
      seriesByKey.set(key, combined);
    }
  }

  const agentCounts = new Map<number, number>();
  for (const item of selected) {
    agentCounts.set(item.entry.agentId, (agentCounts.get(item.entry.agentId) ?? 0) + 1);
  }

  const multiSeasonSpec = isSlotHistory && earliestBucketByLadder.size > 1;
  const series: historyChart.SeriesSpec[] = [];
  for (let aIdx = 0; aIdx < selected.length; aIdx++) {
    const item = selected[aIdx];
    const e = item.entry;
    const key = stitchByAgent ? e.agentId : e.versionId;
    const pts = seriesByKey.get(key) ?? [];
    if (pts.length === 0) continue;
    const hasDupAgent = !stitchByAgent && (agentCounts.get(e.agentId) ?? 0) > 1;
    const displayName = truncateHistoryLabel(e.agentName, hasDupAgent ? 10 : 14);
    const versionSuffix = hasDupAgent ? ` ${truncateHistoryLabel(e.version, 6)}` : '';
    series.push({
      displayName,
      versionSuffix,
      color: SERIES_COLORS[aIdx % SERIES_COLORS.length],
      bold: aIdx <= 1,
      retired: !isArchived && item.isRetired,
      points: pts.map(pt => ({
        ...(multiSeasonSpec ? {ladderId: pt.ladderId} : {}),
        bucketAt: pt.bucketAt,
        ...(stitchByAgent ? {versionId: pt.versionId, version: pt.version} : {}),
        elo: Math.round(pt.elo * 10) / 10,
        se: Math.round(pt.se * 10) / 10,
        provisional: pt.provisional,
      })),
    });
  }

  const seasons: historyChart.SeasonSpec[] | undefined =
    multiSeasonSpec
      ? [...earliestBucketByLadder.entries()].map(([lid, earliestBucket]) => {
        const s = seasonById.get(lid);
        return {
          id: lid,
          name: s?.name ?? lid,
          earliestBucket,
          latestBucket: latestBucketByLadder.get(lid) ?? earliestBucket,
          startBucket: s ? snapshotBucketAt(s.createdAt) : undefined,
        };
      })
      : undefined;

  const spec: historyChart.Spec = {
    ladderId: ladder.id,
    mode,
    ariaLabel: `${ladder.name} Top Agent Rating History`,
    minBucket,
    maxBucket,
    nowBucket,
    allBuckets,
    showTime,
    isArchived,
    stitchByAgent,
    series,
    seasons,
  };

  return {
    node: historyChart.renderNode(spec),
    isEmpty: false,
    spec,
  };
}

function renderMatchupsSection(
  selected: readonly arena.ClassifiedLadderEntry[],
  pairMap: ReadonlyMap<string, db.PairAggregateRow>,
  links: AgentLinkContext,
  recordOpts?: ui.MatchRecordTooltipOptions
): {node: util.Child; isEmpty: boolean} {
  if (selected.length < 2) {
    return {
      node: <p className='empty-state muted'>Not enough entrants for matchups yet.</p>,
      isEmpty: true,
    };
  }

  const isCompact = selected.length >= 9;

  // Note: `&nbsp;` prevents `site`'s `html-minifier` (`removeEmptyElements: true`)
  // from stripping the top-left corner `<th>` cell.
  const colHeaders = selected.map(item => {
    const p = item.entry;
    const canWrap = p.agentName.includes(' ');
    const tip = `${p.agentName} ${p.version}${item.isRetired ? ' (retired)' : ''}`;
    return (
      <th title={tip}>
        <span className={canWrap ? 'th-name can-wrap' : 'th-name'}>{p.agentName}</span>
        <span className='th-ver'>{p.version}</span>
      </th>
    );
  });

  const bodyRows = selected.map(rowItem => {
    const rowEntry = rowItem.entry;
    const rowHref = resolveAgentHref(
      links,
      rowEntry.agentSlug,
      rowEntry.agentName,
      undefined,
      rowEntry.version
    );
    const rowClasses: string[] = [];
    if (rowItem.isRetired || rowItem.isSecondaryActive) rowClasses.push('secondary');
    if (rowItem.isProvisional) rowClasses.push('provisional');
    const rowTip =
      `${rowEntry.agentName} ${rowEntry.version}${rowItem.isRetired ? ' (retired)' : ''}`;

    const cells = selected.map(colItem => {
      const colEntry = colItem.entry;
      if (rowEntry.versionId === colEntry.versionId) {
        return <td className='diag'>—</td>;
      }
      const lowId = Math.min(rowEntry.versionId, colEntry.versionId);
      const highId = Math.max(rowEntry.versionId, colEntry.versionId);
      const pair = pairMap.get(`${lowId}:${highId}`);
      if (!pair) {
        return <td className='muted'>—</td>;
      }
      const isLow = rowEntry.versionId === lowId;
      const counts = perspectiveMatchCounts(pair, isLow);
      const wins = counts.ww + counts.wt;
      const losses = counts.ll + counts.tl;
      const ties = counts.split;
      const total = wins + losses + ties;
      if (total === 0) {
        return <td className='muted'>—</td>;
      }
      const scorePct = ((wins + 0.5 * ties) / total) * 100;
      const scoreStr = `${scorePct.toFixed(1)}%`;
      const cls = fmt.heatmapClass(scorePct);
      const losPart = pair.lowLos !== undefined
        ? ` · LOS ${((isLow ? pair.lowLos : 1 - pair.lowLos) * 100).toFixed(1)}%`
        : '';
      const tip = `${formatMatchRecordTooltip(counts, recordOpts)}${losPart}`;
      return (
        <td className={cls || undefined} title={tip}>
          {scorePct > 50 ? <strong>{scoreStr}</strong> : scoreStr}
          <span className='sub'>{wins}–{ties}–{losses}</span>
        </td>
      );
    });

    return (
      <tr className={rowClasses.length > 0 ? rowClasses.join(' ') : undefined}>
        <td title={rowTip}>
          {renderAgentLink(rowEntry.agentName, rowHref, rowItem.isRankedPrimary)}{' '}
          <code className='muted'>{rowEntry.version}</code>
        </td>
        {cells}
      </tr>
    );
  });

  return {
    node: (
      <div className='table-wrap'>
        <table className={isCompact ? 'matrix compact' : 'matrix'}>
          <thead>
            <tr>
              <th>{util.raw('&nbsp;')}</th>
              {colHeaders}
            </tr>
          </thead>
          <tbody>
            {bodyRows}
          </tbody>
        </table>
      </div>
    ),
    isEmpty: false,
  };
}

export function buildStandingsLadder(
  l: db.LadderRow,
  entries: db.LeaderboardEntryView[],
  pairs: db.PairAggregateRow[],
  urlKey: string,
  publicDir: string
): StandingsLadder {
  const adjacentLos = computeAdjacentLosMap(
    entries,
    pairs,
    l.status,
    {model: ratings.ratingModelForTeamMode(l.team)}
  );
  const jsonRows: StandingsEntry[] = [];

  if (l.status === 'upcoming') {
    const activeEntrants = entries
      .filter(e => e.role === 'champion' || e.role === 'challenger')
      .sort((a, b) => a.submittedAt - b.submittedAt || a.versionId - b.versionId);
    for (const e of activeEntrants) {
      jsonRows.push({
        slug: e.agentSlug,
        name: e.agentName,
        version: e.version,
        role: e.role,
        isAnchor: e.isAnchor,
        provisional: true,
        elo: Math.round(e.elo),
        se: Math.round(e.se * 10) / 10,
        ci95: Math.round(1.96 * e.se),
        gxe: Math.round(e.gxe * 10) / 10,
        wins: e.ww + e.wt,
        losses: e.ll + e.tl,
        ties: e.split,
        matches: e.matches,
        streak: '—',
      });
    }
  } else {
    for (const {entry: e, isProvisional, isRankedPrimary} of arena.classifyLadderEntries(
      entries,
      l.status
    )) {
      const streak = computeStreakDisplay(e);
      const adjLos = isRankedPrimary ? adjacentLos.get(e.versionId) : undefined;
      jsonRows.push({
        rank: isRankedPrimary ? e.rankCurrent : undefined,
        rankMin: isRankedPrimary ? e.rankMin : undefined,
        rankMax: isRankedPrimary ? e.rankMax : undefined,
        slug: e.agentSlug,
        name: e.agentName,
        version: e.version,
        role: e.role,
        isAnchor: e.isAnchor,
        provisional: isProvisional,
        elo: Math.round(e.elo),
        se: Math.round(e.se * 10) / 10,
        ci95: Math.round(1.96 * e.se),
        gxe: Math.round(e.gxe * 10) / 10,
        wins: e.ww + e.wt,
        losses: e.ll + e.tl,
        ties: e.split,
        matches: e.matches,
        streak: streak.text,
        losNext: adjLos !== undefined ? Math.round(adjLos * 1000) / 10 : undefined,
      });
    }
  }

  const archive = arena.resolveLadderArchive(publicDir, l);
  const urlEnc = encodeURIComponent(urlKey);
  const teamsHref = arena.isPoolsLadderPublic(l)
    ? `/arena/ladders/${urlEnc}/teams.json`
    : undefined;

  return {
    id: l.id,
    slot: l.slot,
    name: l.name,
    format: l.format,
    team: l.team,
    status: l.status,
    archivedAt: l.archivedAt,
    archiveHref: archive?.href,
    teamsHref,
    standings: jsonRows,
  };
}

export function buildLadderDocument(opts: {
  ladder: db.LadderRow;
  urlKey: string;
  db: db.Database;
  publicDir: string;
  links?: AgentLinkContext;
  nowSec?: number;
}): LadderDocument {
  const {ladder: l, urlKey, db, publicDir, links, nowSec = Math.floor(Date.now() / 1000)} = opts;
  const entries = db.getLeaderboardEntries(l.id);
  const pairs = db.getPairAggregatesForLadder(l.id);
  const snapshots = db.getRatingSnapshotsForLadder(l.id).sort((a, b) => (
    a.bucketAt - b.bucketAt || a.versionId - b.versionId
  ));
  const standingsLadder = buildStandingsLadder(l, entries, pairs, urlKey, publicDir);
  const entryByVer = new Map(entries.map(e => [e.versionId, e]));
  const allSlotSeasons = urlKey === l.slot && l.status !== 'upcoming'
    ? db.getLadders().filter(s => s.slot === l.slot)
    : [];
  const ladderStats = l.status !== 'upcoming'
    ? stats.computeLadder({
      db,
      ladder: l,
      entries,
      pairs,
      slotLadders: allSlotSeasons.length > 1 ? allSlotSeasons : undefined,
      resolveHref: links
        ? (slug, name, _ladder, version) =>
          resolveAgentHref(links, slug, name, arena.ladderKey(l), version)
        : undefined,
      nowSeconds: nowSec,
    })
    : undefined;

  let settlingEta: ratings.LadderSettlingEta | undefined;
  let expectedOpenAfter: ExpectedOpenAfterSummary | undefined;
  if (l.status === 'settling') {
    settlingEta = arena.projectArenaSettlingEtas(db, {
      targetLadderIds: new Set([l.id]),
      nowSeconds: nowSec,
      preloaded: new Map([[l.id, {entries, pairs}]]),
    }).get(l.id);
  } else if (l.status === 'upcoming') {
    const settlingSibling = db.getLadders().find(
      s => s.slot === l.slot && s.status === 'settling'
    );
    if (settlingSibling) {
      const siblingEta = arena.projectArenaSettlingEtas(db, {
        targetLadderIds: new Set([settlingSibling.id]),
        nowSeconds: nowSec,
      }).get(settlingSibling.id);
      const siblingSettled = isLadderSettledWithEta(db, settlingSibling, siblingEta);
      expectedOpenAfter = {
        ladderId: settlingSibling.id,
        name: settlingSibling.name,
        href: arena.ladderHref(settlingSibling),
        settled: siblingSettled,
        ...(siblingEta ? {settlingEta: siblingEta} : {}),
      };
    }
  }

  const settled = isLadderSettledWithEta(db, l, settlingEta);

  return {
    ...standingsLadder,
    ...(settled ? {settled: true} : {}),
    ...(settlingEta ? {settlingEta} : {}),
    ...(expectedOpenAfter ? {expectedOpenAfter} : {}),
    pairings: pairs.map(p => {
      const low = entryByVer.get(p.lowVersionId);
      const high = entryByVer.get(p.highVersionId);
      return {
        low: {
          slug: low?.agentSlug,
          name: low?.agentName,
          version: low?.version,
        },
        high: {
          slug: high?.agentSlug,
          name: high?.agentName,
          version: high?.version,
        },
        ww: p.ww,
        wt: p.wt,
        split: p.split,
        tl: p.tl,
        ll: p.ll,
        matches: p.ww + p.wt + p.split + p.tl + p.ll,
        lowLos: p.lowLos !== undefined ? Math.round(p.lowLos * 1000) / 10 : undefined,
      };
    }),
    snapshots: snapshots.map(s => ({
      bucketAt: s.bucketAt,
      slug: s.agentSlug,
      name: s.agentName,
      version: s.version,
      elo: Math.round(s.elo),
      se: Math.round(s.se * 10) / 10,
      matches: s.matches,
    })),
    ...(ladderStats && ladderStats.summary.matches > 0 ? {stats: ladderStats} : {}),
  };
}

function formatLadderDescriptionLabel(
  ladder: Pick<db.LadderRow, 'slot' | 'name' | 'format'>
): string {
  const fullName = arena.formatLadderFullName(ladder);
  const knownFormat = FORMAT_TITLES[ladder.format];
  if (fullName.includes('(')) {
    return knownFormat ?? `${fullName} — ${ladder.format}`;
  }
  return `${fullName} (${knownFormat ?? ladder.format})`;
}

function describeLadder(
  ladder: Pick<db.LadderRow, 'slot' | 'name' | 'format' | 'status'>,
  entries: readonly db.LeaderboardEntryView[],
  classified: readonly arena.ClassifiedLadderEntry[]
): string {
  const label = formatLadderDescriptionLabel(ladder);
  const ranked = classified.filter(c => c.isRankedPrimary);
  const leader = ranked[0]?.entry;
  if (ladder.status === 'archived') {
    if (leader) {
      const noun = ranked.length === 1 ? 'agent' : 'agents';
      return (
        `Final standings in the ${label} competitive Pokémon AI ladder for Pokémon Showdown ` +
        `bots on pkmn.ai: ${ranked.length} ranked ${noun}, won by ${leader.agentName} ` +
        `(${Math.round(leader.elo)} Elo).`
      );
    }
    return (
      `Final standings and match history from the archived ${label} competitive Pokémon AI ` +
      'ladder for Pokémon Showdown bots on pkmn.ai.'
    );
  }
  if (ladder.status === 'upcoming') {
    const entrantIds = new Set(
      entries
        .filter(e => e.role === 'champion' || e.role === 'challenger')
        .map(e => e.agentId)
    );
    if (entrantIds.size > 0) {
      const noun = entrantIds.size === 1 ? 'agent' : 'agents';
      return (
        `Upcoming ${label} competitive Pokémon AI ladder for Pokémon Showdown bots on pkmn.ai: ` +
        `${entrantIds.size} ${noun} entered ahead of matchmaking.`
      );
    }
    return (
      `Upcoming ${label} competitive Pokémon AI ladder for Pokémon Showdown bots on pkmn.ai — ` +
      'accepting entries before matchmaking begins.'
    );
  }
  const prefix = ladder.status === 'settling' ? 'Settling standings' : 'Live standings';
  if (leader) {
    const noun = ranked.length === 1 ? 'agent' : 'agents';
    return (
      `${prefix} in the ${label} competitive Pokémon AI ladder for Pokémon Showdown bots on ` +
      `pkmn.ai: ${ranked.length} ranked ${noun} led by ${leader.agentName} ` +
      `(${Math.round(leader.elo)} Elo).`
    );
  }
  return (
    `${prefix}, ratings, and match history from the ${label} competitive Pokémon AI ladder for ` +
    'Pokémon Showdown bots on pkmn.ai.'
  );
}

const SEASON_STORAGE_KEY = 'pkmn-ladder-seasons';

// Applied in `<head>` on canonical slot pages (`/arena/ladders/<slot>/`) with multiple seasons
// so returning visitors jump directly to their chosen ruleset before first paint. Skips
// `back_forward` navigations to avoid Back-button traps, and clears non-archived choices once
// that season archives so visitors land on the newly active ruleset.
function buildSeasonRedirectScript(
  slot: db.LadderSlot,
  currentLadderId: string,
  slotSeasons: readonly db.LadderRow[]
): string | undefined {
  const targets: Record<string, {href: string; status: db.LadderStatus}> = {};
  for (const s of slotSeasons) {
    if (s.id === currentLadderId) continue;
    targets[s.id] = {href: arena.ladderHref(s), status: s.status};
  }
  if (Object.keys(targets).length === 0) return undefined;
  const cfg = util.safeJson({slot, targets});
  return (
    '(function(){try{' +
    'var n=window.performance&&performance.getEntriesByType&&' +
    "performance.getEntriesByType('navigation')[0];" +
    "if(n&&n.type==='back_forward')return;" +
    `var c=${cfg};` +
    `var k='${SEASON_STORAGE_KEY}';` +
    'var r=localStorage.getItem(k);if(!r)return;' +
    'var m=JSON.parse(r);if(!m||typeof m!=="object"||Array.isArray(m))return;' +
    'var e=Object.prototype.hasOwnProperty.call(m,c.slot)?m[c.slot]:null;' +
    'if(!e||typeof e!=="object"||typeof e.id!=="string")return;' +
    'var t=Object.prototype.hasOwnProperty.call(c.targets,e.id)?c.targets[e.id]:null;' +
    "if(!t||(e.status!=='archived'&&t.status==='archived')){" +
    'delete m[c.slot];' +
    'if(Object.keys(m).length)localStorage.setItem(k,JSON.stringify(m));' +
    'else localStorage.removeItem(k);' +
    'return;}' +
    'window.location.replace(t.href+window.location.search+window.location.hash);' +
    '}catch(x){}})();'
  );
}

export function renderLadderHtml(opts: {
  ladder: db.LadderRow;
  currentLadders: db.LadderRow[];
  allLadders: db.LadderRow[];
  urlKey: string;
  db: db.Database;
  renderer: build.Renderer;
  links: AgentLinkContext;
  liveMatch?: arena.LiveMatch;
  scheduler?: arena.SchedulerSnapshot;
  restarting?: boolean;
  nowSec: number;
}): string {
  const {
    ladder: l,
    currentLadders,
    allLadders,
    urlKey,
    db,
    renderer,
    links: baseLinks,
    liveMatch,
    scheduler,
    restarting,
    nowSec,
  } = opts;
  const links: AgentLinkContext = {...baseLinks, ladderHash: arena.ladderKey(l)};
  const {publicDir, projectMeta} = links;
  const entries = db.getLeaderboardEntries(l.id);
  const pairs = db.getPairAggregatesForLadder(l.id);
  const classified = arena.classifyLadderEntries(entries, l.status);
  const seasonRank: Record<db.LadderStatus, number> = {
    active: 0,
    upcoming: 0,
    settling: 1,
    archived: 2,
  };
  const slotSeasons = allLadders
    .filter(s => s.slot === l.slot)
    .sort(
      (a, b) =>
        seasonRank[a.status] - seasonRank[b.status] ||
        b.createdAt - a.createdAt ||
        b.id.localeCompare(a.id)
    );
  const multiSeason = slotSeasons.length > 1;
  const isSlotPage = urlKey === l.slot && multiSeason && l.status !== 'upcoming';

  const selectedByMode: Record<LadderVersionMode, arena.ClassifiedLadderEntry[]> = {
    active: selectLadderEntriesForMode(classified, 'active'),
    best: selectLadderEntriesForMode(classified, 'best'),
    all: selectLadderEntriesForMode(classified, 'all'),
  };
  const historySelectedByMode: Record<LadderVersionMode, arena.ClassifiedLadderEntry[]> =
    isSlotPage
      ? (() => {
        const allSeasonClassified = slotSeasons.map(s => ({
          season: s,
          classified: s.id === l.id
            ? classified
            : arena.classifyLadderEntries(db.getLeaderboardEntries(s.id), s.status),
        }));
        const mergeForMode = (mode: LadderVersionMode): arena.ClassifiedLadderEntry[] => {
          const out: arena.ClassifiedLadderEntry[] = [];
          const seen = new Set<number>();
          for (const {classified: clsList} of allSeasonClassified) {
            for (const item of clsList) {
              if (item.entry.matches <= 0) continue;
              if (mode === 'active' && !item.isEffectiveActive) continue;
              if (mode === 'best' && !item.isBestOverall) continue;
              const dedupeKey = mode === 'all' ? item.entry.versionId : item.entry.agentId;
              if (seen.has(dedupeKey)) continue;
              seen.add(dedupeKey);
              out.push(item);
              if (out.length >= LADDER_VISUAL_LIMIT) return out;
            }
          }
          return out;
        };
        return {
          active: mergeForMode('active'),
          best: mergeForMode('best'),
          all: mergeForMode('all'),
        };
      })()
      : selectedByMode;
  const historyAgentIds = new Set<number>();
  for (const mode of LADDER_VERSION_MODES) {
    for (const item of historySelectedByMode[mode]) historyAgentIds.add(item.entry.agentId);
  }
  const snapshots = historyAgentIds.size > 0
    ? (isSlotPage
      ? db.getRatingSnapshotsForLadders(slotSeasons.map(s => s.id), [...historyAgentIds])
      : db.getRatingSnapshotsForLadder(l.id, [...historyAgentIds]))
    : [];
  const adjacentLos = computeAdjacentLosMap(
    entries,
    pairs,
    l.status,
    {model: ratings.ratingModelForTeamMode(l.team)}
  );
  const recordOpts: ui.MatchRecordTooltipOptions = {
    series: l.team === 'byot',
    bestOf: l.bestOf,
  };
  const isArchived = l.status === 'archived';

  const formatNavItems: util.Child[] = [];
  currentLadders.forEach((other, idx) => {
    if (idx > 0) formatNavItems.push(' — ');
    const href = `/arena/ladders/${encodeURIComponent(other.slot)}/`;
    const isCurrent = other.slot === l.slot;
    const slotLabel = other.slot.toUpperCase();
    formatNavItems.push(
      <li id={other.slot}>
        <a href={href} className='subtle' aria-current={isCurrent ? 'page' : undefined}>
          {isCurrent ? <strong>{slotLabel}</strong> : slotLabel}
        </a>
      </li>
    );
  });

  let standingsPane: util.Child;

  const settlingSibling = l.status === 'upcoming'
    ? slotSeasons.find(s => s.status === 'settling')
    : undefined;
  const upcomingEmptyMsg = settlingSibling
    ? 'No entries submitted yet.'
    : `The ${l.name} ladder is upcoming — accepting initial entries before matchmaking begins.`;
  if (entries.length === 0) {
    const msg = l.status === 'upcoming'
      ? upcomingEmptyMsg
      : isArchived
        ? `The ${l.name} ladder was archived with no completed entries.`
        : `No active entries on the ${l.name} ladder yet.`;
    standingsPane = <p className='empty-state muted'>{msg}</p>;
  } else if (l.status === 'upcoming') {
    const activeEntrants = entries
      .filter(e => e.role === 'champion' || e.role === 'challenger')
      .sort((a, b) => a.submittedAt - b.submittedAt || a.versionId - b.versionId);
    standingsPane = activeEntrants.length === 0 ? (
      <p className='empty-state muted'>{upcomingEmptyMsg}</p>
    ) : (
      <util.PaginatedTable
        className='standings-table'
        head={(
          <tr>
            <th>#</th>
            <th>Agent</th>
            <th className='num'>Submitted</th>
          </tr>
        )}
        pager={{
          id: 'standings-pager',
          label: 'Entrants pagination',
          total: activeEntrants.length,
          singular: 'entrant',
          plural: 'entrants',
          manual: true,
        }}
      >
        {activeEntrants.map((e, idx) => {
          const href = resolveAgentHref(links, e.agentSlug, e.agentName, undefined, e.version);
          return (
            <tr
              data-active='true'
              className={idx >= util.TABLE_PAGE_SIZE ? 'hide' : undefined}
            >
              <td><strong>{idx + 1}</strong></td>
              <td>
                {renderAgentLink(e.agentName, href, true)}{' '}
                <code className='muted'>{e.version}</code>
              </td>
              <td className='num muted'>
                <util.Time
                  epoch={e.submittedAt}
                  format='date'
                  title={[{prefix: 'Submitted ', epoch: e.submittedAt}]}
                />
              </td>
            </tr>
          );
        })}
      </util.PaginatedTable>
    );
  } else {
    let activeCount = 0;
    const rows = classified.map(item => {
      const {
        entry: e,
        isRetired,
        isProvisional,
        isBestActive,
        isBestOverall,
        isSecondaryActive,
        isRankedPrimary,
      } = item;

      const classes: string[] = [];
      let rowTitle: string | undefined;

      if (isRetired) {
        classes.push('secondary', 'hide');
      } else {
        activeCount++;
        if (isProvisional) {
          classes.push('provisional');
          if (isSecondaryActive) classes.push('secondary');
          rowTitle = `Provisional (SE > ${RANKED_MAX_SE} Elo)`;
        } else if (isSecondaryActive) {
          classes.push('secondary');
        }
        if (activeCount > util.TABLE_PAGE_SIZE) {
          classes.push('hide');
        }
      }

      let rankCell: util.Child;
      if (isRankedPrimary) {
        const rankTitle = e.rankMin !== undefined && e.rankMax !== undefined
          ? (e.rankMin < e.rankMax
            ? `95% confidence rank range: #${e.rankMin}–#${e.rankMax}`
            : `Guaranteed #${e.rankMin} at 95% confidence`)
          : undefined;
        rankCell = <td title={rankTitle}><strong>{e.rankCurrent}</strong></td>;
      } else if (isSecondaryActive) {
        const anchorNote = e.isAnchor ? ' (1500 Elo anchor)' : '';
        rankCell = (
          <td
            className='muted'
            data-secondary-anchor={e.isAnchor ? 'true' : undefined}
            title={`Secondary active version${anchorNote}`}
          >
            —
          </td>
        );
      } else {
        rankCell = <td className='muted'>—</td>;
      }

      const href = resolveAgentHref(links, e.agentSlug, e.agentName, undefined, e.version);
      const meta = projectMeta.get(e.agentName);
      const agentCell = (
        <td>
          {renderAgentLink(e.agentName, href, isRankedPrimary)}{' '}
          <code className='muted'>{e.version}</code>
          {isBestActive && meta?.source ? (
            <>
              {' '}
              <a href={meta.source} className='subtle ext' title='Source'>
                {util.raw(util.EXT_ICON)}
              </a>
            </>
          ) : undefined}
          {isRetired ? (
            <>
              {' '}
              <span className='muted'>(retired)</span>
            </>
          ) : undefined}
        </td>
      );

      const eloRounded = Math.round(e.elo);
      const ci95 = Math.round(1.96 * e.se);
      const eloCell = e.isAnchor && e.matches > 0 ? (
        <td className='num'>
          <input
            id='anchor-elo'
            className={isRankedPrimary ? 'anchor-elo-input anchor-ranked' : 'anchor-elo-input'}
            type='number'
            inputMode='numeric'
            min={String(historyChart.MIN_ANCHOR_ELO)}
            max={String(historyChart.MAX_ANCHOR_ELO)}
            step='1'
            value={String(eloRounded)}
            aria-label='Anchor Elo'
          />{' '}
          <span className='muted'>±{ci95}</span>
        </td>
      ) : (
        <td className='num'>
          {isRankedPrimary
            ? <strong className='elo-val'>{eloRounded}</strong>
            : <span className='elo-val'>{eloRounded}</span>}{' '}
          <span className='muted'>±{ci95}</span>
        </td>
      );

      const gxeCell = <td className='num'>{e.gxe.toFixed(1)}%</td>;
      const wins = e.ww + e.wt;
      const losses = e.ll + e.tl;
      const ties = e.split;
      const wtlCell = (
        <td className='num' title={formatMatchRecordTooltip(e, recordOpts)}>
          {wins}–{ties}–{losses}
        </td>
      );

      const streak = computeStreakDisplay(e);
      const streakCell = <td className='center' title={streak.title}>{streak.node}</td>;

      const adjLos = isRankedPrimary ? adjacentLos.get(e.versionId) : undefined;
      const losCell = adjLos !== undefined
        ? <td className='num'>{(adjLos * 100).toFixed(1)}%</td>
        : <td className='num muted'>—</td>;

      return (
        <tr
          className={classes.length > 0 ? classes.join(' ') : undefined}
          data-retired={isRetired ? 'true' : undefined}
          data-active={!isRetired ? 'true' : undefined}
          data-best={isBestOverall ? 'true' : undefined}
          data-elo={String(e.elo)}
          data-se={String(e.se)}
          data-gxe={e.gxe.toFixed(1)}
          data-matches={String(e.matches)}
          data-anchor={e.isAnchor ? 'true' : undefined}
          title={rowTitle}
        >
          {rankCell}
          {agentCell}
          {eloCell}
          {gxeCell}
          {wtlCell}
          {streakCell}
          {losCell}
        </tr>
      );
    });

    const thGxe = 'Expected win percentage against active ladder field (RD 130)';
    const thWtl = wtlHeaderTitle(l);
    const thStreak = STREAK_HEADER_TITLE;
    const thLos = 'Pairwise Likelihood of Superiority over the next-ranked agent';
    standingsPane = (
      <util.PaginatedTable
        className='standings-table'
        head={(
          <tr>
            <th
              title={
                `Official rank by MAP Elo (non-provisional, SE ≤ ${RANKED_MAX_SE})`
              }
            >
              #
            </th>
            <th>Agent</th>
            <th className='num' title='MAP Elo ± 95% Confidence Interval'>Elo</th>
            <th id='th-gxe' className='num' title={thGxe}>GXE</th>
            <th className='num' title={thWtl}>W–T–L</th>
            <th className='center' title={thStreak}>Streak</th>
            <th className='num' title={thLos}>LOS</th>
          </tr>
        )}
        pager={{
          id: 'standings-pager',
          label: 'Standings pagination',
          total: activeCount,
          singular: 'entry',
          plural: 'entries',
          manual: true,
        }}
      >
        {rows}
      </util.PaginatedTable>
    );
  }

  const archive = arena.resolveLadderArchive(publicDir, l);
  const showArchive = Boolean(arena.isLadderPublic(l) && archive);
  const isUpcoming = l.status === 'upcoming';

  let ladderBottomNote: util.Child;
  if (showArchive && archive) {
    ladderBottomNote = (
      <p className='battle-note muted'>
        Data:{' '}
        <a href={archive.href}>
          <code>{archive.name}</code>
        </a>
      </p>
    );
  }

  const isLadderLive = isLadderLiveMatch(l, liveMatch);
  const canBeLive = l.status === 'active' || l.status === 'settling';
  const ladderLiveNote: util.Child = canBeLive ? (
    <p
      id='ladder-live'
      data-ladder-id={l.id}
      className={isLadderLive && liveMatch ? 'ladder-live' : 'ladder-live hide'}
    >
      {isLadderLive && liveMatch ? (
        <>
          <a href='/arena/battles/' className='live-pill'>{'\u25cf'} LIVE</a>{' '}
          <a href='/arena/battles/' className='subtle'>
            {liveMatch.p1.name} vs. {liveMatch.p2.name}
          </a>
        </>
      ) : undefined}
    </p>
  ) : undefined;

  let ladderStatusNote: util.Child;
  if (l.status === 'settling') {
    const settlingEta = arena.projectArenaSettlingEtas(db, {
      targetLadderIds: new Set([l.id]),
      nowSeconds: nowSec,
      preloaded: new Map([[l.id, {entries, pairs}]]),
    }).get(l.id);
    const upcomingSibling = slotSeasons.find(s => s.status === 'upcoming');
    const provisionalCount = settlingEta?.provisionalCount ?? entries.filter(
      e => (e.role === 'champion' || e.role === 'challenger') && !isEntryRanked(e)
    ).length;
    const isSettled = provisionalCount === 0;
    const provisionalText =
      `${provisionalCount} provisional ${provisionalCount === 1 ? 'entry' : 'entries'} remaining`;
    const matchCount = settlingEta?.matchesRemaining ?? 0;
    const matchesText = `~${matchCount} ${matchCount === 1 ? 'match' : 'matches'}`;
    ladderStatusNote = isSettled ? (
      <p className='ladder-status muted'>
        <strong>Settled</strong> — all entries ranked · awaiting archive
        {upcomingSibling && (
          <>
            {' · next: '}
            <a
              href={arena.ladderHref(upcomingSibling)}
              data-season-id={upcomingSibling.id}
              data-season-status={upcomingSibling.status}
            >
              {upcomingSibling.name}
            </a>
          </>
        )}
      </p>
    ) : (
      <p className='ladder-status muted'>
        <strong>Settling</strong> — {provisionalText}
        {settlingEta?.estimatedAt !== undefined ? (
          <>
            {' · est. settled '}
            <util.Time epoch={settlingEta.estimatedAt} format='date' />
            {matchCount > 0 && <> ({matchesText})</>}
          </>
        ) : matchCount > 0 ? (
          <> ({matchesText} remaining)</>
        ) : undefined}
        {upcomingSibling && (
          <>
            {' · next: '}
            <a
              href={arena.ladderHref(upcomingSibling)}
              data-season-id={upcomingSibling.id}
              data-season-status={upcomingSibling.status}
            >
              {upcomingSibling.name}
            </a>
          </>
        )}
      </p>
    );
  } else if (l.status === 'archived') {
    const bounds = db.getMatchBoundsForLadder(l.id);
    if (bounds) {
      ladderStatusNote = (
        <p className='ladder-status muted'>
          <strong>Archived</strong> —{' '}
          {bounds.firstAt === bounds.lastAt ? (
            <util.Time epoch={bounds.firstAt} format='date' />
          ) : (
            <>
              <util.Time epoch={bounds.firstAt} format='date' />
              {' \u2013 '}
              <util.Time epoch={bounds.lastAt} format='date' />
            </>
          )}
        </p>
      );
    } else if (l.archivedAt !== undefined) {
      ladderStatusNote = (
        <p className='ladder-status muted'>
          <strong>Archived</strong> — <util.Time epoch={l.archivedAt} format='date' />
        </p>
      );
    } else {
      ladderStatusNote = (
        <p className='ladder-status muted'>
          <strong>Archived</strong>
        </p>
      );
    }
  } else if (l.status === 'upcoming') {
    const activeUpcoming = entries.filter(
      e => e.role === 'champion' || e.role === 'challenger'
    );
    const distinctUpcoming = new Set(activeUpcoming.map(e => e.agentId)).size;
    const readiness = distinctUpcoming >= l.min
      ? `${distinctUpcoming} entrants ready`
      : 'accepting entries';
    if (settlingSibling) {
      const siblingEta = arena.projectArenaSettlingEtas(db, {
        targetLadderIds: new Set([settlingSibling.id]),
        nowSeconds: nowSec,
      }).get(settlingSibling.id);
      const siblingSettled = isLadderSettledWithEta(db, settlingSibling, siblingEta);
      ladderStatusNote = (
        <p className='ladder-status muted'>
          <strong>Upcoming</strong> — {readiness}
          {siblingSettled ? (
            <>
              {' · awaiting archive of '}
              <a
                href={arena.ladderHref(settlingSibling)}
                data-season-id={settlingSibling.id}
                data-season-status={settlingSibling.status}
              >
                {settlingSibling.name}
              </a>
            </>
          ) : (
            <>
              {' · expected to open after '}
              <a
                href={arena.ladderHref(settlingSibling)}
                data-season-id={settlingSibling.id}
                data-season-status={settlingSibling.status}
              >
                {settlingSibling.name}
              </a>
              {' settles'}
              {siblingEta?.estimatedAt !== undefined && (
                <>
                  {' (est. '}
                  <util.Time epoch={siblingEta.estimatedAt} format='date' />
                  {')'}
                </>
              )}
            </>
          )}
        </p>
      );
    } else if (activeUpcoming.length > 0) {
      ladderStatusNote = (
        <p className='ladder-status muted'>
          <strong>Upcoming</strong> — {readiness}
        </p>
      );
    }
  }

  const historySeasons = isSlotPage ? slotSeasons : undefined;
  const historyByMode = {
    active: renderHistorySection(
      l, historySelectedByMode.active, snapshots, nowSec, 'active', historySeasons
    ),
    best: renderHistorySection(
      l, historySelectedByMode.best, snapshots, nowSec, 'best', historySeasons
    ),
    all: renderHistorySection(
      l, historySelectedByMode.all, snapshots, nowSec, 'all', historySeasons
    ),
  };
  const pairMap = new Map<string, db.PairAggregateRow>();
  for (const p of pairs) {
    pairMap.set(`${p.lowVersionId}:${p.highVersionId}`, p);
  }
  const matchupsByMode = {
    active: renderMatchupsSection(selectedByMode.active, pairMap, links, recordOpts),
    best: renderMatchupsSection(selectedByMode.best, pairMap, links, recordOpts),
    all: renderMatchupsSection(selectedByMode.all, pairMap, links, recordOpts),
  };

  const hasAnchor = !isUpcoming && entries.some(e => e.isAnchor && e.matches > 0);
  const psRefs: historyChart.PsLadderReference[] = hasAnchor
    ? db.getPsLadders(l.id).map(row => ({
      rank: row.rank,
      format: row.format,
      elo: row.elo,
      rpr: row.rpr,
      gxe: row.gxe,
      username: row.username,
      fetchedAt: row.fetchedAt,
    }))
    : [];
  const historyPayload = hasAnchor
    ? {
      psRefs: psRefs.length > 0 ? psRefs : undefined,
      history: {
        active: historyByMode.active.spec,
        best: historyByMode.best.spec,
        all: historyByMode.all.spec,
      },
    }
    : undefined;

  const ladderContent = String(
    <>
      <nav aria-label='Format'>
        <ul>
          {formatNavItems}
        </ul>
      </nav>
      <div
        id='season-picker'
        className={multiSeason ? 'season-bar' : 'season-bar hide'}
      >
        <label htmlFor='season-select' className='muted'>Ruleset</label>
        <select
          id='season-select'
          className='min-select'
          aria-label='Ruleset'
          data-slot={l.slot}
        >
          {slotSeasons.map(s => (
            <option
              value={arena.ladderHref(s)}
              data-ladder-id={s.id}
              data-status={s.status}
              selected={s.id === l.id}
            >
              {s.name}
            </option>
          ))}
        </select>
      </div>
      <nav className={`subnav${isUpcoming ? ' hide' : ''}`} aria-label='Version filter'>
        <ul>
          <li>
            <input type='radio' name='versions' id='ver-active' value='active' checked />
            <label htmlFor='ver-active'>Active</label>
          </li>
          {' — '}
          <li>
            <input type='radio' name='versions' id='ver-best' value='best' />
            <label htmlFor='ver-best'>Best</label>
          </li>
          {' — '}
          <li>
            <input type='radio' name='versions' id='ver-all' value='all' />
            <label htmlFor='ver-all'>All</label>
          </li>
        </ul>
      </nav>
      {ladderStatusNote}
      <section id='standings'>
        {(ladderLiveNote || !isUpcoming) && (
          <div className='ladder-bar'>
            {ladderLiveNote}
            {!isUpcoming && (
              <p className='ladder-battles'>
                <a
                  href={`/arena/battles/?ladder=${encodeURIComponent(l.id)}#history`}
                  className='subtle'
                >
                  Battles →
                </a>
              </p>
            )}
          </div>
        )}
        {standingsPane}
      </section>
      {l.status === 'active' || l.status === 'settling'
        ? matchmaking.renderLadderSection(
          arena.buildMatchmakingSnapshot(db, {
            scheduler,
            ladders: [l],
            includeAging: false,
            preloaded: new Map([[l.id, {entries, pairs}]]),
            resolveHref: (slug, name, _ladder, version) =>
              resolveAgentHref(links, slug, name, undefined, version),
          }),
          l.id
        )
        : undefined}
      {!isUpcoming
        ? stats.renderLadderSection(
          stats.computeLadder({
            db,
            ladder: l,
            entries,
            pairs,
            slotLadders: isSlotPage ? slotSeasons : undefined,
            resolveHref: (slug, name, _ladder, version) =>
              resolveAgentHref(links, slug, name, undefined, version),
            nowSeconds: nowSec,
          })
        )
        : undefined}
      <section
        id='history'
        className={historyByMode.active.isEmpty || isUpcoming ? 'hide' : undefined}
      >
        <h2><a href='#history' className='subtle'>History</a></h2>
        {LADDER_VERSION_MODES.map(m => (
          <div
            className={m === 'active' ? 'ver-pane' : 'ver-pane hide'}
            data-mode={m}
            data-empty={historyByMode[m].isEmpty ? 'true' : undefined}
          >
            {historyByMode[m].node}
          </div>
        ))}
      </section>
      <section
        id='matchups'
        className={matchupsByMode.active.isEmpty || isUpcoming ? 'hide' : undefined}
      >
        <h2><a href='#matchups' className='subtle'>Matchups</a></h2>
        {LADDER_VERSION_MODES.map(m => (
          <div
            className={m === 'active' ? 'ver-pane' : 'ver-pane hide'}
            data-mode={m}
            data-empty={matchupsByMode[m].isEmpty ? 'true' : undefined}
          >
            {matchupsByMode[m].node}
          </div>
        ))}
      </section>
      {ladderBottomNote}
      {hasAnchor && (
        <div
          id='anchor-elo-menu'
          className='anchor-elo-menu hide'
          role='listbox'
          aria-label='Anchor Elo presets'
        >
          <button
            type='button'
            className='anchor-preset active'
            role='option'
            aria-selected='true'
            data-anchor-preset={String(historyChart.ARENA_ANCHOR_ELO)}
            data-anchor-mode='arena'
          >
            <span>Arena</span>
            <span className='num muted'>{historyChart.ARENA_ANCHOR_ELO}</span>
          </button>
          {psRefs.map(ref => (
            <button
              type='button'
              className='anchor-preset'
              role='option'
              aria-selected='false'
              data-anchor-preset={String(Math.round(ref.elo))}
              data-anchor-rank={String(ref.rank)}
              title={
                `Pokémon Showdown ${ref.format} #${ref.rank} human: ${ref.username} ` +
                `(${ref.gxe.toFixed(1)}% GXE` +
                `${ref.fetchedAt ? `, ${fmt.formatUtcDate(ref.fetchedAt)}` : ''})`
              }
            >
              <span>PS #{ref.rank}</span>
              <span className='num muted'>{Math.round(ref.elo)}</span>
            </button>
          ))}
        </div>
      )}
      {historyPayload && (
        <script id='ladder-history-data' type='application/json'>
          {util.raw(util.safeJson(historyPayload))}
        </script>
      )}
      {renderClientScript('client-ladder')}
    </>
  );

  const liveTournament = db.getRunningTournament();
  const ladderHeader = build.injectLiveBanner(
    build.header(<a href='/arena/' className='subtle'>Ladders</a>),
    liveTournament,
    restarting
  );
  const fullLadderName = arena.formatLadderFullName(l);
  const headScript = urlKey === l.slot && multiSeason
    ? buildSeasonRedirectScript(l.slot, l.id, slotSeasons)
    : undefined;
  return renderer.render({
    id: 'leaderboard',
    title: `Arena — ${fullLadderName} | pkmn.ai`,
    description: describeLadder(l, entries, classified),
    header: ladderHeader,
    path: `/arena/ladders/${urlKey}/`,
    style: ARENA_STYLE,
    headScript,
    content: ladderContent,
  });
}

