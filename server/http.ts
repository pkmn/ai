import * as crypto from 'crypto';
import * as http from 'http';

import polka from 'polka';

import * as build from '../static/build';
import * as util from '../static/util';

export interface HtmlResponseOptions {
  cacheControl?: string;
  vary?: string;
  cookies?: string[];
  headers?: http.OutgoingHttpHeaders;
}

export interface JsonResponseOptions {
  cacheControl?: string;
  vary?: string;
  headers?: http.OutgoingHttpHeaders;
}

export function sendHtml(
  res: http.ServerResponse,
  status: number,
  html: string,
  opts: HtmlResponseOptions = {}
): void {
  const headers: http.OutgoingHttpHeaders = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': opts.cacheControl ?? 'private, no-store',
    ...opts.headers,
  };
  if (opts.vary) headers.Vary = opts.vary;
  if (opts.cookies?.length) headers['Set-Cookie'] = opts.cookies;
  res.writeHead(status, headers);
  res.end(html);
}

export function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  opts: JsonResponseOptions = {}
): void {
  const headers: http.OutgoingHttpHeaders = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': opts.cacheControl ?? 'private, no-store',
    ...opts.headers,
  };
  if (opts.vary) headers.Vary = opts.vary;
  res.writeHead(status, headers);
  res.end(JSON.stringify(payload));
}

export function sendErrorHtml(
  res: http.ServerResponse,
  status: number,
  liveTournament?: Parameters<typeof build.renderErrorPage>[1],
  opts: HtmlResponseOptions = {}
): void {
  sendHtml(res, status, build.renderErrorPage(status, liveTournament), opts);
}

export function redirect(
  res: http.ServerResponse,
  location: string,
  status = 302,
  cookies?: string[]
): void {
  const headers: http.OutgoingHttpHeaders = {
    Location: location,
    'Cache-Control': 'private, no-store',
  };
  if (cookies?.length) headers['Set-Cookie'] = cookies;
  res.writeHead(status, headers);
  res.end();
}

export interface EtagResponseOptions {
  body: string | Buffer;
  contentType: string;
  cacheControl?: string;
  vary?: string;
  csp?: string;
  etag?: string;
}

export function sendWithEtag(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: EtagResponseOptions
): void {
  const body = Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, 'utf8');
  const etag = opts.etag ?? `"${crypto.createHash('sha1').update(body).digest('hex')}"`;
  const isHtml = opts.contentType.startsWith('text/html');
  const defaultCacheControl = isHtml && build.accountContext.getStore()?.authenticated
    ? 'private, no-cache'
    : 'no-cache';
  res.setHeader('Cache-Control', opts.cacheControl ?? defaultCacheControl);
  if (opts.vary) {
    res.setHeader('Vary', opts.vary);
  } else if (isHtml) {
    res.setHeader('Vary', 'Cookie');
  }
  res.setHeader('ETag', etag);
  if (opts.contentType.startsWith('image/svg+xml')) {
    res.setHeader(
      'Content-Security-Policy',
      opts.csp ?? "default-src 'none'; style-src 'unsafe-inline'; sandbox"
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
  } else if (opts.contentType.startsWith('image/')) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }
  if (util.matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
    res.statusCode = 304;
    res.end();
    return;
  }
  res.statusCode = 200;
  res.setHeader('Content-Type', opts.contentType);
  res.end(body);
}

export function sendJsonWithEtag(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  payload: unknown,
  opts: {cacheControl?: string; vary?: string; etag?: string} = {}
): void {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  sendWithEtag(req, res, {
    body,
    contentType: 'application/json; charset=utf-8',
    cacheControl: opts.cacheControl ?? 'no-cache',
    vary: opts.vary,
    etag: opts.etag,
  });
}

export function decodeParam(raw: string | string[] | undefined, trim = true): string {
  const val = Array.isArray(raw) ? raw[0] : (raw ?? '');
  let decoded: string;
  try {
    decoded = decodeURIComponent(val);
  } catch {
    decoded = val;
  }
  return trim ? decoded.trim() : decoded;
}

export function parsePositiveIntParam(raw: string | string[] | undefined): number | undefined {
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val || !/^\d+$/.test(val)) return undefined;
  const n = Number(val);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

export interface PaginationOptions {
  defaultLimit?: number;
  allowOffset?: boolean;
  cacheControl?: string;
}

export interface PaginationResult {
  page: number;
  limit: number;
  offset: number;
}

export function parsePagination(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: PaginationOptions = {}
): PaginationResult | undefined {
  const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
  const rawPage = parsedUrl.searchParams.get('page');
  const page = rawPage ? Number(rawPage) : 1;
  const jsonOpts = opts.cacheControl ? {cacheControl: opts.cacheControl} : undefined;
  if (!Number.isSafeInteger(page) || page < 1 || page > 100_000) {
    sendJson(res, 400, {error: 'page must be an integer between 1 and 100000.'}, jsonOpts);
    return undefined;
  }
  const rawLimit = parsedUrl.searchParams.get('limit');
  const limit = rawLimit ? Number(rawLimit) : (opts.defaultLimit ?? util.TABLE_PAGE_SIZE);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    sendJson(res, 400, {error: 'limit must be an integer between 1 and 100.'}, jsonOpts);
    return undefined;
  }
  let offset = (page - 1) * limit;
  if (opts.allowOffset) {
    const rawOffset = parsedUrl.searchParams.get('offset');
    if (rawOffset !== null && rawOffset !== '') {
      const parsedOffset = Number(rawOffset);
      if (!Number.isSafeInteger(parsedOffset) || parsedOffset < 0 || parsedOffset > 1_000_000) {
        sendJson(res, 400, {error: 'offset must be an integer between 0 and 1000000.'}, jsonOpts);
        return undefined;
      }
      offset = parsedOffset;
    }
  }
  return {page, limit, offset};
}

export function extractBearerToken(headers: http.IncomingHttpHeaders): string | undefined {
  const header = headers.authorization;
  if (typeof header !== 'string') return undefined;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return m?.[1];
}

export async function readJsonBody<T>(
  req: http.IncomingMessage,
  maxBytes: number,
  limitMessage?: string
): Promise<T> {
  const limitMiB = Math.max(1, Math.round(maxBytes / (1024 * 1024)));
  const raw = await util.readBody(
    req,
    maxBytes,
    limitMessage ?? `Request body exceeds ${limitMiB} MiB limit.`
  );
  try {
    return (raw ? JSON.parse(raw) : {}) as T;
  } catch {
    throw Object.assign(new Error('Invalid JSON request body.'), {status: 400});
  }
}

export async function readJsonObject(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  maxBytes: number,
  limitMessage?: string
): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = await util.readBody(req, maxBytes, limitMessage);
    const parsed = raw.trim() ? (JSON.parse(raw) as unknown) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendJson(res, 400, {error: 'Invalid JSON request body.'});
      return undefined;
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    const status = (err as {status?: number}).status === 413 ? 413 : 400;
    const message = status === 413 && err instanceof Error
      ? err.message
      : 'Invalid JSON request body.';
    sendJson(res, status, {error: message});
    return undefined;
  }
}

export function registerJsonMirror(
  app: polka.Polka,
  basePath: string,
  handler: (
    req: http.IncomingMessage & {params?: Record<string, string | string[] | undefined>},
    res: http.ServerResponse,
    forceJson: boolean
  ) => unknown
): void {
  app.get(basePath, (req, res) => handler(req, res, false));
  app.get(`${basePath}.json`, (req, res) => handler(req, res, true));
  app.get(`${basePath}/index.json`, (req, res) => handler(req, res, true));
}
