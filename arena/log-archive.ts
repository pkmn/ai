import * as fs from 'fs';
import * as path from 'path';

import {formatUtcDate, writeFileAtomic} from '../static/util';

import * as archive from './archive';
import * as packages from './packages';

export const FINALIZED_ARCHIVE_MARKER = '.archive-finalized';

export function writeArchivedGameLog(
  logsDir: string,
  ladderId: string,
  matchId: string,
  suffix: 'a' | 'b',
  log: string,
  daySeconds: number
) {
  packages.assertArchiveVolumeMounted(logsDir);
  const day = formatUtcDate(daySeconds);
  const dir = path.join(logsDir, ladderId, day);
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  fs.writeFileSync(path.join(dir, `${matchId}${suffix}.log.json`), log, {
    encoding: 'utf8',
    mode: 0o600,
  });
}

export function readArchivedGameLog(
  logsDir: string,
  ladderId: string,
  matchId: string,
  suffix: 'a' | 'b',
  daySeconds: number
): string | undefined {
  try {
    const day = formatUtcDate(daySeconds);
    const file = path.join(logsDir, ladderId, day, `${matchId}${suffix}.log.json`);
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
  } catch {}
  return undefined;
}

// Daily `.tar.zst` log compression for a ladder directory on UTC day rollover.
// `archive.sh` owns `/Volumes/Archive` mount checks, SQLite `.backup`/zstd, monthly rollups,
// and GCS syncing.
export function compressCompletedDaysInDir(
  logsDir: string,
  ladderId: string,
  opts: {
    excludeDay?: string;
    preset?: archive.CompressionPreset;
    onError?: (day: string, dayArchive: string, err: unknown) => void;
  } = {}
): boolean {
  const ladderDir = path.join(logsDir, ladderId);
  if (!fs.existsSync(ladderDir)) return false;

  const preset = opts.preset ?? 'solid';
  let compressedAny = false;
  for (const entry of fs.readdirSync(ladderDir, {withFileTypes: true})) {
    if (!entry.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(entry.name)) continue;
    if (opts.excludeDay && entry.name === opts.excludeDay) continue;
    const day = entry.name;
    const yearMonth = day.slice(0, 7);
    const dayDir = path.join(ladderDir, day);
    const logFiles = fs.readdirSync(dayDir).filter(f => f.endsWith('.log.json'));
    if (!logFiles.length) {
      fs.rmSync(dayDir, {recursive: true, force: true});
      continue;
    }

    const monthDir = path.join(ladderDir, yearMonth);
    fs.mkdirSync(monthDir, {recursive: true, mode: 0o700});
    const dayArchive = path.join(monthDir, `${day}.tar.zst`);
    try {
      if (fs.existsSync(dayArchive)) {
        // Merge late-arriving logs into the existing daily archive instead of overwriting.
        const merged = new Map<string, archive.TarEntryInput>();
        for (const existing of archive.listTarZstEntries(dayArchive)) {
          merged.set(existing.name, existing);
        }
        for (const file of logFiles.sort()) {
          const full = path.join(dayDir, file);
          const st = fs.statSync(full);
          const name = `${day}/${file}`;
          merged.set(name, {
            name,
            data: fs.readFileSync(full),
            mtimeSeconds: Math.floor(st.mtimeMs / 1000),
          });
        }
        const ordered = [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
        archive.packTarEntries(ordered, dayArchive, {preset});
      } else {
        archive.packDirectoryLogs(dayDir, dayArchive, {prefix: day, preset});
      }
      fs.rmSync(dayDir, {recursive: true, force: true});
      compressedAny = true;
    } catch (err) {
      opts.onError?.(day, dayArchive, err);
    }
  }
  return compressedAny;
}

export function hasLocalArchiveMembers(logsDir: string, ladderId: string): boolean {
  const ladderDir = path.join(logsDir, ladderId);
  if (!fs.existsSync(ladderDir)) return false;
  for (const entry of fs.readdirSync(ladderDir, {withFileTypes: true})) {
    if (entry.isFile() && /^\d{4}-\d{2}\.tar\.zst$/.test(entry.name)) {
      return true;
    }
    if (entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name)) {
      if (fs.readdirSync(path.join(ladderDir, entry.name)).some(f => f.endsWith('.log.json'))) {
        return true;
      }
    } else if (entry.isDirectory() && /^\d{4}-\d{2}$/.test(entry.name)) {
      if (fs.readdirSync(path.join(ladderDir, entry.name)).some(f => f.endsWith('.tar.zst'))) {
        return true;
      }
    }
  }
  return false;
}

export function needsArchivedFinalization(logsDir: string, ladderId: string): boolean {
  if (!hasLocalArchiveMembers(logsDir, ladderId)) return false;
  return !fs.existsSync(path.join(logsDir, ladderId, FINALIZED_ARCHIVE_MARKER));
}

export function listLadderArchiveMembers(ladderDir: string): string[] {
  if (!fs.existsSync(ladderDir)) return [];
  const entries = fs.readdirSync(ladderDir, {withFileTypes: true});
  const archivedMonths = new Set<string>();
  const archiveMembers: string[] = [];
  for (const entry of entries) {
    if (entry.isFile() && /^\d{4}-\d{2}\.tar\.zst$/.test(entry.name)) {
      archivedMonths.add(entry.name.slice(0, 7));
      archiveMembers.push(entry.name);
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d{4}-\d{2}$/.test(entry.name)) continue;
    if (archivedMonths.has(entry.name)) continue;
    const monthDir = path.join(ladderDir, entry.name);
    for (const f of fs.readdirSync(monthDir).sort()) {
      if (f.endsWith('.tar.zst')) archiveMembers.push(path.join(entry.name, f));
    }
  }
  archiveMembers.sort();
  return archiveMembers;
}

export function markArchiveFinalized(ladderDir: string) {
  writeFileAtomic(path.join(ladderDir, FINALIZED_ARCHIVE_MARKER), `${Date.now()}\n`);
}
