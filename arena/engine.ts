import {ChildProcessWithoutNullStreams} from 'child_process';
import * as crypto from 'crypto';

import {Teams} from '@pkmn/sets';
import type {PRNGSeed} from '@pkmn/sim';

import * as arena from '../server/arena';
import * as protocol from '../server/protocol';
import type {GameOutcome} from '../server/ratings';
import * as sim from '../server/sim';
import {InfoStatus, toID} from '../static/util';

export type PlayerSlot = 'p1' | 'p2';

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

export async function validateUntrustedUtmTeam(
  format: string,
  rawTeam: string | undefined,
  version?: string
): Promise<string | undefined> {
  if (!rawTeam) return undefined;
  try {
    const res = await sim.validateTeam(format, rawTeam.trim(), version);
    if (res.problems && res.problems.length > 0) return undefined;
    return res.packed;
  } catch {
    return undefined;
  }
}

export const MAX_INVALID_STRIKES = 3;
export const MAX_STDOUT_LINE_CHARS = 65_536;
export const MAX_LINE_QUEUE = 256;
export const MAX_LINES_PER_DECISION = 64;
export const INFO_BROADCAST_INTERVAL_MILLIS = 1_000;
export const STDERR_TAIL_BYTES = 4 * 1024;
export const DIAGNOSTIC_STDERR_BYTES = 64 * 1024;
export const DIAGNOSTIC_STDERR_HEAD_BYTES = 16 * 1024;
export const DIAGNOSTIC_STDERR_TAIL_BYTES =
  DIAGNOSTIC_STDERR_BYTES - DIAGNOSTIC_STDERR_HEAD_BYTES;

export interface StderrCaptureLimits {
  headBytes: number;
  tailBytes: number;
}

export const DIAGNOSTIC_STDERR_LIMITS: StderrCaptureLimits = {
  headBytes: DIAGNOSTIC_STDERR_HEAD_BYTES,
  tailBytes: DIAGNOSTIC_STDERR_TAIL_BYTES,
};

function sliceUtf8Prefix(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) return buf;
  let end = maxBytes;
  // Walk back past UTF-8 continuation bytes (`10xxxxxx`) so we never split a code point.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end);
}

function sliceUtf8Suffix(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) return buf;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return buf.subarray(start);
}

export const MAX_DIAGNOSTIC_LOG_BYTES = 512 * 1024;

export function truncateDiagnosticLog(log: string, maxBytes = MAX_DIAGNOSTIC_LOG_BYTES): string {
  const buf = Buffer.from(log, 'utf8');
  if (buf.length <= maxBytes) return log;
  const sliced = sliceUtf8Prefix(buf, maxBytes);
  const lastNl = sliced.lastIndexOf(0x0a);
  const text = (lastNl > 0 ? sliced.subarray(0, lastNl) : sliced).toString('utf8');
  const lines = text.split('\n');
  // Never leave a torn 3-line `|split|pN` directive at the tail of a truncated omniscient log.
  if (lines.length >= 1 && lines[lines.length - 1].startsWith('|split|')) {
    lines.pop();
  } else if (lines.length >= 2 && lines[lines.length - 2].startsWith('|split|')) {
    lines.splice(lines.length - 2, 2);
  }
  return lines.join('\n');
}

function stripUnsafeControlChars(chunk: string): string {
  let clean = '';
  let start = 0;
  for (let i = 0; i < chunk.length; i++) {
    const code = chunk.charCodeAt(i);
    const unsafe =
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f;
    if (!unsafe) continue;
    if (i > start) clean += chunk.slice(start, i);
    start = i + 1;
  }
  if (start === 0) return chunk;
  return start < chunk.length ? clean + chunk.slice(start) : clean;
}

// Captures bounded UTF-8 stderr with an optional head+tail split so diagnostic runs retain both
// pre-`/ready` startup logs and late-game tracebacks while bounding memory to O(head + tail).
export class BoundedStderrBuffer {
  private readonly maxHeadBytes: number;
  private readonly maxTailBytes: number;
  private headBuf: Buffer;
  private headFull: boolean;
  private tailChunks: Buffer[];
  private tailBytes: number;
  private droppedBytes: number;

  constructor(limits: StderrCaptureLimits = {headBytes: 0, tailBytes: STDERR_TAIL_BYTES}) {
    this.maxHeadBytes = Math.max(0, limits.headBytes);
    this.maxTailBytes = Math.max(0, limits.tailBytes);
    this.headBuf = Buffer.alloc(0);
    this.headFull = this.maxHeadBytes === 0;
    this.tailChunks = [];
    this.tailBytes = 0;
    this.droppedBytes = 0;
  }

  append(chunk: string): void {
    if (!chunk) return;
    const sanitized = stripUnsafeControlChars(chunk);
    if (!sanitized) return;
    let remaining: Buffer = Buffer.from(sanitized, 'utf8');
    if (!this.headFull) {
      const space = this.maxHeadBytes - this.headBuf.length;
      if (remaining.length <= space) {
        this.headBuf = this.headBuf.length > 0
          ? Buffer.concat([this.headBuf, remaining])
          : remaining;
        if (this.headBuf.length >= this.maxHeadBytes) this.headFull = true;
        return;
      }
      const prefix = sliceUtf8Prefix(remaining, space);
      if (prefix.length > 0) {
        this.headBuf = this.headBuf.length > 0
          ? Buffer.concat([this.headBuf, prefix])
          : Buffer.from(prefix);
      }
      // Seal head immediately so later small ASCII chunks never leak before the truncation marker
      // when a multi-byte UTF-8 sequence left 1–3 unused bytes at the head boundary.
      this.headFull = true;
      remaining = remaining.subarray(prefix.length);
    }
    if (this.maxTailBytes === 0) {
      this.droppedBytes += remaining.length;
      return;
    }
    if (remaining.length >= this.maxTailBytes) {
      const kept = sliceUtf8Suffix(remaining, this.maxTailBytes);
      this.droppedBytes += this.tailBytes + (remaining.length - kept.length);
      this.tailChunks = kept.length > 0 ? [Buffer.from(kept)] : [];
      this.tailBytes = kept.length;
      return;
    }
    this.tailChunks.push(Buffer.from(remaining));
    this.tailBytes += remaining.length;
    if (this.tailBytes > this.maxTailBytes * 2 || this.tailChunks.length > 64) {
      this.compactTail();
    }
  }

  private compactTail(): void {
    if (this.tailChunks.length === 0) return;
    if (this.tailBytes <= this.maxTailBytes) {
      if (this.tailChunks.length > 1) {
        this.tailChunks = [Buffer.concat(this.tailChunks, this.tailBytes)];
      }
      return;
    }
    const combined = Buffer.concat(this.tailChunks, this.tailBytes);
    const kept = sliceUtf8Suffix(combined, this.maxTailBytes);
    this.droppedBytes += combined.length - kept.length;
    this.tailChunks = kept.length > 0 ? [Buffer.from(kept)] : [];
    this.tailBytes = kept.length;
  }

  get truncatedBytes(): number {
    this.compactTail();
    return this.droppedBytes;
  }

  format(): string {
    this.compactTail();
    if (this.headBuf.length === 0 && this.tailBytes === 0) return '';
    const head = this.headBuf.toString('utf8');
    const tail = this.tailChunks.length > 0 ? this.tailChunks[0].toString('utf8') : '';
    if (this.droppedBytes === 0) return head + tail;
    if (this.maxHeadBytes === 0) return tail;
    const prefix = head.endsWith('\n') || !head ? head : `${head}\n`;
    const suffix = tail.startsWith('\n') || !tail ? tail : `\n${tail}`;
    return (
      `${prefix}... [${this.droppedBytes.toLocaleString('en-US')} bytes truncated] ...${suffix}`
    );
  }
}

// Per-format outer wall-clock caps for full-game diagnostic self-play (excluding `/ready` grace),
// derived from empirical Showdown turn distributions in docs/HISTORICAL.md (RBY p50=33t/p95=77t,
// ADV p50=22t/p95=51t, SV/RAND/VGC p50=8-18t).
export function diagnosticWallCapMillis(format: string): number {
  const id = toID(format);
  if (id.startsWith('gen1')) return 10 * 60 * 1000;
  if (id.startsWith('gen3')) return 8 * 60 * 1000;
  return 6 * 60 * 1000;
}

export interface ProtocolErrorCounts {
  invalidCantMove: number;
  invalidCantSwitch: number;
  invalidTarget: number;
  invalidOther: number;
  unavailableChoices: number;
}

export type InvalidChoiceCategory = 'cantMove' | 'cantSwitch' | 'invalidTarget' | 'other';

export function emptyProtocolErrorCounts(): ProtocolErrorCounts {
  return {
    invalidCantMove: 0,
    invalidCantSwitch: 0,
    invalidTarget: 0,
    invalidOther: 0,
    unavailableChoices: 0,
  };
}

// Classifies `@pkmn/sim` `[Invalid choice]` lines into fixed enum buckets without retaining any
// species, move, or slot names so counts are safe to aggregate publicly.
export function classifyInvalidChoiceError(line: string): InvalidChoiceCategory {
  const body = line.slice('|error|[Invalid choice]'.length).trim().toLowerCase();
  if (body.startsWith("can't move:")) return 'cantMove';
  if (body.startsWith("can't switch:")) return 'cantSwitch';
  if (body.includes('target')) return 'invalidTarget';
  return 'other';
}

export type InfraVoidReason = 'arbiter-stall' | 'sim-error' | 'arena-error';
export const FAULT_REASONS = new Set(['crash', 'oom', 'timeout', 'invalid-choice']);
export const INFRA_VOID_REASONS: ReadonlySet<string> = new Set<InfraVoidReason>([
  'arbiter-stall',
  'sim-error',
  'arena-error',
]);

export interface TimerOverrides {
  startingBankSeconds?: number;
  graceSeconds?: number;
  maxTurnSeconds?: number;
  maxFirstTurnSeconds?: number;
}

export interface GameTimerOptions extends TimerOverrides {
  readyGraceSeconds?: number;
}

export interface ResolvedClockTimers {
  startingBankMillis: number;
  graceMillis: number;
  maxTurnMillis: number;
  maxFirstTurnMillis: number;
  fullTurnIncrementMillis: number;
  midTurnIncrementMillis: number;
  timeoutAutoChoose: boolean;
  accelerate: boolean;
}

export function resolveClockTimers(
  settings: arena.TimerSettings,
  overrides?: TimerOverrides
): ResolvedClockTimers {
  const startingSeconds = overrides?.startingBankSeconds ?? settings.startingSeconds;
  const graceSeconds = overrides?.graceSeconds ??
    (overrides?.startingBankSeconds !== undefined ? 0 : settings.graceSeconds);
  const maxTurnSeconds = overrides?.maxTurnSeconds ?? settings.maxPerTurnSeconds;
  const maxFirstTurnSeconds = overrides?.maxFirstTurnSeconds ?? (
    overrides?.maxTurnSeconds !== undefined
      ? Math.min(overrides.maxTurnSeconds, settings.maxFirstTurnSeconds)
      : settings.maxFirstTurnSeconds
  );
  return {
    startingBankMillis: startingSeconds * 1000,
    graceMillis: graceSeconds * 1000,
    maxTurnMillis: maxTurnSeconds * 1000,
    maxFirstTurnMillis: maxFirstTurnSeconds * 1000,
    fullTurnIncrementMillis: settings.addPerTurnSeconds * 1000,
    midTurnIncrementMillis: settings.midTurnIncrementSeconds * 1000,
    timeoutAutoChoose: settings.timeoutAutoChoose,
    accelerate: settings.accelerate,
  };
}

const BLIND_NAME_RE = new RegExp(
  '(\\|player\\|p1\\|Agent A\\||\\|player\\|p2\\|Agent B\\||' +
    '\\|win\\|Agent A\\b|\\|win\\|Agent B\\b|☆Agent A\\||☆Agent B\\||' +
    '\\|p1: Agent A(?=[|\\n]|$)|\\|p2: Agent B(?=[|\\n]|$)|' +
    '\\[of\\] p1: Agent A(?=[|\\n]|$)|\\[of\\] p2: Agent B(?=[|\\n]|$))',
  'g'
);

export function rewriteBlindPlayerNames(
  chunk: string,
  p1DisplayName: string,
  p2DisplayName: string
): string {
  return chunk.replace(BLIND_NAME_RE, token => {
    switch (token) {
      case '|player|p1|Agent A|':
        return `|player|p1|${p1DisplayName}|`;
      case '|player|p2|Agent B|':
        return `|player|p2|${p2DisplayName}|`;
      case '|win|Agent A':
        return `|win|${p1DisplayName}`;
      case '|win|Agent B':
        return `|win|${p2DisplayName}`;
      case '☆Agent A|':
        return `☆${p1DisplayName}|`;
      case '☆Agent B|':
        return `☆${p2DisplayName}|`;
      case '|p1: Agent A':
        return `|p1: ${p1DisplayName}`;
      case '|p2: Agent B':
        return `|p2: ${p2DisplayName}`;
      case '[of] p1: Agent A':
        return `[of] p1: ${p1DisplayName}`;
      case '[of] p2: Agent B':
        return `[of] p2: ${p2DisplayName}`;
      default:
        return token;
    }
  });
}

export interface ProtocolStrikeState {
  retryingInvalidChoice: boolean;
  invalidStrikes: number;
  lastRequestJson: string | undefined;
}

export interface ChunkInspectionResult {
  actionableReqJson?: string;
  clearQueue: boolean;
  resendLastRequest: boolean;
  forfeitedInvalidChoice: boolean;
}

export function inspectPlayerProtocolChunk(
  chunk: string,
  state: ProtocolStrikeState,
  ended: boolean,
  errors?: ProtocolErrorCounts
): ChunkInspectionResult {
  const lines = chunk.split('\n');
  const chunkHasRequest = lines.some(l => l.startsWith('|request|'));
  let actionableReqJson: string | undefined;
  let clearQueue = false;
  let resendLastRequest = false;
  let forfeitedInvalidChoice = false;

  for (const line of lines) {
    if (line.startsWith('|request|')) {
      const reqJson = line.slice('|request|'.length).trim();
      if (reqJson && reqJson !== 'null') {
        try {
          const parsed = JSON.parse(reqJson) as {wait?: boolean};
          if (!parsed.wait) {
            clearQueue = true;
            if (!state.retryingInvalidChoice) {
              state.invalidStrikes = 0;
            }
            actionableReqJson = reqJson;
            state.lastRequestJson = reqJson;
          }
        } catch {}
      }
    } else if (line.startsWith('|error|[Unavailable choice]') && !ended) {
      // `[Unavailable choice]` reveals hidden battle state (e.g. Encore/Disable/Arena Trap) and
      // `@pkmn/sim` always follows immediately with an updated `|request|` — withhold extra bank
      // increments on the retry, but never count a protocol strike or resend the stale request.
      if (errors) errors.unavailableChoices++;
      state.retryingInvalidChoice = true;
      clearQueue = true;
    } else if (line.startsWith('|error|[Invalid choice]') && !ended) {
      if (errors) {
        const cat = classifyInvalidChoiceError(line);
        if (cat === 'cantMove') errors.invalidCantMove++;
        else if (cat === 'cantSwitch') errors.invalidCantSwitch++;
        else if (cat === 'invalidTarget') errors.invalidTarget++;
        else errors.invalidOther++;
      }
      state.invalidStrikes++;
      state.retryingInvalidChoice = true;
      if (state.invalidStrikes >= MAX_INVALID_STRIKES) {
        forfeitedInvalidChoice = true;
      } else if (!chunkHasRequest && state.lastRequestJson) {
        clearQueue = true;
        resendLastRequest = true;
        actionableReqJson = state.lastRequestJson;
      }
    }
  }

  return {actionableReqJson, clearQueue, resendLastRequest, forfeitedInvalidChoice};
}

export interface PlayerClockState {
  slot: PlayerSlot;
  bankMillis: number;
  hasTakenFirstDecision: boolean;
  retryingInvalidChoice: boolean;
  turnRemainingMillis?: number;
}

export interface PlayerTurnState extends PlayerClockState, ProtocolStrikeState {}

export function beginTurnClockStep(
  player: PlayerClockState,
  currentTurn: number,
  lastRewardedTurn: Record<PlayerSlot, number>,
  timers: {
    startingBankMillis?: number;
    maxTurnMillis: number;
    maxFirstTurnMillis?: number;
    fullTurnIncrementMillis: number;
    midTurnIncrementMillis: number;
    accelerate?: boolean;
    requestCount?: number;
    activeSidesCount?: number;
  }
): {
  turnAllowanceMillis: number;
  totalBudgetMillis: number;
  incrementMillis: number;
  inactiveLine: string;
} {
  const isRetry = player.retryingInvalidChoice;
  player.retryingInvalidChoice = false;
  let incrementMillis = 0;
  const startingCapMillis = timers.startingBankMillis ?? timers.maxTurnMillis;
  let isFirstDecision = false;

  // Credit full-turn or mid-turn increment before starting the turn clock,
  // except when retrying after an invalid/unavailable choice on the same decision.
  // Matches Showdown `RoomBattleTimer`: `bankMillis` begins at `starting + grace`, and
  // clamping to `startingCapMillis` on subsequent requests drops unused first-request grace.
  if (player.hasTakenFirstDecision && !isRetry) {
    const isNewTurn = currentTurn > lastRewardedTurn[player.slot];
    if (isNewTurn) {
      incrementMillis = timers.fullTurnIncrementMillis;
      if (timers.accelerate && incrementMillis > 0) {
        if (currentTurn > 100 && incrementMillis > 5_000) {
          incrementMillis -= 5_000;
        }
        if (currentTurn > 200 && Math.floor((timers.requestCount ?? 0) / 2) % 2 === 1) {
          incrementMillis = 0;
        }
      }
    } else {
      incrementMillis = (timers.activeSidesCount ?? 1) <= 1 ? timers.midTurnIncrementMillis : 0;
    }
    player.bankMillis = Math.min(startingCapMillis, player.bankMillis + incrementMillis);
    lastRewardedTurn[player.slot] = currentTurn;
  } else if (!player.hasTakenFirstDecision) {
    isFirstDecision = true;
    player.hasTakenFirstDecision = true;
    lastRewardedTurn[player.slot] = currentTurn;
  }

  const maxTurnMillis = isFirstDecision
    ? (timers.maxFirstTurnMillis ?? timers.maxTurnMillis)
    : timers.maxTurnMillis;
  const turnAllowanceMillis = isRetry && player.turnRemainingMillis !== undefined
    ? Math.max(0, Math.min(player.bankMillis, player.turnRemainingMillis))
    : Math.min(player.bankMillis, maxTurnMillis);
  player.turnRemainingMillis = turnAllowanceMillis;
  const totalBudgetMillis = turnAllowanceMillis;
  const graceMillis = Math.max(0, player.bankMillis - startingCapMillis);
  const totalBankMillis = player.bankMillis - graceMillis;
  const turnSeconds = (turnAllowanceMillis / 1000).toFixed(1);
  const totalSeconds = (totalBankMillis / 1000).toFixed(1);
  const graceSeconds = (graceMillis / 1000).toFixed(1);
  const inactiveLine =
    `|inactive|Time left: ${turnSeconds} sec this turn | ` +
    `${totalSeconds} sec total | ${graceSeconds} sec grace\n`;

  return {turnAllowanceMillis, totalBudgetMillis, incrementMillis, inactiveLine};
}

export function formatChoiceCommand(choice: string, teamPreview?: boolean): string {
  return teamPreview && /^[1-9][0-9,\s]*$/.test(choice) ? `team ${choice}` : choice;
}

export function inspectOmniscientLine(
  line: string,
  opts: {
    currentTurn: number;
    maxTurns: number;
    smokeStopAfterTurn?: number;
    ended: boolean;
    expectedP1Name: string;
  }
): {
  currentTurn: number;
  terminal?: {
    winner: PlayerSlot | 'tie';
    endReason: string;
    forceTie?: boolean;
  };
} {
  if (line.startsWith('|turn|')) {
    const nextTurn = parseInt(line.slice('|turn|'.length), 10);
    if (
      opts.smokeStopAfterTurn !== undefined &&
      nextTurn > opts.smokeStopAfterTurn &&
      !opts.ended
    ) {
      return {
        currentTurn: nextTurn,
        terminal: {winner: 'tie', endReason: 'smoke-complete', forceTie: true},
      };
    }
    if (nextTurn > opts.maxTurns && !opts.ended) {
      return {
        currentTurn: nextTurn,
        terminal: {winner: 'tie', endReason: `tie-${opts.maxTurns}-turns`, forceTie: true},
      };
    }
    return {currentTurn: nextTurn};
  }
  if (line.startsWith('|win|') && !opts.ended) {
    const wName = line.slice('|win|'.length).trim();
    return {
      currentTurn: opts.currentTurn,
      terminal: {
        winner: wName === opts.expectedP1Name ? 'p1' : 'p2',
        endReason: 'win',
      },
    };
  }
  if ((line === '|tie' || line.startsWith('|tie|')) && !opts.ended) {
    return {
      currentTurn: opts.currentTurn,
      terminal: {winner: 'tie', endReason: 'tie'},
    };
  }
  return {currentTurn: opts.currentTurn};
}

export interface LineIoState {
  lineQueue: string[];
  lineSeqQueue?: number[];
  lineResolver: ((line: string | undefined, lineSeq?: number) => void) | undefined;
}

export function wakeLineResolver(io: LineIoState | undefined): void {
  if (!io?.lineResolver) return;
  const resolve = io.lineResolver;
  io.lineResolver = undefined;
  resolve(undefined);
}

export type WinHistoryPoint = arena.WinHistoryPoint;

export const MAX_INFO_LINES_PER_DECISION = 1024;

export interface InfoCompliance {
  decisions: number;
  withInfo: number;
  withFullInfo: number;
}

export function emptyInfoCompliance(): InfoCompliance {
  return {decisions: 0, withInfo: 0, withFullInfo: 0};
}

export function mergeInfoCompliance(
  ...items: ReadonlyArray<InfoCompliance | undefined>
): InfoCompliance {
  let decisions = 0;
  let withInfo = 0;
  let withFullInfo = 0;
  for (const item of items) {
    if (!item) continue;
    decisions += item.decisions;
    withInfo += item.withInfo;
    withFullInfo += item.withFullInfo;
  }
  return {decisions, withInfo, withFullInfo};
}

export function classifyInfoStatus(compliance: InfoCompliance): InfoStatus {
  if (compliance.decisions <= 0 || compliance.withInfo < compliance.decisions) return 'none';
  return compliance.withFullInfo === compliance.decisions ? 'full' : 'partial';
}

export interface InfoCoalescerOptions {
  intervalMillis?: number;
  maxIngestsPerTurn?: number;
  now?: () => number;
  onBroadcast?: (slot: PlayerSlot, info: protocol.PublicAgentInfo) => void;
}

export class InfoCoalescer {
  private readonly intervalMillis: number;
  private readonly maxIngestsPerTurn: number;
  private readonly now: () => number;
  private readonly onBroadcast?: (slot: PlayerSlot, info: protocol.PublicAgentInfo) => void;
  private readonly live: Record<PlayerSlot, protocol.PublicAgentInfo | undefined>;
  private readonly committedLatest: Record<PlayerSlot, protocol.PublicAgentInfo | undefined>;
  private readonly pending: Record<PlayerSlot, protocol.PublicAgentInfo | undefined>;
  private readonly pendingRaw: Record<PlayerSlot, protocol.AgentInfo | undefined>;
  private readonly compliance: Record<PlayerSlot, InfoCompliance>;
  private readonly committedByTurn: Map<
    number,
    {p1?: protocol.PublicAgentInfo; p2?: protocol.PublicAgentInfo}
  >;
  private readonly lastBroadcastAt: Record<PlayerSlot, number>;
  private readonly ingestsThisTurn: Record<PlayerSlot, number>;
  private readonly timers: Record<PlayerSlot, ReturnType<typeof setTimeout> | undefined>;

  constructor(options: InfoCoalescerOptions = {}) {
    this.intervalMillis = options.intervalMillis ?? INFO_BROADCAST_INTERVAL_MILLIS;
    this.maxIngestsPerTurn = options.maxIngestsPerTurn ?? MAX_INFO_LINES_PER_DECISION;
    this.now = options.now ?? (() => Date.now());
    this.onBroadcast = options.onBroadcast;
    this.live = {p1: undefined, p2: undefined};
    this.committedLatest = {p1: undefined, p2: undefined};
    this.pending = {p1: undefined, p2: undefined};
    this.pendingRaw = {p1: undefined, p2: undefined};
    this.compliance = {p1: emptyInfoCompliance(), p2: emptyInfoCompliance()};
    this.committedByTurn = new Map();
    this.lastBroadcastAt = {p1: -Infinity, p2: -Infinity};
    this.ingestsThisTurn = {p1: 0, p2: 0};
    this.timers = {p1: undefined, p2: undefined};
  }

  canIngest(slot: PlayerSlot): boolean {
    return this.ingestsThisTurn[slot] < this.maxIngestsPerTurn;
  }

  ingest(slot: PlayerSlot, info: protocol.AgentInfo): void {
    this.ingestsThisTurn[slot]++;
    this.pendingRaw[slot] = info;
    const pub = protocol.toPublicAgentInfo(info);
    if (!pub) return;
    this.live[slot] = pub;
    this.pending[slot] = pub;
    if (!this.onBroadcast) return;

    const nowMillis = this.now();
    const elapsed = nowMillis - this.lastBroadcastAt[slot];
    if (elapsed >= this.intervalMillis) {
      this.clearTimer(slot);
      this.lastBroadcastAt[slot] = nowMillis;
      this.onBroadcast(slot, pub);
    } else if (!this.timers[slot]) {
      const delay = Math.max(1, this.intervalMillis - elapsed);
      const timer = setTimeout(() => {
        this.timers[slot] = undefined;
        const latest = this.live[slot];
        if (!latest || !this.onBroadcast) return;
        this.lastBroadcastAt[slot] = this.now();
        this.onBroadcast(slot, latest);
      }, delay);
      timer.unref?.();
      this.timers[slot] = timer;
    }
  }

  commitTurn(slot: PlayerSlot, turn: number): protocol.PublicAgentInfo | undefined {
    this.clearTimer(slot);
    this.ingestsThisTurn[slot] = 0;
    const rawInfo = this.pendingRaw[slot];
    this.pendingRaw[slot] = undefined;
    const slotCompliance = this.compliance[slot];
    slotCompliance.decisions++;
    if (rawInfo !== undefined) {
      slotCompliance.withInfo++;
      if (rawInfo.win !== undefined && rawInfo.policy !== undefined) {
        slotCompliance.withFullInfo++;
      }
    }
    const finalInfo = this.pending[slot];
    this.pending[slot] = undefined;
    if (!finalInfo) return undefined;
    this.live[slot] = finalInfo;
    this.committedLatest[slot] = finalInfo;
    let entry = this.committedByTurn.get(turn);
    if (!entry) {
      entry = {};
      this.committedByTurn.set(turn, entry);
    }
    entry[slot] = finalInfo;
    return finalInfo;
  }

  clearPending(slot: PlayerSlot): void {
    this.clearTimer(slot);
    this.ingestsThisTurn[slot] = 0;
    this.pending[slot] = undefined;
    this.pendingRaw[slot] = undefined;
    this.compliance[slot].decisions++;
  }

  getCompliance(slot: PlayerSlot): InfoCompliance {
    return {...this.compliance[slot]};
  }

  getLive(slot: PlayerSlot): protocol.PublicAgentInfo | undefined {
    return this.live[slot];
  }

  getCommittedLatest(slot: PlayerSlot): protocol.PublicAgentInfo | undefined {
    return this.committedLatest[slot];
  }

  getCommittedByTurn(): ReadonlyMap<
    number,
    {p1?: protocol.PublicAgentInfo; p2?: protocol.PublicAgentInfo}
  > {
    return this.committedByTurn;
  }

  getWinHistory(): WinHistoryPoint[] {
    const points: WinHistoryPoint[] = [];
    for (const [turn, entry] of this.committedByTurn.entries()) {
      const p1 = entry.p1?.win;
      const p2 = entry.p2?.win;
      const p1Depth = entry.p1?.depth;
      const p2Depth = entry.p2?.depth;
      const p1Nodes = entry.p1?.nodes;
      const p2Nodes = entry.p2?.nodes;
      const p1Nps = entry.p1?.nps;
      const p2Nps = entry.p2?.nps;
      if (
        p1 === undefined && p2 === undefined &&
        p1Depth === undefined && p2Depth === undefined &&
        p1Nodes === undefined && p2Nodes === undefined &&
        p1Nps === undefined && p2Nps === undefined
      ) continue;
      points.push({
        turn,
        ...(p1 !== undefined ? {p1} : {}),
        ...(p2 !== undefined ? {p2} : {}),
        ...(p1Depth !== undefined ? {p1Depth} : {}),
        ...(p2Depth !== undefined ? {p2Depth} : {}),
        ...(p1Nodes !== undefined ? {p1Nodes} : {}),
        ...(p2Nodes !== undefined ? {p2Nodes} : {}),
        ...(p1Nps !== undefined ? {p1Nps} : {}),
        ...(p2Nps !== undefined ? {p2Nps} : {}),
      });
    }
    return points.sort((a, b) => a.turn - b.turn);
  }

  reset(): void {
    this.dispose();
    this.live.p1 = undefined;
    this.live.p2 = undefined;
    this.committedLatest.p1 = undefined;
    this.committedLatest.p2 = undefined;
    this.pending.p1 = undefined;
    this.pending.p2 = undefined;
    this.pendingRaw.p1 = undefined;
    this.pendingRaw.p2 = undefined;
    this.compliance.p1 = emptyInfoCompliance();
    this.compliance.p2 = emptyInfoCompliance();
    this.committedByTurn.clear();
    this.lastBroadcastAt.p1 = -Infinity;
    this.lastBroadcastAt.p2 = -Infinity;
    this.ingestsThisTurn.p1 = 0;
    this.ingestsThisTurn.p2 = 0;
  }

  dispose(): void {
    this.clearTimer('p1');
    this.clearTimer('p2');
  }

  private clearTimer(slot: PlayerSlot): void {
    const timer = this.timers[slot];
    if (timer) {
      clearTimeout(timer);
      this.timers[slot] = undefined;
    }
  }
}

export function createInfoLineInterceptor(
  slot: PlayerSlot,
  coalescer: InfoCoalescer
): (line: string) => boolean {
  return (line: string): boolean => {
    if (!coalescer.canIngest(slot)) return false;
    const info = protocol.parseAgentInfoLine(line);
    if (!info) return false;
    coalescer.ingest(slot, info);
    return true;
  };
}

export function attachStdoutLineFramer(
  proc: ChildProcessWithoutNullStreams,
  io: LineIoState,
  onOverflow: () => void,
  onLine?: (line: string, lineSeq: number) => boolean
): void {
  let stdoutBuf = '';
  let lineSeq = 0;
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk: string) => {
    stdoutBuf += chunk;
    let start = 0;
    let nl = stdoutBuf.indexOf('\n', start);
    while (nl >= 0) {
      const end = nl > start && stdoutBuf.charCodeAt(nl - 1) === 0x0d ? nl - 1 : nl;
      const lineLen = end - start;
      lineSeq++;
      if (lineLen > MAX_STDOUT_LINE_CHARS) {
        stdoutBuf = '';
        try {
          proc.kill('SIGKILL');
        } catch {}
        onOverflow();
        return;
      }
      const line = stdoutBuf.slice(start, end);
      start = nl + 1;
      if (onLine?.(line, lineSeq)) {
        nl = stdoutBuf.indexOf('\n', start);
        continue;
      }
      if (io.lineResolver) {
        const resolve = io.lineResolver;
        io.lineResolver = undefined;
        resolve(line, lineSeq);
      } else if (io.lineQueue.length < MAX_LINE_QUEUE) {
        io.lineQueue.push(line);
        io.lineSeqQueue?.push(lineSeq);
      }
      nl = stdoutBuf.indexOf('\n', start);
    }
    if (start > 0) {
      stdoutBuf = stdoutBuf.slice(start);
    }
    if (stdoutBuf.length > MAX_STDOUT_LINE_CHARS) {
      stdoutBuf = '';
      try {
        proc.kill('SIGKILL');
      } catch {}
      onOverflow();
    }
  });
}

export interface DecisionTelemetry {
  teamPreviewCount: number;
  totalTeamPreviewMillis: number;
  turnDecisionCount: number;
  totalTurnDecisionMillis: number;
  lastDecisionMillis?: number;
}

export function recordDecisionTelemetry(
  telemetry: DecisionTelemetry,
  elapsedMillis: number,
  teamPreview?: boolean
): void {
  if (telemetry.lastDecisionMillis !== undefined) {
    telemetry.lastDecisionMillis = elapsedMillis;
  }
  if (teamPreview) {
    telemetry.teamPreviewCount++;
    telemetry.totalTeamPreviewMillis += elapsedMillis;
  } else {
    telemetry.turnDecisionCount++;
    telemetry.totalTurnDecisionMillis += elapsedMillis;
  }
}

export function chargeDecisionClock(turn: PlayerTurnState, elapsedMillis: number): void {
  turn.bankMillis = Math.max(0, turn.bankMillis - elapsedMillis);
  if (turn.turnRemainingMillis !== undefined) {
    turn.turnRemainingMillis = Math.max(0, turn.turnRemainingMillis - elapsedMillis);
  }
}

export function applyDecisionTimeout(
  turn: PlayerTurnState,
  telemetry: DecisionTelemetry,
  totalBudgetMillis: number,
  timeoutAutoChoose: boolean,
  teamPreview?: boolean
): 'auto-choose' | 'timeout' {
  const chargedMillis = Math.max(0, totalBudgetMillis);
  turn.bankMillis = Math.max(0, turn.bankMillis - chargedMillis);
  turn.turnRemainingMillis = 0;
  if (timeoutAutoChoose && turn.bankMillis > 0) {
    recordDecisionTelemetry(telemetry, Math.max(1, Math.round(chargedMillis)), teamPreview);
    return 'auto-choose';
  }
  turn.bankMillis = 0;
  return 'timeout';
}

// TODO: Remove this opt-out set (and per-player `sendUtm` plumbing in `arbiter.ts`,
// `coordinator.ts`, and `tournament.ts`) once all 6 legacy `RAND` agent versions below are
// retired. Keyed on `${slug}:${version}` rather than autoincrement `versionId` so fresh dev/test
// DBs are never affected while preserving rating continuity on prod (e.g. `awrorus` 2.0's
// `poke-env` replay-buffer quirk).
export const LEGACY_NO_RANDOM_UTM_VERSIONS = new Set<string>([
  'foul-play:2026-10-04',
  'missingnozero:v3',
  'awsome-battler:1.0.0',
  'awrorus:2.0',
  'eevenator:v8b-r2',
  'awsome-battler:2.0.0',
]);

export function shouldSendUtm(
  isRandom: boolean,
  agentSlug: string,
  version: string
): boolean {
  return !isRandom || !LEGACY_NO_RANDOM_UTM_VERSIONS.has(`${agentSlug}:${version}`);
}

export function formatArchivedGameLogJson(opts: {
  roomid: string;
  format: string;
  simVersion?: string;
  seed: PRNGSeed;
  p1: {name: string; teamPacked?: string; rating?: protocol.BattleLogRating};
  p2: {name: string; teamPacked?: string; rating?: protocol.BattleLogRating};
  winner: 'p1' | 'p2' | 'tie';
  turns: number;
  endReason: string;
  rewrittenLog: string;
  endData?: sim.BattleEndData;
  completedAtSeconds: number;
}): string {
  const logLines = opts.rewrittenLog ? opts.rewrittenLog.replace(/\n$/, '').split('\n') : [];
  const p1team = opts.endData?.p1team ??
    (opts.p1.teamPacked ? Teams.unpackTeam(opts.p1.teamPacked)?.team ?? [] : []);
  const p2team = opts.endData?.p2team ??
    (opts.p2.teamPacked ? Teams.unpackTeam(opts.p2.teamPacked)?.team ?? [] : []);
  const score: [number, number] = opts.endData?.score ??
    protocol.computeBattleScoreFromLog(logLines, p1team.length, p2team.length);
  const inputLog = opts.endData
    ? protocol.rewriteInputLogPlayerNames(opts.endData.inputLog, opts.p1.name, opts.p2.name)
    : undefined;
  const winnerName =
    opts.winner === 'p1' ? opts.p1.name : opts.winner === 'p2' ? opts.p2.name : '';
  return protocol.serializeBattleLogJson(
    protocol.buildBattleLogJson({
      roomid: opts.roomid,
      format: opts.format,
      simVersion: opts.simVersion,
      seed: opts.endData?.seed ?? String(opts.seed),
      p1: opts.p1.name,
      p2: opts.p2.name,
      winner: winnerName,
      turns: opts.endData?.turns ?? opts.turns,
      p1team,
      p2team,
      score,
      inputLog,
      log: logLines,
      p1rating: opts.p1.rating,
      p2rating: opts.p2.rating,
      endReason: opts.endReason,
      timestamp: opts.completedAtSeconds * 1000,
    })
  );
}

export async function resolveBattleConfig(opts: {
  format: string;
  version: string;
  timerOverrides?: TimerOverrides;
}): Promise<{
  format: string;
  timers: ResolvedClockTimers;
}> {
  const format = await sim.resolveArenaFormatId(opts.format, opts.version);
  const timers = resolveClockTimers(
    await sim.getTimerSettings(format, opts.version),
    opts.timerOverrides
  );
  return {format, timers};
}

export function pumpOmniscientStream(opts: {
  battle: sim.BattleHandle;
  maxTurns: number;
  smokeStopAfterTurn?: number;
  expectedP1Name?: string;
  getState: () => {currentTurn: number; ended: boolean};
  onTurnUpdate: (turn: number) => void;
  onTerminal: (winner: PlayerSlot | 'tie', endReason: string) => void;
  onSimError: () => void;
  onChunk?: (rawChunk: string) => Promise<void> | void;
}): Promise<void> {
  const expectedP1Name = opts.expectedP1Name ?? 'Agent A';
  return (async () => {
    for await (const rawChunk of opts.battle.streams.omniscient) {
      for (const line of rawChunk.split('\n')) {
        const state = opts.getState();
        const step = inspectOmniscientLine(line, {
          currentTurn: state.currentTurn,
          maxTurns: opts.maxTurns,
          smokeStopAfterTurn: opts.smokeStopAfterTurn,
          ended: state.ended,
          expectedP1Name,
        });
        opts.onTurnUpdate(step.currentTurn);
        if (step.terminal) {
          opts.onTerminal(step.terminal.winner, step.terminal.endReason);
          if (step.terminal.forceTie) {
            await opts.battle.write('>forcetie');
          }
        }
      }
      if (opts.onChunk) {
        await opts.onChunk(rawChunk);
      }
    }
  })().catch(() => {
    opts.onSimError();
  });
}

export async function startBattleProtocol(
  battle: sim.BattleHandle,
  opts: {
    format: string;
    seed: PRNGSeed;
    p1Team?: string;
    p2Team?: string;
  }
): Promise<void> {
  await battle.write(`>start ${JSON.stringify({formatid: opts.format, seed: opts.seed})}`);
  await battle.write(`>player p1 ${JSON.stringify({name: 'Agent A', team: opts.p1Team})}`);
  await battle.write(`>player p2 ${JSON.stringify({name: 'Agent B', team: opts.p2Team})}`);
}

export interface SmokeTelemetry {
  maxInitMillis: number;
  maxTeamPreviewMillis?: number;
  maxTurnMillis: number;
  maxPeakRam: number;
}

export function recordSmokeTelemetry(
  acc: SmokeTelemetry,
  stats: {
    initMillis?: number;
    teamPreviewMillis?: number;
    meanTurnMillis: number;
    peakRam: number;
  }
): void {
  const initMillis = stats.initMillis ?? 0;
  if (initMillis > acc.maxInitMillis) acc.maxInitMillis = initMillis;
  if (
    stats.teamPreviewMillis !== undefined &&
    (acc.maxTeamPreviewMillis === undefined || stats.teamPreviewMillis > acc.maxTeamPreviewMillis)
  ) {
    acc.maxTeamPreviewMillis = stats.teamPreviewMillis;
  }
  if (stats.meanTurnMillis > acc.maxTurnMillis) acc.maxTurnMillis = stats.meanTurnMillis;
  if (stats.peakRam > acc.maxPeakRam) acc.maxPeakRam = stats.peakRam;
}

export function classifySmokeGame(
  res: {
    winner: PlayerSlot | 'tie' | 'preempted';
    endReason: string;
  },
  opts: {
    label: string;
    format: string;
    selfPlay?: boolean;
    p1Stderr?: string;
    p2Stderr?: string;
  }
): {kind: 'ok'} | {kind: 'infra'; message: string} | {kind: 'fail'; message: string} {
  if (
    res.winner === 'preempted' ||
    INFRA_VOID_REASONS.has(res.endReason) ||
    (!opts.selfPlay && FAULT_REASONS.has(res.endReason) && res.winner === 'p1')
  ) {
    const stderrSnippet = opts.p2Stderr
      ? ` (${opts.p2Stderr.trim().replace(/\s+/g, ' ').slice(-240)})`
      : '';
    return {
      kind: 'infra',
      message:
        `${opts.label} baseline/infrastructure fault in ${opts.format}: ` +
        `${res.endReason}${stderrSnippet}`,
    };
  }
  if (FAULT_REASONS.has(res.endReason)) {
    const faultingStderr = opts.selfPlay && res.winner === 'p1'
      ? opts.p2Stderr?.trim()
      : opts.p1Stderr?.trim() || opts.p2Stderr?.trim();
    const tail = faultingStderr && faultingStderr.length > STDERR_TAIL_BYTES
      ? faultingStderr.slice(-STDERR_TAIL_BYTES)
      : faultingStderr;
    return {
      kind: 'fail',
      message: tail
        ? `${opts.label} failed in ${opts.format}: ${res.endReason}\n${tail}`
        : `${opts.label} failed in ${opts.format}: ${res.endReason}`,
    };
  }
  return {kind: 'ok'};
}

export interface ShowdownRequestLike {
  wait?: boolean;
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
