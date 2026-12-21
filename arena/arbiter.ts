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
}

export interface PlayerGameResult {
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
}

interface SandboxedPlayer {
  slot: PlayerSlot;
  spec: AgentLaunchSpec;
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

interface ShowdownRequestLike {
  teamPreview?: boolean;
  active?: Array<{
    moves?: Array<{disabled?: boolean | string}>;
    trapped?: boolean;
    maybeTrapped?: boolean;
    canMegaEvo?: boolean;
    canMegaEvoX?: boolean;
    canMegaEvoY?: boolean;
    canUltraBurst?: boolean;
    canZMove?: Array<unknown> | null;
    canDynamax?: boolean;
    canTerastallize?: string;
  } | null>;
  forceSwitch?: boolean[];
  side?: {
    pokemon?: Array<{active?: boolean; condition?: string}>;
  };
}

// Counts approximate legal actions in a `@pkmn/sim` battle request for archived decision logs.
export function countLegalChoices(req: ShowdownRequestLike): number | undefined {
  if (req.teamPreview) return undefined;
  const party = Array.isArray(req.side?.pokemon) ? req.side.pokemon : [];
  const aliveBench = party.filter(
    p => !p.active && typeof p.condition === 'string' && !p.condition.endsWith(' fnt')
  ).length;
  if (Array.isArray(req.forceSwitch)) {
    const needed = req.forceSwitch.filter(Boolean).length;
    if (needed === 0) return undefined;
    return Math.max(1, aliveBench);
  }
  if (Array.isArray(req.active) && req.active.length > 0) {
    let total = 1;
    let counted = false;
    for (const slot of req.active) {
      if (!slot) continue;
      const moves = Array.isArray(slot.moves)
        ? slot.moves.filter(m => !m.disabled).length
        : 0;
      const hasGimmick = Boolean(
        slot.canMegaEvo ||
        slot.canMegaEvoX ||
        slot.canMegaEvoY ||
        slot.canUltraBurst ||
        slot.canDynamax ||
        slot.canTerastallize
      );
      const zMoves = Array.isArray(slot.canZMove) ? slot.canZMove.filter(Boolean).length : 0;
      const moveChoices = moves * (hasGimmick ? 2 : 1) + zMoves;
      // Intentionally ignore `maybeTrapped`: unconfirmed trapping abilities (e.g. Magnet Pull,
      // Arena Trap) still permit switch attempts until Showdown refuses one and sets `trapped`.
      const switches = slot.trapped ? 0 : aliveBench;
      const slotChoices = Math.max(1, moveChoices + switches);
      total *= slotChoices;
      counted = true;
    }
    return counted ? total : undefined;
  }
  return undefined;
}

export class TimeSlicedArenaGame {
  private readonly version: string;
  private format: string;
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
  private readonly infoCoalescer: engine.InfoCoalescer;
  private readonly aiLogByTurn: Map<number, {p1?: AiLogEntry[]; p2?: AiLogEntry[]}>;

  private battle: sim.BattleHandle | undefined = undefined;
  private battleStartedAtNs: bigint | undefined = undefined;

  private p1: SandboxedPlayer | undefined = undefined;
  private p2: SandboxedPlayer | undefined = undefined;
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
    this.aiLogByTurn = new Map();
    this.infoCoalescer = new engine.InfoCoalescer({
      onBroadcast: () => {
        if (!this.liveInfo || !this.onTurn || this.ended) return;
        if (!this.p1 || !this.p2 || !this.activeTurnState) return;
        const winHistory = this.infoCoalescer.getWinHistory();
        void Promise.resolve(this.onTurn({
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

  private readPeakRam(player: SandboxedPlayer): number {
    if (!this.devMode) {
      const stateFile = `/opt/arena/state/peak_ram_${player.slot}`;
      try {
        if (fs.existsSync(stateFile)) {
          const val = Number(fs.readFileSync(stateFile, 'utf8').trim());
          if (Number.isFinite(val) && val > 0) return Math.round(val);
        }
      } catch {}
    }
    return 64;
  }

  private readCpuMillis(player: SandboxedPlayer): number | undefined {
    if (!this.devMode) {
      const stateFile = `/opt/arena/state/cpu_millis_${player.slot}`;
      try {
        if (fs.existsSync(stateFile)) {
          const val = Number(fs.readFileSync(stateFile, 'utf8').trim());
          if (Number.isFinite(val) && val >= 0) return Math.round(val);
        }
      } catch {}
    }
    return undefined;
  }

  private readGpuMillis(player: SandboxedPlayer): number | undefined {
    if (!this.devMode) {
      const stateFile = `/opt/arena/state/gpu_millis_${player.slot}`;
      try {
        if (fs.existsSync(stateFile)) {
          const val = Number(fs.readFileSync(stateFile, 'utf8').trim());
          if (Number.isFinite(val) && val >= 0) return Math.round(val);
        }
      } catch {}
    }
    return undefined;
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

  private forwardStream(player: SandboxedPlayer, stream: AsyncIterable<string>) {
    void (async () => {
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

  private async waitForPlayerReady(
    slot: PlayerSlot,
    spec: AgentLaunchSpec
  ): Promise<boolean> {
    if (this.ended) return false;
    if (this.onTurn) {
      await this.onTurn({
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
    const player = this.spawnPlayer(slot, spec);
    if (slot === 'p1') this.p1 = player;
    else this.p2 = player;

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
          this.ended = true;
          this.winner = player.slot === 'p1' ? 'p2' : 'p1';
          this.endReason = 'timeout';
          return false;
        }
        if (line === undefined) {
          this.ended = true;
          this.winner = player.slot === 'p1' ? 'p2' : 'p1';
          this.endReason = player.lifecycle.exitCode === 137 ? 'oom' : 'crash';
          return false;
        }

        linesRead++;
        if (linesRead > engine.MAX_LINES_PER_DECISION) {
          this.ended = true;
          this.winner = player.slot === 'p1' ? 'p2' : 'p1';
          this.endReason = 'crash';
          return false;
        }

        const parsed = parseAgentStdoutLine(line);
        if (parsed?.kind === 'ready') {
          player.telemetry.initMillis = Math.max(1, Math.ceil(elapsedMillis));
          player.telemetry.lastDecisionMillis = player.telemetry.initMillis;
          this.pauseSlot(player);
          slotPaused = true;
          return !this.ended;
        }
        if (remainingBudgetMillis <= 0) {
          this.ended = true;
          this.winner = player.slot === 'p1' ? 'p2' : 'p1';
          this.endReason = 'timeout';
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

    const req = JSON.parse(player.io.pendingRequestJson) as ShowdownRequestLike;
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

  async run(): Promise<ArenaGameResult> {
    const resolved = await engine.resolveBattleConfig({
      format: this.format,
      version: this.version,
      timerOverrides: this.timerOverrides,
    });
    this.format = resolved.format;
    this.timers = resolved.timers;

    try {
      const p1Ready = await this.waitForPlayerReady('p1', this.p1Opts.spec);
      const p2Ready = p1Ready ? await this.waitForPlayerReady('p2', this.p2Opts.spec) : false;
      const p1 = this.p1;
      const p2 = this.p2;
      if (!p1Ready || !p2Ready || !p1 || !p2 || this.ended) {
        await Promise.all([
          this.stopPlayerForRamRead(p1),
          this.stopPlayerForRamRead(p2),
        ]);
        const outcome: GameOutcome =
          this.winner === 'p1' ? 'W' : this.winner === 'p2' ? 'L' : 'T';
        return {
          winner: this.winner,
          outcome,
          turns: 0,
          endReason: this.endReason,
          omniscientLog: '',
          p1: this.buildPlayerGameResult(p1, 0),
          p2: this.buildPlayerGameResult(p2, 1),
        };
      }

      const battle = sim.createBattle(this.version);
      this.battle = battle;

      if (this.p1Opts.sendUtm !== false && this.p1Opts.teamPacked && p1.proc.stdin.writable) {
        p1.proc.stdin.write(`|utm|${this.p1Opts.teamPacked}\n`);
      }
      if (this.p2Opts.sendUtm !== false && this.p2Opts.teamPacked && p2.proc.stdin.writable) {
        p2.proc.stdin.write(`|utm|${this.p2Opts.teamPacked}\n`);
      }

      this.forwardStream(p1, battle.streams.p1);
      this.forwardStream(p2, battle.streams.p2);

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

      this.battleStartedAtNs = process.hrtime.bigint();
      await engine.startBattleProtocol(battle, {
        format: this.format,
        seed: this.seed,
        p1Team: this.p1Opts.teamPacked,
        p2Team: this.p2Opts.teamPacked,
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

      await omniTask;
      await Promise.all([
        this.stopPlayerForRamRead(p1),
        this.stopPlayerForRamRead(p2),
      ]);
      const outcome: GameOutcome =
        this.winner === 'p1' ? 'W' : this.winner === 'p2' ? 'L' : 'T';

      const winHistory = this.infoCoalescer.getWinHistory();
      const endData = this.battle?.getEndData();
      return {
        winner: this.winner,
        outcome,
        turns: this.currentTurn,
        endReason: this.endReason,
        omniscientLog: this.getOmniscientLog(),
        ...(endData ? {endData} : {}),
        p1: this.buildPlayerGameResult(p1, 0),
        p2: this.buildPlayerGameResult(p2, 1),
        ...(winHistory.length > 0 ? {winHistory} : {}),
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
      player.telemetry.initMillis +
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
    return computeEffectiveCpuCores(this.readCpuMillis(player), this.activeWallMillis(player));
  }

  private computeGpuPercent(player: SandboxedPlayer): number | undefined {
    return computeEffectiveGpuPercent(this.readGpuMillis(player), this.activeWallMillis(player));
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
    const slot = sideIdx === 0 ? 'p1' : 'p2';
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
    const pokemon = this.battle?.getPokemon(slot);
    const info = this.liveInfo
      ? this.infoCoalescer.getLive(slot)
      : this.infoCoalescer.getCommittedLatest(slot);
    const teamPreviewMillis = player.telemetry.teamPreviewCount > 0
      ? Math.round(player.telemetry.totalTeamPreviewMillis / player.telemetry.teamPreviewCount)
      : undefined;
    const cpuCores = this.computeCpuCores(player);
    const gpuPercent = this.computeGpuPercent(player);
    const stderr = player.io.stderrBuf.format();
    return {
      bankSeconds: Math.max(
        0,
        Math.round(Math.min(player.turn.bankMillis, this.timers.startingBankMillis) / 1000)
      ),
      peakRam: this.readPeakRam(player),
      ...(cpuCores !== undefined ? {cpuCores} : {}),
      ...(gpuPercent !== undefined ? {gpuPercent} : {}),
      initMillis: Math.round(player.telemetry.initMillis),
      ...(teamPreviewMillis !== undefined ? {teamPreviewMillis} : {}),
      meanTurnMillis: player.telemetry.turnDecisionCount > 0
        ? Math.round(player.telemetry.totalTurnDecisionMillis / player.telemetry.turnDecisionCount)
        : 0,
      lastTurnMillis: Math.round(player.telemetry.lastDecisionMillis),
      ...(pokemon !== undefined ? {pokemon} : {}),
      ...(info !== undefined ? {info} : {}),
      infoCompliance: this.infoCoalescer.getCompliance(slot),
      errors: {...player.errors},
      ...(player.lifecycle.exitCode !== undefined ? {exitCode: player.lifecycle.exitCode} : {}),
      ...(stderr ? {stderr} : {}),
    };
  }
}
