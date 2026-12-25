// Declarative Arena scenario runner, probabilistic simulator, and CLI (`npm run mock`).
//
// Executes declarative `.mock` lifecycle commands (from scenario files, `stdin`, or one-by-one CLI
// arguments) across both fast Direct DB/FS mode (`npm run mock -- seed`, `tools/shots.ts`) and Live
// HTTP Server mode (`--server <url>`, `test/e2e.test.ts`), sampling outcomes probabilistically
// from per-ladder expected ratings via the Generalized Davidson model.

import {execFileSync} from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import * as zlib from 'zlib';

import * as sim from '@pkmn/sim';
import * as yaml from 'yaml';

import * as db from '../db';
import * as arena from '../server/arena';
import * as auth from '../server/auth';
import * as protocol from '../server/protocol';
import * as ratings from '../server/ratings';
import * as render from '../server/render';
import * as teams from '../server/teams';
import * as tournaments from '../server/tournaments';
import {renderPage as renderViewerPage} from '../server/viewer';
import * as wiki from '../server/wiki';
import {syncStaticLiveBanner} from '../static/build';
import {Project, reassignDeveloperInProjectsYaml} from '../static/projects';
import {escapeHtml, root, scoreFromCategory, slugify, toID, writeFileAtomic} from '../static/util';

import {
  CLI_USAGE,
  Command,
  extractGlobalCliFlags,
  getFlag,
  hasFlag,
  normalizeMatchCategory,
  parseBytesSpec,
  parseCommandTokens,
  parseDurationSeconds,
  parseExplicitOutcome,
  parseScript,
  parseTimestampSpec,
  tokenize,
} from './mock-parser';
import {
  ActiveLiveSim,
  CompletedSimGame,
  LEGAL_VGC_SPECIES,
  LIVE_DECISION_INTERVAL_MILLIS,
  LIVE_DECISION_JITTER_RATIO,
  LiveGameSim,
  READY_GRACE_SECONDS,
  ZERO_ERROR_PNG_BASE64,
  buildMockFinishedGamePokemon,
  buildMockGameWinHistory,
  buildPreStartTeamLines,
  buildSampleSidePokemon,
  buildShowdownTournamentLog,
  buildSimLogPreamble,
  buildSimLogStartLines,
  buildSimMons,
  createRng,
  formatHasTeamPreview,
  generateAvatarPng,
  generateValidHarvestedTeams,
  generateValidVgcTeams,
  parseFormatGen,
  resolveSimTurn,
  samplePackedTournamentTeam,
  sampleRealisticGameTurns,
  scheduleKoTurns,
  sha256OfTag,
  simMonsToHealth,
  simMonsToViewerPokemon,
  stepMulberry32,
} from './mock-sim';

export {
  LEGAL_VGC_SPECIES,
  createRng,
  extractGlobalCliFlags,
  generateValidHarvestedTeams,
  generateValidVgcTeams,
  parseCommandTokens,
  parseDurationSeconds,
  parseScript,
  parseTimestampSpec,
  tokenize,
};
export type {Command};

export const SCENARIOS_DIR = root('tools', 'scenarios');
export const SEED_SCENARIO = path.join(SCENARIOS_DIR, 'seed.mock');

export interface PendingSmokeConfig {
  status?: 'pass' | 'staged' | 'fail';
  error?: string;
  bytes?: number;
  durationMillis?: number;
  initMillis?: number;
  teamPreviewMillis?: number;
  turnMillis?: number;
  ram?: number;
}

export interface State {
  rngState: number;
  now: number;
  anchorNow: number;
  matchSeq: number;
  heartbeatSeq: number;
  lastMatchNumberByLadder: Record<string, number>;
  smogonSeq: number;
  discordSeq: number;
  vgcOffsetSeq: number;
  vgcOffsetBySlug: Record<string, number>;
  expectedRatings: Record<string, number>;
  matchupBiases: Record<string, number>;
  pendingSmoke: Record<string, PendingSmokeConfig>;
  liveMatch?: arena.LiveMatch;
  liveStale?: boolean;
  tournamentBroadcast?: tournaments.LiveBroadcast;
  featuredBattleId?: string;
}

export interface Options {
  db: db.Database;
  mockDir?: string;
  staticDir?: string;
  avatarsDir?: string;
  publicDir?: string;
  wikiDir?: string;
  laddersFile?: string;
  now?: number;
  seed?: number;
  serverUrl?: string;
  arenaSecret?: string;
  sessionSecret?: string;
  log?: (line: string) => void;
  onTimeChange?: (nowSeconds: number) => void;
  onCheckpoint?: (name: string, runner: Runner) => Promise<void> | void;
  onDiscordSync?: (runner: Runner) => Promise<void> | void;
  sleep?: (millis: number) => Promise<void>;
}

const ORGANIC_AGENT_POOL = [
  'BoltBeam',
  'ShowdownZero',
  'PorygonZ-RL',
  'Alabaster',
  'RegielekiNet',
  'TerastalMC',
  'PokeMCTS',
  'SmogonPPO',
  'StallBreaker',
  'FutureSight',
  'ChoiceBandit',
  'VictoryStar',
];

function createInitialState(now: number, rngSeed: number): State {
  return {
    rngState: rngSeed >>> 0,
    now,
    anchorNow: now,
    matchSeq: 0,
    heartbeatSeq: 0,
    lastMatchNumberByLadder: {},
    smogonSeq: 700000,
    discordSeq: 0,
    vgcOffsetSeq: 0,
    vgcOffsetBySlug: {},
    expectedRatings: {},
    matchupBiases: {},
    pendingSmoke: {},
    liveMatch: undefined,
    liveStale: false,
    tournamentBroadcast: undefined,
    featuredBattleId: undefined,
  };
}

export function buildMockSchedulerSnapshot(database: db.Database): arena.SchedulerSnapshot {
  const seq = database.getLadderMatchSequenceSummary();
  const hotVersionIds = new Set<number>();
  for (const ladder of database.getPlayableLadders()) {
    for (const e of database.getLeaderboardEntries(ladder.id)) {
      if ((e.role === 'champion' || e.role === 'challenger') && e.versionId % 3 !== 2) {
        hotVersionIds.add(e.versionId);
      }
    }
  }
  return {
    globalMatchCount: seq.globalMatchCount,
    lastMatchByLadder: seq.lastMatchByLadder,
    hotVersionIds: [...hotVersionIds],
    unavailableVersionIds: [],
  };
}

export class Runner {
  readonly db: db.Database;
  readonly staticDir: string;
  readonly avatarsDir: string;
  readonly projectsFile: string;
  readonly laddersFile: string;
  readonly publicDir?: string;
  readonly wikiDir?: string;
  readonly mockDir?: string;
  readonly stateFile?: string;
  private readonly baseStaticDir: string;
  private readonly baseLaddersFile: string;
  private readonly serverUrl?: string;
  private readonly arenaSecret?: string;
  private readonly arenaClient?: arena.Client;
  private readonly sessionSecret?: string;
  private readonly log: (line: string) => void;
  private readonly onTimeChange?: (nowSeconds: number) => void;
  private readonly onCheckpoint?: (name: string, runner: Runner) => Promise<void> | void;
  private readonly onDiscordSync?: (runner: Runner) => Promise<void> | void;
  private readonly customSleep?: (millis: number) => Promise<void>;
  private readonly devCookies: Map<string, string>;
  private readonly poolCache: Map<string, {key: string; pool: teams.CanonicalPoolEntry[]}>;
  state: State;

  constructor(options: Options) {
    this.db = options.db;
    this.mockDir = options.mockDir;
    this.baseStaticDir = root('static');
    this.baseLaddersFile = root('config', 'ladders.yml');
    this.staticDir = options.staticDir ?? (
      options.mockDir
        ? path.join(options.mockDir, 'static')
        : fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-mock-static-'))
    );
    this.avatarsDir = options.avatarsDir ?? path.join(this.staticDir, 'avatars');
    this.projectsFile = path.join(this.staticDir, 'projects.yml');
    this.laddersFile = options.laddersFile ??
      (options.mockDir ? path.join(options.mockDir, 'ladders.yml') : db.LADDERS_FILE);
    this.publicDir = options.publicDir;
    this.wikiDir = options.wikiDir ??
      (options.mockDir ? path.join(options.mockDir, 'wiki') : undefined);
    this.stateFile = options.mockDir ? path.join(options.mockDir, 'state.json') : undefined;
    this.serverUrl = options.serverUrl?.replace(/\/+$/, '');
    this.arenaSecret = options.arenaSecret;
    const resolvedSecret = options.arenaSecret ?? process.env.ARENA_SECRET;
    this.arenaClient = this.serverUrl && resolvedSecret
      ? new arena.Client({serverUrl: this.serverUrl, arenaSecret: resolvedSecret})
      : undefined;
    this.sessionSecret = options.sessionSecret;
    this.log = options.log ?? (() => undefined);
    this.onTimeChange = options.onTimeChange;
    this.onCheckpoint = options.onCheckpoint;
    this.onDiscordSync = options.onDiscordSync;
    this.customSleep = options.sleep;
    this.devCookies = new Map<string, string>();
    this.poolCache = new Map();

    const initialNow = options.now ?? Math.floor(Date.now() / 1000);
    const initialSeed = options.seed ?? 20261110;
    if (this.stateFile && fs.existsSync(this.stateFile)) {
      const loaded = JSON.parse(
        fs.readFileSync(this.stateFile, 'utf8')
      ) as Partial<State>;
      this.state = {
        ...createInitialState(initialNow, initialSeed),
        ...loaded,
        liveMatch: loaded.liveMatch ?? undefined,
        tournamentBroadcast: loaded.tournamentBroadcast ?? undefined,
      };
      if (options.now !== undefined) {
        this.state.now = options.now;
        this.state.anchorNow = options.now;
      }
      if (options.seed !== undefined) {
        this.state.rngState = options.seed >>> 0;
      }
    } else {
      this.state = createInitialState(initialNow, initialSeed);
    }
  }

  private getArenaClient(): arena.Client {
    if (this.arenaClient) return this.arenaClient;
    if (!this.serverUrl) {
      throw new Error('No serverUrl configured for Arena HTTP client');
    }
    const secret = this.arenaSecret ?? process.env.ARENA_SECRET ?? '';
    if (!secret) {
      throw new Error('Missing ARENA_SECRET for Arena HTTP client');
    }
    return new arena.Client({serverUrl: this.serverUrl, arenaSecret: secret});
  }

  saveState() {
    if (!this.stateFile) return;
    fs.mkdirSync(path.dirname(this.stateFile), {recursive: true});
    fs.writeFileSync(this.stateFile, `${JSON.stringify(this.state, undefined, 2)}\n`, 'utf8');
  }

  nextFloat(): number {
    const step = stepMulberry32(this.state.rngState);
    this.state.rngState = step.nextState;
    return step.unit;
  }

  nextInt = (max: number): number => {
    if (max <= 1) return 0;
    return Math.min(max - 1, Math.floor(this.nextFloat() * max));
  };

  setNow(nowSeconds: number) {
    this.state.now = Math.floor(nowSeconds);
    this.onTimeChange?.(this.state.now);
  }

  buildLiveDocument(): arena.LiveDocument {
    const countsBySlot = this.db.getMatchCountsBySlot();
    const recentRaw = this.db.getRecentMatches(25);
    const targetPublic = this.publicDir ?? render.PUBLIC_DIR;
    return {
      updatedAt: this.state.now,
      stale: Boolean(this.state.liveStale),
      live: this.state.liveStale ? undefined : this.state.liveMatch,
      pageSize: 25,
      totalMatches: countsBySlot.all ?? recentRaw.length,
      countsBySlot,
      historyEndpoint: '/api/battles.json',
      recentMatches: arena.enrichMatchViews(targetPublic, this.db, recentRaw),
    };
  }

  async runFile(filePath: string): Promise<void> {
    const content = fs.readFileSync(filePath, 'utf8');
    await this.runScript(content);
  }

  async runScript(script: string): Promise<void> {
    const commands = parseScript(script);
    for (const cmd of commands) {
      await this.execCommand(cmd);
    }
    this.saveState();
  }

  async execLine(line: string): Promise<void> {
    const commands = parseScript(line);
    for (const cmd of commands) {
      await this.execCommand(cmd);
    }
    this.saveState();
  }

  async execTokens(tokens: string[]): Promise<void> {
    if (!tokens.length) return;
    await this.execCommand(parseCommandTokens(tokens));
    this.saveState();
  }

  async execCommand(cmd: Command): Promise<void> {
    const verb = cmd.positional[0]?.toLowerCase();
    if (!verb) return;

    switch (verb) {
      case 'reset':
        this.cmdReset(cmd);
        return;
      case 'time':
        this.cmdTime(cmd);
        return;
      case 'rng':
        this.cmdRng(cmd);
        return;
      case 'checkpoint':
        if (this.onCheckpoint) {
          const name = cmd.positional[1] ?? '';
          await this.onCheckpoint(name, this);
        }
        return;
      case 'register':
        await this.cmdRegister(cmd);
        return;
      case 'qualify':
        this.cmdSetQualification(cmd, 'qualified');
        return;
      case 'disable':
        this.cmdSetQualification(cmd, 'disabled');
        return;
      case 'reassign':
        this.cmdReassign(cmd);
        return;
      case 'refund-cooldown':
        this.cmdRefundCooldown(cmd);
        return;
      case 'discord':
        await this.cmdDiscord(cmd);
        return;
      case 'ladder':
        await this.cmdLadder(cmd);
        return;
      case 'submit':
        await this.cmdSubmit(cmd);
        return;
      case 'smoke':
        await this.cmdSmoke(cmd);
        return;
      case 'quarantine':
        await this.cmdQuarantine(cmd);
        return;
      case 'unquarantine':
        this.cmdUnquarantine(cmd);
        return;
      case 'play':
        await this.cmdPlay(cmd);
        return;
      case 'settle':
        await this.cmdSettle(cmd);
        return;
      case 'match':
        await this.cmdMatch(cmd);
        return;
      case 'live':
        await this.cmdLive(cmd);
        return;
      case 'tournament':
        await this.cmdTournament(cmd);
        return;
      case 'wiki':
        await this.cmdWiki(cmd);
        return;
      case 'render':
        this.cmdRender();
        return;
      case 'simulate':
        await this.cmdSimulate(cmd);
        return;
      default:
        throw new Error(`Unknown mock command "${verb}" at line ${cmd.lineNumber}: ${cmd.raw}`);
    }
  }

  private touchAtNow(filePath: string) {
    fs.utimesSync(filePath, this.state.now, this.state.now);
  }

  private ensureStaticInitialized() {
    fs.mkdirSync(this.staticDir, {recursive: true});
    fs.mkdirSync(this.avatarsDir, {recursive: true});
    for (const name of STATIC_FILES) {
      const src = path.join(this.baseStaticDir, name);
      const dst = path.join(this.staticDir, name);
      if (fs.existsSync(src) && !fs.existsSync(dst)) {
        fs.mkdirSync(path.dirname(dst), {recursive: true});
        fs.copyFileSync(src, dst);
        this.touchAtNow(dst);
      }
    }
    copyStaticTours(this.staticDir, false);
    if (!fs.existsSync(this.projectsFile)) {
      const baseProjects = path.join(this.baseStaticDir, 'projects.yml');
      fs.copyFileSync(baseProjects, this.projectsFile);
      this.touchAtNow(this.projectsFile);
    }
    const zeroPngPath = path.join(this.avatarsDir, '0-error.png');
    if (!fs.existsSync(zeroPngPath)) {
      fs.writeFileSync(zeroPngPath, Buffer.from(ZERO_ERROR_PNG_BASE64, 'base64'));
    }
    if (!fs.existsSync(this.laddersFile) && fs.existsSync(this.baseLaddersFile)) {
      fs.mkdirSync(path.dirname(this.laddersFile), {recursive: true});
      fs.copyFileSync(this.baseLaddersFile, this.laddersFile);
    }
  }

  private clearDatabaseTables() {
    this.db.db.exec('PRAGMA foreign_keys = OFF;');
    try {
      const tables = this.db.db.prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table'
           AND (
             name = 'sqlite_sequence' OR
             (name NOT LIKE 'sqlite_%' AND name != 'schema_migrations')
           )`
      ).all() as Array<{name: string}>;
      this.db.inTransaction(() => {
        for (const {name} of tables) {
          this.db.db.exec(`DELETE FROM "${name.replace(/"/g, '""')}";`);
        }
      });
    } finally {
      this.db.db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  private cmdReset(cmd: Command) {
    const seedFlag = getFlag(cmd, 'seed');
    const nowFlag = getFlag(cmd, 'now');
    const openLadders = hasFlag(cmd, 'open-ladders');

    const nextSeed = seedFlag !== undefined ? Number(seedFlag) : 20261110;
    const nextAnchorNow = nowFlag !== undefined
      ? parseTimestampSpec(nowFlag, this.state.now, this.state.anchorNow)
      : this.state.anchorNow;

    this.state = createInitialState(nextAnchorNow, nextSeed);
    this.onTimeChange?.(this.state.now);
    this.devCookies.clear();
    this.poolCache.clear();
    this.clearDatabaseTables();

    fs.mkdirSync(this.staticDir, {recursive: true});
    fs.mkdirSync(this.avatarsDir, {recursive: true});
    for (const name of STATIC_FILES) {
      const src = path.join(this.baseStaticDir, name);
      const dst = path.join(this.staticDir, name);
      if (fs.existsSync(src) && src !== dst) {
        fs.mkdirSync(path.dirname(dst), {recursive: true});
        fs.copyFileSync(src, dst);
        this.touchAtNow(dst);
      }
    }
    copyStaticTours(this.staticDir, true);

    const baseProjects = path.join(this.baseStaticDir, 'projects.yml');
    if (path.resolve(baseProjects) !== path.resolve(this.projectsFile)) {
      const parsed = (yaml.parse(fs.readFileSync(baseProjects, 'utf8')) ?? []) as Project[];
      for (const proj of parsed) {
        delete proj.arena;
      }
      fs.writeFileSync(this.projectsFile, yaml.stringify(parsed), 'utf8');
      this.touchAtNow(this.projectsFile);
    }
    fs.writeFileSync(
      path.join(this.avatarsDir, '0-error.png'),
      Buffer.from(ZERO_ERROR_PNG_BASE64, 'base64')
    );

    if (fs.existsSync(this.baseLaddersFile)) {
      const parsed = db.parseLaddersYaml(fs.readFileSync(this.baseLaddersFile, 'utf8'));
      const bySlot = new Map<db.LadderSlot, db.LadderConfig>();
      const isLiveStatus = (s?: db.LadderStatus) => s === 'active' || s === 'settling';
      for (const entry of parsed) {
        const slot = entry.slot ?? db.inferLadderSlot(entry.name, entry.format);
        const existing = bySlot.get(slot);
        if (!existing || (!isLiveStatus(existing.status) && isLiveStatus(entry.status))) {
          bySlot.set(slot, entry);
        }
      }
      const normalized = [...bySlot.entries()].map(([slot, entry]) => ({
        ...entry,
        name: slot.toUpperCase(),
        status: openLadders ? 'active' : 'upcoming',
      }));
      const rawLadders = yaml.stringify(normalized);
      if (path.resolve(this.baseLaddersFile) !== path.resolve(this.laddersFile)) {
        fs.mkdirSync(path.dirname(this.laddersFile), {recursive: true});
        fs.writeFileSync(this.laddersFile, rawLadders, 'utf8');
        this.db.syncLadders(this.laddersFile, this.state.now);
      } else {
        this.db.syncLaddersFromYaml(rawLadders, this.state.now);
      }
      this.seedMockPsLadders();
    }

    if (this.mockDir) {
      fs.mkdirSync(this.mockDir, {recursive: true});
      fs.writeFileSync(
        path.join(this.mockDir, 'vgc-teams.txt'),
        `${generateValidVgcTeams(20, 42).join('\n\n')}\n`,
        'utf8'
      );
    }

    if (this.wikiDir) {
      fs.rmSync(this.wikiDir, {recursive: true, force: true});
      this.ensureWikiRepo();
    }

    this.db.syncProjects(this.projectsFile, this.avatarsDir, this.state.now);
  }

  private seedMockPsLadders() {
    const refs: Record<
      string,
      Array<{
        rank: number;
        elo: number;
        rpr: number;
        rprd: number;
        gxe: number;
        username: string;
      }>
    > = {
      gen1ou: [
        {rank: 1, elo: 1612, rpr: 1786, rprd: 32, gxe: 81.9, username: 'SpaceHunterX'},
        {rank: 10, elo: 1534, rpr: 1758, rprd: 34, gxe: 79.7, username: 'RBYVet'},
        {rank: 100, elo: 1488, rpr: 1712, rprd: 38, gxe: 75.5, username: 'TaurosLead'},
      ],
      gen3ou: [
        {rank: 1, elo: 1855, rpr: 1785, rprd: 26, gxe: 82.0, username: 'fullsendcrashout'},
        {rank: 10, elo: 1768, rpr: 1759, rprd: 33, gxe: 79.8, username: 'ADVRoxas'},
        {rank: 100, elo: 1637, rpr: 1657, rprd: 35, gxe: 69.6, username: 'Sandstream'},
      ],
      gen9ou: [
        {rank: 1, elo: 1941, rpr: 1875, rprd: 42, gxe: 87.9, username: 'gflowers'},
        {rank: 10, elo: 1792, rpr: 1748, rprd: 32, gxe: 78.8, username: 'chillyraptor'},
        {rank: 100, elo: 1700, rpr: 1715, rprd: 36, gxe: 75.8, username: 'KingambitMain'},
      ],
      gen9randombattle: [
        {rank: 1, elo: 2427, rpr: 1964, rprd: 29, gxe: 92.1, username: 'CinccinoNew'},
        {rank: 10, elo: 2373, rpr: 1926, rprd: 26, gxe: 90.6, username: 'RandbatsAce'},
        {rank: 100, elo: 2216, rpr: 1850, rprd: 25, gxe: 86.5, username: 'ChoiceScarf'},
      ],
      gen9championsvgc2026regmc: [
        {rank: 1, elo: 1859, rpr: 1772, rprd: 39, gxe: 80.8, username: 'v stepped into'},
        {rank: 10, elo: 1749, rpr: 1729, rprd: 38, gxe: 77.1, username: 'FitzChivalry115'},
        {rank: 100, elo: 1676, rpr: 1667, rprd: 43, gxe: 70.7, username: 'TrickRoomVGC'},
      ],
      gen9championsvgc2026regmd: [
        {rank: 1, elo: 1754, rpr: 1719, rprd: 27, gxe: 76.2, username: 'spottedwoot'},
        {rank: 10, elo: 1712, rpr: 1685, rprd: 29, gxe: 72.8, username: 'scribblescribble'},
        {rank: 100, elo: 1615, rpr: 1650, rprd: 31, gxe: 69.0, username: 'FakeOutLead'},
      ],
    };
    for (const l of this.db.getLadders()) {
      const list = refs[l.format];
      if (!list || this.db.getPsLadders(l.id).length > 0) continue;
      this.db.replacePsLadders(
        l.id,
        list.map(ref => ({...ref, format: l.format, fetchedAt: this.state.now}))
      );
    }
  }

  private cmdTime(cmd: Command) {
    const spec = cmd.positional[1];
    if (!spec) throw new Error('Usage: time <+dur|-dur|now|now-dur|iso|unix>');
    this.setNow(parseTimestampSpec(spec, this.state.now, this.state.anchorNow));
  }

  private cmdRng(cmd: Command) {
    const rngSeed = Number(cmd.positional[1]);
    if (!Number.isFinite(rngSeed)) throw new Error('Usage: rng <seed>');
    this.state.rngState = rngSeed >>> 0;
  }

  private loadProjectsArray(): Project[] {
    this.ensureStaticInitialized();
    return (yaml.parse(fs.readFileSync(this.projectsFile, 'utf8')) ?? []) as Project[];
  }

  private saveProjectsArray(projects: Project[]) {
    fs.writeFileSync(this.projectsFile, yaml.stringify(projects), 'utf8');
    this.touchAtNow(this.projectsFile);
  }

  private nextSmogonSpec(github: string, rawSmogon?: string): string {
    if (rawSmogon) {
      if (/\.\d+$/.test(rawSmogon) || /^\d+$/.test(rawSmogon)) return rawSmogon;
      this.state.smogonSeq++;
      return `${rawSmogon}.${this.state.smogonSeq}`;
    }
    const existing = this.db.getDeveloperByGitHub(github);
    if (existing) return `${existing.smogonUsername}.${existing.smogonId}`;
    this.state.smogonSeq++;
    return `${github}.${this.state.smogonSeq}`;
  }

  private nextDiscordIdentity(github: string, spec?: string): {id: string; username: string} {
    if (spec && spec !== 'auto') {
      const colon = spec.indexOf(':');
      if (colon > 0) {
        return {id: spec.slice(0, colon), username: spec.slice(colon + 1)};
      }
      if (/^\d+$/.test(spec)) {
        return {id: spec, username: github};
      }
    }
    this.state.discordSeq++;
    const id = `400000000000${String(this.state.discordSeq).padStart(6, '0')}`;
    return {id, username: spec && spec !== 'auto' ? spec : github};
  }

  private syncGuildMember(id: string, username: string) {
    this.db.db.prepare(
      'INSERT OR REPLACE INTO discord_members (id, username, updated_at) VALUES (?, ?, ?)'
    ).run(id, username, this.state.now);
  }

  private async cmdRegister(cmd: Command) {
    const name = cmd.positional[1];
    if (!name) throw new Error('Usage: register <name> [--owner <gh[:smogon]>...]');
    const slug = slugify(name).toLowerCase();
    const isPending = hasFlag(cmd, 'pending');
    const isDisabled = hasFlag(cmd, 'disabled');
    const isBanned = hasFlag(cmd, 'banned');
    const noGuild = hasFlag(cmd, 'no-guild');
    const logoFlag = getFlag(cmd, 'logo');
    const companyName = getFlag(cmd, 'company');
    const companyUrl = getFlag(cmd, 'company-url');
    const company: Project['company'] = companyName
      ? (companyUrl ? {name: companyName, url: companyUrl} : companyName)
      : undefined;
    const discordSpecs = cmd.flags.get('discord') ?? [];

    const rawOwners = cmd.flags.get('owner') ?? [];
    const ownerEntries: Array<{github: string; smogon: string}> = [];
    if (rawOwners.length === 0) {
      const defaultGh = `${slug.replace(/[^a-z0-9]/g, '')}dev`;
      ownerEntries.push({github: defaultGh, smogon: this.nextSmogonSpec(defaultGh)});
    } else {
      for (const raw of rawOwners) {
        const colon = raw.indexOf(':');
        const gh = (colon > 0 ? raw.slice(0, colon) : raw).trim().toLowerCase();
        const sm = colon > 0 ? raw.slice(colon + 1).trim() : undefined;
        ownerEntries.push({github: gh, smogon: this.nextSmogonSpec(gh, sm)});
      }
    }

    let logo: string | undefined;
    if (logoFlag === 'auto') {
      logo = `${slug}.png`;
      fs.mkdirSync(this.avatarsDir, {recursive: true});
      fs.writeFileSync(path.join(this.avatarsDir, logo), await generateAvatarPng(slug));
    } else if (logoFlag) {
      logo = logoFlag;
      const logoPath = path.join(this.avatarsDir, logo);
      if (!fs.existsSync(logoPath)) {
        fs.mkdirSync(this.avatarsDir, {recursive: true});
        fs.writeFileSync(logoPath, await generateAvatarPng(slug));
      }
    }

    const ownersMap: Record<string, string> = {};
    for (const o of ownerEntries) {
      ownersMap[o.github] = o.smogon;
    }

    const projects = this.loadProjectsArray();
    let entry = projects.find(
      p => p.name === name || (p.name && slugify(p.name).toLowerCase() === slug)
    );
    const arenaBlock: NonNullable<Project['arena']> = {
      ...(logo ? {logo} : {}),
      owners: ownersMap,
    };

    if (entry) {
      entry.arena = arenaBlock;
      if (company) entry.company = company;
    } else {
      entry = {
        name,
        site: 'https://pkmn.cc',
        ...(company ? {company} : {}),
        active: new Date(this.state.now * 1000).getUTCFullYear(),
        license: 'MIT',
        source: name === '0 ERROR'
          ? 'https://github.com/pkmn/engine'
          : `https://github.com/${ownerEntries[0].github}/${slug}`,
        ...(name === '0 ERROR'
          ? {engine: {name: 'pkmn', url: 'https://github.com/pkmn/engine'}}
          : {}),
        language: name === '0 ERROR' ? ['Zig', 'TypeScript'] : ['Python', 'Rust'],
        platform: [
          {name: 'Pokémon Showdown!', url: 'https://github.com/smogon/pokemon-showdown'},
        ],
        arena: arenaBlock,
      };
      projects.unshift(entry);
    }
    this.saveProjectsArray(projects);

    if (isBanned) {
      await this.db.syncProjectsWithSmogon(this.projectsFile, {
        avatarsDir: this.avatarsDir,
        now: this.state.now,
        refreshSmogonNames: true,
        lookupSmogon: raw => {
          const s = String(raw);
          const dot = s.lastIndexOf('.');
          const id = dot > 0 ? Number(s.slice(dot + 1)) : 999999;
          const username = dot > 0 ? s.slice(0, dot) : s;
          return Promise.resolve({
            id,
            username,
            slug: username.toLowerCase(),
            url: `https://www.smogon.com/forums/members/${username.toLowerCase()}.${id}/`,
            banned: true,
          });
        },
      });
      return;
    }

    this.db.syncProjects(this.projectsFile, this.avatarsDir, this.state.now);

    if (isDisabled) {
      delete entry.arena;
      this.saveProjectsArray(projects);
      this.db.syncProjects(this.projectsFile, this.avatarsDir, this.state.now);
      return;
    }

    if (!isPending) {
      const laddersFlag = getFlag(cmd, 'ladders');
      const slots = laddersFlag
        ? db.parseLadderSlotTokens([laddersFlag])
        : [...db.ALL_SLOTS];
      this.db.setAgentLadders(slug, slots, this.state.now);
    }

    if (discordSpecs[0] === 'none') return;
    // Pending projects leave Discord unlinked unless `--discord` is explicitly provided.
    if (isPending && discordSpecs.length === 0) return;

    for (let idx = 0; idx < ownerEntries.length; idx++) {
      const gh = ownerEntries[idx].github;
      const spec = discordSpecs[idx] ?? (idx === 0 ? discordSpecs[0] : undefined);
      if (spec === 'none') continue;
      if (discordSpecs.length > 0 && idx > 0 && discordSpecs[idx] === undefined) continue;
      const identity = this.nextDiscordIdentity(gh, spec);
      this.db.linkDeveloperDiscord(gh, identity.id, identity.username);
      if (!noGuild) {
        this.syncGuildMember(identity.id, identity.username);
      }
    }
  }

  private resolveAgent(spec: string) {
    const bySlug = this.db.getAgentBySlug(spec.toLowerCase()) ??
      this.db.getAgentBySlug(slugify(spec).toLowerCase());
    if (bySlug) return bySlug;
    const targetId = toID(spec);
    const all = this.db.db.prepare('SELECT slug FROM agents').all() as Array<{slug: string}>;
    for (const row of all) {
      const a = this.db.getAgentBySlug(row.slug);
      if (a && (toID(a.name) === targetId || a.name.toLowerCase() === spec.toLowerCase())) {
        return a;
      }
    }
    throw new Error(`Unknown agent "${spec}"`);
  }

  private resolveAgentVersion(spec: string, ladderId?: string) {
    const atIdx = spec.lastIndexOf('@');
    if (atIdx > 0) {
      const agentPart = spec.slice(0, atIdx);
      const verPart = spec.slice(atIdx + 1);
      const agent = this.resolveAgent(agentPart);
      const ver = this.db.getVersionBySlugAndLabel(agent.slug, verPart);
      if (!ver) {
        throw new Error(`Version "${verPart}" not found for agent "${agent.slug}"`);
      }
      return ver;
    }
    const agent = this.resolveAgent(spec);
    if (ladderId) {
      const entries = this.db.getLeaderboardEntries(ladderId)
        .filter(e => e.agentId === agent.id && e.role !== 'retired');
      if (entries.length > 0) {
        const chosen = entries[0];
        const ver = this.db.getVersionById(chosen.versionId)!;
        return {...ver, agentSlug: agent.slug, agentName: agent.name};
      }
    }
    const history = this.db.getVersionsForAgent(agent.id);
    const passed = history.find(v => v.smokeStatus === 'passed') ?? history[0];
    if (!passed) {
      throw new Error(`Agent "${agent.slug}" has no submitted versions`);
    }
    const ver = this.db.getVersionById(passed.id)!;
    return {...ver, agentSlug: agent.slug, agentName: agent.name};
  }

  private cmdSetQualification(cmd: Command, target: 'qualified' | 'disabled') {
    const spec = cmd.positional[1];
    if (!spec) throw new Error(`Usage: ${cmd.positional[0]} <agent>`);
    const agent = this.resolveAgent(spec);
    if (target === 'qualified') {
      const rawSlots = cmd.positional
        .slice(2)
        .flatMap(t => t.split(','))
        .map(t => t.trim().toLowerCase())
        .filter(Boolean);
      const slots = rawSlots.length === 0
        ? [...db.ALL_SLOTS]
        : db.parseLadderSlotTokens(rawSlots);
      this.db.setAgentLadders(agent.slug, slots, this.state.now);
      return;
    }
    const projects = this.loadProjectsArray();
    const proj = projects.find(
      p => p.name && slugify(p.name).toLowerCase() === agent.slug
    );
    if (!proj) throw new Error(`Project "${agent.name}" not found in ${this.projectsFile}`);
    delete proj.arena;
    this.saveProjectsArray(projects);
    this.db.syncProjects(this.projectsFile, this.avatarsDir, this.state.now);
  }

  private cmdReassign(cmd: Command) {
    const github = cmd.positional[1];
    const targetRaw = cmd.positional[2] ?? (hasFlag(cmd, 'none') ? '--none' : undefined);
    if (!github || !targetRaw) {
      throw new Error('Usage: reassign <github> <target-agent|--none> [--smogon <spec>]');
    }
    const targetSlug = targetRaw === '--none' || targetRaw === 'none'
      ? undefined
      : this.resolveAgent(targetRaw).slug;
    const smogonFlag = getFlag(cmd, 'smogon');
    const existingDev = this.db.getDeveloperByGitHub(github);
    const smogonValue = smogonFlag
      ? this.nextSmogonSpec(github, smogonFlag)
      : existingDev
        ? `${existingDev.smogonUsername}.${existingDev.smogonId}`
        : this.nextSmogonSpec(github);

    this.ensureStaticInitialized();
    const updated = reassignDeveloperInProjectsYaml(
      fs.readFileSync(this.projectsFile, 'utf8'),
      github,
      targetSlug,
      smogonValue
    );
    fs.writeFileSync(this.projectsFile, updated.yaml, 'utf8');
    this.db.syncProjects(this.projectsFile, this.avatarsDir, this.state.now);
  }

  private cmdRefundCooldown(cmd: Command) {
    const spec = cmd.positional[1];
    if (!spec) throw new Error('Usage: refund-cooldown <agent> [rby|adv|sv|rand|vgc|smoke]');
    const agent = this.resolveAgent(spec);
    const rawTarget = cmd.positional[2];
    const target = rawTarget ? db.parseCooldownRefundTarget(rawTarget) : undefined;
    this.db.refundCooldown(agent.slug, this.state.now, target);
  }

  private async cmdDiscord(cmd: Command) {
    const sub = cmd.positional[1]?.toLowerCase();
    if (sub === 'link') {
      const gh = cmd.positional[2]?.toLowerCase();
      if (!gh) throw new Error('Usage: discord link <github> [<id>:<username>] [--no-guild]');
      const identity = this.nextDiscordIdentity(gh, cmd.positional[3]);
      this.db.linkDeveloperDiscord(gh, identity.id, identity.username);
      if (!hasFlag(cmd, 'no-guild')) {
        this.syncGuildMember(identity.id, identity.username);
      }
      return;
    }
    if (sub === 'unlink') {
      const gh = cmd.positional[2]?.toLowerCase();
      if (!gh) throw new Error('Usage: discord unlink <github>');
      this.db.unlinkDeveloperDiscord(gh);
      return;
    }
    if (sub === 'sync') {
      if (this.onDiscordSync) {
        await this.onDiscordSync(this);
      }
      return;
    }
    throw new Error(`Unknown discord subcommand "${String(sub)}"`);
  }

  resolveLadders(spec: string): db.LadderRow[] {
    const all = this.db.getLadders();
    const trimmed = spec.trim();
    if (trimmed.toLowerCase() === 'all') {
      return all.filter(l => l.status !== 'archived');
    }
    const parts = trimmed.split(',').map(s => s.trim()).filter(Boolean);
    const out: db.LadderRow[] = [];
    const seen = new Set<string>();
    for (const part of parts) {
      const lower = part.toLowerCase();
      const exact = all.find(l => l.id.toLowerCase() === lower);
      if (exact) {
        if (!seen.has(exact.id)) {
          seen.add(exact.id);
          out.push(exact);
        }
        continue;
      }
      const bySlot =
        all.find(l => l.slot === lower && (l.status === 'active' || l.status === 'upcoming')) ??
        all.find(l => l.slot === lower && l.status === 'settling') ??
        all.find(l => l.slot === lower);
      if (!bySlot) {
        throw new Error(`Unknown ladder "${part}"`);
      }
      if (!seen.has(bySlot.id)) {
        seen.add(bySlot.id);
        out.push(bySlot);
      }
    }
    return out;
  }

  private syncLadderFileStatuses() {
    if (!fs.existsSync(this.laddersFile)) return;
    if (path.resolve(this.laddersFile) === path.resolve(root('config', 'ladders.yml'))) return;
    const rows = this.db.getLadders();
    const existingCfg = (yaml.parse(fs.readFileSync(this.laddersFile, 'utf8')) ?? []) as
      db.LadderConfig[];
    const byId = new Map(existingCfg.map(c => [c.id, c]));
    const next: db.LadderConfig[] = rows.map(r => {
      const prev = byId.get(r.id);
      return {
        name: r.name,
        format: r.format,
        version: r.version,
        id: r.id,
        ...(r.discord ? {discord: r.discord} : {}),
        team: r.team,
        status: r.status,
        ...(r.teams !== undefined ? {teams: r.teams} : {}),
        ...(prev?.pools ? {pools: prev.pools} : {}),
      };
    });
    fs.writeFileSync(this.laddersFile, yaml.stringify(next), 'utf8');
  }

  private async cmdLadder(cmd: Command) {
    const sub = cmd.positional[1]?.toLowerCase();
    if (sub === 'open') {
      const targetSpec = cmd.positional[2] ?? 'all';
      for (const ladder of this.resolveLadders(targetSpec)) {
        this.db.setLadderStatus(ladder.id, 'active', this.state.now);
      }
      this.syncLadderFileStatuses();
      return;
    }
    if (sub === 'status') {
      const targetSpec = cmd.positional[2];
      const status = cmd.positional[3] as db.LadderStatus | undefined;
      if (!targetSpec || !status) {
        throw new Error('Usage: ladder status <ladders|all> <upcoming|active|settling|archived>');
      }
      for (const ladder of this.resolveLadders(targetSpec)) {
        const updated = this.db.setLadderStatus(ladder.id, status, this.state.now);
        if (
          !this.serverUrl &&
          this.publicDir &&
          arena.isDeferredPublicLadder(updated)
        ) {
          arena.promotePrivateLadderLogs(this.publicDir, updated.id);
        }
      }
      this.syncLadderFileStatuses();
      return;
    }
    if (sub === 'add') {
      const id = cmd.positional[2];
      const name = getFlag(cmd, 'name');
      const format = getFlag(cmd, 'format');
      if (!id || !name || !format) {
        throw new Error('Usage: ladder add <id> --name <title> --format <fmt> [--team <mode>]');
      }
      const team = (getFlag(cmd, 'team') ?? 'harvested') as db.TeamMode;
      const teamCount = team === 'pools' ? Number(getFlag(cmd, 'teams') ?? 20) : undefined;
      const status = (getFlag(cmd, 'status') ?? 'active') as db.LadderStatus;
      const discord = getFlag(cmd, 'discord');

      this.ensureStaticInitialized();
      const cfgs = fs.existsSync(this.laddersFile)
        ? ((yaml.parse(fs.readFileSync(this.laddersFile, 'utf8')) ?? []) as db.LadderConfig[])
        : [];
      const filtered = cfgs.filter(c => c.id !== id);
      const version = getFlag(cmd, 'version') ?? db.SIM_VERSION;
      filtered.push({
        name,
        format,
        version,
        id,
        ...(discord ? {discord} : {}),
        team,
        status,
        ...(teamCount !== undefined ? {teams: teamCount} : {}),
      });
      if (path.resolve(this.laddersFile) !== path.resolve(root('config', 'ladders.yml'))) {
        fs.writeFileSync(this.laddersFile, yaml.stringify(filtered), 'utf8');
      }
      this.db.syncLaddersFromYaml(yaml.stringify(filtered), this.state.now);
      this.seedMockPsLadders();
      return;
    }
    if (sub === 'rotate') {
      const oldSpec = cmd.positional[2];
      const archiveName = getFlag(cmd, 'archive-name') ?? getFlag(cmd, 'name');
      if (!oldSpec || !archiveName) {
        throw new Error(
          'Usage: ladder rotate <old> --archive-name <title> [--new <id>] ' +
          '[--new-name <title>] [--version <ver>]'
        );
      }
      const oldLadder = this.resolveLadders(oldSpec)[0];
      const newId = getFlag(cmd, 'new');
      const newTeamsFlag = getFlag(cmd, 'teams');
      const rotated = this.db.rotateLadder({
        oldLadderId: oldLadder.id,
        archivedName: archiveName,
        ...(newId
          ? {
            next: {
              id: newId,
              name: getFlag(cmd, 'new-name'),
              format: getFlag(cmd, 'format'),
              version: getFlag(cmd, 'version'),
              team: getFlag(cmd, 'team') as db.TeamMode | undefined,
              teams: newTeamsFlag !== undefined ? Number(newTeamsFlag) : undefined,
              discord: getFlag(cmd, 'discord'),
            },
          }
          : {}),
        now: this.state.now,
      });
      if (
        !this.serverUrl &&
        this.publicDir &&
        arena.isDeferredPublicLadder(rotated.oldLadder)
      ) {
        arena.promotePrivateLadderLogs(this.publicDir, rotated.oldLadder.id);
      }
      this.syncLadderFileStatuses();
      this.seedMockPsLadders();
      return;
    }
    if (sub === 'anchor') {
      const targetSpec = cmd.positional[2];
      const verSpec = cmd.positional[3];
      if (!targetSpec || !verSpec) {
        throw new Error('Usage: ladder anchor <ladders|all> <agent>[@<ver>]');
      }
      for (const ladder of this.resolveLadders(targetSpec)) {
        const ver = this.resolveAgentVersion(verSpec, ladder.id);
        this.db.setLadderAnchor(ladder.id, ver.agentSlug, ver.version, this.state.now);
      }
      return;
    }
    if (sub === 'teams') {
      const targetSpec = cmd.positional[2] ?? 'all';
      const countFlag = getFlag(cmd, 'count');
      const count = countFlag !== undefined ? Number(countFlag) : 4;
      if (!Number.isInteger(count) || count < 2) {
        throw new Error('--count must be an integer >= 2');
      }
      const targets = this.resolveLadders(targetSpec).filter(l => l.team === 'harvested');
      if (targets.length === 0) {
        throw new Error(`No harvested ladders matched "${targetSpec}"`);
      }
      for (const ladder of targets) {
        const rawTeams = generateValidHarvestedTeams(ladder.format, count);
        const packed = teams.validateHarvestedTeams(rawTeams, ladder.format);
        this.db.replaceLadderTeams(ladder.id, packed, this.state.now);
      }
      return;
    }
    if (sub === 'archive') {
      const targetSpec = cmd.positional[2];
      if (!targetSpec) throw new Error('Usage: ladder archive <ladder> [--file <path>]');
      const ladder = this.resolveLadders(targetSpec)[0];
      const srcFile = getFlag(cmd, 'file');
      const bytes = srcFile && fs.existsSync(srcFile)
        ? fs.readFileSync(srcFile)
        : zlib.zstdCompressSync(Buffer.alloc(1024));
      if (this.serverUrl) {
        await this.getArenaClient().uploadLadderArchive(ladder.id, bytes);
      } else {
        const pubDir = this.publicDir ?? render.PUBLIC_DIR;
        const dstDir = path.join(pubDir, 'arena', 'ladders', ladder.id);
        if (arena.isDeferredPublicLadder(ladder)) {
          arena.promotePrivateLadderLogs(pubDir, ladder.id);
        }
        fs.mkdirSync(dstDir, {recursive: true});
        fs.writeFileSync(path.join(dstDir, `${ladder.id}-logs.tar.zst`), bytes);
      }
      return;
    }
    throw new Error(`Unknown ladder subcommand "${String(sub)}"`);
  }

  private async getDeveloperCookie(githubLogin: string): Promise<string> {
    const cached = this.devCookies.get(githubLogin);
    if (cached) return cached;

    if (this.sessionSecret) {
      let hash = 1000;
      for (let i = 0; i < githubLogin.length; i++) {
        hash = (hash * 31 + githubLogin.charCodeAt(i)) % 900000;
      }
      const token = auth.signToken(
        {
          github: {id: 1000 + hash, login: githubLogin},
          exp: Math.max(this.state.now, Math.floor(Date.now() / 1000)) + 86400,
        },
        this.sessionSecret
      );
      const cookie = `${auth.SESSION_COOKIE}=${encodeURIComponent(token)}`;
      this.devCookies.set(githubLogin, cookie);
      return cookie;
    }

    if (this.serverUrl) {
      const res = await fetch(
        `${this.serverUrl}/auth/dev?github=${encodeURIComponent(githubLogin)}`,
        {redirect: 'manual'}
      );
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) {
        const cookie = setCookie.split(';')[0];
        this.devCookies.set(githubLogin, cookie);
        return cookie;
      }
    }
    throw new Error(`Cannot mint session cookie for "${githubLogin}" (missing sessionSecret)`);
  }

  private getExpectedRating(
    versionId: number,
    agentSlug: string,
    targetKey: string
  ): number {
    return (
      this.state.expectedRatings[`v:${versionId}:${targetKey}`] ??
      this.state.expectedRatings[`v:${versionId}:*`] ??
      this.state.expectedRatings[`a:${agentSlug}:${targetKey}`] ??
      this.state.expectedRatings[`a:${agentSlug}:*`] ??
      1500
    );
  }

  private setExpectedRating(
    versionId: number,
    agentSlug: string,
    targetKey: string,
    elo: number
  ) {
    this.state.expectedRatings[`v:${versionId}:${targetKey}`] = elo;
    this.state.expectedRatings[`a:${agentSlug}:${targetKey}`] = elo;
  }

  private getMatchupBiasElo(
    p1: {versionId: number; slug: string},
    p2: {versionId: number; slug: string; version: string}
  ): number {
    const forward =
      this.state.matchupBiases[`${p1.versionId}:${p2.slug}@${p2.version}`] ??
      this.state.matchupBiases[`${p1.versionId}:${p2.slug}`] ??
      0;
    const backward =
      this.state.matchupBiases[`${p2.versionId}:${p1.slug}`] ??
      0;
    return forward - backward;
  }

  private nextAutoVersion(agentId: number): string {
    const history = this.db.getVersionsForAgent(agentId);
    if (history.length === 0) return '1.0.0';
    const latest = history[0].version;
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(latest);
    if (m) return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
    return `1.0.${history.length}`;
  }

  private getVgcOffsetForSlug(slug: string): number {
    const existing = this.state.vgcOffsetBySlug[slug];
    if (existing !== undefined) return existing;
    const assigned = this.state.vgcOffsetSeq++;
    this.state.vgcOffsetBySlug[slug] = assigned;
    return assigned;
  }

  private looksLikeVersionToken(token: string | undefined): boolean {
    if (!token || token.includes('=')) return false;
    return /^v?\d+\.\d+/.test(token) || /^v\d+$/.test(token);
  }

  private async cmdSubmit(cmd: Command) {
    const agentSpec = cmd.positional[1];
    if (!agentSpec) {
      throw new Error('Usage: submit <agent> [<ver>] [<target>[=<rating>] ...] [options]');
    }
    const agent = this.resolveAgent(agentSpec);
    let posIdx = 2;
    let version: string;
    if (this.looksLikeVersionToken(cmd.positional[posIdx])) {
      version = cmd.positional[posIdx];
      posIdx++;
    } else {
      version = this.nextAutoVersion(agent.id);
    }

    const ratingFlag = getFlag(cmd, 'rating');
    const fallbackRating = ratingFlag !== undefined ? Number(ratingFlag) : undefined;
    const ladderIds: string[] = [];
    const tournamentIds: string[] = [];
    const targetRatings = new Map<string, number>();

    const tourFlag = getFlag(cmd, 'tournament');
    if (tourFlag) {
      for (const tid of tourFlag.split(',').map(s => s.trim()).filter(Boolean)) {
        if (!tournamentIds.includes(tid)) tournamentIds.push(tid);
      }
    }

    for (let i = posIdx; i < cmd.positional.length; i++) {
      const raw = cmd.positional[i];
      const eq = raw.indexOf('=');
      const lhs = eq > 0 ? raw.slice(0, eq) : raw;
      const rhs = eq > 0 ? Number(raw.slice(eq + 1)) : fallbackRating;

      if (lhs.startsWith('tournament:')) {
        const tid = lhs.slice('tournament:'.length);
        if (!tournamentIds.includes(tid)) tournamentIds.push(tid);
        if (rhs !== undefined && Number.isFinite(rhs)) targetRatings.set(`tournament:${tid}`, rhs);
        continue;
      }

      for (const ladder of this.resolveLadders(lhs)) {
        if (!ladderIds.includes(ladder.id)) ladderIds.push(ladder.id);
        if (rhs !== undefined && Number.isFinite(rhs)) targetRatings.set(ladder.id, rhs);
      }
    }

    if (ladderIds.length === 0 && tournamentIds.length === 0) {
      for (const ladder of this.db.getActiveLadders()) {
        ladderIds.push(ladder.id);
        if (fallbackRating !== undefined) targetRatings.set(ladder.id, fallbackRating);
      }
    }

    const pkgFlag = getFlag(cmd, 'pkg') as 'bundle' | 'oci' | undefined;
    const pkg: 'bundle' | 'oci' = pkgFlag ??
      (tournamentIds.length > 0 && ladderIds.length === 0 ? 'oci' : 'bundle');
    const url = getFlag(cmd, 'url') ?? (
      pkg === 'oci'
        ? `ghcr.io/pkmn-mock/${agent.slug}:${version}`
        : `https://github.com/pkmn/${agent.slug}/releases/download/${version}/${agent.slug}.tar.zst`
    );
    const sha256 = getFlag(cmd, 'sha256') ?? sha256OfTag(`${agent.slug}-${version}`);
    const authToken = getFlag(cmd, 'auth-token');
    const byFlag = getFlag(cmd, 'by');
    const devs = this.db.getDevelopersForAgent(agent.id);
    const dev = byFlag
      ? this.db.getDeveloperByGitHub(byFlag)
      : devs[0];

    const teamsFlag = getFlag(cmd, 'teams') ?? 'auto';
    let rawVgcTeams: string[] | undefined;
    const poolsLadders = ladderIds
      .map(id => this.db.getLadder(id)!)
      .filter(l => l?.team === 'pools');

    if (poolsLadders.length > 0 && teamsFlag !== 'none') {
      const needsTeams = teamsFlag !== 'auto' ||
        poolsLadders.some(l => !this.db.hasActiveLadderTeams(l.id, agent.id));
      if (needsTeams) {
        if (teamsFlag === 'auto' || teamsFlag === 'new') {
          const offset = teamsFlag === 'new'
            ? (this.state.vgcOffsetSeq++)
            : this.getVgcOffsetForSlug(agent.slug);
          rawVgcTeams = generateValidVgcTeams(20, offset);
        } else {
          rawVgcTeams = teams.splitSubmittedTeams(fs.readFileSync(teamsFlag, 'utf8'));
        }
      }
    }

    const smokeMode = (getFlag(cmd, 'smoke') ?? 'pass').toLowerCase() as
      'pass' | 'staged' | 'pending' | 'fail';
    const smokeError = getFlag(cmd, 'error');
    const bytesFlag = getFlag(cmd, 'bytes');
    const durFlag = getFlag(cmd, 'duration-millis');
    const initFlag = getFlag(cmd, 'init-millis');
    const previewFlag = getFlag(cmd, 'team-preview-millis');
    const turnFlag = getFlag(cmd, 'turn-millis');
    const ramFlag = getFlag(cmd, 'ram');
    const pendingMeta: PendingSmokeConfig = {
      status: smokeMode === 'fail' ? 'fail' : smokeMode === 'staged' ? 'staged' : 'pass',
      ...(smokeError !== undefined ? {error: smokeError} : {}),
      ...(bytesFlag !== undefined ? {bytes: parseBytesSpec(bytesFlag)} : {}),
      ...(durFlag !== undefined ? {durationMillis: Number(durFlag)} : {}),
      ...(initFlag !== undefined ? {initMillis: Number(initFlag)} : {}),
      ...(previewFlag !== undefined ? {teamPreviewMillis: Number(previewFlag)} : {}),
      ...(turnFlag !== undefined ? {turnMillis: Number(turnFlag)} : {}),
      ...(ramFlag !== undefined ? {ram: Number(ramFlag)} : {}),
    };

    let versionId: number;
    if (this.serverUrl) {
      if (!dev) {
        throw new Error(`No developer registered for agent "${agent.slug}" to submit via HTTP`);
      }
      const cookie = await this.getDeveloperCookie(dev.githubLogin);
      const res = await fetch(`${this.serverUrl}/api/submissions`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          cookie,
        },
        body: JSON.stringify({
          version,
          package: pkg,
          url,
          sha256,
          ...(authToken ? {authToken} : {}),
          ladders: ladderIds,
          ...(tournamentIds.length > 0 ? {tournaments: tournamentIds} : {}),
          ...(rawVgcTeams ? {teams: rawVgcTeams} : {}),
        }),
      });
      if (res.status !== 201) {
        const errBody = await res.text().catch(() => '');
        throw new Error(
          `POST /api/submissions for ${agent.slug}@${version} failed (${res.status}): ${errBody}`
        );
      }
      const created = this.db.getVersionBySlugAndLabel(agent.slug, version);
      if (!created) {
        throw new Error(`Submitted ${agent.slug}@${version} not found in SQLite`);
      }
      versionId = created.id;
    } else {
      const teamsByLadder: Record<string, string[]> = {};
      if (rawVgcTeams) {
        const canonical = teams.splitSubmittedTeams(rawVgcTeams);
        for (const pl of poolsLadders) {
          teamsByLadder[pl.id] = canonical;
        }
      }
      const created = this.db.createSubmission({
        agentId: agent.id,
        developerId: dev?.id,
        version,
        package: pkg,
        url,
        sha256,
        ladderIds,
        tournamentIds: tournamentIds.length > 0 ? tournamentIds : undefined,
        teamsByLadder: Object.keys(teamsByLadder).length > 0 ? teamsByLadder : undefined,
        now: this.state.now,
      });
      versionId = created.id;
    }

    if (fallbackRating !== undefined) {
      this.setExpectedRating(versionId, agent.slug, '*', fallbackRating);
    }
    for (const [key, elo] of targetRatings) {
      this.setExpectedRating(versionId, agent.slug, key, elo);
    }
    for (const tid of tournamentIds) {
      if (!targetRatings.has(`tournament:${tid}`) && fallbackRating !== undefined) {
        this.setExpectedRating(versionId, agent.slug, `tournament:${tid}`, fallbackRating);
      }
    }

    const vsList = cmd.flags.get('vs') ?? [];
    for (const vsItem of vsList) {
      for (const pair of vsItem.split(',').map(s => s.trim()).filter(Boolean)) {
        const colon = pair.lastIndexOf(':');
        if (colon <= 0) continue;
        const oppSpec = pair.slice(0, colon).trim();
        const deltaElo = Number(pair.slice(colon + 1));
        if (!Number.isFinite(deltaElo)) continue;
        if (oppSpec.includes('@')) {
          const oppVer = this.resolveAgentVersion(oppSpec);
          this.state.matchupBiases[`${versionId}:${oppVer.agentSlug}@${oppVer.version}`] = deltaElo;
        } else {
          const oppAgent = this.resolveAgent(oppSpec);
          this.state.matchupBiases[`${versionId}:${oppAgent.slug}`] = deltaElo;
        }
      }
    }

    this.state.pendingSmoke[String(versionId)] = pendingMeta;
    if (smokeMode !== 'pending') {
      await this.smokeSpecificVersion(versionId, pendingMeta, hasFlag(cmd, 'notified'));
    }
  }

  private computeTelemetryForVersion(
    versionId: number,
    agentId: number,
    hasTeamPreview = false
  ) {
    return {
      bytes: (120 + ((agentId * 37 + versionId * 19) % 280)) * 1024 * 1024,
      durationMillis: 1600 + ((agentId * 173 + versionId * 89) % 2400),
      initMillis: 380 + ((agentId * 67 + versionId * 43) % 420),
      teamPreviewMillis: hasTeamPreview
        ? 180 + ((agentId * 29 + versionId * 17) % 240)
        : undefined,
      turnMillis: 210 + ((agentId * 41 + versionId * 23) % 240),
      ram: 540 + ((agentId * 131 + versionId * 67) % 1400),
    };
  }

  private hasTeamPreviewForTargets(ladderIds: readonly string[], tourIds: readonly string[]) {
    for (const lid of ladderIds) {
      const l = this.db.getLadder(lid);
      if (l && (l.slot === 'sv' || l.slot === 'vgc')) return true;
    }
    for (const tid of tourIds) {
      const t = this.db.getTournament(tid);
      if (
        t &&
        (t.format.includes('vgc') || (!t.format.includes('random') && /^gen[5-9]/.test(t.format)))
      ) {
        return true;
      }
    }
    return false;
  }

  private buildMockDiagnostics(
    ver: db.AgentVersionRow,
    smokeStatus: 'passed' | 'staged' | 'failed',
    meta: PendingSmokeConfig,
    telemetry: {durationMillis: number; ram: number}
  ): db.SmokeDiagnosticInput[] {
    const agent = this.db.getAgentById(ver.agentId);
    const name = agent?.name ?? `Agent ${ver.agentId}`;
    const slug = agent?.slug ?? '';
    const infoStatus: db.InfoStatus = slug === 'pokerus' || smokeStatus === 'failed'
      ? 'none'
      : slug === '0-error' && ver.version === '1.1.0'
        ? 'partial'
        : 'full';
    const hasAiLog = infoStatus !== 'none';
    const targets: Array<{ladderId?: string; tournamentId?: string; format: string}> = [];
    const seenFormats = new Set<string>();
    for (const lid of ver.ladders) {
      const l = this.db.getLadder(lid);
      const format = l?.format ?? lid;
      if (seenFormats.has(format)) continue;
      seenFormats.add(format);
      targets.push({ladderId: lid, format});
    }
    for (const tid of ver.tournaments) {
      const t = this.db.getTournament(tid);
      const format = t?.format ?? 'gen9ou';
      if (seenFormats.has(format)) continue;
      seenFormats.add(format);
      targets.push({tournamentId: tid, format});
    }
    const genForFormat = (fmt: string) => {
      const m = /^gen(\d+)/.exec(fmt);
      return m ? m[1] : '9';
    };
    const isDoubles = (fmt: string) => fmt.includes('vgc') || fmt.includes('doubles');
    return targets.map(t => {
      const gen = genForFormat(t.format);
      const lines = [
        `|player|p1|${name} (P1)|1|`,
        `|player|p2|${name} (P2)|1|`,
        `|gametype|${isDoubles(t.format) ? 'doubles' : 'singles'}`,
        `|gen|${gen}`,
        `|tier|[Gen ${gen}] ${t.format}`,
        '|start',
        '|split|p1',
        '|switch|p1a: Tauros|Tauros|353/353',
        '|switch|p1a: Tauros|Tauros|100/100',
        '|split|p2',
        '|switch|p2a: Chansey|Chansey|703/703',
        '|switch|p2a: Chansey|Chansey|100/100',
        '|turn|1',
        ...(hasAiLog
          ? [
            '|ai|p1|{"win":0.54,"depth":10,"nodes":18400,"nps":420000}',
            '|ai|p2|{"win":0.47,"depth":9,"nodes":16100,"nps":395000}',
          ]
          : []),
        '|move|p1a: Tauros|Body Slam|p2a: Chansey',
        '|split|p2',
        '|-damage|p2a: Chansey|421/703',
        '|-damage|p2a: Chansey|60/100',
        '|move|p2a: Chansey|Thunder Wave|p1a: Tauros',
        '|-status|p1a: Tauros|par',
        '|turn|2',
        ...(hasAiLog
          ? [
            '|ai|p1|{"win":0.61,"depth":11,"nodes":24500,"nps":450000}',
            '|ai|p2|{"win":0.39,"depth":10,"nodes":21200,"nps":410000}',
          ]
          : []),
        smokeStatus === 'failed' ? `|win|${name} (P2)` : `|win|${name} (P1)`,
      ];
      const errText = smokeStatus === 'failed'
        ? (meta.error ?? `Diagnostic test failed in ${ver.version}`)
        : undefined;
      return {
        ...(t.ladderId ? {ladderId: t.ladderId} : {}),
        ...(t.tournamentId ? {tournamentId: t.tournamentId} : {}),
        format: t.format,
        turns: 2,
        endReason: smokeStatus === 'failed' ? 'crash' : 'win',
        durationMillis: meta.durationMillis ?? telemetry.durationMillis,
        battleLog: lines.join('\n'),
        infoStatus,
        p1Stderr: errText ?? `loaded weights\nready (${t.format})`,
        p2Stderr: `loaded weights\nready (${t.format})`,
        p1CpuCores: 3.4,
        p2CpuCores: 3.2,
        p1PeakRam: meta.ram ?? telemetry.ram,
        p2PeakRam: Math.max(64, (meta.ram ?? telemetry.ram) - 18),
      };
    });
  }

  private async smokeSpecificVersion(
    versionId: number,
    meta: PendingSmokeConfig,
    markNotified = false
  ) {
    const ver = this.db.getVersionById(versionId);
    if (!ver) throw new Error(`Unknown versionId ${versionId}`);
    const smokeStatus = meta.status === 'fail'
      ? 'failed'
      : meta.status === 'staged'
        ? 'staged'
        : 'passed';
    const hasTeamPreview = this.hasTeamPreviewForTargets(ver.ladders, ver.tournaments);
    const telemetry = this.computeTelemetryForVersion(versionId, ver.agentId, hasTeamPreview);
    const initMillis = meta.initMillis ?? telemetry.initMillis;
    const teamPreviewMillis = meta.teamPreviewMillis ?? telemetry.teamPreviewMillis;
    const diagnostics = this.buildMockDiagnostics(ver, smokeStatus, meta, telemetry);

    if (this.serverUrl) {
      const client = this.getArenaClient();
      await client.reportSubmissionStatus({
        versionId,
        smokeStatus,
        unpackedBytes: meta.bytes ?? telemetry.bytes,
        smokeDurationMillis: meta.durationMillis ?? telemetry.durationMillis,
        smokeInitMillis: initMillis,
        ...(teamPreviewMillis !== undefined ? {smokeTeamPreviewMillis: teamPreviewMillis} : {}),
        smokeTurnMillis: meta.turnMillis ?? telemetry.turnMillis,
        smokePeakRam: meta.ram ?? telemetry.ram,
        ...(smokeStatus === 'failed'
          ? {smokeError: meta.error ?? `Smoke test failed in ${ver.version}`}
          : {}),
        ...(diagnostics.length ? {diagnostics} : {}),
      });
    } else {
      const passedOrStaged = smokeStatus !== 'failed';
      this.db.applySubmissionStatus({
        versionId,
        smokeStatus,
        unpackedBytes: passedOrStaged ? (meta.bytes ?? telemetry.bytes) : undefined,
        smokeDurationMillis: passedOrStaged
          ? (meta.durationMillis ?? telemetry.durationMillis)
          : undefined,
        smokeInitMillis: passedOrStaged ? initMillis : undefined,
        smokeTeamPreviewMillis: passedOrStaged ? teamPreviewMillis : undefined,
        smokeTurnMillis: passedOrStaged
          ? (meta.turnMillis ?? telemetry.turnMillis)
          : undefined,
        smokePeakRam: passedOrStaged ? (meta.ram ?? telemetry.ram) : undefined,
        smokeError: smokeStatus === 'failed'
          ? (meta.error ?? `Smoke test failed in ${ver.version}`)
          : undefined,
        ...(diagnostics.length ? {diagnostics} : {}),
        now: this.state.now + 5,
      });
      if (markNotified) {
        this.db.markVersionNotified(versionId);
      }
    }
    delete this.state.pendingSmoke[String(versionId)];
  }

  private async cmdSmoke(cmd: Command) {
    const targetSpec = cmd.positional[1] ?? 'all';
    const forceFail = hasFlag(cmd, 'fail');
    const forceStaged = hasFlag(cmd, 'staged');
    const forcePass = hasFlag(cmd, 'pass');
    const errorFlag = getFlag(cmd, 'error');
    const bytesFlag = getFlag(cmd, 'bytes');
    const durFlag = getFlag(cmd, 'duration-millis');
    const initFlag = getFlag(cmd, 'init-millis');
    const previewFlag = getFlag(cmd, 'team-preview-millis');
    const turnFlag = getFlag(cmd, 'turn-millis');
    const ramFlag = getFlag(cmd, 'ram');

    let pendingList: Array<{versionId: number; agentId: number; ladders: string[]}>;
    if (this.serverUrl) {
      const payload = await this.getArenaClient().getPendingSubmissions();
      pendingList = payload.submissions;
    } else {
      pendingList = this.db.getPendingSubmissions().map(p => ({
        versionId: p.versionId,
        agentId: p.agentId,
        ladders: p.ladders,
      }));
    }

    if (targetSpec.toLowerCase() !== 'all') {
      const targetVer = this.resolveAgentVersion(targetSpec);
      pendingList = pendingList.filter(p => p.versionId === targetVer.id);
    }

    for (const sub of pendingList) {
      const stored = this.state.pendingSmoke[String(sub.versionId)] ?? {};
      const status: 'pass' | 'staged' | 'fail' = forceFail
        ? 'fail'
        : forceStaged
          ? 'staged'
          : forcePass
            ? 'pass'
            : (stored.status ?? 'pass');
      const meta: PendingSmokeConfig = {
        status,
        error: errorFlag ?? stored.error,
        bytes: bytesFlag !== undefined ? parseBytesSpec(bytesFlag) : stored.bytes,
        durationMillis: durFlag !== undefined ? Number(durFlag) : stored.durationMillis,
        initMillis: initFlag !== undefined ? Number(initFlag) : stored.initMillis,
        teamPreviewMillis: previewFlag !== undefined
          ? Number(previewFlag)
          : stored.teamPreviewMillis,
        turnMillis: turnFlag !== undefined ? Number(turnFlag) : stored.turnMillis,
        ram: ramFlag !== undefined ? Number(ramFlag) : stored.ram,
      };

      if (this.serverUrl) {
        const ver = this.db.getVersionById(sub.versionId)!;
        const hasTeamPreview = this.hasTeamPreviewForTargets(ver.ladders, ver.tournaments);
        const telemetry = this.computeTelemetryForVersion(
          sub.versionId,
          sub.agentId,
          hasTeamPreview
        );
        const initMillis = meta.initMillis ?? telemetry.initMillis;
        const teamPreviewMillis = meta.teamPreviewMillis ?? telemetry.teamPreviewMillis;
        await this.getArenaClient().reportSubmissionStatus({
          versionId: sub.versionId,
          smokeStatus: status === 'fail' ? 'failed' : 'passed',
          unpackedBytes: meta.bytes ?? telemetry.bytes,
          smokeDurationMillis: meta.durationMillis ?? telemetry.durationMillis,
          smokeInitMillis: initMillis,
          ...(teamPreviewMillis !== undefined ? {smokeTeamPreviewMillis: teamPreviewMillis} : {}),
          smokeTurnMillis: meta.turnMillis ?? telemetry.turnMillis,
          smokePeakRam: meta.ram ?? telemetry.ram,
          ...(status === 'fail'
            ? {smokeError: meta.error ?? `Boot failure in ${ver.version}`}
            : {}),
        });
        delete this.state.pendingSmoke[String(sub.versionId)];
      } else {
        await this.smokeSpecificVersion(sub.versionId, meta, hasFlag(cmd, 'notified'));
      }
    }
  }

  private async cmdQuarantine(cmd: Command) {
    const spec = cmd.positional[1];
    if (!spec) throw new Error('Usage: quarantine <agent>[@<ver>] [--reason <msg>]');
    const ver = this.resolveAgentVersion(spec);
    const reason = getFlag(cmd, 'reason') ?? 'Quarantined due to repeated runtime crashes';
    const via = getFlag(cmd, 'via') ?? (this.serverUrl ? 'runner' : 'admin');
    if (via === 'runner' && this.serverUrl) {
      await this.getArenaClient().reportSubmissionStatus({
        versionId: ver.id,
        smokeStatus: 'quarantined',
        smokeError: reason,
      });
      return;
    }
    this.db.quarantineVersion(ver.agentSlug, ver.version, reason, this.state.now);
  }

  private cmdUnquarantine(cmd: Command) {
    const spec = cmd.positional[1];
    if (!spec) throw new Error('Usage: unquarantine <agent>[@<ver>]');
    const ver = this.resolveAgentVersion(spec);
    this.db.unquarantineVersion(ver.agentSlug, ver.version, this.state.now);
  }

  private sampleDavidsonSingleGame(
    expectedP1: number,
    expectedP2: number,
    biasElo: number,
    tieRate: number
  ): ratings.GameOutcome {
    const delta = (expectedP1 - expectedP2 + biasElo) / ratings.ELO_SCALE;
    const clampedTie = Math.max(0, Math.min(0.8, tieRate));
    const nu = clampedTie > 0 ? (2 * clampedTie) / (1 - clampedTie) : 0;
    const w = Math.exp(0.5 * delta);
    const l = 1 / w;
    const Z = w + l + nu;
    const u = this.nextFloat();
    if (u < w / Z) return 'W';
    if (u < (w + nu) / Z) return 'T';
    return 'L';
  }

  private buildPoolForLadder(ladder: db.LadderRow): teams.CanonicalPoolEntry[] {
    const entries = this.db.getLeaderboardEntries(ladder.id);
    const activeAgentIds = new Set(
      entries.filter(e => e.role !== 'retired').map(e => e.agentId)
    );
    const activeRosters = this.db.getActiveRosterForLadder(ladder.id)
      .filter(r => activeAgentIds.has(r.agentId));
    const cacheKey = activeRosters
      .map(r => `${r.agentId}:${r.submittedAt}:${r.teams.length}:${r.teams[0]?.packed ?? ''}`)
      .join('|');
    const cached = this.poolCache.get(ladder.id);
    if (cached?.key === cacheKey) return cached.pool;

    const roster = activeRosters.map(r => ({
      agentId: r.agentId,
      agentName: r.agentName,
      teams: r.teams.map(t => t.packed),
    }));
    const pool = teams.buildCanonicalTeamPool(roster, ladder.format);
    this.poolCache.set(ladder.id, {key: cacheKey, pool});
    return pool;
  }

  private resolvePoolLabelSpec(
    ladder: db.LadderRow,
    spec: string | undefined,
    sampledDefault: string | undefined
  ): string | undefined {
    if (!spec) return sampledDefault;
    if (/^(?:P[12]:)?[0-9a-f]{12}$/.test(spec)) return spec;
    const pool = this.buildPoolForLadder(ladder);
    const colon = spec.indexOf(':');
    const prefix = colon > 0 ? spec.slice(0, colon) : 'hash';
    const agentPart = colon > 0 ? spec.slice(colon + 1) : spec;
    const targetAgent = this.resolveAgent(agentPart);
    const entry = pool.find(e => e.owners.has(targetAgent.id));
    if (!entry) {
      throw new Error(`No pool team found for agent "${targetAgent.slug}" on ${ladder.id}`);
    }
    if (prefix === 'P1' || prefix === 'P2') {
      return teams.formatPoolTeamLabel(entry.canonicalPacked, prefix);
    }
    return teams.hashTeam(entry.canonicalPacked);
  }

  private getRosterAgentIds(ladder: db.LadderRow): ReadonlySet<number> | undefined {
    if (ladder.team !== 'pools') return undefined;
    return new Set(this.db.getActiveRosterForLadder(ladder.id).map(r => r.agentId));
  }

  private getPlayableActiveEntries(ladder: db.LadderRow): db.LeaderboardEntryView[] {
    const rosterIds = this.getRosterAgentIds(ladder);
    return this.db.getLeaderboardEntries(ladder.id).filter(
      e => e.role !== 'retired' && (!rosterIds || rosterIds.has(e.agentId))
    );
  }

  private buildCandidateLadderState(ladder: db.LadderRow): {
    state: ratings.LadderMatchState;
    entries: db.LeaderboardEntryView[];
  } | undefined {
    const entries = this.db.getLeaderboardEntries(ladder.id);
    const state = arena.buildLadderMatchState({
      ladder,
      entries,
      pairs: this.db.getPairAggregatesForLadder(ladder.id),
      lastMatchNumber: this.state.lastMatchNumberByLadder[ladder.id] ?? 0,
      rosterAgentIds: this.getRosterAgentIds(ladder),
    });
    return state ? {state, entries} : undefined;
  }

  private async executeMatchPair(opts: {
    ladder: db.LadderRow;
    p1: {
      versionId: number;
      agentId: number;
      slug: string;
      name: string;
      version: string;
      teamSpec?: string;
    };
    p2: {
      versionId: number;
      agentId: number;
      slug: string;
      name: string;
      version: string;
      teamSpec?: string;
    };
    completedAt: number;
    tieRate?: number;
    faultRate?: number;
    forcedOutcome?: ratings.MatchCategory;
    g1Reason?: string;
    g2Reason?: string;
    emitHeartbeats?: boolean;
    writeLogs?: boolean;
  }): Promise<{matchId: string}> {
    const {ladder, p1, p2} = opts;
    let p1TeamLabel: string | undefined;
    let p2TeamLabel: string | undefined;
    let sampledT1Packed: string | undefined;
    let sampledT2Packed: string | undefined;
    if (ladder.team === 'pools') {
      const pool = this.buildPoolForLadder(ladder);
      const sampled = teams.samplePoolsPair(
        pool,
        p1.agentId,
        p2.agentId,
        this.nextInt,
        ladder.min
      );
      sampledT1Packed = sampled.t1Packed;
      sampledT2Packed = sampled.t2Packed;
      p1TeamLabel = this.resolvePoolLabelSpec(ladder, p1.teamSpec, sampled.t1Label);
      p2TeamLabel = this.resolvePoolLabelSpec(ladder, p2.teamSpec, sampled.t2Label);
    }

    const isByotSeries = ladder.team === 'byot';
    const defaultTieRate = ladder.team === 'harvested' ? 0.025 : 0;
    const tieRate = opts.tieRate ?? defaultTieRate;
    const e1 = this.getExpectedRating(p1.versionId, p1.slug, ladder.id);
    const e2 = this.getExpectedRating(p2.versionId, p2.slug, ladder.id);
    const bias = this.getMatchupBiasElo(p1, p2);

    const gameOutcomes: ratings.GameOutcome[] = [];
    if (opts.forcedOutcome) {
      for (const ch of opts.forcedOutcome) {
        gameOutcomes.push(ch as ratings.GameOutcome);
      }
    } else if (isByotSeries) {
      let p1Score = 0;
      let p2Score = 0;
      for (let g = 1; g <= ladder.bestOf; g++) {
        const out = this.sampleDavidsonSingleGame(e1, e2, bias, tieRate);
        gameOutcomes.push(out);
        if (out === 'W') {
          p1Score += 1;
        } else if (out === 'L') {
          p2Score += 1;
        } else {
          p1Score += 0.5;
          p2Score += 0.5;
        }
        if (p1Score > ladder.bestOf / 2 || p2Score > ladder.bestOf / 2) break;
      }
    } else {
      gameOutcomes.push(
        this.sampleDavidsonSingleGame(e1, e2, bias, tieRate),
        this.sampleDavidsonSingleGame(e1, e2, bias, tieRate)
      );
    }
    const category = isByotSeries
      ? gameOutcomes.join('')
      : normalizeMatchCategory(gameOutcomes[0], gameOutcomes[1]);
    const seriesScore = isByotSeries ? scoreFromCategory(category) : undefined;

    const pickReason = (outcome: ratings.GameOutcome, override?: string): string => {
      if (override) return override;
      if (outcome === 'T') return 'tie-100-turns';
      if (opts.faultRate && opts.faultRate > 0 && this.nextFloat() < opts.faultRate) {
        return this.nextInt(2) === 0 ? 'timeout' : 'crash';
      }
      return 'win';
    };

    const sampleTurns = (outcome: ratings.GameOutcome) =>
      outcome === 'T' ? 100 : (ladder.slot === 'vgc' ? 7 + this.nextInt(9) : 20 + this.nextInt(28));
    const gameReasons = gameOutcomes.map((out, idx) =>
      pickReason(out, idx === 0 ? opts.g1Reason : idx === 1 ? opts.g2Reason : undefined));
    const gameTurns = gameOutcomes.map(out => sampleTurns(out));

    this.state.matchSeq++;
    this.state.lastMatchNumberByLadder[ladder.id] = this.state.matchSeq;
    const prefix = ladder.slot === 'vgc' ? 'vgc' : ladder.format;
    const matchId = `${prefix}-${String(this.state.matchSeq).padStart(7, '0')}`;

    const p1Ram = 720 + ((p1.versionId * 47) % 980);
    const p2Ram = 720 + ((p2.versionId * 53) % 980);
    const p1TurnMillis = 230 + ((p1.versionId * 29) % 240);
    const p2TurnMillis = 240 + ((p2.versionId * 31) % 240);
    const p1Cpu = Math.round((1.6 + ((p1.versionId * 13) % 46) / 10) * 10) / 10;
    const p2Cpu = Math.round((1.6 + ((p2.versionId * 17) % 46) / 10) * 10) / 10;
    const gpuPercentFor = (slug: string, versionId: number): number | undefined => {
      if (slug !== '0-error' && slug !== 'metamon' && slug !== 'pokechamp' && slug !== 'magpie') {
        return undefined;
      }
      return Math.round((68 + ((versionId * 11) % 28)) * 10) / 10;
    };
    const p1Gpu = gpuPercentFor(p1.slug, p1.versionId);
    const p2Gpu = gpuPercentFor(p2.slug, p2.versionId);
    const p1ErrSeed = (this.state.matchSeq + p1.versionId * 7) % 19;
    const p2ErrSeed = (this.state.matchSeq + p2.versionId * 11) % 19;
    const p1CantMove = p1.slug !== '0-error' && p1ErrSeed === 0 ? 1 : 0;
    const p1Target = p1.slug !== '0-error' && p1ErrSeed === 3 ? 1 : 0;
    const p1Unavail = p1ErrSeed === 5 ? 1 : 0;
    const p2CantSwitch = p2.slug !== '0-error' && p2ErrSeed === 1 ? 1 : 0;
    const p2Unavail = p2ErrSeed === 7 ? 1 : 0;

    const shouldEmitLogs =
      (ladder.team === 'random' || ladder.team === 'pools' || ladder.team === 'byot') &&
      (opts.writeLogs || Boolean(this.serverUrl));
    const gameLogs: string[] = [];
    if (shouldEmitLogs) {
      const t1Packed = sampledT1Packed ??
        samplePackedTournamentTeam(ladder.format, this.state.matchSeq);
      const t2Packed = sampledT2Packed ??
        samplePackedTournamentTeam(ladder.format, this.state.matchSeq + 1);
      for (let idx = 0; idx < gameOutcomes.length; idx++) {
        const swapped = !isByotSeries && idx === 1;
        const out = gameOutcomes[idx];
        const seat1Outcome: 'W' | 'L' | 'T' = swapped
          ? (out === 'W' ? 'L' : out === 'L' ? 'W' : 'T')
          : out;
        gameLogs.push(buildShowdownTournamentLog({
          format: ladder.format,
          p1Name: swapped ? p2.name : p1.name,
          p2Name: swapped ? p1.name : p2.name,
          p1TeamPacked: t1Packed,
          p2TeamPacked: t2Packed,
          outcome: seat1Outcome,
        }));
      }
    }

    const timer = arena.timerSettingsForFormat(ladder.format);
    if (opts.emitHeartbeats && this.serverUrl) {
      const client = this.getArenaClient();
      const inc = timer.addPerTurnSeconds;
      const emitLiveLines = arena.isLadderPublic(ladder);
      const hbT1 = sampledT1Packed ??
        samplePackedTournamentTeam(ladder.format, this.state.matchSeq);
      const hbT2 = sampledT2Packed ??
        samplePackedTournamentTeam(ladder.format, this.state.matchSeq + 1);
      const gen = parseFormatGen(ladder.format);
      const hbLimit = ladder.format.toLowerCase().includes('vgc') ? 4 : 6;
      const hbT1Mons = tournaments.parsePackedTeamSpecies(hbT1).slice(0, hbLimit);
      const hbT2Mons = tournaments.parsePackedTeamSpecies(hbT2).slice(0, hbLimit);
      const priorSummaries: arena.LiveGameSummaryInput[] = [];

      for (let idx = 0; idx < gameOutcomes.length; idx++) {
        const gameNum = idx + 1;
        const swapped = !isByotSeries && gameNum === 2;
        const p1Bank = Math.max(0, timer.startingSeconds - 5 - idx * 7);
        const p2Bank = Math.max(0, timer.startingSeconds - 8 - idx * 6);
        const sideP1Mons = buildSampleSidePokemon('p1', hbT1Mons, true, gen);
        const sideP2Mons = buildSampleSidePokemon('p2', hbT2Mons, true, gen);
        const activeSlot: 'p1' | 'p2' = idx % 2 === 0 ? 'p1' : 'p2';
        const activeBank = activeSlot === 'p1' ? p1Bank : p2Bank;

        this.state.heartbeatSeq++;
        await client.sendHeartbeat({
          heartbeatSeq: this.state.heartbeatSeq,
          matchId,
          ladderId: ladder.id,
          format: ladder.format,
          game: gameNum,
          ...(isByotSeries ? {bestOf: ladder.bestOf, swapped: false} : {}),
          turn: Math.min(12 + idx * 3, gameTurns[idx]),
          activeSlot,
          turnStartedAt: opts.completedAt,
          turnBudgetSeconds: Math.min(timer.maxPerTurnSeconds, activeBank),
          incrementSeconds: inc,
          ...(priorSummaries.length > 0 ? {summaries: [...priorSummaries]} : {}),
          viewer: {
            ...(emitLiveLines && gameLogs[idx] ? {lines: gameLogs[idx].trim().split('\n')} : {}),
            p1: {pokemon: sideP1Mons},
            p2: {pokemon: sideP2Mons},
          },
          p1: {
            slug: p1.slug,
            name: p1.name,
            version: p1.version,
            bankSeconds: p1Bank,
            lastTurnMillis: p1TurnMillis,
            meanTurnMillis: p1TurnMillis,
            ram: p1Ram,
            cpuCores: p1Cpu,
            ...(p1Gpu !== undefined ? {gpuPercent: p1Gpu} : {}),
            ...(swapped
              ? (p2TeamLabel ? {team: p2TeamLabel} : {})
              : (p1TeamLabel ? {team: p1TeamLabel} : {})),
          },
          p2: {
            slug: p2.slug,
            name: p2.name,
            version: p2.version,
            bankSeconds: p2Bank,
            lastTurnMillis: p2TurnMillis,
            meanTurnMillis: p2TurnMillis,
            ram: p2Ram,
            cpuCores: p2Cpu,
            ...(p2Gpu !== undefined ? {gpuPercent: p2Gpu} : {}),
            ...(swapped
              ? (p1TeamLabel ? {team: p1TeamLabel} : {})
              : (p2TeamLabel ? {team: p2TeamLabel} : {})),
          },
        });

        const out = gameOutcomes[idx];
        priorSummaries.push({
          ...(out === 'W'
            ? {winnerSlot: 'p1' as const}
            : out === 'L'
              ? {winnerSlot: 'p2' as const}
              : {}),
          turns: gameTurns[idx],
          endReason: gameReasons[idx],
          p1: {
            bankSeconds: p1Bank,
            ...(idx === 0 || !isByotSeries
              ? {initMillis: 380 + Math.round(p1TurnMillis * 1.3)}
              : {}),
            ...(ladder.slot === 'sv' || ladder.slot === 'vgc'
              ? {teamPreviewMillis: Math.max(25, Math.round(p1TurnMillis * 1.5))}
              : {}),
            meanTurnMillis: p1TurnMillis,
            ram: p1Ram,
            cpuCores: p1Cpu,
            ...(p1Gpu !== undefined ? {gpuPercent: p1Gpu} : {}),
            ...(p1TeamLabel ? {team: p1TeamLabel} : {}),
          },
          p2: {
            bankSeconds: p2Bank,
            ...(idx === 0 || !isByotSeries
              ? {initMillis: 360 + Math.round(p2TurnMillis * 1.3)}
              : {}),
            ...(ladder.slot === 'sv' || ladder.slot === 'vgc'
              ? {teamPreviewMillis: Math.max(25, Math.round(p2TurnMillis * 1.5))}
              : {}),
            meanTurnMillis: p2TurnMillis,
            ram: p2Ram,
            cpuCores: p2Cpu,
            ...(p2Gpu !== undefined ? {gpuPercent: p2Gpu} : {}),
            ...(p2TeamLabel ? {team: p2TeamLabel} : {}),
          },
          viewer: {
            p1: {pokemon: sideP1Mons},
            p2: {pokemon: sideP2Mons},
          },
        });
      }
    }

    const cpuDelta = ((this.state.matchSeq % 3) - 1) * 0.1;
    const coarseWinHistory = !arena.isLadderPublic(ladder);
    const hasPreview = ladder.slot === 'sv' || ladder.slot === 'vgc';
    const baseSeed = `100,200,300,${this.state.matchSeq}`;
    let totalDurationMillis = 0;

    const games: db.MatchGameInput[] = gameOutcomes.map((out, idx) => {
      const gameNum = idx + 1;
      const turns = gameTurns[idx];
      const endReason = gameReasons[idx];
      const pokemon = buildMockFinishedGamePokemon(
        ladder.format,
        out,
        endReason,
        this.state.matchSeq * 3 + idx
      );
      const winHistory = buildMockGameWinHistory({
        format: ladder.format,
        turns,
        outcome: out,
        endReason,
        salt: this.state.matchSeq * 3 + idx,
        coarse: coarseWinHistory,
        p1Slug: p1.slug,
        p2Slug: p2.slug,
      });
      const p1Init = isByotSeries && idx > 0
        ? 0
        : 380 + idx * 10 + Math.round(p1TurnMillis * 1.3) + (this.state.matchSeq % (29 + idx * 2));
      const p2Init = isByotSeries && idx > 0
        ? 0
        : 360 + idx * 10 + Math.round(p2TurnMillis * 1.3) + (this.state.matchSeq % (23 + idx * 4));
      const sign = idx % 2 === 0 ? -1 : 1;
      const p1Preview = hasPreview ? Math.max(25, Math.round(p1TurnMillis * 1.5) + sign * 6) : 0;
      const p2Preview = hasPreview ? Math.max(25, Math.round(p2TurnMillis * 1.5) - sign * 4) : 0;
      const durMillis = Math.round(
        (turns * (p1TurnMillis + p2TurnMillis) + p1Init + p2Init + p1Preview + p2Preview + 600) *
        1.25
      );
      totalDurationMillis += durMillis;
      return {
        gameNumber: gameNum,
        seed: isByotSeries && gameNum > 1 ? `${baseSeed}:g${gameNum}` : baseSeed,
        outcome: out,
        turns,
        endReason,
        durationMillis: durMillis,
        p1: {
          peakRam: idx % 2 === 0
            ? Math.max(64, p1Ram - 12 - (this.state.matchSeq % 16))
            : p1Ram,
          bankSeconds: timer.startingSeconds - 55 - idx * 5 + this.nextInt(55),
          initMillis: p1Init,
          ...(hasPreview ? {teamPreviewMillis: p1Preview} : {}),
          meanTurnMillis: Math.max(10, p1TurnMillis + sign * (8 - (this.state.matchSeq % 9))),
          cpuCores: Math.max(0.1, Math.round((p1Cpu - sign * cpuDelta) * 10) / 10),
          ...(p1Gpu !== undefined
            ? {gpuPercent: Math.max(1, Math.min(100, Math.round((p1Gpu - sign * 1.5) * 10) / 10))}
            : {}),
          pokemon: pokemon.p1,
        },
        p2: {
          peakRam: idx % 2 === 0
            ? p2Ram
            : Math.max(64, p2Ram - 16 - (this.state.matchSeq % 20)),
          bankSeconds: timer.startingSeconds - 58 - idx * 4 + this.nextInt(55),
          initMillis: p2Init,
          ...(hasPreview ? {teamPreviewMillis: p2Preview} : {}),
          meanTurnMillis: Math.max(10, p2TurnMillis - sign * (6 - (this.state.matchSeq % 7))),
          cpuCores: Math.max(0.1, Math.round((p2Cpu + sign * cpuDelta) * 10) / 10),
          ...(p2Gpu !== undefined
            ? {gpuPercent: Math.max(1, Math.min(100, Math.round((p2Gpu + sign * 1.5) * 10) / 10))}
            : {}),
          pokemon: pokemon.p2,
        },
        ...(winHistory ? {winHistory} : {}),
      };
    });

    const matchDurationSeconds = Math.max(1, Math.round(totalDurationMillis / 1000));
    const matchPayload: db.CompletedMatchPayload = {
      id: matchId,
      ladderId: ladder.id,
      p1VersionId: p1.versionId,
      p2VersionId: p2.versionId,
      seed: baseSeed,
      ...(p1TeamLabel !== undefined ? {p1TeamLabel} : {}),
      ...(p2TeamLabel !== undefined ? {p2TeamLabel} : {}),
      ...(seriesScore ? {outcome: seriesScore.outcome} : {}),
      category,
      games,
      ...(p1CantMove > 0 || p1Target > 0 || p1Unavail > 0
        ? {
          p1Errors: {
            invalidCantMove: p1CantMove,
            invalidCantSwitch: 0,
            invalidTarget: p1Target,
            invalidOther: 0,
            unavailableChoices: p1Unavail,
          },
        }
        : {}),
      ...(p2CantSwitch > 0 || p2Unavail > 0
        ? {
          p2Errors: {
            invalidCantMove: 0,
            invalidCantSwitch: p2CantSwitch,
            invalidTarget: 0,
            invalidOther: 0,
            unavailableChoices: p2Unavail,
          },
        }
        : {}),
      startedAt: opts.completedAt - matchDurationSeconds,
      completedAt: opts.completedAt,
    };

    return this.commitCompletedMatch({
      ladder,
      matchPayload,
      logs: shouldEmitLogs ? gameLogs : undefined,
      shouldEmitLogs,
    });
  }

  private async commitCompletedMatch(opts: {
    ladder: db.LadderRow;
    matchPayload: db.CompletedMatchPayload;
    logs?: readonly string[];
    shouldEmitLogs: boolean;
  }): Promise<{matchId: string}> {
    const {ladder, matchPayload, logs, shouldEmitLogs} = opts;
    const toMockLogJson = (
      rawLog: string | undefined,
      suffix: string,
      turns: number,
      endReason: string
    ): string | undefined => {
      if (!rawLog) return undefined;
      if (rawLog.trimStart().startsWith('{')) return rawLog;
      const lines = rawLog.replace(/\n$/, '').split('\n');
      let p1 = '';
      let p2 = '';
      let winner = '';
      for (const line of lines) {
        if (line.startsWith('|player|p1|')) p1 = line.split('|')[3] ?? '';
        else if (line.startsWith('|player|p2|')) p2 = line.split('|')[3] ?? '';
        else if (line.startsWith('|win|')) winner = line.slice('|win|'.length).trim();
      }
      return protocol.serializeBattleLogJson(
        protocol.buildBattleLogJson({
          roomid: `${matchPayload.id}${suffix}`,
          format: ladder.format,
          simVersion: ladder.version,
          seed: matchPayload.seed,
          p1,
          p2,
          winner,
          turns,
          p1team: [],
          p2team: [],
          score: protocol.computeBattleScoreFromLog(lines, 0, 0),
          log: lines,
          endReason,
          timestamp: matchPayload.completedAt * 1000,
        })
      );
    };
    const serializedLogs = (logs ?? []).map((rawLog, idx) => {
      const gm = matchPayload.games[idx];
      const suffix = arena.gameLogSuffix(gm?.gameNumber ?? idx + 1);
      return toMockLogJson(rawLog, suffix, gm?.turns ?? 0, gm?.endReason ?? 'win') ?? '';
    });
    const hasAnyLog = serializedLogs.some(Boolean);
    if (this.serverUrl) {
      await this.getArenaClient().completeMatch({
        match: matchPayload,
        ...(hasAnyLog ? {logs: serializedLogs} : {}),
      });
    } else {
      this.db.recordCompletedMatch({match: matchPayload});
    }
    if (
      !this.serverUrl &&
      shouldEmitLogs &&
      this.publicDir &&
      hasAnyLog
    ) {
      const isPublic = arena.isLadderPublic(ladder);
      if (arena.isDeferredPublicLadder(ladder)) {
        arena.promotePrivateLadderLogs(this.publicDir, ladder.id);
      }
      const ladderDir = isPublic
        ? path.join(this.publicDir, 'arena', 'ladders', ladder.id)
        : path.join(this.publicDir, 'arena', 'ladders', '.private', ladder.id);
      fs.mkdirSync(ladderDir, {recursive: true});
      for (let idx = 0; idx < serializedLogs.length; idx++) {
        const content = serializedLogs[idx];
        if (!content) continue;
        const suffix = arena.gameLogSuffix(matchPayload.games[idx]?.gameNumber ?? idx + 1);
        fs.writeFileSync(
          path.join(ladderDir, `${matchPayload.id}${suffix}.log.json`),
          content,
          'utf8'
        );
      }
    }
    this.state.featuredBattleId = matchPayload.id;
    return {matchId: matchPayload.id};
  }

  private selectScheduledCandidate(
    explicitLadders?: readonly db.LadderRow[],
    exploit = 0.45
  ): {
    ladder: db.LadderRow;
    entries: db.LeaderboardEntryView[];
    choice: ratings.NextMatchChoice;
  } | undefined {
    const playableLadders = explicitLadders ?? this.db.getPlayableLadders();
    const liveLadders = playableLadders.filter(
      l => l.status === 'active' || l.status === 'settling'
    );
    const configuredLadderWeightTotal = explicitLadders
      ? 0
      : liveLadders.reduce((sum, l) => sum + (l.matchmakingWeight ?? 0), 0);
    const hasAnyLadderWeight = !explicitLadders && (
      configuredLadderWeightTotal > 0 ||
      liveLadders.some(l => l.matchmakingWeight !== undefined)
    );
    const candidates: Array<{
      ladder: db.LadderRow;
      state: ratings.LadderMatchState;
      entries: db.LeaderboardEntryView[];
    }> = [];
    for (const l of playableLadders) {
      const refreshed = this.db.getLadder(l.id);
      if (!refreshed) continue;
      if (!explicitLadders && refreshed.matchmakingWeight === 0) continue;
      const built = this.buildCandidateLadderState(refreshed);
      if (built) candidates.push({ladder: refreshed, ...built});
    }
    if (!candidates.length) return undefined;

    const ladderWeightEpoch = this.db.getLadderWeightEpoch();
    const scheduleOpts: ratings.ArenaScheduleOptions = explicitLadders
      ? {}
      : {
        ladderWeightEpoch,
        ladderWeightStep: Math.max(0, this.db.getTotalMatchCount() - ladderWeightEpoch),
        configuredLadderWeightTotal,
        hasAnyLadderWeight,
      };
    const schedule = ratings.resolveCrossLadderSchedule(
      candidates.map(c => c.state),
      scheduleOpts
    );
    if (schedule.hasWeights && schedule.weightedBuckets.length === 0) return undefined;

    const choice = ratings.selectNextArenaMatch(
      candidates.map(c => c.state),
      this.state.matchSeq + 1,
      exploit,
      ratings.MATCHMAKING_AGING_RATE,
      ratings.MATCHMAKING_MAX_WAIT_CYCLES,
      scheduleOpts
    );
    const chosen = candidates.find(c => c.ladder.id === choice.ladderId)!;
    return {ladder: chosen.ladder, entries: chosen.entries, choice};
  }

  async playNextScheduledMatch(opts: {
    ladders?: db.LadderRow[];
    completedAt?: number;
    exploit?: number;
    tieRate?: number;
    faultRate?: number;
    emitHeartbeats?: boolean;
  } = {}): Promise<{matchId: string; ladderId: string} | undefined> {
    const selected = this.selectScheduledCandidate(opts.ladders, opts.exploit ?? 0.45);
    if (!selected) return undefined;
    const {ladder: chosenLadder, entries, choice} = selected;
    const e1 = entries[choice.agentI];
    const e2 = entries[choice.agentJ];

    const at = opts.completedAt ?? this.state.now;
    const res = await this.executeMatchPair({
      ladder: chosenLadder,
      p1: {
        versionId: e1.versionId,
        agentId: e1.agentId,
        slug: e1.agentSlug,
        name: e1.agentName,
        version: e1.version,
      },
      p2: {
        versionId: e2.versionId,
        agentId: e2.agentId,
        slug: e2.agentSlug,
        name: e2.agentName,
        version: e2.version,
      },
      completedAt: at,
      tieRate: opts.tieRate,
      faultRate: opts.faultRate,
      emitHeartbeats: opts.emitHeartbeats,
    });
    return {
      matchId: res.matchId,
      ladderId: chosenLadder.id,
    };
  }

  private async playBalancedMatch(opts: {
    ladders?: db.LadderRow[];
    completedAt: number;
    tieRate?: number;
    faultRate?: number;
    emitHeartbeats?: boolean;
  }): Promise<boolean> {
    const targetLadders = (opts.ladders ?? this.db.getPlayableLadders()).filter(l => {
      const cur = this.db.getLadder(l.id);
      if (!cur || (cur.status !== 'active' && cur.status !== 'settling')) return false;
      const active = this.getPlayableActiveEntries(cur);
      return new Set(active.map(e => e.agentId)).size >= Math.max(2, cur.min);
    });
    if (targetLadders.length === 0) return false;

    const chosenLadder = targetLadders.slice().sort(
      (a, b) =>
        (this.state.lastMatchNumberByLadder[a.id] ?? 0) -
        (this.state.lastMatchNumberByLadder[b.id] ?? 0)
    )[0];
    const active = this.getPlayableActiveEntries(chosenLadder);
    const pairCounts = new Map<string, number>();
    for (const p of this.db.getPairAggregatesForLadder(chosenLadder.id)) {
      pairCounts.set(
        `${p.lowVersionId}:${p.highVersionId}`,
        p.ww + p.wt + p.split + p.tl + p.ll
      );
    }

    let bestPair: [typeof active[number], typeof active[number]] | undefined;
    let bestScore = -1;
    for (let i = 0; i < active.length; i++) {
      for (let j = i + 1; j < active.length; j++) {
        const a = active[i];
        const b = active[j];
        const low = Math.min(a.versionId, b.versionId);
        const high = Math.max(a.versionId, b.versionId);
        const mij = pairCounts.get(`${low}:${high}`) ?? 0;
        const diff = (a.elo - b.elo) / ratings.ELO_SCALE;
        const p = 1 / (1 + Math.exp(-diff));
        const score = (0.35 + 4 * p * (1 - p)) / ((1 + mij) * (1 + mij));
        if (score > bestScore) {
          bestScore = score;
          bestPair = [a, b];
        }
      }
    }
    if (!bestPair) return false;

    const [e1, e2] = bestPair;
    await this.executeMatchPair({
      ladder: chosenLadder,
      p1: {
        versionId: e1.versionId,
        agentId: e1.agentId,
        slug: e1.agentSlug,
        name: e1.agentName,
        version: e1.version,
      },
      p2: {
        versionId: e2.versionId,
        agentId: e2.agentId,
        slug: e2.agentSlug,
        name: e2.agentName,
        version: e2.version,
      },
      completedAt: opts.completedAt,
      tieRate: opts.tieRate,
      faultRate: opts.faultRate,
      emitHeartbeats: opts.emitHeartbeats,
    });
    return true;
  }

  private async cmdPlay(cmd: Command) {
    const count = cmd.positional[1] !== undefined ? Number(cmd.positional[1]) : 1;
    if (!Number.isFinite(count) || count < 0) throw new Error('Usage: play [<count>] [options]');
    const ladderFlag = getFlag(cmd, 'ladder');
    const overFlag = getFlag(cmd, 'over');
    const tieRateFlag = getFlag(cmd, 'tie-rate');
    const faultRateFlag = getFlag(cmd, 'fault-rate');
    const exploitFlag = getFlag(cmd, 'exploit');
    const balanced = hasFlag(cmd, 'balanced');
    const emitHeartbeats = hasFlag(cmd, 'heartbeats');

    const ladders = ladderFlag ? this.resolveLadders(ladderFlag) : undefined;
    const startAt = this.state.now;
    const spanSeconds = overFlag ? parseDurationSeconds(overFlag) : 0;
    const exploit = exploitFlag !== undefined ? Number(exploitFlag) : 0.45;
    const tieRate = tieRateFlag !== undefined ? Number(tieRateFlag) : undefined;
    const faultRate = faultRateFlag !== undefined ? Number(faultRateFlag) : undefined;

    for (let i = 0; i < count; i++) {
      const stepAt = spanSeconds > 0
        ? startAt + Math.floor(((i + 1) * spanSeconds) / count)
        : this.state.now + 1;
      this.setNow(stepAt);
      const played = balanced
        ? await this.playBalancedMatch({
          ladders,
          completedAt: stepAt,
          tieRate,
          faultRate,
          emitHeartbeats,
        })
        : Boolean(await this.playNextScheduledMatch({
          ladders,
          completedAt: stepAt,
          exploit,
          tieRate,
          faultRate,
          emitHeartbeats,
        }));
      if (!played) break;
    }
  }

  private async cmdSettle(cmd: Command) {
    const targetSpec = cmd.positional[1] ?? 'all';
    const maxSteps = Number(getFlag(cmd, 'max') ?? 8000);
    const overFlag = getFlag(cmd, 'over');
    const tieRateFlag = getFlag(cmd, 'tie-rate');
    const emitHeartbeats = hasFlag(cmd, 'heartbeats');
    const divisor = Math.max(1, Math.min(maxSteps, 250));
    const stepSeconds = overFlag
      ? Math.max(1, Math.floor(parseDurationSeconds(overFlag) / divisor))
      : 60;
    const tieRate = tieRateFlag !== undefined ? Number(tieRateFlag) : undefined;

    for (let step = 0; step < maxSteps; step++) {
      const provisionalCandidates: Array<{
        ladder: db.LadderRow;
        active: db.LeaderboardEntryView[];
        provisional: db.LeaderboardEntryView[];
      }> = [];

      for (const l of this.resolveLadders(targetSpec)) {
        const cur = this.db.getLadder(l.id);
        if (!cur || (cur.status !== 'active' && cur.status !== 'settling')) continue;
        const active = this.getPlayableActiveEntries(cur);
        const minNeeded = cur.status === 'settling' ? 2 : Math.max(2, cur.min);
        if (new Set(active.map(e => e.agentId)).size < minNeeded) continue;
        const provisional = active.filter(e => e.rankedAt === undefined);
        if (provisional.length > 0) {
          provisionalCandidates.push({ladder: cur, active, provisional});
        }
      }
      if (provisionalCandidates.length === 0) break;

      provisionalCandidates.sort(
        (a, b) =>
          (this.state.lastMatchNumberByLadder[a.ladder.id] ?? 0) -
          (this.state.lastMatchNumberByLadder[b.ladder.id] ?? 0)
      );
      const chosen = provisionalCandidates[0];
      const u = chosen.provisional.slice().sort((a, b) => b.se - a.se)[0];

      const pairCounts = new Map<string, number>();
      for (const p of this.db.getPairAggregatesForLadder(chosen.ladder.id)) {
        pairCounts.set(
          `${p.lowVersionId}:${p.highVersionId}`,
          p.ww + p.wt + p.split + p.tl + p.ll
        );
      }

      let bestOpp: typeof u | undefined;
      let bestScore = -1;
      for (const cand of chosen.active) {
        if (cand.versionId === u.versionId) continue;
        const low = Math.min(u.versionId, cand.versionId);
        const high = Math.max(u.versionId, cand.versionId);
        const mij = pairCounts.get(`${low}:${high}`) ?? 0;
        const diff = (u.elo - cand.elo) / ratings.ELO_SCALE;
        const p = 1 / (1 + Math.exp(-diff));
        const unsettleBoost = cand.rankedAt === undefined ? 1.5 : 1.0;
        const score = ((0.30 + 4 * p * (1 - p)) * unsettleBoost) / (1 + mij * mij);
        if (score > bestScore) {
          bestScore = score;
          bestOpp = cand;
        }
      }
      if (!bestOpp) break;

      this.setNow(this.state.now + stepSeconds);
      const isLastCheck = step === maxSteps - 1;
      await this.executeMatchPair({
        ladder: chosen.ladder,
        p1: {
          versionId: u.versionId,
          agentId: u.agentId,
          slug: u.agentSlug,
          name: u.agentName,
          version: u.version,
        },
        p2: {
          versionId: bestOpp.versionId,
          agentId: bestOpp.agentId,
          slug: bestOpp.agentSlug,
          name: bestOpp.agentName,
          version: bestOpp.version,
        },
        completedAt: this.state.now,
        tieRate,
        emitHeartbeats: emitHeartbeats && isLastCheck,
      });
    }

    if (emitHeartbeats && this.serverUrl) {
      const ladders = this.resolveLadders(targetSpec);
      this.setNow(this.state.now + stepSeconds);
      await this.playNextScheduledMatch({
        ladders,
        completedAt: this.state.now,
        exploit: 0.45,
        tieRate,
        emitHeartbeats: true,
      });
    }
  }

  private async cmdMatch(cmd: Command) {
    const ladderSpec = cmd.positional[1];
    const p1Spec = cmd.positional[2];
    const p2Spec = cmd.positional[3];
    if (!ladderSpec || !p1Spec || !p2Spec) {
      throw new Error('Usage: match <ladder> <p1>[@<ver>] <p2>[@<ver>] [options]');
    }
    const ladder = this.resolveLadders(ladderSpec)[0];
    const p1 = this.resolveAgentVersion(p1Spec, ladder.id);
    const p2 = this.resolveAgentVersion(p2Spec, ladder.id);
    const count = Number(getFlag(cmd, 'count') ?? 1);
    const overFlag = getFlag(cmd, 'over');
    const span = overFlag ? parseDurationSeconds(overFlag) : 0;
    const startAt = this.state.now;

    const outcomeRaw = getFlag(cmd, 'outcome')?.toUpperCase();
    const forcedOutcome = outcomeRaw && outcomeRaw !== 'AUTO'
      ? parseExplicitOutcome(outcomeRaw)
      : undefined;
    const reason = getFlag(cmd, 'reason');
    const g1Reason = getFlag(cmd, 'g1-reason') ?? reason;
    const g2Reason = getFlag(cmd, 'g2-reason') ?? reason;
    const tieRateFlag = getFlag(cmd, 'tie-rate');
    const tieRate = tieRateFlag !== undefined ? Number(tieRateFlag) : undefined;
    const p1TeamSpec = getFlag(cmd, 'p1-team');
    const p2TeamSpec = getFlag(cmd, 'p2-team');
    const emitHeartbeats = hasFlag(cmd, 'heartbeats');

    for (let i = 0; i < count; i++) {
      const stepAt = span > 0
        ? startAt + Math.floor(((i + 1) * span) / count)
        : this.state.now + 1;
      this.setNow(stepAt);
      await this.executeMatchPair({
        ladder,
        p1: {
          versionId: p1.id,
          agentId: p1.agentId,
          slug: p1.agentSlug,
          name: p1.agentName,
          version: p1.version,
          teamSpec: p1TeamSpec,
        },
        p2: {
          versionId: p2.id,
          agentId: p2.agentId,
          slug: p2.agentSlug,
          name: p2.agentName,
          version: p2.version,
          teamSpec: p2TeamSpec,
        },
        completedAt: stepAt,
        tieRate,
        forcedOutcome,
        g1Reason,
        g2Reason,
        emitHeartbeats,
        writeLogs: true,
      });
    }
  }

  private async cmdLive(cmd: Command) {
    const sub = cmd.positional[1]?.toLowerCase();
    if (sub === 'idle') {
      this.state.liveMatch = undefined;
      this.state.liveStale = false;
      if (this.serverUrl) {
        await this.getArenaClient().sendHeartbeat({idle: true});
      }
      return;
    }
    if (sub === 'stale') {
      this.state.liveMatch = undefined;
      this.state.liveStale = true;
      return;
    }
    if (sub === 'match') {
      const ladderSpec = cmd.positional[2];
      const p1Spec = cmd.positional[3];
      const p2Spec = cmd.positional[4];
      if (!ladderSpec || !p1Spec || !p2Spec) {
        throw new Error('Usage: live match <ladder> <p1>[@<ver>] <p2>[@<ver>] [options]');
      }
      const ladder = this.resolveLadders(ladderSpec)[0];
      const p1 = this.resolveAgentVersion(p1Spec, ladder.id);
      const p2 = this.resolveAgentVersion(p2Spec, ladder.id);
      const maxGames = ladder.team === 'byot' ? ladder.bestOf : 2;
      const rawGame = Number(getFlag(cmd, 'game') ?? 1);
      const game = Number.isInteger(rawGame)
        ? Math.max(1, Math.min(maxGames, rawGame))
        : 1;
      const turn = Number(getFlag(cmd, 'turn') ?? 9);
      const activeSlot: 'p1' | 'p2' = getFlag(cmd, 'active') === 'p2' ? 'p2' : 'p1';
      const g1WinnerRaw = getFlag(cmd, 'g1-winner') ?? 'p1';
      const g1Winner: 'p1' | 'p2' | undefined =
        g1WinnerRaw === 'p2' ? 'p2' : g1WinnerRaw === 'tie' ? undefined : 'p1';
      const g1Turns = Number(getFlag(cmd, 'g1-turns') ?? 11);
      const g1Reason = getFlag(cmd, 'g1-reason') ?? (g1Winner ? 'win' : 'tie');

      let p1Team: string | undefined;
      let p2Team: string | undefined;
      if (ladder.team === 'pools') {
        const pool = this.buildPoolForLadder(ladder);
        const sampled = teams.samplePoolsPair(
          pool,
          p1.agentId,
          p2.agentId,
          this.nextInt,
          ladder.min
        );
        p1Team = this.resolvePoolLabelSpec(ladder, getFlag(cmd, 'p1-team'), sampled.t1Label);
        p2Team = this.resolvePoolLabelSpec(ladder, getFlag(cmd, 'p2-team'), sampled.t2Label);
      }

      const isVgc = ladder.format.toLowerCase().includes('vgc');
      const buildLivePokemon = (side: 'p1' | 'p2'): arena.PokemonHealth[] => {
        if (turn === 0) {
          return Array.from({length: 6}, () => ({percent: 100, color: 'green' as const}));
        }
        if (isVgc) {
          return side === 'p1'
            ? [
              arena.computePokemonHealth(68, 180, ladder.format),
              arena.computePokemonHealth(175, 175, ladder.format),
              arena.computePokemonHealth(0, 175, ladder.format),
              arena.computePokemonHealth(133, 175, ladder.format),
            ]
            : [
              arena.computePokemonHealth(101, 201, ladder.format),
              arena.computePokemonHealth(28, 175, ladder.format),
              arena.computePokemonHealth(0, 175, ladder.format),
              arena.computePokemonHealth(160, 175, ladder.format),
            ];
        }
        return side === 'p1'
          ? [
            arena.computePokemonHealth(85, 220, ladder.format),
            arena.computePokemonHealth(260, 260, ladder.format),
            arena.computePokemonHealth(0, 240, ladder.format),
            arena.computePokemonHealth(218, 260, ladder.format),
            arena.computePokemonHealth(35, 220, ladder.format),
            arena.computePokemonHealth(138, 280, ladder.format),
          ]
          : [
            arena.computePokemonHealth(100, 201, ladder.format),
            arena.computePokemonHealth(0, 240, ladder.format),
            arena.computePokemonHealth(250, 250, ladder.format),
            arena.computePokemonHealth(0, 230, ladder.format),
            arena.computePokemonHealth(170, 250, ladder.format),
            arena.computePokemonHealth(40, 201, ladder.format),
          ];
      };
      const buildFinishedPokemon = (outcome: 'win' | 'loss' | 'tie'): arena.PokemonHealth[] => {
        const size = isVgc ? 4 : 6;
        if (outcome === 'loss') {
          return Array.from({length: size}, () => ({percent: 0, color: 'fainted' as const}));
        }
        if (outcome === 'tie') {
          return isVgc
            ? [
              {percent: 0, color: 'fainted'},
              arena.computePokemonHealth(58, 180, ladder.format),
              {percent: 0, color: 'fainted'},
              {percent: 0, color: 'fainted'},
            ]
            : [
              arena.computePokemonHealth(31, 220, ladder.format),
              {percent: 0, color: 'fainted'},
              {percent: 0, color: 'fainted'},
              arena.computePokemonHealth(92, 240, ladder.format),
              {percent: 0, color: 'fainted'},
              {percent: 0, color: 'fainted'},
            ];
        }
        return isVgc
          ? [
            {percent: 0, color: 'fainted'},
            arena.computePokemonHealth(126, 180, ladder.format),
            {percent: 0, color: 'fainted'},
            {percent: 0, color: 'fainted'},
          ]
          : [
            arena.computePokemonHealth(62, 220, ladder.format),
            {percent: 0, color: 'fainted'},
            arena.computePokemonHealth(240, 240, ladder.format),
            {percent: 0, color: 'fainted'},
            arena.computePokemonHealth(154, 240, ladder.format),
            {percent: 0, color: 'fainted'},
          ];
      };

      this.state.heartbeatSeq++;
      const matchId = getFlag(cmd, 'id') ?? `${ladder.slot}-live-${this.state.heartbeatSeq}`;
      const timer = arena.timerSettingsForFormat(ladder.format);
      const inc = timer.addPerTurnSeconds;
      let liveLines: string[] | undefined;
      let p1Pokemon: unknown[] | undefined;
      let p2Pokemon: unknown[] | undefined;
      const isPublicLive = arena.isLadderPublic(ladder);
      const swapped = ladder.team !== 'byot' && game === 2;
      if (isPublicLive) {
        const seat1Name = swapped ? p2.agentName : p1.agentName;
        const seat2Name = swapped ? p1.agentName : p2.agentName;
        const t1Packed = samplePackedTournamentTeam(ladder.format, p1.agentId);
        const t2Packed = samplePackedTournamentTeam(ladder.format, p2.agentId + 1);
        const p1Mons = tournaments.parsePackedTeamSpecies(t1Packed);
        const p2Mons = tournaments.parsePackedTeamSpecies(t2Packed);
        const gen = parseFormatGen(ladder.format);
        p1Pokemon = buildSampleSidePokemon('p1', p1Mons, true, gen);
        p2Pokemon = buildSampleSidePokemon('p2', p2Mons, true, gen);
        const fullLog = buildShowdownTournamentLog({
          format: ladder.format,
          p1Name: seat1Name,
          p2Name: seat2Name,
          p1TeamPacked: t1Packed,
          p2TeamPacked: t2Packed,
          outcome: 'W',
        });
        liveLines = fullLog
          .replace(/\n$/, '')
          .split('\n')
          .filter(
            l => !l.startsWith('|-damage|') && !l.startsWith('|faint|') && !l.startsWith('|win|')
          )
          .map(l => (l === '|turn|1' ? `|turn|${turn}` : l));
      }
      const perspective = liveLines ? arena.extractPerspectiveLogs(liveLines) : undefined;
      const p1Ram = p1.smokePeakRam ?? 890;
      const p2Ram = p2.smokePeakRam ?? 1420;
      const p1Bank = Number(getFlag(cmd, 'p1-bank') ?? Math.max(0, timer.startingSeconds - 8));
      const p2Bank = Number(getFlag(cmd, 'p2-bank') ?? Math.max(0, timer.startingSeconds - 22));
      const activeBank = activeSlot === 'p1' ? p1Bank : p2Bank;
      let pick: ratings.MatchPickBreakdown | undefined;
      const mmSnap = arena.buildMatchmakingSnapshot(this.db, {
        scheduler: buildMockSchedulerSnapshot(this.db),
      });
      const mmLadder = mmSnap.playableLadders.find(l => l.id === ladder.id);
      if (mmLadder?.evaluation) {
        const idx1 = mmLadder.agents.findIndex(a => a.versionId === p1.id);
        const idx2 = mmLadder.agents.findIndex(a => a.versionId === p2.id);
        const pair = mmLadder.evaluation.pairs.find(
          p => (p.agentI === idx1 && p.agentJ === idx2) || (p.agentI === idx2 && p.agentJ === idx1)
        );
        if (pair) {
          pick = ratings.toPickBreakdown(pair, mmLadder.aging.multiplier);
        }
      }
      const liveWinHistory = buildMockGameWinHistory({
        format: ladder.format,
        turns: Math.max(1, turn),
        outcome: 'W',
        endReason: 'win',
        salt: p1.agentId * 31 + p2.agentId * 17 + game,
        coarse: !isPublicLive,
        p1Slug: p1.agentSlug,
        p2Slug: p2.agentSlug,
      });
      const latestPt = liveWinHistory?.[liveWinHistory.length - 1];
      const p1LiveInfo: arena.PublicAgentInfo | undefined = latestPt?.p1 !== undefined
        ? {
          win: latestPt.p1,
          ...(isPublicLive && latestPt.p1Depth !== undefined ? {depth: latestPt.p1Depth} : {}),
          ...(isPublicLive && latestPt.p1Nodes !== undefined ? {nodes: latestPt.p1Nodes} : {}),
          ...(isPublicLive && latestPt.p1Nps !== undefined ? {nps: latestPt.p1Nps} : {}),
        }
        : undefined;
      const p2LiveInfo: arena.PublicAgentInfo | undefined = latestPt?.p2 !== undefined
        ? {
          win: latestPt.p2,
          ...(isPublicLive && latestPt.p2Depth !== undefined ? {depth: latestPt.p2Depth} : {}),
          ...(isPublicLive && latestPt.p2Nodes !== undefined ? {nodes: latestPt.p2Nodes} : {}),
          ...(isPublicLive && latestPt.p2Nps !== undefined ? {nps: latestPt.p2Nps} : {}),
        }
        : undefined;

      const summaries: arena.LiveGameSummary[] = [];
      for (let priorGame = 1; priorGame < game; priorGame++) {
        const priorWinner: 'p1' | 'p2' | undefined = priorGame === 1
          ? g1Winner
          : g1Winner === 'p1'
            ? (priorGame % 2 === 0 ? 'p2' : 'p1')
            : g1Winner === 'p2'
              ? (priorGame % 2 === 0 ? 'p1' : 'p2')
              : (priorGame % 2 === 0 ? 'p1' : 'p2');
        const priorTurns = priorGame === 1
          ? g1Turns
          : Math.max(1, g1Turns + (priorGame % 2 === 0 ? 2 : -1));
        const priorReason = priorGame === 1 ? g1Reason : (priorWinner ? 'win' : 'tie');
        const includeInit = !(ladder.team === 'byot' && priorGame > 1);
        summaries.push({
          ...(priorWinner ? {winnerSlot: priorWinner} : {}),
          turns: priorTurns,
          endReason: priorReason,
          p1: {
            bankSeconds: Math.max(0, timer.startingSeconds - 6 - (priorGame - 1) * 4),
            ...(includeInit ? {initMillis: 740} : {}),
            ...(ladder.slot === 'sv' || ladder.slot === 'vgc'
              ? {teamPreviewMillis: 410 + (priorGame - 1) * 35}
              : {}),
            meanTurnMillis: 268 + (priorGame - 1) * 18,
            ram: Math.max(64, p1Ram - 32 + (priorGame - 1) * 16),
            cpuCores: 2.8,
            gpuPercent: 91,
            ...(p2Team ? {team: p2Team} : {}),
            pokemon: buildFinishedPokemon(
              priorWinner === 'p1' ? 'win' : priorWinner === 'p2' ? 'loss' : 'tie'
            ),
          },
          p2: {
            bankSeconds: Math.max(0, timer.startingSeconds - 19 - (priorGame - 1) * 5),
            ...(includeInit ? {initMillis: 790} : {}),
            ...(ladder.slot === 'sv' || ladder.slot === 'vgc'
              ? {teamPreviewMillis: 460 + (priorGame - 1) * 30}
              : {}),
            meanTurnMillis: 304 + (priorGame - 1) * 15,
            ram: Math.max(64, p2Ram - 64 + (priorGame - 1) * 20),
            cpuCores: 3.4,
            ...(p1Team ? {team: p1Team} : {}),
            pokemon: buildFinishedPokemon(
              priorWinner === 'p2' ? 'win' : priorWinner === 'p1' ? 'loss' : 'tie'
            ),
          },
        });
      }

      const liveMatch: arena.LiveMatch = {
        heartbeatSeq: this.state.heartbeatSeq,
        matchId,
        ladderId: ladder.id,
        slot: ladder.slot,
        format: ladder.format,
        game,
        ...(ladder.team === 'byot' ? {bestOf: ladder.bestOf, swapped: false} : {}),
        turn,
        activeSlot,
        ...(pick ? {pick} : {}),
        startedAt: this.state.now - (75 + (game - 1) * 120),
        turnStartedAt: this.state.now - 4,
        turnBudgetSeconds: Math.min(timer.maxPerTurnSeconds, activeBank),
        incrementSeconds: inc,
        ...(!isPublicLive ? {coarseTelemetry: true} : {}),
        ...(liveWinHistory ? {winHistory: liveWinHistory} : {}),
        ...(summaries.length > 0 ? {summaries} : {}),
        ...(liveLines && perspective
          ? {
            viewer: {
              lines: liveLines,
              p1: {
                lines: perspective.p1Lines,
                ...(p1Pokemon ? {pokemon: p1Pokemon} : {}),
              },
              p2: {
                lines: perspective.p2Lines,
                ...(p2Pokemon ? {pokemon: p2Pokemon} : {}),
              },
            },
          }
          : {}),
        p1: {
          slug: p1.agentSlug,
          name: p1.agentName,
          version: p1.version,
          bankSeconds: p1Bank,
          lastTurnMillis: 290,
          meanTurnMillis: 280,
          ram: p1Ram,
          cpuCores: 2.9,
          gpuPercent: 90,
          ...(p1Team ? {team: p1Team} : {}),
          ...(!isPublicLive ? {pokemon: buildLivePokemon('p1')} : {}),
          ...(p1LiveInfo ? {info: p1LiveInfo} : {}),
        },
        p2: {
          slug: p2.agentSlug,
          name: p2.agentName,
          version: p2.version,
          bankSeconds: p2Bank,
          lastTurnMillis: 340,
          meanTurnMillis: 315,
          ram: p2Ram,
          cpuCores: 3.5,
          ...(p2Team ? {team: p2Team} : {}),
          ...(!isPublicLive ? {pokemon: buildLivePokemon('p2')} : {}),
          ...(p2LiveInfo ? {info: p2LiveInfo} : {}),
        },
      };

      this.state.liveMatch = liveMatch;
      this.state.liveStale = false;
      if (this.serverUrl) {
        await this.getArenaClient().sendHeartbeat(liveMatch);
      }
      return;
    }
    throw new Error(`Unknown live subcommand "${String(sub)}"`);
  }

  private async cmdTournament(cmd: Command) {
    const sub = cmd.positional[1]?.toLowerCase();
    if (sub === 'create') {
      const id = cmd.positional[2];
      const name = getFlag(cmd, 'name');
      const format = getFlag(cmd, 'format');
      if (!id || !name || !format) {
        throw new Error('Usage: tournament create <id> --name <title> --format <fmt> [options]');
      }
      const startsRaw = getFlag(cmd, 'starts');
      const startsAt = startsRaw
        ? parseTimestampSpec(startsRaw, this.state.now, this.state.anchorNow)
        : this.state.now + 7 * 86400;
      const status = (getFlag(cmd, 'status') ?? 'scheduled') as db.TournamentStatus;
      const rawTeam = getFlag(cmd, 'team');
      const team = rawTeam && rawTeam !== 'custom'
        ? (rawTeam as db.TournamentTeamMode)
        : undefined;
      const defaultRules = /\b(?:bo3|best[- ]of[- ]3)\b/i.test(name)
        ? (format.includes('vgc') ? '["Open Team Sheets","Best-of-3"]' : '["Best-of-3"]')
        : '[]';
      this.db.upsertTournament({
        id,
        name,
        format,
        version: getFlag(cmd, 'version') ?? db.SIM_VERSION,
        team,
        rulesJson: getFlag(cmd, 'rules') ?? defaultRules,
        gamesPerMatchup: Number(getFlag(cmd, 'games') ?? 8),
        batchSize: Number(getFlag(cmd, 'batch') ?? 10),
        parallelTables: Number(getFlag(cmd, 'tables') ?? 2),
        hardware: getFlag(cmd, 'hardware') ?? 'GCP L4 Spot · 16 vCPU · 64 GB RAM',
        status,
        startsAt,
        completedAt: status === 'completed' ? this.state.now : undefined,
      });
      return;
    }

    if (sub === 'enter') {
      const id = cmd.positional[2];
      if (!id || cmd.positional.length < 4) {
        throw new Error('Usage: tournament enter <id> <agent>[@<ver>][=<rating>] ...');
      }
      const tour = this.db.getTournament(id);
      if (!tour) throw new Error(`Unknown tournament "${id}"`);

      for (let i = 3; i < cmd.positional.length; i++) {
        const raw = cmd.positional[i];
        const eq = raw.indexOf('=');
        const verSpec = eq > 0 ? raw.slice(0, eq) : raw;
        const eloVal = eq > 0 ? Number(raw.slice(eq + 1)) : undefined;

        let resolved: {id: number; agentId: number; agentSlug: string; version: string};
        try {
          resolved = this.resolveAgentVersion(verSpec);
        } catch {
          const atIdx = verSpec.lastIndexOf('@');
          if (atIdx > 0) {
            const agentPart = verSpec.slice(0, atIdx);
            const verLabel = verSpec.slice(atIdx + 1);
            await this.execCommand(parseCommandTokens([
              'submit',
              agentPart,
              verLabel,
              '--tournament',
              id,
              '--pkg',
              getFlag(cmd, 'pkg') ?? 'oci',
              ...(eloVal !== undefined ? ['--rating', String(eloVal)] : []),
              ...(getFlag(cmd, 'by') ? ['--by', getFlag(cmd, 'by')!] : []),
            ]));
            resolved = this.resolveAgentVersion(verSpec);
          } else {
            throw new Error(`Cannot resolve entrant "${verSpec}" for tournament "${id}"`);
          }
        }

        const existingEntrants = this.db.getTournamentEntrants(id);
        if (!existingEntrants.some(e => e.versionId === resolved.id)) {
          this.db.upsertTournamentEntrant({
            tournamentId: id,
            agentId: resolved.agentId,
            versionId: resolved.id,
            seed: existingEntrants.length + 1,
            elo: 1500,
            se: 350,
            gameWins: 0,
            gameLosses: 0,
            gameTies: 0,
            points: 0,
            sonnebornBerger: 0,
          });
        }
        if (eloVal !== undefined && Number.isFinite(eloVal)) {
          this.setExpectedRating(resolved.id, resolved.agentSlug, `tournament:${id}`, eloVal);
        }
      }
      return;
    }

    if (sub === 'seed') {
      const id = cmd.positional[2];
      if (!id) throw new Error('Usage: tournament seed <id>');
      this.db.seedTournamentEntrants(id);
      return;
    }

    if (sub === 'start') {
      const id = cmd.positional[2];
      if (!id) throw new Error('Usage: tournament start <id>');
      const existingGames = this.db.getTournamentGames(id, 1);
      if (existingGames.length === 0) {
        this.db.seedTournamentEntrants(id);
      }
      this.db.setTournamentStatus(id, 'running', this.state.now);
      if (this.publicDir) {
        syncStaticLiveBanner(this.publicDir, this.db.getRunningTournament());
      }
      return;
    }

    if (sub === 'play') {
      const id = cmd.positional[2];
      if (!id) throw new Error('Usage: tournament play <id> [--cycles <c>|--games <n>|--all]');
      const tour = this.db.getTournament(id);
      if (!tour) throw new Error(`Unknown tournament "${id}"`);
      if (tour.status === 'scheduled') {
        this.db.setTournamentStatus(id, 'running', this.state.now);
      }

      const entrants = this.db.getTournamentEntrants(id)
        .slice()
        .sort((a, b) => a.seed - b.seed || a.versionId - b.versionId);
      if (entrants.length < 2) return;

      const bergerPairs = tournaments.buildBergerPairs(entrants.length, true);
      const totalCycles = tour.gamesPerMatchup;
      const fullSchedule: Array<{
        seq: number;
        cycle: number;
        p1: typeof entrants[number];
        p2: typeof entrants[number];
      }> = [];
      let seq = 0;
      for (let c = 1; c <= totalCycles; c++) {
        for (const [idxA, idxB] of bergerPairs) {
          seq++;
          const swap = c % 2 === 0;
          fullSchedule.push({
            seq,
            cycle: c,
            p1: swap ? entrants[idxB] : entrants[idxA],
            p2: swap ? entrants[idxA] : entrants[idxB],
          });
        }
      }

      const existingRrCount = (this.db.db.prepare(
        `SELECT COUNT(*) AS cnt FROM tournament_matches
         WHERE tournament_id = ? AND stage = 'Round Robin'`
      ).get(id) as {cnt: number}).cnt;

      const cyclesFlag = getFlag(cmd, 'cycles');
      const gamesFlag = getFlag(cmd, 'games');
      const playAll = hasFlag(cmd, 'all') || (!cyclesFlag && !gamesFlag);
      const gamesToPlay = playAll
        ? Math.max(0, fullSchedule.length - existingRrCount)
        : cyclesFlag !== undefined
          ? Number(cyclesFlag) * bergerPairs.length
          : Number(gamesFlag ?? 1);

      const slice = fullSchedule.slice(existingRrCount, existingRrCount + gamesToPlay);
      const overFlag = getFlag(cmd, 'over');
      const span = overFlag ? parseDurationSeconds(overFlag) : 0;
      const startAt = this.state.now;
      const tieRate = Number(getFlag(cmd, 'tie-rate') ?? (tour.format.includes('vgc') ? 0 : 0.03));
      const writeLogs = hasFlag(cmd, 'logs');
      const idPrefix = getFlag(cmd, 'id-prefix') ?? `t${id}`;

      const getEntrantExpected = (ent: typeof entrants[number]): number => {
        const direct = this.state.expectedRatings[`v:${ent.versionId}:tournament:${id}`] ??
          this.state.expectedRatings[`a:${ent.agentSlug}:tournament:${id}`];
        if (direct !== undefined) return direct;
        const formatLadder = this.db.getLadders().find(l => l.format === tour.format);
        if (formatLadder) {
          return this.getExpectedRating(ent.versionId, ent.agentSlug, formatLadder.id);
        }
        return this.getExpectedRating(ent.versionId, ent.agentSlug, '*');
      };

      const isMultiGame = tour.bestOf > 1;
      const isVgc = tour.format.includes('vgc');
      const tourTimer = arena.timerSettingsForFormat(tour.format, tour.rules);
      const tourBankBase = Math.max(70, tourTimer.startingSeconds - 80);
      const tourHasPreview =
        isVgc || (!tour.format.includes('random') && /^gen[5-9]/.test(tour.format));
      const buildAndSaveMockGame = async (opts: {
        gameId: string;
        stage: db.TournamentGameStage;
        cycle: number;
        matchupGame: number;
        p1: {entrant: typeof entrants[number]; team: string};
        p2: {entrant: typeof entrants[number]; team: string};
        baseSeed: string;
        seq: number;
        at: number;
        gameTieRate: number;
        shouldEmitLog: boolean;
        table: number;
      }) => {
        const p1Ent = opts.p1.entrant;
        const p2Ent = opts.p2.entrant;
        const p1Team = opts.p1.team;
        const p2Team = opts.p2.team;
        const e1 = getEntrantExpected(p1Ent);
        const e2 = getEntrantExpected(p2Ent);
        const sampleTurns = (out: ratings.GameOutcome) =>
          out === 'T' ? 100 : (isVgc ? 8 + this.nextInt(9) : 24 + this.nextInt(24));

        let outcome: ratings.GameOutcome;
        let games: db.TournamentGameInput[];
        let logs: string[] = [];

        if (isMultiGame) {
          const winsNeeded = Math.floor(tour.bestOf / 2) + 1;
          const outcomes: ratings.GameOutcome[] = [
            this.sampleDavidsonSingleGame(e1, e2, 0, opts.gameTieRate),
          ];
          const turnsList: number[] = [sampleTurns(outcomes[0])];
          const p1Banks: number[] = [tourBankBase + this.nextInt(50)];
          const p2Banks: number[] = [Math.max(10, tourBankBase - 10) + this.nextInt(50)];

          const savedRngState = this.state.rngState;
          this.state.rngState =
            ((savedRngState ^ Math.imul(opts.seq + 1, 0x9e3779b9)) >>> 0) || 1;

          let w1 = outcomes[0] === 'W' ? 1 : 0;
          let w2 = outcomes[0] === 'L' ? 1 : 0;
          for (let gn = 2; gn <= tour.bestOf; gn++) {
            if (w1 >= winsNeeded || w2 >= winsNeeded) break;
            const out = this.sampleDavidsonSingleGame(e1, e2, 0, opts.gameTieRate);
            outcomes.push(out);
            if (out === 'W') w1++;
            else if (out === 'L') w2++;
          }
          for (let idx = 1; idx < outcomes.length; idx++) {
            turnsList.push(sampleTurns(outcomes[idx]));
          }
          for (let idx = 1; idx < outcomes.length; idx++) {
            const drop = idx === 1 ? 2 : 5 + (idx - 2) * 3;
            p1Banks.push(Math.max(10, tourBankBase - drop) + this.nextInt(50));
            p2Banks.push(Math.max(10, tourBankBase - 10 - drop) + this.nextInt(50));
          }
          this.state.rngState = savedRngState;

          let s1 = 0;
          let s2 = 0;
          for (const out of outcomes) {
            if (out === 'W') {
              s1 += 1;
            } else if (out === 'L') {
              s2 += 1;
            } else {
              s1 += 0.5;
              s2 += 0.5;
            }
          }
          outcome = s1 > s2 ? 'W' : s2 > s1 ? 'L' : 'T';

          const baseP1Mean = 220 + ((p1Ent.versionId * 37 + opts.seq * 13) % 380);
          const baseP2Mean = 240 + ((p2Ent.versionId * 41 + opts.seq * 17) % 380);
          const baseP1Ram = 1850 + ((p1Ent.versionId * 431 + opts.seq * 97) % 8600);
          const baseP2Ram = 2100 + ((p2Ent.versionId * 479 + opts.seq * 113) % 8600);
          const p1Init = 420 + ((p1Ent.versionId * 59 + opts.seq * 19) % 360);
          const p2Init = 440 + ((p2Ent.versionId * 61 + opts.seq * 23) % 360);

          games = outcomes.map((out, idx) => {
            const endReason = out === 'T' ? 'tie-100-turns' : 'win';
            const health = buildMockFinishedGamePokemon(
              tour.format,
              out,
              endReason,
              opts.seq * 7 + idx
            );
            return {
              gameNumber: idx + 1,
              seed: idx === 0 ? opts.baseSeed : `10,${20 + idx},${id},${opts.seq}`,
              outcome: out,
              turns: turnsList[idx],
              endReason,
              p1: {
                bankSeconds: p1Banks[idx],
                initMillis: idx === 0 ? p1Init : 0,
                ...(tourHasPreview
                  ? {teamPreviewMillis: Math.max(40, Math.round(baseP1Mean * 1.4) + idx * 7)}
                  : {}),
                meanTurnMillis: Math.max(10, baseP1Mean + (idx === 0 ? -12 : idx === 1 ? 10 : 4)),
                peakRam: Math.max(128, baseP1Ram - (idx === 0 ? 64 : idx === 1 ? 24 : 0)),
                pokemon: health.p1,
              },
              p2: {
                bankSeconds: p2Banks[idx],
                initMillis: idx === 0 ? p2Init : 0,
                ...(tourHasPreview
                  ? {teamPreviewMillis: Math.max(40, Math.round(baseP2Mean * 1.4) - idx * 5)}
                  : {}),
                meanTurnMillis: Math.max(10, baseP2Mean + (idx === 0 ? 8 : idx === 1 ? -10 : 3)),
                peakRam: Math.max(128, baseP2Ram - (idx === 0 ? 52 : idx === 1 ? 18 : 0)),
                pokemon: health.p2,
              },
            };
          });

          if (opts.shouldEmitLog) {
            logs = outcomes.map(out => buildShowdownTournamentLog({
              format: tour.format,
              p1Name: p1Ent.agentName,
              p2Name: p2Ent.agentName,
              p1TeamPacked: p1Team,
              p2TeamPacked: p2Team,
              outcome: out,
            }));
          }
        } else {
          outcome = this.sampleDavidsonSingleGame(e1, e2, 0, opts.gameTieRate);
          const isSf = opts.stage === 'Superfinal';
          const g = opts.matchupGame;
          const p1Mean = isSf
            ? 250 + ((p1Ent.versionId * 37 + g * 19) % 340)
            : 220 + ((p1Ent.versionId * 37 + opts.seq * 13) % 380);
          const p2Mean = isSf
            ? 270 + ((p2Ent.versionId * 41 + g * 23) % 340)
            : 240 + ((p2Ent.versionId * 41 + opts.seq * 17) % 380);
          const endReason = outcome === 'T' ? 'tie-100-turns' : 'win';
          const health = buildMockFinishedGamePokemon(
            tour.format,
            outcome,
            endReason,
            opts.seq * 5 + g
          );
          games = [
            {
              gameNumber: 1,
              seed: opts.baseSeed,
              outcome,
              endReason,
              turns: isSf ? (isVgc ? 10 : 34) : sampleTurns(outcome),
              p1: {
                bankSeconds: isSf ? tourBankBase + 18 : tourBankBase + this.nextInt(50),
                initMillis: 410 + ((p1Ent.versionId * 53 + (isSf ? g : opts.seq) * 17) % 340),
                ...(tourHasPreview
                  ? {teamPreviewMillis: Math.max(40, Math.round(p1Mean * 1.4))}
                  : {}),
                meanTurnMillis: p1Mean,
                peakRam: isSf
                  ? 2400 + ((p1Ent.versionId * 431 + g * 107) % 8200)
                  : 1850 + ((p1Ent.versionId * 431 + opts.seq * 97) % 8600),
                pokemon: health.p1,
              },
              p2: {
                bankSeconds: isSf
                  ? Math.max(10, tourBankBase - 6)
                  : Math.max(10, tourBankBase - 10) + this.nextInt(50),
                initMillis: 430 + ((p2Ent.versionId * 59 + (isSf ? g : opts.seq) * 19) % 340),
                ...(tourHasPreview
                  ? {teamPreviewMillis: Math.max(40, Math.round(p2Mean * 1.4))}
                  : {}),
                meanTurnMillis: p2Mean,
                peakRam: isSf
                  ? 2600 + ((p2Ent.versionId * 479 + g * 127) % 8200)
                  : 2100 + ((p2Ent.versionId * 479 + opts.seq * 113) % 8600),
                pokemon: health.p2,
              },
            },
          ];
          if (opts.shouldEmitLog) {
            logs = [
              buildShowdownTournamentLog({
                format: tour.format,
                p1Name: p1Ent.agentName,
                p2Name: p2Ent.agentName,
                p1TeamPacked: p1Team,
                p2TeamPacked: p2Team,
                outcome,
              }),
            ];
          }
        }

        const payload: db.CompletedTournamentGamePayload = {
          id: opts.gameId,
          tournamentId: id,
          stage: opts.stage,
          cycle: opts.cycle,
          matchupGame: opts.matchupGame,
          outcome,
          p1: {versionId: p1Ent.versionId, team: p1Team},
          p2: {versionId: p2Ent.versionId, team: p2Team},
          games,
          completedAt: opts.at,
        };

        const serializedLogs = logs.map((rawLog, idx) => {
          if (rawLog.trimStart().startsWith('{')) return rawLog;
          const gm = games[idx];
          const lines = rawLog.replace(/\n$/, '').split('\n');
          const roomid = !isMultiGame && logs.length === 1
            ? opts.gameId
            : `${opts.gameId}-g${idx + 1}`;
          const p1team = p1Team ? sim.Teams.unpack(p1Team) ?? [] : [];
          const p2team = p2Team ? sim.Teams.unpack(p2Team) ?? [] : [];
          const gmOutcome = gm?.outcome ?? outcome;
          const winnerName = gmOutcome === 'W'
            ? p1Ent.agentName
            : gmOutcome === 'L'
              ? p2Ent.agentName
              : '';
          return protocol.serializeBattleLogJson(
            protocol.buildBattleLogJson({
              roomid,
              format: tour.format,
              simVersion: tour.version,
              seed: gm?.seed ?? opts.baseSeed,
              p1: p1Ent.agentName,
              p2: p2Ent.agentName,
              winner: winnerName,
              turns: gm?.turns ?? 0,
              p1team,
              p2team,
              score: protocol.computeBattleScoreFromLog(lines, p1team.length, p2team.length),
              log: lines,
              endReason: gm?.endReason ?? 'win',
              timestamp: opts.at * 1000,
            })
          );
        });

        if (this.serverUrl) {
          await this.getArenaClient().completeTournamentGame(id, {
            game: payload,
            ...(serializedLogs.length > 0 ? {logs: serializedLogs} : {}),
            table: opts.table,
          });
        } else {
          this.db.upsertTournamentGame({
            ...payload,
            status: 'completed',
          });
          if (opts.shouldEmitLog && this.publicDir && serializedLogs.length > 0) {
            const tourDir = path.join(this.publicDir, 'arena', 'tournaments', id);
            fs.mkdirSync(tourDir, {recursive: true});
            if (!isMultiGame && serializedLogs.length === 1) {
              fs.writeFileSync(
                path.join(tourDir, `${opts.gameId}.log.json`),
                serializedLogs[0],
                'utf8'
              );
            } else {
              for (let idx = 0; idx < serializedLogs.length; idx++) {
                fs.writeFileSync(
                  path.join(tourDir, `${opts.gameId}-g${idx + 1}.log.json`),
                  serializedLogs[idx],
                  'utf8'
                );
              }
            }
          }
        }
      };

      for (let k = 0; k < slice.length; k++) {
        const item = slice[k];
        const at = span > 0
          ? startAt + Math.floor(((k + 1) * span) / Math.max(1, slice.length))
          : this.state.now + 1;
        this.setNow(at);

        const p1Team = samplePackedTournamentTeam(tour.format, item.p1.seed + item.cycle);
        const p2Team = samplePackedTournamentTeam(tour.format, item.p2.seed + item.cycle + 1);
        const gameId = `${idPrefix}-rr-${item.seq}`;
        const shouldEmitLog =
          writeLogs || Boolean(this.serverUrl) || k >= slice.length - 3;

        await buildAndSaveMockGame({
          gameId,
          stage: 'Round Robin',
          cycle: item.cycle,
          matchupGame: item.cycle,
          p1: {entrant: item.p1, team: p1Team},
          p2: {entrant: item.p2, team: p2Team},
          baseSeed: `10,20,${id},${item.seq}`,
          seq: item.seq,
          at,
          gameTieRate: tieRate,
          shouldEmitLog,
          table: (k % Math.max(1, tour.parallelTables)) + 1,
        });
      }

      if (!this.serverUrl) {
        this.db.recomputeTournamentStandings(id, false);
      }

      const sfRaw = getFlag(cmd, 'superfinal');
      if (sfRaw !== undefined) {
        const sfGames = sfRaw === 'true' ? 1 : Math.max(1, Number(sfRaw));
        const ranked = this.db.getTournamentEntrants(id)
          .slice()
          .sort((a, b) => (
            b.points - a.points ||
            b.sonnebornBerger - a.sonnebornBerger ||
            b.elo - a.elo ||
            a.seed - b.seed
          ));
        if (ranked.length >= 2) {
          const top1 = ranked[0];
          const top2 = ranked[1];
          for (let g = 1; g <= sfGames; g++) {
            this.setNow(this.state.now + 60);
            const p1 = g % 2 === 1 ? top1 : top2;
            const p2 = g % 2 === 1 ? top2 : top1;
            const p1Team = samplePackedTournamentTeam(tour.format, g - 1);
            const p2Team = samplePackedTournamentTeam(tour.format, g);
            const sfId = `${idPrefix}-sf${g}`;
            await buildAndSaveMockGame({
              gameId: sfId,
              stage: 'Superfinal',
              cycle: 1,
              matchupGame: g,
              p1: {entrant: p1, team: p1Team},
              p2: {entrant: p2, team: p2Team},
              baseSeed: `10,20,30,${998 + g}`,
              seq: 998 + g,
              at: this.state.now,
              gameTieRate: 0,
              shouldEmitLog: true,
              table: 1,
            });
          }
          if (!this.serverUrl) {
            this.db.recomputeTournamentStandings(id, false);
          }
        }
      }
      return;
    }

    if (sub === 'broadcast') {
      const id = cmd.positional[2];
      if (!id) throw new Error('Usage: tournament broadcast <id> [<p1> <p2> ... | --off]');
      if (hasFlag(cmd, 'off')) {
        this.state.tournamentBroadcast = undefined;
        if (this.serverUrl) {
          await this.getArenaClient().sendTournamentBroadcast(id, {off: true});
        }
        return;
      }
      const tour = this.db.getTournament(id);
      if (!tour) throw new Error(`Unknown tournament "${id}"`);
      const entrants = this.db.getTournamentEntrants(id);
      const specs = cmd.positional.slice(3);
      const pairs: Array<[
        {slug: string; name: string; version: string},
        {slug: string; name: string; version: string},
      ]> = [];

      if (specs.length >= 2) {
        for (let i = 0; i + 1 < specs.length; i += 2) {
          const v1 = this.resolveAgentVersion(specs[i]);
          const v2 = this.resolveAgentVersion(specs[i + 1]);
          pairs.push([
            {slug: v1.agentSlug, name: v1.agentName, version: v1.version},
            {slug: v2.agentSlug, name: v2.agentName, version: v2.version},
          ]);
        }
      } else if (entrants.length >= 2) {
        pairs.push([
          {
            slug: entrants[0].agentSlug,
            name: entrants[0].agentName,
            version: entrants[0].version,
          },
          {
            slug: entrants[1].agentSlug,
            name: entrants[1].agentName,
            version: entrants[1].version,
          },
        ]);
        if (entrants.length >= 4) {
          pairs.push([
            {
              slug: entrants[2].agentSlug,
              name: entrants[2].agentName,
              version: entrants[2].version,
            },
            {
              slug: entrants[3].agentSlug,
              name: entrants[3].agentName,
              version: entrants[3].version,
            },
          ]);
        }
      }
      if (!pairs.length) return;

      const cycle = Number(getFlag(cmd, 'cycle') ?? 4);
      const game = Number(getFlag(cmd, 'game') ?? cycle);
      const isDoubles = tour.format.includes('vgc') || tour.format.includes('doubles');
      const isRandom = tour.format.includes('random');
      const gen = parseFormatGen(tour.format);
      const tier = isDoubles
        ? '[Gen 9 Champions] VGC 2026 Reg M-C'
        : isRandom
          ? `[Gen ${gen}] Random Battle`
          : `[Gen ${gen}] OU`;
      const timer = arena.timerSettingsForFormat(tour.format);
      const inc = timer.addPerTurnSeconds;

      const tables: arena.BroadcastTable[] = pairs.map((pr, idx) => {
        const tableNum = idx + 1;
        const p1Team = samplePackedTournamentTeam(tour.format, idx * 2);
        const p2Team = samplePackedTournamentTeam(tour.format, idx * 2 + 1);
        const p1Mons = tournaments.parsePackedTeamSpecies(p1Team);
        const p2Mons = tournaments.parsePackedTeamSpecies(p2Team);
        const lead1 = p1Mons[0] ?? 'Incineroar';
        const lead2 = p2Mons[0] ?? 'Garchomp';
        const turnNum = idx === 0 ? 1 : 3;
        const seriesGame = tour.bestOf > 1 && idx === 0 ? 2 : 1;
        const g1Summary: arena.SeriesGameSummary | undefined = tour.bestOf > 1 && idx === 0
          ? {winnerSlot: 'p1', turns: 8}
          : undefined;
        const seriesLeftHtml = tour.bestOf > 1
          ? `Round Robin · Cycle ${cycle} · Match ${game} · ` +
            `<strong>Game ${seriesGame} / ${tour.bestOf}</strong>` +
            (g1Summary
              ? ` · <span class="muted">G1: ${escapeHtml(pr[0].name)} (8t)</span>`
              : '')
          : `Round Robin · Cycle ${cycle} · Game ${game}`;
        return {
          table: tableNum,
          label: `Table ${tableNum} · ${pr[0].name} vs ${pr[1].name}`,
          idle: false,
          gameId: `live-t${id}-c${cycle}-tb${tableNum}`,
          stage: 'Round Robin',
          cycle,
          matchupGame: game,
          ...(tour.bestOf > 1 ? {bestOf: tour.bestOf, game: seriesGame} : {}),
          ...(g1Summary !== undefined ? {summaries: [g1Summary]} : {}),
          seriesLeftHtml,
          seriesRightHtml:
            `${escapeHtml(pr[0].name)} <code class="muted">${escapeHtml(pr[0].version)}</code>` +
            ` vs ${escapeHtml(pr[1].name)} ` +
            `<code class="muted">${escapeHtml(pr[1].version)}</code>`,
          p1: {
            slug: pr[0].slug,
            name: pr[0].name,
            version: pr[0].version,
            team: p1Team,
            bankSeconds: Math.max(0, timer.startingSeconds - 32 - idx * 8),
            thinking: idx % 2 === 0,
            incrementSeconds: inc,
            pokemon: buildSampleSidePokemon('p1', p1Mons, isRandom, gen),
            info: idx === 0
              ? {win: 0.64, depth: 7, seldepth: 17, nodes: 205000, nps: 99000}
              : {win: 0.58, depth: 6, nodes: 132000, nps: 78000},
          },
          p2: {
            slug: pr[1].slug,
            name: pr[1].name,
            version: pr[1].version,
            team: p2Team,
            bankSeconds: Math.max(0, timer.startingSeconds - 46 - idx * 6),
            thinking: true,
            incrementSeconds: inc,
            pokemon: buildSampleSidePokemon('p2', p2Mons, isRandom, gen),
            ...(idx === 0 ? {info: {win: 0.41, nodes: 38900, nps: 54000}} : {}),
          },
          winHistory: idx === 0
            ? [
              {
                turn: 1, p1: 0.52, p2: 0.49,
                p1Depth: 6, p1Nodes: 112000, p2Nodes: 24100, p1Nps: 84000, p2Nps: 49000,
              },
              {
                turn: 2, p1: 0.56, p2: 0.45,
                p1Depth: 7, p1Nodes: 148000, p2Nodes: 29400, p1Nps: 91000, p2Nps: 51000,
              },
              {
                turn: 3, p1: 0.44, p2: 0.61,
                p1Depth: 8, p1Nodes: 192000, p2Nodes: 44800, p1Nps: 95000, p2Nps: 56000,
              },
              {
                turn: 4, p1: 0.58, p2: 0.47,
                p1Depth: 7, p1Nodes: 176000, p2Nodes: 35200, p1Nps: 97000, p2Nps: 53000,
              },
              {
                turn: 5, p1: 0.64, p2: 0.41,
                p1Depth: 7, p1Nodes: 205000, p2Nodes: 38900, p1Nps: 99000, p2Nps: 54000,
              },
            ]
            : [
              {turn: 1, p1: 0.51},
              {turn: 2, p1: 0.55},
              {turn: 3, p1: 0.58},
            ],
          lines: [
            `|player|p1|${pr[0].name}|1`,
            `|player|p2|${pr[1].name}|2`,
            `|gametype|${isDoubles ? 'doubles' : 'singles'}`,
            `|gen|${gen}`,
            `|tier|${tier}`,
            ...buildPreStartTeamLines(isRandom, gen, p1Mons, p2Mons),
            '|start',
            '|split|p1',
            `|switch|p1a: ${lead1}|${lead1}|260/260`,
            `|switch|p1a: ${lead1}|${lead1}|100/100`,
            '|split|p2',
            `|switch|p2a: ${lead2}|${lead2}|245/245`,
            `|switch|p2a: ${lead2}|${lead2}|100/100`,
            `|turn|${turnNum}`,
          ],
          live: true,
          updatedAt: this.state.now,
        };
      });

      const normalized = arena.normalizeLiveBroadcast(
        {
          tournamentId: id,
          updatedAt: this.state.now,
          tables,
          seriesLeftHtml: tables[0].seriesLeftHtml ?? '',
          seriesRightHtml: tables[0].seriesRightHtml ?? '',
          p1: tables[0].p1!,
          p2: tables[0].p2!,
          lines: tables[0].lines ?? [],
          live: true,
        },
        this.state.now
      );
      this.state.tournamentBroadcast = normalized;
      if (this.serverUrl) {
        const client = this.getArenaClient();
        for (const t of tables) {
          await client.sendTournamentBroadcast(id, {
            table: t.table,
            mode: 'load',
            label: t.label,
            gameId: t.gameId,
            stage: t.stage,
            cycle: t.cycle,
            matchupGame: t.matchupGame,
            game: t.game,
            bestOf: t.bestOf,
            summaries: t.summaries,
            seriesLeftHtml: t.seriesLeftHtml,
            seriesRightHtml: t.seriesRightHtml,
            p1: t.p1,
            p2: t.p2,
            lines: t.lines,
            live: t.live,
          });
        }
      }
      return;
    }

    if (sub === 'complete') {
      const id = cmd.positional[2];
      if (!id) throw new Error('Usage: tournament complete <id> [--archive]');
      this.db.setTournamentStatus(id, 'completed', this.state.now);
      if (this.state.tournamentBroadcast?.tournamentId === id) {
        this.state.tournamentBroadcast = undefined;
      }
      if (this.serverUrl) {
        await this.getArenaClient().sendTournamentBroadcast(id, {off: true});
      }
      if (this.publicDir) {
        syncStaticLiveBanner(this.publicDir, this.db.getRunningTournament());
      }
      if (hasFlag(cmd, 'archive') && this.publicDir) {
        const archiveBytes = zlib.zstdCompressSync(Buffer.alloc(1024));
        writeFileAtomic(
          path.join(this.publicDir, 'arena', 'tournaments', id, `${id}-replays.tar.zst`),
          archiveBytes
        );
      }
      return;
    }

    throw new Error(`Unknown tournament subcommand "${String(sub)}"`);
  }

  private ensureWikiRepo() {
    if (!this.wikiDir) return;
    fs.mkdirSync(this.wikiDir, {recursive: true});
    if (!fs.existsSync(path.join(this.wikiDir, '.git'))) {
      execFileSync('git', ['init', '-b', 'main'], {cwd: this.wikiDir});
      execFileSync('git', ['config', 'user.name', 'pkmn.ai'], {cwd: this.wikiDir});
      execFileSync('git', ['config', 'user.email', 'wiki@pkmn.ai'], {cwd: this.wikiDir});
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], {cwd: this.wikiDir});
    }
  }

  private async cmdWiki(cmd: Command) {
    const slug = cmd.positional[1];
    if (!slug) throw new Error('Usage: wiki <slug> (--content <djot> | --file <path>) [options]');
    const by = getFlag(cmd, 'by') ?? 'scheibo';
    const message = getFlag(cmd, 'message') ?? `Update ${slug}`;
    const visibility = getFlag(cmd, 'visibility') as wiki.PageVisibility | undefined;
    const fileFlag = getFlag(cmd, 'file');
    const contentFlag = getFlag(cmd, 'content');
    if (contentFlag === undefined && !fileFlag) {
      throw new Error(`wiki "${slug}" requires --content or --file`);
    }
    const rawBody = fileFlag ? fs.readFileSync(fileFlag, 'utf8') : contentFlag!;

    const via = getFlag(cmd, 'via') ?? 'git';
    if (via === 'http' && this.serverUrl) {
      const cookie = await this.getDeveloperCookie(by);
      const form = new URLSearchParams({
        action: 'save',
        content: rawBody,
        message,
        ...(visibility ? {visibility} : {}),
      });
      const res = await fetch(`${this.serverUrl}/wiki/${wiki.encodeSlug(slug)}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie,
        },
        body: form.toString(),
        redirect: 'manual',
      });
      if (res.status >= 400) {
        throw new Error(`POST /wiki/${slug} failed (${res.status})`);
      }
      return;
    }

    const wikiCheck = new wiki.Wiki({
      wikiDir: this.wikiDir,
      projectsFile: this.projectsFile,
      db: this.db,
      push: false,
    });
    const canonical = wikiCheck.resolveSlug(slug);
    if (!wiki.isValidSlug(canonical)) {
      throw new Error(`Invalid wiki slug "${slug}"`);
    }
    if (!wikiCheck.isDeveloper(by)) {
      throw new Error(`GitHub account "${by}" is not a registered developer`);
    }
    if (!wikiCheck.canEdit(by, canonical)) {
      throw new Error(
        `GitHub account "${by}" is not authorized to edit project wiki page "${canonical}"`
      );
    }

    if (!this.wikiDir) return;
    this.ensureWikiRepo();
    const effectiveVisibility = wikiCheck.isProjectPage(canonical)
      ? (visibility ?? wikiCheck.getPageVisibility(canonical))
      : undefined;
    const body = wiki.serializePageContent(rawBody, effectiveVisibility);
    const filename = `${canonical}.dj`;
    const filePath = path.join(this.wikiDir, filename);
    fs.mkdirSync(path.dirname(filePath), {recursive: true});
    fs.writeFileSync(filePath, body, 'utf8');
    const isoDate = new Date(this.state.now * 1000).toISOString();
    const env = {
      ...process.env,
      GIT_AUTHOR_DATE: isoDate,
      GIT_COMMITTER_DATE: isoDate,
    };
    execFileSync('git', ['add', filename], {cwd: this.wikiDir, env});
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd: this.wikiDir,
      encoding: 'utf8',
    }).trim();
    if (status) {
      execFileSync(
        'git',
        ['commit', `--author=${by} <${by}@users.noreply.github.com>`, '-m', message],
        {cwd: this.wikiDir, env}
      );
    }
  }

  cmdRender(): arena.LiveDocument {
    const liveDoc = this.buildLiveDocument();
    if (this.publicDir) {
      renderViewerPage(this.publicDir);
      syncStaticLiveBanner(this.publicDir, this.db.getRunningTournament());
    }
    return liveDoc;
  }

  private sampleDecisionMillis(baseMillis: number): number {
    if (baseMillis <= 0) return 0;
    const minFactor = 1 - LIVE_DECISION_JITTER_RATIO;
    const factor = minFactor + this.nextFloat() * (2 * LIVE_DECISION_JITTER_RATIO);
    return Math.round(baseMillis * factor);
  }

  private async emitLiveHeartbeat(liveMatch: arena.LiveMatch, persist = false) {
    this.state.liveMatch = liveMatch;
    this.state.liveStale = false;
    if (this.serverUrl) {
      await this.getArenaClient().sendHeartbeat(liveMatch);
    }
    if (persist) this.saveState();
  }

  private buildActiveLiveGame(opts: {
    sim: Omit<ActiveLiveSim, 'current'>;
    game: number;
    outcome: ratings.GameOutcome;
    endReason: string;
    totalTurns: number;
  }): LiveGameSim {
    const {sim: matchSim, game, outcome, endReason, totalTurns} = opts;
    const {ladder} = matchSim;
    const swapped = ladder.team !== 'byot' && game === 2;
    const isDoubles = ladder.format.toLowerCase().includes('vgc') ||
      ladder.format.toLowerCase().includes('doubles');
    const isRandom = ladder.format.toLowerCase().includes('random') || ladder.team === 'random';
    const gen = parseFormatGen(ladder.format);
    const hasPreview = formatHasTeamPreview(ladder.format);
    const isPublicLive = arena.isLadderPublic(ladder);
    const battleSize = isDoubles ? 4 : 6;
    const activeCount = isDoubles ? 2 : 1;
    const timer = arena.timerSettingsForFormat(ladder.format);

    const seat1Name = swapped ? matchSim.p2.name : matchSim.p1.name;
    const seat2Name = swapped ? matchSim.p1.name : matchSim.p2.name;
    const seat1Outcome: ratings.GameOutcome = swapped
      ? (outcome === 'W' ? 'L' : outcome === 'L' ? 'W' : 'T')
      : outcome;

    const seat1Mons = buildSimMons(ladder.format, matchSim.p1.teamPacked, battleSize, activeCount);
    const seat2Mons = buildSimMons(ladder.format, matchSim.p2.teamPacked, battleSize, activeCount);

    let seat1KoCount: number;
    let seat2KoCount: number;
    let seat1EndsFinal = false;
    let seat2EndsFinal = false;
    if (seat1Outcome === 'T') {
      const s1Alive = 1 + this.nextInt(Math.min(2, battleSize));
      const s2Alive = 1 + this.nextInt(Math.min(2, battleSize));
      seat1KoCount = battleSize - s1Alive;
      seat2KoCount = battleSize - s2Alive;
    } else if (seat1Outcome === 'W') {
      const winnerAlive = 1 + this.nextInt(Math.min(4, battleSize));
      seat1KoCount = battleSize - winnerAlive;
      seat2KoCount = battleSize;
      seat2EndsFinal = true;
    } else {
      const winnerAlive = 1 + this.nextInt(Math.min(4, battleSize));
      seat1KoCount = battleSize;
      seat2KoCount = battleSize - winnerAlive;
      seat1EndsFinal = true;
    }

    const seat1KoTurns = scheduleKoTurns(seat1KoCount, totalTurns, seat1EndsFinal, this.nextInt);
    const seat2KoTurns = scheduleKoTurns(seat2KoCount, totalTurns, seat2EndsFinal, this.nextInt);
    const fullWinHistory = buildMockGameWinHistory({
      format: ladder.format,
      turns: totalTurns,
      outcome,
      endReason,
      salt: matchSim.matchSeq * 3 + (game - 1),
      coarse: !isPublicLive,
      p1Slug: matchSim.p1.slug,
      p2Slug: matchSim.p2.slug,
    });

    const cpuDelta = ((matchSim.matchSeq % 3) - 1) * 0.1;
    const p1Cpu = Math.max(
      0.1,
      Math.round((matchSim.p1.cpuCores + (game % 2 === 1 ? cpuDelta : -cpuDelta)) * 10) / 10
    );
    const p2Cpu = Math.max(
      0.1,
      Math.round((matchSim.p2.cpuCores + (game % 2 === 1 ? -cpuDelta : cpuDelta)) * 10) / 10
    );
    const p1Gpu = matchSim.p1.gpuPercent !== undefined
      ? Math.max(
        1,
        Math.min(
          100,
          Math.round((matchSim.p1.gpuPercent + (game % 2 === 1 ? 1.5 : -1.5)) * 10) / 10
        )
      )
      : undefined;
    const p2Gpu = matchSim.p2.gpuPercent !== undefined
      ? Math.max(
        1,
        Math.min(
          100,
          Math.round((matchSim.p2.gpuPercent + (game % 2 === 1 ? -1.5 : 1.5)) * 10) / 10
        )
      )
      : undefined;

    const isPersistentReuse = ladder.team === 'byot' && game > 1;
    const initialPhase: arena.LivePhase = isPersistentReuse
      ? (hasPreview ? 'preview' : 'battle')
      : 'init';
    const liveGame: LiveGameSim = {
      game,
      swapped,
      includesInit: !isPersistentReuse,
      format: ladder.format,
      isDoubles,
      isRandom,
      gen,
      hasPreview,
      isPublicLive,
      outcome,
      endReason,
      totalTurns,
      phase: initialPhase,
      turn: initialPhase === 'battle' ? 1 : 0,
      stepInTurn: 0,
      resolvedTurn: -1,
      finished: false,
      durationMillis: 0,
      seats: {
        p1: {name: seat1Name, mons: seat1Mons, koTurns: seat1KoTurns},
        p2: {name: seat2Name, mons: seat2Mons, koTurns: seat2KoTurns},
      },
      lines: [],
      p1Lines: [],
      p2Lines: [],
      extractedLineCount: 0,
      fullWinHistory,
      p1: {
        bankSeconds: timer.startingSeconds,
        initMillis: 0,
        lastTurnMillis: 0,
        totalTurnMillis: 0,
        turnCount: 0,
        ram: isPersistentReuse ? matchSim.p1.ram : 64,
        targetRam: matchSim.p1.ram,
        cpuCores: p1Cpu,
        ...(p1Gpu !== undefined ? {gpuPercent: p1Gpu} : {}),
        ...(!swapped
          ? (matchSim.p1.teamLabel !== undefined ? {teamLabel: matchSim.p1.teamLabel} : {})
          : (matchSim.p2.teamLabel !== undefined ? {teamLabel: matchSim.p2.teamLabel} : {})),
      },
      p2: {
        bankSeconds: timer.startingSeconds,
        initMillis: 0,
        lastTurnMillis: 0,
        totalTurnMillis: 0,
        turnCount: 0,
        ram: isPersistentReuse ? matchSim.p2.ram : 64,
        targetRam: matchSim.p2.ram,
        cpuCores: p2Cpu,
        ...(p2Gpu !== undefined ? {gpuPercent: p2Gpu} : {}),
        ...(!swapped
          ? (matchSim.p2.teamLabel !== undefined ? {teamLabel: matchSim.p2.teamLabel} : {})
          : (matchSim.p1.teamLabel !== undefined ? {teamLabel: matchSim.p1.teamLabel} : {})),
      },
    };
    if (isPersistentReuse) {
      liveGame.lines.push(...buildSimLogPreamble(liveGame));
      if (!hasPreview) {
        liveGame.lines.push(...buildSimLogStartLines(liveGame));
      }
    }
    return liveGame;
  }

  private startActiveLiveSim(
    ladder: db.LadderRow,
    e1: db.LeaderboardEntryView,
    e2: db.LeaderboardEntryView,
    pick?: ratings.MatchPickBreakdown
  ): ActiveLiveSim {
    const matchSeq = this.state.matchSeq + 1;
    const prefix = ladder.slot === 'vgc' ? 'vgc' : ladder.format;
    const matchId = `${prefix}-${String(matchSeq).padStart(7, '0')}`;

    let t1Packed = samplePackedTournamentTeam(ladder.format, matchSeq);
    let t2Packed = samplePackedTournamentTeam(ladder.format, matchSeq + 1);
    let p1TeamLabel: string | undefined;
    let p2TeamLabel: string | undefined;
    if (ladder.team === 'pools') {
      const pool = this.buildPoolForLadder(ladder);
      const sampled = teams.samplePoolsPair(
        pool,
        e1.agentId,
        e2.agentId,
        this.nextInt,
        ladder.min
      );
      t1Packed = sampled.t1Packed;
      t2Packed = sampled.t2Packed;
      p1TeamLabel = sampled.t1Label;
      p2TeamLabel = sampled.t2Label;
    }

    const tieRate = ladder.team === 'harvested' ? 0.025 : 0;
    const rating1 = this.getExpectedRating(e1.versionId, e1.agentSlug, ladder.id);
    const rating2 = this.getExpectedRating(e2.versionId, e2.agentSlug, ladder.id);
    const bias = this.getMatchupBiasElo(
      {versionId: e1.versionId, slug: e1.agentSlug},
      {versionId: e2.versionId, slug: e2.agentSlug, version: e2.version}
    );
    const plannedGames: Array<{
      outcome: ratings.GameOutcome;
      endReason: string;
      totalTurns: number;
    }> = [];
    if (ladder.team === 'byot') {
      let p1Score = 0;
      let p2Score = 0;
      for (let g = 1; g <= ladder.bestOf; g++) {
        const outcome = this.sampleDavidsonSingleGame(rating1, rating2, bias, tieRate);
        plannedGames.push({
          outcome,
          endReason: outcome === 'T' ? 'tie-100-turns' : 'win',
          totalTurns: sampleRealisticGameTurns(ladder.format, outcome, this.nextInt),
        });
        if (outcome === 'W') {
          p1Score += 1;
        } else if (outcome === 'L') {
          p2Score += 1;
        } else {
          p1Score += 0.5;
          p2Score += 0.5;
        }
        if (p1Score > ladder.bestOf / 2 || p2Score > ladder.bestOf / 2) break;
      }
    } else {
      for (let g = 1; g <= 2; g++) {
        const outcome = this.sampleDavidsonSingleGame(rating1, rating2, bias, tieRate);
        plannedGames.push({
          outcome,
          endReason: outcome === 'T' ? 'tie-100-turns' : 'win',
          totalTurns: sampleRealisticGameTurns(ladder.format, outcome, this.nextInt),
        });
      }
    }

    const gpuPercentFor = (slug: string, versionId: number): number | undefined => {
      if (slug !== '0-error' && slug !== 'metamon' && slug !== 'pokechamp' && slug !== 'magpie') {
        return undefined;
      }
      return Math.round((68 + ((versionId * 11) % 28)) * 10) / 10;
    };

    const base: Omit<ActiveLiveSim, 'current'> = {
      ladder,
      matchSeq,
      matchId,
      startedAt: this.state.now,
      ...(pick ? {pick} : {}),
      p1: {
        versionId: e1.versionId,
        agentId: e1.agentId,
        slug: e1.agentSlug,
        name: e1.agentName,
        version: e1.version,
        ram: 720 + ((e1.versionId * 47) % 980),
        cpuCores: Math.round((1.6 + ((e1.versionId * 13) % 46) / 10) * 10) / 10,
        gpuPercent: gpuPercentFor(e1.agentSlug, e1.versionId),
        teamPacked: t1Packed,
        ...(p1TeamLabel !== undefined ? {teamLabel: p1TeamLabel} : {}),
      },
      p2: {
        versionId: e2.versionId,
        agentId: e2.agentId,
        slug: e2.agentSlug,
        name: e2.agentName,
        version: e2.version,
        ram: 720 + ((e2.versionId * 53) % 980),
        cpuCores: Math.round((1.6 + ((e2.versionId * 17) % 46) / 10) * 10) / 10,
        gpuPercent: gpuPercentFor(e2.agentSlug, e2.versionId),
        teamPacked: t2Packed,
        ...(p2TeamLabel !== undefined ? {teamLabel: p2TeamLabel} : {}),
      },
      plannedGames,
      summaries: [],
      completedGames: [],
    };

    const current = this.buildActiveLiveGame({
      sim: base,
      game: 1,
      ...plannedGames[0],
    });
    return {...base, current};
  }

  private buildActiveLiveHeartbeat(
    matchSim: ActiveLiveSim,
    activeSlot?: 'p1' | 'p2'
  ): arena.LiveMatch {
    const {ladder, current: game} = matchSim;
    const timer = arena.timerSettingsForFormat(ladder.format);
    const inc = timer.addPerTurnSeconds;
    const activePlayer = activeSlot === 'p2' ? game.p2 : game.p1;
    const turnBudgetSeconds = game.phase === 'init'
      ? READY_GRACE_SECONDS
      : game.phase === 'preview'
        ? (timer.timeoutAutoChoose
          ? timer.maxFirstTurnSeconds
          : Math.min(timer.maxFirstTurnSeconds, Math.round(activePlayer.bankSeconds)))
        : Math.min(timer.maxPerTurnSeconds, Math.round(activePlayer.bankSeconds));

    const visibleWinHistory = game.resolvedTurn >= 0 && game.fullWinHistory
      ? game.fullWinHistory.filter(pt => pt.turn <= game.resolvedTurn)
      : undefined;
    const latestPt = visibleWinHistory && visibleWinHistory.length > 0
      ? visibleWinHistory[visibleWinHistory.length - 1]
      : undefined;
    const p1LiveInfo: arena.PublicAgentInfo | undefined = latestPt?.p1 !== undefined
      ? {
        win: latestPt.p1,
        ...(game.isPublicLive && latestPt.p1Depth !== undefined ? {depth: latestPt.p1Depth} : {}),
        ...(game.isPublicLive && latestPt.p1Nodes !== undefined ? {nodes: latestPt.p1Nodes} : {}),
        ...(game.isPublicLive && latestPt.p1Nps !== undefined ? {nps: latestPt.p1Nps} : {}),
      }
      : undefined;
    const p2LiveInfo: arena.PublicAgentInfo | undefined = latestPt?.p2 !== undefined
      ? {
        win: latestPt.p2,
        ...(game.isPublicLive && latestPt.p2Depth !== undefined ? {depth: latestPt.p2Depth} : {}),
        ...(game.isPublicLive && latestPt.p2Nodes !== undefined ? {nodes: latestPt.p2Nodes} : {}),
        ...(game.isPublicLive && latestPt.p2Nps !== undefined ? {nps: latestPt.p2Nps} : {}),
      }
      : undefined;

    const inPreBattle = game.phase === 'init' || game.phase === 'preview';
    const matchP1Mons = game.swapped ? game.seats.p2.mons : game.seats.p1.mons;
    const matchP2Mons = game.swapped ? game.seats.p1.mons : game.seats.p2.mons;
    const p1Mean = game.p1.turnCount > 0
      ? Math.round(game.p1.totalTurnMillis / game.p1.turnCount)
      : 0;
    const p2Mean = game.p2.turnCount > 0
      ? Math.round(game.p2.totalTurnMillis / game.p2.turnCount)
      : 0;

    let viewer: arena.LiveViewerState | undefined;
    if (game.isPublicLive && game.lines.length > 0) {
      if (game.lines.length > game.extractedLineCount) {
        const delta = arena.extractPerspectiveLogs(game.lines.slice(game.extractedLineCount));
        game.p1Lines.push(...delta.p1Lines);
        game.p2Lines.push(...delta.p2Lines);
        game.extractedLineCount = game.lines.length;
      }
      viewer = {
        lines: [...game.lines],
        p1: {
          lines: [...game.p1Lines],
          pokemon: simMonsToViewerPokemon(
            'p1',
            game.seats.p1.mons,
            game.isRandom,
            game.isDoubles,
            game.gen
          ),
        },
        p2: {
          lines: [...game.p2Lines],
          pokemon: simMonsToViewerPokemon(
            'p2',
            game.seats.p2.mons,
            game.isRandom,
            game.isDoubles,
            game.gen
          ),
        },
      };
    }

    this.state.heartbeatSeq++;
    return {
      heartbeatSeq: this.state.heartbeatSeq,
      matchId: matchSim.matchId,
      ladderId: ladder.id,
      slot: ladder.slot,
      format: ladder.format,
      game: game.game,
      ...(ladder.team === 'byot' ? {bestOf: ladder.bestOf, swapped: false} : {}),
      phase: game.phase,
      turn: game.turn,
      ...(activeSlot ? {activeSlot} : {}),
      ...(matchSim.pick ? {pick: matchSim.pick} : {}),
      startedAt: matchSim.startedAt,
      turnStartedAt: this.state.now,
      turnBudgetSeconds,
      incrementSeconds: inc,
      ...(!game.isPublicLive ? {coarseTelemetry: true} : {}),
      ...(visibleWinHistory && visibleWinHistory.length > 0
        ? {winHistory: visibleWinHistory}
        : {}),
      ...(matchSim.summaries.length > 0 ? {summaries: [...matchSim.summaries]} : {}),
      ...(viewer ? {viewer} : {}),
      p1: {
        slug: matchSim.p1.slug,
        name: matchSim.p1.name,
        version: matchSim.p1.version,
        bankSeconds: Math.max(0, Math.round(game.p1.bankSeconds)),
        ...(game.includesInit ? {initMillis: game.p1.initMillis} : {}),
        ...(game.p1.teamPreviewMillis !== undefined
          ? {teamPreviewMillis: game.p1.teamPreviewMillis}
          : {}),
        lastTurnMillis: game.p1.lastTurnMillis,
        meanTurnMillis: p1Mean,
        ram: game.p1.ram,
        cpuCores: game.p1.cpuCores,
        ...(game.p1.gpuPercent !== undefined ? {gpuPercent: game.p1.gpuPercent} : {}),
        ...(game.p1.teamLabel !== undefined ? {team: game.p1.teamLabel} : {}),
        ...(!game.isPublicLive
          ? {pokemon: simMonsToHealth(matchP1Mons, ladder.format, inPreBattle, game.finished)}
          : {}),
        ...(p1LiveInfo ? {info: p1LiveInfo} : {}),
      },
      p2: {
        slug: matchSim.p2.slug,
        name: matchSim.p2.name,
        version: matchSim.p2.version,
        bankSeconds: Math.max(0, Math.round(game.p2.bankSeconds)),
        ...(game.includesInit ? {initMillis: game.p2.initMillis} : {}),
        ...(game.p2.teamPreviewMillis !== undefined
          ? {teamPreviewMillis: game.p2.teamPreviewMillis}
          : {}),
        lastTurnMillis: game.p2.lastTurnMillis,
        meanTurnMillis: p2Mean,
        ram: game.p2.ram,
        cpuCores: game.p2.cpuCores,
        ...(game.p2.gpuPercent !== undefined ? {gpuPercent: game.p2.gpuPercent} : {}),
        ...(game.p2.teamLabel !== undefined ? {team: game.p2.teamLabel} : {}),
        ...(!game.isPublicLive
          ? {pokemon: simMonsToHealth(matchP2Mons, ladder.format, inPreBattle, game.finished)}
          : {}),
        ...(p2LiveInfo ? {info: p2LiveInfo} : {}),
      },
    };
  }

  private snapshotCompletedSimGame(game: LiveGameSim): CompletedSimGame {
    const matchP1Mons = game.swapped ? game.seats.p2.mons : game.seats.p1.mons;
    const matchP2Mons = game.swapped ? game.seats.p1.mons : game.seats.p2.mons;
    return {
      gameNumber: game.game,
      includesInit: game.includesInit,
      outcome: game.outcome,
      turns: game.totalTurns,
      endReason: game.endReason,
      durationMillis: Math.max(1, game.durationMillis),
      p1: {...game.p1},
      p2: {...game.p2},
      p1Pokemon: simMonsToHealth(matchP1Mons, game.format, false, true),
      p2Pokemon: simMonsToHealth(matchP2Mons, game.format, false, true),
      ...(game.fullWinHistory ? {winHistory: game.fullWinHistory} : {}),
      ...(game.lines.length > 0 ? {log: `${game.lines.join('\n')}\n`} : {}),
    };
  }

  private buildCompletedGameSummary(gm: CompletedSimGame): arena.LiveGameSummary {
    const winnerSlot: 'p1' | 'p2' | undefined =
      gm.outcome === 'W' ? 'p1' : gm.outcome === 'L' ? 'p2' : undefined;
    const p1Mean = gm.p1.turnCount > 0
      ? Math.round(gm.p1.totalTurnMillis / gm.p1.turnCount)
      : 0;
    const p2Mean = gm.p2.turnCount > 0
      ? Math.round(gm.p2.totalTurnMillis / gm.p2.turnCount)
      : 0;
    return {
      ...(winnerSlot ? {winnerSlot} : {}),
      turns: gm.turns,
      endReason: gm.endReason,
      p1: {
        bankSeconds: Math.max(0, Math.round(gm.p1.bankSeconds)),
        ...(gm.includesInit ? {initMillis: gm.p1.initMillis} : {}),
        ...(gm.p1.teamPreviewMillis !== undefined
          ? {teamPreviewMillis: gm.p1.teamPreviewMillis}
          : {}),
        meanTurnMillis: p1Mean,
        ram: gm.p1.ram,
        cpuCores: gm.p1.cpuCores,
        ...(gm.p1.gpuPercent !== undefined ? {gpuPercent: gm.p1.gpuPercent} : {}),
        ...(gm.p1.teamLabel !== undefined ? {team: gm.p1.teamLabel} : {}),
        pokemon: gm.p1Pokemon,
      },
      p2: {
        bankSeconds: Math.max(0, Math.round(gm.p2.bankSeconds)),
        ...(gm.includesInit ? {initMillis: gm.p2.initMillis} : {}),
        ...(gm.p2.teamPreviewMillis !== undefined
          ? {teamPreviewMillis: gm.p2.teamPreviewMillis}
          : {}),
        meanTurnMillis: p2Mean,
        ram: gm.p2.ram,
        cpuCores: gm.p2.cpuCores,
        ...(gm.p2.gpuPercent !== undefined ? {gpuPercent: gm.p2.gpuPercent} : {}),
        ...(gm.p2.teamLabel !== undefined ? {team: gm.p2.teamLabel} : {}),
        pokemon: gm.p2Pokemon,
      },
    };
  }

  private async completeActiveLiveMatch(matchSim: ActiveLiveSim) {
    const {ladder, p1, p2, completedGames} = matchSim;
    this.state.matchSeq = Math.max(this.state.matchSeq + 1, matchSim.matchSeq);
    this.state.lastMatchNumberByLadder[ladder.id] = this.state.matchSeq;
    const isByotSeries = ladder.team === 'byot';
    const category = isByotSeries
      ? completedGames.map(g => g.outcome).join('')
      : normalizeMatchCategory(completedGames[0].outcome, completedGames[1].outcome);
    const completedAt = Math.max(matchSim.startedAt + 1, this.state.now);
    const shouldEmitLogs =
      ladder.team === 'random' || ladder.team === 'pools' || ladder.team === 'byot';
    const baseSeed = `100,200,300,${matchSim.matchSeq}`;

    const games: db.MatchGameInput[] = completedGames.map(g => ({
      gameNumber: g.gameNumber,
      seed: isByotSeries && g.gameNumber > 1 ? `${baseSeed}:g${g.gameNumber}` : baseSeed,
      outcome: g.outcome,
      turns: g.turns,
      endReason: g.endReason,
      durationMillis: g.durationMillis,
      p1: {
        peakRam: g.p1.ram,
        bankSeconds: Math.max(0, Math.round(g.p1.bankSeconds)),
        initMillis: isByotSeries && g.gameNumber > 1 ? 0 : g.p1.initMillis,
        ...(g.p1.teamPreviewMillis !== undefined
          ? {teamPreviewMillis: g.p1.teamPreviewMillis}
          : {}),
        meanTurnMillis: g.p1.turnCount > 0
          ? Math.round(g.p1.totalTurnMillis / g.p1.turnCount)
          : LIVE_DECISION_INTERVAL_MILLIS,
        cpuCores: g.p1.cpuCores,
        ...(g.p1.gpuPercent !== undefined ? {gpuPercent: g.p1.gpuPercent} : {}),
        pokemon: g.p1Pokemon,
      },
      p2: {
        peakRam: g.p2.ram,
        bankSeconds: Math.max(0, Math.round(g.p2.bankSeconds)),
        initMillis: isByotSeries && g.gameNumber > 1 ? 0 : g.p2.initMillis,
        ...(g.p2.teamPreviewMillis !== undefined
          ? {teamPreviewMillis: g.p2.teamPreviewMillis}
          : {}),
        meanTurnMillis: g.p2.turnCount > 0
          ? Math.round(g.p2.totalTurnMillis / g.p2.turnCount)
          : LIVE_DECISION_INTERVAL_MILLIS,
        cpuCores: g.p2.cpuCores,
        ...(g.p2.gpuPercent !== undefined ? {gpuPercent: g.p2.gpuPercent} : {}),
        pokemon: g.p2Pokemon,
      },
      ...(g.winHistory ? {winHistory: g.winHistory} : {}),
    }));

    const matchPayload: db.CompletedMatchPayload = {
      id: matchSim.matchId,
      ladderId: ladder.id,
      p1VersionId: p1.versionId,
      p2VersionId: p2.versionId,
      seed: baseSeed,
      ...(p1.teamLabel !== undefined ? {p1TeamLabel: p1.teamLabel} : {}),
      ...(p2.teamLabel !== undefined ? {p2TeamLabel: p2.teamLabel} : {}),
      ...(isByotSeries ? {outcome: scoreFromCategory(category).outcome} : {}),
      category,
      games,
      startedAt: matchSim.startedAt,
      completedAt,
    };

    await this.commitCompletedMatch({
      ladder,
      matchPayload,
      logs: shouldEmitLogs ? completedGames.map(g => g.log ?? '') : undefined,
      shouldEmitLogs,
    });
    this.log(
      `[mock] match complete ${ladder.slot} ${matchSim.matchId} ` +
      `${p1.slug}@${p1.version} vs ${p2.slug}@${p2.version} ` +
      `(${category}, ${completedGames.map(g => `${g.turns}t`).join('/')})`
    );
  }

  private async cmdSimulate(cmd: Command) {
    const stepsArg = cmd.positional[1] !== undefined ? Number(cmd.positional[1]) : undefined;
    const intervalFlag = getFlag(cmd, 'interval');
    const intervalMillis = intervalFlag !== undefined
      ? Number(intervalFlag)
      : LIVE_DECISION_INTERVAL_MILLIS;
    if (!Number.isFinite(intervalMillis) || intervalMillis < 0) {
      throw new Error(`Invalid simulate --interval "${String(intervalFlag)}"`);
    }
    const matchesFlag = getFlag(cmd, 'matches');
    const maxMatches = matchesFlag !== undefined ? Number(matchesFlag) : Number.POSITIVE_INFINITY;
    if (matchesFlag !== undefined && (!Number.isFinite(maxMatches) || maxMatches < 0)) {
      throw new Error(`Invalid simulate --matches "${matchesFlag}"`);
    }
    const ladderFlag = getFlag(cmd, 'ladder');
    const overFlag = getFlag(cmd, 'over');
    const isBounded = stepsArg !== undefined;
    const totalSteps = stepsArg ?? Number.POSITIVE_INFINITY;
    const stepTimeAdvance = overFlag && stepsArg !== undefined && stepsArg > 0
      ? Math.max(1, Math.floor(parseDurationSeconds(overFlag) / stepsArg))
      : 30;

    let activeSleepCancel: (() => void) | undefined;
    const loopState = {running: true};
    const stop = () => {
      loopState.running = false;
      activeSleepCancel?.();
    };
    const sleepMillis = async (millis: number) => {
      if (!loopState.running) return;
      if (this.customSleep) {
        await this.customSleep(millis);
        return;
      }
      if (millis <= 0) return;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          activeSleepCancel = undefined;
          resolve();
        }, millis);
        activeSleepCancel = () => {
          clearTimeout(timer);
          activeSleepCancel = undefined;
          resolve();
        };
      });
    };
    if (!isBounded) {
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    }

    let activeLive: ActiveLiveSim | undefined;
    let completedLiveMatches = 0;

    const runGenerated = async (commandLine: string) => {
      this.log(`[mock] ${commandLine}`);
      await this.execLine(commandLine);
    };

    const tryRunOrganicEvent = async (allowPlayFallback: boolean): Promise<boolean> => {
      const roll = this.nextFloat();
      const allAgents = this.db.getAllActiveAgents();
      const runningTour = this.db.getRunningTournament();

      if (roll < 0.04 && allAgents.length < 24) {
        const existingSlugs = new Set(allAgents.map(a => a.slug));
        const candidateName = ORGANIC_AGENT_POOL.find(
          n => !existingSlugs.has(slugify(n).toLowerCase())
        );
        if (candidateName) {
          const slug = slugify(candidateName).toLowerCase();
          const baseElo = 1380 + this.nextInt(320);
          await runGenerated(`register "${candidateName}" --logo auto`);
          const openSlots = this.db.getActiveLadders().map(l => l.slot);
          if (openSlots.length > 0) {
            const picked = openSlots[this.nextInt(openSlots.length)];
            await runGenerated(`submit ${slug} 0.1.0 ${picked}=${baseElo}`);
          }
        }
        return true;
      }
      if (roll < 0.11) {
        const activeLadders = this.db.getActiveLadders();
        if (activeLadders.length > 0) {
          const activeById = new Map(activeLadders.map(l => [l.id, l]));
          const eligible = allAgents
            .map(a => ({
              agent: a,
              ladders: this.db.computeAgentLadderStatuses(a.id, this.state.now)
                .filter(s => s.canSubmit && activeById.has(s.ladderId))
                .map(s => activeById.get(s.ladderId)!),
            }))
            .filter(item => item.ladders.length > 0);
          if (eligible.length > 0) {
            const {agent: chosen, ladders: chosenLadders} =
              eligible[this.nextInt(eligible.length)];
            const nextVer = this.nextAutoVersion(chosen.id);
            const targetLadder = chosenLadders[this.nextInt(chosenLadders.length)];
            const prevElo = this.getExpectedRating(0, chosen.slug, targetLadder.id);
            const nextElo = Math.max(1250, Math.min(1850, prevElo - 10 + this.nextInt(35)));
            await runGenerated(
              `submit ${chosen.slug} ${nextVer} ${targetLadder.slot}=${nextElo}`
            );
          }
          return true;
        }
        if (allowPlayFallback) {
          await runGenerated('play 1');
          return true;
        }
        return false;
      }
      if (roll < 0.20 && runningTour) {
        await runGenerated(`tournament play ${runningTour.id} --games 1`);
        await runGenerated(`tournament broadcast ${runningTour.id}`);
        return true;
      }
      return false;
    };

    try {
      for (
        let step = 0;
        loopState.running && step < totalSteps && completedLiveMatches < maxMatches;
        step++
      ) {
        if (isBounded) {
          this.setNow(this.state.now + stepTimeAdvance);
        } else {
          this.setNow(Math.floor(Date.now() / 1000));
        }

        if (!activeLive) {
          const pendingCount = this.serverUrl
            ? (await this.getArenaClient().getPendingSubmissions()).submissions.length
            : this.db.getPendingSubmissions().length;

          if (pendingCount > 0) {
            await runGenerated('smoke all --pass');
            if (!this.serverUrl && this.publicDir) await runGenerated('render');
            if (!isBounded && loopState.running) {
              await sleepMillis(this.sampleDecisionMillis(intervalMillis));
            }
            continue;
          }
        }

        if (!isBounded && !activeLive) {
          const skipOrganic = ladderFlag !== undefined || matchesFlag !== undefined;
          if (!skipOrganic && await tryRunOrganicEvent(false)) {
            if (!this.serverUrl && this.publicDir) await runGenerated('render');
            if (loopState.running) await sleepMillis(this.sampleDecisionMillis(intervalMillis));
            continue;
          }

          const selected = this.selectScheduledCandidate(
            ladderFlag ? this.resolveLadders(ladderFlag) : undefined
          );
          if (selected) {
            const e1 = selected.entries[selected.choice.agentI];
            const e2 = selected.entries[selected.choice.agentJ];
            if (e1.versionId !== e2.versionId) {
              activeLive = this.startActiveLiveSim(
                selected.ladder,
                e1,
                e2,
                selected.choice.breakdown
              );
            }
          }
          if (!activeLive) {
            if (loopState.running) await sleepMillis(this.sampleDecisionMillis(intervalMillis));
            continue;
          }
        }

        if (!isBounded && activeLive) {
          const game = activeLive.current;
          const timer = arena.timerSettingsForFormat(activeLive.ladder.format);
          const activeSlot: 'p1' | 'p2' = !game.swapped
            ? (game.stepInTurn === 0 ? 'p1' : 'p2')
            : (game.stepInTurn === 0 ? 'p2' : 'p1');
          const activePlayer = activeSlot === 'p1' ? game.p1 : game.p2;

          const heartbeat = this.buildActiveLiveHeartbeat(activeLive, activeSlot);
          await this.emitLiveHeartbeat(heartbeat);
          if (!this.serverUrl && this.publicDir) this.cmdRender();

          const waitMillis = this.sampleDecisionMillis(intervalMillis);
          const decisionMillis = intervalMillis > 0
            ? Math.max(1, waitMillis)
            : Math.max(1, this.sampleDecisionMillis(LIVE_DECISION_INTERVAL_MILLIS));
          const stepDesc = game.phase === 'battle' ? `t${game.turn}` : `t0/${game.phase}`;
          this.log(
            `[mock] live ${activeLive.ladder.slot} ${activeLive.matchId} ` +
            `g${game.game} ${stepDesc} ${activeSlot} (${decisionMillis}ms)`
          );

          await sleepMillis(waitMillis);
          if (!loopState.running) break;

          game.durationMillis += decisionMillis;
          activePlayer.lastTurnMillis = decisionMillis;
          if (game.phase === 'init') {
            activePlayer.initMillis = decisionMillis;
            activePlayer.ram = activePlayer.targetRam;
          } else if (game.phase === 'preview') {
            activePlayer.teamPreviewMillis = decisionMillis;
            if (!timer.timeoutAutoChoose) {
              activePlayer.bankSeconds = Math.max(
                1,
                activePlayer.bankSeconds - decisionMillis / 1000
              );
            }
          } else {
            activePlayer.totalTurnMillis += decisionMillis;
            activePlayer.turnCount++;
            activePlayer.bankSeconds = Math.max(
              1,
              activePlayer.bankSeconds - decisionMillis / 1000
            );
          }

          if (game.stepInTurn === 0) {
            game.stepInTurn = 1;
            continue;
          }

          // Both sides completed their decision for this phase/turn.
          game.stepInTurn = 0;
          if (game.phase === 'init') {
            if (game.hasPreview) {
              game.phase = 'preview';
              game.turn = 0;
              game.lines.push(...buildSimLogPreamble(game));
            } else {
              game.phase = 'battle';
              game.turn = 1;
              game.lines.push(...buildSimLogPreamble(game), ...buildSimLogStartLines(game));
            }
            continue;
          }

          if (game.phase === 'preview') {
            game.resolvedTurn = 0;
            game.phase = 'battle';
            game.turn = 1;
            game.lines.push(...buildSimLogStartLines(game));
            continue;
          }

          resolveSimTurn(game, game.turn, this.nextInt);
          if (game.turn < game.totalTurns) {
            game.turn++;
            if (timer.addPerTurnSeconds > 0) {
              game.p1.bankSeconds = Math.min(
                timer.startingSeconds,
                game.p1.bankSeconds + timer.addPerTurnSeconds
              );
              game.p2.bankSeconds = Math.min(
                timer.startingSeconds,
                game.p2.bankSeconds + timer.addPerTurnSeconds
              );
            }
            continue;
          }

          game.finished = true;
          this.setNow(Math.floor(Date.now() / 1000));
          if (game.isPublicLive) {
            await this.emitLiveHeartbeat(this.buildActiveLiveHeartbeat(activeLive), true);
          }
          const completedGame = this.snapshotCompletedSimGame(game);
          activeLive.completedGames.push(completedGame);
          if (activeLive.completedGames.length < activeLive.plannedGames.length) {
            activeLive.summaries.push(this.buildCompletedGameSummary(completedGame));
            const nextGameNum = activeLive.completedGames.length + 1;
            activeLive.current = this.buildActiveLiveGame({
              sim: activeLive,
              game: nextGameNum,
              ...activeLive.plannedGames[nextGameNum - 1],
            });
            continue;
          }

          await this.completeActiveLiveMatch(activeLive);
          await runGenerated('live idle');
          if (!this.serverUrl && this.publicDir) await runGenerated('render');
          activeLive = undefined;
          completedLiveMatches++;
          if (loopState.running && completedLiveMatches < maxMatches) {
            await sleepMillis(this.sampleDecisionMillis(intervalMillis));
          }
          continue;
        }

        // Bounded burst mode (`simulate <steps> [--over <dur>]`): fast deterministic execution.
        if (!await tryRunOrganicEvent(true)) {
          await runGenerated(ladderFlag ? `play 1 --ladder ${ladderFlag}` : 'play 1');
        }

        if (!this.serverUrl && this.publicDir && step === totalSteps - 1) {
          await runGenerated('render');
        }
      }
    } finally {
      if (!isBounded) {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        this.saveState();
      }
    }
  }
}

const MOCK_TOURS_DIR = path.join(SCENARIOS_DIR, 'tours');

function copyStaticTours(targetStaticDir: string, overwrite: boolean) {
  if (!fs.existsSync(MOCK_TOURS_DIR)) return;
  const dstDir = path.join(targetStaticDir, 'tours');
  if (path.resolve(MOCK_TOURS_DIR) === path.resolve(dstDir)) return;
  fs.mkdirSync(dstDir, {recursive: true});
  for (const entry of fs.readdirSync(MOCK_TOURS_DIR, {withFileTypes: true})) {
    if (!entry.isFile() || !entry.name.endsWith('.dj')) continue;
    const src = path.join(MOCK_TOURS_DIR, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (overwrite || !fs.existsSync(dst)) {
      fs.copyFileSync(src, dst);
    }
  }
}

const STATIC_FILES = ['style/index.css', 'projects.bib', 'projects.dj', 'projects.tsx', 'arena.dj'];

export interface SeedOptions {
  db: db.Database;
  publicDir?: string;
  staticDir?: string;
  avatarsDir?: string;
  wikiDir?: string;
  mockDir?: string;
  laddersFile?: string;
  now?: number;
  render?: boolean;
}

export interface SeedResult {
  liveDoc: arena.LiveDocument;
  tournamentBroadcast?: tournaments.LiveBroadcast;
  featuredBattleId: string;
}

export async function seed(options: SeedOptions): Promise<SeedResult> {
  const now = options.now ?? Math.floor(Date.now() / 1000);

  const runner = new Runner({
    db: options.db,
    mockDir: options.mockDir,
    staticDir: options.staticDir,
    avatarsDir: options.avatarsDir,
    publicDir: options.render === false ? undefined : options.publicDir,
    wikiDir: options.wikiDir,
    laddersFile: options.laddersFile,
    now,
  });

  await runner.runFile(SEED_SCENARIO);

  // Seed representative Discord community survey responses (including linked Arena competitors
  // and Discord-only community members) for local `/arena/survey/` and visual shots.
  const seedGuildMembers = [
    {id: '300000000000000099', username: 'community_member'},
    {id: '300000000000000101', username: 'draft_enjoyer'},
    {id: '300000000000000102', username: 'classic_ou_fan'},
  ];
  const insertMember = options.db.db.prepare(
    'INSERT OR REPLACE INTO discord_members (id, username, updated_at) VALUES (?, ?, ?)'
  );
  for (const m of seedGuildMembers) {
    insertMember.run(m.id, m.username, now);
  }
  const mockSurveyRows = [
    {
      discordId: '283674461268344832',
      discordUsername: 'pmariglia',
      picks: {
        rby: {level: 'entered', mods: ['blitz', 'limited']},
        adv: {level: 'entered', mods: ['blitz']},
        sv: {level: 'entered', mods: ['blitz', 'teambuilding']},
        rand: {level: 'entered', mods: ['blitz', 'limited']},
        vgc: {level: 'entered', mods: []},
        dpp: {level: 'support', mods: []},
        bw: {level: 'support', mods: []},
        gsc: {level: 'interested', mods: ['limited']},
        randdubs: {level: 'interested', mods: ['blitz']},
        'multi-singles': {level: 'support', mods: ['teambuilding']},
        'multi-random-singles': {level: 'support', mods: ['blitz']},
      },
      notes: 'Would love Random Doubles and Blitz events.',
      offset: 3600,
    },
    {
      discordId: '300000000000000001',
      discordUsername: 'jakegrigsby',
      picks: {
        rby: {level: 'entered', mods: []},
        gsc: {level: 'support', mods: []},
        adv: {level: 'entered', mods: []},
        dpp: {level: 'support', mods: []},
        bw: {level: 'interested', mods: []},
        sv: {level: 'entered', mods: []},
        'current-singles': {level: 'interested', mods: []},
        'multi-singles': {level: 'support', mods: []},
      },
      notes:
        'Multi-generation singles formats are our main focus, especially if we can reuse one ' +
        'evaluation pipeline across old gens.\nWould also be interested in occasional Blitz ' +
        'side-events if turn clocks stay above 1s.',
      offset: 7200,
    },
    {
      discordId: '300000000000000002',
      discordUsername: 'batistas_dick',
      picks: {
        sv: {level: 'entered', mods: []},
        rand: {level: 'entered', mods: ['blitz']},
        vgc: {level: 'entered', mods: ['blitz', 'draft']},
        randdubs: {level: 'support', mods: ['blitz']},
        'current-doubles': {level: 'support', mods: ['blitz']},
        'multi-doubles': {level: 'interested', mods: []},
        bss: {level: 'interested', mods: []},
      },
      notes: 'In for VGC Blitz and Doubles OU.',
      offset: 10800,
    },
    {
      discordId: '300000000000000101',
      discordUsername: 'draft_enjoyer',
      picks: {
        sv: {level: 'support', mods: ['teambuilding', 'draft']},
        'current-singles': {level: 'interested', mods: ['teambuilding', 'draft']},
        vgc: {level: 'interested', mods: ['draft']},
        bss: {level: 'support', mods: ['blitz']},
      },
      notes: 'Working on a Draft teambuilding agent for SV.',
      offset: 14400,
    },
    {
      discordId: '300000000000000102',
      discordUsername: 'classic_ou_fan',
      picks: {
        rby: {level: 'support', mods: ['limited']},
        gsc: {level: 'support', mods: ['limited']},
        adv: {level: 'support', mods: []},
        dpp: {level: 'support', mods: []},
        bw: {level: 'interested', mods: []},
        xy: {level: 'interested', mods: []},
      },
      notes: '',
      offset: 18000,
    },
  ];
  for (const row of mockSurveyRows) {
    options.db.upsertSurveyResponse({
      discordId: row.discordId,
      discordUsername: row.discordUsername,
      responsesJson: JSON.stringify(row.picks),
      notes: row.notes,
      now: now - row.offset,
    });
  }

  const liveDoc = options.render !== false && options.publicDir
    ? runner.cmdRender()
    : runner.buildLiveDocument();

  return {
    liveDoc,
    tournamentBroadcast: runner.state.tournamentBroadcast,
    featuredBattleId: runner.state.featuredBattleId ?? '',
  };
}

export async function run(argv: string[]): Promise<void> {
  const globalFlags = extractGlobalCliFlags(argv);
  const firstToken = globalFlags.remaining[0];

  if (globalFlags.help || firstToken === 'help') {
    console.log(CLI_USAGE);
    return;
  }

  const isSeedAlias = firstToken === 'seed' && !globalFlags.scenarioFile;
  const scenarioFile = isSeedAlias ? SEED_SCENARIO : globalFlags.scenarioFile;
  const readingStdin = !scenarioFile && globalFlags.remaining.length === 0 && !process.stdin.isTTY;

  if (!scenarioFile && globalFlags.remaining.length === 0 && !readingStdin) {
    console.log(CLI_USAGE);
    return;
  }

  const dbPath = globalFlags.dbPath ?? db.DB_PATH;
  const publicDir = globalFlags.publicDir ?? render.PUBLIC_DIR;
  const useMockDir = !globalFlags.dbPath;
  const mockRoot = useMockDir
    ? root('.mock')
    : fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-mock-'));

  if (isSeedAlias) {
    if (dbPath !== ':memory:') {
      for (const suffix of ['', '-wal', '-shm']) {
        fs.rmSync(`${dbPath}${suffix}`, {force: true});
      }
    }
    if (useMockDir) {
      fs.rmSync(mockRoot, {recursive: true, force: true});
      fs.mkdirSync(mockRoot, {recursive: true});
    }
  }

  const staticDir = useMockDir ? path.join(mockRoot, 'static') : mockRoot;
  const avatarsDir = path.join(staticDir, 'avatars');
  const laddersFile = useMockDir
    ? path.join(mockRoot, 'ladders.yml')
    : root('config', 'ladders.yml');
  const wikiDir = useMockDir ? path.join(mockRoot, 'wiki') : undefined;
  const wallNow = Math.floor(Date.now() / 1000);
  const nowOverride = globalFlags.now
    ? parseTimestampSpec(globalFlags.now, wallNow, wallNow)
    : undefined;

  const database = new db.Database(dbPath, nowOverride !== undefined ? {now: nowOverride} : {});
  try {
    if (isSeedAlias && !globalFlags.serverUrl) {
      await seed({
        db: database,
        mockDir: useMockDir ? mockRoot : undefined,
        staticDir,
        avatarsDir,
        publicDir,
        wikiDir,
        laddersFile,
        now: nowOverride,
        render: true,
      });
      console.log(`Seeded mock Arena DB at ${dbPath} and rendered pages into ${publicDir}`);
      return;
    }

    const runner = new Runner({
      db: database,
      mockDir: useMockDir ? mockRoot : undefined,
      staticDir,
      avatarsDir,
      publicDir,
      wikiDir,
      laddersFile,
      now: nowOverride,
      serverUrl: globalFlags.serverUrl,
      arenaSecret: globalFlags.arenaSecret ?? process.env.ARENA_SECRET,
      sessionSecret: process.env.SESSION_SECRET,
      log: line => console.log(line),
    });

    if (scenarioFile) {
      await runner.runFile(scenarioFile);
      if (isSeedAlias) {
        console.log(`Seeded mock Arena DB at ${dbPath} and rendered pages into ${publicDir}`);
      }
      return;
    }

    if (readingStdin) {
      const rl = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
      let acc = '';
      let lineNo = 0;
      for await (const line of rl) {
        lineNo++;
        const trimmed = line.trim();
        if (!acc && (!trimmed || trimmed.startsWith('#'))) continue;
        if (line.endsWith('\\') && !line.endsWith('\\\\')) {
          acc += `${line.slice(0, -1)} `;
          continue;
        }
        acc += line;
        const tokens = tokenize(acc);
        acc = '';
        if (tokens.length > 0) {
          await runner.execCommand(parseCommandTokens(tokens, lineNo, tokens.join(' ')));
          runner.saveState();
        }
      }
      if (acc.trim()) {
        const tokens = tokenize(acc);
        if (tokens.length > 0) {
          await runner.execCommand(parseCommandTokens(tokens, lineNo, tokens.join(' ')));
          runner.saveState();
        }
      }
      return;
    }

    await runner.execTokens(globalFlags.remaining);
  } finally {
    database.close();
    if (!useMockDir) {
      fs.rmSync(mockRoot, {recursive: true, force: true});
    }
  }
}

if (require.main === module) {
  require('source-map-support').install();
  run(process.argv.slice(2)).catch(err => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
