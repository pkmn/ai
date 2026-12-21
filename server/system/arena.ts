import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  ArenaSystemInfo,
  BACKUP_RETRY_SECONDS,
  BackupStatus,
  DiskMetrics,
  FAST_SAMPLE_SECONDS,
  GIT_COMMIT,
  LoadMetrics,
  MacIostatSample,
  MemoryMetrics,
  NetRateState,
  NetworkMetrics,
  NetworkProbe,
  RemoteBackupStatus,
  SLOW_PROBE_SECONDS,
  TelemetryAuditStatus,
  UpdateStatus,
  advanceNetRates,
  execTextAsync,
  latestScheduledWindowStart,
  parseDiskutilPhysicalDisk,
  parseMacIostat,
  parseMacNetstat,
  parseMacSysctlMemory,
  parseMacVmStat,
  probeHttpsUrl,
  scanLatestBackup,
  statDatabaseFiles,
  statMountSpace,
} from './parsers';

const ARCHIVE_MOUNT = '/Volumes/Archive';
const ARCHIVE_STATUS_FILE = '/opt/arena/state/archive-status.json';
const UPDATES_STATUS_FILE = '/opt/arena/state/updates-status.json';
const AUDIT_STATUS_FILE = '/opt/arena/state/audit-status.json';
const ARENA_PROBE_URL = 'https://ghcr.io/v2/';
const ARENA_MAINTENANCE_HOUR_UTC = 10;
const ARENA_MAINTENANCE_MINUTE_UTC = 0;

export interface ArenaMonitorOptions {
  stateDbPath: string;
  getOutboxCount: () => number;
  isArchiveMounted: () => boolean;
  archiveMount?: string;
  archiveStatusPath?: string;
  updatesStatusPath?: string;
  auditStatusPath?: string;
  requireGcsSync?: boolean;
  now?: () => number;
}

interface ArchiveStatusFile {
  completedAt?: number;
  backupAt?: number;
  backupBytes?: number;
  vpsBackupAt?: number;
  vpsBackupBytes?: number;
  gcsSyncedAt?: number;
  vpsGcsSyncedAt?: number;
  error?: string;
  errorAt?: number;
  vpsError?: string;
  vpsErrorAt?: number;
}

export class ArenaHostMonitor {
  private readonly stateDbPath: string;
  private readonly getOutboxCount: () => number;
  private readonly isArchiveMounted: () => boolean;
  private readonly archiveMount: string;
  private readonly archiveStatusPath: string;
  private readonly updatesStatusPath: string;
  private readonly auditStatusPath: string;
  private readonly requireGcsSync: boolean;
  private readonly now: () => number;

  private latest: ArenaSystemInfo | undefined;
  private internalProbe: NetworkProbe | undefined;
  private externalProbe: NetworkProbe | undefined;
  private cachedUpdates: UpdateStatus | undefined;
  private cachedBackups: BackupStatus | undefined;
  private cachedVpsBackup: RemoteBackupStatus | undefined;
  private cachedAudit: TelemetryAuditStatus | undefined;
  private cachedAuditMtimeMillis: number | undefined;
  private cachedPodmanState: string | undefined;
  private cachedPodmanCheckedAt: number | undefined;
  private daemonErrors: number;
  private defaultIface: string | undefined;
  private rootDiskName: string | undefined;
  private archiveDiskName: string | undefined;
  private prevIostat: {atMillis: number; disks: Map<string, MacIostatSample>} | undefined;
  private lastIostatRates: Map<string, {ioBytesPerSecond: number; iops: number}>;
  private readonly netRateState: NetRateState;
  private lastFastAt: number | undefined;
  private lastSlowAt: number | undefined;
  private lastBackupScanAt: number | undefined;
  private revision: number;
  private sentRevision: number;
  private lastSentOutbox: number;
  private pendingSendOutbox: number;
  private pendingSendRevision: number;

  constructor(opts: ArenaMonitorOptions) {
    this.stateDbPath = opts.stateDbPath;
    this.getOutboxCount = opts.getOutboxCount;
    this.isArchiveMounted = opts.isArchiveMounted;
    this.archiveMount = opts.archiveMount ?? ARCHIVE_MOUNT;
    this.archiveStatusPath = opts.archiveStatusPath ?? ARCHIVE_STATUS_FILE;
    this.updatesStatusPath = opts.updatesStatusPath ?? UPDATES_STATUS_FILE;
    this.auditStatusPath = opts.auditStatusPath ?? AUDIT_STATUS_FILE;
    this.requireGcsSync = opts.requireGcsSync ?? process.env.ARENA_GCS_SYNC === '1';
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.latest = undefined;
    this.internalProbe = undefined;
    this.externalProbe = undefined;
    this.cachedUpdates = undefined;
    this.cachedBackups = undefined;
    this.cachedVpsBackup = undefined;
    this.cachedAudit = undefined;
    this.cachedAuditMtimeMillis = undefined;
    this.cachedPodmanState = undefined;
    this.cachedPodmanCheckedAt = undefined;
    this.daemonErrors = 0;
    this.defaultIface = undefined;
    this.rootDiskName = undefined;
    this.archiveDiskName = undefined;
    this.prevIostat = undefined;
    this.lastIostatRates = new Map();
    this.netRateState = {};
    this.lastFastAt = undefined;
    this.lastSlowAt = undefined;
    this.lastBackupScanAt = undefined;
    this.revision = 0;
    this.sentRevision = 0;
    this.lastSentOutbox = -1;
    this.pendingSendOutbox = -1;
    this.pendingSendRevision = 0;
  }

  // Called explicitly between matches and during idle loops so telemetry subprocesses never
  // execute mid-battle.
  async maybeRefresh(): Promise<void> {
    const nowSeconds = this.now();
    const tasks: Array<Promise<unknown>> = [];
    const needBackup = this.shouldScanBackups(nowSeconds);
    if (needBackup) {
      this.refreshBackups(nowSeconds);
    }
    const needFast = this.lastFastAt === undefined ||
      nowSeconds - this.lastFastAt >= FAST_SAMPLE_SECONDS;
    const needSlow = this.lastSlowAt === undefined ||
      nowSeconds - this.lastSlowAt >= SLOW_PROBE_SECONDS;
    if (needSlow) {
      this.lastSlowAt = nowSeconds;
      tasks.push(this.refreshSlow().catch(() => {}));
    }
    if (needFast) {
      this.lastFastAt = nowSeconds;
      tasks.push(this.refreshFast(true).catch(() => {}));
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  recordHeartbeatRtt(
    rttMillis: number,
    ok: boolean,
    error?: string,
    hasSystem = true
  ): void {
    const checkedAt = this.now();
    const prev = this.internalProbe;
    this.internalProbe = {
      target: 'VPS tunnel',
      ok,
      ...(ok ? {rttMillis: Math.max(1, Math.round(rttMillis))} : {}),
      checkedAt,
      ...(error ? {error} : {}),
    };
    if (ok && hasSystem) {
      if (this.pendingSendRevision > this.sentRevision) {
        this.sentRevision = this.pendingSendRevision;
      }
      if (this.pendingSendOutbox >= 0) {
        this.lastSentOutbox = this.pendingSendOutbox;
        this.pendingSendOutbox = -1;
      }
    }
    if (this.latest) {
      this.latest = {
        ...this.latest,
        network: {
          ...this.latest.network,
          internal: this.internalProbe,
        },
      };
      if (prev?.ok !== ok) {
        this.revision++;
      }
    }
  }

  recordDaemonErrors(count: number): void {
    if (this.daemonErrors === count) return;
    this.daemonErrors = count;
    if (this.latest) {
      this.latest = {...this.latest, daemonErrors: count};
      this.revision++;
    }
  }

  getSnapshot(): ArenaSystemInfo | undefined {
    if (!this.latest) return undefined;
    return {
      ...this.latest,
      outboxPending: this.safeOutboxCount(),
      daemonErrors: this.daemonErrors,
    };
  }

  // Returns the snapshot only when telemetry changed since the last acknowledged heartbeat so
  // per-turn heartbeats stay lean while guaranteeing delivery after dropped requests. When called
  // between paused turns during long matches, refreshes all fast host probes (`~11ms` warm on
  // macOS, skipping one-time `diskutil`/`route` discovery) at most once per `FAST_SAMPLE_SECONDS`.
  async takePendingSnapshot(): Promise<ArenaSystemInfo | undefined> {
    const nowSeconds = this.now();
    if (
      this.latest &&
      (this.lastFastAt === undefined || nowSeconds - this.lastFastAt >= FAST_SAMPLE_SECONDS)
    ) {
      this.lastFastAt = nowSeconds;
      await this.refreshFast(false).catch(() => {});
    }
    const snap = this.getSnapshot();
    if (!snap) return undefined;
    if (this.revision === this.sentRevision && snap.outboxPending === this.lastSentOutbox) {
      return undefined;
    }
    this.pendingSendRevision = this.revision;
    this.pendingSendOutbox = snap.outboxPending;
    return snap;
  }

  private safeOutboxCount(): number {
    try {
      return this.getOutboxCount();
    } catch {
      return 0;
    }
  }

  private readArchiveStatus(): ArchiveStatusFile | undefined {
    try {
      if (!fs.existsSync(this.archiveStatusPath)) return undefined;
      return JSON.parse(fs.readFileSync(this.archiveStatusPath, 'utf8')) as ArchiveStatusFile;
    } catch {
      return undefined;
    }
  }

  private readUpdatesStatus(): UpdateStatus | undefined {
    try {
      if (!fs.existsSync(this.updatesStatusPath)) return undefined;
      return JSON.parse(fs.readFileSync(this.updatesStatusPath, 'utf8')) as UpdateStatus;
    } catch {
      return undefined;
    }
  }

  private readAuditStatus(): TelemetryAuditStatus | undefined {
    try {
      const stat = fs.statSync(this.auditStatusPath);
      if (this.cachedAuditMtimeMillis === stat.mtimeMs) return this.cachedAudit;
      const parsed = JSON.parse(
        fs.readFileSync(this.auditStatusPath, 'utf8')
      ) as TelemetryAuditStatus;
      this.cachedAudit = parsed;
      this.cachedAuditMtimeMillis = stat.mtimeMs;
      return parsed;
    } catch {
      this.cachedAudit = undefined;
      this.cachedAuditMtimeMillis = undefined;
      return undefined;
    }
  }

  private shouldScanBackups(nowSeconds: number): boolean {
    const windowStart = latestScheduledWindowStart(
      nowSeconds,
      ARENA_MAINTENANCE_HOUR_UTC,
      ARENA_MAINTENANCE_MINUTE_UTC,
      true
    );
    const cur = this.cachedBackups;
    const backupGood = cur?.lastBackupAt !== undefined && cur.lastBackupAt >= windowStart;
    const gcsGood = !this.requireGcsSync ||
      (cur?.lastArchiveUploadAt !== undefined && cur.lastArchiveUploadAt >= windowStart);
    const vpsGood = !this.cachedVpsBackup?.archiveError && (
      !this.requireGcsSync ||
      (this.cachedVpsBackup?.lastArchiveUploadAt !== undefined &&
        this.cachedVpsBackup.lastArchiveUploadAt >= windowStart)
    );
    const updatesGood =
      this.cachedUpdates !== undefined && this.cachedUpdates.checkedAt >= windowStart;
    if (cur && !cur.archiveError && backupGood && gcsGood && vpsGood && updatesGood) {
      return false;
    }
    if (
      this.lastBackupScanAt !== undefined &&
      nowSeconds - this.lastBackupScanAt < BACKUP_RETRY_SECONDS
    ) {
      return false;
    }
    return true;
  }

  refreshBackups(nowSeconds = this.now()): BackupStatus {
    const archiveMounted = this.isArchiveMounted();
    const scannedBackup = archiveMounted
      ? scanLatestBackup(
        path.join(this.archiveMount, 'db-backups'),
        /^arena-state-.*\.sqlite\.zst$/
      )
      : {backupCount: 0};
    const archiveStatus = this.readArchiveStatus();
    const updatesStatus = this.readUpdatesStatus();
    if (updatesStatus) {
      this.cachedUpdates = updatesStatus;
    }
    const backups: BackupStatus = {
      lastBackupAt: scannedBackup.lastBackupAt ?? archiveStatus?.backupAt,
      lastBackupBytes: scannedBackup.lastBackupBytes ?? archiveStatus?.backupBytes,
      backupCount: scannedBackup.backupCount,
      ...(archiveStatus?.gcsSyncedAt ? {lastArchiveUploadAt: archiveStatus.gcsSyncedAt} : {}),
      ...(archiveStatus?.error ? {archiveError: archiveStatus.error} : {}),
      ...(archiveStatus?.error && archiveStatus.errorAt !== undefined
        ? {archiveErrorAt: archiveStatus.errorAt}
        : {}),
      checkedAt: nowSeconds,
    };
    const vpsGcsSyncedAt = archiveStatus?.vpsGcsSyncedAt;
    const vpsBackup: RemoteBackupStatus | undefined =
      vpsGcsSyncedAt !== undefined || archiveStatus?.vpsError
        ? {
          ...(vpsGcsSyncedAt !== undefined ? {lastArchiveUploadAt: vpsGcsSyncedAt} : {}),
          ...(archiveStatus?.vpsError ? {archiveError: archiveStatus.vpsError} : {}),
          ...(archiveStatus?.vpsError && archiveStatus.vpsErrorAt !== undefined
            ? {archiveErrorAt: archiveStatus.vpsErrorAt}
            : {}),
        }
        : undefined;
    this.cachedBackups = backups;
    this.cachedVpsBackup = vpsBackup;
    this.lastBackupScanAt = nowSeconds;
    if (this.latest) {
      const nextLatest: ArenaSystemInfo = {
        ...this.latest,
        backups,
        ...(this.cachedUpdates ? {updates: this.cachedUpdates} : {}),
      };
      if (vpsBackup) nextLatest.vpsBackup = vpsBackup;
      else delete nextLatest.vpsBackup;
      this.latest = nextLatest;
      this.revision++;
    }
    return backups;
  }

  async refreshFast(allowDiscovery = true): Promise<ArenaSystemInfo> {
    const nowSeconds = this.now();
    this.lastFastAt = nowSeconds;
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

    const archiveMounted = this.isArchiveMounted();
    const rootDisk = statMountSpace('/', 'Internal', true);
    const archiveDisk = statMountSpace(this.archiveMount, 'Archive', archiveMounted);
    const disks: DiskMetrics[] = [rootDisk, archiveDisk];

    let memory: MemoryMetrics = {
      totalBytes: os.totalmem(),
      usedBytes: Math.max(0, os.totalmem() - os.freemem()),
      availableBytes: os.freemem(),
      swapTotalBytes: 0,
      swapUsedBytes: 0,
      processRssBytes: process.memoryUsage().rss,
    };
    const network: NetworkMetrics = {};

    if (process.platform === 'darwin') {
      if (!archiveMounted) {
        this.archiveDiskName = undefined;
      }
      if (allowDiscovery) {
        if (!this.rootDiskName) {
          const info = await execTextAsync('diskutil', ['info', '/']);
          if (info) this.rootDiskName = parseDiskutilPhysicalDisk(info);
        }
        if (archiveMounted && !this.archiveDiskName) {
          const info = await execTextAsync('diskutil', ['info', this.archiveMount]);
          if (info) this.archiveDiskName = parseDiskutilPhysicalDisk(info);
        }
        if (!this.defaultIface) {
          const routeOut = await execTextAsync('route', ['-n', 'get', 'default']);
          const m = routeOut ? /interface:\s*(\S+)/.exec(routeOut) : undefined;
          if (m) this.defaultIface = m[1];
        }
      }

      const [vmOut, sysctlOut, iostatOut, netOut] = await Promise.all([
        execTextAsync('vm_stat', []),
        execTextAsync('sysctl', ['-n', 'vm.swapusage', 'kern.memorystatus_vm_pressure_level']),
        execTextAsync('iostat', ['-Id', '-n', '16']),
        execTextAsync('netstat', ['-ibn']),
      ]);

      const vm = vmOut ? parseMacVmStat(vmOut) : undefined;
      const sysctlMem = sysctlOut ? parseMacSysctlMemory(sysctlOut) : undefined;
      if (vm || sysctlMem?.swapTotalBytes !== undefined || sysctlMem?.pressure) {
        const usedBytes = vm ? Math.min(memory.totalBytes, vm.usedBytes) : memory.usedBytes;
        memory = {
          totalBytes: memory.totalBytes,
          usedBytes,
          availableBytes: Math.max(0, memory.totalBytes - usedBytes),
          swapTotalBytes: sysctlMem?.swapTotalBytes ?? 0,
          swapUsedBytes: sysctlMem?.swapUsedBytes ?? 0,
          processRssBytes: memory.processRssBytes,
          ...(sysctlMem?.pressure ? {pressure: sysctlMem.pressure} : {}),
        };
      }

      if (iostatOut) {
        const curDisks = parseMacIostat(iostatOut);
        if (!this.prevIostat) {
          this.prevIostat = {atMillis: nowMillis, disks: curDisks};
        } else {
          const dtSeconds = (nowMillis - this.prevIostat.atMillis) / 1000;
          if (dtSeconds >= 0.5) {
            const updateIo = (target: DiskMetrics, diskName?: string) => {
              if (!diskName) return;
              const cur = curDisks.get(diskName);
              const prev = this.prevIostat!.disks.get(diskName);
              if (!cur || !prev) return;
              const dMb = Math.max(0, cur.megabytes - prev.megabytes);
              const dXfrs = Math.max(0, cur.transfers - prev.transfers);
              const rates = {
                ioBytesPerSecond: Math.round((dMb * 1024 * 1024) / dtSeconds),
                iops: Math.round(dXfrs / dtSeconds),
              };
              this.lastIostatRates.set(diskName, rates);
              target.ioBytesPerSecond = rates.ioBytesPerSecond;
              target.iops = rates.iops;
            };
            updateIo(rootDisk, this.rootDiskName);
            if (archiveMounted) updateIo(archiveDisk, this.archiveDiskName);
            this.prevIostat = {atMillis: nowMillis, disks: curDisks};
          } else {
            const reuseIo = (target: DiskMetrics, diskName?: string) => {
              const cached = diskName ? this.lastIostatRates.get(diskName) : undefined;
              if (!cached) return;
              target.ioBytesPerSecond = cached.ioBytesPerSecond;
              target.iops = cached.iops;
            };
            reuseIo(rootDisk, this.rootDiskName);
            if (archiveMounted) reuseIo(archiveDisk, this.archiveDiskName);
          }
        }
      }

      if (netOut) {
        const curNet = parseMacNetstat(netOut, this.defaultIface);
        if (curNet) {
          network.iface = curNet.iface;
          network.rxErrors = curNet.rxErrors;
          network.txErrors = curNet.txErrors;
          const rates = advanceNetRates(this.netRateState, curNet, nowMillis);
          if (rates) {
            network.rxBytesPerSecond = rates.rxBytesPerSecond;
            network.txBytesPerSecond = rates.txBytesPerSecond;
          }
        }
      }
    }

    // Attach latest probes after awaits so concurrent probe completions aren't overwritten.
    if (this.internalProbe) network.internal = this.internalProbe;
    if (this.externalProbe) network.external = this.externalProbe;

    const backups = this.cachedBackups ?? this.refreshBackups(nowSeconds);
    const audit = this.readAuditStatus();
    this.latest = {
      collectedAt: nowSeconds,
      hostname: os.hostname(),
      platform: `${os.type()} ${os.release()} (${os.arch()})`,
      nodeVersion: process.version,
      ...(GIT_COMMIT ? {gitCommit: GIT_COMMIT} : {}),
      load,
      memory,
      disks,
      network,
      ...(this.cachedUpdates ? {updates: this.cachedUpdates} : {}),
      backups,
      ...(this.cachedVpsBackup ? {vpsBackup: this.cachedVpsBackup} : {}),
      ...(audit ? {audit} : {}),
      database: statDatabaseFiles(this.stateDbPath),
      outboxPending: this.safeOutboxCount(),
      daemonErrors: this.daemonErrors,
      ...(this.cachedPodmanState ? {podmanState: this.cachedPodmanState} : {}),
      ...(this.cachedPodmanCheckedAt !== undefined
        ? {podmanCheckedAt: this.cachedPodmanCheckedAt}
        : {}),
    };
    this.revision++;
    return this.latest;
  }

  private async refreshSlow(): Promise<void> {
    const [extProbe, podmanOut] = await Promise.all([
      probeHttpsUrl(ARENA_PROBE_URL, 'ghcr.io'),
      process.platform === 'darwin'
        ? execTextAsync('podman', [
          'machine', 'inspect', '--format', '{{.State}}', 'podman-machine-default',
        ])
        : Promise.resolve(undefined),
    ]);
    const checkedAt = this.now();
    this.externalProbe = extProbe;
    if (process.platform === 'darwin') {
      this.cachedPodmanState = podmanOut ? podmanOut.trim().toLowerCase() : 'error';
      this.cachedPodmanCheckedAt = checkedAt;
    }
    if (this.latest) {
      this.latest = {
        ...this.latest,
        network: {
          ...this.latest.network,
          external: extProbe,
        },
        ...(this.cachedPodmanState ? {podmanState: this.cachedPodmanState} : {}),
        ...(this.cachedPodmanCheckedAt !== undefined
          ? {podmanCheckedAt: this.cachedPodmanCheckedAt}
          : {}),
      };
      this.revision++;
    }
  }
}
