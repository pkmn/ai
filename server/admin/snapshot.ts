import type * as db from '../../db';
import * as util from '../../static/util';
import * as arena from '../arena';
import type {AgentDiscordMember} from '../discord';
import * as ratings from '../ratings';
import * as system from '../system';
import type * as wiki from '../wiki';

import type {RegistrationIssuesSnapshot} from './monitor';

export interface AdminSystemSnapshot {
  vps: system.VpsSystemInfo;
  arena?: system.ArenaSystemInfo;
  lastHeartbeatAt?: number;
}

export type AdminLiveBattle = Omit<arena.LiveMatch, 'viewer'>;

export interface RunnerHealth {
  status: 'online' | 'stale' | 'idle';
  lastContactAt?: number;
  liveMatch?: {
    ladderId: string;
    p1: string;
    p2: string;
  };
}

export interface AdminLadderMatchmaking {
  activeCount: number;
  hasResidency: boolean;
  hotCount: number;
  coldCount: number;
  unavailableAgents: Array<{name: string; version: string}>;
  wait: number;
  maxWait: number;
  aging: number;
  starved: boolean;
  isNextGlobal: boolean;
  next?: {
    p1: {name: string; version: string; href?: string};
    p2: {name: string; version: string; href?: string};
    breakdown: ratings.MatchPickBreakdown;
  };
}

export interface AdminLadderEntrantWeight {
  versionId: number;
  name: string;
  version: string;
  elo: number;
  se: number;
  matches: number;
  href?: string;
  matchmakingWeight?: number;
  unavailable?: boolean;
}

export interface AdminLadderItem {
  ladder: db.LadderRow;
  summary: db.LadderAdminSummary;
  slotP1?: ratings.SlotP1Stats;
  matchmaking?: AdminLadderMatchmaking;
  entrants?: AdminLadderEntrantWeight[];
  settled?: boolean;
  pausedByWeight?: boolean;
}

export interface AdminPoolProgress {
  ladderId: string;
  ladderName: string;
  required: number;
  saved: number;
  pending: number;
  active: number;
  wipeable: boolean;
}

export interface AdminAgentItem {
  agent: db.AgentRow;
  developers: db.DeveloperRow[];
  discordRoleMembers: AgentDiscordMember[];
  qualifiedLadders: db.LadderSlot[];
  submissionStatus: db.SubmissionStatus;
  ladderStatuses: db.LadderSubmissionStatus[];
  pools: AdminPoolProgress[];
  tournaments: db.AgentTournamentEntryView[];
  entries: db.AdminEntryView[];
  versions: db.VersionHistoryView[];
}

export interface AdminPendingItem {
  versionId: number;
  agentSlug: string;
  agentName: string;
  version: string;
  package: db.PackageFormat;
  ladders: string[];
  tournaments: string[];
  submittedAt: number;
}

export interface AdminRunningSmoke {
  versionId: number;
  agentSlug: string;
  agentName: string;
  version: string;
  package?: db.PackageFormat;
  ladders: string[];
  tournaments: string[];
  submittedAt?: number;
  format: string;
  targetName: string;
  phase?: arena.LivePhase;
  turn: number;
  p1: {bankSeconds: number};
  p2: {bankSeconds: number};
  peakRam?: number;
  startedAt: number;
  updatedAt: number;
}

export interface AdminSnapshot {
  generatedAt: number;
  admin: string;
  system: AdminSystemSnapshot;
  health: {
    runner: RunnerHealth;
    runningSmokeTests: AdminRunningSmoke[];
    pendingSubmissions: AdminPendingItem[];
    stagedCount: number;
    unsentDmCount: number;
    discordMemberCount: number;
    smokeCadence: db.SmokeCadence;
  };
  liveBattle?: AdminLiveBattle;
  liveUpdatedAt?: number;
  ladderWeights: Record<string, number>;
  ladders: AdminLadderItem[];
  matches24h: number;
  totalMatches: number;
  slotP1?: ratings.SlotP1Stats;
  submissions: db.SubmissionAdminSummary;
  registrations: RegistrationIssuesSnapshot;
  agents: AdminAgentItem[];
  totalAgents: number;
  wipeableVersionIds: number[];
  wikiEdits: wiki.RecentEdit[];
  totalWikiEdits: number;
}

export function computeRunnerHealth(
  arenaHandle: arena.Handle | undefined,
  now: number
): RunnerHealth {
  if (!arenaHandle) return {status: 'idle'};
  const state = arenaHandle.getState();
  const live = state.stale ? undefined : state.live;
  const liveMatch = live
    ? {
      ladderId: live.ladderId,
      p1: `${live.p1.name} ${live.p1.version}`,
      p2: `${live.p2.name} ${live.p2.version}`,
    }
    : undefined;
  if (state.watchdogTriggered || state.stale) {
    return {status: 'stale', lastContactAt: state.lastContactAt, liveMatch};
  }
  if (state.lastContactAt !== undefined) {
    const staleByAge = now - state.lastContactAt > 15 * 60;
    return {
      status: staleByAge ? 'stale' : 'online',
      lastContactAt: state.lastContactAt,
      liveMatch,
    };
  }
  return {status: liveMatch ? 'online' : 'idle', liveMatch};
}

export function extractAdminLiveBattle(
  arenaHandle?: arena.Handle,
  now?: number
): {liveBattle?: AdminLiveBattle; liveUpdatedAt?: number} {
  const state = arenaHandle?.getState();
  if (!state?.live || state.stale) return {};
  const live = {...state.live};
  delete live.viewer;
  return {
    liveBattle: live,
    liveUpdatedAt: state.liveUpdatedAt ?? state.lastHeartbeatAt ?? now,
  };
}

export function buildAdminAgentsPage(
  database: db.Database,
  now = Math.floor(Date.now() / 1000),
  limit = util.TABLE_PAGE_SIZE,
  offset = 0,
  currentLadders = database.getCurrentLadders(),
  discordRoleMembersByAgent?: ReadonlyMap<number, AgentDiscordMember[]>
): {agents: AdminAgentItem[]; total: number} {
  const {agents: pageAgents, total} = database.getAgentsPage(limit, offset);
  const devsByAgent = database.getDevelopersByAgent();
  const laddersByAgent = database.getAgentLaddersByAgent();
  const entriesByAgent = database.getAdminEntriesByAgent();
  const poolsByAgent = database.getTeamPoolCountsByAgent();
  const wipeablePoolsByAgent = database.getWipeableSavedPools();
  const tourneysByAgent = database.getTournamentEntrantsByAgent();
  const poolLadders = currentLadders.filter(l => l.team === 'pools' && l.teams);

  const agents: AdminAgentItem[] = pageAgents.map(agent => {
    const agentPools = poolsByAgent.get(agent.id);
    const wipeablePools = wipeablePoolsByAgent.get(agent.id);
    const pools: AdminPoolProgress[] = [];
    for (const pl of poolLadders) {
      const counts = agentPools?.get(pl.id);
      if (counts && (counts.saved > 0 || counts.pending > 0 || counts.active > 0)) {
        pools.push({
          ladderId: pl.id,
          ladderName: arena.formatLadderFullName(pl),
          required: pl.teams!,
          saved: counts.saved,
          pending: counts.pending,
          active: counts.active,
          wipeable: wipeablePools?.has(pl.id) ?? false,
        });
      }
    }
    const {summary: submissionStatus, ladders: ladderStatuses} =
      database.evaluateLadderEligibility(agent.id, now);
    return {
      agent,
      developers: devsByAgent.get(agent.id) ?? [],
      discordRoleMembers: discordRoleMembersByAgent?.get(agent.id) ?? [],
      qualifiedLadders: laddersByAgent.get(agent.id) ?? [],
      submissionStatus,
      ladderStatuses,
      pools,
      tournaments: tourneysByAgent.get(agent.id) ?? [],
      entries: entriesByAgent.get(agent.id) ?? [],
      versions: database.getVersionsForAgent(agent.id),
    };
  });

  return {agents, total};
}

export function collectSmokeQueue(
  database: db.Database,
  arenaHandle?: arena.Handle
): {
  pendingSubmissions: AdminPendingItem[];
  runningSmokeTests: AdminRunningSmoke[];
  queuedCount: number;
} {
  const pendingSubmissions: AdminPendingItem[] = database
    .getPendingSubmissions({includeTeams: false})
    .map(p => ({
      versionId: p.versionId,
      agentSlug: p.agentSlug,
      agentName: p.agentName,
      version: p.version,
      package: p.package,
      ladders: p.ladders,
      tournaments: p.tournaments,
      submittedAt: p.submittedAt,
    }));
  const pendingById = new Map(pendingSubmissions.map(p => [p.versionId, p]));
  const runningIds = new Set<number>();
  const runningSmokeTests: AdminRunningSmoke[] = (arenaHandle?.getLiveDiagnostics() ?? []).map(
    d => {
      runningIds.add(d.versionId);
      const pending = pendingById.get(d.versionId);
      const ver = pending ? undefined : database.getVersionById(d.versionId);
      const pkg = pending?.package ?? ver?.package;
      const submittedAt = pending?.submittedAt ?? ver?.submittedAt;
      const maxRam = Math.max(d.p1.peakRam ?? 0, d.p2.peakRam ?? 0);
      return {
        versionId: d.versionId,
        agentSlug: d.agentSlug,
        agentName: d.agentName,
        version: d.version,
        ...(pkg ? {package: pkg} : {}),
        ladders: pending?.ladders ?? ver?.ladders ?? [],
        tournaments: pending?.tournaments ?? ver?.tournaments ?? [],
        ...(submittedAt !== undefined ? {submittedAt} : {}),
        format: d.format,
        targetName: d.targetName,
        ...(d.phase ? {phase: d.phase} : {}),
        turn: d.turn,
        p1: {bankSeconds: d.p1.bankSeconds},
        p2: {bankSeconds: d.p2.bankSeconds},
        ...(maxRam > 0 ? {peakRam: Math.round(maxRam)} : {}),
        startedAt: d.startedAt,
        updatedAt: d.updatedAt,
      };
    }
  );
  const queuedCount = pendingSubmissions.filter(p => !runningIds.has(p.versionId)).length;
  return {pendingSubmissions, runningSmokeTests, queuedCount};
}

export function enrichArenaAuditNames(
  arenaSys: system.ArenaSystemInfo | undefined,
  database: db.Database
): system.ArenaSystemInfo | undefined {
  if (!arenaSys?.audit?.flags.length) return arenaSys;
  return {
    ...arenaSys,
    audit: {
      ...arenaSys.audit,
      flags: arenaSys.audit.flags.map(flag => {
        const name = database.getAgentBySlug(flag.slug)?.name ?? flag.name;
        return name ? {...flag, name} : flag;
      }),
    },
  };
}

export function mergeVpsBackupGcs(
  vps: system.VpsSystemInfo,
  arenaVpsBackup?: system.RemoteBackupStatus
): system.VpsSystemInfo {
  if (!arenaVpsBackup) return vps;
  return {
    ...vps,
    backups: {
      ...vps.backups,
      ...(arenaVpsBackup.lastArchiveUploadAt !== undefined
        ? {lastArchiveUploadAt: arenaVpsBackup.lastArchiveUploadAt}
        : {}),
      ...(arenaVpsBackup.archiveError ? {archiveError: arenaVpsBackup.archiveError} : {}),
      ...(arenaVpsBackup.archiveError && arenaVpsBackup.archiveErrorAt !== undefined
        ? {archiveErrorAt: arenaVpsBackup.archiveErrorAt}
        : {}),
    },
  };
}

export function collectAdminLadders(
  database: db.Database,
  arenaHandle: arena.Handle | undefined,
  now: number
): {
  currentLadders: db.LadderRow[];
  ladders: AdminLadderItem[];
  ladderWeights: Record<string, number>;
  matches24h: number;
  totalMatches: number;
  slotP1?: ratings.SlotP1Stats;
} {
  const currentLadders = database.getCurrentLadders();
  const settlingLadders = database.getPlayableLadders().filter(l => l.status === 'settling');
  const slotOrder: Record<db.LadderSlot, number> = {rby: 0, adv: 1, sv: 2, rand: 3, vgc: 4};
  const statusOrder: Record<db.LadderStatus, number> = {
    active: 0,
    settling: 1,
    upcoming: 2,
    archived: 3,
  };
  const visibleLadders = [...currentLadders, ...settlingLadders].sort(
    (a, b) =>
      (slotOrder[a.slot] ?? 99) - (slotOrder[b.slot] ?? 99) ||
      statusOrder[a.status] - statusOrder[b.status] ||
      b.createdAt - a.createdAt ||
      a.id.localeCompare(b.id)
  );
  const ladderSummaries = database.getLadderAdminSummaries(now);
  const arenaState = arenaHandle?.getState();
  const ladderWeights = database.getLadderWeights();
  const mmSnap = arena.buildMatchmakingSnapshot(database, {
    scheduler: arenaState && !arenaState.stale ? arenaState.scheduler : undefined,
    ladders: visibleLadders,
    resolveHref: (slug, _name, ladder, version) =>
      `/projects/${encodeURIComponent(slug)}/` +
      (version ? `?v=${encodeURIComponent(version)}` : '') +
      `#${encodeURIComponent(arena.ladderKey(ladder).toLowerCase())}`,
  });
  const mmByLadder = new Map(mmSnap.ladders.map(l => [l.id, l]));
  let slotP1Matches = 0;
  let slotP1Games = 0;
  let slotP1Score = 0;
  let slotP1Wl = 0;
  let slotP1Lw = 0;
  const ladders: AdminLadderItem[] = visibleLadders.map(ladder => {
    const ml = mmByLadder.get(ladder.id);
    const tp = ml?.topPair;
    const mm: AdminLadderMatchmaking | undefined = ml ? {
      activeCount: ml.activeCount,
      hasResidency: mmSnap.hasResidency,
      hotCount: ml.residency.hotCount,
      coldCount: ml.residency.coldCount,
      unavailableAgents: ml.residency.unavailableAgents,
      wait: ml.aging.wait,
      maxWait: ml.aging.maxWait,
      aging: ml.aging.multiplier,
      starved: ml.aging.starved,
      isNextGlobal: mmSnap.nextGlobalLadderId === ladder.id,
      ...(tp ? {
        next: {
          p1: {
            name: ml.agents[tp.agentI].name,
            version: ml.agents[tp.agentI].version,
            ...(ml.agents[tp.agentI].href ? {href: ml.agents[tp.agentI].href} : {}),
          },
          p2: {
            name: ml.agents[tp.agentJ].name,
            version: ml.agents[tp.agentJ].version,
            ...(ml.agents[tp.agentJ].href ? {href: ml.agents[tp.agentJ].href} : {}),
          },
          breakdown: tp.breakdown,
        },
      } : {}),
    } : undefined;
    const entrants: AdminLadderEntrantWeight[] | undefined = ml
      ? ml.agents
        .filter(
          a => a.playable || a.pausedByWeight || a.unavailable || a.matchmakingWeight !== undefined
        )
        .map(a => ({
          versionId: a.versionId,
          name: a.name,
          version: a.version,
          elo: a.elo,
          se: a.se,
          matches: a.matches,
          ...(a.href ? {href: a.href} : {}),
          ...(a.matchmakingWeight !== undefined ? {matchmakingWeight: a.matchmakingWeight} : {}),
          ...(a.unavailable ? {unavailable: true} : {}),
        }))
        .sort((a, b) =>
          (b.matchmakingWeight ?? -1) - (a.matchmakingWeight ?? -1) ||
          b.elo - a.elo ||
          a.versionId - b.versionId)
      : undefined;
    const summary: db.LadderAdminSummary = ladderSummaries.get(ladder.id) ?? {
      ladderId: ladder.id,
      eligibleAgents: 0,
      activeEntries: 0,
      provisionalEntries: 0,
      totalMatches: 0,
      matches24h: 0,
    };
    const slotP1 = ratings.computeSlotP1Stats(summary.slotP1);
    if (summary.slotP1) {
      slotP1Matches += summary.slotP1.matches;
      slotP1Games += summary.slotP1.games ?? summary.slotP1.matches * 2;
      slotP1Score += summary.slotP1.score;
      slotP1Wl += summary.slotP1.wl;
      slotP1Lw += summary.slotP1.lw;
    }
    const settled = ladder.status === 'settling' && summary.provisionalEntries === 0;
    const pausedByWeight = Boolean(ml?.pausedByWeight);
    return {
      ladder,
      summary,
      ...(slotP1 ? {slotP1} : {}),
      ...(mm ? {matchmaking: mm} : {}),
      ...(entrants && entrants.length > 0 ? {entrants} : {}),
      ...(settled ? {settled: true} : {}),
      ...(pausedByWeight ? {pausedByWeight: true} : {}),
    };
  });
  const matches24h = ladders.reduce((acc, item) => acc + item.summary.matches24h, 0);
  const totalMatches = ladders.reduce((acc, item) => acc + item.summary.totalMatches, 0);
  const slotP1 = ratings.computeSlotP1Stats(
    slotP1Matches > 0
      ? {matches: slotP1Matches, games: slotP1Games, score: slotP1Score, wl: slotP1Wl, lw: slotP1Lw}
      : undefined
  );
  return {
    currentLadders,
    ladders,
    ladderWeights,
    matches24h,
    totalMatches,
    ...(slotP1 ? {slotP1} : {}),
  };
}

export function buildAdminSnapshot(
  database: db.Database,
  adminLogin: string,
  arenaHandle?: arena.Handle,
  now = Math.floor(Date.now() / 1000),
  systemSnapshot?: AdminSystemSnapshot,
  wikiEditsPage: {edits: wiki.RecentEdit[]; total: number} = {edits: [], total: 0},
  registrations: RegistrationIssuesSnapshot = {issues: []},
  discordRoleMembersByAgent?: ReadonlyMap<number, AgentDiscordMember[]>
): AdminSnapshot {
  const {currentLadders, ladders, ladderWeights, matches24h, totalMatches, slotP1} =
    collectAdminLadders(database, arenaHandle, now);
  const arenaState = arenaHandle?.getState();

  const {agents, total: totalAgents} = buildAdminAgentsPage(
    database,
    now,
    util.TABLE_PAGE_SIZE,
    0,
    currentLadders,
    discordRoleMembersByAgent
  );

  const {pendingSubmissions, runningSmokeTests} = collectSmokeQueue(database, arenaHandle);

  const fallbackMonitor = systemSnapshot
    ? undefined
    : new system.VpsHostMonitor({dbPath: database.dbPath, now: () => now});
  const sys: AdminSystemSnapshot = systemSnapshot ?? {
    vps: mergeVpsBackupGcs(
      fallbackMonitor!.sampleNow({
        sse: {
          battles: arenaState?.sseViewers.battles ?? 0,
          tournaments: arenaState?.sseViewers.tournaments ?? 0,
          admin: 0,
        },
        arenaFaults24h: database.getRecentFaultSummary(now),
        lastHeartbeatAt: arenaState?.lastHeartbeatAt,
      }),
      arenaState?.arenaSystem?.vpsBackup
    ),
    ...(arenaState?.arenaSystem ? {arena: arenaState.arenaSystem} : {}),
    ...(arenaState?.lastHeartbeatAt !== undefined
      ? {lastHeartbeatAt: arenaState.lastHeartbeatAt}
      : {}),
  };

  const submissions = database.getSubmissionAdminSummary(now);
  const smokeCadence = database.getSmokeCadence();
  const {liveBattle, liveUpdatedAt} = extractAdminLiveBattle(arenaHandle, now);

  return {
    generatedAt: now,
    admin: adminLogin,
    system: sys,
    health: {
      runner: computeRunnerHealth(arenaHandle, now),
      runningSmokeTests,
      pendingSubmissions,
      stagedCount: submissions.stagedCount,
      unsentDmCount: database.getPendingVersionDms().length,
      discordMemberCount: database.countDiscordMembers(),
      smokeCadence,
    },
    ...(liveBattle ? {liveBattle, liveUpdatedAt} : {}),
    ladderWeights,
    ladders,
    matches24h,
    totalMatches,
    ...(slotP1 ? {slotP1} : {}),
    submissions,
    registrations,
    agents,
    totalAgents,
    wipeableVersionIds: database.getWipeableVersionIds(),
    wikiEdits: wikiEditsPage.edits,
    totalWikiEdits: wikiEditsPage.total,
  };
}
