import * as http from 'http';

import {SseViewerCounts, TrafficMetrics} from './parsers';

const VISITOR_WINDOW_SECONDS = 5 * 60;
const MAX_TRACKED_VISITORS = 5000;
const MAX_LATENCY_SAMPLES = 200;

interface MinuteBucket {
  minute: number;
  requests: number;
  errors4xx: number;
  rateLimited429: number;
  errors5xx: number;
}

export class TrafficTracker {
  private readonly buckets: MinuteBucket[];
  private readonly visitors: Map<string, number>;
  private readonly latencies: number[];
  private latencyIdx: number;
  private last5xx: {at: number; path: string; status: number} | undefined;
  private readonly now: () => number;

  constructor(now: () => number = () => Math.floor(Date.now() / 1000)) {
    this.now = now;
    this.buckets = Array.from({length: 60}, () => ({
      minute: -1,
      requests: 0,
      errors4xx: 0,
      rateLimited429: 0,
      errors5xx: 0,
    }));
    this.visitors = new Map();
    this.latencies = [];
    this.latencyIdx = 0;
    this.last5xx = undefined;
  }

  middleware(): (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    next: (err?: unknown) => void
  ) => void {
    return (req, res, next) => {
      const startMillis = Date.now();
      const rawUrl = req.url ?? '/';
      const pathname = rawUrl.split('?')[0];
      const realIp = typeof req.headers['x-real-ip'] === 'string'
        ? req.headers['x-real-ip'].trim()
        : undefined;
      const ip = realIp || req.socket?.remoteAddress || '';
      const isStream =
        /^\/api\/(?:battles|admin|account\/diagnostic|tournaments\/[^/]+)\/stream\/?$/
          .test(pathname);
      const isInternalArena = pathname.startsWith('/api/arena/') ||
        pathname === '/auth/discord/validate' ||
        pathname === '/admin' ||
        pathname === '/admin.json' ||
        pathname.startsWith('/admin/') ||
        pathname.startsWith('/api/admin/');

      res.once('finish', () => {
        this.record({
          status: res.statusCode,
          durationMillis: Math.max(0, Date.now() - startMillis),
          ip,
          pathname,
          isStream,
          isInternalArena,
        });
      });
      next();
    };
  }

  record(input: {
    status: number;
    durationMillis: number;
    ip?: string;
    pathname: string;
    isStream?: boolean;
    isInternalArena?: boolean;
  }): void {
    const nowSeconds = this.now();
    const minute = Math.floor(nowSeconds / 60);
    const slot = ((minute % 60) + 60) % 60;
    const bucket = this.buckets[slot];
    if (bucket.minute !== minute) {
      bucket.minute = minute;
      bucket.requests = 0;
      bucket.errors4xx = 0;
      bucket.rateLimited429 = 0;
      bucket.errors5xx = 0;
    }
    if (!input.isInternalArena) {
      bucket.requests++;
      if (input.status === 429) {
        bucket.rateLimited429++;
        bucket.errors4xx++;
      } else if (input.status >= 400 && input.status < 500) {
        bucket.errors4xx++;
      } else if (input.status >= 500) {
        bucket.errors5xx++;
        this.last5xx = {at: nowSeconds, path: input.pathname, status: input.status};
      }
      if (!input.isStream) {
        if (this.latencies.length < MAX_LATENCY_SAMPLES) {
          this.latencies.push(input.durationMillis);
        } else {
          this.latencies[this.latencyIdx] = input.durationMillis;
          this.latencyIdx = (this.latencyIdx + 1) % MAX_LATENCY_SAMPLES;
        }
      }
      if (input.ip && !input.isStream) {
        if (this.visitors.size >= MAX_TRACKED_VISITORS && !this.visitors.has(input.ip)) {
          this.pruneVisitors(nowSeconds);
        }
        if (this.visitors.size < MAX_TRACKED_VISITORS || this.visitors.has(input.ip)) {
          this.visitors.set(input.ip, nowSeconds);
        }
      }
    }
  }

  private pruneVisitors(nowSeconds: number): void {
    const cutoff = nowSeconds - VISITOR_WINDOW_SECONDS;
    for (const [ip, seen] of this.visitors) {
      if (seen < cutoff) this.visitors.delete(ip);
    }
  }

  snapshot(sse: SseViewerCounts, nowSeconds = this.now()): TrafficMetrics {
    this.pruneVisitors(nowSeconds);
    const currentMinute = Math.floor(nowSeconds / 60);
    const cutoffMinute = currentMinute - 59;
    let requests1m = 0;
    let requests1h = 0;
    let errors4xx1h = 0;
    let rateLimited4291h = 0;
    let errors5xx1h = 0;
    for (const b of this.buckets) {
      if (b.minute < cutoffMinute || b.minute > currentMinute) continue;
      requests1h += b.requests;
      errors4xx1h += b.errors4xx;
      rateLimited4291h += b.rateLimited429;
      errors5xx1h += b.errors5xx;
      if (b.minute === currentMinute) {
        requests1m += b.requests;
      }
    }

    let meanLatencyMillis: number | undefined;
    let p95LatencyMillis: number | undefined;
    if (this.latencies.length > 0) {
      const sorted = [...this.latencies].sort((a, b) => a - b);
      const sum = sorted.reduce((acc, v) => acc + v, 0);
      meanLatencyMillis = Math.round(sum / sorted.length);
      const p95Index = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
      p95LatencyMillis = Math.round(sorted[p95Index]);
    }

    const last5xx = this.last5xx && nowSeconds - this.last5xx.at <= 3600 ? this.last5xx : undefined;
    return {
      sse,
      activeVisitors5m: this.visitors.size,
      requests1m,
      requests1h,
      errors4xx1h,
      rateLimited4291h,
      errors5xx1h,
      ...(meanLatencyMillis !== undefined ? {meanLatencyMillis} : {}),
      ...(p95LatencyMillis !== undefined ? {p95LatencyMillis} : {}),
      ...(last5xx ? {last5xx} : {}),
    };
  }
}

