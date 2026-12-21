import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import * as stream from 'stream';

import polka from 'polka';

import type * as db from '../db';
import {isEntryRanked} from '../db/ladder-entries';
import {SLOTS} from '../db/ladders';
import * as util from '../static/util';

import {
  ActivatedArtifact,
  ActiveRosterEntry,
  Client,
  ClientOptions,
  PlayableLadderSnapshot,
  PlayableLaddersResponse,
} from './arena/client';
import {
  LivePrivacyState,
  computePokemonHealth,
  createLivePrivacyState,
  extractBattlePokemonHealth,
  jitterLiveGpuPercent,
  jitterLiveTurnMillis,
  jitterLiveWinProbability,
  normalizeLiveBroadcast,
  normalizeLiveViewer,
  parseHealthCondition,
  quantizeLivePeakRam,
  roundLiveCpuCores,
  sanitizeLiveMatch,
  sanitizeWinHistory,
} from './arena/live';
import {
  LadderMatchStateInput,
  MatchmakingAgentData,
  MatchmakingLadderAging,
  MatchmakingLadderResidency,
  MatchmakingLadderSummary,
  MatchmakingSnapshot,
  PreloadedLadderData,
  buildLadderMatchState,
  buildMatchmakingSnapshot,
  projectArenaLadderPrecision,
  projectArenaPrecision,
  projectArenaSettlingEtas,
} from './arena/matchmaking';
import {
  decryptSecret,
  encryptSecret,
  isAllowedBundleHost,
  isAllowedOciRegistryHost,
  isGitHubReleaseAssetApiUrl,
} from './arena/security';
import {
  BattleHistoryEntry,
  BattleHistoryGameEntry,
  BattleHistoryPlayer,
  BroadcastClock,
  BroadcastPlayer,
  BroadcastTable,
  DOUBLES_INCREMENT_SECONDS,
  DiagnosticLivePayload,
  Handle,
  HeartbeatPayload,
  HeartbeatResponse,
  LIVE_BROADCAST_DELAY_MAX_MILLIS,
  LadderArchiveResponse,
  LadderTeamsResponse,
  LiveBroadcast,
  LiveDiagnostic,
  LiveDiagnosticSlot,
  LiveDocument,
  LiveGameSummary,
  LiveGameSummaryInput,
  LiveGameSummarySide,
  LiveMatch,
  LiveMatchInput,
  LivePhase,
  LiveSlot,
  LiveSmokeTest,
  LiveStatusDocument,
  LiveStatusLadder,
  LiveStatusMatch,
  LiveTournamentGame,
  LiveViewerInput,
  LiveViewerSide,
  LiveViewerState,
  MAX_BATTLE_TURNS,
  MAX_TURN_SECONDS,
  MID_TURN_INCREMENT_SECONDS,
  MatchCompletePayload,
  MatchCompleteResponse,
  Options,
  PUBLIC_DIR,
  PendingLadder,
  PendingSubmission,
  PendingSubmissionsResponse,
  PendingTournament,
  PokemonColor,
  PokemonHealth,
  READY_GRACE_SECONDS,
  SINGLES_INCREMENT_SECONDS,
  STARTING_BANK_SECONDS,
  STARTING_GRACE_SECONDS,
  SchedulerSnapshot,
  SeriesGameSummary,
  StaffAlertPayload,
  SubmissionStatusPayload,
  SubmissionStatusResponse,
  TimerSettings,
  TournamentBroadcastPayload,
  TournamentCrosstableEntry,
  TournamentCrosstableSide,
  TournamentDocument,
  TournamentGameCompletePayload,
  TournamentGameCompleteResponse,
  TournamentGameDetailEntry,
  TournamentGameEntry,
  TournamentStandingEntry,
  TournamentStateResponse,
  VGC_GRACE_SECONDS,
  VGC_MAX_FIRST_TURN_SECONDS,
  VGC_MAX_TURN_SECONDS,
  VGC_STARTING_BANK_SECONDS,
  WATCHDOG_TIMEOUT_MILLIS,
  WatchdogAlert,
  WinHistoryPoint,
  formatLadderFullName,
  formatToLadderSlot,
  isLadderPublic,
  isPoolsLadderPublic,
  ladderHref,
  ladderKey,
  timerSettingsForFormat,
  turnIncrementSeconds,
} from './arena/types';
import {
  PublicAgentInfo,
  extractBattleLogLines,
  extractBattleLogPayload,
  extractPerspectiveLogs,
} from './protocol';
import * as simOps from './sim-ops';
import * as system from './system';
import * as teams from './teams';

export {
  Client,
  DOUBLES_INCREMENT_SECONDS,
  MAX_BATTLE_TURNS,
  MAX_TURN_SECONDS,
  MID_TURN_INCREMENT_SECONDS,
  PUBLIC_DIR,
  READY_GRACE_SECONDS,
  SINGLES_INCREMENT_SECONDS,
  STARTING_BANK_SECONDS,
  STARTING_GRACE_SECONDS,
  VGC_GRACE_SECONDS,
  VGC_MAX_FIRST_TURN_SECONDS,
  VGC_MAX_TURN_SECONDS,
  VGC_STARTING_BANK_SECONDS,
  WATCHDOG_TIMEOUT_MILLIS,
  buildLadderMatchState,
  buildMatchmakingSnapshot,
  computePokemonHealth,
  createLivePrivacyState,
  decryptSecret,
  encryptSecret,
  extractBattleLogLines,
  extractBattleLogPayload,
  extractBattlePokemonHealth,
  extractPerspectiveLogs,
  formatLadderFullName,
  formatToLadderSlot,
  isAllowedBundleHost,
  isAllowedOciRegistryHost,
  isGitHubReleaseAssetApiUrl,
  isLadderPublic,
  isPoolsLadderPublic,
  jitterLiveGpuPercent,
  jitterLiveTurnMillis,
  jitterLiveWinProbability,
  ladderHref,
  ladderKey,
  normalizeLiveBroadcast,
  normalizeLiveViewer,
  parseHealthCondition,
  projectArenaLadderPrecision,
  projectArenaPrecision,
  projectArenaSettlingEtas,
  quantizeLivePeakRam,
  roundLiveCpuCores,
  sanitizeLiveMatch,
  sanitizeWinHistory,
  timerSettingsForFormat,
  turnIncrementSeconds,
};
export type {
  ActiveRosterEntry,
  ActivatedArtifact,
  BattleHistoryEntry,
  BattleHistoryGameEntry,
  BattleHistoryPlayer,
  BroadcastClock,
  BroadcastPlayer,
  BroadcastTable,
  ClientOptions,
  DiagnosticLivePayload,
  Handle,
  HeartbeatPayload,
  HeartbeatResponse,
  LIVE_BROADCAST_DELAY_MAX_MILLIS,
  LadderArchiveResponse,
  LadderMatchStateInput,
  LadderTeamsResponse,
  LiveBroadcast,
  LiveDiagnostic,
  LiveDiagnosticSlot,
  LiveDocument,
  LiveGameSummary,
  LiveGameSummaryInput,
  LiveGameSummarySide,
  LiveMatch,
  LiveMatchInput,
  LivePhase,
  LivePrivacyState,
  LiveSlot,
  LiveSmokeTest,
  LiveStatusDocument,
  LiveStatusLadder,
  LiveStatusMatch,
  LiveTournamentGame,
  LiveViewerInput,
  LiveViewerSide,
  LiveViewerState,
  MatchCompletePayload,
  MatchCompleteResponse,
  MatchmakingAgentData,
  MatchmakingLadderAging,
  MatchmakingLadderResidency,
  MatchmakingLadderSummary,
  MatchmakingSnapshot,
  Options,
  PendingLadder,
  PendingSubmission,
  PendingSubmissionsResponse,
  PendingTournament,
  PlayableLadderSnapshot,
  PlayableLaddersResponse,
  PokemonColor,
  PokemonHealth,
  PreloadedLadderData,
  PublicAgentInfo,
  SchedulerSnapshot,
  SeriesGameSummary,
  StaffAlertPayload,
  SubmissionStatusPayload,
  SubmissionStatusResponse,
  TimerSettings,
  TournamentBroadcastPayload,
  TournamentCrosstableEntry,
  TournamentCrosstableSide,
  TournamentDocument,
  TournamentGameCompletePayload,
  TournamentGameCompleteResponse,
  TournamentGameDetailEntry,
  TournamentGameEntry,
  TournamentStandingEntry,
  TournamentStateResponse,
  WatchdogAlert,
  WinHistoryPoint,
};

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_MATCH_COMPLETE_BODY_BYTES = 4 * 1024 * 1024;
const MAX_GAME_COMPLETE_BODY_BYTES = 8 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const RECENT_MATCHES_LIMIT = 25;

function decodeRouteParam(param: string | string[] | undefined): string {
  const raw = Array.isArray(param) ? param[0] : (param ?? '');
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export interface ClassifiedLadderEntry {
  entry: db.LeaderboardEntryView;
  isEffectiveActive: boolean;
  isRetired: boolean;
  isProvisional: boolean;
  isBestActive: boolean;
  isBestOverall: boolean;
  isSecondaryActive: boolean;
  isRankedPrimary: boolean;
}

export function classifyLadderEntries(
  entries: readonly db.LeaderboardEntryView[],
  ladderStatus: db.LadderStatus
): ClassifiedLadderEntry[] {
  const isArchived = ladderStatus === 'archived';
  const hasFrozenRanked = isArchived && entries.some(e => e.rankCurrent !== undefined);
  const agentsWithFrozenRank = hasFrozenRanked
    ? new Set(entries.filter(e => e.rankCurrent !== undefined).map(e => e.agentId))
    : undefined;
  const primaryActiveByAgent = new Map<number, db.LeaderboardEntryView>();
  const seenPreAny = new Set<number>();
  for (const entry of entries) {
    const isFirstForAgent = !seenPreAny.has(entry.agentId);
    if (isFirstForAgent) seenPreAny.add(entry.agentId);
    const isEffectiveActive = isArchived
      ? (hasFrozenRanked ? entry.rankCurrent !== undefined : isFirstForAgent)
      : (entry.role === 'champion' || entry.role === 'challenger');
    if (!isEffectiveActive) continue;
    const prev = primaryActiveByAgent.get(entry.agentId);
    if (!prev || (!isEntryRanked(prev) && isEntryRanked(entry))) {
      primaryActiveByAgent.set(entry.agentId, entry);
    }
  }

  const seenAnyAgent = new Set<number>();
  return entries.map(entry => {
    const isFirstForAgent = !seenAnyAgent.has(entry.agentId);
    if (isFirstForAgent) seenAnyAgent.add(entry.agentId);

    const isEffectiveActive = isArchived
      ? (hasFrozenRanked ? entry.rankCurrent !== undefined : isFirstForAgent)
      : (entry.role === 'champion' || entry.role === 'challenger');
    const isRetired = !isEffectiveActive;
    const isProvisional = isEffectiveActive && !isEntryRanked(entry);
    const isBestActive = isEffectiveActive &&
      primaryActiveByAgent.get(entry.agentId)?.versionId === entry.versionId;
    const isBestOverall = isBestActive ||
      (isArchived && isFirstForAgent && !agentsWithFrozenRank?.has(entry.agentId));
    const isSecondaryActive = isEffectiveActive && !isBestActive;
    const isRankedPrimary =
      isEffectiveActive && !isProvisional && isBestActive && entry.rankCurrent !== undefined;

    return {
      entry,
      isEffectiveActive,
      isRetired,
      isProvisional,
      isBestActive,
      isBestOverall,
      isSecondaryActive,
      isRankedPrimary,
    };
  });
}

export function resolveLadderArchive(
  publicDir: string,
  ladder: Pick<db.LadderRow, 'id' | 'team' | 'status'>
): {name: string; href: string} | undefined {
  if (!isLadderPublic(ladder)) return undefined;
  const name = `${ladder.id}-logs.tar.zst`;
  const diskPath = path.join(publicDir, 'arena', 'ladders', ladder.id, name);
  if (!fs.existsSync(diskPath)) return undefined;
  return {
    name,
    href: `/arena/ladders/${encodeURIComponent(ladder.id)}/${encodeURIComponent(name)}`,
  };
}

export function resolveTournamentArchive(
  publicDir: string,
  tournamentId: string
): {name: string; href: string} | undefined {
  const name = `${tournamentId}-replays.tar.zst`;
  const diskPath = path.join(publicDir, 'arena', 'tournaments', tournamentId, name);
  if (!fs.existsSync(diskPath)) return undefined;
  return {
    name,
    href: `/arena/tournaments/${encodeURIComponent(tournamentId)}/${encodeURIComponent(name)}`,
  };
}

export function resolveTournamentTeamPool(
  db: db.Database,
  tournament: Pick<db.TournamentRow, 'format' | 'team'>
): string[] {
  if (tournament.team !== 'harvested' && tournament.team !== 'pools') return [];
  const allLadders = db.getLadders()
    .filter(l => l.format === tournament.format)
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  if (tournament.team === 'harvested') {
    const harvestedLadder =
      allLadders.find(l => l.team === 'harvested' && l.status !== 'archived') ??
      allLadders.find(l => l.team === 'harvested');
    return harvestedLadder ? db.getLadderTeams(harvestedLadder.id) : [];
  }
  // Competitor-submitted `pools` rosters stay private while open (`upcoming`/`active`);
  // closed (`settling`/`archived`) ladder pools may be reused in live-replay tournaments.
  const publicPoolsLadder =
    allLadders.find(l => l.team === 'pools' && l.status === 'archived') ??
    allLadders.find(l => l.team === 'pools' && l.status === 'settling');
  if (!publicPoolsLadder) return [];
  const seen = new Set<string>();
  const pool: string[] = [];
  for (const r of db.getActiveRosterForLadder(publicPoolsLadder.id)) {
    for (const t of r.teams) {
      if (!seen.has(t.packed)) {
        seen.add(t.packed);
        pool.push(t.packed);
      }
    }
  }
  return pool;
}

export function listTournamentLogFiles(publicDir: string, tournamentId: string): Set<string> {
  const dir = path.join(publicDir, 'arena', 'tournaments', tournamentId);
  if (!fs.existsSync(dir)) return new Set();
  try {
    return new Set(fs.readdirSync(dir).filter(f => f.endsWith('.log.json')));
  } catch {
    return new Set();
  }
}

export function enrichTournamentGame(
  publicDir: string,
  tournamentId: string,
  g: db.TournamentGameView,
  logFiles?: ReadonlySet<string>,
  format?: string
): TournamentGameEntry {
  const idEnc = encodeURIComponent(tournamentId);
  const tourDir = path.join(publicDir, 'arena', 'tournaments', tournamentId);
  const checkLog = (rel: string): string | undefined => {
    const exists = logFiles ? logFiles.has(rel) : fs.existsSync(path.join(tourDir, rel));
    return exists ? `/arena/tournaments/${idEnc}/${encodeURIComponent(rel)}` : undefined;
  };
  const singleHref = checkLog(`${g.id}.log.json`);
  const games: TournamentGameDetailEntry[] = g.games.map(gm => {
    const gNumHref = checkLog(`${g.id}-g${gm.gameNumber}.log.json`);
    const fallbackHref = gm.gameNumber === 1 && g.games.length === 1 ? singleHref : undefined;
    const logHref = gNumHref ?? fallbackHref;
    return {
      ...gm,
      ...(logHref !== undefined ? {logHref} : {}),
    };
  });
  const logHref = games[0]?.logHref ?? singleHref;
  const p1 = format && g.p1.team
    ? {...g.p1, team: teams.humanizePackedTeam(g.p1.team, format)}
    : g.p1;
  const p2 = format && g.p2.team
    ? {...g.p2, team: teams.humanizePackedTeam(g.p2.team, format)}
    : g.p2;
  return {
    id: g.id,
    stage: g.stage,
    cycle: g.cycle,
    matchupGame: g.matchupGame,
    preemptions: g.preemptions,
    outcome: g.outcome,
    completedAt: g.completedAt,
    logHref,
    p1,
    p2,
    games,
  };
}

export interface PreloadedTournamentData {
  entrants?: db.TournamentEntrantView[];
  games?: db.TournamentGameView[];
  rrPairs?: db.TournamentPairRecord[];
  sfPairs?: db.TournamentPairRecord[];
  logFiles?: ReadonlySet<string>;
  includeGames?: boolean;
}

export function buildTournamentDocument(
  db: db.Database,
  publicDir: string,
  tournament: db.TournamentRow,
  gamesLimit = 10_000,
  preloaded?: PreloadedTournamentData
): TournamentDocument {
  const includeGames = preloaded?.includeGames !== false;
  const entrants = preloaded?.entrants ?? db.getTournamentEntrants(tournament.id);
  const games = includeGames
    ? (preloaded?.games ?? db.getTournamentGames(tournament.id, gamesLimit))
    : [];
  const rrPairs = preloaded?.rrPairs ?? db.getTournamentCrosstable(tournament.id, 'Round Robin');
  const sfPairs = preloaded?.sfPairs ?? db.getTournamentCrosstable(tournament.id, 'Superfinal');
  const logFiles = includeGames
    ? (preloaded?.logFiles ?? listTournamentLogFiles(publicDir, tournament.id))
    : undefined;

  let completedGames = 0;
  for (const p of rrPairs) completedGames += p.lowWins + p.highWins + p.ties;
  for (const p of sfPairs) completedGames += p.lowWins + p.highWins + p.ties;

  const archive = resolveTournamentArchive(publicDir, tournament.id);
  const entrantByVer = new Map(entrants.map(e => [e.versionId, e]));
  const rules = tournament.rules;

  const mapPair = (
    stage: db.TournamentGameStage,
    p: db.TournamentPairRecord
  ): TournamentCrosstableEntry => {
    const low = entrantByVer.get(p.lowVersionId);
    const high = entrantByVer.get(p.highVersionId);
    return {
      stage,
      low: {
        versionId: p.lowVersionId,
        slug: low?.agentSlug,
        name: low?.agentName,
        version: low?.version,
        wins: p.lowWins,
      },
      high: {
        versionId: p.highVersionId,
        slug: high?.agentSlug,
        name: high?.agentName,
        version: high?.version,
        wins: p.highWins,
      },
      ties: p.ties,
    };
  };

  return {
    id: tournament.id,
    name: tournament.name,
    format: tournament.format,
    bestOf: tournament.bestOf,
    ...(tournament.team ? {team: tournament.team} : {}),
    rules,
    status: tournament.status,
    gamesPerMatchup: tournament.gamesPerMatchup,
    batchSize: tournament.batchSize,
    ...(tournament.superfinalPoints !== undefined
      ? {superfinalPoints: tournament.superfinalPoints}
      : {}),
    ...(tournament.maxEntrants !== undefined ? {maxEntrants: tournament.maxEntrants} : {}),
    parallelTables: tournament.parallelTables,
    hardware: tournament.hardware,
    startsAt: tournament.startsAt,
    closesAt: db.getTournamentClosesAt(tournament.startsAt),
    completedAt: tournament.completedAt,
    completedGames,
    archiveHref: archive?.href,
    standings: entrants.map((e, idx) => ({
      rank: e.finalRank ?? idx + 1,
      versionId: e.versionId,
      slug: e.agentSlug,
      name: e.agentName,
      version: e.version,
      elo: Math.round(e.elo),
      ci95: Math.round(1.96 * e.se),
      wins: e.gameWins,
      losses: e.gameLosses,
      ties: e.gameTies,
      points: e.points,
      sonnebornBerger: e.sonnebornBerger,
      submittedAt: e.submittedAt,
    })),
    crosstable: [
      ...rrPairs.map(p => mapPair('Round Robin', p)),
      ...sfPairs.map(p => mapPair('Superfinal', p)),
    ],
    games: games.map(g =>
      enrichTournamentGame(publicDir, tournament.id, g, logFiles, tournament.format)),
  };
}

// Computes integer HP percentage (`0..100`) and HP bar color matching Pokémon Showdown
// (`@pkmn/sim` `Pokemon#getHealth` and `pokemon-showdown-client` `Pokemon#getHPColor` / `hpWidth`)
// without exposing exact `maxhp`, species, or moves. Color carries exact-ratio boundary information
// (`hp * 2 > maxhp` green, `hp * 5 > maxhp` yellow, `<= 1/5` red) that integer rounding alone
// loses (e.g. `101/201` -> `50%` green vs `100/200` -> `50%` yellow).

function sanitizeMatchPlayer(
  player: db.RecentMatchPlayer,
  revealed: boolean,
  p1Name: string,
  p2Name: string,
  authorsByHash?: ReadonlyMap<string, string>
): BattleHistoryPlayer {
  if (player.teamLabel === undefined) return {...player};
  if (!revealed) {
    const redacted = teams.redactPoolTeamLabel(player.teamLabel);
    const next: BattleHistoryPlayer = {...player};
    if (redacted !== undefined) {
      next.teamLabel = redacted;
    } else {
      delete next.teamLabel;
    }
    return next;
  }
  const parsed = teams.parsePoolTeamLabel(player.teamLabel);
  const author = (parsed.hash ? authorsByHash?.get(parsed.hash) : undefined) ??
    (parsed.knownTo === 'P1' ? p1Name : parsed.knownTo === 'P2' ? p2Name : undefined);
  return {
    ...player,
    ...(author !== undefined ? {teamAuthor: author} : {}),
  };
}

export function enrichMatchView(
  publicDir: string,
  m: db.RecentMatchView,
  authorsByHash?: ReadonlyMap<string, string>
): BattleHistoryEntry {
  const href = ladderHref({id: m.ladderId, slot: m.slot, status: m.ladderStatus});
  const [g1, g2] = m.games;
  const publicPools = isPoolsLadderPublic({team: m.teamMode, status: m.ladderStatus});
  const p1 = sanitizeMatchPlayer(m.p1, publicPools, m.p1.name, m.p2.name, authorsByHash);
  const p2 = sanitizeMatchPlayer(m.p2, publicPools, m.p1.name, m.p2.name, authorsByHash);
  const canExposeLogs = m.teamMode === 'random' || publicPools;
  if (!canExposeLogs) {
    return {
      ...m,
      p1,
      p2,
      ladderHref: href,
      games: [{...g1}, {...g2}],
    };
  }
  if (m.teamMode === 'pools') {
    promotePoolsLogs(publicDir, m.ladderId);
  }
  const idEnc = encodeURIComponent(m.ladderId);
  const ladderDir = path.join(publicDir, 'arena', 'ladders', m.ladderId);
  const g1Rel = `${m.id}a.log.json`;
  const g2Rel = `${m.id}b.log.json`;
  const game1LogHref = fs.existsSync(path.join(ladderDir, g1Rel))
    ? `/arena/ladders/${idEnc}/${encodeURIComponent(g1Rel)}`
    : undefined;
  const game2LogHref = fs.existsSync(path.join(ladderDir, g2Rel))
    ? `/arena/ladders/${idEnc}/${encodeURIComponent(g2Rel)}`
    : undefined;
  return {
    ...m,
    p1,
    p2,
    ladderHref: href,
    games: [
      {...g1, ...(game1LogHref !== undefined ? {logHref: game1LogHref} : {})},
      {...g2, ...(game2LogHref !== undefined ? {logHref: game2LogHref} : {})},
    ],
  };
}

// Enriches a batch of match rows while querying each public (`settling` or `archived`) `pools`
// ladder's roster at most once to resolve team hashes to submitting project names.
export function enrichMatchViews(
  publicDir: string,
  database: db.Database,
  matches: readonly db.RecentMatchView[]
): BattleHistoryEntry[] {
  let authorsByLadder: Map<string, Map<string, string>> | undefined;
  for (const m of matches) {
    if (
      !isPoolsLadderPublic({team: m.teamMode, status: m.ladderStatus}) ||
      (m.p1.teamLabel === undefined && m.p2.teamLabel === undefined)
    ) {
      continue;
    }
    if (!authorsByLadder) authorsByLadder = new Map();
    if (!authorsByLadder.has(m.ladderId)) {
      authorsByLadder.set(
        m.ladderId,
        teams.buildPoolAuthorsByHash(database.getActiveRosterForLadder(m.ladderId), m.format)
      );
    }
  }
  return matches.map(m => enrichMatchView(publicDir, m, authorsByLadder?.get(m.ladderId)));
}

function sendJson(res: http.ServerResponse, status: number, data: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}

function openSse(res: http.ServerResponse, privateNoStore = false) {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader(
    'Cache-Control',
    privateNoStore ? 'private, no-store, no-transform' : 'no-cache, no-transform'
  );
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
}

const MAX_SSE_BUFFER_BYTES = 4 * 1024 * 1024;

function sendSse(res: http.ServerResponse, event: string, data: unknown) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function broadcastSseFrame(
  clients: Set<http.ServerResponse>,
  event: string,
  data: unknown
) {
  if (clients.size === 0) return;
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of clients) {
    if (client.writableEnded || client.destroyed) {
      clients.delete(client);
      continue;
    }
    if (client.writableLength > MAX_SSE_BUFFER_BYTES) {
      client.destroy();
      clients.delete(client);
      continue;
    }
    client.write(frame);
  }
}

async function readJsonBody<T>(
  req: http.IncomingMessage,
  maxBytes = MAX_BODY_BYTES
): Promise<T> {
  const limitMiB = Math.max(1, Math.round(maxBytes / (1024 * 1024)));
  const raw = await util.readBody(req, maxBytes, `Request body exceeds ${limitMiB} MiB limit.`);
  try {
    return (raw ? JSON.parse(raw) : {}) as T;
  } catch {
    throw Object.assign(new Error('Invalid JSON request body.'), {status: 400});
  }
}

function streamBinaryArchive(
  req: http.IncomingMessage,
  destPath: string,
  expectedSha256?: string
): Promise<{bytes: number; sha256: string}> {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(destPath), {recursive: true});
    const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}`;
    const out = fs.createWriteStream(tmpPath);
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    let settled = false;

    const cleanupFail = (err: Error) => {
      if (settled) return;
      settled = true;
      out.destroy();
      try {
        fs.rmSync(tmpPath, {force: true});
      } catch {}
      reject(err);
    };

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > MAX_ARCHIVE_BYTES) {
        req.resume();
        cleanupFail(
          Object.assign(new Error('Archive exceeds 512 MiB limit.'), {status: 413})
        );
        return;
      }
      hash.update(chunk);
      if (!out.write(chunk)) {
        req.pause();
        out.once('drain', () => {
          if (!settled) req.resume();
        });
      }
    });

    req.on('end', () => {
      if (settled) return;
      out.end(() => {
        if (settled) return;
        if (bytes === 0) {
          cleanupFail(Object.assign(new Error('Archive body must not be empty.'), {status: 400}));
          return;
        }
        const sha256 = hash.digest('hex');
        if (expectedSha256 && sha256 !== expectedSha256.toLowerCase()) {
          const msg = `SHA-256 mismatch: expected ${expectedSha256.toLowerCase()}, got ${sha256}.`;
          cleanupFail(Object.assign(new Error(msg), {status: 400}));
          return;
        }
        try {
          fs.renameSync(tmpPath, destPath);
          settled = true;
          resolve({bytes, sha256});
        } catch (err) {
          cleanupFail(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });

    req.on('error', err => {
      cleanupFail(err instanceof Error ? err : new Error(String(err)));
    });
    out.on('error', err => {
      cleanupFail(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

// Hash both secrets with SHA-256 before timingSafeEqual so secret length isn't leaked via timing.
function safeSecretEquals(provided: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_LOG_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.log\.json$/;
const SSE_KEEPALIVE_MILLIS = 25_000;
const MAX_TABLE_LINES = 10_000;
const MAX_TOURNAMENT_LOG_BYTES = 1024 * 1024;

// Moves staged per-game `.log.json` files for a `pools` ladder from
// `public/arena/ladders/.private/<id>` (blocked by nginx's dot-path rule while the season is open)
// into `public/arena/ladders/<id>` once the ladder transitions to `status === 'settling'` or
// `'archived'`.
export function promotePoolsLogs(publicDir: string, ladderId: string): boolean {
  if (!SAFE_ID_RE.test(ladderId)) return false;
  const privateRoot = path.join(publicDir, 'arena', 'ladders', '.private');
  const stagedDir = path.join(privateRoot, ladderId);
  if (!fs.existsSync(stagedDir)) return false;
  const publicLadderDir = path.join(publicDir, 'arena', 'ladders', ladderId);
  if (!fs.existsSync(publicLadderDir)) {
    fs.mkdirSync(path.dirname(publicLadderDir), {recursive: true});
    try {
      fs.renameSync(stagedDir, publicLadderDir);
      try {
        if (fs.readdirSync(privateRoot).length === 0) fs.rmdirSync(privateRoot);
      } catch {}
      return true;
    } catch {}
  }
  fs.mkdirSync(publicLadderDir, {recursive: true});
  let moved = false;
  for (const name of fs.readdirSync(stagedDir)) {
    if (!SAFE_LOG_FILE_RE.test(name)) continue;
    const src = path.join(stagedDir, name);
    const dst = path.join(publicLadderDir, name);
    if (!fs.existsSync(dst)) {
      fs.renameSync(src, dst);
      moved = true;
    } else {
      fs.rmSync(src, {force: true});
    }
  }
  try {
    fs.rmdirSync(stagedDir);
    if (fs.readdirSync(privateRoot).length === 0) fs.rmdirSync(privateRoot);
  } catch {}
  return moved;
}

function formatSeriesSummaryPill(
  label: string,
  summary: SeriesGameSummary,
  p1Name?: string,
  p2Name?: string
): string {
  const winner = summary.winnerSlot === 'p1'
    ? util.escapeHtml(p1Name ?? 'P1')
    : summary.winnerSlot === 'p2'
      ? util.escapeHtml(p2Name ?? 'P2')
      : 'Tie';
  return `<span class="muted">${label}: ${winner} (${summary.turns}t)</span>`;
}

function buildDefaultTableHeaders(
  tb: BroadcastTable,
  superfinalPoints?: number
): {left: string; right: string} {
  const left = tb.p1 && tb.p2
    ? `<strong>${util.escapeHtml(tb.p1.name)}</strong>` +
      (tb.p1.version ? ` <code class="muted">${util.escapeHtml(tb.p1.version)}</code>` : '') +
      ` vs <strong>${util.escapeHtml(tb.p2.name)}</strong>` +
      (tb.p2.version ? ` <code class="muted">${util.escapeHtml(tb.p2.version)}</code>` : '')
    : util.escapeHtml(tb.label);
  const isSuperfinal = tb.stage === 'Superfinal';
  const stageLabel = isSuperfinal && superfinalPoints && superfinalPoints > 0
    ? `Superfinal (First to ${superfinalPoints})`
    : util.escapeHtml(tb.stage ?? 'Round Robin');
  const parts: string[] = [stageLabel];
  if (!isSuperfinal && tb.cycle !== undefined) parts.push(`Cycle ${tb.cycle}`);
  if (tb.bestOf && tb.bestOf > 1) {
    if (tb.matchupGame !== undefined) parts.push(`Match ${tb.matchupGame}`);
    parts.push(`<strong>Game ${tb.game ?? 1} / ${tb.bestOf}</strong>`);
    if (tb.summaries) {
      tb.summaries.forEach((s, idx) => {
        parts.push(formatSeriesSummaryPill(`G${idx + 1}`, s, tb.p1?.name, tb.p2?.name));
      });
    }
  } else if (tb.matchupGame !== undefined) {
    parts.push(`Game ${tb.matchupGame}`);
  }
  parts.push(util.escapeHtml(tb.label));
  return {left, right: parts.join(' · ')};
}

export function register(app: polka.Polka, options: Options): Handle {
  util.installHeadSupport(app);
  const {db} = options;
  const publicDir = options.publicDir ?? PUBLIC_DIR;
  const samplesDir = options.samplesDir ?? teams.SAMPLES_DIR;
  const backupDir = options.backupDir ?? system.VPS_BACKUP_DIR;
  const watchdogMillis = options.watchdogTimeoutMillis ?? WATCHDOG_TIMEOUT_MILLIS;
  const liveBroadcastDelayMaxMillis =
    options.liveBroadcastDelayMaxMillis ??
    (process.env.NODE_ENV === 'production' ? LIVE_BROADCAST_DELAY_MAX_MILLIS : 0);
  const random = options.random ?? Math.random;
  const getNowSec = options.now ?? (() => Math.floor(Date.now() / 1000));

  const MAX_LIVE_PRIVACY_MATCHES = 16;
  let currentLive: LiveMatch | undefined;
  let latestReceivedLive: LiveMatch | undefined;
  // Retain per-match Game 1 and Game 2 live privacy states until `match-complete` consumes them so
  // persisted post-match win% charts match the exact jittered charts spectators saw live.
  const livePrivacyByMatch = new Map<string, {g1?: LivePrivacyState; g2?: LivePrivacyState}>();
  let liveAuthorsCache: {key: string; authorsByHash: ReadonlyMap<string, string>} | undefined;
  const getMatchAuthorsByHash = (
    matchId: string,
    ladder: db.LadderRow | undefined
  ): ReadonlyMap<string, string> | undefined => {
    if (ladder?.team !== 'pools') return undefined;
    const key = `${matchId}:${ladder.id}`;
    if (liveAuthorsCache?.key === key) return liveAuthorsCache.authorsByHash;
    const authorsByHash = teams.buildPoolAuthorsByHash(
      db.getActiveRosterForLadder(ladder.id),
      ladder.format
    );
    liveAuthorsCache = {key, authorsByHash};
    return authorsByHash;
  };
  const getOrCreateLivePrivacyState = (matchId: string, game: 1 | 2): LivePrivacyState => {
    let entry = livePrivacyByMatch.get(matchId);
    if (!entry) {
      if (livePrivacyByMatch.size >= MAX_LIVE_PRIVACY_MATCHES) {
        const oldest = livePrivacyByMatch.keys().next().value;
        if (oldest !== undefined) livePrivacyByMatch.delete(oldest);
      }
      entry = {};
      livePrivacyByMatch.set(matchId, entry);
    }
    const slot = game === 1 ? 'g1' : 'g2';
    let state = entry[slot];
    if (!state) {
      state = createLivePrivacyState(matchId, game, random);
      entry[slot] = state;
    }
    return state;
  };
  let livePublishTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingLivePublish: {frame: LiveMatch; updatedAt: number; restarting: boolean} | undefined;
  let liveUpdatedAt: number | undefined;
  let liveStale = false;
  let liveRestarting = false;
  let liveSmokeTesting: (LiveSmokeTest & {versionId?: number}) | undefined;
  let lastSeenAt: number | undefined;
  let lastContactAt: number | undefined;
  let lastHeartbeatAt: number | undefined;
  let lastArenaSystem: system.ArenaSystemInfo | undefined;
  let lastSchedulerSnapshot: SchedulerSnapshot | undefined;
  let lastMatchId: string | undefined;
  let lastNotifiedMatchId: string | undefined;
  let watchdogTriggered = false;
  let watchdogTimer: ReturnType<typeof setTimeout> | undefined;

  const broadcastsByTournament = new Map<string, LiveBroadcast>();
  const lastNotifiedGameByTable = new Map<string, string>();
  const battleStreamClients = new Set<http.ServerResponse>();
  const statusStreamClients = new Set<http.ServerResponse>();
  let lastStatusKey: string | undefined;
  const tournamentStreamClients = new Map<string, Set<http.ServerResponse>>();
  const liveDiagnosticsByAgent = new Map<number, LiveDiagnostic>();
  const completedDiagnosticVersions = new Map<number, number>();
  const diagnosticStreamClients = new Map<number, Set<http.ServerResponse>>();

  const keepaliveTimer = setInterval(() => {
    for (const client of battleStreamClients) {
      if (!client.writableEnded && !client.destroyed) client.write(': keepalive\n\n');
    }
    for (const client of statusStreamClients) {
      if (!client.writableEnded && !client.destroyed) client.write(': keepalive\n\n');
    }
    for (const clients of tournamentStreamClients.values()) {
      for (const client of clients) {
        if (!client.writableEnded && !client.destroyed) client.write(': keepalive\n\n');
      }
    }
    for (const clients of diagnosticStreamClients.values()) {
      for (const client of clients) {
        if (!client.writableEnded && !client.destroyed) client.write(': keepalive\n\n');
      }
    }
  }, SSE_KEEPALIVE_MILLIS);
  keepaliveTimer.unref();

  const DIAGNOSTIC_STALE_SECONDS = 900;

  const getLiveDiagnostic = (agentId: number): LiveDiagnostic | undefined => {
    const snap = liveDiagnosticsByAgent.get(agentId);
    if (!snap) return undefined;
    if (getNowSec() - snap.updatedAt > DIAGNOSTIC_STALE_SECONDS) {
      liveDiagnosticsByAgent.delete(agentId);
      return undefined;
    }
    return snap;
  };

  const getLiveDiagnostics = (): LiveDiagnostic[] => {
    const nowSec = getNowSec();
    const out: LiveDiagnostic[] = [];
    for (const [agentId, snap] of liveDiagnosticsByAgent) {
      if (nowSec - snap.updatedAt > DIAGNOSTIC_STALE_SECONDS) {
        liveDiagnosticsByAgent.delete(agentId);
        continue;
      }
      out.push(snap);
    }
    out.sort((a, b) => a.startedAt - b.startedAt || a.versionId - b.versionId);
    return out;
  };

  const getRunningTournamentInfo = () => {
    const running = db.getRunningTournament();
    if (!running) return undefined;
    return {
      id: running.id,
      name: running.name,
      href: `/arena/tournaments/${encodeURIComponent(running.id)}/`,
    };
  };

  const buildLiveStatusCore = (updatedAt: number) => {
    const live: LiveStatusMatch | undefined = !liveStale && currentLive
      ? {
        matchId: currentLive.matchId,
        ladderId: currentLive.ladderId,
        slot: currentLive.slot,
        p1Name: currentLive.p1.name,
        p2Name: currentLive.p2.name,
      }
      : undefined;
    return {
      updatedAt,
      stale: liveStale,
      ...(liveRestarting && !liveStale ? {restarting: true} : {}),
      ...(live ? {live} : {}),
      runningTournament: getRunningTournamentInfo(),
    };
  };

  const statusKeyOf = (core: ReturnType<typeof buildLiveStatusCore>): string => [
    core.stale ? '1' : '0',
    core.restarting ? '1' : '0',
    core.live?.matchId ?? '',
    core.live?.ladderId ?? '',
    core.live?.slot ?? '',
    core.live?.p1Name ?? '',
    core.live?.p2Name ?? '',
    core.runningTournament?.id ?? '',
    core.runningTournament?.name ?? '',
  ].join('|');

  const buildLiveStatusPayload = (
    core: ReturnType<typeof buildLiveStatusCore>
  ): LiveStatusDocument => {
    const summaries = db.getLadderHubSummaries();
    const bounds = db.getMatchBoundsByLadder();
    const ladders: Record<string, LiveStatusLadder> = {};
    for (const l of db.getLadders()) {
      if (l.status === 'upcoming') continue;
      const matches = summaries.get(l.id)?.matchCount ?? 0;
      const lastAt = bounds.get(l.id)?.lastAt;
      ladders[l.id] = lastAt !== undefined ? {matches, lastAt} : {matches};
    }
    return {...core, ladders};
  };

  const pushStatusIfChanged = (updatedAt: number, force = false) => {
    if (statusStreamClients.size === 0) {
      lastStatusKey = undefined;
      return;
    }
    const core = buildLiveStatusCore(updatedAt);
    const key = statusKeyOf(core);
    if (!force && key === lastStatusKey) return;
    lastStatusKey = key;
    broadcastSseFrame(statusStreamClients, 'status', buildLiveStatusPayload(core));
  };

  const pushBattleEvent = (event: string, data: unknown) => {
    broadcastSseFrame(battleStreamClients, event, data);
    pushStatusIfChanged(liveUpdatedAt ?? getNowSec(), event === 'match');
  };

  const pushTournamentEvent = (tournamentId: string, event: string, data: unknown) => {
    const clients = tournamentStreamClients.get(tournamentId);
    if (!clients) return;
    broadcastSseFrame(clients, event, data);
    if (clients.size === 0) tournamentStreamClients.delete(tournamentId);
  };

  const getActiveSmokeTesting = (): LiveSmokeTest | undefined => {
    if (liveStale || currentLive) return undefined;
    if (liveSmokeTesting) return {slug: liveSmokeTesting.slug, name: liveSmokeTesting.name};
    const diag = getLiveDiagnostics().find(d => !d.tournament);
    return diag ? {slug: diag.agentSlug, name: diag.agentName} : undefined;
  };

  const sameSmokeTest = (a?: LiveSmokeTest, b?: LiveSmokeTest): boolean =>
    a?.slug === b?.slug && a?.name === b?.name;

  const buildLiveEventPayload = (updatedAt: number) => {
    const smokeTesting = getActiveSmokeTesting();
    return {
      updatedAt,
      stale: liveStale,
      ...(liveRestarting && !liveStale ? {restarting: true} : {}),
      ...(smokeTesting ? {smokeTesting} : {}),
      live: liveStale ? undefined : currentLive,
      runningTournament: getRunningTournamentInfo(),
    };
  };

  const pushDiagnosticEvent = (agentId: number, event: string, data: unknown) => {
    const clients = diagnosticStreamClients.get(agentId);
    if (!clients) return;
    broadcastSseFrame(clients, event, data);
    if (clients.size === 0) diagnosticStreamClients.delete(agentId);
  };

  const markDiagnosticVersionDone = (versionId: number, nowSec: number) => {
    for (const [vid, doneAt] of completedDiagnosticVersions) {
      if (nowSec - doneAt > DIAGNOSTIC_STALE_SECONDS) completedDiagnosticVersions.delete(vid);
    }
    completedDiagnosticVersions.set(versionId, nowSec);
  };

  const isDiagnosticVersionDone = (versionId: number, nowSec: number): boolean => {
    const doneAt = completedDiagnosticVersions.get(versionId);
    if (doneAt === undefined) return false;
    if (nowSec - doneAt > DIAGNOSTIC_STALE_SECONDS) {
      completedDiagnosticVersions.delete(versionId);
      return false;
    }
    return true;
  };

  const setLiveDiagnostic = (payload: DiagnosticLivePayload) => {
    const nowSec = getNowSec();
    const prevSmoke = getActiveSmokeTesting();
    if ('done' in payload) {
      markDiagnosticVersionDone(payload.versionId, nowSec);
      const existing = liveDiagnosticsByAgent.get(payload.agentId);
      if (!existing || existing.versionId === payload.versionId) {
        liveDiagnosticsByAgent.delete(payload.agentId);
        if (!payload.tournament && !existing?.tournament && liveSmokeTesting) {
          if (liveSmokeTesting.versionId !== undefined) {
            if (liveSmokeTesting.versionId === payload.versionId) liveSmokeTesting = undefined;
          } else {
            const doneSlug = existing?.agentSlug ?? db.getAgentById(payload.agentId)?.slug;
            if (doneSlug && liveSmokeTesting.slug === doneSlug) liveSmokeTesting = undefined;
          }
        }
        pushDiagnosticEvent(payload.agentId, 'done', {versionId: payload.versionId});
      }
      if (!sameSmokeTest(getActiveSmokeTesting(), prevSmoke)) {
        liveUpdatedAt = nowSec;
        pushBattleEvent('live', buildLiveEventPayload(liveUpdatedAt));
      }
      options.onDiagnosticLive?.(payload, true);
      return;
    }
    if (isDiagnosticVersionDone(payload.versionId, nowSec)) return;
    const existing = liveDiagnosticsByAgent.get(payload.agentId);
    const transition =
      existing?.versionId !== payload.versionId ||
      existing.format !== payload.format ||
      existing.targetName !== payload.targetName ||
      existing.phase !== payload.phase;
    const startedAt = payload.startedAt ??
      (existing?.versionId === payload.versionId ? existing.startedAt : nowSec);
    const persp = payload.p1Lines && payload.p2Lines
      ? {p1Lines: payload.p1Lines.slice(), p2Lines: payload.p2Lines.slice()}
      : extractPerspectiveLogs(payload.lines);
    const snap: LiveDiagnostic = {
      ...payload,
      p1Lines: persp.p1Lines,
      p2Lines: persp.p2Lines,
      startedAt,
      updatedAt: nowSec,
    };
    liveDiagnosticsByAgent.set(snap.agentId, snap);
    pushDiagnosticEvent(snap.agentId, 'diagnostic', snap);
    if (!sameSmokeTest(getActiveSmokeTesting(), prevSmoke)) {
      liveUpdatedAt = nowSec;
      pushBattleEvent('live', buildLiveEventPayload(nowSec));
    }
    options.onDiagnosticLive?.(payload, transition);
  };

  const subscribeDiagnostic = (
    agentId: number,
    req: http.IncomingMessage,
    res: http.ServerResponse
  ) => {
    openSse(res, true);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    let clients = diagnosticStreamClients.get(agentId);
    if (!clients) {
      clients = new Set();
      diagnosticStreamClients.set(agentId, clients);
    }
    const cleanup = () => {
      const set = diagnosticStreamClients.get(agentId);
      if (!set) return;
      set.delete(res);
      if (set.size === 0) diagnosticStreamClients.delete(agentId);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    clients.add(res);
    const active = getLiveDiagnostic(agentId);
    if (active) {
      sendSse(res, 'diagnostic', active);
    } else {
      sendSse(res, 'idle', {agentId});
    }
  };

  const getArenaSecret = (): string | undefined =>
    options.arenaSecret ?? process.env.ARENA_SECRET;

  const getSessionSecret = (): string | undefined =>
    options.sessionSecret ?? options.auth?.getConfig()?.sessionSecret ?? process.env.SESSION_SECRET;

  const sendJsonWithEtag = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    payload: string
  ) => {
    const etag = `"${crypto.createHash('sha1').update(payload).digest('hex')}"`;
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('ETag', etag);
    if (util.matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
      res.statusCode = 304;
      res.end();
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(payload);
  };

  const getLiveDocument = (): LiveDocument => {
    const countsBySlot = db.getMatchCountsBySlot();
    const recentMatches = enrichMatchViews(
      publicDir, db, db.getRecentMatches(RECENT_MATCHES_LIMIT)
    );
    const updatedAt = liveUpdatedAt ?? recentMatches[0]?.completedAt ?? 0;
    return {
      ...buildLiveEventPayload(updatedAt),
      pageSize: RECENT_MATCHES_LIMIT,
      totalMatches: countsBySlot.all ?? recentMatches.length,
      countsBySlot,
      historyEndpoint: '/api/battles.json',
      recentMatches,
    };
  };

  const clearWatchdog = () => {
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = undefined;
    }
  };

  const clearLivePublishTimer = () => {
    if (livePublishTimer) {
      clearTimeout(livePublishTimer);
      livePublishTimer = undefined;
    }
    pendingLivePublish = undefined;
  };

  const closeAll = () => {
    clearWatchdog();
    clearLivePublishTimer();
    clearInterval(keepaliveTimer);
    for (const client of battleStreamClients) {
      if (!client.writableEnded && !client.destroyed) client.end();
    }
    battleStreamClients.clear();
    for (const client of statusStreamClients) {
      if (!client.writableEnded && !client.destroyed) client.end();
    }
    statusStreamClients.clear();
    for (const clients of tournamentStreamClients.values()) {
      for (const client of clients) {
        if (!client.writableEnded && !client.destroyed) client.end();
      }
    }
    tournamentStreamClients.clear();
    for (const clients of diagnosticStreamClients.values()) {
      for (const client of clients) {
        if (!client.writableEnded && !client.destroyed) client.end();
      }
    }
    diagnosticStreamClients.clear();
    liveDiagnosticsByAgent.clear();
    livePrivacyByMatch.clear();
    liveAuthorsCache = undefined;
  };

  const clearNonTournamentDiagnostics = () => {
    for (const [agentId, snap] of liveDiagnosticsByAgent) {
      if (snap.tournament) continue;
      liveDiagnosticsByAgent.delete(agentId);
      pushDiagnosticEvent(agentId, 'done', {versionId: snap.versionId});
    }
  };

  const armWatchdog = (seenAtSec: number) => {
    lastSeenAt = seenAtSec;
    watchdogTriggered = false;
    clearWatchdog();
    if (watchdogMillis <= 0) return;

    watchdogTimer = setTimeout(() => {
      watchdogTimer = undefined;
      if (watchdogTriggered || lastSeenAt === undefined) return;
      watchdogTriggered = true;
      clearLivePublishTimer();
      const stalledMatchId = latestReceivedLive?.matchId ?? currentLive?.matchId ?? lastMatchId;
      currentLive = undefined;
      latestReceivedLive = undefined;
      liveAuthorsCache = undefined;
      liveStale = true;
      liveRestarting = false;
      liveSmokeTesting = undefined;
      clearNonTournamentDiagnostics();
      liveUpdatedAt = getNowSec();
      pushBattleEvent('live', buildLiveEventPayload(liveUpdatedAt));
      Promise.resolve(
        options.onWatchdogTimeout?.({lastSeenAt, lastMatchId: stalledMatchId})
      ).catch(err => {
        console.error('Error in onWatchdogTimeout callback:', err);
      });
    }, watchdogMillis);
    watchdogTimer.unref();
  };

  if (options.armWatchdogOnStart) {
    armWatchdog(getNowSec());
  }

  // `/api/arena/*` is a trusted internal control plane authenticated by `ARENA_SECRET` where both
  // the server and the Mac mini / GCP Arena coordinators live in this repo and share TypeScript
  // wire types. Routes intentionally omit defensive field-by-field schema parsers on authenticated
  // payloads, enforcing only Bearer auth, body caps, lifecycle gates, `SAFE_ID_RE` path guards,
  // SHA-256 archive checks, and `pools` log/viewer privacy sanitization.
  const authenticateArena = (req: http.IncomingMessage, res: http.ServerResponse): boolean => {
    const expected = getArenaSecret();
    if (!expected) {
      sendJson(res, 503, {error: 'ARENA_SECRET is not configured on the server.'});
      return false;
    }
    const header = req.headers.authorization;
    const match = typeof header === 'string' ? /^Bearer\s+(\S+)$/i.exec(header.trim()) : undefined;
    if (!match || !safeSecretEquals(match[1], expected)) {
      sendJson(res, 401, {error: 'Unauthorized.'});
      return false;
    }
    lastContactAt = getNowSec();
    return true;
  };

  app.post('/api/arena/alert', async (req, res) => {
    if (!authenticateArena(req, res)) return;
    try {
      const body = await readJsonBody<StaffAlertPayload>(req, 64 * 1024);
      if (!body?.key || (!body.resolved && !body.message)) {
        sendJson(res, 400, {error: 'Invalid alert payload.'});
        return;
      }
      await Promise.resolve(options.onStaffAlert?.(body)).catch(err => {
        console.error('Error in onStaffAlert callback:', err);
      });
      sendJson(res, 200, {ok: true});
    } catch (err) {
      const status = (err as {status?: number}).status ?? 500;
      const message = err instanceof Error ? err.message : 'Alert dispatch failed.';
      sendJson(res, status, {error: message});
    }
  });

  app.get('/api/arena/pending-submissions', async (req, res) => {
    if (!authenticateArena(req, res)) return;
    try {
      const targetFilter = typeof req.query.target === 'string' ? req.query.target : '';
      const tourneyFilter = typeof req.query.tournament === 'string'
        ? req.query.tournament.trim()
        : '';

      const sessionSecret = getSessionSecret();
      const rawPending = db.getPendingSubmissions().filter(sub => {
        if (targetFilter === 'ladder') return sub.ladders.length > 0;
        if (targetFilter === 'tournament') return sub.tournaments.length > 0;
        return true;
      }).filter(sub => !tourneyFilter || sub.tournaments.includes(tourneyFilter));

      const neededLadders = new Set<string>();
      const neededTournaments = new Set<string>();
      for (const sub of rawPending) {
        if (targetFilter !== 'tournament') {
          for (const lid of sub.ladders) neededLadders.add(lid);
        }
        if (targetFilter !== 'ladder') {
          for (const tid of sub.tournaments) neededTournaments.add(tid);
        }
      }

      const sampleSmokeTeams = async (
        format: string,
        version?: string
      ): Promise<[string, string] | undefined> => {
        try {
          const pair = await teams.sampleSmokePair(
            format,
            max => crypto.randomInt(0, max),
            version,
            samplesDir
          );
          return [pair.t1Packed, pair.t2Packed];
        } catch {
          return undefined;
        }
      };

      const ladders = await Promise.all(
        db.getLadders().filter(l => l.status !== 'archived').map(async l => {
          const smokeTeams = l.team === 'harvested' && neededLadders.has(l.id)
            ? await sampleSmokeTeams(l.format, l.version)
            : undefined;
          return {
            id: l.id,
            slot: l.slot,
            name: l.name,
            format: l.format,
            version: l.version,
            team: l.team,
            min: l.min,
            teams: l.teams,
            status: l.status,
            ...(smokeTeams ? {smokeTeams} : {}),
          };
        })
      );
      const tournaments = await Promise.all(
        db.getTournaments().filter(t => t.status !== 'completed').map(async t => {
          // Harvested tournaments smoke-test strictly against public `pkmn/teams` runtime pools so
          // private harvested ladder pools are never exposed in smoke-test payloads or logs.
          const teamPool = t.team === 'pools' ? resolveTournamentTeamPool(db, t) : [];
          const smokeTeams = t.team === 'harvested' && neededTournaments.has(t.id)
            ? await sampleSmokeTeams(simOps.formatWithCustomRules(t.format, t.rules), t.version)
            : undefined;
          return {
            id: t.id,
            name: t.name,
            format: t.format,
            version: t.version,
            ...(t.team ? {team: t.team} : {}),
            ...(teamPool.length > 0 ? {teamPool} : {}),
            ...(smokeTeams ? {smokeTeams} : {}),
            customRules: t.rules,
            status: t.status,
            startsAt: t.startsAt,
          };
        })
      );

      const submissions = rawPending.map(sub => {
        let authToken: string | undefined;
        // Private artifact pull tokens are encrypted at rest with HKDF(SESSION_SECRET) and
        // decrypted only in-memory while serving the authenticated Arena worker pull queue;
        // applySubmissionStatus wipes auth_token_encoding from SQLite once pulled.
        if (sub.authTokenEncoding) {
          if (!sessionSecret) {
            throw new Error('SESSION_SECRET is required to decrypt pending submission authToken');
          }
          try {
            authToken = decryptSecret(sub.authTokenEncoding, sessionSecret);
          } catch (decryptErr) {
            console.error(
              `Failed decrypting authToken for pending version ${sub.versionId}:`,
              decryptErr
            );
            throw decryptErr;
          }
        }
        return {
          versionId: sub.versionId,
          agentId: sub.agentId,
          agentSlug: sub.agentSlug,
          agentName: sub.agentName,
          version: sub.version,
          package: sub.package,
          url: sub.url,
          sha256: sub.sha256,
          authToken,
          ladders: sub.ladders,
          tournaments: sub.tournaments,
          teamsByLadder: sub.teamsByLadder,
        };
      });
      sendJson(res, 200, {ladders, tournaments, submissions});
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error.';
      sendJson(res, 500, {error: message});
    }
  });

  app.get('/api/arena/artifacts/:id', (req, res) => {
    if (!authenticateArena(req, res)) return;
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const versionId = rawId && /^\d+$/.test(rawId) ? Number(rawId) : NaN;
    if (!Number.isSafeInteger(versionId) || versionId <= 0) {
      sendJson(res, 400, {error: 'Invalid versionId.'});
      return;
    }
    const ver = db.getVersionById(versionId);
    if (!ver) {
      sendJson(res, 404, {error: `Unknown versionId ${versionId}.`});
      return;
    }
    if (ver.smokeStatus !== 'passed') {
      sendJson(res, 409, {
        error: `Version ${versionId} is "${ver.smokeStatus}" and not activated for archival.`,
      });
      return;
    }
    const agent = db.getAgentById(ver.agentId);
    if (!agent) {
      sendJson(res, 404, {error: `Unknown agentId ${ver.agentId}.`});
      return;
    }
    let authToken: string | undefined;
    if (ver.authTokenEncoding) {
      const sessionSecret = getSessionSecret();
      if (!sessionSecret) {
        sendJson(res, 500, {error: 'SESSION_SECRET is required to decrypt artifact authToken.'});
        return;
      }
      try {
        authToken = decryptSecret(ver.authTokenEncoding, sessionSecret);
      } catch (err) {
        console.error(`Failed decrypting authToken for activated version ${versionId}:`, err);
        sendJson(res, 500, {error: `Failed decrypting authToken for version ${versionId}.`});
        return;
      }
    }
    sendJson(res, 200, {
      versionId: ver.id,
      agentId: ver.agentId,
      agentSlug: agent.slug,
      agentName: agent.name,
      version: ver.version,
      package: ver.package,
      url: ver.url,
      sha256: ver.sha256,
      ...(authToken !== undefined ? {authToken} : {}),
    });
  });

  app.post('/api/arena/artifacts/:id/archived', (req, res) => {
    if (!authenticateArena(req, res)) return;
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const versionId = rawId && /^\d+$/.test(rawId) ? Number(rawId) : NaN;
    if (!Number.isSafeInteger(versionId) || versionId <= 0) {
      sendJson(res, 400, {error: 'Invalid versionId.'});
      return;
    }
    db.clearVersionAuthToken(versionId);
    sendJson(res, 200, {ok: true});
  });

  app.post('/api/arena/submission-status', async (req, res) => {
    if (!authenticateArena(req, res)) return;

    try {
      const body = await readJsonBody<SubmissionStatusPayload>(req, MAX_GAME_COMPLETE_BODY_BYTES);
      const result = db.applySubmissionStatus({
        ...body,
        smokeError: body.smokeError?.slice(0, 16_384),
        now: getNowSec(),
      });
      const nowSec = getNowSec();
      markDiagnosticVersionDone(result.version.id, nowSec);
      const prevSmoke = getActiveSmokeTesting();
      if (liveSmokeTesting) {
        if (liveSmokeTesting.versionId !== undefined) {
          if (liveSmokeTesting.versionId === result.version.id) liveSmokeTesting = undefined;
        } else if (
          result.version.ladders.length > 0 &&
          liveSmokeTesting.slug === result.agent.slug
        ) {
          liveSmokeTesting = undefined;
        }
      }
      const existingDiag = liveDiagnosticsByAgent.get(result.agent.id);
      if (!existingDiag || existingDiag.versionId === result.version.id) {
        if (existingDiag) liveDiagnosticsByAgent.delete(result.agent.id);
        pushDiagnosticEvent(result.agent.id, 'done', {versionId: result.version.id});
      }
      if (!sameSmokeTest(getActiveSmokeTesting(), prevSmoke)) {
        liveUpdatedAt = nowSec;
        pushBattleEvent('live', buildLiveEventPayload(liveUpdatedAt));
      }

      Promise.resolve(options.onSubmissionStatus?.(result)).catch(err => {
        console.error('Error in onSubmissionStatus callback:', err);
      });
      Promise.resolve(options.onUpdate?.('submission-status')).catch(err => {
        console.error('Error in onUpdate callback:', err);
      });

      sendJson(res, 200, {
        ok: true,
        versionId: result.version.id,
        smokeStatus: result.version.smokeStatus,
        retiredByLadder: result.retiredByLadder,
      });
    } catch (err) {
      const status = (err as {status?: number}).status ?? 500;
      const message = err instanceof Error ? err.message : 'Submission status update failed.';
      sendJson(res, status, {error: message});
    }
  });

  app.post('/api/arena/diagnostic-live', async (req, res) => {
    if (!authenticateArena(req, res)) return;

    const nowSec = getNowSec();
    try {
      const body = await readJsonBody<DiagnosticLivePayload>(req, MAX_MATCH_COMPLETE_BODY_BYTES);
      if (!body.tournament) armWatchdog(nowSec);
      setLiveDiagnostic(body);
      sendJson(res, 200, {ok: true});
    } catch (err) {
      const status = (err as {status?: number}).status ?? 500;
      const message = err instanceof Error ? err.message : 'Diagnostic live update failed.';
      sendJson(res, status, {error: message});
    }
  });

  const publishLiveFrame = (nextLive: LiveMatch, updatedAt: number, restarting: boolean) => {
    currentLive = nextLive;
    liveStale = false;
    liveRestarting = restarting;
    liveSmokeTesting = undefined;
    clearNonTournamentDiagnostics();
    liveUpdatedAt = updatedAt;
    pushBattleEvent('live', buildLiveEventPayload(updatedAt));
    if (currentLive.matchId !== lastNotifiedMatchId) {
      lastNotifiedMatchId = currentLive.matchId;
      Promise.resolve(options.onLiveMatch?.(currentLive)).catch(err => {
        console.error('Error in onLiveMatch callback:', err);
      });
    }
  };

  app.post('/api/arena/heartbeat', async (req, res) => {
    if (!authenticateArena(req, res)) return;

    const nowSec = getNowSec();
    try {
      const body = await readJsonBody<HeartbeatPayload>(req);
      lastHeartbeatAt = nowSec;
      if (body.system) {
        lastArenaSystem = body.system;
      }
      if (body.scheduler) {
        lastSchedulerSnapshot = body.scheduler;
      }
      const prevLive = latestReceivedLive ?? currentLive;
      if ('idle' in body && body.idle === true) {
        clearLivePublishTimer();
        currentLive = undefined;
        latestReceivedLive = undefined;
        liveAuthorsCache = undefined;
        liveStale = false;
        liveRestarting = Boolean(body.restarting);
        liveSmokeTesting = body.smokeTesting
          ? {
            slug: body.smokeTesting.slug,
            name: body.smokeTesting.name,
            ...(body.smokeTesting.versionId !== undefined
              ? {versionId: body.smokeTesting.versionId}
              : {}),
          }
          : undefined;
        if (!liveSmokeTesting) {
          clearNonTournamentDiagnostics();
        }
        liveUpdatedAt = nowSec;
        armWatchdog(nowSec);
        pushBattleEvent('live', buildLiveEventPayload(nowSec));
        options.onHeartbeat?.({
          at: nowSec,
          system: lastArenaSystem,
          transition: prevLive !== undefined,
        });
        sendJson(res, 200, {ok: true, updatedAt: nowSec});
        return;
      }

      const frame = {...body} as LiveMatchInput & {
        system?: unknown;
        scheduler?: unknown;
        restarting?: unknown;
      };
      delete frame.system;
      delete frame.scheduler;
      delete frame.restarting;
      if (
        latestReceivedLive?.matchId === frame.matchId &&
        (frame.game < latestReceivedLive.game ||
          (frame.game === latestReceivedLive.game &&
            frame.heartbeatSeq < latestReceivedLive.heartbeatSeq))
      ) {
        armWatchdog(nowSec);
        options.onHeartbeat?.({at: nowSec, system: lastArenaSystem, live: latestReceivedLive});
        sendJson(res, 200, {ok: true, updatedAt: liveUpdatedAt ?? nowSec});
        return;
      }

      const ladder = db.getLadder(frame.ladderId);
      const allowViewer = isLadderPublic(ladder);
      const authorsByHash = allowViewer && ladder?.team === 'pools'
        ? getMatchAuthorsByHash(frame.matchId, ladder)
        : undefined;
      const sameActiveTurn = (
        latestReceivedLive?.matchId === frame.matchId &&
        latestReceivedLive.game === frame.game &&
        latestReceivedLive.phase === frame.phase &&
        latestReceivedLive.turn === frame.turn &&
        latestReceivedLive.activeSlot === frame.activeSlot
      );
      const prevMatchStartedAt = latestReceivedLive?.matchId === frame.matchId
        ? latestReceivedLive.startedAt
        : undefined;
      const startedAt = frame.startedAt && frame.startedAt > 0
        ? frame.startedAt
        : prevMatchStartedAt ?? nowSec;
      const turnStartedAt = frame.turnStartedAt && frame.turnStartedAt > 0
        ? frame.turnStartedAt
        : sameActiveTurn
          ? latestReceivedLive!.turnStartedAt
          : nowSec;

      const privacyState = allowViewer
        ? undefined
        : getOrCreateLivePrivacyState(frame.matchId, frame.game);

      const nextLive = sanitizeLiveMatch(
        {...frame, startedAt, turnStartedAt},
        allowViewer,
        {slot: ladder?.slot, privacyState, random, authorsByHash}
      );
      latestReceivedLive = nextLive;
      lastMatchId = frame.matchId;
      const nextRestarting = Boolean(body.restarting);
      armWatchdog(nowSec);

      // Delay non-`random` publication (both SSE and `/api/live.json`) by a small random window in
      // production so spectator arrival-time polling cannot bypass live turn-duration jitter.
      // When a timer is already armed, update the pending frame in place instead of resetting the
      // timer so rapid sub-500 ms turns coalesce rather than starving live updates indefinitely.
      if (allowViewer || liveBroadcastDelayMaxMillis <= 0) {
        clearLivePublishTimer();
        publishLiveFrame(nextLive, nowSec, nextRestarting);
      } else {
        pendingLivePublish = {frame: nextLive, updatedAt: nowSec, restarting: nextRestarting};
        if (!livePublishTimer) {
          const delayMillis = Math.floor(random() * (liveBroadcastDelayMaxMillis + 1));
          if (delayMillis > 0) {
            livePublishTimer = setTimeout(() => {
              livePublishTimer = undefined;
              const pending = pendingLivePublish;
              pendingLivePublish = undefined;
              if (pending) publishLiveFrame(pending.frame, pending.updatedAt, pending.restarting);
            }, delayMillis);
            livePublishTimer.unref();
          } else {
            pendingLivePublish = undefined;
            publishLiveFrame(nextLive, nowSec, nextRestarting);
          }
        }
      }

      const transition = prevLive?.matchId !== nextLive.matchId ||
        prevLive?.game !== nextLive.game;
      options.onHeartbeat?.({at: nowSec, system: lastArenaSystem, live: nextLive, transition});
      sendJson(res, 200, {ok: true, updatedAt: nowSec});
    } catch (err) {
      const status = (err as {status?: number}).status ?? 500;
      const message = err instanceof Error ? err.message : 'Heartbeat processing failed.';
      sendJson(res, status, {error: message});
    }
  });

  app.post('/api/arena/match-complete', async (req, res) => {
    if (!authenticateArena(req, res)) return;

    try {
      const body = await readJsonBody<MatchCompletePayload>(req, MAX_MATCH_COMPLETE_BODY_BYTES);
      const match = body.match;
      if (!match?.id || !match.ladderId) {
        sendJson(res, 400, {error: 'Invalid match payload.'});
        return;
      }
      const targetLadder = db.getLadder(match.ladderId);
      if (targetLadder?.status === 'upcoming') {
        sendJson(res, 409, {
          error: `Ladder "${match.ladderId}" is upcoming and does not accept completed matches.`,
        });
        return;
      }

      const checkLog = (key: string, val?: string) => {
        if (val === undefined) return undefined;
        if (Buffer.byteLength(val, 'utf8') > MAX_TOURNAMENT_LOG_BYTES) {
          console.warn(
            `Skipping oversized ${key} on match "${match.id}" (> 1 MiB) while preserving rating`
          );
          return undefined;
        }
        return val;
      };
      const rawG1Log = checkLog('game1Log', body.game1Log);
      const rawG2Log = checkLog('game2Log', body.game2Log);

      const g1Health = match.p1Game1Pokemon || match.p2Game1Pokemon
        ? extractBattlePokemonHealth({
          format: targetLadder?.format,
          p1Pokemon: match.p1Game1Pokemon,
          p2Pokemon: match.p2Game1Pokemon,
          finished: true,
        })
        : undefined;
      const g2Health = match.p1Game2Pokemon || match.p2Game2Pokemon
        ? extractBattlePokemonHealth({
          format: targetLadder?.format,
          p1Pokemon: match.p1Game2Pokemon,
          p2Pokemon: match.p2Game2Pokemon,
          finished: true,
        })
        : undefined;
      const allowExactWinHistory = isLadderPublic(targetLadder);
      const matchPrivacy = livePrivacyByMatch.get(match.id);
      const game1WinHistory = allowExactWinHistory
        ? (match.game1WinHistory?.length ? match.game1WinHistory : undefined)
        : sanitizeWinHistory(match.game1WinHistory, matchPrivacy?.g1, random);
      const game2WinHistory = allowExactWinHistory
        ? (match.game2WinHistory?.length ? match.game2WinHistory : undefined)
        : sanitizeWinHistory(match.game2WinHistory, matchPrivacy?.g2, random);
      const sanitizedMatch: db.CompletedMatchPayload = {
        ...match,
        p1Game1Pokemon: g1Health && g1Health.p1.length > 0 ? g1Health.p1 : undefined,
        p2Game1Pokemon: g1Health && g1Health.p2.length > 0 ? g1Health.p2 : undefined,
        p1Game2Pokemon: g2Health && g2Health.p1.length > 0 ? g2Health.p1 : undefined,
        p2Game2Pokemon: g2Health && g2Health.p2.length > 0 ? g2Health.p2 : undefined,
        game1WinHistory,
        game2WinHistory,
      };

      const {duplicate, archivedLadder} = db.recordCompletedMatch({match: sanitizedMatch});
      livePrivacyByMatch.delete(match.id);

      const ladderRow = db.getLadder(match.ladderId);
      if (
        (ladderRow?.team === 'random' || ladderRow?.team === 'pools') &&
        SAFE_ID_RE.test(match.id)
      ) {
        const isPublic = isLadderPublic(ladderRow);
        if (ladderRow.team === 'pools' && isPublic) {
          promotePoolsLogs(publicDir, ladderRow.id);
        }
        const ladderDir = isPublic
          ? path.join(publicDir, 'arena', 'ladders', ladderRow.id)
          : path.join(publicDir, 'arena', 'ladders', '.private', ladderRow.id);
        const g1Path = path.join(ladderDir, `${match.id}a.log.json`);
        const g2Path = path.join(ladderDir, `${match.id}b.log.json`);
        if (rawG1Log !== undefined && (!duplicate || !fs.existsSync(g1Path))) {
          util.writeFileAtomic(g1Path, rawG1Log.endsWith('\n') ? rawG1Log : `${rawG1Log}\n`);
        }
        if (rawG2Log !== undefined && (!duplicate || !fs.existsSync(g2Path))) {
          util.writeFileAtomic(g2Path, rawG2Log.endsWith('\n') ? rawG2Log : `${rawG2Log}\n`);
        }
      }

      const nowSec = getNowSec();
      lastMatchId = match.id;
      const clearedLive =
        currentLive?.matchId === match.id || latestReceivedLive?.matchId === match.id;
      if (clearedLive) {
        clearLivePublishTimer();
        currentLive = undefined;
        latestReceivedLive = undefined;
      }
      liveStale = false;
      liveUpdatedAt = nowSec;
      armWatchdog(nowSec);

      if (!duplicate) {
        const saved = db.getMatch(match.id);
        const countsBySlot = db.getMatchCountsBySlot();
        pushBattleEvent('match', {
          ...buildLiveEventPayload(nowSec),
          match: saved ? enrichMatchViews(publicDir, db, [saved])[0] : undefined,
          totalMatches: countsBySlot.all ?? 0,
          countsBySlot,
        });
        Promise.resolve(options.onUpdate?.('match-complete')).catch(err => {
          console.error('Error in onUpdate callback:', err);
        });
      } else if (clearedLive) {
        pushBattleEvent('live', buildLiveEventPayload(nowSec));
        options.onHeartbeat?.({at: nowSec, system: lastArenaSystem, transition: true});
      }

      sendJson(res, 200, {ok: true, duplicate, archivedLadder});
    } catch (err) {
      const status = (err as {status?: number}).status ?? 500;
      const message = err instanceof Error ? err.message : 'Match completion failed.';
      sendJson(res, status, {error: message});
    }
  });

  app.post('/api/arena/tournaments/:id/broadcast', async (req, res) => {
    if (!authenticateArena(req, res)) return;

    const rawId = decodeRouteParam(req.params.id);
    const tournament = db.getTournament(rawId);
    if (!tournament) {
      sendJson(res, 404, {error: `Unknown tournament "${rawId}".`});
      return;
    }

    const nowSec = getNowSec();
    try {
      const body = await readJsonBody<TournamentBroadcastPayload>(req);
      if ('off' in body && body.off === true) {
        const statusChanged =
          body.tournamentStatus === 'completed' && tournament.status !== 'completed';
        if (statusChanged) {
          db.setTournamentStatus(tournament.id, 'completed', nowSec);
        }
        broadcastsByTournament.delete(tournament.id);
        for (const key of lastNotifiedGameByTable.keys()) {
          if (key.startsWith(`${tournament.id}:`)) lastNotifiedGameByTable.delete(key);
        }
        pushTournamentEvent(tournament.id, 'broadcast-end', {
          tournamentId: tournament.id,
          updatedAt: nowSec,
          ...(statusChanged ? {status: 'completed'} : {}),
        });
        if (statusChanged) {
          pushBattleEvent('live', buildLiveEventPayload(nowSec));
          Promise.resolve(options.onUpdate?.('tournament-status')).catch(err => {
            console.error('Error in onUpdate callback:', err);
          });
        }
        sendJson(res, 200, {ok: true, updatedAt: nowSec});
        return;
      }

      if (tournament.status === 'completed') {
        sendJson(res, 409, {
          error: `Tournament "${tournament.id}" is already completed.`,
        });
        return;
      }

      const tableUpdate = body as Exclude<TournamentBroadcastPayload, {off: true}>;
      const tableNum = tableUpdate.table;
      const maxTables = Math.min(64, Math.max(tournament.parallelTables, tableNum));
      let existing = broadcastsByTournament.get(tournament.id);
      if (!existing) {
        const defaultInc = turnIncrementSeconds(tournament.format, tournament.rules);
        existing = normalizeLiveBroadcast(
          {
            tournamentId: tournament.id,
            updatedAt: nowSec,
            tables: Array.from({length: maxTables}, (_, idx) => ({
              table: idx + 1,
              label: `Table ${idx + 1}`,
              idle: true,
              live: false,
            })),
            seriesLeftHtml: '',
            seriesRightHtml: '',
            p1: {name: '—', bankSeconds: 0, thinking: false, incrementSeconds: defaultInc},
            p2: {name: '—', bankSeconds: 0, thinking: false, incrementSeconds: defaultInc},
            lines: [],
            live: false,
          },
          nowSec
        );
      }

      const tables = existing.tables.slice();
      while (tables.length < maxTables) {
        const nextNum = tables.length + 1;
        tables.push({table: nextNum, label: `Table ${nextNum}`, idle: true, live: false});
      }
      const idx = tables.findIndex(tb => tb.table === tableNum);
      const prev = idx >= 0
        ? tables[idx]
        : {table: tableNum, label: `Table ${tableNum}`, idle: true, live: false};
      const label = tableUpdate.label?.trim() || prev.label;

      if ('idle' in tableUpdate && tableUpdate.idle === true) {
        const idleTable: BroadcastTable = {
          table: tableNum,
          label,
          idle: true,
          live: false,
          updatedAt: nowSec,
        };
        if (idx >= 0) tables[idx] = idleTable;
        else tables.push(idleTable);
        lastNotifiedGameByTable.delete(`${tournament.id}:${tableNum}`);
        const normalized = normalizeLiveBroadcast({...existing, updatedAt: nowSec, tables}, nowSec);
        broadcastsByTournament.set(tournament.id, normalized);
        pushTournamentEvent(tournament.id, 'table-idle', {
          table: tableNum,
          label,
          updatedAt: nowSec,
          broadcast: normalized,
        });
        sendJson(res, 200, {ok: true, updatedAt: nowSec});
        return;
      }

      const active = tableUpdate as Extract<TournamentBroadcastPayload, {mode?: 'load' | 'append'}>;
      const mode = active.mode === 'append' ? 'append' : 'load';
      const rawP1 = active.p1 ?? prev.p1;
      const rawP2 = active.p2 ?? prev.p2;
      if (!rawP1 || !rawP2) {
        sendJson(res, 400, {error: 'Broadcast update requires p1 and p2 player state.'});
        return;
      }
      const p1 = {...rawP1};
      const p2 = {...rawP2};
      if (p1.team) p1.team = teams.humanizePackedTeam(p1.team, tournament.format);
      if (p2.team) p2.team = teams.humanizePackedTeam(p2.team, tournament.format);
      if (mode === 'append') {
        if (!p1.pokemon && prev.p1?.pokemon) p1.pokemon = prev.p1.pokemon;
        if (!p2.pokemon && prev.p2?.pokemon) p2.pokemon = prev.p2.pokemon;
        if (!p1.info && prev.p1?.info) p1.info = prev.p1.info;
        if (!p2.info && prev.p2?.info) p2.info = prev.p2.info;
      }
      const winHistory = active.winHistory ?? (mode === 'append' ? prev.winHistory : undefined);
      const incomingLines = active.lines?.slice(-MAX_TABLE_LINES) ?? [];
      const stage = active.stage ?? prev.stage;
      const cycle = active.cycle ?? (mode === 'append' ? prev.cycle : undefined);
      const matchupGame = active.matchupGame ?? (mode === 'append' ? prev.matchupGame : undefined);
      const gameId = active.gameId ?? (mode === 'append' ? prev.gameId : undefined);
      const game = active.game ?? (mode === 'append' ? prev.game : undefined);
      const bestOf = active.bestOf ?? (mode === 'append' ? prev.bestOf : tournament.bestOf);
      const summaries = active.summaries ?? (mode === 'append' ? prev.summaries : undefined);

      const prevLines = prev.lines ?? [];
      const mergedLines = mode === 'append'
        ? [...prevLines, ...incomingLines].slice(-MAX_TABLE_LINES)
        : incomingLines.slice(-MAX_TABLE_LINES);
      const hasBoundarySplit = (lines: readonly string[]): boolean => {
        const len = lines.length;
        return Boolean(
          (len >= 1 && lines[len - 1]?.startsWith('|split|')) ||
          (len >= 2 && lines[len - 2]?.startsWith('|split|'))
        );
      };
      const chunkPersp = mode === 'append' ? extractPerspectiveLogs(incomingLines) : undefined;
      const canAppendPersp = Boolean(
        chunkPersp &&
        !prev.idle &&
        prev.p1Lines &&
        prev.p2Lines &&
        prevLines.length + incomingLines.length <= MAX_TABLE_LINES &&
        !hasBoundarySplit(prevLines) &&
        !hasBoundarySplit(incomingLines)
      );
      const mergedPersp = canAppendPersp && chunkPersp
        ? {
          p1Lines: [...prev.p1Lines!, ...chunkPersp.p1Lines],
          p2Lines: [...prev.p2Lines!, ...chunkPersp.p2Lines],
        }
        : extractPerspectiveLogs(mergedLines);

      const nextTable: BroadcastTable = {
        table: tableNum,
        label,
        idle: false,
        gameId,
        stage,
        cycle,
        matchupGame,
        ...(game !== undefined ? {game} : {}),
        ...(bestOf !== undefined && bestOf > 1 ? {bestOf} : {}),
        ...(summaries !== undefined ? {summaries} : {}),
        p1,
        p2,
        lines: mergedLines,
        p1Lines: mergedPersp.p1Lines,
        p2Lines: mergedPersp.p2Lines,
        ...(winHistory && winHistory.length > 0 ? {winHistory} : {}),
        live: active.live ?? true,
        updatedAt: nowSec,
      };
      const defaults = buildDefaultTableHeaders(nextTable, tournament.superfinalPoints);
      nextTable.seriesLeftHtml = mode === 'append' && prev.seriesLeftHtml
        ? prev.seriesLeftHtml
        : defaults.left;
      nextTable.seriesRightHtml = mode === 'append' && prev.seriesRightHtml
        ? prev.seriesRightHtml
        : defaults.right;

      if (idx >= 0) tables[idx] = nextTable;
      else tables.push(nextTable);
      const normalized = normalizeLiveBroadcast({...existing, updatedAt: nowSec, tables}, nowSec);
      broadcastsByTournament.set(tournament.id, normalized);

      if (mode === 'append' && canAppendPersp && chunkPersp) {
        pushTournamentEvent(tournament.id, 'table-append', {
          table: tableNum,
          lines: incomingLines,
          p1Lines: chunkPersp.p1Lines,
          p2Lines: chunkPersp.p2Lines,
          p1: nextTable.p1,
          p2: nextTable.p2,
          ...(nextTable.winHistory ? {winHistory: nextTable.winHistory} : {}),
          live: nextTable.live,
          updatedAt: nowSec,
        });
      } else {
        pushTournamentEvent(tournament.id, 'table-load', {
          table: nextTable,
          broadcast: normalized,
          minisprites: util.collectTeamMinispriteCoords([nextTable.p1?.team, nextTable.p2?.team]),
        });
        if (nextTable.live !== false && nextTable.p1?.slug && nextTable.p2?.slug) {
          const tableKey = `${tournament.id}:${tableNum}`;
          const gameKey = nextTable.gameId ?? [
            nextTable.p1.slug,
            nextTable.p2.slug,
            nextTable.stage ?? '',
            nextTable.cycle ?? '',
            nextTable.matchupGame ?? '',
          ].join(':');
          if (lastNotifiedGameByTable.get(tableKey) !== gameKey) {
            lastNotifiedGameByTable.set(tableKey, gameKey);
            Promise.resolve(options.onLiveTournamentGame?.({
              tournamentId: tournament.id,
              tournamentName: tournament.name,
              table: tableNum,
              label: nextTable.label,
              gameId: nextTable.gameId,
              stage: nextTable.stage,
              p1: {
                slug: nextTable.p1.slug,
                name: nextTable.p1.name,
                version: nextTable.p1.version,
              },
              p2: {
                slug: nextTable.p2.slug,
                name: nextTable.p2.name,
                version: nextTable.p2.version,
              },
            })).catch(err => {
              console.error('Error in onLiveTournamentGame callback:', err);
            });
          }
        }
      }

      sendJson(res, 200, {ok: true, updatedAt: nowSec});
    } catch (err) {
      const status = (err as {status?: number}).status ?? 500;
      const message = err instanceof Error ? err.message : 'Tournament broadcast update failed.';
      sendJson(res, status, {error: message});
    }
  });

  app.post('/api/arena/tournaments/:id/game-complete', async (req, res) => {
    if (!authenticateArena(req, res)) return;

    const rawId = decodeRouteParam(req.params.id);
    const tournament = db.getTournament(rawId);
    if (!tournament) {
      sendJson(res, 404, {error: `Unknown tournament "${rawId}".`});
      return;
    }

    try {
      const body = await readJsonBody<TournamentGameCompletePayload>(
        req,
        MAX_GAME_COMPLETE_BODY_BYTES
      );
      const game: db.CompletedTournamentGamePayload = {
        ...body.game,
        tournamentId: tournament.id,
        games: body.game.games.map(gm => {
          if (!gm.p1?.pokemon && !gm.p2?.pokemon) return gm;
          const health = extractBattlePokemonHealth({
            format: tournament.format,
            p1Pokemon: gm.p1?.pokemon,
            p2Pokemon: gm.p2?.pokemon,
            finished: true,
          });
          return {
            ...gm,
            ...(gm.p1
              ? {p1: {...gm.p1, pokemon: health.p1.length > 0 ? health.p1 : undefined}}
              : {}),
            ...(gm.p2
              ? {p2: {...gm.p2, pokemon: health.p2.length > 0 ? health.p2 : undefined}}
              : {}),
          };
        }),
      };

      const nextStatus = body.tournamentStatus;
      if (
        nextStatus !== undefined &&
        ((tournament.status === 'completed' && nextStatus !== 'completed') ||
          (tournament.status === 'running' && nextStatus === 'scheduled'))
      ) {
        sendJson(res, 409, {
          error: `Cannot regress tournament status from "${tournament.status}" ` +
            `to "${nextStatus}".`,
        });
        return;
      }

      if (body.logs) {
        for (const entry of body.logs) {
          if (Buffer.byteLength(entry, 'utf8') > MAX_TOURNAMENT_LOG_BYTES) {
            sendJson(res, 413, {error: 'Tournament game log exceeds 1 MiB limit.'});
            return;
          }
        }
      }

      const {duplicate} = db.recordCompletedTournamentGame(game);

      const tourDir = path.join(publicDir, 'arena', 'tournaments', tournament.id);
      const writeLogIfNeeded = (fileName: string, content: string) => {
        const p = path.join(tourDir, fileName);
        if (!duplicate || !fs.existsSync(p)) {
          util.writeFileAtomic(p, content.endsWith('\n') ? content : `${content}\n`);
        }
      };
      if (body.logs) {
        if (body.logs.length === 1 && game.games.length <= 1) {
          writeLogIfNeeded(`${game.id}.log.json`, body.logs[0]);
        } else {
          body.logs.forEach((content, idx) => {
            writeLogIfNeeded(`${game.id}-g${idx + 1}.log.json`, content);
          });
        }
      }

      const statusChanged = nextStatus !== undefined && nextStatus !== tournament.status;
      if (statusChanged && nextStatus) {
        db.setTournamentStatus(tournament.id, nextStatus, game.completedAt);
      }

      if (nextStatus === 'completed') {
        broadcastsByTournament.delete(tournament.id);
      } else {
        const existing = broadcastsByTournament.get(tournament.id);
        if (existing) {
          const tableNum = body.table;
          const lastGame = game.games[game.games.length - 1];
          const tables = existing.tables.map(tb => {
            if ((tableNum && tb.table === tableNum) || (tb.gameId && tb.gameId === game.id)) {
              return {
                ...tb,
                live: false,
                p1: tb.p1
                  ? {
                    ...tb.p1,
                    thinking: false,
                    bankSeconds: lastGame?.p1?.bankSeconds ?? tb.p1.bankSeconds,
                  }
                  : undefined,
                p2: tb.p2
                  ? {
                    ...tb.p2,
                    thinking: false,
                    bankSeconds: lastGame?.p2?.bankSeconds ?? tb.p2.bankSeconds,
                  }
                  : undefined,
                updatedAt: game.completedAt,
              };
            }
            return tb;
          });
          broadcastsByTournament.set(
            tournament.id,
            normalizeLiveBroadcast({...existing, updatedAt: game.completedAt, tables}, getNowSec())
          );
        }
      }

      const updatedRow = db.getTournament(tournament.id)!;
      const doc = buildTournamentDocument(db, publicDir, updatedRow, 0, {includeGames: false});
      const savedGame = db.getTournamentGame(game.id);
      const enrichedGame = savedGame
        ? enrichTournamentGame(publicDir, tournament.id, savedGame, undefined, tournament.format)
        : undefined;

      pushTournamentEvent(tournament.id, 'game-complete', {
        duplicate,
        game: enrichedGame,
        completedGames: doc.completedGames,
        status: doc.status,
        completedAt: doc.completedAt,
        archiveHref: doc.archiveHref,
        standings: doc.standings,
        crosstable: doc.crosstable,
        broadcast: broadcastsByTournament.get(tournament.id),
        minisprites: util.collectTeamMinispriteCoords([
          enrichedGame?.p1.team,
          enrichedGame?.p2.team,
        ]),
      });

      if (statusChanged) {
        pushBattleEvent('live', buildLiveEventPayload(getNowSec()));
        Promise.resolve(options.onUpdate?.('tournament-status')).catch(err => {
          console.error('Error in onUpdate callback:', err);
        });
      }

      if (!duplicate) {
        Promise.resolve(options.onUpdate?.('tournament-game-complete')).catch(err => {
          console.error('Error in onUpdate callback:', err);
        });
      }

      sendJson(res, 200, {
        ok: true,
        duplicate,
        gameId: game.id,
        logHref: enrichedGame?.logHref,
        gameLogHrefs: enrichedGame?.games.map(gm => gm.logHref),
      });
    } catch (err) {
      const status = (err as {status?: number}).status ?? 500;
      const message = err instanceof Error ? err.message : 'Tournament game completion failed.';
      sendJson(res, status, {error: message});
    }
  });

  app.put('/api/arena/ladders/:id/archive', async (req, res) => {
    if (!authenticateArena(req, res)) return;

    const rawId = decodeRouteParam(req.params.id);
    const ladder = db.getLadder(rawId);
    if (!ladder) {
      req.resume();
      sendJson(res, 404, {error: `Unknown ladder "${rawId}".`});
      return;
    }
    if (ladder.team !== 'pools' && ladder.team !== 'random') {
      req.resume();
      sendJson(res, 400, {
        error:
          'Full battle log archives are only published for random or team-pool (pools) ladders.',
      });
      return;
    }
    if (ladder.team === 'pools' && !isPoolsLadderPublic(ladder)) {
      req.resume();
      sendJson(res, 409, {
        error:
          'Full battle log archives can only be published once the ladder is settling or archived.',
      });
      return;
    }

    const expectedSha = typeof req.headers['x-content-sha256'] === 'string'
      ? req.headers['x-content-sha256'].trim()
      : undefined;
    if (expectedSha && !/^[0-9a-fA-F]{64}$/.test(expectedSha)) {
      req.resume();
      sendJson(res, 400, {error: 'x-content-sha256 must be a 64-character hex string.'});
      return;
    }

    const fileName = `${ladder.id}-logs.tar.zst`;
    const destPath = path.join(publicDir, 'arena', 'ladders', ladder.id, fileName);
    try {
      if (ladder.team === 'pools') {
        promotePoolsLogs(publicDir, ladder.id);
      }
      const {bytes, sha256} = await streamBinaryArchive(req, destPath, expectedSha);
      await Promise.resolve(options.onUpdate?.('archive-published'));
      const idEnc = encodeURIComponent(ladder.id);
      sendJson(res, 200, {
        ok: true,
        ladderId: ladder.id,
        archiveHref: `/arena/ladders/${idEnc}/${encodeURIComponent(fileName)}`,
        ...(ladder.team === 'pools' ? {teamsHref: `/arena/ladders/${idEnc}/teams.json`} : {}),
        bytes,
        sha256,
      });
    } catch (err) {
      const status = (err as {status?: number}).status ?? 500;
      const message = err instanceof Error ? err.message : 'Ladder archive upload failed.';
      sendJson(res, status, {error: message});
    }
  });

  app.get('/api/arena/ladders', (req, res) => {
    if (!authenticateArena(req, res)) return;

    const ladders = db.getPlayableLadders().map(l => {
      const entries = db.getLeaderboardEntries(l.id).map(e => ({
        versionId: e.versionId,
        agentId: e.agentId,
        agentSlug: e.agentSlug,
        agentName: e.agentName,
        version: e.version,
        elo: e.elo,
        se: e.se,
        matches: e.matches,
        ...(e.rankedAt !== undefined ? {rankedAt: e.rankedAt} : {}),
        role: e.role,
        ...(e.matchmakingWeight !== undefined ? {matchmakingWeight: e.matchmakingWeight} : {}),
      }));
      const playableEntries = entries.filter(e => e.role !== 'retired');
      const playableAgents = new Set(playableEntries.map(e => e.agentId));
      // On a `settling` `pools` ladder, retain all locked seasonal rosters in `agent_ladder_teams`
      // so 2-3 remaining active agents can finish settling without deadlocking when another
      // competitor is quarantined or disabled.
      const roster = l.team === 'pools'
        ? db.getPlayableRosterForLadder(l.id, l.status, playableAgents)
          .map(r => ({
            agentId: r.agentId,
            agentName: r.agentName,
            teams: r.teams.map(t => t.packed),
            teamUses: r.teams.map(t => t.uses),
          }))
        : undefined;
      const poolExposure = l.team === 'pools'
        ? db.getPoolRosterExposureForLadder(l.id, playableEntries.map(e => e.versionId))
        : undefined;

      return {
        id: l.id,
        slot: l.slot,
        format: l.format,
        version: l.version,
        team: l.team,
        status: l.status,
        min: l.min,
        ...(l.matchmakingWeight !== undefined ? {matchmakingWeight: l.matchmakingWeight} : {}),
        ...(l.agentWeightEpoch ? {agentWeightEpoch: l.agentWeightEpoch} : {}),
        entries,
        pairAggregates: db.getPairAggregatesForLadder(l.id).map(p => ({
          lowVersionId: p.lowVersionId,
          highVersionId: p.highVersionId,
          ww: p.ww,
          wt: p.wt,
          split: p.split,
          tl: p.tl,
          ll: p.ll,
          ...(l.team === 'pools' ? {lowKnown: p.lowKnown, highKnown: p.highKnown} : {}),
        })),
        ...(roster !== undefined ? {roster} : {}),
        ...(poolExposure !== undefined ? {poolExposure} : {}),
      };
    });

    const allLadders = db.getLadders();
    const unpublishedPoolsLadders = allLadders
      .filter(l => {
        if (!isPoolsLadderPublic(l)) return false;
        promotePoolsLogs(publicDir, l.id);
        return !resolveLadderArchive(publicDir, l);
      })
      .map(l => l.id);
    const archivedPoolsLadders = allLadders
      .filter(l => l.team === 'pools' && l.status === 'archived')
      .map(l => l.id);

    const quarantinedVersionIds = db.getQuarantinedVersionIds();
    const activatedVersionIds = db.getActivatedLadderVersionIds();
    const stagedVersionIds = db.getStagedLadderVersionIds();
    const knownVersionIds = db.getAllVersionIds();
    const smokeCadence = db.getSmokeCadence();
    const globalMatchCount = db.getTotalMatchCount();
    const ladderWeightEpoch = db.getLadderWeightEpoch();
    sendJson(res, 200, {
      ladders,
      unpublishedPoolsLadders,
      archivedPoolsLadders,
      quarantinedVersionIds,
      activatedVersionIds,
      stagedVersionIds,
      knownVersionIds,
      smokeCadence,
      globalMatchCount,
      ladderWeightEpoch,
    });
  });

  app.get('/api/arena/tournaments/:id/state', (req, res) => {
    if (!authenticateArena(req, res)) return;

    const rawId = decodeRouteParam(req.params.id);
    const tournament = db.getTournament(rawId);
    if (!tournament) {
      sendJson(res, 404, {error: `Unknown tournament "${rawId}".`});
      return;
    }

    const customRules = tournament.rules;

    const entrants = db.getTournamentEntrants(tournament.id).map(e => {
      const ver = db.getVersionById(e.versionId);
      return {
        versionId: e.versionId,
        agentId: e.agentId,
        agentSlug: e.agentSlug,
        agentName: e.agentName,
        version: e.version,
        ...(e.seed !== undefined ? {seed: e.seed} : {}),
        ...(e.finalRank !== undefined ? {finalRank: e.finalRank} : {}),
        points: e.points,
        sonnebornBerger: e.sonnebornBerger,
        url: ver?.url ?? '',
        sha256: ver?.sha256 ?? '',
      };
    });

    const games = db.getTournamentGames(tournament.id, 1_000_000).map(g => ({
      id: g.id,
      stage: g.stage,
      cycle: g.cycle,
      matchupGame: g.matchupGame,
      p1: {versionId: g.p1.versionId, ...(g.p1.team ? {team: g.p1.team} : {})},
      p2: {versionId: g.p2.versionId, ...(g.p2.team ? {team: g.p2.team} : {})},
      ...(g.outcome !== undefined ? {outcome: g.outcome} : {}),
      games: g.games,
    }));

    const teamPool = resolveTournamentTeamPool(db, tournament);

    sendJson(res, 200, {
      tournament: {
        id: tournament.id,
        name: tournament.name,
        format: tournament.format,
        version: tournament.version,
        ...(tournament.team ? {team: tournament.team} : {}),
        customRules,
        bestOf: tournament.bestOf,
        gamesPerMatchup: tournament.gamesPerMatchup,
        batchSize: tournament.batchSize,
        ...(tournament.superfinalPoints !== undefined
          ? {superfinalPoints: tournament.superfinalPoints}
          : {}),
        ...(tournament.maxEntrants !== undefined ? {maxEntrants: tournament.maxEntrants} : {}),
        parallelTables: tournament.parallelTables,
        hardware: tournament.hardware,
        status: tournament.status,
        startsAt: tournament.startsAt,
        ...(tournament.completedAt !== undefined ? {completedAt: tournament.completedAt} : {}),
      },
      entrants,
      games,
      teamPool,
    });
  });

  app.get('/api/arena/ladders/:id/teams', (req, res) => {
    if (!authenticateArena(req, res)) return;

    const rawId = decodeRouteParam(req.params.id);
    const ladder = db.getLadder(rawId);
    if (!ladder) {
      sendJson(res, 404, {error: `Unknown ladder "${rawId}".`});
      return;
    }
    if (ladder.team !== 'harvested') {
      sendJson(res, 400, {
        error: `Ladder "${ladder.id}" does not use harvested teams (team="${ladder.team}").`,
      });
      return;
    }

    const ladderTeams = db.getLadderTeams(ladder.id);
    if (ladderTeams.length === 0) {
      sendJson(res, 404, {error: `No harvested teams uploaded for ladder "${ladder.id}".`});
      return;
    }

    const sha256 = crypto.createHash('sha256').update(ladderTeams.join('\n')).digest('hex');
    const etag = `"${sha256}"`;
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('ETag', etag);
    if (util.matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
      res.statusCode = 304;
      res.end();
      return;
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({
      ladderId: ladder.id,
      format: ladder.format,
      count: ladderTeams.length,
      sha256,
      teams: ladderTeams,
    }));
  });

  app.get('/api/arena/backup', async (req, res) => {
    if (!authenticateArena(req, res)) return;

    const {latestName} = system.scanLatestBackup(backupDir, system.VPS_BACKUP_FILE_RE);
    if (!latestName) {
      sendJson(res, 404, {error: 'No server database backup found.'});
      return;
    }

    const filePath = path.join(backupDir, latestName);
    let fh: fs.promises.FileHandle | undefined;
    try {
      fh = await fs.promises.open(filePath, 'r');
      const hash = crypto.createHash('sha256');
      let bytes = 0;
      for await (const chunk of fh.createReadStream({start: 0, autoClose: false})) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        hash.update(buf);
        bytes += buf.length;
      }
      const sha256 = hash.digest('hex');

      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/zstd');
      res.setHeader('Content-Length', String(bytes));
      res.setHeader('Content-Disposition', `attachment; filename="${latestName}"`);
      res.setHeader('X-Backup-Filename', latestName);
      res.setHeader('X-Content-SHA256', sha256);
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      await stream.promises.pipeline(fh.createReadStream({start: 0, autoClose: false}), res);
    } catch (err) {
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        const message = err instanceof Error ? err.message : 'Failed streaming database backup.';
        sendJson(res, 500, {error: message});
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy();
      }
    } finally {
      await fh?.close().catch(() => {});
    }
  });

  app.get('/api/live.json', (req, res) => {
    sendJsonWithEtag(req, res, JSON.stringify(getLiveDocument()));
  });

  app.get('/api/battles/stream', (req, res) => {
    const parsedUrl = new URL(req.url ?? '/api/battles/stream', 'http://localhost');
    const once = parsedUrl.searchParams.get('once');
    const summary = parsedUrl.searchParams.get('summary') === '1';
    openSse(res);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    if (summary) {
      const core = buildLiveStatusCore(liveUpdatedAt ?? getNowSec());
      sendSse(res, 'status', buildLiveStatusPayload(core));
      if (once === '1' || once === 'true') {
        res.end();
        return;
      }
      if (statusStreamClients.size === 0) lastStatusKey = statusKeyOf(core);
      statusStreamClients.add(res);
      req.on('close', () => {
        statusStreamClients.delete(res);
        if (statusStreamClients.size === 0) lastStatusKey = undefined;
      });
      return;
    }
    sendSse(res, 'snapshot', getLiveDocument());
    if (once === '1' || once === 'true') {
      res.end();
      return;
    }
    battleStreamClients.add(res);
    req.on('close', () => {
      battleStreamClients.delete(res);
    });
  });

  app.get('/api/tournaments/:id/stream', (req, res) => {
    const rawId = decodeRouteParam(req.params.id);
    const tournament = db.getTournament(rawId);
    if (!tournament) {
      sendJson(res, 404, {error: `Unknown tournament "${rawId}".`});
      return;
    }
    const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
    const once = parsedUrl.searchParams.get('once');
    openSse(res);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const doc = buildTournamentDocument(db, publicDir, tournament, util.TABLE_PAGE_SIZE);
    const liveBroadcast = broadcastsByTournament.get(tournament.id);
    const packedTeams: Array<string | undefined> = [];
    for (const g of doc.games ?? []) {
      packedTeams.push(g.p1.team, g.p2.team);
    }
    for (const tb of liveBroadcast?.tables ?? []) {
      packedTeams.push(tb.p1?.team, tb.p2?.team);
    }
    sendSse(res, 'snapshot', {
      ...doc,
      broadcast: liveBroadcast,
      minisprites: util.collectTeamMinispriteCoords(packedTeams),
    });
    if (once === '1' || once === 'true') {
      res.end();
      return;
    }
    let set = tournamentStreamClients.get(tournament.id);
    if (!set) {
      set = new Set();
      tournamentStreamClients.set(tournament.id, set);
    }
    set.add(res);
    req.on('close', () => {
      const cur = tournamentStreamClients.get(tournament.id);
      if (cur) {
        cur.delete(res);
        if (cur.size === 0) tournamentStreamClients.delete(tournament.id);
      }
    });
  });

  app.get('/api/tournaments/:id/games.json', (req, res) => {
    const rawId = decodeRouteParam(req.params.id);
    const tournament = db.getTournament(rawId);
    if (!tournament) {
      sendJson(res, 404, {error: `Unknown tournament "${rawId}".`});
      return;
    }
    const parsedUrl = new URL(req.url ?? '/', 'http://localhost');

    const rawPage = parsedUrl.searchParams.get('page');
    const parsedPage = rawPage ? Number(rawPage) : 1;
    if (!Number.isSafeInteger(parsedPage) || parsedPage < 1 || parsedPage > 100_000) {
      sendJson(res, 400, {error: 'page must be an integer between 1 and 100000.'});
      return;
    }

    const rawLimit = parsedUrl.searchParams.get('limit');
    const parsedLimit = rawLimit ? Number(rawLimit) : util.TABLE_PAGE_SIZE;
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
      sendJson(res, 400, {error: 'limit must be an integer between 1 and 100.'});
      return;
    }

    const rawOffset = parsedUrl.searchParams.get('offset');
    let resolvedOffset = (parsedPage - 1) * parsedLimit;
    if (rawOffset !== null && rawOffset !== '') {
      const parsedOffset = Number(rawOffset);
      if (!Number.isSafeInteger(parsedOffset) || parsedOffset < 0 || parsedOffset > 1_000_000) {
        sendJson(res, 400, {error: 'offset must be an integer between 0 and 1000000.'});
        return;
      }
      resolvedOffset = parsedOffset;
    }

    const total = db.countTournamentGames(tournament.id);
    const rows = db.getTournamentGames(tournament.id, parsedLimit, resolvedOffset);
    const logFiles = listTournamentLogFiles(publicDir, tournament.id);
    const totalPages = Math.max(1, Math.ceil(total / parsedLimit));
    const games = rows.map(g =>
      enrichTournamentGame(publicDir, tournament.id, g, logFiles, tournament.format));
    const payload = JSON.stringify({
      updatedAt: rows[0]?.completedAt ?? 0,
      tournamentId: tournament.id,
      bestOf: tournament.bestOf,
      page: parsedPage,
      pageSize: parsedLimit,
      offset: resolvedOffset,
      total,
      totalPages,
      hasPrev: resolvedOffset > 0,
      hasNext: resolvedOffset + rows.length < total,
      games,
      minisprites: util.collectTeamMinispriteCoords(
        games.flatMap(g => [g.p1.team, g.p2.team])
      ),
    });
    sendJsonWithEtag(req, res, payload);
  });

  const handleBattlesHistory = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const parsedUrl = new URL(req.url ?? '/api/battles.json', 'http://localhost');
    const nowSec = getNowSec();

    const idParam = parsedUrl.searchParams.get('id')?.trim();
    if (idParam) {
      const match = db.getMatch(idParam);
      if (!match) {
        sendJson(res, 404, {error: `Unknown match "${idParam}".`});
        return;
      }
      sendJson(res, 200, {
        updatedAt: nowSec,
        match: enrichMatchViews(publicDir, db, [match])[0],
      });
      return;
    }

    const rawSlot = (parsedUrl.searchParams.get('slot') ?? 'all').trim().toLowerCase();
    if (rawSlot !== 'all' && !SLOTS.has(rawSlot as db.LadderSlot)) {
      sendJson(res, 400, {error: `Unknown slot filter "${rawSlot}".`});
      return;
    }

    const rawPage = parsedUrl.searchParams.get('page');
    const parsedPage = rawPage ? Number(rawPage) : 1;
    if (!Number.isSafeInteger(parsedPage) || parsedPage < 1 || parsedPage > 100_000) {
      sendJson(res, 400, {error: 'page must be an integer between 1 and 100000.'});
      return;
    }

    const rawLimit = parsedUrl.searchParams.get('limit');
    const parsedLimit = rawLimit ? Number(rawLimit) : RECENT_MATCHES_LIMIT;
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
      sendJson(res, 400, {error: 'limit must be an integer between 1 and 100.'});
      return;
    }

    const ladderId = parsedUrl.searchParams.get('ladder')?.trim() || undefined;
    const agentSlug = parsedUrl.searchParams.get('agent')?.trim() || undefined;
    const agentVersion = parsedUrl.searchParams.get('version')?.trim() || undefined;
    const opponentSlug = parsedUrl.searchParams.get('vs')?.trim() || undefined;
    const countsBySlot = db.getMatchCountsBySlot();
    const isSlotOnly = !ladderId && !agentSlug && !agentVersion && !opponentSlug;
    const knownTotal = isSlotOnly
      ? (rawSlot === 'all' ? (countsBySlot.all ?? 0) : (countsBySlot[rawSlot] ?? 0))
      : undefined;

    const offset = (parsedPage - 1) * parsedLimit;
    const {matches, total} = db.getMatchesPage({
      slot: rawSlot,
      ladderId,
      agentSlug,
      agentVersion,
      opponentSlug,
      limit: parsedLimit,
      offset,
      knownTotal,
    });
    const totalPages = Math.max(1, Math.ceil(total / parsedLimit));
    const payload = JSON.stringify({
      updatedAt: matches[0]?.completedAt ?? 0,
      page: parsedPage,
      pageSize: parsedLimit,
      total,
      totalPages,
      hasPrev: parsedPage > 1,
      hasNext: parsedPage < totalPages,
      slot: rawSlot,
      ladderId,
      agentSlug,
      agentVersion,
      opponentSlug,
      countsBySlot,
      matches: enrichMatchViews(publicDir, db, matches),
    });
    sendJsonWithEtag(req, res, payload);
  };

  app.get('/api/battles.json', handleBattlesHistory);

  return {
    close: closeAll,
    getLiveDocument,
    setLiveState: state => {
      clearLivePublishTimer();
      const ladder = state.live ? db.getLadder(state.live.ladderId) : undefined;
      const revealTeams = Boolean(
        state.live && !state.live.coarseTelemetry && (!ladder || isLadderPublic(ladder))
      );
      const authorsByHash = revealTeams && ladder?.team === 'pools'
        ? teams.buildPoolAuthorsByHash(db.getActiveRosterForLadder(ladder.id), ladder.format)
        : undefined;
      currentLive = state.live
        ? sanitizeLiveMatch(state.live, true, {random, revealTeams, authorsByHash})
        : undefined;
      latestReceivedLive = currentLive;
      livePrivacyByMatch.clear();
      liveStale = state.stale ?? false;
      liveRestarting = state.restarting ?? false;
      liveSmokeTesting = state.smokeTesting
        ? {slug: state.smokeTesting.slug, name: state.smokeTesting.name}
        : undefined;
      liveUpdatedAt = state.updatedAt ?? getNowSec();
      pushBattleEvent('live', buildLiveEventPayload(liveUpdatedAt));
    },
    setArenaSystem: (info, at) => {
      lastArenaSystem = info;
      if (at !== undefined) {
        lastHeartbeatAt = at;
        lastContactAt = at;
      }
    },
    setSchedulerSnapshot: (snapshot) => {
      lastSchedulerSnapshot = snapshot;
    },
    getTournamentBroadcast: (tournamentId?: string) => {
      const id = tournamentId ?? db.getRunningTournament()?.id;
      return id ? broadcastsByTournament.get(id) : undefined;
    },
    getActiveTournamentGames: () => {
      const out: LiveTournamentGame[] = [];
      for (const [tournamentId, bcast] of broadcastsByTournament) {
        const tournamentName =
          db.getTournament(tournamentId)?.name ?? `Tournament #${tournamentId}`;
        for (const tb of bcast.tables) {
          if (tb.idle || tb.live === false || !tb.p1?.slug || !tb.p2?.slug) continue;
          out.push({
            tournamentId,
            tournamentName,
            table: tb.table,
            label: tb.label,
            gameId: tb.gameId,
            stage: tb.stage,
            p1: {slug: tb.p1.slug, name: tb.p1.name, version: tb.p1.version},
            p2: {slug: tb.p2.slug, name: tb.p2.name, version: tb.p2.version},
          });
        }
      }
      return out;
    },
    setTournamentBroadcast: (broadcast?: LiveBroadcast, tournamentId?: string) => {
      const id = broadcast?.tournamentId ?? tournamentId ?? db.getRunningTournament()?.id;
      if (!id) return;
      if (!broadcast) {
        broadcastsByTournament.delete(id);
        pushTournamentEvent(id, 'broadcast-end', {tournamentId: id, updatedAt: getNowSec()});
        return;
      }
      const normalized = normalizeLiveBroadcast(broadcast, getNowSec());
      broadcastsByTournament.set(id, normalized);
      const minisprites = util.collectTeamMinispriteCoords(
        normalized.tables.flatMap(tb => [tb.p1?.team, tb.p2?.team])
      );
      pushTournamentEvent(id, 'broadcast', {...normalized, minisprites});
    },
    getLiveDiagnostic,
    getLiveDiagnostics,
    setLiveDiagnostic,
    subscribeDiagnostic,
    getState: () => {
      let tournamentViewers = 0;
      for (const clients of tournamentStreamClients.values()) {
        tournamentViewers += clients.size;
      }
      let diagnosticViewers = 0;
      for (const clients of diagnosticStreamClients.values()) {
        diagnosticViewers += clients.size;
      }
      return {
        lastSeenAt,
        lastContactAt,
        lastHeartbeatAt,
        liveUpdatedAt,
        arenaSystem: lastArenaSystem,
        scheduler: lastSchedulerSnapshot,
        sseViewers: {
          battles: battleStreamClients.size,
          status: statusStreamClients.size,
          tournaments: tournamentViewers,
          diagnostics: diagnosticViewers,
        },
        watchdogTriggered,
        stale: liveStale,
        restarting: liveRestarting,
        smokeTesting: getActiveSmokeTesting(),
        live: currentLive,
      };
    },
  };
}
