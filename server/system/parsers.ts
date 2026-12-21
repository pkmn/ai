import * as childProcess from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as tls from 'tls';

import * as util from '../../static/util';

export interface LoadMetrics {
  load1: number;
  load5: number;
  load15: number;
  cpus: number;
  uptimeSeconds: number;
  processUptimeSeconds: number;
}

export interface MemoryMetrics {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  swapTotalBytes: number;
  swapUsedBytes: number;
  processRssBytes: number;
  pressure?: 'normal' | 'warning' | 'critical';
}

export interface DiskMetrics {
  mount: string;
  label: string;
  mounted: boolean;
  totalBytes?: number;
  usedBytes?: number;
  availableBytes?: number;
  readBytesPerSecond?: number;
  writeBytesPerSecond?: number;
  ioBytesPerSecond?: number;
  iops?: number;
  busyPct?: number;
}

export interface NetworkProbe {
  target: string;
  ok: boolean;
  rttMillis?: number;
  checkedAt: number;
  error?: string;
}

export interface NetworkMetrics {
  iface?: string;
  rxBytesPerSecond?: number;
  txBytesPerSecond?: number;
  rxErrors?: number;
  txErrors?: number;
  internal?: NetworkProbe;
  external?: NetworkProbe;
}

export interface UpdateStatus {
  pending: number;
  security?: number;
  rebootRequired?: boolean;
  checkedAt: number;
  summary?: string;
}

export interface BackupStatus {
  lastBackupAt?: number;
  lastBackupBytes?: number;
  backupCount?: number;
  lastArchiveUploadAt?: number;
  archiveError?: string;
  archiveErrorAt?: number;
  checkedAt?: number;
}

export type RemoteBackupStatus = Pick<
  BackupStatus,
  'lastArchiveUploadAt' | 'archiveError' | 'archiveErrorAt'
>;

export interface DatabaseStorageMetrics {
  dbBytes: number;
  walBytes: number;
}

export interface SseViewerCounts {
  battles: number;
  tournaments: number;
  admin: number;
}

export interface TrafficMetrics {
  sse: SseViewerCounts;
  activeVisitors5m: number;
  requests1m: number;
  requests1h: number;
  errors4xx1h: number;
  rateLimited4291h: number;
  errors5xx1h: number;
  meanLatencyMillis?: number;
  p95LatencyMillis?: number;
  last5xx?: {
    at: number;
    path: string;
    status: number;
  };
}

export interface TlsCertStatus {
  expiresAt: number;
  daysRemaining: number;
  checkedAt?: number;
}

export interface ArenaFaultsSummary {
  matches: number;
  faults: number;
}

export interface PoolSyncStatus {
  vgcBot?: {
    format: string;
    updatedAt: number;
    teams: number;
    liveTeams?: number;
    lastDay?: string;
    lastBattleId?: number;
  };
  pkmnTeams?: {
    updatedAt: number;
    commit?: string;
  };
}

export interface VpsSystemInfo {
  collectedAt: number;
  hostname: string;
  platform: string;
  nodeVersion: string;
  gitCommit?: string;
  load: LoadMetrics;
  memory: MemoryMetrics;
  disks: DiskMetrics[];
  network: NetworkMetrics;
  updates?: UpdateStatus;
  backups: BackupStatus;
  pools?: PoolSyncStatus;
  database: DatabaseStorageMetrics;
  traffic: TrafficMetrics;
  tlsCert?: TlsCertStatus;
  arenaFaults24h: ArenaFaultsSummary;
}

export type TelemetryAuditSeverity = 'warn' | 'high';

export interface TelemetryAuditFlag {
  versionId: number;
  slug: string;
  name?: string;
  version: string;
  ladderId: string;
  severity: TelemetryAuditSeverity;
  summary: string;
  detail?: string;
  games: number;
}

export interface TelemetryAuditStatus {
  completedAt: number;
  gamesScanned: number;
  flags: TelemetryAuditFlag[];
  error?: string;
}

export interface ArenaSystemInfo {
  collectedAt: number;
  hostname: string;
  platform: string;
  nodeVersion: string;
  gitCommit?: string;
  load: LoadMetrics;
  memory: MemoryMetrics;
  disks: DiskMetrics[];
  network: NetworkMetrics;
  updates?: UpdateStatus;
  backups: BackupStatus;
  vpsBackup?: RemoteBackupStatus;
  audit?: TelemetryAuditStatus;
  database?: DatabaseStorageMetrics;
  outboxPending: number;
  daemonErrors: number;
  podmanState?: string;
  podmanCheckedAt?: number;
}

export interface ProcDiskSample {
  name: string;
  readsCompleted: number;
  sectorsRead: number;
  writesCompleted: number;
  sectorsWritten: number;
  ioTicksMillis: number;
}

export interface NetCounterSample {
  iface: string;
  rxBytes: number;
  txBytes: number;
  rxErrors: number;
  txErrors: number;
}

export interface MacIostatSample {
  transfers: number;
  megabytes: number;
}

export const VPS_BACKUP_DIR = '/var/lib/pkmn/backups';
export const VPS_BACKUP_FILE_RE = /^arena-.*\.sqlite\.zst$/;
export const PROBE_TIMEOUT_MILLIS = 5000;
export const FAST_SAMPLE_SECONDS = 60;
export const SLOW_PROBE_SECONDS = 15 * 60;
export const SLOW_PROBE_MILLIS = SLOW_PROBE_SECONDS * 1000;
export const BACKUP_RETRY_SECONDS = 5 * 60;

export function latestScheduledWindowStart(
  nowSeconds: number,
  hour: number,
  minute: number,
  useUtc: boolean
): number {
  const d = new Date(nowSeconds * 1000);
  const candidate = useUtc
    ? Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour, minute) / 1000)
    : Math.floor(
      new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour, minute, 0, 0).getTime() / 1000
    );
  return candidate <= nowSeconds ? candidate : candidate - 86400;
}

export function parseProcMeminfo(text: string): {
  totalBytes: number;
  availableBytes: number;
  usedBytes: number;
  swapTotalBytes: number;
  swapUsedBytes: number;
} | undefined {
  const fields = new Map<string, number>();
  for (const line of text.split('\n')) {
    const m = /^([A-Za-z0-9_()]+):\s+(\d+)\s*kB/i.exec(line.trim());
    if (m) fields.set(m[1], Number(m[2]) * 1024);
  }
  const totalBytes = fields.get('MemTotal');
  if (!totalBytes || totalBytes <= 0) return undefined;
  const availableBytes = fields.get('MemAvailable') ?? (
    (fields.get('MemFree') ?? 0) +
    (fields.get('Buffers') ?? 0) +
    (fields.get('Cached') ?? 0)
  );
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const swapTotalBytes = fields.get('SwapTotal') ?? 0;
  const swapFreeBytes = fields.get('SwapFree') ?? swapTotalBytes;
  const swapUsedBytes = Math.max(0, swapTotalBytes - swapFreeBytes);
  return {totalBytes, availableBytes, usedBytes, swapTotalBytes, swapUsedBytes};
}

export function parseProcDiskstats(text: string): Map<string, ProcDiskSample> {
  const out = new Map<string, ProcDiskSample>();
  for (const rawLine of text.split('\n')) {
    const parts = rawLine.trim().split(/\s+/);
    if (parts.length < 13) continue;
    const name = parts[2];
    if (!name || /^(?:loop|ram|dm-)\d+/.test(name)) continue;
    out.set(name, {
      name,
      readsCompleted: Number(parts[3]) || 0,
      sectorsRead: Number(parts[5]) || 0,
      writesCompleted: Number(parts[7]) || 0,
      sectorsWritten: Number(parts[9]) || 0,
      ioTicksMillis: Number(parts[12]) || 0,
    });
  }
  return out;
}

export function pickRootLinuxDisk(
  stats: ReadonlyMap<string, ProcDiskSample>,
  mountsText?: string
): string | undefined {
  if (mountsText) {
    for (const line of mountsText.split('\n')) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 2 || parts[1] !== '/') continue;
      const dev = parts[0].replace(/^\/dev\//, '');
      if (stats.has(dev)) return dev;
      const base = dev.replace(/p?\d+$/, '');
      if (stats.has(base)) return base;
    }
  }
  for (const candidate of ['vda', 'sda', 'nvme0n1', 'xvda', 'vda1', 'sda1']) {
    if (stats.has(candidate)) return candidate;
  }
  for (const name of stats.keys()) {
    if (/^(?:vd|sd|xvd)[a-z]$|^nvme\d+n\d+$/.test(name)) return name;
  }
  return stats.keys().next().value;
}

export function parseProcNetDev(text: string): NetCounterSample | undefined {
  let best: NetCounterSample | undefined;
  for (const rawLine of text.split('\n')) {
    const colon = rawLine.indexOf(':');
    if (colon === -1) continue;
    const iface = rawLine.slice(0, colon).trim();
    if (!iface || iface === 'lo' || /^(?:docker|veth|br-|virbr|wg)/.test(iface)) continue;
    const nums = rawLine.slice(colon + 1).trim().split(/\s+/);
    if (nums.length < 12) continue;
    const sample: NetCounterSample = {
      iface,
      rxBytes: Number(nums[0]) || 0,
      rxErrors: (Number(nums[2]) || 0) + (Number(nums[3]) || 0),
      txBytes: Number(nums[8]) || 0,
      txErrors: (Number(nums[10]) || 0) + (Number(nums[11]) || 0),
    };
    if (!best || (sample.rxBytes + sample.txBytes) > (best.rxBytes + best.txBytes)) {
      best = sample;
    }
  }
  return best;
}

export function parseProcNetTcpListening(text: string, port: number): boolean {
  const hexPort = port.toString(16).toUpperCase().padStart(4, '0');
  for (const rawLine of text.split('\n').slice(1)) {
    const parts = rawLine.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const localAddr = parts[1];
    const state = parts[3];
    // `0A` = TCP_LISTEN in Linux /proc/net/tcp
    if (state === '0A' && localAddr.toUpperCase().endsWith(`:${hexPort}`)) {
      return true;
    }
  }
  return false;
}

export function parseUbuntuUpdates(
  text: string | undefined,
  rebootRequired: boolean,
  checkedAt: number
): UpdateStatus | undefined {
  if (text === undefined && !rebootRequired) return undefined;
  const pendingMatch = text ? /(\d+)\s+updates?\s+can\s+be\s+applied/i.exec(text) : undefined;
  const secMatch = text
    ? /(\d+)\s+of\s+these\s+updates?\s+are\s+(?:standard\s+)?security\s+updates?/i.exec(text)
    : undefined;
  const pending = pendingMatch ? Number(pendingMatch[1]) : 0;
  const security = secMatch ? Number(secMatch[1]) : 0;
  return {
    pending,
    security,
    rebootRequired,
    checkedAt,
  };
}

export function parseMacVmStat(text: string): {
  pageSize: number;
  usedBytes: number;
} | undefined {
  const pageMatch = /page size of (\d+) bytes/i.exec(text);
  const pageSize = pageMatch ? Number(pageMatch[1]) : 16384;
  const readPages = (label: string): number => {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = new RegExp(`^${escaped}:\\s+(\\d+)\\.?$`, 'm').exec(text);
    return m ? Number(m[1]) : 0;
  };
  const anonymous = readPages('Anonymous pages');
  const purgeable = readPages('Pages purgeable');
  const wired = readPages('Pages wired down');
  const compressor = readPages('Pages occupied by compressor');
  if (wired === 0 && anonymous === 0) return undefined;
  const usedPages = Math.max(0, anonymous - purgeable) + wired + compressor;
  return {pageSize, usedBytes: usedPages * pageSize};
}

export function parseMacSwapUsage(text: string): {
  swapTotalBytes: number;
  swapUsedBytes: number;
} | undefined {
  const parseUnit = (val: string, unit: string): number => {
    const n = Number(val);
    const u = unit.toUpperCase();
    if (u === 'G') return Math.round(n * 1024 * 1024 * 1024);
    if (u === 'M') return Math.round(n * 1024 * 1024);
    if (u === 'K') return Math.round(n * 1024);
    return Math.round(n);
  };
  const totalMatch = /total\s*=\s*([\d.]+)([KMG]?)/i.exec(text);
  const usedMatch = /used\s*=\s*([\d.]+)([KMG]?)/i.exec(text);
  if (!totalMatch || !usedMatch) return undefined;
  return {
    swapTotalBytes: parseUnit(totalMatch[1], totalMatch[2]),
    swapUsedBytes: parseUnit(usedMatch[1], usedMatch[2]),
  };
}

export function parseMacSysctlMemory(text: string): {
  swapTotalBytes?: number;
  swapUsedBytes?: number;
  pressure?: 'normal' | 'warning' | 'critical';
} {
  const swap = parseMacSwapUsage(text);
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const lastNum = lines.length > 0 ? Number(lines[lines.length - 1]) : NaN;
  const pressure: MemoryMetrics['pressure'] = lastNum === 4
    ? 'critical'
    : lastNum === 2
      ? 'warning'
      : lastNum === 1
        ? 'normal'
        : undefined;
  return {
    ...(swap ? {swapTotalBytes: swap.swapTotalBytes, swapUsedBytes: swap.swapUsedBytes} : {}),
    ...(pressure ? {pressure} : {}),
  };
}

export function parseMacIostat(text: string): Map<string, MacIostatSample> {
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const out = new Map<string, MacIostatSample>();
  if (lines.length < 3) return out;
  const disks = lines[0].split(/\s+/);
  const values = lines[lines.length - 1].split(/\s+/).map(Number);
  for (let i = 0; i < disks.length; i++) {
    const base = i * 3;
    if (base + 2 >= values.length) break;
    const transfers = values[base + 1];
    const megabytes = values[base + 2];
    if (Number.isFinite(transfers) && Number.isFinite(megabytes)) {
      out.set(disks[i], {transfers, megabytes});
    }
  }
  return out;
}

export function parseMacNetstat(
  text: string,
  preferredIface?: string
): NetCounterSample | undefined {
  let preferred: NetCounterSample | undefined;
  let fallback: NetCounterSample | undefined;
  for (const line of text.split('\n').slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 10) continue;
    const iface = parts[0];
    const network = parts[2];
    if (!network.startsWith('<Link#')) continue;
    if (iface === 'lo0' || /^(?:gif|stf|anpi|bridge|ap|awdl|llw|utun|pktap)/.test(iface)) {
      continue;
    }
    // Format varies by whether MAC address column is present (10 vs 11 columns).
    const hasMac = parts.length >= 11 && parts[3].includes(':');
    const offset = hasMac ? 1 : 0;
    const rxErrors = Number(parts[4 + offset]);
    const rxBytes = Number(parts[5 + offset]);
    const txErrors = Number(parts[7 + offset]);
    const txBytes = Number(parts[8 + offset]);
    if (!Number.isFinite(rxBytes) || !Number.isFinite(txBytes)) continue;
    const sample: NetCounterSample = {
      iface,
      rxBytes,
      txBytes,
      rxErrors: Number.isFinite(rxErrors) ? rxErrors : 0,
      txErrors: Number.isFinite(txErrors) ? txErrors : 0,
    };
    if (preferredIface && iface === preferredIface) {
      preferred = sample;
    }
    if (!fallback || (sample.rxBytes + sample.txBytes) > (fallback.rxBytes + fallback.txBytes)) {
      fallback = sample;
    }
  }
  return preferred ?? fallback;
}

export function parseMacSoftwareUpdate(text: string, checkedAt: number): UpdateStatus {
  const labels: string[] = [];
  let rebootRequired = false;
  for (const line of text.split('\n')) {
    const m = /^\s*\*\s*Label:\s*(.+)$/.exec(line);
    if (m) labels.push(m[1].trim());
    if (/Action:\s*restart/i.test(line)) rebootRequired = true;
  }
  return {
    pending: labels.length,
    rebootRequired,
    checkedAt,
    ...(labels.length > 0 ? {summary: labels.slice(0, 3).join(', ')} : {}),
  };
}

export function parseDiskutilPhysicalDisk(text: string): string | undefined {
  const storeMatch = /APFS Physical Store:\s+(disk\d+)/i.exec(text);
  if (storeMatch) return storeMatch[1];
  const wholeMatch = /Part of Whole:\s+(disk\d+)/i.exec(text);
  if (wholeMatch) return wholeMatch[1];
  return undefined;
}

function statFileBytes(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

export function statDatabaseFiles(dbPath: string): DatabaseStorageMetrics {
  if (!dbPath || dbPath === ':memory:') return {dbBytes: 0, walBytes: 0};
  return {
    dbBytes: statFileBytes(dbPath),
    walBytes: statFileBytes(`${dbPath}-wal`),
  };
}

export function statMountSpace(mount: string, label: string, mounted: boolean): DiskMetrics {
  if (!mounted) return {mount, label, mounted: false};
  try {
    const st = fs.statfsSync(mount);
    const totalBytes = st.blocks * st.bsize;
    const availableBytes = st.bavail * st.bsize;
    const usedBytes = Math.max(0, totalBytes - st.bfree * st.bsize);
    return {mount, label, mounted: true, totalBytes, usedBytes, availableBytes};
  } catch {
    return {mount, label, mounted: false};
  }
}

export function scanLatestBackup(
  dir: string,
  pattern: RegExp
): {lastBackupAt?: number; lastBackupBytes?: number; latestName?: string; backupCount: number} {
  try {
    if (!fs.existsSync(dir)) return {backupCount: 0};
    let lastBackupAt: number | undefined;
    let lastBackupBytes: number | undefined;
    let latestName: string | undefined;
    let backupCount = 0;
    for (const name of fs.readdirSync(dir)) {
      if (!pattern.test(name)) continue;
      backupCount++;
      try {
        const st = fs.statSync(path.join(dir, name));
        const mtimeSeconds = Math.floor(st.mtimeMs / 1000);
        if (
          lastBackupAt === undefined ||
          mtimeSeconds > lastBackupAt ||
          (mtimeSeconds === lastBackupAt && (latestName === undefined || name > latestName))
        ) {
          lastBackupAt = mtimeSeconds;
          lastBackupBytes = st.size;
          latestName = name;
        }
      } catch {}
    }
    return {lastBackupAt, lastBackupBytes, latestName, backupCount};
  } catch {
    return {backupCount: 0};
  }
}

export const GIT_COMMIT: string | undefined = (() => {
  try {
    const out = childProcess.execFileSync(
      'git',
      ['rev-parse', '--short=8', 'HEAD'],
      {cwd: util.ROOT, encoding: 'utf8', timeout: 1000}
    ).trim();
    return /^[0-9a-f]{7,12}$/i.test(out) ? out.slice(0, 8) : undefined;
  } catch {
    return undefined;
  }
})();

export function execTextAsync(
  cmd: string,
  args: string[],
  timeoutMillis = 5000
): Promise<string | undefined> {
  return new Promise(resolve => {
    childProcess.execFile(
      cmd,
      args,
      {encoding: 'utf8', timeout: timeoutMillis, maxBuffer: 512 * 1024},
      (err, stdout) => {
        if (err) {
          resolve(undefined);
          return;
        }
        resolve(stdout);
      }
    );
  });
}

export async function probeHttpsUrl(url: string, label: string): Promise<NetworkProbe> {
  const start = Date.now();
  const checkedAt = Math.floor(start / 1000);
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      headers: {'user-agent': 'pkmn.ai-health/1.0'},
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MILLIS),
    });
    const rttMillis = Math.max(1, Date.now() - start);
    // Any HTTP response (even 401 on ghcr.io/v2/ without token) proves DNS + TLS + HTTP work.
    return {
      target: label,
      ok: res.status < 500,
      rttMillis,
      checkedAt,
      ...(res.status >= 500 ? {error: `HTTP ${res.status}`} : {}),
    };
  } catch (err) {
    return {
      target: label,
      ok: false,
      checkedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function readTlsCertStatus(certPath: string, nowSeconds: number): TlsCertStatus | undefined {
  try {
    if (!fs.existsSync(certPath)) return undefined;
    const pem = fs.readFileSync(certPath, 'utf8');
    const cert = new crypto.X509Certificate(pem);
    const expiresAt = Math.floor(Date.parse(cert.validTo) / 1000);
    if (!Number.isFinite(expiresAt)) return undefined;
    const daysRemaining = Math.floor((expiresAt - nowSeconds) / 86400);
    return {expiresAt, daysRemaining, checkedAt: nowSeconds};
  } catch {
    return undefined;
  }
}

export function probeTlsCertEndpoint(
  host: string,
  port: number,
  servername: string,
  nowSeconds: number,
  timeoutMillis = PROBE_TIMEOUT_MILLIS
): Promise<TlsCertStatus | undefined> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (val: TlsCertStatus | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(val);
    };
    const socket = tls.connect({
      host,
      port,
      servername,
      rejectUnauthorized: false,
    }, () => {
      try {
        const peer = socket.getPeerCertificate(false);
        const validTo = peer?.raw
          ? new crypto.X509Certificate(peer.raw).validTo
          : peer?.valid_to;
        const expiresAt = validTo ? Math.floor(Date.parse(validTo) / 1000) : NaN;
        if (!Number.isFinite(expiresAt)) {
          finish(undefined);
          return;
        }
        const daysRemaining = Math.floor((expiresAt - nowSeconds) / 86400);
        finish({expiresAt, daysRemaining, checkedAt: nowSeconds});
      } catch {
        finish(undefined);
      }
    });
    const timer = setTimeout(() => finish(undefined), timeoutMillis);
    timer.unref?.();
    socket.on('error', () => finish(undefined));
  });
}

function readGitHeadCommit(repoDir: string): string | undefined {
  try {
    const gitDir = path.join(repoDir, '.git');
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    let sha = head;
    if (head.startsWith('ref: ')) {
      const refName = head.slice(5).trim();
      const refPath = path.join(gitDir, refName);
      if (fs.existsSync(refPath)) {
        sha = fs.readFileSync(refPath, 'utf8').trim();
      } else {
        const packed = fs.readFileSync(path.join(gitDir, 'packed-refs'), 'utf8');
        const line = packed.split('\n').find(l => !l.startsWith('#') && l.endsWith(` ${refName}`));
        sha = line ? line.split(' ')[0] : '';
      }
    }
    return /^[0-9a-f]{7,40}$/i.test(sha) ? sha.slice(0, 7) : undefined;
  } catch {
    return undefined;
  }
}

export function readPoolSyncStatus(poolsDir: string): PoolSyncStatus | undefined {
  const status: PoolSyncStatus = {};

  // 1. Dynamic vgc.bot pool (`<poolsDir>/vgc.bot/<format>/.cursor.json` + `live-state-<fmt>.json`)
  try {
    const vgcRoot = path.join(poolsDir, 'vgc.bot');
    if (fs.existsSync(vgcRoot)) {
      let best: PoolSyncStatus['vgcBot'];
      for (const entry of fs.readdirSync(vgcRoot, {withFileTypes: true})) {
        if (!entry.isDirectory() || entry.name === 'archives' || entry.name.startsWith('.')) {
          continue;
        }
        const cursorPath = path.join(vgcRoot, entry.name, '.cursor.json');
        const cursorStat = fs.statSync(cursorPath, {throwIfNoEntry: false});
        if (!cursorStat?.isFile()) continue;
        try {
          const parsed = JSON.parse(fs.readFileSync(cursorPath, 'utf8')) as {
            updatedAt?: string;
            exportedTeamsCount?: number;
            liveTeamsCount?: number;
            lastDay?: string;
            lastBattleId?: number;
            liveLastBattleId?: number;
          };
          const parsedAt = parsed.updatedAt ? Math.floor(Date.parse(parsed.updatedAt) / 1000) : 0;
          let updatedAt = Number.isFinite(parsedAt) && parsedAt > 0
            ? parsedAt
            : Math.floor(cursorStat.mtimeMs / 1000);
          let lastBattleId = parsed.liveLastBattleId ?? parsed.lastBattleId;
          // `syncLiveTail` only rewrites `.cursor.json` when teams change, whereas `live-state-*`
          // updates on every hourly scan.
          const livePath = path.join(vgcRoot, `live-state-${entry.name}.json`);
          const liveStat = fs.statSync(livePath, {throwIfNoEntry: false});
          if (liveStat?.isFile()) {
            const liveMtime = Math.floor(liveStat.mtimeMs / 1000);
            if (liveMtime > updatedAt) updatedAt = liveMtime;
            try {
              const live = JSON.parse(fs.readFileSync(livePath, 'utf8')) as {
                lastBattleId?: number;
              };
              if (
                typeof live.lastBattleId === 'number' &&
                (lastBattleId === undefined || live.lastBattleId > lastBattleId)
              ) {
                lastBattleId = live.lastBattleId;
              }
            } catch {}
          }
          const cand: NonNullable<PoolSyncStatus['vgcBot']> = {
            format: entry.name,
            updatedAt,
            teams: typeof parsed.exportedTeamsCount === 'number' ? parsed.exportedTeamsCount : 0,
            ...(typeof parsed.liveTeamsCount === 'number'
              ? {liveTeams: parsed.liveTeamsCount}
              : {}),
            ...(parsed.lastDay ? {lastDay: parsed.lastDay} : {}),
            ...(typeof lastBattleId === 'number' ? {lastBattleId} : {}),
          };
          if (!best || cand.updatedAt > best.updatedAt) best = cand;
        } catch {}
      }
      if (best) status.vgcBot = best;
    }
  } catch {}

  // 2. Runtime pkmn/teams mirror (`<poolsDir>/pkmn/{teams,work,state}`)
  try {
    const pkmnRoot = path.join(poolsDir, 'pkmn');
    const teamsDir = path.join(pkmnRoot, 'teams');
    const mtimeCandidates = [
      path.join(teamsDir, '.git', 'FETCH_HEAD'),
      path.join(teamsDir, '.git', 'HEAD'),
      path.join(pkmnRoot, 'work', '.git', 'FETCH_HEAD'),
      path.join(pkmnRoot, 'state', 'teams-db.json'),
    ];
    let latestMillis = 0;
    for (const p of mtimeCandidates) {
      const st = fs.statSync(p, {throwIfNoEntry: false});
      if (st && st.mtimeMs > latestMillis) latestMillis = st.mtimeMs;
    }
    if (latestMillis > 0) {
      const commit = readGitHeadCommit(teamsDir);
      status.pkmnTeams = {
        updatedAt: Math.floor(latestMillis / 1000),
        ...(commit ? {commit} : {}),
      };
    }
  } catch {}

  return status.vgcBot || status.pkmnTeams ? status : undefined;
}

export interface NetRateState {
  prev?: {atMillis: number; sample: NetCounterSample};
  rates?: {rxBytesPerSecond: number; txBytesPerSecond: number};
}

export function advanceNetRates(
  state: NetRateState,
  cur: NetCounterSample,
  nowMillis: number
): NetRateState['rates'] {
  if (state.prev?.sample.iface !== cur.iface) {
    state.prev = {atMillis: nowMillis, sample: cur};
    state.rates = undefined;
    return undefined;
  }
  const dtSeconds = (nowMillis - state.prev.atMillis) / 1000;
  if (dtSeconds < 0.5) {
    return state.rates;
  }
  state.rates = {
    rxBytesPerSecond: Math.round(Math.max(0, cur.rxBytes - state.prev.sample.rxBytes) / dtSeconds),
    txBytesPerSecond: Math.round(Math.max(0, cur.txBytes - state.prev.sample.txBytes) / dtSeconds),
  };
  state.prev = {atMillis: nowMillis, sample: cur};
  return state.rates;
}

