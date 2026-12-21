// Stdio protocol helpers and inter-agent covert-channel elision for pkmn.ai Arena agents.
//
// Why this exists:
//   Zero covert communication: All chat/HTML/join lines (`|c|`, `|c:|`, `|chat|`, `|raw|`,
//   `|html|`, `|uhtml|`, `|debug|`, `|j|`, `|l|`, `|n|`) are stripped from player `stdin` streams
//   and agent chat lines are never forwarded into `@pkmn/sim`, so competing agents cannot exchange
//   signals during a game.

export const MAX_INFO_LINE_CHARS = 2048;
export const MAX_INFO_POLICY_ENTRIES = 8;

export interface PublicAgentInfo {
  win?: number;
  depth?: number;
  seldepth?: number;
  nodes?: number;
  nps?: number;
}

export interface AgentInfo extends PublicAgentInfo {
  policy?: Record<string, number>;
}

export type ParsedAgentStdout =
  {kind: 'ready'} |
  {kind: 'info'; info: AgentInfo} |
  {kind: 'chat'; message: string} |
  {kind: 'choice'; choice: string};

const ELIDED_PLAYER_PREFIXES = [
  '|c|',
  '|c:|',
  '|chat|',
  '|raw|',
  '|html|',
  '|uhtml|',
  '|uhtmlchange|',
  '|debug|',
  '|j|',
  '|J|',
  '|l|',
  '|L|',
  '|n|',
  '|N|',
];

const BARE_CHOICE_KEYWORDS = new Set([
  'pass',
  'skip',
  'shift',
  'default',
  'auto',
  'recharge',
]);

function containsUndoSubchoice(choice: string): boolean {
  for (const part of choice.split(',')) {
    if (part.trim().toLowerCase() === 'undo') return true;
  }
  return false;
}

function hasEmbeddedControlChars(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    const code = line.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09) || code === 0x7f) return true;
  }
  return false;
}

function stripControlChars(line: string): string {
  let out = '';
  for (let i = 0; i < line.length; i++) {
    const code = line.charCodeAt(i);
    if (code === 0x09) out += ' ';
    else if (code >= 0x20 && code !== 0x7f) out += line[i];
  }
  return out;
}

function isBareSimulatorChoice(body: string): boolean {
  if (body.includes('|') || body.startsWith('{') || body.startsWith('[')) return false;
  if (/^[1-9][0-9,\s]*$/.test(body)) return true;
  if (/^team\s+[1-9](?:\s*,\s*[1-9]){0,5}$/i.test(body)) return true;
  const parts = body.split(',');
  if (parts.length === 0 || parts.length > 3) return false;
  for (const rawPart of parts) {
    const part = rawPart.trim().toLowerCase();
    if (!part) return false;
    if (BARE_CHOICE_KEYWORDS.has(part)) continue;
    if (/^(?:move|switch)\s+\S/.test(part)) continue;
    if (/^team(?:\s+\S|[1-9])/.test(part)) continue;
    return false;
  }
  return true;
}

function normalizeSimulatorChoice(choice: string): string {
  const trimmed = choice.trim();
  if (/^team\b/i.test(trimmed)) {
    const rest = trimmed.slice(4).trim();
    return rest ? `team ${rest}` : 'team';
  }
  return trimmed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return undefined;
  if (value > Number.MAX_SAFE_INTEGER) return undefined;
  return value;
}

function parseUnitProbability(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    return undefined;
  }
  return value;
}

export function parseAgentInfoPayload(rawJson: string): AgentInfo | undefined {
  if (!rawJson || rawJson.length > MAX_INFO_LINE_CHARS) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;

  const info: AgentInfo = {};
  let hasField = false;

  if (parsed.win !== undefined) {
    const win = parseUnitProbability(parsed.win);
    if (win === undefined) return undefined;
    info.win = win;
    hasField = true;
  }
  for (const key of ['depth', 'seldepth', 'nodes', 'nps'] as const) {
    if (parsed[key] !== undefined) {
      const val = parseNonNegativeInt(parsed[key]);
      if (val === undefined) return undefined;
      info[key] = val;
      hasField = true;
    }
  }
  if (parsed.policy !== undefined) {
    if (!isPlainObject(parsed.policy)) return undefined;
    const entries = Object.entries(parsed.policy);
    if (entries.length === 0 || entries.length > MAX_INFO_POLICY_ENTRIES) return undefined;
    const policy: Record<string, number> = {};
    for (const [rawKey, rawProb] of entries) {
      if (hasEmbeddedControlChars(rawKey)) return undefined;
      const choice = normalizeSimulatorChoice(rawKey);
      if (!choice || containsUndoSubchoice(choice) || !isBareSimulatorChoice(choice)) {
        return undefined;
      }
      const prob = parseUnitProbability(rawProb);
      if (prob === undefined) return undefined;
      policy[choice] = prob;
    }
    info.policy = policy;
    hasField = true;
  }

  return hasField ? info : undefined;
}

export function toPublicAgentInfo(info: AgentInfo): PublicAgentInfo | undefined {
  const pub: PublicAgentInfo = {};
  let hasField = false;
  if (info.win !== undefined) {
    pub.win = Math.round(info.win * 10_000) / 10_000;
    hasField = true;
  }
  if (info.depth !== undefined) {
    pub.depth = info.depth;
    hasField = true;
  }
  if (info.seldepth !== undefined) {
    pub.seldepth = info.seldepth;
    hasField = true;
  }
  if (info.nodes !== undefined) {
    pub.nodes = info.nodes;
    hasField = true;
  }
  if (info.nps !== undefined) {
    pub.nps = info.nps;
    hasField = true;
  }
  return hasField ? pub : undefined;
}

export interface AiLogHostTelemetry {
  wall?: number;
  cpu?: number;
  gpu?: number;
  ram?: number;
  choices?: number;
  timedOut?: boolean;
}

export type AiLogEntry = PublicAgentInfo & AiLogHostTelemetry;

export function formatAiLogLine(slot: 'p1' | 'p2', info: AiLogEntry): string | undefined {
  const payload: AiLogEntry = {...(toPublicAgentInfo(info) ?? {})};
  let hasField = Object.keys(payload).length > 0;
  if (info.wall !== undefined) {
    payload.wall = info.wall;
    hasField = true;
  }
  if (info.cpu !== undefined) {
    payload.cpu = info.cpu;
    hasField = true;
  }
  if (info.gpu !== undefined) {
    payload.gpu = info.gpu;
    hasField = true;
  }
  if (info.ram !== undefined) {
    payload.ram = info.ram;
    hasField = true;
  }
  if (info.choices !== undefined) {
    payload.choices = info.choices;
    hasField = true;
  }
  if (info.timedOut) {
    payload.timedOut = true;
    hasField = true;
  }
  if (!hasField) return undefined;
  return `|ai|${slot}|${JSON.stringify(payload)}`;
}

export function parseAiLogLine(
  line: string
): {slot: 'p1' | 'p2'; info: PublicAgentInfo} | undefined {
  if (!line.startsWith('|ai|')) return undefined;
  const slot = line.slice(4, 6);
  if ((slot !== 'p1' && slot !== 'p2') || line[6] !== '|') return undefined;
  const info = parseAgentInfoPayload(line.slice(7));
  if (!info) return undefined;
  const pub = toPublicAgentInfo(info);
  return pub ? {slot, info: pub} : undefined;
}

export function injectAiLogLines(
  rawLog: string,
  byTurn: ReadonlyMap<
    number,
    {p1?: AiLogEntry | readonly AiLogEntry[]; p2?: AiLogEntry | readonly AiLogEntry[]}
  >
): string {
  if (!rawLog || byTurn.size === 0) return rawLog;
  const emitSlot = (
    out: string[],
    slot: 'p1' | 'p2',
    val: AiLogEntry | readonly AiLogEntry[] | undefined
  ) => {
    if (!val) return;
    if (Array.isArray(val)) {
      for (const item of val) {
        const line = formatAiLogLine(slot, item);
        if (line) out.push(line);
      }
      return;
    }
    const line = formatAiLogLine(slot, val as AiLogEntry);
    if (line) out.push(line);
  };
  const emitTurn = (out: string[], turn: number) => {
    const entry = byTurn.get(turn);
    if (!entry) return;
    emitSlot(out, 'p1', entry.p1);
    emitSlot(out, 'p2', entry.p2);
  };

  const out: string[] = [];
  let flushedTurn0 = false;
  for (const line of rawLog.split('\n')) {
    if (
      !flushedTurn0 &&
      (line.startsWith('|turn|') || line.startsWith('|win|') || line === '|tie')
    ) {
      emitTurn(out, 0);
      flushedTurn0 = true;
    }
    out.push(line);
    if (line.startsWith('|turn|')) {
      const turn = parseInt(line.slice('|turn|'.length), 10);
      if (Number.isInteger(turn) && turn > 0) {
        emitTurn(out, turn);
      }
    }
  }
  if (!flushedTurn0) {
    emitTurn(out, 0);
  }
  return out.join('\n');
}

function stripOptionalRoomPrefix(trimmed: string): string {
  if (!trimmed.startsWith('|')) return trimmed;
  const secondPipe = trimmed.indexOf('|', 1);
  return secondPipe >= 0 && trimmed.slice(1, secondPipe).startsWith('battle-')
    ? trimmed.slice(secondPipe + 1).trim()
    : trimmed.slice(1).trim();
}

export function parseAgentInfoLine(rawLine: string): AgentInfo | undefined {
  const withoutCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  const trimmed = withoutCr.trim();
  if (!trimmed) return undefined;
  const body = stripOptionalRoomPrefix(trimmed);
  if (body.length < 7 || body.length > MAX_INFO_LINE_CHARS) return undefined;
  if (body.slice(0, 6).toLowerCase() !== '/info ') return undefined;
  if (hasEmbeddedControlChars(withoutCr)) return undefined;
  return parseAgentInfoPayload(body.slice(6).trim());
}

// Parses a single stdout line from an Arena agent into either a Showdown simulator choice string
// or a plain chat/text line (which callers discard so agents cannot message each other or inject
// protocol commands). Lines with embedded `\r` or control characters are always demoted to chat.
// Explicit forfeits (`forfeit`, `/forfeit`, `/choose forfeit`), tie offers (`/offertie`,
// `/accepttie`, `/rejecttie`, `/tie`), timer commands (`/timer`), and choice cancellation (`undo`,
// `/undo`, `/choose undo`) are intentionally rejected as chat so agents cannot forfeit, agree to
// ties, or manipulate battle state.
export function parseAgentStdoutLine(rawLine: string): ParsedAgentStdout | undefined {
  const withoutCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  if (hasEmbeddedControlChars(withoutCr)) {
    const cleaned = stripControlChars(withoutCr).trim();
    return cleaned ? {kind: 'chat', message: cleaned} : undefined;
  }
  const trimmed = withoutCr.trim();
  if (!trimmed) return undefined;

  // Strip optional leading room prefix `|<room>|` or `|` for agents reusing a PS client adapter.
  const body = stripOptionalRoomPrefix(trimmed);
  if (!body) return undefined;

  const lowerBody = body.toLowerCase();
  if (lowerBody === '/ready') {
    return {kind: 'ready'};
  }
  if (lowerBody === '/info' || lowerBody.startsWith('/info ')) {
    if (body.length > MAX_INFO_LINE_CHARS) return undefined;
    const info = parseAgentInfoPayload(body.slice(5).trim());
    return info ? {kind: 'info', info} : undefined;
  }
  if (lowerBody.startsWith('/choose ')) {
    const choice = normalizeSimulatorChoice(body.slice(8));
    if (!choice) return undefined;
    if (containsUndoSubchoice(choice) || !isBareSimulatorChoice(choice)) {
      return {kind: 'chat', message: body};
    }
    return {kind: 'choice', choice};
  }
  if (lowerBody.startsWith('/team ')) {
    const rest = body.slice(6).trim();
    if (!rest) return undefined;
    const choice = `team ${rest}`;
    if (containsUndoSubchoice(choice) || !isBareSimulatorChoice(choice)) {
      return {kind: 'chat', message: body};
    }
    return {kind: 'choice', choice};
  }
  if (lowerBody.startsWith('/switch ')) {
    const rest = body.slice(8).trim();
    if (!rest) return undefined;
    const choice = `switch ${rest}`;
    if (containsUndoSubchoice(choice) || !isBareSimulatorChoice(choice)) {
      return {kind: 'chat', message: body};
    }
    return {kind: 'choice', choice};
  }
  if (lowerBody.startsWith('/move ')) {
    const rest = body.slice(6).trim();
    if (!rest) return undefined;
    const choice = `move ${rest}`;
    if (containsUndoSubchoice(choice) || !isBareSimulatorChoice(choice)) {
      return {kind: 'chat', message: body};
    }
    return {kind: 'choice', choice};
  }
  if (
    lowerBody === '/pass' ||
    lowerBody === '/skip' ||
    lowerBody === '/shift' ||
    lowerBody === '/default' ||
    lowerBody === '/auto'
  ) {
    return {kind: 'choice', choice: lowerBody.slice(1)};
  }

  if (isBareSimulatorChoice(body)) {
    return {kind: 'choice', choice: normalizeSimulatorChoice(body)};
  }

  return {kind: 'chat', message: body};
}

// Returns true when a Showdown protocol line must be stripped before reaching any player's `stdin`
// (sealing chat, custom HTML, and room join/rename channels between competing agents).
export function shouldElideFromPlayerStream(line: string): boolean {
  for (const prefix of ELIDED_PLAYER_PREFIXES) {
    if (line.startsWith(prefix)) return true;
  }
  return false;
}

export function filterPlayerProtocolChunk(chunk: string): string {
  if (!chunk) return chunk;
  const lines = chunk.split('\n');
  const kept: string[] = [];
  for (const line of lines) {
    if (!shouldElideFromPlayerStream(line)) {
      kept.push(line);
    }
  }
  return kept.join('\n');
}

const SPLIT_LINE_RE = /^\|split\|p([1234])\n(.*)\n(.*)|.+/gm;

// Splits an omniscient Showdown battle log containing `|split|pN` directives into per-player
// perspective logs (matching `@pkmn/sim`'s stateless `extractChannelMessages(..., [1, 2])`).
export function extractPerspectiveLogs(
  lines: readonly string[]
): {p1Lines: string[]; p2Lines: string[]} {
  if (lines.length === 0) return {p1Lines: [], p2Lines: []};
  const p1Lines: string[] = [];
  const p2Lines: string[] = [];
  const joined = lines.join('\n');
  for (const [lineMatch, playerMatch, secretMessage, sharedMessage] of joined.matchAll(
    SPLIT_LINE_RE
  )) {
    const player = playerMatch ? parseInt(playerMatch, 10) : 0;
    if (player) {
      const p1Line = player === 1 ? secretMessage : sharedMessage;
      const p2Line = player === 2 ? secretMessage : sharedMessage;
      if (p1Line) p1Lines.push(p1Line);
      if (p2Line) p2Lines.push(p2Line);
    } else {
      p1Lines.push(lineMatch);
      p2Lines.push(lineMatch);
    }
  }
  return {p1Lines, p2Lines};
}

export type BattleEndType = 'normal' | 'forfeit' | 'forced';

export interface BattleLogRating {
  elo?: number;
  oldelo?: number;
  se?: number;
  gxe?: number;
  games?: number;
}

// Upstream Pokémon Showdown `.log.json` schema (`sim/battle.ts#sendUpdates` +
// `server/room-battle.ts#logBattle`), with omniscient `log` (including `|ai|` lines), full
// `p1team`/`p2team`, `seed`, and `inputLog` for deterministic replayability.
export interface BattleLogJson {
  winner: string;
  seed: string;
  turns: number;
  p1: string;
  p2: string;
  p1team: unknown[];
  p2team: unknown[];
  score: [number, number];
  inputLog?: string[];
  log: string[];
  p1rating: BattleLogRating | null;
  p2rating: BattleLogRating | null;
  endType: BattleEndType;
  timestamp: string;
  roomid: string;
  format: string;
  endReason?: string;
  simVersion?: string;
}

export interface BuildBattleLogJsonInput {
  roomid: string;
  format: string;
  seed: string;
  p1: string;
  p2: string;
  winner: string;
  turns: number;
  p1team: unknown[];
  p2team: unknown[];
  score: [number, number];
  log: readonly string[];
  inputLog?: readonly string[];
  p1rating?: BattleLogRating;
  p2rating?: BattleLogRating;
  endReason?: string;
  endType?: BattleEndType;
  timestamp?: string | Date | number;
  simVersion?: string;
}

export function mapEndReasonToEndType(endReason: string | undefined): BattleEndType {
  if (!endReason || endReason === 'win' || endReason === 'tie' || endReason === 'normal') {
    return 'normal';
  }
  if (
    endReason === 'forfeit' ||
    endReason === 'timeout' ||
    endReason === 'crash' ||
    endReason === 'oom' ||
    endReason === 'invalid-choice'
  ) {
    return 'forfeit';
  }
  return 'forced';
}

export function rewriteInputLogPlayerNames(
  inputLog: readonly string[],
  p1Name: string,
  p2Name: string
): string[] {
  return inputLog.map(line => {
    if (line.startsWith('>player p1 ')) {
      try {
        const spec = JSON.parse(line.slice('>player p1 '.length)) as Record<string, unknown>;
        spec.name = p1Name;
        return `>player p1 ${JSON.stringify(spec)}`;
      } catch {
        return line;
      }
    }
    if (line.startsWith('>player p2 ')) {
      try {
        const spec = JSON.parse(line.slice('>player p2 '.length)) as Record<string, unknown>;
        spec.name = p2Name;
        return `>player p2 ${JSON.stringify(spec)}`;
      } catch {
        return line;
      }
    }
    return line;
  });
}

export function computeBattleScoreFromLog(
  lines: readonly string[],
  p1TeamSize: number,
  p2TeamSize: number
): [number, number] {
  let p1Cap = Math.max(0, p1TeamSize);
  let p2Cap = Math.max(0, p2TeamSize);
  if (p1Cap === 0 || p2Cap === 0) {
    for (const line of lines) {
      if (p1Cap === 0 && line.startsWith('|teamsize|p1|')) {
        const n = parseInt(line.slice('|teamsize|p1|'.length), 10);
        if (Number.isInteger(n) && n > 0) p1Cap = n;
      } else if (p2Cap === 0 && line.startsWith('|teamsize|p2|')) {
        const n = parseInt(line.slice('|teamsize|p2|'.length), 10);
        if (Number.isInteger(n) && n > 0) p2Cap = n;
      }
      if (p1Cap > 0 && p2Cap > 0) break;
    }
  }
  let p1Left = p1Cap;
  let p2Left = p2Cap;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (line.startsWith('|split|')) {
      // Omniscient logs encode secret + public variants as `|split|pN`, secretLine, publicLine.
      // Inspect only the secret line and skip the duplicate public line so effects like Revival
      // Blessing (`|-heal|...|[from] move: Revival Blessing`) are not counted twice.
      line = lines[i + 1] ?? '';
      i += 2;
    }
    if (line.startsWith('|faint|p1')) {
      p1Left = Math.max(0, p1Left - 1);
    } else if (line.startsWith('|faint|p2')) {
      p2Left = Math.max(0, p2Left - 1);
    } else if (line.includes('|[from] move: Revival Blessing')) {
      if (line.startsWith('|-heal|p1')) {
        p1Left = Math.min(p1Cap, p1Left + 1);
      } else if (line.startsWith('|-heal|p2')) {
        p2Left = Math.min(p2Cap, p2Left + 1);
      }
    }
  }
  return [p1Left, p2Left];
}

export function buildBattleLogJson(input: BuildBattleLogJsonInput): BattleLogJson {
  const ts = input.timestamp instanceof Date
    ? input.timestamp.toString()
    : typeof input.timestamp === 'number'
      ? new Date(input.timestamp).toString()
      : input.timestamp ?? new Date().toString();
  const endType = input.endType ?? mapEndReasonToEndType(input.endReason);
  const out: BattleLogJson = {
    winner: input.winner,
    seed: input.seed,
    turns: input.turns,
    p1: input.p1,
    p2: input.p2,
    p1team: input.p1team,
    p2team: input.p2team,
    score: input.score,
    ...(input.inputLog !== undefined ? {inputLog: [...input.inputLog]} : {}),
    log: [...input.log],
    p1rating: input.p1rating ?? null,
    p2rating: input.p2rating ?? null,
    endType,
    timestamp: ts,
    roomid: input.roomid,
    format: input.format,
    ...(input.endReason ? {endReason: input.endReason} : {}),
    ...(input.simVersion ? {simVersion: input.simVersion} : {}),
  };
  return out;
}

export function serializeBattleLogJson(log: BattleLogJson): string {
  return `${JSON.stringify(log)}\n`;
}

export interface ParsedBattleLog {
  lines: string[];
  format?: string;
  p1team?: unknown[];
  p2team?: unknown[];
}

export function extractBattleLogPayload(rawContent: string): ParsedBattleLog {
  const parsed = JSON.parse(rawContent) as {
    log?: unknown;
    format?: unknown;
    p1team?: unknown;
    p2team?: unknown;
  };
  return {
    lines: Array.isArray(parsed.log) ? parsed.log.map(line => String(line)) : [],
    ...(typeof parsed.format === 'string' && parsed.format ? {format: parsed.format} : {}),
    ...(Array.isArray(parsed.p1team) && parsed.p1team.length > 0 ? {p1team: parsed.p1team} : {}),
    ...(Array.isArray(parsed.p2team) && parsed.p2team.length > 0 ? {p2team: parsed.p2team} : {}),
  };
}

export function extractBattleLogLines(rawContent: string): string[] {
  return extractBattleLogPayload(rawContent).lines;
}
