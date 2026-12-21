import {execFileSync} from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import {isAllowedOciRegistryHost} from '../server/arena/security';

import * as unpack from './unpack';

export const MAX_IMAGE_BYTES = unpack.MAX_BYTES; // 500 MiB hard cap
export const MAX_OCI_LAYERS = 32;

const LOWERCASE_TARGET_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const BUNDLE_TARGET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TOURNEY_TARGET_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const ALLOWED_OCI_LAYER_MEDIATYPE_RE = new RegExp(
  '^(?:application/vnd\\.(?:oci\\.image\\.layer\\.v1\\.tar|' +
  'docker\\.image\\.rootfs\\.diff\\.tar)(?:\\+(?:gzip|zstd)|\\.gzip|\\.zstd)?|' +
  'application/x-tar)$'
);

const OCI_USERNAMES = [
  'oauth2',
  'oauth2accesstoken',
  'AWS',
  '$oauthtoken',
  'x-access-token',
] as const;

const RESERVED_TOURNEY_ENV_PREFIXES = [
  'HOME=',
  'TMPDIR=',
  'XDG_CACHE_HOME=',
  'PKMN_STATS_DIR=',
  'ARENA_PONDER=',
];

export interface UnpackResult {
  unpackedBytes: number;
  sha256: string;
}

export interface OciManifestInspection {
  layerCount: number;
  manifestSha256: string;
  indexSha256?: string;
}

export interface InspectOciOptions {
  imageRef: string;
  creds?: string;
  expectedSha256?: string;
  platform?: {os: string; arch: string};
  stagingDir?: string;
}

export interface PullOciOptions {
  imageRef: string;
  agentTargetId: string;
  expectedSha256?: string;
  creds?: string;
  stagingDir?: string;
}

export function assertValidAgentTargetId(
  targetId: string,
  opts: {
    kind?: 'oci' | 'bundle' | 'tournament';
    label?: string;
  } = {}
): void {
  const kind = opts.kind ?? 'oci';
  const re = kind === 'oci'
    ? LOWERCASE_TARGET_ID_RE
    : kind === 'bundle'
      ? BUNDLE_TARGET_ID_RE
      : TOURNEY_TARGET_ID_RE;
  if (!re.test(targetId) || targetId.includes('..')) {
    const label = opts.label ?? `${kind} agent target ID`;
    throw new Error(`Invalid ${label}: ${targetId}`);
  }
}

export function validateOciRegistryRef(cleanRef: string): void {
  if (!cleanRef || cleanRef.startsWith('http://') || cleanRef.startsWith('https://')) {
    throw new Error(`Invalid OCI image reference: ${cleanRef}`);
  }
  const slash = cleanRef.indexOf('/');
  if (slash <= 0) return;
  const authority = cleanRef.slice(0, slash);
  const isExplicitRegistry =
    authority.includes('.') ||
    authority.includes(':') ||
    authority.toLowerCase() === 'localhost';
  if (!isExplicitRegistry) return;

  let parsedAuthority: URL;
  try {
    parsedAuthority = new URL(`https://${authority}`);
  } catch {
    throw new Error(`Invalid OCI registry authority: ${authority}`);
  }
  if (parsedAuthority.port !== '' || !isAllowedOciRegistryHost(parsedAuthority.hostname)) {
    throw new Error(`Disallowed OCI registry host: ${parsedAuthority.hostname}`);
  }
}

export function stripOciTagOrDigest(imageRef: string): string {
  const withoutDigest = imageRef.split('@')[0];
  const slashIdx = withoutDigest.lastIndexOf('/');
  const tail = slashIdx >= 0 ? withoutDigest.slice(slashIdx + 1) : withoutDigest;
  const colonIdx = tail.indexOf(':');
  if (colonIdx < 0) return withoutDigest;
  const repoTail = tail.slice(0, colonIdx);
  return slashIdx >= 0 ? `${withoutDigest.slice(0, slashIdx)}/${repoTail}` : repoTail;
}

function defaultOciUsername(host: string): string {
  if (host === 'gcr.io' || host.endsWith('.gcr.io') || host.endsWith('-docker.pkg.dev')) {
    return 'oauth2accesstoken';
  }
  if (host.endsWith('.amazonaws.com')) {
    return 'AWS';
  }
  if (host === 'quay.io') {
    return '$oauthtoken';
  }
  return 'oauth2';
}

export function scrubAuthSecret(message: string, rawToken?: string): string {
  if (!rawToken) return message;
  let out = message;
  const candidates = new Set<string>();
  const trimmed = rawToken.trim();
  if (trimmed.length >= 4) candidates.add(trimmed);
  const noHeader = trimmed.replace(/^authorization:\s*/i, '').trim();
  const isBasic = /^basic\s+/i.test(noHeader);
  const bare = noHeader.replace(/^(?:bearer|basic|token)\s+/i, '').trim();
  if (bare.length >= 4) {
    candidates.add(bare);
    candidates.add(Buffer.from(bare, 'utf8').toString('base64'));
    if (!bare.includes(':')) {
      for (const user of OCI_USERNAMES) {
        candidates.add(Buffer.from(`${user}:${bare}`, 'utf8').toString('base64'));
      }
      if (isBasic && /^[A-Za-z0-9+/]+=*$/.test(bare)) {
        const decoded = Buffer.from(bare, 'base64').toString('utf8');
        const colon = decoded.indexOf(':');
        if (colon >= 0) {
          if (decoded.length >= 4) candidates.add(decoded);
          const decodedPass = decoded.slice(colon + 1);
          if (decodedPass.length >= 4) candidates.add(decodedPass);
        }
      }
    }
  }
  if (bare.includes(':')) {
    const pass = bare.slice(bare.indexOf(':') + 1);
    if (pass.length >= 4) candidates.add(pass);
  }
  for (const secret of candidates) {
    if (secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

export function scrubError(err: unknown, rawToken?: string): Error {
  if (err instanceof Error) {
    err.message = scrubAuthSecret(err.message, rawToken);
    const execErr = err as Error & {stderr?: string | Buffer; stdout?: string | Buffer};
    if (typeof execErr.stderr === 'string') {
      execErr.stderr = scrubAuthSecret(execErr.stderr, rawToken);
    } else if (Buffer.isBuffer(execErr.stderr)) {
      execErr.stderr = Buffer.from(scrubAuthSecret(execErr.stderr.toString('utf8'), rawToken));
    }
    if (typeof execErr.stdout === 'string') {
      execErr.stdout = scrubAuthSecret(execErr.stdout, rawToken);
    } else if (Buffer.isBuffer(execErr.stdout)) {
      execErr.stdout = Buffer.from(scrubAuthSecret(execErr.stdout.toString('utf8'), rawToken));
    }
    return err;
  }
  return new Error(scrubAuthSecret(String(err), rawToken));
}

export function writePrivateSkopeoAuthfile(
  workDir: string,
  imageRef: string,
  rawToken: string
): string {
  const firstSeg = imageRef.split('/')[0];
  const host =
    firstSeg.includes('.') || firstSeg.includes(':') || firstSeg === 'localhost'
      ? firstSeg.toLowerCase()
      : 'docker.io';
  const noHeader = rawToken.replace(/^authorization:\s*/i, '').trim();
  let authBase64: string;
  if (/^basic\s+/i.test(noHeader)) {
    const rest = noHeader.replace(/^basic\s+/i, '').trim();
    authBase64 = rest.includes(':') ? Buffer.from(rest, 'utf8').toString('base64') : rest;
  } else {
    const clean = noHeader.replace(/^(?:bearer|token)\s+/i, '').trim();
    const creds = clean.includes(':') ? clean : `${defaultOciUsername(host)}:${clean}`;
    authBase64 = Buffer.from(creds, 'utf8').toString('base64');
  }

  const auths: Record<string, {auth: string}> = {[host]: {auth: authBase64}};
  if (host === 'docker.io') {
    auths['https://index.docker.io/v1/'] = {auth: authBase64};
  }
  const authPath = path.join(workDir, 'auth.json');
  fs.writeFileSync(authPath, JSON.stringify({auths}), {mode: 0o600});
  return authPath;
}

function withSkopeoAuthArgs<T>(
  stagingDir: string,
  cleanRef: string,
  creds: string | undefined,
  fn: (authArgs: string[]) => T
): T {
  let authWorkDir: string | undefined;
  try {
    const authArgs: string[] = [];
    if (creds) {
      fs.mkdirSync(stagingDir, {recursive: true});
      authWorkDir = fs.mkdtempSync(path.join(stagingDir, 'oci-auth-'));
      fs.chmodSync(authWorkDir, 0o700);
      authArgs.push('--authfile', writePrivateSkopeoAuthfile(authWorkDir, cleanRef, creds));
    }
    return fn(authArgs);
  } catch (err) {
    throw scrubError(err, creds);
  } finally {
    if (authWorkDir) fs.rmSync(authWorkDir, {recursive: true, force: true});
  }
}

export function verifyOciManifestDigest(
  rawManifestJson: string,
  expectedSha256?: string
): OciManifestInspection {
  const manifest = JSON.parse(rawManifestJson) as {
    config?: {digest?: string; urls?: unknown};
    layers?: Array<{size?: unknown; urls?: unknown; mediaType?: unknown}>;
    manifests?: unknown[];
  };

  if (!Array.isArray(manifest.layers)) {
    throw new Error(
      'Manifest is not a single-arch OCI/Docker image (multi-arch index must be resolved first)'
    );
  }
  if (manifest.layers.length === 0 || manifest.layers.length > MAX_OCI_LAYERS) {
    throw new Error(
      `Invalid OCI layer count: ${manifest.layers.length} (max ${MAX_OCI_LAYERS})`
    );
  }
  if (manifest.config?.urls !== undefined) {
    throw new Error('OCI config descriptor must not contain external URLs');
  }

  let compressedBytes = 0;
  for (const layer of manifest.layers) {
    if (layer.urls !== undefined) {
      throw new Error('OCI foreign layers with external URLs are disallowed');
    }
    if (
      layer.mediaType !== undefined &&
      (typeof layer.mediaType !== 'string' || !ALLOWED_OCI_LAYER_MEDIATYPE_RE.test(layer.mediaType))
    ) {
      const mediaDesc = typeof layer.mediaType === 'string'
        ? layer.mediaType
        : typeof layer.mediaType;
      throw new Error(`Unsupported OCI layer mediaType: ${mediaDesc}`);
    }
    if (
      typeof layer.size !== 'number' ||
      !Number.isSafeInteger(layer.size) ||
      layer.size < 0
    ) {
      throw new Error('Invalid OCI layer size');
    }
    compressedBytes += layer.size;
  }
  if (compressedBytes > MAX_IMAGE_BYTES) {
    throw new Error(
      `Compressed OCI layers (${compressedBytes} B) exceed 500 MiB limit (${MAX_IMAGE_BYTES} B)`
    );
  }

  const manifestSha256 = crypto.createHash('sha256').update(rawManifestJson).digest('hex');

  if (expectedSha256) {
    const cleanExpected = expectedSha256.trim().toLowerCase().replace(/^sha256:/, '');
    if (cleanExpected !== manifestSha256) {
      throw new Error(
        `OCI digest mismatch: expected ${cleanExpected}, got manifest=${manifestSha256}`
      );
    }
  }

  return {
    layerCount: manifest.layers.length,
    manifestSha256,
  };
}

export function inspectRemoteOciSize(opts: InspectOciOptions): OciManifestInspection {
  const {
    imageRef,
    creds,
    expectedSha256,
    platform = {os: 'linux', arch: 'arm64'},
    stagingDir = '/Volumes/Staging',
  } = opts;
  const cleanRef = imageRef.replace(/^docker:\/\//, '').trim();
  validateOciRegistryRef(cleanRef);
  const repoRef = stripOciTagOrDigest(cleanRef);

  return withSkopeoAuthArgs(stagingDir, cleanRef, creds, authArgs => {
    const outerRaw = execFileSync(
      'skopeo',
      ['inspect', '--raw', ...authArgs, `docker://${cleanRef}`],
      {encoding: 'utf8', timeout: 30_000}
    );
    const parsedOuter = JSON.parse(outerRaw) as {
      manifests?: Array<{digest?: string; platform?: {os?: string; architecture?: string}}>;
    };
    if (Array.isArray(parsedOuter.manifests)) {
      const outerSha = crypto.createHash('sha256').update(outerRaw).digest('hex');
      const cleanExpected = expectedSha256?.trim().toLowerCase().replace(/^sha256:/, '');
      if (cleanExpected && cleanExpected !== outerSha) {
        throw new Error(`OCI digest mismatch: expected ${cleanExpected}, got manifest=${outerSha}`);
      }
      const target = parsedOuter.manifests.find(
        m => m.platform?.os === platform.os && m.platform?.architecture === platform.arch
      );
      if (!target?.digest) {
        throw new Error(
          `Multi-arch OCI index has no ${platform.os}/${platform.arch} manifest`
        );
      }
      const targetSha = target.digest.toLowerCase().replace(/^sha256:/, '');
      if (!/^[0-9a-f]{64}$/.test(targetSha)) {
        throw new Error(`Invalid platform manifest digest in OCI index: ${target.digest}`);
      }
      const innerRaw = execFileSync(
        'skopeo',
        ['inspect', '--raw', ...authArgs, `docker://${repoRef}@sha256:${targetSha}`],
        {encoding: 'utf8', timeout: 30_000}
      );
      return {
        ...verifyOciManifestDigest(innerRaw, targetSha),
        indexSha256: outerSha,
      };
    }

    return verifyOciManifestDigest(outerRaw, expectedSha256);
  });
}

export function pullAndVerifyOciImage(opts: PullOciOptions): UnpackResult {
  const {
    imageRef,
    agentTargetId,
    expectedSha256,
    creds,
    stagingDir = '/Volumes/Staging',
  } = opts;
  assertValidAgentTargetId(agentTargetId, {kind: 'oci', label: 'OCI agent target ID'});
  const cleanExpected = expectedSha256?.trim() || undefined;
  if (cleanExpected && !/^(?:sha256:)?[0-9a-fA-F]{64}$/.test(cleanExpected)) {
    throw new Error('Expected 64-hex SHA-256 manifest digest for OCI pull');
  }
  const cleanRef = imageRef.replace(/^docker:\/\//, '').trim();
  const repoRef = stripOciTagOrDigest(cleanRef);
  const inspected = inspectRemoteOciSize({
    imageRef: cleanRef,
    creds,
    expectedSha256: cleanExpected,
    platform: {os: 'linux', arch: 'arm64'},
    stagingDir,
  });

  fs.mkdirSync(stagingDir, {recursive: true});
  const stagingTar = path.join(stagingDir, `oci-${agentTargetId}.tar`);
  fs.rmSync(stagingTar, {force: true});
  let imageLoaded = false;

  try {
    return withSkopeoAuthArgs(stagingDir, cleanRef, creds, authArgs => {
      execFileSync(
        'skopeo',
        [
          'copy',
          '--override-os', 'linux',
          '--override-arch', 'arm64',
          ...authArgs,
          `docker://${repoRef}@sha256:${inspected.manifestSha256}`,
          `docker-archive:${stagingTar}:${agentTargetId}:latest`,
        ],
        {env: {...process.env, TMPDIR: stagingDir}, timeout: 180_000}
      );

      execFileSync('podman', ['load', '-i', stagingTar], {timeout: 120_000});
      imageLoaded = true;

      const uncompressedStr = execFileSync(
        'podman',
        ['image', 'inspect', '--format', '{{.Size}}', agentTargetId],
        {encoding: 'utf8', timeout: 15_000}
      ).trim();
      const uncompressedBytes = Number(uncompressedStr);

      if (!Number.isFinite(uncompressedBytes) || uncompressedBytes > MAX_IMAGE_BYTES) {
        throw new Error(
          `Uncompressed OCI image size (${uncompressedBytes} B) ` +
          `exceeds 500 MiB cap (${MAX_IMAGE_BYTES} B)`
        );
      }

      return {
        unpackedBytes: uncompressedBytes,
        sha256: inspected.indexSha256 ?? inspected.manifestSha256,
      };
    });
  } catch (err) {
    if (imageLoaded) {
      try {
        execFileSync('podman', ['rmi', '-f', agentTargetId], {timeout: 30_000});
      } catch {}
    }
    throw err;
  } finally {
    fs.rmSync(stagingTar, {force: true});
  }
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function lstatIfExists(targetPath: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

function ensureSafeRootfsDir(rootfsDir: string, relDir: string) {
  let cur = rootfsDir;
  for (const part of relDir.split('/')) {
    if (!part) continue;
    cur = path.join(cur, part);
    const st = lstatIfExists(cur);
    if (!st) {
      fs.mkdirSync(cur, {mode: 0o755});
    } else if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`OCI rootfs contains unsafe symlink or non-directory at /${relDir}`);
    }
  }
}

function ensureSafeEmptyRootfsFile(rootfsDir: string, relFile: string) {
  const dirRel = path.posix.dirname(relFile);
  if (dirRel && dirRel !== '.') {
    ensureSafeRootfsDir(rootfsDir, dirRel);
  }
  const fullPath = path.join(rootfsDir, relFile);
  const st = lstatIfExists(fullPath);
  if (!st) {
    const fd = fs.openSync(
      fullPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o644
    );
    fs.closeSync(fd);
    return;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`OCI rootfs contains unsafe symlink or non-regular file at /${relFile}`);
  }
}

// Walks `dir` without following symlinks and sums apparent regular-file bytes (deduplicating
// hardlinks by `(dev, ino)`), failing closed on unreadable directories or entry-count bombs.
// Measuring apparent size closes sparse-file bypasses where `du -sk` reports 0 allocated blocks
// for multi-gigabyte sparse files.
function computeApparentDirectoryBytes(dir: string, maxFiles = unpack.MAX_FILES): number {
  let total = 0;
  let files = 0;
  const seenInodes = new Set<string>();
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const entries = fs.readdirSync(cur);
    for (const name of entries) {
      if (++files > maxFiles) {
        throw new Error(`Unpacked tournament rootfs exceeds ${maxFiles} file limit`);
      }
      const full = path.join(cur, name);
      const st = lstatIfExists(full);
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        stack.push(full);
      } else if (st.isFile()) {
        if (st.nlink > 1) {
          const key = `${st.dev}:${st.ino}`;
          if (seenInodes.has(key)) continue;
          seenInodes.add(key);
        }
        total += st.size;
      }
    }
  }
  return total;
}

export function finalizeUnpackedOciRootfs(
  bundleDir: string,
  maxFiles = unpack.MAX_FILES
): number {
  const rootfsDir = path.join(bundleDir, 'rootfs');
  const rootStat = lstatIfExists(rootfsDir);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('Unpacked OCI bundle rootfs is missing or not a directory');
  }

  const runPath = path.join(rootfsDir, 'run');
  const runStat = lstatIfExists(runPath);
  let hasRegularRun = false;
  if (runStat && !runStat.isSymbolicLink() && runStat.isFile()) {
    fs.chmodSync(runPath, 0o755);
    hasRegularRun = true;
  }

  const arenaRunPath = path.join(rootfsDir, '.arena-run');
  if (!hasRegularRun) {
    if (lstatIfExists(arenaRunPath)) {
      throw new Error('OCI rootfs contains colliding /.arena-run entry');
    }
    const cfgPath = path.join(bundleDir, 'config.json');
    const cfgStat = lstatIfExists(cfgPath);
    if (cfgStat && !cfgStat.isSymbolicLink() && cfgStat.isFile()) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
        process?: {cwd?: string; env?: string[]; args?: string[]};
      };
      const procArgs = cfg.process?.args ?? [];
      if (procArgs.length > 0) {
        const lines = ['#!/bin/sh'];
        for (const envEntry of cfg.process?.env ?? []) {
          if (RESERVED_TOURNEY_ENV_PREFIXES.some(prefix => envEntry.startsWith(prefix))) {
            continue;
          }
          lines.push(`export ${shellQuote(envEntry)}`);
        }
        lines.push(`cd ${shellQuote(cfg.process?.cwd || '/')}`);
        lines.push(`exec ${procArgs.map(shellQuote).join(' ')} "$@"`);
        const fd = fs.openSync(
          arenaRunPath,
          fs.constants.O_WRONLY |
            fs.constants.O_CREAT |
            fs.constants.O_EXCL |
            fs.constants.O_NOFOLLOW,
          0o755
        );
        try {
          fs.writeFileSync(fd, `${lines.join('\n')}\n`, 'utf8');
        } finally {
          fs.closeSync(fd);
        }
      }
    }
  }

  const arenaRunStat = lstatIfExists(arenaRunPath);
  const hasLauncher = Boolean(
    arenaRunStat && !arenaRunStat.isSymbolicLink() && arenaRunStat.isFile()
  );
  if (!hasRegularRun && !hasLauncher) {
    throw new Error('OCI rootfs is missing executable /run and has no OCI Entrypoint/Cmd');
  }

  const unpackedBytes = computeApparentDirectoryBytes(rootfsDir, maxFiles);
  if (unpackedBytes <= 0 || unpackedBytes > MAX_IMAGE_BYTES) {
    throw new Error(
      `Unpacked tournament rootfs size (${unpackedBytes} B) exceeds 500 MiB cap`
    );
  }

  for (const subDir of [
    'tmp',
    'scratch',
    'proc',
    'dev',
    'opt/arena/stats',
    'usr/lib/x86_64-linux-gnu',
  ]) {
    ensureSafeRootfsDir(rootfsDir, subDir);
  }
  for (const nvLib of [
    'libcuda.so.1',
    'libnvidia-ml.so.1',
    'libnvidia-ptxjitcompiler.so.1',
  ]) {
    ensureSafeEmptyRootfsFile(rootfsDir, `usr/lib/x86_64-linux-gnu/${nvLib}`);
  }

  return unpackedBytes;
}

// Unpacks and verifies a `linux/amd64` tournament OCI image into `/opt/arena/agents/<targetId>` on
// GCP using `skopeo` + `umoci` (without requiring a rootful container daemon).
export function unpackOciRootfs(opts: {
  imageRef: string;
  targetId: string;
  expectedSha256?: string;
  authToken?: string;
  keepLayoutDir?: string;
  rootDir?: string;
}): UnpackResult {
  assertValidAgentTargetId(opts.targetId, {
    kind: 'tournament',
    label: 'tournament agent targetId',
  });
  const agentsDir = opts.rootDir ? path.join(opts.rootDir, 'agents') : '/opt/arena/agents';
  const stagingDir = opts.rootDir ? path.join(opts.rootDir, 'staging') : '/tmp';
  fs.mkdirSync(stagingDir, {recursive: true});
  fs.mkdirSync(agentsDir, {recursive: true});

  const cleanRef = opts.imageRef.replace(/^docker:\/\//, '').trim();
  const repoRef = stripOciTagOrDigest(cleanRef);
  const inspected = inspectRemoteOciSize({
    imageRef: cleanRef,
    creds: opts.authToken,
    expectedSha256: opts.expectedSha256?.trim() || undefined,
    platform: {os: 'linux', arch: 'amd64'},
    stagingDir,
  });
  const workDir = fs.mkdtempSync(path.join(stagingDir, `tourney-oci-${opts.targetId}-`));
  fs.chmodSync(workDir, 0o700);

  try {
    return withSkopeoAuthArgs(workDir, cleanRef, opts.authToken, skopeoAuthArgs => {
      const layoutRef = `oci:${path.join(workDir, 'layout')}:latest`;
      execFileSync(
        'skopeo',
        [
          'copy',
          '--override-os', 'linux',
          '--override-arch', 'amd64',
          ...skopeoAuthArgs,
          `docker://${repoRef}@sha256:${inspected.manifestSha256}`,
          layoutRef,
        ],
        {timeout: 180_000}
      );

      const bundleDir = path.join(workDir, 'bundle');
      execFileSync(
        'umoci',
        ['unpack', '--rootless', '--image', `${path.join(workDir, 'layout')}:latest`, bundleDir],
        {timeout: 180_000}
      );

      const unpackedBytes = finalizeUnpackedOciRootfs(bundleDir);
      const rootfsDir = path.join(bundleDir, 'rootfs');
      const destDir = path.join(agentsDir, opts.targetId);
      fs.rmSync(destDir, {recursive: true, force: true});
      fs.renameSync(rootfsDir, destDir);
      if (opts.keepLayoutDir) {
        fs.rmSync(opts.keepLayoutDir, {recursive: true, force: true});
        fs.renameSync(path.join(workDir, 'layout'), opts.keepLayoutDir);
      }
      return {
        unpackedBytes,
        sha256: inspected.indexSha256 ?? inspected.manifestSha256,
      };
    });
  } finally {
    fs.rmSync(workDir, {recursive: true, force: true});
  }
}
