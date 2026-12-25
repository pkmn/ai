import {DatabaseSync} from 'node:sqlite';

import * as ratings from '../server/ratings';
import {getFormatBestOf, scoreFromCategory} from '../static/util';

import * as ladders from './ladders';
import * as matchGames from './match-games';

export {
  mapMatchGameRow,
  parsePokemonHealthJson,
  parseWinHistoryJson,
  serializePokemonHealth,
  serializeWinHistory,
} from './match-games';
export type {
  MatchGameInput,
  MatchGameRow,
  MatchGameSideInput,
  MatchGameSideStats,
  PokemonColor,
  PokemonHealth,
  WinHistoryPoint,
} from './match-games';

export interface CompletedMatchPayload {
  id: string;
  ladderId: string;
  p1VersionId: number;
  p2VersionId: number;
  seed: string;
  p1TeamLabel?: string;
  p2TeamLabel?: string;
  outcome?: ratings.GameOutcome;
  category?: string;
  games: readonly matchGames.MatchGameInput[];
  p1Errors?: ProtocolErrors;
  p2Errors?: ProtocolErrors;
  startedAt?: number;
  completedAt: number;
}

export interface ProtocolErrors {
  invalidCantMove: number;
  invalidCantSwitch: number;
  invalidTarget: number;
  invalidOther: number;
  unavailableChoices: number;
}

export interface RecordMatchInput {
  match: CompletedMatchPayload;
}

export interface RecentMatchPlayer {
  slug: string;
  name: string;
  version: string;
  teamLabel?: string;
  eloBefore?: number;
  eloAfter?: number;
  initMillis: number;
  teamPreviewMillis?: number;
  meanTurnMillis: number;
  peakRam: number;
  cpuCores?: number;
  gpuPercent?: number;
}

export type RecentMatchGameStats = matchGames.MatchGameSideStats;

export interface RecentMatchGame {
  gameNumber: number;
  seed: string;
  outcome: ratings.GameOutcome;
  turns: number;
  endReason: string;
  durationMillis?: number;
  p1: RecentMatchGameStats;
  p2: RecentMatchGameStats;
  winHistory?: matchGames.WinHistoryPoint[];
}

export interface RecentMatchView {
  id: string;
  ladderId: string;
  ladderName: string;
  ladderStatus: ladders.LadderStatus;
  slot: ladders.LadderSlot;
  format: string;
  teamMode: ladders.TeamMode;
  bestOf: number;
  seed: string;
  outcome: ratings.GameOutcome;
  category: string;
  p1: RecentMatchPlayer;
  p2: RecentMatchPlayer;
  games: RecentMatchGame[];
  startedAt?: number;
  durationSeconds?: number;
  durationEstimated?: boolean;
  completedAt: number;
}

export function estimateSideGameThinkSeconds(
  turns: number,
  initMillis: number,
  teamPreviewMillis: number | undefined,
  meanTurnMillis: number
): number {
  return Math.max(
    0,
    (initMillis + (teamPreviewMillis ?? 0) + Math.max(0, turns) * meanTurnMillis) / 1000
  );
}

export function resolveMatchDuration(input: {
  startedAt?: number;
  completedAt: number;
  gameDurationsMillis?: ReadonlyArray<number | undefined>;
  estimatedSeconds: number;
}): {seconds: number; estimated: boolean} {
  const durs = input.gameDurationsMillis;
  if (durs && durs.length > 0 && durs.every(d => d !== undefined && d >= 0)) {
    const sum = durs.reduce<number>((acc, d) => acc + d!, 0);
    return {seconds: sum / 1000, estimated: false};
  }
  if (
    input.startedAt !== undefined &&
    input.completedAt > input.startedAt &&
    input.completedAt - input.startedAt <= 7200
  ) {
    return {
      seconds: input.completedAt - input.startedAt,
      estimated: false,
    };
  }
  return {seconds: Math.max(0, input.estimatedSeconds), estimated: true};
}

export function meanOptional(a: number | undefined, b: number | undefined): number | undefined {
  if (a !== undefined && b !== undefined) return (a + b) / 2;
  return a ?? b;
}

export function meanDefined(values: ReadonlyArray<number | undefined>): number | undefined {
  let sum = 0;
  let count = 0;
  for (const v of values) {
    if (v !== undefined && Number.isFinite(v)) {
      sum += v;
      count++;
    }
  }
  return count > 0 ? sum / count : undefined;
}

function resolveGamesTiming(
  games: readonly matchGames.MatchGameRow[],
  startedAt: number | undefined,
  completedAt: number
): {
  p1ThinkSeconds: number;
  p2ThinkSeconds: number;
  wallSeconds: number;
  wallEstimated: boolean;
} {
  let p1ThinkSeconds = 0;
  let p2ThinkSeconds = 0;
  for (const g of games) {
    p1ThinkSeconds += estimateSideGameThinkSeconds(
      g.turns,
      g.p1.initMillis,
      g.p1.teamPreviewMillis,
      g.p1.meanTurnMillis
    );
    p2ThinkSeconds += estimateSideGameThinkSeconds(
      g.turns,
      g.p2.initMillis,
      g.p2.teamPreviewMillis,
      g.p2.meanTurnMillis
    );
  }
  const dur = resolveMatchDuration({
    startedAt,
    completedAt,
    gameDurationsMillis: games.map(g => g.durationMillis),
    estimatedSeconds: p1ThinkSeconds + p2ThinkSeconds,
  });
  return {
    p1ThinkSeconds,
    p2ThinkSeconds,
    wallSeconds: dur.seconds,
    wallEstimated: dur.estimated,
  };
}

export interface MatchesPageQuery {
  slot?: string;
  ladderId?: string;
  agentSlug?: string;
  agentVersion?: string;
  opponentSlug?: string;
  limit?: number;
  offset?: number;
  knownTotal?: number;
}

export interface MatchesPageResult {
  matches: RecentMatchView[];
  total: number;
}

function mapRecentMatchRow(
  r: Record<string, unknown>,
  rawGames: readonly matchGames.MatchGameRow[]
): RecentMatchView {
  const teamMode = r.team_mode as ladders.TeamMode;
  const format = r.format as string;
  const buildPlayer = (side: 'p1' | 'p2'): RecentMatchPlayer => {
    const sides = rawGames.map(g => g[side]);
    const initMillis = teamMode === 'byot'
      ? Math.round(sides[0]?.initMillis ?? 0)
      : Math.round(meanDefined(sides.map(s => s.initMillis)) ?? 0);
    const teamPreviewMillis = meanDefined(sides.map(s => s.teamPreviewMillis));
    const meanTurnMillis = Math.round(meanDefined(sides.map(s => s.meanTurnMillis)) ?? 0);
    const peakRam = sides.reduce((max, s) => Math.max(max, s.peakRam), 0);
    const cpuCores = meanDefined(sides.map(s => s.cpuCores));
    const gpuPercent = meanDefined(sides.map(s => s.gpuPercent));
    const teamLabel = (r[`${side}_team_label`] as string | null) ?? undefined;
    const eloBefore = (r[`${side}_elo_before`] as number | null) ?? undefined;
    const eloAfter = (r[`${side}_elo_after`] as number | null) ?? undefined;
    return {
      slug: r[`${side}_slug`] as string,
      name: r[`${side}_name`] as string,
      version: r[`${side}_version`] as string,
      ...(teamLabel !== undefined ? {teamLabel} : {}),
      ...(eloBefore !== undefined ? {eloBefore: Math.round(eloBefore)} : {}),
      ...(eloAfter !== undefined ? {eloAfter: Math.round(eloAfter)} : {}),
      initMillis,
      ...(teamPreviewMillis !== undefined
        ? {teamPreviewMillis: Math.round(teamPreviewMillis)}
        : {}),
      meanTurnMillis,
      peakRam,
      ...(cpuCores !== undefined ? {cpuCores: Math.round(cpuCores * 10) / 10} : {}),
      ...(gpuPercent !== undefined ? {gpuPercent: Math.round(gpuPercent * 10) / 10} : {}),
    };
  };

  const startedAt = (r.started_at as number | null) ?? undefined;
  const completedAt = r.completed_at as number;
  const timing = resolveGamesTiming(rawGames, startedAt, completedAt);
  const category = r.category as string;
  const outcome = (r.outcome as ratings.GameOutcome | undefined) ??
    scoreFromCategory(category).outcome;
  const roundGameSide = (s: matchGames.MatchGameSideStats): RecentMatchGameStats => ({
    ...s,
    ...(s.cpuCores !== undefined ? {cpuCores: Math.round(s.cpuCores * 10) / 10} : {}),
    ...(s.gpuPercent !== undefined ? {gpuPercent: Math.round(s.gpuPercent * 10) / 10} : {}),
  });
  return {
    id: r.id as string,
    ladderId: r.ladder_id as string,
    ladderName: r.ladder_name as string,
    ladderStatus: r.ladder_status as ladders.LadderStatus,
    slot: r.slot as ladders.LadderSlot,
    format,
    teamMode,
    bestOf: getFormatBestOf(format),
    seed: r.seed as string,
    outcome,
    category,
    p1: buildPlayer('p1'),
    p2: buildPlayer('p2'),
    games: rawGames.map(g => ({
      gameNumber: g.gameNumber,
      seed: g.seed,
      outcome: g.outcome,
      turns: g.turns,
      endReason: g.endReason,
      ...(g.durationMillis !== undefined ? {durationMillis: g.durationMillis} : {}),
      p1: roundGameSide(g.p1),
      p2: roundGameSide(g.p2),
      ...(g.winHistory !== undefined ? {winHistory: g.winHistory} : {}),
    })),
    ...(startedAt !== undefined ? {startedAt} : {}),
    durationSeconds: Math.round(timing.wallSeconds),
    durationEstimated: timing.wallEstimated,
    completedAt,
  };
}

const RECENT_MATCH_SELECT_SQL = `
  SELECT
    m.id,
    m.ladder_id,
    l.name AS ladder_name,
    l.status AS ladder_status,
    l.slot,
    l.format,
    l.team AS team_mode,
    m.seed,
    m.p1_team_label,
    m.p2_team_label,
    a1.slug AS p1_slug,
    a1.name AS p1_name,
    v1.version AS p1_version,
    a2.slug AS p2_slug,
    a2.name AS p2_name,
    v2.version AS p2_version,
    m.outcome,
    m.category,
    m.p1_elo_before,
    m.p1_elo_after,
    m.p2_elo_before,
    m.p2_elo_after,
    m.started_at,
    m.completed_at
  FROM matches m
  JOIN ladders l ON l.id = m.ladder_id
  JOIN agent_versions v1 ON v1.id = m.p1_version_id
  JOIN agents a1 ON a1.id = v1.agent_id
  JOIN agent_versions v2 ON v2.id = m.p2_version_id
  JOIN agents a2 ON a2.id = v2.agent_id
`;

function hydrateRecentMatches(
  db: DatabaseSync,
  rows: ReadonlyArray<Record<string, unknown>>
): RecentMatchView[] {
  if (rows.length === 0) return [];
  const ids = rows.map(r => r.id as string);
  const gamesByMatch = matchGames.getMatchGamesForMatches(db, ids, {roundTelemetry: false});
  return rows.map(r => mapRecentMatchRow(r, gamesByMatch.get(r.id as string) ?? []));
}

export function getMatch(db: DatabaseSync, id: string): RecentMatchView | undefined {
  const row = db.prepare(`${RECENT_MATCH_SELECT_SQL} WHERE m.id = ?`)
    .get(id) as Record<string, unknown> | undefined;
  return row ? hydrateRecentMatches(db, [row])[0] : undefined;
}

function resolveVersionIdsForSlug(
  db: DatabaseSync,
  slug: string,
  version?: string
): number[] {
  const rows = version !== undefined
    ? (db.prepare(`
        SELECT av.id
        FROM agent_versions av
        JOIN agents a ON a.id = av.agent_id
        WHERE a.slug = ? AND av.version = ?
        ORDER BY av.id ASC
      `).all(slug, version) as Array<{id: number}>)
    : (db.prepare(`
        SELECT av.id
        FROM agent_versions av
        JOIN agents a ON a.id = av.agent_id
        WHERE a.slug = ?
        ORDER BY av.id ASC
      `).all(slug) as Array<{id: number}>);
  return rows.map(r => r.id);
}

export function getMatchesPage(
  db: DatabaseSync,
  query: MatchesPageQuery = {}
): MatchesPageResult {
  const where: string[] = [];
  const params: Array<string | number> = [];

  if (query.slot && query.slot !== 'all') {
    where.push('l.slot = ?');
    params.push(query.slot);
  }

  // Pre-resolve `agent_versions.id` lists and push `m.ladder_id = ?` inside each `OR` branch so
  // SQLite uses `MULTI-INDEX OR` over `idx_matches_p1_completed` + `idx_matches_p2_completed`
  // (or `idx_matches_p1_version` + `idx_matches_p2_version` without a ladder filter) instead of
  // scanning `idx_matches_ladder_completed` across the whole ladder.
  const primaryIds = query.agentSlug
    ? resolveVersionIdsForSlug(db, query.agentSlug, query.agentVersion)
    : undefined;
  const oppIds = query.opponentSlug
    ? resolveVersionIdsForSlug(db, query.opponentSlug)
    : undefined;

  if (primaryIds?.length === 0 || oppIds?.length === 0) {
    return {matches: [], total: 0};
  }

  const inPlaceholders = (ids: number[]) => ids.map(() => '?').join(', ');
  const ladderPrefix = query.ladderId ? 'm.ladder_id = ? AND ' : '';
  const ladderParams = query.ladderId ? [query.ladderId] : [];

  if (primaryIds && oppIds) {
    const pIn = inPlaceholders(primaryIds);
    const oIn = inPlaceholders(oppIds);
    where.push(
      `((${ladderPrefix}m.p1_version_id IN (${pIn}) AND m.p2_version_id IN (${oIn})) OR ` +
      `(${ladderPrefix}m.p2_version_id IN (${pIn}) AND m.p1_version_id IN (${oIn})))`
    );
    params.push(
      ...ladderParams, ...primaryIds, ...oppIds,
      ...ladderParams, ...primaryIds, ...oppIds
    );
  } else if (primaryIds) {
    const pIn = inPlaceholders(primaryIds);
    where.push(
      `((${ladderPrefix}m.p1_version_id IN (${pIn})) OR ` +
      `(${ladderPrefix}m.p2_version_id IN (${pIn})))`
    );
    params.push(...ladderParams, ...primaryIds, ...ladderParams, ...primaryIds);
  } else if (oppIds) {
    const oIn = inPlaceholders(oppIds);
    where.push(
      `((${ladderPrefix}m.p1_version_id IN (${oIn})) OR ` +
      `(${ladderPrefix}m.p2_version_id IN (${oIn})))`
    );
    params.push(...ladderParams, ...oppIds, ...ladderParams, ...oppIds);
  } else if (query.ladderId) {
    where.push('m.ladder_id = ?');
    params.push(query.ladderId);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const total = query.knownTotal ?? (() => {
    const countFromSql = query.slot && query.slot !== 'all'
      ? 'FROM matches m JOIN ladders l ON l.id = m.ladder_id'
      : 'FROM matches m';
    const countRow = db.prepare(`
      SELECT COUNT(*) AS count
      ${countFromSql}
      ${whereSql}
    `).get(...params) as {count: number};
    return countRow.count;
  })();

  const limit = Math.max(1, Math.min(200, Math.trunc(query.limit ?? 25)));
  const offset = Math.max(0, Math.trunc(query.offset ?? 0));

  const rows = db.prepare(`
    ${RECENT_MATCH_SELECT_SQL}
    ${whereSql}
    ORDER BY m.completed_at DESC, m.id DESC
    LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as Array<Record<string, unknown>>;

  return {
    matches: hydrateRecentMatches(db, rows),
    total,
  };
}

export function getMatchCountsBySlot(db: DatabaseSync): Record<string, number> {
  const rows = db.prepare(`
    SELECT l.slot AS slot, SUM(mc.count) AS count
    FROM (
      SELECT ladder_id, COUNT(*) AS count
      FROM matches
      GROUP BY ladder_id
    ) mc
    JOIN ladders l ON l.id = mc.ladder_id
    GROUP BY l.slot
  `).all() as Array<{slot: string; count: number}>;

  const counts: Record<string, number> = {all: 0};
  for (const row of rows) {
    counts[row.slot] = row.count;
    counts.all += row.count;
  }
  return counts;
}

export interface LadderMatchBounds {
  firstAt: number;
  lastAt: number;
}

export function getMatchBoundsByLadder(db: DatabaseSync): Map<string, LadderMatchBounds> {
  const rows = db.prepare(`
    SELECT
      ladder_id,
      MIN(completed_at) AS first_completed_at,
      MAX(completed_at) AS last_completed_at
    FROM matches
    GROUP BY ladder_id
  `).all() as Array<{
    ladder_id: string;
    first_completed_at: number | null;
    last_completed_at: number | null;
  }>;
  const map = new Map<string, LadderMatchBounds>();
  for (const r of rows) {
    if (r.first_completed_at !== null && r.last_completed_at !== null) {
      map.set(r.ladder_id, {firstAt: r.first_completed_at, lastAt: r.last_completed_at});
    }
  }
  return map;
}

export function getMatchBoundsForLadder(
  db: DatabaseSync,
  ladderId: string
): LadderMatchBounds | undefined {
  const first = db.prepare(
    'SELECT completed_at FROM matches WHERE ladder_id = ? ORDER BY completed_at ASC LIMIT 1'
  ).get(ladderId) as {completed_at: number} | undefined;
  if (!first) return undefined;
  const last = db.prepare(
    'SELECT completed_at FROM matches WHERE ladder_id = ? ORDER BY completed_at DESC LIMIT 1'
  ).get(ladderId) as {completed_at: number} | undefined;
  return {firstAt: first.completed_at, lastAt: last?.completed_at ?? first.completed_at};
}

export function getTotalMatchCount(db: DatabaseSync): number {
  const {total} = db.prepare('SELECT COUNT(*) AS total FROM matches').get() as {total: number};
  return total;
}

export function getLadderMatchSequenceSummary(
  db: DatabaseSync,
  ladderIds?: readonly string[]
): {globalMatchCount: number; lastMatchByLadder: Record<string, number>} {
  const total = getTotalMatchCount(db);
  if (total === 0) return {globalMatchCount: 0, lastMatchByLadder: {}};

  const ids = ladderIds ?? (db.prepare(
    'SELECT DISTINCT ladder_id FROM matches'
  ).all() as Array<{ladder_id: string}>).map(r => r.ladder_id);

  // Seek each ladder's latest match via `idx_matches_ladder_completed` and count strictly newer
  // matches via `idx_matches_completed`, avoiding a full-table window scan across all history.
  const latestStmt = db.prepare(`
    SELECT completed_at, id FROM matches
    WHERE ladder_id = ?
    ORDER BY completed_at DESC, id DESC
    LIMIT 1
  `);
  const afterStmt = db.prepare(`
    SELECT COUNT(*) AS after_count FROM matches
    WHERE (completed_at, id) > (?, ?)
  `);

  const lastMatchByLadder: Record<string, number> = {};
  for (const ladderId of ids) {
    const latest = latestStmt.get(ladderId) as {completed_at: number; id: string} | undefined;
    if (!latest) continue;
    const {after_count: afterCount} = afterStmt.get(latest.completed_at, latest.id) as {
      after_count: number;
    };
    lastMatchByLadder[ladderId] = total - afterCount;
  }
  return {globalMatchCount: total, lastMatchByLadder};
}

export function getRecentMatches(db: DatabaseSync, limit = 25): RecentMatchView[] {
  const rows = db.prepare(`
    ${RECENT_MATCH_SELECT_SQL}
    ORDER BY m.completed_at DESC, m.id DESC
    LIMIT ?
  `).all(limit) as Array<Record<string, unknown>>;
  return hydrateRecentMatches(db, rows);
}

export function getRecentMatchesForAgentOnLadders(
  db: DatabaseSync,
  agentId: number,
  ladderIds: readonly string[],
  limit = 25
): RecentMatchView[] {
  if (limit <= 0 || ladderIds.length === 0) return [];
  const versionRows = db.prepare(
    'SELECT id FROM agent_versions WHERE agent_id = ? ORDER BY id ASC'
  ).all(agentId) as Array<{id: number}>;
  if (versionRows.length === 0) return [];

  // Seek covering indexes `idx_matches_p1_completed` / `idx_matches_p2_completed` per version so
  // rare or inactive agents avoid scanning all ladder matches in `idx_matches_ladder_completed`.
  const p1Stmt = db.prepare(`
    SELECT id, completed_at
    FROM matches
    WHERE ladder_id = ? AND p1_version_id = ?
    ORDER BY completed_at DESC, id DESC
    LIMIT ?
  `);
  const p2Stmt = db.prepare(`
    SELECT id, completed_at
    FROM matches
    WHERE ladder_id = ? AND p2_version_id = ?
    ORDER BY completed_at DESC, id DESC
    LIMIT ?
  `);

  const seen = new Map<string, number>();
  for (const ladderId of ladderIds) {
    for (const {id: versionId} of versionRows) {
      for (const r of p1Stmt.all(ladderId, versionId, limit) as Array<{
        id: string;
        completed_at: number;
      }>) {
        seen.set(r.id, r.completed_at);
      }
      for (const r of p2Stmt.all(ladderId, versionId, limit) as Array<{
        id: string;
        completed_at: number;
      }>) {
        seen.set(r.id, r.completed_at);
      }
    }
  }
  if (seen.size === 0) return [];

  const topIds = [...seen.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))
    .slice(0, limit)
    .map(([id]) => id);
  const placeholders = topIds.map(() => '?').join(', ');
  const rows = db.prepare(`
    ${RECENT_MATCH_SELECT_SQL}
    WHERE m.id IN (${placeholders})
    ORDER BY m.completed_at DESC, m.id DESC
  `).all(...topIds) as Array<Record<string, unknown>>;
  return hydrateRecentMatches(db, rows);
}

export function getRecentMatchesForAgentOnLadder(
  db: DatabaseSync,
  agentId: number,
  ladderId: string,
  limit = 25
): RecentMatchView[] {
  return getRecentMatchesForAgentOnLadders(db, agentId, [ladderId], limit);
}

export interface RecentFaultSummary {
  matches: number;
  faults: number;
}

export function getRecentFaultSummary(
  db: DatabaseSync,
  now = Math.floor(Date.now() / 1000),
  windowSeconds = 24 * 60 * 60
): RecentFaultSummary {
  const cutoff = now - windowSeconds;
  const row = db.prepare(`
    SELECT
      COUNT(*) AS matches,
      COALESCE(SUM(CASE
        WHEN EXISTS (
          SELECT 1 FROM match_games mg
          WHERE mg.match_id = m.id
            AND mg.end_reason IN ('timeout', 'crash', 'oom', 'invalid-choice')
        )
        THEN 1 ELSE 0
      END), 0) AS faults
    FROM matches m
    WHERE m.completed_at >= ?
  `).get(cutoff) as {matches: number; faults: number} | undefined;
  return {
    matches: Number(row?.matches ?? 0),
    faults: Number(row?.faults ?? 0),
  };
}

export interface MatchMetricPlayer {
  versionId: number;
  agentId: number;
  slug: string;
  name: string;
  version: string;
  teamLabel?: string;
  eloBefore?: number;
  teamPreviewMillis?: number;
  meanTurnMillis: number;
  thinkSeconds: number;
}

export interface MatchMetricGame {
  outcome: ratings.GameOutcome;
  turns: number;
  endReason: string;
  winHistory?: matchGames.WinHistoryPoint[];
}

export interface MatchMetricRow {
  id: string;
  ladderId: string;
  slot: ladders.LadderSlot;
  teamMode: ladders.TeamMode;
  p1: MatchMetricPlayer;
  p2: MatchMetricPlayer;
  outcome: ratings.GameOutcome;
  category: string;
  games: MatchMetricGame[];
  wallSeconds: number;
  wallEstimated: boolean;
  completedAt: number;
}

export function getMatchMetrics(
  db: DatabaseSync,
  opts?: {ladderId?: string; ladderIds?: readonly string[]; includeWinHistory?: boolean}
): MatchMetricRow[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (opts?.ladderId) {
    where.push('m.ladder_id = ?');
    params.push(opts.ladderId);
  } else if (opts?.ladderIds !== undefined) {
    if (opts.ladderIds.length === 0) return [];
    where.push(`m.ladder_id IN (${opts.ladderIds.map(() => '?').join(', ')})`);
    params.push(...opts.ladderIds);
  }
  const includeWinHistory = opts?.includeWinHistory !== false;
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db.prepare(`
    SELECT
      m.id,
      m.ladder_id,
      l.slot,
      l.team AS team_mode,
      m.p1_version_id,
      v1.agent_id AS p1_agent_id,
      a1.slug AS p1_slug,
      a1.name AS p1_name,
      v1.version AS p1_version,
      m.p2_version_id,
      v2.agent_id AS p2_agent_id,
      a2.slug AS p2_slug,
      a2.name AS p2_name,
      v2.version AS p2_version,
      m.p1_team_label,
      m.p2_team_label,
      m.outcome,
      m.category,
      m.p1_elo_before,
      m.p2_elo_before,
      m.started_at,
      m.completed_at
    FROM matches m
    JOIN ladders l ON l.id = m.ladder_id
    JOIN agent_versions v1 ON v1.id = m.p1_version_id
    JOIN agents a1 ON a1.id = v1.agent_id
    JOIN agent_versions v2 ON v2.id = m.p2_version_id
    JOIN agents a2 ON a2.id = v2.agent_id
    ${whereSql}
    ORDER BY m.completed_at ASC, m.id ASC
  `).all(...params) as Array<Record<string, unknown>>;

  if (rows.length === 0) return [];
  const gamesByMatch = matchGames.getMatchGamesForMatches(
    db,
    rows.map(r => r.id as string),
    {includeWinHistory, roundTelemetry: false}
  );

  return rows.map(r => {
    const rawGames = gamesByMatch.get(r.id as string) ?? [];
    const startedAt = (r.started_at as number | null) ?? undefined;
    const completedAt = r.completed_at as number;
    const timing = resolveGamesTiming(rawGames, startedAt, completedAt);
    const p1TeamPreviewMillis = meanDefined(rawGames.map(g => g.p1.teamPreviewMillis));
    const p2TeamPreviewMillis = meanDefined(rawGames.map(g => g.p2.teamPreviewMillis));
    const p1MeanTurnMillis = meanDefined(rawGames.map(g => g.p1.meanTurnMillis)) ?? 0;
    const p2MeanTurnMillis = meanDefined(rawGames.map(g => g.p2.meanTurnMillis)) ?? 0;
    const category = r.category as string;
    const outcome = (r.outcome as ratings.GameOutcome | undefined) ??
      scoreFromCategory(category).outcome;
    return {
      id: r.id as string,
      ladderId: r.ladder_id as string,
      slot: r.slot as ladders.LadderSlot,
      teamMode: r.team_mode as ladders.TeamMode,
      p1: {
        versionId: r.p1_version_id as number,
        agentId: r.p1_agent_id as number,
        slug: r.p1_slug as string,
        name: r.p1_name as string,
        version: r.p1_version as string,
        teamLabel: (r.p1_team_label as string | null) ?? undefined,
        eloBefore: (r.p1_elo_before as number | null) ?? undefined,
        teamPreviewMillis: p1TeamPreviewMillis,
        meanTurnMillis: p1MeanTurnMillis,
        thinkSeconds: timing.p1ThinkSeconds,
      },
      p2: {
        versionId: r.p2_version_id as number,
        agentId: r.p2_agent_id as number,
        slug: r.p2_slug as string,
        name: r.p2_name as string,
        version: r.p2_version as string,
        teamLabel: (r.p2_team_label as string | null) ?? undefined,
        eloBefore: (r.p2_elo_before as number | null) ?? undefined,
        teamPreviewMillis: p2TeamPreviewMillis,
        meanTurnMillis: p2MeanTurnMillis,
        thinkSeconds: timing.p2ThinkSeconds,
      },
      outcome,
      category,
      games: rawGames.map(g => ({
        outcome: g.outcome,
        turns: g.turns,
        endReason: g.endReason,
        ...(includeWinHistory && g.winHistory !== undefined ? {winHistory: g.winHistory} : {}),
      })),
      wallSeconds: timing.wallSeconds,
      wallEstimated: timing.wallEstimated,
      completedAt,
    };
  });
}

const sqlCleanGameExpr = (col: string) =>
  `(CASE WHEN LOWER(TRIM(${col})) IN ('win', 'normal', 'turn-limit', 'tie') ` +
  `OR LOWER(TRIM(${col})) GLOB 'tie-[0-9]*-turns' THEN 1 ELSE 0 END)`;

const SQL_MATCH_WALL_SECONDS_EXPR = `
  CASE
    WHEN COUNT(mg.game_number) > 0
      AND COUNT(mg.duration_millis) = COUNT(mg.game_number)
      AND MIN(mg.duration_millis) >= 0
      THEN SUM(mg.duration_millis) / 1000.0
    WHEN m.started_at IS NOT NULL
      AND m.completed_at > m.started_at
      AND m.completed_at - m.started_at <= 7200
      THEN CAST(m.completed_at - m.started_at AS REAL)
    ELSE COALESCE(SUM(
      MAX(0.0, (mg.p1_init_millis + COALESCE(mg.p1_team_preview_millis, 0) +
        MAX(0, mg.turns) * mg.p1_mean_turn_millis) / 1000.0) +
      MAX(0.0, (mg.p2_init_millis + COALESCE(mg.p2_team_preview_millis, 0) +
        MAX(0, mg.turns) * mg.p2_mean_turn_millis) / 1000.0)
    ), 0.0)
  END
`;

export interface ArenaHubMetrics {
  totalMatches: number;
  totalGames: number;
  matches7d: number;
  firstCompletedAt?: number;
  totalWallSeconds: number;
  cleanGames: number;
}

export function getTotalWallSeconds(
  db: DatabaseSync,
  ladderIds: readonly string[]
): number {
  if (ladderIds.length === 0) return 0;
  const placeholders = ladderIds.map(() => '?').join(', ');
  const row = db.prepare(`
    SELECT COALESCE(SUM(wall_s), 0) AS total_seconds
    FROM (
      SELECT ${SQL_MATCH_WALL_SECONDS_EXPR} AS wall_s
      FROM matches m
      LEFT JOIN match_games mg ON mg.match_id = m.id
      WHERE m.ladder_id IN (${placeholders})
      GROUP BY m.id
    )
  `).get(...ladderIds) as {total_seconds: number} | undefined;
  return Number(row?.total_seconds ?? 0);
}

export function getArenaHubMetrics(
  db: DatabaseSync,
  ladderIds: readonly string[],
  nowSeconds = Math.floor(Date.now() / 1000)
): ArenaHubMetrics {
  if (ladderIds.length === 0) {
    return {totalMatches: 0, totalGames: 0, matches7d: 0, totalWallSeconds: 0, cleanGames: 0};
  }
  const cutoff7d = nowSeconds - 7 * 86400;
  const placeholders = ladderIds.map(() => '?').join(', ');
  const row = db.prepare(`
    SELECT
      COUNT(*) AS total_matches,
      COALESCE(SUM(game_count), 0) AS total_games,
      COALESCE(SUM(CASE WHEN completed_at >= ? THEN 1 ELSE 0 END), 0) AS matches_7d,
      MIN(completed_at) AS first_completed_at,
      COALESCE(SUM(wall_s), 0) AS total_wall_seconds,
      COALESCE(SUM(clean_games), 0) AS clean_games
    FROM (
      SELECT
        m.completed_at,
        COUNT(mg.game_number) AS game_count,
        COALESCE(SUM(${sqlCleanGameExpr('mg.end_reason')}), 0) AS clean_games,
        ${SQL_MATCH_WALL_SECONDS_EXPR} AS wall_s
      FROM matches m
      LEFT JOIN match_games mg ON mg.match_id = m.id
      WHERE m.ladder_id IN (${placeholders})
      GROUP BY m.id
    )
  `).get(cutoff7d, ...ladderIds) as {
        total_matches: number;
        total_games: number;
        matches_7d: number;
        first_completed_at: number | null;
        total_wall_seconds: number;
        clean_games: number;
      } | undefined;
  return {
    totalMatches: Number(row?.total_matches ?? 0),
    totalGames: Number(row?.total_games ?? 0),
    matches7d: Number(row?.matches_7d ?? 0),
    firstCompletedAt: row?.first_completed_at ?? undefined,
    totalWallSeconds: Number(row?.total_wall_seconds ?? 0),
    cleanGames: Number(row?.clean_games ?? 0),
  };
}

export interface RecentUtilizationSummary {
  matchSeconds: number;
  smokeSeconds: number;
  windowSeconds: number;
  firstMatchAt?: number;
}

export function getRecentUtilizationSummary(
  db: DatabaseSync,
  now = Math.floor(Date.now() / 1000),
  windowSeconds = 24 * 60 * 60
): RecentUtilizationSummary {
  const cutoff = now - windowSeconds;
  const matchRow = db.prepare(`
    SELECT COALESCE(SUM(wall_s), 0) AS total_seconds
    FROM (
      SELECT ${SQL_MATCH_WALL_SECONDS_EXPR} AS wall_s
      FROM matches m
      LEFT JOIN match_games mg ON mg.match_id = m.id
      WHERE m.completed_at >= ?
      GROUP BY m.id
    )
  `).get(cutoff) as {total_seconds: number} | undefined;
  const matchSeconds = Number(matchRow?.total_seconds ?? 0);

  const firstRow = db.prepare(`
    SELECT MIN(completed_at) AS first_at
    FROM matches
  `).get() as {first_at: number | null} | undefined;
  const firstMatchAt = firstRow?.first_at ?? undefined;

  const smokeRow = db.prepare(`
    SELECT COALESCE(SUM(duration_millis), 0) AS total_millis
    FROM smoke_diagnostics
    WHERE created_at >= ?
  `).get(cutoff) as {total_millis: number} | undefined;
  const smokeSeconds = Number(smokeRow?.total_millis ?? 0) / 1000;

  return {
    matchSeconds,
    smokeSeconds,
    windowSeconds,
    ...(firstMatchAt !== undefined ? {firstMatchAt} : {}),
  };
}

export interface ArenaThroughputStats {
  totalMatchesPerDay: number;
  fallbackSecondsPerMatch?: number;
  secondsPerMatchByLadder: Map<string, number>;
  secondsPerMatchByVersion: Map<string, Map<number, number>>;
}

const WALL_DURATION_PRIOR_MATCHES = 5;
const VERSION_WALL_PRIOR_MATCHES = 3;

// Measures recent (7-day) arena match throughput and converts per-ladder and per-version empirical
// wall-clock match durations into expected calendar seconds per match (accounting for runner
// overhead/duty cycle via `spanSeconds / totalWallSeconds7d` and shrinking small samples toward
// the arena/ladder mean).
export function getArenaThroughputStats(
  db: DatabaseSync,
  ladderIds: readonly string[],
  nowSeconds = Math.floor(Date.now() / 1000)
): ArenaThroughputStats {
  const cutoff7d = nowSeconds - 7 * 86400;
  const rows = db.prepare(`
    SELECT
      ladder_id,
      COUNT(*) AS cnt,
      COALESCE(SUM(wall_s), 0) AS wall_seconds,
      MIN(
        CASE
          WHEN started_at IS NOT NULL AND started_at < completed_at
            THEN CAST(started_at AS REAL)
          ELSE completed_at - wall_s
        END
      ) AS first_started_at
    FROM (
      SELECT
        m.ladder_id,
        m.started_at,
        m.completed_at,
        ${SQL_MATCH_WALL_SECONDS_EXPR} AS wall_s
      FROM matches m
      LEFT JOIN match_games mg ON mg.match_id = m.id
      WHERE m.completed_at >= ?
      GROUP BY m.id
    )
    GROUP BY ladder_id
  `).all(cutoff7d) as Array<{
    ladder_id: string;
    cnt: number;
    wall_seconds: number;
    first_started_at: number | null;
  }>;

  let totalMatches7d = 0;
  let totalWallSeconds7d = 0;
  let earliestStarted7d: number | undefined;
  const byLadder = new Map<string, {count: number; wallSeconds: number}>();
  for (const r of rows) {
    const count = Number(r.cnt ?? 0);
    const wallSeconds = Math.max(0, Number(r.wall_seconds ?? 0));
    if (count <= 0) continue;
    totalMatches7d += count;
    totalWallSeconds7d += wallSeconds;
    if (r.first_started_at !== null) {
      earliestStarted7d = earliestStarted7d === undefined
        ? r.first_started_at
        : Math.min(earliestStarted7d, r.first_started_at);
    }
    byLadder.set(r.ladder_id, {count, wallSeconds});
  }

  const secondsPerMatchByLadder = new Map<string, number>();
  const secondsPerMatchByVersion = new Map<string, Map<number, number>>();
  if (totalMatches7d <= 0) {
    return {totalMatchesPerDay: 0, secondsPerMatchByLadder, secondsPerMatchByVersion};
  }

  // Avoid scanning historical matches once the arena is older than 7 days: any row with
  // `completed_at < cutoff7d` strictly implies `first_started_at < cutoff7d` (since
  // `wall_s >= 0`), so the elapsed span is capped at the full 7-day window.
  const hasOlderMatch = db.prepare(
    'SELECT 1 FROM matches WHERE completed_at < ? LIMIT 1'
  ).get(cutoff7d) !== undefined;
  // Bound elapsed time to the 7-day window without artificially inflating sub-24h cold-start spans
  // (clamping to 1 day would blow up `dutyFactor = spanSeconds / totalWallSeconds7d` by 10-30x on
  // day 1). Flooring at `totalWallSeconds7d` prevents dutyFactor < 1 from clock skew.
  const elapsedSeconds = hasOlderMatch
    ? 7 * 86400
    : Math.min(7 * 86400, Math.max(0, nowSeconds - (earliestStarted7d ?? nowSeconds)));
  const spanSeconds = Math.max(1, totalWallSeconds7d, elapsedSeconds);
  const spanDays = spanSeconds / 86400;
  const totalMatchesPerDay = totalMatches7d / spanDays;
  const fallbackSecondsPerMatch = spanSeconds / totalMatches7d;
  const hasWall = totalWallSeconds7d > 0;
  const meanWallGlobal = hasWall ? totalWallSeconds7d / totalMatches7d : 0;
  const dutyFactor = hasWall ? spanSeconds / totalWallSeconds7d : 0;

  const meanWallByLadder = new Map<string, number>();
  for (const ladderId of ladderIds) {
    const stats = byLadder.get(ladderId);
    if (hasWall && stats && stats.wallSeconds > 0) {
      const meanWall =
        (stats.wallSeconds + WALL_DURATION_PRIOR_MATCHES * meanWallGlobal) /
        (stats.count + WALL_DURATION_PRIOR_MATCHES);
      meanWallByLadder.set(ladderId, meanWall);
      secondsPerMatchByLadder.set(ladderId, meanWall * dutyFactor);
    } else {
      meanWallByLadder.set(ladderId, meanWallGlobal);
      secondsPerMatchByLadder.set(ladderId, fallbackSecondsPerMatch);
    }
  }

  if (hasWall && ladderIds.length > 0) {
    const placeholders = ladderIds.map(() => '?').join(', ');
    const verRows = db.prepare(`
      WITH recent_walls AS (
        SELECT
          m.ladder_id,
          m.p1_version_id,
          m.p2_version_id,
          ${SQL_MATCH_WALL_SECONDS_EXPR} AS wall_s
        FROM matches m
        LEFT JOIN match_games mg ON mg.match_id = m.id
        WHERE m.completed_at >= ? AND m.ladder_id IN (${placeholders})
        GROUP BY m.id
      )
      SELECT ladder_id, version_id, COUNT(*) AS cnt, COALESCE(SUM(wall_s), 0) AS wall_seconds
      FROM (
        SELECT ladder_id, p1_version_id AS version_id, wall_s FROM recent_walls
        UNION ALL
        SELECT ladder_id, p2_version_id AS version_id, wall_s FROM recent_walls
      )
      GROUP BY ladder_id, version_id
    `).all(cutoff7d, ...ladderIds) as Array<{
      ladder_id: string;
      version_id: number;
      cnt: number;
      wall_seconds: number;
    }>;

    for (const r of verRows) {
      const count = Number(r.cnt ?? 0);
      const wallSeconds = Math.max(0, Number(r.wall_seconds ?? 0));
      const ladderMean = meanWallByLadder.get(r.ladder_id);
      if (count <= 0 || wallSeconds <= 0 || !ladderMean || ladderMean <= 0) continue;
      const shrunkMean =
        (wallSeconds + VERSION_WALL_PRIOR_MATCHES * ladderMean) /
        (count + VERSION_WALL_PRIOR_MATCHES);
      let byVer = secondsPerMatchByVersion.get(r.ladder_id);
      if (!byVer) {
        byVer = new Map<number, number>();
        secondsPerMatchByVersion.set(r.ladder_id, byVer);
      }
      byVer.set(Number(r.version_id), shrunkMean * dutyFactor);
    }
  }

  return {
    totalMatchesPerDay,
    fallbackSecondsPerMatch,
    secondsPerMatchByLadder,
    secondsPerMatchByVersion,
  };
}
