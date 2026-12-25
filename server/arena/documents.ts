import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';

import type * as db from '../../db';
import {isEntryRanked} from '../../db/ladder-entries';
import * as util from '../../static/util';
import * as teams from '../teams';

import {
  BattleHistoryEntry,
  BattleHistoryPlayer,
  BroadcastTable,
  SeriesGameSummary,
  TournamentCrosstableEntry,
  TournamentDocument,
  TournamentGameDetailEntry,
  TournamentGameEntry,
  gameLogSuffix,
  isDeferredPublicLadder,
  isLadderPublic,
  isPoolsLadderPublic,
  ladderHref,
} from './types';

export const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
export const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const SAFE_LOG_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.log\.json$/;
export const MAX_TOURNAMENT_LOG_BYTES = 1024 * 1024;

export interface ClassifiedLadderEntry {
  entry: db.LeaderboardEntryView;
  isEffectiveActive: boolean;
  isRetired: boolean;
  isProvisional: boolean;
  isBestActive: boolean;
  isBestOverall: boolean;
  isSecondaryActive: boolean;
  isRankedPrimary: boolean;
}

export function classifyLadderEntries(
  entries: readonly db.LeaderboardEntryView[],
  ladderStatus: db.LadderStatus
): ClassifiedLadderEntry[] {
  const isArchived = ladderStatus === 'archived';
  const hasFrozenRanked = isArchived && entries.some(e => e.rankCurrent !== undefined);
  const agentsWithFrozenRank = hasFrozenRanked
    ? new Set(entries.filter(e => e.rankCurrent !== undefined).map(e => e.agentId))
    : undefined;
  const primaryActiveByAgent = new Map<number, db.LeaderboardEntryView>();
  const seenPreAny = new Set<number>();
  for (const entry of entries) {
    const isFirstForAgent = !seenPreAny.has(entry.agentId);
    if (isFirstForAgent) seenPreAny.add(entry.agentId);
    const isEffectiveActive = isArchived
      ? (hasFrozenRanked ? entry.rankCurrent !== undefined : isFirstForAgent)
      : (entry.role === 'champion' || entry.role === 'challenger');
    if (!isEffectiveActive) continue;
    const prev = primaryActiveByAgent.get(entry.agentId);
    if (!prev || (!isEntryRanked(prev) && isEntryRanked(entry))) {
      primaryActiveByAgent.set(entry.agentId, entry);
    }
  }

  const seenAnyAgent = new Set<number>();
  return entries.map(entry => {
    const isFirstForAgent = !seenAnyAgent.has(entry.agentId);
    if (isFirstForAgent) seenAnyAgent.add(entry.agentId);

    const isEffectiveActive = isArchived
      ? (hasFrozenRanked ? entry.rankCurrent !== undefined : isFirstForAgent)
      : (entry.role === 'champion' || entry.role === 'challenger');
    const isRetired = !isEffectiveActive;
    const isProvisional = isEffectiveActive && !isEntryRanked(entry);
    const isBestActive = isEffectiveActive &&
      primaryActiveByAgent.get(entry.agentId)?.versionId === entry.versionId;
    const isBestOverall = isBestActive ||
      (isArchived && isFirstForAgent && !agentsWithFrozenRank?.has(entry.agentId));
    const isSecondaryActive = isEffectiveActive && !isBestActive;
    const isRankedPrimary =
      isEffectiveActive && !isProvisional && isBestActive && entry.rankCurrent !== undefined;

    return {
      entry,
      isEffectiveActive,
      isRetired,
      isProvisional,
      isBestActive,
      isBestOverall,
      isSecondaryActive,
      isRankedPrimary,
    };
  });
}

export function resolveLadderArchive(
  publicDir: string,
  ladder: Pick<db.LadderRow, 'id' | 'team' | 'status'>
): {name: string; href: string} | undefined {
  if (!isLadderPublic(ladder)) return undefined;
  const name = `${ladder.id}-logs.tar.zst`;
  const diskPath = path.join(publicDir, 'arena', 'ladders', ladder.id, name);
  if (!fs.existsSync(diskPath)) return undefined;
  return {
    name,
    href: `/arena/ladders/${encodeURIComponent(ladder.id)}/${encodeURIComponent(name)}`,
  };
}

export function resolveTournamentArchive(
  publicDir: string,
  tournamentId: string
): {name: string; href: string} | undefined {
  const name = `${tournamentId}-replays.tar.zst`;
  const diskPath = path.join(publicDir, 'arena', 'tournaments', tournamentId, name);
  if (!fs.existsSync(diskPath)) return undefined;
  return {
    name,
    href: `/arena/tournaments/${encodeURIComponent(tournamentId)}/${encodeURIComponent(name)}`,
  };
}

export function resolveTournamentTeamPool(
  db: db.Database,
  tournament: Pick<db.TournamentRow, 'format' | 'team'>
): string[] {
  if (tournament.team !== 'harvested' && tournament.team !== 'pools') return [];
  const allLadders = db.getLadders()
    .filter(l => l.format === tournament.format)
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  if (tournament.team === 'harvested') {
    const harvestedLadder =
      allLadders.find(l => l.team === 'harvested' && l.status !== 'archived') ??
      allLadders.find(l => l.team === 'harvested');
    return harvestedLadder ? db.getLadderTeams(harvestedLadder.id) : [];
  }
  // Competitor-submitted `pools` rosters stay private while open (`upcoming`/`active`);
  // closed (`settling`/`archived`) ladder pools may be reused in live-replay tournaments.
  const publicPoolsLadder =
    allLadders.find(l => l.team === 'pools' && l.status === 'archived') ??
    allLadders.find(l => l.team === 'pools' && l.status === 'settling');
  if (!publicPoolsLadder) return [];
  const seen = new Set<string>();
  const pool: string[] = [];
  for (const r of db.getActiveRosterForLadder(publicPoolsLadder.id)) {
    for (const t of r.teams) {
      if (!seen.has(t.packed)) {
        seen.add(t.packed);
        pool.push(t.packed);
      }
    }
  }
  return pool;
}

export function listTournamentLogFiles(publicDir: string, tournamentId: string): Set<string> {
  const dir = path.join(publicDir, 'arena', 'tournaments', tournamentId);
  if (!fs.existsSync(dir)) return new Set();
  try {
    return new Set(fs.readdirSync(dir).filter(f => f.endsWith('.log.json')));
  } catch {
    return new Set();
  }
}

export function enrichTournamentGame(
  publicDir: string,
  tournamentId: string,
  g: db.TournamentGameView,
  logFiles?: ReadonlySet<string>,
  format?: string
): TournamentGameEntry {
  const idEnc = encodeURIComponent(tournamentId);
  const tourDir = path.join(publicDir, 'arena', 'tournaments', tournamentId);
  const checkLog = (rel: string): string | undefined => {
    const exists = logFiles ? logFiles.has(rel) : fs.existsSync(path.join(tourDir, rel));
    return exists ? `/arena/tournaments/${idEnc}/${encodeURIComponent(rel)}` : undefined;
  };
  const singleHref = checkLog(`${g.id}.log.json`);
  const games: TournamentGameDetailEntry[] = g.games.map(gm => {
    const gNumHref = checkLog(`${g.id}-g${gm.gameNumber}.log.json`);
    const fallbackHref = gm.gameNumber === 1 && g.games.length === 1 ? singleHref : undefined;
    const logHref = gNumHref ?? fallbackHref;
    return {
      ...gm,
      ...(logHref !== undefined ? {logHref} : {}),
    };
  });
  const logHref = games[0]?.logHref ?? singleHref;
  const p1 = format && g.p1.team
    ? {...g.p1, team: teams.humanizePackedTeam(g.p1.team, format)}
    : g.p1;
  const p2 = format && g.p2.team
    ? {...g.p2, team: teams.humanizePackedTeam(g.p2.team, format)}
    : g.p2;
  return {
    id: g.id,
    stage: g.stage,
    cycle: g.cycle,
    matchupGame: g.matchupGame,
    preemptions: g.preemptions,
    outcome: g.outcome,
    completedAt: g.completedAt,
    logHref,
    p1,
    p2,
    games,
  };
}

export interface PreloadedTournamentData {
  entrants?: db.TournamentEntrantView[];
  games?: db.TournamentGameView[];
  rrPairs?: db.TournamentPairRecord[];
  sfPairs?: db.TournamentPairRecord[];
  logFiles?: ReadonlySet<string>;
  includeGames?: boolean;
}

export function buildTournamentDocument(
  db: db.Database,
  publicDir: string,
  tournament: db.TournamentRow,
  gamesLimit = 10_000,
  preloaded?: PreloadedTournamentData
): TournamentDocument {
  const includeGames = preloaded?.includeGames !== false;
  const entrants = preloaded?.entrants ?? db.getTournamentEntrants(tournament.id);
  const games = includeGames
    ? (preloaded?.games ?? db.getTournamentGames(tournament.id, gamesLimit))
    : [];
  const rrPairs = preloaded?.rrPairs ?? db.getTournamentCrosstable(tournament.id, 'Round Robin');
  const sfPairs = preloaded?.sfPairs ?? db.getTournamentCrosstable(tournament.id, 'Superfinal');
  const logFiles = includeGames
    ? (preloaded?.logFiles ?? listTournamentLogFiles(publicDir, tournament.id))
    : undefined;

  let completedGames = 0;
  for (const p of rrPairs) completedGames += p.lowWins + p.highWins + p.ties;
  for (const p of sfPairs) completedGames += p.lowWins + p.highWins + p.ties;

  const archive = resolveTournamentArchive(publicDir, tournament.id);
  const entrantByVer = new Map(entrants.map(e => [e.versionId, e]));
  const rules = tournament.rules;

  const mapPair = (
    stage: db.TournamentGameStage,
    p: db.TournamentPairRecord
  ): TournamentCrosstableEntry => {
    const low = entrantByVer.get(p.lowVersionId);
    const high = entrantByVer.get(p.highVersionId);
    return {
      stage,
      low: {
        versionId: p.lowVersionId,
        slug: low?.agentSlug,
        name: low?.agentName,
        version: low?.version,
        wins: p.lowWins,
      },
      high: {
        versionId: p.highVersionId,
        slug: high?.agentSlug,
        name: high?.agentName,
        version: high?.version,
        wins: p.highWins,
      },
      ties: p.ties,
    };
  };

  return {
    id: tournament.id,
    name: tournament.name,
    format: tournament.format,
    bestOf: tournament.bestOf,
    ...(tournament.team ? {team: tournament.team} : {}),
    rules,
    status: tournament.status,
    gamesPerMatchup: tournament.gamesPerMatchup,
    batchSize: tournament.batchSize,
    ...(tournament.superfinalPoints !== undefined
      ? {superfinalPoints: tournament.superfinalPoints}
      : {}),
    ...(tournament.maxEntrants !== undefined ? {maxEntrants: tournament.maxEntrants} : {}),
    parallelTables: tournament.parallelTables,
    hardware: tournament.hardware,
    startsAt: tournament.startsAt,
    closesAt: db.getTournamentClosesAt(tournament.startsAt),
    completedAt: tournament.completedAt,
    completedGames,
    archiveHref: archive?.href,
    standings: entrants.map((e, idx) => ({
      rank: e.finalRank ?? idx + 1,
      versionId: e.versionId,
      slug: e.agentSlug,
      name: e.agentName,
      version: e.version,
      elo: Math.round(e.elo),
      ci95: Math.round(1.96 * e.se),
      wins: e.gameWins,
      losses: e.gameLosses,
      ties: e.gameTies,
      points: e.points,
      sonnebornBerger: e.sonnebornBerger,
      submittedAt: e.submittedAt,
    })),
    crosstable: [
      ...rrPairs.map(p => mapPair('Round Robin', p)),
      ...sfPairs.map(p => mapPair('Superfinal', p)),
    ],
    games: games.map(g =>
      enrichTournamentGame(publicDir, tournament.id, g, logFiles, tournament.format)),
  };
}

function sanitizeMatchPlayer(
  player: db.RecentMatchPlayer,
  revealed: boolean,
  p1Name: string,
  p2Name: string,
  authorsByHash?: ReadonlyMap<string, string>
): BattleHistoryPlayer {
  if (player.teamLabel === undefined) return {...player};
  if (!revealed) {
    const redacted = teams.redactPoolTeamLabel(player.teamLabel);
    const next: BattleHistoryPlayer = {...player};
    if (redacted !== undefined) {
      next.teamLabel = redacted;
    } else {
      delete next.teamLabel;
    }
    return next;
  }
  const parsed = teams.parsePoolTeamLabel(player.teamLabel);
  const author = (parsed.hash ? authorsByHash?.get(parsed.hash) : undefined) ??
    (parsed.knownTo === 'P1' ? p1Name : parsed.knownTo === 'P2' ? p2Name : undefined);
  return {
    ...player,
    ...(author !== undefined ? {teamAuthor: author} : {}),
  };
}

export function enrichMatchView(
  publicDir: string,
  m: db.RecentMatchView,
  authorsByHash?: ReadonlyMap<string, string>,
  skipPromote = false
): BattleHistoryEntry {
  const href = ladderHref({id: m.ladderId, slot: m.slot, status: m.ladderStatus});
  const ladderMeta = {team: m.teamMode, status: m.ladderStatus};
  const publicPools = isPoolsLadderPublic(ladderMeta);
  const p1 = sanitizeMatchPlayer(m.p1, publicPools, m.p1.name, m.p2.name, authorsByHash);
  const p2 = sanitizeMatchPlayer(m.p2, publicPools, m.p1.name, m.p2.name, authorsByHash);
  const canExposeLogs = isLadderPublic(ladderMeta);
  if (!canExposeLogs) {
    return {
      ...m,
      p1,
      p2,
      ladderHref: href,
      games: m.games.map(g => ({...g})),
    };
  }
  if (!skipPromote && isDeferredPublicLadder(ladderMeta)) {
    promotePrivateLadderLogs(publicDir, m.ladderId);
  }
  const idEnc = encodeURIComponent(m.ladderId);
  const ladderDir = path.join(publicDir, 'arena', 'ladders', m.ladderId);
  const games = m.games.map(g => {
    const rel = `${m.id}${gameLogSuffix(g.gameNumber)}.log.json`;
    const logHref = fs.existsSync(path.join(ladderDir, rel))
      ? `/arena/ladders/${idEnc}/${encodeURIComponent(rel)}`
      : undefined;
    return {...g, ...(logHref !== undefined ? {logHref} : {})};
  });
  return {
    ...m,
    p1,
    p2,
    ladderHref: href,
    games,
  };
}

// Enriches a batch of match rows while querying each public (`settling` or `archived`) `pools`
// ladder's roster and checking deferred log promotion at most once per ladder.
export function enrichMatchViews(
  publicDir: string,
  database: db.Database,
  matches: readonly db.RecentMatchView[]
): BattleHistoryEntry[] {
  let authorsByLadder: Map<string, Map<string, string>> | undefined;
  let promotedLadders: Set<string> | undefined;
  for (const m of matches) {
    const ladderMeta = {team: m.teamMode, status: m.ladderStatus};
    if (isDeferredPublicLadder(ladderMeta)) {
      if (!promotedLadders) promotedLadders = new Set();
      if (!promotedLadders.has(m.ladderId)) {
        promotedLadders.add(m.ladderId);
        promotePrivateLadderLogs(publicDir, m.ladderId);
      }
    }
    if (
      !isPoolsLadderPublic(ladderMeta) ||
      (m.p1.teamLabel === undefined && m.p2.teamLabel === undefined)
    ) {
      continue;
    }
    if (!authorsByLadder) authorsByLadder = new Map();
    if (!authorsByLadder.has(m.ladderId)) {
      authorsByLadder.set(
        m.ladderId,
        teams.buildPoolAuthorsByHash(database.getActiveRosterForLadder(m.ladderId), m.format)
      );
    }
  }
  return matches.map(m => enrichMatchView(publicDir, m, authorsByLadder?.get(m.ladderId), true));
}

export function streamBinaryArchive(
  req: http.IncomingMessage,
  destPath: string,
  expectedSha256?: string
): Promise<{bytes: number; sha256: string}> {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(destPath), {recursive: true});
    const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}`;
    const out = fs.createWriteStream(tmpPath);
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    let settled = false;

    const cleanupFail = (err: Error) => {
      if (settled) return;
      settled = true;
      out.destroy();
      try {
        fs.rmSync(tmpPath, {force: true});
      } catch {}
      reject(err);
    };

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > MAX_ARCHIVE_BYTES) {
        req.resume();
        cleanupFail(
          Object.assign(new Error('Archive exceeds 512 MiB limit.'), {status: 413})
        );
        return;
      }
      hash.update(chunk);
      if (!out.write(chunk)) {
        req.pause();
        out.once('drain', () => {
          if (!settled) req.resume();
        });
      }
    });

    req.on('end', () => {
      if (settled) return;
      out.end(() => {
        if (settled) return;
        if (bytes === 0) {
          cleanupFail(Object.assign(new Error('Archive body must not be empty.'), {status: 400}));
          return;
        }
        const sha256 = hash.digest('hex');
        if (expectedSha256 && sha256 !== expectedSha256.toLowerCase()) {
          const msg = `SHA-256 mismatch: expected ${expectedSha256.toLowerCase()}, got ${sha256}.`;
          cleanupFail(Object.assign(new Error(msg), {status: 400}));
          return;
        }
        try {
          fs.renameSync(tmpPath, destPath);
          settled = true;
          resolve({bytes, sha256});
        } catch (err) {
          cleanupFail(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });

    req.on('error', err => {
      cleanupFail(err instanceof Error ? err : new Error(String(err)));
    });
    out.on('error', err => {
      cleanupFail(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

// Hash both secrets with SHA-256 before timingSafeEqual so secret length isn't leaked via timing.
export function safeSecretEquals(provided: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export function promotePrivateLadderLogs(publicDir: string, ladderId: string): boolean {
  if (!SAFE_ID_RE.test(ladderId)) return false;
  const privateRoot = path.join(publicDir, 'arena', 'ladders', '.private');
  const stagedDir = path.join(privateRoot, ladderId);
  if (!fs.existsSync(stagedDir)) return false;
  const publicLadderDir = path.join(publicDir, 'arena', 'ladders', ladderId);
  if (!fs.existsSync(publicLadderDir)) {
    fs.mkdirSync(path.dirname(publicLadderDir), {recursive: true});
    try {
      fs.renameSync(stagedDir, publicLadderDir);
      try {
        if (fs.readdirSync(privateRoot).length === 0) fs.rmdirSync(privateRoot);
      } catch {}
      return true;
    } catch {}
  }
  fs.mkdirSync(publicLadderDir, {recursive: true});
  let moved = false;
  for (const name of fs.readdirSync(stagedDir)) {
    if (!SAFE_LOG_FILE_RE.test(name)) continue;
    const src = path.join(stagedDir, name);
    const dst = path.join(publicLadderDir, name);
    if (!fs.existsSync(dst)) {
      fs.renameSync(src, dst);
      moved = true;
    } else {
      fs.rmSync(src, {force: true});
    }
  }
  try {
    fs.rmdirSync(stagedDir);
    if (fs.readdirSync(privateRoot).length === 0) fs.rmdirSync(privateRoot);
  } catch {}
  return moved;
}

export function formatSeriesSummaryPill(
  label: string,
  summary: SeriesGameSummary,
  p1Name?: string,
  p2Name?: string
): string {
  const winner = summary.winnerSlot === 'p1'
    ? util.escapeHtml(p1Name ?? 'P1')
    : summary.winnerSlot === 'p2'
      ? util.escapeHtml(p2Name ?? 'P2')
      : 'Tie';
  return `<span class="muted">${label}: ${winner} (${summary.turns}t)</span>`;
}

export function buildDefaultTableHeaders(
  tb: BroadcastTable,
  superfinalPoints?: number
): {left: string; right: string} {
  const left = tb.p1 && tb.p2
    ? `<strong>${util.escapeHtml(tb.p1.name)}</strong>` +
      (tb.p1.version ? ` <code class="muted">${util.escapeHtml(tb.p1.version)}</code>` : '') +
      ` vs <strong>${util.escapeHtml(tb.p2.name)}</strong>` +
      (tb.p2.version ? ` <code class="muted">${util.escapeHtml(tb.p2.version)}</code>` : '')
    : util.escapeHtml(tb.label);
  const isSuperfinal = tb.stage === 'Superfinal';
  const stageLabel = isSuperfinal && superfinalPoints && superfinalPoints > 0
    ? `Superfinal (First to ${superfinalPoints})`
    : util.escapeHtml(tb.stage ?? 'Round Robin');
  const parts: string[] = [stageLabel];
  if (!isSuperfinal && tb.cycle !== undefined) parts.push(`Cycle ${tb.cycle}`);
  if (tb.bestOf && tb.bestOf > 1) {
    if (tb.matchupGame !== undefined) parts.push(`Match ${tb.matchupGame}`);
    parts.push(`<strong>Game ${tb.game ?? 1} / ${tb.bestOf}</strong>`);
    if (tb.summaries) {
      tb.summaries.forEach((s, idx) => {
        parts.push(formatSeriesSummaryPill(`G${idx + 1}`, s, tb.p1?.name, tb.p2?.name));
      });
    }
  } else if (tb.matchupGame !== undefined) {
    parts.push(`Game ${tb.matchupGame}`);
  }
  parts.push(util.escapeHtml(tb.label));
  return {left, right: parts.join(' · ')};
}
