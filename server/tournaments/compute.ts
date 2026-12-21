import {Team} from '@pkmn/sets';

import type * as db from '../../db';
import * as tourUi from '../../static/ui/tournaments';
import * as util from '../../static/util';
import {getDex} from '../../teams';
import type * as arena from '../arena';

export const speciesToMinispriteSlug = util.speciesToMinispriteSlug;
export const parsePackedTeamSpecies = tourUi.parsePackedTeamSpecies;
export type PackedTeamSet = tourUi.PackedTeamSet;
export type RoundRobinQualification = tourUi.RoundRobinQualification;

const EV_STAT_KEYS = [
  ['hp', 'HP'],
  ['atk', 'Atk'],
  ['def', 'Def'],
  ['spa', 'SpA'],
  ['spd', 'SpD'],
  ['spe', 'Spe'],
] as const;

function formatStatTable(
  stats: Partial<Record<'hp' | 'atk' | 'def' | 'spa' | 'spd' | 'spe', number>> | undefined,
  defaultVal: number
): string | undefined {
  if (!stats) return undefined;
  const out: string[] = [];
  for (const [k, label] of EV_STAT_KEYS) {
    const num = stats[k];
    if (num === undefined || !Number.isFinite(num) || num === defaultVal) continue;
    out.push(`${num} ${label}`);
  }
  return out.length > 0 ? out.join(' / ') : undefined;
}

export function parsePackedTeamSets(
  packed?: string,
  formatOrDex: string | ReturnType<typeof getDex> = 'gen9'
): PackedTeamSet[] {
  if (!packed?.trim()) return [];
  const dex = typeof formatOrDex === 'string' ? getDex(formatOrDex) : formatOrDex;
  try {
    const parsed = packed.includes('|') ? Team.unpack(packed, dex) : Team.import(packed, dex);
    if (parsed && parsed.team.length > 0) {
      return parsed.team
        .filter(s => Boolean(s.species || s.name))
        .map(s => {
          const species = (s.species || s.name)!;
          const item = s.item ? (dex.items.get(s.item).name || s.item) : undefined;
          const ability = s.ability ? (dex.abilities.get(s.ability).name || s.ability) : undefined;
          const moves = (s.moves ?? [])
            .filter(Boolean)
            .map(m => dex.moves.get(m).name || m);
          const evs = formatStatTable(s.evs, 0);
          const ivs = formatStatTable(s.ivs, 31);
          const teraType = (s as {teraType?: string}).teraType || undefined;
          return {
            name: s.name || species,
            species,
            ...(item ? {item} : {}),
            ...(ability ? {ability} : {}),
            moves,
            ...(s.nature ? {nature: s.nature} : {}),
            ...(evs ? {evs} : {}),
            ...(s.gender ? {gender: s.gender} : {}),
            ...(ivs ? {ivs} : {}),
            ...(s.shiny ? {shiny: true} : {}),
            ...(s.level !== undefined && s.level > 0 ? {level: s.level} : {}),
            ...(teraType ? {teraType} : {}),
          };
        });
    }
  } catch {}
  return tourUi.parsePackedTeamSetsRaw(packed);
}

export function computeRoundRobinQualification(
  entrants: readonly db.TournamentEntrantView[],
  rrPairs: readonly db.TournamentPairRecord[],
  gamesPerMatchup: number,
  sfParticipants?: ReadonlySet<number>
): Map<number, RoundRobinQualification> {
  return tourUi.computeRoundRobinQualification(entrants, rrPairs, gamesPerMatchup, sfParticipants);
}

export interface SuperfinalSide {
  entrant: db.TournamentEntrantView;
  points: number;
  wins: number;
  needed: number;
}

export interface SuperfinalSummary {
  p1: SuperfinalSide;
  p2: SuperfinalSide;
  ties: number;
  played: number;
  total: number;
  clinchTarget: number;
  completed: boolean;
  clinchedBy?: 'p1' | 'p2';
}

export function computeSuperfinalSummary(
  entrants: readonly db.TournamentEntrantView[],
  sfPairs: readonly db.TournamentPairRecord[],
  status: db.TournamentStatus,
  superfinalPoints?: number
): SuperfinalSummary | undefined {
  if (entrants.length < 2) return undefined;
  const byVer = new Map(entrants.map(e => [e.versionId, e]));
  const orderByVer = new Map(entrants.map((e, idx) => [e.versionId, idx]));
  const sfPair = sfPairs[0];
  let p1Entrant: db.TournamentEntrantView;
  let p2Entrant: db.TournamentEntrantView;
  let p1Wins = 0;
  let p2Wins = 0;
  let ties = 0;

  if (sfPair) {
    const low = byVer.get(sfPair.lowVersionId);
    const high = byVer.get(sfPair.highVersionId);
    if (!low || !high) return undefined;
    // Follow `entrants` ordering (already sorted by final_rank, points, S-B, Elo, seed).
    const lowFirst = (orderByVer.get(low.versionId) ?? 0) <= (orderByVer.get(high.versionId) ?? 0);
    p1Entrant = lowFirst ? low : high;
    p2Entrant = lowFirst ? high : low;
    p1Wins = lowFirst ? sfPair.lowWins : sfPair.highWins;
    p2Wins = lowFirst ? sfPair.highWins : sfPair.lowWins;
    ties = sfPair.ties;
  } else {
    p1Entrant = entrants[0];
    p2Entrant = entrants[1];
  }

  const played = p1Wins + p2Wins + ties;
  const p1Points = p1Wins + 0.5 * ties;
  const p2Points = p2Wins + 0.5 * ties;
  const completed = status === 'completed';
  const hasTarget = superfinalPoints !== undefined && superfinalPoints > 0;
  let total: number;
  let clinchTarget: number;
  let clinchedBy: 'p1' | 'p2' | undefined;
  let p1Needed: number;
  let p2Needed: number;
  if (hasTarget) {
    clinchTarget = superfinalPoints;
    clinchedBy = p1Points >= clinchTarget && p1Points > p2Points
      ? 'p1'
      : p2Points >= clinchTarget && p2Points > p1Points
        ? 'p2'
        : completed && p1Points !== p2Points
          ? (p1Points > p2Points ? 'p1' : 'p2')
          : undefined;
    const regulationGames = superfinalPoints * 2;
    total = completed && played > 0
      ? (clinchedBy ? Math.max(regulationGames, played) : played)
      : Math.max(regulationGames, !clinchedBy && played >= regulationGames ? played + 1 : played);
    const suddenDeath = !clinchedBy && !completed && p1Points >= clinchTarget &&
      p1Points === p2Points;
    p1Needed = clinchedBy || completed ? 0 : suddenDeath ? 1 : Math.max(0, clinchTarget - p1Points);
    p2Needed = clinchedBy || completed ? 0 : suddenDeath ? 1 : Math.max(0, clinchTarget - p2Points);
  } else {
    // Preserve the 100-game series denominator when a Superfinal finishes early by clinching 50.5,
    // while still supporting shorter completed test/custom series.
    total = completed && played > 0
      ? (p1Points >= 50.5 || p2Points >= 50.5 ? Math.max(100, played) : played)
      : Math.max(100, played);
    clinchTarget = total / 2 + 0.5;
    clinchedBy = p1Points >= clinchTarget
      ? 'p1'
      : p2Points >= clinchTarget
        ? 'p2'
        : completed && p1Points !== p2Points
          ? (p1Points > p2Points ? 'p1' : 'p2')
          : undefined;
    p1Needed = clinchedBy || completed ? 0 : Math.max(0, clinchTarget - p1Points);
    p2Needed = clinchedBy || completed ? 0 : Math.max(0, clinchTarget - p2Points);
  }

  return {
    p1: {entrant: p1Entrant, points: p1Points, wins: p1Wins, needed: p1Needed},
    p2: {entrant: p2Entrant, points: p2Points, wins: p2Wins, needed: p2Needed},
    ties,
    played,
    total,
    clinchTarget,
    completed,
    ...(clinchedBy ? {clinchedBy} : {}),
  };
}

export interface UpcomingTournamentMatch {
  code: string;
  stage: 'Round Robin' | 'Superfinal';
  p1: db.TournamentEntrantView;
  p2: db.TournamentEntrantView;
  etaSeconds?: number;
}

export function buildBergerPairs(
  count: number,
  alternateSeats = false
): Array<[number, number]> {
  if (count < 2) return [];
  const list: number[] = [];
  for (let i = 0; i < count; i++) list.push(i);
  if (list.length % 2 === 1) list.push(-1);
  const n = list.length;
  const pairs: Array<[number, number]> = [];
  for (let r = 0; r < n - 1; r++) {
    for (let i = 0; i < n / 2; i++) {
      const a = list[i];
      const b = list[n - 1 - i];
      if (a >= 0 && b >= 0) {
        pairs.push(alternateSeats && r % 2 === 1 ? [b, a] : [a, b]);
      }
    }
    const last = list.pop()!;
    list.splice(1, 0, last);
  }
  return pairs;
}

export function computeUpcomingTournamentMatches(opts: {
  entrants: readonly db.TournamentEntrantView[];
  rrPairs: readonly db.TournamentPairRecord[];
  sfSummary?: SuperfinalSummary;
  gamesPerMatchup: number;
  parallelTables: number;
  liveTables: readonly arena.BroadcastTable[];
  status: db.TournamentStatus;
  avgMatchSeconds?: number;
  limit?: number;
}): UpcomingTournamentMatch[] {
  const {
    entrants,
    rrPairs,
    sfSummary,
    gamesPerMatchup,
    parallelTables,
    liveTables,
    status,
    avgMatchSeconds,
    limit = 30,
  } = opts;
  if (status === 'completed' || entrants.length < 2) return [];

  const livePairCounts = new Map<string, number>();
  for (const tb of liveTables) {
    if (tb.stage === 'Superfinal' || !tb.p1 || !tb.p2) continue;
    const a = entrants.find(e => e.agentSlug === tb.p1!.slug || e.agentName === tb.p1!.name);
    const b = entrants.find(e => e.agentSlug === tb.p2!.slug || e.agentName === tb.p2!.name);
    if (!a || !b) continue;
    const key = `${Math.min(a.versionId, b.versionId)}:${Math.max(a.versionId, b.versionId)}`;
    livePairCounts.set(key, (livePairCounts.get(key) ?? 0) + 1);
  }

  const playedByPair = new Map<string, number>();
  for (const p of rrPairs) {
    playedByPair.set(`${p.lowVersionId}:${p.highVersionId}`, p.lowWins + p.highWins + p.ties);
  }

  const bySeed = [...entrants].sort((a, b) => a.seed - b.seed || a.versionId - b.versionId);
  const berger = buildBergerPairs(bySeed.length);
  const out: UpcomingTournamentMatch[] = [];
  const stepSeconds = avgMatchSeconds !== undefined && avgMatchSeconds > 0
    ? avgMatchSeconds / Math.max(1, parallelTables)
    : undefined;

  for (let cycle = 1; cycle <= gamesPerMatchup && out.length < limit; cycle++) {
    for (const [ia, ib] of berger) {
      if (out.length >= limit) break;
      const ea = bySeed[ia];
      const eb = bySeed[ib];
      const key = `${Math.min(ea.versionId, eb.versionId)}:${Math.max(ea.versionId, eb.versionId)}`;
      const done = (playedByPair.get(key) ?? 0) + (livePairCounts.get(key) ?? 0);
      if (done >= cycle) continue;
      const swap = cycle % 2 === 0;
      const idx = out.length;
      out.push({
        code: `RR${cycle}`,
        stage: 'Round Robin',
        p1: swap ? eb : ea,
        p2: swap ? ea : eb,
        ...(stepSeconds !== undefined ? {etaSeconds: Math.round((idx + 1) * stepSeconds)} : {}),
      });
    }
  }

  if (out.length === 0 && sfSummary && !sfSummary.clinchedBy) {
    const liveSf = liveTables.filter(tb => tb.stage === 'Superfinal').length;
    const startGame = sfSummary.played + liveSf + 1;
    for (let g = startGame; g <= sfSummary.total && out.length < limit; g++) {
      const swap = g % 2 === 0;
      const idx = out.length;
      out.push({
        code: `SF${g}`,
        stage: 'Superfinal',
        p1: swap ? sfSummary.p2.entrant : sfSummary.p1.entrant,
        p2: swap ? sfSummary.p1.entrant : sfSummary.p2.entrant,
        ...(avgMatchSeconds !== undefined && avgMatchSeconds > 0
          ? {etaSeconds: Math.round((idx + 1) * avgMatchSeconds)}
          : {}),
      });
    }
  }

  return out;
}

export interface TournamentSpeciesUsage {
  species: string;
  slug: string;
  appearances: number;
  totalSides: number;
  usagePct: number;
  topItem?: string;
  topAbility?: string;
  topTera?: string;
  topMoves: string[];
}

export function computeTournamentUsageStats(
  outcomes: readonly db.TournamentTeamOutcomeRow[],
  format = 'gen9'
): TournamentSpeciesUsage[] {
  const stats = new Map<string, {
    species: string;
    appearances: number;
    items: Map<string, number>;
    abilities: Map<string, number>;
    teras: Map<string, number>;
    moves: Map<string, number>;
  }>();
  const dex = getDex(format);
  let totalSides = 0;

  const ingestSide = (packed: string | undefined) => {
    const sets = parsePackedTeamSets(packed, dex);
    if (sets.length === 0) return;
    totalSides++;
    const seen = new Set<string>();
    for (const s of sets.slice(0, 6)) {
      const key = s.species.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      let rec = stats.get(key);
      if (!rec) {
        rec = {
          species: s.species,
          appearances: 0,
          items: new Map(),
          abilities: new Map(),
          teras: new Map(),
          moves: new Map(),
        };
        stats.set(key, rec);
      }
      rec.appearances++;
      if (s.item) rec.items.set(s.item, (rec.items.get(s.item) ?? 0) + 1);
      if (s.ability) rec.abilities.set(s.ability, (rec.abilities.get(s.ability) ?? 0) + 1);
      if (s.teraType) rec.teras.set(s.teraType, (rec.teras.get(s.teraType) ?? 0) + 1);
      for (const mv of s.moves) {
        rec.moves.set(mv, (rec.moves.get(mv) ?? 0) + 1);
      }
    }
  };

  for (const row of outcomes) {
    ingestSide(row.p1Team);
    ingestSide(row.p2Team);
  }
  if (totalSides === 0) return [];

  const topKeys = (m: Map<string, number>, count: number): string[] =>
    [...m.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, count)
      .map(([k]) => k);

  return [...stats.values()]
    .map(r => {
      const topItem = topKeys(r.items, 1)[0];
      const topAbility = topKeys(r.abilities, 1)[0];
      const topTera = topKeys(r.teras, 1)[0];
      return {
        species: r.species,
        slug: speciesToMinispriteSlug(r.species),
        appearances: r.appearances,
        totalSides,
        usagePct: (r.appearances / totalSides) * 100,
        ...(topItem ? {topItem} : {}),
        ...(topAbility ? {topAbility} : {}),
        ...(topTera ? {topTera} : {}),
        topMoves: topKeys(r.moves, 3),
      };
    })
    .sort((a, b) => b.appearances - a.appearances || a.species.localeCompare(b.species));
}

export function formatEtaCompact(seconds: number): string {
  const totalMins = Math.max(1, Math.round(seconds / 60));
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remH = hours % 24;
    return remH > 0 ? `~${days}d ${remH}h` : `~${days}d`;
  }
  if (hours > 0) return mins > 0 ? `~${hours}h ${mins}m` : `~${hours}h`;
  return `~${mins}m`;
}

