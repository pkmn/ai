import * as fs from 'fs';
import {DatabaseSync} from 'node:sqlite';
import * as path from 'path';

import {RatingResult} from '../server/ratings';
import {root} from '../static/util';

import * as stats from './agent-ladder-stats';
import * as teams from './agent-ladder-teams';
import * as agentLadders from './agent-ladders';
import * as versions from './agent-versions';
import * as agents from './agents';
import * as config from './config';
import * as developers from './developers';
import * as discordMembers from './discord-members';
import * as discordWatches from './discord-watches';
import * as eligibilityNotifications from './eligibility-notifications';
import * as entries from './ladder-entries';
import * as entryEvents from './ladder-entry-events';
import * as ladderTeams from './ladder-teams';
import * as ladders from './ladders';
import * as matches from './matches';
import * as agentOps from './ops/agents';
import * as ladderOps from './ops/ladders';
import * as tournamentOps from './ops/tournaments';
import type {TransactionRunner} from './ops/tx';
import * as pairs from './pair-aggregates';
import * as poolExposure from './pool-roster-exposure';
import * as psLadders from './ps-ladders';
import * as snapshots from './rating-snapshots';
import * as smokeDiagnostics from './smoke-diagnostics';
import * as surveyResponses from './survey-responses';
import * as entrants from './tournament-entrants';
import * as tournamentMatches from './tournament-matches';
import * as tournaments from './tournaments';

export type {TransactionRunner};

export interface Options {
  schemaDir?: string;
  migrationDir?: string;
  backupBeforeMigrate?: boolean;
  readOnly?: boolean;
  now?: number;
}

export interface AppliedMigration {
  version: string;
  appliedAt: number;
}

export type MigrationKind = 'additive' | 'destructive' | 'mixed';

export function stripSqlCommentsAndStrings(sql: string): string {
  let out = '';
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      i = sql.indexOf('\n', i + 2);
      if (i === -1) break;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) throw new Error('Unterminated /* comment in migration SQL');
      i = end + 1;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += quote === "'" ? "''" : ch;
      for (i++; i < sql.length; i++) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i++;
            continue;
          }
          break;
        }
        if (quote === '"') out += sql[i];
      }
      if (i >= sql.length) throw new Error(`Unterminated ${quote} literal in migration SQL`);
      if (quote === '"') out += '"';
      continue;
    }
    out += ch;
  }
  return out;
}

const ADDITIVE_STATEMENT_RE = new RegExp(
  '^(?:CREATE\\s+(?:(?:UNIQUE\\s+)?INDEX|TABLE|TRIGGER|VIEW)\\b|' +
  'ALTER\\s+TABLE\\s+\\S+\\s+ADD\\b|INSERT\\b)',
  'i'
);
const DESTRUCTIVE_STATEMENT_RE = new RegExp(
  '^(?:DROP\\s+(?:INDEX|TABLE|TRIGGER|VIEW)\\b|' +
  'ALTER\\s+TABLE\\s+\\S+\\s+(?:DROP|RENAME)\\b|DELETE\\b|UPDATE\\b)',
  'i'
);
const RENAME_STAGING_RE =
  /^ALTER\s+TABLE\s+"?([A-Za-z0-9_]+)"?\s+RENAME\s+TO\s+"?([A-Za-z0-9_]+)"?$/i;

export function classifyMigrationSql(sql: string): MigrationKind {
  const statements = stripSqlCommentsAndStrings(sql)
    .split(';')
    .map(stmt => stmt.trim().replace(/\s+/g, ' '))
    .filter(stmt => stmt.length > 0 && !/^PRAGMA\b/i.test(stmt));
  if (statements.length === 0) {
    throw new Error('Migration SQL contains no executable statements');
  }

  // Recognize SQLite's standard 4-step table rebuild (`CREATE TABLE x_new`, `INSERT INTO x_new`,
  // `DROP TABLE x`, `ALTER TABLE x_new RENAME TO x`, plus recreated indexes on `x`) so
  // staging-table creation/copy and index recreation are treated as part of the destructive
  // rebuild rather than a mixed additive+destructive migration.
  const stagingTables = new Set<string>();
  const rebuiltTargets = new Set<string>();
  for (const stmt of statements) {
    const m = RENAME_STAGING_RE.exec(stmt);
    if (m) {
      stagingTables.add(m[1].toLowerCase());
      rebuiltTargets.add(m[2].toLowerCase());
    }
  }

  let hasAdditive = false;
  let hasDestructive = false;
  for (const stmt of statements) {
    const createMatch = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([A-Za-z0-9_]+)"?\b/i.exec(
      stmt
    );
    const insertMatch = /^INSERT\s+(?:OR\s+\S+\s+)?INTO\s+"?([A-Za-z0-9_]+)"?\b/i.exec(stmt);
    const createIndexMatch = new RegExp(
      '^CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?' +
      '"?[A-Za-z0-9_]+"?\\s+ON\\s+"?([A-Za-z0-9_]+)"?\\b',
      'i'
    ).exec(stmt);
    if (
      (createMatch && stagingTables.has(createMatch[1].toLowerCase())) ||
      (insertMatch && stagingTables.has(insertMatch[1].toLowerCase())) ||
      (createIndexMatch && rebuiltTargets.has(createIndexMatch[1].toLowerCase()))
    ) {
      hasDestructive = true;
      continue;
    }
    if (ADDITIVE_STATEMENT_RE.test(stmt)) {
      hasAdditive = true;
    } else if (DESTRUCTIVE_STATEMENT_RE.test(stmt)) {
      hasDestructive = true;
    } else {
      throw new Error(`Unrecognized SQL migration statement: "${stmt}"`);
    }
  }

  if (hasAdditive && hasDestructive) return 'mixed';
  return hasDestructive ? 'destructive' : 'additive';
}

function defaultDbPath(): string {
  return process.env.NODE_ENV === 'production' || fs.existsSync('/var/lib/pkmn')
    ? '/var/lib/pkmn/arena.sqlite'
    : root('db', 'data', 'arena.sqlite');
}

export interface Schema {
  sql: string;
  migrationDir: string;
  migrationFiles: readonly string[];
}

export function listSqlFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(f => f.endsWith('.sql') && !f.startsWith('.'))
    .sort((a, b) => a.localeCompare(b));
}

export function loadSchemaSql(schemaDir: string): string {
  const files = listSqlFiles(schemaDir);
  if (!files.length) {
    throw new Error(`No .sql schema files found in ${schemaDir}`);
  }
  return files.map(file => fs.readFileSync(path.join(schemaDir, file), 'utf8')).join('\n');
}

export function loadSchema(schemaDir: string, migrationDir: string): Schema {
  return {
    sql: loadSchemaSql(schemaDir),
    migrationDir,
    migrationFiles: listSqlFiles(migrationDir),
  };
}

export const DB_PATH = defaultDbPath();
export const SCHEMA_DIR = root('db', 'schema');
export const MIGRATION_DIR = root('db', 'migration');
const SCHEMA = loadSchema(SCHEMA_DIR, MIGRATION_DIR);

const MIGRATION_FILE_RE = /^\d{4}-[a-z0-9-]+\.sql$/;

export class SqliteDatabase {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  private txDepth = 0;
  protected readonly txRunner: TransactionRunner = fn => this.inTransaction(fn);

  constructor(
    dbPath: string,
    defaultSchema: Schema,
    options: Options = {}
  ) {
    this.dbPath = dbPath;
    if (options.readOnly) {
      this.db = new DatabaseSync(dbPath, {readOnly: true});
      this.db.exec('PRAGMA busy_timeout = 5000;');
      this.db.exec('PRAGMA temp_store = MEMORY;');
      return;
    }
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), {recursive: true});
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      try {
        fs.chmodSync(dbPath, 0o600);
      } catch {}
    }
    // WAL + synchronous=NORMAL gives safe single-writer concurrency on local SSD while allowing
    // external CLI tools (`pkmn quarantine`, `pkmn rotate-ladder`, `.backup`) to read/write
    // alongside the live Node process within `busy_timeout = 5000` ms.
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA cache_size = -16000;');
    }
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA temp_store = MEMORY;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.initializeSchema(defaultSchema, options);
  }

  // Dual schema bootstrap:
  //   - Fresh databases (`:memory:` in tests, first boot in prod) execute every declarative
  //     `schema/*.sql` file and mark all existing `migration/NNNN-*.sql` files as applied.
  //   - Existing databases create an atomic `VACUUM INTO` backup before applying unapplied
  //     `NNNN-description.sql` migrations in sequence. `PRAGMA foreign_keys = OFF` is toggled
  //     outside `inTransaction` because SQLite ignores `PRAGMA foreign_keys` inside an open
  //     transaction; `PRAGMA foreign_key_check` validates referential integrity before `COMMIT`.
  private initializeSchema(defaultSchema: Schema, options: Options) {
    const migrationDir = options.migrationDir ?? defaultSchema.migrationDir;
    const migrationFiles = options.migrationDir
      ? listSqlFiles(options.migrationDir)
      : defaultSchema.migrationFiles;
    const now = options.now ?? Math.floor(Date.now() / 1000);

    const existingTables = this.db.prepare(
      `SELECT COUNT(*) AS count FROM sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`
    ).get() as {count: number};
    const isFresh = existingTables.count === 0;

    const createMigrationsTableSql = `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at INTEGER NOT NULL
      );
    `;

    if (isFresh) {
      const schemaSql = options.schemaDir ? loadSchemaSql(options.schemaDir) : defaultSchema.sql;
      this.inTransaction(() => {
        this.db.exec(createMigrationsTableSql);
        this.db.exec(schemaSql);
        const recordMigration = this.db.prepare(
          'INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)'
        );
        for (const file of migrationFiles) {
          recordMigration.run(file, now);
        }
      });
      return;
    }

    this.db.exec(createMigrationsTableSql);

    const appliedRows = this.db.prepare('SELECT version FROM schema_migrations')
      .all() as Array<{version: string}>;
    const applied = new Set(appliedRows.map(r => r.version));
    const pending = migrationFiles.filter(f => !applied.has(f));
    if (!pending.length) return;

    const seenNumbers = new Set(migrationFiles.map(f => f.slice(0, 4)));
    if (seenNumbers.size !== migrationFiles.length) {
      throw new Error('Duplicate migration sequence prefix in migrations directory');
    }
    for (const file of pending) {
      if (!MIGRATION_FILE_RE.test(file)) {
        throw new Error(
          `Invalid migration filename "${file}" (expected NNNN-description.sql)`
        );
      }
      const kind = classifyMigrationSql(fs.readFileSync(path.join(migrationDir, file), 'utf8'));
      if (kind === 'mixed') {
        throw new Error(
          `Migration "${file}" mixes additive and destructive SQL statements; ` +
          'split into separate migrations'
        );
      }
    }

    const shouldBackup = options.backupBeforeMigrate ?? (this.dbPath !== ':memory:');
    if (shouldBackup && this.dbPath !== ':memory:') {
      const tag = pending[0].replace(/\.sql$/, '');
      const backupPath = `${this.dbPath}.pre-${tag}.bak`;
      if (!fs.existsSync(backupPath)) {
        const escaped = backupPath.replace(/'/g, "''");
        this.db.exec(`VACUUM INTO '${escaped}';`);
        fs.chmodSync(backupPath, 0o600);
      }
    }

    const recordMigration = this.db.prepare(
      'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)'
    );

    for (const file of pending) {
      const sql = fs.readFileSync(path.join(migrationDir, file), 'utf8');
      this.db.exec('PRAGMA foreign_keys = OFF;');
      try {
        this.inTransaction(() => {
          this.db.exec(sql);
          const fkErrors = this.db.prepare('PRAGMA foreign_key_check').all();
          if (fkErrors.length > 0) {
            throw new Error(
              `Foreign key check failed in migration "${file}": ${JSON.stringify(fkErrors)}`
            );
          }
          recordMigration.run(file, now);
        });
      } finally {
        this.db.exec('PRAGMA foreign_keys = ON;');
      }
    }
  }

  getAppliedMigrations(): AppliedMigration[] {
    const rows = this.db.prepare(
      'SELECT version, applied_at FROM schema_migrations ORDER BY version ASC'
    ).all() as Array<{version: string; applied_at: number}>;
    return rows.map(r => ({version: r.version, appliedAt: r.applied_at}));
  }

  close() {
    this.db.close();
  }

  inTransaction<T>(fn: () => T): T {
    const depth = this.txDepth;
    const sp = `sp_${depth}`;
    this.db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
    this.txDepth++;
    try {
      const result = fn();
      this.txDepth--;
      this.db.exec(depth === 0 ? 'COMMIT' : `RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      this.txDepth = depth;
      try {
        if (depth === 0) {
          this.db.exec('ROLLBACK');
        } else {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
        }
      } catch {}
      throw err;
    }
  }
}

export class Database extends SqliteDatabase {
  constructor(dbPath = defaultDbPath(), options: Options = {}) {
    super(dbPath, SCHEMA, options);
  }

  getSmokeCadence(): config.SmokeCadence {
    return config.getSmokeCadence(this.db);
  }

  setSmokeCadence(cadence: config.SmokeCadence, now?: number): config.SmokeCadence {
    return config.setSmokeCadence(this.db, cadence, now);
  }

  getLadderWeightEpoch(): number {
    return config.getLadderWeightEpoch(this.db);
  }

  getLadderWeights(): Record<string, number> {
    return ladders.getLadderWeights(this.db);
  }

  setLadderWeights(
    patch: Readonly<Record<string, number | undefined>>,
    now?: number
  ): Record<string, number> {
    return ladders.setLadderWeights(this.db, this.txRunner, patch, now);
  }

  clearLadderWeights(now?: number): void {
    ladders.clearLadderWeights(this.db, this.txRunner, now);
  }

  getLadderAgentWeights(ladderId: string): Record<number, number> {
    return entries.getLadderAgentWeights(this.db, ladderId);
  }

  setLadderAgentWeights(
    ladderId: string,
    patch: Readonly<Record<number, number | undefined>>
  ): Record<number, number> {
    return entries.setLadderAgentWeights(this.db, this.txRunner, ladderId, patch);
  }

  clearLadderAgentWeights(ladderId: string): void {
    entries.clearLadderAgentWeights(this.db, this.txRunner, ladderId);
  }

  syncLaddersFromYaml(laddersYaml: string, now?: number) {
    ladders.syncLaddersFromYaml(this.db, this.txRunner, laddersYaml, now);
  }

  syncLadders(file?: string, now?: number) {
    ladders.syncLadders(this.db, this.txRunner, file, now);
  }

  getLadders(): ladders.LadderRow[] {
    return ladders.getLadders(this.db);
  }

  getCurrentLadders(): ladders.LadderRow[] {
    return ladders.getCurrentLadders(this.db);
  }

  getActiveLadders(): ladders.LadderRow[] {
    return ladders.getActiveLadders(this.db);
  }

  getPlayableLadders(): ladders.LadderRow[] {
    return ladders.getPlayableLadders(this.db);
  }

  getLadder(id: string): ladders.LadderRow | undefined {
    return ladders.getLadder(this.db, id);
  }

  getActiveLadderBySlot(slot: ladders.LadderSlot): ladders.LadderRow | undefined {
    return ladders.getActiveLadderBySlot(this.db, slot);
  }

  setLadderStatus(ladderId: string, status: ladders.LadderStatus, now?: number): ladders.LadderRow {
    return ladders.setLadderStatus(this.db, this.txRunner, ladderId, status, now);
  }

  isLadderSettled(ladder: ladders.LadderRow): boolean {
    return ladders.isLadderSettled(this.db, ladder);
  }

  countLadderTeams(ladderId: string): number {
    return ladderTeams.countLadderTeams(this.db, ladderId);
  }

  hasLadderTeams(ladderId: string): boolean {
    return ladderTeams.hasLadderTeams(this.db, ladderId);
  }

  getLadderTeams(ladderId: string): string[] {
    return ladderTeams.getLadderTeams(this.db, ladderId);
  }

  replaceLadderTeams(ladderId: string, packedTeams: string[], now?: number): number {
    return ladderOps.replaceLadderTeams(this.db, this.txRunner, ladderId, packedTeams, now);
  }

  rotateLadder(
    input: ladders.RotateLadderInput
  ): {oldLadder: ladders.LadderRow; newLadder?: ladders.LadderRow} {
    return ladders.rotateLadder(this.db, this.txRunner, input);
  }

  syncProjectsFromYaml(projectsYaml: string, avatarsDir?: string, now?: number) {
    agents.syncProjectsFromYaml(this.db, this.txRunner, projectsYaml, avatarsDir, now);
  }

  syncProjects(file?: string, avatarsDir?: string, now?: number) {
    agents.syncProjects(this.db, this.txRunner, file, avatarsDir, now);
  }

  async syncProjectsFromYamlWithSmogon(
    projectsYaml: string,
    options?: agents.SyncProjectsOptions
  ) {
    await agents.syncProjectsFromYamlWithSmogon(this.db, this.txRunner, projectsYaml, options);
  }

  async syncProjectsWithSmogon(file?: string, options?: agents.SyncProjectsOptions) {
    await agents.syncProjectsWithSmogon(this.db, this.txRunner, file, options);
  }

  getAgentBySlug(slug: string): agents.AgentRow | undefined {
    return agents.getAgentBySlug(this.db, slug);
  }

  getAgentById(id: number): agents.AgentRow | undefined {
    return agents.getAgentById(this.db, id);
  }

  refundCooldown(
    agentSlug: string,
    now?: number,
    target?: agents.CooldownRefundTarget
  ): agents.AgentRow {
    return agents.refundCooldown(this.db, this.txRunner, agentSlug, now, target);
  }

  getAgentLadderCooldownRefunds(agentId: number): Map<ladders.LadderSlot, number> {
    return agentLadders.getAgentLadderCooldownRefunds(this.db, agentId);
  }

  setUnlimitedSmokeTests(agentSlug: string, unlimited: boolean, now?: number): agents.AgentRow {
    return agents.setUnlimitedSmokeTests(this.db, agentSlug, unlimited, now);
  }

  getAgentLadders(agentId: number): ladders.LadderSlot[] {
    return agentLadders.getAgentLadders(this.db, agentId);
  }

  getAgentLaddersByAgent(): Map<number, ladders.LadderSlot[]> {
    return agentLadders.getAgentLaddersByAgent(this.db);
  }

  isAgentQualifiedForSlot(agentId: number, slot: ladders.LadderSlot): boolean {
    return agentLadders.isAgentQualifiedForSlot(this.db, agentId, slot);
  }

  setAgentLadders(
    agentSlugOrId: string | number,
    slots: Iterable<ladders.LadderSlot>,
    now?: number
  ): agentOps.SetAgentLaddersResult {
    return agentOps.setAgentLadders(this.db, this.txRunner, agentSlugOrId, slots, now);
  }

  setAgentLadder(
    agentSlugOrId: string | number,
    slot: ladders.LadderSlot,
    qualified: boolean,
    now?: number
  ): agentOps.SetAgentLaddersResult {
    return agentOps.setAgentLadder(
      this.db,
      this.txRunner,
      agentSlugOrId,
      slot,
      qualified,
      now
    );
  }

  getDeveloperByGitHub(githubLogin: string): developers.DeveloperRow | undefined {
    return developers.getDeveloperByGitHub(this.db, githubLogin);
  }

  getDeveloperByGitHubId(githubId: number): developers.DeveloperRow | undefined {
    return developers.getDeveloperByGitHubId(this.db, githubId);
  }

  getDeveloperByDiscordId(discordId: string): developers.DeveloperRow | undefined {
    return developers.getDeveloperByDiscordId(this.db, discordId);
  }

  getDevelopersForAgent(agentId: number): developers.DeveloperRow[] {
    return developers.getDevelopersForAgent(this.db, agentId);
  }

  getDevelopersByAgent(): Map<number, developers.DeveloperRow[]> {
    return developers.getDevelopersByAgent(this.db);
  }

  getCompetitorDiscordIds(): string[] {
    return developers.getCompetitorDiscordIds(this.db);
  }

  linkDeveloperGitHubId(githubLogin: string, githubId: number): boolean {
    return developers.linkDeveloperGitHubId(this.db, githubLogin, githubId);
  }

  linkDeveloperDiscord(
    githubLogin: string,
    discordId: string,
    discordUsername: string
  ) {
    developers.linkDeveloperDiscord(
      this.db,
      this.txRunner,
      githubLogin,
      discordId,
      discordUsername
    );
  }

  unlinkDeveloperDiscord(githubLogin: string) {
    developers.unlinkDeveloperDiscord(this.db, githubLogin);
  }

  getDeveloperByApiTokenHash(tokenHash: string): developers.DeveloperRow | undefined {
    return developers.getDeveloperByApiTokenHash(this.db, tokenHash);
  }

  setDeveloperApiToken(
    githubLogin: string,
    tokenHash: string,
    tokenPrefix: string,
    now?: number
  ) {
    developers.setDeveloperApiToken(this.db, githubLogin, tokenHash, tokenPrefix, now);
  }

  revokeDeveloperApiToken(githubLogin: string) {
    developers.revokeDeveloperApiToken(this.db, githubLogin);
  }

  touchDeveloperApiToken(developerId: number, now?: number) {
    developers.touchDeveloperApiToken(this.db, developerId, now);
  }

  syncDiscordMembers(members: Iterable<{id: string; username: string}>, now?: number) {
    discordMembers.syncDiscordMembers(this.db, this.txRunner, members, now);
  }

  isDiscordMember(discordId: string | undefined): boolean {
    return discordMembers.isDiscordMember(this.db, discordId);
  }

  countDiscordMembers(): number {
    return discordMembers.countDiscordMembers(this.db);
  }

  addDiscordWatch(input: discordWatches.AddInput): discordWatches.AddResult {
    return discordWatches.addWatch(this.db, this.txRunner, input);
  }

  listDiscordWatchesForUser(discordId: string): discordWatches.View[] {
    return discordWatches.listWatchesForUser(this.db, discordId);
  }

  deleteDiscordWatchForUser(discordId: string, watchId: number): boolean {
    return discordWatches.deleteWatchForUser(this.db, discordId, watchId);
  }

  clearDiscordWatchesForUser(discordId: string): number {
    return discordWatches.clearWatchesForUser(this.db, discordId);
  }

  consumeMatchingDiscordWatches(target: discordWatches.MatchTarget): discordWatches.View[] {
    return discordWatches.consumeMatchingWatches(this.db, this.txRunner, target);
  }

  pruneExpiredDiscordWatches(now?: number): number {
    return discordWatches.pruneExpiredWatches(this.db, now);
  }

  listWatchableAgents(): discordWatches.WatchableAgent[] {
    return discordWatches.listWatchableAgents(this.db);
  }

  hasActiveLadderTeams(ladderId: string, agentId: number): boolean {
    return teams.hasActiveLadderTeams(this.db, ladderId, agentId);
  }

  getTeamsForAgentLadder(
    ladderId: string,
    agentId: number,
    status?: teams.TeamPoolStatus
  ): string[] {
    return teams.getTeamsForAgentLadder(this.db, ladderId, agentId, status);
  }

  replaceSavedTeams(ladderId: string, agentId: number, packedTeams: string[], now?: number) {
    this.inTransaction(() => {
      teams.replaceSavedTeams(this.db, ladderId, agentId, packedTeams, now);
    });
  }

  clearSavedTeams(ladderId: string, agentId: number) {
    teams.clearSavedTeams(this.db, ladderId, agentId);
  }

  getActiveRosterForLadder(ladderId: string): teams.LadderRosterEntry[] {
    return teams.getActiveRosterForLadder(this.db, ladderId);
  }

  getPlayableRosterForLadder(
    ladderId: string,
    ladderStatus: ladders.LadderStatus,
    playableAgentIds?: ReadonlySet<number>
  ): teams.LadderRosterEntry[] {
    return teams.getPlayableRosterForLadder(this.db, ladderId, ladderStatus, playableAgentIds);
  }

  getPoolRosterExposureForLadder(
    ladderId: string,
    activeVersionIds: readonly number[]
  ): poolExposure.Snapshot {
    return poolExposure.getForLadder(this.db, ladderId, activeVersionIds);
  }

  getTeamPoolCountsByAgent(): Map<number, Map<string, teams.TeamPoolCounts>> {
    return teams.getTeamPoolCountsByAgent(this.db);
  }

  getWipeableSavedPools(): Map<number, Set<string>> {
    return teams.getWipeableSavedPools(this.db);
  }

  wipeSavedTeams(agentSlug: string, ladderId: string): teams.WipeSavedTeamsResult {
    return teams.wipeSavedTeams(this.db, this.txRunner, agentSlug, ladderId);
  }

  getVersionById(versionId: number): versions.AgentVersionRow | undefined {
    return versions.getVersionById(this.db, versionId);
  }

  isVersionClaimed(agentId: number, version: string): boolean {
    return versions.isVersionClaimed(this.db, agentId, version);
  }

  getVersionBySlugAndLabel(
    agentSlug: string,
    version: string
  ): (versions.AgentVersionRow & {agentSlug: string; agentName: string}) | undefined {
    return versions.getVersionBySlugAndLabel(this.db, agentSlug, version);
  }

  getActiveEntriesForAgent(agentId: number): entries.ActiveEntryView[] {
    return entries.getActiveEntriesForAgent(this.db, agentId);
  }

  getVersionsForAgent(agentId: number): versions.VersionHistoryView[] {
    return versions.getVersionsForAgent(this.db, agentId);
  }

  evaluateLadderEligibility(
    agentId: number,
    now?: number
  ): {summary: versions.SubmissionStatus; ladders: versions.LadderSubmissionStatus[]} {
    return versions.evaluateLadderEligibility(this.db, agentId, now);
  }

  computeAgentSubmissionStatus(agentId: number, now?: number): versions.SubmissionStatus {
    return versions.computeAgentSubmissionStatus(this.db, agentId, now);
  }

  computeAgentLadderStatuses(agentId: number, now?: number): versions.LadderSubmissionStatus[] {
    return versions.computeAgentLadderStatuses(this.db, agentId, now);
  }

  getPerLadderActivationBlocks(
    agentId: number,
    ladderIds: readonly string[],
    now?: number
  ): Map<string, string> {
    return versions.getPerLadderActivationBlocks(this.db, agentId, ladderIds, now);
  }

  computeAgentTournamentStatuses(
    agentId: number,
    now?: number
  ): versions.TournamentSubmissionStatus[] {
    return versions.computeAgentTournamentStatuses(this.db, agentId, now);
  }

  createSubmission(input: versions.CreateSubmissionInput): versions.AgentVersionRow {
    return versions.createSubmission(this.db, this.txRunner, input);
  }

  countStagedVersions(): number {
    return versions.countStagedVersions(this.db);
  }

  getSubmissionAdminSummary(now?: number): versions.SubmissionAdminSummary {
    return versions.getSubmissionAdminSummary(this.db, now);
  }

  getPendingSubmissions(opts?: {includeTeams?: boolean}): versions.PendingSubmissionRow[] {
    return versions.getPendingSubmissions(this.db, opts);
  }

  getVersionOwnerDiscordIds(agentId: number, developerId?: number): string[] {
    return versions.getVersionOwnerDiscordIds(this.db, agentId, developerId);
  }

  getPendingVersionDms(): versions.PendingVersionDmRow[] {
    return versions.getPendingVersionDms(this.db);
  }

  markVersionNotified(versionId: number) {
    versions.markVersionNotified(this.db, versionId);
  }

  getPendingEligibilityDms(now?: number): versions.PendingEligibilityDmRow[] {
    return versions.getPendingEligibilityDms(this.db, now);
  }

  markEligibilityNotified(
    agentId: number,
    targets: readonly eligibilityNotifications.Target[],
    now?: number
  ) {
    eligibilityNotifications.markNotified(this.db, this.txRunner, agentId, targets, now);
  }

  applySubmissionStatus(
    input: versions.ApplySubmissionStatusInput
  ): versions.ApplySubmissionStatusResult {
    return versions.applySubmissionStatus(this.db, this.txRunner, input);
  }

  activateStagedVersion(
    input: versions.ActivateStagedVersionInput
  ): versions.ApplySubmissionStatusResult {
    return versions.activateStagedVersion(this.db, this.txRunner, input);
  }

  getReplacementOptionsByLadder(
    agentId: number,
    ladderIds?: readonly string[]
  ): Map<string, entries.LadderReplacementOptions> {
    return entries.getReplacementOptionsByLadder(this.db, agentId, ladderIds);
  }

  getLadderEntryEvents(ladderId: string): entryEvents.LadderEntryEventRow[] {
    return entryEvents.getLadderEntryEvents(this.db, ladderId);
  }

  discardStagedVersion(
    input: versions.DiscardStagedVersionInput
  ): versions.AgentVersionRow {
    return versions.discardStagedVersion(this.db, this.txRunner, input);
  }

  clearVersionAuthToken(versionId: number) {
    versions.clearVersionAuthToken(this.db, versionId);
  }

  getActivatedLadderVersionIds(): number[] {
    return versions.getActivatedLadderVersionIds(this.db);
  }

  getStagedLadderVersionIds(): number[] {
    return versions.getStagedLadderVersionIds(this.db);
  }

  getAllVersionIds(): number[] {
    return versions.getAllVersionIds(this.db);
  }

  getWipeableVersionIds(): number[] {
    return versions.getWipeableVersionIds(this.db);
  }

  wipeVersion(versionId: number, now?: number): versions.WipeVersionResult {
    return versions.wipeVersion(this.db, this.txRunner, versionId, now);
  }

  getSmokeDiagnosticsForVersion(versionId: number): smokeDiagnostics.Row[] {
    return smokeDiagnostics.getForVersion(this.db, versionId);
  }

  getSmokeDiagnosticById(id: number): smokeDiagnostics.Row | undefined {
    return smokeDiagnostics.getById(this.db, id);
  }

  quarantineVersion(
    agentSlug: string,
    version: string,
    reason?: string,
    now?: number
  ): versions.ApplySubmissionStatusResult {
    return versions.quarantineVersion(this.db, this.txRunner, agentSlug, version, reason, now);
  }

  unquarantineVersion(
    agentSlug: string,
    version: string,
    now?: number
  ): versions.AgentVersionRow {
    return versions.unquarantineVersion(this.db, this.txRunner, agentSlug, version, now);
  }

  recomputeLadderRatings(
    ladderId: string,
    nowSec?: number,
    prevMatchSec?: number,
    bucketAt?: number
  ): RatingResult {
    return entries.recomputeLadderRatings(this.db, ladderId, nowSec, prevMatchSec, bucketAt);
  }

  replayLadderRatings(ladderId: string): entries.ReplayLadderRatingsResult {
    return entries.replayLadderRatings(this.db, this.txRunner, ladderId);
  }

  setLadderAnchor(ladderId: string, agentSlug: string, version: string, now?: number) {
    const ver = this.getVersionBySlugAndLabel(agentSlug, version);
    if (!ver) {
      throw new Error(`Version "${version}" not found for agent "${agentSlug}"`);
    }
    entries.setLadderAnchor(this.db, this.txRunner, ladderId, ver.id, now);
  }

  retireLadderEntry(ladderId: string, agentSlug: string, version: string, now?: number) {
    const ver = this.getVersionBySlugAndLabel(agentSlug, version);
    if (!ver) {
      throw Object.assign(
        new Error(`Version "${version}" not found for agent "${agentSlug}"`),
        {status: 404}
      );
    }
    entries.retireLadderEntry(this.db, this.txRunner, ladderId, ver.id, now);
  }

  getAdminEntriesByAgent(): Map<number, entries.AdminEntryView[]> {
    return entries.getAdminEntriesByAgent(this.db);
  }

  getLadderAdminSummaries(now?: number): Map<string, entries.LadderAdminSummary> {
    return entries.getLadderAdminSummaries(this.db, now);
  }

  recordCompletedMatch(
    input: matches.RecordMatchInput
  ): {duplicate: boolean; archivedLadder: boolean} {
    return matches.recordCompletedMatch(this.db, this.txRunner, input);
  }

  getRecentMatches(limit?: number): matches.RecentMatchView[] {
    return matches.getRecentMatches(this.db, limit);
  }

  getMatch(id: string): matches.RecentMatchView | undefined {
    return matches.getMatch(this.db, id);
  }

  getMatchesPage(query?: matches.MatchesPageQuery): matches.MatchesPageResult {
    return matches.getMatchesPage(this.db, query);
  }

  getMatchCountsBySlot(): Record<string, number> {
    return matches.getMatchCountsBySlot(this.db);
  }

  getLastCompletedAtByLadder(): Map<string, number> {
    return matches.getLastCompletedAtByLadder(this.db);
  }

  getMatchBoundsByLadder(): Map<string, matches.LadderMatchBounds> {
    return matches.getMatchBoundsByLadder(this.db);
  }

  getMatchBoundsForLadder(ladderId: string): matches.LadderMatchBounds | undefined {
    return matches.getMatchBoundsForLadder(this.db, ladderId);
  }

  getMatchMetrics(
    opts?: {ladderId?: string; ladderIds?: readonly string[]; includeWinHistory?: boolean}
  ): matches.MatchMetricRow[] {
    return matches.getMatchMetrics(this.db, opts);
  }

  getTotalWallSeconds(ladderIds: readonly string[]): number {
    return matches.getTotalWallSeconds(this.db, ladderIds);
  }

  getArenaHubMetrics(
    ladderIds: readonly string[],
    nowSeconds?: number
  ): matches.ArenaHubMetrics {
    return matches.getArenaHubMetrics(this.db, ladderIds, nowSeconds);
  }

  getRecentUtilizationSummary(
    now?: number,
    windowSeconds?: number
  ): matches.RecentUtilizationSummary {
    return matches.getRecentUtilizationSummary(this.db, now, windowSeconds);
  }

  getLadderThroughputStats(
    ladderId: string,
    nowSeconds?: number
  ): matches.LadderThroughputStats {
    return matches.getLadderThroughputStats(this.db, ladderId, nowSeconds);
  }

  getArenaThroughputStats(
    ladderIds: readonly string[],
    nowSeconds?: number
  ): matches.ArenaThroughputStats {
    return matches.getArenaThroughputStats(this.db, ladderIds, nowSeconds);
  }

  getTotalMatchCount(): number {
    return matches.getTotalMatchCount(this.db);
  }

  getLadderMatchSequenceSummary(ladderIds?: readonly string[]): {
    globalMatchCount: number;
    lastMatchByLadder: Record<string, number>;
  } {
    return matches.getLadderMatchSequenceSummary(this.db, ladderIds);
  }

  getLeaderboardEntries(ladderId: string): entries.LeaderboardEntryView[] {
    return entries.getLeaderboardEntries(this.db, ladderId);
  }

  getQuarantinedVersionIds(): number[] {
    return entries.getQuarantinedVersionIds(this.db);
  }

  getVersionIdentitiesByIds(versionIds: number[]): entries.LadderVersionIdentity[] {
    return entries.getVersionIdentitiesByIds(this.db, versionIds);
  }

  getLadderHubSummaries(): Map<string, entries.LadderHubSummary> {
    return entries.getLadderHubSummaries(this.db);
  }

  getProjectArenaSummaries(): entries.ProjectArenaSummary[] {
    return entries.getProjectArenaSummaries(this.db);
  }

  getArenaLadderRoleTargets(): entries.ArenaLadderRoleTarget[] {
    return entries.getArenaLadderRoleTargets(this.db);
  }

  getPairAggregatesForLadder(ladderId: string): pairs.PairAggregateRow[] {
    return pairs.getPairAggregatesForLadder(this.db, ladderId);
  }

  getPairAggregatesForAgentOnLadder(ladderId: string, agentId: number): pairs.PairAggregateRow[] {
    return pairs.getPairAggregatesForAgentOnLadder(this.db, ladderId, agentId);
  }

  getRatingSnapshotsForLadder(
    ladderId: string,
    agentFilter?: number | number[]
  ): snapshots.LadderSnapshotHistoryRow[] {
    return snapshots.getRatingSnapshotsForLadder(this.db, ladderId, agentFilter);
  }

  getRatingSnapshotsForLadders(
    ladderIds: readonly string[],
    agentFilter?: number | number[]
  ): snapshots.LadderSnapshotHistoryRow[] {
    return snapshots.getRatingSnapshotsForLadders(this.db, ladderIds, agentFilter);
  }

  getAllActiveAgents(): agents.AgentRow[] {
    return agents.getAllActiveAgents(this.db);
  }

  getAllAgents(): agents.AgentRow[] {
    return agents.getAllAgents(this.db);
  }

  getAgentsPage(limit: number, offset = 0): {agents: agents.AgentRow[]; total: number} {
    return agents.getAgentsPage(this.db, limit, offset);
  }

  getAgentParticipatedLadders(agentId: number): ladders.LadderRow[] {
    return entries.getAgentParticipatedLadders(this.db, agentId);
  }

  getAgentLadderProfileEntries(
    agentId: number,
    ladderId: string
  ): entries.AgentLadderProfileEntry[] {
    return entries.getAgentLadderProfileEntries(this.db, agentId, ladderId);
  }

  getLatestAgentLadderArtifact(agentId: number): entries.AgentLadderArtifact | undefined {
    return entries.getLatestAgentLadderArtifact(this.db, agentId);
  }

  getAgentLadderStats(ladderId: string, agentId: number): stats.AgentLadderStatsRow | undefined {
    return stats.getAgentLadderStats(this.db, ladderId, agentId);
  }

  getAgentLadderStatsMap(ladderId: string): Map<number, stats.AgentLadderStatsRow> {
    return stats.loadAgentLadderStatsMap(this.db, ladderId);
  }

  getRecentMatchesForAgentOnLadder(
    agentId: number,
    ladderId: string,
    limit?: number
  ): matches.RecentMatchView[] {
    return matches.getRecentMatchesForAgentOnLadder(this.db, agentId, ladderId, limit);
  }

  getRecentMatchesForAgentOnLadders(
    agentId: number,
    ladderIds: readonly string[],
    limit?: number
  ): matches.RecentMatchView[] {
    return matches.getRecentMatchesForAgentOnLadders(this.db, agentId, ladderIds, limit);
  }

  getRecentFaultSummary(now?: number, windowSeconds?: number): matches.RecentFaultSummary {
    return matches.getRecentFaultSummary(this.db, now, windowSeconds);
  }

  upsertTournament(input: tournaments.UpsertTournamentInput) {
    tournaments.upsertTournament(this.db, input);
  }

  getTournaments(): tournaments.TournamentRow[] {
    return tournaments.getTournaments(this.db);
  }

  getTournament(id: string): tournaments.TournamentRow | undefined {
    return tournaments.getTournament(this.db, id);
  }

  getRunningTournament(): tournaments.TournamentRow | undefined {
    return tournaments.getRunningTournament(this.db);
  }

  getTournamentClosesAt(startsAt: number): number {
    return tournaments.getTournamentClosesAt(startsAt);
  }

  setTournamentStatus(
    id: string,
    status: tournaments.TournamentStatus,
    now?: number
  ): tournaments.TournamentRow {
    return tournamentOps.setTournamentStatus(this.db, this.txRunner, id, status, now);
  }

  seedTournamentEntrants(tournamentId: string): number {
    return tournaments.seedTournamentEntrants(this.db, this.txRunner, tournamentId);
  }

  upsertTournamentEntrant(input: entrants.UpsertTournamentEntrantInput) {
    entrants.upsertTournamentEntrant(this.db, input);
  }

  recomputeTournamentStandings(tournamentId: string, assignFinalRanks = false) {
    this.inTransaction(() => {
      entrants.recomputeTournamentStandings(this.db, tournamentId, assignFinalRanks);
    });
  }

  getTournamentEntrants(tournamentId: string): entrants.TournamentEntrantView[] {
    return entrants.getTournamentEntrants(this.db, tournamentId);
  }

  getTournamentEntrantsByAgent(): Map<number, entrants.AgentTournamentEntryView[]> {
    return entrants.getTournamentEntrantsByAgent(this.db);
  }

  getTournamentEntriesForAgent(agentId: number): entrants.AgentTournamentEntryView[] {
    return entrants.getTournamentEntriesForAgent(this.db, agentId);
  }

  upsertTournamentGame(input: tournamentMatches.UpsertTournamentGameInput) {
    tournamentMatches.upsertTournamentGame(this.db, input);
  }

  getTournamentGame(gameId: string): tournamentMatches.TournamentGameView | undefined {
    return tournamentMatches.getTournamentGame(this.db, gameId);
  }

  recordCompletedTournamentGame(
    game: tournamentMatches.CompletedTournamentGamePayload
  ): {duplicate: boolean; game: tournamentMatches.TournamentGameView} {
    return tournamentMatches.recordCompletedTournamentGame(this.db, this.txRunner, game);
  }

  countTournamentGames(tournamentId: string): number {
    return tournamentMatches.countTournamentGames(this.db, tournamentId);
  }

  getTournamentGames(
    tournamentId: string,
    limit?: number,
    offset?: number
  ): tournamentMatches.TournamentGameView[] {
    return tournamentMatches.getTournamentGames(this.db, tournamentId, limit, offset);
  }

  getTournamentCrosstable(
    tournamentId: string,
    stage?: tournamentMatches.TournamentGameStage
  ): tournamentMatches.TournamentPairRecord[] {
    return tournamentMatches.getTournamentCrosstable(this.db, tournamentId, stage);
  }

  getTournamentTeamOutcomes(
    tournamentId: string
  ): tournamentMatches.TournamentTeamOutcomeRow[] {
    return tournamentMatches.getTournamentTeamOutcomes(this.db, tournamentId);
  }

  getSurveyResponse(discordId: string): surveyResponses.SurveyResponseRow | undefined {
    return surveyResponses.getSurveyResponse(this.db, discordId);
  }

  upsertSurveyResponse(
    input: surveyResponses.UpsertSurveyResponseInput
  ): surveyResponses.SurveyResponseRow {
    return surveyResponses.upsertSurveyResponse(this.db, input);
  }

  getAllSurveyResponses(): surveyResponses.SurveyResponseView[] {
    return surveyResponses.getAllSurveyResponses(this.db);
  }

  getPsLadders(ladderId: string): psLadders.Row[] {
    return psLadders.get(this.db, ladderId);
  }

  getAllPsLadders(): psLadders.Row[] {
    return psLadders.getAll(this.db);
  }

  upsertPsLadder(input: psLadders.Row): void {
    psLadders.upsert(this.db, input);
  }

  replacePsLadders(ladderId: string, rows: readonly psLadders.Snapshot[]): void {
    this.inTransaction(() => {
      psLadders.replace(this.db, ladderId, rows);
    });
  }
}

export * from './agent-ladder-stats';
export * from './agent-ladder-teams';
export * from './agent-ladders';
export * from './agent-versions';
export * from './agents';
export * from './config';
export * from './developers';
export * from './discord-members';
export {
  MAX_WATCHES_PER_USER,
  WATCH_TTL_SECONDS,
} from './discord-watches';
export type DiscordWatchView = discordWatches.View;
export type WatchableAgent = discordWatches.WatchableAgent;
export type EligibilityNotificationTarget = eligibilityNotifications.Target;
export * from './ladder-entries';
export * from './ladder-entry-events';
export * from './ladder-teams';
export * from './ladders';
export * from './matches';
export * from './ops/agents';
export * from './ops/ladders';
export * from './ops/tournaments';
export * from './pair-aggregates';
export type PoolRosterExposureSnapshot = poolExposure.Snapshot;
export type PsLadderRow = psLadders.Row;
export type PsLadderSnapshot = psLadders.Snapshot;
export * from './rating-snapshots';
export type InfoStatus = smokeDiagnostics.InfoStatus;
export const combineInfoStatus = smokeDiagnostics.combineInfoStatus;
export type SmokeDiagnosticInput = smokeDiagnostics.Input;
export type SmokeDiagnosticRow = smokeDiagnostics.Row;
export type SmokeDiagnosticSummary = smokeDiagnostics.Summary;
export * from './survey-responses';
export * from './tournament-entrants';
export * from './tournament-games';
export * from './tournament-matches';
export * from './tournaments';
