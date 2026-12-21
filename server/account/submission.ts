import * as crypto from 'crypto';
import * as http from 'http';
import * as querystring from 'querystring';

import type * as db from '../../db';
import * as fmt from '../../static/ui/format';
import * as arena from '../arena';
import * as httpUtil from '../http';
import {extractPerspectiveLogs} from '../protocol';

export const isGitHubReleaseAssetApiUrl = arena.isGitHubReleaseAssetApiUrl;
export const isAllowedBundleHost = arena.isAllowedBundleHost;
export const isAllowedOciRegistryHost = arena.isAllowedOciRegistryHost;
export const encryptSecret = arena.encryptSecret;
export const decryptSecret = arena.decryptSecret;

export function deducePackageFormat(url: string): db.PackageFormat {
  return fmt.detectPackageFormat(url) === 'bundle' ? 'bundle' : 'oci';
}

const SHA256_INPUT_RE = /^(?:sha256:)?([0-9a-fA-F]{64})(?:\s+\*?\S.*)?$/;
const OCI_REF_RE = new RegExp(
  '^[A-Za-z0-9._-]+(?::\\d{1,5})?/[A-Za-z0-9._/-]+' +
  '(?::[A-Za-z0-9._-]+)?(?:@sha256:[0-9a-fA-F]{64})?$'
);
export const MAX_SUBMISSION_BYTES = 512 * 1024;
export const RATE_LIMIT_WINDOW_SECONDS = 60;
export const RATE_LIMIT_MAX_ATTEMPTS = 5;

export const API_TOKEN_PREFIX = 'pkmn_';

export function hashApiToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function generateApiToken(
  bytes: Buffer = crypto.randomBytes(32)
): {token: string; hash: string; prefix: string} {
  const token = `${API_TOKEN_PREFIX}${bytes.toString('base64url')}`;
  return {
    token,
    hash: hashApiToken(token),
    prefix: token.slice(0, 12),
  };
}

export function extractDeveloperApiToken(req: http.IncomingMessage): string | undefined {
  const token = httpUtil.extractBearerToken(req.headers);
  return token?.startsWith(API_TOKEN_PREFIX) ? token : undefined;
}

export function normalizeSha256(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const m = SHA256_INPUT_RE.exec(trimmed);
  return m ? m[1].toLowerCase() : undefined;
}

export const extractOciSha256 = fmt.extractOciSha256;

// Strips query parameters (which may contain presigned S3/R2/B2/GCS signatures) before echoing
// a previous artifact URL back into HTML prefill or History reuse attributes.
export function sanitizePrefillUrl(url: string): string {
  const trimmed = url.trim();
  const qIdx = trimmed.indexOf('?');
  if (qIdx < 0) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.hostname.toLowerCase() === 'api.github.com' &&
      parsed.pathname.includes('/contents/')
    ) {
      const ref = parsed.searchParams.get('ref');
      return ref
        ? `${parsed.origin}${parsed.pathname}?ref=${encodeURIComponent(ref)}`
        : `${parsed.origin}${parsed.pathname}`;
    }
  } catch {}
  return trimmed.slice(0, qIdx);
}

const safeAttachmentToken = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '-');

export function sendDiagnosticLogResponse(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  diag: db.SmokeDiagnosticRow,
  agent: {slug: string; name: string}
) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.searchParams.get('download') === '1') {
    const filename = [
      safeAttachmentToken(agent.slug),
      safeAttachmentToken(diag.version),
      safeAttachmentToken(diag.format),
    ].join('-') + '.log';
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    });
    res.end(diag.battleLog);
    return;
  }
  const lines = diag.battleLog ? diag.battleLog.split('\n') : [];
  const {p1Lines, p2Lines} = extractPerspectiveLogs(lines);
  httpUtil.sendJson(res, 200, {
    id: diag.id,
    versionId: diag.versionId,
    version: diag.version,
    format: diag.format,
    turns: diag.turns,
    endReason: diag.endReason,
    durationMillis: diag.durationMillis,
    p1Name: `${agent.name} (P1)`,
    p2Name: `${agent.name} (P2)`,
    lines,
    p1Lines,
    p2Lines,
    ...(diag.p1CpuCores !== undefined ? {p1CpuCores: diag.p1CpuCores} : {}),
    ...(diag.p2CpuCores !== undefined ? {p2CpuCores: diag.p2CpuCores} : {}),
    ...(diag.p1GpuPercent !== undefined ? {p1GpuPercent: diag.p1GpuPercent} : {}),
    ...(diag.p2GpuPercent !== undefined ? {p2GpuPercent: diag.p2GpuPercent} : {}),
    ...(diag.p1PeakRam !== undefined ? {p1PeakRam: diag.p1PeakRam} : {}),
    ...(diag.p2PeakRam !== undefined ? {p2PeakRam: diag.p2PeakRam} : {}),
  });
}

export function sendDiagnosticStderrResponse(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  diag: db.SmokeDiagnosticRow,
  agent: {slug: string}
) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const slot = url.searchParams.get('slot');
  let body: string;
  let slotSuffix = '';
  if (slot === 'p1') {
    body = diag.p1Stderr ?? '';
    slotSuffix = '-p1';
  } else if (slot === 'p2') {
    body = diag.p2Stderr ?? '';
    slotSuffix = '-p2';
  } else {
    const sections: string[] = [];
    if (diag.p1Stderr) sections.push(`=== P1 stderr ===\n${diag.p1Stderr}`);
    if (diag.p2Stderr) sections.push(`=== P2 stderr ===\n${diag.p2Stderr}`);
    body = sections.join('\n\n');
  }
  const filename = [
    safeAttachmentToken(agent.slug),
    safeAttachmentToken(diag.version),
    safeAttachmentToken(diag.format),
  ].join('-') + `${slotSuffix}-stderr.txt`;
  res.writeHead(200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  });
  res.end(body);
}

// Declarative canonical versioning (`arena.versioning: canonical` in `static/projects.yml`):
// ignore user-supplied version labels on tournaments (`T<num>`) and VGC `Reg <X>-<Y>` ladders
// (`<XY>-<n>`).
export function resolveCanonicalVersion(
  database: db.Database,
  agentId: number,
  selectedLadders: readonly db.LadderRow[],
  selectedTournamentIds: readonly string[]
): string | undefined {
  if (selectedTournamentIds.length === 1) {
    const tid = selectedTournamentIds[0];
    const num = /^\d+$/.test(tid)
      ? tid
      : /^Tournament\s+#(\d+)\b/i.exec(database.getTournament(tid)?.name ?? '')?.[1];
    return num ? `T${num}` : undefined;
  }
  if (selectedLadders.length === 1 && selectedLadders[0].slot === 'vgc') {
    const match = /^Reg\s+([A-Za-z])-([A-Za-z])$/i.exec(selectedLadders[0].name.trim());
    if (!match) return undefined;
    const prefix = `${match[1].toUpperCase()}${match[2].toUpperCase()}`;
    const re = new RegExp(`^${prefix}-(\\d+)$`);
    let max = 0;
    for (const v of database.getVersionsForAgent(agentId)) {
      if (v.smokeStatus === 'failed' || v.smokeStatus === 'discarded') continue;
      const m = re.exec(v.version);
      if (m) {
        const n = Number(m[1]);
        if (n > max) max = n;
      }
    }
    return `${prefix}-${max + 1}`;
  }
  return undefined;
}

export function parseSubmissionPayload(
  rawBody: string,
  contentType: string | undefined
): {
  version: string;
  packageFormat?: string;
  url: string;
  sha256: string;
  authToken: string;
  ladders: string[];
  tournaments: string[];
  teams?: string | string[];
} {
  const parseList = (rawVal: unknown): string[] => {
    if (Array.isArray(rawVal)) {
      return rawVal.map(v => String(v ?? '').trim()).filter(Boolean);
    }
    return typeof rawVal === 'string' && rawVal.trim() ? [rawVal.trim()] : [];
  };

  if (contentType?.includes('application/json')) {
    const json = JSON.parse(rawBody || '{}') as Record<string, unknown>;
    const rawTeams = json.teams;
    const teams = Array.isArray(rawTeams)
      ? rawTeams.map(String)
      : typeof rawTeams === 'string' ? rawTeams : undefined;
    return {
      version: typeof json.version === 'string' ? json.version.trim() : '',
      packageFormat: typeof json.package === 'string' ? json.package.trim() : undefined,
      url: typeof json.url === 'string' ? json.url.trim() : '',
      sha256: typeof json.sha256 === 'string' ? json.sha256.trim() : '',
      authToken: typeof json.authToken === 'string' ? json.authToken.trim() : '',
      ladders: parseList(json.ladders),
      tournaments: parseList(json.tournaments),
      teams,
    };
  }

  const parsed = querystring.parse(rawBody);
  const str = (v: string | string[] | undefined) =>
    (Array.isArray(v) ? v[0] : v ?? '').trim();

  return {
    version: str(parsed.version),
    packageFormat: str(parsed.package) || undefined,
    url: str(parsed.url),
    sha256: str(parsed.sha256),
    authToken: str(parsed.authToken),
    ladders: parseList(parsed.ladders),
    tournaments: parseList(parsed.tournaments),
    teams: parsed.teams !== undefined ? str(parsed.teams) : undefined,
  };
}

export function validateArtifactUrl(
  url: string,
  packageFormat: db.PackageFormat,
  allowPrivateUrls = false
): string | undefined {
  if (!url || /\s/.test(url)) {
    return 'Artifact URL must not be empty or contain whitespace.';
  }
  const deduced = deducePackageFormat(url);
  if (deduced !== packageFormat) {
    return packageFormat === 'bundle'
      ? 'Bundle Artifact URL must end in .tar.gz, .tgz, .tar.xz, .txz, .tar.zst, or .tzst ' +
        '(or be a GitHub release asset API URL).'
      : 'OCI image reference must not point to a .tar.{gz,xz,zst} archive.';
  }
  if (packageFormat === 'bundle') {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return 'Bundle Artifact URL must be a valid URL.';
    }
    if (parsed.username || parsed.password) {
      return 'Bundle Artifact URL must not embed credentials.';
    }
    const allowHttp = allowPrivateUrls && process.env.NODE_ENV !== 'production';
    if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
      return 'Bundle Artifact URL must use HTTPS.';
    }
    if (!allowPrivateUrls && (parsed.port !== '' || !isAllowedBundleHost(parsed.hostname))) {
      return (
        'Bundle Artifact URL must be hosted on GitHub, Hugging Face, Cloudflare R2, ' +
        'AWS S3, GCS, or Backblaze B2.'
      );
    }
    return undefined;
  }

  if (url.startsWith('http://') || url.startsWith('https://')) {
    return (
      'OCI image reference must be a registry reference ' +
      '(e.g. ghcr.io/org/agent:1.0.0), not an HTTP URL.'
    );
  }
  if (!OCI_REF_RE.test(url) || !url.includes('/')) {
    return 'Invalid OCI image reference (expected e.g. ghcr.io/org/agent:1.0.0).';
  }
  const slash = url.indexOf('/');
  const authority = url.slice(0, slash);
  let parsedAuthority: URL;
  try {
    parsedAuthority = new URL(`https://${authority}`);
  } catch {
    return 'Invalid OCI image reference (expected e.g. ghcr.io/org/agent:1.0.0).';
  }
  const registryHost = parsedAuthority.hostname;
  const isExplicitRegistry =
    authority.includes('.') ||
    authority.includes(':') ||
    authority.toLowerCase() === 'localhost' ||
    registryHost !== authority.toLowerCase();
  if (
    !allowPrivateUrls &&
    isExplicitRegistry &&
    (parsedAuthority.port !== '' || !isAllowedOciRegistryHost(registryHost))
  ) {
    return (
      'OCI image registry must be GHCR, Docker Hub, Quay, Google Artifact Registry/GCR, or AWS ECR.'
    );
  }
  return undefined;
}
