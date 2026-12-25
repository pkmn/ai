import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';

import {Icons} from '@pkmn/img';

import {Child, Component, Fragment, Html, escapeHtml, h, raw} from './dom';
import * as fmt from './ui/format';

// Install JSX globals and server-side `@pkmn/img` minisprite lookup for Node SSR/build/tests
// while keeping `static/dom.ts` and `static/ui/format.tsx` free of Node/141 KB icon-table imports
// so esbuild never pulls `@pkmn/img` into browser bundles.
(globalThis as unknown as {h: typeof h; Fragment: typeof Fragment}).h = h;
(globalThis as unknown as {h: typeof h; Fragment: typeof Fragment}).Fragment = Fragment;
fmt.setMinispriteLookup(name => Icons.getPokemon(name));

export function collectTeamMinispriteCoords(
  packedTeams: Iterable<string | undefined>
): Record<string, [number, number]> {
  const out: Record<string, [number, number]> = {};
  for (const packed of packedTeams) {
    for (const species of fmt.parsePackedTeamSpecies(packed)) {
      const id = fmt.toID(species);
      if (!id || out[id]) continue;
      const icon = Icons.getPokemon(species);
      out[id] = [icon.left, icon.top];
    }
  }
  return out;
}

export type {Child, Component};
export type {
  LocalizedTitleAttrs,
  LocalizedTitlePart,
  PaginatedTableProps,
  ParsedPoolTeamLabel,
  TablePagerProps,
  TimeFormat,
  TimeProps,
} from './ui/format';
export {Fragment, Html, escapeHtml, h, raw};
export {
  PaginatedTable,
  TABLE_PAGE_SIZE,
  TablePager,
  Time,
  formatElapsedSeconds,
  formatScoreValue,
  formatUtc,
  formatUtcDate,
  formatUtcDateTime,
  formatUtcTimestamp,
  getFormatBestOf,
  invertCategory,
  localizedTitle,
  localizedTitleFromText,
  parsePoolTeamLabel,
  parseUtcTextParts,
  renderSpeciesMinispriteNodes,
  renderSpeciesMinisprites,
  scoreFromCategory,
  speciesToMinispriteAbbr,
  speciesToMinispriteSlug,
  toID,
} from './ui/format';

export const ROOT = path.basename(path.dirname(__dirname)) === 'build'
  ? path.join(__dirname, '..', '..')
  : path.join(__dirname, '..');

export const root = (...paths: string[]) => path.join(ROOT, ...paths);

export const SHOWDOWN_ORIGIN = 'https://play.pokemonshowdown.com';

export const slugify = (s: string) =>
  s.normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, '-')
    .replace(/[^\w-]+/g, '')
    .replace(/--+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '');

export function safeJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/-->/g, '--\\u003e');
}

export function parseIsoEpochSeconds(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? Math.floor(millis / 1000) : undefined;
}

// Matches `pkmn/teams` content-addressed filenames (`[0-9a-f]{12}`, 48-bit SHA-256 prefix over the
// canonical packed team string).
export const TEAM_HASH_LEN = 12;

export function hashTeam(packedCanonicalTeam: string): string {
  return crypto.createHash('sha256').update(packedCanonicalTeam).digest('hex')
    .slice(0, TEAM_HASH_LEN);
}

// Version labels are capped at 12 characters and must start with an ASCII alphanumeric character
// (preventing `.` / `..` path traversal segments when mounting version directories on the runner).
export const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,11}$/;

const PS_ZALGO_RE = new RegExp(
  '[\\u0300-\\u036f\\u0483-\\u0489\\u0610-\\u0615\\u064B-\\u065F\\u0670\\u06D6-\\u06DC' +
  '\\u06DF-\\u06ED\\u0E31\\u0E34-\\u0E3A\\u0E47-\\u0E4E]{3,}|[\\u239b-\\u23b9]'
);
const PS_LEADING_RANK_RE = /^[~&@%+*!#/\-§]/;

function isControlOrBidiCode(c: number): boolean {
  return (
    c <= 0x1f ||
    (c >= 0x7f && c <= 0x9f) ||
    c === 0x200e ||
    c === 0x200f ||
    (c >= 0x202a && c <= 0x202e) ||
    (c >= 0x2066 && c <= 0x2069)
  );
}

function hasControlOrBidiChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (isControlOrBidiCode(s.charCodeAt(i))) return true;
  }
  return false;
}

export function stripControlAndBidiChars(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    if (!isControlOrBidiCode(s.charCodeAt(i))) out += s[i];
  }
  return out;
}

// Validates that an Arena agent display name conforms to Pokémon Showdown username conventions
// (`Dex.getName` + `Users.NameValidator`): 1..18 characters, protocol-safe (`|`, `[`, `]`, `,`
// forbidden), no consecutive/non-ASCII whitespace or control/bidi/zalgo characters, no leading
// rank/command prefix, and a non-`guest` `toID` containing at least one ASCII letter.
export function validateAgentName(rawName: string): string {
  const name = rawName.trim();
  if (!name || name.length > 18) {
    throw new Error(`Agent name "${rawName}" must be 1–18 characters`);
  }
  if (
    /[|[\],]/.test(name) ||
    /\s{2,}/.test(name) ||
    /[^\S ]/.test(name) ||
    hasControlOrBidiChar(name) ||
    PS_ZALGO_RE.test(name)
  ) {
    throw new Error(
      `Agent name "${name}" contains disallowed Pokémon Showdown username characters`
    );
  }
  if (PS_LEADING_RANK_RE.test(name)) {
    throw new Error(
      `Agent name "${name}" cannot start with a Pokémon Showdown rank or command symbol`
    );
  }
  const id = fmt.toID(name);
  if (!id || id.length > 18 || !/[a-z]/.test(id)) {
    throw new Error(`Agent name "${name}" must contain at least one ASCII letter`);
  }
  if (id.startsWith('guest')) {
    throw new Error(`Agent name "${name}" cannot use reserved Pokémon Showdown "Guest" prefix`);
  }
  return name;
}

export function validateVersion(rawVersion: string): string {
  const version = rawVersion.trim();
  if (!VERSION_RE.test(version)) {
    throw new Error(
      `Version "${rawVersion}" must be 1–12 characters matching ^[A-Za-z0-9][A-Za-z0-9._-]{0,11}$`
    );
  }
  return version;
}

const HEAD_SUPPORT = Symbol('pkmn.headSupport');

// Polka (`trouter`) only matches routes registered for the exact HTTP method, returning 404 on
// `HEAD` requests to `app.get(...)` routes. Installing this idempotent shim falls back to `GET`
// route lookup when no explicit `HEAD` route exists and suppresses response body bytes while
// preserving status codes, `ETag` / `304`, redirects, and `Content-Length`.
export function installHeadSupport(app: object) {
  const tagged = app as Record<symbol, boolean>;
  if (tagged[HEAD_SUPPORT]) return;
  Object.defineProperty(tagged, HEAD_SUPPORT, {value: true, enumerable: false});

  const router = app as {
    find: (method: string, pathname: string) => unknown;
    use: (
      fn: (req: http.IncomingMessage, res: http.ServerResponse, next: () => void) => void
    ) => unknown;
  };
  const origFind = router.find.bind(router);
  router.find = (method: string, pathname: string) => {
    const found = origFind(method, pathname);
    if (method === 'HEAD' && !found) {
      return origFind('GET', pathname);
    }
    return found;
  };

  router.use((req, res, next) => {
    if (req.method === 'HEAD') {
      let wroteChunks = false;
      const origEnd = res.end.bind(res);
      res.write = (() => {
        wroteChunks = true;
        return true;
      }) as typeof res.write;
      res.end = ((chunk?: unknown, ...rest: unknown[]) => {
        if (
          !wroteChunks &&
          !res.headersSent &&
          res.statusCode !== 204 &&
          res.statusCode !== 304 &&
          !res.hasHeader('Content-Length') &&
          (typeof chunk === 'string' || Buffer.isBuffer(chunk))
        ) {
          res.setHeader('Content-Length', String(Buffer.byteLength(chunk)));
        }
        const cb = typeof chunk === 'function'
          ? chunk
          : typeof rest[0] === 'function'
            ? rest[0]
            : typeof rest[1] === 'function'
              ? rest[1]
              : undefined;
        return cb ? origEnd(cb as () => void) : origEnd();
      }) as typeof res.end;
    }
    next();
  });
}

export const EXT_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" ' +
  'stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14 21 3"/>' +
  '</svg>';

export function readBodyBuffer(
  req: http.IncomingMessage,
  maxBytes: number,
  limitMessage = 'Payload too large.'
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.resume();
        reject(Object.assign(new Error(limitMessage), {status: 413}));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', err => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export async function readBody(
  req: http.IncomingMessage,
  maxBytes: number,
  limitMessage = 'Payload too large.'
): Promise<string> {
  return (await readBodyBuffer(req, maxBytes, limitMessage)).toString('utf8');
}

// RFC 9110 §13.1.2 weak ETag comparison for `If-None-Match`. Nginx weakens strong ETags to
// `W/"..."` whenever `gzip on` compresses a proxied response, so exact `===` misses `304`.
export function matchesIfNoneMatch(
  header: string | string[] | undefined,
  etag: string
): boolean {
  if (!header) return false;
  const headerStr = Array.isArray(header) ? header.join(',') : header;
  if (headerStr.trim() === '*') return true;
  const target = etag.startsWith('W/') ? etag.slice(2) : etag;
  for (const part of headerStr.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const candidate = trimmed.startsWith('W/') ? trimmed.slice(2) : trimmed;
    if (candidate === target) return true;
  }
  return false;
}

export function writeFileAtomic(filePath: string, contents: string | Buffer) {
  fs.mkdirSync(path.dirname(filePath), {recursive: true});
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(8).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, contents, {flag: 'wx'});
    fs.renameSync(tmpPath, filePath);
  } finally {
    fs.rmSync(tmpPath, {force: true});
  }
}

export function copyFileAtomic(srcPath: string, destPath: string) {
  fs.mkdirSync(path.dirname(destPath), {recursive: true});
  const tmpPath = `${destPath}.tmp.${process.pid}.${crypto.randomBytes(8).toString('hex')}`;
  try {
    fs.copyFileSync(srcPath, tmpPath, fs.constants.COPYFILE_EXCL);
    fs.renameSync(tmpPath, destPath);
  } finally {
    fs.rmSync(tmpPath, {force: true});
  }
}

// Splits plain prose containing server-formatted `YYYY-MM-DD HH:MM[:SS] UTC` timestamps into text
// segments and `<Time>` elements so client-side localization converts them to the viewer's zone.
export function renderLocalizedText(text: string): Child {
  const parts = fmt.parseUtcTextParts(text);
  if (parts.length === 1 && typeof parts[0] === 'string') return text;
  const out: Child[] = [];
  for (const part of parts) {
    if (typeof part === 'string') {
      out.push(part);
    } else {
      if (part.prefix) out.push(part.prefix);
      out.push(<fmt.Time epoch={part.epoch} format={part.format} />);
      if (part.suffix) out.push(part.suffix);
    }
  }
  return out;
}

const CONNECTIVITY_CODES = new Set([
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETUNREACH',
  'ENOTFOUND',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
]);

// Detects offline DNS/socket errors, AbortSignal timeouts, and captive-portal non-JSON hijacks so
// startup hooks and background loops can short-circuit cleanly instead of stalling per request.
export function isConnectivityError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as {
    connectivity?: unknown;
    name?: unknown;
    code?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  if (rec.connectivity === true) return true;
  if (rec.name === 'TimeoutError' || rec.name === 'AbortError') return true;
  if (typeof rec.code === 'string' && CONNECTIVITY_CODES.has(rec.code)) return true;
  if (
    rec.name === 'TypeError' &&
    typeof rec.message === 'string' &&
    /fetch failed/i.test(rec.message)
  ) {
    return true;
  }
  return rec.cause !== undefined && rec.cause !== err && isConnectivityError(rec.cause);
}

async function readResponseTextBounded(
  res: Response,
  maxBytes: number,
  label: string
): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`${label} response exceeded ${maxBytes} bytes`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`${label} response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export async function parseJsonResponse<T>(
  res: Response,
  label: string,
  maxBytes?: number
): Promise<T> {
  const contentType = res.headers?.get?.('content-type') ?? '';
  if (/text\/html/i.test(contentType)) {
    await res.body?.cancel().catch(() => {});
    throw Object.assign(
      new Error(`${label} returned HTML instead of JSON (captive portal or outage)`),
      {connectivity: true}
    );
  }
  if (maxBytes !== undefined) {
    const contentLength = Number(res.headers?.get?.('content-length') ?? '');
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`${label} response exceeded ${maxBytes} bytes`);
    }
    const text = await readResponseTextBounded(res, maxBytes, label);
    try {
      return JSON.parse(text) as T;
    } catch (err) {
      throw Object.assign(
        new Error(`${label} returned invalid JSON (captive portal or outage)`),
        {connectivity: true, cause: err}
      );
    }
  }
  try {
    return await res.json() as T;
  } catch (err) {
    throw Object.assign(
      new Error(`${label} returned invalid JSON (captive portal or outage)`),
      {connectivity: true, cause: err}
    );
  }
}

export type SvgColorScheme = 'light' | 'dark';

const SVG_COLOR_SCHEME_RE =
  /@media\s*(?:(?:screen|all)\s+and\s+)?\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)\s*\{/gi;

export function hasSvgColorScheme(svgText: string): boolean {
  SVG_COLOR_SCHEME_RE.lastIndex = 0;
  return SVG_COLOR_SCHEME_RE.test(svgText);
}

// External `<img src="*.svg">` elements evaluate `@media (prefers-color-scheme)` against the OS
// setting rather than the page's manual `data-theme`, and librsvg ignores it when rasterizing
// badges. Unwrapping matching blocks and stripping non-matching ones yields static light/dark SVGs.
export function applySvgColorScheme(svgText: string, theme: SvgColorScheme): string {
  SVG_COLOR_SCHEME_RE.lastIndex = 0;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = SVG_COLOR_SCHEME_RE.exec(svgText)) !== null) {
    out += svgText.slice(last, m.index);
    let i = m.index + m[0].length;
    let depth = 1;
    while (i < svgText.length && depth > 0) {
      if (svgText[i] === '{') depth++;
      else if (svgText[i] === '}') depth--;
      i++;
    }
    if (m[1].toLowerCase() === theme) {
      out += svgText.slice(m.index + m[0].length, depth === 0 ? i - 1 : i);
    }
    last = i;
    SVG_COLOR_SCHEME_RE.lastIndex = i;
  }
  out += svgText.slice(last);
  return out;
}

export type InfoStatus = 'none' | 'partial' | 'full';

export function renderInfoDot(status?: InfoStatus): Child {
  if (status === undefined) return undefined;
  if (status === 'full') {
    return (
      <span
        className='info-dot full yes'
        title='Emits /info with win and policy before every choice'
        aria-label='Full /info telemetry (win and policy before every choice)'
      >
        <svg viewBox='0 0 12 12' aria-hidden='true'>
          <circle cx='6' cy='6' r='5' fill='currentColor' />
        </svg>
      </span>
    );
  }
  if (status === 'partial') {
    return (
      <span
        className='info-dot partial yes'
        title='Emits /info before every choice (add win and policy for full status)'
        aria-label='Partial /info telemetry (missing win or policy)'
      >
        <svg viewBox='0 0 12 12' aria-hidden='true'>
          <circle cx='6' cy='6' r='4.15' fill='none' stroke='currentColor' strokeWidth='1.7' />
          <path d='M6 1.85a4.15 4.15 0 0 1 0 8.3Z' fill='currentColor' />
        </svg>
      </span>
    );
  }
  return (
    <span
      className='info-dot none muted'
      title='No consistent /info telemetry before every choice'
      aria-label='No consistent /info telemetry'
    >
      <svg viewBox='0 0 12 12' aria-hidden='true'>
        <circle cx='6' cy='6' r='4.15' fill='none' stroke='currentColor' strokeWidth='1.7' />
      </svg>
    </span>
  );
}

