// Server-side validation and 1-NN uniqueness checking for competitor-submitted team pools.
//
// Ladders using `team: pools` (e.g. Gen 9 OU, VGC OTS, Gen 1 OU) require each agent submission
// to supply `teams` (default 20) legal 6-Pokémon teams that are pairwise distinct from both the
// public reference pool (`teams/...`) and every earlier team in the same submission (`D >= 1.30`).
//
// Zero-oracle sequential uniqueness: we intentionally check ONLY against the public reference
// pool and the agent's own submitted batch — NEVER against other competitors' private submitted
// pools — because rejecting a submission for colliding with another agent's secret pool would
// create a membership-inference oracle leaking private tournament teams.

import {execFile, spawn} from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {promisify} from 'util';

import {ModdedDex} from '@pkmn/dex';
import * as champions from '@pkmn/mods/champions';
import * as championsregmb from '@pkmn/mods/championsregmb';
import {TeamGenerators} from '@pkmn/randoms';
import {PokemonSet, Team} from '@pkmn/sets';
import * as sim from '@pkmn/sim';

import {POOLS_DIR, SIM_VERSION} from '../db/ladders';
import {
  ParsedPoolTeamLabel,
  TEAM_HASH_LEN,
  hashTeam,
  parsePoolTeamLabel,
  root,
  toID,
} from '../static/util';
import * as teams from '../teams';

import {validateTeam} from './sim';
import * as simOps from './sim-ops';

// `@pkmn/mods` requires parent mods (`champions`) to be registered on `@pkmn/sim`'s `Dex`
// before child mods (`championsregmb`). We also extend the base `sim.Dex.formats` table so
// `BattleStreams.BattleStream()` and `sim.TeamValidator` resolve VGC Champions formats
// (`gen9championsvgc2026regmc`), and register `@pkmn/randoms` so `sim.Teams.generate` works for
// Random Battle ladders.
let simConfigured = false;
export function ensureSimConfigured() {
  if (simConfigured) return;
  simConfigured = true;
  simOps.configureSimMod(sim, {
    champions,
    championsregmb,
    teamGenerators: TeamGenerators,
  });
}

ensureSimConfigured();

function getValidator(format: string): sim.TeamValidator {
  ensureSimConfigured();
  const id = toID(format);
  const resolved = sim.Dex.formats.get(id);
  if (!resolved.exists) {
    throw new Error(`Unknown format '${format}'.`);
  }
  return new sim.TeamValidator(resolved);
}

interface PoolEntry {
  id: string;
  sets: Partial<PokemonSet>[];
  speciesSet: Set<string>;
}

const execFileAsync = promisify(execFile);

const MAX_SPECIES_CACHE_SIZE = 10_000;
const poolCache = new Map<string, {signature: string; entries: PoolEntry[]}>();
const speciesCache = new Map<string, string[]>();
const inflightVgcBotRefreshes = new Map<string, Promise<void>>();

export const VGC_BOT_RECONSTRUCT_SCRIPT = root('private', 'teams', 'reconstruct-teams.ts');
export const PKMN_TEAMS_SYNC_SCRIPT = root('private', 'teams', 'sync-pkmn-teams.ts');

async function runNodeScript(
  args: string[],
  options: {inheritStdio?: boolean; timeoutMillis?: number}
): Promise<{stdout: string; stderr: string}> {
  if (!options.inheritStdio) {
    return execFileAsync(process.execPath, args, {
      timeout: options.timeoutMillis,
      maxBuffer: 4 * 1024 * 1024,
    });
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, args, {stdio: 'inherit'});
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    if (options.timeoutMillis && options.timeoutMillis > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
      }, options.timeoutMillis);
    }
    child.on('error', err => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else if (timedOut) {
        reject(new Error(`Script timed out after ${options.timeoutMillis}ms: ${args[0]}`));
      } else {
        reject(new Error(`Script exited with ${signal ? `signal ${signal}` : `code ${code}`}`));
      }
    });
  });
  return {stdout: '', stderr: ''};
}

export interface PkmnTeamsSyncOptions {
  poolsDir?: string;
  scriptPath?: string;
  repo?: string;
  noPush?: boolean;
  skipScrape?: boolean;
  quiet?: boolean;
  inheritStdio?: boolean;
  timeoutMillis?: number;
}

export async function runPkmnTeamsSync(
  options: PkmnTeamsSyncOptions = {}
): Promise<{ran: boolean; stdout: string; stderr: string}> {
  const scriptPath = options.scriptPath ?? PKMN_TEAMS_SYNC_SCRIPT;
  if (!fs.existsSync(scriptPath)) {
    return {ran: false, stdout: '', stderr: ''};
  }
  const args = [scriptPath, '--dir', options.poolsDir ?? POOLS_DIR];
  if (options.repo) args.push('--repo', options.repo);
  if (options.noPush) args.push('--no-push');
  if (options.skipScrape) args.push('--skip-scrape');
  if (options.quiet) args.push('--quiet');
  const {stdout, stderr} = await runNodeScript(args, {
    inheritStdio: options.inheritStdio,
    timeoutMillis: options.timeoutMillis,
  });
  return {ran: true, stdout, stderr};
}

export interface VgcBotSyncOptions {
  poolsDir?: string;
  scriptPath?: string;
  liveOnly?: boolean;
  noLive?: boolean;
  keepArchives?: boolean;
  force?: boolean;
  quiet?: boolean;
  inheritStdio?: boolean;
  maxLiveLogs?: number;
  timeoutMillis?: number;
}

export async function runVgcBotPoolSync(
  format: string,
  options: VgcBotSyncOptions = {}
): Promise<{ran: boolean; stdout: string; stderr: string}> {
  const scriptPath = options.scriptPath ?? VGC_BOT_RECONSTRUCT_SCRIPT;
  if (!fs.existsSync(scriptPath)) {
    return {ran: false, stdout: '', stderr: ''};
  }
  const args = [
    scriptPath,
    '--format',
    format,
    '--dir',
    options.poolsDir ?? POOLS_DIR,
  ];
  if (options.liveOnly) args.push('--live-only');
  if (options.noLive) args.push('--no-live');
  if (options.keepArchives) args.push('--keep-archives');
  if (options.force) args.push('--force');
  if (options.quiet) args.push('--quiet');
  if (options.maxLiveLogs !== undefined) {
    args.push('--max-live-logs', String(options.maxLiveLogs));
  }
  const {stdout, stderr} = await runNodeScript(args, {
    inheritStdio: options.inheritStdio,
    timeoutMillis: options.timeoutMillis,
  });
  return {ran: true, stdout, stderr};
}

// On-demand pre-submission live-tail catch-up: coalesces concurrent submissions for the same
// format, bounds execution under Nginx's 60s proxy timeout, and falls back to the existing
// on-disk cache on transient network errors so a vgc.bot outage never breaks submissions.
export async function refreshVgcBotPool(
  format: string,
  options: Pick<VgcBotSyncOptions, 'poolsDir' | 'scriptPath' | 'maxLiveLogs' | 'timeoutMillis'> = {}
): Promise<void> {
  const scriptPath = options.scriptPath ?? VGC_BOT_RECONSTRUCT_SCRIPT;
  if (!fs.existsSync(scriptPath)) return;
  const key = `${toID(format)}::${options.poolsDir ?? POOLS_DIR}::${scriptPath}`;
  const existing = inflightVgcBotRefreshes.get(key);
  if (existing) return existing;

  const task = runVgcBotPoolSync(format, {
    poolsDir: options.poolsDir,
    scriptPath,
    liveOnly: true,
    quiet: true,
    maxLiveLogs: options.maxLiveLogs ?? 100,
    timeoutMillis: options.timeoutMillis ?? 45_000,
  })
    .then(() => undefined)
    .catch(err => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[teams] On-demand vgc.bot refresh failed for ${format}: ${msg}`);
    })
    .finally(() => {
      inflightVgcBotRefreshes.delete(key);
    });

  inflightVgcBotRefreshes.set(key, task);
  return task;
}

function cacheSpeciesIds(cacheKey: string, ids: string[]) {
  if (speciesCache.size >= MAX_SPECIES_CACHE_SIZE) {
    const oldestKey = speciesCache.keys().next().value;
    if (oldestKey !== undefined) speciesCache.delete(oldestKey);
  }
  speciesCache.set(cacheKey, ids);
}

export function clearReferencePoolCache() {
  poolCache.clear();
  speciesCache.clear();
}

export {TEAM_HASH_LEN, hashTeam, parsePoolTeamLabel};
export type {ParsedPoolTeamLabel};
export const SAMPLES_DIR = path.join(POOLS_DIR, 'pkmn', 'teams');

export interface CanonicalPoolEntry {
  canonicalPacked: string;
  speciesIds: string[];
  owners: Set<number>;
}

export interface SampledPoolPair {
  t1Packed: string;
  t2Packed: string;
  t1Label: string;
  t2Label: string;
}

export interface PoolsBalance {
  // Signed pairwise own-team skew for `(p1VersionId, p2VersionId)` from P1's perspective:
  // `p1KnownInPair - p2KnownInPair`. Positive means P1 has had more own-team matches vs P2.
  pairKnownDelta: number;
  // Signed overall own-team skew across all opponents (`own - opp`) for P1 and P2.
  p1KnownDelta: number;
  p2KnownDelta: number;
  // Per-version roster exposure deficits (`expected_uses - actual_uses`) keyed by `rosterAgentId`.
  p1RosterDeficit?: Readonly<Record<number, number>>;
  p2RosterDeficit?: Readonly<Record<number, number>>;
  // Ladder-wide roster deficits (`expected - actual`) keyed by `rosterAgentId` for tie-breaking.
  globalRosterDeficit?: Readonly<Record<number, number>>;
  // Per-team play counts keyed by 12-char canonical team hash for intra-roster L3 cycling.
  teamUses?: ReadonlyMap<string, number>;
}

export interface PoolsBalanceInput {
  p1VersionId: number;
  p2VersionId: number;
  pairAggregates: ReadonlyArray<{
    lowVersionId: number;
    highVersionId: number;
    lowKnown?: number;
    highKnown?: number;
  }>;
  poolExposure?: {
    byVersion: Record<number, Record<number, number>>;
    byRoster: Record<number, number>;
  };
  roster?: ReadonlyArray<{
    teams: readonly string[];
    teamUses?: readonly number[];
  }>;
  format?: string;
}

export function buildPoolsBalance(input: PoolsBalanceInput): PoolsBalance {
  const {p1VersionId, p2VersionId, pairAggregates, poolExposure, roster, format} = input;
  const lowId = Math.min(p1VersionId, p2VersionId);
  const highId = Math.max(p1VersionId, p2VersionId);
  const p1IsLow = p1VersionId === lowId;

  let pairKnownDelta = 0;
  let p1KnownDelta = 0;
  let p2KnownDelta = 0;
  for (const p of pairAggregates) {
    const lowK = p.lowKnown ?? 0;
    const highK = p.highKnown ?? 0;
    if (lowK === 0 && highK === 0) continue;
    const diff = lowK - highK;
    if (p.lowVersionId === lowId && p.highVersionId === highId) {
      pairKnownDelta = p1IsLow ? diff : -diff;
    }
    if (p.lowVersionId === p1VersionId) p1KnownDelta += diff;
    else if (p.highVersionId === p1VersionId) p1KnownDelta -= diff;
    if (p.lowVersionId === p2VersionId) p2KnownDelta += diff;
    else if (p.highVersionId === p2VersionId) p2KnownDelta -= diff;
  }

  let teamUses: Map<string, number> | undefined;
  if (roster) {
    const fmt = format ?? 'gen9championsvgc2026regmc';
    for (const r of roster) {
      if (!r.teamUses) continue;
      teamUses ??= new Map();
      for (let i = 0; i < r.teams.length; i++) {
        const canonical = normalizeCanonicalPacked(r.teams[i], fmt);
        if (!canonical) continue;
        const hash = hashTeam(canonical);
        const uses = r.teamUses[i] ?? 0;
        const prev = teamUses.get(hash);
        if (prev === undefined || uses > prev) {
          teamUses.set(hash, uses);
        }
      }
    }
  }

  return {
    pairKnownDelta,
    p1KnownDelta,
    p2KnownDelta,
    p1RosterDeficit: poolExposure?.byVersion[p1VersionId],
    p2RosterDeficit: poolExposure?.byVersion[p2VersionId],
    globalRosterDeficit: poolExposure?.byRoster,
    teamUses: teamUses && teamUses.size > 0 ? teamUses : undefined,
  };
}

export interface RosterEntry {
  agentId: number;
  agentName: string;
  teams: string[];
}

export interface HarvestedPoolEntry {
  id: string;
  canonicalPacked: string;
  speciesIds: string[];
}

export function formatPoolTeamLabel(packedCanonicalTeam: string, owner?: 'P1' | 'P2'): string {
  const shortHash = hashTeam(packedCanonicalTeam);
  return owner ? `${owner}:${shortHash}` : shortHash;
}

// Redacts team short-hashes on active `pools` ladders so public feeds cannot cluster or
// deanonymize third-party rosters mid-season: `'P1:<hash>'` -> `'P1'`, `'P2:<hash>'` -> `'P2'`,
// and third-party `'<hash>'` -> `undefined`.
export function redactPoolTeamLabel(label: string | undefined): 'P1' | 'P2' | undefined {
  return parsePoolTeamLabel(label).knownTo;
}

// Maps each canonical packed team short-hash in an archived ladder's roster to its submitting
// project name(s), matching the hashes produced by `buildCanonicalTeamPool` and `teams.json`.
export function buildPoolAuthorsByHash(
  roster: ReadonlyArray<{agentName: string; teams: ReadonlyArray<{packed: string}>}>,
  format = 'gen9championsvgc2026regmc'
): Map<string, string> {
  const namesByHash = new Map<string, Set<string>>();
  for (const entry of roster) {
    for (const t of entry.teams) {
      const canonicalPacked = normalizeCanonicalPacked(t.packed, format);
      if (!canonicalPacked) continue;
      const hash = teams.hashTeam(canonicalPacked);
      let names = namesByHash.get(hash);
      if (!names) {
        names = new Set();
        namesByHash.set(hash, names);
      }
      names.add(entry.agentName);
    }
  }
  const out = new Map<string, string>();
  for (const [hash, names] of namesByHash) {
    out.set(hash, [...names].sort().join(', '));
  }
  return out;
}

export function extractSpeciesIdsFromPacked(packed: string, format: string): string[] {
  const cacheKey = `${format}:${packed}`;
  const cached = speciesCache.get(cacheKey);
  if (cached) return cached;

  try {
    const dex = teams.getDex(format);
    const parsed = teams.parseTeam(dex, packed);
    if (parsed.length > 0) {
      const ids = parsed.map(s => toID(s.species ?? s.name ?? 'unknown')).sort();
      cacheSpeciesIds(cacheKey, ids);
      return ids;
    }
  } catch {}
  const fallback = packed
    .split(']')
    .filter(Boolean)
    .map(mon => {
      const parts = mon.split('|');
      return toID(parts[1] || parts[0] || 'unknown');
    })
    .sort();
  cacheSpeciesIds(cacheKey, fallback);
  return fallback;
}

export function normalizeCanonicalPacked(rawTeam: string, format: string): string {
  const trimmed = rawTeam.trim();
  if (!trimmed.includes('\n')) return trimmed;
  try {
    const dex = teams.getDex(format);
    const imported = Team.import(trimmed, dex);
    const sets = Team.canonicalize((imported?.team || []).filter(s => s?.moves?.length), dex);
    if (sets.length > 0) return new Team(sets, dex).pack();
  } catch {}
  return trimmed;
}

function canonicalDedupeKey(canonicalPacked: string, format: string): string {
  try {
    const cleanFormat = toID(format);
    const dex = teams.getDex(cleanFormat);
    const defaultLevel = teams.defaultLevelForFormat(cleanFormat);
    const imported = Team.import(canonicalPacked, dex);
    const raw = (imported?.team || []).filter(s => s?.moves?.length);
    if (raw.length > 0) {
      for (const s of raw) {
        s.species = dex.species.get(teams.canonSpecies(dex, s.species)).name;
        // Strip shiny, gender, and over-50 levels strictly for cross-competitor deduplication
        // while keeping them intact on `canonicalPacked` for legality and battle mechanics.
        s.shiny = undefined;
        s.gender = undefined;
        if (defaultLevel === 50 && (s.level ?? defaultLevel) > defaultLevel) {
          s.level = defaultLevel;
        }
      }
      const sets = Team.canonicalize(raw, dex);
      return new Team(sets, dex).pack();
    }
  } catch {}
  return canonicalPacked;
}

export function buildCanonicalTeamPool(
  teamsByAgent: Iterable<RosterEntry>,
  format = 'gen9championsvgc2026regmc'
): CanonicalPoolEntry[] {
  const byPacked = new Map<string, CanonicalPoolEntry>();
  for (const {agentId, teams: rawTeams} of teamsByAgent) {
    for (const rawTeam of rawTeams) {
      const canonicalPacked = normalizeCanonicalPacked(rawTeam, format);
      if (!canonicalPacked) continue;
      const dedupeKey = canonicalDedupeKey(canonicalPacked, format);
      let entry = byPacked.get(dedupeKey);
      if (!entry) {
        entry = {
          canonicalPacked,
          speciesIds: extractSpeciesIdsFromPacked(canonicalPacked, format),
          owners: new Set(),
        };
        byPacked.set(dedupeKey, entry);
      }
      entry.owners.add(agentId);
    }
  }
  return [...byPacked.values()];
}

function isSameSpeciesSix(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((s, idx) => s === b[idx]);
}

function isValidPoolsPair(
  t1: CanonicalPoolEntry,
  t2: CanonicalPoolEntry,
  agentAId: number,
  agentBId: number
): boolean {
  if (t1.canonicalPacked === t2.canonicalPacked) return false;
  if (isSameSpeciesSix(t1.speciesIds, t2.speciesIds)) return false;
  if (t1.owners.has(agentAId) && t1.owners.has(agentBId)) return false;
  if (t2.owners.has(agentAId) && t2.owners.has(agentBId)) return false;
  const activeOwnsT1 = t1.owners.has(agentAId) || t1.owners.has(agentBId);
  const activeOwnsT2 = t2.owners.has(agentAId) || t2.owners.has(agentBId);
  if (activeOwnsT1 && activeOwnsT2) return false;
  for (const ownerId of t1.owners) {
    if (t2.owners.has(ownerId)) return false;
  }
  return true;
}

// Floating-point tie tolerance when comparing accumulated `expected_uses - actual_uses`
// deficits (sums of `2 / N` floats) so equal deficits always break ties uniformly at random.
const DEFICIT_EPS = 1e-6;

function orderRosterByUses(
  entries: readonly CanonicalPoolEntry[],
  teamUses: ReadonlyMap<string, number>,
  rngNextInt: (max: number) => number
): CanonicalPoolEntry[] {
  const byTier = new Map<number, CanonicalPoolEntry[]>();
  for (const entry of entries) {
    const uses = teamUses.get(teams.hashTeam(entry.canonicalPacked)) ?? 0;
    let bucket = byTier.get(uses);
    if (!bucket) {
      bucket = [];
      byTier.set(uses, bucket);
    }
    bucket.push(entry);
  }
  const ordered: CanonicalPoolEntry[] = [];
  const tiers = [...byTier.keys()].sort((a, b) => a - b);
  for (const tier of tiers) {
    const bucket = byTier.get(tier)!;
    for (let i = bucket.length - 1; i > 0; i--) {
      const j = rngNextInt(i + 1);
      [bucket[i], bucket[j]] = [bucket[j], bucket[i]];
    }
    ordered.push(...bucket);
  }
  return ordered;
}

// Balanced pseudo-blind-pair sampler for `team: pools` ladders (e.g. VGC):
//   - Requires `N >= 4` distinct active agent rosters (`min >= 4`).
//   - When `agentAId !== agentBId`, samples unordered distinct roster pair `{I, J}` with exact
//     marginal `2 / N` per agent (`2/N` `{A, C}`, `2/N` `{B, C}`, `(N-4)/N` `{C1, C2}`).
//     Allowing at most one active competitor per match to receive a team from their own submitted
//     roster is INTENTIONAL: never dealing competitors their own teams would remove
//     skin-in-the-game and incentivize poisoning the shared pool with weak/sabotage teams that
//     the author never has to pilot themselves. The 2-game team swap cancels team-matchup strength
//     asymmetry, while optional online `balance` eliminates finite-sample skew across 3 layers:
//       - L1 (`own` vs `opp`): keeps pairwise `|d_AB| <= 1` and breaks `d_AB === 0` ties using
//         per-version `D_A - D_B` so Closed Team Sheets author-knowledge skew cancels rapidly.
//       - L2 (Per-Version Deficit): picks third-party roster(s) maximizing combined
//         `(expected - actual)` deficit for `(v1, v2)` (tie-breaking on global roster deficit),
//         staying exact across late joiners and quarantine/unquarantine transitions.
//       - L3 (intra-roster cycling): draws uniformly from the least-used teams within each chosen
//         roster so all 20 teams cycle without replacement.
//   - When `agentAId === agentBId` (Champion vs Challenger of the same project), both versions
//     share that project's seasonal pool, so `{C1, C2}` is drawn from distinct third parties
//     (`N - 1 >= 3`) to keep both teams blind to both sides.
export function samplePoolsPair(
  pool: CanonicalPoolEntry[],
  agentAId: number,
  agentBId: number,
  rngNextInt: (max: number) => number,
  minAgents = 4,
  balance?: PoolsBalance
): SampledPoolPair {
  const rosters = new Map<number, CanonicalPoolEntry[]>();
  for (const entry of pool) {
    for (const ownerId of entry.owners) {
      let list = rosters.get(ownerId);
      if (!list) {
        list = [];
        rosters.set(ownerId, list);
      }
      list.push(entry);
    }
  }

  const sameAgent = agentAId === agentBId;
  const thirdParties = [...rosters.keys()]
    .filter(id => id !== agentAId && id !== agentBId)
    .sort((a, b) => a - b);
  const totalAgents = rosters.size;
  const requiredAgents = Math.max(4, minAgents);
  if (
    totalAgents < requiredAgents ||
    !rosters.get(agentAId)?.length ||
    !rosters.get(agentBId)?.length ||
    thirdParties.length < 2
  ) {
    throw new Error(
      `Insufficient third-party teams in pool (pools ladders require min >= ${requiredAgents})`
    );
  }

  const formatProvenanceLabel = (entry: CanonicalPoolEntry): string => {
    const owner = sameAgent
      ? undefined
      : entry.owners.has(agentAId)
        ? 'P1'
        : entry.owners.has(agentBId)
          ? 'P2'
          : undefined;
    return formatPoolTeamLabel(entry.canonicalPacked, owner);
  };

  const hasDeficitL2 = Boolean(
    balance?.p1RosterDeficit || balance?.p2RosterDeficit || balance?.globalRosterDeficit
  );

  const rankThirdParties = (): number[] => {
    const scored = thirdParties.map(id => ({
      id,
      vDef: (balance?.p1RosterDeficit?.[id] ?? 0) + (balance?.p2RosterDeficit?.[id] ?? 0),
      gDef: balance?.globalRosterDeficit?.[id] ?? 0,
      tie: rngNextInt(1_000_000_000),
    }));
    scored.sort((a, b) => {
      if (Math.abs(b.vDef - a.vDef) > DEFICIT_EPS) return b.vDef - a.vDef;
      if (Math.abs(b.gDef - a.gDef) > DEFICIT_EPS) return b.gDef - a.gDef;
      return a.tie - b.tie;
    });
    return scored.map(s => s.id);
  };

  const pickOneThirdParty = (useDeficit: boolean): number => {
    if (useDeficit && hasDeficitL2) return rankThirdParties()[0];
    return thirdParties[rngNextInt(thirdParties.length)];
  };

  const pickTwoThirdParties = (useDeficit: boolean): [number, number] => {
    if (useDeficit && hasDeficitL2) {
      const ranked = rankThirdParties();
      return [ranked[0], ranked[1]];
    }
    const i1 = rngNextInt(thirdParties.length);
    let i2 = rngNextInt(thirdParties.length - 1);
    if (i2 >= i1) i2++;
    return [thirdParties[i1], thirdParties[i2]];
  };

  for (let attempt = 0; attempt < 256; attempt++) {
    const useBalanced = Boolean(balance) && attempt === 0;
    let firstAgentId: number;
    let secondAgentId: number;
    if (sameAgent) {
      [firstAgentId, secondAgentId] = pickTwoThirdParties(useBalanced);
    } else {
      const roll = rngNextInt(totalAgents);
      if (roll < 4) {
        let aKnown: boolean;
        if (useBalanced && balance) {
          if (balance.pairKnownDelta > 0) aKnown = false;
          else if (balance.pairKnownDelta < 0) aKnown = true;
          else if (balance.p1KnownDelta > balance.p2KnownDelta) aKnown = false;
          else if (balance.p1KnownDelta < balance.p2KnownDelta) aKnown = true;
          else aKnown = rngNextInt(2) === 0;
        } else {
          aKnown = roll < 2;
        }
        firstAgentId = aKnown ? agentAId : agentBId;
        secondAgentId = pickOneThirdParty(useBalanced);
      } else {
        [firstAgentId, secondAgentId] = pickTwoThirdParties(useBalanced);
      }
    }
    if (rngNextInt(2) === 1) {
      [firstAgentId, secondAgentId] = [secondAgentId, firstAgentId];
    }

    const r1 = rosters.get(firstAgentId)!;
    const r2 = rosters.get(secondAgentId)!;
    if (useBalanced && balance?.teamUses) {
      const c1 = orderRosterByUses(r1, balance.teamUses, rngNextInt);
      const c2 = orderRosterByUses(r2, balance.teamUses, rngNextInt);
      for (const t1 of c1) {
        for (const t2 of c2) {
          if (!isValidPoolsPair(t1, t2, agentAId, agentBId)) continue;
          return {
            t1Packed: t1.canonicalPacked,
            t2Packed: t2.canonicalPacked,
            t1Label: formatProvenanceLabel(t1),
            t2Label: formatProvenanceLabel(t2),
          };
        }
      }
      continue;
    }

    for (let pairTry = 0; pairTry < 16; pairTry++) {
      const t1 = r1[rngNextInt(r1.length)];
      const t2 = r2[rngNextInt(r2.length)];
      if (!isValidPoolsPair(t1, t2, agentAId, agentBId)) continue;

      return {
        t1Packed: t1.canonicalPacked,
        t2Packed: t2.canonicalPacked,
        t1Label: formatProvenanceLabel(t1),
        t2Label: formatProvenanceLabel(t2),
      };
    }
  }

  // Deterministic exhaustive fallback for degenerate synthetic pools with heavy duplicate overlap.
  const validPairs: Array<[CanonicalPoolEntry, CanonicalPoolEntry]> = [];
  for (const t1 of pool) {
    for (const t2 of pool) {
      if (isValidPoolsPair(t1, t2, agentAId, agentBId)) {
        validPairs.push([t1, t2]);
      }
    }
  }
  if (!validPairs.length) {
    throw new Error('Insufficient third-party teams in pool (pools ladders require min >= 4)');
  }
  const [t1, t2] = validPairs[rngNextInt(validPairs.length)];
  return {
    t1Packed: t1.canonicalPacked,
    t2Packed: t2.canonicalPacked,
    t1Label: formatProvenanceLabel(t1),
    t2Label: formatProvenanceLabel(t2),
  };
}

async function loadValidatedSampleTeam(
  dir: string,
  id: string,
  format: string,
  baseFormat: string,
  version: string
): Promise<HarvestedPoolEntry | undefined> {
  const full = path.join(dir, id);
  const stats = fs.statSync(full, {throwIfNoEntry: false});
  if (!stats?.isFile()) return undefined;
  const raw = fs.readFileSync(full, 'utf8').trim();
  if (!raw) return undefined;
  const check = await validateTeam(format, raw, version, {
    requireSixPokemon: true,
    canonicalize: true,
  });
  if (check.problems?.length || !check.packed) return undefined;
  return {
    id,
    canonicalPacked: check.packed,
    speciesIds: extractSpeciesIdsFromPacked(check.packed, baseFormat),
  };
}

// Uniformly samples a distinct non-mirror pair from `<POOLS_DIR>/pkmn/teams/<format>/` via
// on-demand rejection sampling (partial Fisher-Yates without replacement), validating only drawn
// files against `version` instead of pre-validating the entire directory.
export async function sampleSmokePair(
  format: string,
  rngNextInt: (max: number) => number,
  version = SIM_VERSION,
  samplesDir = SAMPLES_DIR
): Promise<{t1Packed: string; t2Packed: string}> {
  const baseFormat = format.split('@@@')[0];
  const cleanBase = toID(baseFormat);
  const dir = cleanBase ? path.join(samplesDir, cleanBase) : '';
  if (!dir || !fs.statSync(dir, {throwIfNoEntry: false})?.isDirectory()) {
    throw new Error(`missing sample team pool for ${format} (requires >= 2 teams)`);
  }

  const candidates = fs.readdirSync(dir, {withFileTypes: true})
    .filter(
      entry =>
        (entry.isFile() || entry.isSymbolicLink()) &&
        !entry.name.startsWith('.') &&
        entry.name !== 'README.md'
    )
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b));
  if (candidates.length < 2) {
    throw new Error(`missing sample team pool for ${format} (requires >= 2 teams)`);
  }

  let remaining = candidates.length;
  const drawNext = async (): Promise<HarvestedPoolEntry | undefined> => {
    while (remaining > 0) {
      const pick = rngNextInt(remaining);
      const id = candidates[pick];
      remaining--;
      candidates[pick] = candidates[remaining];
      const entry = await loadValidatedSampleTeam(dir, id, format, baseFormat, version);
      if (entry) return entry;
    }
    return undefined;
  };

  const t1 = await drawNext();
  if (!t1) {
    throw new Error(`missing sample team pool for ${format} (requires >= 2 teams)`);
  }

  let fallback: HarvestedPoolEntry | undefined;
  for (let t2 = await drawNext(); t2; t2 = await drawNext()) {
    if (t2.canonicalPacked === t1.canonicalPacked) continue;
    if (!isSameSpeciesSix(t1.speciesIds, t2.speciesIds)) {
      return {t1Packed: t1.canonicalPacked, t2Packed: t2.canonicalPacked};
    }
    fallback ??= t2;
  }
  if (!fallback) {
    throw new Error(`missing sample team pool for ${format} (requires >= 2 teams)`);
  }
  return {t1Packed: t1.canonicalPacked, t2Packed: fallback.canonicalPacked};
}

export function sampleHarvestedPair(
  pool: HarvestedPoolEntry[],
  rngNextInt: (max: number) => number
): {t1Packed: string; t2Packed: string} {
  if (pool.length < 2) {
    throw new Error('Harvested team pool requires at least 2 distinct teams');
  }
  const t1 = pool[rngNextInt(pool.length)];
  for (let attempt = 0; attempt < 64; attempt++) {
    const t2 = pool[rngNextInt(pool.length)];
    if (
      t2.canonicalPacked !== t1.canonicalPacked &&
      !isSameSpeciesSix(t1.speciesIds, t2.speciesIds)
    ) {
      return {t1Packed: t1.canonicalPacked, t2Packed: t2.canonicalPacked};
    }
  }
  const nonMirror = pool.filter(
    e => e.canonicalPacked !== t1.canonicalPacked && !isSameSpeciesSix(t1.speciesIds, e.speciesIds)
  );
  const candidates = nonMirror.length > 0
    ? nonMirror
    : pool.filter(e => e.canonicalPacked !== t1.canonicalPacked);
  const t2 = candidates[rngNextInt(candidates.length)];
  return {t1Packed: t1.canonicalPacked, t2Packed: t2.canonicalPacked};
}

function computePoolDirSignature(dir: string): string {
  const dirStat = fs.statSync(dir, {throwIfNoEntry: false});
  if (!dirStat) return 'missing';
  const cursorStat = fs.statSync(path.join(dir, '.cursor.json'), {throwIfNoEntry: false});
  const readmeStat = fs.statSync(path.join(dir, 'README.md'), {throwIfNoEntry: false});
  const cursorPart = cursorStat ? `${cursorStat.mtimeMs}:${cursorStat.size}` : 'none';
  const readmePart = readmeStat ? `${readmeStat.mtimeMs}:${readmeStat.size}` : 'none';
  return `${dirStat.mtimeMs}:${cursorPart}:${readmePart}`;
}

function loadReferencePoolDir(
  cleanFormat: string,
  dir: string,
  getDex: () => ModdedDex
): PoolEntry[] {
  const cacheKey = `${cleanFormat}::${dir}`;
  const signature = computePoolDirSignature(dir);
  const cached = poolCache.get(cacheKey);
  if (cached?.signature === signature) return cached.entries;

  const entries: PoolEntry[] = [];
  if (signature !== 'missing') {
    const dex = getDex();
    const files = fs.readdirSync(dir)
      .filter(f => !f.startsWith('.') && f !== 'README.md')
      .sort((a, b) => a.localeCompare(b));
    for (const file of files) {
      const full = path.join(dir, file);
      try {
        if (!fs.statSync(full).isFile()) continue;
        const sets = teams.parseTeam(dex, fs.readFileSync(full, 'utf8'));
        if (!sets.length) continue;
        entries.push({
          id: file,
          sets,
          speciesSet: new Set(sets.map(s => String(s.species ?? ''))),
        });
      } catch {
        continue;
      }
    }
  }

  poolCache.set(cacheKey, {signature, entries});
  return entries;
}

export function loadReferencePool(format: string, pools: string[]): PoolEntry[] {
  const cleanFormat = toID(format);
  let dex: ModdedDex | undefined;
  const getDex = () => (dex ??= teams.getDex(cleanFormat));

  if (pools.length === 1) {
    return loadReferencePoolDir(cleanFormat, path.resolve(pools[0]), getDex);
  }
  const entries: PoolEntry[] = [];
  for (const dir of pools) {
    for (const entry of loadReferencePoolDir(cleanFormat, path.resolve(dir), getDex)) {
      entries.push(entry);
    }
  }
  return entries;
}

export function splitSubmittedTeams(raw: string | string[]): string[] {
  if (Array.isArray(raw)) {
    return raw.map(t => String(t ?? '').trim()).filter(Boolean);
  }
  const trimmed = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!trimmed) return [];

  // 1. Standard Pokémon Showdown Teambuilder backup format: === [format] name ===
  if (/^===.*===\s*$/m.test(trimmed)) {
    return trimmed
      .split(/^===.*===\s*$/m)
      .map(chunk => chunk.trim())
      .filter(Boolean);
  }

  // 2. Packed teams: one team per line containing ']' and '|'
  const lines = trimmed.split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length > 1 && lines.some(l => l.includes(']') && l.includes('|'))) {
    return lines;
  }

  // 3. Plain Showdown pastes without === headers: group every 6 Pokémon blocks
  const blocks = trimmed.split(/\n\s*\n+/).map(b => b.trim()).filter(Boolean);
  if (blocks.length > 6 && blocks.length % 6 === 0) {
    const grouped: string[] = [];
    for (let i = 0; i < blocks.length; i += 6) {
      grouped.push(blocks.slice(i, i + 6).join('\n\n'));
    }
    return grouped;
  }

  return [trimmed];
}

function validateAndCanonicalizeSingleTeam(
  dex: ModdedDex,
  validator: sim.TeamValidator,
  rawTeam: string,
  teamIndex: number,
  options?: {requireFullMoveset?: boolean; defaultLevel?: number}
): {canonicalPacked: string; uniquenessSets: Partial<PokemonSet>[]; speciesSet: Set<string>} {
  const label = `Team #${teamIndex + 1}`;
  const imported = Team.import(rawTeam.trim(), dex);
  const rawSets = (imported?.team ?? []).filter(s => s && (s.species || s.name));

  // VGC formats on Showdown allow 4-6 Pokémon per team (`minTeamSize = 4`), whereas Arena
  // pools require full 6-Pokémon teams both by tournament rule and because `teamDistance` in
  // `[0, 6]` sums species contributions over all 6 slots.
  if (rawSets.length !== 6) {
    throw new Error(`${label} must contain 6 Pokémon (found ${rawSets.length}).`);
  }

  // `TeamValidator.validateTeam` normalizes sets in place (clamping over-50 levels to 50 in
  // VGC/Champions, correcting spoofed single-option abilities like Wonder Guard on Terapagos, and
  // clearing illegal fields) while checking learnsets, banlists, Species/Item Clauses, and Stat
  // Point caps. Retain `validatedSets` so downstream canonicalization packs the normalized sets!
  const validatedSets = structuredClone(rawSets) as sim.PokemonSet[];
  const problems = validator.validateTeam(validatedSets);
  if (problems?.length) {
    throw new Error(`${label} is illegal in ${validator.format.name}: ${problems.join('; ')}`);
  }

  // Prevent move-deletion gaming of `dMoves` on competitor-submitted `pools` rosters by requiring
  // 4 distinct moves unless the species has fewer than 4 legal moves in the format (e.g. Ditto).
  if (options?.requireFullMoveset) {
    for (const s of validatedSets) {
      const distinctMoves = new Set((s.moves ?? []).map(m => toID(m)).filter(Boolean));
      if (distinctMoves.size < 4) {
        const required = simOps.maxLegalMovesForSpecies(validator, s);
        if (distinctMoves.size < required) {
          const spName = dex.species.get(s.species || s.name || '').name || 'Pokémon';
          throw new Error(
            `${label}: ${spName} must have ${required} moves (found ${distinctMoves.size}).`
          );
        }
      }
    }
  }

  // `@pkmn/sets` `Team.canonicalize` sorts all 6 team slots and 4 move slots into a deterministic
  // canonical order for packed storage (neutralizing Team Preview slot-order watermarking) and
  // preserves explicit under-leveled sets (`s.level = s.level || (champions ? 50 : 100)`), `shiny`,
  // `gender`, and non-`battleOnly` visual/cosmetic formes (e.g. Gastrodon-East,
  // Sinistcha-Masterpiece, Maushold-Four) for legality and battle mechanics. For 1-NN uniqueness
  // checking and cross-competitor pool ownership deduplication, `canonSpecies` collapses cosmetic
  // and ability-identical formes to their base species ID.
  const canonicalSets = Team.canonicalize(validatedSets, dex);
  const canonicalPacked = new Team(canonicalSets, dex).pack();
  const entry = toUniquenessEntry(dex, canonicalSets, label, options?.defaultLevel);

  return {
    canonicalPacked,
    uniquenessSets: entry.sets,
    speciesSet: entry.speciesSet,
  };
}

function toUniquenessEntry(
  dex: ModdedDex,
  sets: Partial<PokemonSet>[],
  id: string,
  defaultLevel?: number
): PoolEntry {
  const uniquenessSets = structuredClone(sets);
  for (const s of uniquenessSets) {
    s.species = teams.canonSpecies(dex, s.species);
    s.shiny = undefined;
    s.gender = undefined;
    if (defaultLevel === 50 && (s.level ?? 50) > 50) {
      s.level = 50;
    }
  }
  const speciesSet = new Set(uniquenessSets.map(s => String(s.species ?? '')));
  return {id, sets: uniquenessSets, speciesSet};
}

function minDistanceAgainstPool(
  dex: ModdedDex,
  candidate: {sets: Partial<PokemonSet>[]; speciesSet: Set<string>},
  pool: PoolEntry[],
  defaultLevel: number
): {minD: number; closestId: string} {
  let minD = Infinity;
  let closestId = '';

  for (const entry of pool) {
    // Lower bound: each species in `candidate` absent from `entry` contributes +1.0 to
    // `teamDistance`, allowing us to prune pairs that cannot beat the running `minD`.
    let unshared = 0;
    for (const sp of candidate.speciesSet) {
      if (!entry.speciesSet.has(sp)) unshared++;
    }
    if (unshared >= minD) continue;

    const d = teams.teamDistance(dex, candidate.sets, entry.sets, defaultLevel);
    if (d < minD) {
      minD = d;
      closestId = entry.id;
    }
  }

  return {minD, closestId};
}

export interface Options {
  format: string;
  pools: string[];
  teams: number;
}

export interface RejectedTeam {
  index: number;
  reason: string;
  closestId?: string;
  distance?: number;
}

export interface IncrementalValidationResult {
  allSaved: string[];
  newlySavedCount: number;
  requiredCount: number;
  remainingCount: number;
  rejections: RejectedTeam[];
  complete: boolean;
}

export function validateCompetitorTeamsIncremental(
  rawInput: string | string[],
  options: Options,
  existingSavedPacked: string[] = []
): IncrementalValidationResult {
  const requiredCount = options.teams;
  const threshold = teams.THRESHOLD;
  const format = toID(options.format);
  const dex = teams.getDex(format);
  const validator = getValidator(format);
  const defaultLevel = teams.defaultLevelForFormat(format);

  const refPool = loadReferencePool(format, options.pools);
  const workingPool: PoolEntry[] = [...refPool];
  const allSaved = [...existingSavedPacked];
  const preExistingSet = new Set(existingSavedPacked);
  const seenExistingInPaste = new Set<string>();

  for (let i = 0; i < existingSavedPacked.length; i++) {
    const sets = teams.parseTeam(dex, existingSavedPacked[i]);
    workingPool.push(toUniquenessEntry(dex, sets, `saved-team-${i + 1}`, defaultLevel));
  }

  const chunks = splitSubmittedTeams(rawInput);
  const maxChunks = Math.max(50, requiredCount * 2);
  const boundedChunks = chunks.length > maxChunks ? chunks.slice(0, maxChunks) : chunks;
  const rejections: RejectedTeam[] = [];
  let newlySavedCount = 0;

  for (let i = 0; i < boundedChunks.length; i++) {
    try {
      const {canonicalPacked, uniquenessSets, speciesSet} = validateAndCanonicalizeSingleTeam(
        dex,
        validator,
        boundedChunks[i],
        i,
        {requireFullMoveset: true, defaultLevel}
      );

      // Re-uploading a full .txt after replacing bad teams keeps already-saved distinct teams,
      // while a second duplicate copy within the same paste is still checked and rejected.
      if (preExistingSet.has(canonicalPacked) && !seenExistingInPaste.has(canonicalPacked)) {
        seenExistingInPaste.add(canonicalPacked);
        continue;
      }

      if (allSaved.length >= requiredCount) {
        rejections.push({
          index: i + 1,
          reason:
            `Team #${i + 1} skipped: ${requiredCount}/${requiredCount} distinct teams ` +
            'already saved.',
        });
        continue;
      }

      if (workingPool.length > 0) {
        const {minD, closestId} = minDistanceAgainstPool(
          dex,
          {sets: uniquenessSets, speciesSet},
          workingPool,
          defaultLevel
        );
        if (minD < threshold) {
          rejections.push({
            index: i + 1,
            reason:
              `Team #${i + 1} failed uniqueness check: distance=${minD.toFixed(3)} < ` +
              `${threshold.toFixed(2)} (closest=${closestId}).`,
            closestId,
            distance: minD,
          });
          continue;
        }
      }

      const nextSlot = allSaved.length + 1;
      workingPool.push({
        id: `submitted-team-${nextSlot}`,
        sets: uniquenessSets,
        speciesSet,
      });
      allSaved.push(canonicalPacked);
      newlySavedCount++;
    } catch (err: any) {
      rejections.push({
        index: i + 1,
        reason: err?.message || `Team #${i + 1} is invalid.`,
      });
    }
  }

  if (chunks.length > maxChunks) {
    rejections.push({
      index: maxChunks + 1,
      reason:
        `Teams #${maxChunks + 1}–#${chunks.length} skipped: ` +
        `paste at most ${maxChunks} teams per validation request.`,
    });
  }

  const remainingCount = Math.max(0, requiredCount - allSaved.length);
  return {
    allSaved,
    newlySavedCount,
    requiredCount,
    remainingCount,
    rejections,
    complete: remainingCount === 0 && allSaved.length === requiredCount,
  };
}

export function validateHarvestedTeams(rawInput: string | string[], formatId: string): string[] {
  const format = toID(formatId);
  const dex = teams.getDex(format);
  const validator = getValidator(format);
  const chunks = splitSubmittedTeams(rawInput);

  if (chunks.length < 2) {
    throw new Error(
      `Harvested ladder ${formatId} requires at least 2 valid teams (received ${chunks.length}).`
    );
  }

  const packedOut: string[] = [];
  const distinctSpeciesSets = new Set<string>();
  for (let i = 0; i < chunks.length; i++) {
    const {canonicalPacked, speciesSet} = validateAndCanonicalizeSingleTeam(
      dex,
      validator,
      chunks[i],
      i
    );
    packedOut.push(canonicalPacked);
    distinctSpeciesSets.add([...speciesSet].sort().join('|'));
  }

  if (distinctSpeciesSets.size < 2) {
    throw new Error(
      `Harvested ladder ${formatId} requires at least 2 non-mirror teams with distinct species.`
    );
  }

  return packedOut;
}

export async function validateHarvestedTeamsForVersion(
  rawInput: string | string[],
  formatId: string,
  version = SIM_VERSION
): Promise<string[]> {
  if (version === SIM_VERSION) {
    return validateHarvestedTeams(rawInput, formatId);
  }
  const format = toID(formatId);
  const dex = teams.getDex(format);
  const defaultLevel = teams.defaultLevelForFormat(format);
  const chunks = splitSubmittedTeams(rawInput);

  if (chunks.length < 2) {
    throw new Error(
      `Harvested ladder ${formatId} requires at least 2 valid teams (received ${chunks.length}).`
    );
  }

  const packedOut: string[] = [];
  const distinctSpeciesSets = new Set<string>();
  for (let i = 0; i < chunks.length; i++) {
    const label = `Team #${i + 1}`;
    const check = await validateTeam(formatId, chunks[i], version, {
      requireSixPokemon: true,
      canonicalize: true,
    });
    if (check.problems?.length || !check.packed) {
      const formatName = check.formatName || formatId;
      const details = check.problems?.join('; ') || 'Empty or unparseable team.';
      throw new Error(`${label} is illegal in ${formatName}: ${details}`);
    }
    const sets = teams.parseTeam(dex, check.packed);
    const entry = toUniquenessEntry(dex, sets, label, defaultLevel);
    packedOut.push(check.packed);
    distinctSpeciesSets.add([...entry.speciesSet].sort().join('|'));
  }

  if (distinctSpeciesSets.size < 2) {
    throw new Error(
      `Harvested ladder ${formatId} requires at least 2 non-mirror teams with distinct species.`
    );
  }

  return packedOut;
}

export async function validateCompetitorTeamsIncrementalForVersion(
  rawInput: string | string[],
  options: Options,
  existingSavedPacked: string[] = [],
  version = SIM_VERSION
): Promise<IncrementalValidationResult> {
  if (version === SIM_VERSION) {
    return validateCompetitorTeamsIncremental(rawInput, options, existingSavedPacked);
  }
  const requiredCount = options.teams;
  const threshold = teams.THRESHOLD;
  const format = toID(options.format);
  const dex = teams.getDex(format);
  const defaultLevel = teams.defaultLevelForFormat(format);

  const refPool = loadReferencePool(format, options.pools);
  const workingPool: PoolEntry[] = [...refPool];
  const allSaved = [...existingSavedPacked];
  const preExistingSet = new Set(existingSavedPacked);
  const seenExistingInPaste = new Set<string>();

  for (let i = 0; i < existingSavedPacked.length; i++) {
    const sets = teams.parseTeam(dex, existingSavedPacked[i]);
    workingPool.push(toUniquenessEntry(dex, sets, `saved-team-${i + 1}`, defaultLevel));
  }

  const chunks = splitSubmittedTeams(rawInput);
  const maxChunks = Math.max(50, requiredCount * 2);
  const boundedChunks = chunks.length > maxChunks ? chunks.slice(0, maxChunks) : chunks;
  const rejections: RejectedTeam[] = [];
  let newlySavedCount = 0;

  for (let i = 0; i < boundedChunks.length; i++) {
    const label = `Team #${i + 1}`;
    try {
      const check = await validateTeam(options.format, boundedChunks[i], version, {
        requireSixPokemon: true,
        requireFullMoveset: true,
        canonicalize: true,
      });
      if (check.problems?.length || !check.packed) {
        const formatName = check.formatName || options.format;
        const details = check.problems?.join('; ') || 'Empty or unparseable team.';
        throw new Error(`${label} is illegal in ${formatName}: ${details}`);
      }
      const canonicalPacked = check.packed;
      const canonicalSets = teams.parseTeam(dex, canonicalPacked);
      const entry = toUniquenessEntry(dex, canonicalSets, label, defaultLevel);

      if (preExistingSet.has(canonicalPacked) && !seenExistingInPaste.has(canonicalPacked)) {
        seenExistingInPaste.add(canonicalPacked);
        continue;
      }

      if (allSaved.length >= requiredCount) {
        rejections.push({
          index: i + 1,
          reason:
            `Team #${i + 1} skipped: ${requiredCount}/${requiredCount} distinct teams ` +
            'already saved.',
        });
        continue;
      }

      if (workingPool.length > 0) {
        const {minD, closestId} = minDistanceAgainstPool(
          dex,
          {sets: entry.sets, speciesSet: entry.speciesSet},
          workingPool,
          defaultLevel
        );
        if (minD < threshold) {
          rejections.push({
            index: i + 1,
            reason:
              `Team #${i + 1} failed uniqueness check: distance=${minD.toFixed(3)} < ` +
              `${threshold.toFixed(2)} (closest=${closestId}).`,
            closestId,
            distance: minD,
          });
          continue;
        }
      }

      const nextSlot = allSaved.length + 1;
      workingPool.push({
        id: `submitted-team-${nextSlot}`,
        sets: entry.sets,
        speciesSet: entry.speciesSet,
      });
      allSaved.push(canonicalPacked);
      newlySavedCount++;
    } catch (err: any) {
      rejections.push({
        index: i + 1,
        reason: err?.message || `Team #${i + 1} is invalid.`,
      });
    }
  }

  if (chunks.length > maxChunks) {
    rejections.push({
      index: maxChunks + 1,
      reason:
        `Teams #${maxChunks + 1}–#${chunks.length} skipped: ` +
        `paste at most ${maxChunks} teams per validation request.`,
    });
  }

  const remainingCount = Math.max(0, requiredCount - allSaved.length);
  return {
    allSaved,
    newlySavedCount,
    requiredCount,
    remainingCount,
    rejections,
    complete: remainingCount === 0 && allSaved.length === requiredCount,
  };
}

const PACKED_STAT_KEYS = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'] as const;

export interface ReplayServerPokemon {
  ident: string;
  details: string;
  condition: string;
  stats: {atk: number; def: number; spa: number; spd: number; spe: number};
  moves: string[];
  baseAbility: string;
  ability: string;
  item: string;
  teraType?: string;
  evs?: Partial<Record<'hp' | 'atk' | 'def' | 'spa' | 'spd' | 'spe', number>>;
  ivs?: Partial<Record<'hp' | 'atk' | 'def' | 'spa' | 'spd' | 'spe', number>>;
  nature?: string;
}

// Converts `.log.json` `p1team`/`p2team` (`PokemonSet[]`) into `@pkmn/sim` `ServerPokemon` entries
// matching live `side.getRequestData().pokemon`, computing exact Gen 1–9 / Champions stats and
// preserving `evs`/`ivs`/`nature` so the viewer can recompute stats across forme changes.
export function buildReplayServerPokemon(
  side: 'p1' | 'p2',
  rawTeam: readonly unknown[],
  format = 'gen9'
): ReplayServerPokemon[] {
  if (!Array.isArray(rawTeam) || rawTeam.length === 0) return [];
  const dex = teams.getDex(format || 'gen9');
  const isChamp = Boolean((dex as {modid?: string}).modid?.startsWith('champions'));
  const defaultLevel = teams.defaultLevelForFormat(format || 'gen9');
  const defaultIv = dex.gen < 3 ? 30 : 31;
  const defaultEv = dex.gen < 3 ? 252 : 0;
  const out: ReplayServerPokemon[] = [];

  for (const raw of rawTeam) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const set = raw as Partial<PokemonSet> & {
      teraType?: string;
      hpType?: string;
      adjustLevel?: number;
    };
    const speciesInput = set.species || set.name;
    if (!speciesInput) continue;
    const sp = dex.species.get(speciesInput);
    if (!sp.exists) continue;

    const rawLevel = Number(set.adjustLevel || set.level || defaultLevel);
    const level = Number.isFinite(rawLevel) && rawLevel > 0 ? Math.floor(rawLevel) : defaultLevel;
    const nature = dex.gen >= 3 && set.nature ? dex.natures.get(set.nature) : undefined;
    const rawName = !set.name || set.name === set.species ? sp.baseSpecies : set.name;
    const ident = `${side}: ${rawName.slice(0, 20)}`;
    const gender = dex.gen >= 2
      ? (set.gender === 'M' || set.gender === 'F'
        ? set.gender
        : (sp.gender === 'M' || sp.gender === 'F' ? sp.gender : ''))
      : '';
    const details =
      `${sp.name}${level !== 100 ? `, L${level}` : ''}` +
      `${gender ? `, ${gender}` : ''}${set.shiny ? ', shiny' : ''}`;

    const ivFor = (st: (typeof PACKED_STAT_KEYS)[number]) =>
      isChamp ? 31 : (set.ivs?.[st] ?? defaultIv);
    const evFor = (st: (typeof PACKED_STAT_KEYS)[number]) =>
      set.evs?.[st] ?? defaultEv;

    const computedHp = teams.calcStat(
      dex.gen, 'hp', sp.baseStats.hp, ivFor('hp'), evFor('hp'), level, undefined, isChamp
    );
    const maxhp = (sp as {maxHP?: number}).maxHP || computedHp;
    const stats = {
      atk: teams.calcStat(
        dex.gen, 'atk', sp.baseStats.atk, ivFor('atk'), evFor('atk'), level, nature, isChamp
      ),
      def: teams.calcStat(
        dex.gen, 'def', sp.baseStats.def, ivFor('def'), evFor('def'), level, nature, isChamp
      ),
      spa: teams.calcStat(
        dex.gen, 'spa', sp.baseStats.spa, ivFor('spa'), evFor('spa'), level, nature, isChamp
      ),
      spd: teams.calcStat(
        dex.gen, 'spd', sp.baseStats.spd, ivFor('spd'), evFor('spd'), level, nature, isChamp
      ),
      spe: teams.calcStat(
        dex.gen, 'spe', sp.baseStats.spe, ivFor('spe'), evFor('spe'), level, nature, isChamp
      ),
    };

    const moves = Array.isArray(set.moves)
      ? set.moves.filter((m): m is string => typeof m === 'string' && m.length > 0).map(m => {
        const id = toID(m);
        if (id === 'hiddenpower') {
          const hpType = set.hpType || (dex.gen >= 2 && dex.gen <= 7
            ? dex.getHiddenPower({
              hp: ivFor('hp'),
              atk: ivFor('atk'),
              def: ivFor('def'),
              spa: ivFor('spa'),
              spd: ivFor('spd'),
              spe: ivFor('spe'),
            }).type
            : '');
          if (hpType) return `hiddenpower${toID(hpType)}`;
        }
        return id;
      })
      : [];
    const ability = dex.gen >= 3 && set.ability ? toID(set.ability) : '';
    const item = dex.gen >= 2 && set.item ? toID(set.item) : '';
    const teraType = dex.gen === 9 && !isChamp && set.teraType ? set.teraType : undefined;

    out.push({
      ident,
      details,
      condition: `${maxhp}/${maxhp}`,
      stats,
      moves,
      baseAbility: ability,
      ability,
      item,
      ...(teraType ? {teraType} : {}),
      evs: set.evs ?? {},
      ...(set.ivs ? {ivs: set.ivs} : {}),
      ...(nature?.exists ? {nature: nature.name} : {}),
    });
  }

  return out;
}

export function humanizePackedTeam(packed: string, format = 'gen9'): string {
  if (!packed.trim()) return packed;
  const dex = teams.getDex(format);
  try {
    const parsed = packed.includes('|') ? Team.unpack(packed, dex) : Team.import(packed, dex);
    if (!parsed || parsed.team.length === 0) return packed;
    return parsed.team
      .filter(s => Boolean(s.species || s.name))
      .map(s => {
        const species = (s.species || s.name)!;
        const nick = s.name && s.name !== species ? s.name : '';
        const item = s.item ? (dex.items.get(s.item).name || s.item) : '';
        const ability = s.ability ? (dex.abilities.get(s.ability).name || s.ability) : '';
        const moves = (s.moves ?? [])
          .filter(Boolean)
          .map(m => dex.moves.get(m).name || m)
          .join(',');
        const sEvs = s.evs;
        const sIvs = s.ivs;
        const evs = sEvs
          ? PACKED_STAT_KEYS.map(k => (sEvs[k] ? String(sEvs[k]) : '')).join(',')
          : '';
        const ivs = sIvs
          ? PACKED_STAT_KEYS.map(k => (
            sIvs[k] !== undefined && sIvs[k] !== 31 ? String(sIvs[k]) : ''
          )).join(',')
          : '';
        const teraType = (s as {teraType?: string}).teraType;
        const extra = teraType ? `,,,,,${teraType}` : '';
        return [
          nick,
          species,
          item,
          ability,
          moves,
          s.nature ?? '',
          evs.replace(/,+$/, '') ? evs : '',
          s.gender ?? '',
          ivs.replace(/,+$/, '') ? ivs : '',
          s.shiny ? 'S' : '',
          s.level !== undefined && s.level > 0 ? String(s.level) : '',
          extra,
        ].join('|');
      })
      .join(']');
  } catch {
    return packed;
  }
}
