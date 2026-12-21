import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {Teams} from '@pkmn/sim';

import * as database from '../db';
import * as arena from '../server/arena';
import * as ratings from '../server/ratings';
import * as smogon from '../server/smogon';
import {hashTeam, validateHarvestedTeams} from '../server/teams';
import {root, validateAgentName, validateVersion} from '../static/util';
import {generateValidHarvestedTeams, generateValidVgcTeams} from '../tools/mock';
import {runPkmnCli} from '../tools/pkmn';

import {compareDatabaseSchemas} from './schema-helpers';

function restoreLegacyAgentStreakCols(sql: string, includeUnbeaten = false): string {
  const winLoss = [
    '  current_win_streak INTEGER NOT NULL DEFAULT 0,',
    '  current_loss_streak INTEGER NOT NULL DEFAULT 0,',
    '  max_win_streak INTEGER NOT NULL DEFAULT 0,',
    '  max_loss_streak INTEGER NOT NULL DEFAULT 0,',
  ].join('\n');
  let out = sql.replace('  max_gxe_at INTEGER,', `  max_gxe_at INTEGER,\n${winLoss}`);
  if (includeUnbeaten) {
    const unbeaten = [
      '  current_unbeaten_streak INTEGER NOT NULL DEFAULT 0,',
      '  current_winless_streak INTEGER NOT NULL DEFAULT 0,',
      '  max_unbeaten_streak INTEGER NOT NULL DEFAULT 0,',
      '  max_winless_streak INTEGER NOT NULL DEFAULT 0,',
    ].join('\n');
    out = out.replace(
      '  top100_total_seconds INTEGER NOT NULL DEFAULT 0,',
      `  top100_total_seconds INTEGER NOT NULL DEFAULT 0,\n${unbeaten}`
    );
  }
  return out;
}

function restorePreWeightSchema(file: string, sql: string, includePinned = true): string {
  if (file === 'ladders.sql') {
    const re = new RegExp(
      ',\\n(?:\\s*--[^\\n]*\\n)*\\s*matchmaking_weight INTEGER' +
      '[\\s\\S]*?agent_weight_epoch INTEGER NOT NULL DEFAULT 0'
    );
    return sql.replace(re, '');
  }
  if (file === 'ladder-entries.sql') {
    return sql.replace(
      /[ \t]*matchmaking_weight INTEGER\n[ \t]*CHECK \([^\n]+\),\n/,
      ''
    );
  }
  if (file === 'config.sql') {
    if (includePinned) {
      return sql.replace(
        /ladder_weight_epoch INTEGER NOT NULL DEFAULT 0/,
        'pinned_ladder_id TEXT REFERENCES ladders(id) ON DELETE SET NULL'
      );
    }
    return sql.replace(
      /,\n(?:\s*--[^\n]*\n)*\s*ladder_weight_epoch INTEGER NOT NULL DEFAULT 0/,
      ''
    );
  }
  return sql;
}

describe('schema migrations', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-migration-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  function createMigrationFixture() {
    const schemaDir = path.join(tmpDir, 'schema');
    const migrationDir = path.join(tmpDir, 'migration');
    fs.mkdirSync(schemaDir, {recursive: true});
    fs.mkdirSync(migrationDir, {recursive: true});

    fs.writeFileSync(path.join(schemaDir, 'items.sql'), `
      CREATE TABLE IF NOT EXISTS items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL
      );
    `);
    fs.writeFileSync(path.join(schemaDir, 'refs.sql'), `
      CREATE TABLE IF NOT EXISTS refs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id INTEGER NOT NULL REFERENCES items(id)
      );
    `);

    const dbFile = path.join(tmpDir, 'test.sqlite');
    const db1 = new database.Database(dbFile, {schemaDir, migrationDir, now: 1000});
    db1.db.exec(
      "INSERT INTO items (id, name) VALUES (1, 'alpha'); INSERT INTO refs VALUES (10, 1);"
    );
    db1.close();

    fs.writeFileSync(
      path.join(migrationDir, '0001-add-tag.sql'),
      "ALTER TABLE items ADD COLUMN tag TEXT NOT NULL DEFAULT 'v1';"
    );
    fs.writeFileSync(
      path.join(migrationDir, '0002-rebuild-items.sql'),
      `
      CREATE TABLE items_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        tag TEXT NOT NULL DEFAULT 'v1'
      );
      INSERT INTO items_new (id, name, tag) SELECT id, name, tag FROM items;
      DROP TABLE items;
      ALTER TABLE items_new RENAME TO items;
      CREATE INDEX idx_items_tag ON items(tag);
      `
    );
    fs.writeFileSync(path.join(schemaDir, 'items.sql'), `
      CREATE TABLE IF NOT EXISTS items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        tag TEXT NOT NULL DEFAULT 'v1'
      );
      CREATE INDEX IF NOT EXISTS idx_items_tag ON items(tag);
    `);

    return {dbFile, schemaDir, migrationDir};
  }

  test('loads individual .sql table definitions from db/schema/', () => {
    const schemaFiles = fs.readdirSync(database.SCHEMA_DIR)
      .filter(f => f.endsWith('.sql'))
      .sort();
    expect(schemaFiles).toEqual([
      'agent-ladder-stats.sql',
      'agent-ladder-teams.sql',
      'agent-ladders.sql',
      'agent-versions.sql',
      'agents.sql',
      'config.sql',
      'developers.sql',
      'discord-members.sql',
      'discord-watches.sql',
      'eligibility-notifications.sql',
      'ladder-entries.sql',
      'ladder-entry-events.sql',
      'ladder-teams.sql',
      'ladders.sql',
      'matches.sql',
      'pair-aggregates.sql',
      'pool-roster-exposure.sql',
      'ps-ladders.sql',
      'rating-snapshots.sql',
      'schema-migrations.sql',
      'smoke-diagnostics.sql',
      'survey-responses.sql',
      'tournament-entrants.sql',
      'tournament-games.sql',
      'tournament-matches.sql',
      'tournaments.sql',
    ]);

    const db = new database.Database(':memory:');
    try {
      const tables = db.db.prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
         ORDER BY name ASC`
      ).all() as Array<{name: string}>;
      const expectedTables = schemaFiles
        .map(f => f.replace(/\.sql$/, '').replace(/-/g, '_'))
        .sort();
      expect(tables.map(t => t.name)).toEqual(expectedTables);
    } finally {
      db.close();
    }
  });

  test('applies sequential migrations with pre-migration backup files', () => {
    const {dbFile, schemaDir, migrationDir} = createMigrationFixture();
    const db = new database.Database(dbFile, {schemaDir, migrationDir, now: 2000});
    try {
      expect(fs.existsSync(`${dbFile}.pre-0001-add-tag.bak`)).toBe(true);
      expect(db.getAppliedMigrations()).toEqual([
        {version: '0001-add-tag.sql', appliedAt: 2000},
        {version: '0002-rebuild-items.sql', appliedAt: 2000},
      ]);
      expect(db.db.prepare('SELECT id, name, tag FROM items WHERE id = 1').get()).toEqual({
        id: 1,
        name: 'alpha',
        tag: 'v1',
      });
    } finally {
      db.close();
    }
  });

  test('marks existing migrations applied on fresh databases without running ALTER', () => {
    const {schemaDir, migrationDir} = createMigrationFixture();
    const freshDb = new database.Database(':memory:', {schemaDir, migrationDir, now: 3000});
    try {
      expect(freshDb.getAppliedMigrations()).toEqual([
        {version: '0001-add-tag.sql', appliedAt: 3000},
        {version: '0002-rebuild-items.sql', appliedAt: 3000},
      ]);
    } finally {
      freshDb.close();
    }
  });

  test('rolls back migrations that violate foreign-key integrity', () => {
    const {dbFile, schemaDir, migrationDir} = createMigrationFixture();
    const db2 = new database.Database(dbFile, {schemaDir, migrationDir, now: 2000});
    db2.close();

    fs.writeFileSync(
      path.join(migrationDir, '0003-break-fk.sql'),
      'DELETE FROM items WHERE id = 1;'
    );
    expect(() => new database.Database(dbFile, {schemaDir, migrationDir, now: 4000}))
      .toThrow(/Foreign key check failed in migration "0003-break-fk.sql"/);

    fs.rmSync(path.join(migrationDir, '0003-break-fk.sql'));
    const db3 = new database.Database(dbFile, {schemaDir, migrationDir, now: 5000});
    try {
      expect(db3.db.prepare('SELECT name FROM items WHERE id = 1').get()).toEqual({name: 'alpha'});
      expect(db3.getAppliedMigrations().map(m => m.version)).toEqual([
        '0001-add-tag.sql',
        '0002-rebuild-items.sql',
      ]);
    } finally {
      db3.close();
    }
  });

  test('rolls back inner SAVEPOINT failures while preserving outer transaction writes', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncProjectsFromYaml(`
- name: Good Proj
  active: 2026
  arena:
    owners:
      goodgh: good.777
`, undefined, 1_760_000_000);
      db.inTransaction(() => {
        db.refundCooldown('good-proj', 1_760_000_200);
        expect(() => db.inTransaction(() => {
          db.refundCooldown('good-proj', 1_760_000_999);
          throw new Error('abort inner');
        })).toThrow('abort inner');
      });
      expect(db.getAgentBySlug('good-proj')?.cooldownRefundedAt).toBe(1_760_000_200);
    } finally {
      db.close();
    }
  });

  test('classifyMigrationSql distinguishes additive from destructive statements', () => {
    expect(database.classifyMigrationSql(`
      -- Add column and index
      ALTER TABLE items ADD COLUMN tag TEXT NOT NULL DEFAULT 'v1';
      CREATE INDEX idx_items_tag ON items(tag);
    `)).toBe('additive');

    expect(database.classifyMigrationSql(`
      DROP INDEX IF EXISTS idx_items_tag;
      ALTER TABLE items DROP COLUMN tag;
    `)).toBe('destructive');
  });

  test('classifyMigrationSql recognizes SQLite four-step table rebuild as destructive', () => {
    expect(database.classifyMigrationSql(`
      CREATE TABLE items_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE
      );
      INSERT INTO items_new (id, name) SELECT id, name FROM items;
      DROP TABLE items;
      ALTER TABLE items_new RENAME TO items;
      CREATE INDEX IF NOT EXISTS idx_items_name ON items(name);
    `)).toBe('destructive');
  });

  test('classifyMigrationSql flags combined additive with destructive changes as mixed', () => {
    expect(database.classifyMigrationSql(`
      ALTER TABLE items ADD COLUMN extra TEXT;
      DROP TABLE old_items;
    `)).toBe('mixed');
  });

  test('compareDatabaseSchemas verifies migrated database matches declarative schema', () => {
    const schemaDir = path.join(tmpDir, 'schema-eq');
    const migrationDir = path.join(tmpDir, 'migration-eq');
    fs.mkdirSync(schemaDir, {recursive: true});
    fs.mkdirSync(migrationDir, {recursive: true});

    fs.writeFileSync(path.join(schemaDir, 'items.sql'), `
      CREATE TABLE IF NOT EXISTS items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL
      );
    `);
    const migratedFile = path.join(tmpDir, 'migrated.sqlite');
    const dbInit = new database.Database(migratedFile, {schemaDir, migrationDir, now: 1000});
    dbInit.close();

    fs.writeFileSync(
      path.join(migrationDir, '0001-add-tag.sql'),
      "ALTER TABLE items ADD COLUMN tag TEXT NOT NULL DEFAULT 'v1';"
    );
    fs.writeFileSync(path.join(schemaDir, 'items.sql'), `
      CREATE TABLE IF NOT EXISTS items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        tag TEXT NOT NULL DEFAULT 'v1'
      );
    `);

    const migratedDb = new database.Database(migratedFile, {schemaDir, migrationDir, now: 2000});
    const freshDb = new database.Database(':memory:', {schemaDir, migrationDir, now: 2000});
    try {
      expect(compareDatabaseSchemas(migratedDb.db, freshDb.db)).toEqual([]);
    } finally {
      migratedDb.close();
      freshDb.close();
    }
  });

  test('pkmn.ai-server.service sets UMask=0027 so nginx group pkmn can serve written files', () => {
    const unit = fs.readFileSync(root('config', 'pkmn.ai-server.service'), 'utf8');
    expect(unit).toContain('UMask=0027');
  });

  test('migration VACUUM INTO backup restricts permissions to 0600', () => {
    const schemaDir = path.join(tmpDir, 'schema-mode');
    const migrationDir = path.join(tmpDir, 'migration-mode');
    fs.mkdirSync(schemaDir, {recursive: true});
    fs.mkdirSync(migrationDir, {recursive: true});
    fs.writeFileSync(
      path.join(schemaDir, 'items.sql'),
      'CREATE TABLE items (id INTEGER PRIMARY KEY);'
    );

    const dbFile = path.join(tmpDir, 'mode.sqlite');
    const initial = new database.Database(dbFile, {schemaDir, migrationDir, now: 1000});
    initial.close();
    expect(fs.statSync(dbFile).mode & 0o777).toBe(0o600);

    fs.writeFileSync(
      path.join(migrationDir, '0001-add-note.sql'),
      'ALTER TABLE items ADD COLUMN note TEXT;'
    );
    const migrated = new database.Database(dbFile, {schemaDir, migrationDir, now: 2000});
    migrated.close();
    const bakFile = `${dbFile}.pre-0001-add-note.bak`;
    expect(fs.statSync(bakFile).mode & 0o777).toBe(0o600);
  });

  test('compareDatabaseSchemas detects missing indexes across databases', () => {
    const schemaDirA = path.join(tmpDir, 'schema-idx-a');
    const schemaDirB = path.join(tmpDir, 'schema-idx-b');
    const migrationDir = path.join(tmpDir, 'migration-idx');
    fs.mkdirSync(schemaDirA, {recursive: true});
    fs.mkdirSync(schemaDirB, {recursive: true});
    fs.mkdirSync(migrationDir, {recursive: true});

    fs.writeFileSync(path.join(schemaDirA, 'items.sql'), `
      CREATE TABLE items (
        id INTEGER PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('open', 'closed'))
      );
      CREATE INDEX idx_items_status ON items(status DESC);
    `);
    fs.writeFileSync(path.join(schemaDirB, 'items.sql'), `
      CREATE TABLE items (
        id INTEGER PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('open', 'closed'))
      );
    `);

    const dbA = new database.Database(':memory:', {schemaDir: schemaDirA, migrationDir});
    const dbB = new database.Database(':memory:', {schemaDir: schemaDirB, migrationDir});
    try {
      expect(compareDatabaseSchemas(dbA.db, dbB.db).length).toBeGreaterThan(0);
    } finally {
      dbA.close();
      dbB.close();
    }
  });

  test('migration 0017-drop-developer-verified-at.sql drops legacy verified_at column', () => {
    const sql17 = fs.readFileSync(
      root('db', 'migration', '0017-drop-developer-verified-at.sql'),
      'utf8'
    );
    expect(database.classifyMigrationSql(sql17)).toBe('destructive');

    const preSchemaDir = path.join(tmpDir, 'pre-schema-0017');
    const preMigrationDir = path.join(tmpDir, 'pre-migration-0017');
    fs.mkdirSync(preSchemaDir, {recursive: true});
    fs.mkdirSync(preMigrationDir, {recursive: true});
    for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
      if (!file.endsWith('.sql')) continue;
      let schemaSql = fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
      if (file === 'developers.sql') {
        schemaSql = schemaSql.replace(
          /created_at INTEGER NOT NULL,/,
          'verified_at INTEGER,\n  created_at INTEGER NOT NULL,'
        );
      }
      fs.writeFileSync(path.join(preSchemaDir, file), schemaSql);
    }
    for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
      if (file === '0017-drop-developer-verified-at.sql') continue;
      fs.copyFileSync(
        path.join(database.MIGRATION_DIR, file),
        path.join(preMigrationDir, file)
      );
    }

    const dbFile = path.join(tmpDir, 'drop-verified-at.sqlite');
    const preDb = new database.Database(dbFile, {
      schemaDir: preSchemaDir,
      migrationDir: preMigrationDir,
      now: 1000,
    });
    preDb.db.exec(
      'INSERT INTO agents (slug, name, status, updated_at) ' +
      "VALUES ('alpha', 'Alpha', 'qualified', 1000);" +
      'INSERT INTO developers ' +
      '(agent_id, github_login, smogon_id, smogon_username, verified_at, created_at) ' +
      "VALUES (1, 'alice', 101, 'alice', 1500, 1000);"
    );
    preDb.close();

    const migrated = new database.Database(dbFile, {now: 2000});
    const fresh = new database.Database(':memory:', {now: 2000});
    try {
      expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);
      expect(migrated.getDeveloperByGitHub('alice')?.smogonId).toBe(101);
    } finally {
      migrated.close();
      fresh.close();
    }
  });

  test('migration 0033-drop-agent-ladder-stats-streaks.sql drops legacy streak columns', () => {
    const sql33 = fs.readFileSync(
      root('db', 'migration', '0033-drop-agent-ladder-stats-streaks.sql'),
      'utf8'
    );
    expect(database.classifyMigrationSql(sql33)).toBe('destructive');

    const preSchemaDir = path.join(tmpDir, 'pre-schema-0033');
    const preMigrationDir = path.join(tmpDir, 'pre-migration-0033');
    fs.mkdirSync(preSchemaDir, {recursive: true});
    fs.mkdirSync(preMigrationDir, {recursive: true});
    for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
      if (!file.endsWith('.sql')) continue;
      let schemaSql = fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
      if (file === 'agent-ladder-stats.sql') {
        schemaSql = restoreLegacyAgentStreakCols(schemaSql, true);
      }
      fs.writeFileSync(path.join(preSchemaDir, file), schemaSql);
    }
    for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
      if (file === '0033-drop-agent-ladder-stats-streaks.sql') continue;
      fs.copyFileSync(
        path.join(database.MIGRATION_DIR, file),
        path.join(preMigrationDir, file)
      );
    }

    const dbFile = path.join(tmpDir, 'drop-agent-streaks.sqlite');
    const preDb = new database.Database(dbFile, {
      schemaDir: preSchemaDir,
      migrationDir: preMigrationDir,
      now: 1000,
    });
    preDb.db.exec(
      'INSERT INTO ladders (id, slot, name, format, version, team, min, status, created_at) ' +
      "VALUES ('gen1ou20261109', 'rby', 'RBY', 'gen1ou', '0.11.0', " +
      "'harvested', 2, 'active', 1000);" +
      'INSERT INTO agents (slug, name, status, updated_at) ' +
      "VALUES ('alpha', 'Alpha', 'qualified', 1000);" +
      'INSERT INTO agent_ladder_stats (' +
      '  ladder_id, agent_id, best_rank, max_elo, top1_total_seconds,' +
      '  current_win_streak, current_loss_streak, max_win_streak, max_loss_streak,' +
      '  current_unbeaten_streak, current_winless_streak, max_unbeaten_streak, max_winless_streak' +
      ") VALUES ('gen1ou20261109', 1, 1, 1680, 3600, 4, 0, 7, 2, 5, 1, 9, 3);"
    );
    preDb.close();

    const migrated = new database.Database(dbFile, {now: 2000});
    const fresh = new database.Database(':memory:', {now: 2000});
    try {
      expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);
      expect(migrated.getAgentLadderStats('gen1ou20261109', 1)).toMatchObject({
        bestRank: 1,
        maxElo: 1680,
        top1TotalSeconds: 3600,
      });
    } finally {
      migrated.close();
      fresh.close();
    }
  });

  test('migration 0035-ps-ladders-ranks.sql preserves cached #1 snapshots at rank 1', () => {
    const sql35 = fs.readFileSync(
      root('db', 'migration', '0035-ps-ladders-ranks.sql'),
      'utf8'
    );
    expect(database.classifyMigrationSql(sql35)).toBe('destructive');

    const preSchemaDir = path.join(tmpDir, 'pre-schema-0035');
    const preMigrationDir = path.join(tmpDir, 'pre-migration-0035');
    fs.mkdirSync(preSchemaDir, {recursive: true});
    fs.mkdirSync(preMigrationDir, {recursive: true});
    for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
      if (!file.endsWith('.sql')) continue;
      if (file === 'ps-ladders.sql') {
        fs.copyFileSync(
          root('db', 'migration', '0032-ps-ladders.sql'),
          path.join(preSchemaDir, file)
        );
      } else {
        fs.copyFileSync(path.join(database.SCHEMA_DIR, file), path.join(preSchemaDir, file));
      }
    }
    for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
      if (file === '0035-ps-ladders-ranks.sql') continue;
      fs.copyFileSync(
        path.join(database.MIGRATION_DIR, file),
        path.join(preMigrationDir, file)
      );
    }

    const dbFile = path.join(tmpDir, 'ps-ladders-ranks.sqlite');
    const preDb = new database.Database(dbFile, {
      schemaDir: preSchemaDir,
      migrationDir: preMigrationDir,
      now: 1000,
    });
    preDb.db.exec(
      'INSERT INTO ladders (id, slot, name, format, version, team, min, status, created_at) ' +
      "VALUES ('gen1ou20261109', 'rby', 'RBY', 'gen1ou', '0.11.0', " +
      "'harvested', 2, 'active', 1000);" +
      'INSERT INTO ps_ladders (ladder_id, format, elo, rpr, rprd, gxe, username, fetched_at) ' +
      "VALUES ('gen1ou20261109', 'gen1ou', 1612, 1786, 32, 81.9, 'SpaceHunterX', 1500);"
    );
    preDb.close();

    const migrated = new database.Database(dbFile, {now: 2000});
    const fresh = new database.Database(':memory:', {now: 2000});
    try {
      expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);
      expect(migrated.getPsLadders('gen1ou20261109')).toEqual([{
        ladderId: 'gen1ou20261109',
        rank: 1,
        format: 'gen1ou',
        elo: 1612,
        rpr: 1786,
        rprd: 32,
        gxe: 81.9,
        username: 'SpaceHunterX',
        fetchedAt: 1500,
      }]);
    } finally {
      migrated.close();
      fresh.close();
    }
  });

  test('migrations 0036 + 0037 convert pinned_ladder_id to 100% matchmaking weight', () => {
    const sql36 = fs.readFileSync(
      root('db', 'migration', '0036-matchmaking-weights.sql'),
      'utf8'
    );
    const sql37 = fs.readFileSync(
      root('db', 'migration', '0037-drop-pinned-ladder.sql'),
      'utf8'
    );
    expect(database.classifyMigrationSql(sql36)).toBe('additive');
    expect(database.classifyMigrationSql(sql37)).toBe('destructive');

    const preSchemaDir = path.join(tmpDir, 'pre-schema-0036');
    const preMigrationDir = path.join(tmpDir, 'pre-migration-0036');
    fs.mkdirSync(preSchemaDir, {recursive: true});
    fs.mkdirSync(preMigrationDir, {recursive: true});
    for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
      if (!file.endsWith('.sql')) continue;
      const content = fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
      fs.writeFileSync(path.join(preSchemaDir, file), restorePreWeightSchema(file, content, true));
    }
    for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
      if (
        file === '0036-matchmaking-weights.sql' ||
        file === '0037-drop-pinned-ladder.sql'
      ) continue;
      fs.copyFileSync(
        path.join(database.MIGRATION_DIR, file),
        path.join(preMigrationDir, file)
      );
    }

    const dbFile = path.join(tmpDir, 'pinned-to-weight.sqlite');
    const preDb = new database.Database(dbFile, {
      schemaDir: preSchemaDir,
      migrationDir: preMigrationDir,
      now: 1000,
    });
    preDb.db.exec(
      'INSERT INTO ladders (id, slot, name, format, version, team, min, status, created_at) ' +
      "VALUES ('gen1ou20261109', 'rby', 'RBY', 'gen1ou', '0.11.0', " +
      "'harvested', 2, 'active', 1000);" +
      'INSERT INTO config (id, smoke_tests_per_cycle, smoke_test_cycle_interval, ' +
      "updated_at, pinned_ladder_id) VALUES (1, 2, 3, 1500, 'gen1ou20261109');"
    );
    preDb.close();

    const migrated = new database.Database(dbFile, {now: 2000});
    const fresh = new database.Database(':memory:', {now: 2000});
    try {
      expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);
      expect(migrated.getLadderWeights()).toEqual({gen1ou20261109: 100});
      expect(migrated.getSmokeCadence()).toEqual({maxPerCycle: 2, everyCycles: 3});
    } finally {
      migrated.close();
      fresh.close();
    }
  });

  test('migration 0025-eligibility-notifications.sql backfills currently eligible open ladders',
    () => {
      const sql25 = fs.readFileSync(
        root('db', 'migration', '0025-eligibility-notifications.sql'),
        'utf8'
      );
      expect(database.classifyMigrationSql(sql25)).toBe('additive');

      const preSchemaDir = path.join(tmpDir, 'pre-schema-0025');
      const preMigrationDir = path.join(tmpDir, 'pre-migration-0025');
      fs.mkdirSync(preSchemaDir, {recursive: true});
      fs.mkdirSync(preMigrationDir, {recursive: true});
      for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
        if (!file.endsWith('.sql') || file === 'eligibility-notifications.sql') continue;
        fs.copyFileSync(path.join(database.SCHEMA_DIR, file), path.join(preSchemaDir, file));
      }
      for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
        if (file === '0025-eligibility-notifications.sql') continue;
        fs.copyFileSync(
          path.join(database.MIGRATION_DIR, file),
          path.join(preMigrationDir, file)
        );
      }

      const now = Math.floor(Date.now() / 1000);
      const dbFile = path.join(tmpDir, 'eligibility-notifications.sqlite');
      const preDb = new database.Database(dbFile, {
        schemaDir: preSchemaDir,
        migrationDir: preMigrationDir,
        now,
      });
      preDb.syncLadders(database.LADDERS_FILE, now - 30 * 86400);
      preDb.syncProjectsFromYaml(`
        - name: Alpha
          active: 2026
          arena:
            owners:
              alice: alice.1001
        - name: Banned
          active: 2026
          arena:
            owners:
              mallory: mallory.1002
      `, undefined, now - 30 * 86400);
      preDb.setAgentLadders('alpha', ['rby', 'adv', 'sv', 'rand'], now - 30 * 86400);
      preDb.setAgentLadders('banned', ['rby'], now - 30 * 86400);
      preDb.linkDeveloperDiscord('alice', '1001', 'alice');
      preDb.linkDeveloperDiscord('mallory', '1002', 'mallory');
      preDb.db.prepare("UPDATE developers SET smogon_standing = 'bad' WHERE github_login = ?")
        .run('mallory');

      const alpha = preDb.getAgentBySlug('alpha')!;
      // RBY: activated 20d ago and ranked -> already eligible (must backfill after_version_id).
      // ADV: qualified, never submitted -> already eligible (must backfill after_version_id = 0).
      // SV: activated 3d ago and ranked -> still on 14d cooldown (must NOT backfill).
      // RAND: activated 20d ago, still provisional -> blocked (must NOT backfill).
      // VGC: not qualified -> must NOT backfill.
      preDb.db.prepare(`
        INSERT INTO agent_versions (
          id, agent_id, version, package, url, sha256, ladders_json, tournaments_json,
          smoke_status, submitted_at, activated_at, notified
        ) VALUES
          (10, ?, '1.0', 'bundle', 'https://example.com/1.tar.zst', ?, '["gen1ou20261109"]', '[]',
           'passed', ?, ?, 1),
          (11, ?, '1.1', 'bundle', 'https://example.com/2.tar.zst', ?, '["gen9ou20261109"]', '[]',
           'passed', ?, ?, 1),
          (12, ?, '1.2', 'bundle', 'https://example.com/3.tar.zst', ?,
           '["gen9randombattle20261109"]', '[]', 'passed', ?, ?, 1)
      `).run(
        alpha.id, 'a'.repeat(64), now - 20 * 86400, now - 20 * 86400,
        alpha.id, 'b'.repeat(64), now - 3 * 86400, now - 3 * 86400,
        alpha.id, 'c'.repeat(64), now - 20 * 86400, now - 20 * 86400
      );
      preDb.db.prepare(`
        INSERT INTO ladder_entries (ladder_id, version_id, role, se, ranked_at, started_at) VALUES
          ('gen1ou20261109', 10, 'champion', 20.0, ?, ?),
          ('gen9ou20261109', 11, 'champion', 20.0, ?, ?),
          ('gen9randombattle20261109', 12, 'champion', 45.0, NULL, ?)
      `).run(
        now - 18 * 86400, now - 20 * 86400,
        now - 2 * 86400, now - 3 * 86400,
        now - 20 * 86400
      );
      preDb.close();

      const migrated = new database.Database(dbFile, {now});
      const fresh = new database.Database(':memory:', {now});
      try {
        expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);
        const rows = migrated.db.prepare(`
          SELECT agent_id, ladder_id, after_version_id
          FROM eligibility_notifications
          ORDER BY agent_id ASC, ladder_id ASC
        `).all() as Array<{agent_id: number; ladder_id: string; after_version_id: number}>;
        expect(rows).toEqual([
          {agent_id: alpha.id, ladder_id: 'gen1ou20261109', after_version_id: 10},
          {agent_id: alpha.id, ladder_id: 'gen3ou20261109', after_version_id: 0},
        ]);

        // Zero retroactive DMs right after deploy.
        expect(migrated.getPendingEligibilityDms(now)).toEqual([]);

        // Once SV's 14d cooldown finishes, SV becomes pending.
        expect(migrated.getPendingEligibilityDms(now + 12 * 86400)).toEqual([
          {
            agentId: alpha.id,
            agentSlug: 'alpha',
            agentName: 'Alpha',
            ownerDiscordIds: ['1001'],
            ladders: [
              {ladderId: 'gen9ou20261109', ladderName: 'SV', afterVersionId: 11},
            ],
          },
        ]);

        // Once RAND clears provisional status, both SV and RAND are pending.
        migrated.db.prepare(
          'UPDATE ladder_entries SET se = 25.0, ranked_at = ? WHERE version_id = 12'
        ).run(now + 12 * 86400);
        expect(migrated.getPendingEligibilityDms(now + 12 * 86400)[0].ladders).toEqual([
          {ladderId: 'gen9ou20261109', ladderName: 'SV', afterVersionId: 11},
          {ladderId: 'gen9randombattle20261109', ladderName: 'RAND', afterVersionId: 12},
        ]);
      } finally {
        migrated.close();
        fresh.close();
      }
    });

  test('migrations 0026 + 0027 backfill unbeaten/winless streaks accurately', () => {
    const sql26 = fs.readFileSync(
      root('db', 'migration', '0026-unbeaten-winless-streaks.sql'),
      'utf8'
    );
    const sql27 = fs.readFileSync(
      root('db', 'migration', '0027-backfill-unbeaten-winless-streaks.sql'),
      'utf8'
    );
    expect(database.classifyMigrationSql(sql26)).toBe('additive');
    expect(database.classifyMigrationSql(sql27)).toBe('destructive');

    const preSchemaDir = path.join(tmpDir, 'pre-schema-0026');
    const preMigrationDir = path.join(tmpDir, 'pre-migration-0026');
    fs.mkdirSync(preSchemaDir, {recursive: true});
    fs.mkdirSync(preMigrationDir, {recursive: true});
    const stripNewCols = (s: string) => {
      const re = new RegExp(
        '^\\s*(?:current_unbeaten_streak|current_winless_streak|' +
        'max_unbeaten_streak|max_winless_streak|' +
        'low_unbeaten_streak|high_unbeaten_streak|' +
        'low_max_unbeaten_streak|high_max_unbeaten_streak)\\b[^\\n]*\\n',
        'gm'
      );
      return s.replace(re, '');
    };
    for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
      if (!file.endsWith('.sql')) continue;
      let content = fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
      if (file === 'agent-ladder-stats.sql') content = restoreLegacyAgentStreakCols(content);
      content = restorePreWeightSchema(file, content, true);
      fs.writeFileSync(path.join(preSchemaDir, file), stripNewCols(content));
    }
    for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
      if (
        file === '0026-unbeaten-winless-streaks.sql' ||
        file === '0027-backfill-unbeaten-winless-streaks.sql' ||
        file === '0033-drop-agent-ladder-stats-streaks.sql' ||
        file === '0036-matchmaking-weights.sql' ||
        file === '0037-drop-pinned-ladder.sql'
      ) continue;
      fs.copyFileSync(
        path.join(database.MIGRATION_DIR, file),
        path.join(preMigrationDir, file)
      );
    }

    const now = 1_760_000_000;
    const dbFile = path.join(tmpDir, 'unbeaten-backfill.sqlite');
    const preDb = new database.Database(dbFile, {
      schemaDir: preSchemaDir,
      migrationDir: preMigrationDir,
      now,
    });
    preDb.syncLadders(database.LADDERS_FILE, now - 1000);
    preDb.syncProjectsFromYaml(`
      - name: Alpha
        active: 2026
        arena:
          owners:
            alice: alice.1001
      - name: Beta
        active: 2026
        arena:
          owners:
            bob: bob.1002
    `, undefined, now - 1000);
    const alpha = preDb.getAgentBySlug('alpha')!;
    const beta = preDb.getAgentBySlug('beta')!;
    const lid = 'gen1ou20261109';
    preDb.db.prepare(`
      INSERT INTO agent_versions (
        id, agent_id, version, package, url, sha256, ladders_json, tournaments_json,
        smoke_status, submitted_at, activated_at, notified
      ) VALUES
        (1, ?, '1.0', 'bundle', 'https://example.com/a1.tar.zst', ?, ?, '[]', 'passed', ?, ?, 1),
        (2, ?, '1.1', 'bundle', 'https://example.com/a2.tar.zst', ?, ?, '[]', 'passed', ?, ?, 1),
        (3, ?, '1.0', 'bundle', 'https://example.com/b1.tar.zst', ?, ?, '[]', 'passed', ?, ?, 1)
    `).run(
      alpha.id, 'a'.repeat(64), JSON.stringify([lid]), now - 900, now - 900,
      alpha.id, 'b'.repeat(64), JSON.stringify([lid]), now - 800, now - 800,
      beta.id, 'c'.repeat(64), JSON.stringify([lid]), now - 900, now - 900
    );
    preDb.db.prepare(`
      INSERT INTO ladder_entries (ladder_id, version_id, role, matches, started_at) VALUES
        (?, 1, 'retired', 4, ?),
        (?, 2, 'champion', 3, ?),
        (?, 3, 'champion', 5, ?)
    `).run(lid, now - 900, lid, now - 800, lid, now - 900);
    preDb.db.prepare(`
      INSERT INTO agent_ladder_stats (ladder_id, agent_id) VALUES (?, ?), (?, ?)
    `).run(lid, alpha.id, lid, beta.id);
    preDb.db.prepare(`
      INSERT INTO pair_aggregates (ladder_id, low_version_id, high_version_id) VALUES
        (?, 1, 2), (?, 1, 3), (?, 2, 3)
    `).run(lid, lid, lid);

    const insMatch = preDb.db.prepare(`
      INSERT INTO matches (
        id, ladder_id, p1_version_id, p2_version_id, seed,
        game1_outcome, game2_outcome, category,
        game1_turns, game2_turns, game1_end_reason, game2_end_reason,
        p1_game1_peak_ram, p1_game2_peak_ram, p2_game1_peak_ram, p2_game2_peak_ram,
        p1_game1_bank_seconds, p1_game2_bank_seconds, p2_game1_bank_seconds, p2_game2_bank_seconds,
        p1_game1_mean_turn_millis, p1_game2_mean_turn_millis,
        p2_game1_mean_turn_millis, p2_game2_mean_turn_millis,
        completed_at
      ) VALUES (
        ?, ?, ?, ?, '1,2,3,4',
        'W', 'W', ?,
        10, 10, 'win', 'win',
        50, 50, 50, 50,
        100, 100, 100, 100,
        5, 5, 5, 5,
        ?
      )
    `);
    // Inter-project history for Alpha (v1 then v2) vs Beta (v3):
    // m1: v1 vs v3 -> WW (Alpha W, Beta L)
    // m2: v1 vs v3 -> WL (Alpha T, Beta T)
    // m3: v1 vs v2 -> LL (civil war! v1 L, v2 W; MUST NOT affect agent_ladder_stats!)
    // m4: v3 vs v1 -> LL (v3 L -> Alpha v1 W!)
    // m5: v2 vs v3 -> WT (Alpha v2 W, Beta L)
    // m6: v2 vs v3 -> WL (Alpha v2 T, Beta T)
    //
    // Expected:
    // - Alpha family (m1 W, m2 T, m4 W, m5 W, m6 T): curU=5, maxU=5, curN=1, maxN=1
    // - Beta family  (m1 L, m2 T, m4 L, m5 L, m6 T): curU=1, maxU=1, curN=5, maxN=5
    // - v1 entry     (m1 W, m2 T, m3 L, m4 W):       curU=1, maxU=2, curN=0, maxN=2
    // - v2 entry     (m3 W, m5 W, m6 T):             curU=3, maxU=3, curN=1, maxN=1
    // - pair (1, 3)  (m1 W, m2 T, m4 W):             lowU=3, maxLowU=3, highU=0, maxHighU=1
    // - pair (2, 3)  (m5 W, m6 T):                   lowU=2, maxLowU=2, highU=1, maxHighU=1
    insMatch.run('m1', lid, 1, 3, 'WW', now - 60);
    insMatch.run('m2', lid, 1, 3, 'WL', now - 50);
    insMatch.run('m3', lid, 1, 2, 'LL', now - 40);
    insMatch.run('m4', lid, 3, 1, 'LL', now - 30);
    insMatch.run('m5', lid, 2, 3, 'WT', now - 20);
    insMatch.run('m6', lid, 2, 3, 'WL', now - 10);
    preDb.close();

    const migrated = new database.Database(dbFile, {now});
    const fresh = new database.Database(':memory:', {now});
    try {
      expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);

      const entries = migrated.getLeaderboardEntries(lid);
      const v1 = entries.find(e => e.versionId === 1)!;
      expect(v1.currentUnbeatenStreak).toBe(1);
      expect(v1.maxUnbeatenStreak).toBe(2);
      expect(v1.currentWinlessStreak).toBe(0);
      expect(v1.maxWinlessStreak).toBe(2);

      const v2 = entries.find(e => e.versionId === 2)!;
      expect(v2.currentUnbeatenStreak).toBe(3);
      expect(v2.maxUnbeatenStreak).toBe(3);
      expect(v2.currentWinlessStreak).toBe(1);
      expect(v2.maxWinlessStreak).toBe(1);

      const pairs = migrated.getPairAggregatesForLadder(lid);
      const p13 = pairs.find(p => p.lowVersionId === 1 && p.highVersionId === 3)!;
      expect(p13.lowUnbeatenStreak).toBe(3);
      expect(p13.lowMaxUnbeatenStreak).toBe(3);
      expect(p13.highUnbeatenStreak).toBe(0);
      expect(p13.highMaxUnbeatenStreak).toBe(1);

      const p23 = pairs.find(p => p.lowVersionId === 2 && p.highVersionId === 3)!;
      expect(p23.lowUnbeatenStreak).toBe(2);
      expect(p23.lowMaxUnbeatenStreak).toBe(2);
      expect(p23.highUnbeatenStreak).toBe(1);
      expect(p23.highMaxUnbeatenStreak).toBe(1);
    } finally {
      migrated.close();
      fresh.close();
    }
  });
});

describe('competitor saved teams lifecycle', () => {
  let db: database.Database;

  beforeEach(() => {
    db = new database.Database(':memory:');
    db.syncLadders(database.LADDERS_FILE, 1_760_000_000);
    db.db.prepare("DELETE FROM ladders WHERE id = 'gen9championsvgc2026regmd'").run();
    db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = 'gen9championsvgc2026regmc'")
      .run();
    db.syncProjectsFromYaml(`
      - name: 0 ERROR
        active: 2026
        arena:
          owners:
            pre: pre.10544
    `, undefined, 1_760_000_000);
    db.setAgentLadders('0-error', database.ALL_SLOTS, 1_760_000_000);
  });

  afterEach(() => {
    db.close();
  });

  test('replaces or clears saved teams on a pools ladder', () => {
    const agent = db.getAgentBySlug('0-error')!;
    db.replaceSavedTeams(
      'gen9championsvgc2026regmc',
      agent.id,
      ['t1', 't2', 't3'],
      1_760_000_010
    );
    expect(db.getTeamsForAgentLadder('gen9championsvgc2026regmc', agent.id, 'saved')).toEqual([
      't1', 't2', 't3',
    ]);

    db.clearSavedTeams('gen9championsvgc2026regmc', agent.id);
    expect(db.getTeamsForAgentLadder('gen9championsvgc2026regmc', agent.id, 'saved')).toEqual([]);
  });

  test('promotes saved teams to pending on submission then purges on smoke failure', () => {
    const agent = db.getAgentBySlug('0-error')!;
    const dev = db.getDeveloperByGitHub('pre')!;
    db.replaceSavedTeams('gen9championsvgc2026regmc', agent.id, ['s1', 's2'], 1_760_000_020);

    const created = db.createSubmission({
      agentId: agent.id,
      developerId: dev.id,
      version: '1.0.0',
      package: 'oci',
      url: 'ghcr.io/pkmn/0-error:1.0.0',
      sha256: 'a'.repeat(64),
      ladderIds: ['gen9championsvgc2026regmc'],
      teamsByLadder: {gen9championsvgc2026regmc: ['p1', 'p2', 'p3']},
      now: 1_760_000_030,
    });

    expect(db.getTeamsForAgentLadder('gen9championsvgc2026regmc', agent.id, 'saved')).toEqual([]);
    expect(db.getTeamsForAgentLadder('gen9championsvgc2026regmc', agent.id, 'pending')).toEqual([
      'p1', 'p2', 'p3',
    ]);

    db.applySubmissionStatus({
      versionId: created.id,
      smokeStatus: 'failed',
      smokeError: 'boom',
      now: 1_760_000_040,
    });
    expect(db.getTeamsForAgentLadder('gen9championsvgc2026regmc', agent.id)).toEqual([]);
  });
});

describe('ladders configuration', () => {
  test('syncs canonical config/ladders.yml with inferred slots', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLadders(database.LADDERS_FILE, 1_760_000_000);
      expect(db.getActiveLadders()).toHaveLength(4);
      expect(db.getLadder('gen9championsvgc2026regmc')).toMatchObject({
        id: 'gen9championsvgc2026regmc',
        slot: 'vgc',
        name: 'Reg M-C',
        format: 'gen9championsvgc2026regmc',
        version: '0.11.0',
        team: 'pools',
        min: 4,
        discord: '1564121375558340768',
        status: 'settling',
      });
      expect(db.getCurrentLadders().map(l => ({
        id: l.id,
        slot: l.slot,
        name: l.name,
        format: l.format,
        version: l.version,
        team: l.team,
        min: l.min,
        discord: l.discord,
        status: l.status,
      }))).toEqual([
        {
          id: 'gen1ou20261109',
          slot: 'rby',
          name: 'RBY',
          format: 'gen1ou',
          version: '0.11.0',
          team: 'harvested',
          min: 2,
          discord: '1563716887131459685',
          status: 'active',
        },
        {
          id: 'gen3ou20261109',
          slot: 'adv',
          name: 'ADV',
          format: 'gen3ou',
          version: '0.11.0',
          team: 'harvested',
          min: 2,
          discord: '1563717163481825472',
          status: 'active',
        },
        {
          id: 'gen9ou20261109',
          slot: 'sv',
          name: 'SV',
          format: 'gen9ou',
          version: '0.11.0',
          team: 'harvested',
          min: 2,
          discord: '1563717708720377977',
          status: 'active',
        },
        {
          id: 'gen9randombattle20261109',
          slot: 'rand',
          name: 'RAND',
          format: 'gen9randombattle',
          version: '0.11.0',
          team: 'random',
          min: 2,
          discord: '1563718027994992752',
          status: 'active',
        },
        {
          id: 'gen9championsvgc2026regmd',
          slot: 'vgc',
          name: 'Reg M-D',
          format: 'gen9championsvgc2026regmd',
          version: '0.11.3',
          team: 'pools',
          min: 4,
          discord: '1564121375558340768',
          status: 'upcoming',
        },
      ]);
    } finally {
      db.close();
    }
  });

  test('rejects pools ladders missing a positive teams count', () => {
    expect(() => database.parseLaddersYaml(`
- name: VGC
  format: gen9championsvgc2026regmc
  version: '0.11.0'
  id: gen9championsvgc2026regmc
  team: pools
  status: active
`)).toThrow(/must specify a positive teams count/);
  });

  test('derives minimum active agents strictly from team mode (4 for pools, 2 otherwise)', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLaddersFromYaml(`
- name: VGC
  format: gen9championsvgc2026regmc
  id: gen9championsvgc2026regmc
  team: pools
  status: active
  teams: 20
- name: RBY
  format: gen1ou
  id: gen1ou20261109
  team: harvested
  status: active
- name: RAND
  format: gen9randombattle
  id: gen9randombattle20261109
  team: random
  status: active
`, 1_760_000_000);
      expect(db.getLadder('gen9championsvgc2026regmc')?.min).toBe(4);
      expect(db.getLadder('gen1ou20261109')?.min).toBe(2);
      expect(db.getLadder('gen9randombattle20261109')?.min).toBe(2);
    } finally {
      db.close();
    }
  });

  test('rejects multiple current ladders sharing the same slot', () => {
    expect(() => database.parseLaddersYaml(`
- name: VGC
  format: gen9championsvgc2026regmc
  version: '0.11.0'
  id: gen9championsvgc2026regmc
  team: pools
  status: active
  teams: 20
- name: VGC
  format: gen9championsvgc2026regmd
  version: '0.11.0'
  id: gen9championsvgc2026regmd
  team: pools
  status: active
  teams: 20
`)).toThrow(/Multiple current ladders configured for slot "vgc"/);
  });

  test('infers slot from format or explicit slot for bare ruleset names', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLaddersFromYaml(`
- name: Reg M-C
  format: gen9championsvgc2026regmc
  id: gen9championsvgc2026regmc
  team: pools
  status: settling
  teams: 20
- name: Reg M-D
  slot: vgc
  format: gen9championsvgc2026regmd
  id: gen9championsvgc2026regmd
  team: pools
  status: upcoming
  teams: 20
`, 1_760_000_000);
      expect(db.getLadder('gen9championsvgc2026regmc')?.slot).toBe('vgc');
      expect(db.getLadder('gen9championsvgc2026regmc')?.name).toBe('Reg M-C');
      expect(db.getLadder('gen9championsvgc2026regmd')?.slot).toBe('vgc');
      expect(db.getLadder('gen9championsvgc2026regmd')?.name).toBe('Reg M-D');
    } finally {
      db.close();
    }
  });

  test('formatLadderFullName prefixes bare ruleset names with uppercase slot', () => {
    expect(database.formatLadderFullName({slot: 'vgc', name: 'Reg M-C'})).toBe('VGC (Reg M-C)');
    expect(database.formatLadderFullName({slot: 'vgc', name: 'VGC'})).toBe('VGC');
    expect(database.formatLadderFullName({slot: 'vgc', name: 'VGC (Reg M-C)'}))
      .toBe('VGC (Reg M-C)');
    expect(database.formatLadderFullName({slot: 'rby', name: 'RBY'})).toBe('RBY');
  });

  test('syncs archived seasons alongside active slot replacements', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLaddersFromYaml(`
- name: VGC 2026 Reg M-C
  format: gen9championsvgc2026regmc
  version: '0.11.0'
  id: gen9championsvgc2026regmc
  team: pools
  status: archived
  teams: 20
- name: VGC
  format: gen9championsvgc2026regmd
  version: '0.11.0'
  id: gen9championsvgc2026regmd
  team: pools
  status: active
  teams: 20
`, 1_765_000_000);

      const currentVgc = db.getActiveLadderBySlot('vgc')!;
      expect(currentVgc.id).toBe('gen9championsvgc2026regmd');
      expect(currentVgc.teams).toBe(20);
      const old = db.getLadder('gen9championsvgc2026regmc')!;
      expect(old.slot).toBe('vgc');
      expect(old.status).toBe('archived');
      expect(old.name).toBe('VGC 2026 Reg M-C');
      expect(old.archivedAt).toBe(1_765_000_000);
    } finally {
      db.close();
    }
  });

  test('preserves rotated archived ladder titles across subsequent YAML syncs', () => {
    const db = new database.Database(':memory:');
    try {
      const laddersYaml = `
- name: VGC
  format: gen9championsvgc2026regmc
  version: '0.11.0'
  id: gen9championsvgc2026regmc
  team: pools
  teams: 20
  status: active
  min: 4
`;
      db.syncLaddersFromYaml(laddersYaml, 1_760_000_000);
      db.rotateLadder({
        oldLadderId: 'gen9championsvgc2026regmc',
        archivedName: 'VGC 2026 Reg M-C',
        next: {id: 'gen9championsvgc2026regmd'},
        now: 1_765_000_000,
      });
      db.setLadderStatus('gen9championsvgc2026regmc', 'archived', 1_765_000_000);
      db.syncLaddersFromYaml(laddersYaml, 1_766_000_000);
      const oldVgc = db.getLadder('gen9championsvgc2026regmc')!;
      expect(oldVgc.name).toBe('VGC 2026 Reg M-C');
      expect(oldVgc.status).toBe('archived');
      expect(oldVgc.archivedAt).toBe(1_765_000_000);
    } finally {
      db.close();
    }
  });

  test('derives min agents automatically from team mode when rotating ladders', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLaddersFromYaml(`
- name: VGC
  format: gen9championsvgc2026regmc
  id: gen9championsvgc2026regmc
  team: pools
  teams: 20
  status: active
`, 1_760_000_000);
      expect(db.getLadder('gen9championsvgc2026regmc')!.version).toBe(database.SIM_VERSION);
      expect(db.getLadder('gen9championsvgc2026regmc')!.min).toBe(4);
      const rotated = db.rotateLadder({
        oldLadderId: 'gen9championsvgc2026regmc',
        archivedName: 'VGC 2026 Reg M-C',
        next: {id: 'gen9championsvgc2026regmd'},
        now: 1_765_000_000,
      });
      expect(rotated.newLadder!.min).toBe(4);
    } finally {
      db.close();
    }
  });

  function seedTwoProjectsWithFourActiveVersions(db: database.Database) {
    db.syncLaddersFromYaml(`
- name: VGC
  format: gen9championsvgc2026regmc
  version: '0.11.0'
  id: gen9championsvgc2026regmc
  team: pools
  status: active
  min: 4
  teams: 20
`, 1_760_000_000);
    db.syncProjectsFromYaml(`
- name: 0 ERROR
  active: 2026
  arena:
    owners:
      pre: pre.10544
- name: Foul Play
  active: 2026
  arena:
    owners:
      pmariglia: pmariglia.100001
`, undefined, 1_760_000_000);
    db.setAgentLadders('0-error', database.ALL_SLOTS, 1_760_000_000);
    db.setAgentLadders('foul-play', database.ALL_SLOTS, 1_760_000_000);

    const zero = db.getAgentBySlug('0-error')!;
    const fp = db.getAgentBySlug('foul-play')!;
    const ladderId = 'gen9championsvgc2026regmc';
    const dummyTeams = Array.from({length: 20}, (_, i) => `Pikachu|||static|||||||]${i}`);

    let seq = 1;
    for (const agent of [zero, fp]) {
      const sub1 = db.createSubmission({
        agentId: agent.id,
        version: '1.0.0',
        package: 'bundle',
        url: `https://github.com/pkmn/${agent.slug}-1.0.0.tar.zst`,
        sha256: String(seq++).padStart(64, '0'),
        ladderIds: [ladderId],
        teamsByLadder: {[ladderId]: dummyTeams},
        now: 1_760_000_000 + seq * 1000,
      });
      db.applySubmissionStatus({
        versionId: sub1.id,
        smokeStatus: 'passed',
        now: 1_760_000_010 + seq * 1000,
      });
      db.quarantineVersion(
        agent.slug,
        '1.0.0',
        'Transient infra glitch',
        1_760_000_020 + seq * 1000
      );
      db.refundCooldown(agent.slug, 1_760_000_025 + seq * 1000);
      const sub2 = db.createSubmission({
        agentId: agent.id,
        version: '1.1.0',
        package: 'bundle',
        url: `https://github.com/pkmn/${agent.slug}-1.1.0.tar.zst`,
        sha256: String(seq++).padStart(64, '0'),
        ladderIds: [ladderId],
        now: 1_760_000_030 + seq * 1000,
      });
      db.applySubmissionStatus({
        versionId: sub2.id,
        smokeStatus: 'passed',
        now: 1_760_000_040 + seq * 1000,
      });
      db.unquarantineVersion(agent.slug, '1.0.0', 1_760_000_050 + seq * 1000);
    }
    return ladderId;
  }

  test('counts distinct active projects rather than version rows for min gating', () => {
    const db = new database.Database(':memory:');
    try {
      const ladderId = seedTwoProjectsWithFourActiveVersions(db);
      const entries = db.getLeaderboardEntries(ladderId);
      expect(entries.filter(e => e.role !== 'retired')).toHaveLength(4);
      expect(
        arena.buildLadderMatchState({
          ladder: db.getLadder(ladderId)!,
          entries,
          pairs: db.getPairAggregatesForLadder(ladderId),
        })
      ).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('retains 14-day cooldown after self-quarantine until refunded', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLaddersFromYaml(`
- name: RAND
  format: gen9randombattle
  version: '0.11.0'
  id: gen9randombattle
  team: random
  status: active
`, 1_760_000_000);
      db.syncProjectsFromYaml(`
- name: 0 ERROR
  active: 2026
  arena:
    owners:
      pre: pre.10544
`, undefined, 1_760_000_000);
      db.setAgentLadders('0-error', database.ALL_SLOTS, 1_760_000_000);
      const zero = db.getAgentBySlug('0-error')!;
      const sub = db.createSubmission({
        agentId: zero.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
        sha256: '1'.repeat(64),
        ladderIds: ['gen9randombattle'],
        now: 1_760_001_000,
      });
      db.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: 1_760_001_010});
      db.quarantineVersion('0-error', '1.0.0', 'Self quarantine', 1_760_001_020);
      expect(db.computeAgentSubmissionStatus(zero.id, 1_760_001_025).reason).toContain(
        '14-day cooldown active'
      );
      db.refundCooldown('0-error', 1_760_001_030);
      expect(db.computeAgentSubmissionStatus(zero.id, 1_760_001_035).canSubmit).toBe(true);
    } finally {
      db.close();
    }
  });

  test('keeps outgoing ladder in settling on rotation until manually archived', () => {
    const db = new database.Database(':memory:');
    try {
      const ladderId = seedTwoProjectsWithFourActiveVersions(db);
      const rotated = db.rotateLadder({
        oldLadderId: ladderId,
        archivedName: 'VGC 2026 Reg M-C',
        next: {id: 'gen9championsvgc2026regmd'},
        now: 1_766_000_000,
      });
      expect(rotated.oldLadder.status).toBe('settling');
      expect(db.getLeaderboardEntries(ladderId).some(e => e.role !== 'retired')).toBe(true);
      db.setLadderStatus(ladderId, 'archived', 1_766_000_100);
      expect(db.getLadder(ladderId)!.status).toBe('archived');
      expect(db.getLeaderboardEntries(ladderId).every(e => e.role === 'retired')).toBe(true);
    } finally {
      db.close();
    }
  });

  test('setLadderWeights rejects non-live ladders', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLaddersFromYaml(`
- name: ADV
  format: gen3ou
  version: '0.11.0'
  id: gen3ou20261109
  team: harvested
  status: upcoming
`, 1_760_000_000);
      expect(() => db.setLadderWeights({gen3ou20261109: 50})).toThrow(/Only active or settling/);
    } finally {
      db.close();
    }
  });

  test('setLadderWeights rejects total shares exceeding 100%', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLaddersFromYaml(`
- name: RBY
  format: gen1ou
  version: '0.11.0'
  id: gen1ou20261109
  team: harvested
  status: active
- name: ADV
  format: gen3ou
  version: '0.11.0'
  id: gen3ou20261109
  team: harvested
  status: active
`, 1_760_000_000);
      expect(() => db.setLadderWeights({gen1ou20261109: 70, gen3ou20261109: 40}, 1_760_000_010))
        .toThrow(/110%/);
      expect(db.getLadderWeights()).toEqual({});
    } finally {
      db.close();
    }
  });

  test('setLadderWeights persists through settling until archive clears it', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLaddersFromYaml(`
- name: RBY
  format: gen1ou
  version: '0.11.0'
  id: gen1ou20261109
  team: harvested
  status: active
`, 1_760_000_000);
      expect(db.setLadderWeights({gen1ou20261109: 100}, 1_760_000_010))
        .toEqual({gen1ou20261109: 100});
      expect(db.getLadderWeights()).toEqual({gen1ou20261109: 100});
      db.setLadderStatus('gen1ou20261109', 'settling', 1_760_000_020);
      expect(db.getLadderWeights()).toEqual({gen1ou20261109: 100});
      db.setLadderStatus('gen1ou20261109', 'archived', 1_760_000_030);
      expect(db.getLadderWeights()).toEqual({});
    } finally {
      db.close();
    }
  });

  function withTwoActiveRbyEntrants(
    fn: (ctx: {db: database.Database; vaId: number; vbId: number}) => void
  ): void {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLaddersFromYaml(`
- name: RBY
  format: gen1ou
  version: '0.11.0'
  id: gen1ou20261109
  team: harvested
  status: active
`, 1_760_000_000);
      db.syncProjectsFromYaml(`
- name: Alpha
  active: 2026
  arena:
    owners:
      alpha-dev: alpha.1001
- name: Beta
  active: 2026
  arena:
    owners:
      beta-dev: beta.1002
`, undefined, 1_760_000_000);
      const a = db.getAgentBySlug('alpha')!;
      const b = db.getAgentBySlug('beta')!;
      db.setAgentLadders(a.id, ['rby'], 1_760_000_000);
      db.setAgentLadders(b.id, ['rby'], 1_760_000_000);
      const va = db.createSubmission({
        agentId: a.id, version: '1.0.0', package: 'bundle',
        url: 'https://example.com/a.tar.zst', sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'], now: 1_760_000_010,
      });
      const vb = db.createSubmission({
        agentId: b.id, version: '1.0.0', package: 'bundle',
        url: 'https://example.com/b.tar.zst', sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109'], now: 1_760_000_011,
      });
      db.applySubmissionStatus({versionId: va.id, smokeStatus: 'passed', now: 1_760_000_020});
      db.applySubmissionStatus({versionId: vb.id, smokeStatus: 'passed', now: 1_760_000_021});
      fn({db, vaId: va.id, vbId: vb.id});
    } finally {
      db.close();
    }
  }

  test('setLadderAgentWeights rejects out-of-range weights', () => {
    withTwoActiveRbyEntrants(({db, vaId}) => {
      expect(() => db.setLadderAgentWeights('gen1ou20261109', {[vaId]: -1}))
        .toThrow(/between 0 and 100/);
    });
  });

  test('setLadderAgentWeights rejects total shares exceeding 100%', () => {
    withTwoActiveRbyEntrants(({db, vaId, vbId}) => {
      expect(() => db.setLadderAgentWeights('gen1ou20261109', {[vaId]: 70, [vbId]: 40}))
        .toThrow(/110%/);
    });
  });

  test('setLadderAgentWeights allows 0% entrant pause', () => {
    withTwoActiveRbyEntrants(({db, vaId}) => {
      expect(db.setLadderAgentWeights('gen1ou20261109', {[vaId]: 0})).toEqual({[vaId]: 0});
    });
  });

  test('setLadderAgentWeights persists valid entrant share split', () => {
    withTwoActiveRbyEntrants(({db, vaId, vbId}) => {
      expect(db.setLadderAgentWeights('gen1ou20261109', {[vaId]: 70, [vbId]: 30}))
        .toEqual({[vaId]: 70, [vbId]: 30});
      expect(db.getLadderAgentWeights('gen1ou20261109')).toEqual({[vaId]: 70, [vbId]: 30});
    });
  });

  test('retireLadderEntry clears entrant matchmaking weight', () => {
    withTwoActiveRbyEntrants(({db, vaId, vbId}) => {
      db.setLadderAgentWeights('gen1ou20261109', {[vaId]: 60, [vbId]: 40});
      db.retireLadderEntry('gen1ou20261109', 'alpha', '1.0.0', 1_760_000_030);
      expect(db.getLadderAgentWeights('gen1ou20261109')).toEqual({[vbId]: 40});
    });
  });

  test('quarantineVersion clears entrant matchmaking weight', () => {
    withTwoActiveRbyEntrants(({db, vaId, vbId}) => {
      db.setLadderAgentWeights('gen1ou20261109', {[vaId]: 60, [vbId]: 40});
      db.quarantineVersion('beta', '1.0.0', 'crash', 1_760_000_040);
      expect(db.getLadderAgentWeights('gen1ou20261109')).toEqual({[vaId]: 60});
    });
  });

  test('getRecentMatchesForAgentOnLadders returns newest matches across multiple ladders', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLaddersFromYaml(`
- name: RBY
  format: gen1ou
  version: '0.11.0'
  id: gen1ou20261109
  team: harvested
  status: active
- name: ADV
  format: gen3ou
  version: '0.11.0'
  id: gen3ou20261109
  team: harvested
  status: active
`, 1_760_000_000);
      db.syncProjectsFromYaml(`
- name: Alpha
  arena:
    owners:
      alice: alice.1
- name: Beta
  arena:
    owners:
      bob: bob.2
`, undefined, 1_760_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders(alpha.id, ['rby', 'adv'], 1_760_000_000);
      db.setAgentLadders(beta.id, ['rby', 'adv'], 1_760_000_000);
      const vA = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/a.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109', 'gen3ou20261109'],
        now: 1_760_000_001,
      });
      const vB = db.createSubmission({
        agentId: beta.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/b.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109', 'gen3ou20261109'],
        now: 1_760_000_002,
      });
      db.applySubmissionStatus({versionId: vA.id, smokeStatus: 'passed', now: 1_760_000_003});
      db.applySubmissionStatus({versionId: vB.id, smokeStatus: 'passed', now: 1_760_000_004});
      const rec = (id: string, ladderId: string, completedAt: number) =>
        db.recordCompletedMatch({
          match: {
            id,
            ladderId,
            p1VersionId: vA.id,
            p2VersionId: vB.id,
            seed: '1,2,3,4',
            game1Outcome: 'W',
            game2Outcome: 'W',
            category: 'WW',
            game1Turns: 10,
            game2Turns: 10,
            game1EndReason: 'win',
            game2EndReason: 'win',
            p1Game1PeakRam: 100,
            p1Game2PeakRam: 100,
            p2Game1PeakRam: 100,
            p2Game2PeakRam: 100,
            p1Game1BankSeconds: 100,
            p1Game2BankSeconds: 100,
            p2Game1BankSeconds: 100,
            p2Game2BankSeconds: 100,
            p1Game1MeanTurnMillis: 10,
            p1Game2MeanTurnMillis: 10,
            p2Game1MeanTurnMillis: 10,
            p2Game2MeanTurnMillis: 10,
            completedAt,
          },
        });
      rec('m-rby-1', 'gen1ou20261109', 1_760_000_100);
      rec('m-adv-1', 'gen3ou20261109', 1_760_000_200);
      rec('m-rby-2', 'gen1ou20261109', 1_760_000_300);

      const top2 = db.getRecentMatchesForAgentOnLadders(
        alpha.id,
        ['gen1ou20261109', 'gen3ou20261109'],
        2
      );
      expect(top2.map(m => m.id)).toEqual(['m-rby-2', 'm-adv-1']);
      expect(db.getRecentMatchesForAgentOnLadders(alpha.id, [])).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('keeps settling pools ladder active when one of four projects is quarantined', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLaddersFromYaml(`
- name: VGC
  format: gen9championsvgc2026regmc
  version: '0.11.0'
  id: gen9championsvgc2026regmc
  team: pools
  status: active
  min: 4
  teams: 20
`, 1_760_000_000);
      db.syncProjectsFromYaml(`
- name: 0 ERROR
  active: 2026
  arena:
    owners:
      pre: pre.10544
- name: Foul Play
  active: 2026
  arena:
    owners:
      pmariglia: pmariglia.100001
- name: PokeChamp
  active: 2026
  arena:
    owners:
      seth: seth.100002
- name: Metamon
  active: 2026
  arena:
    owners:
      jake: jake.100003
`, undefined, 1_760_000_000);
      for (const s of ['0-error', 'foul-play', 'pokechamp', 'metamon']) {
        db.setAgentLadders(s, database.ALL_SLOTS, 1_760_000_000);
      }

      const ladderId = 'gen9championsvgc2026regmc';
      const dummyTeams = Array.from({length: 20}, (_, i) => `Pikachu|||static|||||||]${i}`);
      let seq = 1;
      for (const slug of ['0-error', 'foul-play', 'pokechamp', 'metamon']) {
        const agent = db.getAgentBySlug(slug)!;
        const sub = db.createSubmission({
          agentId: agent.id,
          version: '1.0.0',
          package: 'bundle',
          url: `https://github.com/pkmn/${slug}-1.0.0.tar.zst`,
          sha256: String(seq++).padStart(64, '0'),
          ladderIds: [ladderId],
          teamsByLadder: {[ladderId]: dummyTeams},
          now: 1_760_000_000 + seq * 1000,
        });
        db.applySubmissionStatus({
          versionId: sub.id,
          smokeStatus: 'passed',
          now: 1_760_000_010 + seq * 1000,
        });
      }

      const rotated = db.rotateLadder({
        oldLadderId: ladderId,
        archivedName: 'VGC 2026 Reg M-C',
        next: {id: 'gen9championsvgc2026regmd'},
        now: 1_766_000_000,
      });
      expect(rotated.oldLadder.status).toBe('settling');

      db.quarantineVersion('0-error', '1.0.0', 'Strategic crash', 1_766_000_100);
      const ladderAfter = db.getLadder(ladderId)!;
      expect(ladderAfter.status).toBe('settling');

      const rosterIds = new Set(db.getActiveRosterForLadder(ladderId).map(r => r.agentId));
      expect(rosterIds.size).toBe(4);
      expect(arena.buildLadderMatchState({
        ladder: ladderAfter,
        entries: db.getLeaderboardEntries(ladderId),
        pairs: db.getPairAggregatesForLadder(ladderId),
        rosterAgentIds: rosterIds,
      })).toBeDefined();
    } finally {
      db.close();
    }
  });

  test('populates full-graph covariance while excluding unavailable versions', () => {
    const entries = [
      {versionId: 10, agentId: 1, role: 'champion', elo: 1500, se: 80, matches: 4},
      {versionId: 20, agentId: 2, role: 'champion', elo: 1550, se: 80, matches: 4},
      {versionId: 30, agentId: 3, role: 'champion', elo: 1600, se: 80, matches: 4},
    ];
    const pairs = [
      {lowVersionId: 10, highVersionId: 30, ww: 1, wt: 0, split: 2, tl: 0, ll: 1},
      {lowVersionId: 20, highVersionId: 30, ww: 1, wt: 0, split: 2, tl: 0, ll: 1},
    ];
    const state = arena.buildLadderMatchState({
      ladder: {id: 'gen1ou20261109', status: 'active', min: 2},
      entries,
      pairs,
      unavailableVersionIds: new Set([30]),
    });
    expect(state).toBeDefined();
    expect(state!.activeAgentIndices).toEqual([0, 1]);
    expect(state!.covariance).toHaveLength(9);
    expect(state!.sigmaTau).toBeGreaterThanOrEqual(0);
    expect(state!.tieKappa).toBe(0);
    // Version 10 and 20 have 0 direct games, so covariance[0, 1] is strictly tighter via bridge 30
    // than their independent prior variance.
    const varDiff = state!.covariance![0] + state!.covariance![4] - 2 * state!.covariance![1];
    const priorVar = 2 * Math.pow(350 / ratings.ELO_SCALE, 2);
    expect(varDiff).toBeLessThan(priorVar * 0.5);
  });
});

describe('Smogon lookup', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function stubSmogonTooltipFetch() {
    globalThis.fetch = ((input: URL | RequestInfo, init?: RequestInit) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL ? input.toString() : input.url;
      expect(url).toContain('__scraper-token=test-token');
      if (url.includes('members/?username=pre')) {
        return Promise.resolve(new Response(null, {
          status: 303,
          headers: {location: 'https://www.smogon.com/forums/members/pre.10544/'},
        }));
      }
      if (url.includes('?tooltip=1')) {
        const hdrs = new Headers(init?.headers);
        expect(hdrs.get('accept')).toBe('application/json');
        expect(hdrs.get('x-requested-with')).toBe('XMLHttpRequest');
      }
      if (url.includes('members/10544/?tooltip=1')) {
        return Promise.resolve(new Response(JSON.stringify({
          status: 'ok',
          html: {
            content: `
              <h4 class="memberTooltip-name">
                <span class="memberTooltip-nameWrapper">
                  <a href="/forums/members/pre.10544/" class="username "
                     data-user-id="10544">pre</a>
                </span>
              </h4>`,
          },
        }), {status: 200, headers: {'content-type': 'application/json'}}));
      }
      if (url.includes('members/1/?tooltip=1')) {
        return Promise.resolve(new Response(JSON.stringify({
          status: 'ok',
          html: {
            content: `
              <h4 class="memberTooltip-name">
                <a href="/forums/members/chaos.1/" class="username ">
                  <span class="username--staff username--admin">chaos &amp; co&#039;s</span>
                </a>
              </h4>`,
          },
        }), {status: 200, headers: {'content-type': 'application/json'}}));
      }
      if (url.includes('members/666/?tooltip=1')) {
        return Promise.resolve(new Response(JSON.stringify({
          status: 'ok',
          html: {
            content: `
              <h4 class="memberTooltip-name">
                <a href="/forums/members/cheater.666/" class="username ">
                  <span class="username--banned">cheater</span>
                </a>
              </h4>`,
          },
        }), {status: 200, headers: {'content-type': 'application/json'}}));
      }
      return Promise.resolve(new Response(null, {status: 404}));
    });
  }

  test('parseIdentifier extracts IDs or usernames across formats', () => {
    expect(smogon.parseIdentifier(10544)).toEqual({id: 10544});
    expect(smogon.parseIdentifier('10544')).toEqual({id: 10544});
    expect(smogon.parseIdentifier('pre.10544')).toEqual({id: 10544, username: 'pre'});
    expect(smogon.parseIdentifier('https://www.smogon.com/forums/members/pre.10544/'))
      .toEqual({id: 10544, username: 'pre'});
    expect(smogon.parseIdentifier('/forums/members/10544/'))
      .toEqual({id: 10544, username: undefined});
    expect(smogon.parseIdentifier('Dr. Perfidious')).toEqual({username: 'Dr. Perfidious'});
  });

  test('parseIdentifier rejects out-of-range numeric Smogon IDs', () => {
    expect(() => smogon.parseIdentifier('bad.99999999999999999')).toThrow(/Invalid Smogon/);
  });

  test('lookupUser resolves usernames via 303 redirect to tooltip JSON', async () => {
    stubSmogonTooltipFetch();
    expect(await smogon.lookupUser('pre', 'test-token')).toEqual({
      id: 10544,
      username: 'pre',
      slug: 'pre',
      url: 'https://www.smogon.com/forums/members/pre.10544/',
      banned: false,
    });
  });

  test('lookupUser decodes HTML entities in staff tooltip usernames', async () => {
    stubSmogonTooltipFetch();
    expect(await smogon.lookupUser(1, 'test-token')).toEqual({
      id: 1,
      username: "chaos & co's",
      slug: 'chaos',
      url: 'https://www.smogon.com/forums/members/chaos.1/',
      banned: false,
    });
  });

  test('lookupUser flags banned Smogon accounts', async () => {
    stubSmogonTooltipFetch();
    const banned = await smogon.lookupUser('cheater.666', 'test-token');
    expect(banned.banned).toBe(true);
  });

  test('lookupUser refuses off-domain redirects before leaking scraper token', async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (input: string | URL | Request) => {
      const u = typeof input === 'string'
        ? input
        : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(u);
      return Promise.resolve(
        new Response('', {status: 302, headers: {location: 'https://evilsmogon.com/steal'}})
      );
    };
    await expect(smogon.lookupUser(10544, 'super-secret-smogon-tok'))
      .rejects.toThrow(/non-Smogon URL/);
    expect(requestedUrls.some(u => u.includes('evilsmogon.com'))).toBe(false);
  });

  test('lookupUser rejects Smogon redirects specifying a non-default port', async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (input: string | URL | Request) => {
      const u = typeof input === 'string'
        ? input
        : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(u);
      return Promise.resolve(
        new Response('', {
          status: 302,
          headers: {location: 'https://www.smogon.com:8443/forums/members/pre.10544/'},
        })
      );
    };
    await expect(smogon.lookupUser(10544, 'super-secret-smogon-tok'))
      .rejects.toThrow(/non-Smogon URL/);
    expect(requestedUrls.some(u => u.includes(':8443'))).toBe(false);
  });

  test('lookupUser rejects Smogon redirects containing userinfo credentials', async () => {
    globalThis.fetch = () => Promise.resolve(
      new Response('', {
        status: 302,
        headers: {location: 'https://user:pass@www.smogon.com/forums/members/pre.10544/'},
      })
    );
    await expect(smogon.lookupUser(10544, 'super-secret-smogon-tok'))
      .rejects.toThrow(/non-Smogon URL/);
  });

  test('lookupUser flags captive-portal HTML responses as connectivity errors', async () => {
    globalThis.fetch = () => Promise.resolve(
      new Response('<!doctype html><html><body>Airplane Wi-Fi</body></html>', {
        status: 200,
        headers: {'content-type': 'text/html; charset=utf-8'},
      })
    );
    await expect(smogon.lookupUser(10544, 'test-token'))
      .rejects.toMatchObject({connectivity: true});
  });
});

describe('project ownership sync', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-db-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('rejects duplicate GitHub owner logins across projects', () => {
    expect(() => database.parseArenaProjects(`
- name: Alpha
  active: 2026
  arena:
    owners:
      SharedDev: pre.10544
- name: Beta
  active: 2026
  arena:
    owners:
      shareddev: other.99999
`, tmpDir)).toThrow(/GitHub owner "shareddev" is assigned to both "Alpha" and "Beta"/);
  });

  test('rejects duplicate numeric Smogon IDs across projects offline', () => {
    expect(() => database.parseArenaProjects(`
- name: Alpha
  active: 2026
  arena:
    owners:
      dev_one: old_handle.10544
- name: Beta
  active: 2026
  arena:
    owners:
      dev_two: https://www.smogon.com/forums/members/renamed_handle.10544/
`, tmpDir)).toThrow(/Smogon ID 10544 is assigned to both "Alpha" and "Beta"/);
  });

  test('rejects duplicate resolved Smogon IDs across projects during live lookup', async () => {
    const db = new database.Database(':memory:');
    try {
      await expect(db.syncProjectsFromYamlWithSmogon(`
- name: Alpha
  active: 2026
  arena:
    owners:
      dev_one: pre.10544
- name: Beta
  active: 2026
  arena:
    owners:
      dev_two: renamed_pre
`, {
        avatarsDir: tmpDir,
        lookupSmogon: () => Promise.resolve({
          id: 10544,
          username: 'renamed_pre',
          slug: 'renamed-pre',
          url: 'https://www.smogon.com/forums/members/renamed-pre.10544/',
          banned: false,
        }),
      })).rejects.toThrow(/Smogon ID 10544 \("renamed_pre"\) is assigned to both/);
    } finally {
      db.close();
    }
  });

  test('resolves initial Smogon usernames during live sync', async () => {
    const db = new database.Database(':memory:');
    try {
      const lookupCalls: Array<string | number> = [];
      await db.syncProjectsFromYamlWithSmogon(`
- name: Foul Play
  active: 2021
  arena:
    owners:
      scheibo: pre
`, {
        avatarsDir: tmpDir,
        lookupSmogon: raw => {
          lookupCalls.push(raw);
          return Promise.resolve({
            id: 10544,
            username: 'pre',
            slug: 'pre',
            url: 'https://www.smogon.com/forums/members/pre.10544/',
            banned: false,
          });
        },
        now: 1000,
      });
      expect(lookupCalls).toEqual(['pre']);
      expect(db.getDeveloperByGitHub('scheibo')).toMatchObject({
        smogonId: 10544,
        smogonUsername: 'pre',
      });
    } finally {
      db.close();
    }
  });

  test('refreshes renamed Smogon usernames by immutable numeric ID', async () => {
    const db = new database.Database(':memory:');
    try {
      let currentName = 'pre';
      const lookupCalls: Array<string | number> = [];
      const mockLookup = (raw: string | number) => {
        lookupCalls.push(raw);
        return Promise.resolve({
          id: 10544,
          username: currentName,
          slug: currentName,
          url: `https://www.smogon.com/forums/members/${currentName}.10544/`,
          banned: false,
        });
      };
      const yamlText = `
- name: Foul Play
  active: 2021
  arena:
    owners:
      scheibo: pre
`;
      await db.syncProjectsFromYamlWithSmogon(yamlText, {
        avatarsDir: tmpDir,
        lookupSmogon: mockLookup,
        now: 1000,
      });
      currentName = 'pre_new';
      lookupCalls.length = 0;
      await db.syncProjectsFromYamlWithSmogon(yamlText, {
        avatarsDir: tmpDir,
        lookupSmogon: mockLookup,
        now: 2000,
      });
      expect(lookupCalls).toEqual([10544]);
      expect(db.getDeveloperByGitHub('scheibo')).toMatchObject({
        smogonId: 10544,
        smogonUsername: 'pre_new',
      });
    } finally {
      db.close();
    }
  });

  test('marks banned Smogon owners with bad standing to block submissions', async () => {
    const db = new database.Database(':memory:');
    try {
      const yamlText = `
- name: Foul Play
  active: 2021
  arena:
    owners:
      pmariglia: pmariglia.535629
`;
      db.syncProjectsFromYaml(yamlText, tmpDir, 1000);
      db.setAgentLadders('foul-play', database.ALL_SLOTS, 1000);
      await expect(db.syncProjectsFromYamlWithSmogon(yamlText, {
        avatarsDir: tmpDir,
        lookupSmogon: () => Promise.resolve({
          id: 535629,
          username: 'pmariglia',
          slug: 'pmariglia',
          url: 'https://www.smogon.com/forums/members/pmariglia.535629/',
          banned: true,
        }),
        now: 2000,
      })).rejects.toThrow(/is banned/);
      expect(db.getDeveloperByGitHub('pmariglia')?.smogonStanding).toBe('bad');
      const fp = db.getAgentBySlug('foul-play')!;
      expect(db.computeAgentSubmissionStatus(fp.id).canSubmit).toBe(false);
      expect(db.computeAgentSubmissionStatus(fp.id).reason).toMatch(/not in good standing/);
    } finally {
      db.close();
    }
  });

  test('persists newly discovered banned owners while syncing remaining projects', async () => {
    const db = new database.Database(':memory:');
    try {
      await expect(db.syncProjectsFromYamlWithSmogon(`
- name: Bad Proj
  active: 2026
  arena:
    owners:
      badgh: 666
- name: Good Proj
  active: 2026
  arena:
    owners:
      goodgh: 777
`, {
        avatarsDir: tmpDir,
        lookupSmogon: id => Promise.resolve({
          id: Number(id),
          username: `u${String(id)}`,
          slug: `u${String(id)}`,
          url: `https://www.smogon.com/forums/members/${String(id)}/`,
          banned: Number(id) === 666,
        }),
        now: 1_760_000_100,
      })).rejects.toThrow(/is banned/);
      expect(db.getDeveloperByGitHub('badgh')?.smogonStanding).toBe('bad');
      expect(db.getAgentBySlug('good-proj')).toBeDefined();
      db.setAgentLadders('bad-proj', ['rby'], 1_760_000_105);
      db.setAgentLadders('good-proj', ['rby'], 1_760_000_105);
      db.linkDeveloperDiscord('badgh', '111111', 'baduser');
      db.linkDeveloperDiscord('goodgh', '222222', 'gooduser');
      expect(db.getCompetitorDiscordIds()).toEqual(['222222']);
    } finally {
      db.close();
    }
  });

  test('short-circuits remaining Smogon lookups after a connectivity failure', async () => {
    const db = new database.Database(':memory:');
    try {
      const attempted: Array<string | number> = [];
      await expect(db.syncProjectsFromYamlWithSmogon(`
- name: Alpha
  active: 2026
  arena:
    owners:
      dev_one: pre.10544
- name: Beta
  active: 2026
  arena:
    owners:
      dev_two: pmariglia.535629
`, {
        avatarsDir: tmpDir,
        lookupSmogon: raw => {
          attempted.push(raw);
          const err = new TypeError('fetch failed');
          return Promise.reject(err);
        },
        now: 1000,
      })).rejects.toMatchObject({connectivity: true});
      expect(attempted).toEqual([10544]);
      expect(db.getAgentBySlug('alpha')).toBeDefined();
      expect(db.getAgentBySlug('beta')).toBeDefined();
    } finally {
      db.close();
    }
  });

  test('syncs valid projects when an initial username lookup fails offline', async () => {
    const db = new database.Database(':memory:');
    try {
      await expect(db.syncProjectsFromYamlWithSmogon(`
- name: Unresolved
  active: 2026
  arena:
    owners:
      offline_dev: some_username
- name: Resolved
  active: 2026
  arena:
    owners:
      pre_gh: pre.10544
`, {
        avatarsDir: tmpDir,
        lookupSmogon: () => Promise.reject(new TypeError('fetch failed')),
        now: 1000,
      })).rejects.toMatchObject({connectivity: true});
      expect(db.getAgentBySlug('resolved')).toBeDefined();
      expect(db.getDeveloperByGitHub('pre_gh')?.smogonId).toBe(10544);
    } finally {
      db.close();
    }
  });

  test('syncs active projects offline while ignoring historical-only projects', () => {
    const avatarsDir = path.join(tmpDir, 'avatars');
    fs.mkdirSync(avatarsDir, {recursive: true});
    fs.writeFileSync(path.join(avatarsDir, 'foul-play.png'), 'PNG');

    const db = new database.Database(':memory:');
    try {
      db.syncProjectsFromYaml(`
- name: Foul Play
  active: 2021
  arena:
    owners:
      PMariglia: pmariglia.535629
- name: Metamon
  active: 2025
  arena:
    owners:
      jakegrigsby: 2001
- name: Historical Only
  active: [2019, 2020]
`, avatarsDir, 1_760_000_000);

      expect(db.getAgentBySlug('foul-play')?.status).toBe('pending');
      db.setAgentLadders('foul-play', ['rby', 'adv'], 1_760_000_000);
      const fp = db.getAgentBySlug('foul-play')!;
      expect(fp.logo).toBe('foul-play.png');
      expect(fp.status).toBe('qualified');
      expect(db.getAgentLadders(fp.id)).toEqual(['rby', 'adv']);
      expect(db.getAgentBySlug('metamon')?.status).toBe('pending');
      expect(db.getAgentBySlug('historical-only')).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('auto-detects .webp project logos before .png fallback', () => {
    const avatarsDir = path.join(tmpDir, 'avatars-webp');
    fs.mkdirSync(avatarsDir, {recursive: true});
    fs.writeFileSync(path.join(avatarsDir, 'mewstruck.webp'), 'WEBP');
    fs.writeFileSync(path.join(avatarsDir, 'mewstruck.png'), 'PNG');
    fs.writeFileSync(path.join(avatarsDir, 'mikumiku.png'), 'PNG');
    fs.writeFileSync(path.join(avatarsDir, 'foul-play.gif'), 'GIF');

    const parsed = database.parseArenaProjects(`
- name: mewstruck
  active: 2025
  arena:
    logo: {width: 336, height: 336}
    owners:
      dev1: dev1.1001
- name: mikumiku
  active: 2025
  arena:
    owners:
      dev2: dev2.1002
- name: Foul Play
  active: 2019
  arena:
    logo: {file: foul-play.gif, width: 46, height: 70}
    owners:
      dev3: dev3.1003
`, avatarsDir);

    expect(parsed.find(p => p.slug === 'mewstruck')?.logo).toBe('mewstruck.webp');
    expect(parsed.find(p => p.slug === 'mikumiku')?.logo).toBe('mikumiku.png');
    expect(parsed.find(p => p.slug === 'foul-play')?.logo).toBe('foul-play.gif');
  });

  test('preserves linked GitHub or Discord OAuth IDs across YAML re-syncs', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncProjectsFromYaml(`
- name: Foul Play
  active: 2021
  arena:
    owners:
      PMariglia: pmariglia.535629
`, tmpDir, 1_760_000_000);
      db.linkDeveloperGitHubId('PMariglia', 4242);
      db.linkDeveloperDiscord('PMariglia', '283674461268344832', 'pmariglia');

      db.syncProjectsFromYaml(`
- name: Foul Play
  active: 2021
  arena:
    owners:
      pmariglia: pmariglia_renamed.535629
`, tmpDir, 1_760_000_200);

      const dev = db.getDeveloperByGitHub('pmariglia')!;
      expect(dev.smogonUsername).toBe('pmariglia_renamed');
      expect(dev.githubId).toBe(4242);
      expect(dev.discordId).toBe('283674461268344832');

      db.unlinkDeveloperDiscord('pmariglia');
      expect(db.getDeveloperByGitHub('pmariglia')!.discordId).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('disables removed projects while deleting dropped owner rows', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncProjectsFromYaml(`
- name: Foul Play
  active: 2021
  arena:
    owners:
      pmariglia: pmariglia.535629
      coauthor: coauthor.1002
- name: Metamon
  active: 2025
  arena:
    owners:
      jakegrigsby: 2001
`, tmpDir, 1_760_000_000);
      const mmId = db.getAgentBySlug('metamon')!.id;

      db.syncProjectsFromYaml(`
- name: Foul Play
  active: 2021
  arena:
    owners:
      pmariglia: pmariglia.535629
`, tmpDir, 1_760_000_200);

      expect(db.getDeveloperByGitHub('coauthor')).toBeUndefined();
      expect(db.getAgentById(mmId)!.status).toBe('disabled');
      expect(db.getDeveloperByGitHub('jakegrigsby')).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('retains qualified unowned projects with empty owners map', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLadders(database.LADDERS_FILE, 1_760_000_000);
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = 'gen1ou20261109'").run();
      db.syncProjectsFromYaml(`
- name: 0 ERROR
  active: 2026
  arena:
    owners:
      scheibo: pre.10544
`, undefined, 1_760_000_100);
      db.setAgentLadders('0-error', ['rby'], 1_760_000_100);
      const zeroAgent = db.getAgentBySlug('0-error')!;
      const vZero = db.createSubmission({
        agentId: zeroAgent.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_200,
      });
      db.applySubmissionStatus({versionId: vZero.id, smokeStatus: 'passed', now: 1_760_000_210});

      db.syncProjectsFromYaml(`
- name: 0 ERROR
  active: 2026
  arena:
    owners: {}
`, undefined, 1_760_000_300);

      expect(db.getAgentBySlug('0-error')!.status).toBe('qualified');
      expect(db.getDevelopersForAgent(zeroAgent.id)).toEqual([]);
      expect(db.getActiveEntriesForAgent(zeroAgent.id)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test('preserves developer primary key across project reassignments', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLadders(database.LADDERS_FILE, 1_760_000_000);
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = 'gen1ou20261109'").run();
      db.syncProjectsFromYaml(`
- name: 0 ERROR
  active: 2026
  arena:
    owners:
      scheibo: pre.10544
- name: Foul Play
  active: 2026
  arena:
    owners:
      pmariglia: pmariglia.535629
`, undefined, 1_760_000_100);
      db.setAgentLadders('0-error', ['rby'], 1_760_000_100);
      db.setAgentLadders('foul-play', ['rby'], 1_760_000_100);

      db.linkDeveloperGitHubId('scheibo', 1001);
      db.linkDeveloperDiscord('scheibo', '513513270670262284', 'scheibo');

      const zeroAgent = db.getAgentBySlug('0-error')!;
      const fpAgent = db.getAgentBySlug('foul-play')!;
      const initialDev = db.getDeveloperByGitHub('scheibo')!;

      const vZero = db.createSubmission({
        agentId: zeroAgent.id,
        developerId: initialDev.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_200,
      });

      db.syncProjectsFromYaml(`
- name: 0 ERROR
  active: 2026
  arena:
    owners: {}
- name: Foul Play
  active: 2026
  arena:
    owners:
      pmariglia: pmariglia.535629
      scheibo: pre.10544
`, undefined, 1_760_000_300);

      const movedDev = db.getDeveloperByGitHub('scheibo')!;
      expect(movedDev.id).toBe(initialDev.id);
      expect(movedDev.agentId).toBe(fpAgent.id);
      expect(movedDev.githubId).toBe(1001);
      expect(movedDev.discordId).toBe('513513270670262284');
      expect(db.getVersionById(vZero.id)!.developerId).toBe(initialDev.id);

      db.syncProjectsFromYaml(`
- name: 0 ERROR
  active: 2026
  arena:
    owners:
      scheibo: pre.10544
- name: Foul Play
  active: 2026
  arena:
    owners:
      pmariglia: pmariglia.535629
`, undefined, 1_760_000_400);

      const returnedDev = db.getDeveloperByGitHub('scheibo')!;
      expect(returnedDev.id).toBe(initialDev.id);
      expect(returnedDev.agentId).toBe(zeroAgent.id);
    } finally {
      db.close();
    }
  });

  test('syncs Discord guild membership snapshots', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncDiscordMembers([
        {id: '513513270670262284', username: 'scheibo'},
        {id: '283674461268344832', username: 'pmariglia'},
      ]);
      expect(db.isDiscordMember('513513270670262284')).toBe(true);
      expect(db.isDiscordMember('999999999999999999')).toBe(false);
      expect(db.isDiscordMember(undefined)).toBe(false);

      db.syncDiscordMembers([{id: '283674461268344832', username: 'pmariglia'}]);
      expect(db.isDiscordMember('513513270670262284')).toBe(false);
      expect(db.isDiscordMember('283674461268344832')).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe('identifier validation', () => {
  test('validateAgentName accepts 1–18 character Showdown-safe names', () => {
    expect(validateAgentName('0 ERROR')).toBe('0 ERROR');
    expect(validateAgentName("Mew's Truck")).toBe("Mew's Truck");
    expect(validateAgentName('PokéChamp 18Chars!')).toBe('PokéChamp 18Chars!');
  });

  test('validateAgentName rejects reserved prefixes, pipes, or >18-char names', () => {
    expect(() => validateAgentName('Name With Nineteen!')).toThrow(/1–18 characters/);
    expect(() => validateAgentName('Guest 1234')).toThrow(/guest/i);
    expect(() => validateAgentName('@RankPrefix')).toThrow(/rank or command/);
    expect(() => validateAgentName('~AdminBot')).toThrow(/rank or command/);
    expect(() => validateAgentName('/slashcmd')).toThrow(/rank or command/);
    expect(() => validateAgentName('Pipe|Name')).toThrow(/Showdown|reserved/i);
    expect(() => validateAgentName('Double  Space')).toThrow(/Showdown/);
    expect(() => validateAgentName('12345')).toThrow(/at least one ASCII letter/);
  });

  test('validateVersion accepts 1–12 character safe version tags', () => {
    expect(validateVersion('1.0.0')).toBe('1.0.0');
    expect(validateVersion('1.4.1-t3')).toBe('1.4.1-t3');
    expect(validateVersion('v2026.11.11a')).toBe('v2026.11.11a');
  });

  test('validateVersion rejects path characters or >12-char tags', () => {
    expect(() => validateVersion('v2026.11.11ab')).toThrow(/1–12 characters/);
    expect(() => validateVersion('-bad')).toThrow(/1–12 characters/);
    expect(() => validateVersion('..')).toThrow(/1–12 characters/);
    expect(() => validateVersion('1.0/bad')).toThrow(/1–12 characters/);
  });

  test('rejects distinct project names that collide under Showdown toID', () => {
    expect(() => database.parseArenaProjects(`
- name: Foo Bar
  active: 2026
  arena:
    owners:
      alice: alice.1
- name: FooBar
  active: 2026
  arena:
    owners:
      bob: bob.2
`)).toThrow(/Duplicate Pokémon Showdown ID "foobar"/);
  });

  test('createSubmission enforces the 12-character version limit', () => {
    const db = new database.Database(':memory:');
    try {
      db.syncLadders(database.LADDERS_FILE, 1_760_000_000);
      db.syncProjectsFromYaml(`
- name: 0 ERROR
  active: 2026
  arena:
    owners:
      pre: pre.10544
`, undefined, 1_760_000_000);
      db.setAgentLadders('0-error', database.ALL_SLOTS, 1_760_000_000);
      const agent = db.getAgentBySlug('0-error')!;
      expect(() => db.createSubmission({
        agentId: agent.id,
        version: '1.2.3-rc45678',
        package: 'bundle',
        url: 'https://github.com/pkmn/0-error.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
      })).toThrow(/1–12 characters/);
    } finally {
      db.close();
    }
  });

  test('getTournamentClosesAt computes 00:00 UTC strictly before startsAt', () => {
    const midDayStart = Math.floor(Date.parse('2026-11-15T18:00:00Z') / 1000);
    const sameDayMidnight = Math.floor(Date.parse('2026-11-15T00:00:00Z') / 1000);
    const prevDayMidnight = Math.floor(Date.parse('2026-11-14T00:00:00Z') / 1000);
    expect(database.getTournamentClosesAt(midDayStart)).toBe(sameDayMidnight);
    expect(database.getTournamentClosesAt(sameDayMidnight)).toBe(prevDayMidnight);
  });
});

describe('ladder activation invariants', () => {
  let db: database.Database;

  beforeEach(() => {
    db = new database.Database(':memory:');
    db.syncLadders(database.LADDERS_FILE, 1_760_000_000);
    db.db.prepare("DELETE FROM ladders WHERE id = 'gen9championsvgc2026regmd'").run();
    db.db.prepare("UPDATE ladders SET status = 'upcoming' WHERE id = 'gen9championsvgc2026regmc'")
      .run();
    db.syncProjectsFromYaml(`
- name: Alpha
  active: 2026
  arena:
    owners:
      alpha: alpha.1
- name: Beta
  active: 2026
  arena:
    owners:
      beta: beta.2
- name: Gamma
  active: 2026
  arena:
    owners:
      gamma: gamma.3
- name: Delta
  active: 2026
  arena:
    owners:
      delta: delta.4
`, undefined, 1_760_000_000);
    for (const s of ['alpha', 'beta', 'gamma', 'delta']) {
      db.setAgentLadders(s, database.ALL_SLOTS, 1_760_000_000);
    }
  });

  afterEach(() => {
    db.close();
  });

  test('validateHarvestedTeams rejects fewer than 2 teams, mirrors, or incomplete sets', () => {
    const rbyTeams = generateValidHarvestedTeams('gen1ou', 4);
    expect(() => validateHarvestedTeams([rbyTeams[0]], 'gen1ou')).toThrow(/at least 2/);
    expect(() => validateHarvestedTeams([rbyTeams[0], rbyTeams[0]], 'gen1ou'))
      .toThrow(/non-mirror/);
    expect(() => validateHarvestedTeams([rbyTeams[0], 'NotAPokemon\n- Tackle'], 'gen1ou'))
      .toThrow(/6 Pokémon/);
  });

  test('replaceLadderTeams rejects non-harvested ladders', () => {
    const packedRby = validateHarvestedTeams(generateValidHarvestedTeams('gen1ou', 4), 'gen1ou');
    expect(() => db.replaceLadderTeams('gen9randombattle20261109', packedRby, 1_760_000_010))
      .toThrow(/harvested/);
  });

  test('setLadderStatus blocks activating harvested ladders before teams are uploaded', () => {
    expect(() => db.setLadderStatus('gen1ou20261109', 'active', 1_760_000_020))
      .toThrow(/harvested teams have not been uploaded yet/);
  });

  test('setLadderStatus blocks activating ladders below minimum distinct entries', () => {
    const packedRby = validateHarvestedTeams(generateValidHarvestedTeams('gen1ou', 4), 'gen1ou');
    db.replaceLadderTeams('gen1ou20261109', packedRby, 1_760_000_020);
    expect(() => db.setLadderStatus('gen1ou20261109', 'active', 1_760_000_030))
      .toThrow(/requires at least 2 distinct active entries \(found 0\)/);
  });

  test('setLadderStatus blocks activating ladders without an active 1500-Elo anchor', () => {
    const packedRby = validateHarvestedTeams(generateValidHarvestedTeams('gen1ou', 4), 'gen1ou');
    db.replaceLadderTeams('gen1ou20261109', packedRby, 1_760_000_020);
    for (const [idx, slug] of ['alpha', 'beta'].entries()) {
      const ag = db.getAgentBySlug(slug)!;
      const v = db.createSubmission({
        agentId: ag.id,
        version: '1.0.0',
        package: 'bundle',
        url: `https://github.com/pkmn/${slug}.tar.zst`,
        sha256: String(idx + 1).repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_040,
      });
      db.applySubmissionStatus({versionId: v.id, smokeStatus: 'passed', now: 1_760_000_050});
    }
    expect(() => db.setLadderStatus('gen1ou20261109', 'active', 1_760_000_060))
      .toThrow(/no active 1500-Elo anchor/);
  });

  test('setLadderStatus activates harvested ladders once prerequisites pass', () => {
    const packedRby = validateHarvestedTeams(generateValidHarvestedTeams('gen1ou', 4), 'gen1ou');
    expect(db.replaceLadderTeams('gen1ou20261109', packedRby, 1_760_000_020)).toBe(4);
    expect(db.hasLadderTeams('gen1ou20261109')).toBe(true);
    expect(db.getLadderTeams('gen1ou20261109')).toEqual(packedRby);

    for (const [idx, slug] of ['alpha', 'beta'].entries()) {
      const ag = db.getAgentBySlug(slug)!;
      const v = db.createSubmission({
        agentId: ag.id,
        version: '1.0.0',
        package: 'bundle',
        url: `https://github.com/pkmn/${slug}.tar.zst`,
        sha256: String(idx + 1).repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_040,
      });
      db.applySubmissionStatus({versionId: v.id, smokeStatus: 'passed', now: 1_760_000_050});
    }
    db.setLadderAnchor('gen1ou20261109', 'alpha', '1.0.0', 1_760_000_070);
    expect(db.setLadderStatus('gen1ou20261109', 'active', 1_760_000_080).status).toBe('active');
  });

  test('setLadderStatus rejects moving an active ladder back to upcoming', () => {
    const packedRby = validateHarvestedTeams(generateValidHarvestedTeams('gen1ou', 4), 'gen1ou');
    db.replaceLadderTeams('gen1ou20261109', packedRby, 1_760_000_020);
    const alpha = db.getAgentBySlug('alpha')!;
    const beta = db.getAgentBySlug('beta')!;
    const vAlpha = db.createSubmission({
      agentId: alpha.id,
      version: '1.0',
      package: 'bundle',
      url: 'https://example.com/a-1.0.tar.zst',
      sha256: 'a'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_030,
    });
    const vBeta = db.createSubmission({
      agentId: beta.id,
      version: '1.0',
      package: 'bundle',
      url: 'https://example.com/b-1.0.tar.zst',
      sha256: 'b'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_031,
    });
    db.applySubmissionStatus({versionId: vAlpha.id, smokeStatus: 'passed', now: 1_760_000_040});
    db.applySubmissionStatus({versionId: vBeta.id, smokeStatus: 'passed', now: 1_760_000_041});
    db.setLadderAnchor('gen1ou20261109', 'alpha', '1.0', 1_760_000_050);
    db.setLadderStatus('gen1ou20261109', 'active', 1_760_000_060);
    expect(() => db.setLadderStatus('gen1ou20261109', 'upcoming', 1_760_000_070))
      .toThrow(/Cannot transition ladder "gen1ou20261109" backwards from "active" to "upcoming"/);
  });

  test('setLadderStatus blocks activating upcoming ladder while predecessor is settling', () => {
    db.rotateLadder({
      oldLadderId: 'gen1ou20261109',
      archivedName: 'RBY S1',
      next: {id: 'gen1ou20261201', name: 'RBY S2'},
      now: 1_760_000_080,
    });
    expect(() => db.setLadderStatus('gen1ou20261201', 'active', 1_760_000_090))
      .toThrow(/Slot "rby" still has settling ladder "gen1ou20261109"/);
  });

  test('parseLaddersYaml rejects overlapping live ladders in the same slot', () => {
    const overlappingYaml = [
      '- name: Reg M-C',
      '  slot: vgc',
      '  format: gen9championsvgc2026regmc',
      '  id: vgc-regmc',
      '  team: pools',
      '  teams: 20',
      '  status: settling',
      '- name: Reg M-D',
      '  slot: vgc',
      '  format: gen9championsvgc2026regmd',
      '  id: vgc-regmd',
      '  team: pools',
      '  teams: 20',
      '  status: active',
    ].join('\n');
    expect(() => database.parseLaddersYaml(overlappingYaml))
      .toThrow(/Multiple live ladders configured for slot "vgc"/);

    const allowedYaml = overlappingYaml.replace('status: active', 'status: upcoming');
    expect(database.parseLaddersYaml(allowedYaml)).toHaveLength(2);
  });

  test('setLadderStatus rejects moving a settling ladder back to active', () => {
    db.setLadderStatus('gen1ou20261109', 'settling', 1_760_000_080);
    expect(() => db.setLadderStatus('gen1ou20261109', 'active', 1_760_000_090))
      .toThrow(/Cannot transition ladder "gen1ou20261109" backwards from "settling" to "active"/);
  });

  test('setLadderStatus rejects moving a settling ladder back to upcoming', () => {
    db.setLadderStatus('gen1ou20261109', 'settling', 1_760_000_080);
    expect(() => db.setLadderStatus('gen1ou20261109', 'upcoming', 1_760_000_090))
      .toThrow(/Cannot transition ladder "gen1ou20261109" backwards from "settling" to "upcoming"/);
  });

  test('setLadderStatus rejects moving an archived ladder back to settling', () => {
    db.setLadderStatus('gen1ou20261109', 'archived', 1_760_000_080);
    expect(() => db.setLadderStatus('gen1ou20261109', 'settling', 1_760_000_090))
      .toThrow(/Cannot transition ladder "gen1ou20261109" backwards from "archived" to "settling"/);
  });

  test('rotateLadder rejects reusing an archived ladder ID as a new target', () => {
    db.setLadderStatus('gen1ou20261109', 'archived', 1_760_000_080);
    expect(() => db.rotateLadder({
      oldLadderId: 'gen3ou20261109',
      archivedName: 'ADV S1',
      next: {id: 'gen1ou20261109'},
      now: 1_760_000_090,
    })).toThrow(/Cannot reuse archived ladder "gen1ou20261109"/);
  });

  const setupThreeEscalatingAlphaVersions = () => {
    const packedRby = validateHarvestedTeams(generateValidHarvestedTeams('gen1ou', 4), 'gen1ou');
    db.replaceLadderTeams('gen1ou20261109', packedRby, 1_760_000_020);

    const alpha = db.getAgentBySlug('alpha')!;
    const beta = db.getAgentBySlug('beta')!;

    const subB1 = db.createSubmission({
      agentId: beta.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/beta-1.0.0.tar.zst',
      sha256: '9'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_030,
    });
    db.applySubmissionStatus({versionId: subB1.id, smokeStatus: 'passed', now: 1_760_000_035});
    db.setLadderAnchor('gen1ou20261109', 'beta', '1.0.0', 1_760_000_040);

    const recordSeries = (idPrefix: string, p1: number, p2: number, baseTs: number) => {
      for (let i = 0; i < 110; i++) {
        const g1: 'W' | 'L' = i % 6 === 0 ? 'L' : 'W';
        const g2: 'W' | 'L' = i % 3 === 0 ? 'L' : 'W';
        const cat = g1 === 'W' && g2 === 'W' ? 'WW' : g1 === 'L' && g2 === 'L' ? 'LL' : 'WL';
        db.recordCompletedMatch({
          match: {
            id: `gen1ou-${idPrefix}-${i}`,
            ladderId: 'gen1ou20261109',
            p1VersionId: p1,
            p2VersionId: p2,
            seed: `1,2,3,${i}`,
            game1Outcome: g1,
            game2Outcome: g2,
            category: cat,
            game1Turns: 20,
            game2Turns: 20,
            game1EndReason: 'normal',
            game2EndReason: 'normal',
            p1Game1PeakRam: 128,
            p1Game2PeakRam: 128,
            p2Game1PeakRam: 128,
            p2Game2PeakRam: 128,
            p1Game1BankSeconds: 120,
            p1Game2BankSeconds: 120,
            p2Game1BankSeconds: 120,
            p2Game2BankSeconds: 120,
            p1Game1MeanTurnMillis: 100,
            p1Game2MeanTurnMillis: 100,
            p2Game1MeanTurnMillis: 100,
            p2Game2MeanTurnMillis: 100,
            completedAt: baseTs + i,
          },
        });
      }
    };

    // Submit 3 escalating versions of alpha before setting alpha 1.0.0 as anchor -> 1.0.0 retires
    const alphaIds: number[] = [];
    for (const [idx, ver] of ['1.0.0', '1.5.0', '2.0.0'].entries()) {
      if (idx > 0) db.refundCooldown('alpha', 1_760_000_090 + idx * 500);
      const sub = db.createSubmission({
        agentId: alpha.id,
        version: ver,
        package: 'bundle',
        url: `https://github.com/pkmn/alpha-${ver}.tar.zst`,
        sha256: String(idx + 1).repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_100 + idx * 500,
      });
      db.applySubmissionStatus({
        versionId: sub.id,
        smokeStatus: 'passed',
        now: 1_760_000_110 + idx * 500,
      });
      if (idx === 0) {
        db.setLadderStatus('gen1ou20261109', 'active', 1_760_000_115);
      }
      alphaIds.push(sub.id);
      const opp = idx === 0 ? subB1.id : alphaIds[idx - 1];
      recordSeries(`a${idx}`, sub.id, opp, 1_760_000_120 + idx * 500);
    }
  };

  test('setLadderAnchor reactivates a retired version as an active anchor', () => {
    setupThreeEscalatingAlphaVersions();

    const beforeAnchor = db.getLeaderboardEntries('gen1ou20261109')
      .filter(e => e.agentSlug === 'alpha');
    expect(beforeAnchor.find(e => e.version === '1.0.0')?.role).toBe('retired');

    db.setLadderAnchor('gen1ou20261109', 'alpha', '1.0.0', 1_760_002_000);
    const withAnchor = db.getLeaderboardEntries('gen1ou20261109')
      .filter(e => e.agentSlug === 'alpha');
    expect(withAnchor.filter(e => e.role !== 'retired')).toHaveLength(3);
    expect(withAnchor.find(e => e.version === '2.0.0')?.role).toBe('champion');
    expect(withAnchor.find(e => e.version === '1.5.0')?.role).toBe('challenger');
    expect(withAnchor.find(e => e.version === '1.0.0')?.isAnchor).toBe(true);
    expect(withAnchor.find(e => e.version === '1.0.0')?.role).toBe('challenger');
  });

  test('unquarantineVersion restores champion alongside an active anchor', () => {
    setupThreeEscalatingAlphaVersions();
    db.setLadderAnchor('gen1ou20261109', 'alpha', '1.0.0', 1_760_002_000);

    db.quarantineVersion('alpha', '2.0.0', 'Transient fault', 1_760_002_050);
    db.unquarantineVersion('alpha', '2.0.0', 1_760_002_060);
    const afterUnq = db.getLeaderboardEntries('gen1ou20261109')
      .filter(e => e.agentSlug === 'alpha' && e.role !== 'retired');
    expect(afterUnq).toHaveLength(3);
  });

  test('setLadderAnchor trims former anchor owner back to two active versions', () => {
    setupThreeEscalatingAlphaVersions();
    db.setLadderAnchor('gen1ou20261109', 'alpha', '1.0.0', 1_760_002_000);

    db.setLadderAnchor('gen1ou20261109', 'beta', '1.0.0', 1_760_002_100);
    const afterMove = db.getLeaderboardEntries('gen1ou20261109')
      .filter(e => e.agentSlug === 'alpha');
    expect(afterMove.filter(e => e.role !== 'retired').map(e => e.version).sort()).toEqual([
      '1.5.0',
      '2.0.0',
    ]);
    expect(afterMove.find(e => e.version === '1.0.0')?.role).toBe('retired');
  });

  test('setLadderAnchor waives owner cooldown on the anchored ladder slot only', () => {
    const alpha = db.getAgentBySlug('alpha')!;
    const t0 = 1_760_000_050;
    const v1 = db.createSubmission({
      agentId: alpha.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/alpha-1.0.0.tar.zst',
      sha256: '1'.repeat(64),
      ladderIds: ['gen1ou20261109', 'gen9ou20261109'],
      now: t0,
    });
    db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});

    const before = new Map(
      db.evaluateLadderEligibility(alpha.id, t0 + 20).ladders.map(l => [l.ladderId, l])
    );
    expect(before.get('gen1ou20261109')?.canSubmit).toBe(false);
    expect(before.get('gen9ou20261109')?.canSubmit).toBe(false);

    db.setLadderAnchor('gen1ou20261109', 'alpha', '1.0.0', t0 + 30);

    const after = new Map(
      db.evaluateLadderEligibility(alpha.id, t0 + 40).ladders.map(l => [l.ladderId, l])
    );
    expect(after.get('gen1ou20261109')?.canSubmit).toBe(true);
    expect(after.get('gen9ou20261109')?.canSubmit).toBe(false);
  });

  test('setLadderAnchor unblocks immediate re-upload while anchor is provisional', () => {
    const packedRby = validateHarvestedTeams(generateValidHarvestedTeams('gen1ou', 4), 'gen1ou');
    db.replaceLadderTeams('gen1ou20261109', packedRby, 1_760_000_020);
    const alpha = db.getAgentBySlug('alpha')!;
    const beta = db.getAgentBySlug('beta')!;
    const gamma = db.getAgentBySlug('gamma')!;
    const t0 = 1_760_000_050;

    const b1 = db.createSubmission({
      agentId: beta.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/beta-1.0.0.tar.zst',
      sha256: '2'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: t0,
    });
    const g1 = db.createSubmission({
      agentId: gamma.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/gamma-1.0.0.tar.zst',
      sha256: '5'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: t0 + 1,
    });
    db.applySubmissionStatus({versionId: b1.id, smokeStatus: 'passed', now: t0 + 5});
    db.applySubmissionStatus({versionId: g1.id, smokeStatus: 'passed', now: t0 + 6});
    db.setLadderAnchor('gen1ou20261109', 'beta', '1.0.0', t0 + 10);
    db.setLadderStatus('gen1ou20261109', 'active', t0 + 15);

    const a1 = db.createSubmission({
      agentId: alpha.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/alpha-1.0.0.tar.zst',
      sha256: '3'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: t0 + 20,
    });
    db.applySubmissionStatus({versionId: a1.id, smokeStatus: 'passed', now: t0 + 25});
    db.setLadderAnchor('gen1ou20261109', 'alpha', '1.0.0', t0 + 30);

    const eligAfterAnchor = db.evaluateLadderEligibility(alpha.id, t0 + 35)
      .ladders.find(l => l.ladderId === 'gen1ou20261109')!;
    expect(eligAfterAnchor.canSubmit).toBe(true);

    const a2 = db.createSubmission({
      agentId: alpha.id,
      version: '1.1.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/alpha-1.1.0.tar.zst',
      sha256: '4'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: t0 + 40,
    });
    db.applySubmissionStatus({versionId: a2.id, smokeStatus: 'passed', now: t0 + 45});

    const eligAfterSecond = db.evaluateLadderEligibility(alpha.id, t0 + 50)
      .ladders.find(l => l.ladderId === 'gen1ou20261109')!;
    expect(eligAfterSecond.canSubmit).toBe(false);
    expect(eligAfterSecond.reason).toContain('14-day cooldown');
  });

  test('setLadderAnchor does not re-waive cooldown when re-applied to existing anchor', () => {
    const alpha = db.getAgentBySlug('alpha')!;
    const t0 = 1_760_000_050;
    const v1 = db.createSubmission({
      agentId: alpha.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/alpha-1.0.0.tar.zst',
      sha256: '1'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: t0,
    });
    db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});
    db.setLadderAnchor('gen1ou20261109', 'alpha', '1.0.0', t0 + 20);

    const v2 = db.createSubmission({
      agentId: alpha.id,
      version: '1.1.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/alpha-1.1.0.tar.zst',
      sha256: '2'.repeat(64),
      ladderIds: ['gen1ou20261109'],
      now: t0 + 30,
    });
    db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: t0 + 40});

    db.setLadderAnchor('gen1ou20261109', 'alpha', '1.0.0', t0 + 50);

    const elig = db.evaluateLadderEligibility(alpha.id, t0 + 60)
      .ladders.find(l => l.ladderId === 'gen1ou20261109')!;
    expect(elig.canSubmit).toBe(false);
    expect(elig.reason).toContain('14-day cooldown');
  });

  test('setLadderStatus activates pools ladders once 4 distinct rosters exist', () => {
    const vgcAgents = ['alpha', 'beta', 'gamma', 'delta'];
    for (let i = 0; i < 3; i++) {
      const agent = db.getAgentBySlug(vgcAgents[i])!;
      const packedVgc = generateValidVgcTeams(20, i).map(p => Teams.pack(Teams.import(p)));
      const sub = db.createSubmission({
        agentId: agent.id,
        version: '1.0.0-vgc',
        package: 'bundle',
        url: `https://github.com/pkmn/${vgcAgents[i]}-vgc.tar.zst`,
        sha256: String(i + 5).repeat(64),
        ladderIds: ['gen9championsvgc2026regmc'],
        teamsByLadder: {gen9championsvgc2026regmc: packedVgc},
        now: 1_762_000_000,
      });
      db.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: 1_762_000_010});
    }
    db.setLadderAnchor('gen9championsvgc2026regmc', 'alpha', '1.0.0-vgc', 1_762_000_020);
    expect(() => db.setLadderStatus('gen9championsvgc2026regmc', 'active', 1_762_000_030))
      .toThrow(/requires at least 4 distinct active entries \(found 3\)/);

    const delta = db.getAgentBySlug('delta')!;
    const deltaSub = db.createSubmission({
      agentId: delta.id,
      version: '1.0.0-vgc',
      package: 'bundle',
      url: 'https://github.com/pkmn/delta-vgc.tar.zst',
      sha256: '8'.repeat(64),
      ladderIds: ['gen9championsvgc2026regmc'],
      teamsByLadder: {
        gen9championsvgc2026regmc: generateValidVgcTeams(20, 3)
          .map(p => Teams.pack(Teams.import(p))),
      },
      now: 1_762_000_040,
    });
    db.applySubmissionStatus({versionId: deltaSub.id, smokeStatus: 'passed', now: 1_762_000_050});
    expect(db.setLadderStatus('gen9championsvgc2026regmc', 'active', 1_762_000_060).status)
      .toBe('active');
  });
});

describe('quarantine invariants', () => {
  let db: database.Database;
  let versionIds: number[];

  beforeEach(() => {
    db = new database.Database(':memory:');
    db.syncLaddersFromYaml(`
- name: RAND
  format: gen9randombattle
  version: '0.11.0'
  id: gen9randombattle
  team: random
  status: upcoming
  min: 2
`, 1_760_000_000);
    db.syncProjectsFromYaml(`
- name: Alpha
  active: 2026
  arena:
    owners:
      a: a.1
- name: Beta
  active: 2026
  arena:
    owners:
      b: b.2
- name: Gamma
  active: 2026
  arena:
    owners:
      c: c.3
`, undefined, 1_760_000_000);
    for (const s of ['alpha', 'beta', 'gamma']) {
      db.setAgentLadders(s, database.ALL_SLOTS, 1_760_000_000);
    }

    versionIds = ['alpha', 'beta', 'gamma'].map((slug, idx) => {
      const ag = db.getAgentBySlug(slug)!;
      const sub = db.createSubmission({
        agentId: ag.id,
        version: '1.0.0',
        package: 'bundle',
        url: `https://github.com/pkmn/${slug}.tar.zst`,
        sha256: String(idx + 1).repeat(64),
        ladderIds: ['gen9randombattle'],
        now: 1_760_000_010 + idx,
      });
      db.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: 1_760_000_020});
      return sub.id;
    });
    db.setLadderAnchor('gen9randombattle', 'gamma', '1.0.0', 1_760_000_025);
    db.setLadderStatus('gen9randombattle', 'active', 1_760_000_030);

    let mSeq = 1;
    for (const [i, j] of [
      [0, 1],
      [0, 2],
      [1, 2],
    ] as const) {
      for (let k = 0; k < 60; k++) {
        db.recordCompletedMatch({
          match: {
            id: `rand-${mSeq++}`,
            ladderId: 'gen9randombattle',
            p1VersionId: versionIds[i],
            p2VersionId: versionIds[j],
            seed: '1,2,3,4',
            game1Outcome: 'W',
            game2Outcome: k < 40 ? 'W' : 'L',
            category: k < 40 ? 'WW' : 'WL',
            game1Turns: 10,
            game2Turns: 10,
            game1EndReason: 'normal',
            game2EndReason: 'normal',
            p1Game1PeakRam: 64,
            p1Game2PeakRam: 64,
            p2Game1PeakRam: 64,
            p2Game2PeakRam: 64,
            p1Game1BankSeconds: 100,
            p1Game2BankSeconds: 100,
            p2Game1BankSeconds: 100,
            p2Game2BankSeconds: 100,
            p1Game1MeanTurnMillis: 50,
            p1Game2MeanTurnMillis: 50,
            p2Game1MeanTurnMillis: 50,
            p2Game2MeanTurnMillis: 50,
            completedAt: 1_760_001_000 + mSeq,
          },
        });
      }
    }
  });

  afterEach(() => {
    db.close();
  });

  test('quarantineVersion re-densifies active leaderboard ranks immediately', () => {
    expect(
      db.getLeaderboardEntries('gen9randombattle').find(e => e.agentSlug === 'gamma')?.rankCurrent
    ).toBe(3);
    db.quarantineVersion('beta', '1.0.0', 'Timeout loop', 1_760_002_000);
    expect(
      db.getLeaderboardEntries('gen9randombattle').find(e => e.agentSlug === 'gamma')?.rankCurrent
    ).toBe(2);
  });

  test('unquarantineVersion rejects pending or failed versions', () => {
    db.refundCooldown('alpha', 1_760_002_005);
    const agAlpha = db.getAgentBySlug('alpha')!;
    const pendingSub = db.createSubmission({
      agentId: agAlpha.id,
      version: '1.1.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/alpha-110.tar.zst',
      sha256: '9'.repeat(64),
      ladderIds: ['gen9randombattle'],
      now: 1_760_002_010,
    });
    expect(() => db.unquarantineVersion('alpha', '1.1.0', 1_760_002_020))
      .toThrow(/not quarantined/);

    db.applySubmissionStatus({
      versionId: pendingSub.id,
      smokeStatus: 'failed',
      smokeError: 'Bad archive',
      now: 1_760_002_025,
    });
    expect(() => db.unquarantineVersion('alpha', '1.1.0', 1_760_002_030))
      .toThrow(/not quarantined/);
    expect(() => db.quarantineVersion('alpha', '1.1.0', 'Cannot quarantine failed', 1_760_002_035))
      .toThrow(/Invalid submission status transition/);

    // Quarantining a staged (unactivated) version still blocks unquarantine.
    const stagedSub = db.createSubmission({
      agentId: agAlpha.id,
      version: '1.1.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/alpha-110-r2.tar.zst',
      sha256: '8'.repeat(64),
      ladderIds: ['gen9randombattle'],
      now: 1_760_002_036,
    });
    db.applySubmissionStatus({
      versionId: stagedSub.id,
      smokeStatus: 'staged',
      now: 1_760_002_037,
    });
    db.quarantineVersion('alpha', '1.1.0', 'Manual quarantine of staged version', 1_760_002_038);
    expect(() => db.unquarantineVersion('alpha', '1.1.0', 1_760_002_040))
      .toThrow(/never passed diagnostic testing/);
  });

  test('applySubmissionStatus rejects regressions from passed to failed', () => {
    expect(() =>
      db.applySubmissionStatus({
        versionId: versionIds[0],
        smokeStatus: 'failed',
        smokeError: 'Late bogus fail',
        now: 1_760_002_050,
      })).toThrow(/Invalid submission status transition/);
  });

  test('disabling a removed project retires its active ladder entries', () => {
    expect(
      db.getLeaderboardEntries('gen9randombattle').find(e => e.agentSlug === 'alpha')?.rankCurrent
    ).toBe(1);
    db.syncProjectsFromYaml(`
- name: Beta
  active: 2026
  arena:
    owners:
      b: b.2
- name: Gamma
  active: 2026
  arena:
    owners:
      c: c.3
`, undefined, 1_760_002_100);
    const entries = db.getLeaderboardEntries('gen9randombattle');
    expect(entries.find(e => e.agentSlug === 'alpha')?.role).toBe('retired');
    expect(entries.find(e => e.agentSlug === 'alpha')?.rankCurrent).toBeUndefined();
    expect(entries.find(e => e.agentSlug === 'beta')?.rankCurrent).toBe(1);
  });

  test('archiving a ladder closes open Top-K reign clocks', () => {
    const beforeRow = db.db.prepare(
      'SELECT top1_entered_at FROM ladder_entries WHERE ladder_id = ? AND version_id = ?'
    ).get('gen9randombattle', versionIds[0]) as {top1_entered_at: number | null};
    expect(beforeRow.top1_entered_at).not.toBeNull();

    db.setLadderStatus('gen9randombattle', 'archived', 1_760_004_000);
    const afterRow = db.db.prepare(
      'SELECT top1_entered_at FROM ladder_entries WHERE ladder_id = ? AND version_id = ?'
    ).get('gen9randombattle', versionIds[0]) as {top1_entered_at: number | null};
    expect(afterRow.top1_entered_at).toBeNull();
  });

  test('unquarantineVersion restores quarantined ladder ranks', () => {
    db.quarantineVersion('beta', '1.0.0', 'Timeout loop', 1_760_002_000);
    db.unquarantineVersion('beta', '1.0.0', 1_760_002_040);
    expect(
      db.getLeaderboardEntries('gen9randombattle').find(e => e.agentSlug === 'beta')?.rankCurrent
    ).toBe(2);
  });

  test('unquarantineVersion restores scheduled tournament entrants', () => {
    db.refundCooldown('alpha', 1_760_002_005);
    const agAlpha = db.getAgentBySlug('alpha')!;
    db.upsertTournament({
      id: '9',
      name: 'Tour 9',
      format: 'gen9ou',
      version: '0.11.0',
      startsAt: 1_770_000_000,
      status: 'scheduled',
      gamesPerMatchup: 8,
      parallelTables: 4,
      hardware: 'L4',
    });
    const tourSub = db.createSubmission({
      agentId: agAlpha.id,
      version: '2.0.0-oci',
      package: 'oci',
      url: 'ghcr.io/pkmn/alpha:2.0.0',
      sha256: '8'.repeat(64),
      ladderIds: [],
      tournamentIds: ['9'],
      now: 1_760_003_000,
    });
    db.applySubmissionStatus({versionId: tourSub.id, smokeStatus: 'passed', now: 1_760_003_010});
    expect(db.getTournamentEntrants('9')).toHaveLength(1);

    db.quarantineVersion('alpha', '2.0.0-oci', 'Spot check', 1_760_003_020);
    expect(db.getTournamentEntrants('9')).toHaveLength(0);

    db.unquarantineVersion('alpha', '2.0.0-oci', 1_760_003_030);
    expect(db.getTournamentEntrants('9')).toHaveLength(1);
  });

  test('archived ladders freeze ranks against rating recomputation, anchors, or new matches',
    () => {
      db.setLadderStatus('gen9randombattle', 'archived', 1_760_004_000);
      db.recomputeLadderRatings('gen9randombattle', 1_760_004_100);
      const frozen = db.getLeaderboardEntries('gen9randombattle');
      expect(frozen.find(e => e.agentSlug === 'alpha')?.rankCurrent).toBe(1);
      expect(frozen.every(e => e.role === 'retired')).toBe(true);
      expect(() => db.setLadderAnchor('gen9randombattle', 'alpha', '1.0.0', 1_760_004_200))
        .toThrow(/archived/);
      expect(() => db.recordCompletedMatch({
        match: {
          id: 'rand-late',
          ladderId: 'gen9randombattle',
          p1VersionId: versionIds[0],
          p2VersionId: versionIds[1],
          seed: '1,2,3,4',
          game1Outcome: 'W',
          game2Outcome: 'W',
          category: 'WW',
          game1Turns: 5,
          game2Turns: 5,
          game1EndReason: 'normal',
          game2EndReason: 'normal',
          p1Game1PeakRam: 64,
          p1Game2PeakRam: 64,
          p2Game1PeakRam: 64,
          p2Game2PeakRam: 64,
          p1Game1BankSeconds: 100,
          p1Game2BankSeconds: 100,
          p2Game1BankSeconds: 100,
          p2Game2BankSeconds: 100,
          p1Game1MeanTurnMillis: 50,
          p1Game2MeanTurnMillis: 50,
          p2Game1MeanTurnMillis: 50,
          p2Game2MeanTurnMillis: 50,
          completedAt: 1_760_004_300,
        },
      })).toThrow(/archived/);
    });
});

describe('tournament standings', () => {
  let db: database.Database;

  beforeEach(() => {
    db = new database.Database(':memory:');
    db.syncProjectsFromYaml(`
- name: Entrant A
  active: 2026
  arena:
    owners:
      ea: ea.101
- name: Entrant B
  active: 2026
  arena:
    owners:
      eb: eb.102
- name: Entrant C
  active: 2026
  arena:
    owners:
      ec: ec.103
`, undefined, 1_760_000_300);
    db.upsertTournament({
      id: 'sf-test',
      name: 'SF Tiebreak',
      format: 'gen9ou',
      version: '0.11.0',
      startsAt: 1_780_000_000,
      status: 'scheduled',
      gamesPerMatchup: 2,
      parallelTables: 2,
      hardware: 'L4',
    });
    const entVers = ['entrant-a', 'entrant-b', 'entrant-c'].map((slug, idx) => {
      const ag = db.getAgentBySlug(slug)!;
      const sub = db.createSubmission({
        agentId: ag.id,
        version: '1.0.0',
        package: 'oci',
        url: `ghcr.io/pkmn/${slug}:1.0.0`,
        sha256: String(idx + 3).repeat(64),
        ladderIds: [],
        tournamentIds: ['sf-test'],
        now: 1_760_000_310 + idx,
      });
      db.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: 1_760_000_320});
      return sub;
    });

    const rrGames: Array<[number, number, 'W' | 'L']> = [
      [entVers[0].id, entVers[1].id, 'W'],
      [entVers[0].id, entVers[1].id, 'W'],
      [entVers[0].id, entVers[2].id, 'W'],
      [entVers[0].id, entVers[2].id, 'W'],
      [entVers[1].id, entVers[2].id, 'W'],
      [entVers[1].id, entVers[2].id, 'L'],
    ];
    rrGames.forEach(([p1, p2, outcome], i) => {
      db.recordCompletedTournamentGame({
        id: `rr-${i + 1}`,
        tournamentId: 'sf-test',
        stage: 'Round Robin',
        cycle: 1,
        matchupGame: i + 1,
        outcome,
        p1: {versionId: p1, team: 'Pikachu|||static|||||||]'},
        p2: {versionId: p2, team: 'Pikachu|||static|||||||]'},
        games: [
          {
            gameNumber: 1,
            seed: '1,2,3,4',
            outcome,
            turns: 10,
            endReason: 'normal',
            p1: {bankSeconds: 100},
            p2: {bankSeconds: 100},
          },
        ],
        completedAt: 1_780_001_000 + i,
      });
    });
    for (let i = 0; i < 10; i++) {
      db.recordCompletedTournamentGame({
        id: `sf-${i + 1}`,
        tournamentId: 'sf-test',
        stage: 'Superfinal',
        cycle: 1,
        matchupGame: i + 1,
        outcome: 'W',
        p1: {versionId: entVers[0].id, team: 'Pikachu|||static|||||||]'},
        p2: {versionId: entVers[1].id, team: 'Pikachu|||static|||||||]'},
        games: [
          {
            gameNumber: 1,
            seed: '1,2,3,4',
            outcome: 'W',
            turns: 10,
            endReason: 'normal',
            p1: {bankSeconds: 100},
            p2: {bankSeconds: 100},
          },
        ],
        completedAt: 1_780_002_000 + i,
      });
    }
    db.setTournamentStatus('sf-test', 'completed', 1_780_003_000);
  });

  afterEach(() => {
    db.close();
  });

  test('excludes Superfinal games from Stage 1 Round Robin tiebreak Elo', () => {
    const finalEntrants = db.getTournamentEntrants('sf-test');
    expect(finalEntrants.map(e => [e.agentSlug, e.finalRank])).toEqual([
      ['entrant-a', 1],
      ['entrant-b', 2],
      ['entrant-c', 3],
    ]);
  });

  test('clears finalRank when a completed tournament is reopened to running', () => {
    db.setTournamentStatus('sf-test', 'running', 1_780_003_100);
    expect(db.getTournamentEntrants('sf-test').every(e => e.finalRank === undefined)).toBe(true);
  });

  test('getTournamentBestOf infers N for Best-of-N rules or formats', () => {
    expect(database.getTournamentBestOf('gen9ou', undefined)).toBe(1);
    expect(database.getTournamentBestOf('gen1ou', ['Sleep Clause Mod'])).toBe(1);
    expect(
      database.getTournamentBestOf('gen9championsvgc2026regmc', ['Open Team Sheets', 'Best of = 3'])
    ).toBe(3);
    expect(database.getTournamentBestOf('gen9championsvgc2026regmc', '["Best-of-3"]')).toBe(3);
    expect(database.getTournamentBestOf('gen9vgc2026regibo3', undefined)).toBe(3);
    expect(database.getTournamentBestOf('gen9vgc2026regibo5', ['Best of = 5'])).toBe(5);
  });

  test('persists Best-of-N per-game telemetry in tournament_games linked to matches', () => {
    db.upsertTournament({
      id: 'bo3-tour',
      name: 'VGC Bo3 Tour',
      format: 'gen9championsvgc2026regmc',
      version: '0.11.0',
      rulesJson: JSON.stringify(['Open Team Sheets', 'Best of = 3']),
      startsAt: 1_785_000_000,
      status: 'running',
      gamesPerMatchup: 4,
      parallelTables: 2,
      hardware: 'L4',
    });
    expect(db.getTournament('bo3-tour')?.bestOf).toBe(3);

    const entVers = db.getTournamentEntrants('sf-test');
    for (const e of entVers) {
      db.upsertTournamentEntrant({
        tournamentId: 'bo3-tour',
        agentId: e.agentId,
        versionId: e.versionId,
        seed: e.seed,
      });
    }
    const recorded = db.recordCompletedTournamentGame({
      id: 'bo3-m1',
      tournamentId: 'bo3-tour',
      stage: 'Round Robin',
      cycle: 1,
      matchupGame: 1,
      outcome: 'W',
      p1: {versionId: entVers[0].versionId, team: 'Pikachu|||static|||||||]'},
      p2: {versionId: entVers[1].versionId, team: 'Pikachu|||static|||||||]'},
      games: [
        {
          gameNumber: 1,
          seed: '1,2,3,4',
          outcome: 'W',
          turns: 8,
          endReason: 'normal',
          p1: {
            bankSeconds: 135,
            initMillis: 950,
            teamPreviewMillis: 420,
            meanTurnMillis: 290,
            peakRam: 1200,
          },
          p2: {
            bankSeconds: 120,
            initMillis: 600,
            teamPreviewMillis: 310,
            meanTurnMillis: 400,
            peakRam: 1400,
          },
        },
        {
          gameNumber: 2,
          seed: '5,6,7,8',
          outcome: 'L',
          turns: 10,
          endReason: 'normal',
          p1: {bankSeconds: 118, meanTurnMillis: 320, peakRam: 1220},
          p2: {bankSeconds: 130, meanTurnMillis: 410, peakRam: 1450},
        },
        {
          gameNumber: 3,
          seed: '9,10,11,12',
          outcome: 'W',
          turns: 9,
          endReason: 'timeout',
          p1: {bankSeconds: 112, meanTurnMillis: 320, peakRam: 1240},
          p2: {bankSeconds: 0, meanTurnMillis: 450, peakRam: 1480},
        },
      ],
      completedAt: 1_785_000_500,
    });
    expect(recorded.duplicate).toBe(false);
    expect(recorded.game.games).toHaveLength(3);
    expect(recorded.game.games[1].seed).toBe('5,6,7,8');
    expect(recorded.game.games[2].seed).toBe('9,10,11,12');
    expect(recorded.game.games.map(g => g.outcome)).toEqual(['W', 'L', 'W']);
    expect(recorded.game.games.map(g => g.turns)).toEqual([8, 10, 9]);
    expect(recorded.game.games[2].endReason).toBe('timeout');
    expect(recorded.game.games[2].p1.bankSeconds).toBe(112);
    expect(recorded.game.games[2].p2.bankSeconds).toBe(0);
    expect(recorded.game.games[0].p1.initMillis).toBe(950);
    expect(recorded.game.games[0].p1.teamPreviewMillis).toBe(420);
    expect(recorded.game.games[0].p2.initMillis).toBe(600);
    expect(recorded.game.games[0].p2.teamPreviewMillis).toBe(310);
    expect(recorded.game.games[2].p1.meanTurnMillis).toBe(320);
    expect(recorded.game.games[2].p2.peakRam).toBe(1480);
  });

  const createTelemetryDb = () => {
    const telDb = new database.Database(':memory:', {now: 1_760_000_000});
    telDb.syncLadders(database.LADDERS_FILE, 1_760_000_000);
    telDb.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
    telDb.syncProjectsFromYaml(`
- slug: alpha
  name: Alpha
  arena:
    developers:
      - github: alpha-dev
- slug: beta
  name: Beta
  arena:
    developers:
      - github: beta-dev
`, undefined, 1_760_000_000);
    telDb.setAgentLadders('alpha', database.ALL_SLOTS, 1_760_000_000);
    telDb.setAgentLadders('beta', database.ALL_SLOTS, 1_760_000_000);
    const alpha = telDb.getAgentBySlug('alpha')!;
    const beta = telDb.getAgentBySlug('beta')!;
    const vA = telDb.createSubmission({
      agentId: alpha.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://example.com/a.tar.gz',
      sha256: 'a'.repeat(64),
      ladderIds: ['gen9ou20261109', 'gen1ou20261109'],
      now: 1_760_000_010,
    });
    const vB = telDb.createSubmission({
      agentId: beta.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://example.com/b.tar.gz',
      sha256: 'b'.repeat(64),
      ladderIds: ['gen9ou20261109', 'gen1ou20261109'],
      now: 1_760_000_010,
    });
    telDb.applySubmissionStatus({
      versionId: vA.id,
      smokeStatus: 'passed',
      smokeDurationMillis: 1500,
      smokeInitMillis: 700,
      smokeTeamPreviewMillis: 250,
      smokeTurnMillis: 90,
      smokePeakRam: 100,
      now: 1_760_000_020,
    });
    telDb.applySubmissionStatus({versionId: vB.id, smokeStatus: 'passed', now: 1_760_000_020});
    return {telDb, alpha, vA, vB};
  };

  test('persists smoke timing telemetry on passed agent versions', () => {
    const {telDb, vA} = createTelemetryDb();
    try {
      const vAPassed = telDb.getVersionById(vA.id)!;
      expect(vAPassed.smokeInitMillis).toBe(700);
      expect(vAPassed.smokeTeamPreviewMillis).toBe(250);
      expect(vAPassed.smokeTurnMillis).toBe(90);
    } finally {
      telDb.close();
    }
  });

  test('averages per-ladder init, team preview, turn, mean RAM telemetry across matches', () => {
    const {telDb, alpha, vA, vB} = createTelemetryDb();
    try {
      telDb.recordCompletedMatch({
        match: {
          id: 'sv-m1',
          ladderId: 'gen9ou20261109',
          p1VersionId: vA.id,
          p2VersionId: vB.id,
          seed: '1,2,3,4',
          game1Outcome: 'W',
          game2Outcome: 'W',
          category: 'WW',
          game1Turns: 10,
          game2Turns: 12,
          game1EndReason: 'normal',
          game2EndReason: 'normal',
          p1Game1PeakRam: 200,
          p1Game2PeakRam: 400,
          p2Game1PeakRam: 100,
          p2Game2PeakRam: 100,
          p1Game1BankSeconds: 140,
          p1Game2BankSeconds: 140,
          p2Game1BankSeconds: 140,
          p2Game2BankSeconds: 140,
          p1Game1InitMillis: 1000,
          p1Game2InitMillis: 2000,
          p2Game1InitMillis: 500,
          p2Game2InitMillis: 500,
          p1Game1TeamPreviewMillis: 300,
          p1Game2TeamPreviewMillis: 500,
          p2Game1TeamPreviewMillis: 100,
          p2Game2TeamPreviewMillis: 100,
          p1Game1MeanTurnMillis: 100,
          p1Game2MeanTurnMillis: 200,
          p2Game1MeanTurnMillis: 50,
          p2Game2MeanTurnMillis: 50,
          completedAt: 1_760_000_100,
        },
      });
      telDb.recordCompletedMatch({
        match: {
          id: 'sv-m2',
          ladderId: 'gen9ou20261109',
          p1VersionId: vA.id,
          p2VersionId: vB.id,
          seed: '5,6,7,8',
          game1Outcome: 'W',
          game2Outcome: 'L',
          category: 'WL',
          game1Turns: 10,
          game2Turns: 12,
          game1EndReason: 'normal',
          game2EndReason: 'normal',
          p1Game1PeakRam: 600,
          p1Game2PeakRam: 600,
          p2Game1PeakRam: 100,
          p2Game2PeakRam: 100,
          p1Game1BankSeconds: 140,
          p1Game2BankSeconds: 140,
          p2Game1BankSeconds: 140,
          p2Game2BankSeconds: 140,
          p1Game1InitMillis: 2500,
          p1Game2InitMillis: 2500,
          p2Game1InitMillis: 500,
          p2Game2InitMillis: 500,
          p1Game1TeamPreviewMillis: 600,
          p1Game2TeamPreviewMillis: 600,
          p2Game1TeamPreviewMillis: 100,
          p2Game2TeamPreviewMillis: 100,
          p1Game1MeanTurnMillis: 250,
          p1Game2MeanTurnMillis: 250,
          p2Game1MeanTurnMillis: 50,
          p2Game2MeanTurnMillis: 50,
          completedAt: 1_760_000_200,
        },
      });

      const svEntry = telDb.getAgentLadderProfileEntries(alpha.id, 'gen9ou20261109')[0];
      expect(svEntry.meanInitMillis).toBe(2000);
      expect(svEntry.meanTeamPreviewMillis).toBe(500);
      expect(svEntry.meanTurnMillis).toBe(200);
      expect(svEntry.meanRam).toBe(450);
      expect(svEntry.peakRam).toBe(600);
    } finally {
      telDb.close();
    }
  });

  test('leaves meanTeamPreviewMillis undefined on ladders without team preview', () => {
    const {telDb, alpha, vA, vB} = createTelemetryDb();
    try {
      telDb.recordCompletedMatch({
        match: {
          id: 'rby-m1',
          ladderId: 'gen1ou20261109',
          p1VersionId: vA.id,
          p2VersionId: vB.id,
          seed: '9,10,11,12',
          game1Outcome: 'W',
          game2Outcome: 'W',
          category: 'WW',
          game1Turns: 15,
          game2Turns: 15,
          game1EndReason: 'normal',
          game2EndReason: 'normal',
          p1Game1PeakRam: 120,
          p1Game2PeakRam: 140,
          p2Game1PeakRam: 100,
          p2Game2PeakRam: 100,
          p1Game1BankSeconds: 140,
          p1Game2BankSeconds: 140,
          p2Game1BankSeconds: 140,
          p2Game2BankSeconds: 140,
          p1Game1InitMillis: 800,
          p1Game2InitMillis: 800,
          p2Game1InitMillis: 400,
          p2Game2InitMillis: 400,
          p1Game1MeanTurnMillis: 80,
          p1Game2MeanTurnMillis: 100,
          p2Game1MeanTurnMillis: 40,
          p2Game2MeanTurnMillis: 40,
          completedAt: 1_760_000_300,
        },
      });

      const rbyEntry = telDb.getAgentLadderProfileEntries(alpha.id, 'gen1ou20261109')[0];
      expect(rbyEntry.meanInitMillis).toBe(800);
      expect(rbyEntry.meanTeamPreviewMillis).toBeUndefined();
      expect(rbyEntry.meanTurnMillis).toBe(90);
      expect(rbyEntry.meanRam).toBe(130);
      expect(rbyEntry.peakRam).toBe(140);
    } finally {
      telDb.close();
    }
  });

  test('getRecentMatchesForAgentOnLadder deduplicates self-play across versions', () => {
    const {telDb, alpha, vA, vB} = createTelemetryDb();
    try {
      const vA2 = telDb.createSubmission({
        agentId: alpha.id,
        version: '2.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/alpha-v2.tar.zst',
        sha256: 'c'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_000 + 15 * 86_400,
      });
      telDb.applySubmissionStatus({
        versionId: vA2.id,
        smokeStatus: 'passed',
        now: 1_760_000_010 + 15 * 86_400,
      });
      const base = {
        ladderId: 'gen1ou20261109',
        seed: '1,2,3,4',
        game1Outcome: 'W' as const,
        game2Outcome: 'L' as const,
        category: 'WL' as const,
        game1Turns: 12,
        game2Turns: 14,
        game1EndReason: 'normal',
        game2EndReason: 'normal',
        p1Game1PeakRam: 100,
        p1Game2PeakRam: 100,
        p2Game1PeakRam: 100,
        p2Game2PeakRam: 100,
        p1Game1BankSeconds: 140,
        p1Game2BankSeconds: 140,
        p2Game1BankSeconds: 140,
        p2Game2BankSeconds: 140,
        p1Game1InitMillis: 500,
        p1Game2InitMillis: 500,
        p2Game1InitMillis: 500,
        p2Game2InitMillis: 500,
        p1Game1MeanTurnMillis: 50,
        p1Game2MeanTurnMillis: 50,
        p2Game1MeanTurnMillis: 50,
        p2Game2MeanTurnMillis: 50,
      };
      telDb.recordCompletedMatch({
        match: {...base, id: 'm-1', p1VersionId: vA.id, p2VersionId: vB.id, completedAt: 100},
      });
      telDb.recordCompletedMatch({
        match: {...base, id: 'm-2', p1VersionId: vA.id, p2VersionId: vA2.id, completedAt: 200},
      });
      telDb.recordCompletedMatch({
        match: {...base, id: 'm-3', p1VersionId: vB.id, p2VersionId: vA2.id, completedAt: 300},
      });

      const recent = telDb.getRecentMatchesForAgentOnLadder(alpha.id, 'gen1ou20261109', 10);
      expect(recent.map(m => m.id)).toEqual(['m-3', 'm-2', 'm-1']);
    } finally {
      telDb.close();
    }
  });

  test('getRecentMatchesForAgentOnLadder returns empty array for non-positive limits', () => {
    const {telDb, alpha, vA, vB} = createTelemetryDb();
    try {
      telDb.recordCompletedMatch({
        match: {
          id: 'm-limit-1',
          ladderId: 'gen1ou20261109',
          p1VersionId: vA.id,
          p2VersionId: vB.id,
          seed: '1,2,3,4',
          game1Outcome: 'W',
          game2Outcome: 'L',
          category: 'WL',
          game1Turns: 12,
          game2Turns: 14,
          game1EndReason: 'normal',
          game2EndReason: 'normal',
          p1Game1PeakRam: 100,
          p1Game2PeakRam: 100,
          p2Game1PeakRam: 100,
          p2Game2PeakRam: 100,
          p1Game1BankSeconds: 140,
          p1Game2BankSeconds: 140,
          p2Game1BankSeconds: 140,
          p2Game2BankSeconds: 140,
          p1Game1InitMillis: 500,
          p1Game2InitMillis: 500,
          p2Game1InitMillis: 500,
          p2Game2InitMillis: 500,
          p1Game1MeanTurnMillis: 50,
          p1Game2MeanTurnMillis: 50,
          p2Game1MeanTurnMillis: 50,
          p2Game2MeanTurnMillis: 50,
          completedAt: 100,
        },
      });
      expect(telDb.getRecentMatchesForAgentOnLadder(alpha.id, 'gen1ou20261109', 0)).toEqual([]);
      expect(telDb.getRecentMatchesForAgentOnLadder(alpha.id, 'gen1ou20261109', -1)).toEqual([]);
    } finally {
      telDb.close();
    }
  });

  test('getMatchesPage filters ladder matches per agent with MULTI-INDEX OR predicate', () => {
    const {telDb, vA, vB} = createTelemetryDb();
    try {
      telDb.db.prepare("UPDATE ladders SET status = 'active' WHERE id = 'gen3ou20261109'").run();
      const base = {
        seed: '1,2,3,4',
        game1Outcome: 'W' as const,
        game2Outcome: 'L' as const,
        category: 'WL' as const,
        game1Turns: 12,
        game2Turns: 14,
        game1EndReason: 'normal',
        game2EndReason: 'normal',
        p1Game1PeakRam: 100,
        p1Game2PeakRam: 100,
        p2Game1PeakRam: 100,
        p2Game2PeakRam: 100,
        p1Game1BankSeconds: 140,
        p1Game2BankSeconds: 140,
        p2Game1BankSeconds: 140,
        p2Game2BankSeconds: 140,
        p1Game1InitMillis: 500,
        p1Game2InitMillis: 500,
        p2Game1InitMillis: 500,
        p2Game2InitMillis: 500,
        p1Game1MeanTurnMillis: 50,
        p1Game2MeanTurnMillis: 50,
        p2Game1MeanTurnMillis: 50,
        p2Game2MeanTurnMillis: 50,
      };
      telDb.recordCompletedMatch({
        match: {
          ...base,
          id: 'rby-1',
          ladderId: 'gen1ou20261109',
          p1VersionId: vA.id,
          p2VersionId: vB.id,
          completedAt: 100,
        },
      });
      telDb.recordCompletedMatch({
        match: {
          ...base,
          id: 'rby-2',
          ladderId: 'gen1ou20261109',
          p1VersionId: vB.id,
          p2VersionId: vA.id,
          completedAt: 200,
        },
      });
      telDb.recordCompletedMatch({
        match: {
          ...base,
          id: 'adv-1',
          ladderId: 'gen3ou20261109',
          p1VersionId: vA.id,
          p2VersionId: vB.id,
          completedAt: 300,
        },
      });

      const byAgent = telDb.getMatchesPage({
        ladderId: 'gen1ou20261109',
        agentSlug: 'alpha',
      });
      expect(byAgent.total).toBe(2);
      expect(byAgent.matches.map(m => m.id)).toEqual(['rby-2', 'rby-1']);

      const byPair = telDb.getMatchesPage({
        ladderId: 'gen1ou20261109',
        agentSlug: 'alpha',
        opponentSlug: 'beta',
      });
      expect(byPair.total).toBe(2);
      expect(byPair.matches.map(m => m.id)).toEqual(['rby-2', 'rby-1']);

      const plan = telDb.db.prepare(`
        EXPLAIN QUERY PLAN
        SELECT COUNT(*) AS count
        FROM matches m
        WHERE ((m.ladder_id = ? AND m.p1_version_id IN (?))
          OR (m.ladder_id = ? AND m.p2_version_id IN (?)))
      `).all('gen1ou20261109', vA.id, 'gen1ou20261109', vA.id) as Array<{detail: string}>;
      expect(plan.map(p => p.detail).join('\n')).toContain('MULTI-INDEX OR');
    } finally {
      telDb.close();
    }
  });

  test('getRatingSnapshotsForLadder filters by agentId in chronological order per version', () => {
    const {telDb, alpha, vA, vB} = createTelemetryDb();
    try {
      const ins = telDb.db.prepare(`
        INSERT INTO rating_snapshots (ladder_id, version_id, bucket_at, matches, elo, se, gxe)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const t10 = Math.floor(Date.UTC(2026, 10, 10, 0) / 1000);
      const t11 = Math.floor(Date.UTC(2026, 10, 11, 4) / 1000);
      const t12 = Math.floor(Date.UTC(2026, 10, 12, 8) / 1000);
      ins.run('gen1ou20261109', vA.id, t12, 12, 1620, 40, 62);
      ins.run('gen1ou20261109', vA.id, t10, 4, 1550, 60, 55);
      ins.run('gen1ou20261109', vB.id, t11, 8, 1480, 50, 48);

      const alphaSnaps = telDb.getRatingSnapshotsForLadder('gen1ou20261109', alpha.id);
      expect(alphaSnaps.map(s => `${s.versionId}:${s.bucketAt}`)).toEqual([
        `${vA.id}:${t10}`,
        `${vA.id}:${t12}`,
      ]);
    } finally {
      telDb.close();
    }
  });

  test('getRatingSnapshotsForLadder filters by multiple agent IDs', () => {
    const {telDb, alpha, vA, vB} = createTelemetryDb();
    try {
      const beta = telDb.getAgentBySlug('beta')!;
      const ins = telDb.db.prepare(`
        INSERT INTO rating_snapshots (ladder_id, version_id, bucket_at, matches, elo, se, gxe)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const t10 = Math.floor(Date.UTC(2026, 10, 10, 0) / 1000);
      const t11 = Math.floor(Date.UTC(2026, 10, 11, 4) / 1000);
      ins.run('gen1ou20261109', vA.id, t10, 4, 1550, 60, 55);
      ins.run('gen1ou20261109', vB.id, t11, 8, 1480, 50, 48);

      const filtered = telDb.getRatingSnapshotsForLadder('gen1ou20261109', [alpha.id, beta.id]);
      expect(filtered.map(s => `${s.agentId}:${s.bucketAt}`)).toEqual([
        `${alpha.id}:${t10}`,
        `${beta.id}:${t11}`,
      ]);
    } finally {
      telDb.close();
    }
  });

  test('getPairAggregatesForAgentOnLadder returns only pairs involving that agent', () => {
    const {telDb, alpha, vA, vB} = createTelemetryDb();
    try {
      telDb.syncProjectsFromYaml(`
- name: Alpha
  active: 2026
  arena:
    owners:
      alpha: alpha.1
- name: Beta
  active: 2026
  arena:
    owners:
      beta: beta.2
- name: Gamma
  active: 2026
  arena:
    owners:
      gamma: gamma.3
`, undefined, 1_760_000_000);
      telDb.setAgentLadders('gamma', database.ALL_SLOTS, 1_760_000_000);
      const gamma = telDb.getAgentBySlug('gamma')!;
      const vG = telDb.createSubmission({
        agentId: gamma.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/gamma.tar.zst',
        sha256: 'd'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_010,
      });
      telDb.applySubmissionStatus({versionId: vG.id, smokeStatus: 'passed', now: 1_760_000_020});
      const insPair = telDb.db.prepare(`
        INSERT INTO pair_aggregates (
          ladder_id, low_version_id, high_version_id, ww, wt, split, tl, ll
        )
        VALUES ('gen1ou20261109', ?, ?, 2, 0, 1, 0, 0)
      `);
      insPair.run(Math.min(vA.id, vB.id), Math.max(vA.id, vB.id));
      insPair.run(Math.min(vB.id, vG.id), Math.max(vB.id, vG.id));

      const alphaPairs = telDb.getPairAggregatesForAgentOnLadder('gen1ou20261109', alpha.id);
      expect(alphaPairs).toHaveLength(1);
      expect([alphaPairs[0].lowVersionId, alphaPairs[0].highVersionId]).toEqual([
        Math.min(vA.id, vB.id),
        Math.max(vA.id, vB.id),
      ]);
    } finally {
      telDb.close();
    }
  });

  test('getLadderHubSummaries computes entrant count, match count, plus #1 winner', () => {
    const {telDb, vA, vB} = createTelemetryDb();
    try {
      telDb.db.prepare("UPDATE ladders SET status = 'active' WHERE id = 'gen1ou20261109'").run();
      telDb.db.prepare(`
        UPDATE ladder_entries
        SET matches = 50, ww = 34, ll = 16, elo = 1640, se = 28,
            gxe = 68.4, rank_current = 1
        WHERE ladder_id = 'gen1ou20261109' AND version_id = ?
      `).run(vA.id);
      telDb.db.prepare(`
        UPDATE ladder_entries
        SET matches = 50, ww = 16, ll = 34, elo = 1360, se = 28,
            gxe = 31.6, rank_current = 2
        WHERE ladder_id = 'gen1ou20261109' AND version_id = ?
      `).run(vB.id);

      const summary = telDb.getLadderHubSummaries().get('gen1ou20261109');
      expect(summary).toEqual({
        entrantCount: 2,
        matchCount: 50,
        hasActiveEntries: true,
        top1: {
          slug: 'alpha',
          name: 'Alpha',
          version: '1.0.0',
          elo: 1640,
          ci95: 55,
          gxe: 68.4,
          wins: 34,
          losses: 16,
          ties: 0,
        },
      });
    } finally {
      telDb.close();
    }
  });

  test('getLatestAgentLadderArtifact returns the newest passed ladder submission artifact', () => {
    const {telDb, alpha} = createTelemetryDb();
    try {
      telDb.refundCooldown('alpha', 1_760_000_050);
      const v2 = telDb.createSubmission({
        agentId: alpha.id,
        version: '2.0.0',
        package: 'oci',
        url: 'https://github.com/pkmn/alpha-2.0.0.tar',
        sha256: 'c'.repeat(64),
        ladderIds: ['gen3ou20261109'],
        now: 1_760_000_100,
      });
      telDb.applySubmissionStatus({
        versionId: v2.id,
        smokeStatus: 'passed',
        unpackedBytes: 128 * 1024 * 1024,
        now: 1_760_000_110,
      });
      expect(telDb.getLatestAgentLadderArtifact(alpha.id)).toEqual({
        package: 'oci',
        unpackedBytes: 128 * 1024 * 1024,
      });
    } finally {
      telDb.close();
    }
  });

  test('getTournamentGames paginates completed games with offset', () => {
    const {telDb, alpha, vA, vB} = createTelemetryDb();
    try {
      const beta = telDb.getAgentBySlug('beta')!;
      telDb.upsertTournament({
        id: '9',
        name: 'Tournament #9',
        format: 'gen1ou',
        version: '0.11.0',
        gamesPerMatchup: 6,
        parallelTables: 1,
        hardware: 'Mac mini M4',
        status: 'running',
        startsAt: 1_760_000_000,
      });
      telDb.upsertTournamentEntrant({
        tournamentId: '9',
        agentId: alpha.id,
        versionId: vA.id,
        seed: 1,
      });
      telDb.upsertTournamentEntrant({
        tournamentId: '9',
        agentId: beta.id,
        versionId: vB.id,
        seed: 2,
      });
      for (let i = 1; i <= 5; i++) {
        telDb.upsertTournamentGame({
          id: `t9-g${i}`,
          tournamentId: '9',
          stage: 'Round Robin',
          cycle: i,
          matchupGame: i,
          status: 'completed',
          outcome: 'W',
          p1: {versionId: vA.id},
          p2: {versionId: vB.id},
          games: [{gameNumber: 1, seed: `1,2,3,${i}`, outcome: 'W', turns: 12}],
          completedAt: 1_760_000_000 + i * 10,
        });
      }
      telDb.upsertTournamentGame({
        id: 't9-pending',
        tournamentId: '9',
        stage: 'Round Robin',
        cycle: 6,
        matchupGame: 6,
        status: 'pending',
        p1: {versionId: vA.id},
        p2: {versionId: vB.id},
      });

      expect(telDb.countTournamentGames('9')).toBe(5);
      expect(telDb.getTournamentGames('9', 2, 0).map(g => g.id)).toEqual(['t9-g5', 't9-g4']);
      expect(telDb.getTournamentGames('9', 2, 2).map(g => g.id)).toEqual(['t9-g3', 't9-g2']);
      expect(telDb.getTournamentGames('9', 2, 4).map(g => g.id)).toEqual(['t9-g1']);
      expect(telDb.getTournamentGames('9', 0, 0)).toEqual([]);
    } finally {
      telDb.close();
    }
  });

  test('tournament entry queries expose smokeInfoStatus preferring tournament diagnostics', () => {
    const infoDb = new database.Database(':memory:');
    try {
      const now = 1_760_000_000;
      infoDb.syncLadders(undefined, now);
      infoDb.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena:\n    owners:\n      a: a.1\n' +
        '- name: Beta\n  active: 2026\n  arena:\n    owners:\n      b: b.2\n',
        undefined,
        now
      );
      const alpha = infoDb.getAgentBySlug('alpha')!;
      const beta = infoDb.getAgentBySlug('beta')!;
      infoDb.upsertTournament({
        id: 't-info',
        name: 'Tournament #11',
        format: 'gen9ou',
        version: '0.11.0',
        startsAt: now + 7 * 86_400,
        status: 'scheduled',
        gamesPerMatchup: 4,
        parallelTables: 2,
        hardware: 'L4',
      });

      const vAlpha = infoDb.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'oci',
        url: 'ghcr.io/pkmn/alpha:1.0.0',
        sha256: 'a'.repeat(64),
        ladderIds: [],
        tournamentIds: ['t-info'],
        now,
      });
      infoDb.applySubmissionStatus({
        versionId: vAlpha.id,
        smokeStatus: 'passed',
        diagnostics: [{
          tournamentId: 't-info',
          format: 'gen9ou',
          turns: 5,
          endReason: 'win',
          durationMillis: 2000,
          battleLog: '|turn|1\n|win|Alpha',
          infoStatus: 'full',
        }, {
          ladderId: 'gen1ou20261109',
          format: 'gen1ou',
          turns: 5,
          endReason: 'win',
          durationMillis: 2000,
          battleLog: '|turn|1\n|win|Alpha',
          infoStatus: 'none',
        }],
        now: now + 10,
      });

      const vBeta = infoDb.createSubmission({
        agentId: beta.id,
        version: '1.0.0',
        package: 'oci',
        url: 'ghcr.io/pkmn/beta:1.0.0',
        sha256: 'b'.repeat(64),
        ladderIds: [],
        tournamentIds: ['t-info'],
        now,
      });
      infoDb.applySubmissionStatus({
        versionId: vBeta.id,
        smokeStatus: 'passed',
        diagnostics: [{
          format: 'gen9ou',
          turns: 5,
          endReason: 'win',
          durationMillis: 2000,
          battleLog: '|turn|1\n|win|Beta',
          infoStatus: 'partial',
        }],
        now: now + 10,
      });

      const byAgent = infoDb.getTournamentEntrantsByAgent();
      expect(byAgent.get(alpha.id)?.[0].smokeInfoStatus).toBe('full');
      expect(byAgent.get(beta.id)?.[0].smokeInfoStatus).toBe('partial');

      expect(infoDb.getTournamentEntriesForAgent(alpha.id)[0].smokeInfoStatus).toBe('full');
      expect(infoDb.getTournamentEntriesForAgent(beta.id)[0].smokeInfoStatus).toBe('partial');

      infoDb.db.prepare('DELETE FROM smoke_diagnostics WHERE version_id = ?').run(vBeta.id);
      expect(infoDb.getTournamentEntriesForAgent(beta.id)[0].smokeInfoStatus).toBeUndefined();
      expect('smokeInfoStatus' in infoDb.getTournamentEntriesForAgent(beta.id)[0]).toBe(false);
    } finally {
      infoDb.close();
    }
  });

  test('tournament entry queries aggregate minimum info_status across multiple diagnostics', () => {
    const infoDb = new database.Database(':memory:');
    try {
      const now = 1_760_000_000;
      infoDb.syncLadders(undefined, now);
      infoDb.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena:\n    owners:\n      a: a.1\n' +
        '- name: Beta\n  active: 2026\n  arena:\n    owners:\n      b: b.2\n',
        undefined,
        now
      );
      const alpha = infoDb.getAgentBySlug('alpha')!;
      const beta = infoDb.getAgentBySlug('beta')!;
      infoDb.upsertTournament({
        id: 't-agg',
        name: 'Tournament #12',
        format: 'gen9ou',
        version: '0.11.0',
        startsAt: now + 7 * 86_400,
        status: 'scheduled',
        gamesPerMatchup: 4,
        parallelTables: 2,
        hardware: 'L4',
      });

      const vAlpha = infoDb.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'oci',
        url: 'ghcr.io/pkmn/alpha:1.0.0',
        sha256: 'a'.repeat(64),
        ladderIds: [],
        tournamentIds: ['t-agg'],
        now,
      });
      infoDb.applySubmissionStatus({
        versionId: vAlpha.id,
        smokeStatus: 'passed',
        diagnostics: [{
          tournamentId: 't-agg',
          format: 'gen9ou',
          turns: 5,
          endReason: 'win',
          durationMillis: 2000,
          battleLog: '|turn|1\n|win|Alpha',
          infoStatus: 'full',
        }, {
          tournamentId: 't-agg',
          format: 'gen9ou',
          turns: 5,
          endReason: 'win',
          durationMillis: 2000,
          battleLog: '|turn|1\n|win|Alpha',
          infoStatus: 'partial',
        }],
        now: now + 10,
      });

      const vBeta = infoDb.createSubmission({
        agentId: beta.id,
        version: '1.0.0',
        package: 'oci',
        url: 'ghcr.io/pkmn/beta:1.0.0',
        sha256: 'b'.repeat(64),
        ladderIds: [],
        tournamentIds: ['t-agg'],
        now,
      });
      infoDb.applySubmissionStatus({
        versionId: vBeta.id,
        smokeStatus: 'passed',
        diagnostics: [{
          tournamentId: 't-agg',
          format: 'gen9ou',
          turns: 5,
          endReason: 'win',
          durationMillis: 2000,
          battleLog: '|turn|1\n|win|Beta',
          infoStatus: 'partial',
        }, {
          tournamentId: 't-agg',
          format: 'gen9ou',
          turns: 5,
          endReason: 'win',
          durationMillis: 2000,
          battleLog: '|turn|1\n|win|Beta',
          infoStatus: 'none',
        }],
        now: now + 10,
      });

      expect(infoDb.getTournamentEntrantsByAgent().get(alpha.id)?.[0].smokeInfoStatus).toBe(
        'partial'
      );
      expect(infoDb.getTournamentEntrantsByAgent().get(beta.id)?.[0].smokeInfoStatus).toBe('none');
      expect(infoDb.getTournamentEntriesForAgent(alpha.id)[0].smokeInfoStatus).toBe('partial');
      expect(infoDb.getTournamentEntriesForAgent(beta.id)[0].smokeInfoStatus).toBe('none');
    } finally {
      infoDb.close();
    }
  });
});

describe('per-ladder qualification & migrations', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-agent-ladders-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('migrates populated database through 0005–0008 matching fresh schema', () => {
    const preSchemaDir = path.join(tmpDir, 'pre-schema');
    const emptyMigDir = path.join(tmpDir, 'empty-mig');
    fs.mkdirSync(preSchemaDir, {recursive: true});
    fs.mkdirSync(emptyMigDir, {recursive: true});
    for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
      if (
        file === 'agent-ladders.sql' ||
        file === 'config.sql' ||
        file === 'smoke-diagnostics.sql' ||
        file === 'discord-watches.sql' ||
        file === 'eligibility-notifications.sql' ||
        file === 'pool-roster-exposure.sql' ||
        !file.endsWith('.sql')
      ) {
        continue;
      }
      let sql = fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
      if (file === 'agents.sql') {
        sql = sql
          .split('\n')
          .filter(line => !/^\s*(unlimited_smoke_tests|versioning)\b/.test(line))
          .join('\n')
          .replace(/updated_at INTEGER NOT NULL,/, 'updated_at INTEGER NOT NULL');
      }
      if (file === 'developers.sql') {
        const tokenColRe =
          /^\s*(api_token_hash|api_token_prefix|api_token_created_at|api_token_last_used_at)\b/;
        sql = sql
          .split('\n')
          .filter(
            line => !tokenColRe.test(line) &&
              !/^CREATE UNIQUE INDEX IF NOT EXISTS idx_developers_api_token_hash\b/.test(line)
          )
          .join('\n')
          .replace(
            /created_at INTEGER NOT NULL,/,
            'verified_at INTEGER,\n  created_at INTEGER NOT NULL'
          );
      }
      if (file === 'ladder-entries.sql') {
        const addedCols = new RegExp(
          '^\\s*(mean_cpu_cores|cpu_matches|mean_gpu_percent|gpu_matches|' +
          'invalid_choices|invalid_cant_move|invalid_cant_switch|invalid_target|' +
          'invalid_other|unavailable_choices|current_unbeaten_streak|current_winless_streak|' +
          'max_unbeaten_streak|max_winless_streak)\\b'
        );
        sql = sql
          .split('\n')
          .filter(line => !addedCols.test(line))
          .join('\n')
          .replace(
            'se REAL NOT NULL DEFAULT 350.0,',
            'se REAL NOT NULL DEFAULT 350.0,\n  lcb REAL NOT NULL DEFAULT 814.0,'
          )
          .replace('max_elo REAL,', 'max_lcb REAL,\n  max_elo REAL,')
          .replace('ranked_at INTEGER,', 'settled_at INTEGER,');
      }
      if (file === 'agent-ladder-stats.sql') {
        sql = restoreLegacyAgentStreakCols(sql)
          .replace('max_elo REAL,', 'max_lcb REAL,\n  max_elo REAL,');
      }
      if (file === 'matches.sql') {
        const addedCols = new RegExp(
          '^\\s*((?:p1|p2)_game[12]_(?:cpu_cores|gpu_percent|pokemon)|' +
          'game[12]_(?:win_history|duration_millis)|p[12]_elo_(?:before|after)|started_at)\\b'
        );
        sql = sql
          .split('\n')
          .filter(line => !addedCols.test(line))
          .join('\n')
          .replace(/completed_at INTEGER NOT NULL,/, 'completed_at INTEGER NOT NULL');
      }
      if (file === 'tournament-games.sql') {
        const addedCols = /^\s*(p1|p2)_pokemon\b/;
        sql = sql.split('\n').filter(line => !addedCols.test(line)).join('\n');
      }
      if (file === 'tournaments.sql') {
        sql = sql
          .split('\n')
          .filter(line => !/^\s*(superfinal_points|max_entrants)\b/.test(line))
          .join('\n')
          .replace(/completed_at INTEGER,/, 'completed_at INTEGER');
      }
      if (file === 'agent-versions.sql') {
        sql = sql.replace(
          "CHECK (smoke_status IN ('pending', 'staged', 'passed', " +
            "'failed', 'discarded', 'quarantined'))",
          "CHECK (smoke_status IN ('pending', 'passed', 'failed', 'quarantined'))"
        ).replace(
          /notified INTEGER NOT NULL DEFAULT 0 CHECK \(notified IN \(0, 1\)\)\n\);/,
          'notified INTEGER NOT NULL DEFAULT 0 CHECK (notified IN (0, 1)),\n' +
            '  UNIQUE (agent_id, version)\n);'
        ).replace(
          /CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_versions_claimed[\s\S]*?;\s*/,
          ''
        );
      }
      if (file === 'rating-snapshots.sql') {
        sql = sql
          .replace('bucket_at INTEGER NOT NULL,', 'day_utc TEXT NOT NULL,')
          .replace('se REAL NOT NULL,', 'se REAL NOT NULL,\n  lcb REAL NOT NULL,')
          .replace(
            'PRIMARY KEY (ladder_id, version_id, bucket_at)',
            'PRIMARY KEY (ladder_id, version_id, day_utc)'
          );
      }
      if (file === 'pair-aggregates.sql') {
        const addedCols = new RegExp(
          '^\\s*(low_known|high_known|low_unbeaten_streak|high_unbeaten_streak|' +
          'low_max_unbeaten_streak|high_max_unbeaten_streak)\\b'
        );
        sql = sql.split('\n').filter(line => !addedCols.test(line)).join('\n');
      }
      if (file === 'agent-ladder-teams.sql') {
        sql = sql.split('\n').filter(line => !/^\s*uses\b/.test(line)).join('\n');
      }
      sql = restorePreWeightSchema(file, sql, false);
      fs.writeFileSync(path.join(preSchemaDir, file), sql);
    }

    const dbFile = path.join(tmpDir, 'prod.sqlite');
    const legacyDb = new database.Database(dbFile, {
      schemaDir: preSchemaDir,
      migrationDir: emptyMigDir,
      now: 1_760_000_000,
    });
    legacyDb.db.exec(`
      INSERT INTO ladders (id, slot, name, format, version, team, min, status, created_at) VALUES
        ('gen1ou20261109', 'rby', 'RBY', 'gen1ou', '0.11.0', 'harvested', 2, 'active', 1760000000);
      INSERT INTO tournaments (
        id, name, format, version, games_per_matchup, parallel_tables, hardware,
        status, starts_at
      ) VALUES (
        't1', 'Invitational', 'gen9ou', '0.11.0', 2, 1, '1x A100',
        'scheduled', 1760100000
      );
      INSERT INTO agents (slug, name, status, updated_at) VALUES
        ('magpie', 'Magpie', 'qualified', 1760000000),
        ('mocca', 'Mocca', 'qualified', 1760000000),
        ('missingnozero', 'MissingNo.Zero', 'qualified', 1760000000),
        ('other', 'Other', 'qualified', 1760000000),
        ('retired-proj', 'Retired Proj', 'disabled', 1760000000);
      INSERT INTO developers (agent_id, github_login, smogon_username, created_at) VALUES
        ((SELECT id FROM agents WHERE slug = 'magpie'), 'magpie-dev', 'magpie-smogon', 1760000000);
      INSERT INTO agent_versions (
        agent_id, version, package, url, sha256, ladders_json, tournaments_json,
        smoke_status, submitted_at, activated_at, notified
      ) VALUES (
        (SELECT id FROM agents WHERE slug = 'magpie'),
        '1.0.0', 'bundle', 'https://example.com/magpie.tar.gz',
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        '["gen1ou20261109"]', '[]', 'passed', 1760000000, 1760000010, 0
      ), (
        (SELECT id FROM agents WHERE slug = 'mocca'),
        '1.0.0', 'bundle', 'https://example.com/mocca.tar.gz',
        'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        '["gen1ou20261109"]', '[]', 'passed', 1760000001, 1760000011, 1
      );
      INSERT INTO ladder_entries (ladder_id, version_id, role, matches, se, started_at) VALUES
        ('gen1ou20261109', 1, 'champion', 30, 25.0, 1760000010),
        ('gen1ou20261109', 2, 'champion', 30, 25.0, 1760000011);
      INSERT INTO matches (
        id, ladder_id, p1_version_id, p2_version_id, seed,
        game1_outcome, game2_outcome, category,
        game1_turns, game2_turns, game1_end_reason, game2_end_reason,
        p1_game1_peak_ram, p1_game2_peak_ram, p2_game1_peak_ram, p2_game2_peak_ram,
        p1_game1_bank_seconds, p1_game2_bank_seconds, p2_game1_bank_seconds, p2_game2_bank_seconds,
        p1_game1_mean_turn_millis, p1_game2_mean_turn_millis,
        p2_game1_mean_turn_millis, p2_game2_mean_turn_millis,
        completed_at
      ) VALUES (
        'm-pre-mig-1', 'gen1ou20261109', 1, 2, '1,2,3,4',
        'W', 'L', 'WL', 12, 14, 'normal', 'normal',
        50, 50, 60, 60, 120, 120, 110, 110, 40, 40, 50, 50, 1760000020
      );
      INSERT INTO pair_aggregates (ladder_id, low_version_id, high_version_id, split) VALUES
        ('gen1ou20261109', 1, 2, 1);
      INSERT INTO rating_snapshots (
        ladder_id, version_id, day_utc, matches, elo, se, lcb, gxe
      ) VALUES
        ('gen1ou20261109', 1, '2025-10-09', 1, 1500, 100, 1300, 50);
      INSERT INTO agent_ladder_stats (ladder_id, agent_id, max_elo_version_id) VALUES
        ('gen1ou20261109', (SELECT id FROM agents WHERE slug = 'magpie'), 1);
      INSERT INTO tournament_entrants (tournament_id, agent_id, version_id, seed) VALUES
        ('t1', (SELECT id FROM agents WHERE slug = 'magpie'), 1, 1),
        ('t1', (SELECT id FROM agents WHERE slug = 'mocca'), 2, 2);
      INSERT INTO tournament_matches (
        id, tournament_id, stage, cycle, matchup_game, p1_version_id, p2_version_id,
        status, outcome, completed_at
      ) VALUES (
        'tm-1', 't1', 'Round Robin', 1, 1, 1, 2, 'completed', 'W', 1760000030
      );
    `);
    legacyDb.close();

    const migratedDb = new database.Database(dbFile, {now: 1_760_000_100});
    const freshDb = new database.Database(':memory:', {now: 1_760_000_100});
    try {
      expect(compareDatabaseSchemas(migratedDb.db, freshDb.db)).toEqual([]);
      expect(migratedDb.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(migratedDb.getAppliedMigrations().map(m => m.version)).toEqual([
        '0001-agent-ladders.sql',
        '0002-sync-agent-status.sql',
        '0003-config.sql',
        '0004-backfill-passed-notified.sql',
        '0005-telemetry-aggregates.sql',
        '0006-smoke-diagnostics.sql',
        '0007-staged-smoke-status.sql',
        '0008-discord-watches.sql',
        '0009-info-status.sql',
        '0010-unlimited-smoke-tests.sql',
        '0011-developer-api-tokens.sql',
        '0012-rating-snapshot-buckets.sql',
        '0013-match-pokemon-health.sql',
        '0014-match-win-history.sql',
        '0015-pools-balance.sql',
        '0016-backfill-pools-known.sql',
        '0017-drop-developer-verified-at.sql',
        '0018-gpu-telemetry.sql',
        '0019-survey-responses.sql',
        '0020-match-elo.sql',
        '0021-match-metrics.sql',
        '0022-smoke-diagnostics-created-index.sql',
        '0023-drop-lcb.sql',
        '0024-rename-settled-at.sql',
        '0025-eligibility-notifications.sql',
        '0026-unbeaten-winless-streaks.sql',
        '0027-backfill-unbeaten-winless-streaks.sql',
        '0028-agent-ladder-cooldown-refund.sql',
        '0029-backfill-agent-ladder-cooldown-refund.sql',
        '0030-ladder-entry-events.sql',
        '0031-pinned-ladder.sql',
        '0032-ps-ladders.sql',
        '0033-drop-agent-ladder-stats-streaks.sql',
        '0034-tournament-superfinal-and-cap.sql',
        '0035-ps-ladders-ranks.sql',
        '0036-matchmaking-weights.sql',
        '0037-drop-pinned-ladder.sql',
        '0038-ladder-entry-events-quarantined.sql',
        '0039-drop-redundant-tournament-index.sql',
        '0040-agents-versioning.sql',
      ]);
      expect(migratedDb.getRatingSnapshotsForLadder('gen1ou20261109')).toEqual([
        expect.objectContaining({
          versionId: 1,
          bucketAt: Math.floor(Date.UTC(2025, 9, 9, 0) / 1000),
          matches: 1,
          elo: 1500,
        }),
      ]);
      expect(migratedDb.getVersionBySlugAndLabel('magpie', '1.0.0')?.notified).toBe(true);
      expect(migratedDb.getPendingVersionDms()).toEqual([]);
      expect(migratedDb.getRecentMatches(10)).toHaveLength(1);
      expect(migratedDb.getPsLadders('gen1ou20261109')).toEqual([]);
      expect(
        migratedDb.db.prepare('SELECT COUNT(*) AS n FROM tournament_matches').get()
      ).toEqual({n: 1});

      const magpie = migratedDb.getAgentBySlug('magpie')!;
      const mocca = migratedDb.getAgentBySlug('mocca')!;
      const missingno = migratedDb.getAgentBySlug('missingnozero')!;
      const other = migratedDb.getAgentBySlug('other')!;
      const retired = migratedDb.getAgentBySlug('retired-proj')!;

      // Verify post-0007 staged/discarded lifecycle, version-label reuse, and smoke_diagnostics
      // ON DELETE CASCADE on the migrated database.
      const postCooldown = 1_760_000_000 + 15 * 86_400;
      const v2 = migratedDb.createSubmission({
        agentId: magpie.id,
        version: '2.0.0',
        package: 'bundle',
        url: 'https://example.com/magpie-2.0.0.tar.zst',
        sha256: 'c'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: postCooldown,
      });
      migratedDb.applySubmissionStatus({
        versionId: v2.id,
        smokeStatus: 'staged',
        diagnostics: [{
          ladderId: 'gen1ou20261109',
          format: 'gen1ou',
          turns: 5,
          endReason: 'win',
          durationMillis: 1000,
          battleLog: '|turn|1',
        }],
        now: postCooldown + 10,
      });
      migratedDb.discardStagedVersion({versionId: v2.id, agentId: magpie.id});
      expect(migratedDb.getVersionById(v2.id)?.smokeStatus).toBe('discarded');
      const v2Retry = migratedDb.createSubmission({
        agentId: magpie.id,
        version: '2.0.0',
        package: 'bundle',
        url: 'https://example.com/magpie-2.0.0-r2.tar.zst',
        sha256: 'd'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: postCooldown + 20,
      });
      expect(v2Retry.id).toBeGreaterThan(v2.id);
      migratedDb.db.prepare('DELETE FROM agent_versions WHERE id = ?').run(v2.id);
      expect(migratedDb.getSmokeDiagnosticsForVersion(v2.id)).toEqual([]);

      expect(magpie.status).toBe('qualified');
      expect(migratedDb.getAgentLadders(magpie.id)).toEqual(['rby', 'adv']);
      expect(mocca.status).toBe('qualified');
      expect(migratedDb.getAgentLadders(mocca.id)).toEqual(['vgc']);
      expect(missingno.status).toBe('qualified');
      expect(migratedDb.getAgentLadders(missingno.id)).toEqual(['rand']);
      expect(other.status).toBe('pending');
      expect(migratedDb.getAgentLadders(other.id)).toEqual([]);
      expect(retired.status).toBe('disabled');
      expect(migratedDb.getAgentLadders(retired.id)).toEqual([]);
    } finally {
      migratedDb.close();
      freshDb.close();
    }
  });

  test(
    'preserves SQLite grants across syncProjects, rotation, and revoke without retiring',
    async () => {
      const db = new database.Database(':memory:');
      try {
        db.syncLadders(database.LADDERS_FILE, 1_760_000_000);
        db.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
        const yamlText = `
- name: Magpie
  active: 2025
  arena:
    owners:
      open-cover: opencover.723102
- name: Mocca
  active: 2026
  arena:
    owners:
      lucaspellegrinelli: lucaspll.765230
`;
        db.syncProjectsFromYaml(yamlText, undefined, 1_760_000_000);
        expect(db.getAgentBySlug('magpie')?.status).toBe('pending');
        expect(db.getAgentBySlug('mocca')?.status).toBe('pending');

        const logs: string[] = [];
        await runPkmnCli(['set-ladders', 'magpie', 'rby', 'adv'], {
          db,
          now: 1_760_000_010,
          log: line => logs.push(line),
        });
        await runPkmnCli(['set-ladders', 'mocca', 'vgc'], {
          db,
          now: 1_760_000_010,
          log: line => logs.push(line),
        });
        expect(logs[0]).toContain('rby, adv (status=qualified)');
        expect(logs[1]).toContain('vgc (status=qualified)');

        // Re-syncing projects.yml must not clobber SQLite grants.
        db.syncProjectsFromYaml(yamlText, undefined, 1_760_000_020);
        const magpie = db.getAgentBySlug('magpie')!;
        const mocca = db.getAgentBySlug('mocca')!;
        expect(magpie.status).toBe('qualified');
        expect(db.getAgentLadders(magpie.id)).toEqual(['rby', 'adv']);
        expect(mocca.status).toBe('qualified');
        expect(db.getAgentLadders(mocca.id)).toEqual(['vgc']);

        // Magpie can submit to RBY, not SV.
        expect(() => db.createSubmission({
          agentId: magpie.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://github.com/pkmn/magpie.tar.zst',
          sha256: 'a'.repeat(64),
          ladderIds: ['gen9ou20261109'],
          now: 1_760_000_030,
        })).toThrow(/not qualified for the SV ladder/);

        const v1 = db.createSubmission({
          agentId: magpie.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://github.com/pkmn/magpie.tar.zst',
          sha256: 'a'.repeat(64),
          ladderIds: ['gen1ou20261109'],
          now: 1_760_000_030,
        });
        db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: 1_760_000_040});
        db.refundCooldown('magpie', 1_760_000_050);

        // Revoking RBY leaves the active RBY entry running, while blocking future RBY submissions.
        db.setAgentLadder('magpie', 'rby', false, 1_760_000_060);
        expect(db.getAgentLadders(magpie.id)).toEqual(['adv']);
        expect(db.getActiveEntriesForAgent(magpie.id)).toHaveLength(1);
        expect(db.getActiveEntriesForAgent(magpie.id)[0].role).toBe('champion');
        expect(() => db.createSubmission({
          agentId: magpie.id,
          version: '1.1.0',
          package: 'bundle',
          url: 'https://github.com/pkmn/magpie-1.1.tar.zst',
          sha256: 'b'.repeat(64),
          ladderIds: ['gen1ou20261109'],
          now: 1_760_000_070,
        })).toThrow(/not qualified for the RBY ladder/);

        // Rotating VGC preserves Mocca's slot-based qualification on the next season.
        db.rotateLadder({
          oldLadderId: 'gen9championsvgc2026regmc',
          archivedName: 'VGC Reg M-C',
          next: {
            id: 'gen9championsvgc2026regmd',
            name: 'VGC',
            format: 'gen9championsvgc2026regmd',
            team: 'pools',
            teams: 20,
          },
          now: 1_760_000_080,
        });
        const vgcSub = db.createSubmission({
          agentId: mocca.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://github.com/pkmn/mocca.tar.zst',
          sha256: 'c'.repeat(64),
          ladderIds: ['gen9championsvgc2026regmd'],
          now: 1_760_000_090,
        });
        expect(vgcSub.ladders).toEqual(['gen9championsvgc2026regmd']);

        // Clearing all ladders returns agent to 'pending'.
        await runPkmnCli(['set-ladders', 'magpie', 'none'], {
          db,
          now: 1_760_000_100,
          log: () => undefined,
        });
        expect(db.getAgentBySlug('magpie')?.status).toBe('pending');
        expect(db.getAgentLadders(magpie.id)).toEqual([]);
      } finally {
        db.close();
      }
    }
  );

  test('createSubmission rejects settling ladders with 400', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      db.syncProjectsFromYaml(`
- name: 0 ERROR
  active: 2026
  arena:
    owners:
      pre: pre.10544
`, undefined, 1_760_000_000);
      db.setAgentLadders('0-error', ['rby', 'adv'], 1_760_000_000);
      db.db.prepare("UPDATE ladders SET status = 'settling' WHERE id = 'gen1ou20261109'").run();
      const agent = db.getAgentBySlug('0-error')!;
      let caught: unknown;
      try {
        db.createSubmission({
          agentId: agent.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://github.com/pkmn/0-error.tar.zst',
          sha256: 'a'.repeat(64),
          ladderIds: ['gen1ou20261109'],
          now: 1_760_000_010,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as {status?: number}).status).toBe(400);
      expect((caught as Error).message).toMatch(/settling.*closed/);
    } finally {
      db.close();
    }
  });

  test('createSubmission rejects archived ladders with 400', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      db.syncProjectsFromYaml(`
- name: 0 ERROR
  active: 2026
  arena:
    owners:
      pre: pre.10544
`, undefined, 1_760_000_000);
      db.setAgentLadders('0-error', ['rby', 'adv'], 1_760_000_000);
      db.db.prepare("UPDATE ladders SET status = 'archived' WHERE id = 'gen1ou20261109'").run();
      const agent = db.getAgentBySlug('0-error')!;
      let caught: unknown;
      try {
        db.createSubmission({
          agentId: agent.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://github.com/pkmn/0-error.tar.zst',
          sha256: 'a'.repeat(64),
          ladderIds: ['gen1ou20261109'],
          now: 1_760_000_010,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as {status?: number}).status).toBe(400);
      expect((caught as Error).message).toMatch(/archived.*closed/);
    } finally {
      db.close();
    }
  });

  test('syncProjects deletes agent_ladders rows when removing a project arena block', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      const withArena = `
- name: Magpie
  active: 2025
  arena:
    owners:
      open-cover: opencover.723102
`;
      const withoutArena = `
- name: Magpie
  active: 2025
`;
      db.syncProjectsFromYaml(withArena, undefined, 1_760_000_000);
      db.setAgentLadders('magpie', ['rby', 'adv'], 1_760_000_010);
      const magpie = db.getAgentBySlug('magpie')!;
      expect(db.getAgentLadders(magpie.id)).toEqual(['rby', 'adv']);

      db.syncProjectsFromYaml(withoutArena, undefined, 1_760_000_020);
      expect(db.getAgentBySlug('magpie')?.status).toBe('disabled');
      const rawCount = (db.db.prepare(
        'SELECT COUNT(*) AS n FROM agent_ladders WHERE agent_id = ?'
      ).get(magpie.id) as {n: number}).n;
      expect(rawCount).toBe(0);
      expect(db.getAgentLadders(magpie.id)).toEqual([]);

      // Re-adding the arena block starts the agent fresh as 'pending'.
      db.syncProjectsFromYaml(withArena, undefined, 1_760_000_030);
      expect(db.getAgentBySlug('magpie')?.status).toBe('pending');
      expect(db.getAgentLadders(magpie.id)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('agent_ladders read helpers exclude disabled agents', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncProjectsFromYaml(`
- name: Magpie
  active: 2025
  arena:
    owners:
      open-cover: opencover.723102
`, undefined, 1_760_000_000);
      db.setAgentLadders('magpie', ['rby'], 1_760_000_010);
      const magpie = db.getAgentBySlug('magpie')!;
      db.db.prepare("UPDATE agents SET status = 'disabled' WHERE id = ?").run(magpie.id);
      expect(db.getAgentLadders(magpie.id)).toEqual([]);
      expect(db.getAgentLaddersByAgent().has(magpie.id)).toBe(false);
      expect(db.isAgentQualifiedForSlot(magpie.id, 'rby')).toBe(false);
    } finally {
      db.close();
    }
  });

  test('parseLadderSlotTokens rejects combining all with other tokens', () => {
    expect(() => database.parseLadderSlotTokens(['all', 'bogus'])).toThrow(/Cannot combine "all"/);
    expect(() => database.parseLadderSlotTokens(['all,rby'])).toThrow(/Cannot combine "all"/);
    expect(database.parseLadderSlotTokens(['all'])).toEqual([...database.ALL_SLOTS]);
  });

  test('parseLadderSlotTokens rejects combining none with other tokens', () => {
    expect(() => database.parseLadderSlotTokens(['none', 'rby'])).toThrow(/Cannot combine "none"/);
    expect(database.parseLadderSlotTokens(['none'])).toEqual([]);
  });

  test('enforces rolling 24h failed smoke budget independently per scope', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLaddersFromYaml(`
- name: RBY
  format: gen1ou
  id: gen1ou20261109
  team: harvested
  status: upcoming
`, 1_760_000_000);
      db.syncProjectsFromYaml(`
- name: Alpha
  active: 2026
  arena:
    owners:
      alice: alice.10001
`, undefined, 1_760_000_000);
      db.setAgentLadders('alpha', ['rby'], 1_760_000_000);
      db.upsertTournament({
        id: 't1',
        name: 'Tournament #1',
        format: 'gen9ou',
        version: '0.11.0',
        gamesPerMatchup: 10,
        parallelTables: 2,
        hardware: 'L4',
        startsAt: 1_765_000_000,
        status: 'scheduled',
      });

      const alpha = db.getAgentBySlug('alpha')!;
      const sha = 'a'.repeat(64);
      const t0 = 1_760_000_100;

      // Three failed ladder smoke tests exhaust the 24h ladder budget.
      for (let i = 0; i < database.MAX_FAILED_SMOKE_TESTS; i++) {
        const v = db.createSubmission({
          agentId: alpha.id,
          version: `0.0.${i + 1}`,
          package: 'bundle',
          url: `https://example.com/v${i + 1}.tar.gz`,
          sha256: sha,
          ladderIds: ['gen1ou20261109'],
          now: t0 + i * 600,
        });
        db.applySubmissionStatus({
          versionId: v.id,
          smokeStatus: 'failed',
          smokeError: 'boom',
          now: t0 + i * 600 + 10,
        });
      }

      const blocked = db.computeAgentSubmissionStatus(alpha.id, t0 + 2_000);
      expect(blocked.canSubmit).toBe(false);
      expect(blocked.label).toBe('Ineligible');
      expect(blocked.reason).toContain('Failed diagnostic test limit reached');
      expect(blocked.nextEligibleAt).toBe(t0 + database.FAILED_SMOKE_WINDOW_SECONDS);

      // Tournament budget is tracked separately and remains open.
      const tourneysWhileLadderBlocked = db.computeAgentTournamentStatuses(alpha.id, t0 + 2_000);
      expect(tourneysWhileLadderBlocked[0].canSubmit).toBe(true);

      // Rolling 24h expiry of the first failure unblocks ladder submissions.
      const justBefore = db.computeAgentSubmissionStatus(
        alpha.id,
        t0 + database.FAILED_SMOKE_WINDOW_SECONDS - 1
      );
      expect(justBefore.canSubmit).toBe(false);
      const atExpiry = db.computeAgentSubmissionStatus(
        alpha.id,
        t0 + database.FAILED_SMOKE_WINDOW_SECONDS
      );
      expect(atExpiry.canSubmit).toBe(true);

      // refundCooldown also resets the 24h failed smoke budget immediately.
      db.refundCooldown('alpha', t0 + 2_100);
      expect(db.computeAgentSubmissionStatus(alpha.id, t0 + 2_105).canSubmit).toBe(true);

      // Three failed tournament smoke tests exhaust the 24h tournament budget.
      const tTour = t0 + 3_000;
      for (let i = 0; i < database.MAX_FAILED_SMOKE_TESTS; i++) {
        const v = db.createSubmission({
          agentId: alpha.id,
          version: `t${i + 1}`,
          package: 'oci',
          url: `ghcr.io/pkmn/alpha:t${i + 1}`,
          sha256: sha,
          ladderIds: [],
          tournamentIds: ['t1'],
          now: tTour + i * 600,
        });
        db.applySubmissionStatus({
          versionId: v.id,
          smokeStatus: 'failed',
          smokeError: 'boom',
          now: tTour + i * 600 + 10,
        });
      }
      const blockedTour = db.computeAgentTournamentStatuses(alpha.id, tTour + 2_000)[0];
      expect(blockedTour.canSubmit).toBe(false);
      expect(blockedTour.reason).toContain('Failed diagnostic test limit reached');
      expect(blockedTour.nextEligibleAt).toBe(tTour + database.FAILED_SMOKE_WINDOW_SECONDS);

      let caught: unknown;
      try {
        db.createSubmission({
          agentId: alpha.id,
          version: 't4',
          package: 'oci',
          url: 'ghcr.io/pkmn/alpha:t4',
          sha256: sha,
          ladderIds: [],
          tournamentIds: ['t1'],
          now: tTour + 2_000,
        });
      } catch (err) {
        caught = err;
      }
      expect((caught as {status?: number}).status).toBe(429);

      // Ladder budget remains unaffected by tournament failures.
      expect(db.computeAgentSubmissionStatus(alpha.id, tTour + 2_000).canSubmit).toBe(true);
    } finally {
      db.close();
    }
  });

  test('per-ladder refundCooldown waives only the requested ladder slot', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena:\n    owners:\n      a: a.1\n',
        undefined,
        1_760_000_000
      );
      db.setAgentLadders('alpha', ['rby', 'adv'], 1_760_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const t0 = 1_760_000_100;
      const v1 = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/alpha-1.0.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109', 'gen3ou20261109'],
        now: t0,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});
      db.db.prepare(
        'UPDATE ladder_entries SET ranked_at = ?, se = 20 WHERE version_id = ?'
      ).run(t0 + 15, v1.id);

      db.refundCooldown('alpha', t0 + 20, 'rby');

      const {ladders} = db.evaluateLadderEligibility(alpha.id, t0 + 30);
      const bySlot = new Map(ladders.map(l => [l.slot, l]));
      expect(bySlot.get('rby')?.canSubmit).toBe(true);
      expect(bySlot.get('rby')?.nextEligibleAt).toBeUndefined();
      expect(bySlot.get('adv')?.nextEligibleAt).toBe(t0 + 10 + database.COOLDOWN_SECONDS);
      expect(db.getAgentById(alpha.id)?.cooldownRefundedAt).toBeUndefined();
      expect(db.getAgentLadderCooldownRefunds(alpha.id).get('rby')).toBe(t0 + 20);
      expect(db.getAgentLadderCooldownRefunds(alpha.id).get('adv')).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('smoke refundCooldown resets 24h diagnostic limit without waiving ladder cooldowns', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena:\n    owners:\n      a: a.1\n',
        undefined,
        1_760_000_000
      );
      db.setAgentLadders('alpha', ['rby', 'adv'], 1_760_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const t0 = 1_760_000_100;
      const v1 = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/alpha-1.0.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: t0,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});
      for (let i = 0; i < database.MAX_FAILED_SMOKE_TESTS; i++) {
        const vf = db.createSubmission({
          agentId: alpha.id,
          version: `2.0.${i}`,
          package: 'bundle',
          url: `https://github.com/pkmn/alpha-2.0.${i}.tar.zst`,
          sha256: 'b'.repeat(64),
          ladderIds: ['gen3ou20261109'],
          now: t0 + 100 + i * 10,
        });
        db.applySubmissionStatus({
          versionId: vf.id,
          smokeStatus: 'failed',
          smokeError: 'boom',
          now: t0 + 105 + i * 10,
        });
      }

      db.refundCooldown('alpha', t0 + 200, 'smoke');

      const {ladders} = db.evaluateLadderEligibility(alpha.id, t0 + 210);
      const bySlot = new Map(ladders.map(l => [l.slot, l]));
      expect(bySlot.get('adv')?.canSubmit).toBe(true);
      expect(bySlot.get('rby')?.nextEligibleAt).toBe(t0 + 10 + database.COOLDOWN_SECONDS);
    } finally {
      db.close();
    }
  });

  test('refundCooldown rejects disabled agents for all targets', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena:\n    owners:\n      a: a.1\n',
        undefined,
        1_760_000_000
      );
      db.setAgentLadders('alpha', ['rby'], 1_760_000_000);
      db.db.prepare("UPDATE agents SET status = 'disabled' WHERE slug = 'alpha'").run();

      expect(() => db.refundCooldown('alpha', 1_760_000_100)).toThrow(/disabled/);
      expect(() => db.refundCooldown('alpha', 1_760_000_100, 'smoke')).toThrow(/disabled/);
      expect(() => db.refundCooldown('alpha', 1_760_000_100, 'rby')).toThrow(/disabled/);
    } finally {
      db.close();
    }
  });

  test('migrations 0028 and 0029 backfill per-ladder cooldown refunds cleanly', () => {
    const addSql = fs.readFileSync(
      root('db', 'migration', '0028-agent-ladder-cooldown-refund.sql'),
      'utf8'
    );
    const backfillSql = fs.readFileSync(
      root('db', 'migration', '0029-backfill-agent-ladder-cooldown-refund.sql'),
      'utf8'
    );
    expect(database.classifyMigrationSql(addSql)).toBe('additive');
    expect(database.classifyMigrationSql(backfillSql)).toBe('destructive');

    const migTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-ladder-refund-mig-'));
    try {
      const preSchemaDir = path.join(migTmpDir, 'pre-schema');
      const preMigrationDir = path.join(migTmpDir, 'pre-migration');
      fs.mkdirSync(preSchemaDir, {recursive: true});
      fs.mkdirSync(preMigrationDir, {recursive: true});
      for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
        if (!file.endsWith('.sql')) continue;
        let schemaSql = fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
        if (file === 'agent-ladders.sql') {
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !/^\s*cooldown_refunded_at\b/.test(line))
            .join('\n');
        }
        fs.writeFileSync(path.join(preSchemaDir, file), schemaSql);
      }
      for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
        if (
          file === '0028-agent-ladder-cooldown-refund.sql' ||
          file === '0029-backfill-agent-ladder-cooldown-refund.sql'
        ) continue;
        fs.copyFileSync(
          path.join(database.MIGRATION_DIR, file),
          path.join(preMigrationDir, file)
        );
      }

      const dbFile = path.join(migTmpDir, 'arena.sqlite');
      const preDb = new database.Database(dbFile, {
        schemaDir: preSchemaDir,
        migrationDir: preMigrationDir,
        now: 1000,
      });
      preDb.db.exec(
        'INSERT INTO agents (slug, name, status, cooldown_refunded_at, updated_at) ' +
        "VALUES ('alpha', 'Alpha', 'qualified', 1500, 1000)"
      );
      const alphaId = (preDb.db.prepare("SELECT id FROM agents WHERE slug = 'alpha'").get() as {
        id: number;
      }).id;
      preDb.db.prepare(
        'INSERT INTO agent_ladders (agent_id, slot, updated_at) VALUES (?, ?, ?)'
      ).run(alphaId, 'rby', 1000);
      preDb.db.prepare(
        'INSERT INTO agent_ladders (agent_id, slot, updated_at) VALUES (?, ?, ?)'
      ).run(alphaId, 'vgc', 1000);
      preDb.close();

      const migrated = new database.Database(dbFile, {now: 2000});
      const fresh = new database.Database(':memory:', {now: 2000});
      try {
        expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);
        const refunds = migrated.getAgentLadderCooldownRefunds(alphaId);
        expect(refunds.get('rby')).toBe(1500);
        expect(refunds.get('vgc')).toBe(1500);
      } finally {
        migrated.close();
        fresh.close();
      }
    } finally {
      fs.rmSync(migTmpDir, {recursive: true, force: true});
    }
  });

  test('persists tunable smoke cadence in config', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      expect(db.getSmokeCadence()).toEqual({maxPerCycle: 1, everyCycles: 1});
      expect(db.setSmokeCadence({maxPerCycle: 1, everyCycles: 5}, 1_760_000_050)).toEqual({
        maxPerCycle: 1,
        everyCycles: 5,
      });
      expect(db.getSmokeCadence()).toEqual({maxPerCycle: 1, everyCycles: 5});

      expect(db.setSmokeCadence({maxPerCycle: 0, everyCycles: 1}, 1_760_000_060)).toEqual({
        maxPerCycle: 0,
        everyCycles: 1,
      });
      expect(db.getSmokeCadence()).toEqual({maxPerCycle: 0, everyCycles: 1});
    } finally {
      db.close();
    }
  });

  test('rejects invalid smoke cadence parameters in config', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      expect(() => db.setSmokeCadence({maxPerCycle: -1, everyCycles: 1})).toThrow(/non-negative/);
      expect(() => db.setSmokeCadence({maxPerCycle: 1, everyCycles: 0})).toThrow(/positive/);
    } finally {
      db.close();
    }
  });

  test('computes anonymized FIFO smoke-test queue position separately per scope',
    () => {
      const db = new database.Database(':memory:', {now: 1_760_000_000});
      try {
        db.syncLaddersFromYaml(`
- name: RBY
  format: gen1ou
  id: gen1ou20261109
  team: harvested
  status: upcoming
`, 1_760_000_000);
        db.syncProjectsFromYaml(`
- name: Alpha
  active: 2026
  arena:
    owners:
      alice: alice.10001
- name: Beta
  active: 2026
  arena:
    owners:
      bob: bob.10002
- name: Gamma
  active: 2026
  arena:
    owners:
      cara: cara.10003
`, undefined, 1_760_000_000);
        for (const slug of ['alpha', 'beta', 'gamma']) {
          db.setAgentLadders(slug, ['rby'], 1_760_000_000);
        }
        db.upsertTournament({
          id: 't1',
          name: 'Tournament #1',
          format: 'gen9ou',
          version: '0.11.0',
          gamesPerMatchup: 10,
          parallelTables: 2,
          hardware: 'L4',
          startsAt: 1_765_000_000,
          status: 'scheduled',
        });

        const alpha = db.getAgentBySlug('alpha')!;
        const beta = db.getAgentBySlug('beta')!;
        const gamma = db.getAgentBySlug('gamma')!;
        const sha = 'a'.repeat(64);

        const vAlpha = db.createSubmission({
          agentId: alpha.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://example.com/a.tar.gz',
          sha256: sha,
          ladderIds: ['gen1ou20261109'],
          now: 1_760_000_100,
        });
        // Same timestamp as Alpha: FIFO tie-breaks by ascending id.
        db.createSubmission({
          agentId: beta.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://example.com/b.tar.gz',
          sha256: sha,
          ladderIds: ['gen1ou20261109'],
          now: 1_760_000_100,
        });
        db.createSubmission({
          agentId: gamma.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://example.com/g.tar.gz',
          sha256: sha,
          ladderIds: ['gen1ou20261109'],
          now: 1_760_000_200,
        });

        // Tournament queue is tracked independently from ladder pending submissions.
        db.createSubmission({
          agentId: alpha.id,
          version: 't1',
          package: 'oci',
          url: 'ghcr.io/pkmn/alpha:t1',
          sha256: sha,
          ladderIds: [],
          tournamentIds: ['t1'],
          now: 1_760_000_150,
        });
        db.createSubmission({
          agentId: beta.id,
          version: 't1',
          package: 'oci',
          url: 'ghcr.io/pkmn/beta:t1',
          sha256: sha,
          ladderIds: [],
          tournamentIds: ['t1'],
          now: 1_760_000_250,
        });

        expect(db.computeAgentSubmissionStatus(alpha.id, 1_760_000_300).queueAhead).toBe(0);
        expect(db.computeAgentSubmissionStatus(beta.id, 1_760_000_300).queueAhead).toBe(1);
        expect(db.computeAgentSubmissionStatus(gamma.id, 1_760_000_300).queueAhead).toBe(2);
        expect(db.computeAgentSubmissionStatus(gamma.id, 1_760_000_300).reason).toContain(
          '2 ahead in queue'
        );
        expect(db.getVersionsForAgent(gamma.id)[0].queueAhead).toBe(2);

        expect(db.computeAgentTournamentStatuses(alpha.id, 1_760_000_300)[0].queueAhead).toBe(0);
        expect(db.computeAgentTournamentStatuses(beta.id, 1_760_000_300)[0].queueAhead).toBe(1);
        expect(db.computeAgentTournamentStatuses(beta.id, 1_760_000_300)[0].reason).toContain(
          '1 ahead in queue'
        );

        // Once Alpha finishes, Beta becomes next in queue (0) and Gamma moves to 1 ahead.
        db.applySubmissionStatus({versionId: vAlpha.id, smokeStatus: 'passed', now: 1_760_000_400});
        expect(db.computeAgentSubmissionStatus(beta.id, 1_760_000_405).queueAhead).toBe(0);
        expect(db.computeAgentSubmissionStatus(gamma.id, 1_760_000_405).queueAhead).toBe(1);
      } finally {
        db.close();
      }
    });

  test('scopes tournament queueAhead per tournament across overlapping scheduled events', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncProjectsFromYaml(`
- name: Alpha
  active: 2026
  arena:
    owners:
      alice: alice.10001
- name: Beta
  active: 2026
  arena:
    owners:
      bob: bob.10002
`, undefined, 1_760_000_000);
      db.upsertTournament({
        id: 't1',
        name: 'Tournament #1',
        format: 'gen9ou',
        version: '0.11.0',
        gamesPerMatchup: 10,
        parallelTables: 2,
        hardware: 'L4',
        startsAt: 1_765_000_000,
        status: 'scheduled',
      });
      db.upsertTournament({
        id: 't2',
        name: 'Tournament #2',
        format: 'gen1ou',
        version: '0.11.0',
        gamesPerMatchup: 10,
        parallelTables: 2,
        hardware: 'L4',
        startsAt: 1_766_000_000,
        status: 'scheduled',
      });

      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      const sha = 'a'.repeat(64);

      db.createSubmission({
        agentId: alpha.id,
        version: 't1-v1',
        package: 'oci',
        url: 'ghcr.io/pkmn/alpha:t1',
        sha256: sha,
        ladderIds: [],
        tournamentIds: ['t1'],
        now: 1_760_000_100,
      });
      db.createSubmission({
        agentId: beta.id,
        version: 't2-v1',
        package: 'oci',
        url: 'ghcr.io/pkmn/beta:t2',
        sha256: sha,
        ladderIds: [],
        tournamentIds: ['t2'],
        now: 1_760_000_200,
      });

      const betaStatuses = db.computeAgentTournamentStatuses(beta.id, 1_760_000_300);
      expect(betaStatuses.find(s => s.tournamentId === 't2')?.queueAhead).toBe(0);
      expect(db.getVersionsForAgent(beta.id)[0].queueAhead).toBe(0);
    } finally {
      db.close();
    }
  });

  test('aggregates host CPU utilization with protocol error counts on ladder_entries',
    () => {
      const db = new database.Database(':memory:', {now: 1_760_000_000});
      try {
        db.syncLaddersFromYaml(`
- name: RBY
  format: gen1ou
  id: gen1ou20261109
  team: harvested
  status: active
`, 1_760_000_000);
        db.syncProjectsFromYaml(`
- name: Alpha
  active: 2026
  arena:
    owners:
      alice: alice.10001
- name: Beta
  active: 2026
  arena:
    owners:
      bob: bob.10002
`, undefined, 1_760_000_000);
        db.setAgentLadders('alpha', ['rby'], 1_760_000_000);
        db.setAgentLadders('beta', ['rby'], 1_760_000_000);
        const alpha = db.getAgentBySlug('alpha')!;
        const beta = db.getAgentBySlug('beta')!;
        const sha = 'a'.repeat(64);
        const va = db.createSubmission({
          agentId: alpha.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://example.com/a.tar.gz',
          sha256: sha,
          ladderIds: ['gen1ou20261109'],
          now: 1_760_000_010,
        });
        const vb = db.createSubmission({
          agentId: beta.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://example.com/b.tar.gz',
          sha256: sha,
          ladderIds: ['gen1ou20261109'],
          now: 1_760_000_010,
        });
        db.applySubmissionStatus({versionId: va.id, smokeStatus: 'passed', now: 1_760_000_020});
        db.applySubmissionStatus({versionId: vb.id, smokeStatus: 'passed', now: 1_760_000_020});

        db.recordCompletedMatch({
          match: {
            id: 'gen1ou-0000001',
            ladderId: 'gen1ou20261109',
            p1VersionId: va.id,
            p2VersionId: vb.id,
            seed: '1,2,3,4',
            game1Outcome: 'L',
            game2Outcome: 'W',
            category: 'LW',
            game1Turns: 12,
            game2Turns: 20,
            game1EndReason: 'invalid-choice',
            game2EndReason: 'win',
            p1Game1PeakRam: 200,
            p1Game2PeakRam: 220,
            p2Game1PeakRam: 150,
            p2Game2PeakRam: 160,
            p1Game1BankSeconds: 100,
            p1Game2BankSeconds: 110,
            p2Game1BankSeconds: 120,
            p2Game2BankSeconds: 130,
            p1Game1MeanTurnMillis: 50,
            p1Game2MeanTurnMillis: 60,
            p2Game1MeanTurnMillis: 40,
            p2Game2MeanTurnMillis: 45,
            p1Game1CpuCores: 6.1,
            p1Game2CpuCores: 6.7,
            p2Game1CpuCores: 1.1,
            p2Game2CpuCores: 1.3,
            p1Errors: {
              invalidCantMove: 2,
              invalidCantSwitch: 1,
              invalidTarget: 0,
              invalidOther: 0,
              unavailableChoices: 4,
            },
            completedAt: 1_760_000_100,
          },
        });

        const alphaEntries = db.getAgentLadderProfileEntries(alpha.id, 'gen1ou20261109');
        expect(alphaEntries[0].meanCpuCores).toBeCloseTo(6.4, 5);
        expect(alphaEntries[0].cpuMatches).toBe(1);
        expect(alphaEntries[0].invalidChoices).toBe(1);
        expect(alphaEntries[0].invalidCantMove).toBe(2);
        expect(alphaEntries[0].invalidCantSwitch).toBe(1);
        expect(alphaEntries[0].unavailableChoices).toBe(4);

        const betaEntries = db.getAgentLadderProfileEntries(beta.id, 'gen1ou20261109');
        expect(betaEntries[0].meanCpuCores).toBeCloseTo(1.2, 5);
        expect(betaEntries[0].invalidChoices).toBe(0);

        const match = db.getMatch('gen1ou-0000001')!;
        expect(match.p1.cpuCores).toBeCloseTo(6.4, 5);
        expect(match.p2.cpuCores).toBeCloseTo(1.2, 5);
        expect(match.games[0].p1.cpuCores).toBeCloseTo(6.1, 5);
        expect(match.games[1].p1.cpuCores).toBeCloseTo(6.7, 5);
        expect(match.games[0].p2.cpuCores).toBeCloseTo(1.1, 5);
        expect(match.games[1].p2.cpuCores).toBeCloseTo(1.3, 5);
      } finally {
        db.close();
      }
    });

  test(
    'staged lifecycle stores diagnostics, gates activation/discard, counts discards in 24h budget',
    () => {
      const db = new database.Database(':memory:', {now: 1_760_000_000});
      try {
        db.syncLadders(undefined, 1_760_000_000);
        db.db.prepare("DELETE FROM ladders WHERE id = 'gen9championsvgc2026regmd'").run();
        db.db.prepare(
          "UPDATE ladders SET status = 'active' WHERE id = 'gen9championsvgc2026regmc'"
        ).run();
        db.syncProjectsFromYaml(`
- name: Alpha
  active: 2026
  arena:
    owners:
      alice: alice.10001
`, undefined, 1_760_000_000);
        const agent = db.getAgentBySlug('alpha')!;
        db.setAgentLadders('alpha', ['rby', 'vgc'], 1_760_000_000);
        const sha = 'b'.repeat(64);
        const now = 1_760_000_100;

        // 1. Submit to RBY + VGC pools with staged pending teams
        const v1 = db.createSubmission({
          agentId: agent.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://example.com/a-1.0.0.tar.gz',
          sha256: sha,
          ladderIds: ['gen1ou20261109', 'gen9championsvgc2026regmc'],
          teamsByLadder: {gen9championsvgc2026regmc: ['Team1', 'Team2', 'Team3']},
          now,
        });
        // Transition to staged with diagnostic artifact
        const stagedRes = db.applySubmissionStatus({
          versionId: v1.id,
          smokeStatus: 'staged',
          smokeDurationMillis: 4200,
          smokeInitMillis: 150,
          smokeTurnMillis: 30,
          smokePeakRam: 256,
          diagnostics: [{
            ladderId: 'gen1ou20261109',
            format: 'gen1ou',
            turns: 18,
            endReason: 'win',
            durationMillis: 4200,
            battleLog: '|turn|1\n|ai|p1|{"score":0.5}\n|win|Alpha',
            infoStatus: 'full',
            p1Stderr: 'p1 debug line',
            p2Stderr: 'p2 debug line',
            p1CpuCores: 2.1,
            p2CpuCores: 2.0,
            p1PeakRam: 256,
            p2PeakRam: 240,
          }],
          now: now + 60,
        });
        expect(stagedRes.version.smokeStatus).toBe('staged');
        expect(stagedRes.version.activatedAt).toBeUndefined();
        expect(stagedRes.version.notified).toBe(false);
        expect(db.getActiveEntriesForAgent(agent.id)).toEqual([]);
        expect(db.getPendingVersionDms().map(d => d.smokeStatus)).toEqual(['staged']);

        // Staged version blocks another ladder submission
        const blockedByStaged = db.computeAgentSubmissionStatus(agent.id, now + 70);
        expect(blockedByStaged.canSubmit).toBe(false);
        expect(blockedByStaged.reason).toContain('activate or discard');

        // Diagnostics persisted & summarized on version history (including /info status)
        const diags = db.getSmokeDiagnosticsForVersion(v1.id);
        expect(diags).toHaveLength(1);
        expect(diags[0].p1Stderr).toBe('p1 debug line');
        expect(diags[0].infoStatus).toBe('full');
        const history = db.getVersionsForAgent(agent.id);
        expect(history[0].diagnostics?.[0].hasStderr).toBe(true);
        expect(history[0].smokeInfoStatus).toBe('full');

        // Discard reverts pending VGC teams back to saved (not deleted) and frees '1.0.0'
        const discarded = db.discardStagedVersion({versionId: v1.id, agentId: agent.id});
        expect(discarded.smokeStatus).toBe('discarded');
        expect(db.isVersionClaimed(agent.id, '1.0.0')).toBe(false);
        expect(
          db.getTeamsForAgentLadder('gen9championsvgc2026regmc', agent.id, 'saved')
        ).toEqual(['Team1', 'Team2', 'Team3']);
        expect(
          db.getTeamsForAgentLadder('gen9championsvgc2026regmc', agent.id, 'pending')
        ).toEqual([]);

        // Two more discarded/failed runs reusing the same version label '1.0.0' exhaust 3/24h
        const v2 = db.createSubmission({
          agentId: agent.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://example.com/a-1.0.0-retry2.tar.gz',
          sha256: sha,
          ladderIds: ['gen1ou20261109'],
          now: now + 100,
        });
        db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'staged', now: now + 110});
        db.discardStagedVersion({versionId: v2.id, agentId: agent.id});

        const v3 = db.createSubmission({
          agentId: agent.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://example.com/a-1.0.0-retry3.tar.gz',
          sha256: sha,
          ladderIds: ['gen1ou20261109'],
          now: now + 200,
        });
        db.applySubmissionStatus({versionId: v3.id, smokeStatus: 'failed', now: now + 210});

        const budgetBlocked = db.computeAgentSubmissionStatus(agent.id, now + 220);
        expect(budgetBlocked.canSubmit).toBe(false);
        expect(budgetBlocked.reason).toContain('Failed diagnostic test limit reached');

        // After 24h window passes, submit '1.0.0' again, stage + activate -> permanently claimed
        const dayLater = now + database.FAILED_SMOKE_WINDOW_SECONDS + 300;
        const v4 = db.createSubmission({
          agentId: agent.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://example.com/a-1.0.0-final.tar.gz',
          sha256: sha,
          ladderIds: ['gen1ou20261109'],
          now: dayLater,
        });
        db.applySubmissionStatus({
          versionId: v4.id,
          smokeStatus: 'staged',
          smokeInitMillis: 120,
          smokeTurnMillis: 25,
          smokePeakRam: 300,
          now: dayLater + 60,
        });
        const activateAt = dayLater + 3 * 86400;
        const activated = db.activateStagedVersion({
          versionId: v4.id,
          agentId: agent.id,
          now: activateAt,
        });
        expect(activated.version.smokeStatus).toBe('passed');
        expect(activated.version.activatedAt).toBe(activateAt);
        expect(db.isVersionClaimed(agent.id, '1.0.0')).toBe(true);
        expect(db.getVersionBySlugAndLabel('alpha', '1.0.0')?.id).toBe(v4.id);
        expect(db.getActivatedLadderVersionIds()).toEqual([v4.id]);
        expect(db.getActiveEntriesForAgent(agent.id)).toHaveLength(1);

        // Cooldown is 14d from activateAt (not submittedAt!) on the targeted ladder (RBY),
        // while VGC remains immediately eligible.
        const checkAt = dayLater + database.COOLDOWN_SECONDS + 10;
        const checkCooldown = db.computeAgentSubmissionStatus(agent.id, checkAt);
        expect(checkCooldown.canSubmit).toBe(true);
        expect(checkCooldown.nextEligibleAt).toBe(activateAt + database.COOLDOWN_SECONDS);
        const perLadder = new Map(
          db.computeAgentLadderStatuses(agent.id, checkAt).map(s => [s.ladderId, s])
        );
        expect(perLadder.get('gen1ou20261109')?.canSubmit).toBe(false);
        expect(perLadder.get('gen1ou20261109')?.nextEligibleAt).toBe(
          activateAt + database.COOLDOWN_SECONDS
        );
        expect(perLadder.get('gen9championsvgc2026regmc')?.canSubmit).toBe(true);

        // Tournament activation is rejected once now >= closesAt
        const tourStart = activateAt + 3 * 86400;
        db.upsertTournament({
          id: 'tour-stage',
          name: 'Stage Cup',
          format: 'gen9ou',
          version: '0.11.0',
          startsAt: tourStart,
          status: 'scheduled',
          gamesPerMatchup: 1,
          parallelTables: 1,
          hardware: 'test',
        });
        const vt = db.createSubmission({
          agentId: agent.id,
          version: 't1',
          package: 'oci',
          url: 'ghcr.io/pkmn/alpha:t1',
          sha256: sha,
          ladderIds: [],
          tournamentIds: ['tour-stage'],
          now: activateAt + 100,
        });
        db.applySubmissionStatus({versionId: vt.id, smokeStatus: 'staged', now: activateAt + 200});
        expect(
          db.computeAgentTournamentStatuses(agent.id, activateAt + 250)[0].stagedVersion
        ).toBe('t1');
        expect(() => db.activateStagedVersion({
          versionId: vt.id,
          agentId: agent.id,
          now: database.getTournamentClosesAt(tourStart),
        })).toThrow(/closed/i);
      } finally {
        db.close();
      }
    }
  );
});

describe('discord watches', () => {
  const sampleProjects = `
- name: Alpha
  arena:
    owners:
      dev1: '1001'
- name: Beta
  arena:
    owners:
      dev2: '1002'
- name: Gamma
  arena:
    owners:
      dev3: '1003'
- name: Delta
  arena:
    owners:
      dev4: '1004'
- name: Epsilon
  arena:
    owners:
      dev5: '1005'
- name: Zeta
  arena:
    owners:
      dev6: '1006'
`;

  const sampleLadders = `
- name: RBY
  format: gen1ou
  id: gen1ou20261109
  team: harvested
  status: active
- name: RAND
  format: gen9randombattle
  id: gen9randombattle20261109
  team: random
  status: active
`;

  test('migration 0008-discord-watches.sql is additive matching declarative schema', () => {
    const sql = fs.readFileSync(
      root('db', 'migration', '0008-discord-watches.sql'),
      'utf8'
    );
    expect(database.classifyMigrationSql(sql)).toBe('additive');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-watch-mig-'));
    try {
      const preSchemaDir = path.join(tmpDir, 'pre-schema');
      const preMigrationDir = path.join(tmpDir, 'pre-migration');
      fs.mkdirSync(preSchemaDir, {recursive: true});
      fs.mkdirSync(preMigrationDir, {recursive: true});
      for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
        if (file === 'discord-watches.sql') continue;
        fs.copyFileSync(path.join(database.SCHEMA_DIR, file), path.join(preSchemaDir, file));
      }
      for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
        if (file === '0008-discord-watches.sql') continue;
        fs.copyFileSync(
          path.join(database.MIGRATION_DIR, file),
          path.join(preMigrationDir, file)
        );
      }

      const dbFile = path.join(tmpDir, 'arena.sqlite');
      const preDb = new database.Database(dbFile, {
        schemaDir: preSchemaDir,
        migrationDir: preMigrationDir,
        now: 1000,
      });
      preDb.close();

      const migrated = new database.Database(dbFile, {now: 2000});
      const fresh = new database.Database(':memory:', {now: 2000});
      try {
        expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);
      } finally {
        migrated.close();
        fresh.close();
      }
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('migration 0009-info-status.sql maps legacy supports_info to partial/none', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-info-mig-'));
    try {
      const preSchemaDir = path.join(tmpDir, 'pre-schema');
      const preMigrationDir = path.join(tmpDir, 'pre-migration');
      fs.mkdirSync(preSchemaDir, {recursive: true});
      fs.mkdirSync(preMigrationDir, {recursive: true});
      for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
        if (file === 'smoke-diagnostics.sql') continue;
        let schemaSql = fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
        if (file === 'ladder-entries.sql') {
          const addedCols = new RegExp(
            '^\\s*(mean_gpu_percent|gpu_matches|current_unbeaten_streak|' +
            'current_winless_streak|max_unbeaten_streak|max_winless_streak)\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n')
            .replace(
              'se REAL NOT NULL DEFAULT 350.0,',
              'se REAL NOT NULL DEFAULT 350.0,\n  lcb REAL NOT NULL DEFAULT 814.0,'
            )
            .replace('max_elo REAL,', 'max_lcb REAL,\n  max_elo REAL,')
            .replace('ranked_at INTEGER,', 'settled_at INTEGER,');
        } else if (file === 'agent-ladder-stats.sql') {
          schemaSql = restoreLegacyAgentStreakCols(schemaSql)
            .replace('max_elo REAL,', 'max_lcb REAL,\n  max_elo REAL,');
        } else if (file === 'pair-aggregates.sql') {
          const addedCols = new RegExp(
            '^\\s*(low_unbeaten_streak|high_unbeaten_streak|' +
            'low_max_unbeaten_streak|high_max_unbeaten_streak)\\b'
          );
          schemaSql = schemaSql.split('\n').filter(line => !addedCols.test(line)).join('\n');
        } else if (file === 'rating-snapshots.sql') {
          schemaSql = schemaSql.replace(
            'se REAL NOT NULL,',
            'se REAL NOT NULL,\n  lcb REAL NOT NULL,'
          );
        } else if (file === 'matches.sql') {
          const addedCols = new RegExp(
            '^\\s*(p[12]_(?:game[12]_gpu_percent|elo_(?:before|after))|' +
            'started_at|game[12]_duration_millis)\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n')
            .replace(/game2_win_history TEXT,/, 'game2_win_history TEXT');
        }
        schemaSql = restorePreWeightSchema(file, schemaSql, true);
        fs.writeFileSync(path.join(preSchemaDir, file), schemaSql);
      }
      fs.copyFileSync(
        path.join(database.MIGRATION_DIR, '0006-smoke-diagnostics.sql'),
        path.join(preSchemaDir, 'smoke-diagnostics.sql')
      );
      for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
        if (
          file === '0009-info-status.sql' ||
          file === '0018-gpu-telemetry.sql' ||
          file === '0020-match-elo.sql' ||
          file === '0021-match-metrics.sql' ||
          file === '0022-smoke-diagnostics-created-index.sql' ||
          file === '0023-drop-lcb.sql' ||
          file === '0024-rename-settled-at.sql' ||
          file === '0026-unbeaten-winless-streaks.sql' ||
          file === '0027-backfill-unbeaten-winless-streaks.sql' ||
          file === '0033-drop-agent-ladder-stats-streaks.sql' ||
          file === '0036-matchmaking-weights.sql' ||
          file === '0037-drop-pinned-ladder.sql'
        ) {
          continue;
        }
        fs.copyFileSync(
          path.join(database.MIGRATION_DIR, file),
          path.join(preMigrationDir, file)
        );
      }

      const dbFile = path.join(tmpDir, 'arena.sqlite');
      const preDb = new database.Database(dbFile, {
        schemaDir: preSchemaDir,
        migrationDir: preMigrationDir,
        now: 1000,
      });
      preDb.syncLadders(undefined, 1000);
      preDb.db.prepare("UPDATE ladders SET status = 'active'").run();
      preDb.syncProjectsFromYaml(
        '- name: Alpha\n  slug: alpha\n  arena:\n    owner: {github: a1, smogon: a1}\n',
        undefined,
        1000
      );
      const alpha = preDb.getAgentBySlug('alpha')!;
      const v1Id = Number(
        preDb.db.prepare(
          `INSERT INTO agent_versions (
            agent_id, version, package, url, sha256, ladders_json, tournaments_json,
            smoke_status, submitted_at, notified
          ) VALUES (?, '1.0.0', 'bundle', 'https://example.com/a.tar.zst', ?, '["gen1ou20261109"]',
            '[]', 'passed', 1000, 1)`
        ).run(alpha.id, 'a'.repeat(64)).lastInsertRowid
      );
      preDb.db.prepare(
        `INSERT INTO smoke_diagnostics (
          version_id, ladder_id, format, turns, end_reason, duration_millis,
          battle_log, supports_info, created_at
        ) VALUES
          (?, 'gen1ou20261109', 'gen1ou', 5, 'win', 1000, '|turn|1', 1, 1001),
          (?, 'gen9ou20261109', 'gen9ou', 5, 'win', 1000, '|turn|1', 0, 1002)`
      ).run(v1Id, v1Id);
      preDb.close();

      const migrated = new database.Database(dbFile, {now: 2000});
      const fresh = new database.Database(':memory:', {now: 2000});
      try {
        expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);
        const diags = migrated.getSmokeDiagnosticsForVersion(v1Id);
        expect(diags.map(d => d.infoStatus)).toEqual(['partial', 'none']);
        expect(database.combineInfoStatus(['full', 'full'])).toBe('full');
        expect(database.combineInfoStatus(['full', 'partial'])).toBe('partial');
        expect(database.combineInfoStatus(['full', 'none'])).toBe('none');
        expect(database.combineInfoStatus([])).toBeUndefined();
      } finally {
        migrated.close();
        fresh.close();
      }
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('migration 0010-unlimited-smoke-tests.sql is additive matching declarative schema', () => {
    const sql = fs.readFileSync(
      root('db', 'migration', '0010-unlimited-smoke-tests.sql'),
      'utf8'
    );
    expect(database.classifyMigrationSql(sql)).toBe('additive');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-smoke-limit-mig-'));
    try {
      const preSchemaDir = path.join(tmpDir, 'pre-schema');
      const preMigrationDir = path.join(tmpDir, 'pre-migration');
      fs.mkdirSync(preSchemaDir, {recursive: true});
      fs.mkdirSync(preMigrationDir, {recursive: true});
      for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
        if (!file.endsWith('.sql')) continue;
        let schemaSql = fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
        if (file === 'agents.sql') {
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !/^\s*(unlimited_smoke_tests|versioning)\b/.test(line))
            .join('\n')
            .replace(/updated_at INTEGER NOT NULL,/, 'updated_at INTEGER NOT NULL');
        }
        fs.writeFileSync(path.join(preSchemaDir, file), schemaSql);
      }
      for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
        if (file === '0010-unlimited-smoke-tests.sql' || file === '0040-agents-versioning.sql') {
          continue;
        }
        fs.copyFileSync(
          path.join(database.MIGRATION_DIR, file),
          path.join(preMigrationDir, file)
        );
      }

      const dbFile = path.join(tmpDir, 'arena.sqlite');
      const preDb = new database.Database(dbFile, {
        schemaDir: preSchemaDir,
        migrationDir: preMigrationDir,
        now: 1000,
      });
      preDb.db.exec(
        'INSERT INTO agents (slug, name, status, updated_at) ' +
        "VALUES ('alpha', 'Alpha', 'pending', 1000)"
      );
      preDb.close();

      const migrated = new database.Database(dbFile, {now: 2000});
      const fresh = new database.Database(':memory:', {now: 2000});
      try {
        expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);
        expect(migrated.getAgentBySlug('alpha')?.unlimitedSmokeTests).toBe(false);
      } finally {
        migrated.close();
        fresh.close();
      }
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('migration 0011-developer-api-tokens.sql is additive matching declarative schema', () => {
    const sql = fs.readFileSync(
      root('db', 'migration', '0011-developer-api-tokens.sql'),
      'utf8'
    );
    expect(database.classifyMigrationSql(sql)).toBe('additive');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-api-token-mig-'));
    try {
      const preSchemaDir = path.join(tmpDir, 'pre-schema');
      const preMigrationDir = path.join(tmpDir, 'pre-migration');
      fs.mkdirSync(preSchemaDir, {recursive: true});
      fs.mkdirSync(preMigrationDir, {recursive: true});
      for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
        if (!file.endsWith('.sql')) continue;
        let schemaSql = fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
        if (file === 'developers.sql') {
          const tokenColRe =
            /^\s*(api_token_hash|api_token_prefix|api_token_created_at|api_token_last_used_at)\b/;
          schemaSql = schemaSql
            .split('\n')
            .filter(
              line => !tokenColRe.test(line) &&
                !/^CREATE UNIQUE INDEX IF NOT EXISTS idx_developers_api_token_hash\b/.test(line)
            )
            .join('\n')
            .replace(/created_at INTEGER NOT NULL,/, 'created_at INTEGER NOT NULL');
        }
        fs.writeFileSync(path.join(preSchemaDir, file), schemaSql);
      }
      for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
        if (file === '0011-developer-api-tokens.sql') continue;
        fs.copyFileSync(
          path.join(database.MIGRATION_DIR, file),
          path.join(preMigrationDir, file)
        );
      }

      const dbFile = path.join(tmpDir, 'arena.sqlite');
      const preDb = new database.Database(dbFile, {
        schemaDir: preSchemaDir,
        migrationDir: preMigrationDir,
        now: 1000,
      });
      preDb.db.exec(
        'INSERT INTO agents (slug, name, status, updated_at) ' +
        "VALUES ('alpha', 'Alpha', 'qualified', 1000);" +
        'INSERT INTO developers (agent_id, github_login, smogon_id, smogon_username, created_at) ' +
        "VALUES (1, 'alice', 101, 'alice', 1000);"
      );
      preDb.close();

      const migrated = new database.Database(dbFile, {now: 2000});
      const fresh = new database.Database(':memory:', {now: 2000});
      try {
        expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);
        const dev = migrated.getDeveloperByGitHub('alice');
        expect(dev?.apiTokenHash).toBeUndefined();
        expect(dev?.apiTokenPrefix).toBeUndefined();

        migrated.setDeveloperApiToken('alice', 'a'.repeat(64), 'pkmn_1234567', 2100);
        const byHash = migrated.getDeveloperByApiTokenHash('a'.repeat(64));
        expect(byHash?.githubLogin).toBe('alice');
        expect(byHash?.apiTokenPrefix).toBe('pkmn_1234567');
        expect(byHash?.apiTokenCreatedAt).toBe(2100);
        expect(byHash?.apiTokenLastUsedAt).toBeUndefined();

        migrated.touchDeveloperApiToken(byHash!.id, 2200);
        expect(migrated.getDeveloperByGitHub('alice')?.apiTokenLastUsedAt).toBe(2200);
        // Throttled within 60 seconds
        migrated.touchDeveloperApiToken(byHash!.id, 2230);
        expect(migrated.getDeveloperByGitHub('alice')?.apiTokenLastUsedAt).toBe(2200);
        migrated.touchDeveloperApiToken(byHash!.id, 2260);
        expect(migrated.getDeveloperByGitHub('alice')?.apiTokenLastUsedAt).toBe(2260);

        // Reassigning developer to a different project revokes the existing API token
        migrated.syncProjectsFromYaml(
          '- name: Beta\n  slug: beta\n  arena:\n    owner: {github: alice, smogon: alice.101}\n',
          undefined,
          2300
        );
        expect(migrated.getDeveloperByApiTokenHash('a'.repeat(64))).toBeUndefined();
        expect(migrated.getDeveloperByGitHub('alice')?.apiTokenPrefix).toBeUndefined();
      } finally {
        migrated.close();
        fresh.close();
      }
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('migration 0013-match-pokemon-health.sql is additive matching declarative schema', () => {
    const sql = fs.readFileSync(
      root('db', 'migration', '0013-match-pokemon-health.sql'),
      'utf8'
    );
    expect(database.classifyMigrationSql(sql)).toBe('additive');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-pokemon-health-mig-'));
    try {
      const preSchemaDir = path.join(tmpDir, 'pre-schema');
      const preMigrationDir = path.join(tmpDir, 'pre-migration');
      fs.mkdirSync(preSchemaDir, {recursive: true});
      fs.mkdirSync(preMigrationDir, {recursive: true});
      for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
        if (!file.endsWith('.sql') || file === 'pool-roster-exposure.sql') continue;
        let schemaSql = fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
        if (file === 'matches.sql') {
          const addedCols = new RegExp(
            '^\\s*(p[12]_game[12]_(pokemon|gpu_percent)|' +
            'game[12]_(?:win_history|duration_millis)|started_at|p[12]_elo_(?:before|after))\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n')
            .replace(/p2_game2_cpu_cores REAL,/, 'p2_game2_cpu_cores REAL');
        } else if (file === 'ladder-entries.sql') {
          const addedCols = new RegExp(
            '^\\s*(mean_gpu_percent|gpu_matches|current_unbeaten_streak|' +
            'current_winless_streak|max_unbeaten_streak|max_winless_streak)\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n');
        } else if (file === 'agent-ladder-stats.sql') {
          schemaSql = restoreLegacyAgentStreakCols(schemaSql);
        } else if (file === 'smoke-diagnostics.sql') {
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !/^\s*p[12]_gpu_percent\b/.test(line))
            .join('\n')
            .replace(/created_at INTEGER NOT NULL,/, 'created_at INTEGER NOT NULL');
        } else if (file === 'tournament-games.sql') {
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !/^\s*(p[12]_pokemon)\b/.test(line))
            .join('\n');
        } else if (file === 'pair-aggregates.sql') {
          const addedCols = new RegExp(
            '^\\s*(low_known|high_known|low_unbeaten_streak|high_unbeaten_streak|' +
            'low_max_unbeaten_streak|high_max_unbeaten_streak)\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n');
        } else if (file === 'agent-ladder-teams.sql') {
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !/^\s*uses\b/.test(line))
            .join('\n');
        }
        schemaSql = restorePreWeightSchema(file, schemaSql, true);
        fs.writeFileSync(path.join(preSchemaDir, file), schemaSql);
      }
      for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
        if (
          file === '0013-match-pokemon-health.sql' ||
          file === '0014-match-win-history.sql' ||
          file === '0015-pools-balance.sql' ||
          file === '0016-backfill-pools-known.sql' ||
          file === '0018-gpu-telemetry.sql' ||
          file === '0020-match-elo.sql' ||
          file === '0021-match-metrics.sql' ||
          file === '0026-unbeaten-winless-streaks.sql' ||
          file === '0027-backfill-unbeaten-winless-streaks.sql' ||
          file === '0033-drop-agent-ladder-stats-streaks.sql' ||
          file === '0036-matchmaking-weights.sql' ||
          file === '0037-drop-pinned-ladder.sql'
        ) {
          continue;
        }
        fs.copyFileSync(
          path.join(database.MIGRATION_DIR, file),
          path.join(preMigrationDir, file)
        );
      }

      const dbFile = path.join(tmpDir, 'arena.sqlite');
      const preDb = new database.Database(dbFile, {
        schemaDir: preSchemaDir,
        migrationDir: preMigrationDir,
        now: 1000,
      });
      preDb.close();

      const migrated = new database.Database(dbFile, {now: 2000});
      const fresh = new database.Database(':memory:', {now: 2000});
      try {
        expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);
        migrated.syncLadders(undefined, 2000);
        migrated.db.prepare("UPDATE ladders SET status = 'active'").run();
        migrated.syncProjectsFromYaml(sampleProjects, undefined, 2000);
        migrated.db.prepare("UPDATE agents SET status = 'qualified'").run();
        migrated.setAgentLadders('alpha', ['rby'], 2000);
        migrated.setAgentLadders('beta', ['rby'], 2000);
        const alpha = migrated.getAgentBySlug('alpha')!;
        const beta = migrated.getAgentBySlug('beta')!;
        const rby = migrated.getLadders().find(l => l.slot === 'rby')!;
        const v1 = migrated.createSubmission({
          agentId: alpha.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://github.com/pkmn/alpha.tar.zst',
          sha256: '',
          ladderIds: [rby.id],
          now: 2000,
        });
        const v2 = migrated.createSubmission({
          agentId: beta.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://github.com/pkmn/beta.tar.zst',
          sha256: '',
          ladderIds: [rby.id],
          now: 2000,
        });
        const g1P1: database.PokemonHealth[] = [
          {percent: 78, color: 'green'},
          {percent: 18, color: 'red'},
          {percent: 0, color: 'fainted'},
        ];
        const g1P2: database.PokemonHealth[] = [
          {percent: 0, color: 'fainted'},
          {percent: 0, color: 'fainted'},
          {percent: 0, color: 'fainted'},
        ];
        migrated.recordCompletedMatch({
          match: {
            id: 'gen1ou-0000001',
            ladderId: rby.id,
            p1VersionId: v1.id,
            p2VersionId: v2.id,
            seed: '1,2,3,4',
            game1Outcome: 'W',
            game2Outcome: 'L',
            category: 'WL',
            game1Turns: 30,
            game2Turns: 28,
            game1EndReason: 'win',
            game2EndReason: 'win',
            p1Game1PeakRam: 256,
            p1Game2PeakRam: 256,
            p2Game1PeakRam: 256,
            p2Game2PeakRam: 256,
            p1Game1BankSeconds: 140,
            p1Game2BankSeconds: 135,
            p2Game1BankSeconds: 130,
            p2Game2BankSeconds: 142,
            p1Game1MeanTurnMillis: 120,
            p1Game2MeanTurnMillis: 125,
            p2Game1MeanTurnMillis: 130,
            p2Game2MeanTurnMillis: 115,
            p1Game1Pokemon: g1P1,
            p2Game1Pokemon: g1P2,
            completedAt: 2100,
          },
        });
        const saved = migrated.getMatch('gen1ou-0000001');
        expect(saved?.games[0].p1.pokemon).toEqual(g1P1);
        expect(saved?.games[0].p2.pokemon).toEqual(g1P2);
        expect(saved?.games[1].p1.pokemon).toBeUndefined();
        expect(saved?.games[1].p2.pokemon).toBeUndefined();
      } finally {
        migrated.close();
        fresh.close();
      }
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('migration 0014-match-win-history.sql adds per-game winHistory columns', () => {
    const sql = fs.readFileSync(
      root('db', 'migration', '0014-match-win-history.sql'),
      'utf8'
    );
    expect(database.classifyMigrationSql(sql)).toBe('additive');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-mig-0014-'));
    try {
      const preSchemaDir = path.join(tmpDir, 'schema');
      const preMigrationDir = path.join(tmpDir, 'migration');
      fs.mkdirSync(preSchemaDir);
      fs.mkdirSync(preMigrationDir);
      for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
        if (!file.endsWith('.sql') || file === 'pool-roster-exposure.sql') continue;
        let schemaSql = fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
        if (file === 'matches.sql') {
          const addedCols = new RegExp(
            '^\\s*(game[12]_(?:win_history|duration_millis)|started_at|' +
            'p[12]_(?:game[12]_gpu_percent|elo_(?:before|after)))\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n')
            .replace(/p2_game2_pokemon TEXT,/, 'p2_game2_pokemon TEXT');
        } else if (file === 'ladder-entries.sql') {
          const addedCols = new RegExp(
            '^\\s*(mean_gpu_percent|gpu_matches|current_unbeaten_streak|' +
            'current_winless_streak|max_unbeaten_streak|max_winless_streak)\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n');
        } else if (file === 'agent-ladder-stats.sql') {
          schemaSql = restoreLegacyAgentStreakCols(schemaSql);
        } else if (file === 'smoke-diagnostics.sql') {
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !/^\s*p[12]_gpu_percent\b/.test(line))
            .join('\n')
            .replace(/created_at INTEGER NOT NULL,/, 'created_at INTEGER NOT NULL');
        } else if (file === 'pair-aggregates.sql') {
          const addedCols = new RegExp(
            '^\\s*(low_known|high_known|low_unbeaten_streak|high_unbeaten_streak|' +
            'low_max_unbeaten_streak|high_max_unbeaten_streak)\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n');
        } else if (file === 'agent-ladder-teams.sql') {
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !/^\s*uses\b/.test(line))
            .join('\n');
        }
        schemaSql = restorePreWeightSchema(file, schemaSql, true);
        fs.writeFileSync(path.join(preSchemaDir, file), schemaSql);
      }
      for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
        if (
          file === '0014-match-win-history.sql' ||
          file === '0015-pools-balance.sql' ||
          file === '0016-backfill-pools-known.sql' ||
          file === '0018-gpu-telemetry.sql' ||
          file === '0020-match-elo.sql' ||
          file === '0021-match-metrics.sql' ||
          file === '0026-unbeaten-winless-streaks.sql' ||
          file === '0027-backfill-unbeaten-winless-streaks.sql' ||
          file === '0033-drop-agent-ladder-stats-streaks.sql' ||
          file === '0036-matchmaking-weights.sql' ||
          file === '0037-drop-pinned-ladder.sql'
        ) {
          continue;
        }
        fs.copyFileSync(
          path.join(database.MIGRATION_DIR, file),
          path.join(preMigrationDir, file)
        );
      }

      const dbFile = path.join(tmpDir, 'arena.sqlite');
      const preDb = new database.Database(dbFile, {
        schemaDir: preSchemaDir,
        migrationDir: preMigrationDir,
        now: 1000,
      });
      preDb.close();

      const migrated = new database.Database(dbFile, {now: 2000});
      const fresh = new database.Database(':memory:', {now: 2000});
      try {
        expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);
        migrated.syncLadders(undefined, 2000);
        migrated.db.prepare("UPDATE ladders SET status = 'active'").run();
        migrated.syncProjectsFromYaml(sampleProjects, undefined, 2000);
        migrated.db.prepare("UPDATE agents SET status = 'qualified'").run();
        migrated.setAgentLadders('alpha', ['rby'], 2000);
        migrated.setAgentLadders('beta', ['rby'], 2000);
        const alpha = migrated.getAgentBySlug('alpha')!;
        const beta = migrated.getAgentBySlug('beta')!;
        const rby = migrated.getLadders().find(l => l.slot === 'rby')!;
        const v1 = migrated.createSubmission({
          agentId: alpha.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://github.com/pkmn/alpha.tar.zst',
          sha256: '',
          ladderIds: [rby.id],
          now: 2000,
        });
        const v2 = migrated.createSubmission({
          agentId: beta.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://github.com/pkmn/beta.tar.zst',
          sha256: '',
          ladderIds: [rby.id],
          now: 2000,
        });
        const g1History: database.WinHistoryPoint[] = [
          {turn: 1, p1: 0.52, p2: 0.48},
          {turn: 2, p1: 0.67, p2: 0.35},
        ];
        const g2History: database.WinHistoryPoint[] = [
          {turn: 1, p1: 0.44},
        ];
        migrated.recordCompletedMatch({
          match: {
            id: 'gen1ou-0000002',
            ladderId: rby.id,
            p1VersionId: v1.id,
            p2VersionId: v2.id,
            seed: '1,2,3,4',
            game1Outcome: 'W',
            game2Outcome: 'L',
            category: 'WL',
            game1Turns: 20,
            game2Turns: 15,
            game1EndReason: 'win',
            game2EndReason: 'win',
            p1Game1PeakRam: 256,
            p1Game2PeakRam: 256,
            p2Game1PeakRam: 256,
            p2Game2PeakRam: 256,
            p1Game1BankSeconds: 140,
            p1Game2BankSeconds: 135,
            p2Game1BankSeconds: 130,
            p2Game2BankSeconds: 142,
            p1Game1MeanTurnMillis: 120,
            p1Game2MeanTurnMillis: 125,
            p2Game1MeanTurnMillis: 130,
            p2Game2MeanTurnMillis: 115,
            game1WinHistory: g1History,
            game2WinHistory: g2History,
            completedAt: 2100,
          },
        });
        const saved = migrated.getMatch('gen1ou-0000002');
        expect(saved?.games[0].winHistory).toEqual(g1History);
        expect(saved?.games[1].winHistory).toEqual(g2History);
      } finally {
        migrated.close();
        fresh.close();
      }
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('migrations 0015 & 0016 add pools balance schema and backfill known counts', () => {
    const sql15 = fs.readFileSync(
      root('db', 'migration', '0015-pools-balance.sql'),
      'utf8'
    );
    const sql16 = fs.readFileSync(
      root('db', 'migration', '0016-backfill-pools-known.sql'),
      'utf8'
    );
    expect(database.classifyMigrationSql(sql15)).toBe('additive');
    expect(database.classifyMigrationSql(sql16)).toBe('destructive');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-mig-0015-'));
    try {
      const preSchemaDir = path.join(tmpDir, 'schema');
      const preMigrationDir = path.join(tmpDir, 'migration');
      fs.mkdirSync(preSchemaDir);
      fs.mkdirSync(preMigrationDir);
      for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
        if (!file.endsWith('.sql') || file === 'pool-roster-exposure.sql') continue;
        let schemaSql = fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
        if (file === 'pair-aggregates.sql') {
          const addedCols = new RegExp(
            '^\\s*(low_known|high_known|low_unbeaten_streak|high_unbeaten_streak|' +
            'low_max_unbeaten_streak|high_max_unbeaten_streak)\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n');
        } else if (file === 'agent-ladder-teams.sql') {
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !/^\s*uses\b/.test(line))
            .join('\n');
        } else if (file === 'matches.sql') {
          const addedCols = new RegExp(
            '^\\s*(p[12]_(?:game[12]_gpu_percent|elo_(?:before|after))|' +
            'started_at|game[12]_duration_millis)\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n')
            .replace(/game2_win_history TEXT,/, 'game2_win_history TEXT');
        } else if (file === 'ladder-entries.sql') {
          const addedCols = new RegExp(
            '^\\s*(mean_gpu_percent|gpu_matches|current_unbeaten_streak|' +
            'current_winless_streak|max_unbeaten_streak|max_winless_streak)\\b'
          );
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !addedCols.test(line))
            .join('\n');
        } else if (file === 'agent-ladder-stats.sql') {
          schemaSql = restoreLegacyAgentStreakCols(schemaSql);
        } else if (file === 'smoke-diagnostics.sql') {
          schemaSql = schemaSql
            .split('\n')
            .filter(line => !/^\s*p[12]_gpu_percent\b/.test(line))
            .join('\n')
            .replace(/created_at INTEGER NOT NULL,/, 'created_at INTEGER NOT NULL');
        }
        schemaSql = restorePreWeightSchema(file, schemaSql, true);
        fs.writeFileSync(path.join(preSchemaDir, file), schemaSql);
      }
      for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
        if (
          file === '0015-pools-balance.sql' ||
          file === '0016-backfill-pools-known.sql' ||
          file === '0018-gpu-telemetry.sql' ||
          file === '0020-match-elo.sql' ||
          file === '0021-match-metrics.sql' ||
          file === '0026-unbeaten-winless-streaks.sql' ||
          file === '0027-backfill-unbeaten-winless-streaks.sql' ||
          file === '0033-drop-agent-ladder-stats-streaks.sql' ||
          file === '0036-matchmaking-weights.sql' ||
          file === '0037-drop-pinned-ladder.sql'
        ) {
          continue;
        }
        fs.copyFileSync(
          path.join(database.MIGRATION_DIR, file),
          path.join(preMigrationDir, file)
        );
      }

      const dbFile = path.join(tmpDir, 'arena.sqlite');
      const preDb = new database.Database(dbFile, {
        schemaDir: preSchemaDir,
        migrationDir: preMigrationDir,
        now: 1000,
      });
      preDb.syncLadders(undefined, 1000);
      preDb.db.prepare("UPDATE ladders SET status = 'active'").run();
      const vgc = preDb.getLadders().find(l => l.slot === 'vgc')!;
      const rby = preDb.getLadders().find(l => l.slot === 'rby')!;
      preDb.db.exec(`
        INSERT INTO agents (id, slug, name, status, updated_at) VALUES
          (1, 'alpha', 'Alpha', 'qualified', 1000),
          (2, 'beta', 'Beta', 'qualified', 1000);
        INSERT INTO agent_versions (
          id, agent_id, version, package, url, sha256, smoke_status, submitted_at, activated_at
        ) VALUES
          (10, 1, '1.0', 'bundle', 'https://example.com/a', 'a', 'passed', 1000, 1000),
          (20, 2, '1.0', 'bundle', 'https://example.com/b', 'b', 'passed', 1000, 1000);
        INSERT INTO ladder_entries (ladder_id, version_id, role, started_at) VALUES
          ('${vgc.id}', 10, 'champion', 1000),
          ('${vgc.id}', 20, 'champion', 1000),
          ('${rby.id}', 10, 'champion', 1000),
          ('${rby.id}', 20, 'champion', 1000);
        INSERT INTO pair_aggregates (ladder_id, low_version_id, high_version_id, split) VALUES
          ('${vgc.id}', 10, 20, 5),
          ('${rby.id}', 10, 20, 1);
        INSERT INTO matches (
          id, ladder_id, p1_version_id, p2_version_id, seed, p1_team_label, p2_team_label,
          game1_outcome, game2_outcome, category, game1_turns, game2_turns,
          game1_end_reason, game2_end_reason,
          p1_game1_peak_ram, p1_game2_peak_ram, p2_game1_peak_ram, p2_game2_peak_ram,
          p1_game1_bank_seconds, p1_game2_bank_seconds,
          p2_game1_bank_seconds, p2_game2_bank_seconds,
          p1_game1_mean_turn_millis, p1_game2_mean_turn_millis,
          p2_game1_mean_turn_millis, p2_game2_mean_turn_millis, completed_at
        ) VALUES
          ('vgc-1', '${vgc.id}', 10, 20, '1,2,3,4', 'P1:aaaa1111bbbb', 'cccc2222dddd',
            'W', 'L', 'WL', 10, 10, 'win', 'win',
            100, 100, 100, 100, 100, 100, 100, 100, 50, 50, 50, 50, 1100),
          ('vgc-2', '${vgc.id}', 20, 10, '1,2,3,4', 'cccc2222dddd', 'P2:aaaa1111bbbb',
            'W', 'L', 'WL', 10, 10, 'win', 'win',
            100, 100, 100, 100, 100, 100, 100, 100, 50, 50, 50, 50, 1200),
          ('vgc-3', '${vgc.id}', 20, 10, '1,2,3,4', 'P1', 'cccc2222dddd',
            'W', 'L', 'WL', 10, 10, 'win', 'win',
            100, 100, 100, 100, 100, 100, 100, 100, 50, 50, 50, 50, 1300),
          ('vgc-4', '${vgc.id}', 10, 20, '1,2,3,4', 'cccc2222dddd', 'P2',
            'W', 'L', 'WL', 10, 10, 'win', 'win',
            100, 100, 100, 100, 100, 100, 100, 100, 50, 50, 50, 50, 1350),
          ('vgc-5', '${vgc.id}', 10, 20, '1,2,3,4', 'cccc2222dddd', '999988887777',
            'W', 'L', 'WL', 10, 10, 'win', 'win',
            100, 100, 100, 100, 100, 100, 100, 100, 50, 50, 50, 50, 1400),
          ('rby-1', '${rby.id}', 10, 20, '1,2,3,4', 'P1', 'P2',
            'W', 'L', 'WL', 10, 10, 'win', 'win',
            100, 100, 100, 100, 100, 100, 100, 100, 50, 50, 50, 50, 1450);
      `);
      preDb.close();

      const migrated = new database.Database(dbFile, {now: 2000});
      const fresh = new database.Database(':memory:', {now: 2000});
      try {
        expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);
        const vgcPairs = migrated.getPairAggregatesForLadder(vgc.id);
        expect(vgcPairs).toHaveLength(1);
        // vgc-1 (P1:hash -> 10) + vgc-2 (P2:hash -> 10) => lowKnown=2;
        // vgc-3 (bare P1 -> 20) + vgc-4 (bare P2 -> 20) => highKnown=2;
        // vgc-5 (third-party) => 0.
        expect(vgcPairs[0].lowKnown).toBe(2);
        expect(vgcPairs[0].highKnown).toBe(2);

        // Non-pools ladders are never touched by 0016 backfill.
        const rbyPairs = migrated.getPairAggregatesForLadder(rby.id);
        expect(rbyPairs).toHaveLength(1);
        expect(rbyPairs[0].lowKnown).toBe(0);
        expect(rbyPairs[0].highKnown).toBe(0);
      } finally {
        migrated.close();
        fresh.close();
      }
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('recordCompletedMatch tracks pools L1 known, L2 exposure, and L3 team uses', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      db.db.prepare("UPDATE ladders SET status = 'active'").run();
      const vgc = db.getLadders().find(l => l.slot === 'vgc')!;
      for (const id of [1, 2, 3, 4]) {
        db.db.prepare(
          `INSERT INTO agents (id, slug, name, status, updated_at)
           VALUES (?, ?, ?, 'qualified', 1760000000)`
        ).run(id, `agent-${id}`, `Agent ${id}`);
        db.db.prepare(
          `INSERT INTO agent_versions (
             id, agent_id, version, package, url, sha256, smoke_status, submitted_at, activated_at
           ) VALUES (?, ?, '1.0', 'bundle', ?, ?, 'passed', 1760000000, 1760000000)`
        ).run(id * 10, id, `https://example.com/${id}`, `sha-${id}`);
        db.db.prepare(
          `INSERT INTO ladder_entries (ladder_id, version_id, role, started_at)
           VALUES (?, ?, 'champion', 1760000000)`
        ).run(vgc.id, id * 10);
        db.db.prepare(`
          INSERT INTO agent_ladder_teams (
            agent_id, ladder_id, team_index, packed_team, status, submitted_at
          ) VALUES (?, ?, 1, ?, 'active', 1760000000), (?, ?, 2, ?, 'active', 1760000000)
        `).run(id, vgc.id, `team-${id}-1`, id, vgc.id, `team-${id}-2`);
      }

      db.recordCompletedMatch({
        match: {
          id: 'vgc-5',
          ladderId: vgc.id,
          p1VersionId: 10,
          p2VersionId: 20,
          seed: '1,2,3,4',
          p1TeamLabel: `P1:${hashTeam('team-1-1')}`,
          p2TeamLabel: hashTeam('team-3-2'),
          game1Outcome: 'W',
          game2Outcome: 'L',
          category: 'WL',
          game1Turns: 10,
          game2Turns: 10,
          game1EndReason: 'win',
          game2EndReason: 'win',
          p1Game1PeakRam: 100,
          p1Game2PeakRam: 100,
          p2Game1PeakRam: 100,
          p2Game2PeakRam: 100,
          p1Game1BankSeconds: 100,
          p1Game2BankSeconds: 100,
          p2Game1BankSeconds: 100,
          p2Game2BankSeconds: 100,
          p1Game1MeanTurnMillis: 50,
          p1Game2MeanTurnMillis: 50,
          p2Game1MeanTurnMillis: 50,
          p2Game2MeanTurnMillis: 50,
          completedAt: 1_760_000_100,
        },
      });

      const pairNow = db.getPairAggregatesForLadder(vgc.id)[0];
      expect(pairNow.lowKnown).toBe(1);
      expect(pairNow.highKnown).toBe(0);

      // L3: team-1-1 and team-3-2 each incremented to 1, others remain 0.
      const rosterNow = db.getActiveRosterForLadder(vgc.id);
      const usesOf = (agentId: number, idx: number) =>
        rosterNow.find(r => r.agentId === agentId)!.teams.find(t => t.index === idx)!.uses;
      expect(usesOf(1, 1)).toBe(1);
      expect(usesOf(1, 2)).toBe(0);
      expect(usesOf(3, 2)).toBe(1);
      expect(usesOf(3, 1)).toBe(0);

      // L2: N=4 inter-project => expected +0.5 for all 4 rosters; actual +1 for agents 1 & 3.
      const exp = db.getPoolRosterExposureForLadder(vgc.id, [10, 20]);
      expect(exp.byVersion[10][1]).toBeCloseTo(-0.5);
      expect(exp.byVersion[10][2]).toBeCloseTo(0.5);
      expect(exp.byVersion[10][3]).toBeCloseTo(-0.5);
      expect(exp.byVersion[10][4]).toBeCloseTo(0.5);
      expect(exp.byRoster[1]).toBeCloseTo(-0.5);
      expect(exp.byRoster[2]).toBeCloseTo(0.5);
      expect(exp.byRoster[3]).toBeCloseTo(-0.5);
      expect(exp.byRoster[4]).toBeCloseTo(0.5);

      // Intra-project match (Agent 1 v10 vs Challenger v11): agent 1 gets +0 expected,
      // other 3 rosters get +2/3 expected.
      db.db.exec(`
        INSERT INTO agent_versions (
          id, agent_id, version, package, url, sha256, smoke_status, submitted_at, activated_at
        ) VALUES (
          11, 1, '1.1', 'bundle', 'https://example.com/a2', 'a2', 'passed', 1760000150, 1760000150
        );
        INSERT INTO ladder_entries (ladder_id, version_id, role, started_at) VALUES
          ('${vgc.id}', 11, 'challenger', 1760000150);
      `);
      db.recordCompletedMatch({
        match: {
          id: 'vgc-6',
          ladderId: vgc.id,
          p1VersionId: 10,
          p2VersionId: 11,
          seed: '1,2,3,4',
          p1TeamLabel: hashTeam('team-2-1'),
          p2TeamLabel: hashTeam('team-4-1'),
          game1Outcome: 'W',
          game2Outcome: 'L',
          category: 'WL',
          game1Turns: 10,
          game2Turns: 10,
          game1EndReason: 'win',
          game2EndReason: 'win',
          p1Game1PeakRam: 100,
          p1Game2PeakRam: 100,
          p2Game1PeakRam: 100,
          p2Game2PeakRam: 100,
          p1Game1BankSeconds: 100,
          p1Game2BankSeconds: 100,
          p2Game1BankSeconds: 100,
          p2Game2BankSeconds: 100,
          p1Game1MeanTurnMillis: 50,
          p1Game2MeanTurnMillis: 50,
          p2Game1MeanTurnMillis: 50,
          p2Game2MeanTurnMillis: 50,
          completedAt: 1_760_000_200,
        },
      });
      const exp2 = db.getPoolRosterExposureForLadder(vgc.id, [10, 11]);
      expect(exp2.byVersion[11][1]).toBeCloseTo(0);
      expect(exp2.byVersion[11][2]).toBeCloseTo(2 / 3 - 1);
      expect(exp2.byVersion[11][3]).toBeCloseTo(2 / 3);
      expect(exp2.byVersion[11][4]).toBeCloseTo(2 / 3 - 1);
      expect(exp2.byRoster[1]).toBeCloseTo(-0.5);
      expect(exp2.byRoster[3]).toBeCloseTo(-0.5 + 2 / 3);
    } finally {
      db.close();
    }
  });

  test('getPlayableRosterForLadder excludes inactive agents when active but retains them when ' +
    'settling',
  () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      db.db.prepare("UPDATE ladders SET status = 'active'").run();
      const vgc = db.getLadders().find(l => l.slot === 'vgc')!;
      const specs = [
        {id: 1, status: 'qualified', smoke: 'passed', role: 'champion'},
        {id: 2, status: 'qualified', smoke: 'passed', role: 'quarantined'},
        {id: 3, status: 'disabled', smoke: 'passed', role: 'champion'},
        {id: 4, status: 'qualified', smoke: 'quarantined', role: 'champion'},
      ];
      for (const s of specs) {
        db.db.prepare(
          `INSERT INTO agents (id, slug, name, status, updated_at)
           VALUES (?, ?, ?, ?, 1760000000)`
        ).run(s.id, `roster-${s.id}`, `Roster ${s.id}`, s.status);
        db.db.prepare(
          `INSERT INTO agent_versions (
             id, agent_id, version, package, url, sha256, smoke_status, submitted_at, activated_at
           ) VALUES (?, ?, '1.0', 'bundle', ?, ?, ?, 1760000000, 1760000000)`
        ).run(s.id * 10, s.id, `https://example.com/${s.id}`, `sha-${s.id}`, s.smoke);
        db.db.prepare(
          `INSERT INTO ladder_entries (ladder_id, version_id, role, started_at)
           VALUES (?, ?, ?, 1760000000)`
        ).run(vgc.id, s.id * 10, s.role);
        db.db.prepare(`
          INSERT INTO agent_ladder_teams (
            agent_id, ladder_id, team_index, packed_team, status, submitted_at
          ) VALUES (?, ?, 1, ?, 'active', 1760000000)
        `).run(s.id, vgc.id, `team-${s.id}-1`);
      }

      expect(db.getPlayableRosterForLadder(vgc.id, 'active').map(r => r.agentId)).toEqual([1]);
      expect(db.getPlayableRosterForLadder(vgc.id, 'settling').map(r => r.agentId))
        .toEqual([1, 2, 3, 4]);
    } finally {
      db.close();
    }
  });

  test('recordPoolsMatchExposure preserves expected == actual across mid-match quarantine and ' +
    'roster swap',
  () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      db.db.prepare("UPDATE ladders SET status = 'active'").run();
      const vgc = db.getLadders().find(l => l.slot === 'vgc')!;
      for (let i = 1; i <= 4; i++) {
        db.db.prepare(
          `INSERT INTO agents (id, slug, name, status, updated_at)
           VALUES (?, ?, ?, 'qualified', 1760000000)`
        ).run(i, `p${i}`, `P${i}`);
        db.db.prepare(
          `INSERT INTO agent_versions (
             id, agent_id, version, package, url, sha256, smoke_status, submitted_at, activated_at
           ) VALUES (?, ?, '1.0', 'bundle', ?, ?, 'passed', 1760000000, 1760000000)`
        ).run(i * 10, i, `https://example.com/${i}`, `sha-${i}`);
        db.db.prepare(
          `INSERT INTO ladder_entries (ladder_id, version_id, role, started_at)
           VALUES (?, ?, 'champion', 1760000000)`
        ).run(vgc.id, i * 10);
        db.replaceSavedTeams(vgc.id, i, [`team-${i}-1`, `team-${i}-2`], 1_760_000_000);
        db.db.prepare(
          `UPDATE agent_ladder_teams SET status = 'active'
           WHERE ladder_id = ? AND agent_id = ?`
        ).run(vgc.id, i);
      }
      // Agent 1 also holds a team identical to an unprefixed third-party hash that Agent 3 later
      // drops, verifying we never misattribute a third-party label to P1.
      db.db.prepare(
        `INSERT INTO agent_ladder_teams (
           agent_id, ladder_id, team_index, packed_team, status, submitted_at
         ) VALUES (1, ?, 3, 'shared-third-party-team', 'active', 1760000000)`
      ).run(vgc.id);

      const baseMatch = {
        ladderId: vgc.id,
        seed: '1,2,3,4',
        game1Outcome: 'W' as const,
        game2Outcome: 'L' as const,
        category: 'WL' as const,
        game1Turns: 10,
        game2Turns: 10,
        game1EndReason: 'normal',
        game2EndReason: 'normal',
        p1Game1PeakRam: 100,
        p1Game2PeakRam: 100,
        p2Game1PeakRam: 100,
        p2Game2PeakRam: 100,
        p1Game1BankSeconds: 100,
        p1Game2BankSeconds: 100,
        p2Game1BankSeconds: 100,
        p2Game2BankSeconds: 100,
        p1Game1MeanTurnMillis: 50,
        p1Game2MeanTurnMillis: 50,
        p2Game1MeanTurnMillis: 50,
        p2Game2MeanTurnMillis: 50,
      };

      // 1. Mid-match quarantine of third-party agent 3: uses still increments and
      //    SUM(expected_uses) == SUM(actual_uses) holds.
      db.db.prepare(
        "UPDATE ladder_entries SET role = 'quarantined' WHERE ladder_id = ? AND version_id = 30"
      ).run(vgc.id);
      db.recordCompletedMatch({
        match: {
          ...baseMatch,
          id: 'vgc-race-1',
          p1VersionId: 10,
          p2VersionId: 20,
          p1TeamLabel: `P1:${hashTeam('team-1-1')}`,
          p2TeamLabel: hashTeam('team-3-1'),
          completedAt: 1_760_000_100,
        },
      });
      const r3Uses = db.getActiveRosterForLadder(vgc.id)
        .find(r => r.agentId === 3)!.teams.find(t => t.index === 1)!.uses;
      expect(r3Uses).toBe(1);
      const sumAfterRace1 = db.db.prepare(
        `SELECT SUM(expected_uses) AS exp, SUM(actual_uses) AS act
         FROM pool_roster_exposure WHERE ladder_id = ?`
      ).get(vgc.id) as {exp: number; act: number};
      expect(sumAfterRace1.exp).toBeCloseTo(4);
      expect(sumAfterRace1.act).toBe(4);

      // 2. Unprefixed third-party hash whose team was swapped out (only P1 still holds it):
      //    must NOT misattribute to P1 and must NOT drift SUM(expected_uses) above actual.
      db.recordCompletedMatch({
        match: {
          ...baseMatch,
          id: 'vgc-race-2',
          p1VersionId: 10,
          p2VersionId: 20,
          p1TeamLabel: `P2:${hashTeam('team-2-1')}`,
          p2TeamLabel: hashTeam('shared-third-party-team'),
          completedAt: 1_760_000_200,
        },
      });
      const p1SharedUses = db.getActiveRosterForLadder(vgc.id)
        .find(r => r.agentId === 1)!.teams.find(t => t.index === 3)!.uses;
      expect(p1SharedUses).toBe(0);
      const sumAfterRace2 = db.db.prepare(
        `SELECT SUM(expected_uses) AS exp, SUM(actual_uses) AS act
         FROM pool_roster_exposure WHERE ladder_id = ?`
      ).get(vgc.id) as {exp: number; act: number};
      expect(sumAfterRace2.exp).toBeCloseTo(4);
      expect(sumAfterRace2.act).toBe(4);
    } finally {
      db.close();
    }
  });

  test('applySubmissionStatus backfills omitted sha256 without overwriting an explicit digest',
    () => {
      const db = new database.Database(':memory:', {now: 1_760_000_000});
      try {
        db.syncLadders(undefined, 1_760_000_000);
        db.db.prepare("UPDATE ladders SET status = 'active'").run();
        db.syncProjectsFromYaml(sampleProjects, undefined, 1_760_000_000);
        const alpha = db.getAgentBySlug('alpha')!;
        db.setAgentLadders('alpha', ['rby'], 1_760_000_000);

        const vEmpty = db.createSubmission({
          agentId: alpha.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://github.com/pkmn/alpha.tar.zst',
          sha256: '',
          ladderIds: ['gen1ou20261109'],
          now: 1_760_000_010,
        });
        expect(vEmpty.sha256).toBe('');

        const staged = db.applySubmissionStatus({
          versionId: vEmpty.id,
          smokeStatus: 'staged',
          sha256: 'A'.repeat(64),
          unpackedBytes: 1024,
          now: 1_760_000_020,
        });
        expect(staged.version.sha256).toBe('a'.repeat(64));

        // Subsequent status updates must not overwrite an already-populated digest
        const same = db.applySubmissionStatus({
          versionId: vEmpty.id,
          smokeStatus: 'staged',
          sha256: 'b'.repeat(64),
          now: 1_760_000_030,
        });
        expect(same.version.sha256).toBe('a'.repeat(64));
      } finally {
        db.close();
      }
    });

  test('setUnlimitedSmokeTests bypasses 24h failed ladder smoke-test limit', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_760_000_000);
      db.setAgentLadders('alpha', ['rby'], 1_760_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const t0 = 1_760_000_100;
      for (let i = 0; i < database.MAX_FAILED_SMOKE_TESTS; i++) {
        const v = db.createSubmission({
          agentId: alpha.id,
          version: `0.0.${i + 1}`,
          package: 'bundle',
          url: `https://example.com/v${i + 1}.tar.zst`,
          sha256: 'a'.repeat(64),
          ladderIds: ['gen1ou20261109'],
          now: t0 + i * 600,
        });
        db.applySubmissionStatus({
          versionId: v.id,
          smokeStatus: 'failed',
          smokeError: 'boom',
          now: t0 + i * 600 + 10,
        });
      }
      expect(db.computeAgentSubmissionStatus(alpha.id, t0 + 2_000).canSubmit).toBe(false);

      const updated = db.setUnlimitedSmokeTests('alpha', true, t0 + 2_010);
      expect(updated.unlimitedSmokeTests).toBe(true);
      expect(db.computeAgentSubmissionStatus(alpha.id, t0 + 2_020)).toEqual({
        label: 'Eligible',
        canSubmit: true,
      });

      const fourth = db.createSubmission({
        agentId: alpha.id,
        version: '0.0.4',
        package: 'bundle',
        url: 'https://example.com/v4.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: t0 + 2_020,
      });
      expect(fourth.version).toBe('0.0.4');
    } finally {
      db.close();
    }
  });

  test('setUnlimitedSmokeTests bypasses 24h failed tournament smoke-test limit', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_760_000_000);
      db.upsertTournament({
        id: 't1',
        name: 'Test Tour',
        format: 'gen9ou',
        version: '0.11.0',
        gamesPerMatchup: 10,
        parallelTables: 2,
        hardware: 'L4',
        startsAt: 1_765_000_000,
        status: 'scheduled',
      });
      const alpha = db.getAgentBySlug('alpha')!;
      const t0 = 1_760_000_100;
      for (let i = 0; i < database.MAX_FAILED_SMOKE_TESTS; i++) {
        const v = db.createSubmission({
          agentId: alpha.id,
          version: `t${i + 1}`,
          package: 'oci',
          url: `ghcr.io/pkmn/alpha:t${i + 1}`,
          sha256: 'a'.repeat(64),
          ladderIds: [],
          tournamentIds: ['t1'],
          now: t0 + i * 600,
        });
        db.applySubmissionStatus({
          versionId: v.id,
          smokeStatus: 'failed',
          smokeError: 'boom',
          now: t0 + i * 600 + 10,
        });
      }
      expect(db.computeAgentTournamentStatuses(alpha.id, t0 + 2_000)[0].canSubmit).toBe(false);

      db.setUnlimitedSmokeTests('alpha', true, t0 + 2_010);
      expect(db.computeAgentTournamentStatuses(alpha.id, t0 + 2_020)[0].canSubmit).toBe(true);
    } finally {
      db.close();
    }
  });

  test('setUnlimitedSmokeTests restores 24h smoke-test limit when re-enabled', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_760_000_000);
      db.setAgentLadders('alpha', ['rby'], 1_760_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const t0 = 1_760_000_100;
      db.setUnlimitedSmokeTests('alpha', true, t0);
      for (let i = 0; i < database.MAX_FAILED_SMOKE_TESTS; i++) {
        const v = db.createSubmission({
          agentId: alpha.id,
          version: `0.0.${i + 1}`,
          package: 'bundle',
          url: `https://example.com/v${i + 1}.tar.zst`,
          sha256: 'a'.repeat(64),
          ladderIds: ['gen1ou20261109'],
          now: t0 + i * 600,
        });
        db.applySubmissionStatus({
          versionId: v.id,
          smokeStatus: 'staged',
          now: t0 + i * 600 + 10,
        });
        db.discardStagedVersion({versionId: v.id, agentId: alpha.id});
      }
      expect(db.computeAgentSubmissionStatus(alpha.id, t0 + 2_000).canSubmit).toBe(true);

      const restored = db.setUnlimitedSmokeTests('alpha', false, t0 + 2_010);
      expect(restored.unlimitedSmokeTests).toBe(false);
      const status = db.computeAgentSubmissionStatus(alpha.id, t0 + 2_020);
      expect(status.canSubmit).toBe(false);
      expect(status.reason).toContain('Failed diagnostic test limit reached');
    } finally {
      db.close();
    }
  });

  test('setUnlimitedSmokeTests keeps 14-day post-activation ladder cooldown enforced', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_760_000_000);
      db.setAgentLadders('alpha', ['rby'], 1_760_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setUnlimitedSmokeTests('alpha', true, 1_760_000_010);
      const v1 = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://example.com/v1.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_100,
      });
      db.applySubmissionStatus({
        versionId: v1.id,
        smokeStatus: 'passed',
        now: 1_760_000_110,
      });
      const status = db.computeAgentSubmissionStatus(alpha.id, 1_760_000_200);
      expect(status.canSubmit).toBe(false);
      expect(status.reason).toContain('14-day cooldown active');
    } finally {
      db.close();
    }
  });

  test('enforces per-ladder cooldown and settlement with project-wide in-flight lock', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      db.db.prepare("DELETE FROM ladders WHERE id = 'gen9championsvgc2026regmd'").run();
      db.db.prepare("UPDATE ladders SET status = 'active'").run();
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_760_000_000);
      db.setAgentLadders('alpha', ['rby', 'sv', 'vgc'], 1_760_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const t0 = 1_760_000_100;

      const v1 = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://example.com/v1.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: t0,
      });

      // Pending build blocks all ladders project-wide.
      expect(db.computeAgentSubmissionStatus(alpha.id, t0 + 5).canSubmit).toBe(false);
      expect(() => db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0-vgc',
        package: 'bundle',
        url: 'https://example.com/vgc.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen9championsvgc2026regmc'],
        now: t0 + 5,
      })).toThrow(/awaiting Arena diagnostic testing/);

      // Staged build also blocks all ladders until activated or discarded.
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'staged', now: t0 + 10});
      expect(db.computeAgentSubmissionStatus(alpha.id, t0 + 15).canSubmit).toBe(false);

      // Activating on RBY puts RBY on 14-day cooldown while SV and VGC remain eligible.
      db.activateStagedVersion({versionId: v1.id, agentId: alpha.id, now: t0 + 20});
      const afterRby = db.computeAgentSubmissionStatus(alpha.id, t0 + 30);
      expect(afterRby.label).toBe('Eligible');
      expect(afterRby.canSubmit).toBe(true);
      expect(afterRby.nextEligibleAt).toBe(t0 + 20 + database.COOLDOWN_SECONDS);
      expect(afterRby.reason).toContain('14-day cooldown active on RBY');

      const statuses1 = new Map(
        db.computeAgentLadderStatuses(alpha.id, t0 + 30).map(s => [s.ladderId, s])
      );
      expect(statuses1.get('gen1ou20261109')?.canSubmit).toBe(false);
      expect(statuses1.get('gen9ou20261109')?.canSubmit).toBe(true);
      expect(statuses1.get('gen9championsvgc2026regmc')?.canSubmit).toBe(true);

      // Re-submitting to RBY (alone or combined with VGC) is rejected with 429.
      expect(() => db.createSubmission({
        agentId: alpha.id,
        version: '1.0.1',
        package: 'bundle',
        url: 'https://example.com/v101.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109', 'gen9championsvgc2026regmc'],
        now: t0 + 30,
      })).toThrow(/14-day cooldown active on RBY/);

      // Submitting to VGC succeeds immediately!
      const vVgc = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0-vgc',
        package: 'bundle',
        url: 'https://example.com/vgc.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen9championsvgc2026regmc'],
        now: t0 + 35,
      });
      db.applySubmissionStatus({versionId: vVgc.id, smokeStatus: 'passed', now: t0 + 40});

      // After RBY's 14-day cooldown expires, RBY is still blocked by unsettled active entry,
      // VGC is still unsettled, while SV (never entered) remains eligible.
      const afterCooldown = t0 + 40 + database.COOLDOWN_SECONDS + 10;
      const statuses2 = new Map(
        db.computeAgentLadderStatuses(alpha.id, afterCooldown).map(s => [s.ladderId, s])
      );
      expect(statuses2.get('gen1ou20261109')?.canSubmit).toBe(false);
      expect(statuses2.get('gen1ou20261109')?.reason).toContain('is provisional');
      expect(statuses2.get('gen9championsvgc2026regmc')?.canSubmit).toBe(false);
      expect(statuses2.get('gen9ou20261109')?.canSubmit).toBe(true);

      // Settling RBY unblocks RBY while VGC remains blocked.
      db.db.prepare(
        'UPDATE ladder_entries SET se = 24, matches = 30 WHERE ladder_id = ? AND version_id = ?'
      ).run('gen1ou20261109', v1.id);
      const statuses3 = new Map(
        db.computeAgentLadderStatuses(alpha.id, afterCooldown).map(s => [s.ladderId, s])
      );
      expect(statuses3.get('gen1ou20261109')?.canSubmit).toBe(true);
      expect(statuses3.get('gen9championsvgc2026regmc')?.canSubmit).toBe(false);

      // Restricting qualification to VGC only makes aggregate status Ineligible.
      db.setAgentLadders('alpha', ['vgc'], afterCooldown);
      const allBlocked = db.computeAgentSubmissionStatus(alpha.id, afterCooldown);
      expect(allBlocked.label).toBe('Ineligible');
      expect(allBlocked.canSubmit).toBe(false);
      expect(allBlocked.reason).toContain('is provisional');
    } finally {
      db.close();
    }
  });

  test('syncProjectsFromYaml preserves unlimitedSmokeTests on active projects', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_760_000_000);
      db.setUnlimitedSmokeTests('alpha', true, 1_760_000_010);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_760_000_020);
      expect(db.getAgentBySlug('alpha')?.unlimitedSmokeTests).toBe(true);
    } finally {
      db.close();
    }
  });

  test('syncProjectsFromYaml resets unlimitedSmokeTests on disabled projects', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_760_000_000);
      db.setUnlimitedSmokeTests('alpha', true, 1_760_000_010);
      db.syncProjectsFromYaml('[]\n', undefined, 1_760_000_020);
      const disabled = db.getAgentBySlug('alpha')!;
      expect(disabled.status).toBe('disabled');
      expect(disabled.unlimitedSmokeTests).toBe(false);
    } finally {
      db.close();
    }
  });

  test('setUnlimitedSmokeTests rejects unknown or disabled agents', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_760_000_000);
      expect(() => db.setUnlimitedSmokeTests('missing', true, 1_760_000_010))
        .toThrow(/not found/);
      db.syncProjectsFromYaml('[]\n', undefined, 1_760_000_020);
      expect(() => db.setUnlimitedSmokeTests('alpha', true, 1_760_000_030))
        .toThrow(/disabled/);
    } finally {
      db.close();
    }
  });

  test('manages canonicalized watches with per-user limits, consumption, pruning', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      db.upsertTournament({
        id: 't1',
        name: 'Tournament #1',
        format: 'gen9ou',
        version: '0.11.0',
        gamesPerMatchup: 2,
        parallelTables: 2,
        hardware: 'test',
        status: 'running',
        startsAt: 1_700_000_000,
      });

      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      const gamma = db.getAgentBySlug('gamma')!;
      const delta = db.getAgentBySlug('delta')!;
      const epsilon = db.getAgentBySlug('epsilon')!;
      const zeta = db.getAgentBySlug('zeta')!;

      // Canonicalizes (beta, alpha) to (alpha, beta) and deduplicates reversed additions.
      const first = db.addDiscordWatch({
        discordId: 'u1',
        agentId: beta.id,
        opponentId: alpha.id,
        now: 1_700_000_010,
      });
      expect(first.status).toBe('added');
      expect(first.watch?.agentId).toBe(Math.min(alpha.id, beta.id));
      expect(first.watch?.opponentId).toBe(Math.max(alpha.id, beta.id));

      const dup = db.addDiscordWatch({
        discordId: 'u1',
        agentId: alpha.id,
        opponentId: beta.id,
        now: 1_700_000_020,
      });
      expect(dup.status).toBe('exists');
      expect(dup.watch?.id).toBe(first.watch?.id);

      // Rejects self-matchup and dual ladder+tournament scope.
      expect(() => db.addDiscordWatch({
        discordId: 'u1',
        agentId: alpha.id,
        opponentId: alpha.id,
      })).toThrow(/different agent/i);
      expect(() => db.addDiscordWatch({
        discordId: 'u1',
        agentId: alpha.id,
        ladderId: 'gen1ou20261109',
        tournamentId: 't1',
      })).toThrow(/both a ladder and a tournament/i);

      // Enforces MAX_WATCHES_PER_USER cap per user.
      for (const ag of [gamma, delta, epsilon, zeta]) {
        expect(db.addDiscordWatch({
          discordId: 'u1',
          agentId: ag.id,
          now: 1_700_000_030,
        }).status).toBe('added');
      }
      const capped = db.addDiscordWatch({
        discordId: 'u1',
        agentId: alpha.id,
        ladderId: 'gen1ou20261109',
        now: 1_700_000_040,
      });
      expect(capped).toEqual({status: 'limit', limit: database.MAX_WATCHES_PER_USER});

      // Ownership-checked deletion & clear.
      expect(db.deleteDiscordWatchForUser('u2', first.watch!.id)).toBe(false);
      expect(db.listDiscordWatchesForUser('u1')).toHaveLength(5);
      expect(db.deleteDiscordWatchForUser('u1', first.watch!.id)).toBe(true);
      expect(db.clearDiscordWatchesForUser('u1')).toBe(4);
      expect(db.listDiscordWatchesForUser('u1')).toHaveLength(0);

      // Matching consumption across broad, matchup, ladder-scoped, and tournament-scoped watches.
      db.addDiscordWatch({discordId: 'u1', agentId: alpha.id, now: 1_700_000_100});
      db.addDiscordWatch({
        discordId: 'u1',
        agentId: alpha.id,
        opponentId: beta.id,
        ladderId: 'gen1ou20261109',
        now: 1_700_000_101,
      });
      db.addDiscordWatch({
        discordId: 'u2',
        agentId: alpha.id,
        ladderId: 'gen9randombattle20261109',
        now: 1_700_000_102,
      });
      db.addDiscordWatch({
        discordId: 'u3',
        agentId: beta.id,
        tournamentId: 't1',
        now: 1_700_000_103,
      });

      const consumedLadder = db.consumeMatchingDiscordWatches({
        p1AgentId: beta.id,
        p2AgentId: alpha.id,
        ladderId: 'gen1ou20261109',
      });
      expect(consumedLadder).toHaveLength(2);
      expect(consumedLadder.every(w => w.discordId === 'u1')).toBe(true);
      // Consumed watches are deleted atomically; re-running yields none.
      expect(db.consumeMatchingDiscordWatches({
        p1AgentId: alpha.id,
        p2AgentId: beta.id,
        ladderId: 'gen1ou20261109',
      })).toEqual([]);
      // Other scopes remain untouched.
      expect(db.listDiscordWatchesForUser('u2')).toHaveLength(1);
      expect(db.listDiscordWatchesForUser('u3')).toHaveLength(1);

      // Tournament match consumes only the tournament-scoped watch.
      const consumedTourney = db.consumeMatchingDiscordWatches({
        p1AgentId: gamma.id,
        p2AgentId: beta.id,
        tournamentId: 't1',
      });
      expect(consumedTourney.map(w => w.discordId)).toEqual(['u3']);

      // Mirror match (p1 === p2) consumes a single-agent watch without matching 2-agent watches.
      db.addDiscordWatch({discordId: 'u4', agentId: alpha.id, now: 1_700_000_110});
      db.addDiscordWatch({
        discordId: 'u5',
        agentId: alpha.id,
        opponentId: beta.id,
        now: 1_700_000_111,
      });
      const consumedMirror = db.consumeMatchingDiscordWatches({
        p1AgentId: alpha.id,
        p2AgentId: alpha.id,
        ladderId: 'gen1ou20261109',
      });
      expect(consumedMirror.map(w => w.discordId)).toEqual(['u4']);
      expect(db.listDiscordWatchesForUser('u5')).toHaveLength(1);

      // Pruning removes expired watches, archived-ladder watches, and completed-tournament watches.
      db.addDiscordWatch({
        discordId: 'u6',
        agentId: gamma.id,
        tournamentId: 't1',
        now: 1_700_000_120,
      });
      db.setLadderStatus('gen9randombattle20261109', 'archived', 1_700_000_200);
      db.setTournamentStatus('t1', 'completed', 1_700_000_200);
      // u2 (archived ladder) and u6 (completed tournament) pruned immediately; u5 stays fresh.
      expect(db.pruneExpiredDiscordWatches(1_700_000_300)).toBe(2);
      expect(db.listDiscordWatchesForUser('u2')).toHaveLength(0);
      expect(db.listDiscordWatchesForUser('u6')).toHaveLength(0);
      expect(db.listDiscordWatchesForUser('u5')).toHaveLength(1);
      // After TTL passes, u5 is pruned too.
      expect(
        db.pruneExpiredDiscordWatches(1_700_000_111 + database.WATCH_TTL_SECONDS + 1)
      ).toBe(1);
      expect(db.listDiscordWatchesForUser('u5')).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test('listWatchableAgents prioritizes active ladder/tournament agents', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const zeta = db.getAgentBySlug('zeta')!;
      db.setAgentLadders(zeta.id, ['rby'], 1_700_000_000);
      const ver = db.createSubmission({
        agentId: zeta.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/zeta-1.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: ver.id, smokeStatus: 'passed', now: 1_700_000_010});

      const list = db.listWatchableAgents();
      expect(list[0]).toEqual({id: zeta.id, slug: 'zeta', name: 'Zeta', active: true});
      expect(list.find(a => a.id === alpha.id)?.active).toBe(false);
    } finally {
      db.close();
    }
  });

  test('scrubs auth_token_encoding immediately when ladder submission enters staged', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      const ver = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.tar.zst',
        sha256: 'b'.repeat(64),
        authTokenEncoding: 'enc:ladder-token',
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      expect(db.getVersionById(ver.id)?.authTokenEncoding).toBe('enc:ladder-token');
      db.applySubmissionStatus({versionId: ver.id, smokeStatus: 'staged', now: 1_700_000_010});
      expect(db.getVersionById(ver.id)?.authTokenEncoding).toBeUndefined();
      expect(db.getStagedLadderVersionIds()).toContain(ver.id);
    } finally {
      db.close();
    }
  });

  test('retains tournament auth_token_encoding until tournament completes', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.upsertTournament({
        id: 't-scrub',
        name: 'Scrub Cup',
        format: 'gen9ou',
        version: '0.11.0',
        gamesPerMatchup: 2,
        parallelTables: 1,
        hardware: '1× A100',
        startsAt: 1_700_100_000,
      });
      const ver = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'oci',
        url: 'ghcr.io/pkmn/alpha:1.0',
        sha256: 'a'.repeat(64),
        authTokenEncoding: 'enc:secret-token',
        ladderIds: [],
        tournamentIds: ['t-scrub'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: ver.id, smokeStatus: 'staged', now: 1_700_000_010});
      expect(db.getVersionById(ver.id)?.authTokenEncoding).toBe('enc:secret-token');
      db.activateStagedVersion({versionId: ver.id, agentId: alpha.id, now: 1_700_000_020});
      expect(db.getVersionById(ver.id)?.authTokenEncoding).toBe('enc:secret-token');
      db.setTournamentStatus('t-scrub', 'completed', 1_700_200_000);
      expect(db.getVersionById(ver.id)?.authTokenEncoding).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('scrubs auth_token_encoding when retiring last active ladder entry', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      const ver = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: ver.id, smokeStatus: 'passed', now: 1_700_000_010});
      db.db.prepare('UPDATE agent_versions SET auth_token_encoding = ? WHERE id = ?')
        .run('enc:legacy-token', ver.id);
      db.retireLadderEntry('gen1ou20261109', alpha.slug, '1.0', 1_700_000_030);
      expect(db.getVersionById(ver.id)?.authTokenEncoding).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('scrubs auth_token_encoding when archiving last active ladder', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      const ver = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.tar.zst',
        sha256: 'c'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: ver.id, smokeStatus: 'passed', now: 1_700_000_010});
      db.db.prepare('UPDATE agent_versions SET auth_token_encoding = ? WHERE id = ?')
        .run('enc:archive-token', ver.id);
      db.setLadderStatus('gen1ou20261109', 'archived', 1_700_000_030);
      expect(db.getVersionById(ver.id)?.authTokenEncoding).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('scrubs auth_token_encoding when disabling an agent', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      const ver = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.tar.zst',
        sha256: 'd'.repeat(64),
        authTokenEncoding: 'enc:disable-token',
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      expect(db.getVersionById(ver.id)?.authTokenEncoding).toBe('enc:disable-token');
      db.syncProjectsFromYaml('[]\n', undefined, 1_700_000_020);
      expect(db.getVersionById(ver.id)?.authTokenEncoding).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('activateStagedVersion rejects revoked ladder qualification', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      const ver = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: ver.id, smokeStatus: 'staged', now: 1_700_000_010});
      db.setAgentLadders(alpha.id, [], 1_700_000_020);
      expect(() => db.activateStagedVersion({
        versionId: ver.id, agentId: alpha.id, now: 1_700_000_030,
      })).toThrow(/pending staff review/);

      db.setAgentLadders(alpha.id, ['rand'], 1_700_000_040);
      expect(() => db.activateStagedVersion({
        versionId: ver.id, agentId: alpha.id, now: 1_700_000_050,
      })).toThrow(/no longer qualified/);
    } finally {
      db.close();
    }
  });

  test('activateStagedVersion re-checks per-ladder settlement and cooldown', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(
        sampleLadders.replace('id: gen1ou20261109\n  team: harvested\n  status: active',
          'id: gen1ou20261109\n  team: harvested\n  status: upcoming'),
        1_700_000_000
      );
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      db.setAgentLadders(beta.id, ['rby'], 1_700_000_000);

      // v1 passes while RBY is upcoming; staff refunds cooldown so v2 can stage pre-launch.
      const v1 = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: 1_700_000_010});
      const b1 = db.createSubmission({
        agentId: beta.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/beta-1.0.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_015,
      });
      db.applySubmissionStatus({versionId: b1.id, smokeStatus: 'passed', now: 1_700_000_020});
      db.refundCooldown('alpha', 1_700_000_030);

      const v2 = db.createSubmission({
        agentId: alpha.id,
        version: '2.0',
        package: 'bundle',
        url: 'https://example.com/alpha-2.0.tar.zst',
        sha256: 'c'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_040,
      });
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'staged', now: 1_700_000_050});

      // Ladder opens (upcoming -> active) while v2 is staged: v1 is now active and unsettled.
      db.replaceLadderTeams(
        'gen1ou20261109',
        ['Tauros|||Body Slam', 'Starmie|||Blizzard'],
        1_700_000_055
      );
      db.setLadderAnchor('gen1ou20261109', 'beta', '1.0', 1_700_000_056);
      db.setLadderStatus('gen1ou20261109', 'active', 1_700_000_060);

      let caught: {status?: number; message?: string} | undefined;
      try {
        db.activateStagedVersion({
          versionId: v2.id,
          agentId: alpha.id,
          now: 1_700_000_070,
        });
      } catch (err: any) {
        caught = err;
      }
      expect(caught?.status).toBe(429);
      expect(caught?.message).toMatch(/is provisional/);
    } finally {
      db.close();
    }
  });

  test('activateStagedVersion reverts pending pools teams on closed target ladder', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(
        `${sampleLadders}\n- name: VGC\n  format: gen9championsvgc2026regmc\n` +
          '  version: 0.11.0\n  team: pools\n  teams: 2\n  id: vgc2026\n',
        1_700_000_000
      );
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['rby', 'vgc'], 1_700_000_000);
      db.replaceSavedTeams('vgc2026', alpha.id, ['t1', 't2'], 1_700_000_000);
      const ver = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109', 'vgc2026'],
        teamsByLadder: {vgc2026: ['t1', 't2']},
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: ver.id, smokeStatus: 'staged', now: 1_700_000_010});
      db.setLadderStatus('vgc2026', 'archived', 1_700_000_020);
      db.activateStagedVersion({versionId: ver.id, agentId: alpha.id, now: 1_700_000_030});

      expect(db.getVersionById(ver.id)?.ladders).toEqual(['gen1ou20261109']);
      expect(db.getTeamsForAgentLadder('vgc2026', alpha.id, 'pending')).toEqual([]);
      expect(db.getTeamsForAgentLadder('vgc2026', alpha.id, 'saved')).toEqual(['t1', 't2']);
    } finally {
      db.close();
    }
  });

  test('activateStagedVersion rejects duplicate tournament entry with 409', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      db.upsertTournament({
        id: 't-dup',
        name: 'Dup Cup',
        format: 'gen9ou',
        version: '0.11.0',
        gamesPerMatchup: 2,
        parallelTables: 1,
        hardware: '1× A100',
        startsAt: 1_700_100_000,
      });
      const v1 = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'oci',
        url: 'ghcr.io/pkmn/alpha:1.0',
        sha256: 'a'.repeat(64),
        ladderIds: [],
        tournamentIds: ['t-dup'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'staged', now: 1_700_000_010});
      const seeded = db.createSubmission({
        agentId: alpha.id,
        version: '0.9',
        package: 'oci',
        url: 'ghcr.io/pkmn/alpha:0.9',
        sha256: 'c'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_015,
      });
      db.applySubmissionStatus({versionId: seeded.id, smokeStatus: 'passed', now: 1_700_000_016});
      db.upsertTournamentEntrant({
        tournamentId: 't-dup',
        agentId: alpha.id,
        versionId: seeded.id,
        seed: 1,
      });
      expect(() => db.activateStagedVersion({
        versionId: v1.id, agentId: alpha.id, now: 1_700_000_020,
      })).toThrow(/Already entered/);
      expect(db.getVersionById(v1.id)?.smokeStatus).toBe('staged');
    } finally {
      db.close();
    }
  });

  test('pruneExpiredDiscordWatches removes watches for disabled agents or departed members', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.syncDiscordMembers([{id: 'u1', username: 'alice'}], 1_700_000_000);
      db.addDiscordWatch({discordId: 'u1', agentId: alpha.id, now: 1_700_000_000});
      db.addDiscordWatch({discordId: 'u1', agentId: beta.id, now: 1_700_000_001});
      db.addDiscordWatch({discordId: 'u-departed', agentId: alpha.id, now: 1_700_000_002});

      db.db.prepare('UPDATE agents SET status = ? WHERE id = ?').run('disabled', beta.id);
      expect(db.pruneExpiredDiscordWatches(1_700_000_020)).toBe(2);
      expect(db.listDiscordWatchesForUser('u1').map(w => w.agentSlug)).toEqual(['alpha']);
      expect(db.listDiscordWatchesForUser('u-departed')).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('addDiscordWatch prunes stale user watches before enforcing per-user limit', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      const gamma = db.getAgentBySlug('gamma')!;
      const delta = db.getAgentBySlug('delta')!;
      db.addDiscordWatch({discordId: 'u1', agentId: alpha.id, now: 1_700_000_000});
      db.addDiscordWatch({discordId: 'u1', agentId: beta.id, now: 1_700_000_001});
      db.addDiscordWatch({discordId: 'u1', agentId: gamma.id, now: 1_700_000_002});
      db.addDiscordWatch({discordId: 'u1', agentId: delta.id, now: 1_700_000_003});
      db.addDiscordWatch({
        discordId: 'u1',
        agentId: alpha.id,
        ladderId: 'gen1ou20261109',
        now: 1_700_000_004,
      });
      // Archive the ladder for the 5th watch; adding a new watch should succeed after inline prune.
      db.setLadderStatus('gen1ou20261109', 'archived', 1_700_000_010);
      const res = db.addDiscordWatch({
        discordId: 'u1',
        agentId: beta.id,
        ladderId: 'gen9randombattle20261109',
        now: 1_700_000_020,
      });
      expect(res.status).toBe('added');
      expect(db.listDiscordWatchesForUser('u1')).toHaveLength(5);
    } finally {
      db.close();
    }
  });

  test('unquarantineVersion resets invalid_choices alongside other fault counters', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      const ver = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: ver.id, smokeStatus: 'passed', now: 1_700_000_010});
      db.db.prepare(
        'UPDATE ladder_entries SET crashes = 2, timeouts = 1, ooms = 1, invalid_choices = 7 ' +
          'WHERE ladder_id = ? AND version_id = ?'
      ).run('gen1ou20261109', ver.id);
      db.quarantineVersion('alpha', '1.0', 'test quarantine', 1_700_000_020);
      db.unquarantineVersion('alpha', '1.0', 1_700_000_030);
      const row = db.db.prepare(
        'SELECT crashes, timeouts, ooms, invalid_choices FROM ladder_entries ' +
          'WHERE ladder_id = ? AND version_id = ?'
      ).get('gen1ou20261109', ver.id) as {
        crashes: number;
        timeouts: number;
        ooms: number;
        invalid_choices: number;
      };
      expect(row).toEqual({crashes: 0, timeouts: 0, ooms: 0, invalid_choices: 0});
    } finally {
      db.close();
    }
  });

  test('recordCompletedMatch ignores non-positive cpuCores without double-rounding', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      db.setAgentLadders(beta.id, ['rby'], 1_700_000_000);
      const va = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/a.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      const vb = db.createSubmission({
        agentId: beta.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/b.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: va.id, smokeStatus: 'passed', now: 1_700_000_010});
      db.applySubmissionStatus({versionId: vb.id, smokeStatus: 'passed', now: 1_700_000_010});
      db.recordCompletedMatch({
        match: {
          id: 'cpu-norm-1',
          ladderId: 'gen1ou20261109',
          p1VersionId: va.id,
          p2VersionId: vb.id,
          seed: '1,2,3,4',
          category: 'WL',
          game1Outcome: 'W',
          game2Outcome: 'L',
          game1Turns: 10,
          game2Turns: 10,
          game1EndReason: 'normal',
          game2EndReason: 'normal',
          p1Game1PeakRam: 10,
          p1Game2PeakRam: 10,
          p2Game1PeakRam: 10,
          p2Game2PeakRam: 10,
          p1Game1InitMillis: 10,
          p1Game2InitMillis: 10,
          p2Game1InitMillis: 10,
          p2Game2InitMillis: 10,
          p1Game1MeanTurnMillis: 10,
          p1Game2MeanTurnMillis: 10,
          p2Game1MeanTurnMillis: 10,
          p2Game2MeanTurnMillis: 10,
          p1Game1BankSeconds: 100,
          p1Game2BankSeconds: 100,
          p2Game1BankSeconds: 100,
          p2Game2BankSeconds: 100,
          // Zero/missing game2 cpuCores/gpuPercent must be ignored instead of halving.
          p1Game1CpuCores: 2.0,
          p1Game2CpuCores: 0,
          // Raw mean (1.06 + 1.16) / 2 = 1.11 -> 1.1 (double-rounding would yield 1.2).
          p2Game1CpuCores: 1.06,
          p2Game2CpuCores: 1.16,
          p1Game1GpuPercent: 92.4,
          p1Game2GpuPercent: 0,
          p2Game1GpuPercent: 40.06,
          p2Game2GpuPercent: 40.16,
          completedAt: 1_700_000_020,
        },
      });
      const recent = db.getRecentMatches(10);
      expect(recent[0].p1.cpuCores).toBe(2);
      expect(recent[0].games[1].p1.cpuCores).toBeUndefined();
      expect(recent[0].p2.cpuCores).toBe(1.1);
      expect(recent[0].p1.gpuPercent).toBe(92.4);
      expect(recent[0].games[1].p1.gpuPercent).toBeUndefined();
      expect(recent[0].p2.gpuPercent).toBe(40.1);
      const alphaEntry = db.getAgentLadderProfileEntries(alpha.id, 'gen1ou20261109')[0];
      expect(alphaEntry.gpuMatches).toBe(1);
      expect(alphaEntry.meanGpuPercent).toBeCloseTo(92.4, 5);
    } finally {
      db.close();
    }
  });

  test('getLadderAdminSummaries seeks idx_matches_ladder_completed for 24h counts', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      const plan = db.db.prepare(`
        EXPLAIN QUERY PLAN
        SELECT
          l.id AS ladder_id,
          (
            SELECT COUNT(*)
            FROM matches m
            WHERE m.ladder_id = l.id AND m.completed_at >= ?
          ) AS matches_24h
        FROM ladders l
        WHERE l.status != 'archived'
      `).all(1_699_913_600) as Array<{detail: string}>;
      const details = plan.map(r => r.detail).join('\n');
      expect(details).toContain('SEARCH m USING COVERING INDEX idx_matches_ladder_completed');
    } finally {
      db.close();
    }
  });

  test('wipeVersion deletes an unplayed passed version while unlocking VGC pools', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLadders(undefined, 1_700_000_000);
      db.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['vgc'], 1_700_000_000);
      const ver = db.createSubmission({
        agentId: alpha.id,
        version: '0.1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-0.1.0.tar.zst',
        sha256: 'c'.repeat(64),
        ladderIds: ['gen9championsvgc2026regmc'],
        teamsByLadder: {gen9championsvgc2026regmc: ['t1', 't2']},
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({
        versionId: ver.id,
        smokeStatus: 'passed',
        diagnostics: [{
          ladderId: 'gen9championsvgc2026regmc',
          format: 'gen9championsvgc2026regmc',
          turns: 4,
          endReason: 'normal',
          durationMillis: 500,
          battleLog: '|start\n|win|Alpha\n',
        }],
        now: 1_700_000_010,
      });
      expect(db.getWipeableVersionIds()).toContain(ver.id);
      expect(db.hasActiveLadderTeams('gen9championsvgc2026regmc', alpha.id)).toBe(true);

      const wiped = db.wipeVersion(ver.id, 1_700_000_020);
      expect(wiped.version.id).toBe(ver.id);
      expect(db.getVersionById(ver.id)).toBeUndefined();
      expect(db.getSmokeDiagnosticsForVersion(ver.id)).toEqual([]);
      expect(db.getAllVersionIds()).toEqual([]);
      expect(db.hasActiveLadderTeams('gen9championsvgc2026regmc', alpha.id)).toBe(false);
      expect(db.getTeamsForAgentLadder('gen9championsvgc2026regmc', alpha.id, 'saved')).toEqual([
        't1',
        't2',
      ]);

      // Version label is reusable while sqlite_sequence never reuses the deleted numeric ID.
      const reupload = db.createSubmission({
        agentId: alpha.id,
        version: '0.1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-0.1.0-new.tar.zst',
        sha256: 'd'.repeat(64),
        ladderIds: ['gen9championsvgc2026regmc'],
        teamsByLadder: {gen9championsvgc2026regmc: ['t1', 't2']},
        now: 1_700_000_030,
      });
      expect(reupload.id).toBeGreaterThan(ver.id);
    } finally {
      db.close();
    }
  });

  test('wipeVersion rejects versions with played ladder matches with 409', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      db.setAgentLadders(beta.id, ['rby'], 1_700_000_000);
      const va = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/a.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      const vb = db.createSubmission({
        agentId: beta.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/b.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: va.id, smokeStatus: 'passed', now: 1_700_000_010});
      db.applySubmissionStatus({versionId: vb.id, smokeStatus: 'passed', now: 1_700_000_010});
      db.recordCompletedMatch({
        match: {
          id: 'wipe-guard-1',
          ladderId: 'gen1ou20261109',
          p1VersionId: va.id,
          p2VersionId: vb.id,
          seed: '1,2,3,4',
          category: 'WW',
          game1Outcome: 'W',
          game2Outcome: 'W',
          game1Turns: 10,
          game2Turns: 10,
          game1EndReason: 'normal',
          game2EndReason: 'normal',
          p1Game1PeakRam: 10,
          p1Game2PeakRam: 10,
          p2Game1PeakRam: 10,
          p2Game2PeakRam: 10,
          p1Game1InitMillis: 10,
          p1Game2InitMillis: 10,
          p2Game1InitMillis: 10,
          p2Game2InitMillis: 10,
          p1Game1MeanTurnMillis: 10,
          p1Game2MeanTurnMillis: 10,
          p2Game1MeanTurnMillis: 10,
          p2Game2MeanTurnMillis: 10,
          p1Game1BankSeconds: 100,
          p1Game2BankSeconds: 100,
          p2Game1BankSeconds: 100,
          p2Game2BankSeconds: 100,
          completedAt: 1_700_000_020,
        },
      });
      expect(db.getWipeableVersionIds()).not.toContain(va.id);
      expect(() => db.wipeVersion(va.id, 1_700_000_030)).toThrow(/played ladder matches/);
    } finally {
      db.close();
    }
  });

  test('wipeVersion rejects pending versions or ladder anchors with 409', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      db.setAgentLadders(beta.id, ['rby'], 1_700_000_000);
      const pending = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/a.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      const anchor = db.createSubmission({
        agentId: beta.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/b.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: anchor.id, smokeStatus: 'passed', now: 1_700_000_010});
      db.setLadderAnchor('gen1ou20261109', beta.slug, '1.0', 1_700_000_015);
      expect(db.getWipeableVersionIds()).toEqual([]);
      expect(() => db.wipeVersion(pending.id, 1_700_000_020)).toThrow(/pending diagnostic testing/);
      expect(() => db.wipeVersion(anchor.id, 1_700_000_020)).toThrow(/ladder anchor/);
    } finally {
      db.close();
    }
  });

  test('wipeVersion rejects unplayed versions enrolled on active or settling ladders with 409',
    () => {
      const db = new database.Database(':memory:', {now: 1_700_000_000});
      try {
        db.syncLadders(undefined, 1_700_000_000);
        db.db.prepare("DELETE FROM ladders WHERE id = 'gen9championsvgc2026regmd'").run();
        db.db.prepare(
          "UPDATE ladders SET status = 'upcoming' WHERE id = 'gen9championsvgc2026regmc'"
        ).run();
        db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
        const ladderId = 'gen9championsvgc2026regmc';
        const slugs = ['alpha', 'beta', 'gamma', 'delta'];
        const versions: Record<string, number> = {};
        for (const [i, slug] of slugs.entries()) {
          const agent = db.getAgentBySlug(slug)!;
          db.setAgentLadders(agent.id, ['vgc'], 1_700_000_000);
          const v = db.createSubmission({
            agentId: agent.id,
            version: '1.0',
            package: 'bundle',
            url: `https://example.com/${slug}-1.0.tar.zst`,
            sha256: String(i + 1).repeat(64),
            ladderIds: [ladderId],
            teamsByLadder: {[ladderId]: [`${slug}-t1`, `${slug}-t2`]},
            now: 1_700_000_000,
          });
          db.applySubmissionStatus({versionId: v.id, smokeStatus: 'passed', now: 1_700_000_010});
          versions[slug] = v.id;
        }
        db.setLadderAnchor(ladderId, 'alpha', '1.0', 1_700_000_015);
        db.setLadderStatus(ladderId, 'active', 1_700_000_020);

        expect(db.getWipeableVersionIds()).not.toContain(versions.delta);
        expect(() => db.wipeVersion(versions.delta, 1_700_000_030)).toThrow(
          /live or archived ladder/
        );

        const {oldLadder} = db.rotateLadder({
          oldLadderId: ladderId,
          archivedName: 'VGC Reg M-C',
          now: 1_700_000_040,
        });
        expect(oldLadder.status).toBe('settling');
        expect(db.getWipeableVersionIds()).not.toContain(versions.delta);
        expect(() => db.wipeVersion(versions.delta, 1_700_000_050)).toThrow(
          /live or archived ladder/
        );
      } finally {
        db.close();
      }
    });

  test('wipeVersion allows wiping a staged version targeting an active ladder', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      const staged = db.createSubmission({
        agentId: alpha.id,
        version: '0.1',
        package: 'bundle',
        url: 'https://example.com/a-0.1.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: staged.id, smokeStatus: 'staged', now: 1_700_000_010});
      expect(db.getWipeableVersionIds()).toContain(staged.id);
      db.wipeVersion(staged.id, 1_700_000_020);
      expect(db.getVersionById(staged.id)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('wipeVersion demotes active pools to pending for a concurrent staged upgrade', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLadders(undefined, 1_700_000_000);
      db.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const ladderId = 'gen9championsvgc2026regmc';
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['vgc'], 1_700_000_000);
      const v1 = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: [ladderId],
        teamsByLadder: {[ladderId]: ['t1', 't2']},
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: 1_700_000_010});
      db.refundCooldown(alpha.slug, 1_700_000_020);

      // Submit v1.1 reusing the locked `'active'` pool (no `teamsByLadder` override).
      const v2 = db.createSubmission({
        agentId: alpha.id,
        version: '1.1',
        package: 'bundle',
        url: 'https://example.com/alpha-1.1.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: [ladderId],
        now: 1_700_000_030,
      });
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'staged', now: 1_700_000_040});

      db.wipeVersion(v1.id, 1_700_000_050);
      expect(db.hasActiveLadderTeams(ladderId, alpha.id)).toBe(false);
      expect(db.getTeamsForAgentLadder(ladderId, alpha.id, 'pending')).toEqual(['t1', 't2']);

      db.activateStagedVersion({versionId: v2.id, agentId: alpha.id, now: 1_700_000_060});
      expect(db.hasActiveLadderTeams(ladderId, alpha.id)).toBe(true);
      expect(db.getTeamsForAgentLadder(ladderId, alpha.id, 'active')).toEqual(['t1', 't2']);
    } finally {
      db.close();
    }
  });

  test('wipeVersion demotes active pools to pending for a concurrent pending upgrade', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLadders(undefined, 1_700_000_000);
      db.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const ladderId = 'gen9championsvgc2026regmc';
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders(alpha.id, ['vgc'], 1_700_000_000);
      const v1 = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: [ladderId],
        teamsByLadder: {[ladderId]: ['t1', 't2']},
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: 1_700_000_010});
      db.refundCooldown(alpha.slug, 1_700_000_020);
      const v2 = db.createSubmission({
        agentId: alpha.id,
        version: '1.1',
        package: 'bundle',
        url: 'https://example.com/alpha-1.1.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: [ladderId],
        now: 1_700_000_030,
      });

      db.wipeVersion(v1.id, 1_700_000_040);
      const pending = db.getPendingSubmissions().find(p => p.versionId === v2.id);
      expect(pending?.teamsByLadder[ladderId]).toEqual(['t1', 't2']);
    } finally {
      db.close();
    }
  });

  test('getPendingSubmissions omits teamsByLadder when includeTeams is false', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLadders(undefined, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const ladderId = 'gen9championsvgc2026regmd';
      db.setAgentLadders(alpha.id, ['vgc'], 1_700_000_000);
      const v1 = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/alpha-1.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: [ladderId],
        teamsByLadder: {[ladderId]: ['t1', 't2']},
        now: 1_700_000_000,
      });

      const lite = db.getPendingSubmissions({includeTeams: false}).find(p => p.versionId === v1.id);
      expect(lite?.ladders).toEqual([ladderId]);
      expect(lite?.submittedAt).toBe(1_700_000_000);
      expect(lite?.teamsByLadder).toEqual({});
    } finally {
      db.close();
    }
  });

  test('recordCompletedMatch rejects a wiped versionId with 409', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      db.syncLaddersFromYaml(sampleLadders, 1_700_000_000);
      db.syncProjectsFromYaml(sampleProjects, undefined, 1_700_000_000);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders(alpha.id, ['rby'], 1_700_000_000);
      db.setAgentLadders(beta.id, ['rby'], 1_700_000_000);
      const va = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/a.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      const vb = db.createSubmission({
        agentId: beta.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/b.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: 1_700_000_000,
      });
      db.applySubmissionStatus({versionId: va.id, smokeStatus: 'staged', now: 1_700_000_010});
      db.applySubmissionStatus({versionId: vb.id, smokeStatus: 'passed', now: 1_700_000_010});
      db.wipeVersion(va.id, 1_700_000_020);

      let caught: {status?: number} | undefined;
      try {
        db.recordCompletedMatch({
          match: {
            id: 'wiped-match-1',
            ladderId: 'gen1ou20261109',
            p1VersionId: va.id,
            p2VersionId: vb.id,
            seed: '1,2,3,4',
            category: 'WW',
            game1Outcome: 'W',
            game2Outcome: 'W',
            game1Turns: 8,
            game2Turns: 8,
            game1EndReason: 'normal',
            game2EndReason: 'normal',
            p1Game1PeakRam: 10,
            p1Game2PeakRam: 10,
            p2Game1PeakRam: 10,
            p2Game2PeakRam: 10,
            p1Game1InitMillis: 10,
            p1Game2InitMillis: 10,
            p2Game1InitMillis: 10,
            p2Game2InitMillis: 10,
            p1Game1MeanTurnMillis: 10,
            p1Game2MeanTurnMillis: 10,
            p2Game1MeanTurnMillis: 10,
            p2Game2MeanTurnMillis: 10,
            p1Game1BankSeconds: 100,
            p1Game2BankSeconds: 100,
            p2Game1BankSeconds: 100,
            p2Game2BankSeconds: 100,
            completedAt: 1_700_000_030,
          },
        });
      } catch (err) {
        caught = err as {status?: number};
      }
      expect(caught?.status).toBe(409);
    } finally {
      db.close();
    }
  });

  test('applySubmissionStatus rejects a wiped versionId with 409', () => {
    const db = new database.Database(':memory:', {now: 1_700_000_000});
    try {
      let caught: {status?: number} | undefined;
      try {
        db.applySubmissionStatus({
          versionId: 99999,
          smokeStatus: 'quarantined',
          now: 1_700_000_010,
        });
      } catch (err) {
        caught = err as {status?: number};
      }
      expect(caught?.status).toBe(409);
    } finally {
      db.close();
    }
  });
});

describe('diagnostic version pruning', () => {
  const sampleProjects = `
- name: Alpha
  arena:
    owners:
      dev1: '1001'
`;

  function makeDiag(opts: {
    ladderId?: string;
    tournamentId?: string;
    battleLog?: string;
    p1Stderr?: string;
    p2Stderr?: string;
  }): database.SmokeDiagnosticInput {
    return {
      ladderId: opts.ladderId,
      tournamentId: opts.tournamentId,
      format: opts.tournamentId ? 'gen9ou' : 'gen1ou',
      turns: 5,
      endReason: 'crash',
      durationMillis: 1200,
      battleLog: opts.battleLog ?? '|turn|1\n',
      p1Stderr: opts.p1Stderr,
      p2Stderr: opts.p2Stderr,
      infoStatus: 'full',
    };
  }

  function setupDb(now = 1_760_000_000) {
    const db = new database.Database(':memory:', {now});
    db.syncLadders(undefined, now);
    db.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
    db.syncProjectsFromYaml(sampleProjects, undefined, now);
    db.setAgentLadders('alpha', ['rby'], now);
    db.setUnlimitedSmokeTests('alpha', true, now);
    const alpha = db.getAgentBySlug('alpha')!;
    return {db, alpha, now};
  }

  test('prunes failed ladder versions beyond retention cap with cascading diagnostics', () => {
    const {db, alpha, now} = setupDb();
    try {
      const ids: number[] = [];
      for (let i = 1; i <= database.MAX_RETAINED_FAILED_VERSIONS + 2; i++) {
        const v = db.createSubmission({
          agentId: alpha.id,
          version: `0.0.${i}`,
          package: 'bundle',
          url: `https://example.com/v${i}.tar.zst`,
          sha256: 'a'.repeat(64),
          ladderIds: ['gen1ou20261109'],
          now: now + i * 60,
        });
        db.applySubmissionStatus({
          versionId: v.id,
          smokeStatus: 'failed',
          smokeError: `crash ${i}`,
          diagnostics: [makeDiag({ladderId: 'gen1ou20261109', p1Stderr: `err ${i}`})],
          now: now + i * 60 + 10,
        });
        ids.push(v.id);
      }

      const remaining = db.getVersionsForAgent(alpha.id);
      expect(remaining.map(v => v.id)).toEqual(
        ids.slice(-database.MAX_RETAINED_FAILED_VERSIONS).reverse()
      );
      expect(db.getSmokeDiagnosticsForVersion(ids[0])).toEqual([]);
      expect(db.getSmokeDiagnosticsForVersion(ids[1])).toEqual([]);
      expect(db.getSmokeDiagnosticsForVersion(ids[ids.length - 1])).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test('prunes discarded staged ladder versions beyond retention cap', () => {
    const {db, alpha, now} = setupDb();
    try {
      const ids: number[] = [];
      for (let i = 1; i <= database.MAX_RETAINED_FAILED_VERSIONS + 2; i++) {
        const v = db.createSubmission({
          agentId: alpha.id,
          version: `0.1.${i}`,
          package: 'bundle',
          url: `https://example.com/s${i}.tar.zst`,
          sha256: 'b'.repeat(64),
          ladderIds: ['gen1ou20261109'],
          now: now + i * 60,
        });
        db.applySubmissionStatus({
          versionId: v.id,
          smokeStatus: 'staged',
          diagnostics: [makeDiag({ladderId: 'gen1ou20261109'})],
          now: now + i * 60 + 10,
        });
        db.discardStagedVersion({versionId: v.id, agentId: alpha.id});
        ids.push(v.id);
      }

      const remaining = db.getVersionsForAgent(alpha.id);
      expect(remaining.map(v => v.id)).toEqual(
        ids.slice(-database.MAX_RETAINED_FAILED_VERSIONS).reverse()
      );
      expect(db.getSmokeDiagnosticsForVersion(ids[0])).toEqual([]);
      expect(db.getSmokeDiagnosticsForVersion(ids[1])).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('preserves passed versions when pruning old failed ladder attempts', () => {
    const {db, alpha, now} = setupDb();
    try {
      const passed = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://example.com/1.0.0.tar.zst',
        sha256: 'c'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: now + 10,
      });
      db.applySubmissionStatus({
        versionId: passed.id,
        smokeStatus: 'passed',
        diagnostics: [makeDiag({ladderId: 'gen1ou20261109', battleLog: '|turn|9\n'})],
        now: now + 20,
      });
      db.refundCooldown('alpha', now + 30);

      for (let i = 1; i <= database.MAX_RETAINED_FAILED_VERSIONS + 2; i++) {
        const v = db.createSubmission({
          agentId: alpha.id,
          version: `1.1.${i}`,
          package: 'bundle',
          url: `https://example.com/f${i}.tar.zst`,
          sha256: 'd'.repeat(64),
          ladderIds: ['gen1ou20261109'],
          now: now + 100 + i * 60,
        });
        db.applySubmissionStatus({
          versionId: v.id,
          smokeStatus: 'failed',
          smokeError: 'oom',
          diagnostics: [makeDiag({ladderId: 'gen1ou20261109'})],
          now: now + 100 + i * 60 + 10,
        });
      }

      expect(db.getVersionById(passed.id)?.smokeStatus).toBe('passed');
      expect(db.getSmokeDiagnosticsForVersion(passed.id)).toHaveLength(1);
      const failed = db.getVersionsForAgent(alpha.id).filter(v => v.smokeStatus === 'failed');
      expect(failed).toHaveLength(database.MAX_RETAINED_FAILED_VERSIONS);
    } finally {
      db.close();
    }
  });

  test('prunes failed tournament attempts independently of failed ladder attempts', () => {
    const {db, alpha, now} = setupDb();
    try {
      db.upsertTournament({
        id: 't-prune-1',
        name: 'Tournament #1',
        format: 'gen9ou',
        version: '0.11.0',
        gamesPerMatchup: 2,
        parallelTables: 2,
        hardware: 'test',
        status: 'scheduled',
        startsAt: now + 7 * 86_400,
      });

      const ladderIds: number[] = [];
      for (let i = 1; i <= database.MAX_FAILED_SMOKE_TESTS; i++) {
        const v = db.createSubmission({
          agentId: alpha.id,
          version: `1.0.${i}`,
          package: 'bundle',
          url: `https://example.com/l${i}.tar.zst`,
          sha256: 'a'.repeat(64),
          ladderIds: ['gen1ou20261109'],
          now: now + i * 60,
        });
        db.applySubmissionStatus({
          versionId: v.id,
          smokeStatus: 'failed',
          smokeError: 'ladder fail',
          now: now + i * 60 + 10,
        });
        ladderIds.push(v.id);
      }

      const tourneyIds: number[] = [];
      for (let i = 1; i <= database.MAX_RETAINED_FAILED_VERSIONS + 2; i++) {
        const v = db.createSubmission({
          agentId: alpha.id,
          version: `2.0.${i}`,
          package: 'oci',
          url: `ghcr.io/pkmn/alpha:t${i}`,
          sha256: 'b'.repeat(64),
          ladderIds: [],
          tournamentIds: ['t-prune-1'],
          now: now + 1_000 + i * 60,
        });
        db.applySubmissionStatus({
          versionId: v.id,
          smokeStatus: 'failed',
          smokeError: 'tourney fail',
          now: now + 1_000 + i * 60 + 10,
        });
        tourneyIds.push(v.id);
      }

      const versions = db.getVersionsForAgent(alpha.id);
      expect(versions.filter(v => v.ladders.length > 0).map(v => v.id)).toEqual(
        [...ladderIds].reverse()
      );
      expect(versions.filter(v => v.tournaments.length > 0).map(v => v.id)).toEqual(
        tourneyIds.slice(-database.MAX_RETAINED_FAILED_VERSIONS).reverse()
      );

      db.setUnlimitedSmokeTests('alpha', false, now + 2_000);
      const ladderStatus = db.computeAgentSubmissionStatus(alpha.id, now + 2_010);
      expect(ladderStatus.canSubmit).toBe(false);
      expect(ladderStatus.reason).toContain('Failed diagnostic test limit reached');
    } finally {
      db.close();
    }
  });

  test('retains newly discarded older tournament version when newer failures fill cap', () => {
    const {db, alpha, now} = setupDb();
    try {
      for (const id of ['t-old', 't-new']) {
        db.upsertTournament({
          id,
          name: `Tournament ${id}`,
          format: 'gen9ou',
          version: '0.11.0',
          gamesPerMatchup: 2,
          parallelTables: 2,
          hardware: 'test',
          status: 'scheduled',
          startsAt: now + 7 * 86_400,
        });
      }

      const olderStaged = db.createSubmission({
        agentId: alpha.id,
        version: '0.9.0',
        package: 'oci',
        url: 'ghcr.io/pkmn/alpha:old',
        sha256: 'a'.repeat(64),
        ladderIds: [],
        tournamentIds: ['t-old'],
        now: now + 10,
      });
      db.applySubmissionStatus({
        versionId: olderStaged.id,
        smokeStatus: 'staged',
        diagnostics: [makeDiag({tournamentId: 't-old'})],
        now: now + 20,
      });

      const newerFailedIds: number[] = [];
      for (let i = 1; i <= database.MAX_RETAINED_FAILED_VERSIONS; i++) {
        const v = db.createSubmission({
          agentId: alpha.id,
          version: `1.0.${i}`,
          package: 'oci',
          url: `ghcr.io/pkmn/alpha:new${i}`,
          sha256: 'b'.repeat(64),
          ladderIds: [],
          tournamentIds: ['t-new'],
          now: now + 100 + i * 60,
        });
        db.applySubmissionStatus({
          versionId: v.id,
          smokeStatus: 'failed',
          smokeError: 'crash',
          now: now + 100 + i * 60 + 10,
        });
        newerFailedIds.push(v.id);
      }

      const discarded = db.discardStagedVersion({versionId: olderStaged.id, agentId: alpha.id});
      expect(discarded.id).toBe(olderStaged.id);
      expect(discarded.smokeStatus).toBe('discarded');

      const remainingIds = db.getVersionsForAgent(alpha.id).map(v => v.id);
      expect(remainingIds).toHaveLength(database.MAX_RETAINED_FAILED_VERSIONS);
      expect(remainingIds).toContain(olderStaged.id);
      expect(remainingIds).not.toContain(newerFailedIds[0]);
      expect(remainingIds).toContain(newerFailedIds[newerFailedIds.length - 1]);
    } finally {
      db.close();
    }
  });

  test('getVersionsForAgent smoke diagnostic summaries detect empty vs non-empty logs', () => {
    const {db, alpha, now} = setupDb();
    try {
      const v = db.createSubmission({
        agentId: alpha.id,
        version: '0.5.0',
        package: 'bundle',
        url: 'https://example.com/0.5.0.tar.zst',
        sha256: 'e'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: now + 10,
      });
      db.applySubmissionStatus({
        versionId: v.id,
        smokeStatus: 'staged',
        diagnostics: [
          makeDiag({ladderId: 'gen1ou20261109', battleLog: '', p1Stderr: undefined, p2Stderr: ''}),
          makeDiag({
            ladderId: 'gen1ou20261109',
            battleLog: '|turn|1\n',
            p1Stderr: 'p1 warn',
            p2Stderr: undefined,
          }),
        ],
        now: now + 20,
      });

      const summaries = db.getVersionsForAgent(alpha.id).find(h => h.id === v.id)!.diagnostics!;
      expect(summaries).toHaveLength(2);
      expect(summaries[0]).toMatchObject({
        hasLog: false,
        hasStderr: false,
      });
      expect(summaries[1]).toMatchObject({
        hasLog: true,
        hasStderr: true,
      });
    } finally {
      db.close();
    }
  });
});

describe('saved pool team wiping', () => {
  const VGC_ID = 'gen9championsvgc2026regmc';
  const sampleProjects = `
- name: Alpha
  arena:
    owners:
      dev1: '1001'
- name: Beta
  arena:
    owners:
      dev2: '1002'
`;

  function setupPoolDb(now = 1_760_000_000) {
    const db = new database.Database(':memory:', {now});
    db.syncLadders(undefined, now);
    db.db.prepare("DELETE FROM ladders WHERE id = 'gen9championsvgc2026regmd'").run();
    db.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
    db.syncProjectsFromYaml(sampleProjects, undefined, now);
    db.setAgentLadders('alpha', ['vgc'], now);
    db.setAgentLadders('beta', ['vgc'], now);
    const alpha = db.getAgentBySlug('alpha')!;
    const beta = db.getAgentBySlug('beta')!;
    return {db, alpha, beta, now};
  }

  function sampleTeams(prefix: string, count = 20): string[] {
    return Array.from({length: count}, (_, i) => `${prefix}Team${i + 1}|`);
  }

  test('wipes saved teams on an upcoming pools ladder without touching other projects', () => {
    const {db, alpha, beta, now} = setupPoolDb();
    try {
      db.replaceSavedTeams(VGC_ID, alpha.id, sampleTeams('A', 20), now);
      db.replaceSavedTeams(VGC_ID, beta.id, sampleTeams('B', 20), now);
      expect(db.getWipeableSavedPools().get(alpha.id)?.has(VGC_ID)).toBe(true);

      const res = db.wipeSavedTeams('alpha', VGC_ID);
      expect(res).toEqual({
        agentId: alpha.id,
        agentSlug: 'alpha',
        ladderId: VGC_ID,
        ladderName: 'Reg M-C',
        wipedCount: 20,
      });
      expect(db.getTeamsForAgentLadder(VGC_ID, alpha.id, 'saved')).toEqual([]);
      expect(db.getWipeableSavedPools().get(alpha.id)).toBeUndefined();
      expect(db.getTeamsForAgentLadder(VGC_ID, beta.id, 'saved')).toHaveLength(20);
    } finally {
      db.close();
    }
  });

  test('allows wiping saved teams after discarding a staged version on an upcoming ladder', () => {
    const {db, alpha, now} = setupPoolDb();
    try {
      const v = db.createSubmission({
        agentId: alpha.id,
        version: '0.1.0',
        package: 'bundle',
        url: 'https://example.com/a-0.1.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: [VGC_ID],
        teamsByLadder: {[VGC_ID]: sampleTeams('A', 20)},
        now,
      });
      db.applySubmissionStatus({versionId: v.id, smokeStatus: 'staged', now: now + 10});
      expect(db.getWipeableSavedPools().get(alpha.id)).toBeUndefined();

      db.discardStagedVersion({versionId: v.id, agentId: alpha.id});
      expect(db.getTeamsForAgentLadder(VGC_ID, alpha.id, 'saved')).toHaveLength(20);
      expect(db.getWipeableSavedPools().get(alpha.id)?.has(VGC_ID)).toBe(true);

      const res = db.wipeSavedTeams('alpha', VGC_ID);
      expect(res.wipedCount).toBe(20);
      expect(db.getTeamsForAgentLadder(VGC_ID, alpha.id)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('rejects wiping saved teams on non-upcoming pools ladders', () => {
    for (const status of ['active', 'settling', 'archived'] as const) {
      const {db, alpha, now} = setupPoolDb();
      try {
        db.replaceSavedTeams(VGC_ID, alpha.id, sampleTeams('A', 5), now);
        db.db.prepare('UPDATE ladders SET status = ? WHERE id = ?').run(status, VGC_ID);
        expect(db.getWipeableSavedPools().get(alpha.id)).toBeUndefined();

        let caught: {status?: number} | undefined;
        try {
          db.wipeSavedTeams('alpha', VGC_ID);
        } catch (err) {
          caught = err as {status?: number};
        }
        expect(caught?.status).toBe(409);
        expect(db.getTeamsForAgentLadder(VGC_ID, alpha.id, 'saved')).toHaveLength(5);
      } finally {
        db.close();
      }
    }
  });

  test('rejects wiping saved teams while a pending submission targets the ladder', () => {
    const {db, alpha, now} = setupPoolDb();
    try {
      db.createSubmission({
        agentId: alpha.id,
        version: '0.1.0',
        package: 'bundle',
        url: 'https://example.com/a-0.1.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: [VGC_ID],
        teamsByLadder: {[VGC_ID]: sampleTeams('A', 20)},
        now,
      });
      expect(db.getWipeableSavedPools().get(alpha.id)).toBeUndefined();

      let caught: {status?: number} | undefined;
      try {
        db.wipeSavedTeams('alpha', VGC_ID);
      } catch (err) {
        caught = err as {status?: number};
      }
      expect(caught?.status).toBe(409);
      expect(db.getTeamsForAgentLadder(VGC_ID, alpha.id, 'pending')).toHaveLength(20);
    } finally {
      db.close();
    }
  });

  test('rejects wiping active pool teams until the unplayed version is wiped first', () => {
    const {db, alpha, now} = setupPoolDb();
    try {
      const v = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://example.com/a-1.0.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: [VGC_ID],
        teamsByLadder: {[VGC_ID]: sampleTeams('A', 20)},
        now,
      });
      db.applySubmissionStatus({versionId: v.id, smokeStatus: 'passed', now: now + 10});
      expect(db.getWipeableSavedPools().get(alpha.id)).toBeUndefined();

      let caught: {status?: number} | undefined;
      try {
        db.wipeSavedTeams('alpha', VGC_ID);
      } catch (err) {
        caught = err as {status?: number};
      }
      expect(caught?.status).toBe(409);
      expect(db.getTeamsForAgentLadder(VGC_ID, alpha.id, 'active')).toHaveLength(20);

      db.wipeVersion(v.id, now + 20);
      expect(db.getWipeableSavedPools().get(alpha.id)?.has(VGC_ID)).toBe(true);
      expect(db.wipeSavedTeams('alpha', VGC_ID).wipedCount).toBe(20);
      expect(db.getTeamsForAgentLadder(VGC_ID, alpha.id)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('rejects wiping saved teams when an unplayed version is enrolled on the ladder', () => {
    const {db, alpha, now} = setupPoolDb();
    try {
      const v = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://example.com/a-1.0.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: [VGC_ID],
        teamsByLadder: {[VGC_ID]: sampleTeams('A', 20)},
        now,
      });
      db.applySubmissionStatus({versionId: v.id, smokeStatus: 'passed', now: now + 10});
      db.db.prepare(
        "UPDATE agent_ladder_teams SET status = 'saved' WHERE agent_id = ? AND ladder_id = ?"
      ).run(alpha.id, VGC_ID);
      expect(db.getWipeableSavedPools().get(alpha.id)).toBeUndefined();

      let caught: {status?: number} | undefined;
      try {
        db.wipeSavedTeams('alpha', VGC_ID);
      } catch (err) {
        caught = err as {status?: number};
      }
      expect(caught?.status).toBe(409);
    } finally {
      db.close();
    }
  });

  test('rejects wiping saved teams for unknown targets, non-pools ladders, or empty pools', () => {
    const {db} = setupPoolDb();
    try {
      const expectStatus = (fn: () => void, expected: number) => {
        let caught: {status?: number} | undefined;
        try {
          fn();
        } catch (err) {
          caught = err as {status?: number};
        }
        expect(caught?.status).toBe(expected);
      };

      expectStatus(() => db.wipeSavedTeams('missing', VGC_ID), 404);
      expectStatus(() => db.wipeSavedTeams('alpha', 'missing-ladder'), 404);
      expectStatus(() => db.wipeSavedTeams('alpha', 'gen1ou20261109'), 400);
      expectStatus(() => db.wipeSavedTeams('alpha', VGC_ID), 404);
    } finally {
      db.close();
    }
  });
});

describe('getSubmissionAdminSummary', () => {
  const setupSummaryDb = (baseNow = 1_760_100_000) => {
    const db = new database.Database(':memory:', {now: baseNow});
    db.syncLaddersFromYaml(`
- name: RBY
  format: gen1ou
  id: gen1ou20261109
  team: harvested
  status: upcoming
- name: ADV
  format: gen3ou
  id: gen3ou20261109
  team: harvested
  status: upcoming
`, baseNow);
    db.syncProjectsFromYaml(`
- name: Alpha
  active: 2026
  arena:
    owners:
      alice: alice.10001
- name: Beta
  active: 2026
  arena:
    owners:
      bob: bob.10002
- name: Gamma
  active: 2026
  arena:
    owners:
      carol: carol.10003
`, undefined, baseNow);
    db.setAgentLadders('alpha', ['rby', 'adv'], baseNow);
    db.setAgentLadders('beta', ['rby', 'adv'], baseNow);
    db.setAgentLadders('gamma', ['rby'], baseNow);
    return {
      db,
      now: baseNow,
      alpha: db.getAgentBySlug('alpha')!,
      beta: db.getAgentBySlug('beta')!,
      gamma: db.getAgentBySlug('gamma')!,
    };
  };

  const makeDiag = (ladderId: string, format: string): database.SmokeDiagnosticInput => ({
    ladderId,
    format,
    turns: 4,
    endReason: 'win',
    durationMillis: 1200,
    battleLog: '|turn|1\n|win|Agent',
    infoStatus: 'full',
  });

  test('returns zero counts on an empty database', () => {
    const {db, now} = setupSummaryDb();
    try {
      expect(db.getSubmissionAdminSummary(now)).toEqual({
        submitted24h: 0,
        smokeRuns24h: 0,
        smokePassed24h: 0,
        smokeFailed24h: 0,
        smokeDiscarded24h: 0,
        activated24h: 0,
        diagnosticGames24h: 0,
        pendingCount: 0,
        stagedCount: 0,
        totalActivated: 0,
        recentRuns: [],
        recentActivated: [],
      });
    } finally {
      db.close();
    }
  });

  test('summarizes rolling 24h submission activity across statuses', () => {
    const {db, now, alpha, beta, gamma} = setupSummaryDb();
    try {
      // Older (>24h) activated submission: counts only toward totalActivated.
      const oldPassed = db.createSubmission({
        agentId: alpha.id,
        version: '0.9.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/alpha-0.9.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: now - 48 * 3600,
      });
      db.applySubmissionStatus({
        versionId: oldPassed.id,
        smokeStatus: 'passed',
        diagnostics: [makeDiag('gen1ou20261109', 'gen1ou')],
        now: now - 48 * 3600 + 30,
      });
      db.refundCooldown('alpha', now - 24 * 3600);

      // Queued >24h ago but smoke-tested within 24h (staged): counts in smokeRuns24h + stagedCount.
      const delayedStaged = db.createSubmission({
        agentId: beta.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/beta-1.0.0.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: now - 30 * 3600,
      });
      db.applySubmissionStatus({
        versionId: delayedStaged.id,
        smokeStatus: 'staged',
        diagnostics: [makeDiag('gen1ou20261109', 'gen1ou')],
        now: now - 3600,
      });

      // Recent unpack failure without diagnostic rows: counts in submitted24h + smokeFailed24h.
      const unpackFail = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0-rc1',
        package: 'bundle',
        url: 'https://github.com/pkmn/alpha-1.0.0-rc1.tar.zst',
        sha256: 'c'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: now - 4 * 3600,
      });
      db.applySubmissionStatus({
        versionId: unpackFail.id,
        smokeStatus: 'failed',
        smokeError: 'Checksum mismatch',
        now: now - 4 * 3600 + 20,
      });

      // Recent multi-format run that passed then was discarded by owner.
      const discarded = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0-rc2',
        package: 'bundle',
        url: 'https://github.com/pkmn/alpha-1.0.0-rc2.tar.zst',
        sha256: 'd'.repeat(64),
        ladderIds: ['gen1ou20261109', 'gen3ou20261109'],
        now: now - 3 * 3600,
      });
      db.applySubmissionStatus({
        versionId: discarded.id,
        smokeStatus: 'staged',
        diagnostics: [
          makeDiag('gen1ou20261109', 'gen1ou'),
          makeDiag('gen3ou20261109', 'gen3ou'),
        ],
        now: now - 3 * 3600 + 25,
      });
      db.discardStagedVersion({versionId: discarded.id, agentId: alpha.id});

      // Recent submission that passed smoke test then activated.
      const activated = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/alpha-1.0.0.tar.zst',
        sha256: 'e'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: now - 2 * 3600,
      });
      db.applySubmissionStatus({
        versionId: activated.id,
        smokeStatus: 'staged',
        diagnostics: [makeDiag('gen1ou20261109', 'gen1ou')],
        now: now - 2 * 3600 + 30,
      });
      db.activateStagedVersion({versionId: activated.id, agentId: alpha.id, now: now - 3600});

      // Recent pending submission awaiting smoke testing.
      db.createSubmission({
        agentId: gamma.id,
        version: '0.1.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/gamma-0.1.0.tar.zst',
        sha256: 'f'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: now - 600,
      });

      expect(db.getSubmissionAdminSummary(now)).toEqual({
        submitted24h: 4,
        smokeRuns24h: 4,
        smokePassed24h: 3,
        smokeFailed24h: 1,
        smokeDiscarded24h: 1,
        activated24h: 1,
        diagnosticGames24h: 4,
        pendingCount: 1,
        stagedCount: 1,
        totalActivated: 2,
        recentRuns: [
          {agentName: 'Beta', version: '1.0.0', smokeStatus: 'staged'},
          {agentName: 'Alpha', version: '1.0.0', smokeStatus: 'passed'},
          {agentName: 'Alpha', version: '1.0.0-rc2', smokeStatus: 'discarded'},
          {agentName: 'Alpha', version: '1.0.0-rc1', smokeStatus: 'failed'},
        ],
        recentActivated: [
          {agentName: 'Alpha', version: '1.0.0'},
        ],
      });
    } finally {
      db.close();
    }
  });

  test('counts recent activations separately from older smoke runs', () => {
    const {db, now, alpha} = setupSummaryDb();
    try {
      const stagedOld = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/alpha-1.0.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: now - 30 * 3600,
      });
      db.applySubmissionStatus({
        versionId: stagedOld.id,
        smokeStatus: 'staged',
        diagnostics: [makeDiag('gen1ou20261109', 'gen1ou')],
        now: now - 29 * 3600,
      });
      db.activateStagedVersion({versionId: stagedOld.id, agentId: alpha.id, now: now - 1800});

      expect(db.getSubmissionAdminSummary(now)).toEqual({
        submitted24h: 0,
        smokeRuns24h: 0,
        smokePassed24h: 0,
        smokeFailed24h: 0,
        smokeDiscarded24h: 0,
        activated24h: 1,
        diagnosticGames24h: 0,
        pendingCount: 0,
        stagedCount: 0,
        totalActivated: 1,
        recentRuns: [],
        recentActivated: [
          {agentName: 'Alpha', version: '1.0.0'},
        ],
      });
    } finally {
      db.close();
    }
  });

  test('excludes manually quarantined pending versions from 24h smoke run totals', () => {
    const {db, now, alpha} = setupSummaryDb();
    try {
      const v = db.createSubmission({
        agentId: alpha.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/alpha-1.0.0.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: now - 600,
      });
      db.applySubmissionStatus({
        versionId: v.id,
        smokeStatus: 'quarantined',
        smokeError: 'Blocked before smoke test',
        now: now - 300,
      });

      const summary = db.getSubmissionAdminSummary(now);
      expect(summary.submitted24h).toBe(1);
      expect(summary.smokeRuns24h).toBe(0);
      expect(summary.smokePassed24h).toBe(0);
      expect(summary.smokeFailed24h).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe('ranked gate and Top-K reign invariants', () => {
  function createRankedField(count: number, now = 1_760_000_000) {
    const db = new database.Database(':memory:');
    db.syncLaddersFromYaml(`
- name: RAND
  format: gen9randombattle
  version: '0.11.0'
  id: gen9randombattle
  team: random
  status: upcoming
  discord: '999000111'
`, now);
    const yamlLines: string[] = [];
    for (let i = 0; i < count; i++) {
      const name = `Agent${String(i + 1).padStart(2, '0')}`;
      yamlLines.push(
        `- name: ${name}`,
        '  active: 2026',
        '  arena:',
        '    owners:',
        `      dev${i + 1}: dev${i + 1}.${i + 1}`
      );
    }
    db.syncProjectsFromYaml(yamlLines.join('\n'), undefined, now);
    const versionIds: number[] = [];
    for (let i = 0; i < count; i++) {
      const slug = `agent${String(i + 1).padStart(2, '0')}`;
      db.setAgentLadders(slug, database.ALL_SLOTS, now);
      const ag = db.getAgentBySlug(slug)!;
      const dev = db.db.prepare('SELECT id FROM developers WHERE agent_id = ?').get(ag.id) as {
        id: number;
      };
      db.db.prepare('UPDATE developers SET discord_id = ? WHERE id = ?')
        .run(`100000000${i + 1}`, dev.id);
      const sub = db.createSubmission({
        agentId: ag.id,
        version: '1.0.0',
        package: 'bundle',
        url: `https://github.com/pkmn/${slug}.tar.zst`,
        sha256: (i + 1).toString(16).padStart(2, '0').repeat(32),
        ladderIds: ['gen9randombattle'],
        now: now + 10 + i,
      });
      db.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: now + 20 + i});
      versionIds.push(sub.id);
    }
    db.setLadderAnchor('gen9randombattle', 'agent01', '1.0.0', now + 50);
    db.setLadderStatus('gen9randombattle', 'active', now + 60);
    return {db, versionIds, now};
  }

  function recordPair(
    db: database.Database,
    id: string,
    p1: number,
    p2: number,
    cat: 'WW' | 'WL' | 'LL',
    completedAt: number
  ) {
    db.recordCompletedMatch({
      match: {
        id,
        ladderId: 'gen9randombattle',
        p1VersionId: p1,
        p2VersionId: p2,
        seed: '1,2,3,4',
        game1Outcome: cat === 'LL' ? 'L' : 'W',
        game2Outcome: cat === 'WW' ? 'W' : 'L',
        category: cat,
        game1Turns: 12,
        game2Turns: 12,
        game1EndReason: 'normal',
        game2EndReason: 'normal',
        p1Game1PeakRam: 128,
        p1Game2PeakRam: 128,
        p2Game1PeakRam: 128,
        p2Game2PeakRam: 128,
        p1Game1BankSeconds: 120,
        p1Game2BankSeconds: 120,
        p2Game1BankSeconds: 120,
        p2Game2BankSeconds: 120,
        p1Game1MeanTurnMillis: 100,
        p1Game2MeanTurnMillis: 100,
        p2Game1MeanTurnMillis: 100,
        p2Game2MeanTurnMillis: 100,
        completedAt,
      },
    });
  }

  test('withholds official rank below 20 matches', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      let seq = 1;
      for (let k = 0; k < 19; k++) {
        recordPair(db, `m-${seq++}`, versionIds[0], versionIds[1], 'WL', now + 100 + seq * 60);
      }
      const entries = db.getLeaderboardEntries('gen9randombattle');
      expect(entries.every(e => e.rankCurrent === undefined)).toBe(true);
    } finally {
      db.close();
    }
  });

  function playUntilRanked(
    db: database.Database,
    versionIds: readonly number[],
    now: number
  ) {
    let seq = 1;
    let rankedAtStep: number | undefined;
    for (let k = 0; k < 80; k++) {
      const cat = k % 3 === 0 ? 'LL' : 'WW';
      const ts = now + 100 + seq * 120;
      recordPair(db, `np-${seq++}`, versionIds[0], versionIds[1], cat, ts);
      const cur = db.getLeaderboardEntries('gen9randombattle');
      if (cur.every(e => e.rankCurrent !== undefined)) {
        if (rankedAtStep === undefined) {
          rankedAtStep = seq;
        } else {
          break;
        }
      }
    }
    const entries = db.getLeaderboardEntries('gen9randombattle');
    return {
      leader: entries.find(e => e.rankCurrent === 1)!,
      runnerUp: entries.find(e => e.rankCurrent === 2)!,
    };
  }

  test('withholds official rank above SE 30', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      for (let k = 1; k <= 20; k++) {
        recordPair(db, `m-${k}`, versionIds[0], versionIds[1], 'WL', now + 100 + k * 60);
      }
      const entries = db.getLeaderboardEntries('gen9randombattle');
      expect(entries[0].matches).toBe(20);
      expect(entries[0].se).toBeGreaterThan(database.RANKED_MAX_SE);
      expect(entries.every(e => e.rankCurrent === undefined)).toBe(true);
    } finally {
      db.close();
    }
  });

  test('withholds peaks above SE 30', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      for (let k = 1; k <= 20; k++) {
        recordPair(db, `m-${k}`, versionIds[0], versionIds[1], 'WL', now + 100 + k * 60);
      }
      const raw = db.db.prepare(
        'SELECT best_rank, max_elo, max_gxe FROM ladder_entries WHERE version_id = ?'
      ).get(versionIds[0]) as {
        best_rank: number | null;
        max_elo: number | null;
        max_gxe: number | null;
      };
      expect(raw.best_rank).toBeNull();
      expect(raw.max_elo).toBeNull();
      expect(raw.max_gxe).toBeNull();
    } finally {
      db.close();
    }
  });

  test('withholds Top-1 reign above SE 30', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      for (let k = 1; k <= 20; k++) {
        recordPair(db, `m-${k}`, versionIds[0], versionIds[1], 'WL', now + 100 + k * 60);
      }
      const raw = db.db.prepare(
        'SELECT top1_entered_at, top1_total_seconds FROM ladder_entries WHERE version_id = ?'
      ).get(versionIds[0]) as {
        top1_entered_at: number | null;
        top1_total_seconds: number;
      };
      expect(raw.top1_entered_at).toBeNull();
      expect(raw.top1_total_seconds).toBe(0);
    } finally {
      db.close();
    }
  });

  test('withholds Discord #1 crown above SE 30', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      for (let k = 1; k <= 20; k++) {
        recordPair(db, `m-${k}`, versionIds[0], versionIds[1], 'WL', now + 100 + k * 60);
      }
      expect(db.getArenaLadderRoleTargets()[0].discordIds).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('accrues peaks once ranked (SE <= 30)', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      const {leader, runnerUp} = playUntilRanked(db, versionIds, now);
      expect(leader).toBeDefined();
      expect(runnerUp).toBeDefined();
      expect(leader.rankedAt).toBeDefined();
      expect(leader.se).toBeLessThanOrEqual(database.RANKED_MAX_SE);

      const entryRaw = db.db.prepare(
        'SELECT best_rank, max_elo, max_gxe FROM ladder_entries WHERE version_id = ?'
      ).get(leader.versionId) as {
        best_rank: number | null;
        max_elo: number | null;
        max_gxe: number | null;
      };
      expect(entryRaw.best_rank).toBe(1);
      expect(entryRaw.max_elo).not.toBeNull();
      expect(entryRaw.max_gxe).not.toBeNull();

      const fam = db.getAgentLadderStats('gen9randombattle', leader.agentId)!;
      expect(fam.bestRank).toBe(1);
      expect(fam.maxElo).toBeDefined();
    } finally {
      db.close();
    }
  });

  test('accrues Top-1 reign once ranked (SE <= 30)', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      const {leader} = playUntilRanked(db, versionIds, now);
      expect(leader.rankedAt).toBeDefined();
      const entryRaw = db.db.prepare(
        'SELECT top1_entered_at, top1_total_seconds FROM ladder_entries WHERE version_id = ?'
      ).get(leader.versionId) as {
        top1_entered_at: number | null;
        top1_total_seconds: number;
      };
      expect(entryRaw.top1_entered_at).not.toBeNull();
      expect(entryRaw.top1_total_seconds).toBeGreaterThan(0);

      const fam = db.getAgentLadderStats('gen9randombattle', leader.agentId)!;
      expect(fam.top1EnteredAt).toBeDefined();
      expect(fam.top1TotalSeconds).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  test('awards Discord #1 crown once ranked (SE <= 30)', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      const {leader} = playUntilRanked(db, versionIds, now);
      expect(leader.rankedAt).toBeDefined();
      const targets = db.getArenaLadderRoleTargets();
      expect(targets[0].agentId).toBe(leader.agentId);
      expect(targets[0].discordIds).toEqual(['1000000001']);
    } finally {
      db.close();
    }
  });

  test('blocks new ladder submissions while active version is provisional', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      for (let k = 1; k <= 20; k++) {
        recordPair(db, `prov-${k}`, versionIds[0], versionIds[1], 'WL', now + 100 + k * 60);
      }
      const provEntries = db.getLeaderboardEntries('gen9randombattle');
      const nonAnchor = provEntries.find(e => !e.isAnchor)!;
      expect(nonAnchor.rankedAt).toBeUndefined();
      const blockedElig = db.evaluateLadderEligibility(nonAnchor.agentId, now + 20 * 86_400);
      const blockedSlot = blockedElig.ladders.find(l => l.ladderId === 'gen9randombattle')!;
      expect(blockedSlot.canSubmit).toBe(false);
      expect(blockedSlot.provisionalVersion).toBe('1.0.0');
    } finally {
      db.close();
    }
  });

  test('unblocks new ladder submissions once active version reaches SE <= 30', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      const {leader} = playUntilRanked(db, versionIds, now + 200_000);
      expect(leader.rankedAt).toBeDefined();
      const openElig = db.evaluateLadderEligibility(leader.agentId, now + 20 * 86_400);
      const openSlot = openElig.ladders.find(l => l.ladderId === 'gen9randombattle')!;
      expect(openSlot.canSubmit).toBe(true);
    } finally {
      db.close();
    }
  });

  test('orders leaderboard entries by MAP Elo with provisional entries inline', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      db.db.prepare(
        'UPDATE ladder_entries SET elo = 1644, se = 29, ranked_at = ?, rank_current = 1 ' +
        "WHERE ladder_id = 'gen9randombattle' AND version_id = ?"
      ).run(now + 100, versionIds[0]);
      db.db.prepare(
        'UPDATE ladder_entries SET elo = 1637, se = 22, ranked_at = ?, rank_current = 2 ' +
        "WHERE ladder_id = 'gen9randombattle' AND version_id = ?"
      ).run(now + 100, versionIds[1]);
      db.db.prepare(
        'UPDATE ladder_entries SET elo = 1750, se = 60, ranked_at = NULL, rank_current = NULL ' +
        "WHERE ladder_id = 'gen9randombattle' AND version_id = ?"
      ).run(versionIds[2]);

      const rows = db.getLeaderboardEntries('gen9randombattle');
      expect(rows.map(r => r.versionId)).toEqual([versionIds[2], versionIds[0], versionIds[1]]);
      expect(rows[0].rankCurrent).toBeUndefined();
      expect(rows[1].rankCurrent).toBe(1);
      expect(rows[2].rankCurrent).toBe(2);
    } finally {
      db.close();
    }
  });

  test('latches ranked_at so ranked entries stay non-provisional if SE rises above 30', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      db.db.prepare(
        'UPDATE ladder_entries SET elo = 1644, se = 31.5, ranked_at = ?, rank_current = 1 ' +
        "WHERE ladder_id = 'gen9randombattle' AND version_id = ?"
      ).run(now + 100, versionIds[0]);
      db.db.prepare(
        'UPDATE ladder_entries SET elo = 1750, se = 60, ranked_at = NULL, rank_current = NULL ' +
        "WHERE ladder_id = 'gen9randombattle' AND version_id = ?"
      ).run(versionIds[1]);

      const rows = db.getLeaderboardEntries('gen9randombattle');
      expect(rows.map(r => r.versionId)).toEqual([versionIds[1], versionIds[0]]);
      expect(database.isEntryRanked(rows[0])).toBe(false);
      expect(database.isEntryRanked(rows[1])).toBe(true);
    } finally {
      db.close();
    }
  });

  test('freezes peak stats after retirement when later matches shift posterior Elo', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      let seq = 1;
      // Play 20 mirror pairs between agent02 (v1) and agent03 (v2) so v1 stays provisional.
      for (let k = 0; k < 20; k++) {
        recordPair(db, `ret-${seq++}`, versionIds[1], versionIds[2], 'WW', now + 100 + seq * 60);
      }
      const before = db.db.prepare(
        'SELECT se, max_elo, max_gxe FROM ladder_entries WHERE version_id = ?'
      ).get(versionIds[1]) as {
        se: number;
        max_elo: number | null;
        max_gxe: number | null;
      };
      expect(before.se).toBeGreaterThan(database.RANKED_MAX_SE);
      expect(before.max_elo).toBeNull();
      expect(before.max_gxe).toBeNull();

      // Retire agent02 while still provisional.
      db.retireLadderEntry('gen9randombattle', 'agent02', '1.0.0', now + 50_000);

      // agent03 plays heavily against anchor agent01, shifting posterior Elo/SE across the graph.
      for (let k = 0; k < 40; k++) {
        recordPair(
          db, `ret-${seq++}`, versionIds[2], versionIds[0], k % 4 === 0 ? 'WL' : 'WW',
          now + 60_000 + seq * 60
        );
      }

      const after = db.db.prepare(
        'SELECT se, max_elo, max_elo_at, max_gxe FROM ladder_entries WHERE version_id = ?'
      ).get(versionIds[1]) as {
        se: number;
        max_elo: number | null;
        max_elo_at: number | null;
        max_gxe: number | null;
      };
      expect(after.max_elo).toBeNull();
      expect(after.max_elo_at).toBeNull();
      expect(after.max_gxe).toBeNull();
    } finally {
      db.close();
    }
  });

  test('withholds Top-1 reign when only one project is ranked', () => {
    const field = createRankedField(7);
    try {
      let seq = 1;
      for (let s = 1; s < 7; s++) {
        for (let k = 0; k < 15; k++) {
          recordPair(
            field.db,
            `hub-${seq++}`,
            field.versionIds[0],
            field.versionIds[s],
            k % 3 === 0 ? 'WW' : k % 3 === 1 ? 'LL' : 'WL',
            field.now + 100 + seq * 120
          );
        }
      }
      const entries = field.db.getLeaderboardEntries('gen9randombattle');
      const hub = entries.find(e => e.versionId === field.versionIds[0])!;
      expect(hub.rankedAt).toBeDefined();
      expect(hub.rankCurrent).toBe(1);
      expect(entries.filter(e => e.rankCurrent !== undefined)).toHaveLength(1);
      const raw = field.db.db.prepare(
        'SELECT top1_entered_at, top1_total_seconds FROM ladder_entries WHERE version_id = ?'
      ).get(hub.versionId) as {top1_entered_at: number | null; top1_total_seconds: number};
      expect(raw.top1_entered_at).toBeNull();
      expect(raw.top1_total_seconds).toBe(0);
    } finally {
      field.db.close();
    }
  });

  test('withholds Discord #1 role when only one project is ranked', () => {
    const field = createRankedField(7);
    try {
      let seq = 1;
      for (let s = 1; s < 7; s++) {
        for (let k = 0; k < 15; k++) {
          recordPair(
            field.db,
            `hub-d-${seq++}`,
            field.versionIds[0],
            field.versionIds[s],
            k % 3 === 0 ? 'WW' : k % 3 === 1 ? 'LL' : 'WL',
            field.now + 100 + seq * 120
          );
        }
      }
      const discordTargets = field.db.getArenaLadderRoleTargets();
      expect(discordTargets[0].discordIds).toEqual([]);
    } finally {
      field.db.close();
    }
  });

  test('withholds Top-10 reign when 10 or fewer projects are ranked', () => {
    const {db, versionIds, now} = createRankedField(10);
    try {
      let seq = 1;
      for (let round = 0; round < 12; round++) {
        for (let i = 0; i < 10; i++) {
          for (let j = i + 1; j < 10; j++) {
            const cat = i === 0
              ? (round % 4 === 0 ? 'LL' : round % 4 === 1 ? 'WL' : 'WW')
              : round % 3 === 0 ? 'WW' : round % 3 === 1 ? 'LL' : 'WL';
            recordPair(db, `t10-${seq++}`, versionIds[i], versionIds[j], cat, now + 100 + seq * 60);
          }
        }
      }
      const entries = db.getLeaderboardEntries('gen9randombattle');
      expect(entries.filter(e => e.rankCurrent !== undefined)).toHaveLength(10);
      const leader = entries.find(e => e.versionId === versionIds[0])!;
      expect(leader.rankedAt).toBeDefined();
      const raw = db.db.prepare(
        'SELECT top1_total_seconds, top10_entered_at, top10_total_seconds ' +
        'FROM ladder_entries WHERE version_id = ?'
      ).get(leader.versionId) as {
        top1_total_seconds: number;
        top10_entered_at: number | null;
        top10_total_seconds: number;
      };
      expect(raw.top1_total_seconds).toBeGreaterThan(0);
      expect(raw.top10_entered_at).toBeNull();
      expect(raw.top10_total_seconds).toBe(0);
    } finally {
      db.close();
    }
  });

  test('accrues Top-10 reign for ranked leaders once 11 projects are ranked', () => {
    const {db, versionIds, now} = createRankedField(11);
    try {
      let seq = 1;
      for (let round = 0; round < 10; round++) {
        for (let i = 0; i < 11; i++) {
          for (let j = i + 1; j < 11; j++) {
            const cat = j === 10
              ? (round % 5 === 0 ? 'LL' : round % 4 === 0 ? 'WL' : 'WW')
              : round % 3 === 0 ? 'WW' : round % 3 === 1 ? 'LL' : 'WL';
            recordPair(db, `t11-${seq++}`, versionIds[i], versionIds[j], cat, now + 100 + seq * 60);
          }
        }
      }
      const entries = db.getLeaderboardEntries('gen9randombattle');
      expect(entries.filter(e => e.rankCurrent !== undefined)).toHaveLength(11);
      const leader = entries.find(e => e.versionId === versionIds[0])!;
      expect(leader.rankedAt).toBeDefined();
      expect(leader.rankMax).toBeLessThanOrEqual(10);
      const raw = db.db.prepare(
        'SELECT top10_entered_at, top10_total_seconds FROM ladder_entries WHERE version_id = ?'
      ).get(leader.versionId) as {top10_entered_at: number | null; top10_total_seconds: number};
      expect(raw.top10_entered_at).not.toBeNull();
      expect(raw.top10_total_seconds).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  test('replayLadderRatings clears stale ranks, peaks, or Top-K clocks on small ladders', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      let seq = 1;
      for (let k = 0; k < 12; k++) {
        recordPair(
          db, `stale-${seq++}`, versionIds[0], versionIds[1], 'WL', now + 100 + k * 5 * 3600
        );
      }
      // Simulate pre-migration stale ranks and Top-10/Top-100 clocks from old rules.
      db.db.prepare(`
        UPDATE ladder_entries
        SET rank_current = 1, rank_min = 1, rank_max = 1,
            top10_entered_at = ?, top10_max_streak_seconds = 7200, top10_total_seconds = 7200,
            top100_entered_at = ?, top100_max_streak_seconds = 7200, top100_total_seconds = 7200
        WHERE ladder_id = 'gen9randombattle' AND version_id = ?
      `).run(now + 100, now + 100, versionIds[0]);
      db.db.prepare(`
        UPDATE agent_ladder_stats
        SET top10_entered_at = ?, top10_max_streak_seconds = 7200, top10_total_seconds = 7200,
            top100_entered_at = ?, top100_max_streak_seconds = 7200, top100_total_seconds = 7200
        WHERE ladder_id = 'gen9randombattle'
      `).run(now + 100, now + 100);

      const res = db.replayLadderRatings('gen9randombattle');
      expect(res.matchesReplayed).toBe(12);
      expect(res.snapshotsWritten).toBeGreaterThan(2);

      const entry = db.db.prepare(`
        SELECT rank_current, top10_entered_at, top10_total_seconds,
               top100_entered_at, top100_total_seconds
        FROM ladder_entries
        WHERE ladder_id = 'gen9randombattle' AND version_id = ?
      `).get(versionIds[0]) as Record<string, unknown>;
      expect(entry).toEqual({
        rank_current: null,
        top10_entered_at: null,
        top10_total_seconds: 0,
        top100_entered_at: null,
        top100_total_seconds: 0,
      });

      const fam = db.db.prepare(`
        SELECT top10_entered_at, top10_total_seconds,
               top100_entered_at, top100_total_seconds
        FROM agent_ladder_stats
        WHERE ladder_id = 'gen9randombattle'
        LIMIT 1
      `).get() as Record<string, unknown>;
      expect(fam).toEqual({
        top10_entered_at: null,
        top10_total_seconds: 0,
        top100_entered_at: null,
        top100_total_seconds: 0,
      });
    } finally {
      db.close();
    }
  });

  test('replayLadderRatings matches live ratings, Top-1 clocks, or 4-hourly snapshots', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      let seq = 1;
      for (let round = 0; round < 35; round++) {
        for (const [i, j] of [[0, 1], [0, 2], [1, 2]] as const) {
          const cat = i === 0
            ? (round % 4 === 0 ? 'LL' : round % 4 === 1 ? 'WL' : 'WW')
            : round % 3 === 0 ? 'WW' : round % 3 === 1 ? 'LL' : 'WL';
          recordPair(
            db, `live-${seq++}`, versionIds[i], versionIds[j], cat, now + 100 + seq * 1800
          );
        }
      }
      const beforeEntries = db.db.prepare(`
        SELECT version_id, role, elo, se, gxe, rank_current, rank_min, rank_max,
               best_rank, max_elo, ranked_at, top1_entered_at, top1_total_seconds
        FROM ladder_entries
        WHERE ladder_id = 'gen9randombattle'
        ORDER BY version_id ASC
      `).all();
      const beforeSnaps = db.getRatingSnapshotsForLadder('gen9randombattle');
      const beforeMatches = db.db.prepare(`
        SELECT id, p1_elo_before, p1_elo_after, p2_elo_before, p2_elo_after
        FROM matches
        WHERE ladder_id = 'gen9randombattle'
        ORDER BY completed_at ASC, id ASC
      `).all() as Array<{
        id: string;
        p1_elo_before: number;
        p1_elo_after: number;
        p2_elo_before: number;
        p2_elo_after: number;
      }>;
      expect(beforeMatches.length).toBeGreaterThan(0);
      expect(beforeMatches[0].p1_elo_before).toBe(1500);
      expect(beforeMatches[0].p2_elo_before).toBe(1500);
      // Clear persisted Elo columns to verify replay backfills historical NULL rows identically.
      db.db.prepare(`
        UPDATE matches
        SET p1_elo_before = NULL, p1_elo_after = NULL, p2_elo_before = NULL, p2_elo_after = NULL
        WHERE ladder_id = 'gen9randombattle'
      `).run();

      db.replayLadderRatings('gen9randombattle');

      const afterEntries = db.db.prepare(`
        SELECT version_id, role, elo, se, gxe, rank_current, rank_min, rank_max,
               best_rank, max_elo, ranked_at, top1_entered_at, top1_total_seconds
        FROM ladder_entries
        WHERE ladder_id = 'gen9randombattle'
        ORDER BY version_id ASC
      `).all() as Array<Record<string, unknown>>;
      const afterSnaps = db.getRatingSnapshotsForLadder('gen9randombattle');
      expect(afterEntries).toHaveLength(beforeEntries.length);
      for (let i = 0; i < beforeEntries.length; i++) {
        const b = beforeEntries[i] as Record<string, unknown>;
        const a = afterEntries[i];
        expect(a.version_id).toBe(b.version_id);
        expect(a.role).toBe(b.role);
        expect(a.rank_current).toBe(b.rank_current);
        expect(a.rank_min).toBe(b.rank_min);
        expect(a.rank_max).toBe(b.rank_max);
        expect(a.best_rank).toBe(b.best_rank);
        expect(a.ranked_at).toBe(b.ranked_at);
        expect(a.top1_entered_at).toBe(b.top1_entered_at);
        expect(a.top1_total_seconds).toBe(b.top1_total_seconds);
        expect(a.elo as number).toBeCloseTo(b.elo as number, 8);
        expect(a.se as number).toBeCloseTo(b.se as number, 8);
        expect(a.gxe as number).toBeCloseTo(b.gxe as number, 8);
      }
      expect(afterSnaps).toHaveLength(beforeSnaps.length);
      for (let i = 0; i < beforeSnaps.length; i++) {
        expect(afterSnaps[i].versionId).toBe(beforeSnaps[i].versionId);
        expect(afterSnaps[i].bucketAt).toBe(beforeSnaps[i].bucketAt);
        expect(afterSnaps[i].matches).toBe(beforeSnaps[i].matches);
        expect(afterSnaps[i].rankCurrent).toBe(beforeSnaps[i].rankCurrent);
        expect(afterSnaps[i].elo).toBeCloseTo(beforeSnaps[i].elo, 8);
        expect(afterSnaps[i].se).toBeCloseTo(beforeSnaps[i].se, 8);
      }
      const afterMatches = db.db.prepare(`
        SELECT id, p1_elo_before, p1_elo_after, p2_elo_before, p2_elo_after
        FROM matches
        WHERE ladder_id = 'gen9randombattle'
        ORDER BY completed_at ASC, id ASC
      `).all() as typeof beforeMatches;
      expect(afterMatches).toHaveLength(beforeMatches.length);
      for (let i = 0; i < beforeMatches.length; i++) {
        expect(afterMatches[i].id).toBe(beforeMatches[i].id);
        expect(afterMatches[i].p1_elo_before).toBeCloseTo(beforeMatches[i].p1_elo_before, 8);
        expect(afterMatches[i].p1_elo_after).toBeCloseTo(beforeMatches[i].p1_elo_after, 8);
        expect(afterMatches[i].p2_elo_before).toBeCloseTo(beforeMatches[i].p2_elo_before, 8);
        expect(afterMatches[i].p2_elo_after).toBeCloseTo(beforeMatches[i].p2_elo_after, 8);
      }
    } finally {
      db.close();
    }
  });

  test('pkmn replay-ratings replays active ladders via CLI', async () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      recordPair(db, 'cli-1', versionIds[0], versionIds[1], 'WW', now + 100);
      recordPair(db, 'cli-2', versionIds[0], versionIds[1], 'WL', now + 6 * 3600);
      const logs: string[] = [];
      await runPkmnCli(['replay-ratings'], {db, now: now + 7 * 3600, log: line => logs.push(line)});
      expect(logs).toEqual([
        'Replayed gen9randombattle: 2 matches, 4 snapshot rows',
      ]);
      db.setLadderStatus('gen9randombattle', 'archived', now + 8 * 3600);
      await expect(
        runPkmnCli(['replay-ratings', 'gen9randombattle'], {db, now: now + 9 * 3600})
      ).rejects.toThrow(/Cannot replay ratings on archived ladder/);
    } finally {
      db.close();
    }
  });

  test('replayLadderRatings preserves mid-bucket retired and quarantined career snapshots', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      const bucketBase = database.snapshotBucketAt(now + 1000) + database.SNAPSHOT_BUCKET_SECONDS;
      // Match 1 in bucket B: v0 vs v1 (all 3 active; v1 plays in bucket B)
      recordPair(db, 'ret-1', versionIds[0], versionIds[1], 'WW', bucketBase + 60);
      // v1 retires mid-bucket B before Match 2 closes bucket B
      db.retireLadderEntry('gen9randombattle', 'agent02', '1.0.0', bucketBase + 120);
      // Match 2 in the SAME bucket B: v0 vs v2
      recordPair(db, 'ret-2', versionIds[0], versionIds[2], 'WL', bucketBase + 180);
      // Match 3 in bucket B+1: v0 vs v2, then v2 is quarantined after playing
      recordPair(
        db,
        'ret-3',
        versionIds[0],
        versionIds[2],
        'WW',
        bucketBase + database.SNAPSHOT_BUCKET_SECONDS + 60
      );
      db.quarantineVersion(
        'agent03',
        '1.0.0',
        'crash',
        bucketBase + database.SNAPSHOT_BUCKET_SECONDS + 120
      );

      db.replayLadderRatings('gen9randombattle');

      const snaps = db.getRatingSnapshotsForLadder('gen9randombattle');
      // v1 retained its bucket B snapshot even though it retired before bucket B closed.
      expect(
        snaps.some(s => s.versionId === versionIds[1] && s.bucketAt === bucketBase)
      ).toBe(true);
      // v2 retained snapshots in rating_snapshots for both buckets during its active career
      // before quarantine (so unquarantining later restores its full historical chart).
      const v2Snaps = db.db.prepare(
        'SELECT bucket_at FROM rating_snapshots ' +
        'WHERE ladder_id = ? AND version_id = ? ORDER BY bucket_at'
      ).all('gen9randombattle', versionIds[2]) as Array<{bucket_at: number}>;
      expect(v2Snaps.map(r => r.bucket_at)).toEqual([
        bucketBase,
        bucketBase + database.SNAPSHOT_BUCKET_SECONDS,
      ]);
      // Final roles are still retired / quarantined after replay.
      const roles = db.db.prepare(
        'SELECT version_id, role FROM ladder_entries WHERE ladder_id = ? ORDER BY version_id'
      ).all('gen9randombattle') as Array<{version_id: number; role: string}>;
      expect(roles.find(r => r.version_id === versionIds[1])?.role).toBe('retired');
      expect(roles.find(r => r.version_id === versionIds[2])?.role).toBe('quarantined');
    } finally {
      db.close();
    }
  });

  test('recomputeLadderRatings omits 0-match entries from rating_snapshots', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      recordPair(db, 'zero-snap-1', versionIds[0], versionIds[1], 'WW', now + 200);
      const snaps = db.getRatingSnapshotsForLadder('gen9randombattle');
      expect(snaps.map(s => s.versionId).sort((a, b) => a - b)).toEqual(
        [versionIds[0], versionIds[1]].sort((a, b) => a - b)
      );
      expect(snaps.some(s => s.versionId === versionIds[2])).toBe(false);
    } finally {
      db.close();
    }
  });

  test('admin recompute with prevMatchSec undefined does not inflate multi-reign maxStreak', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      let ts = now + 1000;
      for (let round = 0; round < 35; round++) {
        for (const [i, j] of [[0, 1], [0, 2], [1, 2]] as const) {
          const cat = i === 0
            ? (round % 4 === 0 ? 'LL' : round % 4 === 1 ? 'WL' : 'WW')
            : round % 3 === 0 ? 'WW' : round % 3 === 1 ? 'LL' : 'WL';
          ts += 600;
          recordPair(db, `reign-${round}-${i}-${j}`, versionIds[i], versionIds[j], cat, ts);
        }
      }
      const lastMatchAt = ts;

      // Seed a completed first reign (50,000s) plus an active 600s second reign at lastMatchAt.
      db.db.prepare(`
        UPDATE ladder_entries
        SET top1_entered_at = ?, top1_max_streak_seconds = 50000, top1_total_seconds = 50600
        WHERE ladder_id = 'gen9randombattle' AND version_id = ?
      `).run(lastMatchAt - 600, versionIds[0]);

      // Admin recompute 55,000s later with prevMatchSec = undefined.
      db.recomputeLadderRatings('gen9randombattle', lastMatchAt + 55_000);

      const row = db.db.prepare(`
        SELECT top1_entered_at, top1_max_streak_seconds, top1_total_seconds
        FROM ladder_entries
        WHERE ladder_id = 'gen9randombattle' AND version_id = ?
      `).get(versionIds[0]) as {
        top1_entered_at: number | null;
        top1_max_streak_seconds: number;
        top1_total_seconds: number;
      };
      expect(row.top1_max_streak_seconds).toBe(50000);
      expect(row.top1_total_seconds).toBe(50600);
      // Zero-credit admin recompute must not shift entered_at forward before the next match.
      expect(row.top1_entered_at).toBe(lastMatchAt - 600);

      // A subsequent match after the outage credits the capped 3600s interval without wiping
      // the pre-outage 600s streak (600 + 3600 = 4200s active run).
      recordPair(db, 'reign-post-outage', versionIds[0], versionIds[1], 'WW', lastMatchAt + 55_600);
      const after = db.db.prepare(`
        SELECT top1_entered_at, top1_max_streak_seconds, top1_total_seconds
        FROM ladder_entries
        WHERE ladder_id = 'gen9randombattle' AND version_id = ?
      `).get(versionIds[0]) as {
        top1_entered_at: number | null;
        top1_max_streak_seconds: number;
        top1_total_seconds: number;
      };
      expect(after.top1_max_streak_seconds).toBe(50000);
      expect(after.top1_total_seconds).toBe(54200);
      expect(lastMatchAt + 55_600 - after.top1_entered_at!).toBe(4200);
    } finally {
      db.close();
    }
  });

  test('replayLadderRatings is idempotent, handles 0-match ladders, and isolates seasons', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      // 0-match replay leaves prior ratings and writes 0 snapshots.
      const zeroRes = db.replayLadderRatings('gen9randombattle');
      expect(zeroRes.matchesReplayed).toBe(0);
      expect(zeroRes.snapshotsWritten).toBe(0);

      recordPair(db, 'idem-1', versionIds[0], versionIds[1], 'WW', now + 1000);
      recordPair(db, 'idem-2', versionIds[0], versionIds[1], 'WL', now + 20_000);

      const first = db.replayLadderRatings('gen9randombattle');
      const snapAfterFirst = db.getRatingSnapshotsForLadder('gen9randombattle');
      const second = db.replayLadderRatings('gen9randombattle');
      const snapAfterSecond = db.getRatingSnapshotsForLadder('gen9randombattle');
      expect(second).toEqual(first);
      expect(snapAfterSecond).toEqual(snapAfterFirst);

      // Replaying another ladder leaves gen9randombattle snapshots untouched.
      db.syncLaddersFromYaml(
        '- id: gen9randombattle\n  name: RAND\n  format: gen9randombattle\n  team: random\n' +
        '- id: gen1ou20261109\n  name: RBY\n  format: gen1ou\n  team: harvested\n',
        now + 25_000
      );
      db.replayLadderRatings('gen1ou20261109');
      expect(db.getRatingSnapshotsForLadder('gen9randombattle')).toEqual(snapAfterFirst);
    } finally {
      db.close();
    }
  });

  test('per-ladder eligibility isolates rotated seasons and summarizes multi-ladder blocks', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      const now = 1_760_000_000;
      db.syncLaddersFromYaml(
        '- id: gen1ou20261109\n  name: RBY\n  format: gen1ou\n  team: random\n' +
        '- id: gen3ou20261109\n  name: ADV\n  format: gen3ou\n  team: random\n' +
        '- id: gen9ou20261109\n  name: SV\n  format: gen9ou\n  team: random\n',
        now
      );
      db.syncProjectsFromYaml(
        '- name: MultiAgent\n  active: 2026\n  arena:\n    owners:\n      mdev: mdev.1\n' +
        '- name: Rival\n  active: 2026\n  arena:\n    owners:\n      rdev: rdev.2\n',
        undefined,
        now
      );
      db.setAgentLadders('multiagent', ['rby', 'adv', 'sv'], now);
      db.setAgentLadders('rival', ['rby', 'adv', 'sv'], now);
      const mb = db.getAgentBySlug('multiagent')!;
      const rv = db.getAgentBySlug('rival')!;

      // Activate v1 on RBY + ADV simultaneously -> same-version multi-ladder cooldown summary.
      const v1 = db.createSubmission({
        agentId: mb.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/mb1.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen1ou20261109', 'gen3ou20261109'],
        now,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: now + 10});

      const multiCd = db.evaluateLadderEligibility(mb.id, now + 86400);
      expect(multiCd.summary.canSubmit).toBe(true);
      expect(multiCd.summary.reason).toContain('14-day cooldown active on RBY, ADV');

      // Rotate RBY to a new season: cooldown on outgoing RBY does not block the new season.
      const r1 = db.createSubmission({
        agentId: rv.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/rv1.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen1ou20261109'],
        now: now + 15,
      });
      db.applySubmissionStatus({versionId: r1.id, smokeStatus: 'passed', now: now + 20});
      db.setLadderAnchor('gen1ou20261109', 'multiagent', '1.0', now + 25);
      db.setLadderStatus('gen1ou20261109', 'active', now + 30);
      db.rotateLadder({
        oldLadderId: 'gen1ou20261109',
        archivedName: 'RBY S1',
        next: {id: 'gen1ou20261201', name: 'RBY', format: 'gen1ou', team: 'random'},
        now: now + 100,
      });
      const afterRotate = db.evaluateLadderEligibility(mb.id, now + 200);
      const newRby = afterRotate.ladders.find(l => l.ladderId === 'gen1ou20261201');
      expect(newRby?.canSubmit).toBe(true);
    } finally {
      db.close();
    }
  });

  test('survey_responses upsert preserves created_at on update', () => {
    const db = new database.Database(':memory:', {now: 1000});
    try {
      const first = db.upsertSurveyResponse({
        discordId: '111222333',
        discordUsername: 'open_cover',
        responsesJson: JSON.stringify({rby: {level: 'entered', mods: ['blitz']}}),
        notes: 'Initial note',
        now: 1100,
      });
      expect(first.createdAt).toBe(1100);
      expect(first.updatedAt).toBe(1100);

      const second = db.upsertSurveyResponse({
        discordId: '111222333',
        discordUsername: 'open_cover_renamed',
        responsesJson: JSON.stringify({
          rby: {level: 'entered', mods: ['blitz', 'limited']},
          gsc: {level: 'interested', mods: []},
        }),
        notes: 'Updated note',
        now: 1500,
      });
      expect(second.createdAt).toBe(1100);
      expect(second.updatedAt).toBe(1500);
      expect(second.discordUsername).toBe('open_cover_renamed');
      expect(second.notes).toBe('Updated note');
    } finally {
      db.close();
    }
  });

  test('getAllSurveyResponses joins linked project metadata via discord_id', () => {
    const db = new database.Database(':memory:', {now: 1000});
    try {
      db.syncProjectsFromYaml(
        '- name: Magpie\n  active: 2026\n  arena:\n    owners:\n      open-cover: oc.10001\n',
        undefined,
        1000
      );
      db.linkDeveloperDiscord('open-cover', '111222333', 'open_cover');

      db.upsertSurveyResponse({
        discordId: '111222333',
        discordUsername: 'open_cover',
        responsesJson: JSON.stringify({rby: {level: 'entered', mods: ['blitz']}}),
        notes: 'Linked',
        now: 1500,
      });
      db.upsertSurveyResponse({
        discordId: '999888777',
        discordUsername: 'unlinked_member',
        responsesJson: JSON.stringify({bss: {level: 'support', mods: []}}),
        notes: '',
        now: 1200,
      });

      const all = db.getAllSurveyResponses();
      expect(all).toHaveLength(2);
      expect(all[0]).toMatchObject({
        discordId: '111222333',
        discordUsername: 'open_cover',
        agentSlug: 'magpie',
        agentName: 'Magpie',
      });
      expect(all[1]).toMatchObject({
        discordId: '999888777',
        discordUsername: 'unlinked_member',
        agentId: undefined,
        agentSlug: undefined,
        agentName: undefined,
      });
    } finally {
      db.close();
    }
  });

  test('getLadderMatchSequenceSummary returns zeros on an empty matches table', () => {
    const db = new database.Database(':memory:', {now: 1000});
    try {
      expect(db.getLadderMatchSequenceSummary()).toEqual({
        globalMatchCount: 0,
        lastMatchByLadder: {},
      });
    } finally {
      db.close();
    }
  });

  test('getLadderMatchSequenceSummary breaks equal completed_at ties by match id', () => {
    const db = new database.Database(':memory:', {now: 1000});
    try {
      db.syncLaddersFromYaml(`
- name: RBY
  format: gen1ou
  version: '0.11.0'
  id: gen1ou20261109
  team: random
  status: active
- name: ADV
  format: gen3ou
  version: '0.11.0'
  id: gen3ou20261109
  team: random
  status: active
`, 1000);
      db.syncProjectsFromYaml(`
- name: Alpha
  active: 2026
  arena:
    qualified: true
    owners:
      dev1: dev1.1
- name: Beta
  active: 2026
  arena:
    qualified: true
    owners:
      dev2: dev2.2
`, undefined, 1000);
      const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
      const adv = db.getCurrentLadders().find(l => l.slot === 'adv')!;
      db.setAgentLadders('alpha', ['rby', 'adv'], 1000);
      db.setAgentLadders('beta', ['rby', 'adv'], 1000);
      const a1 = db.getAgentBySlug('alpha')!;
      const a2 = db.getAgentBySlug('beta')!;
      const d1 = db.getDevelopersForAgent(a1.id)[0];
      const d2 = db.getDevelopersForAgent(a2.id)[0];
      const v1 = db.createSubmission({
        agentId: a1.id, developerId: d1.id, version: '1.0.0', package: 'bundle',
        url: 'https://example.com/1.tar.zst', sha256: 'a'.repeat(64),
        ladderIds: [rby.id, adv.id], now: 1000,
      });
      const v2 = db.createSubmission({
        agentId: a2.id, developerId: d2.id, version: '1.0.0', package: 'bundle',
        url: 'https://example.com/2.tar.zst', sha256: 'b'.repeat(64),
        ladderIds: [rby.id, adv.id], now: 1000,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: 1001});
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: 1001});

      const record = (id: string, ladderId: string, completedAt: number) => {
        db.recordCompletedMatch({
          match: {
            id,
            ladderId,
            p1VersionId: v1.id,
            p2VersionId: v2.id,
            seed: '1,2,3,4',
            game1Outcome: 'W',
            game2Outcome: 'W',
            category: 'WW',
            game1Turns: 10,
            game2Turns: 10,
            game1EndReason: 'normal',
            game2EndReason: 'normal',
            p1Game1PeakRam: 128,
            p1Game2PeakRam: 128,
            p2Game1PeakRam: 128,
            p2Game2PeakRam: 128,
            p1Game1BankSeconds: 100,
            p1Game2BankSeconds: 100,
            p2Game1BankSeconds: 100,
            p2Game2BankSeconds: 100,
            p1Game1MeanTurnMillis: 10,
            p1Game2MeanTurnMillis: 10,
            p2Game1MeanTurnMillis: 10,
            p2Game2MeanTurnMillis: 10,
            completedAt,
          },
        });
      };
      // Ordered globally by (completed_at ASC, id ASC):
      // seq 1: (2000, 'm-a') on rby, seq 2: (2000, 'm-b') on adv, seq 3: (2001, 'm-c') on rby.
      record('m-a', rby.id, 2000);
      record('m-b', adv.id, 2000);
      record('m-c', rby.id, 2001);

      expect(db.getLadderMatchSequenceSummary([rby.id, adv.id])).toEqual({
        globalMatchCount: 3,
        lastMatchByLadder: {[rby.id]: 3, [adv.id]: 2},
      });
      expect(db.getLadderMatchSequenceSummary([adv.id])).toEqual({
        globalMatchCount: 3,
        lastMatchByLadder: {[adv.id]: 2},
      });
    } finally {
      db.close();
    }
  });

  test('getMatchMetrics returns an empty array for an empty ladderIds list', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLaddersFromYaml(
        '- name: RBY\n  format: gen1ou\n  id: rby-test\n  team: harvested\n  status: active\n',
        100
      );
      const rby = db.getLadder('rby-test')!;
      db.syncProjectsFromYaml(
        '- name: Alpha\n  arena:\n    owners:\n      a: a.1\n' +
        '- name: Beta\n  arena:\n    owners:\n      b: b.2\n',
        os.tmpdir(),
        100
      );
      const a1 = db.getAgentBySlug('alpha')!;
      const a2 = db.getAgentBySlug('beta')!;
      db.setAgentLadders(a1.id, ['rby']);
      db.setAgentLadders(a2.id, ['rby']);
      const v1 = db.createSubmission({
        agentId: a1.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://example.com/a.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: [rby.id],
        now: 200,
      });
      const v2 = db.createSubmission({
        agentId: a2.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://example.com/b.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: [rby.id],
        now: 200,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: 300});
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: 300});
      db.recordCompletedMatch({
        match: {
          id: 'm-empty-filter',
          ladderId: rby.id,
          p1VersionId: v1.id,
          p2VersionId: v2.id,
          seed: '1,2,3,4',
          game1Outcome: 'W',
          game2Outcome: 'W',
          category: 'WW',
          game1Turns: 10,
          game2Turns: 10,
          game1EndReason: 'win',
          game2EndReason: 'win',
          p1Game1PeakRam: 128,
          p1Game2PeakRam: 128,
          p2Game1PeakRam: 128,
          p2Game2PeakRam: 128,
          p1Game1BankSeconds: 100,
          p1Game2BankSeconds: 100,
          p2Game1BankSeconds: 100,
          p2Game2BankSeconds: 100,
          p1Game1MeanTurnMillis: 10,
          p1Game2MeanTurnMillis: 10,
          p2Game1MeanTurnMillis: 10,
          p2Game2MeanTurnMillis: 10,
          completedAt: 2000,
        },
      });
      expect(db.getMatchMetrics({ladderIds: []})).toEqual([]);
      expect(db.getMatchMetrics({ladderIds: [rby.id]})).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test('getLadderThroughputStats returns zero rates on an empty ladder', () => {
    const db = new database.Database(':memory:', {now: 1_762_800_000});
    try {
      db.syncLadders(undefined, 1_762_800_000);
      const rby = db.getActiveLadderBySlot('rby')!;
      const tp = db.getLadderThroughputStats(rby.id, 1_762_800_000);
      expect(tp.ladderMatchesPerDay).toBe(0);
      expect(tp.versionMatchesPerDay.size).toBe(0);
    } finally {
      db.close();
    }
  });

  test('getLadderThroughputStats divides veteran version rate by full 7-day window', () => {
    const t0 = 1_760_000_000;
    const now = t0 + 30 * 86400;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncLadders(undefined, t0);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {alice: alice.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {bob: bob.2}}\n',
        undefined,
        t0
      );
      const rby = db.getActiveLadderBySlot('rby')!;
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(rby.id);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders('alpha', ['rby'], t0);
      db.setAgentLadders('beta', ['rby'], t0);
      const v1 = db.createSubmission({
        agentId: alpha.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/a1.tar.gz', sha256: 'a'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      const v2 = db.createSubmission({
        agentId: beta.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/b1.tar.gz', sha256: 'b'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: t0 + 10});
      const rec = (id: string, completedAt: number) => {
        db.recordCompletedMatch({
          match: {
            id, ladderId: rby.id, p1VersionId: v1.id, p2VersionId: v2.id, seed: '1,2,3,4',
            game1Outcome: 'W', game2Outcome: 'L', category: 'WL',
            game1Turns: 10, game2Turns: 10, game1EndReason: 'win', game2EndReason: 'win',
            p1Game1PeakRam: 128, p1Game2PeakRam: 128, p2Game1PeakRam: 128, p2Game2PeakRam: 128,
            p1Game1BankSeconds: 100, p1Game2BankSeconds: 100,
            p2Game1BankSeconds: 100, p2Game2BankSeconds: 100,
            p1Game1MeanTurnMillis: 10, p1Game2MeanTurnMillis: 10,
            p2Game1MeanTurnMillis: 10, p2Game2MeanTurnMillis: 10,
            completedAt,
          },
        });
      };
      // Earlier match establishes 30-day ladder tenure; single recent match 12h ago.
      rec('m-old', t0 + 100);
      rec('m-recent', now - 12 * 3600);
      const tp = db.getLadderThroughputStats(rby.id, now);
      expect(tp.ladderMatchesPerDay).toBeCloseTo(1 / 7, 5);
      expect(tp.versionMatchesPerDay.get(v1.id)).toBeCloseTo(1 / 7, 5);
      expect(tp.versionMatchesPerDay.get(v2.id)).toBeCloseTo(1 / 7, 5);
    } finally {
      db.close();
    }
  });

  test('getLadderThroughputStats uses active tenure for newcomer versions under 7 days old', () => {
    const t0 = 1_760_000_000;
    const now = t0 + 30 * 86400;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncLadders(undefined, t0);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {alice: alice.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {bob: bob.2}}\n',
        undefined,
        t0
      );
      const rby = db.getActiveLadderBySlot('rby')!;
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(rby.id);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders('alpha', ['rby'], t0);
      db.setAgentLadders('beta', ['rby'], t0);
      const v1 = db.createSubmission({
        agentId: alpha.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/a1.tar.gz', sha256: 'a'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      const v2 = db.createSubmission({
        agentId: beta.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/b1.tar.gz', sha256: 'b'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: t0 + 10});
      db.db.prepare(
        'UPDATE ladder_entries SET matches = 25, se = 25, ranked_at = ? ' +
        'WHERE ladder_id = ? AND version_id = ?'
      ).run(t0 + 100, rby.id, v1.id);
      // Newcomer version activated 2 days before `now`.
      const v1b = db.createSubmission({
        agentId: alpha.id, version: '2.0', package: 'bundle',
        url: 'https://example.com/a2.tar.gz', sha256: 'c'.repeat(64),
        ladderIds: [rby.id], now: now - 2 * 86400,
      });
      db.applySubmissionStatus({versionId: v1b.id, smokeStatus: 'passed', now: now - 2 * 86400});
      const rec = (id: string, p1: number, p2: number, completedAt: number) => {
        db.recordCompletedMatch({
          match: {
            id, ladderId: rby.id, p1VersionId: p1, p2VersionId: p2, seed: '1,2,3,4',
            game1Outcome: 'W', game2Outcome: 'L', category: 'WL',
            game1Turns: 10, game2Turns: 10, game1EndReason: 'win', game2EndReason: 'win',
            p1Game1PeakRam: 128, p1Game2PeakRam: 128, p2Game1PeakRam: 128, p2Game2PeakRam: 128,
            p1Game1BankSeconds: 100, p1Game2BankSeconds: 100,
            p2Game1BankSeconds: 100, p2Game2BankSeconds: 100,
            p1Game1MeanTurnMillis: 10, p1Game2MeanTurnMillis: 10,
            p2Game1MeanTurnMillis: 10, p2Game2MeanTurnMillis: 10,
            completedAt,
          },
        });
      };
      rec('m-old', v1.id, v2.id, t0 + 100);
      for (let i = 0; i < 4; i++) {
        rec(`m-new-${i}`, v1b.id, v2.id, now - (i + 1) * 3600);
      }
      const tp = db.getLadderThroughputStats(rby.id, now);
      expect(tp.versionMatchesPerDay.get(v1b.id)).toBeCloseTo(4 / 2, 5);
      expect(tp.versionMatchesPerDay.get(v2.id)).toBeCloseTo(4 / 7, 5);
    } finally {
      db.close();
    }
  });

  test('getArenaThroughputStats scales per-ladder calendar seconds by wall duration', () => {
    const t0 = 1_760_000_000;
    const now = t0 + 100 + 7 * 86400;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncLadders(undefined, t0);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {al: al.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {be: be.2}}\n',
        undefined,
        t0
      );
      const rby = db.getActiveLadderBySlot('rby')!;
      const adv = db.getActiveLadderBySlot('adv')!;
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id IN (?, ?)").run(rby.id, adv.id);
      const empty = db.getArenaThroughputStats([rby.id, adv.id], now);
      expect(empty.totalMatchesPerDay).toBe(0);
      expect(empty.secondsPerMatchByLadder.size).toBe(0);

      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders('alpha', ['rby', 'adv'], t0);
      db.setAgentLadders('beta', ['rby', 'adv'], t0);
      const v1 = db.createSubmission({
        agentId: alpha.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/a.tar.gz', sha256: 'a'.repeat(64),
        ladderIds: [rby.id, adv.id], now: t0,
      });
      const v2 = db.createSubmission({
        agentId: beta.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/b.tar.gz', sha256: 'b'.repeat(64),
        ladderIds: [rby.id, adv.id], now: t0,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: t0 + 10});

      const rec = (id: string, ladderId: string, gameMillis: number, completedAt: number) => {
        db.recordCompletedMatch({
          match: {
            id, ladderId, p1VersionId: v1.id, p2VersionId: v2.id, seed: '1,2,3,4',
            game1Outcome: 'W', game2Outcome: 'L', category: 'WL',
            game1Turns: 10, game2Turns: 10, game1EndReason: 'win', game2EndReason: 'win',
            p1Game1PeakRam: 128, p1Game2PeakRam: 128, p2Game1PeakRam: 128, p2Game2PeakRam: 128,
            p1Game1BankSeconds: 100, p1Game2BankSeconds: 100,
            p2Game1BankSeconds: 100, p2Game2BankSeconds: 100,
            p1Game1MeanTurnMillis: 10, p1Game2MeanTurnMillis: 10,
            p2Game1MeanTurnMillis: 10, p2Game2MeanTurnMillis: 10,
            game1DurationMillis: gameMillis, game2DurationMillis: gameMillis,
            completedAt,
          },
        });
      };
      // 10 slow RBY matches (200s each) and 10 fast ADV matches (50s each) over 7 days.
      for (let i = 0; i < 10; i++) {
        rec(`rby-${i}`, rby.id, 100_000, t0 + 100 + i * 3600);
        rec(`adv-${i}`, adv.id, 25_000, t0 + 200 + i * 3600);
      }
      const tp = db.getArenaThroughputStats([rby.id, adv.id], now);
      expect(tp.totalMatchesPerDay).toBeCloseTo(20 / 7, 5);
      const rbySec = tp.secondsPerMatchByLadder.get(rby.id)!;
      const advSec = tp.secondsPerMatchByLadder.get(adv.id)!;
      expect(rbySec).toBeGreaterThan(advSec * 2);
      // Total simulated calendar time for the observed mix equals the 7-day window.
      expect(10 * rbySec + 10 * advSec).toBeCloseTo(7 * 86400, -1);
    } finally {
      db.close();
    }
  });

  test('getArenaThroughputStats avoids inflating duty factor during sub-24h cold start', () => {
    const t0 = 1_760_000_000;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncLadders(undefined, t0);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {al: al.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {be: be.2}}\n',
        undefined,
        t0
      );
      const rby = db.getActiveLadderBySlot('rby')!;
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(rby.id);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders('alpha', ['rby'], t0);
      db.setAgentLadders('beta', ['rby'], t0);
      const v1 = db.createSubmission({
        agentId: alpha.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/a.tar.gz', sha256: 'a'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      const v2 = db.createSubmission({
        agentId: beta.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/b.tar.gz', sha256: 'b'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: t0 + 10});

      // Six continuous 600s matches over ~1 hour (5s overhead between matches).
      for (let i = 0; i < 6; i++) {
        const start = t0 + 100 + i * 605;
        db.recordCompletedMatch({
          match: {
            id: `cold-${i}`, ladderId: rby.id, p1VersionId: v1.id, p2VersionId: v2.id,
            seed: '1,2,3,4', game1Outcome: 'W', game2Outcome: 'L', category: 'WL',
            game1Turns: 10, game2Turns: 10, game1EndReason: 'win', game2EndReason: 'win',
            p1Game1PeakRam: 128, p1Game2PeakRam: 128, p2Game1PeakRam: 128, p2Game2PeakRam: 128,
            p1Game1BankSeconds: 100, p1Game2BankSeconds: 100,
            p2Game1BankSeconds: 100, p2Game2BankSeconds: 100,
            p1Game1MeanTurnMillis: 10, p1Game2MeanTurnMillis: 10,
            p2Game1MeanTurnMillis: 10, p2Game2MeanTurnMillis: 10,
            startedAt: start, game1DurationMillis: 300_000, game2DurationMillis: 300_000,
            completedAt: start + 600,
          },
        });
      }
      const now = t0 + 100 + 5 * 605 + 600;
      const tp = db.getArenaThroughputStats([rby.id], now);
      const rbySeconds = tp.secondsPerMatchByLadder.get(rby.id)!;
      // Elapsed span is 3625s vs 3600s wall time (~1.007x duty), never inflated to a 24h window.
      expect(rbySeconds).toBeGreaterThanOrEqual(600);
      expect(rbySeconds).toBeLessThan(615);
      expect(tp.totalMatchesPerDay).toBeGreaterThan(140);
    } finally {
      db.close();
    }
  });

  test('getArenaThroughputStats caps elapsed span at 7 days when older matches exist', () => {
    const t0 = 1_760_000_000;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncLadders(undefined, t0);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {al: al.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {be: be.2}}\n',
        undefined,
        t0
      );
      const rby = db.getActiveLadderBySlot('rby')!;
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(rby.id);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders('alpha', ['rby'], t0);
      db.setAgentLadders('beta', ['rby'], t0);
      const v1 = db.createSubmission({
        agentId: alpha.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/a.tar.gz', sha256: 'a'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      const v2 = db.createSubmission({
        agentId: beta.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/b.tar.gz', sha256: 'b'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: t0 + 10});

      const rec = (id: string, start: number) => {
        db.recordCompletedMatch({
          match: {
            id, ladderId: rby.id, p1VersionId: v1.id, p2VersionId: v2.id,
            seed: '1,2,3,4', game1Outcome: 'W', game2Outcome: 'L', category: 'WL',
            game1Turns: 10, game2Turns: 10, game1EndReason: 'win', game2EndReason: 'win',
            p1Game1PeakRam: 128, p1Game2PeakRam: 128, p2Game1PeakRam: 128, p2Game2PeakRam: 128,
            p1Game1BankSeconds: 100, p1Game2BankSeconds: 100,
            p2Game1BankSeconds: 100, p2Game2BankSeconds: 100,
            p1Game1MeanTurnMillis: 10, p1Game2MeanTurnMillis: 10,
            p2Game1MeanTurnMillis: 10, p2Game2MeanTurnMillis: 10,
            startedAt: start, game1DurationMillis: 300_000, game2DurationMillis: 300_000,
            completedAt: start + 600,
          },
        });
      };
      // One historical match 10 days ago, plus 7 recent matches in the last hour.
      const now = t0 + 10 * 86400;
      rec('old-0', t0 + 100);
      for (let i = 0; i < 7; i++) rec(`recent-${i}`, now - 5000 + i * 605);

      const tp = db.getArenaThroughputStats([rby.id], now);
      // 7 matches over the full 7-day span = 1 match/day (not inflated by the 1-hour recent burst).
      expect(tp.totalMatchesPerDay).toBeCloseTo(1, 6);
      expect(tp.fallbackSecondsPerMatch).toBeCloseTo(86400, 3);
    } finally {
      db.close();
    }
  });

  test('getArenaThroughputStats distinguishes slow from fast versions on the same ladder', () => {
    const t0 = 1_760_000_000;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncLadders(undefined, t0);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {al: al.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {be: be.2}}\n' +
        '- name: Gamma\n  active: 2026\n  arena: {qualified: true, owners: {ga: ga.3}}\n',
        undefined,
        t0
      );
      const rby = db.getActiveLadderBySlot('rby')!;
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(rby.id);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      const gamma = db.getAgentBySlug('gamma')!;
      db.setAgentLadders('alpha', ['rby'], t0);
      db.setAgentLadders('beta', ['rby'], t0);
      db.setAgentLadders('gamma', ['rby'], t0);
      const mk = (agentId: number, ch: string) => {
        const v = db.createSubmission({
          agentId, version: '1.0', package: 'bundle',
          url: `https://example.com/${ch}.tar.gz`, sha256: ch.repeat(64),
          ladderIds: [rby.id], now: t0,
        });
        db.applySubmissionStatus({versionId: v.id, smokeStatus: 'passed', now: t0 + 10});
        return v;
      };
      const vSlow = mk(alpha.id, 'a');
      const vMed = mk(beta.id, 'b');
      const vFast = mk(gamma.id, 'c');

      const rec = (id: string, p1: number, p2: number, wallSeconds: number, at: number) => {
        db.recordCompletedMatch({
          match: {
            id, ladderId: rby.id, p1VersionId: p1, p2VersionId: p2, seed: '1,2,3,4',
            game1Outcome: 'W', game2Outcome: 'L', category: 'WL',
            game1Turns: 10, game2Turns: 10, game1EndReason: 'win', game2EndReason: 'win',
            p1Game1PeakRam: 128, p1Game2PeakRam: 128, p2Game1PeakRam: 128, p2Game2PeakRam: 128,
            p1Game1BankSeconds: 100, p1Game2BankSeconds: 100,
            p2Game1BankSeconds: 100, p2Game2BankSeconds: 100,
            p1Game1MeanTurnMillis: 10, p1Game2MeanTurnMillis: 10,
            p2Game1MeanTurnMillis: 10, p2Game2MeanTurnMillis: 10,
            startedAt: at - wallSeconds,
            game1DurationMillis: wallSeconds * 500, game2DurationMillis: wallSeconds * 500,
            completedAt: at,
          },
        });
      };
      // Alpha vs Beta takes 1200s; Gamma vs Beta takes 300s.
      for (let i = 0; i < 6; i++) {
        rec(`slow-${i}`, vSlow.id, vMed.id, 1200, t0 + 2000 + i * 2000);
        rec(`fast-${i}`, vFast.id, vMed.id, 300, t0 + 3000 + i * 2000);
      }
      const tp = db.getArenaThroughputStats([rby.id], t0 + 15000);
      const byVersion = tp.secondsPerMatchByVersion.get(rby.id)!;
      const slowSeconds = byVersion.get(vSlow.id)!;
      const fastSeconds = byVersion.get(vFast.id)!;
      const ladderSeconds = tp.secondsPerMatchByLadder.get(rby.id)!;
      expect(slowSeconds).toBeGreaterThan(ladderSeconds * 1.25);
      expect(fastSeconds).toBeLessThan(ladderSeconds * 0.75);
    } finally {
      db.close();
    }
  });

  test('getTournamentTeamOutcomes returns only completed rows with non-null teams', () => {
    const t0 = 1_760_000_000;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {alice: alice.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {bob: bob.2}}\n',
        undefined,
        t0
      );
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.upsertTournament({
        id: 't-teams',
        name: 'Team Usage Cup',
        format: 'gen9ou',
        version: '0.11.0',
        gamesPerMatchup: 2,
        parallelTables: 1,
        hardware: 'L4',
        startsAt: t0 + 86400,
        status: 'scheduled',
      });
      const vA = db.createSubmission({
        agentId: alpha.id, version: '1.0', package: 'oci',
        url: 'ghcr.io/pkmn/a:1.0', sha256: 'a'.repeat(64),
        ladderIds: [], tournamentIds: ['t-teams'], now: t0,
      });
      const vB = db.createSubmission({
        agentId: beta.id, version: '1.0', package: 'oci',
        url: 'ghcr.io/pkmn/b:1.0', sha256: 'b'.repeat(64),
        ladderIds: [], tournamentIds: ['t-teams'], now: t0,
      });
      db.db.prepare("UPDATE tournaments SET status = 'running' WHERE id = 't-teams'").run();
      db.upsertTournamentGame({
        id: 'tm-done',
        tournamentId: 't-teams',
        cycle: 1,
        matchupGame: 1,
        p1: {versionId: vA.id, team: 'Great Tusk|||protosynthesis|knockoff|||||||'},
        p2: {versionId: vB.id, team: 'Dragapult|||infiltrator|dracometeor|||||||'},
        status: 'completed',
        outcome: 'W',
        completedAt: t0 + 100,
      });
      db.upsertTournamentGame({
        id: 'tm-pending',
        tournamentId: 't-teams',
        cycle: 1,
        matchupGame: 2,
        p1: {versionId: vB.id, team: 'Kingambit|||supremeoverlord|kowtowcleave|||||||'},
        p2: {versionId: vA.id},
        status: 'pending',
      });
      db.upsertTournamentGame({
        id: 'tm-empty',
        tournamentId: 't-teams',
        cycle: 2,
        matchupGame: 1,
        p1: {versionId: vA.id},
        p2: {versionId: vB.id},
        status: 'completed',
        outcome: 'L',
        completedAt: t0 + 200,
      });

      const rows = db.getTournamentTeamOutcomes('t-teams');
      expect(rows).toHaveLength(1);
      expect(rows[0].p1Team).toContain('Great Tusk');
      expect(rows[0].p2Team).toContain('Dragapult');
    } finally {
      db.close();
    }
  });

  test('getTournamentEntriesForAgent aggregates Superfinal records across both slots', () => {
    const t0 = 1_760_000_000;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {alice: alice.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {bob: bob.2}}\n' +
        '- name: Gamma\n  active: 2026\n  arena: {qualified: true, owners: {carol: carol.3}}\n',
        undefined,
        t0
      );
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      const gamma = db.getAgentBySlug('gamma')!;
      db.upsertTournament({
        id: 't-sf',
        name: 'Superfinal Cup',
        format: 'gen9ou',
        version: '0.11.0',
        gamesPerMatchup: 2,
        parallelTables: 1,
        hardware: 'L4',
        startsAt: t0 + 86400,
        status: 'scheduled',
      });
      const mkVer = (agentId: number, ch: string) => db.createSubmission({
        agentId, version: '1.0', package: 'oci',
        url: `ghcr.io/pkmn/${ch}:1.0`, sha256: ch.repeat(64),
        ladderIds: [], tournamentIds: ['t-sf'], now: t0,
      });
      const vA = mkVer(alpha.id, 'a');
      const vB = mkVer(beta.id, 'b');
      const vG = mkVer(gamma.id, 'c');
      db.db.prepare(
        "UPDATE tournaments SET status = 'completed', completed_at = ? WHERE id = 't-sf'"
      ).run(t0 + 1000);
      db.upsertTournamentEntrant({
        tournamentId: 't-sf', agentId: alpha.id, versionId: vA.id, seed: 1, finalRank: 1,
      });
      db.upsertTournamentEntrant({
        tournamentId: 't-sf', agentId: beta.id, versionId: vB.id, seed: 2, finalRank: 2,
      });
      db.upsertTournamentEntrant({
        tournamentId: 't-sf', agentId: gamma.id, versionId: vG.id, seed: 3, finalRank: 3,
      });
      db.upsertTournamentGame({
        id: 'sf-1', tournamentId: 't-sf', stage: 'Superfinal', cycle: 1, matchupGame: 1,
        p1: {versionId: vA.id}, p2: {versionId: vB.id},
        status: 'completed', outcome: 'W', completedAt: t0 + 500,
      });
      db.upsertTournamentGame({
        id: 'sf-2', tournamentId: 't-sf', stage: 'Superfinal', cycle: 1, matchupGame: 2,
        p1: {versionId: vB.id}, p2: {versionId: vA.id},
        status: 'completed', outcome: 'L', completedAt: t0 + 600,
      });
      db.upsertTournamentGame({
        id: 'sf-3', tournamentId: 't-sf', stage: 'Superfinal', cycle: 2, matchupGame: 1,
        p1: {versionId: vA.id}, p2: {versionId: vB.id},
        status: 'completed', outcome: 'T', completedAt: t0 + 700,
      });
      db.upsertTournamentGame({
        id: 'sf-4', tournamentId: 't-sf', stage: 'Superfinal', cycle: 2, matchupGame: 2,
        p1: {versionId: vB.id}, p2: {versionId: vA.id},
        status: 'completed', outcome: 'W', completedAt: t0 + 800,
      });
      db.upsertTournamentGame({
        id: 'rr-1', tournamentId: 't-sf', stage: 'Round Robin', cycle: 1, matchupGame: 1,
        p1: {versionId: vA.id}, p2: {versionId: vG.id},
        status: 'completed', outcome: 'W', completedAt: t0 + 100,
      });

      const aEntries = db.getTournamentEntriesForAgent(alpha.id);
      const bEntries = db.getTournamentEntriesForAgent(beta.id);
      const gEntries = db.getTournamentEntriesForAgent(gamma.id);
      expect(aEntries[0].superfinal).toEqual({wins: 2, ties: 1, losses: 1});
      expect(bEntries[0].superfinal).toEqual({wins: 1, ties: 1, losses: 2});
      expect(gEntries[0].superfinal).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('getMatchBoundsByLadder returns earliest/latest completed timestamps per ladder', () => {
    const t0 = 1_760_000_000;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncLadders(undefined, t0);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {al: al.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {be: be.2}}\n',
        undefined,
        t0
      );
      const rby = db.getActiveLadderBySlot('rby')!;
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(rby.id);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders('alpha', ['rby'], t0);
      db.setAgentLadders('beta', ['rby'], t0);
      const v1 = db.createSubmission({
        agentId: alpha.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/a.tar.gz', sha256: 'a'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      const v2 = db.createSubmission({
        agentId: beta.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/b.tar.gz', sha256: 'b'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: t0 + 10});
      for (const [id, ts] of [['m-b', t0 + 500], ['m-a', t0 + 100], ['m-c', t0 + 900]] as const) {
        db.recordCompletedMatch({
          match: {
            id, ladderId: rby.id, p1VersionId: v1.id, p2VersionId: v2.id, seed: '1,2,3,4',
            game1Outcome: 'W', game2Outcome: 'L', category: 'WL',
            game1Turns: 10, game2Turns: 10, game1EndReason: 'win', game2EndReason: 'win',
            p1Game1PeakRam: 128, p1Game2PeakRam: 128, p2Game1PeakRam: 128, p2Game2PeakRam: 128,
            p1Game1BankSeconds: 100, p1Game2BankSeconds: 100,
            p2Game1BankSeconds: 100, p2Game2BankSeconds: 100,
            p1Game1MeanTurnMillis: 10, p1Game2MeanTurnMillis: 10,
            p2Game1MeanTurnMillis: 10, p2Game2MeanTurnMillis: 10,
            completedAt: ts,
          },
        });
      }
      const bounds = db.getMatchBoundsByLadder();
      expect(bounds.get(rby.id)).toEqual({firstAt: t0 + 100, lastAt: t0 + 900});
      expect(db.getMatchBoundsForLadder(rby.id)).toEqual({firstAt: t0 + 100, lastAt: t0 + 900});
      expect(db.getMatchBoundsForLadder('missing')).toBeUndefined();
    } finally {
      db.close();
    }
  });

  const createReplacementFixture = (t0 = 1_760_000_000) => {
    const db = new database.Database(':memory:', {now: t0});
    db.syncLadders(undefined, t0);
    db.syncProjectsFromYaml(
      '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {al: al.1}}\n' +
      '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {be: be.2}}\n',
      undefined,
      t0
    );
    const rby = db.getActiveLadderBySlot('rby')!;
    const sv = db.getActiveLadderBySlot('sv')!;
    db.db.prepare("UPDATE ladders SET status = 'active' WHERE id IN (?, ?)").run(rby.id, sv.id);
    const alpha = db.getAgentBySlug('alpha')!;
    const beta = db.getAgentBySlug('beta')!;
    db.setAgentLadders('alpha', ['rby', 'sv'], t0);
    db.setAgentLadders('beta', ['rby'], t0);

    const v1 = db.createSubmission({
      agentId: alpha.id, version: '1.0', package: 'bundle',
      url: 'https://example.com/1.tar.zst', sha256: 'a'.repeat(64),
      ladderIds: [rby.id, sv.id], now: t0,
    });
    db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});
    db.db.prepare(
      'UPDATE ladder_entries SET elo = 1600, se = 20, ranked_at = ?, matches = 80 ' +
      'WHERE version_id = ?'
    ).run(t0 + 100, v1.id);

    const t2 = t0 + database.COOLDOWN_SECONDS + 100;
    const v2 = db.createSubmission({
      agentId: alpha.id, version: '2.0', package: 'bundle',
      url: 'https://example.com/2.tar.zst', sha256: 'b'.repeat(64),
      ladderIds: [rby.id], now: t2,
    });
    db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: t2 + 10});
    db.db.prepare(
      'UPDATE ladder_entries SET elo = 1625, se = 29, ranked_at = ?, matches = 40 ' +
      'WHERE ladder_id = ? AND version_id = ?'
    ).run(t2 + 100, rby.id, v2.id);

    const betaV1 = db.createSubmission({
      agentId: beta.id, version: '1.0', package: 'bundle',
      url: 'https://example.com/b1.tar.zst', sha256: 'c'.repeat(64),
      ladderIds: [rby.id], now: t0,
    });
    db.applySubmissionStatus({versionId: betaV1.id, smokeStatus: 'passed', now: t0 + 10});

    return {db, t0, t2, rby, sv, alpha, beta, v1, v2, betaV1};
  };

  test('migration 0030-ladder-entry-events.sql is classified as additive', () => {
    const sql = fs.readFileSync(
      path.join(database.MIGRATION_DIR, '0030-ladder-entry-events.sql'),
      'utf8'
    );
    expect(database.classifyMigrationSql(sql)).toBe('additive');
  });

  test('migration 0030-ladder-entry-events.sql backfills existing entries', () => {
    const sql = fs.readFileSync(
      path.join(database.MIGRATION_DIR, '0030-ladder-entry-events.sql'),
      'utf8'
    );
    const t0 = 1_760_000_000;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncLadders(undefined, t0);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {al: al.1}}\n',
        undefined,
        t0
      );
      const rby = db.getActiveLadderBySlot('rby')!;
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders('alpha', ['rby'], t0);
      const v1 = db.createSubmission({
        agentId: alpha.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/1.tar.zst', sha256: 'a'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});
      db.retireLadderEntry(rby.id, alpha.slug, '1.0', t0 + 100);
      // Drop the table and re-run 0030 to verify backfill on a pre-0030 database.
      db.db.exec('DROP TABLE ladder_entry_events');
      db.db.exec(sql);
      const events = db.getLadderEntryEvents(rby.id);
      expect(events.map(e => ({versionId: e.versionId, event: e.event, at: e.at}))).toEqual([
        {versionId: v1.id, event: 'activated', at: t0 + 10},
        {versionId: v1.id, event: 'retired', at: t0 + 100},
      ]);
    } finally {
      db.close();
    }
  });

  test('getReplacementOptionsByLadder orders higher above lower by Elo', () => {
    const {db, rby, alpha, v1, v2} = createReplacementFixture();
    try {
      const rbyOpt = db.getReplacementOptionsByLadder(alpha.id, [rby.id]).get(rby.id)!;
      expect(rbyOpt.higher.versionId).toBe(v2.id);
      expect(rbyOpt.lower.versionId).toBe(v1.id);
      expect(rbyOpt.defaultRetireVersionId).toBe(v1.id);
    } finally {
      db.close();
    }
  });

  test('activateStagedVersion rejects untargeted ladder in retireByLadder', () => {
    const {db, t2, rby, sv, alpha, v1} = createReplacementFixture();
    try {
      const t3 = t2 + database.COOLDOWN_SECONDS + 100;
      const v3 = db.createSubmission({
        agentId: alpha.id, version: '3.0', package: 'bundle',
        url: 'https://example.com/3.tar.zst', sha256: 'd'.repeat(64),
        ladderIds: [rby.id], now: t3,
      });
      db.applySubmissionStatus({versionId: v3.id, smokeStatus: 'staged', now: t3 + 10});
      expect(() => db.activateStagedVersion({
        versionId: v3.id, agentId: alpha.id, retireByLadder: {[sv.id]: v1.id}, now: t3 + 20,
      })).toThrow(/untargeted ladder/);
    } finally {
      db.close();
    }
  });

  test('activateStagedVersion rejects foreign versionId in retireByLadder', () => {
    const {db, t2, rby, alpha, betaV1} = createReplacementFixture();
    try {
      const t3 = t2 + database.COOLDOWN_SECONDS + 100;
      const v3 = db.createSubmission({
        agentId: alpha.id, version: '3.0', package: 'bundle',
        url: 'https://example.com/3.tar.zst', sha256: 'd'.repeat(64),
        ladderIds: [rby.id], now: t3,
      });
      db.applySubmissionStatus({versionId: v3.id, smokeStatus: 'staged', now: t3 + 10});
      expect(() => db.activateStagedVersion({
        versionId: v3.id, agentId: alpha.id, retireByLadder: {[rby.id]: betaV1.id}, now: t3 + 20,
      })).toThrow(/not an active non-anchor version/);
    } finally {
      db.close();
    }
  });

  test('activateStagedVersion retires developer-chosen active version', () => {
    const {db, t2, rby, alpha, v1, v2} = createReplacementFixture();
    try {
      const t3 = t2 + database.COOLDOWN_SECONDS + 100;
      const v3 = db.createSubmission({
        agentId: alpha.id, version: '3.0', package: 'bundle',
        url: 'https://example.com/3.tar.zst', sha256: 'd'.repeat(64),
        ladderIds: [rby.id], now: t3,
      });
      db.applySubmissionStatus({versionId: v3.id, smokeStatus: 'staged', now: t3 + 10});
      const res = db.activateStagedVersion({
        versionId: v3.id, agentId: alpha.id, retireByLadder: {[rby.id]: v2.id}, now: t3 + 20,
      });
      expect(res.retiredByLadder[rby.id]).toBe(v2.id);
      const activeIds = db.getActiveEntriesForAgent(alpha.id)
        .filter(e => e.ladderId === rby.id)
        .map(e => e.versionId)
        .sort((a, b) => a - b);
      expect(activeIds).toEqual([v1.id, v3.id].sort((a, b) => a - b));
    } finally {
      db.close();
    }
  });

  test('replayLadderRatings preserves exact Top-1 clocks across retire/restore', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      const ladderId = 'gen9randombattle';
      const agent1 = db.getAgentBySlug('agent01')!;
      db.setLadderAnchor(ladderId, 'agent03', '1.0.0', now + 50);
      let ts = now + 100;
      let seq = 1;
      // Phase 1: Establish ranked ratings with v0 clearly #1, v1 #2, v2 #3.
      for (let round = 0; round < 35; round++) {
        for (const [i, j, cat] of [
          [versionIds[0], versionIds[1], round % 4 === 0 ? 'LL' : round % 4 === 1 ? 'WL' : 'WW'],
          [versionIds[0], versionIds[2], round % 5 === 0 ? 'LL' : round % 3 === 0 ? 'WL' : 'WW'],
          [versionIds[1], versionIds[2], round % 3 === 0 ? 'WW' : round % 3 === 1 ? 'LL' : 'WL'],
        ] as const) {
          ts += 1800;
          recordPair(db, `rr-p1-${seq++}`, i, j, cat, ts);
        }
      }

      // Admin-retire v0 (the #1 entry).
      const retireAt = ts + 600;
      db.retireLadderEntry(ladderId, agent1.slug, '1.0.0', retireAt);

      // Phase 2: Matches while v0 is retired (v1 holds #1 and accrues Top-1 clock).
      ts = retireAt;
      for (let round = 0; round < 10; round++) {
        ts += 1800;
        recordPair(db, `rr-p2-${seq++}`, versionIds[1], versionIds[2], 'WW', ts);
      }

      // Restore v0 via admin anchor assignment (v0 retakes #1 and resumes accruing Top-1 clock).
      const restoreAt = ts + 600;
      db.setLadderAnchor(ladderId, agent1.slug, '1.0.0', restoreAt);

      // Phase 3: More matches after restoration.
      ts = restoreAt;
      for (let round = 0; round < 10; round++) {
        ts += 1800;
        recordPair(db, `rr-p3-${seq++}`, versionIds[0], versionIds[1], 'WW', ts);
      }

      const selectEntries = () => db.db.prepare(`
        SELECT version_id, role, rank_current, top1_entered_at,
               top1_max_streak_seconds, top1_total_seconds, elo, se
        FROM ladder_entries
        WHERE ladder_id = ?
        ORDER BY version_id ASC
      `).all(ladderId) as Array<Record<string, unknown>>;
      const selectFamilies = () => db.db.prepare(`
        SELECT agent_id, top1_entered_at, top1_max_streak_seconds, top1_total_seconds
        FROM agent_ladder_stats
        WHERE ladder_id = ?
        ORDER BY agent_id ASC
      `).all(ladderId) as Array<Record<string, unknown>>;

      const liveEntries = selectEntries();
      const liveFamilies = selectFamilies();
      const liveSnaps = db.getRatingSnapshotsForLadder(ladderId);

      // Verify both v0 and v1 accrued positive Top-1 time across the retire/restore gap.
      const v0Live = liveEntries.find(r => r.version_id === versionIds[0])!;
      const v1Live = liveEntries.find(r => r.version_id === versionIds[1])!;
      expect(v0Live.top1_total_seconds as number).toBeGreaterThan(0);
      expect(v1Live.top1_total_seconds as number).toBeGreaterThan(0);

      db.replayLadderRatings(ladderId);

      const replayedEntries = selectEntries();
      const replayedFamilies = selectFamilies();
      const replayedSnaps = db.getRatingSnapshotsForLadder(ladderId);

      expect(replayedEntries).toHaveLength(liveEntries.length);
      for (let i = 0; i < liveEntries.length; i++) {
        expect(replayedEntries[i].version_id).toBe(liveEntries[i].version_id);
        expect(replayedEntries[i].role).toBe(liveEntries[i].role);
        expect(replayedEntries[i].rank_current).toBe(liveEntries[i].rank_current);
        expect(replayedEntries[i].top1_entered_at).toBe(liveEntries[i].top1_entered_at);
        expect(replayedEntries[i].top1_max_streak_seconds).toBe(
          liveEntries[i].top1_max_streak_seconds
        );
        expect(replayedEntries[i].top1_total_seconds).toBe(liveEntries[i].top1_total_seconds);
        expect(replayedEntries[i].elo as number).toBeCloseTo(liveEntries[i].elo as number, 8);
        expect(replayedEntries[i].se as number).toBeCloseTo(liveEntries[i].se as number, 8);
      }
      expect(replayedFamilies).toEqual(liveFamilies);
      expect(replayedSnaps).toHaveLength(liveSnaps.length);
    } finally {
      db.close();
    }
  });

  test('replayLadderRatings preserves Top-1 clocks after agent suspension', () => {
    const {db, versionIds, now} = createRankedField(3);
    try {
      const ladderId = 'gen9randombattle';
      db.setLadderAnchor(ladderId, 'agent03', '1.0.0', now + 50);
      let ts = now + 100;
      let seq = 1;
      for (let round = 0; round < 35; round++) {
        for (const [i, j, cat] of [
          [versionIds[0], versionIds[1], round % 4 === 0 ? 'LL' : round % 4 === 1 ? 'WL' : 'WW'],
          [versionIds[0], versionIds[2], round % 5 === 0 ? 'LL' : round % 3 === 0 ? 'WL' : 'WW'],
          [versionIds[1], versionIds[2], round % 3 === 0 ? 'WW' : round % 3 === 1 ? 'LL' : 'WL'],
        ] as const) {
          ts += 1800;
          recordPair(db, `susp-p1-${seq++}`, i, j, cat, ts);
        }
      }

      // Suspend agent01 (currently #1) by omitting it from projects.yml.
      const suspendAt = ts + 600;
      db.syncProjectsFromYaml(
        '- name: Agent02\n  active: 2026\n  arena: {qualified: true, owners: {a2: a2.2}}\n' +
        '- name: Agent03\n  active: 2026\n  arena: {qualified: true, owners: {a3: a3.3}}\n',
        undefined,
        suspendAt
      );

      const eventsAfterSuspend = db.getLadderEntryEvents(ladderId)
        .filter(e => e.versionId === versionIds[0]);
      expect(eventsAfterSuspend.some(e => e.event === 'retired' && e.at === suspendAt)).toBe(true);

      ts = suspendAt;
      for (let round = 0; round < 8; round++) {
        ts += 1800;
        recordPair(db, `susp-p2-${seq++}`, versionIds[1], versionIds[2], 'WW', ts);
      }

      const selectTop1 = () => db.db.prepare(`
        SELECT version_id, role, top1_entered_at, top1_max_streak_seconds, top1_total_seconds
        FROM ladder_entries
        WHERE ladder_id = ?
        ORDER BY version_id ASC
      `).all(ladderId);
      const liveRows = selectTop1();

      db.replayLadderRatings(ladderId);
      expect(selectTop1()).toEqual(liveRows);
    } finally {
      db.close();
    }
  });

  test('archiving a ladder records retired lifecycle events for active entries', () => {
    const {db, versionIds, now} = createRankedField(2);
    try {
      const ladderId = 'gen9randombattle';
      const archiveAt = now + 1000;
      db.setLadderStatus(ladderId, 'archived', archiveAt);
      const retiredEvents = db.getLadderEntryEvents(ladderId)
        .filter(e => e.event === 'retired' && e.at === archiveAt)
        .map(e => e.versionId)
        .sort((a, b) => a - b);
      expect(retiredEvents).toEqual(versionIds.slice().sort((a, b) => a - b));
    } finally {
      db.close();
    }
  });

  test('getReplacementOptionsByLadder defaults to older versionId on exact ties', () => {
    const t0 = 1_760_000_000;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncLadders(undefined, t0);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {al: al.1}}\n',
        undefined,
        t0
      );
      const rby = db.getActiveLadderBySlot('rby')!;
      db.db.prepare("UPDATE ladders SET status = 'upcoming' WHERE id = ?").run(rby.id);
      const alpha = db.getAgentBySlug('alpha')!;
      db.setAgentLadders('alpha', ['rby'], t0);
      const v1 = db.createSubmission({
        agentId: alpha.id, version: '1.0', package: 'bundle',
        url: 'https://example.com/1.tar.zst', sha256: 'a'.repeat(64),
        ladderIds: [rby.id], now: t0,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 10});

      const t2 = t0 + database.COOLDOWN_SECONDS + 100;
      const v2 = db.createSubmission({
        agentId: alpha.id, version: '2.0', package: 'bundle',
        url: 'https://example.com/2.tar.zst', sha256: 'b'.repeat(64),
        ladderIds: [rby.id], now: t2,
      });
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: t2 + 10});

      const opt = db.getReplacementOptionsByLadder(alpha.id, [rby.id]).get(rby.id)!;
      expect(opt.defaultRetireVersionId).toBe(v1.id);
      expect(opt.lower.versionId).toBe(v1.id);
      expect(opt.higher.versionId).toBe(v2.id);

      const t3 = t2 + database.COOLDOWN_SECONDS + 100;
      const v3 = db.createSubmission({
        agentId: alpha.id, version: '3.0', package: 'bundle',
        url: 'https://example.com/3.tar.zst', sha256: 'c'.repeat(64),
        ladderIds: [rby.id], now: t3,
      });
      db.applySubmissionStatus({versionId: v3.id, smokeStatus: 'staged', now: t3 + 10});
      const activated = db.activateStagedVersion({
        versionId: v3.id, agentId: alpha.id, now: t3 + 20,
      });
      expect(activated.retiredByLadder[rby.id]).toBe(opt.defaultRetireVersionId);
    } finally {
      db.close();
    }
  });

  test('recomputeLadderRatings preserves frozen GXE on archived ladders', () => {
    const t0 = 1_760_000_000;
    const db = new database.Database(':memory:', {now: t0});
    try {
      db.syncLadders(undefined, t0);
      db.syncProjectsFromYaml(
        '- name: Alpha\n  active: 2026\n  arena: {qualified: true, owners: {a: a.1}}\n' +
        '- name: Beta\n  active: 2026\n  arena: {qualified: true, owners: {b: b.2}}\n' +
        '- name: Gamma\n  active: 2026\n  arena: {qualified: true, owners: {c: c.3}}\n',
        undefined,
        t0
      );
      const rand = db.getActiveLadderBySlot('rand')!;
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(rand.id);
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      const gamma = db.getAgentBySlug('gamma')!;
      db.setAgentLadders('alpha', ['rand'], t0);
      db.setAgentLadders('beta', ['rand'], t0);
      db.setAgentLadders('gamma', ['rand'], t0);
      const enroll = (agentId: number, ch: string) => {
        const sub = db.createSubmission({
          agentId, version: '1.0.0', package: 'bundle',
          url: `https://example.com/${ch}.tar.zst`, sha256: ch.repeat(64),
          ladderIds: [rand.id], now: t0,
        });
        db.applySubmissionStatus({versionId: sub.id, smokeStatus: 'passed', now: t0 + 10});
        return sub.id;
      };
      const aId = enroll(alpha.id, 'a');
      const bId = enroll(beta.id, 'b');
      const gId = enroll(gamma.id, 'c');
      db.setLadderAnchor(rand.id, 'beta', '1.0.0', t0 + 20);
      const recordFrozenMatch = (
        id: string,
        p1VersionId: number,
        p2VersionId: number,
        g2: 'W' | 'L',
        completedAt: number
      ) => {
        db.recordCompletedMatch({
          match: {
            id, ladderId: rand.id, p1VersionId, p2VersionId,
            seed: '1,2,3,4', game1Outcome: 'W', game2Outcome: g2,
            category: g2 === 'W' ? 'WW' : 'WL',
            game1Turns: 10, game2Turns: 10, game1EndReason: 'normal', game2EndReason: 'normal',
            p1Game1PeakRam: 400, p1Game2PeakRam: 400, p2Game1PeakRam: 400, p2Game2PeakRam: 400,
            p1Game1BankSeconds: 120, p1Game2BankSeconds: 120,
            p2Game1BankSeconds: 120, p2Game2BankSeconds: 120,
            p1Game1MeanTurnMillis: 50, p1Game2MeanTurnMillis: 50,
            p2Game1MeanTurnMillis: 60, p2Game2MeanTurnMillis: 60,
            completedAt,
          },
        });
      };
      for (let k = 0; k < 10; k++) {
        recordFrozenMatch(`arch-gxe-ab-${k}`, aId, bId, k % 2 === 0 ? 'W' : 'L', t0 + 100 + k * 60);
        recordFrozenMatch(`arch-gxe-ag-${k}`, aId, gId, 'W', t0 + 130 + k * 60);
      }
      // Retire weak Gamma before archiving so pre-archive GXE reflects only Alpha + Beta.
      db.retireLadderEntry(rand.id, 'gamma', '1.0.0', t0 + 1000);
      const preArchiveGxe = db.getLeaderboardEntries(rand.id).find(e => e.versionId === aId)!.gxe;
      db.setLadderStatus(rand.id, 'settling', t0 + 1100);
      db.setLadderStatus(rand.id, 'archived', t0 + 1200);
      db.recomputeLadderRatings(rand.id, t0 + 1300);
      const postRecomputeGxe =
        db.getLeaderboardEntries(rand.id).find(e => e.versionId === aId)!.gxe;
      expect(postRecomputeGxe).toBeCloseTo(preArchiveGxe, 8);
    } finally {
      db.close();
    }
  });

  const createCappedTournamentFixture = () => {
    const db = new database.Database(':memory:');
    const now = 1_760_000_000;
    db.syncProjectsFromYaml([
      '- name: Alpha',
      '  arena:',
      '    owners:',
      '      alice: alice.1',
      '- name: Beta',
      '  arena:',
      '    owners:',
      '      bob: bob.2',
      '- name: Gamma',
      '  arena:',
      '    owners:',
      '      carol: carol.3',
      '- name: Delta',
      '  arena:',
      '    owners:',
      '      dave: dave.4',
    ].join('\n'), undefined, now);
    db.upsertTournament({
      id: 'cap1',
      name: 'Tournament #1: Capped VGC',
      format: 'gen9championsvgc2026regmc',
      version: '0.11.0',
      rulesJson: JSON.stringify(['Open Team Sheets', 'Best-of-3']),
      gamesPerMatchup: 4,
      batchSize: 4,
      superfinalPoints: 20,
      maxEntrants: 2,
      parallelTables: 2,
      hardware: 'GCP L4',
      status: 'scheduled',
      startsAt: now + 86400 * 7,
    });
    const alpha = db.getAgentBySlug('alpha')!;
    const beta = db.getAgentBySlug('beta')!;
    const gamma = db.getAgentBySlug('gamma')!;
    const delta = db.getAgentBySlug('delta')!;
    const submitFor = (agentId: number, ch: string, ts: number) => db.createSubmission({
      agentId,
      version: '1.0',
      package: 'oci',
      url: `ghcr.io/pkmn/a${agentId}:1.0`,
      sha256: ch.repeat(64),
      ladderIds: [],
      tournamentIds: ['cap1'],
      now: ts,
    });
    return {db, now, alpha, beta, gamma, delta, submitFor};
  };

  test('persists tournament superfinalPoints alongside maxEntrants', () => {
    const {db} = createCappedTournamentFixture();
    try {
      const saved = db.getTournament('cap1')!;
      expect(saved.superfinalPoints).toBe(20);
      expect(saved.maxEntrants).toBe(2);
    } finally {
      db.close();
    }
  });

  test('blocks createSubmission once tournament reaches maxEntrants', () => {
    const {db, now, alpha, beta, delta, submitFor} = createCappedTournamentFixture();
    try {
      const vA = submitFor(alpha.id, 'a', now);
      const vB = submitFor(beta.id, 'b', now + 1);
      db.applySubmissionStatus({versionId: vA.id, smokeStatus: 'passed', now: now + 6});
      db.applySubmissionStatus({versionId: vB.id, smokeStatus: 'passed', now: now + 7});

      const deltaStatus = db.computeAgentTournamentStatuses(delta.id, now + 10)[0];
      expect(deltaStatus.canSubmit).toBe(false);
      expect(deltaStatus.entrantCount).toBe(2);
      expect(deltaStatus.maxEntrants).toBe(2);
      expect(deltaStatus.reason).toContain('full (2/2 entrants)');
      expect(() => submitFor(delta.id, 'd', now + 10)).toThrow(/full \(2\/2 entrants\)/);
    } finally {
      db.close();
    }
  });

  test('blocks activateStagedVersion once tournament reaches maxEntrants', () => {
    const {db, now, alpha, beta, gamma, submitFor} = createCappedTournamentFixture();
    try {
      const vA = submitFor(alpha.id, 'a', now);
      const vB = submitFor(beta.id, 'b', now + 1);
      const vC = submitFor(gamma.id, 'c', now + 2);
      db.applySubmissionStatus({versionId: vC.id, smokeStatus: 'staged', now: now + 5});
      db.applySubmissionStatus({versionId: vA.id, smokeStatus: 'passed', now: now + 6});
      db.applySubmissionStatus({versionId: vB.id, smokeStatus: 'passed', now: now + 7});

      expect(() => db.activateStagedVersion({
        versionId: vC.id,
        agentId: gamma.id,
        now: now + 12,
      })).toThrow(/full \(2\/2 entrants\)/);
      expect(db.getTournamentEntrants('cap1')).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  test('skips enrollment on direct smoke pass when tournament maxEntrants is full', () => {
    const {db, now, alpha, beta, gamma, submitFor} = createCappedTournamentFixture();
    try {
      const vA = submitFor(alpha.id, 'a', now);
      const vB = submitFor(beta.id, 'b', now + 1);
      const vC = submitFor(gamma.id, 'c', now + 2);
      db.applySubmissionStatus({versionId: vA.id, smokeStatus: 'passed', now: now + 6});
      db.applySubmissionStatus({versionId: vB.id, smokeStatus: 'passed', now: now + 7});
      db.applySubmissionStatus({versionId: vC.id, smokeStatus: 'passed', now: now + 8});
      const entrants = db.getTournamentEntrants('cap1');
      expect(entrants.map(e => e.agentSlug)).toEqual(['alpha', 'beta']);
    } finally {
      db.close();
    }
  });

  test('seeds Bo3 tournament entrants from base continuous ladder Elo', () => {
    const db = new database.Database(':memory:');
    try {
      const now = 1_760_000_000;
      db.syncProjectsFromYaml([
        '- name: Alpha',
        '  arena: {owners: {alice: alice.1}}',
        '- name: Beta',
        '  arena: {owners: {bob: bob.2}}',
      ].join('\n'), undefined, now);
      db.syncLaddersFromYaml([
        '- name: Reg M-D',
        '  id: gen9championsvgc2026regmd',
        '  format: gen9championsvgc2026regmd',
        '  version: 0.11.3',
        '  team: pools',
        '  teams: 20',
        '  status: active',
      ].join('\n'), now);
      db.upsertTournament({
        id: 'bo3seed',
        name: 'Tournament #1: VGC 2026 Reg M-D OTS (Bo3)',
        format: 'Gen9ChampionsVGC2026RegMDBo3@@@Force Open Team Sheets',
        version: '0.11.3',
        gamesPerMatchup: 4,
        batchSize: 4,
        parallelTables: 2,
        hardware: 'GCP L4',
        status: 'scheduled',
        startsAt: now + 86400 * 7,
      });
      const alpha = db.getAgentBySlug('alpha')!;
      const beta = db.getAgentBySlug('beta')!;
      db.setAgentLadders('alpha', ['vgc']);
      db.setAgentLadders('beta', ['vgc']);
      const vAlphaLadder = db.createSubmission({
        agentId: alpha.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/a.tar.zst',
        sha256: 'a'.repeat(64),
        ladderIds: ['gen9championsvgc2026regmd'],
        now,
      });
      const vBetaLadder = db.createSubmission({
        agentId: beta.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/b.tar.zst',
        sha256: 'b'.repeat(64),
        ladderIds: ['gen9championsvgc2026regmd'],
        now,
      });
      db.applySubmissionStatus({versionId: vAlphaLadder.id, smokeStatus: 'passed', now});
      db.applySubmissionStatus({versionId: vBetaLadder.id, smokeStatus: 'passed', now});
      db.db.prepare(
        'UPDATE ladder_entries SET elo = 1480, se = 20, ranked_at = ? WHERE version_id = ?'
      ).run(now, vAlphaLadder.id);
      db.db.prepare(
        'UPDATE ladder_entries SET elo = 1690, se = 20, ranked_at = ? WHERE version_id = ?'
      ).run(now, vBetaLadder.id);

      const vAlphaTour = db.createSubmission({
        agentId: alpha.id,
        version: '1.0-t',
        package: 'oci',
        url: 'ghcr.io/pkmn/alpha:1.0-t',
        sha256: 'c'.repeat(64),
        ladderIds: [],
        tournamentIds: ['bo3seed'],
        now: now + 1,
      });
      const vBetaTour = db.createSubmission({
        agentId: beta.id,
        version: '1.0-t',
        package: 'oci',
        url: 'ghcr.io/pkmn/beta:1.0-t',
        sha256: 'd'.repeat(64),
        ladderIds: [],
        tournamentIds: ['bo3seed'],
        now: now + 2,
      });
      db.applySubmissionStatus({versionId: vAlphaTour.id, smokeStatus: 'passed', now: now + 3});
      db.applySubmissionStatus({versionId: vBetaTour.id, smokeStatus: 'passed', now: now + 4});
      db.seedTournamentEntrants('bo3seed');

      const seeded = db.getTournamentEntrants('bo3seed');
      expect(seeded.map(e => [e.seed, e.agentSlug])).toEqual([
        [1, 'beta'],
        [2, 'alpha'],
      ]);
    } finally {
      db.close();
    }
  });
});

describe('ps_ladders', () => {
  test('getPsLadders returns an empty list when no snapshot exists', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      const rby = db.getActiveLadderBySlot('rby')!;
      expect(db.getPsLadders(rby.id)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('getPsLadders orders multiple ranks ascending', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      const rby = db.getActiveLadderBySlot('rby')!;
      db.upsertPsLadder({
        ladderId: rby.id,
        rank: 100,
        format: 'gen1ou',
        elo: 1488,
        rpr: 1712,
        rprd: 38,
        gxe: 75.5,
        username: 'TaurosLead',
        fetchedAt: 1_760_000_000,
      });
      db.upsertPsLadder({
        ladderId: rby.id,
        rank: 1,
        format: 'gen1ou',
        elo: 1612.2,
        rpr: 1785.9,
        rprd: 32.1,
        gxe: 81.9,
        username: 'SpaceHunterX',
        fetchedAt: 1_760_000_000,
      });
      expect(db.getPsLadders(rby.id).map(r => r.rank)).toEqual([1, 100]);
    } finally {
      db.close();
    }
  });

  test('upsertPsLadder replaces existing snapshot on (ladder_id, rank) conflict', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      const rby = db.getActiveLadderBySlot('rby')!;
      db.upsertPsLadder({
        ladderId: rby.id,
        rank: 1,
        format: 'gen1ou',
        elo: 1612.2,
        rpr: 1785.9,
        rprd: 32.1,
        gxe: 81.9,
        username: 'SpaceHunterX',
        fetchedAt: 1_760_000_000,
      });
      db.upsertPsLadder({
        ladderId: rby.id,
        rank: 100,
        format: 'gen1ou',
        elo: 1488,
        rpr: 1712,
        rprd: 38,
        gxe: 75.5,
        username: 'TaurosLead',
        fetchedAt: 1_760_000_000,
      });
      db.upsertPsLadder({
        ladderId: rby.id,
        rank: 1,
        format: 'gen1ou',
        elo: 1650,
        rpr: 1805,
        rprd: 30,
        gxe: 83.4,
        username: 'UpdatedPlayer',
        fetchedAt: 1_760_003_600,
      });
      expect(db.getAllPsLadders()).toEqual([
        expect.objectContaining({
          ladderId: rby.id,
          rank: 1,
          elo: 1650,
          username: 'UpdatedPlayer',
        }),
        expect.objectContaining({
          ladderId: rby.id,
          rank: 100,
          elo: 1488,
          username: 'TaurosLead',
        }),
      ]);
    } finally {
      db.close();
    }
  });

  test('replacePsLadders atomically drops stale ranks for a ladder', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      const rby = db.getActiveLadderBySlot('rby')!;
      db.replacePsLadders(rby.id, [
        {
          rank: 1, format: 'gen1ou', elo: 1612, rpr: 1786, rprd: 32, gxe: 81.9,
          username: 'TopOne', fetchedAt: 1_760_000_000,
        },
        {
          rank: 100, format: 'gen1ou', elo: 1488, rpr: 1712, rprd: 38, gxe: 75.5,
          username: 'TopHundred', fetchedAt: 1_760_000_000,
        },
      ]);
      expect(db.getPsLadders(rby.id).map(r => r.rank)).toEqual([1, 100]);
      db.replacePsLadders(rby.id, [
        {
          rank: 1, format: 'gen1ou', elo: 1620, rpr: 1790, rprd: 31, gxe: 82.3,
          username: 'NewTop', fetchedAt: 1_760_003_600,
        },
        {
          rank: 10, format: 'gen1ou', elo: 1540, rpr: 1760, rprd: 35, gxe: 79.9,
          username: 'NewTen', fetchedAt: 1_760_003_600,
        },
      ]);
      expect(db.getPsLadders(rby.id)).toEqual([
        expect.objectContaining({rank: 1, username: 'NewTop'}),
        expect.objectContaining({rank: 10, username: 'NewTen'}),
      ]);
    } finally {
      db.close();
    }
  });

  test('deleting a ladder cascades to ps_ladders', () => {
    const db = new database.Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      const rby = db.getActiveLadderBySlot('rby')!;
      db.upsertPsLadder({
        ladderId: rby.id,
        rank: 1,
        format: 'gen1ou',
        elo: 1612,
        rpr: 1786,
        rprd: 32,
        gxe: 81.9,
        username: 'SpaceHunterX',
        fetchedAt: 1_760_000_000,
      });
      db.db.prepare('DELETE FROM ladders WHERE id = ?').run(rby.id);
      expect(db.getPsLadders(rby.id)).toEqual([]);
    } finally {
      db.close();
    }
  });
});
