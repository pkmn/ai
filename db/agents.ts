import * as fs from 'fs';
import {DatabaseSync} from 'node:sqlite';
import * as path from 'path';

import * as yaml from 'yaml';

import * as smogon from '../server/smogon';
import {Project} from '../static/projects';
import * as util from '../static/util';

import * as agentLadders from './agent-ladders';
import * as developers from './developers';
import {recomputeLadderRatings} from './ladder-entries';
import * as entryEvents from './ladder-entry-events';
import * as ladders from './ladders';
import {snapshotBucketAt} from './rating-snapshots';

import {TransactionRunner} from './index';

export type AgentStatus = 'pending' | 'qualified' | 'disabled';
export type CooldownRefundTarget = ladders.LadderSlot | 'smoke';

export const PROJECTS_FILE = process.env.MOCK === '1'
  ? util.root('.mock', 'static', 'projects.yml')
  : util.root('static', 'projects.yml');
export const AVATARS_DIR = process.env.MOCK === '1'
  ? util.root('.mock', 'static', 'avatars')
  : util.root('static', 'avatars');

export interface AgentRow {
  id: number;
  slug: string;
  name: string;
  logo?: string;
  status: AgentStatus;
  cooldownRefundedAt?: number;
  unlimitedSmokeTests: boolean;
  updatedAt: number;
}

export interface RawProjectOwner {
  github: string;
  rawSmogon: string | number;
  smogonId?: number;
  smogonUsername?: string;
}

export interface ParsedArenaProject<Owner = RawProjectOwner> {
  slug: string;
  name: string;
  logo?: string;
  owners: Owner[];
}

export interface SyncProjectsOptions {
  avatarsDir?: string;
  smogonToken?: string;
  lookupSmogon?: (raw: string | number, token?: string) => Promise<smogon.User>;
  refreshSmogonNames?: boolean;
  now?: number;
}

interface RawAgentRow {
  id: number;
  slug: string;
  name: string;
  logo: string | null;
  status: AgentStatus;
  cooldown_refunded_at: number | null;
  unlimited_smoke_tests: number;
  updated_at: number;
}

function mapAgentRow(raw: RawAgentRow): AgentRow {
  return {
    id: raw.id,
    slug: raw.slug,
    name: raw.name,
    logo: raw.logo ?? undefined,
    status: raw.status,
    cooldownRefundedAt: raw.cooldown_refunded_at ?? undefined,
    unlimitedSmokeTests: raw.unlimited_smoke_tests === 1,
    updatedAt: raw.updated_at,
  };
}

export function extractProjectOwners(
  arena: NonNullable<Project['arena']>
): RawProjectOwner[] {
  const out: RawProjectOwner[] = [];
  const seen = new Set<string>();

  if (!arena.owners || typeof arena.owners !== 'object' || Array.isArray(arena.owners)) {
    return out;
  }
  for (const [ghRaw, smogonRaw] of Object.entries(arena.owners)) {
    const github = ghRaw.trim().toLowerCase();
    if (!github || smogonRaw === undefined || smogonRaw === null || smogonRaw === '') {
      throw new Error(`Invalid owner mapping "${ghRaw}: ${String(smogonRaw)}"`);
    }
    if (seen.has(github)) continue;
    seen.add(github);
    const parsed = smogon.parseIdentifier(smogonRaw);
    out.push({
      github,
      rawSmogon: smogonRaw,
      smogonId: parsed.id,
      smogonUsername: parsed.username,
    });
  }
  return out;
}

// Validates the one-project-per-human anti-circumvention rule across both GitHub handles and
// Smogon identities when parsing `arena:` blocks from `static/projects.yml`.
export function parseArenaProjects(
  projectsYaml: string,
  avatarsDir = AVATARS_DIR
): ParsedArenaProject[] {
  const entries = (yaml.parse(projectsYaml) ?? []) as Project[];
  if (!Array.isArray(entries)) {
    throw new Error('projects.yml must parse to a YAML array');
  }

  const seenSlugs = new Set<string>();
  const seenIds = new Map<string, string>();
  const githubOwner = new Map<string, string>();
  const smogonIdOwner = new Map<number, string>();
  const smogonNameOwner = new Map<string, string>();
  const parsed: ParsedArenaProject[] = [];

  for (const entry of entries) {
    if (!entry?.arena) continue;
    const rawName = entry.name?.trim();
    if (!rawName) {
      throw new Error('Arena project entry is missing required "name"');
    }
    const name = util.validateAgentName(rawName);
    const id = util.toID(name);
    const prevById = seenIds.get(id);
    if (prevById) {
      throw new Error(
        `Duplicate Pokémon Showdown ID "${id}" between "${prevById}" and "${name}"`
      );
    }
    seenIds.set(id, name);

    const slug = util.slugify(name).toLowerCase();
    if (!slug) {
      throw new Error(`Invalid arena project slug derived from "${name}"`);
    }
    if (seenSlugs.has(slug)) {
      throw new Error(`Duplicate arena project slug "${slug}" ("${name}")`);
    }
    seenSlugs.add(slug);

    // `owners` may be empty (`owners: {}`) when all human developers retire from a project or
    // transfer to another project while the project's existing versions remain active on ladders.
    const owners = extractProjectOwners(entry.arena);

    for (const owner of owners) {
      const prevGh = githubOwner.get(owner.github);
      if (prevGh) {
        throw new Error(
          `GitHub owner "${owner.github}" is assigned to both "${prevGh}" and "${name}"`
        );
      }
      githubOwner.set(owner.github, name);

      if (owner.smogonId !== undefined) {
        const prevId = smogonIdOwner.get(owner.smogonId);
        if (prevId) {
          throw new Error(
            `Smogon ID ${owner.smogonId} is assigned to both "${prevId}" and "${name}"`
          );
        }
        smogonIdOwner.set(owner.smogonId, name);
      } else if (owner.smogonUsername) {
        const key = owner.smogonUsername.toLowerCase();
        const prevName = smogonNameOwner.get(key);
        if (prevName) {
          throw new Error(
            `Smogon account "${owner.smogonUsername}" is assigned ` +
            `to both "${prevName}" and "${name}"`
          );
        }
        smogonNameOwner.set(key, name);
      }
    }

    const explicitLogo = typeof entry.arena.logo === 'string'
      ? entry.arena.logo.trim()
      : entry.arena.logo?.file?.trim();
    let logo: string | undefined;
    if (explicitLogo) {
      logo = explicitLogo;
    } else if (avatarsDir) {
      for (const ext of ['.webp', '.png']) {
        if (fs.existsSync(path.join(avatarsDir, `${slug}${ext}`))) {
          logo = `${slug}${ext}`;
          break;
        }
      }
    }

    parsed.push({
      slug,
      name,
      logo,
      owners,
    });
  }

  return parsed;
}

function validateUniqueSmogonIds(
  projects: Array<ParsedArenaProject<developers.ResolvedProjectOwner>>
) {
  const smogonIdOwner = new Map<number, string>();
  for (const proj of projects) {
    for (const owner of proj.owners) {
      const prev = smogonIdOwner.get(owner.smogonId);
      if (prev) {
        throw new Error(
          `Smogon ID ${owner.smogonId} ("${owner.smogonUsername}") ` +
          `is assigned to both "${prev}" and "${proj.name}"`
        );
      }
      smogonIdOwner.set(owner.smogonId, proj.name);
    }
  }
}

function applyResolvedProjects(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  projects: Array<ParsedArenaProject<developers.ResolvedProjectOwner>>,
  now: number
) {
  validateUniqueSmogonIds(projects);

  const upsertAgent = db.prepare(`
    INSERT INTO agents (slug, name, logo, status, updated_at)
    VALUES (?, ?, ?, 'pending', ?)
    ON CONFLICT(slug) DO UPDATE SET
      name = excluded.name,
      logo = excluded.logo,
      status = CASE
        WHEN EXISTS (SELECT 1 FROM agent_ladders WHERE agent_id = agents.id) THEN 'qualified'
        ELSE 'pending'
      END,
      updated_at = excluded.updated_at
  `);
  const selectAgentId = db.prepare('SELECT id FROM agents WHERE slug = ?');
  const selectAllAgents = db.prepare('SELECT id, slug FROM agents');
  const disableAgent = db.prepare(
    "UPDATE agents SET status = 'disabled', unlimited_smoke_tests = 0, updated_at = ? WHERE id = ?"
  );

  inTransaction(() => {
    const activeSlugs = new Set<string>();
    const activeGitHubs = new Set<string>();
    const activeSmogonIds = new Set<number>();

    for (const proj of projects) {
      activeSlugs.add(proj.slug);
      for (const owner of proj.owners) {
        activeGitHubs.add(owner.github.toLowerCase());
        activeSmogonIds.add(owner.smogonId);
      }
    }

    developers.pruneInactiveDevelopers(db, activeGitHubs, activeSmogonIds);

    for (const proj of projects) {
      upsertAgent.run(proj.slug, proj.name, proj.logo ?? null, now);
      const agent = selectAgentId.get(proj.slug) as {id: number};
      developers.upsertProjectDevelopers(db, agent.id, proj.owners, now);
    }

    // Projects removed from `arena:` in projects.yml are marked 'disabled' rather than deleted so
    // their historical versions and matches remain intact in the rating graph. Both disabled
    // projects and projects with banned Smogon owners have their active ladder entries retired and
    // scheduled tournament entries withdrawn so they cannot hold ranks or play new matches.
    const suspendedAgentIds = new Set<number>();
    const allAgents = selectAllAgents.all() as Array<{id: number; slug: string}>;
    for (const agent of allAgents) {
      if (!activeSlugs.has(agent.slug)) {
        disableAgent.run(now, agent.id);
        developers.deleteDevelopersForAgent(db, agent.id);
        agentLadders.deleteAgentLadders(db, agent.id);
        suspendedAgentIds.add(agent.id);
      }
    }

    const badSmogonRows = db.prepare(
      "SELECT DISTINCT agent_id FROM developers WHERE smogon_standing = 'bad'"
    ).all() as Array<{agent_id: number}>;
    for (const row of badSmogonRows) {
      suspendedAgentIds.add(row.agent_id);
    }

    if (suspendedAgentIds.size > 0) {
      const affectedLadders = new Set<string>();
      const selectActiveEntries = db.prepare(`
        SELECT le.ladder_id, le.version_id, le.matchmaking_weight
        FROM ladder_entries le
        JOIN agent_versions av ON av.id = le.version_id
        WHERE av.agent_id = ? AND le.role IN ('champion', 'challenger')
      `);
      const retireAgentEntries = db.prepare(`
        UPDATE ladder_entries
        SET role = 'retired',
            retired_at = ?,
            rank_current = NULL,
            rank_min = NULL,
            rank_max = NULL,
            matchmaking_weight = NULL
        WHERE version_id IN (SELECT id FROM agent_versions WHERE agent_id = ?)
          AND role IN ('champion', 'challenger')
      `);
      const deleteScheduledEntrants = db.prepare(`
        DELETE FROM tournament_entrants
        WHERE agent_id = ?
          AND tournament_id IN (SELECT id FROM tournaments WHERE status = 'scheduled')
      `);

      for (const agentId of suspendedAgentIds) {
        deleteScheduledEntrants.run(agentId);
        const rows = selectActiveEntries.all(agentId) as Array<{
          ladder_id: string;
          version_id: number;
          matchmaking_weight: number | null;
        }>;
        retireAgentEntries.run(now, agentId);
        for (const r of rows) {
          if (r.matchmaking_weight !== null) ladders.resetLadderAgentWeightEpoch(db, r.ladder_id);
          affectedLadders.add(r.ladder_id);
          entryEvents.recordLadderEntryEvent(db, r.ladder_id, r.version_id, 'retired', now);
        }
        db.prepare(
          'UPDATE agent_versions SET auth_token_encoding = NULL WHERE agent_id = ?'
        ).run(agentId);
      }

      const bucketAt = snapshotBucketAt(now);
      for (const ladderId of affectedLadders) {
        const l = ladders.getLadder(db, ladderId);
        if (l && l.status !== 'archived') {
          recomputeLadderRatings(db, ladderId, now, undefined, bucketAt);
        }
      }
    }
  });
}

export function syncProjectsFromYaml(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  projectsYaml: string,
  avatarsDir = AVATARS_DIR,
  now = Math.floor(Date.now() / 1000)
) {
  const rawProjects = parseArenaProjects(projectsYaml, avatarsDir);
  const resolved: Array<ParsedArenaProject<developers.ResolvedProjectOwner>> = rawProjects.map(
    proj => ({
      slug: proj.slug,
      name: proj.name,
      logo: proj.logo,
      owners: proj.owners.map(owner => {
        const existing = developers.getDeveloperByGitHub(db, owner.github) ??
          (owner.smogonId !== undefined
            ? developers.getDeveloperBySmogonId(db, owner.smogonId)
            : undefined);
        if (owner.smogonId !== undefined) {
          const smogonUsername = owner.smogonUsername ??
            (existing?.smogonId === owner.smogonId ? existing.smogonUsername : undefined) ??
            String(owner.smogonId);
          return {github: owner.github, smogonId: owner.smogonId, smogonUsername};
        }

        if (existing) {
          return {
            github: owner.github,
            smogonId: existing.smogonId,
            smogonUsername: existing.smogonUsername,
          };
        }

        throw new Error(
          `Smogon account "${String(owner.rawSmogon)}" for GitHub owner "${owner.github}" ` +
          'has no numerical ID; pass <name>.<id> / <id> or use syncProjectsWithSmogon()'
        );
      }),
    })
  );

  applyResolvedProjects(db, inTransaction, resolved, now);
}

export function syncProjects(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  file = PROJECTS_FILE,
  avatarsDir = AVATARS_DIR,
  now = Math.floor(Date.now() / 1000)
) {
  if (!fs.existsSync(file)) return;
  syncProjectsFromYaml(db, inTransaction, fs.readFileSync(file, 'utf8'), avatarsDir, now);
}

// Syncs `projects.yml` with live Smogon XenForo profile verification. Once a developer's numerical
// `smogon_id` is stored in SQLite, subsequent syncs query by that immutable ID rather than the
// string in `projects.yml` so Smogon username changes never break ownership verification.
export async function syncProjectsFromYamlWithSmogon(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  projectsYaml: string,
  options: SyncProjectsOptions = {}
) {
  const avatarsDir = options.avatarsDir ?? AVATARS_DIR;
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const smogonToken = options.smogonToken ?? process.env.SMOGON_TOKEN;
  const lookup = options.lookupSmogon ?? smogon.lookupUser;
  const refreshNames = options.refreshSmogonNames ?? Boolean(smogonToken || options.lookupSmogon);

  const rawProjects = parseArenaProjects(projectsYaml, avatarsDir);
  const resolved: Array<ParsedArenaProject<developers.ResolvedProjectOwner>> = [];
  const bannedDescriptions: string[] = [];
  const lookupErrors: string[] = [];
  let unreachable = false;

  const recordLookupError = (err: unknown) => {
    if (util.isConnectivityError(err)) unreachable = true;
    lookupErrors.push(err instanceof Error ? err.message : String(err));
  };

  for (const proj of rawProjects) {
    const owners: developers.ResolvedProjectOwner[] = [];
    for (const owner of proj.owners) {
      const existing = developers.getDeveloperByGitHub(db, owner.github) ??
        (owner.smogonId !== undefined
          ? developers.getDeveloperBySmogonId(db, owner.smogonId)
          : undefined);

      if (owner.smogonId !== undefined) {
        if (!unreachable && refreshNames && (smogonToken || options.lookupSmogon)) {
          try {
            const profile = await lookup(owner.smogonId, smogonToken);
            if (profile.banned) {
              bannedDescriptions.push(`"${profile.username}" (${profile.id})`);
            }
            owners.push({
              github: owner.github,
              smogonId: profile.id,
              smogonUsername: profile.username,
              smogonStanding: profile.banned ? 'bad' : 'good',
            });
          } catch (err) {
            recordLookupError(err);
            const smogonUsername = owner.smogonUsername ??
              (existing?.smogonId === owner.smogonId ? existing.smogonUsername : undefined) ??
              String(owner.smogonId);
            owners.push({github: owner.github, smogonId: owner.smogonId, smogonUsername});
          }
        } else {
          const smogonUsername = owner.smogonUsername ??
            (existing?.smogonId === owner.smogonId ? existing.smogonUsername : undefined) ??
            String(owner.smogonId);
          owners.push({github: owner.github, smogonId: owner.smogonId, smogonUsername});
        }
        continue;
      }

      if (existing && !unreachable && refreshNames && (smogonToken || options.lookupSmogon)) {
        try {
          const profile = await lookup(existing.smogonId, smogonToken);
          if (profile.banned) {
            bannedDescriptions.push(`"${profile.username}" (${profile.id})`);
          }
          owners.push({
            github: owner.github,
            smogonId: profile.id,
            smogonUsername: profile.username,
            smogonStanding: profile.banned ? 'bad' : 'good',
          });
        } catch (err) {
          recordLookupError(err);
          owners.push({
            github: owner.github,
            smogonId: existing.smogonId,
            smogonUsername: existing.smogonUsername,
          });
        }
        continue;
      }

      if (existing && (unreachable || (!smogonToken && !options.lookupSmogon))) {
        owners.push({
          github: owner.github,
          smogonId: existing.smogonId,
          smogonUsername: existing.smogonUsername,
        });
        continue;
      }

      if (unreachable) {
        lookupErrors.push(
          `Cannot resolve Smogon username "${String(owner.rawSmogon)}" while offline`
        );
        continue;
      }

      try {
        const profile = await lookup(owner.rawSmogon, smogonToken);
        if (profile.banned) {
          bannedDescriptions.push(`"${profile.username}" (${profile.id})`);
        }
        owners.push({
          github: owner.github,
          smogonId: profile.id,
          smogonUsername: profile.username,
          smogonStanding: profile.banned ? 'bad' : 'good',
        });
      } catch (err) {
        recordLookupError(err);
      }
    }

    resolved.push({
      slug: proj.slug,
      name: proj.name,
      logo: proj.logo,
      owners,
    });
  }

  applyResolvedProjects(db, inTransaction, resolved, now);
  if (bannedDescriptions.length > 0) {
    throw new Error(`Smogon account ${bannedDescriptions.join(', ')} is banned`);
  }
  if (lookupErrors.length > 0) {
    throw Object.assign(
      new Error(`Smogon lookup failed: ${lookupErrors.join('; ')}`),
      unreachable ? {connectivity: true} : {}
    );
  }
}

export async function syncProjectsWithSmogon(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  file = PROJECTS_FILE,
  options: SyncProjectsOptions = {}
) {
  if (!fs.existsSync(file)) return;
  await syncProjectsFromYamlWithSmogon(
    db,
    inTransaction,
    fs.readFileSync(file, 'utf8'),
    options
  );
}

export function getAgentBySlug(db: DatabaseSync, slug: string): AgentRow | undefined {
  const raw = db.prepare('SELECT * FROM agents WHERE slug = ?')
    .get(slug.toLowerCase()) as unknown as RawAgentRow | undefined;
  return raw ? mapAgentRow(raw) : undefined;
}

export function getAgentById(db: DatabaseSync, id: number): AgentRow | undefined {
  const raw = db.prepare('SELECT * FROM agents WHERE id = ?')
    .get(id) as unknown as RawAgentRow | undefined;
  return raw ? mapAgentRow(raw) : undefined;
}

export function getAllActiveAgents(db: DatabaseSync): AgentRow[] {
  const rows = db.prepare(`
    SELECT *
    FROM agents
    WHERE status != 'disabled'
    ORDER BY slug ASC
  `).all() as unknown as RawAgentRow[];
  return rows.map(mapAgentRow);
}

const AGENTS_ADMIN_ORDER = `
  ORDER BY
    CASE status
      WHEN 'qualified' THEN 0
      WHEN 'pending' THEN 1
      ELSE 2
    END ASC,
    slug ASC
`;

export function countAgents(db: DatabaseSync): number {
  const row = db.prepare('SELECT COUNT(*) AS count FROM agents').get() as {count: number};
  return row.count;
}

export function getAllAgents(db: DatabaseSync): AgentRow[] {
  const rows = db.prepare(`SELECT * FROM agents ${AGENTS_ADMIN_ORDER}`)
    .all() as unknown as RawAgentRow[];
  return rows.map(mapAgentRow);
}

export function getAgentsPage(
  db: DatabaseSync,
  limit: number,
  offset = 0
): {agents: AgentRow[]; total: number} {
  const total = countAgents(db);
  const rows = db.prepare(`SELECT * FROM agents ${AGENTS_ADMIN_ORDER} LIMIT ? OFFSET ?`)
    .all(limit, offset) as unknown as RawAgentRow[];
  return {agents: rows.map(mapAgentRow), total};
}

export function parseCooldownRefundTarget(raw: string): CooldownRefundTarget {
  const clean = raw.trim().toLowerCase();
  if (clean === 'smoke') return 'smoke';
  return agentLadders.normalizeLadderSlot(clean);
}

export function refundCooldown(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  agentSlug: string,
  now = Math.floor(Date.now() / 1000),
  target?: CooldownRefundTarget
): AgentRow {
  return inTransaction(() => {
    const agent = getAgentBySlug(db, agentSlug);
    if (!agent) throw new Error(`Agent "${agentSlug}" not found`);
    if (agent.status === 'disabled') {
      throw new Error(`Agent "${agent.slug}" is disabled`);
    }
    if (target === 'smoke') {
      db.prepare('UPDATE agents SET cooldown_refunded_at = ?, updated_at = ? WHERE id = ?')
        .run(now, now, agent.id);
    } else if (target !== undefined) {
      const slot = agentLadders.normalizeLadderSlot(target);
      if (!agentLadders.refundAgentLadderCooldown(db, agent.id, slot, now)) {
        throw new Error(`Agent "${agent.slug}" is not qualified for ladder slot "${slot}"`);
      }
      db.prepare('UPDATE agents SET updated_at = ? WHERE id = ?').run(now, agent.id);
    } else {
      db.prepare('UPDATE agents SET cooldown_refunded_at = ?, updated_at = ? WHERE id = ?')
        .run(now, now, agent.id);
      agentLadders.refundAllAgentLadderCooldowns(db, agent.id, now);
    }
    return getAgentById(db, agent.id)!;
  });
}

export function setUnlimitedSmokeTests(
  db: DatabaseSync,
  agentSlug: string,
  unlimited: boolean,
  now = Math.floor(Date.now() / 1000)
): AgentRow {
  const agent = getAgentBySlug(db, agentSlug);
  if (!agent) throw new Error(`Agent "${agentSlug}" not found`);
  if (agent.status === 'disabled') throw new Error(`Agent "${agent.slug}" is disabled`);
  db.prepare('UPDATE agents SET unlimited_smoke_tests = ?, updated_at = ? WHERE id = ?')
    .run(unlimited ? 1 : 0, now, agent.id);
  return getAgentById(db, agent.id)!;
}

export interface ReassignDeveloperResult {
  yaml: string;
  previousProject?: string;
  targetProject?: string;
}

// Surgically edits `arena.owners` inside `projects.yml` via `yaml.parseDocument` so inline comments
// (e.g. `# September 6`) and flow arrays (`[2011, 2011]`) across the catalog remain untouched.
// Removing the sole owner of Project A leaves `owners: {}` rather than deleting `arena:`, keeping
// Project A's existing versions active on ladders while blocking further code uploads to Project A.
export function reassignDeveloperInProjectsYaml(
  projectsYaml: string,
  githubLogin: string,
  targetSlug?: string,
  smogonSpec?: string | number
): ReassignDeveloperResult {
  const cleanLogin = githubLogin.trim();
  if (!cleanLogin) {
    throw new Error('GitHub login is required');
  }
  const loginLower = cleanLogin.toLowerCase();
  const doc = yaml.parseDocument(projectsYaml);
  if (!yaml.isSeq(doc.contents)) {
    throw new Error('projects.yml must parse to a YAML sequence');
  }

  let previousProject: string | undefined;
  let capturedSmogon: string | number | undefined;
  let preservedKey = cleanLogin;
  let targetMap: yaml.YAMLMap | undefined;
  let targetProject: string | undefined;
  const cleanTargetSlug = targetSlug ? util.slugify(targetSlug.trim()).toLowerCase() : undefined;

  for (const item of doc.contents.items) {
    if (!yaml.isMap(item)) continue;
    const arenaNode = item.get('arena', true);
    if (!yaml.isMap(arenaNode)) continue;

    const nameNode = item.get('name', true);
    const nameVal = yaml.isScalar(nameNode) ? (nameNode.value as unknown) : undefined;
    const name = typeof nameVal === 'string' ? nameVal.trim() : '';
    const slug = util.slugify(name).toLowerCase();

    if (cleanTargetSlug && slug === cleanTargetSlug) {
      targetMap = arenaNode;
      targetProject = name;
    }

    const ownersNode = arenaNode.get('owners', true);
    if (yaml.isMap(ownersNode)) {
      for (const pair of [...ownersNode.items]) {
        const keyStr = yaml.isScalar(pair.key) && typeof pair.key.value === 'string'
          ? pair.key.value
          : '';
        if (keyStr.trim().toLowerCase() === loginLower) {
          preservedKey = keyStr.trim();
          if (
            yaml.isScalar(pair.value) &&
            pair.value.value !== undefined &&
            pair.value.value !== null
          ) {
            capturedSmogon = pair.value.value as string | number;
          }
          previousProject = name;
          ownersNode.delete(pair.key);
          if (ownersNode.items.length === 0) {
            ownersNode.flow = true;
          }
        }
      }
    }
  }

  if (cleanTargetSlug) {
    if (!targetMap || !targetProject) {
      throw new Error(`Target Arena project "${targetSlug}" not found in projects.yml`);
    }
    const resolvedSmogon = smogonSpec ?? capturedSmogon;
    if (resolvedSmogon === undefined || String(resolvedSmogon).trim() === '') {
      throw new Error(
        `Smogon account is required when assigning new developer "${cleanLogin}" ` +
        '(pass --smogon <username.id|id|username>)'
      );
    }
    const existingOwners = targetMap.get('owners', true);
    let ownersMap: yaml.YAMLMap;
    if (yaml.isMap(existingOwners)) {
      ownersMap = existingOwners;
    } else {
      ownersMap = new yaml.YAMLMap();
      targetMap.set('owners', ownersMap);
    }
    ownersMap.flow = false;
    ownersMap.set(
      smogonSpec !== undefined ? cleanLogin : preservedKey,
      resolvedSmogon
    );
  } else if (!previousProject) {
    throw new Error(`Developer "${cleanLogin}" is not currently assigned to any Arena project`);
  }

  const outYaml = doc.toString();
  parseArenaProjects(outYaml, '');
  return {yaml: outYaml, previousProject, targetProject};
}
