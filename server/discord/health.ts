import * as fs from 'fs';
import * as path from 'path';

import * as util from '../../static/util';
import {VPS_BACKUP_DIR, VPS_BACKUP_FILE_RE} from '../system';

import {Config, notifyStaffAlert, resolveStaffAlert} from './client';

export interface DiskStat {
  freeBytes: number;
  totalBytes: number;
}

export interface HealthCheckOptions {
  state?: Map<string, string | undefined>;
  nowSeconds?: number;
  startedAtSeconds?: number;
  getArenaLastContactAt?: () => number | undefined;
  hasActiveLadder?: () => boolean;
  diskPaths?: readonly string[];
  statDisk?: (dir: string) => DiskStat | undefined;
  backupDir?: string;
  maxBackupAgeSeconds?: number;
  maxArenaSilenceSeconds?: number;
}

const GIB = 1024 * 1024 * 1024;
const DISK_LOW_PCT = 10;
const DISK_RECOVER_PCT = 15;
const DISK_LOW_BYTES = 2 * GIB;
const DISK_RECOVER_BYTES = 3 * GIB;
const BACKUP_MAX_AGE_SECONDS = 30 * 60 * 60;
const ARENA_SILENCE_SECONDS = 15 * 60;
const SYNC_ERROR_THRESHOLD = 5;

function statDiskDefault(dir: string): DiskStat | undefined {
  try {
    const st = fs.statfsSync(dir);
    return {freeBytes: st.bavail * st.bsize, totalBytes: st.blocks * st.bsize};
  } catch {
    return undefined;
  }
}

function formatUtcTimestamp(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

function formatGiB(bytes: number): string {
  return (bytes / GIB).toFixed(1);
}

export async function checkSystemHealth(
  token: string,
  config: Config,
  opts: HealthCheckOptions = {}
): Promise<void> {
  if (!config.staff?.length) return;
  const state = opts.state ?? new Map<string, string | undefined>();
  const now = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  const statDisk = opts.statDisk ?? statDiskDefault;

  const diskPaths = opts.diskPaths ?? (fs.existsSync('/var/lib/pkmn') ? ['/var/lib/pkmn'] : []);
  for (const dir of diskPaths) {
    const stat = statDisk(dir);
    if (!stat || stat.totalBytes <= 0) continue;
    const freePct = Math.round((stat.freeBytes / stat.totalBytes) * 100);
    const key = `disk:${dir}`;
    if (freePct < DISK_LOW_PCT || stat.freeBytes < DISK_LOW_BYTES) {
      await notifyStaffAlert(
        token,
        config,
        {
          key,
          message:
            `Low disk space on \`${dir}\`: ${freePct}% free ` +
            `(${formatGiB(stat.freeBytes)} / ${formatGiB(stat.totalBytes)} GiB).`,
        },
        state,
        now
      );
    } else if (freePct >= DISK_RECOVER_PCT && stat.freeBytes >= DISK_RECOVER_BYTES) {
      await resolveStaffAlert(
        token,
        config,
        {
          key,
          message:
            `Disk space recovered on \`${dir}\`: ${freePct}% free ` +
            `(${formatGiB(stat.freeBytes)} / ${formatGiB(stat.totalBytes)} GiB).`,
        },
        state
      );
    }
  }

  const backupDir = opts.backupDir ??
    (fs.existsSync(VPS_BACKUP_DIR) ? VPS_BACKUP_DIR : undefined);
  const maxBackupAge = opts.maxBackupAgeSeconds ?? BACKUP_MAX_AGE_SECONDS;
  if (backupDir && fs.existsSync(backupDir)) {
    let newestMtimeSec: number | undefined;
    try {
      for (const name of fs.readdirSync(backupDir)) {
        if (!VPS_BACKUP_FILE_RE.test(name)) continue;
        const mtimeSec = Math.floor(fs.statSync(path.join(backupDir, name)).mtimeMs / 1000);
        if (newestMtimeSec === undefined || mtimeSec > newestMtimeSec) {
          newestMtimeSec = mtimeSec;
        }
      }
    } catch {}

    if (newestMtimeSec !== undefined) {
      const ageSec = Math.max(0, now - newestMtimeSec);
      if (ageSec > maxBackupAge) {
        const ageHours = Math.floor(ageSec / 3600);
        await notifyStaffAlert(
          token,
          config,
          {
            key: 'vps-backup-stale',
            message: `Nightly server backup is stale (last backup ${ageHours}h ago).`,
          },
          state,
          now
        );
      } else {
        await resolveStaffAlert(
          token,
          config,
          {key: 'vps-backup-stale', message: 'Nightly server backup resumed.'},
          state
        );
      }
    } else if (
      opts.startedAtSeconds !== undefined &&
      now - opts.startedAtSeconds > maxBackupAge
    ) {
      await notifyStaffAlert(
        token,
        config,
        {
          key: 'vps-backup-stale',
          message: `No nightly server backups found in \`${backupDir}\`.`,
        },
        state,
        now
      );
    }
  }

  if (opts.getArenaLastContactAt) {
    const maxSilence = opts.maxArenaSilenceSeconds ?? ARENA_SILENCE_SECONDS;
    const lastContact = opts.getArenaLastContactAt();
    if (lastContact !== undefined) {
      const silentSec = now - lastContact;
      if (silentSec >= maxSilence) {
        const mins = Math.floor(silentSec / 60);
        await notifyStaffAlert(
          token,
          config,
          {
            key: 'arena-offline',
            message:
              `Arena has not checked in since \`${formatUtcTimestamp(lastContact)} UTC\` ` +
              `(${mins}m ago).`,
          },
          state,
          now
        );
      } else {
        await resolveStaffAlert(
          token,
          config,
          {key: 'arena-offline', message: 'Arena is back online.'},
          state
        );
      }
    } else if (
      opts.hasActiveLadder?.() &&
      opts.startedAtSeconds !== undefined &&
      now - opts.startedAtSeconds >= maxSilence
    ) {
      const mins = Math.floor((now - opts.startedAtSeconds) / 60);
      await notifyStaffAlert(
        token,
        config,
        {
          key: 'arena-offline',
          message: `Arena has not checked in since server start (${mins}m ago).`,
        },
        state,
        now
      );
    }
  }
}

export async function trackSyncTaskFailure(
  token: string,
  config: Config,
  state: Map<string, string | undefined>,
  task: string,
  err: unknown
): Promise<void> {
  if (util.isConnectivityError(err)) return;
  const errKey = `sync-err:${task}`;
  const count = (Number(state.get(errKey)) || 0) + 1;
  state.set(errKey, String(count));
  if (count >= SYNC_ERROR_THRESHOLD) {
    const detail = err instanceof Error ? err.message : String(err);
    await notifyStaffAlert(
      token,
      config,
      {key: `sync:${task}`, message: `${task} failed ${count} cycles in a row.`, detail},
      state
    );
  }
}

export async function clearSyncTaskFailure(
  token: string,
  config: Config,
  state: Map<string, string | undefined>,
  task: string
): Promise<void> {
  state.delete(`sync-err:${task}`);
  await resolveStaffAlert(
    token,
    config,
    {key: `sync:${task}`, message: `${task} recovered.`},
    state
  );
}
