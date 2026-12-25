import {execFile, execFileSync} from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {promisify} from 'util';

import type {PRNGSeed} from '@pkmn/sim';

import {
  SMOKE_TESTS_PER_CYCLE,
  SMOKE_TEST_CYCLE_INTERVAL,
  SmokeCadence,
} from '../db/config';
import {Input as SmokeDiagnosticInput} from '../db/smoke-diagnostics';
import * as arena from '../server/arena';
import * as protocol from '../server/protocol';
import * as ratings from '../server/ratings';
import * as sim from '../server/sim';
import type * as system from '../server/system';
import * as teams from '../server/teams';
import {formatUtcDate, getFormatBestOf, toID, writeFileAtomic} from '../static/util';

import * as arbiter from './arbiter';
import * as archive from './archive';
import * as db from './db';
import * as diag from './diagnostics';
import * as engine from './engine';
import * as logArchive from './log-archive';
import * as packages from './packages';

export type LadderSnapshot = arena.PlayableLadderSnapshot;

export class SmokeCadenceTracker {
  private cyclesSinceSmoke: number;

  constructor() {
    // Start ready so the first pending submission after daemon startup runs immediately
    // without waiting `everyCycles` matches.
    this.cyclesSinceSmoke = Number.MAX_SAFE_INTEGER;
  }

  budgetForCycle(cadence?: SmokeCadence): number {
    const maxPerCycle = cadence?.maxPerCycle ?? SMOKE_TESTS_PER_CYCLE;
    const everyCycles = cadence?.everyCycles ?? SMOKE_TEST_CYCLE_INTERVAL;
    if (maxPerCycle <= 0) return 0;
    return this.cyclesSinceSmoke >= everyCycles ? maxPerCycle : 0;
  }

  recordCycle(ingested: number, playedMatch: boolean) {
    if (ingested > 0) {
      this.cyclesSinceSmoke = playedMatch ? 1 : Number.MAX_SAFE_INTEGER;
    } else if (playedMatch) {
      this.cyclesSinceSmoke = Math.min(Number.MAX_SAFE_INTEGER, this.cyclesSinceSmoke + 1);
    } else {
      this.cyclesSinceSmoke = Number.MAX_SAFE_INTEGER;
    }
  }
}

interface MirrorPlayer {
  versionId: number;
  agentId: number;
  slug: string;
  name: string;
  version: string;
  spec: arbiter.AgentLaunchSpec;
  teamPacked: string;
  teamLabel?: string;
  rating?: protocol.BattleLogRating;
}

interface MirrorGameStats {
  bankSeconds: number;
  peakRam: number;
  cpuCores?: number;
  gpuPercent?: number;
  initMillis?: number;
  teamPreviewMillis?: number;
  meanTurnMillis: number;
  errors?: engine.ProtocolErrorCounts;
  pokemon?: arena.PokemonHealth[];
}

function summarizeGameStats(g: Omit<MirrorGameStats, 'pokemon'>) {
  return {
    bankSeconds: g.bankSeconds,
    peakRam: g.peakRam,
    cpuCores: g.cpuCores,
    gpuPercent: g.gpuPercent,
    initMillis: Math.round(g.initMillis ?? 0),
    teamPreviewMillis: g.teamPreviewMillis,
    meanTurnMillis: Math.round(g.meanTurnMillis),
    errors: g.errors,
  };
}

function sumProtocolErrors(
  a?: engine.ProtocolErrorCounts,
  b?: engine.ProtocolErrorCounts
): engine.ProtocolErrorCounts | undefined {
  if (!a && !b) return undefined;
  const merged: engine.ProtocolErrorCounts = {
    invalidCantMove: (a?.invalidCantMove ?? 0) + (b?.invalidCantMove ?? 0),
    invalidCantSwitch: (a?.invalidCantSwitch ?? 0) + (b?.invalidCantSwitch ?? 0),
    invalidTarget: (a?.invalidTarget ?? 0) + (b?.invalidTarget ?? 0),
    invalidOther: (a?.invalidOther ?? 0) + (b?.invalidOther ?? 0),
    unavailableChoices: (a?.unavailableChoices ?? 0) + (b?.unavailableChoices ?? 0),
  };
  const total = merged.invalidCantMove + merged.invalidCantSwitch +
    merged.invalidTarget + merged.invalidOther + merged.unavailableChoices;
  return total > 0 ? merged : undefined;
}

interface MirrorGame1Summary {
  outcome: ratings.GameOutcome;
  turns: number;
  endReason: string;
  durationMillis?: number;
  p1: MirrorGameStats;
  p2: MirrorGameStats;
  winHistory?: arena.WinHistoryPoint[];
  log?: string;
}

interface MirrorMatchContext {
  id: string;
  ladderId: string;
  format: string;
  version?: string;
  teamMode: db.TeamMode;
  ladderStatus?: LadderSnapshot['status'];
  seed: PRNGSeed;
  startedAt: number;
  p1: MirrorPlayer;
  p2: MirrorPlayer;
  pick?: ratings.MatchPickBreakdown;
  scheduler?: arena.SchedulerSnapshot;
}

interface MirrorHeartbeatSide {
  bankSeconds: number;
  initMillis?: number;
  teamPreviewMillis?: number;
  lastTurnMillis: number;
  meanTurnMillis: number;
  ram: number;
  cpuCores?: number;
  gpuPercent?: number;
  team?: string;
  info?: arena.PublicAgentInfo;
}

interface MirrorHeartbeatFrame {
  game: number;
  bestOf?: number;
  swapped?: boolean;
  phase?: arena.LivePhase;
  turn: number;
  activeSlot: 'p1' | 'p2';
  turnStartedAt: number;
  turnBudgetSeconds: number;
  incrementSeconds: number;
  midTurnInfo?: boolean;
  summaries?: arena.LiveGameSummaryInput[];
  p1: MirrorHeartbeatSide;
  p2: MirrorHeartbeatSide;
  viewer?: {
    lines?: string[];
    p1Pokemon?: unknown[];
    p2Pokemon?: unknown[];
  };
  winHistory?: arena.WinHistoryPoint[];
}

export function swapWinHistory(
  history: readonly arena.WinHistoryPoint[] | undefined
): arena.WinHistoryPoint[] | undefined {
  if (!history || history.length === 0) return undefined;
  return history.map(pt => ({
    turn: pt.turn,
    ...(pt.p2 !== undefined ? {p1: pt.p2} : {}),
    ...(pt.p1 !== undefined ? {p2: pt.p1} : {}),
    ...(pt.p2Depth !== undefined ? {p1Depth: pt.p2Depth} : {}),
    ...(pt.p1Depth !== undefined ? {p2Depth: pt.p1Depth} : {}),
    ...(pt.p2Nodes !== undefined ? {p1Nodes: pt.p2Nodes} : {}),
    ...(pt.p1Nodes !== undefined ? {p2Nodes: pt.p1Nodes} : {}),
    ...(pt.p2Nps !== undefined ? {p1Nps: pt.p2Nps} : {}),
    ...(pt.p1Nps !== undefined ? {p2Nps: pt.p1Nps} : {}),
  }));
}

function heartbeatSlotInfo(
  info: arena.PublicAgentInfo | undefined,
  isPublicLive: boolean
): arena.PublicAgentInfo | undefined {
  if (!info) return undefined;
  if (isPublicLive) return info;
  return info.win !== undefined ? {win: info.win} : undefined;
}

export interface Options {
  client: arena.Client;
  stateDb: db.Database;
  rootDir?: string;
  devMode?: boolean;
  maxTurns?: number;
  getSystemInfo?: () =>
    Promise<system.ArenaSystemInfo | undefined> | system.ArenaSystemInfo | undefined;
  isRestarting?: () => boolean;
  diagnosticWallCapMillis?: number;
  recyclePodmanVm?: () => Promise<PodmanRecycleResult | void> | PodmanRecycleResult | void;
}

interface LadderFaultCounter {
  totalGames: number;
  totalFaults: number;
  consecutiveFaults: number;
}

const {FAULT_REASONS, INFRA_VOID_REASONS} = engine;
const BROKEN_AGENT_COOLDOWN_SECONDS = 300;
const PODMAN_MACHINE_NAME = 'podman-machine-default';
const PODMAN_READY_TIMEOUT_MILLIS = 30_000;
const PODMAN_READY_POLL_MILLIS = 500;
const execFileAsync = promisify(execFile);
const randomInt = (max: number) => crypto.randomInt(0, max);

export interface PodmanRecycleDeps {
  exec?: (
    file: string,
    args: readonly string[],
    options: {timeout: number}
  ) => Promise<unknown>;
  sleep?: (millis: number) => Promise<void>;
  now?: () => number;
  isDraining?: () => boolean;
  readyTimeoutMillis?: number;
  readyPollMillis?: number;
}

export type PodmanRecycleResult = {ok: true} | {ok: false; error: string};

// `libkrun`/`krunkit` releases freed guest pages lazily via `MADV_FREE` on macOS, leaving an idle
// Podman VM holding up to 26+ GiB of host RAM, compressed pages, and swap after an OCI match or
// smoke test. Stopping and kickstarting `ai.pkmn.podman` immediately returns 100% of that memory
// to macOS before the next native match (costing ~6s only after OCI runs). Restart via `launchctl
// kickstart -k system/ai.pkmn.podman` rather than spawning `podman machine start` directly so
// `krunkit` does not inherit `ai.pkmn.arena`'s `taskpolicy -b` E-core QoS or process group.
export async function recyclePodmanVm(deps?: PodmanRecycleDeps): Promise<PodmanRecycleResult> {
  const run = deps?.exec ?? (async (file, args, options) => {
    await execFileAsync(file, [...args], options);
  });
  const sleep = deps?.sleep ??
    (millis => new Promise<void>(resolve => setTimeout(resolve, millis)));
  const now = deps?.now ?? Date.now;
  const isDraining = deps?.isDraining ?? (() => false);
  const readyTimeoutMillis = deps?.readyTimeoutMillis ?? PODMAN_READY_TIMEOUT_MILLIS;
  const readyPollMillis = deps?.readyPollMillis ?? PODMAN_READY_POLL_MILLIS;

  if (isDraining()) return {ok: true};
  try {
    await run('podman', ['machine', 'stop', PODMAN_MACHINE_NAME], {timeout: 30_000});
  } catch (err) {
    console.error('Failed to stop Podman VM for memory reclaim:', err);
  }
  // Always kickstart `ai.pkmn.podman` once a stop has been issued (`ai.pkmn.podman.plist` is a
  // one-shot boot launcher with no KeepAlive, so skipping kickstart during drain would leave the
  // VM permanently stopped across restarts).
  try {
    await run(
      'sudo',
      ['-n', '/bin/launchctl', 'kickstart', '-k', 'system/ai.pkmn.podman'],
      {timeout: 15_000}
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error('Failed to restart Podman VM via launchctl:', err);
    return {ok: false, error: `launchctl kickstart failed: ${detail}`};
  }
  const deadline = now() + readyTimeoutMillis;
  while (!isDraining() && now() < deadline) {
    try {
      await run('podman', ['info', '--format', '{{.Host.OS}}'], {timeout: 5_000});
      return {ok: true};
    } catch {
      await sleep(readyPollMillis);
    }
  }
  if (!isDraining()) {
    const error = 'Timed out waiting for Podman VM API socket after recycle';
    console.error(error);
    return {ok: false, error};
  }
  return {ok: true};
}

function isPlayerFault(result: arbiter.ArenaGameResult, slot: 'p1' | 'p2'): boolean {
  if (!FAULT_REASONS.has(result.endReason)) return false;
  return (slot === 'p1' && result.winner === 'p2') ||
    (slot === 'p2' && result.winner === 'p1');
}

// Only drop outbox payloads on definitive schema/duplicate rejections (`400`, `409`, `422`).
// Auth/tunnel/proxy errors (`401`, `403`, `404`), timeouts (`408`), rate limits (`429`), and 5xx
// errors remain queued so transient Nginx reloads, Cloudflare Tunnel flaps, or secret rotations
// never lose completed matches or smoke-test reports.
function isPermanentClientError(err: unknown): boolean {
  const status = diag.getHttpErrorStatus(err);
  return status === 400 || status === 409 || status === 422;
}

export function parsePrngSeed(seedStr: string): PRNGSeed {
  const trimmed = seedStr.trim();
  if (/^sodium,[0-9a-f]{64}$/i.test(trimmed)) {
    return `sodium,${trimmed.slice(7).toLowerCase()}`;
  }
  const parts = trimmed.split(',').map(s => s.trim());
  if (parts.length !== 4 || parts.some(p => !/^\d+$/.test(p))) {
    throw new Error(
      `Invalid PRNG seed '${seedStr}' (expected 'sodium,<64-hex>' or 4 uint16 integers)`
    );
  }
  const nums = parts.map(Number);
  if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 0xffff)) {
    throw new Error(
      `Invalid PRNG seed '${seedStr}' (expected 'sodium,<64-hex>' or 4 uint16 integers)`
    );
  }
  return `${nums[0]},${nums[1]},${nums[2]},${nums[3]}`;
}

export class Coordinator {
  readonly client: arena.Client;
  readonly stateDb: db.Database;
  private readonly dirs: packages.Dirs;
  private readonly devMode: boolean;
  private readonly maxTurns?: number;
  private readonly getSystemInfo?: () =>
    Promise<system.ArenaSystemInfo | undefined> | system.ArenaSystemInfo | undefined;
  private readonly isRestarting?: () => boolean;
  private readonly diagnosticWallCapMillis?: number;
  private readonly recyclePodmanVmFn?: () =>
    Promise<PodmanRecycleResult | void> | PodmanRecycleResult | void;
  private readonly versionByLadderId = new Map<string, string>();
  private readonly teamModeByLadderId = new Map<string, db.TeamMode>();
  private readonly statusByLadderId = new Map<string, LadderSnapshot['status']>();
  private readonly settlingDeferredLadders = new Set<string>();
  private readonly harvestedCache = new Map<
    string,
    {etag: string; entries: teams.HarvestedPoolEntry[]}
  >();
  private readonly lastArchivedDayByLadder = new Map<string, string>();
  private readonly archivePublishCooldownByLadder = new Map<string, number>();
  private readonly faultCounters = new Map<number, LadderFaultCounter>();
  private readonly quarantinedVersions = new Set<number>();
  private readonly brokenUntilByVersion = new Map<number, number>();
  private readonly lastUnavailableVersions = new Set<number>();
  private heartbeatSeq = Date.now();
  private draining = false;
  private podmanRecycleAlerted = false;
  private archiveLogWriteAlerted: boolean;

  constructor(options: Options) {
    this.client = options.client;
    this.stateDb = options.stateDb;
    this.devMode = options.devMode ?? process.env.ARENA_DEV === '1';
    this.dirs = options.rootDir ? packages.dirsForRoot(options.rootDir) : packages.PROD_DIRS;
    this.maxTurns = options.maxTurns;
    this.getSystemInfo = options.getSystemInfo;
    this.isRestarting = options.isRestarting;
    this.diagnosticWallCapMillis = options.diagnosticWallCapMillis;
    this.recyclePodmanVmFn = options.recyclePodmanVm;
    this.archiveLogWriteAlerted = false;
  }

  private async maybeRecyclePodmanVm(): Promise<void> {
    if (this.draining) return;
    let res: PodmanRecycleResult | void;
    if (this.recyclePodmanVmFn) {
      res = await this.recyclePodmanVmFn();
    } else if (this.devMode || process.platform !== 'darwin') {
      return;
    } else {
      res = await recyclePodmanVm({isDraining: () => this.draining});
    }
    if (res && !res.ok) {
      this.podmanRecycleAlerted = true;
      this.notifyAlert({
        key: 'podman-recycle',
        message: 'Podman VM recycle failed on Arena runner',
        detail: res.error,
      });
    } else if (this.podmanRecycleAlerted) {
      this.podmanRecycleAlerted = false;
      this.notifyAlert({
        key: 'podman-recycle',
        message: 'Podman VM recycle recovered on Arena runner',
        resolved: true,
      });
    }
  }

  private cleanupUnpackedAgent(mode: db.ExecutionMode, targetId: string) {
    if (mode === 'native') {
      fs.rmSync(path.join(this.dirs.agents, targetId), {recursive: true, force: true});
      if (fs.existsSync(this.dirs.cas)) {
        packages.pruneUnreferencedCasBlobs(this.dirs.cas, this.dirs.agents);
      }
    } else {
      try {
        execFileSync('podman', ['rmi', '-f', targetId], {timeout: 30_000});
      } catch {}
    }
  }

  private isLocalArtifactPresent(mode: db.ExecutionMode, targetId: string): boolean {
    if (mode === 'native') {
      return fs.existsSync(path.join(this.dirs.agents, targetId, 'run'));
    }
    if (this.devMode) return true;
    try {
      execFileSync('podman', ['image', 'exists', targetId], {timeout: 15_000});
      return true;
    } catch {
      return false;
    }
  }

  private getOutboxSubmissionVersionIds(): Set<number> {
    const ids = new Set<number>();
    for (const entry of this.stateDb.listOutbox()) {
      if (entry.endpoint !== 'submission-status') continue;
      try {
        const parsed = JSON.parse(entry.payloadJson) as {versionId?: number};
        if (typeof parsed.versionId === 'number') ids.add(parsed.versionId);
      } catch {}
    }
    return ids;
  }

  // Promotes locally staged builds to hot + cold-archived once activated (avoiding a second pull
  // and allowing one-time auth tokens to be scrubbed right after the diagnostic fetch), falls back
  // to fetching activated artifacts if a staged copy is absent on disk, prunes discarded local
  // staged builds, and deletes local/archived bundles for versions wiped from the server DB.
  async syncActivatedAgents(
    versionIds: readonly number[],
    opts: {
      stagedVersionIds?: readonly number[];
      knownVersionIds?: readonly number[];
      shouldYield?: () => boolean;
    } = {}
  ): Promise<number> {
    if (this.draining || opts.shouldYield?.()) return 0;
    const nowSeconds = Math.floor(Date.now() / 1000);
    const activatedSet = new Set(versionIds);
    let installed = 0;

    for (const versionId of activatedSet) {
      if (this.draining || opts.shouldYield?.()) break;
      const local = this.stateDb.getLocalAgent(versionId);
      if (local && local.residency !== 'staged') continue;
      const brokenUntil = this.brokenUntilByVersion.get(versionId);
      if (brokenUntil !== undefined && nowSeconds < brokenUntil) continue;

      if (local?.residency === 'staged' && this.isLocalArtifactPresent(local.mode, local.target)) {
        try {
          if (local.mode === 'native' || !this.devMode) {
            packages.archiveColdAgent({mode: local.mode, target: local.target}, {dirs: this.dirs});
          }
          this.stateDb.setAgentResidency(versionId, 'hot', nowSeconds);
          this.brokenUntilByVersion.delete(versionId);
          try {
            packages.evictColdAgentsIfNeeded(this.stateDb, {
              dirs: this.dirs,
              pinnedVersionIds: new Set([versionId]),
            });
          } catch (evictErr) {
            console.error(
              `Failed evicting cold agents after archiving version ${versionId}:`,
              evictErr
            );
          }
          await this.client.markArtifactArchived?.(versionId).catch(() => undefined);
          installed++;
        } catch (err) {
          this.brokenUntilByVersion.set(versionId, nowSeconds + BROKEN_AGENT_COOLDOWN_SECONDS);
          const msg = err instanceof Error ? err.message : String(err);
          this.notifyAlert({
            key: `activation-pull-${versionId}`,
            message: `Failed archiving activated version ${local.slug} ${local.version}`,
            detail: msg,
          });
        }
        continue;
      }

      if (!this.client.getActivatedArtifact) continue;

      let artifact: arena.ActivatedArtifact;
      try {
        artifact = await this.client.getActivatedArtifact(versionId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.brokenUntilByVersion.set(versionId, nowSeconds + BROKEN_AGENT_COOLDOWN_SECONDS);
        this.notifyAlert({
          key: `activation-fetch-${versionId}`,
          message: `Failed fetching activated artifact metadata for version ${versionId}`,
          detail: msg,
        });
        continue;
      }

      const mode = packages.toExecutionMode(artifact.package);
      const targetId = packages.formatAgentTargetId(
        artifact.agentSlug,
        artifact.version,
        artifact.versionId
      );
      try {
        const {unpackedBytes} = mode === 'container'
          ? packages.pullAndVerifyOciImage({
            imageRef: artifact.url,
            agentTargetId: targetId,
            expectedSha256: artifact.sha256,
            creds: artifact.authToken,
            dirs: this.dirs,
          })
          : await packages.downloadAndUnpackBundle({
            url: artifact.url,
            expectedSha256: artifact.sha256,
            agentTargetId: targetId,
            authToken: artifact.authToken,
            dirs: this.dirs,
            allowPrivateUrls: this.devMode,
          });
        if (mode === 'native' || !this.devMode) {
          packages.archiveColdAgent({mode, target: targetId}, {dirs: this.dirs});
        }
        this.stateDb.upsertLocalAgent({
          versionId: artifact.versionId,
          agentId: artifact.agentId,
          slug: artifact.agentSlug,
          version: artifact.version,
          mode,
          target: targetId,
          residency: 'hot',
          unpackedBytes,
        });
        this.brokenUntilByVersion.delete(versionId);
        try {
          packages.evictColdAgentsIfNeeded(this.stateDb, {
            dirs: this.dirs,
            pinnedVersionIds: new Set([artifact.versionId]),
          });
        } catch (evictErr) {
          console.error(
            `Failed evicting cold agents after archiving version ${versionId}:`,
            evictErr
          );
        }
        await this.client.markArtifactArchived?.(artifact.versionId).catch(() => undefined);
        installed++;
      } catch (err) {
        this.stateDb.deleteLocalAgent(artifact.versionId);
        this.cleanupUnpackedAgent(mode, targetId);
        this.brokenUntilByVersion.set(versionId, nowSeconds + BROKEN_AGENT_COOLDOWN_SECONDS);
        const msg = err instanceof Error ? err.message : String(err);
        this.notifyAlert({
          key: `activation-pull-${versionId}`,
          message: `Failed archiving activated version ${artifact.agentSlug} ${artifact.version}`,
          detail: msg,
        });
      }
    }

    if (opts.stagedVersionIds !== undefined && !this.draining && !opts.shouldYield?.()) {
      const stagedSet = new Set(opts.stagedVersionIds);
      const outboxIds = this.getOutboxSubmissionVersionIds();
      for (const row of this.stateDb.listLocalAgents('staged')) {
        if (
          activatedSet.has(row.versionId) ||
          stagedSet.has(row.versionId) ||
          outboxIds.has(row.versionId)
        ) {
          continue;
        }
        this.cleanupUnpackedAgent(row.mode, row.target);
        this.stateDb.deleteLocalAgent(row.versionId);
      }
    }

    if (opts.knownVersionIds !== undefined && !this.draining && !opts.shouldYield?.()) {
      const knownSet = new Set(opts.knownVersionIds);
      const outboxIds = this.getOutboxSubmissionVersionIds();
      for (const row of this.stateDb.listLocalAgents()) {
        if (
          knownSet.has(row.versionId) ||
          activatedSet.has(row.versionId) ||
          outboxIds.has(row.versionId)
        ) {
          continue;
        }
        try {
          if (row.residency !== 'staged') {
            packages.deleteColdAgentArchive(row.target, {dirs: this.dirs});
          }
          this.cleanupUnpackedAgent(row.mode, row.target);
          this.stateDb.deleteLocalAgent(row.versionId);
          this.faultCounters.delete(row.versionId);
          this.quarantinedVersions.delete(row.versionId);
          this.brokenUntilByVersion.delete(row.versionId);
        } catch (err) {
          console.error(`Failed pruning wiped version ${row.versionId} (${row.target}):`, err);
        }
      }
    }

    return installed;
  }

  requestDrain() {
    this.draining = true;
  }

  isDraining(): boolean {
    return this.draining;
  }

  private randomPrngSeed(): PRNGSeed {
    return `sodium,${crypto.randomBytes(32).toString('hex')}`;
  }

  private notifyAlert(alert: arena.StaffAlertPayload) {
    diag.sendAlertBestEffort(this.client, alert);
  }

  private resolveLaunchSpec(mode: db.ExecutionMode, target: string): arbiter.AgentLaunchSpec {
    if (mode === 'native' && this.devMode && !path.isAbsolute(target)) {
      return {
        mode: 'native',
        target: path.join(this.dirs.agents, target, 'run'),
      };
    }
    return {mode, target};
  }

  private async sendMatchComplete(payload: arena.MatchCompletePayload): Promise<void> {
    await diag.with413StrippedRetry(
      p => this.client.completeMatch(p),
      payload,
      p => (p.logs?.length ? {match: p.match} : undefined)
    );
  }

  private async sendSubmissionStatus(payload: arena.SubmissionStatusPayload): Promise<void> {
    await diag.with413StrippedRetry(
      p => this.client.reportSubmissionStatus(p),
      payload,
      p => {
        if (!p.diagnostics?.length) return undefined;
        const stripped = {...p};
        delete stripped.diagnostics;
        return stripped;
      }
    );
  }

  async flushOutbox(): Promise<number> {
    const entries = this.stateDb.listOutbox();
    let flushed = 0;
    for (const entry of entries) {
      try {
        if (entry.endpoint === 'match-complete') {
          const payload = JSON.parse(entry.payloadJson) as arena.MatchCompletePayload;
          await this.sendMatchComplete(payload);
        } else {
          const payload = JSON.parse(entry.payloadJson) as arena.SubmissionStatusPayload;
          await this.sendSubmissionStatus(payload);
        }
        this.stateDb.deleteOutbox(entry.id);
        flushed++;
      } catch (err) {
        if (isPermanentClientError(err)) {
          console.error(`Dropping permanently rejected outbox entry #${entry.id}:`, err);
          this.stateDb.deleteOutbox(entry.id);
          continue;
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.stateDb.recordOutboxFailure(entry.id, msg);
        // Tunnel still unreachable or transient error; preserve FIFO order for next retry
        break;
      }
    }
    return flushed;
  }

  async recoverIncompleteMatches(): Promise<{
    aborted: string[];
    resumed: string[];
  }> {
    if (!this.devMode) {
      for (const slot of ['p1', 'p2'] as const) {
        try {
          execFileSync('/opt/arena/bin/arena', ['cleanup', slot], {timeout: 15_000});
        } catch {}
      }
    }
    const incomplete = this.stateDb.listIncompleteMatchCheckpoints();
    const aborted: string[] = [];
    const resumed: string[] = [];

    for (const cp of incomplete) {
      if (cp.status === 'in-progress') {
        this.stateDb.markMatchCheckpointStatus(cp.id, 'aborted');
        aborted.push(cp.id);
      } else if (cp.status === 'g1-complete') {
        try {
          const outcome = await this.resumeAndCompleteGame2(cp);
          if (outcome === 'aborted') {
            aborted.push(cp.id);
          } else {
            resumed.push(cp.id);
          }
        } catch (err) {
          console.error(`Failed to recover g1-complete match ${cp.id}; aborting checkpoint:`, err);
          this.stateDb.markMatchCheckpointStatus(cp.id, 'aborted');
          aborted.push(cp.id);
        }
      }
    }

    return {aborted, resumed};
  }

  async processPendingSubmissions(
    laddersById?: ReadonlyMap<string, LadderSnapshot>,
    maxSubmissions = SMOKE_TESTS_PER_CYCLE,
    shouldYield?: () => boolean
  ): Promise<number> {
    if (this.draining || maxSubmissions <= 0 || shouldYield?.()) return 0;
    const {ladders, submissions} = await this.client.getPendingSubmissions({target: 'ladder'});
    const pendingMetaById = new Map<
      string,
      {
        name: string;
        format: string;
        version?: string;
        team: db.TeamMode;
        smokeTeams?: [string, string];
      }
    >();
    for (const l of ladders) {
      pendingMetaById.set(l.id, {
        name: l.name,
        format: l.format,
        version: l.version,
        team: l.team,
        smokeTeams: l.smokeTeams,
      });
      if (l.version) this.versionByLadderId.set(l.id, l.version);
    }
    let processed = 0;
    let smokeHeartbeatActive = false;

    try {
      for (const sub of submissions) {
        if (this.draining || processed >= maxSubmissions || shouldYield?.()) break;
        // Refresh the 15m server watchdog between submissions so large launch queues stay
        // non-stale.
        const sysInfo = await this.getSystemInfo?.();
        await this.client.sendHeartbeat({
          idle: true,
          smokeTesting: {slug: sub.agentSlug, name: sub.agentName, versionId: sub.versionId},
          ...(this.draining || this.isRestarting?.() ? {restarting: true} : {}),
          ...(sysInfo ? {system: sysInfo} : {}),
          scheduler: this.getSchedulerSnapshot(),
        }).catch(() => undefined);
        smokeHeartbeatActive = true;
        processed++;
        const mode = packages.toExecutionMode(sub.package);
        const targetId = packages.formatAgentTargetId(sub.agentSlug, sub.version, sub.versionId);
        const target = targetId;

        let unpackedBytes: number;
        let resolvedSha256: string | undefined;
        try {
          const unpacked = mode === 'container'
            ? packages.pullAndVerifyOciImage({
              imageRef: sub.url,
              agentTargetId: targetId,
              expectedSha256: sub.sha256 || undefined,
              creds: sub.authToken,
              dirs: this.dirs,
            })
            : await packages.downloadAndUnpackBundle({
              url: sub.url,
              expectedSha256: sub.sha256 || undefined,
              agentTargetId: targetId,
              authToken: sub.authToken,
              dirs: this.dirs,
              allowPrivateUrls: this.devMode,
            });
          unpackedBytes = unpacked.unpackedBytes;
          resolvedSha256 = unpacked.sha256;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (await this.reportSubmissionOrOutbox({
            versionId: sub.versionId,
            smokeStatus: 'failed',
            smokeError: `Package unpack/verification failed: ${msg}`,
          })) {
            smokeHeartbeatActive = false;
          }
          continue;
        }

        const candidateSpec = this.resolveLaunchSpec(mode, target);
        const targetsToTest: Array<{
          ladderId: string;
          name: string;
          format: string;
          version?: string;
          team: db.TeamMode;
          smokeTeams?: [string, string];
        }> = [];
        const seenFormats = new Set<string>();
        for (const lid of sub.ladders) {
          const pendingMeta = pendingMetaById.get(lid);
          const meta = pendingMeta ?? laddersById?.get(lid);
          const format = meta?.format ?? lid;
          const version = meta?.version;
          const team = meta?.team ?? 'random';
          const formatKey = team === 'pools'
            ? `pools::${lid}`
            : `${format}::${version ?? ''}::${team}`;
          if (!seenFormats.has(formatKey)) {
            seenFormats.add(formatKey);
            targetsToTest.push({
              ladderId: lid,
              name: pendingMeta?.name ?? format,
              format,
              version,
              team,
              smokeTeams: pendingMeta?.smokeTeams,
            });
          }
        }

        const smokeStartMillis = Date.now();
        const smokeTelemetry: engine.SmokeTelemetry = {
          maxInitMillis: 0,
          maxTurnMillis: 0,
          maxPeakRam: 0,
        };
        const diagnostics: SmokeDiagnosticInput[] = [];
        let smokeError: string | undefined;

        let keepStaged = false;
        let smokeDurationMillis: number;
        let threw = false;
        let diagnosticFinished = false;
        let diagnosticChain = Promise.resolve();
        let reportedStatus = false;
        try {
          for (const item of targetsToTest) {
            let t1Packed: string | undefined;
            let t2Packed: string | undefined;
            const subTeams = sub.teamsByLadder?.[item.ladderId];
            if (item.team === 'byot') {
              // Self-provided-team ladders omit `teamPacked` so both slots provide `/utm` teams
              // and play a single Bo1 diagnostic self-play game (`bestOf: 1`).
            } else if (item.team === 'pools') {
              if (!subTeams || subTeams.length < 2) {
                smokeError =
                  `Diagnostic test failed in ${item.format}: missing validated team roster for ` +
                  `${item.ladderId}`;
                break;
              }
              t1Packed = subTeams[0];
              t2Packed = subTeams.find(t => t !== t1Packed) ?? subTeams[1];
            } else {
              try {
                if (item.team === 'harvested') {
                  // Never fall back to harvested ladder pools in diagnostic tests so private
                  // harvested teams cannot leak into exposed diagnostic logs.
                  if (!item.smokeTeams || item.smokeTeams.length < 2) {
                    throw new Error(
                      `missing sample team pool for ${item.format} (requires >= 2 teams)`
                    );
                  }
                  [t1Packed, t2Packed] = item.smokeTeams;
                } else {
                  ({t1Packed, t2Packed} = await sim.sampleRandomPair(
                    item.format,
                    '1,2,3,4',
                    '5,6,7,8',
                    item.version
                  ));
                }
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                const detail = `Diagnostic test setup fault in ${item.format}: ${msg}`;
                this.notifyAlert({
                  key: 'smoke-infra',
                  message:
                    `Diagnostic test infrastructure error for ${sub.agentSlug} ${sub.version}`,
                  detail,
                });
                throw err;
              }
            }

            const gameStartMillis = Date.now();
            const sendUtm = engine.shouldSendUtm(
              item.team === 'random',
              sub.agentSlug,
              sub.version
            );
            const game = new arbiter.TimeSlicedArenaGame({
              format: item.format,
              version: item.version,
              bestOf: 1,
              selfProvidedTeam: item.team === 'byot',
              seed: '1,2,3,4',
              p1: {spec: candidateSpec, teamPacked: t1Packed, sendUtm},
              p2: {spec: candidateSpec, teamPacked: t2Packed, sendUtm},
              recordAiLogs: true,
              liveInfo: true,
              maxTurns: this.maxTurns,
              maxWallMillis:
                this.diagnosticWallCapMillis ?? engine.diagnosticWallCapMillis(item.format),
              stderrCapture: engine.DIAGNOSTIC_STDERR_LIMITS,
              devMode: this.devMode,
              onTurn: info => {
                if (!this.client.sendDiagnosticLive || diagnosticFinished) return;
                const p1Label = `${sub.agentName} (P1)`;
                const p2Label = `${sub.agentName} (P2)`;
                const lines = arbiter
                  .rewriteBlindPlayerNames(info.omniscientLog, p1Label, p2Label)
                  .split('\n');
                const payload: arena.DiagnosticLivePayload = {
                  versionId: sub.versionId,
                  agentId: sub.agentId,
                  agentSlug: sub.agentSlug,
                  agentName: sub.agentName,
                  version: sub.version,
                  format: item.format,
                  targetName: item.name,
                  phase: info.phase,
                  turn: info.turn,
                  activeSlot: info.activeSlot,
                  turnStartedAt: info.turnStartedAt,
                  turnBudgetSeconds: info.turnBudgetSeconds,
                  incrementSeconds: info.incrementSeconds,
                  p1: {
                    name: p1Label,
                    version: sub.version,
                    bankSeconds: info.p1.bankSeconds,
                    thinking: info.activeSlot === 'p1',
                    peakRam: info.p1.ram,
                    ...(info.p1.info !== undefined ? {info: info.p1.info} : {}),
                  },
                  p2: {
                    name: p2Label,
                    version: sub.version,
                    bankSeconds: info.p2.bankSeconds,
                    thinking: info.activeSlot === 'p2',
                    peakRam: info.p2.ram,
                    ...(info.p2.info !== undefined ? {info: info.p2.info} : {}),
                  },
                  lines,
                  ...(info.winHistory?.length ? {winHistory: info.winHistory} : {}),
                };
                const next = diagnosticChain.then(() => {
                  if (diagnosticFinished) return;
                  return this.client.sendDiagnosticLive?.(payload)
                    .then(() => undefined)
                    .catch(() => undefined);
                });
                diagnosticChain = next;
                return next;
              },
            });
            const res = await game.run();
            const gameDurationMillis = Math.max(1, Date.now() - gameStartMillis);
            const diagLog = arbiter.rewriteBlindPlayerNames(
              res.omniscientLog,
              `${sub.agentName} (P1)`,
              `${sub.agentName} (P2)`
            );
            const infoStatus = engine.classifyInfoStatus(
              engine.mergeInfoCompliance(res.p1.infoCompliance, res.p2.infoCompliance)
            );
            diagnostics.push({
              ladderId: item.ladderId,
              format: item.format,
              turns: res.turns,
              endReason: res.endReason,
              durationMillis: gameDurationMillis,
              battleLog: engine.truncateDiagnosticLog(diagLog),
              infoStatus,
              ...(res.p1.stderr ? {p1Stderr: res.p1.stderr} : {}),
              ...(res.p2.stderr ? {p2Stderr: res.p2.stderr} : {}),
              ...(res.p1.cpuCores !== undefined ? {p1CpuCores: res.p1.cpuCores} : {}),
              ...(res.p2.cpuCores !== undefined ? {p2CpuCores: res.p2.cpuCores} : {}),
              ...(res.p1.gpuPercent !== undefined ? {p1GpuPercent: res.p1.gpuPercent} : {}),
              ...(res.p2.gpuPercent !== undefined ? {p2GpuPercent: res.p2.gpuPercent} : {}),
              ...(res.p1.peakRam > 0 ? {p1PeakRam: Math.round(res.p1.peakRam)} : {}),
              ...(res.p2.peakRam > 0 ? {p2PeakRam: Math.round(res.p2.peakRam)} : {}),
            });

            const verdict = engine.classifySmokeGame(res, {
              label: 'Diagnostic test',
              format: item.format,
              selfPlay: true,
              p1Stderr: res.p1.stderr,
              p2Stderr: res.p2.stderr,
            });
            if (verdict.kind === 'infra') {
              this.notifyAlert({
                key: 'smoke-infra',
                message:
                  `Diagnostic test infrastructure error for ${sub.agentSlug} ${sub.version}`,
                detail: verdict.message,
              });
              throw new Error(verdict.message);
            }
            if (verdict.kind === 'fail') {
              smokeError = verdict.message;
              break;
            }
            engine.recordSmokeTelemetry(smokeTelemetry, res.p1);
            engine.recordSmokeTelemetry(smokeTelemetry, res.p2);
          }
          keepStaged = smokeError === undefined;
          smokeDurationMillis = Math.max(1, Date.now() - smokeStartMillis);
        } catch (err) {
          threw = true;
          throw err;
        } finally {
          // Keep passed ladder builds staged locally on SSD (not yet archived to
          // `/Volumes/Archive`) so Activation archives directly without re-downloading and
          // one-time auth tokens can be scrubbed immediately after diagnostic fetch. Delete
          // failed/errored builds immediately.
          if (!keepStaged) {
            this.cleanupUnpackedAgent(mode, targetId);
          }
          diagnosticFinished = true;
          await diagnosticChain;
          if (threw) {
            if (this.client.sendDiagnosticLive) {
              await this.client.sendDiagnosticLive({
                done: true,
                agentId: sub.agentId,
                versionId: sub.versionId,
              }).catch(() => undefined);
            }
            if (mode === 'container') {
              await this.maybeRecyclePodmanVm();
            }
          }
        }

        try {
          if (smokeError) {
            // Report submission status before emitting diagnostic `done` so `/account/` SSE
            // reloads only after SQLite already reflects the `failed`/`staged` transition.
            reportedStatus = await this.reportSubmissionOrOutbox({
              versionId: sub.versionId,
              smokeStatus: 'failed',
              ...(resolvedSha256 ? {sha256: resolvedSha256} : {}),
              smokeError,
              ...(diagnostics.length ? {diagnostics} : {}),
            });
            if (reportedStatus) {
              smokeHeartbeatActive = false;
            }
            continue;
          }

          this.stateDb.upsertLocalAgent({
            versionId: sub.versionId,
            agentId: sub.agentId,
            slug: sub.agentSlug,
            version: sub.version,
            mode,
            target: targetId,
            residency: 'staged',
            unpackedBytes,
          });

          reportedStatus = await this.reportSubmissionOrOutbox({
            versionId: sub.versionId,
            smokeStatus: 'staged',
            ...(resolvedSha256 ? {sha256: resolvedSha256} : {}),
            unpackedBytes,
            smokeDurationMillis,
            smokeInitMillis: Math.max(1, smokeTelemetry.maxInitMillis),
            ...(smokeTelemetry.maxTeamPreviewMillis !== undefined
              ? {smokeTeamPreviewMillis: Math.max(1, smokeTelemetry.maxTeamPreviewMillis)}
              : {}),
            smokeTurnMillis: Math.max(1, smokeTelemetry.maxTurnMillis),
            ...(smokeTelemetry.maxPeakRam > 0 ? {smokePeakRam: smokeTelemetry.maxPeakRam} : {}),
            ...(diagnostics.length ? {diagnostics} : {}),
          });
          if (reportedStatus) {
            smokeHeartbeatActive = false;
          }
        } finally {
          // `POST /api/arena/submission-status` clears live diagnostics and broadcasts `done`
          // once committed; only send an explicit `done` if status delivery fell back to outbox.
          if (!reportedStatus && this.client.sendDiagnosticLive) {
            await this.client.sendDiagnosticLive({
              done: true,
              agentId: sub.agentId,
              versionId: sub.versionId,
            }).catch(() => undefined);
          }
          if (mode === 'container') {
            await this.maybeRecyclePodmanVm();
          }
        }
      }
    } finally {
      if (smokeHeartbeatActive) {
        await this.client.sendHeartbeat({
          idle: true,
          ...(this.draining || this.isRestarting?.() ? {restarting: true} : {}),
          scheduler: this.getSchedulerSnapshot(),
        }).catch(() => undefined);
      }
    }

    return processed;
  }

  private async deliverOrOutbox<T extends db.OutboxPayload>(
    endpoint: 'submission-status' | 'match-complete',
    payload: T,
    send: (p: T) => Promise<void>,
    rejectLabel: string
  ): Promise<boolean> {
    if (this.stateDb.listOutbox(1).length > 0) {
      await this.flushOutbox();
      if (this.stateDb.listOutbox(1).length > 0) {
        this.stateDb.enqueueOutbox(endpoint, payload);
        return false;
      }
    }
    try {
      await send(payload);
      return true;
    } catch (err) {
      if (isPermanentClientError(err)) {
        console.error(`${rejectLabel} permanently rejected by server:`, err);
        return false;
      }
      this.stateDb.enqueueOutbox(endpoint, payload);
      return false;
    }
  }

  private reportSubmissionOrOutbox(payload: arena.SubmissionStatusPayload): Promise<boolean> {
    return this.deliverOrOutbox(
      'submission-status',
      payload,
      p => this.sendSubmissionStatus(p),
      'Submission status'
    );
  }

  private async completeMatchOrOutbox(payload: arena.MatchCompletePayload): Promise<void> {
    await this.deliverOrOutbox(
      'match-complete',
      payload,
      p => this.sendMatchComplete(p),
      'Match completion'
    );
  }

  private toHarvestedEntries(
    packedTeams: readonly string[],
    format: string
  ): teams.HarvestedPoolEntry[] {
    const clean = toID(format);
    return packedTeams.map((packed, idx) => ({
      id: `team-${idx + 1}`,
      canonicalPacked: packed.trim(),
      speciesIds: teams.extractSpeciesIdsFromPacked(packed.trim(), clean),
    }));
  }

  seedLadderMetadata(ladders: readonly LadderSnapshot[]): void {
    for (const ladder of ladders) {
      if (ladder.version) this.versionByLadderId.set(ladder.id, ladder.version);
      this.teamModeByLadderId.set(ladder.id, ladder.team);
      this.statusByLadderId.set(ladder.id, ladder.status);
    }
  }

  private async loadHarvestedTeamsForLadder(
    ladderId: string,
    format: string
  ): Promise<teams.HarvestedPoolEntry[]> {
    const cached = this.harvestedCache.get(ladderId);
    const localFile = path.join(this.dirs.teams, `${ladderId}.txt`);
    let localLines: string[] | undefined;
    let localEtag = cached?.etag;
    if (!cached && fs.existsSync(localFile)) {
      const lines = fs.readFileSync(localFile, 'utf8')
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(Boolean);
      if (lines.length >= 2) {
        localLines = lines;
        const digest = crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
        localEtag = `"${digest}"`;
      } else {
        fs.rmSync(localFile, {force: true});
      }
    }

    try {
      const remote = await this.client.getLadderTeams(ladderId, localEtag);
      if (remote.notModified) {
        if (cached) return cached.entries;
        if (localLines && localEtag) {
          const entries = this.toHarvestedEntries(localLines, format);
          this.harvestedCache.set(ladderId, {etag: localEtag, entries});
          return entries;
        }
      }
      const cleanTeams = remote.teams.map(t => t.trim()).filter(Boolean);
      if (cleanTeams.length < 2) {
        throw new Error(`Ladder '${ladderId}' returned fewer than 2 harvested teams`);
      }
      fs.mkdirSync(this.dirs.teams, {recursive: true, mode: 0o700});
      writeFileAtomic(localFile, `${cleanTeams.join('\n')}\n`);
      fs.chmodSync(localFile, 0o600);
      const digest = crypto.createHash('sha256').update(cleanTeams.join('\n')).digest('hex');
      const entries = this.toHarvestedEntries(cleanTeams, format);
      this.harvestedCache.set(ladderId, {etag: `"${digest}"`, entries});
      return entries;
    } catch (err) {
      if (cached) return cached.entries;
      if (localLines && localEtag) {
        const entries = this.toHarvestedEntries(localLines, format);
        this.harvestedCache.set(ladderId, {etag: localEtag, entries});
        return entries;
      }
      throw err;
    }
  }

  private async sampleMatchTeams(
    ladder: LadderSnapshot,
    p1VersionId: number,
    p1AgentId: number,
    p2VersionId: number,
    p2AgentId: number
  ): Promise<{
    t1: string;
    t2: string;
    t1Label?: string;
    t2Label?: string;
  }> {
    if (ladder.team === 'pools') {
      const pool = teams.buildCanonicalTeamPool(ladder.roster ?? [], ladder.format);
      const balance = teams.buildPoolsBalance({
        p1VersionId,
        p2VersionId,
        pairAggregates: ladder.pairAggregates,
        poolExposure: ladder.poolExposure,
        roster: ladder.roster,
        format: ladder.format,
      });
      const sampled = teams.samplePoolsPair(
        pool,
        p1AgentId,
        p2AgentId,
        randomInt,
        ladder.min,
        balance
      );
      return {
        t1: sampled.t1Packed,
        t2: sampled.t2Packed,
        t1Label: sampled.t1Label,
        t2Label: sampled.t2Label,
      };
    }
    if (ladder.team === 'harvested') {
      const pool = await this.loadHarvestedTeamsForLadder(ladder.id, ladder.format);
      const {t1Packed, t2Packed} = teams.sampleHarvestedPair(pool, randomInt);
      return {t1: t1Packed, t2: t2Packed};
    }
    const seed1 = this.randomPrngSeed();
    const seed2 = this.randomPrngSeed();
    const {t1Packed, t2Packed} = await sim.sampleRandomPair(
      ladder.format,
      seed1,
      seed2,
      ladder.version
    );
    return {t1: t1Packed, t2: t2Packed};
  }

  private writeArchivedGameLog(
    ladderId: string,
    matchId: string,
    suffix: string,
    log: string,
    daySeconds: number
  ) {
    try {
      logArchive.writeArchivedGameLog(this.dirs.logs, ladderId, matchId, suffix, log, daySeconds);
      if (this.archiveLogWriteAlerted) {
        this.archiveLogWriteAlerted = false;
        this.notifyAlert({
          key: 'archive-log-write',
          message: 'Battle log archive writes recovered.',
          resolved: true,
        });
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(
        `Failed writing battle log to archive (${ladderId}/${matchId}${suffix}.log.json):`,
        err
      );
      this.archiveLogWriteAlerted = true;
      this.notifyAlert({
        key: 'archive-log-write',
        message: `Failed writing battle log to archive (${ladderId}/${matchId}${suffix}.log.json)`,
        detail: errMsg,
      });
    }
  }

  private readArchivedGameLog(
    ladderId: string,
    matchId: string,
    suffix: string,
    daySeconds: number
  ): string | undefined {
    return logArchive.readArchivedGameLog(this.dirs.logs, ladderId, matchId, suffix, daySeconds);
  }

  // The coordinator owns daily `.tar.zst` log compression for all ladders on UTC day rollover
  // (plus flat `<ladderId>-logs.tar.zst` assembly/upload for `random` and `settling`/`archived`
  // `pools` / `byot` ladders). `archive.sh` owns `/Volumes/Archive` mount checks, SQLite
  // `.backup`/zstd, monthly `.tar.zst` rollups, and GCS.
  compressCompletedDays(ladderId: string, excludeDay?: string): boolean {
    return logArchive.compressCompletedDaysInDir(this.dirs.logs, ladderId, {
      excludeDay,
      preset: this.devMode ? 'fast' : 'solid',
      onError: (day, dayArchive, err) => {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.error(`Failed to compress daily archive ${dayArchive}:`, err);
        this.notifyAlert({
          key: `archive-zst:${ladderId}`,
          message: `Daily log compression failed for ${ladderId} (${day})`,
          detail: errMsg,
        });
      },
    });
  }

  private hasLocalArchiveMembers(ladderId: string): boolean {
    return logArchive.hasLocalArchiveMembers(this.dirs.logs, ladderId);
  }

  private needsArchivedFinalization(ladderId: string): boolean {
    return logArchive.needsArchivedFinalization(this.dirs.logs, ladderId);
  }

  private async finalizeArchivedLadder(
    ladderId: string,
    nowSeconds: number,
    ignoreCooldown = false
  ): Promise<boolean> {
    if (!ignoreCooldown) {
      const retryAfter = this.archivePublishCooldownByLadder.get(ladderId);
      if (retryAfter !== undefined && nowSeconds < retryAfter) return false;
    }
    const ok = await this.publishLadderArchive(ladderId);
    if (ok || !this.hasLocalArchiveMembers(ladderId)) {
      this.settlingDeferredLadders.delete(ladderId);
      return ok;
    }
    this.archivePublishCooldownByLadder.set(
      ladderId,
      nowSeconds + BROKEN_AGENT_COOLDOWN_SECONDS
    );
    return false;
  }

  async publishLadderArchive(
    ladderId: string,
    excludeDay?: string,
    preset: archive.CompressionPreset = this.devMode ? 'fast' : 'solid'
  ): Promise<boolean> {
    const ladderDir = path.join(this.dirs.logs, ladderId);
    if (!fs.existsSync(ladderDir)) return false;

    this.compressCompletedDays(ladderId, excludeDay);

    const archiveMembers = logArchive.listLadderArchiveMembers(ladderDir);
    if (archiveMembers.length === 0) return false;

    const archivePath = path.join(ladderDir, `${ladderId}-logs.tar.zst`);
    try {
      const inputPaths = archiveMembers.map(rel => path.join(ladderDir, rel));
      const count = await archive.mergeTarZst(inputPaths, archivePath, {preset});
      if (count === 0) return false;
      const bytes = fs.readFileSync(archivePath);
      await this.client.uploadLadderArchive(ladderId, bytes);
      if (excludeDay === undefined) {
        logArchive.markArchiveFinalized(ladderDir);
      }
      this.archivePublishCooldownByLadder.delete(ladderId);
      return true;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(`Failed to build/upload ${ladderId}-logs.tar.zst:`, err);
      this.notifyAlert({
        key: `archive-upload:${ladderId}`,
        message: `Ladder archive upload failed for ${ladderId}`,
        detail: errMsg,
      });
      return false;
    }
  }

  async publishPoolsLadders(
    ladderIds: readonly string[],
    nowSeconds = Math.floor(Date.now() / 1000),
    shouldYield?: () => boolean,
    settlingIds?: ReadonlySet<string>,
    archivedIds: readonly string[] = []
  ): Promise<number> {
    if (this.draining || shouldYield?.()) return 0;
    const today = formatUtcDate(nowSeconds);
    const targets = new Set<string>(ladderIds);
    for (const archivedId of archivedIds) {
      if (targets.has(archivedId)) continue;
      if (this.needsArchivedFinalization(archivedId)) {
        targets.add(archivedId);
      }
    }
    let published = 0;
    for (const ladderId of targets) {
      if (this.draining || shouldYield?.()) break;
      const retryAfter = this.archivePublishCooldownByLadder.get(ladderId);
      if (retryAfter !== undefined && nowSeconds < retryAfter) continue;
      const isSettling = Boolean(settlingIds?.has(ladderId));
      // For `settling` ladders, exclude today's active log directory so ongoing matches are never
      // packed-and-deleted before UTC rollover; `archived` ladders pack all remaining days solid.
      const excludeDay = isSettling ? today : undefined;
      const preset: archive.CompressionPreset = this.devMode
        ? 'fast'
        : isSettling ? 'rolling' : 'solid';
      const ok = await this.publishLadderArchive(ladderId, excludeDay, preset);
      if (ok) {
        published++;
        if (isSettling) {
          this.lastArchivedDayByLadder.set(ladderId, today);
        } else {
          this.settlingDeferredLadders.delete(ladderId);
        }
      } else {
        this.archivePublishCooldownByLadder.set(
          ladderId,
          nowSeconds + BROKEN_AGENT_COOLDOWN_SECONDS
        );
      }
    }
    return published;
  }

  private async maybeArchiveOnDayRollover(
    ladderId: string,
    teamMode: db.TeamMode,
    ladderStatus: LadderSnapshot['status'],
    nowSeconds: number
  ): Promise<void> {
    const today = formatUtcDate(nowSeconds);
    const prev = this.lastArchivedDayByLadder.get(ladderId);
    if (prev === today) return;
    this.lastArchivedDayByLadder.set(ladderId, today);
    const compressed = this.compressCompletedDays(ladderId, today);
    const isRollingPublic =
      teamMode === 'random' ||
      ((teamMode === 'pools' || teamMode === 'byot') && ladderStatus === 'settling');
    if (isRollingPublic && (compressed || prev !== undefined)) {
      await this.publishLadderArchive(ladderId, today, this.devMode ? 'fast' : 'rolling');
    }
  }

  private static isFaultThresholdExceeded(counter: LadderFaultCounter): boolean {
    const faultRate = counter.totalGames > 0 ? counter.totalFaults / counter.totalGames : 0;
    // 5 consecutive matches = 10 consecutive games (`recordAgentGameFault` is per-game).
    return counter.consecutiveFaults >= 10 || (counter.totalGames >= 10 && faultRate > 0.20);
  }

  private recordAgentGameFault(
    versionId: number,
    faulted: boolean,
    nowSeconds: number
  ): LadderFaultCounter {
    const persisted = this.stateDb.recordAgentGameResult(versionId, faulted, nowSeconds);
    if (persisted) {
      const counter: LadderFaultCounter = {
        totalGames: persisted.totalGames,
        totalFaults: persisted.totalFaults,
        consecutiveFaults: persisted.consecutiveFaults,
      };
      this.faultCounters.set(versionId, counter);
      return counter;
    }
    let counter = this.faultCounters.get(versionId);
    if (!counter) {
      counter = {totalGames: 0, totalFaults: 0, consecutiveFaults: 0};
      this.faultCounters.set(versionId, counter);
    }
    counter.totalGames++;
    if (faulted) {
      counter.totalFaults++;
      counter.consecutiveFaults++;
    } else {
      counter.consecutiveFaults = 0;
    }
    return counter;
  }

  private async checkAndQuarantineIfFaulty(
    ladderId: string,
    versionId: number,
    lastReason: string
  ) {
    const row = this.stateDb.getLocalAgent(versionId);
    const counter = row
      ? {
        totalGames: row.totalGames,
        totalFaults: row.totalFaults,
        consecutiveFaults: row.consecutiveFaults,
      }
      : (this.faultCounters.get(versionId) ?? {
        totalGames: 0,
        totalFaults: 0,
        consecutiveFaults: 0,
      });

    if (Coordinator.isFaultThresholdExceeded(counter)) {
      this.quarantinedVersions.add(versionId);
      await this.reportSubmissionOrOutbox({
        versionId,
        smokeStatus: 'quarantined',
        smokeError:
          `Auto-quarantined on ${ladderId} (${counter.totalFaults}/${counter.totalGames} faults, ` +
          `${counter.consecutiveFaults} consecutive; last=${lastReason})`,
      });
    }
  }

  private pendingQuarantineVersionIds(): Set<number> {
    const pending = new Set<number>();
    for (const item of this.stateDb.listOutbox()) {
      if (item.endpoint !== 'submission-status') continue;
      try {
        const parsed = JSON.parse(item.payloadJson) as arena.SubmissionStatusPayload;
        if (parsed.smokeStatus === 'quarantined') pending.add(parsed.versionId);
      } catch {}
    }
    return pending;
  }

  private syncQuarantineResets(
    ladders: readonly LadderSnapshot[],
    quarantinedVersionIds: readonly number[] = []
  ) {
    const serverQuarantined = new Set<number>(quarantinedVersionIds);
    for (const ladder of ladders) {
      for (const e of ladder.entries) {
        if (e.role === 'quarantined') serverQuarantined.add(e.versionId);
      }
    }
    for (const vid of serverQuarantined) {
      this.quarantinedVersions.add(vid);
    }

    const pendingOutboxQuarantine = this.pendingQuarantineVersionIds();
    const seenActive = new Set<number>();
    for (const ladder of ladders) {
      for (const e of ladder.entries) {
        if (e.role !== 'champion' && e.role !== 'challenger') continue;
        if (seenActive.has(e.versionId)) continue;
        seenActive.add(e.versionId);
        if (serverQuarantined.has(e.versionId) || pendingOutboxQuarantine.has(e.versionId)) {
          continue;
        }
        const row = this.stateDb.getLocalAgent(e.versionId);
        const exceededBeforeRestart = row !== undefined && Coordinator.isFaultThresholdExceeded({
          totalGames: row.totalGames,
          totalFaults: row.totalFaults,
          consecutiveFaults: row.consecutiveFaults,
        });
        if (this.quarantinedVersions.has(e.versionId) || exceededBeforeRestart) {
          // Admin ran `unquarantine`: clear local fault history so a single subsequent hiccup
          // does not immediately re-trigger the 20% historical fault-rate threshold.
          this.quarantinedVersions.delete(e.versionId);
          this.faultCounters.delete(e.versionId);
          this.stateDb.resetAgentFaults(e.versionId);
        }
      }
    }
  }

  getSchedulerSnapshot(nowSeconds = Math.floor(Date.now() / 1000)): arena.SchedulerSnapshot {
    const {globalMatchCount, lastMatchByLadder} = this.stateDb.getLadderSequenceSummary();
    const hotVersionIds: number[] = [];
    const unavailable = new Set<number>(this.lastUnavailableVersions);
    for (const {versionId, residency} of this.stateDb.listLocalAgentResidencies()) {
      if (residency === 'hot') {
        hotVersionIds.push(versionId);
        unavailable.delete(versionId);
      } else if (residency === 'cold') {
        unavailable.delete(versionId);
      } else if (residency === 'staged') {
        unavailable.add(versionId);
      }
    }
    for (const [vid, until] of this.brokenUntilByVersion) {
      if (nowSeconds < until) unavailable.add(vid);
      else unavailable.delete(vid);
    }
    return {
      globalMatchCount,
      lastMatchByLadder,
      hotVersionIds,
      unavailableVersionIds: Array.from(unavailable),
    };
  }

  private async sendMatchHeartbeat(
    match: MirrorMatchContext,
    frame: MirrorHeartbeatFrame
  ): Promise<void> {
    const seq = ++this.heartbeatSeq;
    // Never spawn host probe subprocesses during mid-turn `/info` broadcasts while an agent
    // is actively thinking on the clock.
    const sysInfo = frame.midTurnInfo ? undefined : await this.getSystemInfo?.();
    const scheduler = frame.midTurnInfo
      ? undefined
      : (match.scheduler ?? this.getSchedulerSnapshot());
    await this.client.sendHeartbeat({
      heartbeatSeq: seq,
      matchId: match.id,
      ladderId: match.ladderId,
      format: match.format,
      game: frame.game,
      ...(frame.bestOf !== undefined ? {bestOf: frame.bestOf} : {}),
      ...(frame.swapped !== undefined ? {swapped: frame.swapped} : {}),
      ...(frame.phase ? {phase: frame.phase} : {}),
      turn: frame.turn,
      activeSlot: frame.activeSlot,
      startedAt: match.startedAt,
      turnStartedAt: frame.turnStartedAt,
      turnBudgetSeconds: frame.turnBudgetSeconds,
      incrementSeconds: frame.incrementSeconds,
      ...(frame.summaries?.length ? {summaries: frame.summaries} : {}),
      ...(match.pick ? {pick: match.pick} : {}),
      p1: {
        slug: match.p1.slug,
        name: match.p1.name,
        version: match.p1.version,
        bankSeconds: frame.p1.bankSeconds,
        ...(frame.p1.initMillis !== undefined ? {initMillis: frame.p1.initMillis} : {}),
        ...(frame.p1.teamPreviewMillis !== undefined
          ? {teamPreviewMillis: frame.p1.teamPreviewMillis}
          : {}),
        lastTurnMillis: frame.p1.lastTurnMillis,
        meanTurnMillis: frame.p1.meanTurnMillis,
        ram: frame.p1.ram,
        ...(frame.p1.cpuCores !== undefined ? {cpuCores: frame.p1.cpuCores} : {}),
        ...(frame.p1.gpuPercent !== undefined ? {gpuPercent: frame.p1.gpuPercent} : {}),
        ...(frame.p1.team ? {team: frame.p1.team} : {}),
        ...(frame.p1.info ? {info: frame.p1.info} : {}),
      },
      p2: {
        slug: match.p2.slug,
        name: match.p2.name,
        version: match.p2.version,
        bankSeconds: frame.p2.bankSeconds,
        ...(frame.p2.initMillis !== undefined ? {initMillis: frame.p2.initMillis} : {}),
        ...(frame.p2.teamPreviewMillis !== undefined
          ? {teamPreviewMillis: frame.p2.teamPreviewMillis}
          : {}),
        lastTurnMillis: frame.p2.lastTurnMillis,
        meanTurnMillis: frame.p2.meanTurnMillis,
        ram: frame.p2.ram,
        ...(frame.p2.cpuCores !== undefined ? {cpuCores: frame.p2.cpuCores} : {}),
        ...(frame.p2.gpuPercent !== undefined ? {gpuPercent: frame.p2.gpuPercent} : {}),
        ...(frame.p2.team ? {team: frame.p2.team} : {}),
        ...(frame.p2.info ? {info: frame.p2.info} : {}),
      },
      ...(frame.viewer
        ? {
          viewer: {
            ...(frame.viewer.lines ? {lines: frame.viewer.lines} : {}),
            ...(frame.viewer.p1Pokemon ? {p1: {pokemon: frame.viewer.p1Pokemon}} : {}),
            ...(frame.viewer.p2Pokemon ? {p2: {pokemon: frame.viewer.p2Pokemon}} : {}),
          },
        }
        : {}),
      ...(frame.winHistory && frame.winHistory.length > 0 ? {winHistory: frame.winHistory} : {}),
      ...(this.draining || this.isRestarting?.() ? {restarting: true} : {}),
      ...(sysInfo ? {system: sysInfo} : {}),
      ...(scheduler ? {scheduler} : {}),
    }).catch(() => undefined);
  }

  private async runGame2AndFinalize(
    match: MirrorMatchContext,
    game1: MirrorGame1Summary
  ): Promise<{aborted: boolean}> {
    const g1WinnerSlot = game1.outcome === 'W'
      ? ('p1' as const)
      : game1.outcome === 'L'
        ? ('p2' as const)
        : undefined;
    const game1Summary: arena.LiveGameSummaryInput = {
      ...(g1WinnerSlot ? {winnerSlot: g1WinnerSlot} : {}),
      turns: game1.turns,
      endReason: game1.endReason,
      p1: {
        bankSeconds: game1.p1.bankSeconds,
        ...(game1.p1.initMillis !== undefined ? {initMillis: Math.round(game1.p1.initMillis)} : {}),
        ...(game1.p1.teamPreviewMillis !== undefined
          ? {teamPreviewMillis: Math.round(game1.p1.teamPreviewMillis)}
          : {}),
        meanTurnMillis: Math.round(game1.p1.meanTurnMillis),
        ram: game1.p1.peakRam,
        ...(game1.p1.cpuCores !== undefined ? {cpuCores: game1.p1.cpuCores} : {}),
        ...(game1.p1.gpuPercent !== undefined ? {gpuPercent: game1.p1.gpuPercent} : {}),
        ...(match.p1.teamLabel ? {team: match.p1.teamLabel} : {}),
        ...(game1.p1.pokemon?.length ? {pokemon: game1.p1.pokemon} : {}),
      },
      p2: {
        bankSeconds: game1.p2.bankSeconds,
        ...(game1.p2.initMillis !== undefined ? {initMillis: Math.round(game1.p2.initMillis)} : {}),
        ...(game1.p2.teamPreviewMillis !== undefined
          ? {teamPreviewMillis: Math.round(game1.p2.teamPreviewMillis)}
          : {}),
        meanTurnMillis: Math.round(game1.p2.meanTurnMillis),
        ram: game1.p2.peakRam,
        ...(game1.p2.cpuCores !== undefined ? {cpuCores: game1.p2.cpuCores} : {}),
        ...(game1.p2.gpuPercent !== undefined ? {gpuPercent: game1.p2.gpuPercent} : {}),
        ...(match.p2.teamLabel ? {team: match.p2.teamLabel} : {}),
        ...(game1.p2.pokemon?.length ? {pokemon: game1.p2.pokemon} : {}),
      },
    };

    // Game 2 swaps sides and teams: P2 sits in slot p1 with T1, P1 sits in slot p2 with T2
    const isRandom = match.teamMode === 'random';
    const ladderStatus =
      match.ladderStatus ?? this.statusByLadderId.get(match.ladderId) ?? 'active';
    const isPublicLive = arena.isLadderPublic({team: match.teamMode, status: ladderStatus});
    const g2Game = new arbiter.TimeSlicedArenaGame({
      format: match.format,
      version: match.version ?? this.versionByLadderId.get(match.ladderId),
      seed: match.seed,
      p1: {
        spec: match.p2.spec,
        teamPacked: match.p1.teamPacked,
        sendUtm: engine.shouldSendUtm(isRandom, match.p2.slug, match.p2.version),
      },
      p2: {
        spec: match.p1.spec,
        teamPacked: match.p2.teamPacked,
        sendUtm: engine.shouldSendUtm(isRandom, match.p1.slug, match.p1.version),
      },
      recordAiLogs: true,
      liveInfo: isPublicLive,
      maxTurns: this.maxTurns,
      devMode: this.devMode,
      onTurn: async info => {
        const lines = isPublicLive && info.omniscientLog
          ? arbiter.rewriteBlindPlayerNames(info.omniscientLog, match.p2.name, match.p1.name)
            .split('\n')
          : undefined;
        const winHistory = swapWinHistory(info.winHistory);
        const p1Info = heartbeatSlotInfo(info.p2.info, isPublicLive);
        const p2Info = heartbeatSlotInfo(info.p1.info, isPublicLive);
        await this.sendMatchHeartbeat(match, {
          game: 2,
          phase: info.phase,
          turn: info.turn,
          activeSlot: info.activeSlot === 'p1' ? 'p2' : 'p1',
          turnStartedAt: info.turnStartedAt,
          turnBudgetSeconds: info.turnBudgetSeconds,
          incrementSeconds: info.incrementSeconds,
          ...(info.midTurnInfo ? {midTurnInfo: true} : {}),
          summaries: [game1Summary],
          p1: {
            bankSeconds: info.p2.bankSeconds,
            initMillis: info.p2.initMillis,
            teamPreviewMillis: info.p2.teamPreviewMillis,
            lastTurnMillis: info.p2.lastTurnMillis,
            meanTurnMillis: info.p2.meanTurnMillis,
            ram: info.p2.ram,
            ...(info.p2.cpuCores !== undefined ? {cpuCores: info.p2.cpuCores} : {}),
            ...(info.p2.gpuPercent !== undefined ? {gpuPercent: info.p2.gpuPercent} : {}),
            team: match.p2.teamLabel,
            ...(p1Info ? {info: p1Info} : {}),
          },
          p2: {
            bankSeconds: info.p1.bankSeconds,
            initMillis: info.p1.initMillis,
            teamPreviewMillis: info.p1.teamPreviewMillis,
            lastTurnMillis: info.p1.lastTurnMillis,
            meanTurnMillis: info.p1.meanTurnMillis,
            ram: info.p1.ram,
            ...(info.p1.cpuCores !== undefined ? {cpuCores: info.p1.cpuCores} : {}),
            ...(info.p1.gpuPercent !== undefined ? {gpuPercent: info.p1.gpuPercent} : {}),
            team: match.p1.teamLabel,
            ...(p2Info ? {info: p2Info} : {}),
          },
          ...(lines || info.p1.pokemon || info.p2.pokemon
            ? {
              viewer: {
                ...(lines ? {lines} : {}),
                p1Pokemon: info.p1.pokemon,
                p2Pokemon: info.p2.pokemon,
              },
            }
            : {}),
          ...(winHistory ? {winHistory} : {}),
        });
      },
    });
    const g2StartedMillis = performance.now();
    const g2Res = await g2Game.run();
    const g2DurationMillis = Math.max(0, Math.round(performance.now() - g2StartedMillis));
    if (INFRA_VOID_REASONS.has(g2Res.endReason)) {
      this.stateDb.markMatchCheckpointStatus(match.id, 'aborted');
      return {aborted: true};
    }

    const g2OutcomeForP1: ratings.GameOutcome =
      g2Res.winner === 'p2' ? 'W' : g2Res.winner === 'p1' ? 'L' : 'T';
    const category: ratings.MatchCategory = `${game1.outcome}${g2OutcomeForP1}`;
    const completedAt = Math.floor(Date.now() / 1000);
    const g2Log = arbiter.rewriteBlindPlayerNames(
      g2Res.omniscientLog,
      match.p2.name,
      match.p1.name
    );
    const g2LogJson = engine.formatArchivedGameLogJson({
      roomid: `${match.id}b`,
      format: match.format,
      simVersion: match.version ?? this.versionByLadderId.get(match.ladderId),
      seed: match.seed,
      p1: {name: match.p2.name, teamPacked: match.p1.teamPacked, rating: match.p2.rating},
      p2: {name: match.p1.name, teamPacked: match.p2.teamPacked, rating: match.p1.rating},
      winner: g2Res.winner,
      turns: g2Res.turns,
      endReason: g2Res.endReason,
      rewrittenLog: g2Log,
      endData: g2Res.endData,
      completedAtSeconds: completedAt,
    });
    this.writeArchivedGameLog(match.ladderId, match.id, 'b', g2LogJson, match.startedAt);

    const matchTimers = await sim.getTimerSettings(match.format, match.version);
    const g2WinHistory = swapWinHistory(g2Res.winHistory);
    const g2P1Info = heartbeatSlotInfo(g2Res.p2.info, isPublicLive);
    const g2P2Info = heartbeatSlotInfo(g2Res.p1.info, isPublicLive);
    await this.sendMatchHeartbeat(match, {
      game: 2,
      turn: g2Res.turns,
      activeSlot: 'p1',
      turnStartedAt: completedAt,
      turnBudgetSeconds: matchTimers.maxPerTurnSeconds,
      incrementSeconds: matchTimers.addPerTurnSeconds,
      summaries: [game1Summary],
      p1: {
        bankSeconds: g2Res.p2.bankSeconds,
        lastTurnMillis: g2Res.p2.lastTurnMillis,
        meanTurnMillis: g2Res.p2.meanTurnMillis,
        ram: g2Res.p2.peakRam,
        ...(g2Res.p2.cpuCores !== undefined ? {cpuCores: g2Res.p2.cpuCores} : {}),
        ...(g2Res.p2.gpuPercent !== undefined ? {gpuPercent: g2Res.p2.gpuPercent} : {}),
        team: match.p2.teamLabel,
        ...(g2P1Info ? {info: g2P1Info} : {}),
      },
      p2: {
        bankSeconds: g2Res.p1.bankSeconds,
        lastTurnMillis: g2Res.p1.lastTurnMillis,
        meanTurnMillis: g2Res.p1.meanTurnMillis,
        ram: g2Res.p1.peakRam,
        ...(g2Res.p1.cpuCores !== undefined ? {cpuCores: g2Res.p1.cpuCores} : {}),
        ...(g2Res.p1.gpuPercent !== undefined ? {gpuPercent: g2Res.p1.gpuPercent} : {}),
        team: match.p1.teamLabel,
        ...(g2P2Info ? {info: g2P2Info} : {}),
      },
      ...(isPublicLive || g2Res.p1.pokemon || g2Res.p2.pokemon
        ? {
          viewer: {
            ...(isPublicLive ? {lines: g2Log.split('\n')} : {}),
            p1Pokemon: g2Res.p1.pokemon,
            p2Pokemon: g2Res.p2.pokemon,
          },
        }
        : {}),
      ...(g2WinHistory ? {winHistory: g2WinHistory} : {}),
    });

    const sendLogs = match.teamMode === 'random' || match.teamMode === 'pools';
    const g1Log = sendLogs
      ? (game1.log ?? this.readArchivedGameLog(match.ladderId, match.id, 'a', match.startedAt))
      : undefined;

    const p1 = {g1: summarizeGameStats(game1.p1), g2: summarizeGameStats(g2Res.p2)};
    const p2 = {g1: summarizeGameStats(game1.p2), g2: summarizeGameStats(g2Res.p1)};
    const g2Health = arena.extractBattlePokemonHealth({
      format: match.format,
      p1Pokemon: g2Res.p2.pokemon,
      p2Pokemon: g2Res.p1.pokemon,
      finished: true,
    });
    const p1Errors = sumProtocolErrors(p1.g1.errors, p1.g2.errors);
    const p2Errors = sumProtocolErrors(p2.g1.errors, p2.g2.errors);

    const payload: arena.MatchCompletePayload = {
      match: {
        id: match.id,
        ladderId: match.ladderId,
        p1VersionId: match.p1.versionId,
        p2VersionId: match.p2.versionId,
        seed: String(match.seed),
        ...(match.p1.teamLabel ? {p1TeamLabel: match.p1.teamLabel} : {}),
        ...(match.p2.teamLabel ? {p2TeamLabel: match.p2.teamLabel} : {}),
        category,
        games: [
          {
            gameNumber: 1,
            seed: String(match.seed),
            outcome: game1.outcome,
            turns: game1.turns,
            endReason: game1.endReason,
            ...(game1.durationMillis !== undefined ? {durationMillis: game1.durationMillis} : {}),
            p1: {
              peakRam: p1.g1.peakRam,
              bankSeconds: p1.g1.bankSeconds,
              initMillis: p1.g1.initMillis,
              ...(p1.g1.teamPreviewMillis !== undefined
                ? {teamPreviewMillis: p1.g1.teamPreviewMillis}
                : {}),
              meanTurnMillis: p1.g1.meanTurnMillis,
              ...(p1.g1.cpuCores !== undefined ? {cpuCores: p1.g1.cpuCores} : {}),
              ...(p1.g1.gpuPercent !== undefined ? {gpuPercent: p1.g1.gpuPercent} : {}),
              ...(game1.p1.pokemon?.length ? {pokemon: game1.p1.pokemon} : {}),
            },
            p2: {
              peakRam: p2.g1.peakRam,
              bankSeconds: p2.g1.bankSeconds,
              initMillis: p2.g1.initMillis,
              ...(p2.g1.teamPreviewMillis !== undefined
                ? {teamPreviewMillis: p2.g1.teamPreviewMillis}
                : {}),
              meanTurnMillis: p2.g1.meanTurnMillis,
              ...(p2.g1.cpuCores !== undefined ? {cpuCores: p2.g1.cpuCores} : {}),
              ...(p2.g1.gpuPercent !== undefined ? {gpuPercent: p2.g1.gpuPercent} : {}),
              ...(game1.p2.pokemon?.length ? {pokemon: game1.p2.pokemon} : {}),
            },
            ...(game1.winHistory?.length ? {winHistory: game1.winHistory} : {}),
          },
          {
            gameNumber: 2,
            seed: String(match.seed),
            outcome: g2OutcomeForP1,
            turns: g2Res.turns,
            endReason: g2Res.endReason,
            durationMillis: g2DurationMillis,
            p1: {
              peakRam: p1.g2.peakRam,
              bankSeconds: p1.g2.bankSeconds,
              initMillis: p1.g2.initMillis,
              ...(p1.g2.teamPreviewMillis !== undefined
                ? {teamPreviewMillis: p1.g2.teamPreviewMillis}
                : {}),
              meanTurnMillis: p1.g2.meanTurnMillis,
              ...(p1.g2.cpuCores !== undefined ? {cpuCores: p1.g2.cpuCores} : {}),
              ...(p1.g2.gpuPercent !== undefined ? {gpuPercent: p1.g2.gpuPercent} : {}),
              ...(g2Health.p1.length > 0 ? {pokemon: g2Health.p1} : {}),
            },
            p2: {
              peakRam: p2.g2.peakRam,
              bankSeconds: p2.g2.bankSeconds,
              initMillis: p2.g2.initMillis,
              ...(p2.g2.teamPreviewMillis !== undefined
                ? {teamPreviewMillis: p2.g2.teamPreviewMillis}
                : {}),
              meanTurnMillis: p2.g2.meanTurnMillis,
              ...(p2.g2.cpuCores !== undefined ? {cpuCores: p2.g2.cpuCores} : {}),
              ...(p2.g2.gpuPercent !== undefined ? {gpuPercent: p2.g2.gpuPercent} : {}),
              ...(g2Health.p2.length > 0 ? {pokemon: g2Health.p2} : {}),
            },
            ...(g2WinHistory?.length ? {winHistory: g2WinHistory} : {}),
          },
        ],
        ...(p1Errors ? {p1Errors} : {}),
        ...(p2Errors ? {p2Errors} : {}),
        ...(match.startedAt > 0 ? {startedAt: match.startedAt} : {}),
        completedAt,
      },
      ...(sendLogs ? {logs: [g1Log ?? '', g2LogJson]} : {}),
    };

    await this.completeMatchOrOutbox(payload);
    // Mark checkpoint complete BEFORE archive compression/upload so an archive hiccup never
    // replays Game 2 on restart.
    this.stateDb.markMatchCheckpointStatus(match.id, 'complete', completedAt);

    await this.maybeArchiveOnDayRollover(
      match.ladderId,
      match.teamMode,
      ladderStatus,
      completedAt
    );

    const g1Fault = FAULT_REASONS.has(game1.endReason);
    const p1FaultG1 = g1Fault && game1.outcome === 'L';
    const p2FaultG1 = g1Fault && game1.outcome === 'W';
    const p1FaultG2 = isPlayerFault(g2Res, 'p2');
    const p2FaultG2 = isPlayerFault(g2Res, 'p1');

    this.recordAgentGameFault(match.p1.versionId, p1FaultG1, completedAt);
    this.recordAgentGameFault(match.p1.versionId, p1FaultG2, completedAt);
    this.recordAgentGameFault(match.p2.versionId, p2FaultG1, completedAt);
    this.recordAgentGameFault(match.p2.versionId, p2FaultG2, completedAt);

    if (p1FaultG1 || p1FaultG2) {
      await this.checkAndQuarantineIfFaulty(
        match.ladderId,
        match.p1.versionId,
        p1FaultG2 ? g2Res.endReason : game1.endReason
      );
    }
    if (p2FaultG1 || p2FaultG2) {
      await this.checkAndQuarantineIfFaulty(
        match.ladderId,
        match.p2.versionId,
        p2FaultG2 ? g2Res.endReason : game1.endReason
      );
    }

    return {aborted: false};
  }

  private async resumeAndCompleteGame2(
    cp: db.LocalMatchCheckpoint
  ): Promise<'resumed' | 'aborted'> {
    packages.ensureAgentResident(this.stateDb, cp.p1.versionId, {dirs: this.dirs});
    packages.ensureAgentResident(this.stateDb, cp.p2.versionId, {dirs: this.dirs});
    try {
      packages.evictColdAgentsIfNeeded(this.stateDb, {
        dirs: this.dirs,
        pinnedVersionIds: new Set([cp.p1.versionId, cp.p2.versionId]),
      });
    } catch (err) {
      console.warn(`Non-fatal cold-agent eviction error before resuming ${cp.id}:`, err);
    }

    const g1 = cp.g1;
    if (!g1 || INFRA_VOID_REASONS.has(g1.endReason)) {
      this.stateDb.markMatchCheckpointStatus(cp.id, 'aborted');
      return 'aborted';
    }

    const match: MirrorMatchContext = {
      id: cp.id,
      ladderId: cp.ladderId,
      format: cp.format,
      version: cp.version,
      teamMode: cp.teamMode,
      ladderStatus: this.statusByLadderId.get(cp.ladderId),
      seed: parsePrngSeed(cp.seed),
      startedAt: cp.startedAt || Math.floor(Date.now() / 1000),
      p1: {
        versionId: cp.p1.versionId,
        agentId: cp.p1.agentId,
        slug: cp.p1.slug,
        name: cp.p1.name,
        version: cp.p1.version,
        spec: this.resolveLaunchSpec(cp.p1.mode, cp.p1.target),
        teamPacked: cp.p1.teamPacked,
        teamLabel: cp.p1.teamLabel,
      },
      p2: {
        versionId: cp.p2.versionId,
        agentId: cp.p2.agentId,
        slug: cp.p2.slug,
        name: cp.p2.name,
        version: cp.p2.version,
        spec: this.resolveLaunchSpec(cp.p2.mode, cp.p2.target),
        teamPacked: cp.p2.teamPacked,
        teamLabel: cp.p2.teamLabel,
      },
      scheduler: this.getSchedulerSnapshot(),
    };

    const usedContainer = cp.p1.mode === 'container' || cp.p2.mode === 'container';
    try {
      const {aborted} = await this.runGame2AndFinalize(match, {
        outcome: g1.outcome,
        turns: g1.turns,
        endReason: g1.endReason,
        ...(g1.durationMillis !== undefined ? {durationMillis: g1.durationMillis} : {}),
        p1: {
          bankSeconds: g1.p1.bankSeconds,
          peakRam: g1.p1.ram,
          initMillis: g1.p1.initMillis,
          teamPreviewMillis: g1.p1.teamPreviewMillis,
          meanTurnMillis: g1.p1.turnMillis,
          ...(g1.p1.cpuCores !== undefined ? {cpuCores: g1.p1.cpuCores} : {}),
          ...(g1.p1.gpuPercent !== undefined ? {gpuPercent: g1.p1.gpuPercent} : {}),
          ...(g1.p1.errors ? {errors: g1.p1.errors} : {}),
          ...(g1.p1.pokemon ? {pokemon: g1.p1.pokemon} : {}),
        },
        p2: {
          bankSeconds: g1.p2.bankSeconds,
          peakRam: g1.p2.ram,
          initMillis: g1.p2.initMillis,
          teamPreviewMillis: g1.p2.teamPreviewMillis,
          meanTurnMillis: g1.p2.turnMillis,
          ...(g1.p2.cpuCores !== undefined ? {cpuCores: g1.p2.cpuCores} : {}),
          ...(g1.p2.gpuPercent !== undefined ? {gpuPercent: g1.p2.gpuPercent} : {}),
          ...(g1.p2.errors ? {errors: g1.p2.errors} : {}),
          ...(g1.p2.pokemon ? {pokemon: g1.p2.pokemon} : {}),
        },
        ...(g1.winHistory?.length ? {winHistory: g1.winHistory} : {}),
      });
      return aborted ? 'aborted' : 'resumed';
    } finally {
      if (usedContainer) {
        await this.maybeRecyclePodmanVm();
      }
    }
  }

  async playNextScheduledMatch(
    ladders: readonly LadderSnapshot[],
    quarantinedVersionIds: readonly number[] = [],
    scheduleOpts: {globalMatchCount?: number; ladderWeightEpoch?: number} = {}
  ): Promise<{matchId: string; ladderId: string} | undefined> {
    const currentSettlingDeferred = new Set<string>();
    for (const ladder of ladders) {
      if (ladder.version) this.versionByLadderId.set(ladder.id, ladder.version);
      this.teamModeByLadderId.set(ladder.id, ladder.team);
      this.statusByLadderId.set(ladder.id, ladder.status);
      if (
        (ladder.team === 'pools' || ladder.team === 'byot') &&
        ladder.status === 'settling'
      ) {
        currentSettlingDeferred.add(ladder.id);
      }
    }
    await this.flushOutbox();
    if (this.draining) return undefined;

    this.syncQuarantineResets(ladders, quarantinedVersionIds);
    const nowSeconds = Math.floor(Date.now() / 1000);

    // When a `settling` `pools` or `byot` ladder disappears from playable ladders (archived via
    // admin CLI or quarantine), finalize its solid archive now so any remaining same-day settling
    // logs are included.
    for (const prevSettlingId of [...this.settlingDeferredLadders]) {
      if (currentSettlingDeferred.has(prevSettlingId)) continue;
      if (this.draining) break;
      await this.finalizeArchivedLadder(prevSettlingId, nowSeconds);
    }
    for (const id of currentSettlingDeferred) this.settlingDeferredLadders.add(id);

    if (ladders.some(l => l.status === 'active' || l.status === 'settling')) {
      const activeVersionIds = new Set<number>();
      for (const ladder of ladders) {
        if (ladder.status !== 'active' && ladder.status !== 'settling') continue;
        await this.maybeArchiveOnDayRollover(ladder.id, ladder.team, ladder.status, nowSeconds);
        for (const e of ladder.entries) {
          if (e.role === 'champion' || e.role === 'challenger') {
            activeVersionIds.add(e.versionId);
          }
        }
      }
      try {
        packages.evictColdAgentsIfNeeded(this.stateDb, {
          dirs: this.dirs,
          activeVersionIds,
        });
      } catch (err) {
        console.warn(`[arena] cold agent cache eviction failed: ${String(err)}`);
      }
    }

    this.lastUnavailableVersions.clear();
    const candidates: Array<{
      ladder: LadderSnapshot;
      entries: LadderSnapshot['entries'];
      state: ratings.LadderMatchState;
    }> = [];

    for (const ladder of ladders) {
      // Exclude playable entries that are not yet registered in `local_agents` on this runner
      // or are cooling down after a broken cold-archive restore so a single missing artifact
      // cannot wedge scheduling across all other healthy competitors and ladders, while keeping
      // the full `ladder.entries` graph intact for exact Laplace covariance.
      const unavailableVersionIds = new Set<number>();
      for (const e of ladder.entries) {
        if (e.role !== 'champion' && e.role !== 'challenger') continue;
        const brokenUntil = this.brokenUntilByVersion.get(e.versionId);
        if (brokenUntil !== undefined) {
          if (nowSeconds < brokenUntil) {
            unavailableVersionIds.add(e.versionId);
            this.lastUnavailableVersions.add(e.versionId);
            continue;
          }
          this.brokenUntilByVersion.delete(e.versionId);
        }
        const local = this.stateDb.getLocalAgent(e.versionId);
        if (local === undefined || local.residency === 'staged') {
          unavailableVersionIds.add(e.versionId);
          this.lastUnavailableVersions.add(e.versionId);
        }
      }
      const rosterIds = ladder.team === 'pools' && ladder.roster
        ? new Set(ladder.roster.map(r => r.agentId))
        : undefined;
      const state = arena.buildLadderMatchState({
        ladder,
        entries: ladder.entries,
        pairs: ladder.pairAggregates,
        lastMatchNumber: this.stateDb.getLastGlobalMatchSequence(ladder.id),
        rosterAgentIds: rosterIds,
        unavailableVersionIds,
        residencyMultipliers: packages.computeResidencyMultipliers(
          ladder.entries.map(e => e.versionId),
          this.stateDb
        ),
      });
      if (state) candidates.push({ladder, entries: ladder.entries, state});
    }

    const liveLadders = ladders.filter(l => l.status === 'active' || l.status === 'settling');
    const configuredLadderWeightTotal = liveLadders.reduce(
      (sum, l) => sum + (l.matchmakingWeight ?? 0),
      0
    );
    const hasAnyLadderWeight =
      configuredLadderWeightTotal > 0 ||
      liveLadders.some(l => l.matchmakingWeight !== undefined);
    const schedulable = candidates.filter(c => c.ladder.matchmakingWeight !== 0);
    if (schedulable.length === 0) return undefined;

    const schedule = ratings.resolveCrossLadderSchedule(
      schedulable.map(c => c.state),
      {configuredLadderWeightTotal, hasAnyLadderWeight}
    );
    if (schedule.hasWeights && schedule.weightedBuckets.length === 0) return undefined;

    const globalSeq = this.stateDb.getGlobalMatchCount();
    const ladderWeightEpoch = scheduleOpts.ladderWeightEpoch ?? 0;
    const ladderWeightStep = scheduleOpts.globalMatchCount !== undefined
      ? Math.max(0, scheduleOpts.globalMatchCount - ladderWeightEpoch)
      : Math.max(0, globalSeq - ladderWeightEpoch);
    const choice = ratings.selectNextArenaMatch(
      schedulable.map(c => c.state),
      globalSeq,
      ratings.MATCHMAKING_EXPLOIT,
      ratings.MATCHMAKING_AGING_RATE,
      ratings.MATCHMAKING_MAX_WAIT_CYCLES,
      {
        ladderWeightEpoch,
        ladderWeightStep,
        configuredLadderWeightTotal,
        hasAnyLadderWeight,
      }
    );

    const chosen = schedulable.find(c => c.ladder.id === choice.ladderId)!;
    const e1 = chosen.entries[choice.agentI];
    const e2 = chosen.entries[choice.agentJ];

    if (chosen.ladder.team === 'byot') {
      const swapSeats = randomInt(2) === 1;
      const [first, second] = swapSeats ? [e2, e1] : [e1, e2];
      return this.executeSeriesMatch(chosen.ladder, first, second, choice.breakdown);
    }
    return this.executeMirrorPair(chosen.ladder, e1, e2, choice.breakdown);
  }

  private prepareResidentPlayers(
    ladderId: string,
    e1: LadderSnapshot['entries'][number],
    e2: LadderSnapshot['entries'][number],
    now: number
  ): {a1: db.LocalAgentRow; a2: db.LocalAgentRow} {
    let a1: db.LocalAgentRow | undefined;
    try {
      a1 = packages.ensureAgentResident(this.stateDb, e1.versionId, {dirs: this.dirs});
    } catch (err) {
      this.brokenUntilByVersion.set(e1.versionId, now + BROKEN_AGENT_COOLDOWN_SECONDS);
      throw err;
    }
    let a2: db.LocalAgentRow | undefined;
    try {
      a2 = packages.ensureAgentResident(this.stateDb, e2.versionId, {dirs: this.dirs});
    } catch (err) {
      this.brokenUntilByVersion.set(e2.versionId, now + BROKEN_AGENT_COOLDOWN_SECONDS);
      throw err;
    }
    if (!a1 || !a2) {
      if (!a1) this.brokenUntilByVersion.set(e1.versionId, now + BROKEN_AGENT_COOLDOWN_SECONDS);
      if (!a2) this.brokenUntilByVersion.set(e2.versionId, now + BROKEN_AGENT_COOLDOWN_SECONDS);
      throw new Error(
        `Missing local agent registration for versionId ${e1.versionId} or ${e2.versionId}`
      );
    }
    try {
      packages.evictColdAgentsIfNeeded(this.stateDb, {
        dirs: this.dirs,
        pinnedVersionIds: new Set([e1.versionId, e2.versionId]),
      });
    } catch (err) {
      console.warn(`Non-fatal cold-agent eviction error before match on ${ladderId}:`, err);
    }
    return {a1, a2};
  }

  async executeSeriesMatch(
    ladder: LadderSnapshot,
    e1: LadderSnapshot['entries'][number],
    e2: LadderSnapshot['entries'][number],
    pick?: ratings.MatchPickBreakdown
  ): Promise<{matchId: string; ladderId: string}> {
    const now = Math.floor(Date.now() / 1000);
    const {a1, a2} = this.prepareResidentPlayers(ladder.id, e1, e2, now);
    const seq = this.stateDb.nextMatchSequence(ladder.id);
    const matchId = `${ladder.id}-${String(seq).padStart(7, '0')}`;
    const seedStr = this.randomPrngSeed();
    const bestOf = getFormatBestOf(ladder.format);

    const p1Spec = this.resolveLaunchSpec(a1.mode, a1.target);
    const p2Spec = this.resolveLaunchSpec(a2.mode, a2.target);
    const match: MirrorMatchContext = {
      id: matchId,
      ladderId: ladder.id,
      format: ladder.format,
      version: ladder.version,
      teamMode: ladder.team,
      ladderStatus: ladder.status,
      seed: seedStr,
      startedAt: now,
      p1: {
        versionId: e1.versionId,
        agentId: e1.agentId,
        slug: e1.agentSlug,
        name: e1.agentName,
        version: e1.version,
        spec: p1Spec,
        teamPacked: '',
        rating: {elo: e1.elo, se: e1.se, games: e1.matches},
      },
      p2: {
        versionId: e2.versionId,
        agentId: e2.agentId,
        slug: e2.agentSlug,
        name: e2.agentName,
        version: e2.version,
        spec: p2Spec,
        teamPacked: '',
        rating: {elo: e2.elo, se: e2.se, games: e2.matches},
      },
      ...(pick ? {pick} : {}),
      scheduler: this.getSchedulerSnapshot(now),
    };

    this.stateDb.createMatchCheckpoint({
      id: matchId,
      ladderId: ladder.id,
      format: ladder.format,
      version: ladder.version,
      teamMode: ladder.team,
      seed: seedStr,
      p1: {
        versionId: e1.versionId,
        agentId: e1.agentId,
        slug: e1.agentSlug,
        name: e1.agentName,
        version: e1.version,
        mode: a1.mode,
        target: a1.target,
        teamPacked: '',
      },
      p2: {
        versionId: e2.versionId,
        agentId: e2.agentId,
        slug: e2.agentSlug,
        name: e2.agentName,
        version: e2.version,
        mode: a2.mode,
        target: a2.target,
        teamPacked: '',
      },
      startedAt: now,
    });

    let completed = false;
    const usedContainer = a1.mode === 'container' || a2.mode === 'container';

    try {
      const isPublicLive = arena.isLadderPublic(ladder);
      const ladderTimers = await sim.getTimerSettings(ladder.format, ladder.version);
      const completedSummaries: arena.LiveGameSummaryInput[] = [];
      const gameCompletedAtByNumber = new Map<number, number>();
      const archivedLogs: string[] = [];

      const archiveSeriesGame = (
        g: arbiter.ArenaSeriesGameResult,
        completedAtSeconds: number
      ): void => {
        const rewrittenLog = arbiter.rewriteBlindPlayerNames(
          g.omniscientLog,
          e1.agentName,
          e2.agentName
        );
        const suffix = arena.gameLogSuffix(g.gameNumber);
        const logJson = engine.formatArchivedGameLogJson({
          roomid: `${matchId}${suffix}`,
          format: ladder.format,
          simVersion: ladder.version,
          seed: g.seed,
          p1: {name: e1.agentName, teamPacked: g.p1.teamPacked, rating: match.p1.rating},
          p2: {name: e2.agentName, teamPacked: g.p2.teamPacked, rating: match.p2.rating},
          winner: g.winner,
          turns: g.turns,
          endReason: g.endReason,
          rewrittenLog,
          endData: g.endData,
          completedAtSeconds,
        });
        this.writeArchivedGameLog(ladder.id, matchId, suffix, logJson, now);
        archivedLogs[g.gameNumber - 1] = logJson;
      };

      const seriesGame = new arbiter.TimeSlicedArenaGame({
        format: ladder.format,
        version: ladder.version,
        bestOf,
        selfProvidedTeam: true,
        seed: seedStr,
        p1: {spec: p1Spec},
        p2: {spec: p2Spec},
        recordAiLogs: true,
        liveInfo: isPublicLive,
        maxTurns: this.maxTurns,
        devMode: this.devMode,
        onTurn: async info => {
          const lines = isPublicLive && info.omniscientLog
            ? arbiter.rewriteBlindPlayerNames(info.omniscientLog, e1.agentName, e2.agentName)
              .split('\n')
            : undefined;
          const p1Info = heartbeatSlotInfo(info.p1.info, isPublicLive);
          const p2Info = heartbeatSlotInfo(info.p2.info, isPublicLive);
          await this.sendMatchHeartbeat(match, {
            game: info.game,
            bestOf,
            swapped: false,
            phase: info.phase,
            turn: info.turn,
            activeSlot: info.activeSlot,
            turnStartedAt: info.turnStartedAt,
            turnBudgetSeconds: info.turnBudgetSeconds,
            incrementSeconds: info.incrementSeconds,
            ...(info.midTurnInfo ? {midTurnInfo: true} : {}),
            ...(completedSummaries.length > 0 ? {summaries: [...completedSummaries]} : {}),
            p1: {
              bankSeconds: info.p1.bankSeconds,
              initMillis: info.p1.initMillis,
              teamPreviewMillis: info.p1.teamPreviewMillis,
              lastTurnMillis: info.p1.lastTurnMillis,
              meanTurnMillis: info.p1.meanTurnMillis,
              ram: info.p1.ram,
              ...(info.p1.cpuCores !== undefined ? {cpuCores: info.p1.cpuCores} : {}),
              ...(info.p1.gpuPercent !== undefined ? {gpuPercent: info.p1.gpuPercent} : {}),
              ...(p1Info ? {info: p1Info} : {}),
            },
            p2: {
              bankSeconds: info.p2.bankSeconds,
              initMillis: info.p2.initMillis,
              teamPreviewMillis: info.p2.teamPreviewMillis,
              lastTurnMillis: info.p2.lastTurnMillis,
              meanTurnMillis: info.p2.meanTurnMillis,
              ram: info.p2.ram,
              ...(info.p2.cpuCores !== undefined ? {cpuCores: info.p2.cpuCores} : {}),
              ...(info.p2.gpuPercent !== undefined ? {gpuPercent: info.p2.gpuPercent} : {}),
              ...(p2Info ? {info: p2Info} : {}),
            },
            ...(lines || info.p1.pokemon || info.p2.pokemon
              ? {
                viewer: {
                  ...(lines ? {lines} : {}),
                  p1Pokemon: info.p1.pokemon,
                  p2Pokemon: info.p2.pokemon,
                },
              }
              : {}),
            ...(info.winHistory ? {winHistory: info.winHistory} : {}),
          });
        },
        onGameEnd: async g => {
          if (INFRA_VOID_REASONS.has(g.endReason)) return;
          const gameCompletedAt = Math.floor(Date.now() / 1000);
          gameCompletedAtByNumber.set(g.gameNumber, gameCompletedAt);
          const rewrittenLog = isPublicLive
            ? arbiter.rewriteBlindPlayerNames(g.omniscientLog, e1.agentName, e2.agentName)
            : '';
          const p1Info = heartbeatSlotInfo(g.p1.info, isPublicLive);
          const p2Info = heartbeatSlotInfo(g.p2.info, isPublicLive);
          await this.sendMatchHeartbeat(match, {
            game: g.gameNumber,
            bestOf,
            swapped: false,
            turn: g.turns,
            activeSlot: 'p1',
            turnStartedAt: gameCompletedAt,
            turnBudgetSeconds: ladderTimers.maxPerTurnSeconds,
            incrementSeconds: ladderTimers.addPerTurnSeconds,
            ...(completedSummaries.length > 0 ? {summaries: [...completedSummaries]} : {}),
            p1: {
              bankSeconds: g.p1.bankSeconds,
              lastTurnMillis: g.p1.lastTurnMillis,
              meanTurnMillis: g.p1.meanTurnMillis,
              ram: g.p1.peakRam,
              ...(g.p1.cpuCores !== undefined ? {cpuCores: g.p1.cpuCores} : {}),
              ...(g.p1.gpuPercent !== undefined ? {gpuPercent: g.p1.gpuPercent} : {}),
              ...(p1Info ? {info: p1Info} : {}),
            },
            p2: {
              bankSeconds: g.p2.bankSeconds,
              lastTurnMillis: g.p2.lastTurnMillis,
              meanTurnMillis: g.p2.meanTurnMillis,
              ram: g.p2.peakRam,
              ...(g.p2.cpuCores !== undefined ? {cpuCores: g.p2.cpuCores} : {}),
              ...(g.p2.gpuPercent !== undefined ? {gpuPercent: g.p2.gpuPercent} : {}),
              ...(p2Info ? {info: p2Info} : {}),
            },
            ...(isPublicLive || g.p1.pokemon || g.p2.pokemon
              ? {
                viewer: {
                  ...(isPublicLive ? {lines: rewrittenLog.split('\n')} : {}),
                  p1Pokemon: g.p1.pokemon,
                  p2Pokemon: g.p2.pokemon,
                },
              }
              : {}),
            ...(g.winHistory ? {winHistory: g.winHistory} : {}),
          });

          const finalHealth = arena.extractBattlePokemonHealth({
            format: ladder.format,
            p1Pokemon: g.p1.pokemon,
            p2Pokemon: g.p2.pokemon,
            finished: true,
          });
          const winnerSlot = g.winner === 'p1' || g.winner === 'p2' ? g.winner : undefined;
          completedSummaries.push({
            ...(winnerSlot ? {winnerSlot} : {}),
            turns: g.turns,
            endReason: g.endReason,
            p1: {
              bankSeconds: g.p1.bankSeconds,
              ...(g.gameNumber === 1 ? {initMillis: Math.round(g.p1.initMillis)} : {}),
              ...(g.p1.teamPreviewMillis !== undefined
                ? {teamPreviewMillis: Math.round(g.p1.teamPreviewMillis)}
                : {}),
              meanTurnMillis: Math.round(g.p1.meanTurnMillis),
              ram: g.p1.peakRam,
              ...(g.p1.cpuCores !== undefined ? {cpuCores: g.p1.cpuCores} : {}),
              ...(g.p1.gpuPercent !== undefined ? {gpuPercent: g.p1.gpuPercent} : {}),
              ...(finalHealth.p1.length > 0 ? {pokemon: finalHealth.p1} : {}),
            },
            p2: {
              bankSeconds: g.p2.bankSeconds,
              ...(g.gameNumber === 1 ? {initMillis: Math.round(g.p2.initMillis)} : {}),
              ...(g.p2.teamPreviewMillis !== undefined
                ? {teamPreviewMillis: Math.round(g.p2.teamPreviewMillis)}
                : {}),
              meanTurnMillis: Math.round(g.p2.meanTurnMillis),
              ram: g.p2.peakRam,
              ...(g.p2.cpuCores !== undefined ? {cpuCores: g.p2.cpuCores} : {}),
              ...(g.p2.gpuPercent !== undefined ? {gpuPercent: g.p2.gpuPercent} : {}),
              ...(finalHealth.p2.length > 0 ? {pokemon: finalHealth.p2} : {}),
            },
          });
        },
      });

      const res = await seriesGame.run();
      if (INFRA_VOID_REASONS.has(res.endReason) || res.games.length === 0) {
        this.stateDb.markMatchCheckpointStatus(matchId, 'aborted');
        completed = true;
        return {matchId, ladderId: ladder.id};
      }

      const completedAt = Math.floor(Date.now() / 1000);
      for (const g of res.games) {
        archiveSeriesGame(g, gameCompletedAtByNumber.get(g.gameNumber) ?? completedAt);
      }

      const category = res.games.map(g => g.outcome).join('');
      const p1Errors = sumProtocolErrors(res.p1.errors);
      const p2Errors = sumProtocolErrors(res.p2.errors);
      const payload: arena.MatchCompletePayload = {
        match: {
          id: matchId,
          ladderId: ladder.id,
          p1VersionId: e1.versionId,
          p2VersionId: e2.versionId,
          seed: String(seedStr),
          outcome: res.outcome,
          category,
          games: res.games.map(g => {
            const health = arena.extractBattlePokemonHealth({
              format: ladder.format,
              p1Pokemon: g.p1.pokemon,
              p2Pokemon: g.p2.pokemon,
              finished: true,
            });
            return {
              gameNumber: g.gameNumber,
              seed: String(g.seed),
              outcome: g.outcome,
              turns: g.turns,
              endReason: g.endReason,
              durationMillis: g.durationMillis,
              p1: {
                peakRam: g.p1.peakRam,
                bankSeconds: g.p1.bankSeconds,
                initMillis: g.gameNumber === 1 ? Math.round(g.p1.initMillis) : 0,
                ...(g.p1.teamPreviewMillis !== undefined
                  ? {teamPreviewMillis: Math.round(g.p1.teamPreviewMillis)}
                  : {}),
                meanTurnMillis: Math.round(g.p1.meanTurnMillis),
                ...(g.p1.cpuCores !== undefined ? {cpuCores: g.p1.cpuCores} : {}),
                ...(g.p1.gpuPercent !== undefined ? {gpuPercent: g.p1.gpuPercent} : {}),
                ...(health.p1.length > 0 ? {pokemon: health.p1} : {}),
              },
              p2: {
                peakRam: g.p2.peakRam,
                bankSeconds: g.p2.bankSeconds,
                initMillis: g.gameNumber === 1 ? Math.round(g.p2.initMillis) : 0,
                ...(g.p2.teamPreviewMillis !== undefined
                  ? {teamPreviewMillis: Math.round(g.p2.teamPreviewMillis)}
                  : {}),
                meanTurnMillis: Math.round(g.p2.meanTurnMillis),
                ...(g.p2.cpuCores !== undefined ? {cpuCores: g.p2.cpuCores} : {}),
                ...(g.p2.gpuPercent !== undefined ? {gpuPercent: g.p2.gpuPercent} : {}),
                ...(health.p2.length > 0 ? {pokemon: health.p2} : {}),
              },
              ...(g.winHistory?.length ? {winHistory: g.winHistory} : {}),
            };
          }),
          ...(p1Errors ? {p1Errors} : {}),
          ...(p2Errors ? {p2Errors} : {}),
          startedAt: now,
          completedAt,
        },
        logs: archivedLogs,
      };

      await this.completeMatchOrOutbox(payload);
      this.stateDb.markMatchCheckpointStatus(matchId, 'complete', completedAt);
      completed = true;

      await this.maybeArchiveOnDayRollover(ladder.id, ladder.team, ladder.status, completedAt);

      let p1FaultReason: string | undefined;
      let p2FaultReason: string | undefined;
      for (const g of res.games) {
        const p1Fault = FAULT_REASONS.has(g.endReason) && g.winner === 'p2';
        const p2Fault = FAULT_REASONS.has(g.endReason) && g.winner === 'p1';
        this.recordAgentGameFault(e1.versionId, p1Fault, completedAt);
        this.recordAgentGameFault(e2.versionId, p2Fault, completedAt);
        if (p1Fault) p1FaultReason = g.endReason;
        if (p2Fault) p2FaultReason = g.endReason;
      }
      if (p1FaultReason) {
        await this.checkAndQuarantineIfFaulty(ladder.id, e1.versionId, p1FaultReason);
      }
      if (p2FaultReason) {
        await this.checkAndQuarantineIfFaulty(ladder.id, e2.versionId, p2FaultReason);
      }

      return {matchId, ladderId: ladder.id};
    } catch (err) {
      if (!completed) {
        this.stateDb.markMatchCheckpointStatus(matchId, 'aborted');
      }
      throw err;
    } finally {
      if (usedContainer) {
        await this.maybeRecyclePodmanVm();
      }
    }
  }

  async executeMirrorPair(
    ladder: LadderSnapshot,
    e1: LadderSnapshot['entries'][number],
    e2: LadderSnapshot['entries'][number],
    pick?: ratings.MatchPickBreakdown
  ): Promise<{matchId: string; ladderId: string}> {
    const now = Math.floor(Date.now() / 1000);
    const {a1, a2} = this.prepareResidentPlayers(ladder.id, e1, e2, now);

    const seq = this.stateDb.nextMatchSequence(ladder.id);
    const matchId = `${ladder.id}-${String(seq).padStart(7, '0')}`;
    const seedStr = this.randomPrngSeed();
    const sampled = await this.sampleMatchTeams(
      ladder,
      e1.versionId,
      e1.agentId,
      e2.versionId,
      e2.agentId
    );

    const p1Spec = this.resolveLaunchSpec(a1.mode, a1.target);
    const p2Spec = this.resolveLaunchSpec(a2.mode, a2.target);
    const match: MirrorMatchContext = {
      id: matchId,
      ladderId: ladder.id,
      format: ladder.format,
      version: ladder.version,
      teamMode: ladder.team,
      ladderStatus: ladder.status,
      seed: seedStr,
      startedAt: now,
      p1: {
        versionId: e1.versionId,
        agentId: e1.agentId,
        slug: e1.agentSlug,
        name: e1.agentName,
        version: e1.version,
        spec: p1Spec,
        teamPacked: sampled.t1,
        teamLabel: sampled.t1Label,
        rating: {elo: e1.elo, se: e1.se, games: e1.matches * 2},
      },
      p2: {
        versionId: e2.versionId,
        agentId: e2.agentId,
        slug: e2.agentSlug,
        name: e2.agentName,
        version: e2.version,
        spec: p2Spec,
        teamPacked: sampled.t2,
        teamLabel: sampled.t2Label,
        rating: {elo: e2.elo, se: e2.se, games: e2.matches * 2},
      },
      ...(pick ? {pick} : {}),
      scheduler: this.getSchedulerSnapshot(now),
    };

    this.stateDb.createMatchCheckpoint({
      id: matchId,
      ladderId: ladder.id,
      format: ladder.format,
      version: ladder.version,
      teamMode: ladder.team,
      seed: seedStr,
      p1: {
        versionId: e1.versionId,
        agentId: e1.agentId,
        slug: e1.agentSlug,
        name: e1.agentName,
        version: e1.version,
        mode: a1.mode,
        target: a1.target,
        teamPacked: sampled.t1,
        teamLabel: sampled.t1Label,
      },
      p2: {
        versionId: e2.versionId,
        agentId: e2.agentId,
        slug: e2.agentSlug,
        name: e2.agentName,
        version: e2.version,
        mode: a2.mode,
        target: a2.target,
        teamPacked: sampled.t2,
        teamLabel: sampled.t2Label,
      },
      startedAt: now,
    });

    let g1Checkpointed = false;
    const usedContainer = a1.mode === 'container' || a2.mode === 'container';

    try {
      // Game 1: P1 in slot p1 with T1, P2 in slot p2 with T2
      const isRandom = ladder.team === 'random';
      const isPublicLive = arena.isLadderPublic(ladder);
      const g1Game = new arbiter.TimeSlicedArenaGame({
        format: ladder.format,
        version: ladder.version,
        seed: seedStr,
        p1: {
          spec: p1Spec,
          teamPacked: sampled.t1,
          sendUtm: engine.shouldSendUtm(isRandom, e1.agentSlug, e1.version),
        },
        p2: {
          spec: p2Spec,
          teamPacked: sampled.t2,
          sendUtm: engine.shouldSendUtm(isRandom, e2.agentSlug, e2.version),
        },
        recordAiLogs: true,
        liveInfo: isPublicLive,
        maxTurns: this.maxTurns,
        devMode: this.devMode,
        onTurn: async info => {
          const lines = isPublicLive && info.omniscientLog
            ? arbiter.rewriteBlindPlayerNames(info.omniscientLog, e1.agentName, e2.agentName)
              .split('\n')
            : undefined;
          const p1Info = heartbeatSlotInfo(info.p1.info, isPublicLive);
          const p2Info = heartbeatSlotInfo(info.p2.info, isPublicLive);
          await this.sendMatchHeartbeat(match, {
            game: 1,
            phase: info.phase,
            turn: info.turn,
            activeSlot: info.activeSlot,
            turnStartedAt: info.turnStartedAt,
            turnBudgetSeconds: info.turnBudgetSeconds,
            incrementSeconds: info.incrementSeconds,
            ...(info.midTurnInfo ? {midTurnInfo: true} : {}),
            p1: {
              bankSeconds: info.p1.bankSeconds,
              initMillis: info.p1.initMillis,
              teamPreviewMillis: info.p1.teamPreviewMillis,
              lastTurnMillis: info.p1.lastTurnMillis,
              meanTurnMillis: info.p1.meanTurnMillis,
              ram: info.p1.ram,
              ...(info.p1.cpuCores !== undefined ? {cpuCores: info.p1.cpuCores} : {}),
              ...(info.p1.gpuPercent !== undefined ? {gpuPercent: info.p1.gpuPercent} : {}),
              team: sampled.t1Label,
              ...(p1Info ? {info: p1Info} : {}),
            },
            p2: {
              bankSeconds: info.p2.bankSeconds,
              initMillis: info.p2.initMillis,
              teamPreviewMillis: info.p2.teamPreviewMillis,
              lastTurnMillis: info.p2.lastTurnMillis,
              meanTurnMillis: info.p2.meanTurnMillis,
              ram: info.p2.ram,
              ...(info.p2.cpuCores !== undefined ? {cpuCores: info.p2.cpuCores} : {}),
              ...(info.p2.gpuPercent !== undefined ? {gpuPercent: info.p2.gpuPercent} : {}),
              team: sampled.t2Label,
              ...(p2Info ? {info: p2Info} : {}),
            },
            ...(lines || info.p1.pokemon || info.p2.pokemon
              ? {
                viewer: {
                  ...(lines ? {lines} : {}),
                  p1Pokemon: info.p1.pokemon,
                  p2Pokemon: info.p2.pokemon,
                },
              }
              : {}),
            ...(info.winHistory ? {winHistory: info.winHistory} : {}),
          });
        },
      });
      const g1StartedMillis = performance.now();
      const g1Res = await g1Game.run();
      const g1DurationMillis = Math.max(0, Math.round(performance.now() - g1StartedMillis));
      if (INFRA_VOID_REASONS.has(g1Res.endReason)) {
        this.stateDb.markMatchCheckpointStatus(matchId, 'aborted');
        return {matchId, ladderId: ladder.id};
      }

      const g1CompletedAt = Math.floor(Date.now() / 1000);
      const g1Log = arbiter.rewriteBlindPlayerNames(
        g1Res.omniscientLog,
        e1.agentName,
        e2.agentName
      );
      const g1LogJson = engine.formatArchivedGameLogJson({
        roomid: `${matchId}a`,
        format: ladder.format,
        simVersion: ladder.version,
        seed: seedStr,
        p1: {name: e1.agentName, teamPacked: sampled.t1, rating: match.p1.rating},
        p2: {name: e2.agentName, teamPacked: sampled.t2, rating: match.p2.rating},
        winner: g1Res.winner,
        turns: g1Res.turns,
        endReason: g1Res.endReason,
        rewrittenLog: g1Log,
        endData: g1Res.endData,
        completedAtSeconds: g1CompletedAt,
      });
      this.writeArchivedGameLog(ladder.id, matchId, 'a', g1LogJson, now);
      const ladderTimers = await sim.getTimerSettings(ladder.format, ladder.version);
      const g1P1Info = heartbeatSlotInfo(g1Res.p1.info, isPublicLive);
      const g1P2Info = heartbeatSlotInfo(g1Res.p2.info, isPublicLive);
      await this.sendMatchHeartbeat(match, {
        game: 1,
        turn: g1Res.turns,
        activeSlot: 'p1',
        turnStartedAt: g1CompletedAt,
        turnBudgetSeconds: ladderTimers.maxPerTurnSeconds,
        incrementSeconds: ladderTimers.addPerTurnSeconds,
        p1: {
          bankSeconds: g1Res.p1.bankSeconds,
          lastTurnMillis: g1Res.p1.lastTurnMillis,
          meanTurnMillis: g1Res.p1.meanTurnMillis,
          ram: g1Res.p1.peakRam,
          ...(g1Res.p1.cpuCores !== undefined ? {cpuCores: g1Res.p1.cpuCores} : {}),
          ...(g1Res.p1.gpuPercent !== undefined ? {gpuPercent: g1Res.p1.gpuPercent} : {}),
          team: sampled.t1Label,
          ...(g1P1Info ? {info: g1P1Info} : {}),
        },
        p2: {
          bankSeconds: g1Res.p2.bankSeconds,
          lastTurnMillis: g1Res.p2.lastTurnMillis,
          meanTurnMillis: g1Res.p2.meanTurnMillis,
          ram: g1Res.p2.peakRam,
          ...(g1Res.p2.cpuCores !== undefined ? {cpuCores: g1Res.p2.cpuCores} : {}),
          ...(g1Res.p2.gpuPercent !== undefined ? {gpuPercent: g1Res.p2.gpuPercent} : {}),
          team: sampled.t2Label,
          ...(g1P2Info ? {info: g1P2Info} : {}),
        },
        ...(isPublicLive || g1Res.p1.pokemon || g1Res.p2.pokemon
          ? {
            viewer: {
              ...(isPublicLive ? {lines: g1Log.split('\n')} : {}),
              p1Pokemon: g1Res.p1.pokemon,
              p2Pokemon: g1Res.p2.pokemon,
            },
          }
          : {}),
        ...(g1Res.winHistory ? {winHistory: g1Res.winHistory} : {}),
      });

      const g1FinalHealth = arena.extractBattlePokemonHealth({
        format: ladder.format,
        p1Pokemon: g1Res.p1.pokemon,
        p2Pokemon: g1Res.p2.pokemon,
        finished: true,
      });
      this.stateDb.checkpointGame1Complete({
        id: matchId,
        outcome: g1Res.outcome,
        turns: g1Res.turns,
        endReason: g1Res.endReason,
        durationMillis: g1DurationMillis,
        p1: {
          bankSeconds: g1Res.p1.bankSeconds,
          ram: g1Res.p1.peakRam,
          initMillis: g1Res.p1.initMillis,
          teamPreviewMillis: g1Res.p1.teamPreviewMillis,
          turnMillis: g1Res.p1.meanTurnMillis,
          ...(g1Res.p1.cpuCores !== undefined ? {cpuCores: g1Res.p1.cpuCores} : {}),
          ...(g1Res.p1.gpuPercent !== undefined ? {gpuPercent: g1Res.p1.gpuPercent} : {}),
          errors: g1Res.p1.errors,
          ...(g1FinalHealth.p1.length > 0 ? {pokemon: g1FinalHealth.p1} : {}),
        },
        p2: {
          bankSeconds: g1Res.p2.bankSeconds,
          ram: g1Res.p2.peakRam,
          initMillis: g1Res.p2.initMillis,
          teamPreviewMillis: g1Res.p2.teamPreviewMillis,
          turnMillis: g1Res.p2.meanTurnMillis,
          ...(g1Res.p2.cpuCores !== undefined ? {cpuCores: g1Res.p2.cpuCores} : {}),
          ...(g1Res.p2.gpuPercent !== undefined ? {gpuPercent: g1Res.p2.gpuPercent} : {}),
          errors: g1Res.p2.errors,
          ...(g1FinalHealth.p2.length > 0 ? {pokemon: g1FinalHealth.p2} : {}),
        },
        ...(g1Res.winHistory?.length ? {winHistory: g1Res.winHistory} : {}),
      });
      g1Checkpointed = true;

      await this.runGame2AndFinalize(match, {
        outcome: g1Res.outcome,
        turns: g1Res.turns,
        endReason: g1Res.endReason,
        durationMillis: g1DurationMillis,
        p1: {
          bankSeconds: g1Res.p1.bankSeconds,
          peakRam: g1Res.p1.peakRam,
          ...(g1Res.p1.cpuCores !== undefined ? {cpuCores: g1Res.p1.cpuCores} : {}),
          ...(g1Res.p1.gpuPercent !== undefined ? {gpuPercent: g1Res.p1.gpuPercent} : {}),
          initMillis: g1Res.p1.initMillis,
          teamPreviewMillis: g1Res.p1.teamPreviewMillis,
          meanTurnMillis: g1Res.p1.meanTurnMillis,
          ...(g1FinalHealth.p1.length > 0 ? {pokemon: g1FinalHealth.p1} : {}),
          ...(g1Res.p1.errors ? {errors: g1Res.p1.errors} : {}),
        },
        p2: {
          bankSeconds: g1Res.p2.bankSeconds,
          peakRam: g1Res.p2.peakRam,
          ...(g1Res.p2.cpuCores !== undefined ? {cpuCores: g1Res.p2.cpuCores} : {}),
          ...(g1Res.p2.gpuPercent !== undefined ? {gpuPercent: g1Res.p2.gpuPercent} : {}),
          initMillis: g1Res.p2.initMillis,
          teamPreviewMillis: g1Res.p2.teamPreviewMillis,
          meanTurnMillis: g1Res.p2.meanTurnMillis,
          ...(g1FinalHealth.p2.length > 0 ? {pokemon: g1FinalHealth.p2} : {}),
          ...(g1Res.p2.errors ? {errors: g1Res.p2.errors} : {}),
        },
        ...(g1Res.winHistory?.length ? {winHistory: g1Res.winHistory} : {}),
        log: g1LogJson,
      });
      return {matchId, ladderId: ladder.id};
    } catch (err) {
      if (!g1Checkpointed) {
        this.stateDb.markMatchCheckpointStatus(matchId, 'aborted');
      }
      throw err;
    } finally {
      if (usedContainer) {
        await this.maybeRecyclePodmanVm();
      }
    }
  }
}
