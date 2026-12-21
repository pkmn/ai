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

import {Auth} from './auth';
import {
  PublicAgentInfo,
  extractBattleLogLines,
  extractBattleLogPayload,
  extractPerspectiveLogs,
} from './protocol';
import * as ratings from './ratings';
import * as simOps from './sim-ops';
import * as system from './system';
import * as teams from './teams';

export {extractBattleLogLines, extractBattleLogPayload, extractPerspectiveLogs};
export type {PublicAgentInfo};

const GITHUB_RELEASE_ASSET_API_RE = /^\/repos\/[^/]+\/[^/]+\/releases\/assets\/\d+$/;

export function isGitHubReleaseAssetApiUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      parsed.port === '' &&
      !parsed.username &&
      !parsed.password &&
      parsed.hostname.toLowerCase() === 'api.github.com' &&
      GITHUB_RELEASE_ASSET_API_RE.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

// Strict allowlists of public artifact hosts and container registries (matching `static/rules.dj`).
// Allowlisting known providers eliminates raw IP literals, arbitrary ports, DNS rebinding, and
// attacker-controlled redirect/tarpit origins without complex IPv4/IPv6 CIDR munging.
const ALLOWED_BUNDLE_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'media.githubusercontent.com',
  'objects.githubusercontent.com',
  'objects-origin.githubusercontent.com',
  'github-cloud.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'huggingface.co',
  's3.amazonaws.com',
  'storage.googleapis.com',
]);

const ALLOWED_BUNDLE_HOST_RES = [
  /^(?:[a-z0-9-]+\.)+hf\.co$/,
  /^[a-z0-9.-]+\.r2\.cloudflarestorage\.com$/,
  /^[a-z0-9-]+\.r2\.dev$/,
  /^(?:[a-z0-9-]+\.)*s3(?:(?:\.dualstack)?\.[a-z0-9-]+|-[a-z0-9-]+)?\.amazonaws\.com$/,
  /^[a-z0-9.-]+\.storage\.googleapis\.com$/,
  /^[a-z0-9.-]+\.backblazeb2\.com$/,
];

const ALLOWED_OCI_HOSTS = new Set([
  'ghcr.io',
  'docker.io',
  'index.docker.io',
  'registry-1.docker.io',
  'quay.io',
  'gcr.io',
  'public.ecr.aws',
]);

const ALLOWED_OCI_HOST_RES = [
  /^[a-z0-9-]+\.gcr\.io$/,
  /^[a-z0-9-]+-docker\.pkg\.dev$/,
  /^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com$/,
];

export function isAllowedBundleHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  if (!host || host.startsWith('[') || host.endsWith('.')) return false;
  return ALLOWED_BUNDLE_HOSTS.has(host) || ALLOWED_BUNDLE_HOST_RES.some(re => re.test(host));
}

export function isAllowedOciRegistryHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  if (!host || host.startsWith('[') || host.endsWith('.')) return false;
  return ALLOWED_OCI_HOSTS.has(host) || ALLOWED_OCI_HOST_RES.some(re => re.test(host));
}

// One-time private artifact pull tokens (e.g. scoped GitHub Release / R2 / GHCR headers) are
// encrypted at rest in SQLite with AES-256-GCM under an HKDF-derived subkey of `SESSION_SECRET`.
// The Mac mini runner decrypts the header once via `/api/arena/pending-submissions` and the server
// wipes `auth_token_encoding = NULL` as soon as `/api/arena/submission-status` reports back.
function deriveSecretKey(secret: string): Buffer {
  return Buffer.from(
    crypto.hkdfSync('sha256', secret, '', 'pkmn-arena-auth-token-v1', 32)
  );
}

export function encryptSecret(plaintext: string, secret: string): string {
  const key = deriveSecretKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    iv.toString('base64url'),
    tag.toString('base64url'),
    encrypted.toString('base64url'),
  ].join('.');
}

export function decryptSecret(encoded: string, secret: string): string {
  const parts = encoded.split('.');
  if (parts.length !== 3) throw new Error('Invalid encrypted secret format');
  const key = deriveSecretKey(secret);
  const iv = Buffer.from(parts[0], 'base64url');
  const tag = Buffer.from(parts[1], 'base64url');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('Invalid encrypted secret IV or authentication tag length');
  }
  const data = Buffer.from(parts[2], 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, {authTagLength: 16});
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

export type WinHistoryPoint = db.WinHistoryPoint;

export const PUBLIC_DIR = util.root('public');
// If the Mac Mini Arena worker stops heartbeating for 15 minutes (network drop, power loss,
// or wedged supervisor), mark public/api/live.json stale so spectators aren't shown a frozen
// turn clock and alert staff on Discord.
export const WATCHDOG_TIMEOUT_MILLIS = 15 * 60 * 1000;
export const STARTING_BANK_SECONDS = simOps.STARTING_BANK_SECONDS;
export const STARTING_GRACE_SECONDS = simOps.STARTING_GRACE_SECONDS;
export const READY_GRACE_SECONDS = 60;
export const MAX_TURN_SECONDS = simOps.MAX_TURN_SECONDS;
export const MID_TURN_INCREMENT_SECONDS = simOps.MID_TURN_INCREMENT_SECONDS;
export const SINGLES_INCREMENT_SECONDS = simOps.SINGLES_INCREMENT_SECONDS;
export const DOUBLES_INCREMENT_SECONDS = simOps.DOUBLES_INCREMENT_SECONDS;
export const VGC_STARTING_BANK_SECONDS = simOps.VGC_STARTING_BANK_SECONDS;
export const VGC_GRACE_SECONDS = simOps.VGC_GRACE_SECONDS;
export const VGC_MAX_TURN_SECONDS = simOps.VGC_MAX_TURN_SECONDS;
export const VGC_MAX_FIRST_TURN_SECONDS = simOps.VGC_MAX_FIRST_TURN_SECONDS;
export const MAX_BATTLE_TURNS = 1000;

export type TimerSettings = simOps.TimerSettings;

function decodeRouteParam(param: string | string[] | undefined): string {
  if (typeof param !== 'string' || !param) return '';
  try {
    return decodeURIComponent(param).trim();
  } catch {
    return param.trim();
  }
}

export {timerSettingsForFormat} from '../static/ui/format';

export function turnIncrementSeconds(format: string, rules?: readonly string[]): number {
  return simOps.timerSettingsForFormat(format, rules).addPerTurnSeconds;
}

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_MATCH_COMPLETE_BODY_BYTES = 4 * 1024 * 1024;
const MAX_GAME_COMPLETE_BODY_BYTES = 8 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const RECENT_MATCHES_LIMIT = 25;

const VALID_POKEMON_COLORS = new Set<db.PokemonColor>(['green', 'yellow', 'red', 'fainted']);

export type PokemonColor = db.PokemonColor;
export type PokemonHealth = db.PokemonHealth;

export type LivePhase = 'init' | 'preview' | 'battle';

export interface LiveSlot {
  slug: string;
  name: string;
  version: string;
  bankSeconds: number;
  initMillis?: number;
  teamPreviewMillis?: number;
  lastTurnMillis: number;
  meanTurnMillis: number;
  ram: number;
  cpuCores?: number;
  gpuPercent?: number;
  team?: string;
  teamAuthor?: string;
  pokemon?: PokemonHealth[];
  info?: PublicAgentInfo;
}

export interface LiveGameSummarySide {
  bankSeconds: number;
  initMillis?: number;
  teamPreviewMillis?: number;
  meanTurnMillis: number;
  ram: number;
  cpuCores?: number;
  gpuPercent?: number;
  team?: string;
  teamAuthor?: string;
  pokemon?: PokemonHealth[];
}

export interface LiveGameSummary {
  winnerSlot?: 'p1' | 'p2';
  turns: number;
  endReason?: string;
  p1?: LiveGameSummarySide;
  p2?: LiveGameSummarySide;
}

export interface LiveGameSummaryInput extends LiveGameSummary {
  viewer?: LiveViewerInput;
}

export interface LiveViewerSide {
  lines: string[];
  pokemon?: unknown[];
}

export interface LiveViewerState {
  lines: string[];
  p1: LiveViewerSide;
  p2: LiveViewerSide;
}

export interface LiveViewerInput {
  lines?: string[];
  p1?: {lines?: string[]; pokemon?: unknown[]};
  p2?: {lines?: string[]; pokemon?: unknown[]};
}

// Live telemetry enforces a strict zero-log anti-scouting policy on `harvested` and open `pools`
// ladders (spectators see turn numbers, Showdown chess clocks, SIGSTOP/SIGCONT slot state,
// XNU physical footprint RAM, and sanitized per-Pokémon HP% + bar color — never teams, Pokémon
// species, move choices, raw max HP, or battle logs). On `random` ladders and closed (`settling`)
// `pools` ladders, `viewer` streams the live Showdown battle log because no further submissions
// or roster changes are accepted and agents execute in an airgapped sandbox without network access.
export interface LiveMatch {
  heartbeatSeq: number;
  matchId: string;
  ladderId: string;
  slot?: db.LadderSlot;
  format: string;
  game: 1 | 2;
  phase?: LivePhase;
  turn: number;
  activeSlot?: 'p1' | 'p2';
  startedAt?: number;
  turnStartedAt: number;
  turnBudgetSeconds: number;
  incrementSeconds: number;
  coarseTelemetry?: boolean;
  game1Summary?: LiveGameSummary;
  p1: LiveSlot;
  p2: LiveSlot;
  viewer?: LiveViewerState;
  winHistory?: WinHistoryPoint[];
  pick?: ratings.MatchPickBreakdown;
}

export interface SchedulerSnapshot {
  globalMatchCount: number;
  lastMatchByLadder: Record<string, number>;
  hotVersionIds: number[];
  unavailableVersionIds: number[];
}

export type LiveMatchInput = Omit<LiveMatch, 'viewer' | 'game1Summary'> & {
  game1Summary?: LiveGameSummaryInput;
  viewer?: LiveViewerInput;
};

export interface BattleHistoryGameEntry extends db.RecentMatchGame {
  logHref?: string;
}

export interface BattleHistoryPlayer extends db.RecentMatchPlayer {
  teamAuthor?: string;
}

export interface BattleHistoryEntry extends Omit<db.RecentMatchView, 'p1' | 'p2' | 'games'> {
  p1: BattleHistoryPlayer;
  p2: BattleHistoryPlayer;
  ladderHref: string;
  games: [BattleHistoryGameEntry, BattleHistoryGameEntry];
}

export interface LiveSmokeTest {
  slug: string;
  name: string;
}

export interface LiveDocument {
  updatedAt: number;
  stale: boolean;
  restarting?: boolean;
  smokeTesting?: LiveSmokeTest;
  live?: LiveMatch;
  runningTournament?: {id: string; name: string; href: string};
  pageSize?: number;
  totalMatches?: number;
  countsBySlot?: Record<string, number>;
  historyEndpoint?: string;
  recentMatches: BattleHistoryEntry[];
}

export interface LiveStatusMatch {
  matchId: string;
  ladderId: string;
  slot?: db.LadderSlot;
  p1Name: string;
  p2Name: string;
}

export interface LiveStatusLadder {
  matches: number;
  lastAt?: number;
}

export interface LiveStatusDocument {
  updatedAt: number;
  stale: boolean;
  restarting?: boolean;
  live?: LiveStatusMatch;
  runningTournament?: {id: string; name: string; href: string};
  ladders: Record<string, LiveStatusLadder>;
}

export interface BroadcastClock {
  name: string;
  bankSeconds: number;
  thinking: boolean;
  incrementSeconds: number;
}

export interface BroadcastPlayer extends BroadcastClock {
  slug?: string;
  version?: string;
  team?: string;
  pokemon?: unknown[];
  info?: PublicAgentInfo;
}

export interface SeriesGameSummary {
  winnerSlot?: 'p1' | 'p2';
  turns: number;
}

export interface BroadcastTable {
  table: number;
  label: string;
  idle?: boolean;
  gameId?: string;
  stage?: db.TournamentGameStage;
  cycle?: number;
  matchupGame?: number;
  game?: number;
  bestOf?: number;
  summaries?: SeriesGameSummary[];
  seriesLeftHtml?: string;
  seriesRightHtml?: string;
  p1?: BroadcastPlayer;
  p2?: BroadcastPlayer;
  lines?: string[];
  p1Lines?: string[];
  p2Lines?: string[];
  winHistory?: WinHistoryPoint[];
  live?: boolean;
  updatedAt?: number;
}

// Unlike the 24/7 continuous ladders (which enforce a zero-log anti-scouting policy), scheduled
// Tournaments use locked submitted binaries and open team sheets, so full Showdown
// battle logs and live multi-table spectator broadcasts are streamed in real time.
export interface LiveBroadcast {
  tournamentId: string;
  updatedAt?: number;
  tables: BroadcastTable[];
  seriesLeftHtml: string;
  seriesRightHtml: string;
  p1: BroadcastClock;
  p2: BroadcastClock;
  lines: string[];
  p1Lines?: string[];
  p2Lines?: string[];
  live?: boolean;
}

export interface TournamentStandingEntry {
  rank: number;
  versionId: number;
  slug: string;
  name: string;
  version: string;
  elo: number;
  ci95: number;
  wins: number;
  losses: number;
  ties: number;
  points: number;
  sonnebornBerger: number;
  submittedAt?: number;
}

export interface TournamentCrosstableSide {
  versionId: number;
  slug?: string;
  name?: string;
  version?: string;
  wins: number;
}

export interface TournamentCrosstableEntry {
  stage: db.TournamentGameStage;
  low: TournamentCrosstableSide;
  high: TournamentCrosstableSide;
  ties: number;
}

export interface TournamentGameDetailEntry extends db.TournamentGameRow {
  logHref?: string;
}

export interface TournamentGameEntry {
  id: string;
  stage: db.TournamentGameStage;
  cycle: number;
  matchupGame: number;
  preemptions?: number;
  outcome?: ratings.GameOutcome;
  completedAt?: number;
  logHref?: string;
  p1: db.TournamentGamePlayerView;
  p2: db.TournamentGamePlayerView;
  games: TournamentGameDetailEntry[];
}

export interface TournamentDocument {
  id: string;
  name: string;
  format: string;
  bestOf: number;
  team?: db.TeamMode;
  rules: string[];
  status: db.TournamentStatus;
  gamesPerMatchup: number;
  batchSize: number;
  superfinalPoints?: number;
  maxEntrants?: number;
  parallelTables: number;
  hardware: string;
  startsAt: number;
  closesAt: number;
  completedAt?: number;
  completedGames: number;
  archiveHref?: string;
  standings: TournamentStandingEntry[];
  crosstable: TournamentCrosstableEntry[];
  games: TournamentGameEntry[];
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

export function isPoolsLadderPublic(
  ladder: Pick<db.LadderRow, 'team' | 'status'> | undefined
): boolean {
  return ladder?.team === 'pools' &&
    (ladder.status === 'settling' || ladder.status === 'archived');
}

export function isLadderPublic(
  ladder: Pick<db.LadderRow, 'team' | 'status'> | undefined
): boolean {
  return Boolean(ladder && (ladder.team === 'random' || isPoolsLadderPublic(ladder)));
}

// Full battle logs (containing unpacked team sheets, real agent identities, and telemetry) are
// published as flat `<ladder_id>-logs.tar.zst` archives (streamable without unpacking) for
// random-battle (`random`) ladders (updated daily, as there are no proprietary team rosters)
// and for competitor team-pool (`pools`) ladders once closed to new entries (`settling` daily
// rolling archive, finalized on `archived`).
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
  const allLadders = db.getLadders().filter(l => l.format === tournament.format);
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
export function computePokemonHealth(
  hp: number,
  maxhp: number,
  format = '',
  explicitColor?: 'g' | 'y' | 'r'
): PokemonHealth {
  if (!Number.isFinite(hp) || !Number.isFinite(maxhp) || hp <= 0 || maxhp <= 0) {
    return {percent: 0, color: 'fainted'};
  }
  if (hp >= maxhp) {
    return {percent: 100, color: 'green'};
  }
  const color: PokemonColor = explicitColor === 'g'
    ? 'green'
    : explicitColor === 'y'
      ? 'yellow'
      : explicitColor === 'r'
        ? 'red'
        : hp * 2 > maxhp
          ? 'green'
          : hp * 5 > maxhp
            ? 'yellow'
            : 'red';

  const lowerFmt = format.toLowerCase();
  let percent: number;
  if (lowerFmt.includes('champions')) {
    percent = Math.max(1, Math.min(99, Math.floor((100 * hp) / maxhp) || 1));
  } else {
    const genMatch = /^gen(\d+)/.exec(lowerFmt);
    const gen = genMatch ? Number(genMatch[1]) : 9;
    if (gen >= 7) {
      const ceil = Math.ceil((100 * hp) / maxhp);
      percent = ceil >= 100 ? 99 : Math.max(1, ceil);
    } else {
      const rounded = Math.round((100 * hp) / maxhp) || 1;
      percent = rounded >= 100 ? 99 : Math.max(1, rounded);
    }
  }
  return {percent, color};
}

export function parseHealthCondition(condition: string, format = ''): PokemonHealth | undefined {
  const trimmed = condition.trim();
  if (!trimmed) return undefined;
  const token = trimmed.split(/\s+/)[0];
  if (token === '0' || token === '0.0' || trimmed.endsWith(' fnt') || trimmed === 'fnt') {
    return {percent: 0, color: 'fainted'};
  }
  const slash = token.indexOf('/');
  if (slash > 0) {
    const curStr = token.slice(0, slash);
    let maxStr = token.slice(slash + 1);
    const tail = maxStr.slice(-1);
    let explicitColor: 'g' | 'y' | 'r' | undefined;
    if (tail === 'g' || tail === 'y' || tail === 'r') {
      explicitColor = tail;
      maxStr = maxStr.slice(0, -1);
    }
    const hp = Number(curStr);
    const maxhp = Number(maxStr);
    if (!Number.isFinite(hp) || !Number.isFinite(maxhp) || maxhp <= 0) return undefined;
    return computePokemonHealth(hp, maxhp, format, explicitColor);
  }
  const pct = Number(token.endsWith('%') ? token.slice(0, -1) : token);
  if (Number.isFinite(pct)) {
    return computePokemonHealth(pct, 100, format);
  }
  return undefined;
}

function isSanitizedPokemonHealth(item: unknown): item is PokemonHealth {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const obj = item as Record<string, unknown>;
  return (
    typeof obj.percent === 'number' &&
    Number.isInteger(obj.percent) &&
    obj.percent >= 0 &&
    obj.percent <= 100 &&
    typeof obj.color === 'string' &&
    VALID_POKEMON_COLORS.has(obj.color as PokemonColor)
  );
}

function extractRequestPokemonFromLines(
  lines: readonly string[] | undefined
): {p1?: unknown[]; p2?: unknown[]} {
  if (!lines || lines.length === 0) return {};
  let p1: unknown[] | undefined;
  let p2: unknown[] | undefined;
  for (const line of lines) {
    if (!line.startsWith('|request|')) continue;
    const rawJson = line.slice('|request|'.length).trim();
    if (!rawJson || rawJson === 'null') continue;
    try {
      const parsed = JSON.parse(rawJson) as {
        side?: {id?: string; pokemon?: unknown[]};
      };
      const sideId = parsed.side?.id;
      const mons = parsed.side?.pokemon;
      if (Array.isArray(mons) && (sideId === 'p1' || sideId === 'p2')) {
        if (sideId === 'p1') p1 = mons;
        else p2 = mons;
      }
    } catch {}
  }
  return {p1, p2};
}

function projectPokemonHealthOrder(
  entries: ReadonlyArray<{health: PokemonHealth; active: boolean}>,
  finished = false
): PokemonHealth[] {
  const activeSlots = entries.filter(e => e.active).map(e => e.health);
  const benchSlots = entries.filter(e => !e.active).map(e => e.health);
  const aliveBench = benchSlots.filter(m => m.color !== 'fainted');
  const faintedBench = benchSlots.filter(m => m.color === 'fainted');
  if (!finished && aliveBench.length > 0) {
    return [...activeSlots, ...aliveBench, ...faintedBench];
  }
  const aliveActives = activeSlots.filter(m => m.color !== 'fainted');
  const faintedActives = activeSlots.filter(m => m.color === 'fainted');
  return [...aliveActives, ...aliveBench, ...faintedActives, ...faintedBench];
}

// Sanitizes `@pkmn/sim` `side.getRequestData().pokemon` (`|request|<json>` `side.pokemon`) into
// `{percent, color}` health indicators without battle-log replay. Keeps `active` slot(s) in front
// (so a newly fainted active stays grey in-place during `forceSwitch`), swaps active and alive
// bench circles 1-for-1 across switches, and excludes fainted bench Pokémon (plus unreplaceable
// fainted actives when the bench is empty or `finished` is set) to the rightmost slots.
export function extractBattlePokemonHealth(opts: {
  lines?: readonly string[];
  format?: string;
  p1Pokemon?: readonly unknown[];
  p2Pokemon?: readonly unknown[];
  finished?: boolean;
}): {p1: PokemonHealth[]; p2: PokemonHealth[]} {
  const format = opts.format ?? '';
  const lowerFmt = format.toLowerCase();
  const defaultActiveCount = lowerFmt.includes('doubles') || lowerFmt.includes('vgc') ? 2 : 1;
  const fromLines = (!opts.p1Pokemon || !opts.p2Pokemon)
    ? extractRequestPokemonFromLines(opts.lines)
    : {};

  const buildSide = (rawMonList: readonly unknown[] | undefined): PokemonHealth[] => {
    if (!rawMonList || rawMonList.length === 0) return [];
    const entries: Array<{health: PokemonHealth; active: boolean}> = [];
    rawMonList.slice(0, 6).forEach((raw, idx) => {
      if (isSanitizedPokemonHealth(raw)) {
        entries.push({
          health: {percent: raw.percent, color: raw.color},
          active: idx < defaultActiveCount,
        });
        return;
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const obj = raw as Record<string, unknown>;
      const cond = obj.condition;
      const health: PokemonHealth = typeof cond === 'string'
        ? (parseHealthCondition(cond, format) ?? {percent: 100, color: 'green'})
        : {percent: 100, color: 'green'};
      const active = typeof obj.active === 'boolean' ? obj.active : idx < defaultActiveCount;
      entries.push({health, active});
    });
    if (entries.length === 0) return [];
    return projectPokemonHealthOrder(entries, opts.finished);
  };

  return {
    p1: buildSide(opts.p1Pokemon ?? fromLines.p1),
    p2: buildSide(opts.p2Pokemon ?? fromLines.p2),
  };
}

function isViewerSeatSwapped(
  lines: readonly string[],
  game: 1 | 2,
  matchP1Name: string,
  matchP2Name: string
): boolean {
  let logP1: string | undefined;
  let logP2: string | undefined;
  for (const line of lines) {
    if (line.startsWith('|player|p1|')) {
      logP1 = line.split('|')[3]?.trim() || undefined;
    } else if (line.startsWith('|player|p2|')) {
      logP2 = line.split('|')[3]?.trim() || undefined;
    }
    if (logP1 && logP2) break;
  }
  if (logP1 && logP2 && logP1 !== logP2 && matchP1Name !== matchP2Name) {
    if (logP1 === matchP2Name && logP2 === matchP1Name) return true;
    if (logP1 === matchP1Name && logP2 === matchP2Name) return false;
  }
  return game === 2;
}

export function normalizeLiveBroadcast(
  raw: LiveBroadcast,
  nowSec = Math.floor(Date.now() / 1000)
): LiveBroadcast {
  const updatedAt = raw.updatedAt ?? nowSec;
  const tables: BroadcastTable[] = raw.tables.map((tb, idx) => {
    const tableNum = tb.table ?? idx + 1;
    const isPrimaryFallback = idx === 0 && !tb.p1 && !tb.lines;
    const lines = tb.lines ? tb.lines.slice() : (isPrimaryFallback ? raw.lines.slice() : []);
    const persp = tb.p1Lines && tb.p2Lines && (tb.lines === undefined || lines.length > 0)
      ? {p1Lines: tb.p1Lines.slice(), p2Lines: tb.p2Lines.slice()}
      : extractPerspectiveLogs(lines);
    return {
      table: tableNum,
      label: tb.label || `Table ${tableNum}`,
      idle: Boolean(tb.idle),
      gameId: tb.gameId,
      stage: tb.stage,
      cycle: tb.cycle,
      matchupGame: tb.matchupGame,
      ...(tb.game !== undefined ? {game: tb.game} : {}),
      ...(tb.bestOf !== undefined ? {bestOf: tb.bestOf} : {}),
      ...(tb.summaries !== undefined ? {summaries: tb.summaries.slice()} : {}),
      seriesLeftHtml: tb.seriesLeftHtml ?? (isPrimaryFallback ? raw.seriesLeftHtml : undefined),
      seriesRightHtml: tb.seriesRightHtml ?? (isPrimaryFallback ? raw.seriesRightHtml : undefined),
      p1: tb.p1 ?? (isPrimaryFallback ? {...raw.p1} : undefined),
      p2: tb.p2 ?? (isPrimaryFallback ? {...raw.p2} : undefined),
      lines,
      p1Lines: persp.p1Lines,
      p2Lines: persp.p2Lines,
      ...(tb.winHistory && tb.winHistory.length > 0 ? {winHistory: tb.winHistory.slice()} : {}),
      live: tb.idle ? false : (tb.live ?? (isPrimaryFallback ? raw.live !== false : true)),
      updatedAt: tb.updatedAt ?? updatedAt,
    };
  });
  const primary = tables.find(tb => !tb.idle && tb.p1 && tb.p2) ??
    tables.find(tb => tb.p1 && tb.p2) ??
    undefined;
  const primaryLines = primary?.lines ?? raw.lines;
  const primaryPersp = primary?.p1Lines && primary?.p2Lines
    ? {p1Lines: primary.p1Lines, p2Lines: primary.p2Lines}
    : extractPerspectiveLogs(primaryLines);
  return {
    tournamentId: raw.tournamentId,
    updatedAt,
    tables,
    seriesLeftHtml: primary?.seriesLeftHtml ?? raw.seriesLeftHtml,
    seriesRightHtml: primary?.seriesRightHtml ?? raw.seriesRightHtml,
    p1: primary?.p1 ?? raw.p1,
    p2: primary?.p2 ?? raw.p2,
    lines: primaryLines,
    p1Lines: primaryPersp.p1Lines,
    p2Lines: primaryPersp.p2Lines,
    live: primary ? primary.live !== false : raw.live,
  };
}

export function normalizeLiveViewer(input?: LiveViewerInput): LiveViewerState | undefined {
  if (!input || !Array.isArray(input.lines)) return undefined;
  const lines = input.lines.slice();
  const hasPersp = Array.isArray(input.p1?.lines) && Array.isArray(input.p2?.lines);
  const persp = hasPersp
    ? {p1Lines: input.p1!.lines!.slice(), p2Lines: input.p2!.lines!.slice()}
    : extractPerspectiveLogs(lines);
  const p1Pokemon = Array.isArray(input.p1?.pokemon) ? input.p1.pokemon.slice(0, 6) : undefined;
  const p2Pokemon = Array.isArray(input.p2?.pokemon) ? input.p2.pokemon.slice(0, 6) : undefined;
  return {
    lines,
    p1: {
      lines: persp.p1Lines,
      ...(p1Pokemon !== undefined ? {pokemon: p1Pokemon} : {}),
    },
    p2: {
      lines: persp.p2Lines,
      ...(p2Pokemon !== undefined ? {pokemon: p2Pokemon} : {}),
    },
  };
}

export {formatLadderFullName} from '../db';

export function ladderKey(ladder: {id: string; slot: string; status: db.LadderStatus}): string {
  return ladder.status === 'archived' || ladder.status === 'settling'
    ? ladder.id
    : ladder.slot;
}

export function ladderHref(ladder: {id: string; slot: string; status: db.LadderStatus}): string {
  return `/arena/ladders/${encodeURIComponent(ladderKey(ladder))}/`;
}

export function formatToLadderSlot(format: string): db.LadderSlot | undefined {
  const f = format.toLowerCase();
  if (f.startsWith('gen1ou')) return 'rby';
  if (f.startsWith('gen3ou')) return 'adv';
  if (f.startsWith('gen9ou')) return 'sv';
  if (f.startsWith('gen9randombattle')) return 'rand';
  if (f.includes('vgc')) return 'vgc';
  return undefined;
}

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

export interface WatchdogAlert {
  lastSeenAt: number;
  lastMatchId?: string;
}

export interface StaffAlertPayload {
  key: string;
  message: string;
  detail?: string;
  cooldownSeconds?: number;
  resolved?: boolean;
}

export interface LiveTournamentGame {
  tournamentId: string;
  tournamentName: string;
  table: number;
  label: string;
  gameId?: string;
  stage?: db.TournamentGameStage;
  p1: {slug: string; name: string; version?: string};
  p2: {slug: string; name: string; version?: string};
}

export interface Options {
  db: db.Database;
  auth?: Auth;
  arenaSecret?: string;
  sessionSecret?: string;
  publicDir?: string;
  samplesDir?: string;
  backupDir?: string;
  watchdogTimeoutMillis?: number;
  armWatchdogOnStart?: boolean;
  liveBroadcastDelayMaxMillis?: number;
  random?: () => number;
  now?: () => number;
  onSubmissionStatus?: (result: db.ApplySubmissionStatusResult) => void | Promise<void>;
  onWatchdogTimeout?: (alert: WatchdogAlert) => void | Promise<void>;
  onStaffAlert?: (alert: StaffAlertPayload) => void | Promise<void>;
  onLiveMatch?: (match: LiveMatch) => void | Promise<void>;
  onLiveTournamentGame?: (game: LiveTournamentGame) => void | Promise<void>;
  onDiagnosticLive?: (payload: DiagnosticLivePayload, transition: boolean) => void;
  onHeartbeat?: (info: {
    at: number;
    system?: system.ArenaSystemInfo;
    live?: LiveMatch;
    transition?: boolean;
  }) => void;
  onUpdate?: (
    reason:
      'submission-status' |
      'match-complete' |
      'archive-published' |
      'tournament-game-complete' |
      'tournament-status'
  ) => void | Promise<void>;
}

export interface LiveDiagnosticSlot {
  name: string;
  version: string;
  bankSeconds: number;
  thinking: boolean;
  peakRam?: number;
  info?: PublicAgentInfo;
}

export interface LiveDiagnostic {
  versionId: number;
  agentId: number;
  agentSlug: string;
  agentName: string;
  version: string;
  format: string;
  targetName: string;
  tournament?: boolean;
  phase?: LivePhase;
  turn: number;
  activeSlot?: 'p1' | 'p2';
  turnStartedAt: number;
  turnBudgetSeconds: number;
  incrementSeconds: number;
  p1: LiveDiagnosticSlot;
  p2: LiveDiagnosticSlot;
  lines: string[];
  p1Lines?: string[];
  p2Lines?: string[];
  winHistory?: WinHistoryPoint[];
  startedAt: number;
  updatedAt: number;
}

export type DiagnosticLivePayload =
  (Omit<LiveDiagnostic, 'startedAt' | 'updatedAt'> & {startedAt?: number}) |
  {done: true; agentId: number; versionId: number; tournament?: boolean};

export interface Handle {
  close: () => void;
  getLiveDocument: (nowSeconds?: number) => LiveDocument;
  setLiveState: (state: {
    live?: LiveMatchInput;
    stale?: boolean;
    restarting?: boolean;
    smokeTesting?: LiveSmokeTest;
    updatedAt?: number;
  }) => void;
  setArenaSystem: (info?: system.ArenaSystemInfo, at?: number) => void;
  setSchedulerSnapshot: (snapshot?: SchedulerSnapshot) => void;
  getTournamentBroadcast: (tournamentId?: string) => LiveBroadcast | undefined;
  getActiveTournamentGames: () => LiveTournamentGame[];
  setTournamentBroadcast: (broadcast?: LiveBroadcast, tournamentId?: string) => void;
  getLiveDiagnostic: (agentId: number) => LiveDiagnostic | undefined;
  getLiveDiagnostics: () => LiveDiagnostic[];
  setLiveDiagnostic: (payload: DiagnosticLivePayload) => void;
  subscribeDiagnostic: (
    agentId: number,
    req: http.IncomingMessage,
    res: http.ServerResponse
  ) => void;
  getState: () => {
    lastSeenAt?: number;
    lastContactAt?: number;
    lastHeartbeatAt?: number;
    liveUpdatedAt?: number;
    arenaSystem?: system.ArenaSystemInfo;
    scheduler?: SchedulerSnapshot;
    sseViewers: {battles: number; tournaments: number};
    watchdogTriggered: boolean;
    stale: boolean;
    restarting: boolean;
    smokeTesting?: LiveSmokeTest;
    live?: LiveMatch;
  };
}

export interface PendingLadder {
  id: string;
  slot: db.LadderSlot;
  name: string;
  format: string;
  version?: string;
  team: db.TeamMode;
  min: number;
  teams?: number;
  status: db.LadderStatus;
  smokeTeams?: [string, string];
}

export interface PendingSubmission {
  versionId: number;
  agentId: number;
  agentSlug: string;
  agentName: string;
  version: string;
  package: db.PackageFormat;
  url: string;
  sha256: string;
  authToken?: string;
  ladders: string[];
  tournaments: string[];
  teamsByLadder: Record<string, string[]>;
}

export interface PendingTournament {
  id: string;
  name: string;
  format: string;
  version?: string;
  team?: db.TeamMode;
  teamPool?: string[];
  smokeTeams?: [string, string];
  customRules: string[];
  status: db.TournamentStatus;
  startsAt: number;
}

export interface PendingSubmissionsResponse {
  ladders: PendingLadder[];
  tournaments?: PendingTournament[];
  submissions: PendingSubmission[];
}

export interface SubmissionStatusPayload {
  versionId: number;
  smokeStatus: Exclude<db.SmokeStatus, 'pending'>;
  sha256?: string;
  unpackedBytes?: number;
  smokeDurationMillis?: number;
  smokeInitMillis?: number;
  smokeTeamPreviewMillis?: number;
  smokeTurnMillis?: number;
  smokePeakRam?: number;
  smokeError?: string;
  diagnostics?: db.SmokeDiagnosticInput[];
}

export interface SubmissionStatusResponse {
  ok: true;
  versionId: number;
  smokeStatus: db.SmokeStatus;
  retiredByLadder: Record<string, number>;
}

export type HeartbeatPayload = (
  (LiveMatchInput & {
    system?: system.ArenaSystemInfo;
    scheduler?: SchedulerSnapshot;
    restarting?: boolean;
  }) |
  {
    idle: true;
    system?: system.ArenaSystemInfo;
    scheduler?: SchedulerSnapshot;
    restarting?: boolean;
    smokeTesting?: LiveSmokeTest & {versionId?: number};
  }
);

export interface HeartbeatResponse {
  ok: true;
  updatedAt: number;
}

export interface MatchCompletePayload {
  match: db.CompletedMatchPayload;
  game1Log?: string;
  game2Log?: string;
}

export interface MatchCompleteResponse {
  ok: true;
  duplicate: boolean;
  archivedLadder: boolean;
}

export interface LadderArchiveResponse {
  ok: true;
  ladderId: string;
  archiveHref: string;
  teamsHref?: string;
  bytes: number;
  sha256: string;
}

export interface LadderTeamsResponse {
  ladderId: string;
  format: string;
  count: number;
  sha256: string;
  teams: string[];
}

export type TournamentBroadcastPayload =
  {off: true; tournamentStatus?: 'completed'} |
  {table: number; idle: true; label?: string} |
  {
    table: number;
    mode?: 'load' | 'append';
    label?: string;
    gameId?: string;
    stage?: db.TournamentGameStage;
    cycle?: number;
    matchupGame?: number;
    game?: number;
    bestOf?: number;
    summaries?: SeriesGameSummary[];
    seriesLeftHtml?: string;
    seriesRightHtml?: string;
    p1?: BroadcastPlayer;
    p2?: BroadcastPlayer;
    lines?: string[];
    winHistory?: WinHistoryPoint[];
    live?: boolean;
  };

export interface TournamentGameCompletePayload {
  game: Omit<db.CompletedTournamentGamePayload, 'tournamentId'>;
  table?: number;
  logs?: string[];
  tournamentStatus?: db.TournamentStatus;
}

export interface TournamentGameCompleteResponse {
  ok: true;
  duplicate: boolean;
  gameId: string;
  logHref?: string;
  gameLogHrefs?: Array<string | undefined>;
}

export interface TournamentStateResponse {
  tournament: {
    id: string;
    name: string;
    format: string;
    version?: string;
    bestOf: number;
    team?: db.TeamMode;
    customRules: string[];
    gamesPerMatchup: number;
    batchSize: number;
    superfinalPoints?: number;
    maxEntrants?: number;
    parallelTables: number;
    hardware: string;
    status: db.TournamentStatus;
    startsAt: number;
    completedAt?: number;
  };
  entrants: Array<{
    versionId: number;
    agentId: number;
    agentSlug: string;
    agentName: string;
    version: string;
    seed?: number;
    finalRank?: number;
    points: number;
    sonnebornBerger: number;
    url: string;
    sha256: string;
  }>;
  games: Array<{
    id: string;
    stage: db.TournamentGameStage;
    cycle: number;
    matchupGame: number;
    p1: db.TournamentGamePlayer;
    p2: db.TournamentGamePlayer;
    outcome?: 'W' | 'L' | 'T';
    games: db.TournamentGameRow[];
  }>;
  teamPool: string[];
}

export interface ClientOptions {
  serverUrl: string;
  arenaSecret: string;
}

export interface LadderMatchStateInput {
  ladder: Pick<db.LadderRow, 'id' | 'status' | 'min'> & {
    matchmakingWeight?: number;
    agentWeightEpoch?: number;
  };
  entries: ReadonlyArray<{
    versionId: number;
    agentId: number;
    role: string;
    elo: number;
    se: number;
    matches: number;
    rankedAt?: number;
    matchmakingWeight?: number;
  }>;
  pairs: ReadonlyArray<{
    lowVersionId: number;
    highVersionId: number;
    ww: number;
    wt: number;
    split: number;
    tl: number;
    ll: number;
  }>;
  lastMatchNumber?: number;
  rosterAgentIds?: ReadonlySet<number>;
  unavailableVersionIds?: ReadonlySet<number>;
  residencyMultipliers?: Float64Array;
}

export function buildLadderMatchState(
  input: LadderMatchStateInput
): ratings.LadderMatchState | undefined {
  const {
    ladder,
    entries,
    pairs,
    lastMatchNumber = 0,
    rosterAgentIds,
    unavailableVersionIds,
    residencyMultipliers,
  } = input;
  if (ladder.status !== 'active' && ladder.status !== 'settling') return undefined;
  const isPlayableEntry = (e: (typeof entries)[number]) =>
    e.role !== 'retired' && e.role !== 'quarantined' &&
    e.matchmakingWeight !== 0 &&
    (!rosterAgentIds || rosterAgentIds.has(e.agentId)) &&
    !unavailableVersionIds?.has(e.versionId);
  const activeEntries = entries.filter(isPlayableEntry);
  const distinctAgents = new Set(activeEntries.map(e => e.agentId));
  const minActiveAgents = ladder.status === 'settling' ? 2 : Math.max(2, ladder.min);
  if (distinctAgents.size < minActiveAgents) return undefined;
  if (rosterAgentIds && rosterAgentIds.size < Math.max(2, ladder.min)) return undefined;

  const M = entries.length;
  const indexByVersion = new Map<number, number>();
  const activeIndices: number[] = [];
  const agentIds = new Int32Array(M);
  const versionIds = new Int32Array(M);
  const theta = new Float64Array(M);
  const sigma = new Float64Array(M);
  const agentMatches = new Int32Array(M);
  const pairMatches = new Int32Array(M * M);

  // Guard ranked-vs-ranked pairs while provisional entries remain on a settling ladder; once all
  // active entries are ranked (settled), lift the guard so close top races keep playing out until
  // an admin manually archives the season.
  const isSettling = ladder.status === 'settling' && activeEntries.some(e => !isEntryRanked(e));
  const rankedAgents = isSettling ? new Uint8Array(M) : undefined;
  let agentWeights: Uint8Array | undefined;

  for (let i = 0; i < M; i++) {
    const e = entries[i];
    indexByVersion.set(e.versionId, i);
    if (isPlayableEntry(e)) activeIndices.push(i);
    agentIds[i] = e.agentId;
    versionIds[i] = e.versionId;
    theta[i] = (e.elo - 1500) / ratings.ELO_SCALE;
    sigma[i] = e.se / ratings.ELO_SCALE;
    agentMatches[i] = e.matches;
    if (rankedAgents && isEntryRanked(e)) {
      rankedAgents[i] = 1;
    }
    if (e.matchmakingWeight !== undefined && e.matchmakingWeight > 0) {
      if (!agentWeights) agentWeights = new Uint8Array(M);
      agentWeights[i] = e.matchmakingWeight;
    }
  }

  const pairCounts: ratings.PairMatchCounts[] = [];
  let ladderMatchCount = 0;
  for (const pair of pairs) {
    const count = pair.ww + pair.wt + pair.split + pair.tl + pair.ll;
    ladderMatchCount += count;
    const i = indexByVersion.get(pair.lowVersionId);
    const j = indexByVersion.get(pair.highVersionId);
    if (i !== undefined && j !== undefined) {
      pairMatches[i * M + j] = count;
      pairMatches[j * M + i] = count;
      if (count > 0) {
        pairCounts.push({
          i,
          j,
          ww: pair.ww,
          wt: pair.wt,
          split: pair.split,
          tl: pair.tl,
          ll: pair.ll,
        });
      }
    }
  }

  const solved = pairCounts.length > 0
    ? ratings.computeLadderRatings(M, pairCounts, {warmStartTheta: theta})
    : undefined;

  return {
    id: ladder.id,
    activeAgentIndices: activeIndices,
    agentIds,
    minAgents: minActiveAgents,
    theta,
    sigma,
    covariance: solved?.covariance,
    degree: solved?.degree,
    sigmaTau: solved?.sigmaTau,
    tieKappa: solved?.tieKappa,
    agentMatches,
    pairMatches,
    lastMatchNumber,
    residencyMultipliers,
    ...(isSettling ? {settling: true, rankedAgents} : {}),
    ...(ladder.matchmakingWeight !== undefined
      ? {matchmakingWeight: ladder.matchmakingWeight}
      : {}),
    ...(agentWeights ? {agentWeights, versionIds} : {}),
    ...(ladder.agentWeightEpoch !== undefined ? {agentWeightEpoch: ladder.agentWeightEpoch} : {}),
    ladderMatchCount,
  };
}

export interface MatchmakingAgentData {
  versionId: number;
  name: string;
  version: string;
  href?: string;
  elo: number;
  se: number;
  matches: number;
  hot: boolean;
  playable: boolean;
  pausedByWeight?: boolean;
  unavailable?: boolean;
  ranked: boolean;
  matchmakingWeight?: number;
}

export interface MatchmakingLadderAging {
  lastMatchNumber: number;
  wait: number;
  maxWait: number;
  multiplier: number;
  starved: boolean;
}

export interface MatchmakingLadderResidency {
  hotCount: number;
  coldCount: number;
  unavailableAgents: Array<{name: string; version: string}>;
}

export interface MatchmakingLadderSummary {
  id: string;
  slot: db.LadderSlot;
  name: string;
  status: db.LadderStatus;
  activeCount: number;
  matchmakingWeight?: number;
  agentWeightEpoch: number;
  ladderMatchCount: number;
  pausedByWeight?: boolean;
  aging: MatchmakingLadderAging;
  residency: MatchmakingLadderResidency;
  anchorIndex: number;
  agents: MatchmakingAgentData[];
  pairs: ratings.PairMatchCounts[];
  matchState?: ratings.LadderMatchState;
  evaluation?: ratings.LadderPairEvaluation;
  topPair?: {
    agentI: number;
    agentJ: number;
    breakdown: ratings.MatchPickBreakdown;
  };
}

export interface MatchmakingSnapshot {
  globalMatchCount: number;
  ladderWeightEpoch: number;
  ladderWeightStep: number;
  configuredLadderWeightTotal: number;
  hasAnyLadderWeight: boolean;
  configuredNormalBudget: number;
  effectiveNormalWeight: number;
  exploit: number;
  agingRate: number;
  maxWaitCycles: number;
  hasResidency: boolean;
  ladders: MatchmakingLadderSummary[];
  playableLadders: MatchmakingLadderSummary[];
  nextGlobalLadderId?: string;
}

export function buildMatchmakingSnapshot(
  database: db.Database,
  opts: {
    scheduler?: SchedulerSnapshot;
    resolveHref?: (
      slug: string,
      name: string,
      ladder: db.LadderRow,
      version?: string
    ) => string | undefined;
    ladders?: readonly db.LadderRow[];
    includeAging?: boolean;
    preloaded?: ReadonlyMap<string, {
      entries: db.LeaderboardEntryView[];
      pairs: db.PairAggregateRow[];
    }>;
  } = {}
): MatchmakingSnapshot {
  const {scheduler, resolveHref, preloaded} = opts;
  const includeAging = opts.includeAging ?? true;
  const ladderWeightEpoch = database.getLadderWeightEpoch();
  const currentLadders = opts.ladders ?? database.getPlayableLadders();
  const candidateLadders = currentLadders.filter(
    l => l.status === 'active' || l.status === 'settling'
  );
  const seqFallback = includeAging && !scheduler && candidateLadders.length > 0
    ? database.getLadderMatchSequenceSummary(candidateLadders.map(l => l.id))
    : undefined;
  const globalMatchCount = includeAging
    ? (scheduler?.globalMatchCount ?? seqFallback?.globalMatchCount ?? 0)
    : 0;
  const vpsGlobalMatchCount = seqFallback?.globalMatchCount ?? database.getTotalMatchCount();
  const ladderWeightStep = Math.max(0, vpsGlobalMatchCount - ladderWeightEpoch);
  const lastMatchByLadder = includeAging
    ? (scheduler?.lastMatchByLadder ?? seqFallback?.lastMatchByLadder ?? {})
    : {};
  const hotSet = scheduler ? new Set(scheduler.hotVersionIds) : undefined;
  const unavailSet = scheduler ? new Set(scheduler.unavailableVersionIds) : undefined;

  const ladders: MatchmakingLadderSummary[] = [];

  for (const ladder of candidateLadders) {
    const cached = preloaded?.get(ladder.id);
    const entries = cached?.entries ?? database.getLeaderboardEntries(ladder.id);
    const pairAggs = cached?.pairs ?? database.getPairAggregatesForLadder(ladder.id);
    const playableAgents = ladder.team === 'pools'
      ? new Set(entries.filter(e => e.role !== 'retired').map(e => e.agentId))
      : undefined;
    const rosterIds = ladder.team === 'pools'
      ? new Set(
        database.getPlayableRosterForLadder(ladder.id, ladder.status, playableAgents)
          .map(r => r.agentId)
      )
      : undefined;

    const indexByVersion = new Map<number, number>();
    let anchorIndex = -1;
    let hotCount = 0;
    let coldCount = 0;
    const unavailableAgents: Array<{name: string; version: string}> = [];

    const agents: MatchmakingAgentData[] = entries.map((e, idx) => {
      indexByVersion.set(e.versionId, idx);
      if (e.isAnchor) anchorIndex = idx;
      const inRoster = !rosterIds || rosterIds.has(e.agentId);
      const roleActive = e.role === 'champion' || e.role === 'challenger';
      const available = !unavailSet?.has(e.versionId);
      const pausedByWeight = roleActive && inRoster && available && e.matchmakingWeight === 0;
      const playable = roleActive && inRoster && available && !pausedByWeight;
      const hot = hotSet ? hotSet.has(e.versionId) : true;
      if (roleActive && inRoster) {
        if (!available) {
          unavailableAgents.push({name: e.agentName, version: e.version});
        } else if (hotSet !== undefined) {
          if (hot) hotCount++;
          else coldCount++;
        }
      }
      return {
        versionId: e.versionId,
        name: e.agentName,
        version: e.version,
        ...(resolveHref ? {href: resolveHref(e.agentSlug, e.agentName, ladder, e.version)} : {}),
        elo: e.elo,
        se: e.se,
        matches: e.matches,
        hot,
        playable,
        ...(pausedByWeight ? {pausedByWeight: true} : {}),
        ...(roleActive && inRoster && !available ? {unavailable: true} : {}),
        ranked: isEntryRanked(e),
        ...(e.matchmakingWeight !== undefined ? {matchmakingWeight: e.matchmakingWeight} : {}),
      };
    });

    const pairs: ratings.PairMatchCounts[] = [];
    let ladderMatchCount = 0;
    for (const p of pairAggs) {
      const n = p.ww + p.wt + p.split + p.tl + p.ll;
      if (n === 0) continue;
      ladderMatchCount += n;
      const i = indexByVersion.get(p.lowVersionId);
      const j = indexByVersion.get(p.highVersionId);
      if (i === undefined || j === undefined) continue;
      pairs.push({i, j, ww: p.ww, wt: p.wt, split: p.split, tl: p.tl, ll: p.ll});
    }

    const lastMatchNumber = lastMatchByLadder[ladder.id] ?? 0;
    const residencyMultipliers = hotSet
      ? ratings.computeResidencyMatrix(agents.map(a => a.hot))
      : undefined;
    const matchState = buildLadderMatchState({
      ladder,
      entries,
      pairs: pairAggs,
      lastMatchNumber,
      rosterAgentIds: rosterIds,
      unavailableVersionIds: unavailSet,
      residencyMultipliers,
    });
    const evaluation = matchState
      ? ratings.evaluateLadderMatchmaking(matchState, ratings.MATCHMAKING_EXPLOIT)
      : undefined;

    ladders.push({
      id: ladder.id,
      slot: ladder.slot,
      name: ladder.name,
      status: ladder.status,
      activeCount: matchState ? matchState.activeAgentIndices.length : 0,
      ...(ladder.matchmakingWeight !== undefined
        ? {matchmakingWeight: ladder.matchmakingWeight}
        : {}),
      agentWeightEpoch: ladder.agentWeightEpoch,
      ladderMatchCount,
      aging: {
        lastMatchNumber,
        wait: 0,
        maxWait: 0,
        multiplier: 1.0,
        starved: false,
      },
      residency: {
        hotCount,
        coldCount,
        unavailableAgents,
      },
      anchorIndex,
      agents,
      pairs,
      matchState,
      evaluation,
    });
  }

  const configuredLadderWeightTotal = candidateLadders.reduce(
    (sum, l) => sum + (l.matchmakingWeight ?? 0),
    0
  );
  const hasAnyLadderWeight =
    configuredLadderWeightTotal > 0 ||
    candidateLadders.some(l => l.matchmakingWeight !== undefined);
  const playableLadders = ladders.filter(l => l.matchState && l.evaluation);
  const schedule = ratings.resolveCrossLadderSchedule(
    playableLadders.filter(l => l.matchmakingWeight !== 0),
    {ladderWeightEpoch, configuredLadderWeightTotal, hasAnyLadderWeight}
  );
  const normalK = schedule.hasWeights ? schedule.unweighted.length : playableLadders.length;
  const normalScale = schedule.hasWeights ? schedule.effectiveNormalWeight / 100 : 1.0;
  const maxWait = normalK > 0 && normalScale > 0
    ? Math.ceil((ratings.MATCHMAKING_MAX_WAIT_CYCLES * normalK) / normalScale)
    : 0;

  for (const l of ladders) {
    if (
      l.matchmakingWeight === 0 ||
      (schedule.hasWeights &&
        l.matchmakingWeight === undefined &&
        schedule.configuredNormalBudget === 0)
    ) {
      l.pausedByWeight = true;
    }
  }

  for (const l of playableLadders) {
    const isNormalPool = !schedule.hasWeights || (
      l.matchmakingWeight === undefined && schedule.effectiveNormalWeight > 0
    );
    const wait = Math.max(0, globalMatchCount - l.aging.lastMatchNumber);
    const aging = isNormalPool && normalK > 0 && normalScale > 0
      ? 1 + ratings.MATCHMAKING_AGING_RATE * ((wait * normalScale) / normalK)
      : 1.0;
    l.aging.wait = wait;
    l.aging.maxWait = isNormalPool ? maxWait : 0;
    l.aging.multiplier = aging;
    l.aging.starved = isNormalPool && maxWait > 0 && wait >= maxWait;

    const featured = l.evaluation!.featuredAgent;
    const bestPair = featured
      ? l.evaluation!.pairs.find(
        p => !p.guarded && (p.agentI === featured.index || p.agentJ === featured.index)
      )
      : l.evaluation!.pairs.find(p => !p.guarded);
    if (bestPair) {
      l.topPair = {
        agentI: bestPair.agentI,
        agentJ: bestPair.agentJ,
        breakdown: ratings.toPickBreakdown(
          bestPair,
          aging,
          l.matchmakingWeight !== undefined && l.matchmakingWeight > 0
            ? l.matchmakingWeight
            : undefined
        ),
      };
    }
  }

  let nextGlobalLadderId: string | undefined;
  if (includeAging && playableLadders.length > 0) {
    let pickNormal = !schedule.hasWeights;
    if (schedule.hasWeights && schedule.weightedBuckets.length > 0) {
      const picked = ratings.selectWeightedBucket(
        schedule.weightedBuckets,
        ladderWeightStep
      );
      if (picked?.value) {
        if (picked.value.topPair) nextGlobalLadderId = picked.value.id;
      } else if (picked) {
        pickNormal = true;
      }
    }
    if (pickNormal) {
      const normalLadders = schedule.hasWeights ? schedule.unweighted : playableLadders;
      const starved = normalLadders.filter(l => l.aging.starved);
      const pool = starved.length > 0 ? starved : normalLadders;
      let bestScore = -1;
      for (const l of pool) {
        if (!l.topPair) continue;
        if (l.topPair.breakdown.score > bestScore) {
          bestScore = l.topPair.breakdown.score;
          nextGlobalLadderId = l.id;
        }
      }
    }
  }

  return {
    globalMatchCount,
    ladderWeightEpoch,
    ladderWeightStep,
    configuredLadderWeightTotal,
    hasAnyLadderWeight: schedule.hasWeights,
    configuredNormalBudget: schedule.configuredNormalBudget,
    effectiveNormalWeight: schedule.effectiveNormalWeight,
    exploit: ratings.MATCHMAKING_EXPLOIT,
    agingRate: ratings.MATCHMAKING_AGING_RATE,
    maxWaitCycles: ratings.MATCHMAKING_MAX_WAIT_CYCLES,
    hasResidency: hotSet !== undefined,
    ladders,
    playableLadders,
    nextGlobalLadderId,
  };
}

export interface PreloadedLadderData {
  entries: db.LeaderboardEntryView[];
  pairs: db.PairAggregateRow[];
  params?: {sigmaTau: number; tieKappa: number};
}

export function projectArenaPrecision(
  database: db.Database,
  opts: {
    targetLadderIds?: ReadonlySet<string>;
    nowSeconds: number;
    mode?: 'full' | 'settling';
    preloaded?: ReadonlyMap<string, PreloadedLadderData>;
  }
): ratings.ArenaPrecisionReport {
  const {targetLadderIds, nowSeconds, mode = 'full', preloaded} = opts;
  const allPlayable = database.getPlayableLadders().filter(
    l => l.status === 'active' || l.status === 'settling'
  );
  const candidateLadders = allPlayable;
  if (candidateLadders.length === 0) {
    return {versions: new Map(), settling: new Map()};
  }
  if (targetLadderIds && !candidateLadders.some(l => targetLadderIds.has(l.id))) {
    return {versions: new Map(), settling: new Map()};
  }

  const ladderWeightEpoch = database.getLadderWeightEpoch();
  const configuredLadderWeightTotal = candidateLadders.reduce(
    (sum, l) => sum + (l.matchmakingWeight ?? 0),
    0
  );
  const hasAnyLadderWeight =
    configuredLadderWeightTotal > 0 ||
    candidateLadders.some(l => l.matchmakingWeight !== undefined);

  const candidateIds = candidateLadders.map(l => l.id);
  const seqSummary = database.getLadderMatchSequenceSummary(candidateIds);
  const throughput = database.getArenaThroughputStats(candidateIds, nowSeconds);
  const rolloutLadders: ratings.PrecisionRolloutLadder[] = [];

  for (const ladder of candidateLadders) {
    const cached = preloaded?.get(ladder.id);
    const entries = cached?.entries ?? database.getLeaderboardEntries(ladder.id);
    const pairAggs = cached?.pairs ?? database.getPairAggregatesForLadder(ladder.id);
    const playableAgents = ladder.team === 'pools'
      ? new Set(entries.filter(e => e.role !== 'retired').map(e => e.agentId))
      : undefined;
    const rosterIds = ladder.team === 'pools'
      ? new Set(
        database.getPlayableRosterForLadder(ladder.id, ladder.status, playableAgents)
          .map(r => r.agentId)
      )
      : undefined;

    const secondsByVersion = throughput.secondsPerMatchByVersion.get(ladder.id);
    const indexByVersion = new Map<number, number>();
    const agents: ratings.PrecisionRolloutAgent[] = [];
    for (const e of entries) {
      const active =
        (e.role === 'champion' || e.role === 'challenger') &&
        (!rosterIds || rosterIds.has(e.agentId));
      const versionSeconds = secondsByVersion?.get(e.versionId);
      indexByVersion.set(e.versionId, agents.length);
      agents.push({
        versionId: e.versionId,
        agentId: e.agentId,
        elo: e.elo,
        se: e.se,
        matches: e.matches,
        ...(e.rankedAt !== undefined ? {rankedAt: e.rankedAt} : {}),
        isAnchor: e.isAnchor,
        ...(!active ? {retired: true} : {}),
        ...(versionSeconds !== undefined ? {secondsPerMatch: versionSeconds} : {}),
        ...(e.matchmakingWeight !== undefined ? {matchmakingWeight: e.matchmakingWeight} : {}),
      });
    }

    const pairMatches: Array<{i: number; j: number; matches: number}> = [];
    let ladderMatchCount = 0;
    for (const p of pairAggs) {
      const n = p.ww + p.wt + p.split + p.tl + p.ll;
      if (n <= 0) continue;
      ladderMatchCount += n;
      const i = indexByVersion.get(p.lowVersionId);
      const j = indexByVersion.get(p.highVersionId);
      if (i === undefined || j === undefined || i === j) continue;
      pairMatches.push({i, j, matches: n});
    }

    const {covariance, degree, sigmaTau, tieKappa} = ratings.computeIndexedCovariance(
      entries,
      pairAggs,
      cached?.params
    );
    const secondsPerMatch = throughput.secondsPerMatchByLadder.get(ladder.id);

    const unplayable = rosterIds !== undefined && rosterIds.size < Math.max(2, ladder.min);
    rolloutLadders.push({
      id: ladder.id,
      status: ladder.status as 'active' | 'settling',
      minAgents: ladder.min,
      lastMatchNumber: seqSummary.lastMatchByLadder[ladder.id] ?? 0,
      ...(secondsPerMatch !== undefined ? {secondsPerMatch} : {}),
      ...(unplayable ? {unplayable: true} : {}),
      ...(ladder.matchmakingWeight !== undefined
        ? {matchmakingWeight: ladder.matchmakingWeight}
        : {}),
      agentWeightEpoch: ladder.agentWeightEpoch,
      ladderMatchCount,
      sigmaTau,
      tieKappa,
      agents,
      pairMatches,
      covariance,
      degree,
    });
  }

  return ratings.projectArenaPrecisionReport({
    ladders: rolloutLadders,
    globalMatchCount: seqSummary.globalMatchCount,
    nowSeconds,
    targetLadderIds,
    mode,
    ladderWeightEpoch,
    configuredLadderWeightTotal,
    hasAnyLadderWeight,
  });
}

export function projectArenaLadderPrecision(
  database: db.Database,
  opts: {
    targetLadderIds?: ReadonlySet<string>;
    nowSeconds: number;
    preloaded?: ReadonlyMap<string, PreloadedLadderData>;
  }
): Map<string, Map<number, ratings.EloPrecisionProjection>> {
  return projectArenaPrecision(database, opts).versions;
}

export function projectArenaSettlingEtas(
  database: db.Database,
  opts: {
    targetLadderIds?: ReadonlySet<string>;
    nowSeconds: number;
    preloaded?: ReadonlyMap<string, PreloadedLadderData>;
  }
): Map<string, ratings.LadderSettlingEta> {
  return projectArenaPrecision(database, {...opts, mode: 'settling'}).settling;
}

function validateControlPlaneServerUrl(rawUrl: string): string {
  const trimmed = rawUrl.replace(/\/+$/, '');
  const parsed = new URL(trimmed);
  if (parsed.protocol === 'https:') return trimmed;
  if (parsed.protocol !== 'http:') {
    throw new Error(`Unsupported control-plane URL scheme "${parsed.protocol}"`);
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback =
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]';
  if (!isLoopback && process.env.ARENA_DEV !== '1') {
    throw new Error(
      `Refusing cleartext HTTP control-plane URL "${trimmed}" (use https:// or loopback tunnel)`
    );
  }
  return trimmed;
}

const CLIENT_TIMEOUT_MILLIS = 30_000;
const UPLOAD_TIMEOUT_MILLIS = 300_000;

// Outbound worker control-plane HTTP client used by the Mac Mini Arena coordinator (and `--server`
// mock scenarios) to communicate with `/api/arena/*` using `Bearer $ARENA_SECRET`.
export interface ActiveRosterEntry {
  agentId: number;
  agentName: string;
  teams: string[];
  teamUses?: number[];
}

export interface PlayableLadderSnapshot {
  id: string;
  slot: string;
  format: string;
  version?: string;
  team: db.TeamMode;
  status: db.LadderStatus;
  min: number;
  matchmakingWeight?: number;
  agentWeightEpoch?: number;
  entries: Array<{
    versionId: number;
    agentId: number;
    agentSlug: string;
    agentName: string;
    version: string;
    elo: number;
    se: number;
    matches: number;
    rankedAt?: number;
    role: db.EntryRole;
    matchmakingWeight?: number;
  }>;
  pairAggregates: Array<{
    lowVersionId: number;
    highVersionId: number;
    ww: number;
    wt: number;
    split: number;
    tl: number;
    ll: number;
    lowKnown?: number;
    highKnown?: number;
  }>;
  roster?: ActiveRosterEntry[];
  poolExposure?: db.PoolRosterExposureSnapshot;
}

export interface ActivatedArtifact {
  versionId: number;
  agentId: number;
  agentSlug: string;
  agentName: string;
  version: string;
  package: db.PackageFormat;
  url: string;
  sha256: string;
  authToken?: string;
}

export interface PlayableLaddersResponse {
  ladders: PlayableLadderSnapshot[];
  unpublishedPoolsLadders?: string[];
  archivedPoolsLadders?: string[];
  quarantinedVersionIds?: number[];
  activatedVersionIds?: number[];
  stagedVersionIds?: number[];
  knownVersionIds?: number[];
  smokeCadence?: db.SmokeCadence;
  globalMatchCount?: number;
  ladderWeightEpoch?: number;
}

export class Client {
  readonly serverUrl: string;
  private readonly arenaSecret: string;
  private heartbeatObserver: ((rttMillis: number, ok: boolean, error?: string) => void) | undefined;

  constructor(options: ClientOptions) {
    this.serverUrl = validateControlPlaneServerUrl(options.serverUrl);
    this.arenaSecret = options.arenaSecret;
    this.heartbeatObserver = undefined;
  }

  setHeartbeatObserver(cb?: (rttMillis: number, ok: boolean, error?: string) => void): void {
    this.heartbeatObserver = cb;
  }

  private async requestJson<T>(
    method: 'GET' | 'POST' | 'PUT',
    endpoint: string,
    body?: unknown
  ): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.arenaSecret}`,
    };
    let serialized: string | undefined;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      serialized = JSON.stringify(body);
    }
    const res = await fetch(`${this.serverUrl}${endpoint}`, {
      method,
      headers,
      body: serialized,
      signal: AbortSignal.timeout(CLIENT_TIMEOUT_MILLIS),
    });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? (JSON.parse(text) as unknown) : {};
    } catch {
      parsed = {error: text};
    }
    if (!res.ok) {
      const errMsg = parsed && typeof parsed === 'object' && 'error' in parsed
        ? String(parsed.error)
        : text;
      throw Object.assign(
        new Error(`${method} ${endpoint} failed (${res.status}): ${errMsg}`),
        {status: res.status}
      );
    }
    return parsed as T;
  }

  private async uploadArchive<T>(
    endpoint: string,
    archive: Uint8Array,
    sha256?: string,
    contentType = 'application/octet-stream'
  ): Promise<T> {
    const digest = sha256 ?? crypto.createHash('sha256').update(archive).digest('hex');
    const bodyView = Buffer.isBuffer(archive)
      ? archive
      : Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
    const res = await fetch(`${this.serverUrl}${endpoint}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${this.arenaSecret}`,
        'content-type': contentType,
        'x-content-sha256': digest,
      },
      body: bodyView as unknown as BodyInit,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MILLIS),
    });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? (JSON.parse(text) as unknown) : {};
    } catch {
      parsed = {error: text};
    }
    if (!res.ok) {
      const errMsg = parsed && typeof parsed === 'object' && 'error' in parsed
        ? String(parsed.error)
        : text;
      throw Object.assign(
        new Error(`PUT ${endpoint} failed (${res.status}): ${errMsg}`),
        {status: res.status}
      );
    }
    return parsed as T;
  }

  getPendingSubmissions(opts?: {
    target?: 'ladder' | 'tournament';
    tournamentId?: string;
  }): Promise<PendingSubmissionsResponse> {
    const params = new URLSearchParams();
    if (opts?.target) params.set('target', opts.target);
    if (opts?.tournamentId) params.set('tournament', opts.tournamentId);
    const qs = params.toString();
    return this.requestJson<PendingSubmissionsResponse>(
      'GET',
      `/api/arena/pending-submissions${qs ? `?${qs}` : ''}`
    );
  }

  getPlayableLadders(): Promise<PlayableLaddersResponse> {
    return this.requestJson('GET', '/api/arena/ladders');
  }

  getActivatedArtifact(versionId: number): Promise<ActivatedArtifact> {
    return this.requestJson<ActivatedArtifact>(
      'GET',
      `/api/arena/artifacts/${encodeURIComponent(String(versionId))}`
    );
  }

  markArtifactArchived(versionId: number): Promise<{ok: true}> {
    return this.requestJson<{ok: true}>(
      'POST',
      `/api/arena/artifacts/${encodeURIComponent(String(versionId))}/archived`
    );
  }

  reportSubmissionStatus(payload: SubmissionStatusPayload): Promise<SubmissionStatusResponse> {
    return this.requestJson<SubmissionStatusResponse>(
      'POST',
      '/api/arena/submission-status',
      payload
    );
  }

  async sendHeartbeat(payload: HeartbeatPayload): Promise<HeartbeatResponse> {
    const start = Date.now();
    try {
      const res = await this.requestJson<HeartbeatResponse>(
        'POST',
        '/api/arena/heartbeat',
        payload
      );
      this.heartbeatObserver?.(Date.now() - start, true);
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.heartbeatObserver?.(Date.now() - start, false, msg);
      throw err;
    }
  }

  sendDiagnosticLive(payload: DiagnosticLivePayload): Promise<{ok: true}> {
    return this.requestJson<{ok: true}>('POST', '/api/arena/diagnostic-live', payload);
  }

  sendAlert(payload: StaffAlertPayload): Promise<{ok: true}> {
    return this.requestJson<{ok: true}>('POST', '/api/arena/alert', payload);
  }

  completeMatch(payload: MatchCompletePayload): Promise<MatchCompleteResponse> {
    return this.requestJson<MatchCompleteResponse>('POST', '/api/arena/match-complete', payload);
  }

  uploadLadderArchive(
    ladderId: string,
    archive: Uint8Array,
    sha256?: string
  ): Promise<LadderArchiveResponse> {
    return this.uploadArchive<LadderArchiveResponse>(
      `/api/arena/ladders/${encodeURIComponent(ladderId)}/archive`,
      archive,
      sha256
    );
  }

  getLadderTeams(ladderId: string): Promise<LadderTeamsResponse> {
    return this.requestJson<LadderTeamsResponse>(
      'GET',
      `/api/arena/ladders/${encodeURIComponent(ladderId)}/teams`
    );
  }

  getTournamentState(tournamentId: string): Promise<TournamentStateResponse> {
    return this.requestJson<TournamentStateResponse>(
      'GET',
      `/api/arena/tournaments/${encodeURIComponent(tournamentId)}/state`
    );
  }

  sendTournamentBroadcast(
    tournamentId: string,
    payload: TournamentBroadcastPayload
  ): Promise<{ok: true; updatedAt: number}> {
    return this.requestJson<{ok: true; updatedAt: number}>(
      'POST',
      `/api/arena/tournaments/${encodeURIComponent(tournamentId)}/broadcast`,
      payload
    );
  }

  completeTournamentGame(
    tournamentId: string,
    payload: TournamentGameCompletePayload
  ): Promise<TournamentGameCompleteResponse> {
    return this.requestJson<TournamentGameCompleteResponse>(
      'POST',
      `/api/arena/tournaments/${encodeURIComponent(tournamentId)}/game-complete`,
      payload
    );
  }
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

function sanitizeLiveTeam<T extends {team?: string; teamAuthor?: string}>(
  side: T,
  revealed: boolean,
  p1Name: string,
  p2Name: string,
  authorsByHash?: ReadonlyMap<string, string>
): T {
  const next = {...side};
  if (next.team === undefined) {
    delete next.teamAuthor;
    return next;
  }
  if (!revealed) {
    const redacted = teams.redactPoolTeamLabel(next.team);
    if (redacted !== undefined) {
      next.team = redacted;
    } else {
      delete next.team;
    }
    delete next.teamAuthor;
    return next;
  }
  const parsed = teams.parsePoolTeamLabel(next.team);
  const author = (parsed.hash ? authorsByHash?.get(parsed.hash) : undefined) ??
    (parsed.knownTo === 'P1' ? p1Name : parsed.knownTo === 'P2' ? p2Name : undefined);
  if (author !== undefined) {
    next.teamAuthor = author;
  } else {
    delete next.teamAuthor;
  }
  return next;
}

const LIVE_WIN_JITTER_SIGMA = 0.03;
const LIVE_WIN_JITTER_LIMIT = 0.08;
const LIVE_TURN_JITTER_SIGMA = 0.06;
const LIVE_TURN_JITTER_LIMIT = 0.10;
const LIVE_RAM_STEP_MIB = 16;
const LIVE_RAM_LIMIT_MIB = 14_336;
const LIVE_GPU_JITTER_SIGMA = 2.5;
const LIVE_GPU_JITTER_LIMIT = 5;
const LIVE_GPU_STEP_PERCENT = 5;
const LIVE_BROADCAST_DELAY_MAX_MILLIS = 500;

interface LivePrivacySlotState {
  ramOffset: number;
  lastRawTurnMillis?: number;
  lastJitteredTurnMillis?: number;
  lastRawMeanMillis?: number;
  lastJitteredMeanMillis?: number;
  lastRawGpuPercent?: number;
  lastJitteredGpuPercent?: number;
  lastTurnKey?: string;
}

export interface LivePrivacyState {
  key: string;
  p1: LivePrivacySlotState;
  p2: LivePrivacySlotState;
  // Keyed by `${turn}:${slot}` so each committed win% is jittered once and cannot be averaged
  // across subsequent heartbeats of the same game.
  winByTurnSlot: Map<string, number>;
}

function sampleTruncatedNormal(random: () => number, sigma: number, limit: number): number {
  const u1 = Math.max(1e-12, random());
  const u2 = random();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return Math.max(-limit, Math.min(limit, z * sigma));
}

export function jitterLiveWinProbability(rawWin: number, random: () => number): number {
  const delta = sampleTruncatedNormal(random, LIVE_WIN_JITTER_SIGMA, LIVE_WIN_JITTER_LIMIT);
  const noisy = Math.max(0, Math.min(1, rawWin + delta));
  return Math.round(noisy * 100) / 100;
}

function getOrJitterWin(
  cache: Map<string, number> | undefined,
  turn: number,
  side: 'p1' | 'p2',
  rawWin: number,
  random: () => number
): number {
  const key = `${turn}:${side}`;
  const cached = cache?.get(key);
  if (cached !== undefined) return cached;
  const jittered = jitterLiveWinProbability(rawWin, random);
  cache?.set(key, jittered);
  return jittered;
}

export function sanitizeWinHistory(
  rawWinHistory: readonly WinHistoryPoint[] | undefined,
  privacyState?: LivePrivacyState,
  random: () => number = Math.random
): WinHistoryPoint[] | undefined {
  if (!rawWinHistory || rawWinHistory.length === 0) return undefined;
  const cache = privacyState?.winByTurnSlot;
  const nextHistory: WinHistoryPoint[] = [];
  for (const pt of rawWinHistory) {
    const j1 = pt.p1 !== undefined
      ? getOrJitterWin(cache, pt.turn, 'p1', pt.p1, random)
      : undefined;
    const j2 = pt.p2 !== undefined
      ? getOrJitterWin(cache, pt.turn, 'p2', pt.p2, random)
      : undefined;
    if (j1 === undefined && j2 === undefined) continue;
    nextHistory.push({
      turn: pt.turn,
      ...(j1 !== undefined ? {p1: j1} : {}),
      ...(j2 !== undefined ? {p2: j2} : {}),
    });
  }
  return nextHistory.length > 0 ? nextHistory : undefined;
}

// Relative truncated Gaussian jitter (`±10%`, with a small absolute floor for sub-50 ms agents)
// that strictly preserves timeout boundaries so jitter never makes a valid turn look timed out or
// masks an actual turn-budget expiration.
export function jitterLiveTurnMillis(
  rawMillis: number,
  budgetSeconds: number,
  random: () => number
): number {
  if (rawMillis <= 0) return 0;
  const sigma = Math.max(rawMillis * LIVE_TURN_JITTER_SIGMA, 1.5);
  const limit = Math.max(rawMillis * LIVE_TURN_JITTER_LIMIT, 3);
  const noisy = Math.max(1, rawMillis + sampleTruncatedNormal(random, sigma, limit));
  const step = rawMillis < 50 ? 1 : rawMillis < 1000 ? 10 : 50;
  let rounded = Math.max(1, Math.round(noisy / step) * step);
  if (budgetSeconds > 0) {
    const budgetMillis = budgetSeconds * 1000;
    if (rawMillis < budgetMillis) {
      rounded = Math.min(rounded, Math.max(1, budgetMillis - 100));
    } else {
      rounded = Math.max(rounded, budgetMillis);
    }
  }
  return rounded;
}

// Monotonic per-game `16 MiB` randomized quantization that preserves the 14 GiB OOM boundary.
export function quantizeLivePeakRam(rawRam: number, phaseOffsetMib: number): number {
  if (rawRam <= 0) return 0;
  let quantized = Math.max(
    LIVE_RAM_STEP_MIB,
    Math.floor((rawRam + phaseOffsetMib) / LIVE_RAM_STEP_MIB) * LIVE_RAM_STEP_MIB
  );
  if (rawRam < LIVE_RAM_LIMIT_MIB) {
    quantized = Math.min(quantized, LIVE_RAM_LIMIT_MIB - LIVE_RAM_STEP_MIB);
  } else {
    quantized = Math.max(quantized, LIVE_RAM_LIMIT_MIB);
  }
  return quantized;
}

export function roundLiveCpuCores(rawCores: number | undefined): number | undefined {
  if (rawCores === undefined) return undefined;
  if (rawCores <= 0) return 0;
  return Math.max(0.5, Math.round(rawCores * 2) / 2);
}

// Truncated Gaussian jitter (`±5%`) plus 5% quantization on non-`random` ladders so live GPU
// telemetry reflects utilization without providing an exact per-turn side channel.
export function jitterLiveGpuPercent(
  rawPercent: number | undefined,
  random: () => number
): number | undefined {
  if (rawPercent === undefined) return undefined;
  if (rawPercent <= 0) return 0;
  const noisy = rawPercent + sampleTruncatedNormal(
    random,
    LIVE_GPU_JITTER_SIGMA,
    LIVE_GPU_JITTER_LIMIT
  );
  const rounded = Math.round(noisy / LIVE_GPU_STEP_PERCENT) * LIVE_GPU_STEP_PERCENT;
  return Math.max(LIVE_GPU_STEP_PERCENT, Math.min(100, rounded));
}

export function createLivePrivacyState(
  matchId: string,
  game: 1 | 2,
  random: () => number
): LivePrivacyState {
  return {
    key: `${matchId}:${game}`,
    p1: {ramOffset: random() * LIVE_RAM_STEP_MIB},
    p2: {ramOffset: random() * LIVE_RAM_STEP_MIB},
    winByTurnSlot: new Map(),
  };
}

// Projects raw `@pkmn/sim` party telemetry into anti-scouting `{percent, color}` health pips,
// redacts `pools` team hashes while ladders are open (keeping only `'P1'`/`'P2'` provenance),
// and strips spectator log lines on private ladders so private/harvested sets stay hidden.
// On private ladders (`harvested` and open `pools`), live per-turn telemetry (`lastTurnMillis`,
// `meanTurnMillis`, `ram`, `cpuCores`, `gpuPercent`) and committed `win%` are also rounded/jittered
// once per decision to shrink covert exfiltration channels while leaving `random` ladders,
// closed (`settling`) `pools` ladders, tournaments, and post-game records exact.
export function sanitizeLiveMatch(
  input: LiveMatchInput,
  allowViewer: boolean,
  opts: {
    slot?: db.LadderSlot;
    privacyState?: LivePrivacyState;
    random?: () => number;
    revealTeams?: boolean;
    authorsByHash?: ReadonlyMap<string, string>;
  } = {}
): LiveMatch {
  const {slot, privacyState, random = Math.random, authorsByHash} = opts;
  const {viewer: rawViewer, game1Summary: rawG1, winHistory: rawWinHistory, ...rest} = input;
  delete (rest as {system?: unknown}).system;
  delete (rest as {scheduler?: unknown}).scheduler;
  const revealTeams = opts.revealTeams ?? (allowViewer && !rest.coarseTelemetry);
  let p1: LiveSlot = sanitizeLiveTeam(
    {...rest.p1},
    revealTeams,
    rest.p1.name,
    rest.p2.name,
    authorsByHash
  );
  let p2: LiveSlot = sanitizeLiveTeam(
    {...rest.p2},
    revealTeams,
    rest.p1.name,
    rest.p2.name,
    authorsByHash
  );
  if (p1.pokemon || p2.pokemon) {
    const projected = extractBattlePokemonHealth({
      format: rest.format,
      p1Pokemon: p1.pokemon,
      p2Pokemon: p2.pokemon,
    });
    if (p1.pokemon) p1 = {...p1, pokemon: projected.p1};
    if (p2.pokemon) p2 = {...p2, pokemon: projected.p2};
  }

  let game1Summary: LiveGameSummary | undefined;
  if (rawG1) {
    const {viewer: g1Viewer, ...g1Rest} = rawG1;
    let g1P1 = g1Rest.p1
      ? sanitizeLiveTeam(g1Rest.p1, revealTeams, rest.p1.name, rest.p2.name, authorsByHash)
      : undefined;
    let g1P2 = g1Rest.p2
      ? sanitizeLiveTeam(g1Rest.p2, revealTeams, rest.p1.name, rest.p2.name, authorsByHash)
      : undefined;
    if (g1Viewer) {
      const g1Health = extractBattlePokemonHealth({
        lines: g1Viewer.lines ?? [],
        format: rest.format,
        p1Pokemon: g1Viewer.p1?.pokemon,
        p2Pokemon: g1Viewer.p2?.pokemon,
        finished: true,
      });
      if (g1P1 && !g1P1.pokemon && g1Health.p1.length > 0) g1P1 = {...g1P1, pokemon: g1Health.p1};
      if (g1P2 && !g1P2.pokemon && g1Health.p2.length > 0) g1P2 = {...g1P2, pokemon: g1Health.p2};
    } else if (g1P1?.pokemon || g1P2?.pokemon) {
      const projected = extractBattlePokemonHealth({
        format: rest.format,
        p1Pokemon: g1P1?.pokemon,
        p2Pokemon: g1P2?.pokemon,
        finished: true,
      });
      if (g1P1?.pokemon) g1P1 = {...g1P1, pokemon: projected.p1};
      if (g1P2?.pokemon) g1P2 = {...g1P2, pokemon: projected.p2};
    }
    game1Summary = {
      ...g1Rest,
      ...(g1P1 !== undefined ? {p1: g1P1} : {}),
      ...(g1P2 !== undefined ? {p2: g1P2} : {}),
    };
  }

  let viewer: LiveViewerState | undefined;
  if (rawViewer) {
    const lines = rawViewer.lines?.slice(-MAX_TABLE_LINES) ?? [];
    const health = extractBattlePokemonHealth({
      lines,
      format: rest.format,
      p1Pokemon: rawViewer.p1?.pokemon,
      p2Pokemon: rawViewer.p2?.pokemon,
    });
    const swapped = isViewerSeatSwapped(lines, rest.game, p1.name, p2.name);
    const matchP1Health = swapped ? health.p2 : health.p1;
    const matchP2Health = swapped ? health.p1 : health.p2;
    if (!p1.pokemon && matchP1Health.length > 0) p1 = {...p1, pokemon: matchP1Health};
    if (!p2.pokemon && matchP2Health.length > 0) p2 = {...p2, pokemon: matchP2Health};
    if (allowViewer && lines.length > 0) {
      viewer = normalizeLiveViewer({
        lines,
        p1: rawViewer.p1?.pokemon ? {pokemon: rawViewer.p1.pokemon} : undefined,
        p2: rawViewer.p2?.pokemon ? {pokemon: rawViewer.p2.pokemon} : undefined,
      });
    }
  }

  let winHistory: WinHistoryPoint[] | undefined;
  if (allowViewer) {
    winHistory = rawWinHistory && rawWinHistory.length > 0 ? rawWinHistory : undefined;
  } else {
    const state = privacyState ?? createLivePrivacyState(rest.matchId, rest.game, random);
    winHistory = sanitizeWinHistory(rawWinHistory, state, random);
    let latestP1Win: number | undefined;
    let latestP2Win: number | undefined;
    if (winHistory) {
      for (const pt of winHistory) {
        if (pt.p1 !== undefined) latestP1Win = pt.p1;
        if (pt.p2 !== undefined) latestP2Win = pt.p2;
      }
    }

    const sanitizeSlotTelemetry = (
      side: 'p1' | 'p2',
      slotData: LiveSlot,
      latestHistoryWin: number | undefined
    ): LiveSlot => {
      const slotState = state[side];
      const turnKey = `${rest.phase ?? 'battle'}:${rest.turn}`;
      // Only resample a slot's timing when its decision counter advances (value changed or turn
      // advanced while this slot is no longer active) so unchanged slots never leak extra draws.
      const shouldResampleTurn =
        slotState.lastJitteredTurnMillis === undefined ||
        slotState.lastRawTurnMillis !== slotData.lastTurnMillis ||
        (slotState.lastTurnKey !== turnKey && rest.activeSlot !== side);
      let lastTurnMillis: number;
      if (shouldResampleTurn) {
        lastTurnMillis = jitterLiveTurnMillis(
          slotData.lastTurnMillis,
          rest.turnBudgetSeconds,
          random
        );
        slotState.lastRawTurnMillis = slotData.lastTurnMillis;
        slotState.lastJitteredTurnMillis = lastTurnMillis;
      } else {
        lastTurnMillis = slotState.lastJitteredTurnMillis!;
      }

      const shouldResampleMean =
        slotState.lastJitteredMeanMillis === undefined ||
        slotState.lastRawMeanMillis !== slotData.meanTurnMillis ||
        (slotState.lastTurnKey !== turnKey && rest.activeSlot !== side);
      let meanTurnMillis: number;
      if (shouldResampleMean) {
        meanTurnMillis = jitterLiveTurnMillis(
          slotData.meanTurnMillis,
          rest.turnBudgetSeconds,
          random
        );
        slotState.lastRawMeanMillis = slotData.meanTurnMillis;
        slotState.lastJitteredMeanMillis = meanTurnMillis;
      } else {
        meanTurnMillis = slotState.lastJitteredMeanMillis!;
      }
      const shouldResampleGpu =
        slotData.gpuPercent !== undefined && (
          slotState.lastJitteredGpuPercent === undefined ||
          slotState.lastRawGpuPercent !== slotData.gpuPercent ||
          (slotState.lastTurnKey !== turnKey && rest.activeSlot !== side)
        );
      let gpuPercent: number | undefined;
      if (slotData.gpuPercent === undefined) {
        gpuPercent = undefined;
      } else if (shouldResampleGpu) {
        gpuPercent = jitterLiveGpuPercent(slotData.gpuPercent, random);
        slotState.lastRawGpuPercent = slotData.gpuPercent;
        slotState.lastJitteredGpuPercent = gpuPercent;
      } else {
        gpuPercent = slotState.lastJitteredGpuPercent;
      }
      slotState.lastTurnKey = turnKey;

      const ram = quantizeLivePeakRam(slotData.ram, slotState.ramOffset);
      const cpuCores = roundLiveCpuCores(slotData.cpuCores);
      const win = latestHistoryWin ?? (
        slotData.info?.win !== undefined
          ? getOrJitterWin(state.winByTurnSlot, rest.turn, side, slotData.info.win, random)
          : undefined
      );
      const next: LiveSlot = {
        ...slotData,
        lastTurnMillis,
        meanTurnMillis,
        ram,
        ...(cpuCores !== undefined ? {cpuCores} : {}),
        ...(gpuPercent !== undefined ? {gpuPercent} : {}),
      };
      if (win !== undefined) {
        next.info = {win};
      } else {
        delete next.info;
      }
      return next;
    };

    p1 = sanitizeSlotTelemetry('p1', p1, latestP1Win);
    p2 = sanitizeSlotTelemetry('p2', p2, latestP2Win);
  }

  return {
    ...rest,
    slot: slot ?? rest.slot,
    ...(!allowViewer || rest.coarseTelemetry ? {coarseTelemetry: true} : {}),
    ...(game1Summary !== undefined ? {game1Summary} : {}),
    p1,
    p2,
    ...(viewer !== undefined ? {viewer} : {}),
    ...(winHistory !== undefined ? {winHistory} : {}),
  };
}

// Registers the outbound-only Arena worker control-plane endpoints (/api/arena/*) and live
// spectator SSE / JSON feeds (/api/live.json, /api/battles/stream, /api/tournaments/:id/stream).
// The Mac Mini Arena host initiates all connections to the Linode web server authenticated by
// Bearer $ARENA_SECRET, so the public VPS holds zero inbound credentials to the execution host.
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
    return {
      ...buildLiveEventPayload(liveUpdatedAt ?? recentMatches[0]?.completedAt ?? 0),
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
      liveStale = true;
      liveRestarting = false;
      liveSmokeTesting = undefined;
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
          for (const [agentId, snap] of liveDiagnosticsByAgent) {
            if (snap.tournament) continue;
            liveDiagnosticsByAgent.delete(agentId);
            pushDiagnosticEvent(agentId, 'done', {versionId: snap.versionId});
          }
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
        frame.heartbeatSeq < latestReceivedLive.heartbeatSeq
      ) {
        armWatchdog(nowSec);
        options.onHeartbeat?.({at: nowSec, system: lastArenaSystem, live: latestReceivedLive});
        sendJson(res, 200, {ok: true, updatedAt: liveUpdatedAt ?? nowSec});
        return;
      }

      const ladder = db.getLadder(frame.ladderId);
      const allowViewer = isLadderPublic(ladder);
      const authorsByHash = allowViewer && ladder?.team === 'pools'
        ? teams.buildPoolAuthorsByHash(db.getActiveRosterForLadder(ladder.id), ladder.format)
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
      const p1 = active.p1 ? {...active.p1} : prev.p1!;
      const p2 = active.p2 ? {...active.p2} : prev.p2!;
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
      const chunkPersp = mode === 'append' ? extractPerspectiveLogs(incomingLines) : undefined;
      const canAppendPersp = Boolean(
        chunkPersp &&
        prev.p1Lines &&
        prev.p2Lines &&
        prevLines.length + incomingLines.length <= MAX_TABLE_LINES &&
        !incomingLines[incomingLines.length - 1]?.startsWith('|split|')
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

      if (mode === 'append' && chunkPersp) {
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
      games: rows.map(g =>
        enrichTournamentGame(publicDir, tournament.id, g, logFiles, tournament.format)),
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
      return {
        lastSeenAt,
        lastContactAt,
        lastHeartbeatAt,
        liveUpdatedAt,
        arenaSystem: lastArenaSystem,
        scheduler: lastSchedulerSnapshot,
        sseViewers: {
          battles: battleStreamClients.size,
          tournaments: tournamentViewers,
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
