// On-demand backup restore verification (`npm run verify:backups`) that fetches the latest
// VPS DB backup, Arena state DB backup, and battle log `.tar.zst` archive from GCS (or checks
// local paths), validates zstd/tar/SQLite integrity, and smoke-boots the web server against the
// restored VPS database.

require('source-map-support').install();

import {execFileSync} from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import {DatabaseSync} from 'node:sqlite';
import * as os from 'os';
import * as path from 'path';
import * as stream from 'stream';
import * as zlib from 'zlib';

import * as archive from '../arena/archive';
import * as arenaDb from '../arena/db';
import * as db from '../db';
import {createServerApp} from '../server';

const DEFAULT_BUCKET = 'gs://pkmn-arena';
const DEFAULT_MAX_AGE_HOURS = 36;

const VPS_REQUIRED_TABLES = [
  'ladders',
  'agents',
  'agent_versions',
  'ladder_entries',
  'matches',
  'schema_migrations',
];

const ARENA_REQUIRED_TABLES = [
  'ladder_counters',
  'local_agents',
  'local_matches',
  'outbox',
  'schema_migrations',
];

const USAGE = [
  'Usage: verify-backups [options]',
  '',
  'Options:',
  `  --bucket <gs://...>     GCS bucket to inspect (default: ${DEFAULT_BUCKET})`,
  '  --vps-backup <path>     Local VPS .sqlite.zst backup path (skip GCS pull)',
  '  --arena-backup <path>   Local Arena .sqlite.zst backup path (skip GCS pull)',
  '  --log-archive <path>    Local battle log .tar.zst path (skip GCS pull)',
  `  --max-age-hours <n>     Max backup age in hours (default: ${DEFAULT_MAX_AGE_HOURS}, 0=off)`,
  '  --skip-vps              Skip VPS database backup verification',
  '  --skip-arena            Skip Arena state database backup verification',
  '  --skip-logs             Skip battle log .tar.zst archive verification',
  '  --skip-server           Skip booting HTTP server against restored VPS database',
  '  --keep-temp             Keep temporary decompressed files on disk',
  '  --help                  Show this help message',
].join('\n');

const BOOLEAN_FLAGS = new Set([
  'skip-vps',
  'skip-arena',
  'skip-logs',
  'skip-server',
  'keep-temp',
  'help',
]);

const VALUE_FLAGS = new Set([
  'bucket',
  'vps-backup',
  'arena-backup',
  'log-archive',
  'max-age-hours',
]);

export interface ParsedCliArgs {
  bucket: string;
  vpsBackup?: string;
  arenaBackup?: string;
  logArchive?: string;
  maxAgeHours: number;
  skipVps: boolean;
  skipArena: boolean;
  skipLogs: boolean;
  skipServer: boolean;
  keepTemp: boolean;
  help: boolean;
}

export interface GcsObjectEntry {
  size: number;
  updatedAtMillis: number;
  uri: string;
}

export interface VpsVerifyResult {
  source: string;
  backupAt: number;
  ageHours: number;
  ladders: number;
  agents: number;
  versions: number;
  matches: number;
  latestMatchAt?: number;
  serverSmokeChecked: boolean;
  smokeLadderId?: string;
}

export interface ArenaVerifyResult {
  source: string;
  backupAt: number;
  ageHours: number;
  counters: number;
  localAgents: number;
  localMatches: number;
  outbox: number;
  maxGlobalMatchSeq: number;
}

export interface LogArchiveVerifyResult {
  source: string;
  compressedBytes: number;
  entries: number;
  logEntries: number;
  uncompressedBytes: number;
}

export interface VerifyOptions {
  now?: number;
  log?: (line: string) => void;
  downloadGcs?: (uri: string, destPath: string) => void;
  listGcs?: (prefix: string, recursive?: boolean) => string;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
    const eq = arg.indexOf('=');
    const key = eq > 2 ? arg.slice(2, eq) : arg.slice(2);
    if (!BOOLEAN_FLAGS.has(key) && !VALUE_FLAGS.has(key)) {
      throw new Error(`Unknown flag "--${key}"`);
    }
    if (BOOLEAN_FLAGS.has(key)) {
      if (eq > 2) {
        const val = arg.slice(eq + 1);
        if (val !== 'true' && val !== 'false') {
          throw new Error(`Invalid boolean value for --${key}: ${val}`);
        }
        flags.set(key, val);
      } else {
        flags.set(key, 'true');
      }
      continue;
    }
    if (eq > 2) {
      const val = arg.slice(eq + 1);
      if (!val) throw new Error(`Missing value for --${key}`);
      flags.set(key, val);
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`Missing value for --${key}`);
    }
    flags.set(key, next);
    i++;
  }

  const maxAgeRaw = flags.get('max-age-hours');
  const maxAgeHours = maxAgeRaw !== undefined ? Number(maxAgeRaw) : DEFAULT_MAX_AGE_HOURS;
  if (!Number.isFinite(maxAgeHours) || maxAgeHours < 0) {
    throw new Error(`Invalid --max-age-hours value: ${maxAgeRaw}`);
  }

  return {
    bucket: (flags.get('bucket') ?? DEFAULT_BUCKET).replace(/\/+$/, ''),
    vpsBackup: flags.get('vps-backup'),
    arenaBackup: flags.get('arena-backup'),
    logArchive: flags.get('log-archive'),
    maxAgeHours,
    skipVps: flags.get('skip-vps') === 'true',
    skipArena: flags.get('skip-arena') === 'true',
    skipLogs: flags.get('skip-logs') === 'true',
    skipServer: flags.get('skip-server') === 'true',
    keepTemp: flags.get('keep-temp') === 'true',
    help: flags.get('help') === 'true',
  };
}

export function parseGcsObjects(lsOutput: string): GcsObjectEntry[] {
  const entries: GcsObjectEntry[] = [];
  for (const rawLine of lsOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('TOTAL:') || line.endsWith(':')) continue;
    const match = /^(\d+)\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s+(gs:\/\/\S+)$/.exec(
      line
    );
    if (!match) continue;
    const size = Number(match[1]);
    const updatedAtMillis = Date.parse(match[2]);
    const uri = match[3];
    if (Number.isFinite(size) && Number.isFinite(updatedAtMillis)) {
      entries.push({size, updatedAtMillis, uri});
    }
  }
  return entries;
}

export function pickNewestGcsObject(
  lsOutput: string,
  filter: (uri: string) => boolean
): GcsObjectEntry | undefined {
  const matches = parseGcsObjects(lsOutput).filter(e => filter(e.uri));
  if (matches.length === 0) return undefined;
  matches.sort((a, b) => {
    if (b.updatedAtMillis !== a.updatedAtMillis) {
      return b.updatedAtMillis - a.updatedAtMillis;
    }
    return b.uri.localeCompare(a.uri);
  });
  return matches[0];
}

export function parseBackupTimestampSeconds(filePath: string): number {
  const base = path.basename(filePath);
  const vpsMatch = /^arena-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.sqlite\.zst$/.exec(base);
  if (vpsMatch) {
    const [, y, m, d, hh, mm, ss] = vpsMatch;
    return Math.floor(
      Date.UTC(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm), Number(ss)) / 1000
    );
  }
  return Math.floor(fs.statSync(filePath).mtimeMs / 1000);
}

async function decompressZstdFile(srcPath: string, destPath: string): Promise<void> {
  const src = fs.createReadStream(srcPath);
  const dec = zlib.createZstdDecompress();
  const dst = fs.createWriteStream(destPath, {mode: 0o600});
  src.on('error', err => dec.destroy(err));
  dec.on('error', err => dst.destroy(err));
  await stream.promises.pipeline(src, dec, dst);
  const st = fs.statSync(destPath);
  if (st.size === 0) {
    throw new Error(`Decompressed file is empty: ${destPath}`);
  }
}

function assertIntegrityAndTables(
  rawDb: DatabaseSync,
  requiredTables: readonly string[],
  label: string
): void {
  const integrityRows = rawDb.prepare('PRAGMA integrity_check;').all() as Array<{
    integrity_check?: string;
  }>;
  if (
    integrityRows.length !== 1 ||
    integrityRows[0]?.integrity_check?.toLowerCase() !== 'ok'
  ) {
    throw new Error(
      `${label} PRAGMA integrity_check failed: ${JSON.stringify(integrityRows)}`
    );
  }
  const fkErrors = rawDb.prepare('PRAGMA foreign_key_check;').all();
  if (fkErrors.length > 0) {
    throw new Error(
      `${label} PRAGMA foreign_key_check failed: ${JSON.stringify(fkErrors.slice(0, 5))}`
    );
  }
  const tableRows = rawDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{name: string}>;
  const present = new Set(tableRows.map(r => r.name));
  const missing = requiredTables.filter(t => !present.has(t));
  if (missing.length > 0) {
    throw new Error(`${label} missing required tables: ${missing.join(', ')}`);
  }
}

function assertFreshness(
  backupAt: number,
  maxAgeHours: number,
  nowSec: number,
  label: string
): number {
  const ageHours = Math.max(0, (nowSec - backupAt) / 3600);
  if (maxAgeHours > 0 && ageHours > maxAgeHours) {
    throw new Error(
      `${label} is stale (${ageHours.toFixed(1)}h old; limit ${maxAgeHours}h)`
    );
  }
  return ageHours;
}

async function fetchLocalJson(
  baseUrl: string,
  routePath: string
): Promise<{status: number; json: unknown}> {
  const res = await fetch(`${baseUrl}${routePath}`);
  const text = await res.text();
  if (res.status !== 200) {
    throw new Error(`GET ${routePath} returned HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return {status: res.status, json: JSON.parse(text)};
}

async function fetchLocalHtml(baseUrl: string, routePath: string): Promise<number> {
  const res = await fetch(`${baseUrl}${routePath}`);
  const text = await res.text();
  if (res.status !== 200) {
    throw new Error(`GET ${routePath} returned HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!text.includes('<html') && !text.includes('<!DOCTYPE')) {
    throw new Error(`GET ${routePath} did not return HTML`);
  }
  return res.status;
}

async function smokeTestServer(sqlitePath: string, publicDir: string): Promise<string | undefined> {
  fs.mkdirSync(publicDir, {recursive: true});
  const restoredDb = new db.Database(sqlitePath, {backupBeforeMigrate: false});
  let server: http.Server | undefined;
  let closeApp: (() => void) | undefined;
  try {
    const appHandle = createServerApp({
      db: restoredDb,
      publicDir,
      enableDiscord: false,
      enableMonitors: false,
      armWatchdogOnStart: false,
    });
    closeApp = appHandle.close;
    server = http.createServer((req, res) => {
      (appHandle.app.handler as http.RequestListener)(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed resolving ephemeral test server port');
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const arenaDoc = await fetchLocalJson(baseUrl, '/arena.json');
    const laddersObj = (
      arenaDoc.json as {ladders?: Record<string, {id?: string}>}
    )?.ladders;
    if (!laddersObj || typeof laddersObj !== 'object' || Array.isArray(laddersObj)) {
      throw new Error('GET /arena.json did not include a ladders object');
    }
    await fetchLocalHtml(baseUrl, '/arena/');
    await fetchLocalJson(baseUrl, '/api/battles.json');
    const firstSlot = Object.keys(laddersObj)[0];
    if (firstSlot) {
      await fetchLocalJson(baseUrl, `/arena/ladders/${encodeURIComponent(firstSlot)}.json`);
      return laddersObj[firstSlot]?.id ?? firstSlot;
    }
    return undefined;
  } finally {
    await new Promise<void>(resolve => {
      if (server?.listening) {
        server.closeAllConnections();
        server.close(() => resolve());
      } else {
        resolve();
      }
    });
    closeApp?.();
    restoredDb.close();
  }
}

export async function verifyVpsBackup(
  backupPath: string,
  workDir: string,
  opts: {
    maxAgeHours?: number;
    skipServer?: boolean;
    now?: number;
    backupAt?: number;
    source?: string;
  } = {}
): Promise<VpsVerifyResult> {
  if (!fs.existsSync(backupPath)) {
    throw new Error(`VPS backup not found: ${backupPath}`);
  }
  const nowSec = opts.now ?? Math.floor(Date.now() / 1000);
  const maxAgeHours = opts.maxAgeHours ?? DEFAULT_MAX_AGE_HOURS;
  const backupAt = opts.backupAt ?? parseBackupTimestampSeconds(backupPath);
  const ageHours = assertFreshness(backupAt, maxAgeHours, nowSec, 'VPS backup');

  const sqlitePath = path.join(workDir, 'vps-restored.sqlite');
  await decompressZstdFile(backupPath, sqlitePath);

  let ladders: number;
  let agents: number;
  let versions: number;
  let matches: number;
  let latestMatchAt: number | undefined;

  const rawDb = new DatabaseSync(sqlitePath, {readOnly: true});
  try {
    assertIntegrityAndTables(rawDb, VPS_REQUIRED_TABLES, 'VPS backup');
    ladders = (rawDb.prepare('SELECT COUNT(*) AS n FROM ladders').get() as {n: number}).n;
    agents = (rawDb.prepare('SELECT COUNT(*) AS n FROM agents').get() as {n: number}).n;
    versions = (rawDb.prepare('SELECT COUNT(*) AS n FROM agent_versions').get() as {n: number}).n;
    matches = (rawDb.prepare('SELECT COUNT(*) AS n FROM matches').get() as {n: number}).n;
    const latestRow = rawDb
      .prepare('SELECT MAX(completed_at) AS latest FROM matches')
      .get() as {latest: number | null};
    latestMatchAt = latestRow.latest ?? undefined;
  } finally {
    rawDb.close();
  }

  let smokeLadderId: string | undefined;
  const serverSmokeChecked = !opts.skipServer;
  if (serverSmokeChecked) {
    smokeLadderId = await smokeTestServer(sqlitePath, path.join(workDir, 'public'));
  }

  return {
    source: opts.source ?? backupPath,
    backupAt,
    ageHours,
    ladders,
    agents,
    versions,
    matches,
    ...(latestMatchAt !== undefined ? {latestMatchAt} : {}),
    serverSmokeChecked,
    ...(smokeLadderId !== undefined ? {smokeLadderId} : {}),
  };
}

export async function verifyArenaBackup(
  backupPath: string,
  workDir: string,
  opts: {maxAgeHours?: number; now?: number; backupAt?: number; source?: string} = {}
): Promise<ArenaVerifyResult> {
  if (!fs.existsSync(backupPath)) {
    throw new Error(`Arena backup not found: ${backupPath}`);
  }
  const nowSec = opts.now ?? Math.floor(Date.now() / 1000);
  const maxAgeHours = opts.maxAgeHours ?? DEFAULT_MAX_AGE_HOURS;
  const backupAt = opts.backupAt ?? parseBackupTimestampSeconds(backupPath);
  const ageHours = assertFreshness(backupAt, maxAgeHours, nowSec, 'Arena state backup');

  const sqlitePath = path.join(workDir, 'arena-restored.sqlite');
  await decompressZstdFile(backupPath, sqlitePath);

  let counters: number;
  let localAgents: number;
  let localMatches: number;
  let outbox: number;
  let maxGlobalMatchSeq: number;

  const rawDb = new DatabaseSync(sqlitePath, {readOnly: true});
  try {
    assertIntegrityAndTables(rawDb, ARENA_REQUIRED_TABLES, 'Arena state backup');
    counters = (
      rawDb.prepare('SELECT COUNT(*) AS n FROM ladder_counters').get() as {n: number}
    ).n;
    localAgents = (
      rawDb.prepare('SELECT COUNT(*) AS n FROM local_agents').get() as {n: number}
    ).n;
    localMatches = (
      rawDb.prepare('SELECT COUNT(*) AS n FROM local_matches').get() as {n: number}
    ).n;
    outbox = (rawDb.prepare('SELECT COUNT(*) AS n FROM outbox').get() as {n: number}).n;
    const seqRow = rawDb
      .prepare('SELECT MAX(last_global_match_seq) AS seq FROM ladder_counters')
      .get() as {seq: number | null};
    maxGlobalMatchSeq = seqRow.seq ?? 0;
  } finally {
    rawDb.close();
  }

  const opened = new arenaDb.Database(sqlitePath, {readOnly: true});
  try {
    opened.listLocalAgents();
    opened.listOutbox();
    opened.listIncompleteMatchCheckpoints();
  } finally {
    opened.close();
  }

  return {
    source: opts.source ?? backupPath,
    backupAt,
    ageHours,
    counters,
    localAgents,
    localMatches,
    outbox,
    maxGlobalMatchSeq,
  };
}

export async function verifyLogArchive(
  archivePath: string,
  opts: {source?: string} = {}
): Promise<LogArchiveVerifyResult> {
  if (!fs.existsSync(archivePath)) {
    throw new Error(`Log archive not found: ${archivePath}`);
  }
  const compressedBytes = fs.statSync(archivePath).size;
  const stats = await archive.verifyTarZstEntries(archivePath);
  if (stats.logEntries <= 0) {
    throw new Error(`Log archive contains no .log entries: ${archivePath}`);
  }
  return {
    source: opts.source ?? archivePath,
    compressedBytes,
    entries: stats.entries,
    logEntries: stats.logEntries,
    uncompressedBytes: stats.uncompressedBytes,
  };
}

function defaultListGcs(prefix: string, recursive = false): string {
  const args = ['storage', 'ls', ...(recursive ? ['-r'] : []), '-l', prefix];
  return execFileSync('gcloud', args, {encoding: 'utf8', maxBuffer: 32 * 1024 * 1024});
}

function defaultDownloadGcs(uri: string, destPath: string): void {
  execFileSync('gcloud', ['storage', 'cp', uri, destPath], {encoding: 'utf8'});
}

export async function runVerifyBackups(
  argv: readonly string[],
  options: VerifyOptions = {}
): Promise<void> {
  const log = options.log ?? ((line: string) => console.log(line));
  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    log(USAGE);
    return;
  }
  if (parsed.skipVps && parsed.skipArena && parsed.skipLogs) {
    throw new Error('All checks were skipped; nothing to verify.');
  }

  const listGcs = options.listGcs ?? defaultListGcs;
  const downloadGcs = options.downloadGcs ?? defaultDownloadGcs;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-verify-backups-'));
  const failures: string[] = [];

  try {
    if (!parsed.skipVps) {
      try {
        let localPath = parsed.vpsBackup;
        let source = localPath ?? '';
        let backupAt: number | undefined;
        if (!localPath) {
          const listing = listGcs(`${parsed.bucket}/db-backups/vps/`);
          const newest = pickNewestGcsObject(
            listing,
            uri => /\/arena-[^/]+\.sqlite\.zst$/.test(uri)
          );
          if (!newest) {
            throw new Error(`No VPS backups found under ${parsed.bucket}/db-backups/vps/`);
          }
          source = newest.uri;
          backupAt = Math.floor(newest.updatedAtMillis / 1000);
          localPath = path.join(workDir, path.basename(newest.uri));
          downloadGcs(newest.uri, localPath);
        }
        const res = await verifyVpsBackup(localPath, workDir, {
          maxAgeHours: parsed.maxAgeHours,
          skipServer: parsed.skipServer,
          now: options.now,
          backupAt,
          source,
        });
        const serverNote = res.serverSmokeChecked
          ? ` | server OK${res.smokeLadderId ? ` (${res.smokeLadderId})` : ''}`
          : '';
        log(
          `PASS [vps]: ${res.source} (age=${res.ageHours.toFixed(1)}h, ` +
          `ladders=${res.ladders}, agents=${res.agents}, versions=${res.versions}, ` +
          `matches=${res.matches}${serverNote})`
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failures.push(`vps: ${msg}`);
        log(`FAIL [vps]: ${msg}`);
      }
    }

    if (!parsed.skipArena) {
      try {
        let localPath = parsed.arenaBackup;
        let source = localPath ?? '';
        let backupAt: number | undefined;
        if (!localPath) {
          const listing = listGcs(`${parsed.bucket}/db-backups/`);
          const newest = pickNewestGcsObject(
            listing,
            uri => /\/db-backups\/arena-state-[^/]+\.sqlite\.zst$/.test(uri)
          );
          if (!newest) {
            throw new Error(`No Arena state backups found under ${parsed.bucket}/db-backups/`);
          }
          source = newest.uri;
          backupAt = Math.floor(newest.updatedAtMillis / 1000);
          localPath = path.join(workDir, path.basename(newest.uri));
          downloadGcs(newest.uri, localPath);
        }
        const res = await verifyArenaBackup(localPath, workDir, {
          maxAgeHours: parsed.maxAgeHours,
          now: options.now,
          backupAt,
          source,
        });
        log(
          `PASS [arena]: ${res.source} (age=${res.ageHours.toFixed(1)}h, ` +
          `counters=${res.counters}, localAgents=${res.localAgents}, ` +
          `localMatches=${res.localMatches}, outbox=${res.outbox}, seq=${res.maxGlobalMatchSeq})`
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failures.push(`arena: ${msg}`);
        log(`FAIL [arena]: ${msg}`);
      }
    }

    if (!parsed.skipLogs) {
      try {
        let localPath = parsed.logArchive;
        let source = localPath ?? '';
        if (!localPath) {
          const listing = listGcs(`${parsed.bucket}/archives/`, true);
          const newest = pickNewestGcsObject(listing, uri => uri.endsWith('.tar.zst'));
          if (!newest) {
            throw new Error(`No .tar.zst log archives found under ${parsed.bucket}/archives/`);
          }
          source = newest.uri;
          localPath = path.join(workDir, path.basename(newest.uri));
          downloadGcs(newest.uri, localPath);
        }
        const res = await verifyLogArchive(localPath, {source});
        log(
          `PASS [logs]: ${res.source} (compressed=${res.compressedBytes}B, ` +
          `logs=${res.logEntries}/${res.entries}, uncompressed=${res.uncompressedBytes}B)`
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failures.push(`logs: ${msg}`);
        log(`FAIL [logs]: ${msg}`);
      }
    }
  } finally {
    if (parsed.keepTemp) {
      log(`Kept temporary files in ${workDir}`);
    } else {
      fs.rmSync(workDir, {recursive: true, force: true});
    }
  }

  if (failures.length > 0) {
    throw new Error(
      `Backup verification failed (${failures.length} check(s)): ${failures.join('; ')}`
    );
  }
}

if (require.main === module) {
  runVerifyBackups(process.argv.slice(2)).catch(err => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
