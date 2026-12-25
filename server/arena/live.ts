import type * as db from '../../db';
import {extractPerspectiveLogs} from '../protocol';
import * as teams from '../teams';

import {
  BroadcastTable,
  LiveBroadcast,
  LiveGameSummary,
  LiveGameSummarySide,
  LiveMatch,
  LiveMatchInput,
  LiveSlot,
  LiveViewerInput,
  LiveViewerState,
  MAX_TABLE_LINES,
  PokemonColor,
  PokemonHealth,
  WinHistoryPoint,
} from './types';

const VALID_POKEMON_COLORS = new Set<db.PokemonColor>(['green', 'yellow', 'red', 'fainted']);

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
  game: number,
  matchP1Name: string,
  matchP2Name: string,
  explicitSwapped?: boolean,
  bestOf?: number
): boolean {
  if (explicitSwapped !== undefined) return explicitSwapped;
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
  return bestOf === undefined && game === 2;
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

export function sanitizeLiveTeam<T extends {team?: string; teamAuthor?: string}>(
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

interface LivePrivacySlotState {
  ramOffset: number;
  lastRawInitMillis?: number;
  lastJitteredInitMillis?: number;
  lastRawTeamPreviewMillis?: number;
  lastJitteredTeamPreviewMillis?: number;
  lastRawTurnMillis?: number;
  lastJitteredTurnMillis?: number;
  lastRawMeanMillis?: number;
  lastJitteredMeanMillis?: number;
  lastRawGpuPercent?: number;
  lastJitteredGpuPercent?: number;
}

export interface LivePrivacyState {
  key: string;
  p1: LivePrivacySlotState;
  p2: LivePrivacySlotState;
  // Keyed by `${turn}:${slot}` so each committed win% is jittered once and cannot be averaged
  // across subsequent heartbeats of the same game.
  winByTurnSlot: Map<string, number>;
  // Shared across games of a match (keyed by 0-based completed game index) so repeated heartbeats
  // and Game 2 -> Game 3 transitions never redraw jitter for a completed game's summary.
  summariesByIndex: Map<number, LiveGameSummary>;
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
  game: number,
  random: () => number,
  summariesByIndex = new Map<number, LiveGameSummary>()
): LivePrivacyState {
  return {
    key: `${matchId}:${game}`,
    p1: {ramOffset: random() * LIVE_RAM_STEP_MIB},
    p2: {ramOffset: random() * LIVE_RAM_STEP_MIB},
    winByTurnSlot: new Map(),
    summariesByIndex,
  };
}

function projectPublicLiveSlot(slotData: LiveSlot): LiveSlot {
  return {
    slug: slotData.slug,
    name: slotData.name,
    version: slotData.version,
    bankSeconds: slotData.bankSeconds,
    ...(slotData.initMillis !== undefined ? {initMillis: slotData.initMillis} : {}),
    ...(slotData.teamPreviewMillis !== undefined
      ? {teamPreviewMillis: slotData.teamPreviewMillis}
      : {}),
    lastTurnMillis: slotData.lastTurnMillis,
    meanTurnMillis: slotData.meanTurnMillis,
    ram: slotData.ram,
    ...(slotData.cpuCores !== undefined ? {cpuCores: slotData.cpuCores} : {}),
    ...(slotData.gpuPercent !== undefined ? {gpuPercent: slotData.gpuPercent} : {}),
    ...(slotData.team !== undefined ? {team: slotData.team} : {}),
    ...(slotData.teamAuthor !== undefined ? {teamAuthor: slotData.teamAuthor} : {}),
    ...(slotData.pokemon !== undefined ? {pokemon: slotData.pokemon} : {}),
    ...(slotData.info !== undefined ? {info: slotData.info} : {}),
  };
}

function projectPublicSummarySide(side: LiveGameSummarySide): LiveGameSummarySide {
  return {
    bankSeconds: side.bankSeconds,
    ...(side.initMillis !== undefined ? {initMillis: side.initMillis} : {}),
    ...(side.teamPreviewMillis !== undefined ? {teamPreviewMillis: side.teamPreviewMillis} : {}),
    meanTurnMillis: side.meanTurnMillis,
    ram: side.ram,
    ...(side.cpuCores !== undefined ? {cpuCores: side.cpuCores} : {}),
    ...(side.gpuPercent !== undefined ? {gpuPercent: side.gpuPercent} : {}),
    ...(side.team !== undefined ? {team: side.team} : {}),
    ...(side.teamAuthor !== undefined ? {teamAuthor: side.teamAuthor} : {}),
    ...(side.pokemon !== undefined ? {pokemon: side.pokemon} : {}),
  };
}

// Projects raw `@pkmn/sim` party telemetry into anti-scouting `{percent, color}` health pips,
// redacts `pools` team hashes while ladders are open (keeping only `'P1'`/`'P2'` provenance),
// and strips spectator log lines on private ladders so private/harvested sets stay hidden.
// On private ladders (`harvested` and open `pools` / `byot`), live per-turn telemetry
// (`initMillis`, `teamPreviewMillis`, `lastTurnMillis`, `meanTurnMillis`, `ram`, `cpuCores`,
// `gpuPercent`), completed game `summaries`, and committed `win%` are rounded/jittered once per
// value via explicit field allowlists to shrink covert exfiltration channels while leaving
// `random` ladders, closed (`settling`) `pools` / `byot` ladders, tournaments, and post-game
// records exact.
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
  const rawViewer = input.viewer;
  const rawSummaries = input.summaries;
  const rawWinHistory = input.winHistory;
  const revealTeams = opts.revealTeams ?? (allowViewer && !input.coarseTelemetry);
  let p1: LiveSlot = sanitizeLiveTeam(
    projectPublicLiveSlot(input.p1),
    revealTeams,
    input.p1.name,
    input.p2.name,
    authorsByHash
  );
  let p2: LiveSlot = sanitizeLiveTeam(
    projectPublicLiveSlot(input.p2),
    revealTeams,
    input.p1.name,
    input.p2.name,
    authorsByHash
  );
  if (p1.pokemon || p2.pokemon) {
    const projected = extractBattlePokemonHealth({
      format: input.format,
      p1Pokemon: p1.pokemon,
      p2Pokemon: p2.pokemon,
    });
    if (p1.pokemon) p1 = {...p1, pokemon: projected.p1};
    if (p2.pokemon) p2 = {...p2, pokemon: projected.p2};
  }

  let summaries: LiveGameSummary[] | undefined;
  if (rawSummaries && rawSummaries.length > 0) {
    summaries = rawSummaries.map(rawSummary => {
      const sumViewer = rawSummary.viewer;
      let sumP1 = rawSummary.p1
        ? sanitizeLiveTeam(
          projectPublicSummarySide(rawSummary.p1),
          revealTeams,
          input.p1.name,
          input.p2.name,
          authorsByHash
        )
        : undefined;
      let sumP2 = rawSummary.p2
        ? sanitizeLiveTeam(
          projectPublicSummarySide(rawSummary.p2),
          revealTeams,
          input.p1.name,
          input.p2.name,
          authorsByHash
        )
        : undefined;
      if (sumViewer) {
        const sumHealth = extractBattlePokemonHealth({
          lines: sumViewer.lines ?? [],
          format: input.format,
          p1Pokemon: sumViewer.p1?.pokemon,
          p2Pokemon: sumViewer.p2?.pokemon,
          finished: true,
        });
        if (sumP1 && !sumP1.pokemon && sumHealth.p1.length > 0) {
          sumP1 = {...sumP1, pokemon: sumHealth.p1};
        }
        if (sumP2 && !sumP2.pokemon && sumHealth.p2.length > 0) {
          sumP2 = {...sumP2, pokemon: sumHealth.p2};
        }
      } else if (sumP1?.pokemon || sumP2?.pokemon) {
        const projected = extractBattlePokemonHealth({
          format: input.format,
          p1Pokemon: sumP1?.pokemon,
          p2Pokemon: sumP2?.pokemon,
          finished: true,
        });
        if (sumP1?.pokemon) sumP1 = {...sumP1, pokemon: projected.p1};
        if (sumP2?.pokemon) sumP2 = {...sumP2, pokemon: projected.p2};
      }
      return {
        ...(rawSummary.winnerSlot !== undefined ? {winnerSlot: rawSummary.winnerSlot} : {}),
        turns: rawSummary.turns,
        ...(rawSummary.endReason !== undefined ? {endReason: rawSummary.endReason} : {}),
        ...(sumP1 !== undefined ? {p1: sumP1} : {}),
        ...(sumP2 !== undefined ? {p2: sumP2} : {}),
      };
    });
  }

  let viewer: LiveViewerState | undefined;
  if (rawViewer) {
    const lines = rawViewer.lines?.slice(-MAX_TABLE_LINES) ?? [];
    const health = extractBattlePokemonHealth({
      lines,
      format: input.format,
      p1Pokemon: rawViewer.p1?.pokemon,
      p2Pokemon: rawViewer.p2?.pokemon,
    });
    const swapped = isViewerSeatSwapped(
      lines, input.game, p1.name, p2.name, input.swapped, input.bestOf
    );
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
    const state = privacyState ?? createLivePrivacyState(input.matchId, input.game, random);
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
      // Only resample a metric when its raw value actually changes so unchanged slots never leak
      // extra noise draws across heartbeats or turn transitions.
      let initMillis: number | undefined;
      if (slotData.initMillis !== undefined) {
        if (
          slotState.lastJitteredInitMillis === undefined ||
          slotState.lastRawInitMillis !== slotData.initMillis
        ) {
          initMillis = jitterLiveTurnMillis(slotData.initMillis, 0, random);
          slotState.lastRawInitMillis = slotData.initMillis;
          slotState.lastJitteredInitMillis = initMillis;
        } else {
          initMillis = slotState.lastJitteredInitMillis;
        }
      }

      let teamPreviewMillis: number | undefined;
      if (slotData.teamPreviewMillis !== undefined) {
        if (
          slotState.lastJitteredTeamPreviewMillis === undefined ||
          slotState.lastRawTeamPreviewMillis !== slotData.teamPreviewMillis
        ) {
          teamPreviewMillis = jitterLiveTurnMillis(
            slotData.teamPreviewMillis,
            input.turnBudgetSeconds,
            random
          );
          slotState.lastRawTeamPreviewMillis = slotData.teamPreviewMillis;
          slotState.lastJitteredTeamPreviewMillis = teamPreviewMillis;
        } else {
          teamPreviewMillis = slotState.lastJitteredTeamPreviewMillis;
        }
      }

      let lastTurnMillis: number;
      if (
        slotState.lastJitteredTurnMillis === undefined ||
        slotState.lastRawTurnMillis !== slotData.lastTurnMillis
      ) {
        lastTurnMillis = jitterLiveTurnMillis(
          slotData.lastTurnMillis,
          input.turnBudgetSeconds,
          random
        );
        slotState.lastRawTurnMillis = slotData.lastTurnMillis;
        slotState.lastJitteredTurnMillis = lastTurnMillis;
      } else {
        lastTurnMillis = slotState.lastJitteredTurnMillis;
      }

      let meanTurnMillis: number;
      if (
        slotState.lastJitteredMeanMillis === undefined ||
        slotState.lastRawMeanMillis !== slotData.meanTurnMillis
      ) {
        meanTurnMillis = jitterLiveTurnMillis(
          slotData.meanTurnMillis,
          input.turnBudgetSeconds,
          random
        );
        slotState.lastRawMeanMillis = slotData.meanTurnMillis;
        slotState.lastJitteredMeanMillis = meanTurnMillis;
      } else {
        meanTurnMillis = slotState.lastJitteredMeanMillis;
      }

      let gpuPercent: number | undefined;
      if (slotData.gpuPercent !== undefined) {
        if (
          slotState.lastJitteredGpuPercent === undefined ||
          slotState.lastRawGpuPercent !== slotData.gpuPercent
        ) {
          gpuPercent = jitterLiveGpuPercent(slotData.gpuPercent, random);
          slotState.lastRawGpuPercent = slotData.gpuPercent;
          slotState.lastJitteredGpuPercent = gpuPercent;
        } else {
          gpuPercent = slotState.lastJitteredGpuPercent;
        }
      }

      const ram = quantizeLivePeakRam(slotData.ram, slotState.ramOffset);
      const cpuCores = roundLiveCpuCores(slotData.cpuCores);
      const win = latestHistoryWin ?? (
        slotData.info?.win !== undefined
          ? getOrJitterWin(state.winByTurnSlot, input.turn, side, slotData.info.win, random)
          : undefined
      );
      return {
        slug: slotData.slug,
        name: slotData.name,
        version: slotData.version,
        bankSeconds: slotData.bankSeconds,
        ...(initMillis !== undefined ? {initMillis} : {}),
        ...(teamPreviewMillis !== undefined ? {teamPreviewMillis} : {}),
        lastTurnMillis,
        meanTurnMillis,
        ram,
        ...(cpuCores !== undefined ? {cpuCores} : {}),
        ...(gpuPercent !== undefined ? {gpuPercent} : {}),
        ...(slotData.team !== undefined ? {team: slotData.team} : {}),
        ...(slotData.teamAuthor !== undefined ? {teamAuthor: slotData.teamAuthor} : {}),
        ...(slotData.pokemon !== undefined ? {pokemon: slotData.pokemon} : {}),
        ...(win !== undefined ? {info: {win}} : {}),
      };
    };

    const sanitizeSummarySide = (
      side: 'p1' | 'p2',
      rawSide: LiveGameSummarySide
    ): LiveGameSummarySide => {
      const initMillis = rawSide.initMillis !== undefined
        ? jitterLiveTurnMillis(rawSide.initMillis, 0, random)
        : undefined;
      const teamPreviewMillis = rawSide.teamPreviewMillis !== undefined
        ? jitterLiveTurnMillis(rawSide.teamPreviewMillis, input.turnBudgetSeconds, random)
        : undefined;
      const meanTurnMillis = jitterLiveTurnMillis(
        rawSide.meanTurnMillis,
        input.turnBudgetSeconds,
        random
      );
      const ram = quantizeLivePeakRam(rawSide.ram, state[side].ramOffset);
      const cpuCores = roundLiveCpuCores(rawSide.cpuCores);
      const gpuPercent = jitterLiveGpuPercent(rawSide.gpuPercent, random);
      return {
        bankSeconds: rawSide.bankSeconds,
        ...(initMillis !== undefined ? {initMillis} : {}),
        ...(teamPreviewMillis !== undefined ? {teamPreviewMillis} : {}),
        meanTurnMillis,
        ram,
        ...(cpuCores !== undefined ? {cpuCores} : {}),
        ...(gpuPercent !== undefined ? {gpuPercent} : {}),
        ...(rawSide.team !== undefined ? {team: rawSide.team} : {}),
        ...(rawSide.teamAuthor !== undefined ? {teamAuthor: rawSide.teamAuthor} : {}),
        ...(rawSide.pokemon !== undefined ? {pokemon: rawSide.pokemon} : {}),
      };
    };

    p1 = sanitizeSlotTelemetry('p1', p1, latestP1Win);
    p2 = sanitizeSlotTelemetry('p2', p2, latestP2Win);
    if (summaries) {
      summaries = summaries.map((summary, idx) => {
        const cached = state.summariesByIndex.get(idx);
        if (cached) return cached;
        const sanitized: LiveGameSummary = {
          ...(summary.winnerSlot !== undefined ? {winnerSlot: summary.winnerSlot} : {}),
          turns: summary.turns,
          ...(summary.endReason !== undefined ? {endReason: summary.endReason} : {}),
          ...(summary.p1 !== undefined ? {p1: sanitizeSummarySide('p1', summary.p1)} : {}),
          ...(summary.p2 !== undefined ? {p2: sanitizeSummarySide('p2', summary.p2)} : {}),
        };
        state.summariesByIndex.set(idx, sanitized);
        return sanitized;
      });
    }
  }

  return {
    heartbeatSeq: input.heartbeatSeq,
    matchId: input.matchId,
    ladderId: input.ladderId,
    ...(slot ?? input.slot ? {slot: slot ?? input.slot} : {}),
    format: input.format,
    game: input.game,
    ...(input.bestOf !== undefined ? {bestOf: input.bestOf} : {}),
    ...(input.swapped !== undefined ? {swapped: input.swapped} : {}),
    ...(input.phase !== undefined ? {phase: input.phase} : {}),
    turn: input.turn,
    ...(input.activeSlot !== undefined ? {activeSlot: input.activeSlot} : {}),
    ...(input.startedAt !== undefined ? {startedAt: input.startedAt} : {}),
    turnStartedAt: input.turnStartedAt,
    turnBudgetSeconds: input.turnBudgetSeconds,
    incrementSeconds: input.incrementSeconds,
    ...(!allowViewer || input.coarseTelemetry ? {coarseTelemetry: true} : {}),
    ...(summaries !== undefined && summaries.length > 0 ? {summaries} : {}),
    p1,
    p2,
    ...(viewer !== undefined ? {viewer} : {}),
    ...(winHistory !== undefined ? {winHistory} : {}),
    ...(input.pick !== undefined ? {pick: input.pick} : {}),
  };
}

// Registers the outbound-only Arena worker control-plane endpoints (/api/arena/*) and live
// spectator SSE / JSON feeds (/api/live.json, /api/battles/stream, /api/tournaments/:id/stream).
// The Mac Mini Arena host initiates all connections to the Linode web server authenticated by
// Bearer $ARENA_SECRET, so the public VPS holds zero inbound credentials to the execution host.
