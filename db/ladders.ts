import * as fs from 'fs';
import {DatabaseSync} from 'node:sqlite';
import * as path from 'path';

import * as yaml from 'yaml';

import * as ratings from '../server/ratings';
import {root} from '../static/util';

import * as config from './config';
import * as entryEvents from './ladder-entry-events';
import {countLadderTeams} from './ladder-teams';
import type {TransactionRunner} from './ops/tx';

export type LadderSlot = 'rby' | 'adv' | 'sv' | 'rand' | 'vgc';
export type TeamMode = 'harvested' | 'random' | 'pools';
export type LadderStatus = 'upcoming' | 'active' | 'settling' | 'archived';

export const LADDERS_FILE = process.env.MOCK === '1'
  ? root('.mock', 'ladders.yml')
  : root('config', 'ladders.yml');

export const SLOTS = new Set<LadderSlot>(['rby', 'adv', 'sv', 'rand', 'vgc']);
export const TEAM_MODES = new Set<TeamMode>(['harvested', 'random', 'pools']);
export const LADDER_STATUSES = new Set<LadderStatus>([
  'upcoming', 'active', 'settling', 'archived',
]);
function readInstalledSimVersion(): string {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(root('node_modules', '@pkmn', 'sim', 'package.json'), 'utf8')
    ) as {version?: string};
    if (pkg.version?.trim()) return pkg.version.trim();
  } catch {}
  return '0.11.0';
}

export const SIM_VERSION = readInstalledSimVersion();
const SIM_VERSION_RE = /^[A-Za-z0-9._-]+$/;

// `pools` ladders require >= 4 distinct active agents so every agent's submitted pool can be
// sampled with exact uniform probability `2 / N` while keeping `X_A + X_B <= 1` (`4 / N <= 1`).
export function minAgentsForTeamMode(team: TeamMode): number {
  return team === 'pools' ? 4 : 2;
}

export const SLOT_ORDER_SQL = `
  CASE slot
    WHEN 'rby' THEN 0
    WHEN 'adv' THEN 1
    WHEN 'sv' THEN 2
    WHEN 'rand' THEN 3
    WHEN 'vgc' THEN 4
    ELSE 5
  END
`;

// Canonical field order mirrors config/ladders.yml.
export interface LadderConfig {
  name: string;
  slot?: LadderSlot;
  format: string;
  version?: string;
  id: string;
  discord?: string;
  team: TeamMode;
  status?: LadderStatus;
  teams?: number;
  pools?: string[];
}

export interface LadderRow {
  id: string;
  slot: LadderSlot;
  name: string;
  format: string;
  version: string;
  team: TeamMode;
  min: number;
  teams?: number;
  discord?: string;
  status: LadderStatus;
  createdAt: number;
  archivedAt?: number;
  matchmakingWeight?: number;
  agentWeightEpoch: number;
}

export interface StagedLadderInput {
  id: string;
  name?: string;
  format?: string;
  version?: string;
  team?: TeamMode;
  teams?: number;
  discord?: string;
}

export interface RotateLadderInput {
  oldLadderId: string;
  archivedName: string;
  next?: StagedLadderInput;
  now?: number;
}

interface RawLadderRow {
  id: string;
  slot: LadderSlot;
  name: string;
  format: string;
  version: string;
  team: TeamMode;
  min: number;
  teams: number | null;
  discord: string | null;
  status: LadderStatus;
  created_at: number;
  archived_at: number | null;
  matchmaking_weight: number | null;
  agent_weight_epoch: number;
}

function mapLadderRow(raw: RawLadderRow): LadderRow {
  return {
    id: raw.id,
    slot: raw.slot,
    name: raw.name,
    format: raw.format,
    version: raw.version,
    team: raw.team,
    min: raw.min,
    teams: raw.teams ?? undefined,
    discord: raw.discord ?? undefined,
    status: raw.status,
    createdAt: raw.created_at,
    archivedAt: raw.archived_at ?? undefined,
    matchmakingWeight: raw.matchmaking_weight ?? undefined,
    agentWeightEpoch: raw.agent_weight_epoch ?? 0,
  };
}

// Formats a ladder's full display label as `<SLOT> (<Name>)` when `name` is a ruleset name
// (e.g. `slot: 'vgc', name: 'Reg M-C'` -> `'VGC (Reg M-C)'`), or `<SLOT>` / `name` as-is when
// `name` already equals or begins with the uppercase slot token.
export function formatLadderFullName(ladder: {slot: LadderSlot; name: string}): string {
  const slotUpper = ladder.slot.toUpperCase();
  const clean = ladder.name.trim();
  if (!clean || clean.toLowerCase() === ladder.slot) return slotUpper;
  const upper = clean.toUpperCase();
  if (upper.startsWith(`${slotUpper} `) || upper.startsWith(`${slotUpper}(`)) return clean;
  return `${slotUpper} (${clean})`;
}

function inferSlotFromFormat(format: string): LadderSlot | undefined {
  const f = format.toLowerCase();
  if (f.includes('vgc')) return 'vgc';
  if (f.includes('randombattle') && !f.includes('doubles')) return 'rand';
  if (f.startsWith('gen1ou')) return 'rby';
  if (f.startsWith('gen3ou')) return 'adv';
  if (f.startsWith('gen9ou')) return 'sv';
  return undefined;
}

// Infers the canonical URL slot ('rby' | 'adv' | 'sv' | 'rand' | 'vgc') from a ladder's display
// name ('VGC', 'VGC (Reg M-C)') or, when `name` is a bare ruleset name ('Reg M-C'), from `format`.
export function inferLadderSlot(name: string, format?: string): LadderSlot {
  const token = name.trim().split(/\s+/)[0]?.toLowerCase() as LadderSlot;
  if (SLOTS.has(token)) return token;
  if (format) {
    const fromFmt = inferSlotFromFormat(format);
    if (fromFmt) return fromFmt;
  }
  throw new Error(`Cannot infer valid ladder slot from name "${name}"`);
}

function resolveConfigSlot(entry: {slot?: LadderSlot; name: string; format: string}): LadderSlot {
  if (entry.slot !== undefined) {
    const s = String(entry.slot).trim().toLowerCase() as LadderSlot;
    if (!SLOTS.has(s)) {
      throw new Error(`Invalid ladder slot "${String(entry.slot)}" for "${entry.name}"`);
    }
    return s;
  }
  return inferLadderSlot(entry.name, entry.format);
}

export function parseLaddersYaml(laddersYaml: string): LadderConfig[] {
  const entries = (yaml.parse(laddersYaml) ?? []) as LadderConfig[];
  if (!Array.isArray(entries)) {
    throw new Error('ladders.yml must parse to a YAML array');
  }

  const seenIds = new Set<string>();
  const activeSlots = new Map<LadderSlot, string>();
  const liveSlots = new Map<LadderSlot, string>();

  for (const entry of entries) {
    const id = entry?.id?.trim();
    const name = entry?.name?.trim();
    const format = entry?.format?.trim();
    const team = entry?.team;
    const status = entry?.status ?? 'active';

    if (!id || !name || !format) {
      throw new Error(`Invalid ladder entry in ladders.yml: ${JSON.stringify(entry)}`);
    }
    const slot = resolveConfigSlot({slot: entry.slot, name, format});
    if (!TEAM_MODES.has(team)) {
      throw new Error(`Invalid team mode "${String(team)}" for "${id}"`);
    }
    if (!LADDER_STATUSES.has(status)) {
      throw new Error(`Invalid ladder status "${String(status)}" for "${id}"`);
    }
    if (team === 'pools') {
      if (!Number.isInteger(entry.teams) || entry.teams! < 1) {
        throw new Error(`pools ladder "${id}" must specify a positive teams count`);
      }
    } else if (entry.teams !== undefined) {
      throw new Error(`teams is only valid on pools ladders ("${id}")`);
    }
    if (
      entry.discord !== undefined &&
      (typeof entry.discord !== 'string' || !/^\d+$/.test(entry.discord.trim()))
    ) {
      throw new Error(`Invalid discord role "${String(entry.discord)}" for "${id}"`);
    }
    const version = entry.version === undefined ? SIM_VERSION : entry.version;
    if (typeof version !== 'string' || !SIM_VERSION_RE.test(version.trim())) {
      throw new Error(`Invalid version "${String(entry.version)}" for "${id}"`);
    }
    entry.version = version.trim();
    if (seenIds.has(id)) {
      throw new Error(`Duplicate ladder id "${id}" in ladders.yml`);
    }
    seenIds.add(id);

    // Slot invariant: transitions progress `upcoming -> active -> settling -> archived`.
    // Only an `upcoming` successor may coexist with a `settling` predecessor in the same slot;
    // at most one ladder in `('upcoming', 'active')` and at most one in `('active', 'settling')`.
    if (status === 'active' || status === 'upcoming') {
      const prev = activeSlots.get(slot);
      if (prev) {
        throw new Error(
          `Multiple current ladders configured for slot "${slot}": "${prev}" and "${id}"`
        );
      }
      activeSlots.set(slot, id);
    }
    if (status === 'active' || status === 'settling') {
      const prev = liveSlots.get(slot);
      if (prev) {
        throw new Error(
          `Multiple live ladders configured for slot "${slot}": "${prev}" and "${id}"`
        );
      }
      liveSlots.set(slot, id);
    }
  }

  return entries;
}

const ladderPoolsCache = new Map<string, {mtimeMs: number; pools: Map<string, string[]>}>();

export const POOLS_DIR =
  process.env.NODE_ENV === 'production' || fs.existsSync('/var/lib/pkmn')
    ? '/var/lib/pkmn/pools'
    : root('db', 'data', 'pools');

export function resolvePoolDir(entry: string, poolsDir = POOLS_DIR): string {
  if (entry.startsWith('vgc.bot/') || entry.startsWith('pkmn/teams/')) {
    return path.join(poolsDir, entry);
  }
  return root(entry);
}

export function vgcBotFormatForPoolDir(poolDir: string): string | undefined {
  const norm = poolDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const match = /(?:^|\/)vgc\.bot\/([^/]+)$/.exec(norm);
  return match?.[1];
}

export function loadActiveVgcBotFormats(file = LADDERS_FILE): string[] {
  if (!fs.existsSync(file)) return [];
  const entries = parseLaddersYaml(fs.readFileSync(file, 'utf8'));
  const formats = new Set<string>();
  for (const entry of entries) {
    if (entry.status !== 'upcoming' && entry.status !== 'active') continue;
    for (const p of entry.pools ?? []) {
      const fmt = vgcBotFormatForPoolDir(p);
      if (fmt) formats.add(fmt);
    }
  }
  return [...formats];
}

export function loadLadderPools(file = LADDERS_FILE, poolsDir = POOLS_DIR): Map<string, string[]> {
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return new Map();
  }
  const cacheKey = `${file}::${poolsDir}`;
  const hit = ladderPoolsCache.get(cacheKey);
  if (hit?.mtimeMs === mtimeMs) return hit.pools;
  const out = new Map<string, string[]>();
  const entries = parseLaddersYaml(fs.readFileSync(file, 'utf8'));
  for (const entry of entries) {
    if (Array.isArray(entry.pools) && entry.pools.length) {
      out.set(entry.id, entry.pools.map(p => resolvePoolDir(p, poolsDir)));
    }
  }
  ladderPoolsCache.set(cacheKey, {mtimeMs, pools: out});
  return out;
}

const STATUS_PROGRESSION: Record<LadderStatus, number> = {
  upcoming: 0,
  active: 1,
  settling: 2,
  archived: 3,
};

export function syncLaddersFromYaml(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  laddersYaml: string,
  now = Math.floor(Date.now() / 1000)
) {
  const configs = parseLaddersYaml(laddersYaml);
  const selectExisting = db.prepare('SELECT name, status, archived_at FROM ladders WHERE id = ?');
  const upsert = db.prepare(`
    INSERT INTO ladders (
      id, slot, name, format, version, team, min,
      teams, discord, status, created_at, archived_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      slot = excluded.slot,
      name = excluded.name,
      format = excluded.format,
      version = excluded.version,
      team = excluded.team,
      min = excluded.min,
      teams = excluded.teams,
      discord = excluded.discord,
      status = excluded.status,
      archived_at = excluded.archived_at
  `);

  inTransaction(() => {
    for (const cfg of configs) {
      const existing = selectExisting.get(cfg.id) as {
        name: string;
        status: LadderStatus;
        archived_at: number | null;
      } | undefined;
      let status: LadderStatus = cfg.status ?? 'active';
      // Lifecycle transitions (`upcoming -> active -> settling -> archived`) via `pkmn
      // ladder-status` or `pkmn rotate-ladder` take precedence in SQLite so a server restart
      // before `config/ladders.yml` is edited never regresses a rotated or activated season.
      if (existing && STATUS_PROGRESSION[existing.status] > STATUS_PROGRESSION[status]) {
        status = existing.status;
      }
      const slot = resolveConfigSlot({slot: cfg.slot, name: cfg.name, format: cfg.format});
      const cfgName = cfg.name.trim();
      const preserveRotatedTitle =
        existing &&
        (status === 'settling' || status === 'archived') &&
        cfgName.toLowerCase() === slot &&
        existing.name.trim().toLowerCase() !== slot;
      const name = preserveRotatedTitle ? existing.name : cfgName;
      const min = minAgentsForTeamMode(cfg.team);
      const teams = cfg.teams ?? null;
      const discord = cfg.discord?.trim() || null;
      const archivedAt = status === 'archived'
        ? (existing?.archived_at ?? now)
        : null;
      const version = (cfg.version ?? SIM_VERSION).trim();
      upsert.run(
        cfg.id,
        slot,
        name,
        cfg.format.trim(),
        version,
        cfg.team,
        min,
        teams,
        discord,
        status,
        now,
        archivedAt
      );
    }
  });
}

export function syncLadders(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  file = LADDERS_FILE,
  now = Math.floor(Date.now() / 1000)
) {
  if (!fs.existsSync(file)) return;
  syncLaddersFromYaml(db, inTransaction, fs.readFileSync(file, 'utf8'), now);
}

export function getLadders(db: DatabaseSync): LadderRow[] {
  const rows = db.prepare(
    `SELECT * FROM ladders ORDER BY ${SLOT_ORDER_SQL} ASC, created_at ASC, id ASC`
  ).all() as unknown as RawLadderRow[];
  return rows.map(mapLadderRow);
}

export function getCurrentLadders(db: DatabaseSync): LadderRow[] {
  const rows = db.prepare(
    `SELECT * FROM ladders
     WHERE status IN ('upcoming', 'active')
     ORDER BY ${SLOT_ORDER_SQL} ASC, created_at ASC, id ASC`
  ).all() as unknown as RawLadderRow[];
  return rows.map(mapLadderRow);
}

export function getActiveLadders(db: DatabaseSync): LadderRow[] {
  const rows = db.prepare(
    `SELECT * FROM ladders
     WHERE status = 'active'
     ORDER BY ${SLOT_ORDER_SQL} ASC, created_at ASC, id ASC`
  ).all() as unknown as RawLadderRow[];
  return rows.map(mapLadderRow);
}

export function getPlayableLadders(db: DatabaseSync): LadderRow[] {
  const rows = db.prepare(
    `SELECT * FROM ladders
     WHERE status IN ('active', 'settling')
     ORDER BY ${SLOT_ORDER_SQL} ASC, created_at ASC, id ASC`
  ).all() as unknown as RawLadderRow[];
  return rows.map(mapLadderRow);
}

export function getLadder(db: DatabaseSync, id: string): LadderRow | undefined {
  const raw = db.prepare('SELECT * FROM ladders WHERE id = ?')
    .get(id) as unknown as RawLadderRow | undefined;
  return raw ? mapLadderRow(raw) : undefined;
}

export function getActiveLadderBySlot(db: DatabaseSync, slot: LadderSlot): LadderRow | undefined {
  const raw = db.prepare("SELECT * FROM ladders WHERE slot = ? AND status = 'active'")
    .get(slot) as unknown as RawLadderRow | undefined;
  return raw ? mapLadderRow(raw) : undefined;
}

export function validateLadderActivation(db: DatabaseSync, ladder: LadderRow): void {
  if (ladder.team === 'harvested' && countLadderTeams(db, ladder.id) < 2) {
    throw new Error(
      `Cannot activate harvested ladder "${ladder.id}": harvested teams have not been uploaded yet.`
    );
  }

  const requiredMin = minAgentsForTeamMode(ladder.team);
  const activeCount = countDistinctActiveLadderAgents(db, ladder.id);
  if (activeCount < requiredMin) {
    throw new Error(
      `Cannot activate ladder "${ladder.id}": requires at least ${requiredMin} ` +
      `distinct active entries (found ${activeCount}).`
    );
  }

  const anchor = db.prepare(`
    SELECT 1
    FROM ladder_entries le
    JOIN agent_versions av ON av.id = le.version_id
    JOIN agents a ON a.id = av.agent_id
    WHERE le.ladder_id = ?
      AND le.is_anchor = 1
      AND le.role IN ('champion', 'challenger')
      AND av.smoke_status = 'passed'
      AND a.status != 'disabled'
    LIMIT 1
  `).get(ladder.id);
  if (!anchor) {
    throw new Error(
      `Cannot activate ladder "${ladder.id}": no active 1500-Elo anchor entry has been set.`
    );
  }
}

function finalizeArchivedLadderEntries(db: DatabaseSync, ladderId: string, now: number): void {
  const activeRows = db.prepare(`
    SELECT version_id
    FROM ladder_entries
    WHERE ladder_id = ? AND role IN ('champion', 'challenger')
  `).all(ladderId) as Array<{version_id: number}>;

  db.prepare(`
    UPDATE ladder_entries
    SET role = 'retired', retired_at = ?, matchmaking_weight = NULL
    WHERE ladder_id = ? AND role IN ('champion', 'challenger')
  `).run(now, ladderId);

  for (const r of activeRows) {
    entryEvents.recordLadderEntryEvent(db, ladderId, r.version_id, 'retired', now);
  }

  const prevRow = db.prepare(
    'SELECT MAX(completed_at) AS prev FROM matches WHERE ladder_id = ?'
  ).get(ladderId) as {prev: number | null} | undefined;
  const prevSec = prevRow?.prev ?? undefined;
  const rawElapsed = prevSec !== undefined ? Math.max(0, now - prevSec) : 0;
  const deltaSeconds = Math.min(3600, rawElapsed);
  const uncountedSeconds = rawElapsed - deltaSeconds;

  const openEntries = db.prepare(`
    SELECT
      version_id,
      top1_entered_at, top1_max_streak_seconds, top1_total_seconds,
      top10_entered_at, top10_max_streak_seconds, top10_total_seconds,
      top100_entered_at, top100_max_streak_seconds, top100_total_seconds
    FROM ladder_entries
    WHERE ladder_id = ?
      AND (top1_entered_at IS NOT NULL
        OR top10_entered_at IS NOT NULL
        OR top100_entered_at IS NOT NULL)
  `).all(ladderId) as Array<Record<string, unknown>>;

  const updateEntryClocks = db.prepare(`
    UPDATE ladder_entries
    SET top1_entered_at = NULL,
        top1_max_streak_seconds = ?,
        top1_total_seconds = ?,
        top10_entered_at = NULL,
        top10_max_streak_seconds = ?,
        top10_total_seconds = ?,
        top100_entered_at = NULL,
        top100_max_streak_seconds = ?,
        top100_total_seconds = ?
    WHERE ladder_id = ? AND version_id = ?
  `);

  const tick: ratings.ClockTick = {nowSeconds: now, deltaSeconds, uncountedSeconds};

  for (const r of openEntries) {
    const c1 = ratings.advanceTopKClock(
      {
        enteredAt: (r.top1_entered_at as number | null) ?? undefined,
        maxStreakSeconds: r.top1_max_streak_seconds as number,
        totalSeconds: r.top1_total_seconds as number,
      },
      false,
      tick
    );
    const c10 = ratings.advanceTopKClock(
      {
        enteredAt: (r.top10_entered_at as number | null) ?? undefined,
        maxStreakSeconds: r.top10_max_streak_seconds as number,
        totalSeconds: r.top10_total_seconds as number,
      },
      false,
      tick
    );
    const c100 = ratings.advanceTopKClock(
      {
        enteredAt: (r.top100_entered_at as number | null) ?? undefined,
        maxStreakSeconds: r.top100_max_streak_seconds as number,
        totalSeconds: r.top100_total_seconds as number,
      },
      false,
      tick
    );
    updateEntryClocks.run(
      c1.maxStreakSeconds,
      c1.totalSeconds,
      c10.maxStreakSeconds,
      c10.totalSeconds,
      c100.maxStreakSeconds,
      c100.totalSeconds,
      ladderId,
      r.version_id as number
    );
  }

  const openStats = db.prepare(`
    SELECT
      agent_id,
      top1_entered_at, top1_max_streak_seconds, top1_total_seconds,
      top10_entered_at, top10_max_streak_seconds, top10_total_seconds,
      top100_entered_at, top100_max_streak_seconds, top100_total_seconds
    FROM agent_ladder_stats
    WHERE ladder_id = ?
      AND (top1_entered_at IS NOT NULL
        OR top10_entered_at IS NOT NULL
        OR top100_entered_at IS NOT NULL)
  `).all(ladderId) as Array<Record<string, unknown>>;

  const updateStatClocks = db.prepare(`
    UPDATE agent_ladder_stats
    SET top1_entered_at = NULL,
        top1_max_streak_seconds = ?,
        top1_total_seconds = ?,
        top10_entered_at = NULL,
        top10_max_streak_seconds = ?,
        top10_total_seconds = ?,
        top100_entered_at = NULL,
        top100_max_streak_seconds = ?,
        top100_total_seconds = ?
    WHERE ladder_id = ? AND agent_id = ?
  `);

  for (const r of openStats) {
    const c1 = ratings.advanceTopKClock(
      {
        enteredAt: (r.top1_entered_at as number | null) ?? undefined,
        maxStreakSeconds: r.top1_max_streak_seconds as number,
        totalSeconds: r.top1_total_seconds as number,
      },
      false,
      tick
    );
    const c10 = ratings.advanceTopKClock(
      {
        enteredAt: (r.top10_entered_at as number | null) ?? undefined,
        maxStreakSeconds: r.top10_max_streak_seconds as number,
        totalSeconds: r.top10_total_seconds as number,
      },
      false,
      tick
    );
    const c100 = ratings.advanceTopKClock(
      {
        enteredAt: (r.top100_entered_at as number | null) ?? undefined,
        maxStreakSeconds: r.top100_max_streak_seconds as number,
        totalSeconds: r.top100_total_seconds as number,
      },
      false,
      tick
    );
    updateStatClocks.run(
      c1.maxStreakSeconds,
      c1.totalSeconds,
      c10.maxStreakSeconds,
      c10.totalSeconds,
      c100.maxStreakSeconds,
      c100.totalSeconds,
      ladderId,
      r.agent_id as number
    );
  }

  db.prepare(`
    UPDATE agent_versions
    SET auth_token_encoding = NULL
    WHERE auth_token_encoding IS NOT NULL
      AND smoke_status = 'passed'
      AND id IN (SELECT version_id FROM ladder_entries WHERE ladder_id = ?)
      AND NOT EXISTS (
        SELECT 1
        FROM ladder_entries le
        JOIN ladders l ON l.id = le.ladder_id
        WHERE le.version_id = agent_versions.id
          AND le.role IN ('champion', 'challenger')
          AND l.status IN ('upcoming', 'active', 'settling')
      )
  `).run(ladderId);
}

export function setLadderStatus(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  ladderId: string,
  status: LadderStatus,
  now = Math.floor(Date.now() / 1000)
): LadderRow {
  return inTransaction(() => {
    const ladder = getLadder(db, ladderId);
    if (!ladder) throw new Error(`Ladder "${ladderId}" not found`);

    if (STATUS_PROGRESSION[status] < STATUS_PROGRESSION[ladder.status]) {
      throw new Error(
        `Cannot transition ladder "${ladderId}" backwards from "${ladder.status}" to "${status}"`
      );
    }

    if (status === 'active' || status === 'upcoming') {
      const conflict = db.prepare(`
        SELECT id FROM ladders
        WHERE slot = ? AND id != ? AND status IN ('upcoming', 'active')
      `).get(ladder.slot, ladderId) as {id: string} | undefined;
      if (conflict) {
        throw new Error(`Slot "${ladder.slot}" already has current ladder "${conflict.id}"`);
      }
    }

    if (status === 'active' || status === 'settling') {
      const conflict = db.prepare(`
        SELECT id, status FROM ladders
        WHERE slot = ? AND id != ? AND status IN ('active', 'settling')
      `).get(ladder.slot, ladderId) as {id: string; status: LadderStatus} | undefined;
      if (conflict) {
        throw new Error(
          `Slot "${ladder.slot}" still has ${conflict.status} ladder "${conflict.id}"; ` +
          `archive it before moving "${ladderId}" to "${status}"`
        );
      }
    }

    if (status === 'active') {
      validateLadderActivation(db, ladder);
    }

    const archivedAt = status === 'archived' ? (ladder.archivedAt ?? now) : null;
    if (status === 'archived') {
      db.prepare(
        'UPDATE ladders SET status = ?, archived_at = ?, matchmaking_weight = NULL WHERE id = ?'
      ).run(status, archivedAt, ladderId);
      finalizeArchivedLadderEntries(db, ladderId, now);
      if (ladder.matchmakingWeight !== undefined) {
        const {total} = db.prepare('SELECT COUNT(*) AS total FROM matches').get() as {
          total: number;
        };
        config.setLadderWeightEpoch(db, total, now);
      }
    } else {
      db.prepare('UPDATE ladders SET status = ?, archived_at = ? WHERE id = ?')
        .run(status, archivedAt, ladderId);
    }

    return getLadder(db, ladderId)!;
  });
}

export function countDistinctActiveLadderAgents(db: DatabaseSync, ladderId: string): number {
  const ladder = getLadder(db, ladderId);
  if (!ladder) return 0;
  if (ladder.team === 'pools') {
    const row = db.prepare(`
      SELECT COUNT(DISTINCT av.agent_id) AS cnt
      FROM ladder_entries le
      JOIN agent_versions av ON av.id = le.version_id
      JOIN agents a ON a.id = av.agent_id
      WHERE le.ladder_id = ?
        AND le.role IN ('champion', 'challenger')
        AND av.smoke_status = 'passed'
        AND a.status != 'disabled'
        AND EXISTS (
          SELECT 1 FROM agent_ladder_teams alt
          WHERE alt.ladder_id = le.ladder_id
            AND alt.agent_id = av.agent_id
            AND alt.status = 'active'
        )
    `).get(ladderId) as {cnt: number};
    return row.cnt;
  }
  const row = db.prepare(`
    SELECT COUNT(DISTINCT av.agent_id) AS cnt
    FROM ladder_entries le
    JOIN agent_versions av ON av.id = le.version_id
    JOIN agents a ON a.id = av.agent_id
    WHERE le.ladder_id = ?
      AND le.role IN ('champion', 'challenger')
      AND av.smoke_status = 'passed'
      AND a.status != 'disabled'
  `).get(ladderId) as {cnt: number};
  return row.cnt;
}

export function isLadderSettled(db: DatabaseSync, ladder: LadderRow): boolean {
  if (ladder.status !== 'settling') return false;
  const provisional = db.prepare(`
    SELECT 1
    FROM ladder_entries le
    JOIN agent_versions av ON av.id = le.version_id
    JOIN agents a ON a.id = av.agent_id
    WHERE le.ladder_id = ?
      AND le.role IN ('champion', 'challenger')
      AND av.smoke_status = 'passed'
      AND a.status != 'disabled'
      AND le.ranked_at IS NULL
      AND le.se > ?
    LIMIT 1
  `).get(ladder.id, ratings.RANKED_MAX_SE);
  return provisional === undefined;
}

// Rotates a seasonal regulation (e.g. VGC Reg M-C -> Reg M-D) without losing historical matches or
// ratings: transitions the outgoing season to `'settling'` (never auto-archiving) so in-flight
// competitors finish reaching `SE <= 30` and tight races can play out until an admin explicitly
// archives the season.
export function rotateLadder(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  input: RotateLadderInput
): {oldLadder: LadderRow; newLadder?: LadderRow} {
  const now = input.now ?? Math.floor(Date.now() / 1000);
  return inTransaction(() => {
    const oldLadder = getLadder(db, input.oldLadderId);
    if (!oldLadder) {
      throw new Error(`Ladder "${input.oldLadderId}" not found`);
    }

    const nextOldStatus: LadderStatus = oldLadder.status === 'archived'
      ? 'archived'
      : 'settling';
    if (nextOldStatus === 'settling') {
      const conflict = db.prepare(`
        SELECT id, status FROM ladders
        WHERE slot = ? AND id != ? AND status IN ('active', 'settling')
      `).get(oldLadder.slot, oldLadder.id) as {id: string; status: LadderStatus} | undefined;
      if (conflict) {
        throw new Error(
          `Slot "${oldLadder.slot}" already has ${conflict.status} ladder "${conflict.id}"`
        );
      }
    }
    const archivedAt = nextOldStatus === 'archived' ? (oldLadder.archivedAt ?? now) : null;

    db.prepare(`
      UPDATE ladders
      SET name = ?, status = ?, archived_at = ?
      WHERE id = ?
    `).run(input.archivedName.trim(), nextOldStatus, archivedAt, oldLadder.id);

    if (nextOldStatus === 'archived') {
      finalizeArchivedLadderEntries(db, oldLadder.id, now);
    }

    let newLadder: LadderRow | undefined;
    if (input.next?.id) {
      const next = input.next;
      const newId = next.id.trim();
      const existingNew = getLadder(db, newId);
      if (existingNew) {
        if (existingNew.status === 'settling' || existingNew.status === 'archived') {
          throw new Error(
            `Cannot reuse ${existingNew.status} ladder "${newId}" as a new rotation target`
          );
        }
      } else {
        const slotConflict = db.prepare(`
          SELECT id FROM ladders
          WHERE slot = ? AND id != ? AND status IN ('upcoming', 'active')
        `).get(oldLadder.slot, oldLadder.id) as {id: string} | undefined;
        if (slotConflict) {
          throw new Error(
            `Slot "${oldLadder.slot}" already has current ladder "${slotConflict.id}"`
          );
        }
        const team = next.team ?? oldLadder.team;
        const min = minAgentsForTeamMode(team);
        const teams = next.teams !== undefined
          ? next.teams
          : (team === 'pools' ? (oldLadder.teams ?? 20) : undefined);
        const discord = next.discord !== undefined
          ? next.discord
          : oldLadder.discord;
        const name = next.name?.trim() || oldLadder.slot.toUpperCase();
        const format = next.format?.trim() || oldLadder.format;
        const version = next.version?.trim() || oldLadder.version;
        if (!SIM_VERSION_RE.test(version)) {
          throw new Error(`Invalid version "${version}" for "${newId}"`);
        }

        db.prepare(`
          INSERT INTO ladders (
            id, slot, name, format, version, team,
            min, teams, discord, status, created_at, archived_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'upcoming', ?, NULL)
        `).run(
          newId,
          oldLadder.slot,
          name,
          format,
          version,
          team,
          min,
          teams ?? null,
          discord ?? null,
          now
        );
      }
      newLadder = getLadder(db, newId)!;
    }

    return {oldLadder: getLadder(db, oldLadder.id)!, newLadder};
  });
}

export function getLadderWeights(db: DatabaseSync): Record<string, number> {
  const rows = db.prepare(`
    SELECT id, matchmaking_weight
    FROM ladders
    WHERE status IN ('active', 'settling')
      AND matchmaking_weight IS NOT NULL
    ORDER BY ${SLOT_ORDER_SQL} ASC, id ASC
  `).all() as Array<{id: string; matchmaking_weight: number}>;
  const out: Record<string, number> = {};
  for (const r of rows) out[r.id] = r.matchmaking_weight;
  return out;
}

export function setLadderWeights(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  patch: Readonly<Record<string, number | undefined>>,
  now = Math.floor(Date.now() / 1000)
): Record<string, number> {
  return inTransaction(() => {
    const entries = Object.entries(patch);
    const updateStmt = db.prepare('UPDATE ladders SET matchmaking_weight = ? WHERE id = ?');
    for (const [rawId, rawWeight] of entries) {
      const ladderId = rawId.trim();
      const ladder = getLadder(db, ladderId);
      if (!ladder) {
        throw Object.assign(new Error(`Ladder "${ladderId}" not found.`), {status: 404});
      }
      if (rawWeight !== undefined) {
        if (!Number.isInteger(rawWeight) || rawWeight < 0 || rawWeight > 100) {
          throw Object.assign(
            new Error(
              `Ladder weight for "${ladder.id}" must be an integer between 0 and 100 (or auto).`
            ),
            {status: 400}
          );
        }
        if (ladder.status !== 'active' && ladder.status !== 'settling') {
          throw Object.assign(
            new Error(
              `Only active or settling ladders can be weighted (ladder "${ladder.id}" is ` +
              `${ladder.status}).`
            ),
            {status: 400}
          );
        }
      }
      updateStmt.run(rawWeight ?? null, ladder.id);
    }

    const {total} = db.prepare(`
      SELECT COALESCE(SUM(matchmaking_weight), 0) AS total
      FROM ladders
      WHERE status IN ('active', 'settling')
        AND matchmaking_weight IS NOT NULL
    `).get() as {total: number};
    if (total > 100) {
      throw Object.assign(
        new Error(`Total ladder weights would be ${total}% (max 100%).`),
        {status: 400}
      );
    }

    if (entries.length > 0) {
      const {cnt} = db.prepare('SELECT COUNT(*) AS cnt FROM matches').get() as {cnt: number};
      config.setLadderWeightEpoch(db, cnt, now);
    }
    return getLadderWeights(db);
  });
}

export function clearLadderWeights(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  now = Math.floor(Date.now() / 1000)
): void {
  inTransaction(() => {
    db.prepare(
      'UPDATE ladders SET matchmaking_weight = NULL WHERE matchmaking_weight IS NOT NULL'
    ).run();
    const {cnt} = db.prepare('SELECT COUNT(*) AS cnt FROM matches').get() as {cnt: number};
    config.setLadderWeightEpoch(db, cnt, now);
  });
}

export function resetLadderAgentWeightEpoch(db: DatabaseSync, ladderId: string): void {
  const {cnt} = db.prepare(
    'SELECT COUNT(*) AS cnt FROM matches WHERE ladder_id = ?'
  ).get(ladderId) as {cnt: number};
  db.prepare('UPDATE ladders SET agent_weight_epoch = ? WHERE id = ?').run(cnt, ladderId);
}
