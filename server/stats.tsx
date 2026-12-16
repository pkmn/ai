import {Team} from '@pkmn/sets';

import * as db from '../db';
import {RANKED_MAX_SE, isEntryRanked} from '../db/ladder-entries';
import * as build from '../static/build';
import * as fmt from '../static/ui/format';
import * as statsUi from '../static/ui/stats';
import * as util from '../static/util';
import {getDex} from '../teams';

import * as arena from './arena';
import {bundleClient} from './bundle';
import * as ratings from './ratings';
import {normalizeCanonicalPacked, parsePoolTeamLabel} from './teams';

export type AgentHrefResolver = (
  slug: string,
  name: string,
  ladder?: db.LadderRow,
  version?: string
) => string | undefined;

export interface LadderThroughputDay {
  daySeconds: number;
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
  avgMatchSeconds: number;
  medianMatchSeconds: number;
  p95MatchSeconds: number;
  avgTurns: number;
  decisivePercent: number;
  wallSeconds: number;
  arenaSharePercent: number;
  cleanPercent: number;
}

export interface AgentComputeRow {
  agentId: number;
  versionId?: number;
  slug: string;
  name: string;
  version: string;
  href?: string;
  active?: boolean;
  best?: boolean;
  secondary?: boolean;
  provisional?: boolean;
  elo?: number;
  eloCi?: number;
  matches: number;
  wallSeconds: number;
  sharePercent: number;
  thinkSeconds: number;
  thinkPercent: number;
  teamPreviewMillis?: number;
  meanTurnMillis: number;
  avgTurns: number;
  decisivePercent: number;
  brier?: number;
  brierDelta?: number;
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
  versionId?: number;
  slug: string;
  name: string;
  version: string;
  href?: string;
  active?: boolean;
  best?: boolean;
  secondary?: boolean;
  provisional?: boolean;
  matches: number;
  expectedOwnPercent?: number;
  own: FamiliarityBucket;
  opp: FamiliarityBucket;
  unknown: FamiliarityBucket;
  pilotOwnPercent?: number;
  faceOwnPercent?: number;
  edgeDelta?: number;
}

export interface IndividualTeam {
  teamIndex: number;
  species: string[];
  paste?: string;
  games: number;
  neutralPercent?: number;
  mirrorWins: number;
  mirrorLosses: number;
}

export interface PoolsBatchInfo {
  size: number;
  matches: number;
  updatedAt?: number;
}

export interface PoolStrengthRow {
  agentId: number;
  slug: string;
  name: string;
  href?: string;
  active?: boolean;
  best?: boolean;
  provisional?: boolean;
  games?: number;
  neutralGames?: number;
  neutralPercent?: number;
  mirrorWins?: number;
  mirrorLosses?: number;
  netWinPercent?: number;
  authorGames?: number;
  authorPercent?: number;
  authorDelta?: number;
  allGamesPercent?: number;
  teams?: IndividualTeam[];
}

export interface LadderData {
  ladderId: string;
  slot: db.LadderSlot;
  name: string;
  teamMode: db.TeamMode;
  generatedAt: number;
  summary: LadderSummary;
  agents: AgentComputeRow[];
  records: statsUi.AgentRecordRow[];
  highlights: statsUi.MatchRecordHighlight[];
  familiarity?: FamiliarityRow[];
  poolStrength?: PoolStrengthRow[];
  expectedOwnPercent?: number;
  poolsPublic: boolean;
  poolsBatch?: PoolsBatchInfo;
}

export interface ArenaData {
  generatedAt: number;
  totalMatches: number;
  totalGames: number;
  totalTurns: number;
  matches24h: number;
  avgPerDay7d: number;
  avgMatchSeconds: number;
  medianMatchSeconds: number;
  p95MatchSeconds: number;
  totalWallSeconds: number;
  runnerActivePercent7d: number;
  cleanPercent: number;
  ladders: LadderSummary[];
  daily: LadderThroughputDay[];
  endings: EndReasonCount[];
  agentsByScope: Record<string, AgentComputeRow[]>;
  recordsByScope: Record<string, statsUi.AgentRecordRow[]>;
  highlightsByScope: Record<string, statsUi.MatchRecordHighlight[]>;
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
  brierDelta?: number;
  cleanPercent: number;
  familiarity?: FamiliarityRow;
  poolStrength?: PoolStrengthRow;
  poolRank?: number;
  poolTotal?: number;
  expectedOwnPercent?: number;
  poolsPublic?: boolean;
  poolsBatch?: PoolsBatchInfo;
  generatedAt?: number;
}

export const POOLS_BATCH_SIZE = 50;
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

function ladderColor(slot: string, index = 0): string {
  return LADDER_COLORS[slot] ?? FALLBACK_COLORS[index % FALLBACK_COLORS.length];
}

function formatDuration(seconds: number): string {
  return util.formatElapsedSeconds(Math.round(seconds));
}

const formatHours = fmt.formatHours;
const formatSignedBrier = fmt.formatSignedBrier;

function formatPct(value: number | undefined, digits = 1): string {
  return value === undefined ? '—' : `${value.toFixed(digits)}%`;
}

function formatSignedPct(value: number | undefined, digits = 1): string {
  if (value === undefined) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(digits)}%`;
}

function formatRelativeAge(nowSeconds: number, ts: number): string {
  const diff = Math.max(0, nowSeconds - ts);
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < DAY_SECONDS) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / DAY_SECONDS)}d ago`;
}

function quantile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const pos = Math.min(sorted.length - 1, Math.max(0, p * (sorted.length - 1)));
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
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

// Per-game head-to-head Brier difference `BS(p1) - BS(p2)` restricted to shared turns where both
// sides reported `/info win`. Because both agents evaluate the exact same game trajectory and
// outcome on each shared turn, the irreducible Bayes risk `q_t (1 - q_t)` cancels identically.
function gamePairedBrierDelta(
  history: readonly db.WinHistoryPoint[] | undefined,
  p1Outcome: ratings.GameOutcome
): number | undefined {
  if (!history || history.length === 0) return undefined;
  const p1Actual = outcomeScore(p1Outcome);
  const p2Actual = 1 - p1Actual;
  let sum = 0;
  let count = 0;
  for (const pt of history) {
    if (
      pt.p1 === undefined || !Number.isFinite(pt.p1) ||
      pt.p2 === undefined || !Number.isFinite(pt.p2)
    ) continue;
    const d1 = pt.p1 - p1Actual;
    const d2 = pt.p2 - p2Actual;
    sum += d1 * d1 - d2 * d2;
    count++;
  }
  return count > 0 ? sum / count : undefined;
}

interface PairedBrierEdge {
  count: number;
  sum: number;
}

type PairedBrierGraph = Map<number, Map<number, PairedBrierEdge>>;

function addPairedBrierEdge(graph: PairedBrierGraph, a: number, b: number, delta: number): void {
  let ma = graph.get(a);
  if (!ma) {
    ma = new Map();
    graph.set(a, ma);
  }
  const ab = ma.get(b);
  if (ab) {
    ab.count++;
    ab.sum += delta;
  } else {
    ma.set(b, {count: 1, sum: delta});
  }

  let mb = graph.get(b);
  if (!mb) {
    mb = new Map();
    graph.set(b, mb);
  }
  const ba = mb.get(a);
  if (ba) {
    ba.count++;
    ba.sum -= delta;
  } else {
    mb.set(a, {count: 1, sum: -delta});
  }
}

// Solves weighted least squares `beta_i - beta_j ≈ delta_ij` independently per connected component
// with the exact zero-mean gauge `sum(beta) = 0`. Pinning `A = L + (1/k) 11^T` makes `A` strictly
// SPD on each connected component without introducing shrinkage bias (since `1^T b = 0`), removing
// opponent-schedule imbalance while preserving strict propriety on every game.
function solvePairedBrierDeltas(graph: PairedBrierGraph): Map<number, number> {
  const result = new Map<number, number>();
  const visited = new Set<number>();

  for (const start of graph.keys()) {
    if (visited.has(start)) continue;
    const nodes: number[] = [start];
    visited.add(start);
    for (const node of nodes) {
      const neighbors = graph.get(node);
      if (!neighbors) continue;
      for (const next of neighbors.keys()) {
        if (!visited.has(next)) {
          visited.add(next);
          nodes.push(next);
        }
      }
    }
    const k = nodes.length;
    if (k < 2) continue;

    const indexByNode = new Map<number, number>();
    for (let i = 0; i < k; i++) indexByNode.set(nodes[i], i);

    const A = new Float64Array(k * k);
    A.fill(1 / k);
    const b = new Float64Array(k);
    for (let i = 0; i < k; i++) {
      const neighbors = graph.get(nodes[i])!;
      let diag = 0;
      let rhs = 0;
      for (const [neighbor, edge] of neighbors) {
        const j = indexByNode.get(neighbor)!;
        diag += edge.count;
        rhs += edge.sum;
        A[i * k + j] -= edge.count;
      }
      A[i * k + i] += diag;
      b[i] = rhs;
    }

    const L = new Float64Array(k * k);
    for (let i = 0; i < k; i++) {
      for (let j = 0; j <= i; j++) {
        let sum = A[i * k + j];
        for (let m = 0; m < j; m++) sum -= L[i * k + m] * L[j * k + m];
        L[i * k + j] = i === j ? Math.sqrt(Math.max(sum, 1e-12)) : sum / L[j * k + j];
      }
    }
    const y = new Float64Array(k);
    for (let i = 0; i < k; i++) {
      let sum = b[i];
      for (let m = 0; m < i; m++) sum -= L[i * k + m] * y[m];
      y[i] = sum / L[i * k + i];
    }
    const x = new Float64Array(k);
    for (let i = k - 1; i >= 0; i--) {
      let sum = y[i];
      for (let m = i + 1; m < k; m++) sum -= L[m * k + i] * x[m];
      x[i] = sum / L[i * k + i];
    }
    for (let i = 0; i < k; i++) result.set(nodes[i], x[i]);
  }
  return result;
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
    for (const g of m.games) {
      const reason = normalizeEndReason(g.endReason);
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
  versionId?: number;
  slug: string;
  name: string;
  version: string;
  ladderId?: string;
  multiLadder: boolean;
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
  previewSum: number;
  previewMatches: number;
  turnMillisSum: number;
  latestCompletedAt: number;
}

function aggregateAgents(
  matches: readonly db.MatchMetricRow[],
  entriesByVersion: ReadonlyMap<number, db.LeaderboardEntryView>,
  resolveHref: AgentHrefResolver | undefined,
  totalScopeWallSeconds: number,
  filterVersionId?: number,
  classifiedByVersion?: ReadonlyMap<number, arena.ClassifiedLadderEntry>,
  ladderById?: ReadonlyMap<string, db.LadderRow>
): AgentComputeRow[] {
  const byKey = new Map<number, AgentAccum>();
  const pairedGraph: PairedBrierGraph = new Map();
  const perVersion = classifiedByVersion !== undefined;
  const pairKey = (p: db.MatchMetricPlayer): number =>
    perVersion || filterVersionId !== undefined ? p.versionId : p.agentId;
  const getAcc = (
    agentId: number,
    slug: string,
    name: string,
    version: string,
    versionId: number,
    ladderId: string,
    completedAt: number
  ): AgentAccum => {
    const key = perVersion ? versionId : agentId;
    let acc = byKey.get(key);
    const entry = entriesByVersion.get(versionId);
    if (!acc) {
      acc = {
        agentId,
        ...(perVersion ? {versionId} : {}),
        slug,
        name,
        version,
        ladderId,
        multiLadder: false,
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
        previewSum: 0,
        previewMatches: 0,
        turnMillisSum: 0,
        latestCompletedAt: completedAt,
      };
      byKey.set(key, acc);
    } else {
      if (acc.ladderId !== ladderId) acc.multiLadder = true;
      if (!perVersion && completedAt >= acc.latestCompletedAt) {
        acc.version = version;
        acc.latestCompletedAt = completedAt;
        if (entry) {
          acc.elo = entry.elo;
          acc.eloSe = entry.se;
        }
      }
    }
    return acc;
  };

  for (const m of matches) {
    const [g1, g2] = m.games;
    const k1 = pairKey(m.p1);
    const k2 = pairKey(m.p2);
    if (k1 !== k2) {
      const d1 = gamePairedBrierDelta(g1.winHistory, g1.outcome);
      if (d1 !== undefined) addPairedBrierEdge(pairedGraph, k1, k2, d1);
      const d2 = gamePairedBrierDelta(g2.winHistory, g2.outcome);
      if (d2 !== undefined) addPairedBrierEdge(pairedGraph, k1, k2, d2);
    }
    const sides: Array<{
      side: 'p1' | 'p2';
      player: db.MatchMetricPlayer;
      g1Outcome: ratings.GameOutcome;
      g2Outcome: ratings.GameOutcome;
    }> = [
      {
        side: 'p1',
        player: m.p1,
        g1Outcome: g1.outcome,
        g2Outcome: g2.outcome,
      },
      {
        side: 'p2',
        player: m.p2,
        g1Outcome: g1.outcome === 'W' ? 'L' : g1.outcome === 'L' ? 'W' : 'T',
        g2Outcome: g2.outcome === 'W' ? 'L' : g2.outcome === 'L' ? 'W' : 'T',
      },
    ];
    for (const s of sides) {
      const p = s.player;
      if (filterVersionId !== undefined && p.versionId !== filterVersionId) continue;
      const acc = getAcc(
        p.agentId,
        p.slug,
        p.name,
        p.version,
        p.versionId,
        m.ladderId,
        m.completedAt
      );
      acc.matches++;
      acc.wallSeconds += m.wallSeconds;
      acc.thinkSeconds += p.thinkSeconds;
      if (p.teamPreviewMillis !== undefined) {
        acc.previewSum += p.teamPreviewMillis;
        acc.previewMatches++;
      }
      acc.turnMillisSum += p.meanTurnMillis;
      acc.turnsSum += (g1.turns + g2.turns) / 2;
      if (m.category === 'WL' || m.category === 'LW' || m.category === 'TT') acc.splits++;

      const g1Clean = CLEAN_REASONS.has(normalizeEndReason(g1.endReason)) ||
        s.g1Outcome !== 'L';
      const g2Clean = CLEAN_REASONS.has(normalizeEndReason(g2.endReason)) ||
        s.g2Outcome !== 'L';
      acc.totalGames += 2;
      if (g1Clean) acc.cleanGames++;
      if (g2Clean) acc.cleanGames++;

      const b1 = gameBrier(g1.winHistory, s.side, outcomeScore(s.g1Outcome));
      if (b1 !== undefined) {
        acc.brierSum += b1;
        acc.brierGames++;
      }
      const b2 = gameBrier(g2.winHistory, s.side, outcomeScore(s.g2Outcome));
      if (b2 !== undefined) {
        acc.brierSum += b2;
        acc.brierGames++;
      }
    }
  }

  // Prefer the played champion entry's highest-Elo (non-provisional first) when aggregating.
  const championByAgent = new Map<number, db.LeaderboardEntryView>();
  if (!perVersion) {
    for (const e of entriesByVersion.values()) {
      if (e.role === 'champion' && e.matches > 0) {
        const prev = championByAgent.get(e.agentId);
        const better = !prev ||
          (isEntryRanked(e) && !isEntryRanked(prev)) ||
          (isEntryRanked(e) === isEntryRanked(prev) &&
            (e.elo > prev.elo || (e.elo === prev.elo && e.se < prev.se)));
        if (better) championByAgent.set(e.agentId, e);
      }
    }
  }

  const pairedBrierDeltas = solvePairedBrierDeltas(pairedGraph);

  const denom = totalScopeWallSeconds * 2;
  const rows: AgentComputeRow[] = [];
  for (const acc of byKey.values()) {
    const champ = !perVersion && filterVersionId === undefined
      ? championByAgent.get(acc.agentId)
      : undefined;
    const cls = acc.versionId !== undefined ? classifiedByVersion?.get(acc.versionId) : undefined;
    const elo = champ?.elo ?? acc.elo;
    const eloSe = champ?.se ?? acc.eloSe;
    const teamPreviewMillis = acc.previewMatches > 0
      ? acc.previewSum / acc.previewMatches
      : undefined;
    const meanTurnMillis = acc.matches > 0 ? acc.turnMillisSum / acc.matches : 0;
    const brierDeltaKey = perVersion ? acc.versionId! : (filterVersionId ?? acc.agentId);
    const brierDelta = pairedBrierDeltas.get(brierDeltaKey);
    const rowVersion = champ?.version ?? acc.version;
    const rowLadder = !acc.multiLadder && acc.ladderId
      ? ladderById?.get(acc.ladderId)
      : undefined;
    rows.push({
      agentId: acc.agentId,
      ...(acc.versionId !== undefined ? {versionId: acc.versionId} : {}),
      slug: acc.slug,
      name: acc.name,
      version: rowVersion,
      href: resolveHref?.(acc.slug, acc.name, rowLadder, rowVersion),
      ...(perVersion ? {
        active: cls?.isEffectiveActive ?? false,
        best: cls?.isBestOverall ?? false,
        secondary: cls?.isSecondaryActive ?? false,
        provisional: cls?.isProvisional ?? false,
      } : {}),
      ...(elo !== undefined ? {elo: Math.round(elo)} : {}),
      ...(eloSe !== undefined ? {eloCi: Math.round(1.96 * eloSe)} : {}),
      matches: acc.matches,
      wallSeconds: acc.wallSeconds,
      sharePercent: denom > 0 ? (acc.wallSeconds / denom) * 100 : 0,
      thinkSeconds: acc.thinkSeconds,
      thinkPercent: acc.wallSeconds > 0
        ? Math.min(100, (acc.thinkSeconds / acc.wallSeconds) * 100)
        : 0,
      ...(teamPreviewMillis !== undefined
        ? {teamPreviewMillis: Math.round(teamPreviewMillis)}
        : {}),
      meanTurnMillis: Math.round(meanTurnMillis),
      avgTurns: acc.matches > 0 ? acc.turnsSum / acc.matches : 0,
      decisivePercent: acc.matches > 0 ? ((acc.matches - acc.splits) / acc.matches) * 100 : 0,
      ...(acc.brierGames > 0 ? {brier: acc.brierSum / acc.brierGames} : {}),
      ...(brierDelta !== undefined ? {brierDelta} : {}),
      cleanPercent: acc.totalGames > 0 ? (acc.cleanGames / acc.totalGames) * 100 : 100,
    });
  }

  return rows.sort((a, b) => (
    (b.elo ?? -Infinity) - (a.elo ?? -Infinity) ||
    b.wallSeconds - a.wallSeconds ||
    a.name.localeCompare(b.name) ||
    a.version.localeCompare(b.version)
  ));
}

function summarizeLadderMatches(
  ladder: db.LadderRow,
  matches: readonly db.MatchMetricRow[],
  totalArenaWallSeconds: number,
  nowSeconds: number
): LadderSummary {
  const total = matches.length;
  const endTs = ladder.status === 'archived' && ladder.archivedAt ? ladder.archivedAt : nowSeconds;
  const cutoff24 = endTs - DAY_SECONDS;
  const cutoff7d = endTs - 7 * DAY_SECONDS;

  let matches24h = 0;
  let matches7d = 0;
  let wallSeconds = 0;
  let turnsSum = 0;
  let splits = 0;
  const durations: number[] = [];

  for (const m of matches) {
    const [g1, g2] = m.games;
    if (m.completedAt >= cutoff24) matches24h++;
    if (m.completedAt >= cutoff7d) matches7d++;
    wallSeconds += m.wallSeconds;
    durations.push(m.wallSeconds);
    turnsSum += (g1.turns + g2.turns) / 2;
    if (m.category === 'WL' || m.category === 'LW' || m.category === 'TT') splits++;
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
    avgMatchSeconds: total > 0 ? wallSeconds / total : 0,
    medianMatchSeconds: quantile(durations, 0.5),
    p95MatchSeconds: quantile(durations, 0.95),
    avgTurns: total > 0 ? turnsSum / total : 0,
    decisivePercent: total > 0 ? ((total - splits) / total) * 100 : 0,
    wallSeconds,
    arenaSharePercent: denom > 0 ? (wallSeconds / denom) * 100 : 0,
    cleanPercent,
  };
}

interface PoolFamiliarityAccum {
  agentId: number;
  versionId?: number;
  slug: string;
  name: string;
  version: string;
  matches: number;
  sameProjectMatches: number;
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

function parsePoolTeam(
  rawTeam: string,
  format: string
): {species: string[]; paste?: string} {
  const trimmed = rawTeam.trim();
  const isPacked = trimmed.includes('|');
  if (trimmed) {
    const dex = getDex(format);
    try {
      const parsed = isPacked
        ? Team.unpack(trimmed, dex)
        : Team.import(trimmed, dex);
      if (parsed) {
        const exported = parsed.export().trim();
        const paste = exported || (isPacked ? undefined : trimmed);
        if (parsed.team.length > 0) {
          return {
            species: parsed.team
              .map(s => s.species || s.name)
              .filter((n): n is string => Boolean(n)),
            paste,
          };
        }
        return {species: [], paste};
      }
    } catch {}
  }
  const species = isPacked
    ? rawTeam
      .split(']')
      .map(slot => {
        const parts = slot.split('|');
        return (parts[1] || parts[0] || '').trim();
      })
      .filter(Boolean)
    : [];
  return {species, paste: trimmed && !isPacked ? trimmed : undefined};
}

function computePoolsAnalytics(opts: {
  db: db.Database;
  ladder: db.LadderRow;
  matches: readonly db.MatchMetricRow[];
  entries: readonly db.LeaderboardEntryView[];
  resolveHref?: AgentHrefResolver;
  filterVersionId?: number;
  classifiedByVersion?: ReadonlyMap<number, arena.ClassifiedLadderEntry>;
}): {
  familiarity: FamiliarityRow[];
  poolStrength: PoolStrengthRow[];
  expectedOwnPercent?: number;
  poolsPublic: boolean;
  poolsBatch?: PoolsBatchInfo;
} {
  const {
    db: database,
    ladder,
    matches,
    entries,
    resolveHref,
    filterVersionId,
    classifiedByVersion,
  } = opts;
  const perVersion = classifiedByVersion !== undefined;
  const roster = database.getActiveRosterForLadder(ladder.id);
  const poolsPublic = arena.isPoolsLadderPublic(ladder);
  const poolBatchCount = poolsPublic
    ? matches.length
    : Math.floor(matches.length / POOLS_BATCH_SIZE) * POOLS_BATCH_SIZE;
  const poolsBatch: PoolsBatchInfo | undefined = !poolsPublic
    ? {
      size: POOLS_BATCH_SIZE,
      matches: matches.length,
      ...(poolBatchCount > 0 ? {updatedAt: matches[poolBatchCount - 1].completedAt} : {}),
    }
    : undefined;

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
  if (poolBatchCount > 0) {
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

  const famByKey = new Map<number, PoolFamiliarityAccum>();
  const getFam = (
    agentId: number,
    versionId: number,
    slug: string,
    name: string,
    version: string
  ): PoolFamiliarityAccum => {
    const key = perVersion ? versionId : agentId;
    let acc = famByKey.get(key);
    if (!acc) {
      acc = {
        agentId,
        ...(perVersion ? {versionId} : {}),
        slug,
        name,
        version: perVersion ? version : (versionByAgent.get(agentId) ?? version),
        matches: 0,
        sameProjectMatches: 0,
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
      famByKey.set(key, acc);
    }
    return acc;
  };

  interface PoolAccum {
    agentId: number;
    games: number;
    allScore: number;
    neutralGames: number;
    neutralScore: number;
    mirrorWins: number;
    mirrorLosses: number;
    authorGames: number;
    authorScore: number;
    authorExpected: number;
    byTeam: Map<number, {
      teamIndex: number;
      packed: string;
      games: number;
      neutralGames: number;
      neutralScore: number;
      mirrorWins: number;
      mirrorLosses: number;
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
        mirrorWins: 0,
        mirrorLosses: 0,
        authorGames: 0,
        authorScore: 0,
        authorExpected: 0,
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

  for (let matchIdx = 0; matchIdx < matches.length; matchIdx++) {
    const m = matches[matchIdx];
    const [g1, g2] = m.games;
    if (!agentInfo.has(m.p1.agentId)) {
      agentInfo.set(m.p1.agentId, {slug: m.p1.slug, name: m.p1.name});
    }
    if (!agentInfo.has(m.p2.agentId)) {
      agentInfo.set(m.p2.agentId, {slug: m.p2.slug, name: m.p2.name});
    }

    const p1Score = matchScoreForP1(m.category);
    const p2Score = 1 - p1Score;
    const ternary = ratings.toTernaryMatchOutcome(m.category);
    const l1 = parsePoolTeamLabel(m.p1.teamLabel).knownTo;
    const l2 = parsePoolTeamLabel(m.p2.teamLabel).knownTo;
    const civilWar = m.p1.agentId === m.p2.agentId;

    // 1. Familiarity splits
    if (filterVersionId === undefined || m.p1.versionId === filterVersionId) {
      const f1 = getFam(m.p1.agentId, m.p1.versionId, m.p1.slug, m.p1.name, m.p1.version);
      f1.matches++;
      if (civilWar) f1.sameProjectMatches++;
      const p1OwnsT1 = l1 === 'P1' || (civilWar && l1 === 'P2');
      const p1OwnsT2 = l2 === 'P1' || (civilWar && l2 === 'P2');
      const b1 = p1OwnsT1 || p1OwnsT2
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

      if (p1OwnsT1) {
        f1.pilotOwnScore += outcomeScore(g1.outcome);
        f1.pilotOwnGames++;
        f1.faceOwnScore += outcomeScore(g2.outcome);
        f1.faceOwnGames++;
      } else if (p1OwnsT2) {
        f1.faceOwnScore += outcomeScore(g1.outcome);
        f1.faceOwnGames++;
        f1.pilotOwnScore += outcomeScore(g2.outcome);
        f1.pilotOwnGames++;
      }
    }

    if (filterVersionId === undefined || m.p2.versionId === filterVersionId) {
      const f2 = getFam(m.p2.agentId, m.p2.versionId, m.p2.slug, m.p2.name, m.p2.version);
      f2.matches++;
      if (civilWar) f2.sameProjectMatches++;
      const p2OwnsT1 = l1 === 'P2' || (civilWar && l1 === 'P1');
      const p2OwnsT2 = l2 === 'P2' || (civilWar && l2 === 'P1');
      const b2 = p2OwnsT1 || p2OwnsT2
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

      const g1P2 = 1 - outcomeScore(g1.outcome);
      const g2P2 = 1 - outcomeScore(g2.outcome);
      if (p2OwnsT2) {
        f2.pilotOwnScore += g1P2;
        f2.pilotOwnGames++;
        f2.faceOwnScore += g2P2;
        f2.faceOwnGames++;
      } else if (p2OwnsT1) {
        f2.faceOwnScore += g1P2;
        f2.faceOwnGames++;
        f2.pilotOwnScore += g2P2;
        f2.pilotOwnGames++;
      }
    }

    // 2. Pool Strength ("Whose teams are winning?") — batched while active to prevent
    //    per-match deanonymization of hidden third-party team authors.
    if (matchIdx >= poolBatchCount) continue;
    const t1 = resolveAuthorAndTeam(m.p1.teamLabel, m.p1.agentId, m.p2.agentId);
    const t2 = resolveAuthorAndTeam(m.p2.teamLabel, m.p1.agentId, m.p2.agentId);
    const p1Elo = m.p1.eloBefore ?? eloByVersion.get(m.p1.versionId) ?? 1500;
    const p2Elo = m.p2.eloBefore ?? eloByVersion.get(m.p2.versionId) ?? 1500;
    const g1T1Score = outcomeScore(g1.outcome);
    const g2T1Score = 1 - outcomeScore(g2.outcome);
    const t1Sum = g1T1Score + g2T1Score;
    const t1MirrorWin = t1Sum > 1;
    const t2MirrorWin = t1Sum < 1;

    const recordTeamSlot = (slot: {
      info: {authorId?: number; teamIndex?: number; packed?: string};
      g1PilotAgentId: number;
      g1OppAgentId: number;
      g1PilotElo: number;
      g1OppElo: number;
      g1Win: number;
      g2Win: number;
      mirrorWin: boolean;
      mirrorLoss: boolean;
    }) => {
      const {
        info, g1PilotAgentId, g1OppAgentId, g1PilotElo, g1OppElo, g1Win, g2Win,
        mirrorWin, mirrorLoss,
      } = slot;
      if (info.authorId === undefined) return;
      const pool = getPool(info.authorId);
      const authorId = info.authorId;
      pool.games += 2;
      pool.allScore += g1Win + g2Win;
      if (mirrorWin) pool.mirrorWins++;
      if (mirrorLoss) pool.mirrorLosses++;

      const isNeutral = g1PilotAgentId !== authorId && g1OppAgentId !== authorId;
      const isAuthorCivilWar = g1PilotAgentId === authorId && g1OppAgentId === authorId;
      const g1Exp = eloExpected(g1PilotElo, g1OppElo);
      const g2Exp = 1 - g1Exp;
      if (isNeutral) {
        pool.neutralGames += 2;
        pool.neutralScore += g1Win + g2Win;
      } else if (!isAuthorCivilWar && g1PilotAgentId === authorId) {
        pool.authorGames++;
        pool.authorScore += g1Win;
        pool.authorExpected += g1Exp;
      } else if (!isAuthorCivilWar && g1OppAgentId === authorId) {
        pool.authorGames++;
        pool.authorScore += g2Win;
        pool.authorExpected += g2Exp;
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
            mirrorWins: 0,
            mirrorLosses: 0,
          };
          pool.byTeam.set(info.teamIndex, tm);
        }
        tm.games += 2;
        if (isNeutral) {
          tm.neutralGames += 2;
          tm.neutralScore += g1Win + g2Win;
        }
        if (mirrorWin) tm.mirrorWins++;
        if (mirrorLoss) tm.mirrorLosses++;
      }
    };

    recordTeamSlot({
      info: t1,
      g1PilotAgentId: m.p1.agentId,
      g1OppAgentId: m.p2.agentId,
      g1PilotElo: p1Elo,
      g1OppElo: p2Elo,
      g1Win: g1T1Score,
      g2Win: g2T1Score,
      mirrorWin: t1MirrorWin,
      mirrorLoss: t2MirrorWin,
    });
    recordTeamSlot({
      info: t2,
      g1PilotAgentId: m.p2.agentId,
      g1OppAgentId: m.p1.agentId,
      g1PilotElo: p2Elo,
      g1OppElo: p1Elo,
      g1Win: 1 - g1T1Score,
      g2Win: 1 - g2T1Score,
      mirrorWin: t2MirrorWin,
      mirrorLoss: t1MirrorWin,
    });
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

  const activePoolCount = ladder.status === 'active'
    ? database.getPlayableRosterForLadder(ladder.id, ladder.status).length
    : roster.length;
  const expectedOwnPercent = activePoolCount >= 4 ? (2 / activePoolCount) * 100 : undefined;

  const famRows: FamiliarityRow[] = [...famByKey.values()].map(f => {
    const own = toBucket(f.buckets.own, f.matches);
    const opp = toBucket(f.buckets.opp, f.matches);
    const unknown = toBucket(f.buckets.unknown, f.matches);
    const edgeDelta = own.scorePercent !== undefined && opp.scorePercent !== undefined
      ? own.scorePercent - opp.scorePercent
      : undefined;
    const cls = f.versionId !== undefined ? classifiedByVersion?.get(f.versionId) : undefined;
    // Intra-project matches (e.g. Champion vs. same-project 1500-Elo anchor or Challenger) share
    // one seasonal team pool, so `samplePoolsPair` deals two third-party rosters (0/0/100%).
    const rowExpectedOwnPercent = expectedOwnPercent !== undefined && f.matches > 0
      ? expectedOwnPercent * ((f.matches - f.sameProjectMatches) / f.matches)
      : undefined;
    return {
      agentId: f.agentId,
      ...(f.versionId !== undefined ? {versionId: f.versionId} : {}),
      slug: f.slug,
      name: f.name,
      version: f.version,
      href: resolveHref?.(f.slug, f.name, ladder, f.version),
      ...(perVersion ? {
        active: cls?.isEffectiveActive ?? false,
        best: cls?.isBestOverall ?? false,
        secondary: cls?.isSecondaryActive ?? false,
        provisional: cls?.isProvisional ?? false,
      } : {}),
      matches: f.matches,
      ...(rowExpectedOwnPercent !== undefined ? {expectedOwnPercent: rowExpectedOwnPercent} : {}),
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
    if (e.role === 'champion' || !eloOrder.has(e.agentId)) eloOrder.set(e.agentId, e.elo);
  }
  const famOrder = (r: FamiliarityRow) => (
    (r.versionId !== undefined ? eloByVersion.get(r.versionId) : undefined) ??
    eloOrder.get(r.agentId) ??
    0
  );
  famRows.sort((a, b) => (
    famOrder(b) - famOrder(a) ||
    a.name.localeCompare(b.name) ||
    a.version.localeCompare(b.version)
  ));

  const activeAgents = new Set<number>();
  const bestAgents = new Set<number>();
  const rankedAgents = new Set<number>();
  if (classifiedByVersion) {
    for (const cls of classifiedByVersion.values()) {
      if (cls.isEffectiveActive) {
        activeAgents.add(cls.entry.agentId);
        if (!cls.isProvisional) rankedAgents.add(cls.entry.agentId);
      }
      if (cls.isBestOverall) bestAgents.add(cls.entry.agentId);
    }
  }

  const poolRows: PoolStrengthRow[] = [...poolByAgent.values()]
    .filter(p => p.games > 0)
    .map((p): PoolStrengthRow => {
      const info = agentInfo.get(p.agentId) ?? {slug: String(p.agentId), name: `#${p.agentId}`};
      const isActiveAgent = activeAgents.has(p.agentId);
      const poolFlags = perVersion
        ? {
          active: isActiveAgent,
          best: bestAgents.has(p.agentId),
          provisional: isActiveAgent && !rankedAgents.has(p.agentId),
        }
        : {};
      const rawNeutral = p.neutralGames > 0
        ? (p.neutralScore / p.neutralGames) * 100
        : undefined;
      const rawAuthor = p.authorGames > 0 ? (p.authorScore / p.authorGames) * 100 : undefined;
      const rawAuthorDelta = p.authorGames > 0 && rawNeutral !== undefined
        ? ((p.authorScore - p.authorExpected) / p.authorGames) * 100 - (rawNeutral - 50)
        : undefined;
      const poolMatches = p.games / 2;
      const rawNetWin = poolMatches > 0
        ? ((p.mirrorWins - p.mirrorLosses) / poolMatches) * 100
        : undefined;
      const allGamesPercent = p.games > 0 ? (p.allScore / p.games) * 100 : undefined;

      if (!poolsPublic) {
        return {
          agentId: p.agentId,
          slug: info.slug,
          name: info.name,
          href: resolveHref?.(info.slug, info.name),
          ...poolFlags,
          ...(rawNeutral !== undefined ? {neutralPercent: Math.round(rawNeutral)} : {}),
          ...(rawNetWin !== undefined ? {netWinPercent: Math.round(rawNetWin)} : {}),
          ...(rawAuthor !== undefined ? {authorPercent: Math.round(rawAuthor)} : {}),
          ...(rawAuthorDelta !== undefined ? {authorDelta: Math.round(rawAuthorDelta)} : {}),
        };
      }

      const teams = p.byTeam.size > 0
        ? [...p.byTeam.values()]
          .map(tm => {
            const {species, paste} = parsePoolTeam(tm.packed, ladder.format);
            return {
              teamIndex: tm.teamIndex,
              species,
              ...(paste ? {paste} : {}),
              games: tm.games,
              ...(tm.neutralGames > 0
                ? {neutralPercent: (tm.neutralScore / tm.neutralGames) * 100}
                : {}),
              mirrorWins: tm.mirrorWins,
              mirrorLosses: tm.mirrorLosses,
            };
          })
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
        href: resolveHref?.(info.slug, info.name),
        ...poolFlags,
        games: p.games,
        neutralGames: p.neutralGames,
        ...(rawNeutral !== undefined ? {neutralPercent: rawNeutral} : {}),
        mirrorWins: p.mirrorWins,
        mirrorLosses: p.mirrorLosses,
        ...(rawNetWin !== undefined ? {netWinPercent: rawNetWin} : {}),
        authorGames: p.authorGames,
        ...(rawAuthor !== undefined ? {authorPercent: rawAuthor} : {}),
        ...(rawAuthorDelta !== undefined ? {authorDelta: rawAuthorDelta} : {}),
        ...(allGamesPercent !== undefined ? {allGamesPercent} : {}),
        ...(teams ? {teams} : {}),
      };
    })
    .sort((a, b) => (
      (b.neutralPercent ?? -1) - (a.neutralPercent ?? -1) ||
      (b.netWinPercent ?? -1000) - (a.netWinPercent ?? -1000) ||
      (b.games ?? 0) - (a.games ?? 0) ||
      a.name.localeCompare(b.name)
    ));

  return {
    familiarity: famRows,
    poolStrength: poolRows,
    expectedOwnPercent,
    poolsPublic,
    ...(poolsBatch ? {poolsBatch} : {}),
  };
}

function computeMatchRecords(opts: {
  matches: readonly db.MatchMetricRow[];
  pairsByLadder: ReadonlyMap<string, readonly db.PairAggregateRow[]>;
  entriesByLadder: ReadonlyMap<string, ReadonlyMap<number, db.LeaderboardEntryView>>;
  ladderById: ReadonlyMap<string, db.LadderRow>;
  resolveHref?: AgentHrefResolver;
}): statsUi.MatchRecordHighlight[] {
  const {matches, pairsByLadder, entriesByLadder, ladderById, resolveHref} = opts;
  const hrefFor = (slug: string, name: string, ladder?: db.LadderRow, version?: string) =>
    resolveHref ? resolveHref(slug, name, ladder, version) : undefined;

  let bestUpset: {
    matchId: string;
    gap: number;
    winner: db.MatchMetricPlayer;
    loser: db.MatchMetricPlayer;
    winnerElo: number;
    loserElo: number;
    scoreText: string;
    completedAt: number;
    ladder?: db.LadderRow;
  } | undefined;
  let longestGame: {
    matchId: string;
    turns: number;
    subject: db.MatchMetricPlayer;
    opponent: db.MatchMetricPlayer;
    subjectBold: boolean;
    endReason: string;
    completedAt: number;
    ladder?: db.LadderRow;
  } | undefined;
  let fastestWin: {
    matchId: string;
    turns: number;
    winner: db.MatchMetricPlayer;
    loser: db.MatchMetricPlayer;
    completedAt: number;
    ladder?: db.LadderRow;
  } | undefined;

  const wasNonProvisionalBefore = (
    entry: db.LeaderboardEntryView | undefined,
    completedAt: number
  ): boolean => Boolean(
    entry && (entry.isAnchor || (entry.rankedAt !== undefined && completedAt > entry.rankedAt))
  );

  for (const m of matches) {
    const ladder = ladderById.get(m.ladderId);
    const ladderEntries = entriesByLadder.get(m.ladderId);
    if (
      m.p1.agentId !== m.p2.agentId &&
      m.p1.eloBefore !== undefined &&
      m.p2.eloBefore !== undefined &&
      wasNonProvisionalBefore(ladderEntries?.get(m.p1.versionId), m.completedAt) &&
      wasNonProvisionalBefore(ladderEntries?.get(m.p2.versionId), m.completedAt)
    ) {
      const t = ratings.toTernaryMatchOutcome(m.category);
      if (t.p1 === 'W' && m.p2.eloBefore > m.p1.eloBefore) {
        const gap = m.p2.eloBefore - m.p1.eloBefore;
        if (
          gap >= 1 &&
          (!bestUpset || gap > bestUpset.gap ||
            (gap === bestUpset.gap && m.completedAt > bestUpset.completedAt))
        ) {
          bestUpset = {
            matchId: m.id,
            gap,
            winner: m.p1,
            loser: m.p2,
            winnerElo: m.p1.eloBefore,
            loserElo: m.p2.eloBefore,
            scoreText: m.category === 'WW' ? '2–0' : '1.5–0.5',
            completedAt: m.completedAt,
            ladder,
          };
        }
      } else if (t.p2 === 'W' && m.p1.eloBefore > m.p2.eloBefore) {
        const gap = m.p1.eloBefore - m.p2.eloBefore;
        if (
          gap >= 1 &&
          (!bestUpset || gap > bestUpset.gap ||
            (gap === bestUpset.gap && m.completedAt > bestUpset.completedAt))
        ) {
          bestUpset = {
            matchId: m.id,
            gap,
            winner: m.p2,
            loser: m.p1,
            winnerElo: m.p2.eloBefore,
            loserElo: m.p1.eloBefore,
            scoreText: m.category === 'LL' ? '2–0' : '1.5–0.5',
            completedAt: m.completedAt,
            ladder,
          };
        }
      }
    }

    for (const g of m.games) {
      if (g.turns > 0) {
        if (
          !longestGame || g.turns > longestGame.turns ||
          (g.turns === longestGame.turns && m.completedAt > longestGame.completedAt)
        ) {
          const p2Won = g.outcome === 'L';
          longestGame = {
            matchId: m.id,
            turns: g.turns,
            subject: p2Won ? m.p2 : m.p1,
            opponent: p2Won ? m.p1 : m.p2,
            subjectBold: g.outcome === 'W' || g.outcome === 'L',
            endReason: normalizeEndReason(g.endReason),
            completedAt: m.completedAt,
            ladder,
          };
        }
        if (normalizeEndReason(g.endReason) === 'win' &&
          (g.outcome === 'W' || g.outcome === 'L')) {
          const winner = g.outcome === 'W' ? m.p1 : m.p2;
          const loser = g.outcome === 'W' ? m.p2 : m.p1;
          if (
            !fastestWin || g.turns < fastestWin.turns ||
            (g.turns === fastestWin.turns && m.completedAt > fastestWin.completedAt)
          ) {
            fastestWin = {
              matchId: m.id,
              turns: g.turns,
              winner,
              loser,
              completedAt: m.completedAt,
              ladder,
            };
          }
        }
      }
    }
  }

  let bestCounterpick: {
    resid: number;
    over: db.LeaderboardEntryView;
    under: db.LeaderboardEntryView;
    wins: number;
    ties: number;
    losses: number;
    actualPct: number;
    expectedPct: number;
    ladder?: db.LadderRow;
  } | undefined;

  for (const [ladderId, pairs] of pairsByLadder) {
    const entryMap = entriesByLadder.get(ladderId);
    if (!entryMap) continue;
    const ladder = ladderById.get(ladderId);
    for (const p of pairs) {
      const total = p.ww + p.wt + p.split + p.tl + p.ll;
      if (total < 10) continue;
      const low = entryMap.get(p.lowVersionId);
      const high = entryMap.get(p.highVersionId);
      if (!low || !high || low.agentId === high.agentId) continue;
      const lowWins = p.ww + p.wt;
      const highWins = p.ll + p.tl;
      const lowActual = ((lowWins + 0.5 * p.split) / total) * 100;
      const lowExp = ratings.expectedMatchScore((low.elo - high.elo) / ratings.ELO_SCALE) * 100;
      const lowResid = lowActual - lowExp;
      const resid = Math.abs(lowResid);
      if (resid < 0.5) continue;
      const over = lowResid >= 0 ? low : high;
      const under = lowResid >= 0 ? high : low;
      const wins = lowResid >= 0 ? lowWins : highWins;
      const losses = lowResid >= 0 ? highWins : lowWins;
      const actualPct = lowResid >= 0 ? lowActual : 100 - lowActual;
      const expectedPct = lowResid >= 0 ? lowExp : 100 - lowExp;
      if (!bestCounterpick || resid > bestCounterpick.resid) {
        bestCounterpick = {
          resid,
          over,
          under,
          wins,
          ties: p.split,
          losses,
          actualPct,
          expectedPct,
          ladder,
        };
      }
    }
  }

  const battleHref = (id: string) => `/arena/battles/#${encodeURIComponent(id)}`;
  const out: statsUi.MatchRecordHighlight[] = [];
  if (bestUpset) {
    const u = bestUpset;
    out.push({
      kind: 'upset',
      label: 'Biggest Upset',
      title:
        `Largest pre-match Elo underdog win: ${Math.round(u.winnerElo)} vs. ` +
        `${Math.round(u.loserElo)} (${u.scoreText})`,
      value: `+${Math.round(u.gap)} Elo`,
      matchId: u.matchId,
      matchHref: battleHref(u.matchId),
      subject: u.winner.name,
      subjectHref: hrefFor(u.winner.slug, u.winner.name, u.ladder, u.winner.version),
      subjectVersion: u.winner.version,
      subjectBold: true,
      opponent: u.loser.name,
      opponentHref: hrefFor(u.loser.slug, u.loser.name, u.ladder, u.loser.version),
      opponentVersion: u.loser.version,
      ladderSlot: u.ladder?.slot,
      ladderName: u.ladder ? arena.formatLadderFullName(u.ladder) : undefined,
      completedAt: u.completedAt,
      upsetWinnerElo: u.winnerElo,
      upsetLoserElo: u.loserElo,
      upsetScore: u.scoreText,
    });
  }
  if (bestCounterpick) {
    const c = bestCounterpick;
    out.push({
      kind: 'counterpick',
      label: 'Biggest Counterpick',
      title:
        'Largest score outperformance vs. Elo expectation over ≥10 H2H matches ' +
        `(${c.wins}–${c.ties}–${c.losses}; ${c.actualPct.toFixed(1)}% actual vs. ` +
        `${c.expectedPct.toFixed(1)}% expected)`,
      value: `+${c.resid.toFixed(1)}%`,
      subject: c.over.agentName,
      subjectHref: hrefFor(c.over.agentSlug, c.over.agentName, c.ladder, c.over.version),
      subjectVersion: c.over.version,
      subjectBold: true,
      opponent: c.under.agentName,
      opponentHref: hrefFor(c.under.agentSlug, c.under.agentName, c.ladder, c.under.version),
      opponentVersion: c.under.version,
      ladderSlot: c.ladder?.slot,
      ladderName: c.ladder ? arena.formatLadderFullName(c.ladder) : undefined,
    });
  }
  if (longestGame) {
    const g = longestGame;
    const endLbl = g.endReason !== 'win' ? g.endReason : undefined;
    out.push({
      kind: 'longest-game',
      label: 'Longest Battle',
      title: `Highest turn count in a single completed game (${g.turns} turns, ${g.endReason})`,
      value: `${g.turns} ${g.turns === 1 ? 'turn' : 'turns'}`,
      matchId: g.matchId,
      matchHref: battleHref(g.matchId),
      subject: g.subject.name,
      subjectHref: hrefFor(g.subject.slug, g.subject.name, g.ladder, g.subject.version),
      subjectVersion: g.subject.version,
      subjectBold: g.subjectBold,
      opponent: g.opponent.name,
      opponentHref: hrefFor(g.opponent.slug, g.opponent.name, g.ladder, g.opponent.version),
      opponentVersion: g.opponent.version,
      detail: endLbl,
      ladderSlot: g.ladder?.slot,
      ladderName: g.ladder ? arena.formatLadderFullName(g.ladder) : undefined,
      completedAt: g.completedAt,
    });
  }
  if (fastestWin) {
    const f = fastestWin;
    out.push({
      kind: 'fastest-win',
      label: 'Fastest Win',
      title:
        `Fewest turns to win a single game cleanly via normal KO (${f.turns} ` +
        `${f.turns === 1 ? 'turn' : 'turns'}, excludes faults/forfeits)`,
      value: `${f.turns} ${f.turns === 1 ? 'turn' : 'turns'}`,
      matchId: f.matchId,
      matchHref: battleHref(f.matchId),
      subject: f.winner.name,
      subjectHref: hrefFor(f.winner.slug, f.winner.name, f.ladder, f.winner.version),
      subjectVersion: f.winner.version,
      subjectBold: true,
      opponent: f.loser.name,
      opponentHref: hrefFor(f.loser.slug, f.loser.name, f.ladder, f.loser.version),
      opponentVersion: f.loser.version,
      ladderSlot: f.ladder?.slot,
      ladderName: f.ladder ? arena.formatLadderFullName(f.ladder) : undefined,
      completedAt: f.completedAt,
    });
  }
  return out;
}

export interface VersionStreakEntry {
  versionId: number;
  version: string;
  submittedAt: number;
  role: 'champion' | 'challenger' | 'retired';
  matches: number;
  currentWinStreak: number;
  currentLossStreak: number;
  maxWinStreak: number;
  maxLossStreak: number;
  currentUnbeatenStreak: number;
  currentWinlessStreak: number;
  maxUnbeatenStreak: number;
  maxWinlessStreak: number;
}

export interface BestVersionStreak {
  value: number;
  version?: string;
}

export interface BestVersionStreaks {
  maxUnbeaten: BestVersionStreak & {live: number};
  maxWinless: BestVersionStreak;
  maxWin: BestVersionStreak;
  maxLoss: BestVersionStreak;
  currentUnbeaten: BestVersionStreak;
  currentWinless: BestVersionStreak;
  currentWin: BestVersionStreak;
  currentLoss: BestVersionStreak;
}

function pickBestStreak(
  entries: readonly VersionStreakEntry[],
  getValue: (e: VersionStreakEntry) => number,
  getLive?: (e: VersionStreakEntry) => number
): BestVersionStreak & {live: number} {
  let bestValue = 0;
  let bestLive = 0;
  let best: VersionStreakEntry | undefined;
  for (const e of entries) {
    const value = getValue(e);
    if (value <= 0) continue;
    const live = getLive ? getLive(e) : 0;
    const better =
      !best ||
      value > bestValue ||
      (value === bestValue && (
        live > bestLive ||
        (live === bestLive && (
          e.submittedAt > best.submittedAt ||
          (e.submittedAt === best.submittedAt && e.versionId > best.versionId)
        ))
      ));
    if (better) {
      bestValue = value;
      bestLive = live;
      best = e;
    }
  }
  return {value: bestValue, live: bestLive, version: best?.version};
}

// Each streak column picks its own best single version (including blind intra-project matches) so
// project summaries match individual version logs instead of merging versions into one timeline.
export function summarizeBestVersionStreaks(
  entries: readonly VersionStreakEntry[],
  liveEntries: readonly VersionStreakEntry[] = entries
): BestVersionStreaks {
  const liveSet = new Set(liveEntries);
  const stripLive = ({value, version}: BestVersionStreak & {live: number}): BestVersionStreak => ({
    value,
    version,
  });
  return {
    maxUnbeaten: pickBestStreak(
      entries,
      e => e.maxUnbeatenStreak,
      e => (liveSet.has(e) ? e.currentUnbeatenStreak : 0)
    ),
    maxWinless: stripLive(pickBestStreak(entries, e => e.maxWinlessStreak)),
    maxWin: stripLive(pickBestStreak(entries, e => e.maxWinStreak)),
    maxLoss: stripLive(pickBestStreak(entries, e => e.maxLossStreak)),
    currentUnbeaten: stripLive(pickBestStreak(liveEntries, e => e.currentUnbeatenStreak)),
    currentWinless: stripLive(pickBestStreak(liveEntries, e => e.currentWinlessStreak)),
    currentWin: stripLive(pickBestStreak(liveEntries, e => e.currentWinStreak)),
    currentLoss: stripLive(pickBestStreak(liveEntries, e => e.currentLossStreak)),
  };
}

function formatAgentRecordTooltip(
  row: statsUi.AgentRecordRow,
  opts: {
    includeBestRank: boolean;
    includeProvisional: boolean;
    includeReignTotal: boolean;
    reignOther?: string;
  }
): string {
  const ver = statsUi.formatRecordVersionSuffix;
  const unbeatenLive = row.maxUnbeatenStreak > 0 &&
    row.currentUnbeatenStreak === row.maxUnbeatenStreak;
  const parts = [
    row.peakElo !== undefined
      ? `Peak Elo: ${row.peakElo}${row.peakEloCi !== undefined ? ` ±${row.peakEloCi}` : ''}` +
        ver(row.peakEloVersion)
      : opts.includeProvisional ? 'Peak Elo: Provisional' : undefined,
    opts.includeBestRank && row.bestRank !== undefined
      ? `Best Rank: #${row.bestRank}${ver(row.bestRankVersion, row.bestRankLadder)}`
      : undefined,
    row.top1MaxSeconds > 0
      ? `Longest #1 Reign: ${statsUi.formatReignDuration(row.top1MaxSeconds)}` +
        `${row.top1Live ? ' (ongoing)' : ''}${opts.reignOther ?? ''}` +
        (opts.includeReignTotal && row.top1TotalSeconds > row.top1MaxSeconds
          ? ` (${statsUi.formatReignDuration(row.top1TotalSeconds)} total)`
          : '')
      : undefined,
    `Longest streaks: ${row.maxUnbeatenStreak} unbeaten` +
      `${row.maxUnbeatenStreak > 0 ? ver(row.maxUnbeatenVersion, row.maxUnbeatenLadder) : ''}` +
      `${unbeatenLive ? ' (ongoing)' : ''} / ` +
      `${row.maxWinlessStreak} winless` +
      `${row.maxWinlessStreak > 0 ? ver(row.maxWinlessVersion, row.maxWinlessLadder) : ''} / ` +
      `${row.maxWinStreak}W` +
      `${row.maxWinStreak > 0 ? ver(row.maxWinVersion, row.maxWinLadder) : ''} / ` +
      `${row.maxLossStreak}L` +
      `${row.maxLossStreak > 0 ? ver(row.maxLossVersion, row.maxLossLadder) : ''}`,
  ].filter((x): x is string => Boolean(x));
  return parts.join('\n');
}

function computeLadderAgentRecords(opts: {
  ladder: db.LadderRow;
  entries: readonly db.LeaderboardEntryView[];
  familyStatsMap: ReadonlyMap<number, db.AgentLadderStatsRow>;
  classifiedByVersion: ReadonlyMap<number, arena.ClassifiedLadderEntry>;
  resolveHref?: AgentHrefResolver;
  nowSeconds: number;
}): statsUi.AgentRecordRow[] {
  const {ladder, entries, familyStatsMap, classifiedByVersion, resolveHref, nowSeconds} = opts;
  const activeAgents = new Set<number>();
  const bestAgents = new Set<number>();
  for (const cls of classifiedByVersion.values()) {
    if (cls.isEffectiveActive) activeAgents.add(cls.entry.agentId);
    if (cls.isBestOverall) bestAgents.add(cls.entry.agentId);
  }
  const byAgent = new Map<number, {
    slug: string;
    name: string;
    matches: number;
    entries: db.LeaderboardEntryView[];
  }>();
  for (const e of entries) {
    const cur = byAgent.get(e.agentId);
    if (!cur) {
      byAgent.set(e.agentId, {
        slug: e.agentSlug,
        name: e.agentName,
        matches: e.matches,
        entries: [e],
      });
    } else {
      cur.matches += e.matches;
      cur.entries.push(e);
    }
  }

  const rows: statsUi.AgentRecordRow[] = [];
  for (const [agentId, info] of byAgent) {
    const fam = familyStatsMap.get(agentId);
    if (info.matches <= 0 && !fam) continue;
    let bestElo: db.LeaderboardEntryView | undefined;
    let bestRankEntry: db.LeaderboardEntryView | undefined;
    for (const e of info.entries) {
      if (
        e.maxElo !== undefined &&
        (!bestElo ||
          e.maxElo > bestElo.maxElo! ||
          (e.maxElo === bestElo.maxElo && (
            e.submittedAt < bestElo.submittedAt ||
            (e.submittedAt === bestElo.submittedAt && e.versionId < bestElo.versionId)
          )))
      ) {
        bestElo = e;
      }
      if (
        e.bestRank !== undefined &&
        (!bestRankEntry ||
          e.bestRank < bestRankEntry.bestRank! ||
          (e.bestRank === bestRankEntry.bestRank && (
            (e.bestRankAt ?? Infinity) < (bestRankEntry.bestRankAt ?? Infinity) ||
            ((e.bestRankAt ?? Infinity) === (bestRankEntry.bestRankAt ?? Infinity) && (
              e.submittedAt < bestRankEntry.submittedAt ||
              (e.submittedAt === bestRankEntry.submittedAt && e.versionId < bestRankEntry.versionId)
            ))
          )))
      ) {
        bestRankEntry = e;
      }
    }
    const liveEntries = ladder.status === 'archived'
      ? []
      : info.entries.filter(e => e.role !== 'retired');
    const streaks = summarizeBestVersionStreaks(info.entries, liveEntries);
    const curTop1 = fam?.top1EnteredAt !== undefined
      ? Math.max(0, nowSeconds - fam.top1EnteredAt)
      : 0;
    const top1MaxSeconds = Math.max(fam?.top1MaxStreakSeconds ?? 0, curTop1);
    const top1TotalSeconds = Math.max(fam?.top1TotalSeconds ?? 0, top1MaxSeconds);
    const top1Live = curTop1 > 0 && curTop1 >= (fam?.top1MaxStreakSeconds ?? 0);
    const row: statsUi.AgentRecordRow = {
      agentId,
      slug: info.slug,
      name: info.name,
      href: resolveHref ? resolveHref(info.slug, info.name, ladder) : undefined,
      ladderSlot: ladder.slot,
      ladderName: ladder.name,
      active: activeAgents.has(agentId),
      best: bestAgents.has(agentId),
      peakElo: bestElo ? Math.round(bestElo.maxElo!) : undefined,
      peakEloCi: bestElo?.maxEloSe !== undefined ? Math.round(1.96 * bestElo.maxEloSe) : undefined,
      peakEloVersion: bestElo?.version,
      bestRank: bestRankEntry?.bestRank,
      bestRankVersion: bestRankEntry?.version,
      top1MaxSeconds,
      top1TotalSeconds,
      top1Live,
      maxUnbeatenStreak: streaks.maxUnbeaten.value,
      currentUnbeatenStreak: streaks.maxUnbeaten.live,
      maxUnbeatenVersion: streaks.maxUnbeaten.version,
      maxWinStreak: streaks.maxWin.value,
      maxWinVersion: streaks.maxWin.version,
      maxWinlessStreak: streaks.maxWinless.value,
      maxWinlessVersion: streaks.maxWinless.version,
      maxLossStreak: streaks.maxLoss.value,
      maxLossVersion: streaks.maxLoss.version,
      matches: info.matches,
    };
    row.tooltip = formatAgentRecordTooltip(row, {
      includeBestRank: true,
      includeProvisional: true,
      includeReignTotal: false,
    });
    rows.push(row);
  }

  return rows.sort(
    (a, b) =>
      (b.peakElo ?? -1e9) - (a.peakElo ?? -1e9) ||
      b.maxUnbeatenStreak - a.maxUnbeatenStreak ||
      b.top1MaxSeconds - a.top1MaxSeconds ||
      a.name.localeCompare(b.name)
  );
}

function mergeSlotAgentRecords(opts: {
  perSeason: ReadonlyArray<{ladder: db.LadderRow; rows: readonly statsUi.AgentRecordRow[]}>;
  primaryLadder: db.LadderRow;
  resolveHref?: AgentHrefResolver;
}): statsUi.AgentRecordRow[] {
  const {perSeason, primaryLadder, resolveHref} = opts;
  const byAgent = new Map<number, statsUi.AgentRecordRow>();
  for (const {rows} of perSeason) {
    for (const r of rows) {
      const existing = byAgent.get(r.agentId);
      if (!existing) {
        byAgent.set(r.agentId, {
          ...r,
          href: resolveHref ? resolveHref(r.slug, r.name, primaryLadder) : r.href,
          ladderSlot: primaryLadder.slot,
          ladderName: primaryLadder.slot.toUpperCase(),
        });
      } else {
        existing.active = existing.active || r.active;
        existing.best = existing.best || r.best;
        if (
          r.peakElo !== undefined &&
          (existing.peakElo === undefined || r.peakElo > existing.peakElo)
        ) {
          existing.peakElo = r.peakElo;
          existing.peakEloCi = r.peakEloCi;
          existing.peakEloVersion = r.peakEloVersion;
        }
        if (
          r.bestRank !== undefined &&
          (existing.bestRank === undefined || r.bestRank < existing.bestRank)
        ) {
          existing.bestRank = r.bestRank;
          existing.bestRankVersion = r.bestRankVersion;
        }
        existing.top1TotalSeconds += r.top1TotalSeconds;
        if (
          r.top1MaxSeconds > existing.top1MaxSeconds ||
          (r.top1MaxSeconds === existing.top1MaxSeconds && r.top1Live && !existing.top1Live)
        ) {
          existing.top1MaxSeconds = r.top1MaxSeconds;
          existing.top1Live = r.top1Live;
        }
        if (
          r.maxUnbeatenStreak > existing.maxUnbeatenStreak ||
          (r.maxUnbeatenStreak === existing.maxUnbeatenStreak &&
            r.currentUnbeatenStreak > existing.currentUnbeatenStreak)
        ) {
          existing.maxUnbeatenStreak = r.maxUnbeatenStreak;
          existing.currentUnbeatenStreak = r.currentUnbeatenStreak;
          existing.maxUnbeatenVersion = r.maxUnbeatenVersion;
        }
        if (r.maxWinStreak > existing.maxWinStreak) {
          existing.maxWinStreak = r.maxWinStreak;
          existing.maxWinVersion = r.maxWinVersion;
        }
        if (r.maxWinlessStreak > existing.maxWinlessStreak) {
          existing.maxWinlessStreak = r.maxWinlessStreak;
          existing.maxWinlessVersion = r.maxWinlessVersion;
        }
        if (r.maxLossStreak > existing.maxLossStreak) {
          existing.maxLossStreak = r.maxLossStreak;
          existing.maxLossVersion = r.maxLossVersion;
        }
        existing.matches += r.matches;
      }
    }
  }
  const out: statsUi.AgentRecordRow[] = [];
  for (const row of byAgent.values()) {
    row.tooltip = formatAgentRecordTooltip(row, {
      includeBestRank: true,
      includeProvisional: true,
      includeReignTotal: true,
    });
    out.push(row);
  }
  return out.sort(
    (a, b) =>
      (b.peakElo ?? -1e9) - (a.peakElo ?? -1e9) ||
      b.maxUnbeatenStreak - a.maxUnbeatenStreak ||
      b.top1MaxSeconds - a.top1MaxSeconds ||
      a.name.localeCompare(b.name)
  );
}

function aggregateArenaAgentRecords(
  perLadder: ReadonlyArray<{ladder: db.LadderRow; rows: readonly statsUi.AgentRecordRow[]}>,
  resolveHref?: AgentHrefResolver
): statsUi.AgentRecordRow[] {
  const byAgent = new Map<number, {
    row: statsUi.AgentRecordRow;
    bestRankLadder?: string;
    unbeatenLadder?: string;
    winLadder?: string;
    winlessLadder?: string;
    lossLadder?: string;
    reignLadder?: string;
  }>();
  for (const {ladder, rows} of perLadder) {
    const slotLabel = ladder.slot.toUpperCase();
    for (const r of rows) {
      if (!r.active) continue;
      const existing = byAgent.get(r.agentId);
      if (!existing) {
        byAgent.set(r.agentId, {
          row: {
            ...r,
            href: resolveHref ? resolveHref(r.slug, r.name) : r.href,
            ladderSlot: ladder.slot,
            ladderName: slotLabel,
          },
          bestRankLadder: r.bestRank !== undefined ? slotLabel : undefined,
          unbeatenLadder: r.maxUnbeatenStreak > 0 ? slotLabel : undefined,
          winLadder: r.maxWinStreak > 0 ? slotLabel : undefined,
          winlessLadder: r.maxWinlessStreak > 0 ? slotLabel : undefined,
          lossLadder: r.maxLossStreak > 0 ? slotLabel : undefined,
          reignLadder: r.top1MaxSeconds > 0 ? slotLabel : undefined,
        });
      } else {
        const cur = existing.row;
        if (r.peakElo !== undefined && (cur.peakElo === undefined || r.peakElo > cur.peakElo)) {
          cur.peakElo = r.peakElo;
          cur.peakEloCi = r.peakEloCi;
          cur.peakEloVersion = r.peakEloVersion;
          cur.ladderSlot = ladder.slot;
          cur.ladderName = slotLabel;
        }
        if (r.bestRank !== undefined && (cur.bestRank === undefined || r.bestRank < cur.bestRank)) {
          cur.bestRank = r.bestRank;
          cur.bestRankVersion = r.bestRankVersion;
          existing.bestRankLadder = slotLabel;
        }
        if (
          r.top1MaxSeconds > cur.top1MaxSeconds ||
          (r.top1MaxSeconds === cur.top1MaxSeconds && r.top1Live && !cur.top1Live)
        ) {
          cur.top1MaxSeconds = r.top1MaxSeconds;
          cur.top1TotalSeconds = r.top1TotalSeconds;
          cur.top1Live = r.top1Live;
          existing.reignLadder = slotLabel;
        }
        if (
          r.maxUnbeatenStreak > cur.maxUnbeatenStreak ||
          (r.maxUnbeatenStreak === cur.maxUnbeatenStreak &&
            r.currentUnbeatenStreak > cur.currentUnbeatenStreak)
        ) {
          cur.maxUnbeatenStreak = r.maxUnbeatenStreak;
          cur.currentUnbeatenStreak = r.currentUnbeatenStreak;
          cur.maxUnbeatenVersion = r.maxUnbeatenVersion;
          existing.unbeatenLadder = slotLabel;
        }
        if (r.maxWinStreak > cur.maxWinStreak) {
          cur.maxWinStreak = r.maxWinStreak;
          cur.maxWinVersion = r.maxWinVersion;
          existing.winLadder = slotLabel;
        }
        if (r.maxWinlessStreak > cur.maxWinlessStreak) {
          cur.maxWinlessStreak = r.maxWinlessStreak;
          cur.maxWinlessVersion = r.maxWinlessVersion;
          existing.winlessLadder = slotLabel;
        }
        if (r.maxLossStreak > cur.maxLossStreak) {
          cur.maxLossStreak = r.maxLossStreak;
          cur.maxLossVersion = r.maxLossVersion;
          existing.lossLadder = slotLabel;
        }
        cur.matches += r.matches;
      }
    }
  }
  const out: statsUi.AgentRecordRow[] = [];
  for (const entry of byAgent.values()) {
    const {row} = entry;
    const otherLadder = (slot?: string) => (slot && slot !== row.ladderName ? slot : undefined);
    row.bestRankLadder = otherLadder(entry.bestRankLadder);
    row.maxUnbeatenLadder = otherLadder(entry.unbeatenLadder);
    row.maxWinLadder = otherLadder(entry.winLadder);
    row.maxWinlessLadder = otherLadder(entry.winlessLadder);
    row.maxLossLadder = otherLadder(entry.lossLadder);
    const reignOther = entry.reignLadder && entry.reignLadder !== row.ladderName
      ? ` (${entry.reignLadder})`
      : '';
    row.tooltip = formatAgentRecordTooltip(row, {
      includeBestRank: false,
      includeProvisional: false,
      includeReignTotal: false,
      reignOther,
    });
    out.push(row);
  }
  return out.sort(
    (a, b) =>
      (b.peakElo ?? -1e9) - (a.peakElo ?? -1e9) ||
      b.maxUnbeatenStreak - a.maxUnbeatenStreak ||
      b.top1MaxSeconds - a.top1MaxSeconds ||
      a.name.localeCompare(b.name)
  );
}

function mergeClassifiedVersion(
  entriesMap: Map<number, db.LeaderboardEntryView>,
  clsMap: Map<number, arena.ClassifiedLadderEntry>,
  cls: arena.ClassifiedLadderEntry
) {
  const e = cls.entry;
  const prevCls = clsMap.get(e.versionId);
  const prev = prevCls?.entry;
  const better = !prevCls ||
    (cls.isEffectiveActive && !prevCls.isEffectiveActive) ||
    (cls.isEffectiveActive === prevCls.isEffectiveActive && (
      (e.matches > 0 && prev!.matches === 0) ||
      ((e.matches > 0) === (prev!.matches > 0) && (
        (isEntryRanked(e) && !isEntryRanked(prev!)) ||
        (isEntryRanked(e) === isEntryRanked(prev!) && (
          e.elo > prev!.elo || (e.elo === prev!.elo && e.se < prev!.se)
        ))
      ))
    ));
  if (better) entriesMap.set(e.versionId, e);
  if (!prevCls) {
    clsMap.set(e.versionId, cls);
  } else if (cls.isEffectiveActive && prevCls.isEffectiveActive) {
    const isSecondaryActive = prevCls.isSecondaryActive && cls.isSecondaryActive;
    const isProvisional = prevCls.isProvisional && cls.isProvisional;
    clsMap.set(e.versionId, {
      entry: better ? e : prevCls.entry,
      isEffectiveActive: true,
      isRetired: false,
      isProvisional,
      isBestActive: !isSecondaryActive,
      isBestOverall: prevCls.isBestOverall || cls.isBestOverall,
      isSecondaryActive,
      isRankedPrimary: prevCls.isRankedPrimary || cls.isRankedPrimary,
    });
  } else if (better) {
    clsMap.set(e.versionId, cls);
  }
}

export function computeArena(opts: {
  db: db.Database;
  resolveHref?: AgentHrefResolver;
  nowSeconds: number;
}): ArenaData {
  const {db: database, resolveHref, nowSeconds} = opts;
  const allLadders = database.getLadders();
  const currentLadders = database.getCurrentLadders();
  const currentBySlot = new Map(currentLadders.map(l => [l.slot, l]));
  const laddersBySlot = new Map<db.LadderSlot, db.LadderRow[]>();
  for (const l of allLadders) {
    const list = laddersBySlot.get(l.slot) ?? [];
    list.push(l);
    laddersBySlot.set(l.slot, list);
  }
  const slotGroups: Array<{slot: db.LadderSlot; primary: db.LadderRow; ladders: db.LadderRow[]}> =
    [];
  for (const [slot, list] of laddersBySlot) {
    const primary = currentBySlot.get(slot) ?? list[list.length - 1];
    slotGroups.push({slot, primary, ladders: list});
  }

  const ladderIds = allLadders.map(l => l.id);
  const allMatches = ladderIds.length > 0 ? database.getMatchMetrics({ladderIds}) : [];

  const matchesByLadder = new Map<string, db.MatchMetricRow[]>();
  const entriesByLadder = new Map<string, Map<number, db.LeaderboardEntryView>>();
  const entriesListByLadder = new Map<string, db.LeaderboardEntryView[]>();
  const pairsByLadder = new Map<string, db.PairAggregateRow[]>();
  const ladderById = new Map<string, db.LadderRow>();
  const classifiedByLadder = new Map<string, Map<number, arena.ClassifiedLadderEntry>>();
  const allEntriesByVersion = new Map<number, db.LeaderboardEntryView>();
  const allClassifiedByVersion = new Map<number, arena.ClassifiedLadderEntry>();
  for (const l of allLadders) {
    ladderById.set(l.id, l);
    matchesByLadder.set(l.id, []);
    const lEntries = database.getLeaderboardEntries(l.id);
    entriesListByLadder.set(l.id, lEntries);
    pairsByLadder.set(l.id, database.getPairAggregatesForLadder(l.id));
    const map = new Map<number, db.LeaderboardEntryView>();
    const clsMap = new Map<number, arena.ClassifiedLadderEntry>();
    for (const cls of arena.classifyLadderEntries(lEntries, l.status)) {
      const e = cls.entry;
      map.set(e.versionId, e);
      clsMap.set(e.versionId, cls);
      mergeClassifiedVersion(allEntriesByVersion, allClassifiedByVersion, cls);
    }
    entriesByLadder.set(l.id, map);
    classifiedByLadder.set(l.id, clsMap);
  }

  let totalWallSeconds = 0;
  let totalTurns = 0;
  let matches24h = 0;
  let matches7d = 0;
  let wallSeconds7d = 0;
  const durations: number[] = [];
  const cutoff24 = nowSeconds - DAY_SECONDS;
  const cutoff7d = nowSeconds - 7 * DAY_SECONDS;
  const dailyMap = new Map<number, Record<string, {matches: number; wallSeconds: number}>>();
  const getDailyCell = (daySeconds: number, slot: string) => {
    let bucket = dailyMap.get(daySeconds);
    if (!bucket) {
      bucket = {};
      dailyMap.set(daySeconds, bucket);
    }
    return bucket[slot] ?? (bucket[slot] = {matches: 0, wallSeconds: 0});
  };

  for (const m of allMatches) {
    matchesByLadder.get(m.ladderId)?.push(m);
    totalWallSeconds += m.wallSeconds;
    totalTurns += m.games[0].turns + m.games[1].turns;
    durations.push(m.wallSeconds);
    if (m.completedAt >= cutoff24) matches24h++;
    if (m.completedAt >= cutoff7d) {
      matches7d++;
      wallSeconds7d += m.wallSeconds;
    }
    const daySeconds = Math.floor(m.completedAt / DAY_SECONDS) * DAY_SECONDS;
    getDailyCell(daySeconds, m.slot).matches++;
    if (m.wallSeconds > 0) {
      // Split wall-clock time across UTC midnight so a match spanning 23:55–00:05
      // doesn't attribute both days' runtime to the completion day and exceed 24h.
      let cursor = m.completedAt;
      let remaining = m.wallSeconds;
      while (remaining > 1e-6) {
        const floorDay = Math.floor(cursor / DAY_SECONDS) * DAY_SECONDS;
        const dayStart = floorDay === cursor ? floorDay - DAY_SECONDS : floorDay;
        const share = Math.min(remaining, cursor - dayStart);
        getDailyCell(dayStart, m.slot).wallSeconds += share;
        cursor -= share;
        remaining -= share;
      }
    }
  }

  durations.sort((a, b) => a - b);
  const totalMatches = allMatches.length;
  const firstTs = totalMatches > 0 ? allMatches[0].completedAt : nowSeconds;
  const spanDays = Math.max(1, (nowSeconds - firstTs) / DAY_SECONDS);
  const window7dDays = Math.max(1, Math.min(7, spanDays));
  const util7d = database.getRecentUtilizationSummary(nowSeconds, 7 * DAY_SECONDS);
  const activeSeconds7d = Math.max(wallSeconds7d, util7d.matchSeconds) + util7d.smokeSeconds;
  const firstUtilTs = util7d.firstMatchAt !== undefined
    ? Math.min(firstTs, util7d.firstMatchAt)
    : firstTs;
  const windowSeconds7d = Math.max(
    3600,
    Math.min(7 * DAY_SECONDS, Math.max(3600, nowSeconds - firstUtilTs))
  );

  const matchesBySlot = new Map<db.LadderSlot, db.MatchMetricRow[]>();
  for (const g of slotGroups) {
    const combined: db.MatchMetricRow[] = [];
    for (const l of g.ladders) combined.push(...(matchesByLadder.get(l.id) ?? []));
    combined.sort((a, b) => a.completedAt - b.completedAt);
    matchesBySlot.set(g.slot, combined);
  }

  const ladderSummaries = slotGroups.map(g => (
    summarizeLadderMatches(g.primary, matchesBySlot.get(g.slot) ?? [], totalWallSeconds, nowSeconds)
  ));
  const {endings, cleanPercent} = computeEndings(allMatches);

  // Build contiguous UTC day series from earliest day (up to 90 days) to today.
  const todayDaySeconds = Math.floor(nowSeconds / DAY_SECONDS) * DAY_SECONDS;
  const daily: LadderThroughputDay[] = [];
  if (dailyMap.size > 0) {
    const earliestDay = Math.min(...dailyMap.keys());
    const minDay = Math.max(earliestDay, todayDaySeconds - 89 * DAY_SECONDS);
    for (let d = minDay; d <= todayDaySeconds; d += DAY_SECONDS) {
      daily.push({daySeconds: d, byLadder: dailyMap.get(d) ?? {}});
    }
  }

  const agentsByScope: Record<string, AgentComputeRow[]> = {
    all: aggregateAgents(
      allMatches,
      allEntriesByVersion,
      resolveHref,
      totalWallSeconds,
      undefined,
      allClassifiedByVersion,
      ladderById
    ).filter(r => r.active),
  };
  const recordsByScope: Record<string, statsUi.AgentRecordRow[]> = {};
  const highlightsByScope: Record<string, statsUi.MatchRecordHighlight[]> = {
    all: computeMatchRecords({
      matches: allMatches,
      pairsByLadder,
      entriesByLadder,
      ladderById,
      resolveHref,
    }),
  };
  const perLadderRecords: Array<{ladder: db.LadderRow; rows: statsUi.AgentRecordRow[]}> = [];
  for (const g of slotGroups) {
    const l = g.primary;
    const slotMatches = matchesBySlot.get(g.slot) ?? [];
    const slotWall = slotMatches.reduce((s, m) => s + m.wallSeconds, 0);
    const ladderResolveHref = resolveHref
      ? (slug: string, name: string, _ladder?: db.LadderRow, version?: string) =>
        resolveHref(slug, name, l, version)
      : undefined;
    const slotEntries = new Map<number, db.LeaderboardEntryView>();
    const slotClassified = new Map<number, arena.ClassifiedLadderEntry>();
    const slotPairsByLadder = new Map<string, db.PairAggregateRow[]>();
    const slotEntriesByLadder = new Map<string, Map<number, db.LeaderboardEntryView>>();
    const slotLadderById = new Map<string, db.LadderRow>();
    const perSeasonRecords: Array<{ladder: db.LadderRow; rows: statsUi.AgentRecordRow[]}> = [];
    for (const season of g.ladders) {
      slotPairsByLadder.set(season.id, pairsByLadder.get(season.id) ?? []);
      slotEntriesByLadder.set(season.id, entriesByLadder.get(season.id) ?? new Map());
      slotLadderById.set(season.id, season);
      for (const cls of (classifiedByLadder.get(season.id)?.values() ?? [])) {
        mergeClassifiedVersion(slotEntries, slotClassified, cls);
      }
      perSeasonRecords.push({
        ladder: season,
        rows: computeLadderAgentRecords({
          ladder: season,
          entries: entriesListByLadder.get(season.id) ?? [],
          familyStatsMap: database.getAgentLadderStatsMap(season.id),
          classifiedByVersion: classifiedByLadder.get(season.id) ?? new Map(),
          resolveHref,
          nowSeconds,
        }),
      });
    }
    agentsByScope[g.slot] = aggregateAgents(
      slotMatches,
      slotEntries,
      ladderResolveHref,
      slotWall,
      undefined,
      slotClassified
    ).filter(r => r.active);
    const slotRecords = perSeasonRecords.length === 1
      ? perSeasonRecords[0].rows
      : mergeSlotAgentRecords({perSeason: perSeasonRecords, primaryLadder: l, resolveHref});
    perLadderRecords.push({ladder: l, rows: slotRecords});
    recordsByScope[g.slot] = slotRecords.filter(r => r.active);
    highlightsByScope[g.slot] = computeMatchRecords({
      matches: slotMatches,
      pairsByLadder: slotPairsByLadder,
      entriesByLadder: slotEntriesByLadder,
      ladderById: slotLadderById,
      resolveHref,
    });
  }
  recordsByScope.all = aggregateArenaAgentRecords(perLadderRecords, resolveHref);

  return {
    generatedAt: nowSeconds,
    totalMatches,
    totalGames: totalMatches * 2,
    totalTurns,
    matches24h,
    avgPerDay7d: totalMatches > 0 ? matches7d / window7dDays : 0,
    avgMatchSeconds: totalMatches > 0 ? totalWallSeconds / totalMatches : 0,
    medianMatchSeconds: quantile(durations, 0.5),
    p95MatchSeconds: quantile(durations, 0.95),
    totalWallSeconds,
    runnerActivePercent7d: totalMatches > 0
      ? Math.min(100, (activeSeconds7d / windowSeconds7d) * 100)
      : 0,
    cleanPercent,
    ladders: ladderSummaries,
    daily,
    endings,
    agentsByScope,
    recordsByScope,
    highlightsByScope,
  };
}

export interface HubVitals {
  totalMatches: number;
  avgPerDay7d: number;
  avgMatchSeconds: number;
  totalWallSeconds: number;
  cleanPercent: number;
}

export function computeHubVitals(database: db.Database, nowSeconds: number): HubVitals {
  const ladderIds = database.getLadders().map(l => l.id);
  const m = database.getArenaHubMetrics(ladderIds, nowSeconds);
  const totalGames = m.totalMatches * 2;
  const firstTs = m.firstCompletedAt ?? nowSeconds;
  const spanDays = Math.max(1, (nowSeconds - firstTs) / DAY_SECONDS);
  const window7dDays = Math.max(1, Math.min(7, spanDays));
  return {
    totalMatches: m.totalMatches,
    avgPerDay7d: m.totalMatches > 0 ? m.matches7d / window7dDays : 0,
    avgMatchSeconds: m.totalMatches > 0 ? m.totalWallSeconds / m.totalMatches : 0,
    totalWallSeconds: m.totalWallSeconds,
    cleanPercent: totalGames > 0 ? (m.cleanGames / totalGames) * 100 : 100,
  };
}

export function computeLadder(opts: {
  db: db.Database;
  ladder: db.LadderRow;
  entries: readonly db.LeaderboardEntryView[];
  pairs?: readonly db.PairAggregateRow[];
  slotLadders?: readonly db.LadderRow[];
  resolveHref?: AgentHrefResolver;
  nowSeconds: number;
  totalArenaWallSeconds?: number;
}): LadderData {
  const {db: database, ladder, entries, slotLadders, resolveHref, nowSeconds} = opts;
  const matches = database.getMatchMetrics({ladderId: ladder.id});
  const totalArenaWall = opts.totalArenaWallSeconds ?? (() => {
    const ids = database.getLadders().map(l => l.id);
    if (!ids.includes(ladder.id)) ids.push(ladder.id);
    return database.getTotalWallSeconds(ids);
  })();

  const entryMap = new Map<number, db.LeaderboardEntryView>();
  for (const e of entries) entryMap.set(e.versionId, e);
  const classifiedByVersion = new Map(
    arena.classifyLadderEntries(entries, ladder.status).map(c => [c.entry.versionId, c])
  );
  const ladderResolveHref = resolveHref
    ? (slug: string, name: string, _ladder?: db.LadderRow, version?: string) =>
      resolveHref(slug, name, ladder, version)
    : undefined;
  const pairs = opts.pairs ?? database.getPairAggregatesForLadder(ladder.id);
  const multiSeasonSlot = slotLadders && slotLadders.length > 1 ? slotLadders : undefined;

  let summary: LadderSummary;
  let agents: AgentComputeRow[];
  let records: statsUi.AgentRecordRow[];
  let highlights: statsUi.MatchRecordHighlight[];
  if (multiSeasonSlot) {
    const perSeasonRecords: Array<{ladder: db.LadderRow; rows: statsUi.AgentRecordRow[]}> = [];
    const slotMatches = database.getMatchMetrics({
      ladderIds: multiSeasonSlot.map(s => s.id),
    });
    const slotPairsByLadder = new Map<string, db.PairAggregateRow[]>();
    const slotEntriesByLadder = new Map<string, Map<number, db.LeaderboardEntryView>>();
    const slotLadderById = new Map<string, db.LadderRow>();
    const slotEntryMap = new Map<number, db.LeaderboardEntryView>();
    const slotClassifiedByVersion = new Map<number, arena.ClassifiedLadderEntry>();
    for (const season of multiSeasonSlot) {
      const sEntries = season.id === ladder.id
        ? entries
        : database.getLeaderboardEntries(season.id);
      const sPairs = season.id === ladder.id
        ? pairs
        : database.getPairAggregatesForLadder(season.id);
      const sEntryMap = season.id === ladder.id
        ? entryMap
        : new Map(sEntries.map(e => [e.versionId, e]));
      const sClsList = arena.classifyLadderEntries(sEntries, season.status);
      const sClsMap = season.id === ladder.id
        ? classifiedByVersion
        : new Map(sClsList.map(c => [c.entry.versionId, c]));
      slotPairsByLadder.set(season.id, [...sPairs]);
      slotEntriesByLadder.set(season.id, sEntryMap);
      slotLadderById.set(season.id, season);
      for (const cls of sClsList) {
        mergeClassifiedVersion(slotEntryMap, slotClassifiedByVersion, cls);
      }
      perSeasonRecords.push({
        ladder: season,
        rows: computeLadderAgentRecords({
          ladder: season,
          entries: sEntries,
          familyStatsMap: database.getAgentLadderStatsMap(season.id),
          classifiedByVersion: sClsMap,
          resolveHref,
          nowSeconds,
        }),
      });
    }
    summary = summarizeLadderMatches(ladder, slotMatches, totalArenaWall, nowSeconds);
    agents = aggregateAgents(
      slotMatches,
      slotEntryMap,
      ladderResolveHref,
      summary.wallSeconds,
      undefined,
      slotClassifiedByVersion
    );
    records = mergeSlotAgentRecords({
      perSeason: perSeasonRecords,
      primaryLadder: ladder,
      resolveHref,
    });
    highlights = computeMatchRecords({
      matches: slotMatches,
      pairsByLadder: slotPairsByLadder,
      entriesByLadder: slotEntriesByLadder,
      ladderById: slotLadderById,
      resolveHref,
    });
  } else {
    summary = summarizeLadderMatches(ladder, matches, totalArenaWall, nowSeconds);
    agents = aggregateAgents(
      matches,
      entryMap,
      ladderResolveHref,
      summary.wallSeconds,
      undefined,
      classifiedByVersion
    );
    records = computeLadderAgentRecords({
      ladder,
      entries,
      familyStatsMap: database.getAgentLadderStatsMap(ladder.id),
      classifiedByVersion,
      resolveHref,
      nowSeconds,
    });
    highlights = computeMatchRecords({
      matches,
      pairsByLadder: new Map([[ladder.id, pairs]]),
      entriesByLadder: new Map([[ladder.id, entryMap]]),
      ladderById: new Map([[ladder.id, ladder]]),
      resolveHref,
    });
  }

  const pools = ladder.team === 'pools'
    ? computePoolsAnalytics({
      db: database,
      ladder,
      matches,
      entries,
      resolveHref: ladderResolveHref,
      classifiedByVersion,
    })
    : undefined;

  return {
    ladderId: ladder.id,
    slot: ladder.slot,
    name: ladder.name,
    teamMode: ladder.team,
    generatedAt: nowSeconds,
    summary,
    agents,
    records,
    highlights,
    ...(pools ? {
      familiarity: pools.familiarity,
      poolStrength: pools.poolStrength,
      expectedOwnPercent: pools.expectedOwnPercent,
      poolsPublic: pools.poolsPublic,
      ...(pools.poolsBatch ? {poolsBatch: pools.poolsBatch} : {}),
    } : {poolsPublic: false}),
  };
}

export function computeAgentLadder(opts: {
  db: db.Database;
  agent: db.AgentRow;
  ladder: db.LadderRow;
  entries: readonly db.LeaderboardEntryView[];
  resolveHref?: AgentHrefResolver;
  versionId?: number;
  nowSeconds?: number;
  preloadedMatches?: readonly db.MatchMetricRow[];
}): AgentLadderMetrics | undefined {
  const {
    db: database,
    agent,
    ladder,
    entries,
    resolveHref,
    versionId,
    nowSeconds = Math.floor(Date.now() / 1000),
  } = opts;
  const matches = opts.preloadedMatches ?? database.getMatchMetrics({ladderId: ladder.id});
  if (matches.length === 0) return undefined;

  const totalLadderWall = matches.reduce((s, m) => s + m.wallSeconds, 0);
  const entryMap = new Map<number, db.LeaderboardEntryView>();
  for (const e of entries) entryMap.set(e.versionId, e);
  const allAgents = aggregateAgents(matches, entryMap, resolveHref, totalLadderWall, versionId);
  const row = allAgents.find(a => a.agentId === agent.id);
  if (!row) return undefined;

  let familiarity: FamiliarityRow | undefined;
  let poolStrength: PoolStrengthRow | undefined;
  let poolRank: number | undefined;
  let poolTotal: number | undefined;
  let expectedOwnPercent: number | undefined;
  let poolsPublic: boolean | undefined;
  let poolsBatch: PoolsBatchInfo | undefined;

  if (ladder.team === 'pools') {
    const pools = computePoolsAnalytics({
      db: database,
      ladder,
      matches,
      entries,
      resolveHref,
      filterVersionId: versionId,
    });
    familiarity = pools.familiarity.find(f => f.agentId === agent.id);
    const idx = pools.poolStrength.findIndex(p => p.agentId === agent.id);
    if (idx >= 0) {
      poolStrength = pools.poolStrength[idx];
      poolRank = idx + 1;
      poolTotal = pools.poolStrength.length;
    }
    expectedOwnPercent = familiarity?.expectedOwnPercent ?? pools.expectedOwnPercent;
    poolsPublic = pools.poolsPublic;
    poolsBatch = pools.poolsBatch;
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
    brierDelta: row.brierDelta,
    cleanPercent: row.cleanPercent,
    ...(familiarity ? {familiarity} : {}),
    ...(poolStrength ? {poolStrength, poolRank, poolTotal} : {}),
    ...(expectedOwnPercent !== undefined ? {expectedOwnPercent} : {}),
    ...(poolsPublic !== undefined ? {poolsPublic} : {}),
    ...(poolsBatch ? {poolsBatch, generatedAt: nowSeconds} : {}),
  };
}

export interface ProfilePoolMetrics {
  familiarity?: FamiliarityRow;
  poolStrength?: PoolStrengthRow;
  poolRank?: number;
  poolTotal?: number;
  expectedOwnPercent?: number;
  poolsPublic?: boolean;
  poolsBatch?: PoolsBatchInfo;
  generatedAt?: number;
}

function computeAgentFamiliarity(
  agent: db.AgentRow,
  matches: readonly db.MatchMetricRow[],
  entries: readonly db.LeaderboardEntryView[],
  resolveHref: AgentHrefResolver | undefined,
  versionId?: number,
  baseExpectedOwnPercent?: number
): FamiliarityRow | undefined {
  let version: string | undefined;
  for (const e of entries) {
    if (versionId !== undefined ? e.versionId === versionId : e.agentId === agent.id) {
      if (versionId !== undefined || e.role === 'champion' || !version) version = e.version;
    }
  }
  const buckets = {
    own: {matches: 0, wins: 0, ties: 0, losses: 0, scoreSum: 0},
    opp: {matches: 0, wins: 0, ties: 0, losses: 0, scoreSum: 0},
    unknown: {matches: 0, wins: 0, ties: 0, losses: 0, scoreSum: 0},
  };
  let total = 0;
  let sameProjectMatches = 0;
  let pilotOwnScore = 0;
  let pilotOwnGames = 0;
  let faceOwnScore = 0;
  let faceOwnGames = 0;

  for (const m of matches) {
    const [g1, g2] = m.games;
    const p1Score = matchScoreForP1(m.category);
    const ternary = ratings.toTernaryMatchOutcome(m.category);
    const l1 = parsePoolTeamLabel(m.p1.teamLabel).knownTo;
    const l2 = parsePoolTeamLabel(m.p2.teamLabel).knownTo;
    const civilWar = m.p1.agentId === m.p2.agentId;

    if (m.p1.agentId === agent.id && (versionId === undefined || m.p1.versionId === versionId)) {
      version = version ?? m.p1.version;
      total++;
      if (civilWar) sameProjectMatches++;
      const p1OwnsT1 = l1 === 'P1' || (civilWar && l1 === 'P2');
      const p1OwnsT2 = l2 === 'P1' || (civilWar && l2 === 'P2');
      const key = p1OwnsT1 || p1OwnsT2 ? 'own' : l1 === 'P2' || l2 === 'P2' ? 'opp' : 'unknown';
      const b = buckets[key];
      b.matches++;
      b.scoreSum += p1Score;
      if (ternary.p1 === 'W') b.wins++;
      else if (ternary.p1 === 'L') b.losses++;
      else b.ties++;
      if (p1OwnsT1) {
        pilotOwnScore += outcomeScore(g1.outcome);
        pilotOwnGames++;
        faceOwnScore += outcomeScore(g2.outcome);
        faceOwnGames++;
      } else if (p1OwnsT2) {
        faceOwnScore += outcomeScore(g1.outcome);
        faceOwnGames++;
        pilotOwnScore += outcomeScore(g2.outcome);
        pilotOwnGames++;
      }
    }
    if (m.p2.agentId === agent.id && (versionId === undefined || m.p2.versionId === versionId)) {
      version = version ?? m.p2.version;
      total++;
      if (civilWar) sameProjectMatches++;
      const p2OwnsT1 = l1 === 'P2' || (civilWar && l1 === 'P1');
      const p2OwnsT2 = l2 === 'P2' || (civilWar && l2 === 'P1');
      const key = p2OwnsT1 || p2OwnsT2 ? 'own' : l1 === 'P1' || l2 === 'P1' ? 'opp' : 'unknown';
      const b = buckets[key];
      b.matches++;
      b.scoreSum += 1 - p1Score;
      if (ternary.p2 === 'W') b.wins++;
      else if (ternary.p2 === 'L') b.losses++;
      else b.ties++;
      const g1P2 = 1 - outcomeScore(g1.outcome);
      const g2P2 = 1 - outcomeScore(g2.outcome);
      if (p2OwnsT2) {
        pilotOwnScore += g1P2;
        pilotOwnGames++;
        faceOwnScore += g2P2;
        faceOwnGames++;
      } else if (p2OwnsT1) {
        faceOwnScore += g1P2;
        faceOwnGames++;
        pilotOwnScore += g2P2;
        pilotOwnGames++;
      }
    }
  }
  if (total === 0) return undefined;
  const toBucket = (
    b: {matches: number; wins: number; ties: number; losses: number; scoreSum: number}
  ): FamiliarityBucket => ({
    matches: b.matches,
    sharePercent: (b.matches / total) * 100,
    wins: b.wins,
    ties: b.ties,
    losses: b.losses,
    ...(b.matches > 0 ? {scorePercent: (b.scoreSum / b.matches) * 100} : {}),
  });
  const own = toBucket(buckets.own);
  const opp = toBucket(buckets.opp);
  const unknown = toBucket(buckets.unknown);
  const edgeDelta = own.scorePercent !== undefined && opp.scorePercent !== undefined
    ? own.scorePercent - opp.scorePercent
    : undefined;
  const expectedOwnPercent = baseExpectedOwnPercent !== undefined
    ? baseExpectedOwnPercent * ((total - sameProjectMatches) / total)
    : undefined;
  return {
    agentId: agent.id,
    slug: agent.slug,
    name: agent.name,
    version: version ?? '',
    href: resolveHref?.(agent.slug, agent.name, undefined, version),
    matches: total,
    ...(expectedOwnPercent !== undefined ? {expectedOwnPercent} : {}),
    own,
    opp,
    unknown,
    ...(pilotOwnGames > 0 ? {pilotOwnPercent: (pilotOwnScore / pilotOwnGames) * 100} : {}),
    ...(faceOwnGames > 0 ? {faceOwnPercent: (faceOwnScore / faceOwnGames) * 100} : {}),
    ...(edgeDelta !== undefined ? {edgeDelta} : {}),
  };
}

export function computeProfilePoolSections(opts: {
  db: db.Database;
  agent: db.AgentRow;
  ladder: db.LadderRow;
  entries: readonly db.LeaderboardEntryView[];
  agentEntries: ReadonlyArray<{versionId: number; version: string}>;
  resolveHref?: AgentHrefResolver;
  nowSeconds: number;
}): Record<string, string> {
  const {db: database, agent, ladder, entries, agentEntries, resolveHref, nowSeconds} = opts;
  const pool: Record<string, string> = {all: ''};
  for (const e of agentEntries) pool[e.version] = '';
  if (ladder.team !== 'pools' || ladder.status === 'upcoming') return pool;

  const matches = database.getMatchMetrics({ladderId: ladder.id, includeWinHistory: false});
  if (matches.length === 0) return pool;

  const pools = computePoolsAnalytics({db: database, ladder, matches, entries, resolveHref});
  const idx = pools.poolStrength.findIndex(p => p.agentId === agent.id);
  const sharedPool: ProfilePoolMetrics = {
    ...(idx >= 0
      ? {
        poolStrength: pools.poolStrength[idx],
        poolRank: idx + 1,
        poolTotal: pools.poolStrength.length,
      }
      : {}),
    ...(pools.expectedOwnPercent !== undefined
      ? {expectedOwnPercent: pools.expectedOwnPercent}
      : {}),
    poolsPublic: pools.poolsPublic,
    ...(pools.poolsBatch ? {poolsBatch: pools.poolsBatch} : {}),
    generatedAt: nowSeconds,
  };

  const allFam = pools.familiarity.find(f => f.agentId === agent.id);
  const allNode = renderProfilePoolSection({
    ...sharedPool,
    ...(allFam ? {familiarity: allFam} : {}),
  });
  pool.all = allNode ? String(allNode) : '';

  for (const e of agentEntries) {
    const fam = computeAgentFamiliarity(
      agent,
      matches,
      entries,
      resolveHref,
      e.versionId,
      pools.expectedOwnPercent
    );
    const node = renderProfilePoolSection({...sharedPool, ...(fam ? {familiarity: fam} : {})});
    pool[e.version] = node ? String(node) : '';
  }
  return pool;
}

// ---------- TSX Renderers (Minimal, zero explanatory prose outside tooltips) ----------

export function renderHubVitals(data: HubVitals): util.Child {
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

function statsRowAttrs(
  row: {active?: boolean; best?: boolean; secondary?: boolean; provisional?: boolean},
  extra?: string
): {
  isActive: boolean;
  isBest: boolean;
  isRetired: boolean;
  isSecondary: boolean;
  isProvisional: boolean;
  boldName: boolean;
  className?: string;
  title?: string;
} {
  const isActive = row.active ?? true;
  const isBest = row.best ?? true;
  const isRetired = !isActive;
  const isSecondary = row.secondary ?? false;
  const isProvisional = isActive && (row.provisional ?? false);
  const classes: string[] = [];
  if (extra) classes.push(extra);
  if (isRetired) {
    classes.push('secondary', 'hide');
  } else {
    if (isProvisional) classes.push('provisional');
    if (isSecondary) classes.push('secondary');
  }
  return {
    isActive,
    isBest,
    isRetired,
    isSecondary,
    isProvisional,
    boldName: !isRetired && !isSecondary && !isProvisional,
    className: classes.length > 0 ? classes.join(' ') : undefined,
    title: isProvisional
      ? `Provisional (SE > ${RANKED_MAX_SE} Elo)`
      : undefined,
  };
}

function formatMixTargetTitle(expectedOwnPercent?: number): string {
  if (expectedOwnPercent === undefined) return 'Own / Opponent / Unknown match share';
  const expOwn = Math.round(expectedOwnPercent);
  const expUnk = Math.max(0, 100 - expOwn * 2);
  return `Own / Opponent / Unknown match share (target ${expOwn}/${expOwn}/${expUnk}%)`;
}

function renderFamiliarityTable(
  rows: readonly FamiliarityRow[],
  expectedOwnPercent?: number
): util.Child {
  const splitTitle = formatMixTargetTitle(expectedOwnPercent);
  const hasActive = rows.some(r => r.active ?? true);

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
            const attrs = statsRowAttrs(r);
            const nameNode = attrs.boldName ? <strong>{r.name}</strong> : r.name;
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
            const rowSplitTitle = formatMixTargetTitle(r.expectedOwnPercent ?? expectedOwnPercent);
            return (
              <tr
                className={attrs.className}
                data-active={attrs.isActive ? 'true' : undefined}
                data-best={attrs.isBest ? 'true' : undefined}
                data-retired={attrs.isRetired ? 'true' : undefined}
                title={attrs.title}
              >
                <td data-val={`${r.name.toLowerCase()} ${r.version.toLowerCase()}`}>
                  {r.href ? <a href={r.href} className='subtle'>{nameNode}</a> : nameNode}
                  {' '}
                  <span className='agent-ver'>
                    <code className='muted'>{r.version}</code>
                    {attrs.isRetired ? (
                      <>
                        {' '}
                        <span className='muted'>(retired)</span>
                      </>
                    ) : undefined}
                  </span>
                </td>
                <td data-val={r.own.sharePercent.toFixed(2)}>
                  <div className='split-bar-cell' title={rowSplitTitle}>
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
          <tr className={hasActive ? 'stats-empty-row hide' : 'stats-empty-row'}>
            <td colSpan={6} className='muted empty-state'>
              No matches recorded for this filter.
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

function renderPoolStrengthTable(
  rows: readonly PoolStrengthRow[],
  poolsPublic: boolean,
  poolsBatch?: PoolsBatchInfo,
  generatedAt?: number
): util.Child {
  if (!poolsPublic && rows.length === 0) {
    const size = poolsBatch?.size ?? POOLS_BATCH_SIZE;
    const matches = poolsBatch?.matches ?? 0;
    const remaining = Math.max(1, size - (matches % size));
    return (
      <p className='muted empty-state'>
        Team pool stats batched while ladder is active · {remaining}/{size} matches remaining for
        {' '}first batch
      </p>
    );
  }
  const digits = poolsPublic ? 1 : 0;
  const remaining = poolsBatch ? poolsBatch.size - (poolsBatch.matches % poolsBatch.size) : 0;
  const updatedText = poolsBatch?.updatedAt !== undefined && generatedAt !== undefined
    ? `Updated ${formatRelativeAge(generatedAt, poolsBatch.updatedAt)} · ` +
      `${remaining}/${poolsBatch.size} matches until refresh`
    : undefined;
  const hasActive = rows.some(p => p.active ?? true);
  let activeRank = 0;

  return (
    <>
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
                title={
                  poolsPublic
                    ? '2-game mirror matchups won vs. lost by this pool ' +
                      '(2–0 or 1.5–0.5 vs. 0–2 or 0.5–1.5)'
                    : 'Net 2-game mirror win margin (2–0 or 1.5–0.5 wins minus losses per match)'
                }
              >
                Wins
              </th>
              <th
                className='num sortable'
                data-col='4'
                data-type='num'
                title="Game win rate when piloted by the pool's own author"
              >
                Author
              </th>
              <th
                className='num sortable'
                data-col='5'
                data-type='num'
                title={
                  "Author piloting synergy: Author score minus Elo expectation, minus the pool's " +
                  'neutral edge (positive = author pilots its own teams better than neutral agents)'
                }
              >
                Author Δ
              </th>
              {poolsPublic && (
                <th
                  className='num sortable'
                  data-col='6'
                  data-type='num'
                  title='Total games dealt from this project pool'
                >
                  Games
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map(p => {
              const hasTeams = poolsPublic && p.teams !== undefined && p.teams.length > 0;
              const attrs = statsRowAttrs(p, hasTeams ? 'battle-row pool-row' : undefined);
              const rank = attrs.isActive ? ++activeRank : undefined;
              const nameNode = attrs.boldName ? <strong>{p.name}</strong> : p.name;
              const deltaCls = p.authorDelta === undefined
                ? 'num muted'
                : p.authorDelta >= 2
                  ? 'num hm-w2'
                  : p.authorDelta <= -2
                    ? 'num hm-l2'
                    : 'num';
              const winsCls = poolsPublic
                ? 'num'
                : p.netWinPercent === undefined
                  ? 'num muted'
                  : p.netWinPercent >= 5
                    ? 'num hm-w2'
                    : p.netWinPercent <= -5
                      ? 'num hm-l2'
                      : 'num';
              const winsSortVal = poolsPublic
                ? String((p.mirrorWins ?? 0) - (p.mirrorLosses ?? 0))
                : p.netWinPercent !== undefined
                  ? String(p.netWinPercent)
                  : '';
              return (
                <>
                  <tr
                    className={attrs.className}
                    data-active={attrs.isActive ? 'true' : undefined}
                    data-best={attrs.isBest ? 'true' : undefined}
                    data-retired={attrs.isRetired ? 'true' : undefined}
                    data-pool-id={hasTeams ? String(p.agentId) : undefined}
                    tabIndex={hasTeams ? 0 : undefined}
                    aria-expanded={hasTeams ? 'false' : undefined}
                    title={attrs.title}
                  >
                    {rank !== undefined ? (
                      <td className='num' data-val={String(rank)}><strong>{rank}</strong></td>
                    ) : (
                      <td className='num muted' data-val=''>—</td>
                    )}
                    <td data-val={p.name.toLowerCase()}>
                      {hasTeams && (
                        <span className='battle-toggle' aria-hidden='true'>{'\u25b8'}</span>
                      )}
                      {p.href ? <a href={p.href} className='subtle'>{nameNode}</a> : nameNode}
                      {attrs.isRetired ? (
                        <>
                          {' '}
                          <span className='muted'>(retired)</span>
                        </>
                      ) : undefined}
                    </td>
                    <td
                      className='num'
                      data-val={p.neutralPercent !== undefined ? p.neutralPercent.toFixed(2) : ''}
                    >
                      <strong>{formatPct(p.neutralPercent, digits)}</strong>
                    </td>
                    <td className={winsCls} data-val={winsSortVal}>
                      {poolsPublic
                        ? `${p.mirrorWins ?? 0}–${p.mirrorLosses ?? 0}`
                        : formatSignedPct(p.netWinPercent, 0)}
                    </td>
                    <td
                      className='num'
                      data-val={p.authorPercent !== undefined ? p.authorPercent.toFixed(2) : ''}
                    >
                      {formatPct(p.authorPercent, digits)}
                    </td>
                    <td
                      className={deltaCls}
                      data-val={p.authorDelta !== undefined ? p.authorDelta.toFixed(2) : ''}
                    >
                      {formatSignedPct(p.authorDelta, digits)}
                    </td>
                    {poolsPublic && (
                      <td className='num muted' data-val={String(p.games ?? 0)}>
                        {(p.games ?? 0).toLocaleString('en-US')}
                      </td>
                    )}
                  </tr>
                  {hasTeams && p.teams && (
                    <tr className='battle-detail-row hide' data-pool-detail={String(p.agentId)}>
                      <td colSpan={7}>
                        <div className='pool-teams-list'>
                          {p.teams.map(t => {
                            const sprites = util.renderSpeciesMinisprites(t.species) ?? (
                              <span className='party-minisprites' />
                            );
                            const teamKey = `${p.agentId}:${t.teamIndex}`;
                            return (
                              <div className='pool-team-item'>
                                <span className='pool-team-idx'>#{t.teamIndex}</span>
                                {t.paste ? (
                                  <button
                                    type='button'
                                    className='pool-team-btn'
                                    data-pool-team={teamKey}
                                    aria-expanded='false'
                                    title={`View Team #${t.teamIndex} export`}
                                  >
                                    {sprites}
                                  </button>
                                ) : sprites}
                                <strong className='pool-team-pct num'>
                                  {formatPct(t.neutralPercent)}
                                </strong>
                                <span className='pool-team-meta muted'>
                                  ({t.mirrorWins}–{t.mirrorLosses} · {t.games} games)
                                </span>
                              </div>
                            );
                          })}
                        </div>
                        {p.teams.map(t => t.paste ? (
                          <div
                            className='pool-team-paste hide'
                            data-pool-paste={`${p.agentId}:${t.teamIndex}`}
                          >
                            <div className='pool-team-paste-head'>
                              <span className='muted'>
                                <strong>{p.name}</strong> · Team #{t.teamIndex}
                              </span>
                              <button type='button' className='pool-paste-copy'>Copy</button>
                            </div>
                            <pre>{t.paste}</pre>
                          </div>
                        ) : undefined)}
                      </td>
                    </tr>
                  )}
                </>
              );
            })}
            <tr className={hasActive ? 'stats-empty-row hide' : 'stats-empty-row'}>
              <td colSpan={poolsPublic ? 7 : 6} className='muted empty-state'>
                No team pools recorded for this filter.
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      {updatedText && <p className='muted pool-batch-note'>{updatedText}</p>}
    </>
  );
}

function renderLadderRuntimeTable(agents: readonly AgentComputeRow[]): util.Child {
  const hasPreview = agents.some(a => a.teamPreviewMillis !== undefined);
  const hasBrier = agents.some(a => a.brier !== undefined);
  const hasBrierDelta = agents.some(a => a.brierDelta !== undefined);
  const hasActive = agents.some(a => a.active ?? true);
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
  const cBrierDelta = hasBrierDelta ? col++ : -1;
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
                title='Mean per-game win-probability Brier score (lower is better)'
              >
                Brier
              </th>
            )}
            {hasBrierDelta && (
              <th
                className='num sortable'
                data-col={String(cBrierDelta)}
                data-type='num'
                data-asc='1'
                title={
                  'Graph-adjusted head-to-head Brier difference vs. field on shared turns ' +
                  '(negative is better)'
                }
              >
                ΔBrier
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
          {agents.map(a => {
            const attrs = statsRowAttrs(a);
            const nameNode = attrs.boldName ? <strong>{a.name}</strong> : a.name;
            return (
              <tr
                className={attrs.className}
                data-active={attrs.isActive ? 'true' : undefined}
                data-best={attrs.isBest ? 'true' : undefined}
                data-retired={attrs.isRetired ? 'true' : undefined}
                title={attrs.title}
              >
                <td data-val={`${a.name.toLowerCase()} ${a.version.toLowerCase()}`}>
                  {a.href ? <a href={a.href} className='subtle'>{nameNode}</a> : nameNode}
                  {' '}
                  <span className='agent-ver'>
                    <code className='muted'>{a.version}</code>
                    {attrs.isRetired ? (
                      <>
                        {' '}
                        <span className='muted'>(retired)</span>
                      </>
                    ) : undefined}
                  </span>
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
                {hasBrierDelta && (
                  <td
                    className='num'
                    data-val={a.brierDelta !== undefined ? a.brierDelta.toFixed(4) : ''}
                  >
                    {a.brierDelta !== undefined
                      ? formatSignedBrier(a.brierDelta)
                      : <span className='muted'>—</span>}
                  </td>
                )}
                <td
                  className={`num ${a.cleanPercent >= 99 ? 'yes' : 'warn'}`}
                  data-val={a.cleanPercent.toFixed(2)}
                >
                  {a.cleanPercent.toFixed(1)}%
                </td>
              </tr>
            );
          })}
          <tr className={hasActive ? 'stats-empty-row hide' : 'stats-empty-row'}>
            <td colSpan={col + 1} className='muted empty-state'>
              No matches recorded for this filter.
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

function renderLadderRecordsPane(
  records: readonly statsUi.AgentRecordRow[],
  highlights: readonly statsUi.MatchRecordHighlight[]
): util.Child {
  const hasActive = records.some(r => r.active ?? true);
  return (
    <div className='records-stack'>
      {highlights.length > 0 && (
        <div className='table-wrap'>
          <table className='standings-table'>
            <thead>
              <tr>
                <th>Record</th>
                <th className='num'>Value</th>
                <th>Match / Pair</th>
                <th className='num records-hide-sm'>Date</th>
              </tr>
            </thead>
            <tbody>
              {statsUi.renderMatchRecordsRowsNode({highlights})}
            </tbody>
          </table>
        </div>
      )}

      <div className='table-wrap'>
        <table className='standings-table stats-table'>
          <thead>
            <tr>
              <th className='sortable' data-col='0' data-type='str'>Agent</th>
              <th
                className='num sortable'
                data-col='1'
                data-type='num'
                title='Peak non-provisional MAP Elo across versions'
              >
                Peak Elo
              </th>
              <th
                className='num sortable records-hide-sm'
                data-col='2'
                data-type='num'
                data-asc='1'
                title='Best official non-provisional rank achieved'
              >
                Best #
              </th>
              <th
                className='num sortable'
                data-col='3'
                data-type='num'
                title='Longest continuous time held at #1 across versions'
              >
                #1 Reign
              </th>
              <th
                className='num sortable'
                data-col='4'
                data-type='num'
                title='Longest consecutive unbeaten streak (W or T)'
              >
                Unbeaten
              </th>
              <th
                className='num sortable records-hide-sm'
                data-col='5'
                data-type='num'
                title='Longest consecutive winless streak (L or T)'
              >
                Winless
              </th>
              <th
                className='num sortable'
                data-col='6'
                data-type='num'
                title='Longest consecutive outright win streak'
              >
                Win
              </th>
              <th
                className='num sortable records-hide-sm'
                data-col='7'
                data-type='num'
                title='Longest consecutive outright loss streak'
              >
                Loss
              </th>
            </tr>
          </thead>
          <tbody>
            {statsUi.renderAgentRecordRowsNode({
              rows: records,
              sortKey: 'peakElo',
              sortDir: -1,
              omitEmptyRow: true,
            })}
            <tr className={hasActive ? 'stats-empty-row hide' : 'stats-empty-row'}>
              <td colSpan={8} className='muted empty-state'>
                No records for this filter.
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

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
              title='Share of 2-game matches with a decisive winner (not 1–1 split)'
            >
              <span className='muted'>Decisive</span>
              <strong>{s.decisivePercent.toFixed(1)}%</strong>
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

          <nav className='subnav stats-subnav' aria-label='Ladder stats view'>
            <ul>
              {isPools ? (
                <>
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
                  {' — '}
                  <li>
                    <input type='radio' name='ladder-stats-tab' id='ls-records' value='records' />
                    <label htmlFor='ls-records'>Records</label>
                  </li>
                </>
              ) : (
                <>
                  <li>
                    <input type='radio' name='ladder-stats-tab' id='ls-run' value='run' checked />
                    <label htmlFor='ls-run'>Runtime</label>
                  </li>
                  {' — '}
                  <li>
                    <input type='radio' name='ladder-stats-tab' id='ls-records' value='records' />
                    <label htmlFor='ls-records'>Records</label>
                  </li>
                </>
              )}
            </ul>
          </nav>

          {isPools && (
            <>
              <div data-stats-pane='fam'>
                {renderFamiliarityTable(data.familiarity ?? [], data.expectedOwnPercent)}
              </div>
              <div data-stats-pane='pools' className='hide'>
                {renderPoolStrengthTable(
                  data.poolStrength ?? [],
                  data.poolsPublic,
                  data.poolsBatch,
                  data.generatedAt
                )}
              </div>
            </>
          )}
          <div data-stats-pane='run' className={isPools ? 'hide' : undefined}>
            {renderLadderRuntimeTable(data.agents)}
          </div>
          <div data-stats-pane='records' className='hide'>
            {renderLadderRecordsPane(data.records, data.highlights)}
          </div>
          <script>{util.raw(bundleClient('client-ladder-stats'))}</script>
        </div>
      </details>
    </section>
  );
}

export function renderProfilePoolSection(metrics: ProfilePoolMetrics | undefined): util.Child {
  const f = metrics?.familiarity;
  const p = metrics?.poolStrength;
  const batch = metrics?.poolsBatch;
  const isPendingBatch = !p && batch !== undefined && batch.updatedAt === undefined;
  if (!f && !p && !isPendingBatch) return undefined;
  const poolsPublic = metrics?.poolsPublic ?? (p?.games !== undefined);
  const digits = poolsPublic ? 1 : 0;
  const rowExpOwn = f?.expectedOwnPercent ?? metrics?.expectedOwnPercent;
  const expOwn = rowExpOwn !== undefined ? Math.round(rowExpOwn) : undefined;
  const expUnk = expOwn !== undefined ? Math.max(0, 100 - expOwn * 2) : undefined;
  const famTitle = expOwn !== undefined
    ? `Expected Own/Opponent/Unknown: ${expOwn}/${expOwn}/${expUnk}%`
    : undefined;
  const remaining = batch ? batch.size - (batch.matches % batch.size) : 0;
  const poolHeaderRight = poolsPublic && p
    ? `${(p.games ?? 0).toLocaleString('en-US')} games`
    : batch?.updatedAt !== undefined && metrics?.generatedAt !== undefined
      ? `Updated ${formatRelativeAge(metrics.generatedAt, batch.updatedAt)}`
      : batch
        ? `${batch.matches}/${batch.size} matches`
        : '';
  const poolHeaderTitle = poolsPublic
    ? 'Total games dealt from this project pool across all pilots'
    : batch?.updatedAt !== undefined
      ? `${remaining}/${batch.size} matches until next refresh`
      : batch
        ? `Team pool stats refresh in ${batch.size}-match batches while active`
        : undefined;

  return (
    <div className='profile-pool-grid'>
      {f && (
        <div className='profile-pool-box'>
          <div className='table-wrap'>
            <table className='standings-table stats-table'>
              <thead>
                <tr>
                  <th title={famTitle}>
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
      {(p || isPendingBatch) && (
        <div className='profile-pool-box'>
          <div className='table-wrap'>
            <table className='standings-table stats-table'>
              <thead>
                <tr>
                  <th>Pool</th>
                  <th className='num muted pool-games-th' title={poolHeaderTitle}>
                    {poolHeaderRight}
                  </th>
                </tr>
              </thead>
              <tbody>
                {p ? (
                  <>
                    <tr
                      title={
                        poolsPublic && p.neutralGames !== undefined
                          ? `Game win rate under third-party pilots (${p.neutralGames} games, ` +
                            'excludes author\'s own matches)'
                          : 'Game win rate under third-party pilots ' +
                            '(excludes author\'s own matches)'
                      }
                    >
                      <td><strong>Neutral</strong></td>
                      <td className='num'>
                        {formatPct(p.neutralPercent, digits)}{' '}
                        {metrics?.poolRank !== undefined && metrics.poolTotal !== undefined && (
                          <span className='muted'>(#{metrics.poolRank}/{metrics.poolTotal})</span>
                        )}
                      </td>
                    </tr>
                    <tr
                      title={
                        poolsPublic
                          ? '2-game mirror matchups won vs. lost by this pool ' +
                            '(2–0 or 1.5–0.5 vs. 0–2 or 0.5–1.5)'
                          : 'Net 2-game mirror win margin ' +
                            '(2–0 or 1.5–0.5 wins minus losses per match)'
                      }
                    >
                      <td><strong>Wins</strong></td>
                      <td className='num'>
                        {poolsPublic
                          ? `${p.mirrorWins ?? 0}–${p.mirrorLosses ?? 0}`
                          : formatSignedPct(p.netWinPercent, 0)}
                      </td>
                    </tr>
                    <tr
                      title={
                        poolsPublic && p.authorGames !== undefined
                          ? 'Game win rate when piloted by this project\'s own agent ' +
                            `(${p.authorGames} games); delta is Author score minus Elo ` +
                            'expectation minus the pool\'s neutral edge'
                          : 'Game win rate when piloted by this project\'s own agent; ' +
                            'delta is Author score minus Elo expectation minus the pool\'s ' +
                            'neutral edge'
                      }
                    >
                      <td><strong>Author</strong></td>
                      <td className='num'>
                        {formatPct(p.authorPercent, digits)}
                        {p.authorDelta !== undefined && (
                          <>
                            {' '}
                            <span className='muted'>
                              ({formatSignedPct(p.authorDelta, digits)})
                            </span>
                          </>
                        )}
                      </td>
                    </tr>
                  </>
                ) : (
                  <tr>
                    <td colSpan={2} className='muted pool-pending-cell'>
                      Released every {batch?.size ?? POOLS_BATCH_SIZE} matches
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------- Dedicated /arena/stats/ Page ----------

export function renderArenaPage(opts: {
  data: ArenaData;
  renderer: build.Renderer;
  style: string;
  liveTournament?: db.TournamentRow;
  restarting?: boolean;
}): string {
  const {data, renderer, style, liveTournament, restarting} = opts;
  const clientPayload: statsUi.ArenaStatsPayload = {
    rankedMaxSe: RANKED_MAX_SE,
    ladders: data.ladders.map((l, idx) => ({
      slot: l.slot,
      name: l.slot.toUpperCase(),
      color: ladderColor(l.slot, idx),
    })),
    daily: data.daily,
    agentsByScope: data.agentsByScope,
    recordsByScope: data.recordsByScope,
    highlightsByScope: data.highlightsByScope,
  };
  const safeJson = util.safeJson(clientPayload);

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
            title='Total Arena compute time and 7-day active utilization'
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
          <h2><a href='#throughput' className='subtle'>Throughput</a></h2>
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
              <tt>{l.slot.toUpperCase()}</tt>
            </span>
          ))}
        </div>
        <figure className='chart' id='throughput-svg'>
          {statsUi.renderThroughputChartNode({
            daily: clientPayload.daily,
            ladders: clientPayload.ladders,
            metric: 'matches',
            range: 30,
          }).node}
        </figure>
      </section>

      <section id='ladders'>
        <h2><a href='#ladders' className='subtle'>Ladders</a></h2>
        <div className='table-wrap'>
          <table className='standings-table stats-table' id='stats-ladders-table'>
            <thead>
              <tr>
                <th className='sortable' data-col='0' data-type='num' data-asc='1'>Ladder</th>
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
                  title='Total wall-clock time and share of Arena compute'
                >
                  Wall
                </th>
                <th
                  className='num sortable'
                  data-col='8'
                  data-type='num'
                  title='Games ending cleanly without faults'
                >
                  Clean
                </th>
              </tr>
            </thead>
            <tbody>
              {data.ladders.map((l, idx) => {
                const slotIdx = db.ALL_SLOTS.indexOf(l.slot);
                const slotOrder = slotIdx >= 0 ? slotIdx : db.ALL_SLOTS.length + idx;
                return (
                  <tr>
                    <td data-val={String(slotOrder)}>
                      <i className='swatch' style={`background:${ladderColor(l.slot, idx)}`} />
                      <a href={l.href} className='subtle'>
                        <strong><tt>{l.slot.toUpperCase()}</tt></strong>
                      </a>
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
                    <td className='num' data-val={l.avgTurns.toFixed(2)}>
                      {l.avgTurns.toFixed(1)}
                    </td>
                    <td className='num' data-val={l.decisivePercent.toFixed(2)}>
                      {l.decisivePercent.toFixed(1)}%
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
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {data.endings.length > 0 && (
        <section id='endings'>
          <h2><a href='#endings' className='subtle'>Endings</a></h2>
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
        <div className='stats-scope-bar'>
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
                    <label htmlFor={`as-${l.slot}`}>{l.slot.toUpperCase()}</label>
                  </li>
                </>
              ))}
            </ul>
          </nav>
          <nav className='inline-nav' aria-label='Agent stats view'>
            <ul>
              <li>
                <input type='radio' name='agent-view' id='av-compute' value='compute' checked />
                <label htmlFor='av-compute'>Compute</label>
              </li>
              {' — '}
              <li>
                <input type='radio' name='agent-view' id='av-records' value='records' />
                <label htmlFor='av-records'>Records</label>
              </li>
            </ul>
          </nav>
        </div>
        <h2><a href='#agents' className='subtle'>Agents</a></h2>
        <figure
          className='chart hide'
          id='scatter-svg'
          title={
            'Elo vs. mean turn latency (log scale); dot area scales with wall-clock time; ' +
            'dashed line marks Pareto frontier'
          }
        />
        <div className='table-wrap' id='stats-agents-compute'>
          <table className='standings-table stats-table'>
            <thead>
              <tr>
                <th className='sortable' data-sort='name'>Agent</th>
                <th
                  className='num sortable'
                  data-sort='elo'
                  title='MAP Elo ± 95% CI (highest-Elo ladder under All)'
                >
                  Elo
                </th>
                <th className='num sortable' data-sort='matches'>
                  Matches
                </th>
                <th className='num sortable' data-sort='wallSeconds'>
                  Wall
                </th>
                <th
                  className='num sortable'
                  data-sort='thinkSeconds'
                  title='Active think time (excluding opponent turns)'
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
                  title='Mean per-game win-probability Brier score (lower is better)'
                >
                  Brier
                </th>
                <th
                  className='num sortable'
                  data-sort='brierDelta'
                  title={
                    'Graph-adjusted head-to-head Brier difference vs. field on shared turns ' +
                    '(negative is better)'
                  }
                >
                  ΔBrier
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
            <tbody id='stats-agents-body'>
              {statsUi.renderStatsAgentRowsNode({
                rows: clientPayload.agentsByScope.all ?? [],
                sortKey: 'elo',
                sortDir: -1,
                rankedMaxSe: RANKED_MAX_SE,
              })}
            </tbody>
          </table>
        </div>
        <div className='records-stack hide' id='records'>
          <div
            className={(clientPayload.highlightsByScope.all?.length ?? 0) > 0
              ? 'table-wrap'
              : 'table-wrap hide'}
            id='stats-match-records'
          >
            <table className='standings-table'>
              <thead>
                <tr>
                  <th>Record</th>
                  <th className='num'>Value</th>
                  <th>Match / Pair</th>
                  <th className='num records-hide-sm' id='records-last-col'>Ladder</th>
                </tr>
              </thead>
              <tbody id='stats-records-body'>
                {statsUi.renderMatchRecordsRowsNode({
                  highlights: clientPayload.highlightsByScope.all ?? [],
                  showLadder: true,
                })}
              </tbody>
            </table>
          </div>
          <div className='table-wrap' id='stats-agents-records'>
            <table className='standings-table stats-table'>
              <thead>
                <tr>
                  <th className='sortable' data-rec-sort='name'>Agent</th>
                  <th className='records-hide-sm' id='rec-ladder-th'>Ladder</th>
                  <th
                    className='num sortable'
                    data-rec-sort='peakElo'
                    title='Peak non-provisional MAP Elo'
                  >
                    Peak Elo
                  </th>
                  <th
                    className='num sortable records-hide-sm'
                    data-rec-sort='bestRank'
                    title='Best official non-provisional rank'
                  >
                    Best #
                  </th>
                  <th
                    className='num sortable'
                    data-rec-sort='top1MaxSeconds'
                    title='Longest continuous time held at #1'
                  >
                    #1 Reign
                  </th>
                  <th
                    className='num sortable'
                    data-rec-sort='maxUnbeatenStreak'
                    title='Longest consecutive unbeaten streak (W or T)'
                  >
                    Unbeaten
                  </th>
                  <th
                    className='num sortable records-hide-sm'
                    data-rec-sort='maxWinlessStreak'
                    title='Longest consecutive winless streak (L or T)'
                  >
                    Winless
                  </th>
                  <th
                    className='num sortable'
                    data-rec-sort='maxWinStreak'
                    title='Longest consecutive outright win streak'
                  >
                    Win
                  </th>
                  <th
                    className='num sortable records-hide-sm'
                    data-rec-sort='maxLossStreak'
                    title='Longest consecutive outright loss streak'
                  >
                    Loss
                  </th>
                  <th className='num sortable records-hide-sm' data-rec-sort='matches'>
                    Matches
                  </th>
                </tr>
              </thead>
              <tbody id='stats-agent-records-body'>
                {statsUi.renderAgentRecordRowsNode({
                  rows: clientPayload.recordsByScope.all ?? [],
                  sortKey: 'peakElo',
                  sortDir: -1,
                  showLadder: true,
                  includeMatches: true,
                })}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <div id='stats-tooltip' className='stats-tooltip hide' />
      <script id='arena-stats-data' type='application/json'>{util.raw(safeJson)}</script>
      <script>{util.raw(bundleClient('client-stats'))}</script>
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
    description:
      'Arena statistics, rating distributions, matchmaking balance, records, and telemetry ' +
      'across competitive Pokémon AI ladders.',
    header,
    path: '/arena/stats/',
    style,
    content,
  });
}
