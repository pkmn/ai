import {DatabaseSync} from 'node:sqlite';

function stripSqlCommentsKeepLiterals(sql: string): {uncommented: string; scan: string} {
  let uncommented = '';
  let scan = '';
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      i = sql.indexOf('\n', i + 2);
      if (i === -1) break;
      uncommented += '\n';
      scan += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
      uncommented += ' ';
      scan += ' ';
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      uncommented += ch;
      scan += ch;
      for (i++; i < sql.length; i++) {
        const c = sql[i];
        uncommented += c;
        if (c === quote) {
          if (sql[i + 1] === quote) {
            i++;
            uncommented += sql[i];
            scan += quote === "'" ? '  ' : `${c}${sql[i]}`;
            continue;
          }
          scan += c;
          break;
        }
        scan += quote === "'" ? ' ' : c;
      }
      continue;
    }
    uncommented += ch;
    scan += ch;
  }
  return {uncommented, scan};
}

function extractNormalizedCheckConstraints(createTableSql: string | undefined): string[] {
  if (!createTableSql) return [];
  const {uncommented, scan} = stripSqlCommentsKeepLiterals(createTableSql);
  const checks: string[] = [];
  const checkRe = /\bCHECK\s*\(/gi;
  let match: RegExpExecArray | null;
  while ((match = checkRe.exec(scan)) !== null) {
    let depth = 1;
    let i = match.index + match[0].length;
    const start = i;
    while (i < scan.length && depth > 0) {
      if (scan[i] === '(') depth++;
      else if (scan[i] === ')') depth--;
      i++;
    }
    if (depth === 0) {
      checks.push(uncommented.slice(start, i - 1).trim().replace(/\s+/g, ' '));
    }
  }
  return checks.sort();
}

export function compareDatabaseSchemas(dbA: DatabaseSync, dbB: DatabaseSync): string[] {
  const inspect = (conn: DatabaseSync) => {
    const tables = conn.prepare(
      `SELECT name, sql FROM sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
       ORDER BY name ASC`
    ).all() as Array<{name: string; sql: string | null}>;
    const snapshot = new Map<string, string>();
    for (const {name: table, sql: tableSql} of tables) {
      const cols = conn.prepare(`PRAGMA table_info("${table}")`).all() as Array<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
        pk: number;
      }>;
      const fks = conn.prepare(`PRAGMA foreign_key_list("${table}")`).all() as Array<{
        table: string;
        from: string;
        to: string;
        on_update: string;
        on_delete: string;
      }>;
      const rawIndexes = conn.prepare(`PRAGMA index_list("${table}")`).all() as Array<{
        name: string;
        unique: number;
        origin: string;
        partial: number;
      }>;
      const indexes = rawIndexes
        .filter(idx => idx.origin === 'c' || idx.origin === 'u')
        .map(idx => {
          const xinfo = conn.prepare(`PRAGMA index_xinfo("${idx.name}")`).all() as Array<{
            seqno: number;
            cid: number;
            name: string | null;
            desc: number;
            coll: string;
            key: number;
          }>;
          const keyCols = xinfo
            .filter(col => col.key === 1)
            .sort((a, b) => a.seqno - b.seqno)
            .map(col => `${col.name ?? '<expr>'}:${col.desc ? 'DESC' : 'ASC'}`);
          return {
            name: idx.origin === 'c' ? idx.name : '<unique>',
            unique: idx.unique,
            partial: idx.partial,
            cols: keyCols,
          };
        })
        .sort((x, y) =>
          `${x.name}:${x.unique}:${x.cols.join(',')}`
            .localeCompare(`${y.name}:${y.unique}:${y.cols.join(',')}`));
      snapshot.set(
        table,
        JSON.stringify({
          cols: cols.map(c => ({
            name: c.name,
            type: c.type.toUpperCase(),
            notnull: c.notnull,
            dflt: c.dflt_value ?? undefined,
            pk: c.pk,
          })),
          fks: fks
            .map(f => ({
              table: f.table,
              from: f.from,
              to: f.to,
              onUpdate: f.on_update,
              onDelete: f.on_delete,
            }))
            .sort((x, y) =>
              `${x.from}:${x.table}.${x.to}`.localeCompare(`${y.from}:${y.table}.${y.to}`)),
          indexes,
          checks: extractNormalizedCheckConstraints(tableSql ?? undefined),
        })
      );
    }
    return snapshot;
  };

  const snapA = inspect(dbA);
  const snapB = inspect(dbB);
  const allTables = [...new Set([...snapA.keys(), ...snapB.keys()])].sort();
  const diffs: string[] = [];
  for (const table of allTables) {
    const a = snapA.get(table);
    const b = snapB.get(table);
    if (a === undefined) {
      diffs.push(`table "${table}" missing in first schema`);
    } else if (b === undefined) {
      diffs.push(`table "${table}" missing in second schema`);
    } else if (a !== b) {
      diffs.push(`table "${table}" definition mismatch: ${a} vs ${b}`);
    }
  }
  return diffs;
}

export function restoreLegacyAgentStreakCols(sql: string, includeUnbeaten = false): string {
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

export function restorePreWeightSchema(
  file: string,
  sql: string,
  includePinned = true
): string {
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

export const PRE_0041_MATCHES_SQL = `
CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  ladder_id TEXT NOT NULL REFERENCES ladders(id),
  p1_version_id INTEGER NOT NULL REFERENCES agent_versions(id),
  p2_version_id INTEGER NOT NULL REFERENCES agent_versions(id),
  seed TEXT NOT NULL,
  p1_team_label TEXT,
  p2_team_label TEXT,
  game1_outcome TEXT NOT NULL CHECK (game1_outcome IN ('W', 'L', 'T')),
  game2_outcome TEXT NOT NULL CHECK (game2_outcome IN ('W', 'L', 'T')),
  category TEXT NOT NULL
    CHECK (category IN ('WW', 'WT', 'TW', 'WL', 'LW', 'TT', 'TL', 'LT', 'LL')),
  game1_turns INTEGER NOT NULL,
  game2_turns INTEGER NOT NULL,
  game1_end_reason TEXT NOT NULL,
  game2_end_reason TEXT NOT NULL,
  p1_game1_peak_ram REAL NOT NULL,
  p1_game2_peak_ram REAL NOT NULL,
  p2_game1_peak_ram REAL NOT NULL,
  p2_game2_peak_ram REAL NOT NULL,
  p1_game1_bank_seconds REAL NOT NULL,
  p1_game2_bank_seconds REAL NOT NULL,
  p2_game1_bank_seconds REAL NOT NULL,
  p2_game2_bank_seconds REAL NOT NULL,
  p1_game1_init_millis REAL NOT NULL DEFAULT 0.0,
  p1_game2_init_millis REAL NOT NULL DEFAULT 0.0,
  p2_game1_init_millis REAL NOT NULL DEFAULT 0.0,
  p2_game2_init_millis REAL NOT NULL DEFAULT 0.0,
  p1_game1_team_preview_millis REAL,
  p1_game2_team_preview_millis REAL,
  p2_game1_team_preview_millis REAL,
  p2_game2_team_preview_millis REAL,
  p1_game1_mean_turn_millis REAL NOT NULL,
  p1_game2_mean_turn_millis REAL NOT NULL,
  p2_game1_mean_turn_millis REAL NOT NULL,
  p2_game2_mean_turn_millis REAL NOT NULL,
  completed_at INTEGER NOT NULL,
  p1_game1_cpu_cores REAL,
  p1_game2_cpu_cores REAL,
  p2_game1_cpu_cores REAL,
  p2_game2_cpu_cores REAL,
  p1_game1_pokemon TEXT,
  p1_game2_pokemon TEXT,
  p2_game1_pokemon TEXT,
  p2_game2_pokemon TEXT,
  game1_win_history TEXT,
  game2_win_history TEXT,
  p1_game1_gpu_percent REAL,
  p1_game2_gpu_percent REAL,
  p2_game1_gpu_percent REAL,
  p2_game2_gpu_percent REAL,
  p1_elo_before REAL,
  p1_elo_after REAL,
  p2_elo_before REAL,
  p2_elo_after REAL,
  started_at INTEGER,
  game1_duration_millis INTEGER,
  game2_duration_millis INTEGER
);

CREATE INDEX IF NOT EXISTS idx_matches_ladder_completed
  ON matches(ladder_id, completed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_matches_completed
  ON matches(completed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_matches_p1_completed
  ON matches(ladder_id, p1_version_id, completed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_matches_p2_completed
  ON matches(ladder_id, p2_version_id, completed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_matches_p1_version
  ON matches(p1_version_id, completed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_matches_p2_version
  ON matches(p2_version_id, completed_at DESC, id DESC);
`;

export function restorePre0041LaddersSchema(sql: string): string {
  return sql.replace(
    "CHECK (team IN ('harvested', 'random', 'pools', 'byot'))",
    "CHECK (team IN ('harvested', 'random', 'pools'))"
  );
}
