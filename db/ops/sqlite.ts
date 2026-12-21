import * as fs from 'fs';
import {DatabaseSync} from 'node:sqlite';
import * as path from 'path';

import type {TransactionRunner} from './tx';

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

export interface Schema {
  sql: string;
  migrationDir: string;
  migrationFiles: readonly string[];
}

export function httpError(status: number, message: string): Error & {status: number} {
  return Object.assign(new Error(message), {status});
}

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
