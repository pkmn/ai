import {Team} from '@pkmn/sets';

import type * as db from '../db';
import * as build from '../static/build';
import * as util from '../static/util';
import {getDex} from '../teams';

import * as arena from './arena';
import * as ratings from './ratings';
import {normalizeCanonicalPacked, parsePoolTeamLabel} from './teams';

export interface AgentLink {
  resolve: (slug: string, name: string) => string | undefined;
}

export interface LadderThroughputDay {
  daySec: number;
  byLadder: Record<string, {matches: number; wallSeconds: number}>;
}

export interface EndReasonCount {
  reason: string;
  label: string;
  count: number;
  percent: number;
}

export interface LadderSummary {
  id: string;
  slot: db.LadderSlot;
  name: string;
  format: string;
  teamMode: db.TeamMode;
  status: db.LadderStatus;
  href: string;
  matches: number;
  matches24h: number;
  avgPerDay7d: number;
  avgPerDayAll: number;
  avgMatchSeconds: number;
  medianMatchSeconds: number;
  p95MatchSeconds: number;
  avgTurns: number;
  decisivePercent: number;
  wallSeconds: number;
  arenaSharePercent: number;
  cleanPercent: number;
  p1SlotWinPercent?: number;
  upsetRatePercent?: number;
  biggestUpset?: {
    matchId: string;
    winner: string;
    loser: string;
    eloDiff: number;
  };
}

export interface AgentComputeRow {
  agentId: number;
  slug: string;
  name: string;
  version: string;
  href?: string;
  elo?: number;
  eloCi?: number;
  matches: number;
  wallSeconds: number;
  sharePercent: number;
  thinkSeconds: number;
  thinkPercent: number;
  initMillis: number;
  teamPreviewMillis?: number;
  meanTurnMillis: number;
  avgTurns: number;
  decisivePercent: number;
  brier?: number;
  cleanPercent: number;
}

export interface FamiliarityBucket {
  matches: number;
  sharePercent: number;
  wins: number;
  ties: number;
  losses: number;
  scorePercent?: number;
}

export interface FamiliarityRow {
  agentId: number;
  slug: string;
  name: string;
  version: string;
  href?: string;
  matches: number;
  own: FamiliarityBucket;
  opp: FamiliarityBucket;
  unknown: FamiliarityBucket;
  pilotOwnPercent?: number;
  faceOwnPercent?: number;
  edgeDelta?: number;
}

export interface IndividualTeamStats {
  teamIndex: number;
  species: string[];
  games: number;
  neutralPercent?: number;
  sweepsWon: number;
  sweepsLost: number;
}

export interface PoolStrengthRow {
  agentId: number;
  slug: string;
  name: string;
  href?: string;
  games: number;
  neutralGames: number;
  neutralPercent?: number;
  skillAdjDelta?: number;
  sweepsWon: number;
  sweepsLost: number;
  authorGames: number;
  authorPercent?: number;
  allGamesPercent?: number;
  teams?: IndividualTeamStats[];
}

export interface LadderData {
  ladderId: string;
  slot: db.LadderSlot;
  name: string;
  teamMode: db.TeamMode;
  summary: LadderSummary;
  agents: AgentComputeRow[];
  familiarity?: FamiliarityRow[];
  poolStrength?: PoolStrengthRow[];
  expectedOwnPercent?: number;
  poolsPublic: boolean;
}

export interface ArenaData {
  generatedAt: number;
  totalMatches: number;
  totalGames: number;
  totalTurns: number;
  matches24h: number;
  avgPerDay7d: number;
  avgPerDayAll: number;
  avgMatchSeconds: number;
  medianMatchSeconds: number;
  p95MatchSeconds: number;
  totalWallSeconds: number;
  runnerActivePercent7d: number;
  runnerActiveHours7d: number;
  runnerWindowHours7d: number;
  cleanPercent: number;
  ladders: LadderSummary[];
  daily: LadderThroughputDay[];
  endings: EndReasonCount[];
  agentsByScope: Record<string, AgentComputeRow[]>;
}

export interface AgentLadderMetrics {
  matches: number;
  wallSeconds: number;
  ladderSharePercent: number;
  thinkSeconds: number;
  thinkPercent: number;
  avgMatchSeconds: number;
  avgTurns: number;
  decisivePercent: number;
  brier?: number;
  cleanPercent: number;
  familiarity?: FamiliarityRow;
  poolStrength?: PoolStrengthRow;
  poolRank?: number;
  poolTotal?: number;
  expectedOwnPercent?: number;
}

const DAY_SECONDS = 86400;
const CLEAN_REASONS = new Set(['win', 'turn-limit', 'tie']);
const LADDER_COLORS: Record<string, string> = {
  rby: 'var(--orb-red)',
  adv: 'var(--orb-yellow)',
  sv: 'var(--hl-string)',
  rand: 'var(--hl-symbol)',
  vgc: 'var(--hl-keyword)',
};
const FALLBACK_COLORS = [
  'var(--orb-red)',
  'var(--orb-yellow)',
  'var(--hl-string)',
  'var(--hl-symbol)',
  'var(--hl-keyword)',
  'var(--hl-literal)',
  'var(--chart-7)',
  'var(--chart-8)',
];
const ENDING_META: ReadonlyArray<{reason: string; label: string; color: string}> = [
  {reason: 'win', label: 'Win', color: 'var(--hl-string)'},
  {reason: 'turn-limit', label: 'Turn Limit', color: 'var(--hl-symbol)'},
  {reason: 'tie', label: 'Tie', color: 'var(--hl-keyword)'},
  {reason: 'timeout', label: 'Timeout', color: 'var(--orb-yellow)'},
  {reason: 'crash', label: 'Crash', color: 'var(--orb-red)'},
  {reason: 'oom', label: 'OOM', color: 'var(--chart-7)'},
  {reason: 'invalid-choice', label: 'Invalid Choice', color: 'var(--ai-p2)'},
];

export function ladderColor(slot: string, index = 0): string {
  return LADDER_COLORS[slot] ?? FALLBACK_COLORS[index % FALLBACK_COLORS.length];
}

export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return rem > 0 ? `${m}m ${String(rem).padStart(2, '0')}s` : `${m}m`;
}

export function formatHours(seconds: number): string {
  const h = seconds / 3600;
  if (h < 0.05) return `${Math.max(0, Math.round(seconds / 60))}m`;
  if (h < 10) return `${h.toFixed(1)}h`;
  return `${Math.round(h).toLocaleString('en-US')}h`;
}

function formatPct(value: number | undefined, digits = 1): string {
  return value === undefined ? '—' : `${value.toFixed(digits)}%`;
}

function formatSignedPct(value: number | undefined, digits = 1): string {
  if (value === undefined) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(digits)}%`;
}

function quantile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return sorted[idx];
}

function matchScoreForP1(cat: ratings.MatchCategory): number {
  switch (cat) {
    case 'WW': return 1;
    case 'WT':
    case 'TW': return 0.75;
    case 'WL':
    case 'LW':
    case 'TT': return 0.5;
    case 'TL':
    case 'LT': return 0.25;
    case 'LL': return 0;
  }
}

function outcomeScore(o: ratings.GameOutcome): number {
  return o === 'W' ? 1 : o === 'T' ? 0.5 : 0;
}

function eloExpected(aElo: number, bElo: number): number {
  return 1 / (1 + Math.pow(10, (bElo - aElo) / 400));
}

function gameBrier(
  history: readonly db.WinHistoryPoint[] | undefined,
  side: 'p1' | 'p2',
  actual: number
): number | undefined {
  if (!history || history.length === 0) return undefined;
  let sum = 0;
  let count = 0;
  for (const pt of history) {
    const prob = side === 'p1' ? pt.p1 : pt.p2;
    if (prob === undefined || !Number.isFinite(prob)) continue;
    const diff = prob - actual;
    sum += diff * diff;
    count++;
  }
  return count > 0 ? sum / count : undefined;
}

function normalizeEndReason(raw: string): string {
  const norm = raw.trim().toLowerCase();
  if (norm === 'normal' || norm === 'win') return 'win';
  if (norm === 'turn-limit' || /^tie-\d+-turns$/.test(norm)) return 'turn-limit';
  return norm;
}

function computeEndings(matches: readonly db.MatchMetricRow[]): {
  endings: EndReasonCount[];
  cleanPercent: number;
} {
  const counts = new Map<string, number>();
  let totalGames = 0;
  let cleanGames = 0;
  for (const m of matches) {
    for (const rawReason of [m.game1EndReason, m.game2EndReason]) {
      const reason = normalizeEndReason(rawReason);
      totalGames++;
      if (CLEAN_REASONS.has(reason)) cleanGames++;
      counts.set(reason, (counts.get(reason) ?? 0) + 1);
    }
  }
  const endings: EndReasonCount[] = [];
  for (const meta of ENDING_META) {
    const count = counts.get(meta.reason) ?? 0;
    if (count > 0) {
      endings.push({
        reason: meta.reason,
        label: meta.label,
        count,
        percent: totalGames > 0 ? (count / totalGames) * 100 : 0,
      });
      counts.delete(meta.reason);
    }
  }
  let otherCount = 0;
  for (const c of counts.values()) otherCount += c;
  if (otherCount > 0) {
    endings.push({
      reason: 'other',
      label: 'Other',
      count: otherCount,
      percent: totalGames > 0 ? (otherCount / totalGames) * 100 : 0,
    });
  }
  return {
    endings,
    cleanPercent: totalGames > 0 ? (cleanGames / totalGames) * 100 : 100,
  };
}

interface AgentAccum {
  agentId: number;
  slug: string;
  name: string;
  version: string;
  elo?: number;
  eloSe?: number;
  matches: number;
  wallSeconds: number;
  thinkSeconds: number;
  turnsSum: number;
  splits: number;
  brierSum: number;
  brierGames: number;
  cleanGames: number;
  totalGames: number;
  initSum: number;
  previewSum: number;
  previewMatches: number;
  turnMillisSum: number;
  latestCompletedAt: number;
}

function aggregateAgents(
  matches: readonly db.MatchMetricRow[],
  entriesByVersion: ReadonlyMap<number, db.LeaderboardEntryView>,
  links: AgentLink,
  totalScopeWallSeconds: number,
  filterVersionId?: number
): AgentComputeRow[] {
  const byAgent = new Map<number, AgentAccum>();
  const getAcc = (
    agentId: number,
    slug: string,
    name: string,
    version: string,
    versionId: number,
    completedAt: number
  ): AgentAccum => {
    let acc = byAgent.get(agentId);
    const entry = entriesByVersion.get(versionId);
    if (!acc) {
      acc = {
        agentId,
        slug,
        name,
        version,
        elo: entry?.elo,
        eloSe: entry?.se,
        matches: 0,
        wallSeconds: 0,
        thinkSeconds: 0,
        turnsSum: 0,
        splits: 0,
        brierSum: 0,
        brierGames: 0,
        cleanGames: 0,
        totalGames: 0,
        initSum: 0,
        previewSum: 0,
        previewMatches: 0,
        turnMillisSum: 0,
        latestCompletedAt: completedAt,
      };
      byAgent.set(agentId, acc);
    } else if (completedAt >= acc.latestCompletedAt) {
      acc.version = version;
      acc.latestCompletedAt = completedAt;
      if (entry) {
        acc.elo = entry.elo;
        acc.eloSe = entry.se;
      }
    }
    return acc;
  };

  for (const m of matches) {
    const sides: Array<{
      side: 'p1' | 'p2';
      agentId: number;
      versionId: number;
      slug: string;
      name: string;
      version: string;
      initMillis: number;
      teamPreviewMillis?: number;
      meanTurnMillis: number;
      thinkSeconds: number;
      g1Outcome: ratings.GameOutcome;
      g2Outcome: ratings.GameOutcome;
    }> = [
      {
        side: 'p1',
        agentId: m.p1AgentId,
        versionId: m.p1VersionId,
        slug: m.p1Slug,
        name: m.p1Name,
        version: m.p1Version,
        initMillis: m.p1InitMillis,
        teamPreviewMillis: m.p1TeamPreviewMillis,
        meanTurnMillis: m.p1MeanTurnMillis,
        thinkSeconds: m.p1ThinkSeconds,
        g1Outcome: m.game1Outcome,
        g2Outcome: m.game2Outcome,
      },
      {
        side: 'p2',
        agentId: m.p2AgentId,
        versionId: m.p2VersionId,
        slug: m.p2Slug,
        name: m.p2Name,
        version: m.p2Version,
        initMillis: m.p2InitMillis,
        teamPreviewMillis: m.p2TeamPreviewMillis,
        meanTurnMillis: m.p2MeanTurnMillis,
        thinkSeconds: m.p2ThinkSeconds,
        g1Outcome: m.game1Outcome === 'W' ? 'L' : m.game1Outcome === 'L' ? 'W' : 'T',
        g2Outcome: m.game2Outcome === 'W' ? 'L' : m.game2Outcome === 'L' ? 'W' : 'T',
      },
    ];
    for (const s of sides) {
      if (filterVersionId !== undefined && s.versionId !== filterVersionId) continue;
      const acc = getAcc(s.agentId, s.slug, s.name, s.version, s.versionId, m.completedAt);
      acc.matches++;
      acc.wallSeconds += m.wallSeconds;
      acc.thinkSeconds += s.thinkSeconds;
      acc.initSum += s.initMillis;
      if (s.teamPreviewMillis !== undefined) {
        acc.previewSum += s.teamPreviewMillis;
        acc.previewMatches++;
      }
      acc.turnMillisSum += s.meanTurnMillis;
      acc.turnsSum += (m.game1Turns + m.game2Turns) / 2;
      if (m.category === 'WL' || m.category === 'LW' || m.category === 'TT') acc.splits++;

      const g1Clean = CLEAN_REASONS.has(normalizeEndReason(m.game1EndReason)) ||
        s.g1Outcome !== 'L';
      const g2Clean = CLEAN_REASONS.has(normalizeEndReason(m.game2EndReason)) ||
        s.g2Outcome !== 'L';
      acc.totalGames += 2;
      if (g1Clean) acc.cleanGames++;
      if (g2Clean) acc.cleanGames++;

      const b1 = gameBrier(m.game1WinHistory, s.side, outcomeScore(s.g1Outcome));
      if (b1 !== undefined) {
        acc.brierSum += b1;
        acc.brierGames++;
      }
      const b2 = gameBrier(m.game2WinHistory, s.side, outcomeScore(s.g2Outcome));
      if (b2 !== undefined) {
        acc.brierSum += b2;
        acc.brierGames++;
      }
    }
  }

  // Prefer the champion entry's Elo when available across versions.
  const championByAgent = new Map<number, db.LeaderboardEntryView>();
  for (const e of entriesByVersion.values()) {
    if (e.role === 'champion') {
      const prev = championByAgent.get(e.agentId);
      if (!prev || e.lcb > prev.lcb) championByAgent.set(e.agentId, e);
    }
  }

  const denom = totalScopeWallSeconds * 2;
  const rows: AgentComputeRow[] = [];
  for (const acc of byAgent.values()) {
    const champ = filterVersionId === undefined ? championByAgent.get(acc.agentId) : undefined;
    const elo = champ?.elo ?? acc.elo;
    const eloSe = champ?.se ?? acc.eloSe;
    const initMillis = acc.matches > 0 ? acc.initSum / acc.matches : 0;
    const teamPreviewMillis = acc.previewMatches > 0
      ? acc.previewSum / acc.previewMatches
      : undefined;
    const meanTurnMillis = acc.matches > 0 ? acc.turnMillisSum / acc.matches : 0;
    rows.push({
      agentId: acc.agentId,
      slug: acc.slug,
      name: acc.name,
      version: champ?.version ?? acc.version,
      href: links.resolve(acc.slug, acc.name),
      ...(elo !== undefined ? {elo: Math.round(elo)} : {}),
      ...(eloSe !== undefined ? {eloCi: Math.round(1.96 * eloSe)} : {}),
      matches: acc.matches,
      wallSeconds: acc.wallSeconds,
      sharePercent: denom > 0 ? (acc.wallSeconds / denom) * 100 : 0,
      thinkSeconds: acc.thinkSeconds,
      thinkPercent: acc.wallSeconds > 0
        ? Math.min(100, (acc.thinkSeconds / acc.wallSeconds) * 100)
        : 0,
      initMillis: Math.round(initMillis),
      ...(teamPreviewMillis !== undefined
        ? {teamPreviewMillis: Math.round(teamPreviewMillis)}
        : {}),
      meanTurnMillis: Math.round(meanTurnMillis),
      avgTurns: acc.matches > 0 ? acc.turnsSum / acc.matches : 0,
      decisivePercent: acc.matches > 0 ? ((acc.matches - acc.splits) / acc.matches) * 100 : 0,
      ...(acc.brierGames > 0 ? {brier: acc.brierSum / acc.brierGames} : {}),
      cleanPercent: acc.totalGames > 0 ? (acc.cleanGames / acc.totalGames) * 100 : 100,
    });
  }

  return rows.sort((a, b) => b.wallSeconds - a.wallSeconds || a.name.localeCompare(b.name));
}

function summarizeLadderMatches(
  ladder: db.LadderRow,
  matches: readonly db.MatchMetricRow[],
  totalArenaWallSeconds: number,
  nowSec: number
): LadderSummary {
  const total = matches.length;
  const endTs = ladder.status === 'archived' && ladder.archivedAt ? ladder.archivedAt : nowSec;
  const cutoff24 = endTs - DAY_SECONDS;
  const cutoff7d = endTs - 7 * DAY_SECONDS;

  let matches24h = 0;
  let matches7d = 0;
  let wallSeconds = 0;
  let turnsSum = 0;
  let splits = 0;
  let slot1Score = 0;
  let upsetDecisive = 0;
  let upsetCount = 0;
  let biggestUpset: LadderSummary['biggestUpset'];
  const durations: number[] = [];

  for (const m of matches) {
    if (m.completedAt >= cutoff24) matches24h++;
    if (m.completedAt >= cutoff7d) matches7d++;
    wallSeconds += m.wallSeconds;
    durations.push(m.wallSeconds);
    turnsSum += (m.game1Turns + m.game2Turns) / 2;
    if (m.category === 'WL' || m.category === 'LW' || m.category === 'TT') splits++;
    // Game 1: P1 is in slot p1; Game 2: P2 is in slot p1 (so P1 winning G2 means slot p1 lost).
    slot1Score += outcomeScore(m.game1Outcome) + (1 - outcomeScore(m.game2Outcome));

    if (m.p1EloBefore !== undefined && m.p2EloBefore !== undefined) {
      const gap = Math.abs(m.p1EloBefore - m.p2EloBefore);
      const t = ratings.toTernaryMatchOutcome(m.category);
      if (gap >= 25 && t.p1 !== 'T') {
        upsetDecisive++;
        const p1Favored = m.p1EloBefore > m.p2EloBefore;
        const upset = (p1Favored && t.p1 === 'L') || (!p1Favored && t.p1 === 'W');
        if (upset) {
          upsetCount++;
          const diff = Math.round(gap);
          if (!biggestUpset || diff > biggestUpset.eloDiff) {
            biggestUpset = {
              matchId: m.id,
              winner: t.p1 === 'W' ? m.p1Name : m.p2Name,
              loser: t.p1 === 'W' ? m.p2Name : m.p1Name,
              eloDiff: diff,
            };
          }
        }
      }
    }
  }

  durations.sort((a, b) => a - b);
  const firstTs = total > 0 ? matches[0].completedAt : ladder.createdAt;
  const spanDays = Math.max(1, (endTs - firstTs) / DAY_SECONDS);
  const window7dDays = Math.max(1, Math.min(7, spanDays));
  const {cleanPercent} = computeEndings(matches);
  const denom = totalArenaWallSeconds > 0 ? totalArenaWallSeconds : wallSeconds;

  return {
    id: ladder.id,
    slot: ladder.slot,
    name: ladder.name,
    format: ladder.format,
    teamMode: ladder.team,
    status: ladder.status,
    href: arena.ladderHref(ladder),
    matches: total,
    matches24h,
    avgPerDay7d: total > 0 ? matches7d / window7dDays : 0,
    avgPerDayAll: total > 0 ? total / spanDays : 0,
    avgMatchSeconds: total > 0 ? wallSeconds / total : 0,
    medianMatchSeconds: quantile(durations, 0.5),
    p95MatchSeconds: quantile(durations, 0.95),
    avgTurns: total > 0 ? turnsSum / total : 0,
    decisivePercent: total > 0 ? ((total - splits) / total) * 100 : 0,
    wallSeconds,
    arenaSharePercent: denom > 0 ? (wallSeconds / denom) * 100 : 0,
    cleanPercent,
    ...(total > 0 ? {p1SlotWinPercent: (slot1Score / (total * 2)) * 100} : {}),
    ...(upsetDecisive > 0 ? {upsetRatePercent: (upsetCount / upsetDecisive) * 100} : {}),
    ...(biggestUpset ? {biggestUpset} : {}),
  };
}

interface PoolFamiliarityAccum {
  agentId: number;
  slug: string;
  name: string;
  version: string;
  matches: number;
  buckets: Record<'own' | 'opp' | 'unknown', {
    matches: number;
    wins: number;
    ties: number;
    losses: number;
    scoreSum: number;
  }>;
  pilotOwnScore: number;
  pilotOwnGames: number;
  faceOwnScore: number;
  faceOwnGames: number;
}

function extractSpeciesNames(rawTeam: string, format: string): string[] {
  const dex = getDex(format);
  try {
    const parsed = rawTeam.includes('|')
      ? Team.unpack(rawTeam, dex)
      : Team.import(rawTeam, dex);
    if (parsed && parsed.team.length > 0) {
      return parsed.team
        .map(s => s.species || s.name)
        .filter((n): n is string => Boolean(n));
    }
  } catch {}
  if (rawTeam.includes('|')) {
    return rawTeam
      .split(']')
      .map(slot => {
        const parts = slot.split('|');
        return (parts[1] || parts[0] || '').trim();
      })
      .filter(Boolean);
  }
  return [];
}

function computePoolsAnalytics(
  database: db.Database,
  ladder: db.LadderRow,
  matches: readonly db.MatchMetricRow[],
  entries: readonly db.LeaderboardEntryView[],
  links: AgentLink,
  filterVersionId?: number
): {
  familiarity: FamiliarityRow[];
  poolStrength: PoolStrengthRow[];
  expectedOwnPercent?: number;
  poolsPublic: boolean;
} {
  const roster = database.getActiveRosterForLadder(ladder.id);
  const poolsPublic = arena.isPoolsLadderPublic(ladder);
  const byHash = new Map<string, Array<{agentId: number; teamIndex: number; packed: string}>>();
  const agentInfo = new Map<number, {slug: string; name: string}>();
  const addHash = (
    hash: string,
    entry: {agentId: number; teamIndex: number; packed: string}
  ) => {
    let list = byHash.get(hash);
    if (!list) {
      list = [];
      byHash.set(hash, list);
    }
    if (!list.some(x => x.agentId === entry.agentId && x.teamIndex === entry.teamIndex)) {
      list.push(entry);
    }
  };
  for (const r of roster) {
    agentInfo.set(r.agentId, {slug: r.agentSlug, name: r.agentName});
    for (const t of r.teams) {
      const entry = {agentId: r.agentId, teamIndex: t.index, packed: t.packed};
      const rawHash = util.hashTeam(t.packed.trim());
      addHash(rawHash, entry);
      const canonical = normalizeCanonicalPacked(t.packed, ladder.format);
      if (canonical) {
        const canonHash = util.hashTeam(canonical);
        if (canonHash !== rawHash) addHash(canonHash, entry);
      }
    }
  }

  const versionByAgent = new Map<number, string>();
  const eloByVersion = new Map<number, number>();
  for (const e of entries) {
    eloByVersion.set(e.versionId, e.elo);
    if (e.role === 'champion' || !versionByAgent.has(e.agentId)) {
      versionByAgent.set(e.agentId, e.version);
    }
    if (!agentInfo.has(e.agentId)) {
      agentInfo.set(e.agentId, {slug: e.agentSlug, name: e.agentName});
    }
  }

  const famByAgent = new Map<number, PoolFamiliarityAccum>();
  const getFam = (
    agentId: number,
    slug: string,
    name: string,
    version: string
  ): PoolFamiliarityAccum => {
    let acc = famByAgent.get(agentId);
    if (!acc) {
      acc = {
        agentId,
        slug,
        name,
        version: versionByAgent.get(agentId) ?? version,
        matches: 0,
        buckets: {
          own: {matches: 0, wins: 0, ties: 0, losses: 0, scoreSum: 0},
          opp: {matches: 0, wins: 0, ties: 0, losses: 0, scoreSum: 0},
          unknown: {matches: 0, wins: 0, ties: 0, losses: 0, scoreSum: 0},
        },
        pilotOwnScore: 0,
        pilotOwnGames: 0,
        faceOwnScore: 0,
        faceOwnGames: 0,
      };
      famByAgent.set(agentId, acc);
    }
    return acc;
  };

  interface PoolAccum {
    agentId: number;
    games: number;
    allScore: number;
    neutralGames: number;
    neutralScore: number;
    neutralExpected: number;
    sweepsWon: number;
    sweepsLost: number;
    authorGames: number;
    authorScore: number;
    byTeam: Map<number, {
      teamIndex: number;
      packed: string;
      games: number;
      neutralGames: number;
      neutralScore: number;
      sweepsWon: number;
      sweepsLost: number;
    }>;
  }
  const poolByAgent = new Map<number, PoolAccum>();
  const getPool = (agentId: number): PoolAccum => {
    let acc = poolByAgent.get(agentId);
    if (!acc) {
      acc = {
        agentId,
        games: 0,
        allScore: 0,
        neutralGames: 0,
        neutralScore: 0,
        neutralExpected: 0,
        sweepsWon: 0,
        sweepsLost: 0,
        authorGames: 0,
        authorScore: 0,
        byTeam: new Map(),
      };
      poolByAgent.set(agentId, acc);
    }
    return acc;
  };

  const resolveAuthorAndTeam = (
    rawLabel: string | undefined,
    p1AgentId: number,
    p2AgentId: number
  ): {authorId?: number; teamIndex?: number; packed?: string} => {
    const parsed = parsePoolTeamLabel(rawLabel);
    const candidates = parsed.hash ? byHash.get(parsed.hash) : undefined;
    let authorId: number | undefined;
    if (parsed.knownTo === 'P1') {
      authorId = p1AgentId;
    } else if (parsed.knownTo === 'P2') {
      authorId = p2AgentId;
    } else {
      const picked = candidates?.find(c => c.agentId !== p1AgentId && c.agentId !== p2AgentId) ??
        candidates?.[0];
      authorId = picked?.agentId;
    }
    const matched = authorId !== undefined
      ? candidates?.find(c => c.agentId === authorId)
      : undefined;
    return {authorId, teamIndex: matched?.teamIndex, packed: matched?.packed};
  };

  for (const m of matches) {
    if (!agentInfo.has(m.p1AgentId)) agentInfo.set(m.p1AgentId, {slug: m.p1Slug, name: m.p1Name});
    if (!agentInfo.has(m.p2AgentId)) agentInfo.set(m.p2AgentId, {slug: m.p2Slug, name: m.p2Name});

    const p1Score = matchScoreForP1(m.category);
    const p2Score = 1 - p1Score;
    const ternary = ratings.toTernaryMatchOutcome(m.category);
    const l1 = parsePoolTeamLabel(m.p1TeamLabel).knownTo;
    const l2 = parsePoolTeamLabel(m.p2TeamLabel).knownTo;

    // 1. Familiarity splits
    if (filterVersionId === undefined || m.p1VersionId === filterVersionId) {
      const f1 = getFam(m.p1AgentId, m.p1Slug, m.p1Name, m.p1Version);
      f1.matches++;
      const b1 = l1 === 'P1' || l2 === 'P1'
        ? 'own'
        : l1 === 'P2' || l2 === 'P2'
          ? 'opp'
          : 'unknown';
      const bucket = f1.buckets[b1];
      bucket.matches++;
      bucket.scoreSum += p1Score;
      if (ternary.p1 === 'W') bucket.wins++;
      else if (ternary.p1 === 'L') bucket.losses++;
      else bucket.ties++;

      if (l1 === 'P1') {
        f1.pilotOwnScore += outcomeScore(m.game1Outcome);
        f1.pilotOwnGames++;
        f1.faceOwnScore += outcomeScore(m.game2Outcome);
        f1.faceOwnGames++;
      } else if (l2 === 'P1') {
        f1.faceOwnScore += outcomeScore(m.game1Outcome);
        f1.faceOwnGames++;
        f1.pilotOwnScore += outcomeScore(m.game2Outcome);
        f1.pilotOwnGames++;
      }
    }

    if (filterVersionId === undefined || m.p2VersionId === filterVersionId) {
      const f2 = getFam(m.p2AgentId, m.p2Slug, m.p2Name, m.p2Version);
      f2.matches++;
      const b2 = l1 === 'P2' || l2 === 'P2'
        ? 'own'
        : l1 === 'P1' || l2 === 'P1'
          ? 'opp'
          : 'unknown';
      const bucket = f2.buckets[b2];
      bucket.matches++;
      bucket.scoreSum += p2Score;
      if (ternary.p2 === 'W') bucket.wins++;
      else if (ternary.p2 === 'L') bucket.losses++;
      else bucket.ties++;

      const g1P2 = 1 - outcomeScore(m.game1Outcome);
      const g2P2 = 1 - outcomeScore(m.game2Outcome);
      if (l2 === 'P2') {
        f2.pilotOwnScore += g1P2;
        f2.pilotOwnGames++;
        f2.faceOwnScore += g2P2;
        f2.faceOwnGames++;
      } else if (l1 === 'P2') {
        f2.faceOwnScore += g1P2;
        f2.faceOwnGames++;
        f2.pilotOwnScore += g2P2;
        f2.pilotOwnGames++;
      }
    }

    // 2. Pool Strength ("Whose teams are winning?")
    const t1 = resolveAuthorAndTeam(m.p1TeamLabel, m.p1AgentId, m.p2AgentId);
    const t2 = resolveAuthorAndTeam(m.p2TeamLabel, m.p1AgentId, m.p2AgentId);
    const p1Elo = m.p1EloBefore ?? eloByVersion.get(m.p1VersionId) ?? 1500;
    const p2Elo = m.p2EloBefore ?? eloByVersion.get(m.p2VersionId) ?? 1500;
    const g1T1Score = outcomeScore(m.game1Outcome);
    const g2T1Score = 1 - outcomeScore(m.game2Outcome);
    const t1Swept = m.game1Outcome === 'W' && m.game2Outcome === 'L';
    const t2Swept = m.game1Outcome === 'L' && m.game2Outcome === 'W';

    const recordTeamSlot = (
      info: {authorId?: number; teamIndex?: number; packed?: string},
      g1PilotAgentId: number,
      g1OppAgentId: number,
      g1PilotElo: number,
      g1OppElo: number,
      g1Win: number,
      g2Win: number,
      swept: boolean,
      gotSwept: boolean
    ) => {
      if (info.authorId === undefined) return;
      const pool = getPool(info.authorId);
      const authorId = info.authorId;
      pool.games += 2;
      pool.allScore += g1Win + g2Win;
      if (swept) pool.sweepsWon++;
      if (gotSwept) pool.sweepsLost++;

      const isNeutral = g1PilotAgentId !== authorId && g1OppAgentId !== authorId;
      const g1Exp = eloExpected(g1PilotElo, g1OppElo);
      const g2Exp = 1 - g1Exp;
      if (isNeutral) {
        pool.neutralGames += 2;
        pool.neutralScore += g1Win + g2Win;
        pool.neutralExpected += g1Exp + g2Exp;
      } else if (g1PilotAgentId === authorId) {
        pool.authorGames++;
        pool.authorScore += g1Win;
      } else if (g1OppAgentId === authorId) {
        pool.authorGames++;
        pool.authorScore += g2Win;
      }

      if (poolsPublic && info.teamIndex !== undefined && info.packed !== undefined) {
        let tm = pool.byTeam.get(info.teamIndex);
        if (!tm) {
          tm = {
            teamIndex: info.teamIndex,
            packed: info.packed,
            games: 0,
            neutralGames: 0,
            neutralScore: 0,
            sweepsWon: 0,
            sweepsLost: 0,
          };
          pool.byTeam.set(info.teamIndex, tm);
        }
        tm.games += 2;
        if (isNeutral) {
          tm.neutralGames += 2;
          tm.neutralScore += g1Win + g2Win;
        }
        if (swept) tm.sweepsWon++;
        if (gotSwept) tm.sweepsLost++;
      }
    };

    recordTeamSlot(
      t1,
      m.p1AgentId,
      m.p2AgentId,
      p1Elo,
      p2Elo,
      g1T1Score,
      g2T1Score,
      t1Swept,
      t2Swept
    );
    recordTeamSlot(
      t2,
      m.p2AgentId,
      m.p1AgentId,
      p2Elo,
      p1Elo,
      1 - g1T1Score,
      1 - g2T1Score,
      t2Swept,
      t1Swept
    );
  }

  const toBucket = (
    b: {matches: number; wins: number; ties: number; losses: number; scoreSum: number},
    total: number
  ): FamiliarityBucket => ({
    matches: b.matches,
    sharePercent: total > 0 ? (b.matches / total) * 100 : 0,
    wins: b.wins,
    ties: b.ties,
    losses: b.losses,
    ...(b.matches > 0 ? {scorePercent: (b.scoreSum / b.matches) * 100} : {}),
  });

  const famRows: FamiliarityRow[] = [...famByAgent.values()].map(f => {
    const own = toBucket(f.buckets.own, f.matches);
    const opp = toBucket(f.buckets.opp, f.matches);
    const unknown = toBucket(f.buckets.unknown, f.matches);
    const edgeDelta = own.scorePercent !== undefined && opp.scorePercent !== undefined
      ? own.scorePercent - opp.scorePercent
      : undefined;
    return {
      agentId: f.agentId,
      slug: f.slug,
      name: f.name,
      version: f.version,
      href: links.resolve(f.slug, f.name),
      matches: f.matches,
      own,
      opp,
      unknown,
      ...(f.pilotOwnGames > 0 ? {pilotOwnPercent: (f.pilotOwnScore / f.pilotOwnGames) * 100} : {}),
      ...(f.faceOwnGames > 0 ? {faceOwnPercent: (f.faceOwnScore / f.faceOwnGames) * 100} : {}),
      ...(edgeDelta !== undefined ? {edgeDelta} : {}),
    };
  });

  const eloOrder = new Map<number, number>();
  for (const e of entries) {
    if (e.role === 'champion' || !eloOrder.has(e.agentId)) eloOrder.set(e.agentId, e.lcb);
  }
  famRows.sort(
    (a, b) => (eloOrder.get(b.agentId) ?? 0) - (eloOrder.get(a.agentId) ?? 0) ||
      a.name.localeCompare(b.name)
  );

  const poolRows: PoolStrengthRow[] = [...poolByAgent.values()]
    .filter(p => p.games > 0)
    .map(p => {
      const info = agentInfo.get(p.agentId) ?? {slug: String(p.agentId), name: `#${p.agentId}`};
      const neutralPercent = p.neutralGames > 0
        ? (p.neutralScore / p.neutralGames) * 100
        : undefined;
      const skillAdjDelta = p.neutralGames > 0
        ? ((p.neutralScore - p.neutralExpected) / p.neutralGames) * 100
        : undefined;
      const authorPercent = p.authorGames > 0 ? (p.authorScore / p.authorGames) * 100 : undefined;
      const allGamesPercent = p.games > 0 ? (p.allScore / p.games) * 100 : undefined;
      const teams = poolsPublic && p.byTeam.size > 0
        ? [...p.byTeam.values()]
          .map(tm => ({
            teamIndex: tm.teamIndex,
            species: extractSpeciesNames(tm.packed, ladder.format),
            games: tm.games,
            ...(tm.neutralGames > 0
              ? {neutralPercent: (tm.neutralScore / tm.neutralGames) * 100}
              : {}),
            sweepsWon: tm.sweepsWon,
            sweepsLost: tm.sweepsLost,
          }))
          .sort((a, b) => (
            (b.neutralPercent ?? -1) - (a.neutralPercent ?? -1) ||
            b.games - a.games ||
            a.teamIndex - b.teamIndex
          ))
        : undefined;
      return {
        agentId: p.agentId,
        slug: info.slug,
        name: info.name,
        href: links.resolve(info.slug, info.name),
        games: p.games,
        neutralGames: p.neutralGames,
        ...(neutralPercent !== undefined ? {neutralPercent} : {}),
        ...(skillAdjDelta !== undefined ? {skillAdjDelta} : {}),
        sweepsWon: p.sweepsWon,
        sweepsLost: p.sweepsLost,
        authorGames: p.authorGames,
        ...(authorPercent !== undefined ? {authorPercent} : {}),
        ...(allGamesPercent !== undefined ? {allGamesPercent} : {}),
        ...(teams ? {teams} : {}),
      };
    })
    .sort((a, b) => (
      (b.neutralPercent ?? b.allGamesPercent ?? -1) -
      (a.neutralPercent ?? a.allGamesPercent ?? -1) ||
      b.games - a.games ||
      a.name.localeCompare(b.name)
    ));

  const activePoolCount = roster.length;
  const expectedOwnPercent = activePoolCount >= 2 ? (2 / activePoolCount) * 100 : undefined;
  return {familiarity: famRows, poolStrength: poolRows, expectedOwnPercent, poolsPublic};
}

export function computeArena(opts: {
  db: db.Database;
  links: AgentLink;
  nowSec: number;
}): ArenaData {
  const {db: database, links, nowSec} = opts;
  const currentLadders = database.getCurrentLadders();
  const ladderIds = currentLadders.map(l => l.id);
  const allMatches = ladderIds.length > 0 ? database.getMatchMetrics({ladderIds}) : [];

  const matchesByLadder = new Map<string, db.MatchMetricRow[]>();
  const entriesByLadder = new Map<string, Map<number, db.LeaderboardEntryView>>();
  const allEntriesByVersion = new Map<number, db.LeaderboardEntryView>();
  for (const l of currentLadders) {
    matchesByLadder.set(l.id, []);
    const map = new Map<number, db.LeaderboardEntryView>();
    for (const e of database.getLeaderboardEntries(l.id)) {
      map.set(e.versionId, e);
      const prev = allEntriesByVersion.get(e.versionId);
      if (!prev || e.matches > prev.matches) allEntriesByVersion.set(e.versionId, e);
    }
    entriesByLadder.set(l.id, map);
  }

  let totalWallSeconds = 0;
  let totalTurns = 0;
  let matches24h = 0;
  let matches7d = 0;
  let wallSeconds7d = 0;
  const durations: number[] = [];
  const cutoff24 = nowSec - DAY_SECONDS;
  const cutoff7d = nowSec - 7 * DAY_SECONDS;
  const dailyMap = new Map<number, Record<string, {matches: number; wallSeconds: number}>>();

  for (const m of allMatches) {
    matchesByLadder.get(m.ladderId)?.push(m);
    totalWallSeconds += m.wallSeconds;
    totalTurns += m.game1Turns + m.game2Turns;
    durations.push(m.wallSeconds);
    if (m.completedAt >= cutoff24) matches24h++;
    if (m.completedAt >= cutoff7d) {
      matches7d++;
      wallSeconds7d += m.wallSeconds;
    }
    const daySec = Math.floor(m.completedAt / DAY_SECONDS) * DAY_SECONDS;
    let bucket = dailyMap.get(daySec);
    if (!bucket) {
      bucket = {};
      dailyMap.set(daySec, bucket);
    }
    const cell = bucket[m.slot] ?? (bucket[m.slot] = {matches: 0, wallSeconds: 0});
    cell.matches++;
    cell.wallSeconds += m.wallSeconds;
  }

  durations.sort((a, b) => a - b);
  const totalMatches = allMatches.length;
  const firstTs = totalMatches > 0 ? allMatches[0].completedAt : nowSec;
  const spanDays = Math.max(1, (nowSec - firstTs) / DAY_SECONDS);
  const window7dDays = Math.max(1, Math.min(7, spanDays));
  const util7d = database.getRecentUtilizationSummary(nowSec, 7 * DAY_SECONDS);
  const activeSec7d = Math.max(wallSeconds7d, util7d.matchSeconds) + util7d.smokeSeconds;
  const windowSec7d = Math.max(3600, Math.min(7 * DAY_SECONDS, Math.max(3600, nowSec - firstTs)));

  const ladderSummaries = currentLadders.map(l => (
    summarizeLadderMatches(l, matchesByLadder.get(l.id) ?? [], totalWallSeconds, nowSec)
  ));
  const {endings, cleanPercent} = computeEndings(allMatches);

  // Build contiguous UTC day series from earliest day (up to 90 days) to today.
  const todayDaySec = Math.floor(nowSec / DAY_SECONDS) * DAY_SECONDS;
  const daily: LadderThroughputDay[] = [];
  if (dailyMap.size > 0) {
    const earliestDay = Math.min(...dailyMap.keys());
    const minDay = Math.max(earliestDay, todayDaySec - 89 * DAY_SECONDS);
    for (let d = minDay; d <= todayDaySec; d += DAY_SECONDS) {
      daily.push({daySec: d, byLadder: dailyMap.get(d) ?? {}});
    }
  }

  const agentsByScope: Record<string, AgentComputeRow[]> = {
    all: aggregateAgents(allMatches, allEntriesByVersion, links, totalWallSeconds),
  };
  for (const l of currentLadders) {
    const lMatches = matchesByLadder.get(l.id) ?? [];
    const lWall = lMatches.reduce((s, m) => s + m.wallSeconds, 0);
    agentsByScope[l.slot] = aggregateAgents(
      lMatches,
      entriesByLadder.get(l.id) ?? new Map(),
      links,
      lWall
    );
  }

  return {
    generatedAt: nowSec,
    totalMatches,
    totalGames: totalMatches * 2,
    totalTurns,
    matches24h,
    avgPerDay7d: totalMatches > 0 ? matches7d / window7dDays : 0,
    avgPerDayAll: totalMatches > 0 ? totalMatches / spanDays : 0,
    avgMatchSeconds: totalMatches > 0 ? totalWallSeconds / totalMatches : 0,
    medianMatchSeconds: quantile(durations, 0.5),
    p95MatchSeconds: quantile(durations, 0.95),
    totalWallSeconds,
    runnerActivePercent7d: totalMatches > 0
      ? Math.min(100, (activeSec7d / windowSec7d) * 100)
      : 0,
    runnerActiveHours7d: activeSec7d / 3600,
    runnerWindowHours7d: windowSec7d / 3600,
    cleanPercent,
    ladders: ladderSummaries,
    daily,
    endings,
    agentsByScope,
  };
}

export function computeLadder(opts: {
  db: db.Database;
  ladder: db.LadderRow;
  entries: readonly db.LeaderboardEntryView[];
  links: AgentLink;
  nowSec: number;
  totalArenaWallSeconds?: number;
}): LadderData {
  const {db: database, ladder, entries, links, nowSec} = opts;
  const matches = database.getMatchMetrics({ladderId: ladder.id});
  const totalArenaWall = opts.totalArenaWallSeconds ?? (() => {
    const current = database.getCurrentLadders();
    const ids = current.map(l => l.id);
    if (!ids.includes(ladder.id)) ids.push(ladder.id);
    return database.getMatchMetrics({ladderIds: ids}).reduce((s, m) => s + m.wallSeconds, 0);
  })();

  const summary = summarizeLadderMatches(ladder, matches, totalArenaWall, nowSec);
  const entryMap = new Map<number, db.LeaderboardEntryView>();
  for (const e of entries) entryMap.set(e.versionId, e);
  const agents = aggregateAgents(matches, entryMap, links, summary.wallSeconds);

  const pools = ladder.team === 'pools'
    ? computePoolsAnalytics(database, ladder, matches, entries, links)
    : undefined;

  return {
    ladderId: ladder.id,
    slot: ladder.slot,
    name: ladder.name,
    teamMode: ladder.team,
    summary,
    agents,
    ...(pools ? {
      familiarity: pools.familiarity,
      poolStrength: pools.poolStrength,
      expectedOwnPercent: pools.expectedOwnPercent,
      poolsPublic: pools.poolsPublic,
    } : {poolsPublic: false}),
  };
}

export function computeAgentLadder(opts: {
  db: db.Database;
  agent: db.AgentRow;
  ladder: db.LadderRow;
  entries: readonly db.LeaderboardEntryView[];
  links: AgentLink;
  nowSec: number;
  versionId?: number;
}): AgentLadderMetrics | undefined {
  const {db: database, agent, ladder, entries, links, versionId} = opts;
  const matches = database.getMatchMetrics({ladderId: ladder.id});
  if (matches.length === 0) return undefined;

  const totalLadderWall = matches.reduce((s, m) => s + m.wallSeconds, 0);
  const entryMap = new Map<number, db.LeaderboardEntryView>();
  for (const e of entries) entryMap.set(e.versionId, e);
  const allAgents = aggregateAgents(matches, entryMap, links, totalLadderWall, versionId);
  const row = allAgents.find(a => a.agentId === agent.id);
  if (!row) return undefined;

  let familiarity: FamiliarityRow | undefined;
  let poolStrength: PoolStrengthRow | undefined;
  let poolRank: number | undefined;
  let poolTotal: number | undefined;
  let expectedOwnPercent: number | undefined;

  if (ladder.team === 'pools') {
    const pools = computePoolsAnalytics(database, ladder, matches, entries, links, versionId);
    familiarity = pools.familiarity.find(f => f.agentId === agent.id);
    const idx = pools.poolStrength.findIndex(p => p.agentId === agent.id);
    if (idx >= 0) {
      poolStrength = pools.poolStrength[idx];
      poolRank = idx + 1;
      poolTotal = pools.poolStrength.length;
    }
    expectedOwnPercent = pools.expectedOwnPercent;
  }

  return {
    matches: row.matches,
    wallSeconds: row.wallSeconds,
    ladderSharePercent: row.sharePercent,
    thinkSeconds: row.thinkSeconds,
    thinkPercent: row.thinkPercent,
    avgMatchSeconds: row.matches > 0 ? row.wallSeconds / row.matches : 0,
    avgTurns: row.avgTurns,
    decisivePercent: row.decisivePercent,
    brier: row.brier,
    cleanPercent: row.cleanPercent,
    ...(familiarity ? {familiarity} : {}),
    ...(poolStrength ? {poolStrength, poolRank, poolTotal} : {}),
    ...(expectedOwnPercent !== undefined ? {expectedOwnPercent} : {}),
  };
}

// ---------- TSX Renderers (Minimal, zero explanatory prose outside tooltips) ----------

export function renderHubVitals(data: ArenaData): util.Child {
  if (data.totalMatches === 0) return undefined;
  const cleanCls = data.cleanPercent >= 99 ? 'yes stats-vitals-clean' : 'warn stats-vitals-clean';
  return (
    <a href='/arena/stats/' className='stats-vitals subtle'>
      <span className='mm-summary-title'>Stats →</span>
      <span className='mm-summary-meta'>
        {`${data.avgPerDay7d.toFixed(1)}/day · ${formatDuration(data.avgMatchSeconds)} avg · ` +
          `${formatHours(data.totalWallSeconds)} compute · `}
        <span className={cleanCls}>{data.cleanPercent.toFixed(1)}%</span>
        {' clean'}
      </span>
    </a>
  );
}

function renderFamiliarityTable(
  rows: readonly FamiliarityRow[],
  expectedOwnPercent?: number
): util.Child {
  const expOwn = expectedOwnPercent !== undefined ? Math.round(expectedOwnPercent) : undefined;
  const expUnk = expOwn !== undefined ? Math.max(0, 100 - expOwn * 2) : undefined;
  const splitTitle = expOwn !== undefined
    ? `Own / Opponent / Unknown match share (target ${expOwn}/${expOwn}/${expUnk}%)`
    : 'Own / Opponent / Unknown match share';

  return (
    <div className='table-wrap'>
      <table className='standings-table stats-table'>
        <thead>
          <tr>
            <th className='sortable' data-col='0' data-type='str'>Agent</th>
            <th className='sortable' data-col='1' data-type='num' title={splitTitle}>Mix</th>
            <th
              className='num sortable'
              data-col='2'
              data-type='num'
              title="Matches with one team from this agent's own pool (hover for pilot vs. face)"
            >
              Own
            </th>
            <th
              className='num sortable'
              data-col='3'
              data-type='num'
              title="Matches with one team from the opponent's pool"
            >
              Opponent
            </th>
            <th
              className='num sortable'
              data-col='4'
              data-type='num'
              title='Matches with two neutral third-party teams'
            >
              Unknown
            </th>
            <th
              className='num sortable'
              data-col='5'
              data-type='num'
              title='Score difference: Own pool minus Opponent pool'
            >
              Edge Δ
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(r => {
            const ownTitle = r.pilotOwnPercent !== undefined && r.faceOwnPercent !== undefined
              ? `Piloting own: ${r.pilotOwnPercent.toFixed(1)}% · ` +
                `Facing own: ${r.faceOwnPercent.toFixed(1)}%`
              : undefined;
            const edgeCls = r.edgeDelta === undefined
              ? 'num muted'
              : r.edgeDelta >= 10
                ? 'num hm-w2'
                : r.edgeDelta <= -10
                  ? 'num hm-l2'
                  : 'num';
            const splitText =
              `${Math.round(r.own.sharePercent)}/` +
              `${Math.round(r.opp.sharePercent)}/` +
              `${Math.round(r.unknown.sharePercent)}`;
            return (
              <tr>
                <td data-val={r.name.toLowerCase()}>
                  {r.href
                    ? <a href={r.href} className='subtle'><strong>{r.name}</strong></a>
                    : <strong>{r.name}</strong>}
                  {' '}
                  <code className='muted'>{r.version}</code>
                </td>
                <td data-val={r.own.sharePercent.toFixed(2)}>
                  <div className='split-bar-cell' title={splitTitle}>
                    <div className='split-bar'>
                      <span
                        className='split-own'
                        style={`width:${r.own.sharePercent.toFixed(1)}%`}
                        title={`Own: ${r.own.sharePercent.toFixed(1)}% (${r.own.matches})`}
                      />
                      <span
                        className='split-opp'
                        style={`width:${r.opp.sharePercent.toFixed(1)}%`}
                        title={`Opponent: ${r.opp.sharePercent.toFixed(1)}% (${r.opp.matches})`}
                      />
                      <span
                        className='split-unk'
                        style={`width:${r.unknown.sharePercent.toFixed(1)}%`}
                        title={
                          `Unknown: ${r.unknown.sharePercent.toFixed(1)}% (${r.unknown.matches})`
                        }
                      />
                    </div>
                    <span className='muted split-nums'>{splitText}</span>
                  </div>
                </td>
                <td
                  className='num'
                  data-val={r.own.scorePercent !== undefined ? r.own.scorePercent.toFixed(2) : ''}
                  title={ownTitle}
                >
                  <strong>{formatPct(r.own.scorePercent)}</strong>
                  <span className='sub'>{r.own.wins}–{r.own.ties}–{r.own.losses}</span>
                </td>
                <td
                  className='num'
                  data-val={r.opp.scorePercent !== undefined ? r.opp.scorePercent.toFixed(2) : ''}
                >
                  <strong>{formatPct(r.opp.scorePercent)}</strong>
                  <span className='sub'>{r.opp.wins}–{r.opp.ties}–{r.opp.losses}</span>
                </td>
                <td
                  className='num'
                  data-val={
                    r.unknown.scorePercent !== undefined ? r.unknown.scorePercent.toFixed(2) : ''
                  }
                >
                  <strong>{formatPct(r.unknown.scorePercent)}</strong>
                  <span className='sub'>{r.unknown.wins}–{r.unknown.ties}–{r.unknown.losses}</span>
                </td>
                <td
                  className={edgeCls}
                  data-val={r.edgeDelta !== undefined ? r.edgeDelta.toFixed(2) : ''}
                >
                  {formatSignedPct(r.edgeDelta)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function renderPoolStrengthTable(
  rows: readonly PoolStrengthRow[],
  poolsPublic: boolean
): util.Child {
  return (
    <div className='table-wrap'>
      <table className='standings-table stats-table'>
        <thead>
          <tr>
            <th className='num sortable' data-col='0' data-type='num'>#</th>
            <th className='sortable' data-col='1' data-type='str'>Pool</th>
            <th
              className='num sortable'
              data-col='2'
              data-type='num'
              title="Game win rate when piloted by third-party agents (excludes author's matches)"
            >
              Neutral
            </th>
            <th
              className='num sortable'
              data-col='3'
              data-type='num'
              title='Actual minus Elo-expected win rate under neutral pilots'
            >
              Adj Δ
            </th>
            <th
              className='num sortable'
              data-col='4'
              data-type='num'
              title='Blind-pair mirror sweeps won vs. lost (2–0 vs. 0–2)'
            >
              Sweeps
            </th>
            <th
              className='num sortable'
              data-col='5'
              data-type='num'
              title="Game win rate when piloted by the pool's own author"
            >
              Author
            </th>
            <th
              className='num sortable'
              data-col='6'
              data-type='num'
              title='Total games dealt from this project pool'
            >
              Games
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((p, idx) => {
            const hasTeams = poolsPublic && p.teams !== undefined && p.teams.length > 0;
            const adjCls = p.skillAdjDelta === undefined
              ? 'num muted'
              : p.skillAdjDelta >= 2
                ? 'num hm-w2'
                : p.skillAdjDelta <= -2
                  ? 'num hm-l2'
                  : 'num';
            return (
              <>
                <tr
                  className={hasTeams ? 'battle-row pool-row' : undefined}
                  data-pool-id={hasTeams ? String(p.agentId) : undefined}
                  tabIndex={hasTeams ? 0 : undefined}
                  aria-expanded={hasTeams ? 'false' : undefined}
                >
                  <td className='num' data-val={String(idx + 1)}><strong>{idx + 1}</strong></td>
                  <td data-val={p.name.toLowerCase()}>
                    {hasTeams && (
                      <span className='battle-toggle' aria-hidden='true'>{'\u25b8'}</span>
                    )}
                    {p.href
                      ? <a href={p.href} className='subtle'><strong>{p.name}</strong></a>
                      : <strong>{p.name}</strong>}
                  </td>
                  <td
                    className='num'
                    data-val={p.neutralPercent !== undefined ? p.neutralPercent.toFixed(2) : ''}
                  >
                    <strong>{formatPct(p.neutralPercent)}</strong>
                  </td>
                  <td
                    className={adjCls}
                    data-val={p.skillAdjDelta !== undefined ? p.skillAdjDelta.toFixed(2) : ''}
                  >
                    {formatSignedPct(p.skillAdjDelta)}
                  </td>
                  <td className='num' data-val={String(p.sweepsWon - p.sweepsLost)}>
                    {p.sweepsWon}–{p.sweepsLost}
                  </td>
                  <td
                    className='num'
                    data-val={p.authorPercent !== undefined ? p.authorPercent.toFixed(2) : ''}
                  >
                    {formatPct(p.authorPercent)}
                  </td>
                  <td className='num muted' data-val={String(p.games)}>
                    {p.games.toLocaleString('en-US')}
                  </td>
                </tr>
                {hasTeams && p.teams && (
                  <tr className='battle-detail-row hide' data-pool-detail={String(p.agentId)}>
                    <td colSpan={7}>
                      <div className='pool-teams-list'>
                        {p.teams.slice(0, 8).map(t => (
                          <div className='pool-team-item'>
                            <code>#{t.teamIndex}</code>{' '}
                            <span>{t.species.join(' / ')}</span>
                            <span className='pool-team-stat num'>
                              <strong>{formatPct(t.neutralPercent)}</strong>{' '}
                              <span className='muted'>
                                ({t.sweepsWon}–{t.sweepsLost} · {t.games} games)
                              </span>
                            </span>
                          </div>
                        ))}
                      </div>
                    </td>
                  </tr>
                )}
              </>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function renderLadderRuntimeTable(agents: readonly AgentComputeRow[]): util.Child {
  const hasPreview = agents.some(a => a.teamPreviewMillis !== undefined);
  const hasBrier = agents.some(a => a.brier !== undefined);
  let col = 0;
  const cAgent = col++;
  const cWall = col++;
  const cShare = col++;
  const cThink = col++;
  const cPreview = hasPreview ? col++ : -1;
  const cTurn = col++;
  const cTurns = col++;
  const cDecisive = col++;
  const cBrier = hasBrier ? col++ : -1;
  const cClean = col;
  return (
    <div className='table-wrap'>
      <table className='standings-table stats-table'>
        <thead>
          <tr>
            <th className='sortable' data-col={String(cAgent)} data-type='str'>Agent</th>
            <th
              className='num sortable'
              data-col={String(cWall)}
              data-type='num'
              title='Total wall-clock time of matches played on this ladder'
            >
              Wall
            </th>
            <th
              className='num sortable'
              data-col={String(cShare)}
              data-type='num'
              title='Share of agent-match wall time on this ladder'
            >
              Share
            </th>
            <th
              className='num sortable'
              data-col={String(cThink)}
              data-type='num'
              title='Self think time as a share of match wall time'
            >
              Think
            </th>
            {hasPreview && (
              <th
                className='num sortable'
                data-col={String(cPreview)}
                data-type='num'
                data-asc='1'
                title='Mean team preview latency'
              >
                Preview
              </th>
            )}
            <th
              className='num sortable'
              data-col={String(cTurn)}
              data-type='num'
              data-asc='1'
              title='Mean turn decision latency'
            >
              Turn
            </th>
            <th
              className='num sortable'
              data-col={String(cTurns)}
              data-type='num'
              title='Average turns per game'
            >
              Turns
            </th>
            <th
              className='num sortable'
              data-col={String(cDecisive)}
              data-type='num'
              title='Share of 2-game matches with a decisive winner (not 1–1 split)'
            >
              Decisive
            </th>
            {hasBrier && (
              <th
                className='num sortable'
                data-col={String(cBrier)}
                data-type='num'
                data-asc='1'
                title={
                  'Mean per-turn /info win-probability Brier score across all turns ' +
                  '(lower is better)'
                }
              >
                Brier
              </th>
            )}
            <th
              className='num sortable'
              data-col={String(cClean)}
              data-type='num'
              title='Clean games without timeout, crash, OOM, or invalid choice'
            >
              Clean
            </th>
          </tr>
        </thead>
        <tbody>
          {agents.map(a => (
            <tr>
              <td data-val={a.name.toLowerCase()}>
                {a.href
                  ? <a href={a.href} className='subtle'><strong>{a.name}</strong></a>
                  : <strong>{a.name}</strong>}
                {' '}
                <code className='muted'>{a.version}</code>
              </td>
              <td className='num' data-val={a.wallSeconds.toFixed(2)}>
                <strong>{formatHours(a.wallSeconds)}</strong>
              </td>
              <td className='num' data-val={a.sharePercent.toFixed(2)}>
                {a.sharePercent.toFixed(1)}%
              </td>
              <td
                className='num'
                data-val={a.thinkPercent.toFixed(2)}
                title={formatHours(a.thinkSeconds)}
              >
                {Math.round(a.thinkPercent)}%
              </td>
              {hasPreview && (
                <td
                  className='num muted'
                  data-val={a.teamPreviewMillis !== undefined ? String(a.teamPreviewMillis) : ''}
                >
                  {a.teamPreviewMillis !== undefined ? `${a.teamPreviewMillis}ms` : '—'}
                </td>
              )}
              <td className='num' data-val={String(a.meanTurnMillis)}>{a.meanTurnMillis}ms</td>
              <td className='num' data-val={a.avgTurns.toFixed(2)}>{a.avgTurns.toFixed(1)}</td>
              <td className='num' data-val={a.decisivePercent.toFixed(2)}>
                {Math.round(a.decisivePercent)}%
              </td>
              {hasBrier && (
                <td className='num' data-val={a.brier !== undefined ? a.brier.toFixed(4) : ''}>
                  {a.brier !== undefined ? a.brier.toFixed(3) : <span className='muted'>—</span>}
                </td>
              )}
              <td
                className={`num ${a.cleanPercent >= 99 ? 'yes' : 'warn'}`}
                data-val={a.cleanPercent.toFixed(2)}
              >
                {a.cleanPercent.toFixed(1)}%
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const LADDER_STATS_SCRIPT = `
(function(){
  const root = document.getElementById('ladder-stats');
  if (!root) return;
  const radios = root.querySelectorAll('input[name="ladder-stats-tab"]');
  const panes = root.querySelectorAll('[data-stats-pane]');
  const sync = () => {
    const active = Array.from(radios).find(r => r.checked);
    const val = active ? active.value : '';
    panes.forEach(p => p.classList.toggle('hide', p.getAttribute('data-stats-pane') !== val));
  };
  radios.forEach(r => r.addEventListener('change', sync));
  sync();

  root.querySelectorAll('tr.pool-row').forEach(tr => {
    const toggle = () => {
      const id = tr.getAttribute('data-pool-id');
      const detail = root.querySelector('tr[data-pool-detail="' + id + '"]');
      if (!detail) return;
      const open = detail.classList.toggle('hide') === false;
      tr.setAttribute('aria-expanded', open ? 'true' : 'false');
      const arrow = tr.querySelector('.battle-toggle');
      if (arrow) arrow.textContent = open ? '\\u25be' : '\\u25b8';
    };
    tr.addEventListener('click', ev => {
      if (ev.target.closest('a')) return;
      toggle();
    });
    tr.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggle(); }
    });
  });

  root.querySelectorAll('table.stats-table').forEach(table => {
    const headers = table.querySelectorAll('th.sortable');
    let sortCol = -1;
    let sortAsc = false;
    headers.forEach(th => th.addEventListener('click', () => {
      const col = Number(th.dataset.col);
      const isNum = th.dataset.type === 'num';
      const defaultAsc = !isNum || th.dataset.asc === '1';
      sortAsc = sortCol === col ? !sortAsc : defaultAsc;
      sortCol = col;
      const tbody = table.querySelector('tbody');
      if (!tbody) return;
      const pairs = [];
      for (const tr of Array.from(tbody.children)) {
        if (tr.classList.contains('battle-detail-row')) continue;
        const next = tr.nextElementSibling;
        const detail = next && next.classList.contains('battle-detail-row') ? next : null;
        pairs.push({tr, detail});
      }
      pairs.sort((a, b) => {
        const av = (a.tr.children[col] && a.tr.children[col].dataset.val) || '';
        const bv = (b.tr.children[col] && b.tr.children[col].dataset.val) || '';
        if (isNum) {
          const na = av === '' ? (sortAsc ? 1e9 : -1e9) : Number(av);
          const nb = bv === '' ? (sortAsc ? 1e9 : -1e9) : Number(bv);
          return (na - nb) * (sortAsc ? 1 : -1);
        }
        return av.localeCompare(bv) * (sortAsc ? 1 : -1);
      });
      pairs.forEach(p => {
        tbody.appendChild(p.tr);
        if (p.detail) tbody.appendChild(p.detail);
      });
    }));
  });
})();
`;

export function renderLadderSection(data: LadderData): util.Child {
  if (data.summary.matches === 0) return undefined;
  const s = data.summary;
  const isPools = data.teamMode === 'pools' &&
    ((data.familiarity?.length ?? 0) > 0 || (data.poolStrength?.length ?? 0) > 0);
  const summaryBits = [
    `${s.avgPerDay7d.toFixed(1)}/day`,
    `${formatDuration(s.avgMatchSeconds)} avg`,
    `${s.decisivePercent.toFixed(0)}% decisive`,
    `${formatHours(s.wallSeconds)} (${s.arenaSharePercent.toFixed(0)}%)`,
  ].join(' · ');

  return (
    <section id='stats'>
      <details id='ladder-stats' className='mm-disclosure stats-disclosure'>
        <summary>
          <span className='mm-summary-title'>
            <span className='mm-disclosure-arrow' aria-hidden='true'>{'\u25b8'}</span>
            Stats
          </span>
          <span className='mm-summary-meta'>{summaryBits}</span>
        </summary>
        <div className='mm-disclosure-body stats-disclosure-body'>
          <div className='stats-mini-grid'>
            <div
              className='stats-mini-cell'
              title='7-day daily average and matches completed in the last 24h'
            >
              <span className='muted'>Matches / Day</span>
              <strong>{s.avgPerDay7d.toFixed(1)}</strong>
              <span className='muted'>· {s.matches24h} / 24h</span>
            </div>
            <div
              className='stats-mini-cell'
              title={
                `Median ${formatDuration(s.medianMatchSeconds)} · ` +
                `p95 ${formatDuration(s.p95MatchSeconds)}`
              }
            >
              <span className='muted'>Avg Match</span>
              <strong>{formatDuration(s.avgMatchSeconds)}</strong>
              <span className='muted'>· {s.avgTurns.toFixed(1)} turns</span>
            </div>
            <div
              className='stats-mini-cell'
              title={
                'Share of 2-game matches with a decisive winner (not 1–1 split) ' +
                'and P1 slot win rate'
              }
            >
              <span className='muted'>Decisive</span>
              <strong>{s.decisivePercent.toFixed(1)}%</strong>
              {s.p1SlotWinPercent !== undefined && (
                <span className='muted'>· P1 {s.p1SlotWinPercent.toFixed(1)}%</span>
              )}
            </div>
            <div
              className='stats-mini-cell'
              title='Total wall-clock hours and share of Arena compute'
            >
              <span className='muted'>Wall-Clock</span>
              <strong>{formatHours(s.wallSeconds)}</strong>
              <span className='muted'>({s.arenaSharePercent.toFixed(1)}%)</span>
            </div>
          </div>

          {isPools ? (
            <>
              <nav className='subnav stats-subnav' aria-label='Ladder stats view'>
                <ul>
                  <li>
                    <input type='radio' name='ladder-stats-tab' id='ls-fam' value='fam' checked />
                    <label htmlFor='ls-fam'>Familiarity</label>
                  </li>
                  {' — '}
                  <li>
                    <input type='radio' name='ladder-stats-tab' id='ls-pools' value='pools' />
                    <label htmlFor='ls-pools'>Team Pools</label>
                  </li>
                  {' — '}
                  <li>
                    <input type='radio' name='ladder-stats-tab' id='ls-run' value='run' />
                    <label htmlFor='ls-run'>Runtime</label>
                  </li>
                </ul>
              </nav>
              <div data-stats-pane='fam'>
                {renderFamiliarityTable(data.familiarity ?? [], data.expectedOwnPercent)}
              </div>
              <div data-stats-pane='pools' className='hide'>
                {renderPoolStrengthTable(data.poolStrength ?? [], data.poolsPublic)}
              </div>
              <div data-stats-pane='run' className='hide'>
                {renderLadderRuntimeTable(data.agents)}
              </div>
            </>
          ) : (
            renderLadderRuntimeTable(data.agents)
          )}
          <script>{util.raw(LADDER_STATS_SCRIPT)}</script>
        </div>
      </details>
    </section>
  );
}

export function renderProfilePoolSection(metrics: AgentLadderMetrics | undefined): util.Child {
  if (!metrics?.familiarity && !metrics?.poolStrength) return undefined;
  const f = metrics.familiarity;
  const p = metrics.poolStrength;
  const expOwn = metrics.expectedOwnPercent !== undefined
    ? Math.round(metrics.expectedOwnPercent)
    : undefined;

  return (
    <div className='profile-pool-grid'>
      {f && (
        <div className='profile-pool-box'>
          <div className='table-wrap'>
            <table className='standings-table stats-table'>
              <thead>
                <tr>
                  <th
                    title={
                      expOwn !== undefined ? `Expected Own/Opponent share: ${expOwn}%` : undefined
                    }
                  >
                    Familiarity
                  </th>
                  <th className='num'>Share</th>
                  <th className='num'>W–T–L</th>
                  <th className='num'>Score</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  title={
                    f.pilotOwnPercent !== undefined && f.faceOwnPercent !== undefined
                      ? `Piloting own: ${f.pilotOwnPercent.toFixed(1)}% · ` +
                        `Facing own: ${f.faceOwnPercent.toFixed(1)}%`
                      : undefined
                  }
                >
                  <td><strong>Own</strong></td>
                  <td className='num muted'>{f.own.sharePercent.toFixed(1)}%</td>
                  <td className='num'>{f.own.wins}–{f.own.ties}–{f.own.losses}</td>
                  <td className='num'>{formatPct(f.own.scorePercent)}</td>
                </tr>
                <tr>
                  <td><strong>Opponent</strong></td>
                  <td className='num muted'>{f.opp.sharePercent.toFixed(1)}%</td>
                  <td className='num'>{f.opp.wins}–{f.opp.ties}–{f.opp.losses}</td>
                  <td className='num'>{formatPct(f.opp.scorePercent)}</td>
                </tr>
                <tr>
                  <td><strong>Unknown</strong></td>
                  <td className='num muted'>{f.unknown.sharePercent.toFixed(1)}%</td>
                  <td className='num'>{f.unknown.wins}–{f.unknown.ties}–{f.unknown.losses}</td>
                  <td className='num'>{formatPct(f.unknown.scorePercent)}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      )}
      {p && (
        <div className='profile-pool-box'>
          <div className='table-wrap'>
            <table className='standings-table stats-table'>
              <thead>
                <tr>
                  <th>Pool</th>
                  <th
                    className='num muted pool-games-th'
                    title='Total games dealt from this project pool across all pilots'
                  >
                    {p.games.toLocaleString('en-US')} games
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr
                  title={
                    `Game win rate under third-party pilots (${p.neutralGames} games, ` +
                    'excludes author\'s own matches)'
                  }
                >
                  <td><strong>Neutral</strong></td>
                  <td className='num'>
                    {formatPct(p.neutralPercent)}{' '}
                    <span className='muted'>({formatSignedPct(p.skillAdjDelta)})</span>
                  </td>
                </tr>
                <tr title='Blind-pair mirror sweeps won vs. lost by this pool'>
                  <td><strong>Sweeps</strong></td>
                  <td className='num'>
                    {p.sweepsWon}–{p.sweepsLost}{' '}
                    {metrics.poolRank !== undefined && metrics.poolTotal !== undefined && (
                      <span className='muted'>(#{metrics.poolRank}/{metrics.poolTotal})</span>
                    )}
                  </td>
                </tr>
                <tr
                  title={
                    'Game win rate when piloted by this project\'s own agent ' +
                    `(${p.authorGames} games)`
                  }
                >
                  <td><strong>Author</strong></td>
                  <td className='num'>{formatPct(p.authorPercent)}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------- Dedicated /arena/stats/ Page ----------

const ARENA_STATS_CLIENT_SCRIPT = `
(function(){
  const dataEl = document.getElementById('arena-stats-data');
  if (!dataEl) return;
  const DATA = JSON.parse(dataEl.textContent || '{}');
  const tip = document.getElementById('stats-tooltip');
  const showTip = (ev, html) => {
    if (!tip) return;
    tip.innerHTML = html;
    tip.classList.remove('hide');
    const pad = 12;
    let x = ev.clientX + pad, y = ev.clientY + pad;
    const r = tip.getBoundingClientRect();
    if (x + r.width > window.innerWidth - 8) x = ev.clientX - r.width - pad;
    if (y + r.height > window.innerHeight - 8) y = ev.clientY - r.height - pad;
    tip.style.left = Math.max(8, x) + 'px';
    tip.style.top = Math.max(8, y) + 'px';
  };
  const hideTip = () => { if (tip) tip.classList.add('hide'); };

  const fmtHours = s => {
    const h = s / 3600;
    if (h < 0.05) return Math.max(0, Math.round(s / 60)) + 'm';
    return h < 10 ? h.toFixed(1) + 'h' : Math.round(h).toLocaleString('en-US') + 'h';
  };
  const esc = s => String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const fmtDay = sec => {
    const d = new Date(sec * 1000);
    return MONTHS[d.getUTCMonth()] + ' ' + d.getUTCDate();
  };

  // 1. Daily Throughput Chart
  let tpMetric = 'matches';
  let tpRange = 30;
  const renderThroughput = () => {
    const el = document.getElementById('throughput-svg');
    if (!el) return;
    const daily = DATA.daily || [];
    const ladders = DATA.ladders || [];
    if (daily.length === 0) {
      el.innerHTML = '<p class="muted empty-state">No matches recorded yet.</p>';
      return;
    }
    const slice = tpRange > 0 ? daily.slice(-tpRange) : daily;
    const valOf = (day, slot) => {
      const c = day.byLadder[slot];
      if (!c) return 0;
      return tpMetric === 'hours' ? c.wallSeconds / 3600 : c.matches;
    };
    const totals = slice.map(d => ladders.reduce((s, l) => s + valOf(d, l.slot), 0));
    const maxVal = Math.max(1, ...totals) * 1.12;
    const W = 780, H = 175, padL = 40, padR = 10, padT = 10, padB = 24;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const step = plotW / slice.length;
    const barW = Math.max(4, Math.min(28, step - 3));

    let svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Daily throughput">';
    for (let t = 0; t <= 4; t++) {
      const val = (maxVal / 4) * t;
      const y = padT + plotH - (val / maxVal) * plotH;
      const op = t === 0 ? '0.2' : '0.1';
      const dash = t === 0 ? '' : ' stroke-dasharray="3,3"';
      svg += '<line x1="' + padL + '" x2="' + (W - padR) + '" y1="' + y.toFixed(1) +
        '" y2="' + y.toFixed(1) + '" stroke="currentColor" stroke-opacity="' + op +
        '"' + dash + ' />';
      const lbl = tpMetric === 'hours' ? val.toFixed(0) + 'h' : Math.round(val);
      svg += '<text x="' + (padL - 6) + '" y="' + (y + 3.5).toFixed(1) +
        '" text-anchor="end" font-size="11" fill="currentColor" fill-opacity="0.55">' +
        lbl + '</text>';
    }
    const labelEvery = Math.max(1, Math.ceil(slice.length / 7));
    const stackOrder = ladders.slice().reverse();
    slice.forEach((d, idx) => {
      const x = padL + idx * step + (step - barW) / 2;
      const segs = [];
      for (const l of stackOrder) {
        const v = valOf(d, l.slot);
        if (v > 0) segs.push({l, v});
      }
      let cum = 0;
      segs.forEach((seg, sIdx) => {
        const h = Math.max(0.8, (seg.v / maxVal) * plotH);
        const y = padT + plotH - ((cum + seg.v) / maxVal) * plotH;
        cum += seg.v;
        if (sIdx === segs.length - 1) {
          const r = Math.min(2.5, barW / 2, h);
          const x0 = x, x1 = x + barW, y0 = y, y1 = y + h;
          const path = 'M' + x0.toFixed(1) + ',' + y1.toFixed(1) +
            ' V' + (y0 + r).toFixed(1) +
            ' A' + r.toFixed(1) + ',' + r.toFixed(1) + ' 0 0 1 ' + (x0 + r).toFixed(1) + ',' +
            y0.toFixed(1) +
            ' H' + (x1 - r).toFixed(1) +
            ' A' + r.toFixed(1) + ',' + r.toFixed(1) + ' 0 0 1 ' + x1.toFixed(1) + ',' +
            (y0 + r).toFixed(1) +
            ' V' + y1.toFixed(1) + ' Z';
          svg += '<path d="' + path + '" fill="' + seg.l.color + '" opacity="0.88" data-day="' +
            idx + '" class="tp-bar" />';
        } else {
          svg += '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) +
            '" width="' + barW.toFixed(1) + '" height="' + h.toFixed(1) +
            '" fill="' + seg.l.color + '" opacity="0.88" data-day="' + idx + '" class="tp-bar" />';
        }
      });
      if (idx % labelEvery === 0 || idx === slice.length - 1) {
        svg += '<text x="' + (x + barW / 2).toFixed(1) + '" y="' + (H - 5) +
          '" text-anchor="middle" font-size="11" fill="currentColor" fill-opacity="0.55">' +
          fmtDay(d.daySec) + '</text>';
      }
    });
    svg += '</svg>';
    el.innerHTML = svg;
    el.querySelectorAll('.tp-bar').forEach(bar => {
      bar.addEventListener('mousemove', ev => {
        const d = slice[Number(bar.getAttribute('data-day'))];
        const tot = ladders.reduce((s, l) => s + valOf(d, l.slot), 0);
        const totTxt = tpMetric === 'hours' ? tot.toFixed(1) + 'h' : Math.round(tot) + ' matches';
        const head = '<strong>' + fmtDay(d.daySec) + '</strong> · ' + totTxt;
        const lines = ladders.map(l => {
          const v = valOf(d, l.slot);
          if (v <= 0) return '';
          const vTxt = tpMetric === 'hours' ? v.toFixed(1) + 'h' : Math.round(v);
          return '<div class="tip-row"><span><i class="swatch" style="background:' +
            l.color + '"></i>' + esc(l.name) + '</span><span>' + vTxt + '</span></div>';
        }).join('');
        showTip(ev, '<div class="tip-head">' + head + '</div>' + lines);
      });
      bar.addEventListener('mouseleave', hideTip);
    });
  };

  document.querySelectorAll('input[name="tp-metric"]').forEach(r => {
    r.addEventListener('change', () => { tpMetric = r.value; renderThroughput(); });
  });
  document.querySelectorAll('input[name="tp-range"]').forEach(r => {
    r.addEventListener('change', () => { tpRange = Number(r.value); renderThroughput(); });
  });

  // 2. Agent Scope + Scatter + Sortable Table
  let scope = 'all';
  let sortKey = 'wallSeconds';
  let sortDir = -1;

  const renderScatter = rows => {
    const el = document.getElementById('scatter-svg');
    if (!el) return;
    const pts = rows.filter(r => typeof r.elo === 'number' && r.meanTurnMillis > 0);
    if (pts.length === 0) {
      el.innerHTML = '';
      return;
    }
    const W = 780, H = 195, padL = 44, padR = 24, padT = 14, padB = 26;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const minMs = Math.max(5, Math.min(...pts.map(p => p.meanTurnMillis)) * 0.7);
    const maxMs = Math.max(minMs * 4, Math.max(...pts.map(p => p.meanTurnMillis)) * 1.35);
    const minLog = Math.log10(minMs), maxLog = Math.log10(maxMs);
    const elos = pts.map(p => p.elo);
    const minElo = Math.floor((Math.min(...elos) - 60) / 100) * 100;
    const maxElo = Math.ceil((Math.max(...elos) + 60) / 100) * 100;
    const logSpan = Math.max(0.01, maxLog - minLog);
    const eloSpan = Math.max(1, maxElo - minElo);
    const xOf = ms => padL + ((Math.log10(Math.max(1, ms)) - minLog) / logSpan) * plotW;
    const yOf = elo => padT + plotH - ((elo - minElo) / eloSpan) * plotH;

    const bySpeed = pts.slice().sort(
      (a, b) => a.meanTurnMillis - b.meanTurnMillis || b.elo - a.elo
    );
    const pareto = [];
    let best = -Infinity;
    for (const p of bySpeed) {
      if (p.elo > best) { pareto.push(p); best = p.elo; }
    }
    const maxWall = Math.max(1, ...pts.map(p => p.wallSeconds));

    let svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Elo vs turn latency">';
    const eloStep = maxElo - minElo > 600 ? 200 : 100;
    for (let e = minElo; e <= maxElo; e += eloStep) {
      const y = yOf(e);
      const op = e === 1500 ? '0.24' : '0.1';
      const dash = e === 1500 ? '4,3' : '2,3';
      svg += '<line x1="' + padL + '" x2="' + (W - padR) + '" y1="' + y.toFixed(1) +
        '" y2="' + y.toFixed(1) + '" stroke="currentColor" stroke-opacity="' + op +
        '" stroke-dasharray="' + dash + '" />';
      svg += '<text x="' + (padL - 6) + '" y="' + (y + 3.5).toFixed(1) +
        '" text-anchor="end" font-size="11" fill="currentColor" fill-opacity="0.55">' +
        e + '</text>';
    }
    [10, 25, 50, 100, 250, 500, 1000, 2500].filter(v => v >= minMs && v <= maxMs).forEach(ms => {
      const x = xOf(ms);
      svg += '<line x1="' + x.toFixed(1) + '" x2="' + x.toFixed(1) + '" y1="' + padT +
        '" y2="' + (padT + plotH) + '" stroke="currentColor" stroke-opacity="0.08" />';
      svg += '<text x="' + x.toFixed(1) + '" y="' + (H - 5) +
        '" text-anchor="middle" font-size="11" fill="currentColor" fill-opacity="0.55">' +
        ms + 'ms</text>';
    });
    if (pareto.length > 1) {
      const poly = pareto.map(
        p => xOf(p.meanTurnMillis).toFixed(1) + ',' + yOf(p.elo).toFixed(1)
      ).join(' ');
      svg += '<polyline points="' + poly + '" fill="none" stroke="var(--hl-symbol)" ' +
        'stroke-width="1.5" stroke-dasharray="4,3" opacity="0.7" />';
    }
    const placed = pts.map(p => {
      const cx = xOf(p.meanTurnMillis), cy = yOf(p.elo);
      const r = 4 + Math.sqrt(p.wallSeconds / maxWall) * 5;
      return {x: cx - r - 2, y: cy - r - 2, w: (r + 2) * 2, h: (r + 2) * 2};
    });
    const overlaps = (x1, y1, w1, h1) => placed.some(
      b => !(x1 + w1 < b.x || x1 > b.x + b.w || y1 + h1 < b.y || y1 > b.y + b.h)
    );
    pts.forEach((p, idx) => {
      const cx = xOf(p.meanTurnMillis), cy = yOf(p.elo);
      const r = 4 + Math.sqrt(p.wallSeconds / maxWall) * 5;
      const fill = pareto.includes(p) ? 'var(--hl-symbol)' : 'var(--ai-p2)';
      svg += '<circle cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="' + r.toFixed(1) +
        '" fill="' + fill + '" fill-opacity="0.82" stroke="var(--bg-color)" stroke-width="1.5"' +
        ' class="sc-dot" data-idx="' + idx + '" />';
      const lw = p.name.length * 6.6 + 6, lh = 14;
      const cands = [
        {tx: cx + r + 5, ty: cy + 3.5, anchor: 'start', bx: cx + r + 5, by: cy - 7},
        {tx: cx - r - 5, ty: cy + 3.5, anchor: 'end', bx: cx - r - 5 - lw, by: cy - 7},
        {tx: cx, ty: cy - r - 5, anchor: 'middle', bx: cx - lw / 2, by: cy - r - 16},
        {tx: cx, ty: cy + r + 13, anchor: 'middle', bx: cx - lw / 2, by: cy + r + 2},
        {tx: cx + r + 5, ty: cy - r - 3, anchor: 'start', bx: cx + r + 5, by: cy - r - 14},
        {tx: cx - r - 5, ty: cy - r - 3, anchor: 'end', bx: cx - r - 5 - lw, by: cy - r - 14},
        {tx: cx + r + 5, ty: cy + r + 12, anchor: 'start', bx: cx + r + 5, by: cy + r + 1},
        {tx: cx - r - 5, ty: cy + r + 12, anchor: 'end', bx: cx - r - 5 - lw, by: cy + r + 1},
      ].filter(c => c.bx >= padL && c.bx + lw <= W - 4 && c.by >= 2 && c.by + lh <= H - 18);
      const pick = cands.find(c => !overlaps(c.bx, c.by, lw, lh)) || cands[0] || {
        tx: cx + r + 4, ty: cy + 3.5, anchor: 'start', bx: cx + r + 4, by: cy - 6,
      };
      placed.push({x: pick.bx, y: pick.by, w: lw, h: lh});
      svg += '<text x="' + pick.tx.toFixed(1) + '" y="' + pick.ty.toFixed(1) +
        '" text-anchor="' + pick.anchor + '" font-size="11" fill="currentColor" ' +
        'fill-opacity="0.85">' + esc(p.name) + '</text>';
    });
    svg += '</svg>';
    el.innerHTML = svg;
    el.querySelectorAll('.sc-dot').forEach(dot => {
      dot.addEventListener('mousemove', ev => {
        const p = pts[Number(dot.getAttribute('data-idx'))];
        const eloText = typeof p.eloCi === 'number' ? p.elo + ' \\u00b1' + p.eloCi : String(p.elo);
        showTip(ev,
          '<div class="tip-head"><strong>' + esc(p.name) + '</strong> <code>' +
            esc(p.version) + '</code></div>' +
          '<div class="tip-row"><span>Elo</span><span>' + eloText + '</span></div>' +
          '<div class="tip-row"><span>Turn</span><span>' + p.meanTurnMillis + 'ms</span></div>' +
          '<div class="tip-row"><span>Wall / Think</span><span>' +
            fmtHours(p.wallSeconds) + ' / ' + fmtHours(p.thinkSeconds) + '</span></div>'
        );
      });
      dot.addEventListener('mouseleave', hideTip);
    });
  };

  const renderAgents = () => {
    const tbody = document.getElementById('stats-agents-body');
    if (!tbody) return;
    const rows = (DATA.agentsByScope && DATA.agentsByScope[scope]) || [];
    renderScatter(rows);
    const sorted = rows.slice().sort((a, b) => {
      if (sortKey === 'name') {
        return a.name.localeCompare(b.name) * sortDir;
      }
      const av = a[sortKey];
      const bv = b[sortKey];
      const na = typeof av === 'number' ? av : (sortDir > 0 ? 1e9 : -1e9);
      const nb = typeof bv === 'number' ? bv : (sortDir > 0 ? 1e9 : -1e9);
      return (na - nb) * sortDir || a.name.localeCompare(b.name);
    });
    tbody.innerHTML = sorted.map(a => {
      const nameHtml = a.href
        ? '<a href="' + esc(a.href) + '" class="subtle"><strong>' + esc(a.name) + '</strong></a>'
        : '<strong>' + esc(a.name) + '</strong>';
      const cleanCls = a.cleanPercent >= 99 ? 'yes' : 'warn';
      const eloCell = typeof a.elo === 'number'
        ? '<strong>' + a.elo + '</strong>' + (
          typeof a.eloCi === 'number' ? ' <span class="muted">\\u00b1' + a.eloCi + '</span>' : ''
        )
        : '<span class="muted">—</span>';
      const brierCell = typeof a.brier === 'number'
        ? a.brier.toFixed(3)
        : '<span class="muted">—</span>';
      return '<tr>' +
        '<td>' + nameHtml + ' <code class="muted">' + esc(a.version) + '</code></td>' +
        '<td class="num">' + eloCell + '</td>' +
        '<td class="num">' + a.matches.toLocaleString('en-US') + '</td>' +
        '<td class="num"><strong>' + fmtHours(a.wallSeconds) + '</strong> ' +
          '<span class="muted">(' + a.sharePercent.toFixed(1) + '%)</span></td>' +
        '<td class="num">' + fmtHours(a.thinkSeconds) + ' ' +
          '<span class="muted">(' + Math.round(a.thinkPercent) + '%)</span></td>' +
        '<td class="num">' + a.meanTurnMillis + 'ms</td>' +
        '<td class="num">' + a.avgTurns.toFixed(1) + '</td>' +
        '<td class="num">' + brierCell + '</td>' +
        '<td class="num ' + cleanCls + '">' + a.cleanPercent.toFixed(1) + '%</td>' +
      '</tr>';
    }).join('');
  };

  document.querySelectorAll('input[name="agent-scope"]').forEach(r => {
    r.addEventListener('change', () => { scope = r.value; renderAgents(); });
  });
  document.querySelectorAll('th[data-sort]').forEach(th => {
    th.addEventListener('click', () => {
      const k = th.getAttribute('data-sort');
      if (sortKey === k) {
        sortDir *= -1;
      } else {
        sortKey = k;
        sortDir = (k === 'name' || k === 'brier' || k === 'meanTurnMillis') ? 1 : -1;
      }
      renderAgents();
    });
  });

  // 3. Sortable Ladders table
  const laddersTable = document.getElementById('stats-ladders-table');
  if (laddersTable) {
    let lCol = -1;
    let lAsc = false;
    laddersTable.querySelectorAll('th.sortable').forEach(th => {
      th.addEventListener('click', () => {
        const col = Number(th.dataset.col);
        const isNum = th.dataset.type === 'num';
        lAsc = lCol === col ? !lAsc : !isNum;
        lCol = col;
        const tbody = laddersTable.querySelector('tbody');
        if (!tbody) return;
        const trs = Array.from(tbody.querySelectorAll('tr'));
        trs.sort((a, b) => {
          const av = (a.children[col] && a.children[col].dataset.val) || '';
          const bv = (b.children[col] && b.children[col].dataset.val) || '';
          if (isNum) {
            const na = av === '' ? (lAsc ? 1e9 : -1e9) : Number(av);
            const nb = bv === '' ? (lAsc ? 1e9 : -1e9) : Number(bv);
            return (na - nb) * (lAsc ? 1 : -1);
          }
          return av.localeCompare(bv) * (lAsc ? 1 : -1);
        });
        trs.forEach(tr => tbody.appendChild(tr));
      });
    });
  }

  renderThroughput();
  renderAgents();
})();
`;

export function renderArenaPage(opts: {
  data: ArenaData;
  renderer: build.Renderer;
  style: string;
  liveTournament?: db.TournamentRow;
  restarting?: boolean;
}): string {
  const {data, renderer, style, liveTournament, restarting} = opts;
  const clientPayload = {
    ladders: data.ladders.map((l, idx) => ({
      slot: l.slot,
      name: l.name,
      color: ladderColor(l.slot, idx),
    })),
    daily: data.daily,
    agentsByScope: data.agentsByScope,
  };
  const safeJson = JSON.stringify(clientPayload).replace(/</g, '\\u003c');

  const endingColor = (reason: string) =>
    ENDING_META.find(e => e.reason === reason)?.color ?? 'rgb(var(--fg-base) / 35%)';

  const content = String(
    <>
      <section id='overview'>
        <div className='stats-kpi-grid'>
          <div
            className='stats-kpi-card'
            title='24h matches · 7-day daily average · all-time total'
          >
            <div className='muted stats-kpi-label'>Matches / Day</div>
            <div className='stats-kpi-val num'>{data.avgPerDay7d.toFixed(1)}</div>
            <div className='muted stats-kpi-sub'>
              {data.matches24h.toLocaleString('en-US')} / 24h ·{' '}
              {data.totalMatches.toLocaleString('en-US')} total
            </div>
          </div>
          <div
            className='stats-kpi-card'
            title='Average, median, and 95th percentile 2-game match wall-clock duration'
          >
            <div className='muted stats-kpi-label'>Avg Match</div>
            <div className='stats-kpi-val num'>{formatDuration(data.avgMatchSeconds)}</div>
            <div className='muted stats-kpi-sub'>
              p50 {formatDuration(data.medianMatchSeconds)} · p95{' '}
              {formatDuration(data.p95MatchSeconds)}
            </div>
          </div>
          <div
            className='stats-kpi-card'
            title='Total Arena wall-clock compute time and 7-day runner active utilization'
          >
            <div className='muted stats-kpi-label'>Wall-Clock</div>
            <div className='stats-kpi-val num'>{formatHours(data.totalWallSeconds)}</div>
            <div className='muted stats-kpi-sub'>
              {data.runnerActivePercent7d.toFixed(1)}% active (7d)
            </div>
          </div>
          <div
            className='stats-kpi-card'
            title='Games completed without timeout, crash, OOM, or invalid choice'
          >
            <div className='muted stats-kpi-label'>Clean Games</div>
            <div className={`stats-kpi-val num ${data.cleanPercent >= 99 ? 'yes' : 'warn'}`}>
              {data.cleanPercent.toFixed(1)}%
            </div>
            <div className='muted stats-kpi-sub'>
              {data.totalGames.toLocaleString('en-US')} games ·{' '}
              {data.totalTurns.toLocaleString('en-US')} turns
            </div>
          </div>
        </div>
      </section>

      <section id='throughput'>
        <div className='section-head'>
          <h3><a href='#throughput' className='subtle'>Throughput</a></h3>
          <div className='stats-controls'>
            <nav className='inline-nav' aria-label='Throughput metric'>
              <ul>
                <li>
                  <input type='radio' name='tp-metric' id='tp-matches' value='matches' checked />
                  <label htmlFor='tp-matches'>Matches</label>
                </li>
                {' — '}
                <li>
                  <input type='radio' name='tp-metric' id='tp-hours' value='hours' />
                  <label htmlFor='tp-hours'>Wall Hours</label>
                </li>
              </ul>
            </nav>
            <span className='muted' aria-hidden='true'>·</span>
            <nav className='inline-nav' aria-label='Throughput range'>
              <ul>
                <li>
                  <input type='radio' name='tp-range' id='tp-14' value='14' />
                  <label htmlFor='tp-14'>14d</label>
                </li>
                {' — '}
                <li>
                  <input type='radio' name='tp-range' id='tp-30' value='30' checked />
                  <label htmlFor='tp-30'>30d</label>
                </li>
                {' — '}
                <li>
                  <input type='radio' name='tp-range' id='tp-90' value='90' />
                  <label htmlFor='tp-90'>90d</label>
                </li>
              </ul>
            </nav>
          </div>
        </div>
        <div className='stats-legend'>
          {data.ladders.map((l, idx) => (
            <span className='stats-legend-item'>
              <i className='swatch' style={`background:${ladderColor(l.slot, idx)}`} />
              <tt>{l.name}</tt>
            </span>
          ))}
        </div>
        <figure className='chart' id='throughput-svg' />
      </section>

      <section id='ladders'>
        <h3><a href='#ladders' className='subtle'>Ladders</a></h3>
        <div className='table-wrap'>
          <table className='standings-table stats-table' id='stats-ladders-table'>
            <thead>
              <tr>
                <th className='sortable' data-col='0' data-type='str'>Ladder</th>
                <th className='num sortable' data-col='1' data-type='num'>Matches</th>
                <th
                  className='num sortable'
                  data-col='2'
                  data-type='num'
                  title='Matches completed in last 24h'
                >
                  24h
                </th>
                <th
                  className='num sortable'
                  data-col='3'
                  data-type='num'
                  title='7-day rolling matches per day'
                >
                  7d/d
                </th>
                <th
                  className='num sortable'
                  data-col='4'
                  data-type='num'
                  title='Average 2-game match duration'
                >
                  Avg
                </th>
                <th
                  className='num sortable'
                  data-col='5'
                  data-type='num'
                  title='Average turns per game'
                >
                  Turns
                </th>
                <th
                  className='num sortable'
                  data-col='6'
                  data-type='num'
                  title='Share of 2-game matches with a decisive winner (not 1–1 split)'
                >
                  Decisive
                </th>
                <th
                  className='num sortable'
                  data-col='7'
                  data-type='num'
                  title='Slot P1 win rate across swapped games'
                >
                  P1
                </th>
                <th
                  className='num sortable'
                  data-col='8'
                  data-type='num'
                  title='Total wall-clock time and share of Arena compute'
                >
                  Wall
                </th>
                <th
                  className='num sortable'
                  data-col='9'
                  data-type='num'
                  title='Games ending cleanly without faults'
                >
                  Clean
                </th>
              </tr>
            </thead>
            <tbody>
              {data.ladders.map((l, idx) => (
                <tr>
                  <td data-val={l.name.toLowerCase()}>
                    <i className='swatch' style={`background:${ladderColor(l.slot, idx)}`} />
                    <a href={l.href} className='subtle'><strong><tt>{l.name}</tt></strong></a>
                  </td>
                  <td className='num' data-val={String(l.matches)}>
                    {l.matches.toLocaleString('en-US')}
                  </td>
                  <td className='num' data-val={String(l.matches24h)}>
                    <strong>{l.matches24h.toLocaleString('en-US')}</strong>
                  </td>
                  <td className='num' data-val={l.avgPerDay7d.toFixed(2)}>
                    {l.avgPerDay7d.toFixed(1)}
                  </td>
                  <td className='num' data-val={l.avgMatchSeconds.toFixed(2)}>
                    {formatDuration(l.avgMatchSeconds)}
                  </td>
                  <td className='num' data-val={l.avgTurns.toFixed(2)}>{l.avgTurns.toFixed(1)}</td>
                  <td className='num' data-val={l.decisivePercent.toFixed(2)}>
                    {l.decisivePercent.toFixed(1)}%
                  </td>
                  <td
                    className='num muted'
                    data-val={
                      l.p1SlotWinPercent !== undefined ? l.p1SlotWinPercent.toFixed(2) : ''
                    }
                  >
                    {formatPct(l.p1SlotWinPercent)}
                  </td>
                  <td className='num' data-val={l.wallSeconds.toFixed(2)}>
                    <strong>{formatHours(l.wallSeconds)}</strong>{' '}
                    <span className='muted'>({l.arenaSharePercent.toFixed(1)}%)</span>
                  </td>
                  <td
                    className={`num ${l.cleanPercent >= 99 ? 'yes' : 'warn'}`}
                    data-val={l.cleanPercent.toFixed(2)}
                  >
                    {l.cleanPercent.toFixed(1)}%
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {data.endings.length > 0 && (
        <section id='endings'>
          <h3><a href='#endings' className='subtle'>Endings</a></h3>
          <div className='endings-bar' role='img' aria-label='Game endings distribution'>
            {data.endings.map(e => (
              <span
                style={
                  `width:${Math.max(e.percent, 0.5).toFixed(2)}%;` +
                  `background:${endingColor(e.reason)}`
                }
                title={`${e.label}: ${e.count.toLocaleString('en-US')} (${e.percent.toFixed(2)}%)`}
              />
            ))}
          </div>
          <div className='stats-legend'>
            {data.endings.map(e => (
              <span className='stats-legend-item'>
                <i className='swatch' style={`background:${endingColor(e.reason)}`} />
                <strong>{e.label}</strong>{' '}
                <span className='muted num'>
                  {e.count.toLocaleString('en-US')} ({e.percent.toFixed(1)}%)
                </span>
              </span>
            ))}
          </div>
        </section>
      )}

      <section id='agents'>
        <div className='section-head'>
          <h3><a href='#agents' className='subtle'>Agents</a></h3>
          <nav className='inline-nav' aria-label='Agent stats ladder filter'>
            <ul>
              <li>
                <input type='radio' name='agent-scope' id='as-all' value='all' checked />
                <label htmlFor='as-all'>All</label>
              </li>
              {data.ladders.map(l => (
                <>
                  {' — '}
                  <li>
                    <input
                      type='radio'
                      name='agent-scope'
                      id={`as-${l.slot}`}
                      value={l.slot}
                    />
                    <label htmlFor={`as-${l.slot}`}>{l.name}</label>
                  </li>
                </>
              ))}
            </ul>
          </nav>
        </div>
        <figure
          className='chart'
          id='scatter-svg'
          title={
            'Elo vs. mean turn latency (log scale); dot area scales with wall-clock time; ' +
            'dashed line marks Pareto frontier'
          }
        />
        <div className='table-wrap'>
          <table className='standings-table stats-table'>
            <thead>
              <tr>
                <th className='sortable' data-sort='name'>Agent</th>
                <th
                  className='num sortable'
                  data-sort='elo'
                  title='MAP Davidson Elo ± 95% CI (highest-LCB ladder under All)'
                >
                  Elo
                </th>
                <th className='num sortable' data-sort='matches' title='Completed matches'>
                  Matches
                </th>
                <th
                  className='num sortable'
                  data-sort='wallSeconds'
                  title='Match wall-clock time and share'
                >
                  Wall
                </th>
                <th
                  className='num sortable'
                  data-sort='thinkSeconds'
                  title='Self think time while active (not SIGSTOP-paused)'
                >
                  Think
                </th>
                <th
                  className='num sortable'
                  data-sort='meanTurnMillis'
                  title='Mean turn decision latency'
                >
                  Turn
                </th>
                <th className='num sortable' data-sort='avgTurns' title='Average turns per game'>
                  Turns
                </th>
                <th
                  className='num sortable'
                  data-sort='brier'
                  title={
                    'Mean per-turn /info win-probability Brier score across all turns ' +
                    '(lower is better)'
                  }
                >
                  Brier
                </th>
                <th
                  className='num sortable'
                  data-sort='cleanPercent'
                  title='Clean games without faults'
                >
                  Clean
                </th>
              </tr>
            </thead>
            <tbody id='stats-agents-body' />
          </table>
        </div>
      </section>

      <div id='stats-tooltip' className='stats-tooltip hide' />
      <script id='arena-stats-data' type='application/json'>{util.raw(safeJson)}</script>
      <script>{util.raw(ARENA_STATS_CLIENT_SCRIPT)}</script>
    </>
  );

  const header = build.injectLiveBanner(
    build.header(<a href='/arena/' className='subtle'>Stats</a>),
    liveTournament,
    restarting
  );
  return renderer.render({
    id: 'stats',
    title: 'Arena Stats | pkmn.ai',
    header,
    path: '/arena/stats/',
    style,
    content,
  });
}
