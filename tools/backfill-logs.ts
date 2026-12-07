// Backfills legacy `.log` battle logs and `.tar.zst` archives into Pokémon Showdown `.log.json`
// format by joining archived logs with Mac mini `local_matches` (`seed`, `p1_team_packed`,
// `p2_team_packed`, `format`, `version`) and optional `pkmn.ai` `matches` (Elo, turns, endReason,
// final party health). Historical games omit `inputLog` (not recorded before input logging).
//
// Usage:
//   node build/tools/backfill-logs.js \
//     [--arena-db /opt/arena/state/arena.sqlite] \
//     [--vps-db /Volumes/Archive/db-backups/vps/arena-YYYY-MM-DD.sqlite.zst] \
//     [--logs-dir /Volumes/Archive/logs] \
//     [--public-dir /home/pkmn/ai/public/arena/ladders] \
//     [--preset solid|rolling|fast] [--dry-run]

import * as fs from 'fs';
import {DatabaseSync} from 'node:sqlite';
import * as os from 'os';
import * as path from 'path';
import {parseArgs} from 'util';
import * as zlib from 'zlib';

import {Teams} from '@pkmn/sim';

import * as archive from '../arena/archive';
import {parsePokemonHealthJson} from '../db/matches';
import * as protocol from '../server/protocol';
import {writeFileAtomic} from '../static/util';

interface LocalMatchMeta {
  id: string;
  ladderId: string;
  format: string;
  version: string;
  seed: string;
  p1Name: string;
  p2Name: string;
  p1TeamPacked: string;
  p2TeamPacked: string;
  g1Turns?: number;
  g1EndReason?: string;
  g1P1Pokemon?: string;
  g1P2Pokemon?: string;
  startedAt?: number;
  g1CompletedAt?: number;
  completedAt?: number;
}

interface VpsMatchMeta {
  id: string;
  ladderId: string;
  format: string;
  version: string;
  seed: string;
  p1Name: string;
  p2Name: string;
  game1Outcome: string;
  game2Outcome: string;
  game1Turns: number;
  game2Turns: number;
  game1EndReason: string;
  game2EndReason: string;
  p1EloBefore?: number;
  p1EloAfter?: number;
  p2EloBefore?: number;
  p2EloAfter?: number;
  p1Game1Pokemon?: string;
  p2Game1Pokemon?: string;
  p1Game2Pokemon?: string;
  p2Game2Pokemon?: string;
  startedAt?: number;
  completedAt: number;
}

export interface BackfillOptions {
  arenaDbPath?: string;
  vpsDbPath?: string;
  logsDir?: string;
  publicDir?: string;
  preset?: archive.CompressionPreset;
  dryRun?: boolean;
  matchLockPath?: string;
  log?: (line: string) => void;
}

const MATCH_LOCK_PATH = '/opt/arena/state/match.lock';

function assertNoActiveMatchLock(lockPath: string) {
  if (!fs.existsSync(lockPath)) return;
  let raw: string;
  try {
    raw = fs.readFileSync(lockPath, 'utf8').trim();
  } catch {
    return;
  }
  if (!/^\d+$/.test(raw)) return;
  const pid = Number(raw);
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  let alive = false;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') alive = true;
  }
  if (alive) {
    throw new Error(
      `Refusing to backfill logs while an active match (PID ${pid}) holds ${lockPath}. ` +
      'Acquire /opt/arena/state/maintenance.lock and wait for match.lock to clear first.'
    );
  }
}

export interface BackfillSummary {
  archivesRewritten: number;
  flatArchivesRebuilt: number;
  looseLogsConverted: number;
  publicLogsConverted: number;
  entriesConverted: number;
  entriesAlreadyJson: number;
  missingMetadata: number;
}

function openSqliteMaybeZst(dbPath: string): {db: DatabaseSync; cleanup: () => void} {
  if (!dbPath.endsWith('.zst')) {
    const db = new DatabaseSync(dbPath, {readOnly: true});
    return {db, cleanup: () => db.close()};
  }
  const tmpFile = path.join(
    os.tmpdir(),
    `pkmn-backfill-${process.pid}-${Date.now()}-${path.basename(dbPath, '.zst')}`
  );
  const decompressed = zlib.zstdDecompressSync(fs.readFileSync(dbPath));
  fs.writeFileSync(tmpFile, decompressed, {mode: 0o600});
  const db = new DatabaseSync(tmpFile, {readOnly: true});
  return {
    db,
    cleanup: () => {
      try {
        db.close();
      } finally {
        fs.rmSync(tmpFile, {force: true});
      }
    },
  };
}

function loadLocalMatches(dbPath: string): Map<string, LocalMatchMeta> {
  const map = new Map<string, LocalMatchMeta>();
  const {db, cleanup} = openSqliteMaybeZst(dbPath);
  try {
    const rows = db.prepare(`
      SELECT
        id, ladder_id, format, version, seed,
        p1_name, p2_name, p1_team_packed, p2_team_packed,
        g1_turns, g1_end_reason, g1_p1_pokemon, g1_p2_pokemon,
        started_at, g1_completed_at, completed_at
      FROM local_matches
    `).all() as Array<Record<string, unknown>>;
    for (const r of rows) {
      map.set(r.id as string, {
        id: r.id as string,
        ladderId: r.ladder_id as string,
        format: r.format as string,
        version: r.version as string,
        seed: r.seed as string,
        p1Name: r.p1_name as string,
        p2Name: r.p2_name as string,
        p1TeamPacked: r.p1_team_packed as string,
        p2TeamPacked: r.p2_team_packed as string,
        g1Turns: (r.g1_turns as number | null) ?? undefined,
        g1EndReason: (r.g1_end_reason as string | null) ?? undefined,
        g1P1Pokemon: (r.g1_p1_pokemon as string | null) ?? undefined,
        g1P2Pokemon: (r.g1_p2_pokemon as string | null) ?? undefined,
        startedAt: (r.started_at as number | null) ?? undefined,
        g1CompletedAt: (r.g1_completed_at as number | null) ?? undefined,
        completedAt: (r.completed_at as number | null) ?? undefined,
      });
    }
  } finally {
    cleanup();
  }
  return map;
}

function loadVpsMatches(dbPath: string): Map<string, VpsMatchMeta> {
  const map = new Map<string, VpsMatchMeta>();
  const {db, cleanup} = openSqliteMaybeZst(dbPath);
  try {
    const rows = db.prepare(`
      SELECT
        m.id, m.ladder_id, l.format, l.version, m.seed,
        a1.name AS p1_name, a2.name AS p2_name,
        m.game1_outcome, m.game2_outcome,
        m.game1_turns, m.game2_turns,
        m.game1_end_reason, m.game2_end_reason,
        m.p1_elo_before, m.p1_elo_after,
        m.p2_elo_before, m.p2_elo_after,
        m.p1_game1_pokemon, m.p2_game1_pokemon,
        m.p1_game2_pokemon, m.p2_game2_pokemon,
        m.started_at, m.completed_at
      FROM matches m
      JOIN ladders l ON l.id = m.ladder_id
      JOIN agent_versions v1 ON v1.id = m.p1_version_id
      JOIN agents a1 ON a1.id = v1.agent_id
      JOIN agent_versions v2 ON v2.id = m.p2_version_id
      JOIN agents a2 ON a2.id = v2.agent_id
    `).all() as Array<Record<string, unknown>>;
    for (const r of rows) {
      map.set(r.id as string, {
        id: r.id as string,
        ladderId: r.ladder_id as string,
        format: r.format as string,
        version: r.version as string,
        seed: r.seed as string,
        p1Name: r.p1_name as string,
        p2Name: r.p2_name as string,
        game1Outcome: r.game1_outcome as string,
        game2Outcome: r.game2_outcome as string,
        game1Turns: r.game1_turns as number,
        game2Turns: r.game2_turns as number,
        game1EndReason: r.game1_end_reason as string,
        game2EndReason: r.game2_end_reason as string,
        p1EloBefore: (r.p1_elo_before as number | null) ?? undefined,
        p1EloAfter: (r.p1_elo_after as number | null) ?? undefined,
        p2EloBefore: (r.p2_elo_before as number | null) ?? undefined,
        p2EloAfter: (r.p2_elo_after as number | null) ?? undefined,
        p1Game1Pokemon: (r.p1_game1_pokemon as string | null) ?? undefined,
        p2Game1Pokemon: (r.p2_game1_pokemon as string | null) ?? undefined,
        p1Game2Pokemon: (r.p1_game2_pokemon as string | null) ?? undefined,
        p2Game2Pokemon: (r.p2_game2_pokemon as string | null) ?? undefined,
        startedAt: (r.started_at as number | null) ?? undefined,
        completedAt: r.completed_at as number,
      });
    }
  } finally {
    cleanup();
  }
  return map;
}

function countAliveFromPokemonJson(raw: string | undefined): number | undefined {
  const health = parsePokemonHealthJson(raw);
  if (!health) return undefined;
  return health.filter(p => p.color !== 'fainted').length;
}

function buildRatingObj(
  eloBefore: number | undefined,
  eloAfter: number | undefined
): protocol.BattleLogRating | undefined {
  if (eloBefore === undefined && eloAfter === undefined) return undefined;
  const rating: protocol.BattleLogRating = {};
  if (eloAfter !== undefined) rating.elo = Math.round(eloAfter * 100) / 100;
  else if (eloBefore !== undefined) rating.elo = Math.round(eloBefore * 100) / 100;
  if (eloBefore !== undefined) rating.oldelo = Math.round(eloBefore * 100) / 100;
  return rating;
}

export function convertLegacyLogToJson(opts: {
  filename: string;
  rawLog: string;
  mtimeSeconds: number;
  ladderId?: string;
  localMatches: ReadonlyMap<string, LocalMatchMeta>;
  vpsMatches: ReadonlyMap<string, VpsMatchMeta>;
}): {json: string; matchedMetadata: boolean} {
  const base = path.posix.basename(opts.filename);
  const matchRe = /^(.+)([ab])\.log$/.exec(base);
  const roomid = base.replace(/\.log$/, '');
  const matchId = matchRe ? matchRe[1] : roomid;
  const isGame2 = matchRe?.[2] === 'b';

  const local = opts.localMatches.get(matchId);
  const vps = opts.vpsMatches.get(matchId);
  const matchedMetadata = Boolean(local || vps);

  const lines = opts.rawLog ? opts.rawLog.replace(/\n$/, '').split('\n') : [];
  let logP1 = '';
  let logP2 = '';
  let logWinner = '';
  let maxTurn = 0;
  for (const line of lines) {
    if (line.startsWith('|player|p1|')) {
      const name = line.split('|')[3];
      if (name) logP1 = name;
    } else if (line.startsWith('|player|p2|')) {
      const name = line.split('|')[3];
      if (name) logP2 = name;
    } else if (line.startsWith('|win|')) {
      logWinner = line.slice('|win|'.length).trim();
    } else if (line.startsWith('|turn|')) {
      const n = parseInt(line.slice('|turn|'.length), 10);
      if (Number.isInteger(n) && n > maxTurn) maxTurn = n;
    }
  }

  const dbP1 = local?.p1Name ?? vps?.p1Name ?? '';
  const dbP2 = local?.p2Name ?? vps?.p2Name ?? '';
  // Game 2 swaps players across slots (Match P2 sits in p1 with T1; Match P1 sits in p2 with T2).
  const p1 = logP1 || (isGame2 ? dbP2 : dbP1);
  const p2 = logP2 || (isGame2 ? dbP1 : dbP2);

  const p1team = local?.p1TeamPacked ? Teams.unpack(local.p1TeamPacked) ?? [] : [];
  const p2team = local?.p2TeamPacked ? Teams.unpack(local.p2TeamPacked) ?? [] : [];

  // In `matches`, `p1_game2_pokemon` belongs to Match P1 (Showdown slot p2 in Game 2), and
  // `p2_game2_pokemon` belongs to Match P2 (Showdown slot p1 in Game 2).
  const slotP1Alive = isGame2
    ? countAliveFromPokemonJson(vps?.p2Game2Pokemon)
    : countAliveFromPokemonJson(vps?.p1Game1Pokemon ?? local?.g1P1Pokemon);
  const slotP2Alive = isGame2
    ? countAliveFromPokemonJson(vps?.p1Game2Pokemon)
    : countAliveFromPokemonJson(vps?.p2Game1Pokemon ?? local?.g1P2Pokemon);
  const fallbackScore = protocol.computeBattleScoreFromLog(lines, p1team.length, p2team.length);
  const score: [number, number] = [
    slotP1Alive ?? fallbackScore[0],
    slotP2Alive ?? fallbackScore[1],
  ];

  const turns = isGame2
    ? (vps?.game2Turns ?? maxTurn)
    : (vps?.game1Turns ?? local?.g1Turns ?? maxTurn);
  const endReason = isGame2
    ? (vps?.game2EndReason ?? (logWinner ? 'win' : 'tie'))
    : (vps?.game1EndReason ?? local?.g1EndReason ?? (logWinner ? 'win' : 'tie'));

  let winner = logWinner;
  if (!winner && vps) {
    const outcomeForMatchP1 = isGame2 ? vps.game2Outcome : vps.game1Outcome;
    if (outcomeForMatchP1 === 'W') winner = isGame2 ? p2 : p1;
    else if (outcomeForMatchP1 === 'L') winner = isGame2 ? p1 : p2;
  }

  const p1rating = isGame2
    ? buildRatingObj(vps?.p2EloBefore, vps?.p2EloAfter)
    : buildRatingObj(vps?.p1EloBefore, vps?.p1EloAfter);
  const p2rating = isGame2
    ? buildRatingObj(vps?.p1EloBefore, vps?.p1EloAfter)
    : buildRatingObj(vps?.p2EloBefore, vps?.p2EloAfter);

  const timestampSeconds = isGame2
    ? (vps?.completedAt ?? local?.completedAt ?? opts.mtimeSeconds)
    : (local?.g1CompletedAt ?? vps?.completedAt ?? local?.completedAt ?? opts.mtimeSeconds);

  const format = local?.format ?? vps?.format ?? opts.ladderId ?? '';
  const simVersion = local?.version ?? vps?.version;
  const seed = local?.seed ?? vps?.seed ?? '';

  const logObj = protocol.buildBattleLogJson({
    roomid,
    format,
    simVersion,
    seed,
    p1,
    p2,
    winner,
    turns,
    p1team,
    p2team,
    score,
    log: lines,
    p1rating,
    p2rating,
    endReason,
    timestamp: timestampSeconds * 1000,
  });
  return {
    json: protocol.serializeBattleLogJson(logObj),
    matchedMetadata,
  };
}

function preserveFileMode(filePath: string, mode: number) {
  try {
    fs.chmodSync(filePath, mode & 0o777);
  } catch {}
}

async function rewriteTarZstArchive(
  archivePath: string,
  ladderId: string,
  localMatches: ReadonlyMap<string, LocalMatchMeta>,
  vpsMatches: ReadonlyMap<string, VpsMatchMeta>,
  preset: archive.CompressionPreset,
  dryRun: boolean,
  summary: BackfillSummary
): Promise<boolean> {
  const origMode = fs.statSync(archivePath).mode;
  const changed = await archive.transformTarZst(
    archivePath,
    entry => {
      if (entry.name.endsWith('.log.json')) {
        summary.entriesAlreadyJson++;
        return undefined;
      }
      if (!entry.name.endsWith('.log')) {
        return undefined;
      }
      const {json, matchedMetadata} = convertLegacyLogToJson({
        filename: entry.name,
        rawLog: entry.data.toString('utf8'),
        mtimeSeconds: entry.mtimeSeconds,
        ladderId,
        localMatches,
        vpsMatches,
      });
      if (!matchedMetadata) summary.missingMetadata++;
      summary.entriesConverted++;
      return {
        name: `${entry.name}.json`,
        data: Buffer.from(json, 'utf8'),
        mtimeSeconds: entry.mtimeSeconds,
      };
    },
    {preset, dryRun}
  );
  if (!changed) return false;
  if (!dryRun) preserveFileMode(archivePath, origMode);
  summary.archivesRewritten++;
  return true;
}

function convertLooseLogDir(
  dir: string,
  ladderId: string,
  localMatches: ReadonlyMap<string, LocalMatchMeta>,
  vpsMatches: ReadonlyMap<string, VpsMatchMeta>,
  dryRun: boolean,
  summary: BackfillSummary,
  counter: 'loose' | 'public'
): number {
  if (!fs.existsSync(dir)) return 0;
  let converted = 0;
  for (const file of fs.readdirSync(dir).sort()) {
    if (file.endsWith('.log.json')) {
      summary.entriesAlreadyJson++;
      continue;
    }
    if (!file.endsWith('.log')) continue;
    const srcPath = path.join(dir, file);
    const stat = fs.statSync(srcPath);
    if (!stat.isFile()) continue;
    const mtimeSeconds = Math.floor(stat.mtimeMs / 1000);
    const {json, matchedMetadata} = convertLegacyLogToJson({
      filename: file,
      rawLog: fs.readFileSync(srcPath, 'utf8'),
      mtimeSeconds,
      ladderId,
      localMatches,
      vpsMatches,
    });
    if (!matchedMetadata) summary.missingMetadata++;
    const dstPath = `${srcPath}.json`;
    if (!dryRun) {
      writeFileAtomic(dstPath, json);
      preserveFileMode(dstPath, stat.mode);
      try {
        fs.utimesSync(dstPath, stat.atime, stat.mtime);
      } catch {}
      fs.rmSync(srcPath, {force: true});
    }
    converted++;
    summary.entriesConverted++;
    if (counter === 'loose') summary.looseLogsConverted++;
    else summary.publicLogsConverted++;
  }
  return converted;
}

export async function runBackfill(options: BackfillOptions): Promise<BackfillSummary> {
  const log = options.log ?? (line => console.log(line));
  const preset = options.preset ?? 'solid';
  const dryRun = Boolean(options.dryRun);
  if (!dryRun && options.logsDir) {
    assertNoActiveMatchLock(options.matchLockPath ?? MATCH_LOCK_PATH);
  }
  const localMatches = options.arenaDbPath
    ? loadLocalMatches(options.arenaDbPath)
    : new Map<string, LocalMatchMeta>();
  const vpsMatches = options.vpsDbPath
    ? loadVpsMatches(options.vpsDbPath)
    : new Map<string, VpsMatchMeta>();

  log(
    `Loaded metadata: ${localMatches.size} local_matches, ${vpsMatches.size} vps matches` +
    (dryRun ? ' (dry-run)' : '')
  );

  const summary: BackfillSummary = {
    archivesRewritten: 0,
    flatArchivesRebuilt: 0,
    looseLogsConverted: 0,
    publicLogsConverted: 0,
    entriesConverted: 0,
    entriesAlreadyJson: 0,
    missingMetadata: 0,
  };

  if (options.logsDir && fs.existsSync(options.logsDir)) {
    for (const ladderEntry of fs.readdirSync(options.logsDir, {withFileTypes: true})) {
      if (!ladderEntry.isDirectory() || ladderEntry.name.startsWith('.')) continue;
      const ladderId = ladderEntry.name;
      const ladderDir = path.join(options.logsDir, ladderId);
      const entries = fs.readdirSync(ladderDir, {withFileTypes: true});
      const archivedMonths = new Set<string>();
      const memberPaths: string[] = [];
      let membersChanged = false;

      for (const entry of entries) {
        if (entry.isFile() && /^\d{4}-\d{2}\.tar\.zst$/.test(entry.name)) {
          archivedMonths.add(entry.name.slice(0, 7));
          const p = path.join(ladderDir, entry.name);
          const changed = await rewriteTarZstArchive(
            p, ladderId, localMatches, vpsMatches, preset, dryRun, summary
          );
          if (changed) {
            membersChanged = true;
            log(`Rewrote ${ladderId}/${entry.name}`);
          }
          memberPaths.push(p);
        }
      }

      for (const entry of entries) {
        if (entry.isDirectory() && /^\d{4}-\d{2}$/.test(entry.name)) {
          const monthDir = path.join(ladderDir, entry.name);
          for (const f of fs.readdirSync(monthDir).sort()) {
            if (!f.endsWith('.tar.zst')) continue;
            const p = path.join(monthDir, f);
            const changed = await rewriteTarZstArchive(
              p, ladderId, localMatches, vpsMatches, preset, dryRun, summary
            );
            if (changed) {
              if (!archivedMonths.has(entry.name)) membersChanged = true;
              log(`Rewrote ${ladderId}/${entry.name}/${f}`);
            }
            if (!archivedMonths.has(entry.name)) memberPaths.push(p);
          }
        } else if (entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name)) {
          const dayDir = path.join(ladderDir, entry.name);
          const count = convertLooseLogDir(
            dayDir, ladderId, localMatches, vpsMatches, dryRun, summary, 'loose'
          );
          if (count > 0) log(`Converted ${count} loose logs in ${ladderId}/${entry.name}`);
        }
      }

      const flatArchive = path.join(ladderDir, `${ladderId}-logs.tar.zst`);
      if (fs.existsSync(flatArchive) && memberPaths.length > 0) {
        let needsRebuild = membersChanged;
        if (!needsRebuild) {
          try {
            const stats = await archive.verifyTarZstEntries(flatArchive);
            if (stats.logEntries < stats.entries) needsRebuild = true;
          } catch {
            needsRebuild = true;
          }
        }
        if (needsRebuild) {
          memberPaths.sort();
          if (!dryRun) {
            const origMode = fs.statSync(flatArchive).mode;
            await archive.mergeTarZst(memberPaths, flatArchive, {preset});
            preserveFileMode(flatArchive, origMode);
          }
          summary.flatArchivesRebuilt++;
          log(`Rebuilt flat archive ${ladderId}/${ladderId}-logs.tar.zst`);
        }
      }
    }
  }

  if (options.publicDir && fs.existsSync(options.publicDir)) {
    const scanParent = (parentDir: string, labelPrefix: string) => {
      if (!fs.existsSync(parentDir)) return;
      for (const entry of fs.readdirSync(parentDir, {withFileTypes: true})) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const ladderId = entry.name;
        const count = convertLooseLogDir(
          path.join(parentDir, ladderId),
          ladderId,
          localMatches,
          vpsMatches,
          dryRun,
          summary,
          'public'
        );
        if (count > 0) log(`Converted ${count} logs in ${labelPrefix}${ladderId}`);
      }
    };
    scanParent(options.publicDir, '');
    scanParent(path.join(options.publicDir, '.private'), '.private/');
  }

  return summary;
}

const USAGE = `Usage: node build/tools/backfill-logs.js [options]

Backfills legacy .log battle logs and .tar.zst archives into PS .log.json format.

Options:
  --arena-db <path>      Arena SQLite DB (or .sqlite.zst) for teams and seeds
  --vps-db <path>        VPS SQLite DB (or .sqlite.zst) for Elo, turns, endReason
  --logs-dir <path>      Arena archive logs root (e.g. /Volumes/Archive/logs)
  --public-dir <path>    Public ladders root (e.g. /home/pkmn/ai/public/arena/ladders)
  --preset <name>        Compression preset: solid (default), rolling, or fast
  --dry-run              Report planned conversions without modifying files
  -h, --help             Show this help message
`;

export function parseCliArgs(argv: readonly string[]): BackfillOptions & {help?: boolean} {
  const {values} = parseArgs({
    args: [...argv],
    allowPositionals: false,
    options: {
      'arena-db': {type: 'string'},
      'vps-db': {type: 'string'},
      'logs-dir': {type: 'string'},
      'public-dir': {type: 'string'},
      preset: {type: 'string'},
      'dry-run': {type: 'boolean'},
      help: {type: 'boolean', short: 'h'},
    },
  });
  if (values.help) return {help: true};
  let preset: archive.CompressionPreset | undefined;
  if (values.preset !== undefined) {
    if (values.preset !== 'fast' && values.preset !== 'rolling' && values.preset !== 'solid') {
      throw new Error(`Invalid --preset value: ${values.preset}`);
    }
    preset = values.preset;
  }
  return {
    arenaDbPath: values['arena-db'],
    vpsDbPath: values['vps-db'],
    logsDir: values['logs-dir'],
    publicDir: values['public-dir'],
    preset,
    dryRun: Boolean(values['dry-run']),
  };
}

if (require.main === module) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help || (!opts.logsDir && !opts.publicDir)) {
    process.stdout.write(USAGE);
    process.exit(opts.help ? 0 : 1);
  }
  void runBackfill(opts)
    .then(summary => {
      console.log('Backfill complete:', JSON.stringify(summary));
    })
    .catch(err => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
