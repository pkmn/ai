import * as http from 'http';

import {formatLadderFullName} from '../../db';
import type * as db from '../../db';
import {timerSettingsForFormat} from '../../static/ui/format';
import * as util from '../../static/util';
import type {Auth} from '../auth';
import type {PublicAgentInfo} from '../protocol';
import type * as ratings from '../ratings';
import * as simOps from '../sim/ops';
import type * as system from '../system';

export {formatLadderFullName, timerSettingsForFormat};
export const MAX_TABLE_LINES = 10_000;
export const LIVE_BROADCAST_DELAY_MAX_MILLIS = 500;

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

export function turnIncrementSeconds(format: string, rules?: readonly string[]): number {
  return simOps.timerSettingsForFormat(format, rules).addPerTurnSeconds;
}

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

// Live telemetry enforces a strict zero-log anti-scouting policy on `harvested` and open `pools` /
// `byot` ladders (spectators see turn numbers, Showdown chess clocks, SIGSTOP/SIGCONT slot state,
// XNU physical footprint RAM, and sanitized per-Pokémon HP% + bar color — never teams, Pokémon
// species, move choices, raw max HP, or battle logs). On `random` ladders and closed (`settling`)
// `pools` / `byot` ladders, `viewer` streams the live Showdown battle log because no further
// submissions or roster changes are accepted and agents execute in an airgapped sandbox without
// network access.
export interface LiveMatch {
  heartbeatSeq: number;
  matchId: string;
  ladderId: string;
  slot?: db.LadderSlot;
  format: string;
  game: number;
  bestOf?: number;
  swapped?: boolean;
  phase?: LivePhase;
  turn: number;
  activeSlot?: 'p1' | 'p2';
  startedAt?: number;
  turnStartedAt: number;
  turnBudgetSeconds: number;
  incrementSeconds: number;
  coarseTelemetry?: boolean;
  summaries?: LiveGameSummary[];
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

export type LiveMatchInput = Omit<LiveMatch, 'viewer' | 'summaries'> & {
  summaries?: LiveGameSummaryInput[];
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
  games: BattleHistoryGameEntry[];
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

export function gameLogSuffix(gameNumber: number): string {
  return gameNumber >= 1 && gameNumber <= 26
    ? String.fromCharCode(96 + gameNumber)
    : `-g${gameNumber}`;
}

export function isDeferredPublicLadder(
  ladder: Pick<db.LadderRow, 'team' | 'status'> | undefined
): boolean {
  return (ladder?.team === 'pools' || ladder?.team === 'byot') &&
    (ladder.status === 'settling' || ladder.status === 'archived');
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
  return Boolean(ladder && (ladder.team === 'random' || isDeferredPublicLadder(ladder)));
}

// Full battle logs (containing unpacked team sheets, real agent identities, and telemetry) are
// published as flat `<ladder_id>-logs.tar.zst` archives (streamable without unpacking) for
// random-battle (`random`) ladders (updated daily, as there are no proprietary team rosters)
// and for competitor team-pool (`pools`) or self-provided-team (`byot`) ladders once closed
// to new entries (`settling` daily rolling archive, finalized on `archived`).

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
    sseViewers: {battles: number; status: number; tournaments: number; diagnostics: number};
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
  logs?: string[];
}

export interface MatchCompleteResponse {
  ok: true;
  duplicate: boolean;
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
