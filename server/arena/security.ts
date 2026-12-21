import * as crypto from 'crypto';

const GITHUB_RELEASE_ASSET_API_RE = /^\/repos\/[^/]+\/[^/]+\/releases\/assets\/\d+$/;

export function isGitHubReleaseAssetApiUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      parsed.port === '' &&
      !parsed.username &&
      !parsed.password &&
      parsed.hostname.toLowerCase() === 'api.github.com' &&
      GITHUB_RELEASE_ASSET_API_RE.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

// Strict allowlists of public artifact hosts and container registries (matching `static/rules.dj`).
// Allowlisting known providers eliminates raw IP literals, arbitrary ports, DNS rebinding, and
// attacker-controlled redirect/tarpit origins without complex IPv4/IPv6 CIDR munging.
const ALLOWED_BUNDLE_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'media.githubusercontent.com',
  'objects.githubusercontent.com',
  'objects-origin.githubusercontent.com',
  'github-cloud.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'huggingface.co',
  's3.amazonaws.com',
  'storage.googleapis.com',
]);

const ALLOWED_BUNDLE_HOST_RES = [
  /^(?:[a-z0-9-]+\.)+hf\.co$/,
  /^[a-z0-9.-]+\.r2\.cloudflarestorage\.com$/,
  /^[a-z0-9-]+\.r2\.dev$/,
  /^(?:[a-z0-9-]+\.)*s3(?:(?:\.dualstack)?\.[a-z0-9-]+|-[a-z0-9-]+)?\.amazonaws\.com$/,
  /^[a-z0-9.-]+\.storage\.googleapis\.com$/,
  /^[a-z0-9.-]+\.backblazeb2\.com$/,
];

const ALLOWED_OCI_HOSTS = new Set([
  'ghcr.io',
  'docker.io',
  'index.docker.io',
  'registry-1.docker.io',
  'quay.io',
  'gcr.io',
  'public.ecr.aws',
]);

const ALLOWED_OCI_HOST_RES = [
  /^[a-z0-9-]+\.gcr\.io$/,
  /^[a-z0-9-]+-docker\.pkg\.dev$/,
  /^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com$/,
];

export function isAllowedBundleHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  if (!host || host.startsWith('[') || host.endsWith('.')) return false;
  return ALLOWED_BUNDLE_HOSTS.has(host) || ALLOWED_BUNDLE_HOST_RES.some(re => re.test(host));
}

export function isAllowedOciRegistryHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  if (!host || host.startsWith('[') || host.endsWith('.')) return false;
  return ALLOWED_OCI_HOSTS.has(host) || ALLOWED_OCI_HOST_RES.some(re => re.test(host));
}

// One-time private artifact pull tokens (e.g. scoped GitHub Release / R2 / GHCR headers) are
// encrypted at rest in SQLite with AES-256-GCM under an HKDF-derived subkey of `SESSION_SECRET`.
// The Mac mini runner decrypts the header once via `/api/arena/pending-submissions` and the server
// wipes `auth_token_encoding = NULL` as soon as `/api/arena/submission-status` reports back.
function deriveSecretKey(secret: string): Buffer {
  return Buffer.from(
    crypto.hkdfSync('sha256', secret, '', 'pkmn-arena-auth-token-v1', 32)
  );
}

export function encryptSecret(plaintext: string, secret: string): string {
  const key = deriveSecretKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    iv.toString('base64url'),
    tag.toString('base64url'),
    encrypted.toString('base64url'),
  ].join('.');
}

export function decryptSecret(encoded: string, secret: string): string {
  const parts = encoded.split('.');
  if (parts.length !== 3) throw new Error('Invalid encrypted secret format');
  const key = deriveSecretKey(secret);
  const iv = Buffer.from(parts[0], 'base64url');
  const tag = Buffer.from(parts[1], 'base64url');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('Invalid encrypted secret IV or authentication tag length');
  }
  const data = Buffer.from(parts[2], 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, {authTagLength: 16});
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}
