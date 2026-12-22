import {execFileSync} from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

import * as ratings from '../server/ratings';

import * as bundleFetch from './bundle-fetch';
import * as db from './db';
import * as oci from './oci';
import * as unpack from './unpack';

export {
  MAX_IMAGE_BYTES,
  MAX_OCI_LAYERS,
  assertValidAgentTargetId,
  inspectRemoteOciSize,
  scrubAuthSecret,
  scrubError,
  stripOciTagOrDigest,
  validateOciRegistryRef,
  verifyOciManifestDigest,
  writePrivateSkopeoAuthfile,
} from './oci';
export type {InspectOciOptions, OciManifestInspection, UnpackResult} from './oci';

// Hot-agent disk-usage watermarks sized for the 256 GB Mac mini internal SSD (cold `.tar.zst`
// archives evict to the external 1 TB `/Volumes/Archive/cold-agents` SSD).
export const HOT_AGENTS_HIGH_WATER_BYTES = 110 * 1000 * 1000 * 1000; // 110 GB internal SSD
export const HOT_AGENTS_LOW_WATER_BYTES = 85 * 1000 * 1000 * 1000; // 85 GB internal SSD
// Separate disk-usage watermarks inside `podman-machine-default`'s 48 GB virtual disk on the Mac
// mini SSD (`setup-arena.sh --disk-size 48`) so cached OCI images never fill the VM rootfs.
export const HOT_CONTAINERS_HIGH_WATER_BYTES = 32 * 1000 * 1000 * 1000; // 32 GB VM disk
export const HOT_CONTAINERS_LOW_WATER_BYTES = 24 * 1000 * 1000 * 1000; // 24 GB VM disk

export interface Dirs {
  agents: string;
  staging: string;
  cold: string;
  cas: string;
  teams: string;
  logs: string;
}

// Production Mac mini directory layout is intentionally hardcoded (no `ARENA_*_DIR` env vars);
// tests pass an isolated single root via `dirsForRoot(rootDir)`.
export const PROD_DIRS: Dirs = {
  agents: '/opt/arena/agents',
  staging: '/Volumes/Staging',
  cold: '/Volumes/Archive/cold-agents',
  cas: '/opt/arena/cas/sha256',
  teams: '/opt/arena/teams',
  logs: '/Volumes/Archive/logs',
};

export function dirsForRoot(rootDir: string): Dirs {
  return {
    agents: path.join(rootDir, 'agents'),
    staging: path.join(rootDir, 'staging'),
    cold: path.join(rootDir, 'cold-agents'),
    cas: path.join(rootDir, 'cas'),
    teams: path.join(rootDir, 'teams'),
    logs: path.join(rootDir, 'logs'),
  };
}

// Headless macOS holds external USB/Thunderbolt volumes unmounted at the login window until
// `AutomountDisksWithoutUserLogin` is enabled or `root` runs `diskutil mount` (`diskarbitrationd`
// denies non-root `diskutil mount` from `LaunchDaemon`s without an interactive audit session).
export function tryMountArchiveVolume(): void {
  if (process.platform !== 'darwin' || fs.existsSync('/Volumes/Archive')) return;
  try {
    execFileSync('/usr/bin/sudo', ['-n', '/usr/sbin/diskutil', 'mount', 'Archive'], {
      stdio: 'ignore',
      timeout: 15_000,
    });
  } catch {
    try {
      execFileSync('/usr/sbin/diskutil', ['mount', 'Archive'], {
        stdio: 'ignore',
        timeout: 15_000,
      });
    } catch {}
  }
}

// Prevents silent writes onto the 256 GB internal Mac mini SSD (and `/Volumes/Archive 1` mount
// collisions) if the external `/Volumes/Archive` drive is unmounted.
export function assertArchiveVolumeMounted(targetPath: string): void {
  if (process.platform !== 'darwin') return;
  const resolved = path.resolve(targetPath);
  if (resolved !== '/Volumes/Archive' && !resolved.startsWith('/Volumes/Archive/')) return;
  if (!fs.existsSync('/Volumes/Archive')) {
    tryMountArchiveVolume();
  }
  if (!fs.existsSync('/Volumes/Archive')) {
    throw new Error('/Volumes/Archive is not mounted');
  }
  if (fs.statSync('/Volumes/Archive').dev === fs.statSync('/').dev) {
    throw new Error('/Volumes/Archive resolves to the root SSD instead of an external volume');
  }
}

export interface DownloadBundleOptions
  extends Omit<bundleFetch.DownloadBundleOptions, 'dirs'> {
  dirs?: Pick<Dirs, 'staging' | 'agents' | 'cas'>;
}

export function downloadAndUnpackBundle(opts: DownloadBundleOptions): Promise<oci.UnpackResult> {
  return bundleFetch.downloadAndUnpackBundle({
    ...opts,
    dirs: opts.dirs ?? PROD_DIRS,
  });
}

export interface PullOciOptions {
  imageRef: string;
  agentTargetId: string;
  expectedSha256?: string;
  creds?: string;
  dirs?: Dirs;
}

export function pullAndVerifyOciImage(opts: PullOciOptions): oci.UnpackResult {
  return oci.pullAndVerifyOciImage({
    imageRef: opts.imageRef,
    agentTargetId: opts.agentTargetId,
    expectedSha256: opts.expectedSha256,
    creds: opts.creds,
    stagingDir: (opts.dirs ?? PROD_DIRS).staging,
  });
}

export function archiveColdAgent(
  agent: Pick<db.LocalAgentRow, 'mode' | 'target'>,
  opts: {
    dirs?: Dirs;
    archiveContainerFn?: (target: string, coldArchive: string) => void;
  } = {}
): string {
  const dirs = opts.dirs ?? PROD_DIRS;
  assertArchiveVolumeMounted(dirs.cold);
  fs.mkdirSync(dirs.cold, {recursive: true});
  const coldArchive = path.join(dirs.cold, `${agent.target}.tar.zst`);
  try {
    if (fs.existsSync(coldArchive) && fs.statSync(coldArchive).size > 0) {
      return coldArchive;
    }
  } catch {}

  if (agent.mode === 'container' && opts.archiveContainerFn) {
    opts.archiveContainerFn(agent.target, coldArchive);
    return coldArchive;
  }

  const tmpArchive = `${coldArchive}.tmp-${process.pid}`;
  fs.rmSync(tmpArchive, {force: true});
  try {
    if (agent.mode === 'native') {
      const hotDir = path.join(dirs.agents, agent.target);
      if (!fs.existsSync(hotDir)) {
        throw new Error(`Hot native bundle directory missing for ${agent.target}`);
      }
      execFileSync('tar', ['--zstd', '-cf', tmpArchive, '-C', hotDir, '.'], {
        timeout: 180_000,
      });
    } else {
      execFileSync(
        'bash',
        [
          '-euo',
          'pipefail',
          '-c',
          'podman save "$1" | zstd -3 > "$2"',
          '_',
          agent.target,
          tmpArchive,
        ],
        {timeout: 180_000}
      );
    }
    fs.renameSync(tmpArchive, coldArchive);
  } catch (err) {
    fs.rmSync(tmpArchive, {force: true});
    throw err;
  }
  return coldArchive;
}

export function deleteColdAgentArchive(
  target: string,
  opts: {dirs?: Dirs} = {}
): boolean {
  const dirs = opts.dirs ?? PROD_DIRS;
  assertArchiveVolumeMounted(dirs.cold);
  const coldArchive = path.join(dirs.cold, `${target}.tar.zst`);
  const existed = fs.existsSync(coldArchive);
  fs.rmSync(coldArchive, {force: true});
  return existed;
}

export function evictColdAgentsIfNeeded(
  stateDb: db.Database,
  opts: {
    highWaterBytes?: number;
    lowWaterBytes?: number;
    containerHighWaterBytes?: number;
    containerLowWaterBytes?: number;
    dirs?: Dirs;
    pinnedVersionIds?: ReadonlySet<number>;
    activeVersionIds?: ReadonlySet<number>;
    evictContainerFn?: (target: string, coldArchive: string) => void;
  } = {}
): number[] {
  const highWater = opts.highWaterBytes ?? HOT_AGENTS_HIGH_WATER_BYTES;
  const lowWater = opts.lowWaterBytes ?? HOT_AGENTS_LOW_WATER_BYTES;
  const containerHighWater = opts.containerHighWaterBytes ?? HOT_CONTAINERS_HIGH_WATER_BYTES;
  const containerLowWater = opts.containerLowWaterBytes ?? HOT_CONTAINERS_LOW_WATER_BYTES;
  const dirs = opts.dirs ?? PROD_DIRS;
  const pinned = opts.pinnedVersionIds ?? new Set<number>();

  const hotAgents = stateDb.listLocalAgents('hot');
  let usedBytes = hotAgents.reduce((sum, a) => sum + a.unpackedBytes, 0);
  let containerUsedBytes = hotAgents
    .filter(a => a.mode === 'container')
    .reduce((sum, a) => sum + a.unpackedBytes, 0);

  const victims = hotAgents
    .filter(a => !pinned.has(a.versionId))
    .sort((a, b) => a.lastPlayedAt - b.lastPlayedAt || a.versionId - b.versionId);

  const hasInactiveVictims = opts.activeVersionIds !== undefined &&
    victims.some(v => !opts.activeVersionIds!.has(v.versionId));
  if (
    !hasInactiveVictims &&
    usedBytes <= highWater &&
    containerUsedBytes <= containerHighWater
  ) {
    return [];
  }

  assertArchiveVolumeMounted(dirs.cold);
  fs.mkdirSync(dirs.cold, {recursive: true});

  let evictedNative = false;
  const evictOne = (v: db.LocalAgentRow) => {
    archiveColdAgent(v, {
      dirs,
      archiveContainerFn: opts.evictContainerFn,
    });
    if (v.mode === 'native') {
      evictedNative = true;
      const hotDir = path.join(dirs.agents, v.target);
      if (fs.existsSync(hotDir)) {
        fs.rmSync(hotDir, {recursive: true, force: true});
      }
      if (fs.existsSync(dirs.cas)) {
        fs.rmSync(unpack.casRefFileForBundle(dirs.cas, hotDir), {force: true});
      }
    } else if (!opts.evictContainerFn) {
      execFileSync('podman', ['rmi', '-f', v.target], {timeout: 30_000});
    }

    stateDb.setAgentResidency(v.versionId, 'cold');
    usedBytes -= v.unpackedBytes;
    if (v.mode === 'container') {
      containerUsedBytes -= v.unpackedBytes;
    }
  };

  const evicted: number[] = [];
  const evictedSet = new Set<number>();

  // 0. Eagerly evict versions with 0 active ladders (retired or quarantined across all ladders)
  if (opts.activeVersionIds !== undefined) {
    for (const v of victims) {
      if (opts.activeVersionIds.has(v.versionId)) continue;
      evictOne(v);
      evicted.push(v.versionId);
      evictedSet.add(v.versionId);
    }
  }

  // 1. Enforce Podman VM 32 GB virtual-disk cap first
  if (containerUsedBytes > containerHighWater) {
    for (const v of victims) {
      if (containerUsedBytes <= containerLowWater) break;
      if (v.mode !== 'container' || evictedSet.has(v.versionId)) continue;
      evictOne(v);
      evicted.push(v.versionId);
      evictedSet.add(v.versionId);
    }
  }

  // 2. Enforce overall 110 GB internal-SSD cap across remaining hot agents
  if (usedBytes > highWater) {
    for (const v of victims) {
      if (usedBytes <= lowWater) break;
      if (evictedSet.has(v.versionId)) continue;
      evictOne(v);
      evicted.push(v.versionId);
      evictedSet.add(v.versionId);
    }
  }

  // 3. Reclaim CAS blobs in `<casDir>/<shard>/<sha256>` no longer referenced by any hot agent.
  if (evictedNative && fs.existsSync(dirs.cas)) {
    pruneUnreferencedCasBlobs(dirs.cas, dirs.agents);
  }

  return evicted;
}

export function pruneUnreferencedCasBlobs(casDir: string, agentsDir: string) {
  const refsDir = path.join(path.resolve(casDir), 'refs');
  const casBlobs: Array<{blobPath: string; shardPath: string; digest: string}> = [];
  try {
    for (const entry of fs.readdirSync(casDir, {withFileTypes: true})) {
      if (entry.name === 'refs' || !entry.isDirectory()) continue;
      const shardPath = path.join(casDir, entry.name);
      for (const sub of fs.readdirSync(shardPath, {withFileTypes: true})) {
        if (!sub.isFile()) continue;
        casBlobs.push({blobPath: path.join(shardPath, sub.name), shardPath, digest: sub.name});
      }
    }
  } catch {
    return;
  }
  if (casBlobs.length === 0 && !fs.existsSync(refsDir)) return;

  const activeDigests = new Set<string>();
  const liveAgentNames = new Set<string>();

  if (fs.existsSync(agentsDir)) {
    for (const top of fs.readdirSync(agentsDir, {withFileTypes: true})) {
      if (top.isSymbolicLink() || !top.isDirectory()) continue;
      liveAgentNames.add(top.name);
      const refFile = unpack.casRefFileForBundle(casDir, path.join(agentsDir, top.name));
      if (!fs.existsSync(refFile)) continue;
      try {
        for (const line of fs.readFileSync(refFile, 'utf8').split(/\r?\n/)) {
          const d = line.trim();
          if (d) activeDigests.add(d);
        }
      } catch {}
    }
  }

  if (fs.existsSync(refsDir)) {
    try {
      for (const ref of fs.readdirSync(refsDir)) {
        if (!ref.endsWith('.txt')) continue;
        if (!liveAgentNames.has(ref.slice(0, -4))) {
          fs.rmSync(path.join(refsDir, ref), {force: true});
        }
      }
    } catch {}
  }

  if (casBlobs.length === 0) return;

  const touchedShards = new Set<string>();
  for (const blob of casBlobs) {
    if (!activeDigests.has(blob.digest)) {
      try {
        fs.rmSync(blob.blobPath, {force: true});
        touchedShards.add(blob.shardPath);
      } catch {}
    }
  }
  for (const shard of touchedShards) {
    try {
      if (fs.readdirSync(shard).length === 0) fs.rmdirSync(shard);
    } catch {}
  }
}

export function ensureAgentResident(
  stateDb: db.Database,
  versionId: number,
  opts: {dirs?: Dirs; now?: number} = {}
): db.LocalAgentRow | undefined {
  const row = stateDb.getLocalAgent(versionId);
  if (!row) return undefined;

  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const dirs = opts.dirs ?? PROD_DIRS;
  if (row.residency === 'staged') {
    throw new Error(`Cannot load unactivated staged agent ${row.target}`);
  }
  if (row.residency === 'hot') {
    if (row.mode === 'native') {
      const hotRun = path.join(dirs.agents, row.target, 'run');
      if (!fs.existsSync(hotRun)) {
        throw new Error(`Hot native bundle missing executable ./run for ${row.target}`);
      }
    }
    stateDb.setAgentResidency(versionId, 'hot', now);
    return stateDb.getLocalAgent(versionId);
  }

  assertArchiveVolumeMounted(dirs.cold);
  const coldArchive = path.join(dirs.cold, `${row.target}.tar.zst`);
  if (!fs.existsSync(coldArchive) || fs.statSync(coldArchive).size === 0) {
    throw new Error(`Cold archive missing or empty for ${row.target}: ${coldArchive}`);
  }

  if (row.mode === 'native') {
    const destDir = path.join(dirs.agents, row.target);
    fs.mkdirSync(dirs.agents, {recursive: true});
    unpack.bundle(coldArchive, destDir, dirs.cas);
  } else {
    execFileSync(
      'bash',
      ['-euo', 'pipefail', '-c', 'zstd -dc < "$1" | podman load', '_', coldArchive],
      {timeout: 180_000}
    );
  }

  stateDb.setAgentResidency(versionId, 'hot', now);
  return stateDb.getLocalAgent(versionId);
}

// Computes the flat N*N pair residency bonus matrix rho_ij in {1.00, 1.05, 1.15}:
//   - 1.15 when both versions i and j are hot on the internal NVMe
//   - 1.05 when exactly one of i or j is hot
//   - 1.00 when both are in cold storage
export function computeResidencyMultipliers(
  versionIds: readonly number[],
  stateDb: db.Database
): Float64Array {
  const hotSet = new Set(stateDb.listLocalAgents('hot').map(a => a.versionId));
  return ratings.computeResidencyMatrix(versionIds.map(vid => hotSet.has(vid)));
}

function sanitizeOciToken(raw: string, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/[._-]{2,}/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '');
  return cleaned || fallback;
}

export function formatAgentTargetId(slug: string, version: string, versionId: number): string {
  const safeSlug = sanitizeOciToken(slug, 'agent');
  const safeVer = sanitizeOciToken(version, '0');
  return `${safeSlug}-${safeVer}-v${versionId}`;
}

export function toExecutionMode(pkg: 'bundle' | 'oci'): db.ExecutionMode {
  return pkg === 'oci' ? 'container' : 'native';
}
