import {ChildProcessWithoutNullStreams, spawn} from 'child_process';
import * as crypto from 'crypto';
import * as path from 'path';

import type {PRNGSeed} from '@pkmn/sim';

import {SIM_VERSION} from '../../db/ladders';
import {getTournamentBestOf} from '../../db/tournaments';
import * as arena from '../../server/arena';
import {
  AiLogEntry,
  PublicAgentInfo,
  filterPlayerProtocolChunk,
  injectAiLogLines,
  parseAgentStdoutLine,
} from '../../server/protocol';
import {GameOutcome} from '../../server/ratings';
import * as sim from '../../server/sim';
import {toID} from '../../static/util';
import * as teams from '../../teams';
import * as engine from '../engine';
import * as oci from '../oci';

type PlayerSlot = engine.PlayerSlot;

export function deriveGameSeed(baseSeed: PRNGSeed, gameNumber: number): PRNGSeed {
  if (gameNumber <= 1) return baseSeed;
  const digest = crypto
    .createHash('sha256')
    .update(`${baseSeed}:g${gameNumber}`)
    .digest();
  if (baseSeed.startsWith('sodium,')) {
    return `sodium,${digest.toString('hex')}`;
  }
  const s0 = digest.readUInt16BE(0);
  const s1 = digest.readUInt16BE(2);
  const s2 = digest.readUInt16BE(4);
  const s3 = digest.readUInt16BE(6);
  return `${s0},${s1},${s2},${s3}`;
}

export function computeSeriesOutcome(
  outcomes: readonly GameOutcome[]
): {outcome: GameOutcome; p1Score: number; p2Score: number} {
  let p1Score = 0;
  for (const o of outcomes) {
    p1Score += o === 'W' ? 1 : o === 'T' ? 0.5 : 0;
  }
  const p2Score = outcomes.length - p1Score;
  const outcome: GameOutcome = p1Score > p2Score ? 'W' : p2Score > p1Score ? 'L' : 'T';
  return {outcome, p1Score, p2Score};
}

export interface AgentSpec {
  agentId: string;
  displayName: string;
  vmHost: string;
  controlSocket: string;
  // Optional local override for dev/testing without SSH to a GCE VM
  localCommand?: string;
  localArgs?: string[];
}

export interface TurnSlotBroadcast {
  bankSeconds: number;
  thinking: boolean;
  pokemon?: unknown[];
  info?: PublicAgentInfo;
}

export interface TurnBroadcastInfo {
  turn: number;
  p1: TurnSlotBroadcast;
  p2: TurnSlotBroadcast;
  winHistory?: arena.WinHistoryPoint[];
}

export type SeriesGameSummary = arena.SeriesGameSummary;

export interface GamePlayerStats {
  bankSeconds: number;
  initMillis?: number;
  teamPreviewMillis?: number;
  meanTurnMillis: number;
  peakRam: number;
  pokemon?: arena.PokemonHealth[];
  infoCompliance?: engine.InfoCompliance;
  errors?: engine.ProtocolErrorCounts;
  stderr?: string;
}

export interface PlayerResult extends GamePlayerStats {
  teamPacked: string;
}

export interface SeriesGameResult {
  seed: PRNGSeed;
  outcome: GameOutcome;
  turns: number;
  endReason: string;
  omniscientLog: string;
  endData?: sim.BattleEndData;
  p1: GamePlayerStats;
  p2: GamePlayerStats;
}

export interface GamePlayerOptions {
  spec: AgentSpec;
  teamPacked?: string;
  // TODO: Remove once `engine.LEGACY_NO_RANDOM_UTM_VERSIONS` is retired (defaults to `true`).
  sendUtm?: boolean;
}

export interface GameCallbacks {
  onGameStart?: (info: {
    game: number;
    bestOf: number;
    summaries: SeriesGameSummary[];
  }) => void | Promise<void>;
  onSpectatorChunk?: (chunk: string, state: TurnBroadcastInfo) => void;
  onClockChange?: (state: TurnBroadcastInfo) => void;
}

export interface GameOptions {
  format: string;
  version?: string;
  bestOf?: number;
  seed: PRNGSeed;
  p1: GamePlayerOptions;
  p2: GamePlayerOptions;
  maxTurns?: number;
  maxWallMillis?: number;
  smokeStopAfterTurn?: number;
  stderrCapture?: engine.StderrCaptureLimits;
  timers?: engine.GameTimerOptions;
  callbacks?: GameCallbacks;
}

export interface GameResult {
  winner: PlayerSlot | 'tie' | 'preempted';
  outcome?: GameOutcome;
  preemptedSlot?: PlayerSlot;
  turns: number;
  endReason: string;
  launchError?: string;
  omniscientLog: string;
  p1: PlayerResult;
  p2: PlayerResult;
  games: SeriesGameResult[];
}

interface RemoteTournamentPlayer {
  slot: PlayerSlot;
  spec: AgentSpec;
  proc: ChildProcessWithoutNullStreams;
  io: engine.LineIoState & {
    stderrBuf: engine.BoundedStderrBuffer;
  };
  relay: {
    usesRelay: boolean;
    reqSeq: number;
    turnMillisByLine: Map<number, number>;
    turnMillisWaiter: {lineSeq: number; wake: () => void} | undefined;
  };
  turn: engine.PlayerTurnState;
  errors: engine.ProtocolErrorCounts;
  telemetry: engine.DecisionTelemetry & {
    initMillis: number;
    peakRam: number;
  };
  state: {
    spotPreempted: boolean;
    sshDisconnected: boolean;
    launchError: string | undefined;
    thinking: boolean;
    exited: boolean;
    closed: boolean;
    exitCode: number | undefined;
    spawnError: boolean;
  };
}

const {MAX_STDOUT_LINE_CHARS, MAX_LINE_QUEUE, MAX_LINES_PER_DECISION, rewriteBlindPlayerNames} =
  engine;
export {rewriteBlindPlayerNames};

export interface TeamPair {
  p1Team: string;
  p2Team: string;
}

export function buildLockedTournamentTeamBook(
  teamPool: readonly string[],
  pairCount: number,
  format: string,
  tournamentId = '1'
): TeamPair[] {
  const uniqueTeams = [...new Set(teamPool.filter(Boolean))];
  if (uniqueTeams.length < 2 || pairCount <= 0) return [];

  const cleanFormat = toID(format);
  const dex = teams.getDex(cleanFormat);
  const defaultLevel = teams.defaultLevelForFormat(cleanFormat);

  // Deterministically order teams by SHA-256(tournamentId:packed) so every Coordinator restart
  // reconstructs the identical locked 2M-team book from the tournament's teamPool.
  const annotated = uniqueTeams
    .map(packed => {
      const sets = teams.parseTeam(dex, packed);
      const sortHash = crypto
        .createHash('sha256')
        .update(`${tournamentId}:${packed}`)
        .digest('hex');
      return {packed, sets, sortHash};
    })
    .sort((a, b) => a.sortHash.localeCompare(b.sortHash));

  const targetTeams = pairCount * 2;
  const selected: typeof annotated = [];
  const usedPacked = new Set<string>();

  // Pass 1: Select up to 2M pairwise-distinct teams (teamDistance >= THRESHOLD)
  for (const item of annotated) {
    if (selected.length >= targetTeams) break;
    const isDistinctFromSelected = selected.every(
      prev => teams.teamDistance(dex, item.sets, prev.sets, defaultLevel) >= teams.THRESHOLD
    );
    if (!isDistinctFromSelected) continue;
    usedPacked.add(item.packed);
    selected.push(item);
  }

  // Fallback if the pool has fewer than 2M pairwise-distinct teams: fill from remaining teams
  if (selected.length < targetTeams) {
    for (const item of annotated) {
      if (selected.length >= targetTeams) break;
      if (usedPacked.has(item.packed)) continue;
      usedPacked.add(item.packed);
      selected.push(item);
    }
  }

  // Pair the selected teams into M match pairs with teamDistance >= THRESHOLD
  const remaining = [...selected];
  const pairs: Array<{a: (typeof annotated)[number]; b: (typeof annotated)[number]}> = [];

  while (remaining.length >= 2) {
    const a = remaining.shift()!;
    let partnerIdx = remaining.findIndex(
      cand => teams.teamDistance(dex, a.sets, cand.sets, defaultLevel) >= teams.THRESHOLD
    );
    if (partnerIdx < 0) partnerIdx = 0;
    const [b] = remaining.splice(partnerIdx, 1);
    pairs.push({a, b});
  }

  // 2-opt repair if any fallback pair at the tail ended up below THRESHOLD
  for (let i = 0; i < pairs.length; i++) {
    if (
      teams.teamDistance(dex, pairs[i].a.sets, pairs[i].b.sets, defaultLevel) >=
      teams.THRESHOLD
    ) {
      continue;
    }
    for (let j = 0; j < pairs.length; j++) {
      if (i === j) continue;
      if (
        teams.teamDistance(dex, pairs[i].a.sets, pairs[j].b.sets, defaultLevel) >=
          teams.THRESHOLD &&
        teams.teamDistance(dex, pairs[j].a.sets, pairs[i].b.sets, defaultLevel) >=
          teams.THRESHOLD
      ) {
        const tmp = pairs[i].b;
        pairs[i].b = pairs[j].b;
        pairs[j].b = tmp;
        break;
      }
    }
  }

  const book: TeamPair[] = pairs.map(p => ({
    p1Team: p.a.packed,
    p2Team: p.b.packed,
  }));

  while (book.length > 0 && book.length < pairCount) {
    const base = book[book.length % pairs.length];
    book.push({p1Team: base.p1Team, p2Team: base.p2Team});
  }

  return book;
}

export class ConcurrentGame {
  private readonly version: string;
  private format: string;
  private readonly bestOf: number;
  private readonly seed: PRNGSeed;
  private readonly p1Spec: AgentSpec;
  private readonly p2Spec: AgentSpec;
  private p1TeamPacked?: string;
  private p2TeamPacked?: string;
  private readonly p1SendUtm: boolean;
  private readonly p2SendUtm: boolean;
  private readonly maxTurns: number;
  private readonly maxWallMillis?: number;
  private readonly smokeStopAfterTurn?: number;
  private readonly stderrCapture: engine.StderrCaptureLimits;
  private readonly timerOverrides: engine.TimerOverrides;
  private timers: engine.ResolvedClockTimers;
  private readonly readyGraceMillis: number;
  private readonly callbacks?: GameCallbacks;
  private readonly infoCoalescer: engine.InfoCoalescer;
  private readonly aiLogByTurn = new Map<number, {p1?: AiLogEntry[]; p2?: AiLogEntry[]}>();

  private battle: sim.BattleHandle | undefined = undefined;
  private battleStartedAtNs: bigint | undefined = undefined;

  private p1!: RemoteTournamentPlayer;
  private p2!: RemoteTournamentPlayer;
  private currentTurn = 0;
  private requestCount = 0;
  private lastWaveId = 0;
  private waveActiveSidesCount = 1;
  private lastRewardedTurn: Record<PlayerSlot, number> = {p1: -1, p2: -1};
  private ended = false;
  private winner: PlayerSlot | 'tie' | 'preempted' = 'tie';
  private preemptedSlot?: PlayerSlot;
  private endReason = 'normal';

  constructor(options: GameOptions) {
    this.version = options.version ?? SIM_VERSION;
    this.format = options.format;
    this.bestOf = options.smokeStopAfterTurn !== undefined
      ? 1
      : (options.bestOf ?? getTournamentBestOf(options.format));
    this.seed = options.seed;
    this.p1Spec = options.p1.spec;
    this.p2Spec = options.p2.spec;
    this.p1TeamPacked = options.p1.teamPacked;
    this.p2TeamPacked = options.p2.teamPacked;
    this.p1SendUtm = options.p1.sendUtm !== false;
    this.p2SendUtm = options.p2.sendUtm !== false;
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
    this.callbacks = options.callbacks;
    this.infoCoalescer = new engine.InfoCoalescer({
      onBroadcast: () => {
        if (!this.ended && this.battle) {
          this.callbacks?.onClockChange?.(this.buildBroadcastState());
        }
      },
    });
  }

  private getFullLog(): string {
    const rawLog = this.battle?.getLog().join('\n') ?? '';
    const withAi = injectAiLogLines(rawLog, this.aiLogByTurn);
    return rewriteBlindPlayerNames(withAi, this.p1Spec.displayName, this.p2Spec.displayName);
  }

  private recordDecisionAiEntry(
    player: RemoteTournamentPlayer,
    wallMillis: number,
    legalChoices: number | undefined,
    timedOut = false
  ) {
    const committedInfo = timedOut
      ? undefined
      : this.infoCoalescer.commitTurn(player.slot, this.currentTurn);
    if (timedOut) this.infoCoalescer.clearPending(player.slot);
    const entry: AiLogEntry = {
      ...(committedInfo ?? {}),
      wall: Math.max(0, Math.round(wallMillis)),
      ...(player.telemetry.peakRam > 0 ? {ram: Math.round(player.telemetry.peakRam)} : {}),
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
  }

  private buildBroadcastState(): TurnBroadcastInfo {
    const p1Pokemon = this.battle?.getPokemon('p1');
    const p2Pokemon = this.battle?.getPokemon('p2');
    const winHistory = this.infoCoalescer.getWinHistory();
    return {
      turn: this.currentTurn,
      p1: this.buildSlotBroadcast(this.p1, p1Pokemon),
      p2: this.buildSlotBroadcast(this.p2, p2Pokemon),
      ...(winHistory.length > 0 ? {winHistory} : {}),
    };
  }

  private emitSpectatorChunk(rawChunk: string) {
    if (!rawChunk) return;
    const publicChunk = rewriteBlindPlayerNames(
      rawChunk,
      this.p1Spec.displayName,
      this.p2Spec.displayName
    );
    this.callbacks?.onSpectatorChunk?.(publicChunk, this.buildBroadcastState());
  }

  private buildSlotBroadcast(
    player: RemoteTournamentPlayer | undefined,
    pokemon: unknown[] | undefined
  ): TurnSlotBroadcast {
    const bankMillis = player
      ? Math.min(player.turn.bankMillis, this.timers.startingBankMillis)
      : this.timers.startingBankMillis;
    const info = player ? this.infoCoalescer.getLive(player.slot) : undefined;
    return {
      bankSeconds: Math.max(0, Math.round(bankMillis / 1000)),
      thinking: Boolean(player?.state.thinking),
      ...(pokemon !== undefined ? {pokemon} : {}),
      ...(info !== undefined ? {info} : {}),
    };
  }

  private spawnRemotePlayer(slot: PlayerSlot, spec: AgentSpec): RemoteTournamentPlayer {
    oci.assertValidAgentTargetId(spec.agentId, {kind: 'tournament', label: 'tournament agentId'});
    const proc = spec.localCommand
      ? spawn(spec.localCommand, spec.localArgs ?? [], {stdio: ['pipe', 'pipe', 'pipe']})
      : spawn(
        'ssh',
        [
          '-T',
          '-o', 'BatchMode=yes',
          '-o', 'ServerAliveInterval=5',
          '-o', 'ServerAliveCountMax=2',
          '-S', spec.controlSocket,
          `pkmn@${spec.vmHost}`,
          `/usr/local/bin/tourney-agent ${spec.agentId}`,
        ],
        {stdio: ['pipe', 'pipe', 'pipe']}
      );

    const localBase = spec.localCommand ? path.basename(spec.localCommand) : '';
    const usesRelay =
      !spec.localCommand || localBase === 'tourney-relay' || localBase === 'tourney-agent';
    const player: RemoteTournamentPlayer = {
      slot,
      spec,
      proc,
      io: {
        lineQueue: [],
        lineSeqQueue: [],
        lineResolver: undefined,
        stderrBuf: new engine.BoundedStderrBuffer(this.stderrCapture),
      },
      relay: {
        usesRelay,
        reqSeq: 0,
        turnMillisByLine: new Map(),
        turnMillisWaiter: undefined,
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
        totalTeamPreviewMillis: 0,
        teamPreviewCount: 0,
        totalTurnDecisionMillis: 0,
        turnDecisionCount: 0,
        peakRam: 1,
      },
      state: {
        spotPreempted: false,
        sshDisconnected: false,
        launchError: undefined,
        thinking: false,
        exited: false,
        closed: false,
        exitCode: undefined,
        spawnError: false,
      },
    };

    const onDisconnect = (code?: number | null) => {
      player.state.exited = true;
      if (code !== undefined && code !== null) {
        player.state.exitCode = code;
      }
      if (!spec.localCommand && !player.state.spawnError && code === 255) {
        player.state.sshDisconnected = true;
      }
      if (player.relay.turnMillisWaiter) {
        const w = player.relay.turnMillisWaiter;
        player.relay.turnMillisWaiter = undefined;
        w.wake();
      }
      engine.wakeLineResolver(player.io);
    };

    engine.attachStdoutLineFramer(
      proc,
      player.io,
      () => onDisconnect(1),
      engine.createInfoLineInterceptor(slot, this.infoCoalescer)
    );

    const handleStderrLine = (errLine: string) => {
      if (errLine.startsWith('ARENA_AGENT_STDERR=')) {
        // Must run before control-line checks so untrusted child stderr cannot spoof
        // ARENA_TURN_MS, ARENA_PEAK_RAM, ARENA_SPOT_PREEMPTED, or TOURNEY_ERROR.
        player.io.stderrBuf.append(`${errLine.slice('ARENA_AGENT_STDERR='.length)}\n`);
      } else if (errLine.startsWith('ARENA_TURN_MS=')) {
        const rawVal = errLine.slice('ARENA_TURN_MS='.length).trim();
        const [millisStr, seqStr, lineSeqStr] = rawVal.split('\t');
        const millis = Number(millisStr);
        const seq = seqStr !== undefined ? Number(seqStr) : player.relay.reqSeq;
        const lineSeq = lineSeqStr !== undefined ? Number(lineSeqStr) : NaN;
        if (
          Number.isFinite(millis) &&
          millis >= 0 &&
          seq === player.relay.reqSeq &&
          Number.isSafeInteger(lineSeq) &&
          lineSeq > 0
        ) {
          if (
            player.relay.turnMillisByLine.size >= MAX_LINE_QUEUE &&
            !player.relay.turnMillisByLine.has(lineSeq)
          ) {
            const oldestKey = player.relay.turnMillisByLine.keys().next().value;
            if (oldestKey !== undefined) player.relay.turnMillisByLine.delete(oldestKey);
          }
          player.relay.turnMillisByLine.set(lineSeq, millis);
          if (player.relay.turnMillisWaiter?.lineSeq === lineSeq) {
            const w = player.relay.turnMillisWaiter;
            player.relay.turnMillisWaiter = undefined;
            w.wake();
          }
        }
      } else if (errLine.startsWith('ARENA_PEAK_RAM=')) {
        const mib = Number(errLine.slice('ARENA_PEAK_RAM='.length).trim());
        if (Number.isFinite(mib) && mib >= 1) {
          player.telemetry.peakRam = Math.max(player.telemetry.peakRam, Math.round(mib));
        }
      } else if (errLine.includes('ARENA_SPOT_PREEMPTED')) {
        player.state.spotPreempted = true;
      } else if (errLine.startsWith('TOURNEY_ERROR:')) {
        player.state.launchError = errLine.trim();
      } else {
        player.io.stderrBuf.append(`${errLine}\n`);
      }
    };

    let stderrBuf = '';
    let stderrOverflow = false;
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk: string) => {
      let data = chunk;
      if (stderrOverflow) {
        const nl = data.indexOf('\n');
        if (nl < 0) return;
        data = data.slice(nl + 1);
        stderrOverflow = false;
      }
      stderrBuf += data;
      let start = 0;
      let nl = stderrBuf.indexOf('\n', start);
      while (nl >= 0) {
        const end = nl > start && stderrBuf.charCodeAt(nl - 1) === 0x0d ? nl - 1 : nl;
        const errLine = stderrBuf.slice(start, end);
        start = nl + 1;
        handleStderrLine(errLine);
        nl = stderrBuf.indexOf('\n', start);
      }
      if (start > 0) {
        stderrBuf = stderrBuf.slice(start);
      }
      if (stderrBuf.length > MAX_STDOUT_LINE_CHARS) {
        stderrBuf = '';
        stderrOverflow = true;
      }
    });

    proc.on('exit', code => onDisconnect(code));
    proc.on('close', code => {
      if (stderrBuf.length > 0 && !stderrOverflow) {
        handleStderrLine(stderrBuf.replace(/\r$/, ''));
        stderrBuf = '';
      }
      player.state.closed = true;
      onDisconnect(code);
    });
    proc.on('error', err => {
      player.state.spawnError = true;
      player.io.stderrBuf.append(`[arena] spawn failed: ${err.message}\n`);
      onDisconnect(1);
    });
    proc.stdin.on('error', () => undefined);

    return player;
  }

  private consumeTurnMillisForLine(
    player: RemoteTournamentPlayer,
    lineSeq: number
  ): number | undefined {
    const val = player.relay.turnMillisByLine.get(lineSeq);
    if (val === undefined) return undefined;
    for (const key of player.relay.turnMillisByLine.keys()) {
      if (key <= lineSeq) player.relay.turnMillisByLine.delete(key);
    }
    return val;
  }

  private async takeLocalTurnMillis(
    player: RemoteTournamentPlayer,
    line: string | undefined,
    lineSeq: number | undefined,
    wallMillis: number
  ): Promise<number> {
    if (line === undefined || lineSeq === undefined || player.relay.reqSeq === 0) return wallMillis;
    const immediate = this.consumeTurnMillisForLine(player, lineSeq);
    if (immediate !== undefined) return immediate;
    if (player.relay.usesRelay && !player.state.exited) {
      await new Promise<void>(resolve => {
        const waiter = {
          lineSeq,
          wake: () => {
            clearTimeout(t);
            resolve();
          },
        };
        const t = setTimeout(() => {
          if (player.relay.turnMillisWaiter === waiter) player.relay.turnMillisWaiter = undefined;
          resolve();
        }, 25);
        player.relay.turnMillisWaiter = waiter;
      });
      const delayed = this.consumeTurnMillisForLine(player, lineSeq);
      if (delayed !== undefined) return delayed;
    }
    return wallMillis;
  }

  private async readLineWithTimeout(
    player: RemoteTournamentPlayer,
    budgetMillis: number,
    decisionStartNs: bigint = process.hrtime.bigint(),
    omitSlack = false
  ): Promise<{line: string | undefined; elapsedMillis: number; timedOut: boolean}> {
    if (player.io.lineQueue.length > 0) {
      const line = player.io.lineQueue.shift()!;
      const lineSeq = player.io.lineSeqQueue?.shift();
      const wallMillis = Number(process.hrtime.bigint() - decisionStartNs) / 1e6;
      const elapsedMillis = await this.takeLocalTurnMillis(player, line, lineSeq, wallMillis);
      return {line, elapsedMillis, timedOut: false};
    }
    if (player.state.exited) {
      return {line: undefined, elapsedMillis: 0, timedOut: false};
    }

    const raw = await new Promise<{
      line: string | undefined;
      lineSeq: number | undefined;
      wallMillis: number;
      timedOut: boolean;
    }>(resolve => {
      // Allow +1500 ms network slack over SSH (100 ms locally) so local VM clock is authoritative
      const slackMillis = omitSlack ? 0 : (player.spec.localCommand ? 100 : 1500);
      const timer = setTimeout(() => {
        player.io.lineResolver = undefined;
        const wallMillis = Math.max(
          budgetMillis,
          Number(process.hrtime.bigint() - decisionStartNs) / 1e6
        );
        resolve({line: undefined, lineSeq: undefined, wallMillis, timedOut: true});
      }, Math.max(1, Math.ceil(budgetMillis + slackMillis)));

      player.io.lineResolver = (line, lineSeq) => {
        clearTimeout(timer);
        const wallMillis = Number(process.hrtime.bigint() - decisionStartNs) / 1e6;
        resolve({line, lineSeq, wallMillis, timedOut: false});
      };
    });
    if (raw.timedOut) {
      return {line: undefined, elapsedMillis: raw.wallMillis, timedOut: true};
    }
    const elapsedMillis = await this.takeLocalTurnMillis(
      player,
      raw.line,
      raw.lineSeq,
      raw.wallMillis
    );
    return {line: raw.line, elapsedMillis, timedOut: false};
  }

  private async validatePackedTeam(rawTeam: string | undefined): Promise<string | undefined> {
    if (!rawTeam) return undefined;
    const res = await sim.validateTeam(
      this.format,
      rawTeam.trim(),
      this.version
    );
    if (res.problems && res.problems.length > 0) return undefined;
    return res.packed;
  }

  private classifyExitFailure(player: RemoteTournamentPlayer): 'oom' | 'crash' {
    if (player.state.exitCode === 137) return 'oom';
    return 'crash';
  }

  private async waitForPlayerReady(
    player: RemoteTournamentPlayer
  ): Promise<{ok: true} | {ok: false; reason: 'spot-preemption' | 'timeout' | 'oom' | 'crash'}> {
    let remaining = this.readyGraceMillis;
    const startNs = process.hrtime.bigint();
    let linesRead = 0;
    while (true) {
      const {line, timedOut} = await this.readLineWithTimeout(player, remaining);
      const elapsedMillis = Number(process.hrtime.bigint() - startNs) / 1e6;
      remaining = this.readyGraceMillis - elapsedMillis;
      if (player.state.spotPreempted || player.state.sshDisconnected) {
        return {ok: false, reason: 'spot-preemption'};
      }
      if (timedOut) {
        return {ok: false, reason: 'timeout'};
      }
      if (line === undefined) {
        return {ok: false, reason: this.classifyExitFailure(player)};
      }
      linesRead++;
      if (linesRead > MAX_LINES_PER_DECISION) {
        return {ok: false, reason: 'crash'};
      }
      if (parseAgentStdoutLine(line)?.kind === 'ready') {
        player.telemetry.initMillis = Math.max(1, Math.ceil(elapsedMillis));
        return {ok: true};
      }
      if (remaining <= 0) {
        return {ok: false, reason: 'timeout'};
      }
    }
  }

  private async waitForPlayerUtm(
    player: RemoteTournamentPlayer
  ): Promise<
    {ok: true; team: string} |
    {ok: false; reason: 'spot-preemption' | 'timeout' | 'oom' | 'crash' | 'invalid-choice'}
  > {
    let remaining = this.readyGraceMillis;
    const startNs = process.hrtime.bigint();
    let linesRead = 0;
    while (true) {
      const {line, timedOut} = await this.readLineWithTimeout(player, remaining);
      const elapsedMillis = Number(process.hrtime.bigint() - startNs) / 1e6;
      remaining = this.readyGraceMillis - elapsedMillis;
      if (player.state.spotPreempted || player.state.sshDisconnected) {
        return {ok: false, reason: 'spot-preemption'};
      }
      if (timedOut) {
        return {ok: false, reason: 'timeout'};
      }
      if (line === undefined) {
        return {ok: false, reason: this.classifyExitFailure(player)};
      }
      linesRead++;
      if (linesRead > MAX_LINES_PER_DECISION) {
        return {ok: false, reason: 'crash'};
      }
      const trimmed = line.trim();
      if (trimmed === '/utm' || trimmed.startsWith('/utm ')) {
        const valid = await this.validatePackedTeam(trimmed.slice(5));
        if (!valid) {
          return {ok: false, reason: 'invalid-choice'};
        }
        player.telemetry.initMillis = Math.max(1, Math.ceil(elapsedMillis));
        return {ok: true, team: valid};
      }
      if (remaining <= 0) {
        return {ok: false, reason: 'timeout'};
      }
    }
  }

  private async resolvePlayerTeam(
    player: RemoteTournamentPlayer,
    assignedTeam: string | undefined,
    sendUtm = true
  ): Promise<
    {ok: true; team: string} |
    {ok: false; reason: 'spot-preemption' | 'timeout' | 'oom' | 'crash' | 'invalid-choice'}
  > {
    if (assignedTeam === undefined) {
      // In BYOT tournaments, `/utm <packed_team>` directly signals readiness within the
      // `readyGraceMillis` startup period (no separate `/ready` line).
      return this.waitForPlayerUtm(player);
    }

    const readyRes = await this.waitForPlayerReady(player);
    if (!readyRes.ok) return readyRes;

    // Pre-assigned teams come from `pkmn.ai` after server-side validation (`server/teams.ts` /
    // `server/sim.ts`); only untrusted `/utm` agent stdout above runs `validatePackedTeam`.
    const team = assignedTeam.trim();
    if (sendUtm && team && !player.state.exited && player.proc.stdin.writable) {
      player.proc.stdin.write(`|utm|${team}\n`);
    }
    return {ok: true, team};
  }

  private wakePendingLineResolvers() {
    engine.wakeLineResolver(this.p1?.io);
    engine.wakeLineResolver(this.p2?.io);
  }

  private abortForSpotPreemption(slot: PlayerSlot) {
    if (this.ended) return;
    this.ended = true;
    this.winner = 'preempted';
    this.preemptedSlot = slot;
    this.endReason = 'spot-preemption';
    this.wakePendingLineResolvers();
    if (this.battle) {
      void this.battle.write('>forcetie').catch(() => undefined);
    }
  }

  private forceLose(losingSlot: PlayerSlot, reason: string) {
    if (this.ended) return;
    this.ended = true;
    this.winner = losingSlot === 'p1' ? 'p2' : 'p1';
    this.endReason = reason;
    this.wakePendingLineResolvers();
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

  private async handleDecision(player: RemoteTournamentPlayer, reqJson: string) {
    if (this.ended) return;
    const req = JSON.parse(reqJson) as {teamPreview?: boolean};
    const wasRetry = player.turn.retryingInvalidChoice;
    if (!wasRetry) {
      const wave = this.battle?.getWaveInfo() ?? {waveId: 0, activeSides: 1};
      if (wave.waveId === 0 || wave.waveId !== this.lastWaveId) {
        this.requestCount++;
        this.lastWaveId = wave.waveId;
      }
      this.waveActiveSidesCount = wave.activeSides || 1;
    }

    const {totalBudgetMillis, inactiveLine} = engine.beginTurnClockStep(
      player.turn,
      this.currentTurn,
      this.lastRewardedTurn,
      {
        ...this.timers,
        requestCount: this.requestCount,
        activeSidesCount: this.waveActiveSidesCount,
      }
    );

    if (!player.state.exited && player.proc.stdin.writable) {
      player.proc.stdin.write(inactiveLine);
    }

    let remainingBudgetMillis = totalBudgetMillis;
    let totalElapsedMillis = 0;
    let linesReadThisDecision = 0;
    const decisionStartNs = process.hrtime.bigint();
    player.state.thinking = true;
    if (wasRetry && !this.ended) {
      this.callbacks?.onClockChange?.(this.buildBroadcastState());
    }

    try {
      while (!this.ended) {
        const wallRemaining = this.currentTurn >= 1 ? this.remainingWallCapMillis() : undefined;
        if (wallRemaining !== undefined && wallRemaining <= 0) {
          this.stopForDiagnosticCap();
          return;
        }
        const waitMillis = wallRemaining !== undefined
          ? Math.min(remainingBudgetMillis, wallRemaining)
          : remainingBudgetMillis;
        const cappedByWall = wallRemaining !== undefined && wallRemaining < remainingBudgetMillis;
        const {line, elapsedMillis, timedOut} = waitMillis <= 0
          ? {line: undefined, elapsedMillis: 0, timedOut: true}
          : await this.readLineWithTimeout(player, waitMillis, decisionStartNs, cappedByWall);
        if (player.state.spotPreempted || player.state.sshDisconnected) {
          this.abortForSpotPreemption(player.slot);
          return;
        }
        if (this.ended) return;
        if (timedOut && cappedByWall) {
          const postWall = this.remainingWallCapMillis();
          if (postWall !== undefined && postWall <= 0) {
            this.stopForDiagnosticCap();
            return;
          }
          totalElapsedMillis = Math.max(
            totalElapsedMillis,
            Number(process.hrtime.bigint() - decisionStartNs) / 1e6
          );
          remainingBudgetMillis = totalBudgetMillis - totalElapsedMillis;
          if (remainingBudgetMillis > 0) continue;
        }
        totalElapsedMillis = Math.max(totalElapsedMillis, elapsedMillis);
        remainingBudgetMillis = totalBudgetMillis - totalElapsedMillis;
        if (timedOut || remainingBudgetMillis <= 0) {
          const outcome = engine.applyDecisionTimeout(
            player.turn,
            player.telemetry,
            totalBudgetMillis,
            this.timers.timeoutAutoChoose,
            req.teamPreview
          );
          if (outcome === 'auto-choose') {
            this.recordDecisionAiEntry(player, totalBudgetMillis, undefined, true);
            player.state.thinking = false;
            await this.battle!.write(`>${player.slot} default`);
            return;
          }
          this.forceLose(player.slot, 'timeout');
          return;
        }
        if (line === undefined) {
          this.forceLose(player.slot, this.classifyExitFailure(player));
          return;
        }

        linesReadThisDecision++;
        if (linesReadThisDecision > MAX_LINES_PER_DECISION) {
          this.forceLose(player.slot, 'crash');
          return;
        }

        const parsed = parseAgentStdoutLine(line);
        if (parsed?.kind !== 'choice') continue;

        const decisionElapsedMillis = Math.max(1, Math.ceil(totalElapsedMillis));
        engine.chargeDecisionClock(player.turn, decisionElapsedMillis);
        engine.recordDecisionTelemetry(player.telemetry, decisionElapsedMillis, req.teamPreview);
        player.state.thinking = false;
        this.recordDecisionAiEntry(player, decisionElapsedMillis, undefined);

        const choiceCmd = engine.formatChoiceCommand(parsed.choice, req.teamPreview);
        await this.battle!.write(`>${player.slot} ${choiceCmd}`);
        return;
      }
    } finally {
      player.state.thinking = false;
    }
  }

  private driveConcurrentPlayer(
    player: RemoteTournamentPlayer,
    stream: AsyncIterable<string>
  ): Promise<void> {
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
        if (inspected.forfeitedInvalidChoice) {
          this.forceLose(player.slot, 'invalid-choice');
        }
        if (inspected.actionableReqJson || inspected.resendLastRequest) {
          player.relay.reqSeq++;
          player.io.lineQueue.length = 0;
          player.io.lineSeqQueue!.length = 0;
          player.relay.turnMillisByLine.clear();
        }
        if (!player.state.exited && player.proc.stdin.writable) {
          player.proc.stdin.write(`${chunk}\n`);
          if (inspected.resendLastRequest && player.turn.lastRequestJson) {
            player.proc.stdin.write(`|request|${player.turn.lastRequestJson}\n`);
          }
        }

        if (inspected.actionableReqJson && !this.ended) {
          await this.handleDecision(player, inspected.actionableReqJson);
          const other = player.slot === 'p1' ? this.p2 : this.p1;
          if (!this.ended && other?.state.thinking) {
            setImmediate(() => {
              if (
                !this.ended &&
                !player.state.thinking &&
                !player.turn.retryingInvalidChoice &&
                other.state.thinking
              ) {
                this.callbacks?.onClockChange?.(this.buildBroadcastState());
              }
            });
          }
        }
      }
    })();
  }

  private resetForNextSeriesGame() {
    this.currentTurn = 0;
    this.requestCount = 0;
    this.lastWaveId = 0;
    this.waveActiveSidesCount = 1;
    this.lastRewardedTurn = {p1: -1, p2: -1};
    this.ended = false;
    this.winner = 'tie';
    this.preemptedSlot = undefined;
    this.endReason = 'normal';
    this.infoCoalescer.reset();
    this.aiLogByTurn.clear();

    for (const p of [this.p1, this.p2]) {
      p.io.lineQueue.length = 0;
      p.io.lineSeqQueue!.length = 0;
      p.relay.turnMillisByLine.clear();
      p.turn.bankMillis = this.timers.startingBankMillis + this.timers.graceMillis;
      p.turn.turnRemainingMillis = undefined;
      p.telemetry.totalTeamPreviewMillis = 0;
      p.telemetry.teamPreviewCount = 0;
      p.telemetry.totalTurnDecisionMillis = 0;
      p.telemetry.turnDecisionCount = 0;
      p.turn.hasTakenFirstDecision = false;
      p.turn.retryingInvalidChoice = false;
      p.turn.invalidStrikes = 0;
      p.turn.lastRequestJson = undefined;
      p.state.thinking = false;
    }
  }

  private async playSingleBattle(
    gameSeed: PRNGSeed,
    p1Team: string,
    p2Team: string,
    resetStream: boolean
  ) {
    if (resetStream) {
      this.resetForNextSeriesGame();
    }
    if (this.battle) {
      void this.battle.destroy().catch(() => undefined);
    }
    const battle = sim.createBattle(this.version);
    this.battle = battle;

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
      onChunk: async rawChunk => {
        if (!this.ended) {
          // `sim-worker` delivers the omniscient update and player `|request|` chunks in one
          // atomic `battle:chunks` batch. Waiting on `process.nextTick` lets the Promise
          // microtask checkpoint drain (`driveConcurrentPlayer` enters `handleDecision`,
          // runs `beginTurnClockStep`, and sets `thinking = true`) without yielding to libuv
          // I/O poll where a fast agent could already commit before spectator clocks snapshot.
          await new Promise<void>(resolve => process.nextTick(resolve));
        }
        this.emitSpectatorChunk(rawChunk);
      },
    });

    const p1Task = this.driveConcurrentPlayer(this.p1, battle.streams.p1);
    const p2Task = this.driveConcurrentPlayer(this.p2, battle.streams.p2);

    this.battleStartedAtNs = process.hrtime.bigint();
    await engine.startBattleProtocol(battle, {
      format: this.format,
      seed: gameSeed,
      p1Team,
      p2Team,
    });

    await Promise.all([omniTask, p1Task, p2Task]);

    const outcome: GameOutcome | undefined =
      this.winner === 'p1'
        ? 'W'
        : this.winner === 'p2'
          ? 'L'
          : this.winner === 'tie'
            ? 'T'
            : undefined;

    const finalHealth = arena.extractBattlePokemonHealth({
      format: this.format,
      p1Pokemon: this.battle?.getPokemon('p1'),
      p2Pokemon: this.battle?.getPokemon('p2'),
      finished: true,
    });

    const endData = this.battle?.getEndData();
    return {
      winner: this.winner,
      outcome,
      preemptedSlot: this.preemptedSlot,
      turns: this.currentTurn,
      endReason: this.endReason,
      omniscientLog: this.getFullLog(),
      ...(endData ? {endData} : {}),
      p1: this.buildSingleBattleStats(this.p1, finalHealth.p1),
      p2: this.buildSingleBattleStats(this.p2, finalHealth.p2),
    };
  }

  private buildSingleBattleStats(
    player: RemoteTournamentPlayer,
    pokemon?: arena.PokemonHealth[]
  ) {
    const teamPreviewMillis = player.telemetry.teamPreviewCount > 0
      ? Math.max(
        1,
        Math.round(player.telemetry.totalTeamPreviewMillis / player.telemetry.teamPreviewCount)
      )
      : undefined;
    return {
      bankSeconds: Math.max(
        0,
        Math.round(Math.min(player.turn.bankMillis, this.timers.startingBankMillis) / 1000)
      ),
      initMillis: player.telemetry.initMillis,
      ...(teamPreviewMillis !== undefined ? {teamPreviewMillis} : {}),
      totalTurnMillis: player.telemetry.totalTurnDecisionMillis,
      decisionsCount: player.telemetry.turnDecisionCount,
      meanTurnMillis: player.telemetry.turnDecisionCount > 0
        ? Math.max(
          1,
          Math.round(player.telemetry.totalTurnDecisionMillis / player.telemetry.turnDecisionCount)
        )
        : 1,
      peakRam: player.telemetry.peakRam,
      ...(pokemon && pokemon.length > 0 ? {pokemon} : {}),
      infoCompliance: this.infoCoalescer.getCompliance(player.slot),
    };
  }

  private async closePlayers() {
    for (const p of [this.p1, this.p2]) {
      try {
        p.proc.stdin.end();
      } catch {}
    }
    // Wait for `close` (not just `exit`) so stdio pipes finish draining stderr and `tourney-relay`
    // flushes `ARENA_PEAK_RAM=<mib>` before reading results or sending SIGTERM.
    const waitForClose = (p: RemoteTournamentPlayer, timeoutMillis: number) => (
      p.state.closed || !p.proc.pid
        ? Promise.resolve()
        : new Promise<void>(resolve => {
          const onClose = () => {
            clearTimeout(t);
            resolve();
          };
          const t = setTimeout(() => {
            p.proc.off('close', onClose);
            resolve();
          }, timeoutMillis);
          p.proc.once('close', onClose);
        })
    );
    await Promise.all([this.p1, this.p2].map(p => (
      waitForClose(p, p.relay.usesRelay ? 1500 : 50)
    )));
    for (const p of [this.p1, this.p2]) {
      if (!p.state.exited) {
        try {
          p.proc.kill('SIGTERM');
        } catch {}
      }
    }
    if (!this.p1.state.closed || !this.p2.state.closed) {
      await Promise.all([this.p1, this.p2].map(p => waitForClose(p, 100)));
    }
  }

  async run(): Promise<GameResult> {
    const resolved = await engine.resolveBattleConfig({
      format: this.format,
      version: this.version,
      timerOverrides: this.timerOverrides,
    });
    this.format = resolved.format;
    this.timers = resolved.timers;

    this.p1 = this.spawnRemotePlayer('p1', this.p1Spec);
    this.p2 = this.spawnRemotePlayer('p2', this.p2Spec);

    try {
      const [p1Res, p2Res] = await Promise.all([
        this.resolvePlayerTeam(this.p1, this.p1TeamPacked, this.p1SendUtm),
        this.resolvePlayerTeam(this.p2, this.p2TeamPacked, this.p2SendUtm),
      ]);

      const p1Team = p1Res.ok ? p1Res.team : '';
      const p2Team = p2Res.ok ? p2Res.team : '';
      this.p1TeamPacked = p1Team;
      this.p2TeamPacked = p2Team;

      const startingBankSeconds = Math.round(this.timers.startingBankMillis / 1000);

      if (
        (!p1Res.ok && p1Res.reason === 'spot-preemption') ||
        (!p2Res.ok && p2Res.reason === 'spot-preemption') ||
        this.p1.state.spotPreempted || this.p1.state.sshDisconnected ||
        this.p2.state.spotPreempted || this.p2.state.sshDisconnected
      ) {
        const slot: PlayerSlot =
          (!p1Res.ok && p1Res.reason === 'spot-preemption') ||
          this.p1.state.spotPreempted ||
          this.p1.state.sshDisconnected
            ? 'p1'
            : 'p2';
        return {
          winner: 'preempted',
          preemptedSlot: slot,
          turns: 0,
          endReason: 'spot-preemption',
          omniscientLog: '',
          p1: {
            teamPacked: p1Team,
            bankSeconds: startingBankSeconds,
            meanTurnMillis: 0,
            peakRam: 1,
          },
          p2: {
            teamPacked: p2Team,
            bankSeconds: startingBankSeconds,
            meanTurnMillis: 0,
            peakRam: 1,
          },
          games: [],
        };
      }

      if (!p1Res.ok || !p2Res.ok) {
        const winner: PlayerSlot | 'tie' = !p1Res.ok && !p2Res.ok
          ? 'tie'
          : !p1Res.ok
            ? 'p2'
            : 'p1';
        const endReason = !p1Res.ok ? p1Res.reason : (p2Res as {ok: false; reason: string}).reason;
        const outcome: GameOutcome = winner === 'p1' ? 'W' : winner === 'p2' ? 'L' : 'T';
        await this.closePlayers();
        const gamesNeeded = Math.floor(this.bestOf / 2) + 1;
        const games: SeriesGameResult[] = Array.from({length: gamesNeeded}, (_, idx) => ({
          seed: deriveGameSeed(this.seed, idx + 1),
          outcome,
          turns: 0,
          endReason,
          omniscientLog: '',
          p1: {
            bankSeconds: startingBankSeconds,
            meanTurnMillis: 1,
            peakRam: this.p1.telemetry.peakRam,
          },
          p2: {
            bankSeconds: startingBankSeconds,
            meanTurnMillis: 1,
            peakRam: this.p2.telemetry.peakRam,
          },
        }));
        const p1Stderr = this.p1.io.stderrBuf.format();
        const p2Stderr = this.p2.io.stderrBuf.format();
        return {
          winner,
          outcome,
          turns: 0,
          endReason,
          launchError: this.p1.state.launchError ?? this.p2.state.launchError,
          omniscientLog: '',
          p1: {
            teamPacked: p1Team,
            bankSeconds: startingBankSeconds,
            initMillis: this.p1.telemetry.initMillis,
            meanTurnMillis: 1,
            peakRam: this.p1.telemetry.peakRam,
            errors: {...this.p1.errors},
            ...(p1Stderr ? {stderr: p1Stderr} : {}),
          },
          p2: {
            teamPacked: p2Team,
            bankSeconds: startingBankSeconds,
            initMillis: this.p2.telemetry.initMillis,
            meanTurnMillis: 1,
            peakRam: this.p2.telemetry.peakRam,
            errors: {...this.p2.errors},
            ...(p2Stderr ? {stderr: p2Stderr} : {}),
          },
          games,
        };
      }

      // Play up to `bestOf` games in the same running agent processes so `/tmp` state
      // persists across games of a series (matching Showdown & real-life VGC Bo3).
      const games: SeriesGameResult[] = [];
      const summaries: SeriesGameSummary[] = [];
      let totalTurns = 0;
      let totalP1Decisions = 0;
      let totalP1Millis = 0;
      let totalP2Decisions = 0;
      let totalP2Millis = 0;
      let p1PeakRam = this.p1.telemetry.peakRam;
      let p2PeakRam = this.p2.telemetry.peakRam;

      for (let gameNum = 1; gameNum <= this.bestOf; gameNum++) {
        const gameSeed = deriveGameSeed(this.seed, gameNum);
        await this.callbacks?.onGameStart?.({
          game: gameNum,
          bestOf: this.bestOf,
          summaries: [...summaries],
        });
        const g = await this.playSingleBattle(gameSeed, p1Team, p2Team, gameNum > 1);
        totalTurns += g.turns;
        p1PeakRam = Math.max(p1PeakRam, g.p1.peakRam, this.p1.telemetry.peakRam);
        p2PeakRam = Math.max(p2PeakRam, g.p2.peakRam, this.p2.telemetry.peakRam);

        if (g.winner === 'preempted' || !g.outcome) {
          await this.closePlayers();
          p1PeakRam = Math.max(p1PeakRam, this.p1.telemetry.peakRam);
          p2PeakRam = Math.max(p2PeakRam, this.p2.telemetry.peakRam);
          return {
            winner: 'preempted',
            preemptedSlot: g.preemptedSlot,
            turns: totalTurns,
            endReason: 'spot-preemption',
            launchError: this.p1.state.launchError ?? this.p2.state.launchError,
            omniscientLog: g.omniscientLog,
            p1: {
              teamPacked: p1Team,
              bankSeconds: g.p1.bankSeconds,
              meanTurnMillis: g.p1.meanTurnMillis,
              peakRam: p1PeakRam,
            },
            p2: {
              teamPacked: p2Team,
              bankSeconds: g.p2.bankSeconds,
              meanTurnMillis: g.p2.meanTurnMillis,
              peakRam: p2PeakRam,
            },
            games,
          };
        }

        totalP1Decisions += g.p1.decisionsCount;
        totalP1Millis += g.p1.totalTurnMillis;
        totalP2Decisions += g.p2.decisionsCount;
        totalP2Millis += g.p2.totalTurnMillis;

        games.push({
          seed: gameSeed,
          outcome: g.outcome,
          turns: g.turns,
          endReason: g.endReason,
          omniscientLog: g.omniscientLog,
          ...(g.endData ? {endData: g.endData} : {}),
          p1: {
            bankSeconds: g.p1.bankSeconds,
            initMillis: g.p1.initMillis,
            ...(g.p1.teamPreviewMillis !== undefined
              ? {teamPreviewMillis: g.p1.teamPreviewMillis}
              : {}),
            meanTurnMillis: g.p1.meanTurnMillis,
            peakRam: g.p1.peakRam > 1 ? g.p1.peakRam : p1PeakRam,
            ...(g.p1.pokemon ? {pokemon: g.p1.pokemon} : {}),
            infoCompliance: g.p1.infoCompliance,
          },
          p2: {
            bankSeconds: g.p2.bankSeconds,
            initMillis: g.p2.initMillis,
            ...(g.p2.teamPreviewMillis !== undefined
              ? {teamPreviewMillis: g.p2.teamPreviewMillis}
              : {}),
            meanTurnMillis: g.p2.meanTurnMillis,
            peakRam: g.p2.peakRam > 1 ? g.p2.peakRam : p2PeakRam,
            ...(g.p2.pokemon ? {pokemon: g.p2.pokemon} : {}),
            infoCompliance: g.p2.infoCompliance,
          },
        });
        summaries.push({
          winnerSlot: g.winner === 'p1' || g.winner === 'p2' ? g.winner : undefined,
          turns: g.turns,
        });

        const {p1Score, p2Score} = computeSeriesOutcome(games.map(x => x.outcome));
        if (p1Score > this.bestOf / 2 || p2Score > this.bestOf / 2) break;
      }

      await this.closePlayers();
      p1PeakRam = Math.max(p1PeakRam, this.p1.telemetry.peakRam);
      p2PeakRam = Math.max(p2PeakRam, this.p2.telemetry.peakRam);
      for (const gameEntry of games) {
        if (gameEntry.p1.peakRam <= 1 && p1PeakRam > 1) gameEntry.p1.peakRam = p1PeakRam;
        if (gameEntry.p2.peakRam <= 1 && p2PeakRam > 1) gameEntry.p2.peakRam = p2PeakRam;
      }

      const {outcome: matchOutcome} = computeSeriesOutcome(games.map(x => x.outcome));
      const matchWinner: PlayerSlot | 'tie' =
        matchOutcome === 'W' ? 'p1' : matchOutcome === 'L' ? 'p2' : 'tie';
      const lastGame = games[games.length - 1];
      let matchEndReason = 'normal';
      for (let i = games.length - 1; i >= 0; i--) {
        if (games[i].endReason !== 'normal') {
          matchEndReason = games[i].endReason;
          break;
        }
      }

      const p1MeanTurnMillis = totalP1Decisions > 0
        ? Math.max(1, Math.round(totalP1Millis / totalP1Decisions))
        : 1;
      const p2MeanTurnMillis = totalP2Decisions > 0
        ? Math.max(1, Math.round(totalP2Millis / totalP2Decisions))
        : 1;

      const p1Stderr = this.p1.io.stderrBuf.format();
      const p2Stderr = this.p2.io.stderrBuf.format();
      return {
        winner: matchWinner,
        outcome: matchOutcome,
        turns: totalTurns,
        endReason: matchEndReason,
        launchError: this.p1.state.launchError ?? this.p2.state.launchError,
        omniscientLog: games[0].omniscientLog,
        p1: {
          teamPacked: p1Team,
          bankSeconds: lastGame.p1.bankSeconds,
          initMillis: this.p1.telemetry.initMillis,
          ...(lastGame.p1.teamPreviewMillis !== undefined
            ? {teamPreviewMillis: lastGame.p1.teamPreviewMillis}
            : {}),
          meanTurnMillis: p1MeanTurnMillis,
          peakRam: p1PeakRam,
          infoCompliance: engine.mergeInfoCompliance(...games.map(x => x.p1.infoCompliance)),
          errors: {...this.p1.errors},
          ...(p1Stderr ? {stderr: p1Stderr} : {}),
        },
        p2: {
          teamPacked: p2Team,
          bankSeconds: lastGame.p2.bankSeconds,
          initMillis: this.p2.telemetry.initMillis,
          ...(lastGame.p2.teamPreviewMillis !== undefined
            ? {teamPreviewMillis: lastGame.p2.teamPreviewMillis}
            : {}),
          meanTurnMillis: p2MeanTurnMillis,
          peakRam: p2PeakRam,
          infoCompliance: engine.mergeInfoCompliance(...games.map(x => x.p2.infoCompliance)),
          errors: {...this.p2.errors},
          ...(p2Stderr ? {stderr: p2Stderr} : {}),
        },
        games,
      };
    } finally {
      this.infoCoalescer.dispose();
      if (this.battle) {
        void this.battle.destroy().catch(() => undefined);
      }
      try {
        this.p1.proc.kill('SIGTERM');
      } catch {}
      try {
        this.p2.proc.kill('SIGTERM');
      } catch {}
    }
  }
}
