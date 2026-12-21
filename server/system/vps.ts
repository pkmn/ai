import * as fs from 'fs';
import * as os from 'os';

import {POOLS_DIR} from '../../db/ladders';

import {
  ArenaFaultsSummary,
  BACKUP_RETRY_SECONDS,
  BackupStatus,
  DiskMetrics,
  GIT_COMMIT,
  LoadMetrics,
  MemoryMetrics,
  NetRateState,
  NetworkMetrics,
  NetworkProbe,
  PoolSyncStatus,
  ProcDiskSample,
  SLOW_PROBE_MILLIS,
  SseViewerCounts,
  TlsCertStatus,
  UpdateStatus,
  VPS_BACKUP_DIR,
  VPS_BACKUP_FILE_RE,
  VpsSystemInfo,
  advanceNetRates,
  execTextAsync,
  latestScheduledWindowStart,
  parseMacSwapUsage,
  parseMacVmStat,
  parseProcDiskstats,
  parseProcMeminfo,
  parseProcNetDev,
  parseProcNetTcpListening,
  parseUbuntuUpdates,
  pickRootLinuxDisk,
  probeHttpsUrl,
  probeTlsCertEndpoint,
  readPoolSyncStatus,
  readTlsCertStatus,
  scanLatestBackup,
  statDatabaseFiles,
  statMountSpace,
} from './parsers';
import {TrafficTracker} from './traffic';

const VPS_TLS_CERT_PATH = '/etc/letsencrypt/live/pkmn.ai/fullchain.pem';
const VPS_UPDATES_PATH = '/var/lib/update-notifier/updates-available';
const VPS_REBOOT_PATH = '/var/run/reboot-required';
const VPS_PROBE_URL = 'https://api.github.com/zen';
const TLS_REFRESH_MILLIS = 6 * 60 * 60_000;
const VPS_BACKUP_HOUR_UTC = 9;
const VPS_BACKUP_MINUTE_UTC = 50;

export interface VpsMonitorOptions {
  dbPath: string;
  traffic?: TrafficTracker;
  backupDir?: string;
  poolsDir?: string;
  tlsCertPath?: string;
  tlsProbe?: {host: string; port: number; servername: string};
  now?: () => number;
}

export interface LinuxDiskRateState {
  prev?: {atMillis: number; sample: ProcDiskSample};
  rates?: {readBytesPerSecond: number; writeBytesPerSecond: number; iops: number; busyPct: number};
}

export function advanceLinuxDiskRates(
  state: LinuxDiskRateState,
  cur: ProcDiskSample,
  nowMillis: number
): LinuxDiskRateState['rates'] {
  if (state.prev?.sample.name !== cur.name) {
    state.prev = {atMillis: nowMillis, sample: cur};
    state.rates = undefined;
    return undefined;
  }
  const dtSeconds = (nowMillis - state.prev.atMillis) / 1000;
  if (dtSeconds < 0.5) {
    // Keep the previous baseline and most recent rates during sub-500ms bursts (e.g. /admin load
    // immediately followed by /api/admin/stream connect) so rates are never erased.
    return state.rates;
  }
  const dReadSec = Math.max(0, cur.sectorsRead - state.prev.sample.sectorsRead);
  const dWriteSec = Math.max(0, cur.sectorsWritten - state.prev.sample.sectorsWritten);
  const dOps = Math.max(0, cur.readsCompleted - state.prev.sample.readsCompleted) +
    Math.max(0, cur.writesCompleted - state.prev.sample.writesCompleted);
  const dTicks = Math.max(0, cur.ioTicksMillis - state.prev.sample.ioTicksMillis);
  state.rates = {
    readBytesPerSecond: Math.round((dReadSec * 512) / dtSeconds),
    writeBytesPerSecond: Math.round((dWriteSec * 512) / dtSeconds),
    iops: Math.round(dOps / dtSeconds),
    busyPct: Math.min(100, Math.round((dTicks / (dtSeconds * 1000)) * 100)),
  };
  state.prev = {atMillis: nowMillis, sample: cur};
  return state.rates;
}

export class VpsHostMonitor {
  private readonly dbPath: string;
  private readonly traffic: TrafficTracker | undefined;
  private readonly backupDir: string;
  private readonly poolsDir: string;
  private readonly tlsCertPath: string;
  private readonly tlsProbe: {host: string; port: number; servername: string} | undefined;
  private readonly now: () => number;
  private readonly diskRateState: LinuxDiskRateState;
  private readonly netRateState: NetRateState;
  private cachedExternalProbe: NetworkProbe | undefined;
  private cachedTlsCert: TlsCertStatus | undefined;
  private tlsChecked: boolean;
  private cachedBackups: BackupStatus | undefined;
  private lastBackupScanAt: number | undefined;
  private cachedPools: PoolSyncStatus | undefined;
  private lastPoolsScanAt: number | undefined;
  private cachedMacMem: {usedBytes: number; swapTotalBytes: number; swapUsedBytes: number} |
    undefined;
  private probeTimer: ReturnType<typeof setInterval> | undefined;
  private tlsTimer: ReturnType<typeof setInterval> | undefined;

  constructor(opts: VpsMonitorOptions) {
    this.dbPath = opts.dbPath;
    this.traffic = opts.traffic;
    this.backupDir = opts.backupDir ?? VPS_BACKUP_DIR;
    this.poolsDir = opts.poolsDir ?? POOLS_DIR;
    this.tlsCertPath = opts.tlsCertPath ?? VPS_TLS_CERT_PATH;
    // `/etc/letsencrypt/{live,archive}` are `0700 root:root` under `User=pkmn`, so Linux prod
    // falls back to probing local Nginx on loopback `:443` when the PEM file is unreadable.
    this.tlsProbe = opts.tlsProbe ?? (
      !opts.tlsCertPath && process.platform === 'linux'
        ? {host: '127.0.0.1', port: 443, servername: 'pkmn.ai'}
        : undefined
    );
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.diskRateState = {};
    this.netRateState = {};
    this.cachedExternalProbe = undefined;
    this.cachedTlsCert = undefined;
    this.tlsChecked = false;
    this.cachedBackups = undefined;
    this.lastBackupScanAt = undefined;
    this.cachedPools = undefined;
    this.lastPoolsScanAt = undefined;
    this.cachedMacMem = undefined;
    this.probeTimer = undefined;
    this.tlsTimer = undefined;
  }

  start(): void {
    if (this.probeTimer) return;
    this.refreshSlowProbes().catch(() => {});
    this.refreshTlsCert().catch(() => {});
    this.probeTimer = setInterval(() => {
      this.refreshSlowProbes().catch(() => {});
    }, SLOW_PROBE_MILLIS);
    this.probeTimer.unref?.();
    this.tlsTimer = setInterval(() => {
      this.refreshTlsCert().catch(() => {});
    }, TLS_REFRESH_MILLIS);
    this.tlsTimer.unref?.();
  }

  stop(): void {
    if (this.probeTimer) {
      clearInterval(this.probeTimer);
      this.probeTimer = undefined;
    }
    if (this.tlsTimer) {
      clearInterval(this.tlsTimer);
      this.tlsTimer = undefined;
    }
  }

  async refreshTlsCert(): Promise<TlsCertStatus | undefined> {
    const nowSeconds = this.now();
    let cert = readTlsCertStatus(this.tlsCertPath, nowSeconds);
    if (!cert && this.tlsProbe) {
      cert = await probeTlsCertEndpoint(
        this.tlsProbe.host,
        this.tlsProbe.port,
        this.tlsProbe.servername,
        nowSeconds
      );
    }
    this.cachedTlsCert = cert;
    this.tlsChecked = true;
    return cert;
  }

  private async refreshSlowProbes(): Promise<void> {
    this.cachedExternalProbe = await probeHttpsUrl(VPS_PROBE_URL, 'api.github.com');
    if (process.platform === 'darwin') {
      const [vmOut, swapOut] = await Promise.all([
        execTextAsync('vm_stat', []),
        execTextAsync('sysctl', ['-n', 'vm.swapusage']),
      ]);
      const vm = vmOut ? parseMacVmStat(vmOut) : undefined;
      const swap = swapOut ? parseMacSwapUsage(swapOut) : undefined;
      if (vm || swap) {
        this.cachedMacMem = {
          usedBytes: vm?.usedBytes ?? Math.max(0, os.totalmem() - os.freemem()),
          swapTotalBytes: swap?.swapTotalBytes ?? 0,
          swapUsedBytes: swap?.swapUsedBytes ?? 0,
        };
      }
    }
  }

  sampleNow(input: {
    sse: SseViewerCounts;
    arenaFaults24h: ArenaFaultsSummary;
    lastHeartbeatAt?: number;
  }): VpsSystemInfo {
    const nowSeconds = this.now();
    const nowMillis = Date.now();
    const [load1, load5, load15] = os.loadavg();
    const load: LoadMetrics = {
      load1: Number(load1.toFixed(2)),
      load5: Number(load5.toFixed(2)),
      load15: Number(load15.toFixed(2)),
      cpus: os.cpus().length,
      uptimeSeconds: Math.floor(os.uptime()),
      processUptimeSeconds: Math.floor(process.uptime()),
    };

    const memory = this.sampleMemory();
    const disks = this.sampleDisks(nowMillis);
    const network = this.sampleNetwork(nowSeconds, nowMillis, input.lastHeartbeatAt);
    const updates = this.sampleUpdates(nowSeconds);
    const backups = this.sampleBackups(nowSeconds);
    const pools = this.samplePools(nowSeconds);
    const database = statDatabaseFiles(this.dbPath);
    const traffic = this.traffic
      ? this.traffic.snapshot(input.sse, nowSeconds)
      : {
        sse: input.sse,
        activeVisitors5m: 0,
        requests1m: 0,
        requests1h: 0,
        errors4xx1h: 0,
        rateLimited4291h: 0,
        errors5xx1h: 0,
      };
    if (!this.tlsChecked) {
      this.cachedTlsCert = readTlsCertStatus(this.tlsCertPath, nowSeconds);
      this.tlsChecked = true;
    }
    const tlsCert = this.cachedTlsCert
      ? {
        ...this.cachedTlsCert,
        daysRemaining: Math.floor((this.cachedTlsCert.expiresAt - nowSeconds) / 86400),
      }
      : undefined;

    return {
      collectedAt: nowSeconds,
      hostname: os.hostname(),
      platform: `${os.type()} ${os.release()} (${os.arch()})`,
      nodeVersion: process.version,
      ...(GIT_COMMIT ? {gitCommit: GIT_COMMIT} : {}),
      load,
      memory,
      disks,
      network,
      ...(updates ? {updates} : {}),
      backups,
      ...(pools ? {pools} : {}),
      database,
      traffic,
      ...(tlsCert ? {tlsCert} : {}),
      arenaFaults24h: input.arenaFaults24h,
    };
  }

  private sampleMemory(): MemoryMetrics {
    const rss = process.memoryUsage().rss;
    if (process.platform === 'linux') {
      try {
        const parsed = parseProcMeminfo(fs.readFileSync('/proc/meminfo', 'utf8'));
        if (parsed) {
          return {...parsed, processRssBytes: rss};
        }
      } catch {}
    }
    const totalBytes = os.totalmem();
    if (this.cachedMacMem) {
      const usedBytes = Math.min(totalBytes, this.cachedMacMem.usedBytes);
      return {
        totalBytes,
        usedBytes,
        availableBytes: Math.max(0, totalBytes - usedBytes),
        swapTotalBytes: this.cachedMacMem.swapTotalBytes,
        swapUsedBytes: this.cachedMacMem.swapUsedBytes,
        processRssBytes: rss,
      };
    }
    const availableBytes = os.freemem();
    return {
      totalBytes,
      usedBytes: Math.max(0, totalBytes - availableBytes),
      availableBytes,
      swapTotalBytes: 0,
      swapUsedBytes: 0,
      processRssBytes: rss,
    };
  }

  private sampleDisks(nowMillis: number): DiskMetrics[] {
    const rootDisk = statMountSpace('/', 'Root', true);
    if (process.platform === 'linux') {
      try {
        const stats = parseProcDiskstats(fs.readFileSync('/proc/diskstats', 'utf8'));
        const mounts = fs.existsSync('/proc/mounts')
          ? fs.readFileSync('/proc/mounts', 'utf8')
          : undefined;
        const dev = pickRootLinuxDisk(stats, mounts);
        const cur = dev ? stats.get(dev) : undefined;
        if (cur) {
          const rates = advanceLinuxDiskRates(this.diskRateState, cur, nowMillis);
          if (rates) {
            rootDisk.readBytesPerSecond = rates.readBytesPerSecond;
            rootDisk.writeBytesPerSecond = rates.writeBytesPerSecond;
            rootDisk.iops = rates.iops;
            rootDisk.busyPct = rates.busyPct;
          }
        }
      } catch {}
    }
    return [rootDisk];
  }

  private sampleNetwork(
    nowSeconds: number,
    nowMillis: number,
    lastHeartbeatAt?: number
  ): NetworkMetrics {
    const out: NetworkMetrics = {};
    if (process.platform === 'linux') {
      try {
        const cur = parseProcNetDev(fs.readFileSync('/proc/net/dev', 'utf8'));
        if (cur) {
          out.iface = cur.iface;
          out.rxErrors = cur.rxErrors;
          out.txErrors = cur.txErrors;
          const rates = advanceNetRates(this.netRateState, cur, nowMillis);
          if (rates) {
            out.rxBytesPerSecond = rates.rxBytesPerSecond;
            out.txBytesPerSecond = rates.txBytesPerSecond;
          }
        }
      } catch {}

      try {
        const tcp = fs.readFileSync('/proc/net/tcp', 'utf8');
        const tunnelOpen = parseProcNetTcpListening(tcp, 2222);
        out.internal = {
          target: 'SSH tunnel :2222',
          ok: tunnelOpen,
          checkedAt: nowSeconds,
          ...(!tunnelOpen ? {error: 'not listening'} : {}),
        };
      } catch {}
    } else if (lastHeartbeatAt !== undefined) {
      const age = Math.max(0, nowSeconds - lastHeartbeatAt);
      out.internal = {
        target: 'Arena heartbeat',
        ok: age < 15 * 60,
        checkedAt: nowSeconds,
        ...(age >= 15 * 60 ? {error: `stale (${Math.floor(age / 60)}m)`} : {}),
      };
    }

    if (this.cachedExternalProbe) {
      out.external = this.cachedExternalProbe;
    }
    return out;
  }

  private sampleUpdates(nowSeconds: number): UpdateStatus | undefined {
    if (process.platform !== 'linux') return undefined;
    let text: string | undefined;
    try {
      if (fs.existsSync(VPS_UPDATES_PATH)) {
        text = fs.readFileSync(VPS_UPDATES_PATH, 'utf8');
      }
    } catch {}
    let rebootRequired = false;
    try {
      rebootRequired = fs.existsSync(VPS_REBOOT_PATH);
    } catch {}
    return parseUbuntuUpdates(text, rebootRequired, nowSeconds);
  }

  private samplePools(nowSeconds: number): PoolSyncStatus | undefined {
    if (this.lastPoolsScanAt !== undefined && nowSeconds - this.lastPoolsScanAt < 60) {
      return this.cachedPools;
    }
    this.cachedPools = readPoolSyncStatus(this.poolsDir);
    this.lastPoolsScanAt = nowSeconds;
    return this.cachedPools;
  }

  private sampleBackups(nowSeconds: number): BackupStatus {
    const windowStart = latestScheduledWindowStart(
      nowSeconds,
      VPS_BACKUP_HOUR_UTC,
      VPS_BACKUP_MINUTE_UTC,
      true
    );
    if (
      this.cachedBackups?.lastBackupAt !== undefined &&
      this.cachedBackups.lastBackupAt >= windowStart
    ) {
      return this.cachedBackups;
    }
    if (
      this.cachedBackups &&
      this.lastBackupScanAt !== undefined &&
      nowSeconds - this.lastBackupScanAt < BACKUP_RETRY_SECONDS
    ) {
      return this.cachedBackups;
    }
    const scanned = scanLatestBackup(this.backupDir, VPS_BACKUP_FILE_RE);
    this.cachedBackups = {
      ...(scanned.lastBackupAt !== undefined ? {lastBackupAt: scanned.lastBackupAt} : {}),
      ...(scanned.lastBackupBytes !== undefined
        ? {lastBackupBytes: scanned.lastBackupBytes}
        : {}),
      backupCount: scanned.backupCount,
      checkedAt: nowSeconds,
    };
    this.lastBackupScanAt = nowSeconds;
    return this.cachedBackups;
  }
}

