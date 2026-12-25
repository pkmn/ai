import {AVATARS_DIR} from '../../db';
import type * as db from '../../db';
import * as fmt from '../../static/ui/format';
import * as util from '../../static/util';
import * as arena from '../arena';
import * as ratings from '../ratings';
import * as arenaStats from '../stats';
import * as render from '../ui';

import {
  AgentProfileComparePayload,
  CompareMatchRecord,
  CompareSharedOpponent,
  EMPTY_REIGN_STATS,
  LadderLink,
  LadderProfileClientData,
  VersionDynamicStats,
  buildAllVersionsDynamicStats,
  buildReignRowsHtml,
  buildVersionDynamicStats,
  compareProfileEntries,
  mergeReignStats,
  projectionKey,
} from './stats';
import {
  SeasonMeta,
  renderHeadToHeadPane,
  renderRecentMatchesPane,
  renderVersionsPane,
} from './views';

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

export function computeLadderKeys(ladders: db.LadderRow[]): string[] {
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
  const logoHref = render.resolveAgentLogo(agent, avatarsDir)?.href;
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

export interface LadderProfileBundle {
  ladderKey: string;
  clientData: LadderProfileClientData;
  versionsPane: util.Html;
  matchupsPane: util.Html;
  matchesPane: util.Html;
  matchupsEmpty: boolean;
  agentLinks: Record<string, string>;
  latestEntry?: db.AgentLadderProfileEntry;
}

export function computeActiveProjections(opts: {
  db: db.Database;
  ladder: db.LadderRow;
  agentEntries: readonly db.AgentLadderProfileEntry[];
  allEntries: db.LeaderboardEntryView[];
  loadAllPairs: () => db.PairAggregateRow[];
  params?: ratings.RatingModelParams;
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

interface OpponentOption {
  slug: string;
  name: string;
  count: number;
}

function hydratePairVersionIds(
  database: db.Database,
  allEntries: readonly db.LeaderboardEntryView[],
  pairs: readonly db.PairAggregateRow[],
  agentId: number,
  oppMap: Map<string, OpponentOption>,
  oppEntryByAgent?: Map<number, db.LeaderboardEntryView>
): Map<number, db.LadderVersionIdentity> {
  const verById = new Map<number, db.LadderVersionIdentity>();
  for (const e of allEntries) {
    verById.set(e.versionId, {
      versionId: e.versionId,
      version: e.version,
      agentId: e.agentId,
      agentSlug: e.agentSlug,
      agentName: e.agentName,
    });
    if (e.agentId !== agentId) {
      if (oppEntryByAgent && !oppEntryByAgent.has(e.agentId)) {
        oppEntryByAgent.set(e.agentId, e);
      }
      if (!oppMap.has(e.agentSlug)) {
        oppMap.set(e.agentSlug, {slug: e.agentSlug, name: e.agentName, count: 0});
      }
    }
  }
  const missingVerIds = new Set<number>();
  for (const p of pairs) {
    if (!verById.has(p.lowVersionId)) missingVerIds.add(p.lowVersionId);
    if (!verById.has(p.highVersionId)) missingVerIds.add(p.highVersionId);
  }
  if (missingVerIds.size > 0) {
    for (const v of database.getVersionIdentitiesByIds([...missingVerIds])) {
      verById.set(v.versionId, v);
    }
  }
  return verById;
}

function accumulateOpponentCounts(
  pairs: readonly db.PairAggregateRow[],
  verById: ReadonlyMap<number, db.LadderVersionIdentity>,
  agentId: number,
  oppCounts: Record<string, Record<string, number>>,
  oppMap: Map<string, OpponentOption>,
  onOpponentPair?: (
    pair: db.PairAggregateRow,
    isLow: boolean,
    oppEntry: db.LadderVersionIdentity,
    count: number
  ) => void
) {
  for (const p of pairs) {
    const count = p.ww + p.wt + p.split + p.tl + p.ll;
    if (count <= 0) continue;
    const low = verById.get(p.lowVersionId);
    const high = verById.get(p.highVersionId);
    if (!low || !high) continue;
    if (low.agentId === agentId && high.agentId === agentId) {
      oppCounts.all.all += count;
      const lowBucket = oppCounts[low.version] ?? (oppCounts[low.version] = {all: 0});
      lowBucket.all += count;
      if (high.version !== low.version) {
        const highBucket = oppCounts[high.version] ?? (oppCounts[high.version] = {all: 0});
        highBucket.all += count;
      }
      continue;
    }
    const isLow = low.agentId === agentId;
    const ourEntry = isLow ? low : (high.agentId === agentId ? high : undefined);
    const oppEntry = isLow ? high : (high.agentId === agentId ? low : undefined);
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
    onOpponentPair?.(p, isLow, oppEntry, count);
  }
}

function renderOpponentOptions(
  oppMap: ReadonlyMap<string, OpponentOption>,
  totalCount: number
) {
  const sortedOpps = [...oppMap.values()].sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name)
  );
  return (
    <>
      <option value='all' selected={true}>All ({totalCount})</option>
      {sortedOpps.map(o => (
        <option value={o.slug}>{o.name} ({o.count})</option>
      ))}
    </>
  );
}

export function buildLadderProfileBundle(opts: {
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
    model: ratings.ratingModelForTeamMode(l.team),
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

  const oppMap = new Map<string, OpponentOption>();
  const verById = hydratePairVersionIds(db, allEntries, pairs, agent.id, oppMap);

  const oppCounts: Record<string, Record<string, number>> = {
    all: {all: 0},
  };
  for (const e of agentEntries) {
    oppCounts[e.version] = {all: 0};
  }
  accumulateOpponentCounts(pairs, verById, agent.id, oppCounts, oppMap);

  const oppOptNodes = renderOpponentOptions(oppMap, oppCounts.all.all);

  const ladderLink: LadderLink = {
    href: arena.ladderHref(l),
    name: l.name,
    team: l.team,
    bestOf: l.bestOf,
  };
  const ladderHash = arena.ladderKey(l).toLowerCase();
  const ladderLinks: render.AgentLinkContext = {...links, ladderHash};
  const resolveHref = (
    slug: string,
    name: string,
    _ladder?: db.LadderRow,
    version?: string
  ) => render.resolveAgentHref(ladderLinks, slug, name, undefined, version);

  const ratingModel = ratings.ratingModelForTeamMode(l.team);
  let cachedLadderParams: ratings.RatingModelParams | undefined;
  const getLadderParams = () =>
    (cachedLadderParams ??= ratings.estimateIndexedParams(
      allEntries,
      loadAllPairs(),
      {model: ratingModel}
    ));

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
    all: buildReignRowsHtml(familyStats ?? EMPTY_REIGN_STATS, nowSec),
  };

  for (const e of agentEntries) {
    vstats[e.version] = buildVersionDynamicStats(
      e,
      adjacentLos,
      ladderLink,
      projections.get(projectionKey(e.ladderId, e.versionId))
    );
    reign[e.version] = buildReignRowsHtml(e, nowSec);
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
    ladder: l,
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
    ladder: l,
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

export function buildSlotProfileBundle(opts: {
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
        team: s.team,
        bestOf: s.bestOf,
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
      model: ratings.ratingModelForTeamMode(primarySeason.ladder.team),
    }
  );

  const mergedFamilyStats = mergeAgentLadderStatsAcrossSeasons(
    agent.id,
    perSeasonData.map(s => s.familyStats)
  );

  const oppMap = new Map<string, OpponentOption>();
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
    const oppEntryByAgent = new Map<number, db.LeaderboardEntryView>();
    const verById = hydratePairVersionIds(
      db,
      s.allEntries,
      s.pairs,
      agent.id,
      oppMap,
      oppEntryByAgent
    );

    // Sort pairs newest-version-first within each season so cross-ruleset H2H metadata (version,
    // Elo, streak) deterministically reflects the latest matchup rather than SQLite scan order.
    const sortedPairs = [...s.pairs].sort(
      (a, b) =>
        Math.max(b.lowVersionId, b.highVersionId) - Math.max(a.lowVersionId, a.highVersionId) ||
        Math.min(b.lowVersionId, b.highVersionId) - Math.min(a.lowVersionId, a.highVersionId)
    );
    accumulateOpponentCounts(
      sortedPairs,
      verById,
      agent.id,
      oppCounts,
      oppMap,
      (p, isLow, oppEntry, count) => {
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
    );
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

  const oppOptNodes = renderOpponentOptions(oppMap, oppCounts.all.all);

  const allSeriesSeasons = seasons.every(s => s.team === 'byot');
  const anySeriesSeason = seasons.some(s => s.team === 'byot');
  const slotRecordOpts: render.MatchRecordTooltipOptions | undefined = anySeriesSeason
    ? {series: true, bestOf: allSeriesSeasons ? primaryLadder.bestOf : undefined}
    : undefined;
  const slotWtlHeader = allSeriesSeasons
    ? render.wtlHeaderTitle(primaryLadder)
    : anySeriesSeason
      ? 'Match Wins – Ties – Losses'
      : render.WTL_HEADER_TITLE;

  const ladderLink: LadderLink = {
    href: `/arena/ladders/${encodeURIComponent(slot)}/`,
    name: primaryLadder.name,
    ...(anySeriesSeason
      ? {team: 'byot' as const, bestOf: allSeriesSeasons ? primaryLadder.bestOf : undefined}
      : {}),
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
    all: buildReignRowsHtml(mergedFamilyStats ?? EMPTY_REIGN_STATS, nowSec),
  };

  for (const [ver, list] of uniqueVersions) {
    const latest = list[0];
    const totals: render.MatchRecordCounts = {ww: 0, wt: 0, split: 0, tl: 0, ll: 0};
    for (const e of list) {
      totals.ww += e.ww;
      totals.wt += e.wt;
      totals.split += e.split;
      totals.tl += e.tl;
      totals.ll += e.ll;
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
        <span title={render.formatMatchRecordTooltip(totals, slotRecordOpts)}>
          {totalW}–{totalT}–{totalL}
        </span>
      ),
    };
    reign[ver] = buildReignRowsHtml(mergeReignStats(list), nowSec);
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
    ladder: primaryLadder,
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
              title={slotWtlHeader}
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
              <td
                className='num'
                data-val={wins}
                title={render.formatMatchRecordTooltip(o, slotRecordOpts)}
              >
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
  const solved = ratings.solveIndexedRatings(allEntries, allPairsList, {
    model: ratings.ratingModelForTeamMode(l.team),
  });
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

