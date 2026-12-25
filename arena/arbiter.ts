import {ChildProcessWithoutNullStreams, execFileSync, spawn} from 'child_process';
import * as fs from 'fs';

import type {PRNGSeed} from '@pkmn/sim';

import {SIM_VERSION} from '../db/ladders';
import * as arena from '../server/arena';
import {
  AiLogEntry,
  PublicAgentInfo,
  filterPlayerProtocolChunk,
  injectAiLogLines,
  parseAgentStdoutLine,
} from '../server/protocol';
import {GameOutcome} from '../server/ratings';
import * as sim from '../server/sim';

import * as db from './db';
import * as engine from './engine';

export * from './engine';

type PlayerSlot = engine.PlayerSlot;

export interface AgentLaunchSpec {
  mode: db.ExecutionMode;
  target: string; // OCI image tag for 'container', or bundle directory/path for 'native'
  args?: string[];
  env?: Record<string, string>;
}

export interface TurnSlotInfo {
  bankSeconds: number;
  ram: number;
  cpuCores?: number;
  gpuPercent?: number;
  initMillis?: number;
  teamPreviewMillis?: number;
  lastTurnMillis: number;
  meanTurnMillis: number;
  pokemon?: unknown[];
  info?: PublicAgentInfo;
}

export interface TurnHeartbeatInfo {
  game: number;
  bestOf: number;
  phase?: arena.LivePhase;
  turn: number;
  activeSlot: PlayerSlot;
  turnStartedAt: number;
  turnBudgetSeconds: number;
  incrementSeconds: number;
  midTurnInfo?: boolean;
  omniscientLog: string;
  p1: TurnSlotInfo;
  p2: TurnSlotInfo;
  winHistory?: arena.WinHistoryPoint[];
}

export interface GamePlayerOptions {
  spec: AgentLaunchSpec;
  teamPacked?: string;
  // TODO: Remove once `engine.LEGACY_NO_RANDOM_UTM_VERSIONS` is retired (defaults to `true`).
  sendUtm?: boolean;
}

export interface ArenaGameOptions {
  format: string;
  version?: string;
  bestOf?: number;
  selfProvidedTeam?: boolean;
  seed: PRNGSeed;
  p1: GamePlayerOptions;
  p2: GamePlayerOptions;
  recordAiLogs?: boolean;
  liveInfo?: boolean;
  maxTurns?: number;
  maxWallMillis?: number;
  smokeStopAfterTurn?: number;
  stderrCapture?: engine.StderrCaptureLimits;
  timers?: engine.GameTimerOptions;
  devMode?: boolean;
  onTurn?: (info: TurnHeartbeatInfo) => Promise<void> | void;
  onGameEnd?: (game: ArenaSeriesGameResult) => Promise<void> | void;
}

export interface PlayerGameResult {
  teamPacked?: string;
  bankSeconds: number;
  peakRam: number;
  cpuCores?: number;
  gpuPercent?: number;
  initMillis: number;
  teamPreviewMillis?: number;
  meanTurnMillis: number;
  lastTurnMillis: number;
  pokemon?: unknown[];
  info?: PublicAgentInfo;
  infoCompliance?: engine.InfoCompliance;
  errors?: engine.ProtocolErrorCounts;
  exitCode?: number;
  stderr?: string;
}

export interface ArenaSeriesGameResult {
  gameNumber: number;
  seed: PRNGSeed;
  winner: PlayerSlot | 'tie';
  outcome: GameOutcome; // From P1's perspective: 'W' | 'L' | 'T'
  turns: number;
  endReason: string;
  durationMillis: number;
  omniscientLog: string;
  endData?: sim.BattleEndData;
  p1: PlayerGameResult;
  p2: PlayerGameResult;
  winHistory?: arena.WinHistoryPoint[];
}

export interface ArenaGameResult {
  winner: PlayerSlot | 'tie';
  outcome: GameOutcome; // From P1's perspective: 'W' | 'L' | 'T'
  turns: number;
  endReason: string;
  omniscientLog: string;
  endData?: sim.BattleEndData;
  p1: PlayerGameResult;
  p2: PlayerGameResult;
  winHistory?: arena.WinHistoryPoint[];
  games: ArenaSeriesGameResult[];
}

interface SandboxedPlayer {
  slot: PlayerSlot;
  spec: AgentLaunchSpec;
  teamPacked?: string;
  proc: ChildProcessWithoutNullStreams;
  io: engine.LineIoState & {
    pendingRequestJson: string | undefined;
    stderrBuf: engine.BoundedStderrBuffer;
  };
  turn: engine.PlayerTurnState;
  errors: engine.ProtocolErrorCounts;
  telemetry: engine.DecisionTelemetry & {
    initMillis: number;
    lastDecisionMillis: number;
    gameBaseCpuMillis?: number;
    gameBaseGpuMillis?: number;
    gameIncludesInitWall: boolean;
  };
  lifecycle: {
    exited: boolean;
    closed: boolean;
    exitCode: number | undefined;
    cleanedUp: boolean;
  };
}

const ARENA_BIN = '/opt/arena/bin/arena';

export function computeEffectiveCpuCores(
  cpuMillis: number | undefined,
  activeWallMillis: number
): number | undefined {
  if (cpuMillis === undefined || activeWallMillis <= 0) return undefined;
  const cores = Math.min(10, Math.round((cpuMillis / activeWallMillis) * 10) / 10);
  return cores > 0 ? cores : undefined;
}

export function computeEffectiveGpuPercent(
  gpuMillis: number | undefined,
  activeWallMillis: number
): number | undefined {
  if (gpuMillis === undefined || gpuMillis <= 0 || activeWallMillis <= 0) return undefined;
  const percent = Math.min(100, Math.round((gpuMillis / activeWallMillis) * 1000) / 10);
  return percent > 0 ? percent : undefined;
}

export const countLegalChoices = engine.countLegalChoices;

export class TimeSlicedArenaGame {
  private readonly version: string;
  private format: string;
  private readonly bestOf: number;
  private readonly selfProvidedTeam: boolean;
  private readonly seed: PRNGSeed;
  private readonly p1Opts: GamePlayerOptions;
  private readonly p2Opts: GamePlayerOptions;
  private readonly recordAiLogs: boolean;
  private readonly liveInfo: boolean;
  private readonly maxTurns: number;
  private readonly maxWallMillis?: number;
  private readonly smokeStopAfterTurn?: number;
  private readonly stderrCapture: engine.StderrCaptureLimits;
  private readonly timerOverrides: engine.TimerOverrides;
  private timers: engine.ResolvedClockTimers;
  private readonly readyGraceMillis: number;
  private readonly devMode: boolean;
  private readonly onTurn?: (info: TurnHeartbeatInfo) => Promise<void> | void;
  private readonly onGameEnd?: (game: ArenaSeriesGameResult) => Promise<void> | void;
  private readonly infoCoalescer: engine.InfoCoalescer;
  private readonly aiLogByTurn: Map<number, {p1?: AiLogEntry[]; p2?: AiLogEntry[]}>;

  private battle: sim.BattleHandle | undefined = undefined;
  private battleStartedAtNs: bigint | undefined = undefined;

  private p1: SandboxedPlayer | undefined = undefined;
  private p2: SandboxedPlayer | undefined = undefined;
  private currentGame = 1;
  private currentTurn = 0;
  private activeTurnState: {
    phase: arena.LivePhase;
    activeSlot: PlayerSlot;
    turnStartedAt: number;
    turnBudgetSeconds: number;
    incrementSeconds: number;
    decisionStartNs?: bigint;
  } | undefined = undefined;
  private requestCount = 0;
  private lastWaveId = 0;
  private waveActiveSidesCount = 1;
  private lastRewardedTurn: Record<PlayerSlot, number> = {p1: -1, p2: -1};
  private ended = false;
  private winner: PlayerSlot | 'tie' = 'tie';
  private endReason = 'normal';

  constructor(options: ArenaGameOptions) {
    this.version = options.version ?? SIM_VERSION;
    this.format = options.format;
    this.bestOf = options.smokeStopAfterTurn !== undefined
      ? 1
      : Math.max(1, options.bestOf ?? 1);
    this.selfProvidedTeam = options.selfProvidedTeam ?? false;
    this.seed = options.seed;
    this.p1Opts = options.p1;
    this.p2Opts = options.p2;
    this.recordAiLogs = options.recordAiLogs ?? true;
    this.liveInfo = options.liveInfo ?? false;
    this.maxTurns = options.maxTurns ?? arena.MAX_BATTLE_TURNS;
    this.maxWallMillis = options.maxWallMillis;
    this.smokeStopAfterTurn = options.smokeStopAfterTurn;
    this.stderrCapture = options.stderrCapture ?? {
      headBytes: 0,
      tailBytes: engine.STDERR_TAIL_BYTES,
    };
    this.timerOverrides = {
      startingBankSeconds: options.timers?.startingBankSeconds,
      graceSeconds: options.timers?.graceSeconds,
      maxTurnSeconds: options.timers?.maxTurnSeconds,
      maxFirstTurnSeconds: options.timers?.maxFirstTurnSeconds,
    };
    this.timers = engine.resolveClockTimers(
      arena.timerSettingsForFormat(options.format),
      this.timerOverrides
    );
    this.readyGraceMillis =
      (options.timers?.readyGraceSeconds ?? arena.READY_GRACE_SECONDS) * 1000;
    this.devMode = options.devMode ?? process.env.ARENA_DEV === '1';
    this.onTurn = options.onTurn;
    this.onGameEnd = options.onGameEnd;
    this.aiLogByTurn = new Map();
    this.infoCoalescer = new engine.InfoCoalescer({
      onBroadcast: () => {
        if (!this.liveInfo || !this.onTurn || this.ended) return;
        if (!this.p1 || !this.p2 || !this.activeTurnState) return;
        const winHistory = this.infoCoalescer.getWinHistory();
        void Promise.resolve(this.onTurn({
          game: this.currentGame,
          bestOf: this.bestOf,
          phase: this.activeTurnState.phase,
          turn: this.currentTurn,
          activeSlot: this.activeTurnState.activeSlot,
          turnStartedAt: this.activeTurnState.turnStartedAt,
          turnBudgetSeconds: this.activeTurnState.turnBudgetSeconds,
          incrementSeconds: this.activeTurnState.incrementSeconds,
          midTurnInfo: true,
          omniscientLog: this.getOmniscientLog(),
          p1: this.buildTurnSlotInfo(this.p1, 0),
          p2: this.buildTurnSlotInfo(this.p2, 1),
          ...(winHistory.length > 0 ? {winHistory} : {}),
        })).catch(() => undefined);
      },
    });
  }

  private getOmniscientLog(): string {
    const rawLog = this.battle?.getLog().join('\n') ?? '';
    return this.recordAiLogs
      ? injectAiLogLines(rawLog, this.aiLogByTurn)
      : rawLog;
  }

  private spawnPlayer(slot: PlayerSlot, spec: AgentLaunchSpec): SandboxedPlayer {
    let proc: ChildProcessWithoutNullStreams;

    if (this.devMode) {
      if (spec.mode === 'container') {
        proc = spawn('podman', [
          'run', '--rm', '-i', '--name', `arena-dev-${slot}-${process.pid}`,
          '--network=none', ...(spec.args ?? []), spec.target,
        ], {stdio: ['pipe', 'pipe', 'pipe']});
      } else {
        proc = spawn(spec.target, spec.args ?? [], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: {...process.env, ...spec.env},
        });
      }
    } else {
      proc = spawn(ARENA_BIN, ['run', slot, spec.mode, spec.target], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    }

    const player: SandboxedPlayer = {
      slot,
      spec,
      proc,
      io: {
        lineQueue: [],
        lineResolver: undefined,
        pendingRequestJson: undefined,
        stderrBuf: new engine.BoundedStderrBuffer(this.stderrCapture),
      },
      turn: {
        slot,
        bankMillis: this.timers.startingBankMillis + this.timers.graceMillis,
        turnRemainingMillis: undefined,
        hasTakenFirstDecision: false,
        retryingInvalidChoice: false,
        invalidStrikes: 0,
        lastRequestJson: undefined,
      },
      errors: engine.emptyProtocolErrorCounts(),
      telemetry: {
        initMillis: 0,
        teamPreviewCount: 0,
        totalTeamPreviewMillis: 0,
        turnDecisionCount: 0,
        totalTurnDecisionMillis: 0,
        lastDecisionMillis: 0,
        gameBaseCpuMillis: undefined,
        gameBaseGpuMillis: undefined,
        gameIncludesInitWall: true,
      },
      lifecycle: {
        exited: false,
        closed: false,
        exitCode: undefined,
        cleanedUp: false,
      },
    };

    const closeWaiter = (code?: number | null) => {
      player.lifecycle.exited = true;
      if (code !== undefined && code !== null) {
        player.lifecycle.exitCode = code;
      }
      engine.wakeLineResolver(player.io);
    };

    engine.attachStdoutLineFramer(
      proc,
      player.io,
      () => {
        // Kill the sandboxed process tree BEFORE marking `exited = true` so a root-owned `limit`
        // child cannot outlive a >64 KiB stdout flood when `stopPlayerForRamRead` skips `killall`.
        this.cleanupSlot(player);
        closeWaiter(1);
      },
      engine.createInfoLineInterceptor(slot, this.infoCoalescer)
    );

    proc.on('exit', code => closeWaiter(code));
    proc.on('close', code => {
      player.lifecycle.closed = true;
      closeWaiter(code);
    });
    proc.on('error', err => {
      player.io.stderrBuf.append(`[arena] spawn failed: ${err.message}\n`);
      closeWaiter(1);
    });

    // Drain stderr while retaining bounded diagnostic output for smoke-test and crash reporting
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk: string) => {
      player.io.stderrBuf.append(chunk);
    });
    // Ignore EPIPE on stdin if child exits mid-write
    proc.stdin.on('error', () => undefined);

    return player;
  }

  private pauseSlot(player: SandboxedPlayer) {
    if (player.lifecycle.exited) return;
    if (this.devMode) {
      if (player.spec.mode === 'container') {
        try {
          execFileSync('podman', ['pause', `arena-dev-${player.slot}-${process.pid}`], {
            stdio: 'ignore',
            timeout: 10_000,
          });
        } catch {}
      } else if (player.proc.pid) {
        try {
          process.kill(player.proc.pid, 'SIGSTOP');
        } catch {}
      }
      return;
    }
    try {
      execFileSync(ARENA_BIN, ['pause', player.slot, player.spec.mode], {
        stdio: ['ignore', 'ignore', 'pipe'],
        timeout: 15_000,
      });
    } catch (err) {
      this.handlePauseError(player, err);
    }
  }

  private handlePauseError(player: SandboxedPlayer, err: unknown) {
    const execErr = err as {
      stderr?: Buffer | string;
      signal?: string | null;
      code?: string;
      message?: string;
    };
    const stderrText = Buffer.isBuffer(execErr.stderr)
      ? execErr.stderr.toString('utf8').trim()
      : typeof execErr.stderr === 'string'
        ? execErr.stderr.trim()
        : '';
    const detail =
      stderrText || execErr.code || execErr.signal || execErr.message || 'unknown error';
    console.error(`[arena] pause ${player.slot} (${player.spec.mode}) failed: ${detail}`);
    if (!player.lifecycle.exited) {
      player.io.stderrBuf.append(`[arena] pause failed: ${detail}\n`);
      this.cleanupSlot(player);
      const isContainerPauseTimeout =
        player.spec.mode === 'container' &&
        (execErr.code === 'ETIMEDOUT' || detail.includes('Timed out waiting to pause container'));
      if (isContainerPauseTimeout) {
        this.ended = true;
        this.winner = 'tie';
        this.endReason = 'arena-error';
        engine.wakeLineResolver(this.p1?.io);
        engine.wakeLineResolver(this.p2?.io);
        if (this.battle) {
          void this.battle.write('>forcetie').catch(() => undefined);
        }
      } else {
        this.forceLose(player.slot, 'crash');
      }
    }
  }

  private resumeSlot(player: SandboxedPlayer) {
    if (player.lifecycle.exited) return;
    if (this.devMode) {
      if (player.spec.mode === 'container') {
        try {
          execFileSync('podman', ['unpause', `arena-dev-${player.slot}-${process.pid}`], {
            stdio: 'ignore',
            timeout: 10_000,
          });
        } catch {}
      } else if (player.proc.pid) {
        try {
          process.kill(player.proc.pid, 'SIGCONT');
        } catch {}
      }
      return;
    }
    try {
      execFileSync(ARENA_BIN, ['resume', player.slot, player.spec.mode], {
        stdio: 'ignore',
        timeout: 10_000,
      });
    } catch {}
  }

  private cleanupSlot(player: SandboxedPlayer | undefined) {
    if (!player || player.lifecycle.cleanedUp) return;
    if (this.devMode) {
      player.lifecycle.cleanedUp = true;
      if (player.spec.mode === 'container') {
        const containerName = `arena-dev-${player.slot}-${process.pid}`;
        try {
          execFileSync('podman', ['rm', '-f', '-t', '0', containerName], {
            stdio: 'ignore',
            timeout: 10_000,
          });
        } catch {}
      } else if (player.proc.pid) {
        // Queue SIGKILL while the process is still SIGSTOP-paused before sending SIGCONT so it
        // terminates immediately upon waking without a user-space execution window.
        try {
          process.kill(player.proc.pid, 'SIGKILL');
        } catch {}
        try {
          process.kill(player.proc.pid, 'SIGCONT');
        } catch {}
      }
      return;
    }
    try {
      execFileSync(ARENA_BIN, ['cleanup', player.slot, player.spec.mode], {
        stdio: 'ignore',
        timeout: 10_000,
      });
      player.lifecycle.cleanedUp = true;
    } catch {}
  }

  private async stopPlayerForRamRead(player: SandboxedPlayer | undefined) {
    if (!player) return;
    if (!player.lifecycle.exited) {
      try {
        player.proc.stdin.end();
      } catch {}
    }
    if (!this.devMode && player.spec.mode === 'container' && !player.lifecycle.cleanedUp) {
      // Even when a container already exited or OOM'd, `arena cleanup` must run before
      // `readPeakRam`/`readCpuMillis` so `record_container_peak_ram` persists cgroup telemetry.
      this.cleanupSlot(player);
    }
    if (player.lifecycle.closed || !player.proc.pid) return;
    if (!player.lifecycle.exited) {
      if (!this.devMode && player.spec.mode === 'native') {
        try {
          execFileSync('sudo', ['-n', '/usr/bin/killall', '-9', '-u', player.slot], {
            stdio: 'ignore',
            timeout: 5_000,
          });
        } catch {}
      } else if (!player.lifecycle.cleanedUp) {
        // Queue SIGKILL before SIGCONT (dev native) so paused processes terminate immediately.
        this.cleanupSlot(player);
      }
    }
    if (player.lifecycle.closed) return;
    // Wait for `close` (not just `exit`) so stdio pipes finish draining into `stderrBuf` before
    // `buildPlayerGameResult` snapshots diagnostic output.
    await new Promise<void>(resolve => {
      const onClose = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        player.proc.off('close', onClose);
        resolve();
      }, 1_000);
      player.proc.once('close', onClose);
    });
  }

  private readStateMetric(
    prefix: string,
    player: SandboxedPlayer,
    minValue: number
  ): number | undefined {
    if (this.devMode) return undefined;
    const stateFile = `/opt/arena/state/${prefix}_${player.slot}`;
    try {
      if (fs.existsSync(stateFile)) {
        const val = Number(fs.readFileSync(stateFile, 'utf8').trim());
        if (Number.isFinite(val) && val >= minValue) return Math.round(val);
      }
    } catch {}
    return undefined;
  }

  private readPeakRam(player: SandboxedPlayer): number {
    return this.readStateMetric('peak_ram', player, 1) ?? 64;
  }

  private readCpuMillis(player: SandboxedPlayer): number | undefined {
    return this.readStateMetric('cpu_millis', player, 0);
  }

  private readGpuMillis(player: SandboxedPlayer): number | undefined {
    return this.readStateMetric('gpu_millis', player, 0);
  }

  private readLineWithTimeout(
    player: SandboxedPlayer,
    budgetMillis: number
  ): Promise<{line: string | undefined; elapsedMillis: number; timedOut: boolean}> {
    const startNs = process.hrtime.bigint();

    if (player.io.lineQueue.length > 0) {
      const line = player.io.lineQueue.shift()!;
      const elapsedMillis = Number(process.hrtime.bigint() - startNs) / 1e6;
      return Promise.resolve({line, elapsedMillis, timedOut: false});
    }
    if (player.lifecycle.exited) {
      const elapsedMillis = Number(process.hrtime.bigint() - startNs) / 1e6;
      return Promise.resolve({line: undefined, elapsedMillis, timedOut: false});
    }

    return new Promise(resolve => {
      const timer = setTimeout(() => {
        player.io.lineResolver = undefined;
        const elapsedMillis = Number(process.hrtime.bigint() - startNs) / 1e6;
        resolve({line: undefined, elapsedMillis, timedOut: true});
      }, Math.max(1, Math.ceil(budgetMillis)));

      player.io.lineResolver = line => {
        clearTimeout(timer);
        const elapsedMillis = Number(process.hrtime.bigint() - startNs) / 1e6;
        resolve({line, elapsedMillis, timedOut: false});
      };
    });
  }

  private forwardStream(player: SandboxedPlayer, stream: AsyncIterable<string>): Promise<void> {
    return (async () => {
      for await (const rawChunk of stream) {
        const chunk = filterPlayerProtocolChunk(rawChunk);
        if (!chunk) continue;

        const inspected = engine.inspectPlayerProtocolChunk(
          chunk,
          player.turn,
          this.ended,
          player.errors
        );
        if (inspected.actionableReqJson) {
          player.io.pendingRequestJson = inspected.actionableReqJson;
        }
        if (inspected.forfeitedInvalidChoice) {
          this.forceLose(player.slot, 'invalid-choice');
        }
        if (inspected.clearQueue) {
          player.io.lineQueue.length = 0;
        }
        if (!player.lifecycle.exited && player.proc.stdin.writable) {
          player.proc.stdin.write(`${chunk}\n`);
          if (inspected.resendLastRequest && player.turn.lastRequestJson) {
            player.proc.stdin.write(`|request|${player.turn.lastRequestJson}\n`);
          }
        }
      }
    })().catch(() => undefined);
  }

  private wakePendingLineResolvers() {
    engine.wakeLineResolver(this.p1?.io);
    engine.wakeLineResolver(this.p2?.io);
  }

  private forceLose(losingSlot: PlayerSlot, reason: string) {
    if (this.ended) return;
    this.ended = true;
    this.winner = losingSlot === 'p1' ? 'p2' : 'p1';
    this.endReason = reason;
    this.wakePendingLineResolvers();
    // `@pkmn/sim` Battle#win resolves SideID ('p1' / 'p2'), not player display names
    if (this.battle) {
      void this.battle.write(`>forcewin ${this.winner}`).catch(() => undefined);
    }
  }

  private remainingWallCapMillis(): number | undefined {
    if (this.maxWallMillis === undefined || this.battleStartedAtNs === undefined) {
      return undefined;
    }
    const elapsedMillis = Number(process.hrtime.bigint() - this.battleStartedAtNs) / 1e6;
    return Math.max(0, this.maxWallMillis - elapsedMillis);
  }

  private stopForDiagnosticCap() {
    if (this.ended) return;
    this.ended = true;
    this.winner = 'tie';
    this.endReason = 'diagnostic-cap';
    this.wakePendingLineResolvers();
    if (this.battle) {
      void this.battle.write('>forcetie').catch(() => undefined);
    }
  }

  private async validatePackedTeam(rawTeam: string | undefined): Promise<string | undefined> {
    if (!rawTeam) return undefined;
    const res = await sim.validateTeam(this.format, rawTeam.trim(), this.version);
    if (res.problems && res.problems.length > 0) return undefined;
    return res.packed;
  }

  private async waitForPlayerStartup(
    slot: PlayerSlot,
    opts: GamePlayerOptions
  ): Promise<boolean> {
    if (this.ended) return false;
    if (this.onTurn) {
      await this.onTurn({
        game: 1,
        bestOf: this.bestOf,
        phase: 'init',
        turn: 0,
        activeSlot: slot,
        turnStartedAt: Math.floor(Date.now() / 1000),
        turnBudgetSeconds: Math.round(this.readyGraceMillis / 1000),
        incrementSeconds: Math.round(this.timers.fullTurnIncrementMillis / 1000),
        omniscientLog: '',
        p1: this.buildTurnSlotInfo(this.p1, 0),
        p2: this.buildTurnSlotInfo(this.p2, 1),
      });
    }

    // Spawn each slot only when its init slice starts (after the prior slot is paused) so we never
    // race `arena pause` against `arena run`'s scratch wipe and `limit` bootstrap.
    const player = this.spawnPlayer(slot, opts.spec);
    if (slot === 'p1') this.p1 = player;
    else this.p2 = player;

    const selfProvidedTeam = this.selfProvidedTeam;
    let remainingBudgetMillis = this.readyGraceMillis;
    let linesRead = 0;
    let slotPaused = false;
    const readyStartNs = process.hrtime.bigint();

    try {
      while (!this.ended) {
        const {line, timedOut} = await this.readLineWithTimeout(player, remainingBudgetMillis);
        const elapsedMillis = Number(process.hrtime.bigint() - readyStartNs) / 1e6;
        remainingBudgetMillis = this.readyGraceMillis - elapsedMillis;

        if (timedOut) {
          this.forceLose(player.slot, 'timeout');
          return false;
        }
        if (line === undefined) {
          this.forceLose(player.slot, player.lifecycle.exitCode === 137 ? 'oom' : 'crash');
          return false;
        }

        linesRead++;
        if (linesRead > engine.MAX_LINES_PER_DECISION) {
          this.forceLose(player.slot, 'crash');
          return false;
        }

        if (selfProvidedTeam) {
          const trimmed = line.trim();
          if (trimmed === '/utm' || trimmed.startsWith('/utm ')) {
            // Pause BEFORE awaiting `sim.validateTeam` so the agent gets zero free CPU while its
            // submitted team is validated.
            this.pauseSlot(player);
            slotPaused = true;
            if (this.ended) return false;
            const valid = await this.validatePackedTeam(trimmed.slice(5));
            if (!valid) {
              this.forceLose(player.slot, 'invalid-choice');
              return false;
            }
            player.teamPacked = valid;
            player.telemetry.initMillis = Math.max(1, Math.ceil(elapsedMillis));
            player.telemetry.lastDecisionMillis = player.telemetry.initMillis;
            return !this.ended;
          }
        } else {
          const parsed = parseAgentStdoutLine(line);
          if (parsed?.kind === 'ready') {
            player.teamPacked = opts.teamPacked;
            player.telemetry.initMillis = Math.max(1, Math.ceil(elapsedMillis));
            player.telemetry.lastDecisionMillis = player.telemetry.initMillis;
            this.pauseSlot(player);
            slotPaused = true;
            return !this.ended;
          }
        }
        if (remainingBudgetMillis <= 0) {
          this.forceLose(player.slot, 'timeout');
          return false;
        }
      }
      return false;
    } finally {
      if (this.activeTurnState) {
        this.activeTurnState.decisionStartNs = undefined;
      }
      if (!slotPaused && !this.ended) {
        this.pauseSlot(player);
      }
    }
  }

  private async stepPlayerDecision(
    player: SandboxedPlayer,
    p1: SandboxedPlayer,
    p2: SandboxedPlayer
  ): Promise<boolean> {
    if (!player.io.pendingRequestJson || this.ended) return false;

    const req = JSON.parse(player.io.pendingRequestJson) as engine.ShowdownRequestLike;
    player.io.pendingRequestJson = undefined;
    const legalChoices = countLegalChoices(req);

    const {totalBudgetMillis, incrementMillis, inactiveLine} = engine.beginTurnClockStep(
      player.turn,
      this.currentTurn,
      this.lastRewardedTurn,
      {
        ...this.timers,
        requestCount: this.requestCount,
        activeSidesCount: this.waveActiveSidesCount,
      }
    );

    if (!player.lifecycle.exited && player.proc.stdin.writable) {
      player.proc.stdin.write(inactiveLine);
    }

    const turnStartedAt = Math.floor(Date.now() / 1000);
    const phase: arena.LivePhase = req.teamPreview ? 'preview' : 'battle';
    const turnBudgetSeconds = Math.round(totalBudgetMillis / 1000);
    const incrementSeconds = Math.round(incrementMillis / 1000);
    this.activeTurnState = {
      phase,
      activeSlot: player.slot,
      turnStartedAt,
      turnBudgetSeconds,
      incrementSeconds,
    };

    if (this.onTurn) {
      const winHistory = this.infoCoalescer.getWinHistory();
      await this.onTurn({
        game: this.currentGame,
        bestOf: this.bestOf,
        phase,
        turn: this.currentTurn,
        activeSlot: player.slot,
        turnStartedAt,
        turnBudgetSeconds,
        incrementSeconds,
        omniscientLog: this.getOmniscientLog(),
        p1: this.buildTurnSlotInfo(p1, 0),
        p2: this.buildTurnSlotInfo(p2, 1),
        ...(winHistory.length > 0 ? {winHistory} : {}),
      });
    }

    let remainingBudgetMillis = totalBudgetMillis;
    let totalElapsedThisDecisionMillis: number;
    let linesReadThisDecision = 0;
    const cpuBeforeMillis = this.readCpuMillis(player);
    const gpuBeforeMillis = this.readGpuMillis(player);
    player.io.lineQueue.length = 0;
    this.resumeSlot(player);
    let slotPaused = false;
    const decisionStartNs = process.hrtime.bigint();
    this.activeTurnState.decisionStartNs = decisionStartNs;

    const recordDecisionLog = (
      wallMillis: number,
      committedInfo?: PublicAgentInfo,
      timedOut?: boolean
    ) => {
      const cpuAfterMillis = this.readCpuMillis(player);
      const cpuMillis = cpuBeforeMillis !== undefined && cpuAfterMillis !== undefined
        ? Math.max(0, Math.round(cpuAfterMillis - cpuBeforeMillis))
        : undefined;
      const gpuAfterMillis = this.readGpuMillis(player);
      const gpuMillis = gpuAfterMillis !== undefined
        ? Math.max(0, Math.round(gpuAfterMillis - (gpuBeforeMillis ?? 0)))
        : undefined;
      const entry: AiLogEntry = {
        ...(committedInfo ?? {}),
        wall: wallMillis,
        ...(cpuMillis !== undefined ? {cpu: cpuMillis} : {}),
        ...(gpuMillis !== undefined && gpuMillis > 0 ? {gpu: gpuMillis} : {}),
        ram: this.readPeakRam(player),
        ...(legalChoices !== undefined ? {choices: legalChoices} : {}),
        ...(timedOut ? {timedOut: true} : {}),
      };
      let turnEntry = this.aiLogByTurn.get(this.currentTurn);
      if (!turnEntry) {
        turnEntry = {};
        this.aiLogByTurn.set(this.currentTurn, turnEntry);
      }
      const list = turnEntry[player.slot] ?? [];
      list.push(entry);
      turnEntry[player.slot] = list;
    };

    try {
      while (!this.ended) {
        const wallRemaining = this.currentTurn >= 1 ? this.remainingWallCapMillis() : undefined;
        if (wallRemaining !== undefined && wallRemaining <= 0) {
          this.stopForDiagnosticCap();
          return false;
        }
        const waitMillis = wallRemaining !== undefined
          ? Math.min(remainingBudgetMillis, wallRemaining)
          : remainingBudgetMillis;
        const cappedByWall = wallRemaining !== undefined && wallRemaining < remainingBudgetMillis;
        const {line, timedOut} = waitMillis <= 0
          ? {line: undefined, timedOut: true}
          : await this.readLineWithTimeout(player, waitMillis);
        if (this.ended) return false;
        if (timedOut && cappedByWall) {
          const postWall = this.remainingWallCapMillis();
          if (postWall !== undefined && postWall <= 0) {
            this.stopForDiagnosticCap();
            return false;
          }
          totalElapsedThisDecisionMillis = Number(process.hrtime.bigint() - decisionStartNs) / 1e6;
          remainingBudgetMillis = totalBudgetMillis - totalElapsedThisDecisionMillis;
          if (remainingBudgetMillis > 0) continue;
        }
        totalElapsedThisDecisionMillis = Number(process.hrtime.bigint() - decisionStartNs) / 1e6;
        remainingBudgetMillis = totalBudgetMillis - totalElapsedThisDecisionMillis;

        if (timedOut || remainingBudgetMillis <= 0) {
          const outcome = engine.applyDecisionTimeout(
            player.turn,
            player.telemetry,
            totalBudgetMillis,
            this.timers.timeoutAutoChoose,
            req.teamPreview
          );
          if (outcome === 'auto-choose') {
            this.infoCoalescer.clearPending(player.slot);
            this.pauseSlot(player);
            slotPaused = true;
            recordDecisionLog(Math.max(1, Math.round(totalBudgetMillis)), undefined, true);
            if (this.ended) return false;
            await this.battle!.write(`>${player.slot} default`);
            return true;
          }
          this.pauseSlot(player);
          slotPaused = true;
          recordDecisionLog(Math.max(1, Math.round(totalBudgetMillis)), undefined, true);
          this.forceLose(player.slot, 'timeout');
          return false;
        }
        if (line === undefined) {
          const reason = player.lifecycle.exitCode === 137 ? 'oom' : 'crash';
          this.forceLose(player.slot, reason);
          return false;
        }

        linesReadThisDecision++;
        if (linesReadThisDecision > engine.MAX_LINES_PER_DECISION) {
          this.forceLose(player.slot, 'crash');
          return false;
        }

        const parsed = parseAgentStdoutLine(line);
        if (parsed?.kind !== 'choice') continue;

        const decisionElapsedMillis = Math.max(1, Math.ceil(totalElapsedThisDecisionMillis));
        engine.chargeDecisionClock(player.turn, decisionElapsedMillis);
        engine.recordDecisionTelemetry(player.telemetry, decisionElapsedMillis, req.teamPreview);

        // Freeze the acting slot before writing into `@pkmn/sim` so it cannot compute while the
        // simulator resolves the wave or delivers the next turn's protocol lines.
        this.pauseSlot(player);
        slotPaused = true;
        if (this.ended) return false;
        const committedInfo = this.infoCoalescer.commitTurn(player.slot, this.currentTurn);
        recordDecisionLog(decisionElapsedMillis, committedInfo);
        const choiceCmd = engine.formatChoiceCommand(parsed.choice, req.teamPreview);
        await this.battle!.write(`>${player.slot} ${choiceCmd}`);
        return true;
      }
      return false;
    } finally {
      if (this.activeTurnState) {
        this.activeTurnState.decisionStartNs = undefined;
      }
      if (!slotPaused && !this.ended) {
        this.pauseSlot(player);
      }
    }
  }

  private resetForNextSeriesGame(p1: SandboxedPlayer, p2: SandboxedPlayer) {
    this.currentTurn = 0;
    this.requestCount = 0;
    this.lastWaveId = 0;
    this.waveActiveSidesCount = 1;
    this.lastRewardedTurn = {p1: -1, p2: -1};
    this.ended = false;
    this.winner = 'tie';
    this.endReason = 'normal';
    this.activeTurnState = undefined;
    this.infoCoalescer.reset();
    this.aiLogByTurn.clear();

    for (const p of [p1, p2]) {
      p.telemetry.gameBaseCpuMillis = this.readCpuMillis(p);
      p.telemetry.gameBaseGpuMillis = this.readGpuMillis(p);
      p.telemetry.gameIncludesInitWall = false;
      p.io.lineQueue.length = 0;
      p.io.pendingRequestJson = undefined;
      p.turn.bankMillis = this.timers.startingBankMillis + this.timers.graceMillis;
      p.turn.turnRemainingMillis = undefined;
      p.turn.hasTakenFirstDecision = false;
      p.turn.retryingInvalidChoice = false;
      p.turn.invalidStrikes = 0;
      p.turn.lastRequestJson = undefined;
      p.errors = engine.emptyProtocolErrorCounts();
      p.telemetry.teamPreviewCount = 0;
      p.telemetry.totalTeamPreviewMillis = 0;
      p.telemetry.turnDecisionCount = 0;
      p.telemetry.totalTurnDecisionMillis = 0;
      p.telemetry.lastDecisionMillis = 0;
    }
  }

  private async playSingleBattle(
    gameNum: number,
    gameSeed: PRNGSeed,
    p1: SandboxedPlayer,
    p2: SandboxedPlayer
  ): Promise<{
    winner: PlayerSlot | 'tie';
    outcome: GameOutcome;
    turns: number;
    endReason: string;
    durationMillis: number;
    omniscientLog: string;
    endData?: sim.BattleEndData;
    winHistory?: arena.WinHistoryPoint[];
  }> {
    this.currentGame = gameNum;
    if (gameNum > 1) {
      this.resetForNextSeriesGame(p1, p2);
    }
    if (this.battle) {
      await this.battle.destroy().catch(() => undefined);
      this.battle = undefined;
    }

    if (p1.lifecycle.exited || p2.lifecycle.exited) {
      if (p1.lifecycle.exited && p2.lifecycle.exited) {
        this.winner = 'tie';
        this.endReason = 'crash';
      } else {
        const exitedPlayer = p1.lifecycle.exited ? p1 : p2;
        this.winner = exitedPlayer.slot === 'p1' ? 'p2' : 'p1';
        this.endReason = exitedPlayer.lifecycle.exitCode === 137 ? 'oom' : 'crash';
      }
      this.ended = true;
      const outcome: GameOutcome =
        this.winner === 'p1' ? 'W' : this.winner === 'p2' ? 'L' : 'T';
      return {
        winner: this.winner,
        outcome,
        turns: 0,
        endReason: this.endReason,
        durationMillis: 0,
        omniscientLog: '',
      };
    }

    const battle = sim.createBattle(this.version);
    this.battle = battle;

    if (gameNum === 1 && !this.selfProvidedTeam) {
      if (this.p1Opts.sendUtm !== false && this.p1Opts.teamPacked && p1.proc.stdin.writable) {
        p1.proc.stdin.write(`|utm|${this.p1Opts.teamPacked}\n`);
      }
      if (this.p2Opts.sendUtm !== false && this.p2Opts.teamPacked && p2.proc.stdin.writable) {
        p2.proc.stdin.write(`|utm|${this.p2Opts.teamPacked}\n`);
      }
    }

    const p1Forward = this.forwardStream(p1, battle.streams.p1);
    const p2Forward = this.forwardStream(p2, battle.streams.p2);

    const omniTask = engine.pumpOmniscientStream({
      battle,
      maxTurns: this.maxTurns,
      smokeStopAfterTurn: this.smokeStopAfterTurn,
      getState: () => ({currentTurn: this.currentTurn, ended: this.ended}),
      onTurnUpdate: turn => {
        this.currentTurn = turn;
      },
      onTerminal: (winner, endReason) => {
        this.ended = true;
        this.winner = winner;
        this.endReason = endReason;
        this.wakePendingLineResolvers();
      },
      onSimError: () => {
        if (!this.ended) {
          this.ended = true;
          this.winner = 'tie';
          this.endReason = 'sim-error';
          this.wakePendingLineResolvers();
        }
      },
    });

    const gameStartedPerf = performance.now();
    this.battleStartedAtNs = process.hrtime.bigint();
    await engine.startBattleProtocol(battle, {
      format: this.format,
      seed: gameSeed,
      p1Team: p1.teamPacked,
      p2Team: p2.teamPacked,
    });

    let idleSpins = 0;
    while (!this.ended) {
      if (this.currentTurn >= 1) {
        const wallRemaining = this.remainingWallCapMillis();
        if (wallRemaining !== undefined && wallRemaining <= 0) {
          this.stopForDiagnosticCap();
          break;
        }
      }
      if (p1.io.pendingRequestJson || p2.io.pendingRequestJson) {
        await Promise.resolve();
        const p1HasReq = Boolean(p1.io.pendingRequestJson);
        const p2HasReq = Boolean(p2.io.pendingRequestJson);
        if (!p1HasReq && !p2HasReq) continue;
        idleSpins = 0;
        if (p1HasReq && p2HasReq && p1.lifecycle.exited && p2.lifecycle.exited) {
          this.ended = true;
          this.winner = 'tie';
          this.endReason = 'crash';
          await battle.write('>forcetie').catch(() => undefined);
          break;
        }
        const isRetryWave =
          (p1HasReq && p1.turn.retryingInvalidChoice) ||
          (p2HasReq && p2.turn.retryingInvalidChoice);
        if (!isRetryWave) {
          const wave = battle.getWaveInfo();
          if (wave.waveId === 0 || wave.waveId !== this.lastWaveId) {
            this.requestCount++;
            this.lastWaveId = wave.waveId;
          }
          this.waveActiveSidesCount =
            wave.activeSides || ((p1HasReq ? 1 : 0) + (p2HasReq ? 1 : 0));
        }
        // Alternate which slot receives the first CPU slice across decision waves
        const ordered = this.requestCount % 2 === 1
          ? [p1, p2]
          : [p2, p1];
        for (const player of ordered) {
          if (this.ended) break;
          if (player.io.pendingRequestJson) {
            await this.stepPlayerDecision(player, p1, p2);
            await Promise.resolve();
            while (
              !this.ended &&
              player.io.pendingRequestJson &&
              player.turn.retryingInvalidChoice
            ) {
              await this.stepPlayerDecision(player, p1, p2);
              await Promise.resolve();
            }
          }
        }
      } else {
        idleSpins++;
        if (idleSpins >= 10 && (p1.lifecycle.exited || p2.lifecycle.exited)) {
          if (p1.lifecycle.exited && p2.lifecycle.exited) {
            this.ended = true;
            this.winner = 'tie';
            this.endReason = 'crash';
            await battle.write('>forcetie').catch(() => undefined);
          } else {
            const exitedPlayer = p1.lifecycle.exited ? p1 : p2;
            this.forceLose(
              exitedPlayer.slot,
              exitedPlayer.lifecycle.exitCode === 137 ? 'oom' : 'crash'
            );
          }
          break;
        }
        if (idleSpins > 2500) {
          this.ended = true;
          this.winner = 'tie';
          this.endReason = 'arbiter-stall';
          await battle.write('>forcetie').catch(() => undefined);
          void battle.destroy().catch(() => undefined);
          break;
        }
        await new Promise(r => setTimeout(r, 2));
      }
    }

    // Wait for both player forwarders alongside `omniTask` so Game `k`'s `|win|`/`|tie` finishes
    // flushing to each agent's stdin pipe before Game `k+1` begins.
    await Promise.all([omniTask, p1Forward, p2Forward]);
    const durationMillis = Math.max(0, Math.round(performance.now() - gameStartedPerf));
    const outcome: GameOutcome =
      this.winner === 'p1' ? 'W' : this.winner === 'p2' ? 'L' : 'T';
    const winHistory = this.infoCoalescer.getWinHistory();
    const endData = this.battle?.getEndData();
    return {
      winner: this.winner,
      outcome,
      turns: this.currentTurn,
      endReason: this.endReason,
      durationMillis,
      omniscientLog: this.getOmniscientLog(),
      ...(endData ? {endData} : {}),
      ...(winHistory.length > 0 ? {winHistory} : {}),
    };
  }

  async run(): Promise<ArenaGameResult> {
    const resolved = await engine.resolveBattleConfig({
      format: this.format,
      version: this.version,
      timerOverrides: this.timerOverrides,
    });
    this.format = resolved.format;
    this.timers = resolved.timers;

    try {
      const p1Ready = await this.waitForPlayerStartup('p1', this.p1Opts);
      const p2Ready = p1Ready ? await this.waitForPlayerStartup('p2', this.p2Opts) : false;
      const p1 = this.p1;
      const p2 = this.p2;
      if (!p1Ready || !p2Ready || !p1 || !p2 || this.ended) {
        await Promise.all([
          this.stopPlayerForRamRead(p1),
          this.stopPlayerForRamRead(p2),
        ]);
        const outcome: GameOutcome =
          this.winner === 'p1' ? 'W' : this.winner === 'p2' ? 'L' : 'T';
        const p1Res = this.buildPlayerGameResult(p1, 0);
        const p2Res = this.buildPlayerGameResult(p2, 1);
        const gamesNeeded = engine.INFRA_VOID_REASONS.has(this.endReason)
          ? 0
          : Math.floor(this.bestOf / 2) + 1;
        const games: ArenaSeriesGameResult[] = Array.from({length: gamesNeeded}, (_, idx) => ({
          gameNumber: idx + 1,
          seed: engine.deriveGameSeed(this.seed, idx + 1),
          winner: this.winner,
          outcome,
          turns: 0,
          endReason: this.endReason,
          durationMillis: 0,
          omniscientLog: '',
          p1: idx === 0 ? p1Res : {...p1Res, initMillis: 0},
          p2: idx === 0 ? p2Res : {...p2Res, initMillis: 0},
        }));
        return {
          winner: this.winner,
          outcome,
          turns: 0,
          endReason: this.endReason,
          omniscientLog: '',
          p1: p1Res,
          p2: p2Res,
          games,
        };
      }

      const games: ArenaSeriesGameResult[] = [];
      let totalTurns = 0;
      let totalP1Decisions = 0;
      let totalP1TurnMillis = 0;
      let totalP1PreviewCount = 0;
      let totalP1PreviewMillis = 0;
      let totalP2Decisions = 0;
      let totalP2TurnMillis = 0;
      let totalP2PreviewCount = 0;
      let totalP2PreviewMillis = 0;
      const p1TotalErrors = engine.emptyProtocolErrorCounts();
      const p2TotalErrors = engine.emptyProtocolErrorCounts();
      const addErrors = (acc: engine.ProtocolErrorCounts, src: engine.ProtocolErrorCounts) => {
        acc.invalidCantMove += src.invalidCantMove;
        acc.invalidCantSwitch += src.invalidCantSwitch;
        acc.invalidTarget += src.invalidTarget;
        acc.invalidOther += src.invalidOther;
        acc.unavailableChoices += src.unavailableChoices;
      };

      for (let gameNum = 1; gameNum <= this.bestOf; gameNum++) {
        const gameSeed = engine.deriveGameSeed(this.seed, gameNum);
        const g = await this.playSingleBattle(gameNum, gameSeed, p1, p2);
        totalTurns += g.turns;
        totalP1Decisions += p1.telemetry.turnDecisionCount;
        totalP1TurnMillis += p1.telemetry.totalTurnDecisionMillis;
        totalP1PreviewCount += p1.telemetry.teamPreviewCount;
        totalP1PreviewMillis += p1.telemetry.totalTeamPreviewMillis;
        totalP2Decisions += p2.telemetry.turnDecisionCount;
        totalP2TurnMillis += p2.telemetry.totalTurnDecisionMillis;
        totalP2PreviewCount += p2.telemetry.teamPreviewCount;
        totalP2PreviewMillis += p2.telemetry.totalTeamPreviewMillis;
        addErrors(p1TotalErrors, p1.errors);
        addErrors(p2TotalErrors, p2.errors);

        const tentativeOutcomes = [...games.map(x => x.outcome), g.outcome];
        const {p1Score, p2Score} = engine.computeSeriesOutcome(tentativeOutcomes);
        const isInfraVoid = engine.INFRA_VOID_REASONS.has(g.endReason);
        const isLastGame =
          isInfraVoid ||
          gameNum === this.bestOf ||
          p1Score > this.bestOf / 2 ||
          p2Score > this.bestOf / 2;

        if (isLastGame) {
          await Promise.all([
            this.stopPlayerForRamRead(p1),
            this.stopPlayerForRamRead(p2),
          ]);
        }

        const p1GameRes = this.buildPlayerGameResult(p1, 0);
        const p2GameRes = this.buildPlayerGameResult(p2, 1);
        const seriesGame: ArenaSeriesGameResult = {
          gameNumber: gameNum,
          seed: gameSeed,
          winner: g.winner,
          outcome: g.outcome,
          turns: g.turns,
          endReason: g.endReason,
          durationMillis: g.durationMillis,
          omniscientLog: g.omniscientLog,
          ...(g.endData ? {endData: g.endData} : {}),
          p1: p1GameRes,
          p2: p2GameRes,
          ...(g.winHistory ? {winHistory: g.winHistory} : {}),
        };
        games.push(seriesGame);
        await this.onGameEnd?.(seriesGame);

        if (isLastGame) break;
      }

      if (this.bestOf === 1) {
        const only = games[0];
        return {
          winner: only.winner,
          outcome: only.outcome,
          turns: only.turns,
          endReason: only.endReason,
          omniscientLog: only.omniscientLog,
          ...(only.endData ? {endData: only.endData} : {}),
          p1: only.p1,
          p2: only.p2,
          ...(only.winHistory ? {winHistory: only.winHistory} : {}),
          games,
        };
      }

      const finalP1Ram = this.readPeakRam(p1);
      const finalP2Ram = this.readPeakRam(p2);
      for (const gm of games) {
        if (gm.p1.peakRam <= 64 && finalP1Ram > gm.p1.peakRam) gm.p1.peakRam = finalP1Ram;
        if (gm.p2.peakRam <= 64 && finalP2Ram > gm.p2.peakRam) gm.p2.peakRam = finalP2Ram;
      }

      const infraVoidGame = games.find(gm => engine.INFRA_VOID_REASONS.has(gm.endReason));
      const {outcome: seriesOutcome} = engine.computeSeriesOutcome(games.map(gm => gm.outcome));
      const matchOutcome: GameOutcome = infraVoidGame ? 'T' : seriesOutcome;
      const matchWinner: PlayerSlot | 'tie' = infraVoidGame
        ? 'tie'
        : matchOutcome === 'W'
          ? 'p1'
          : matchOutcome === 'L'
            ? 'p2'
            : 'tie';
      const lastGame = games[games.length - 1];
      let matchEndReason = infraVoidGame ? infraVoidGame.endReason : lastGame.endReason;
      if (!infraVoidGame) {
        for (let i = games.length - 1; i >= 0; i--) {
          if (games[i].endReason !== 'win' && games[i].endReason !== 'normal') {
            matchEndReason = games[i].endReason;
            break;
          }
        }
      }

      const p1TotalWallMillis =
        p1.telemetry.initMillis + totalP1PreviewMillis + totalP1TurnMillis;
      const p2TotalWallMillis =
        p2.telemetry.initMillis + totalP2PreviewMillis + totalP2TurnMillis;
      const p1CpuCores = computeEffectiveCpuCores(this.readCpuMillis(p1), p1TotalWallMillis);
      const p2CpuCores = computeEffectiveCpuCores(this.readCpuMillis(p2), p2TotalWallMillis);
      const p1GpuPercent = computeEffectiveGpuPercent(this.readGpuMillis(p1), p1TotalWallMillis);
      const p2GpuPercent = computeEffectiveGpuPercent(this.readGpuMillis(p2), p2TotalWallMillis);
      const p1Stderr = p1.io.stderrBuf.format();
      const p2Stderr = p2.io.stderrBuf.format();

      return {
        winner: matchWinner,
        outcome: matchOutcome,
        turns: totalTurns,
        endReason: matchEndReason,
        omniscientLog: games[0].omniscientLog,
        ...(games[0].endData ? {endData: games[0].endData} : {}),
        p1: {
          ...(p1.teamPacked !== undefined ? {teamPacked: p1.teamPacked} : {}),
          bankSeconds: lastGame.p1.bankSeconds,
          peakRam: Math.max(finalP1Ram, ...games.map(gm => gm.p1.peakRam)),
          ...(p1CpuCores !== undefined ? {cpuCores: p1CpuCores} : {}),
          ...(p1GpuPercent !== undefined ? {gpuPercent: p1GpuPercent} : {}),
          initMillis: Math.round(p1.telemetry.initMillis),
          ...(totalP1PreviewCount > 0
            ? {teamPreviewMillis: Math.round(totalP1PreviewMillis / totalP1PreviewCount)}
            : {}),
          meanTurnMillis: totalP1Decisions > 0
            ? Math.round(totalP1TurnMillis / totalP1Decisions)
            : 0,
          lastTurnMillis: lastGame.p1.lastTurnMillis,
          ...(lastGame.p1.pokemon !== undefined ? {pokemon: lastGame.p1.pokemon} : {}),
          ...(lastGame.p1.info !== undefined ? {info: lastGame.p1.info} : {}),
          infoCompliance: engine.mergeInfoCompliance(...games.map(gm => gm.p1.infoCompliance)),
          errors: p1TotalErrors,
          ...(p1.lifecycle.exitCode !== undefined ? {exitCode: p1.lifecycle.exitCode} : {}),
          ...(p1Stderr ? {stderr: p1Stderr} : {}),
        },
        p2: {
          ...(p2.teamPacked !== undefined ? {teamPacked: p2.teamPacked} : {}),
          bankSeconds: lastGame.p2.bankSeconds,
          peakRam: Math.max(finalP2Ram, ...games.map(gm => gm.p2.peakRam)),
          ...(p2CpuCores !== undefined ? {cpuCores: p2CpuCores} : {}),
          ...(p2GpuPercent !== undefined ? {gpuPercent: p2GpuPercent} : {}),
          initMillis: Math.round(p2.telemetry.initMillis),
          ...(totalP2PreviewCount > 0
            ? {teamPreviewMillis: Math.round(totalP2PreviewMillis / totalP2PreviewCount)}
            : {}),
          meanTurnMillis: totalP2Decisions > 0
            ? Math.round(totalP2TurnMillis / totalP2Decisions)
            : 0,
          lastTurnMillis: lastGame.p2.lastTurnMillis,
          ...(lastGame.p2.pokemon !== undefined ? {pokemon: lastGame.p2.pokemon} : {}),
          ...(lastGame.p2.info !== undefined ? {info: lastGame.p2.info} : {}),
          infoCompliance: engine.mergeInfoCompliance(...games.map(gm => gm.p2.infoCompliance)),
          errors: p2TotalErrors,
          ...(p2.lifecycle.exitCode !== undefined ? {exitCode: p2.lifecycle.exitCode} : {}),
          ...(p2Stderr ? {stderr: p2Stderr} : {}),
        },
        ...(games[0].winHistory ? {winHistory: games[0].winHistory} : {}),
        games,
      };
    } finally {
      this.infoCoalescer.dispose();
      if (this.battle) {
        void this.battle.destroy().catch(() => undefined);
      }
      this.cleanupSlot(this.p1);
      this.cleanupSlot(this.p2);
    }
  }

  private activeWallMillis(player: SandboxedPlayer): number {
    let activeWallMillis =
      (player.telemetry.gameIncludesInitWall ? player.telemetry.initMillis : 0) +
      player.telemetry.totalTeamPreviewMillis +
      player.telemetry.totalTurnDecisionMillis;
    if (
      this.activeTurnState?.activeSlot === player.slot &&
      this.activeTurnState.decisionStartNs !== undefined
    ) {
      const elapsedNs = process.hrtime.bigint() - this.activeTurnState.decisionStartNs;
      activeWallMillis += Number(elapsedNs) / 1e6;
    }
    return activeWallMillis;
  }

  private computeCpuCores(player: SandboxedPlayer): number | undefined {
    const rawCpu = this.readCpuMillis(player);
    if (rawCpu === undefined) return undefined;
    const cpuMillis = player.telemetry.gameBaseCpuMillis !== undefined
      ? Math.max(0, rawCpu - player.telemetry.gameBaseCpuMillis)
      : rawCpu;
    return computeEffectiveCpuCores(cpuMillis, this.activeWallMillis(player));
  }

  private computeGpuPercent(player: SandboxedPlayer): number | undefined {
    const rawGpu = this.readGpuMillis(player);
    if (rawGpu === undefined) return undefined;
    const gpuMillis = player.telemetry.gameBaseGpuMillis !== undefined
      ? Math.max(0, rawGpu - player.telemetry.gameBaseGpuMillis)
      : rawGpu;
    return computeEffectiveGpuPercent(gpuMillis, this.activeWallMillis(player));
  }

  private buildSlotTelemetry(player: SandboxedPlayer, slot: PlayerSlot) {
    const pokemon = this.battle?.getPokemon(slot);
    const info = this.liveInfo
      ? this.infoCoalescer.getLive(slot)
      : this.infoCoalescer.getCommittedLatest(slot);
    const teamPreviewMillis = player.telemetry.teamPreviewCount > 0
      ? Math.round(player.telemetry.totalTeamPreviewMillis / player.telemetry.teamPreviewCount)
      : undefined;
    const cpuCores = this.computeCpuCores(player);
    const gpuPercent = this.computeGpuPercent(player);
    return {
      bankSeconds: Math.max(
        0,
        Math.round(Math.min(player.turn.bankMillis, this.timers.startingBankMillis) / 1000)
      ),
      ram: this.readPeakRam(player),
      ...(cpuCores !== undefined ? {cpuCores} : {}),
      ...(gpuPercent !== undefined ? {gpuPercent} : {}),
      initMillis: Math.round(player.telemetry.initMillis),
      ...(teamPreviewMillis !== undefined ? {teamPreviewMillis} : {}),
      lastTurnMillis: Math.round(player.telemetry.lastDecisionMillis),
      meanTurnMillis: player.telemetry.turnDecisionCount > 0
        ? Math.round(player.telemetry.totalTurnDecisionMillis / player.telemetry.turnDecisionCount)
        : 0,
      ...(pokemon !== undefined ? {pokemon} : {}),
      ...(info !== undefined ? {info} : {}),
    };
  }

  private buildTurnSlotInfo(
    player: SandboxedPlayer | undefined,
    sideIdx: 0 | 1
  ): TurnSlotInfo {
    if (!player) {
      return {
        bankSeconds: Math.max(0, Math.round(this.timers.startingBankMillis / 1000)),
        ram: 64,
        initMillis: 0,
        lastTurnMillis: 0,
        meanTurnMillis: 0,
      };
    }
    return this.buildSlotTelemetry(player, sideIdx === 0 ? 'p1' : 'p2');
  }

  private buildPlayerGameResult(
    player: SandboxedPlayer | undefined,
    sideIdx: 0 | 1
  ): PlayerGameResult {
    const slot = sideIdx === 0 ? 'p1' : 'p2';
    if (!player) {
      return {
        bankSeconds: Math.max(0, Math.round(this.timers.startingBankMillis / 1000)),
        peakRam: 64,
        initMillis: 0,
        meanTurnMillis: 0,
        lastTurnMillis: 0,
        infoCompliance: this.infoCoalescer.getCompliance(slot),
        errors: engine.emptyProtocolErrorCounts(),
      };
    }
    const {ram, ...telemetry} = this.buildSlotTelemetry(player, slot);
    const stderr = player.io.stderrBuf.format();
    return {
      ...telemetry,
      ...(player.teamPacked !== undefined ? {teamPacked: player.teamPacked} : {}),
      peakRam: ram,
      infoCompliance: this.infoCoalescer.getCompliance(slot),
      errors: {...player.errors},
      ...(player.lifecycle.exitCode !== undefined ? {exitCode: player.lifecycle.exitCode} : {}),
      ...(stderr ? {stderr} : {}),
    };
  }
}
