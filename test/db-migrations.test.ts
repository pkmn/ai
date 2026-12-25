import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as database from '../db';
import {root} from '../static/util';
import {runPkmnCli} from '../tools/pkmn';

import {
  PRE_0041_MATCHES_SQL,
  compareDatabaseSchemas,
  restoreLegacyAgentStreakCols,
  restorePre0041LaddersSchema,
  restorePreWeightSchema,
} from './schema-helpers';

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
      'match-games.sql',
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
      if (!file.endsWith('.sql') || file === 'match-games.sql') continue;
      let content = file === 'matches.sql'
        ? PRE_0041_MATCHES_SQL
        : fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
      if (file === 'ladders.sql') content = restorePre0041LaddersSchema(content);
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
        file === '0037-drop-pinned-ladder.sql' ||
        file === '0041-match-games.sql' ||
        file === '0042-byot-ladders-and-normalized-matches.sql'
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
        file === 'match-games.sql' ||
        file === 'pool-roster-exposure.sql' ||
        !file.endsWith('.sql')
      ) {
        continue;
      }
      let sql = file === 'matches.sql'
        ? PRE_0041_MATCHES_SQL
        : fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
      if (file === 'ladders.sql') sql = restorePre0041LaddersSchema(sql);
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
        '0041-match-games.sql',
        '0042-byot-ladders-and-normalized-matches.sql',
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
            category: 'LW',
            games: [
              {
                gameNumber: 1,
                seed: '1,2,3,4',
                outcome: 'L',
                turns: 12,
                endReason: 'invalid-choice',
                p1: {peakRam: 200, bankSeconds: 100, meanTurnMillis: 50, cpuCores: 6.1},
                p2: {peakRam: 150, bankSeconds: 120, meanTurnMillis: 40, cpuCores: 1.1},
              },
              {
                gameNumber: 2,
                seed: '1,2,3,4',
                outcome: 'W',
                turns: 20,
                endReason: 'win',
                p1: {peakRam: 220, bankSeconds: 110, meanTurnMillis: 60, cpuCores: 6.7},
                p2: {peakRam: 160, bankSeconds: 130, meanTurnMillis: 45, cpuCores: 1.3},
              },
            ],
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

  test('migrations 0041–0042 normalize matches into match_games preserving telemetry', () => {
    const sql41 = fs.readFileSync(root('db', 'migration', '0041-match-games.sql'), 'utf8');
    const sql42 = fs.readFileSync(
      root('db', 'migration', '0042-byot-ladders-and-normalized-matches.sql'),
      'utf8'
    );
    expect(database.classifyMigrationSql(sql41)).toBe('additive');
    expect(database.classifyMigrationSql(sql42)).toBe('destructive');

    const preSchemaDir = path.join(tmpDir, 'pre-schema-0041');
    const preMigrationDir = path.join(tmpDir, 'pre-migration-0041');
    fs.mkdirSync(preSchemaDir, {recursive: true});
    fs.mkdirSync(preMigrationDir, {recursive: true});
    for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
      if (!file.endsWith('.sql') || file === 'match-games.sql') continue;
      let content = file === 'matches.sql'
        ? PRE_0041_MATCHES_SQL
        : fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
      if (file === 'ladders.sql') content = restorePre0041LaddersSchema(content);
      fs.writeFileSync(path.join(preSchemaDir, file), content);
    }
    for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
      if (
        file === '0041-match-games.sql' ||
        file === '0042-byot-ladders-and-normalized-matches.sql'
      ) continue;
      fs.copyFileSync(
        path.join(database.MIGRATION_DIR, file),
        path.join(preMigrationDir, file)
      );
    }

    const now = 1_760_000_000;
    const dbFile = path.join(tmpDir, 'norm-0041.sqlite');
    const preDb = new database.Database(dbFile, {
      schemaDir: preSchemaDir,
      migrationDir: preMigrationDir,
      now,
    });
    preDb.syncLadders(database.LADDERS_FILE, now - 1000);
    preDb.syncProjectsFromYaml(`
      - name: Alpha
        active: 2026
        arena: {owners: {alice: alice.1001}}
      - name: Beta
        active: 2026
        arena: {owners: {bob: bob.1002}}
    `, undefined, now - 1000);
    const alpha = preDb.getAgentBySlug('alpha')!;
    const beta = preDb.getAgentBySlug('beta')!;
    const lid = 'gen1ou20261109';
    preDb.db.prepare(`
      INSERT INTO agent_versions (
        id, agent_id, version, package, url, sha256, ladders_json, tournaments_json,
        smoke_status, submitted_at, activated_at, notified
      ) VALUES
        (1, ?, '1.0', 'bundle', 'https://example.com/a.tar.zst', ?, ?, '[]', 'passed', ?, ?, 1),
        (2, ?, '1.0', 'bundle', 'https://example.com/b.tar.zst', ?, ?, '[]', 'passed', ?, ?, 1)
    `).run(
      alpha.id, 'a'.repeat(64), JSON.stringify([lid]), now - 900, now - 900,
      beta.id, 'b'.repeat(64), JSON.stringify([lid]), now - 900, now - 900
    );
    const g1P1Mon = JSON.stringify([{percent: 82, color: 'green'}]);
    const g1Hist = JSON.stringify([{turn: 1, p1: 0.65, p2: 0.35}]);
    preDb.db.prepare(`
      INSERT INTO matches (
        id, ladder_id, p1_version_id, p2_version_id, seed,
        game1_outcome, game2_outcome, category,
        game1_turns, game2_turns, game1_end_reason, game2_end_reason,
        p1_game1_peak_ram, p1_game2_peak_ram, p2_game1_peak_ram, p2_game2_peak_ram,
        p1_game1_bank_seconds, p1_game2_bank_seconds,
        p2_game1_bank_seconds, p2_game2_bank_seconds,
        p1_game1_init_millis, p1_game2_init_millis,
        p2_game1_init_millis, p2_game2_init_millis,
        p1_game1_team_preview_millis, p1_game2_team_preview_millis,
        p2_game1_team_preview_millis, p2_game2_team_preview_millis,
        p1_game1_mean_turn_millis, p1_game2_mean_turn_millis,
        p2_game1_mean_turn_millis, p2_game2_mean_turn_millis,
        p1_game1_cpu_cores, p1_game2_cpu_cores, p2_game1_cpu_cores, p2_game2_cpu_cores,
        p1_game1_gpu_percent, p1_game2_gpu_percent, p2_game1_gpu_percent, p2_game2_gpu_percent,
        p1_game1_pokemon, game1_win_history,
        p1_elo_before, p1_elo_after, p2_elo_before, p2_elo_after,
        started_at, game1_duration_millis, game2_duration_millis, completed_at
      ) VALUES (
        'm-norm-1', ?, 1, 2, '1,2,3,4',
        'W', 'W', 'WW',
        21, 19, 'win', 'timeout',
        512, 520, 400, 410,
        140, 130, 120, 0,
        250, 260, 180, 190,
        300, 310, 200, 210,
        45, 55, 65, 75,
        2.1, 2.3, 1.2, 1.4,
        80, 82, 0, 0,
        ?, ?,
        1500, 1520, 1500, 1480,
        ?, 45000, 55000, ?
      )
    `).run(lid, g1P1Mon, g1Hist, now - 100, now);
    preDb.close();

    const migrated = new database.Database(dbFile, {now});
    const fresh = new database.Database(':memory:', {now});
    try {
      expect(compareDatabaseSchemas(migrated.db, fresh.db)).toEqual([]);
      expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      const m = migrated.getMatch('m-norm-1')!;
      expect(m.outcome).toBe('W');
      expect(m.category).toBe('WW');
      expect(m.games).toHaveLength(2);
      expect(m.games[0].seed).toBe('1,2,3,4');
      expect(m.games[0].durationMillis).toBe(45_000);
      expect(m.games[0].p1.pokemon).toEqual([{percent: 82, color: 'green'}]);
      expect(m.games[0].winHistory).toEqual([{turn: 1, p1: 0.65, p2: 0.35}]);
      expect(m.games[0].p1.cpuCores).toBe(2.1);
      expect(m.games[0].p1.gpuPercent).toBe(80);
      expect(m.games[1].endReason).toBe('timeout');
      expect(m.games[1].durationMillis).toBe(55_000);
      expect(m.p1.eloAfter).toBe(1520);
    } finally {
      migrated.close();
      fresh.close();
    }
  });

  test('migration 0042 allows syncing byot ladders on migrated databases', () => {
    const preSchemaDir = path.join(tmpDir, 'pre-schema-0042-byot');
    const preMigrationDir = path.join(tmpDir, 'pre-migration-0042-byot');
    fs.mkdirSync(preSchemaDir, {recursive: true});
    fs.mkdirSync(preMigrationDir, {recursive: true});
    for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
      if (!file.endsWith('.sql') || file === 'match-games.sql') continue;
      let content = file === 'matches.sql'
        ? PRE_0041_MATCHES_SQL
        : fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
      if (file === 'ladders.sql') content = restorePre0041LaddersSchema(content);
      fs.writeFileSync(path.join(preSchemaDir, file), content);
    }
    for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
      if (
        file === '0041-match-games.sql' ||
        file === '0042-byot-ladders-and-normalized-matches.sql'
      ) continue;
      fs.copyFileSync(
        path.join(database.MIGRATION_DIR, file),
        path.join(preMigrationDir, file)
      );
    }
    const now = 1_760_000_000;
    const dbFile = path.join(tmpDir, 'byot-0042.sqlite');
    const preDb = new database.Database(dbFile, {
      schemaDir: preSchemaDir,
      migrationDir: preMigrationDir,
      now,
    });
    preDb.syncLadders(database.LADDERS_FILE, now - 1000);
    preDb.close();

    const migrated = new database.Database(dbFile, {now});
    try {
      migrated.syncLaddersFromYaml(`
- name: VGC
  format: gen9championsvgc2026regmdbo3
  id: gen9championsvgc2026regmdbo3
  team: byot
  status: active
`, now + 10);
      const bo3 = migrated.getLadder('gen9championsvgc2026regmdbo3')!;
      expect(bo3.team).toBe('byot');
      expect(bo3.bestOf).toBe(3);
      expect(bo3.min).toBe(2);
    } finally {
      migrated.close();
    }
  });

  test('migrations 0041–0042 map all 9 blind-pair categories with nullable columns', () => {
    const preSchemaDir = path.join(tmpDir, 'pre-schema-0041-cats');
    const preMigrationDir = path.join(tmpDir, 'pre-migration-0041-cats');
    fs.mkdirSync(preSchemaDir, {recursive: true});
    fs.mkdirSync(preMigrationDir, {recursive: true});
    for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
      if (!file.endsWith('.sql') || file === 'match-games.sql') continue;
      let content = file === 'matches.sql'
        ? PRE_0041_MATCHES_SQL
        : fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
      if (file === 'ladders.sql') content = restorePre0041LaddersSchema(content);
      fs.writeFileSync(path.join(preSchemaDir, file), content);
    }
    for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
      if (
        file === '0041-match-games.sql' ||
        file === '0042-byot-ladders-and-normalized-matches.sql'
      ) continue;
      fs.copyFileSync(
        path.join(database.MIGRATION_DIR, file),
        path.join(preMigrationDir, file)
      );
    }
    const now = 1_760_000_000;
    const dbFile = path.join(tmpDir, 'cats-0041.sqlite');
    const preDb = new database.Database(dbFile, {
      schemaDir: preSchemaDir,
      migrationDir: preMigrationDir,
      now,
    });
    preDb.syncLadders(database.LADDERS_FILE, now - 1000);
    preDb.syncProjectsFromYaml(`
      - name: Alpha
        active: 2026
        arena: {owners: {alice: alice.1001}}
      - name: Beta
        active: 2026
        arena: {owners: {bob: bob.1002}}
    `, undefined, now - 1000);
    const alpha = preDb.getAgentBySlug('alpha')!;
    const beta = preDb.getAgentBySlug('beta')!;
    const lid = 'gen1ou20261109';
    preDb.db.prepare(`
      INSERT INTO agent_versions (
        id, agent_id, version, package, url, sha256, ladders_json, tournaments_json,
        smoke_status, submitted_at, activated_at, notified
      ) VALUES
        (1, ?, '1.0', 'bundle', 'https://example.com/a.tar.zst', ?, ?, '[]', 'passed', ?, ?, 1),
        (2, ?, '1.0', 'bundle', 'https://example.com/b.tar.zst', ?, ?, '[]', 'passed', ?, ?, 1)
    `).run(
      alpha.id, 'a'.repeat(64), JSON.stringify([lid]), now - 900, now - 900,
      beta.id, 'b'.repeat(64), JSON.stringify([lid]), now - 900, now - 900
    );
    const cases: Array<[string, 'W' | 'L' | 'T', 'W' | 'L' | 'T', 'W' | 'L' | 'T']> = [
      ['WW', 'W', 'W', 'W'],
      ['WT', 'W', 'T', 'W'],
      ['TW', 'T', 'W', 'W'],
      ['WL', 'W', 'L', 'T'],
      ['LW', 'L', 'W', 'T'],
      ['TT', 'T', 'T', 'T'],
      ['TL', 'T', 'L', 'L'],
      ['LT', 'L', 'T', 'L'],
      ['LL', 'L', 'L', 'L'],
    ];
    const insertPre = preDb.db.prepare(`
      INSERT INTO matches (
        id, ladder_id, p1_version_id, p2_version_id, seed,
        game1_outcome, game2_outcome, category,
        game1_turns, game2_turns, game1_end_reason, game2_end_reason,
        p1_game1_peak_ram, p1_game2_peak_ram, p2_game1_peak_ram, p2_game2_peak_ram,
        p1_game1_bank_seconds, p1_game2_bank_seconds,
        p2_game1_bank_seconds, p2_game2_bank_seconds,
        p1_game1_init_millis, p1_game2_init_millis,
        p2_game1_init_millis, p2_game2_init_millis,
        p1_game1_mean_turn_millis, p1_game2_mean_turn_millis,
        p2_game1_mean_turn_millis, p2_game2_mean_turn_millis,
        completed_at
      ) VALUES (
        ?, ?, 1, 2, '1,2,3,4',
        ?, ?, ?,
        12, 14, 'win', 'win',
        256, 256, 256, 256,
        120, 120, 120, 120,
        100, 100, 100, 100,
        50, 50, 50, 50,
        ?
      )
    `);
    cases.forEach(([cat, g1, g2], idx) => {
      insertPre.run(`m-cat-${cat}`, lid, g1, g2, cat, now + idx);
    });
    preDb.close();

    const migrated = new database.Database(dbFile, {now: now + 100});
    try {
      for (const [cat, g1, g2, expectedOutcome] of cases) {
        const m = migrated.getMatch(`m-cat-${cat}`)!;
        expect(m.outcome).toBe(expectedOutcome);
        expect(m.category).toBe(cat);
        expect(m.games.map(g => g.outcome)).toEqual([g1, g2]);
        expect(m.startedAt).toBeUndefined();
        expect(m.games[0].durationMillis).toBeUndefined();
        expect(m.games[0].p1.teamPreviewMillis).toBeUndefined();
        expect(m.games[0].p1.cpuCores).toBeUndefined();
        expect(m.games[0].p1.pokemon).toBeUndefined();
        expect(m.games[0].winHistory).toBeUndefined();
      }
    } finally {
      migrated.close();
    }
  });

  test('migration 0042 preserves ladder child rows enabling match_games cascade', () => {
    const preSchemaDir = path.join(tmpDir, 'pre-schema-0042-fk');
    const preMigrationDir = path.join(tmpDir, 'pre-migration-0042-fk');
    fs.mkdirSync(preSchemaDir, {recursive: true});
    fs.mkdirSync(preMigrationDir, {recursive: true});
    for (const file of fs.readdirSync(database.SCHEMA_DIR)) {
      if (!file.endsWith('.sql') || file === 'match-games.sql') continue;
      let content = file === 'matches.sql'
        ? PRE_0041_MATCHES_SQL
        : fs.readFileSync(path.join(database.SCHEMA_DIR, file), 'utf8');
      if (file === 'ladders.sql') content = restorePre0041LaddersSchema(content);
      fs.writeFileSync(path.join(preSchemaDir, file), content);
    }
    for (const file of fs.readdirSync(database.MIGRATION_DIR)) {
      if (
        file === '0041-match-games.sql' ||
        file === '0042-byot-ladders-and-normalized-matches.sql'
      ) continue;
      fs.copyFileSync(
        path.join(database.MIGRATION_DIR, file),
        path.join(preMigrationDir, file)
      );
    }
    const now = 1_760_000_000;
    const dbFile = path.join(tmpDir, 'fk-0042.sqlite');
    const preDb = new database.Database(dbFile, {
      schemaDir: preSchemaDir,
      migrationDir: preMigrationDir,
      now,
    });
    preDb.syncLadders(database.LADDERS_FILE, now - 1000);
    preDb.syncProjectsFromYaml(`
      - name: Alpha
        active: 2026
        arena: {owners: {alice: alice.1001}}
      - name: Beta
        active: 2026
        arena: {owners: {bob: bob.1002}}
    `, undefined, now - 1000);
    const alpha = preDb.getAgentBySlug('alpha')!;
    const beta = preDb.getAgentBySlug('beta')!;
    const rby = 'gen1ou20261109';
    const vgc = preDb.getActiveLadderBySlot('vgc')!.id;
    preDb.db.prepare(`
      INSERT INTO ladder_teams (ladder_id, team_index, packed_team, uploaded_at)
      VALUES (?, 1, 'Tauros|||NoAbility|BodySlam|||||||', ?)
    `).run(rby, now - 500);
    preDb.db.prepare(`
      INSERT INTO agent_ladder_teams (
        agent_id, ladder_id, team_index, packed_team, status, submitted_at
      )
      VALUES (?, ?, 1, 'Incineroar|||Intimidate|FakeOut||||||50|', 'active', ?)
    `).run(alpha.id, vgc, now - 500);
    preDb.upsertPsLadder({
      ladderId: rby,
      rank: 1,
      format: 'gen1ou',
      elo: 1650,
      rpr: 1800,
      rprd: 30,
      gxe: 82.5,
      username: 'TopPlayer',
      fetchedAt: now - 500,
    });
    preDb.db.prepare(`
      INSERT INTO agent_versions (
        id, agent_id, version, package, url, sha256, ladders_json, tournaments_json,
        smoke_status, submitted_at, activated_at, notified
      ) VALUES
        (1, ?, '1.0', 'bundle', 'https://example.com/a.tar.zst', ?, ?, '[]', 'passed', ?, ?, 1),
        (2, ?, '1.0', 'bundle', 'https://example.com/b.tar.zst', ?, ?, '[]', 'passed', ?, ?, 1)
    `).run(
      alpha.id, 'a'.repeat(64), JSON.stringify([rby]), now - 900, now - 900,
      beta.id, 'b'.repeat(64), JSON.stringify([rby]), now - 900, now - 900
    );
    preDb.db.prepare(`
      INSERT INTO matches (
        id, ladder_id, p1_version_id, p2_version_id, seed,
        game1_outcome, game2_outcome, category,
        game1_turns, game2_turns, game1_end_reason, game2_end_reason,
        p1_game1_peak_ram, p1_game2_peak_ram, p2_game1_peak_ram, p2_game2_peak_ram,
        p1_game1_bank_seconds, p1_game2_bank_seconds,
        p2_game1_bank_seconds, p2_game2_bank_seconds,
        p1_game1_init_millis, p1_game2_init_millis,
        p2_game1_init_millis, p2_game2_init_millis,
        p1_game1_mean_turn_millis, p1_game2_mean_turn_millis,
        p2_game1_mean_turn_millis, p2_game2_mean_turn_millis,
        completed_at
      ) VALUES (
        'm-cascade-1', ?, 1, 2, '1,2,3,4',
        'W', 'L', 'WL',
        10, 11, 'win', 'win',
        256, 256, 256, 256,
        120, 120, 120, 120,
        100, 100, 100, 100,
        50, 50, 50, 50,
        ?
      )
    `).run(rby, now - 10);
    preDb.close();

    const migrated = new database.Database(dbFile, {now});
    try {
      expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(migrated.getLadderTeams(rby)).toHaveLength(1);
      expect(
        (migrated.db.prepare(
          'SELECT COUNT(*) AS c FROM agent_ladder_teams WHERE agent_id = ? AND ladder_id = ?'
        ).get(alpha.id, vgc) as {c: number}).c
      ).toBe(1);
      expect(migrated.getPsLadders(rby)).toHaveLength(1);
      expect(
        (migrated.db.prepare('SELECT COUNT(*) AS c FROM match_games WHERE match_id = ?')
          .get('m-cascade-1') as {c: number}).c
      ).toBe(2);
      migrated.db.prepare('DELETE FROM matches WHERE id = ?').run('m-cascade-1');
      expect(
        (migrated.db.prepare('SELECT COUNT(*) AS c FROM match_games WHERE match_id = ?')
          .get('m-cascade-1') as {c: number}).c
      ).toBe(0);
    } finally {
      migrated.close();
    }
  });
});
