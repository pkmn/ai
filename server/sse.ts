import * as http from 'http';

export const MAX_SSE_BUFFER_BYTES = 4 * 1024 * 1024;
export const SSE_KEEPALIVE_MILLIS = 25_000;

export function openSse(res: http.ServerResponse, privateNoStore = false): void {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader(
    'Cache-Control',
    privateNoStore ? 'private, no-store, no-transform' : 'no-cache, no-transform'
  );
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
}

export function formatSseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function sendSse(res: http.ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(formatSseFrame(event, data));
}

function writeToSet(clients: Set<http.ServerResponse>, frame: string): boolean {
  let removed = false;
  for (const client of clients) {
    if (client.writableEnded || client.destroyed) {
      clients.delete(client);
      removed = true;
      continue;
    }
    if (client.writableLength > MAX_SSE_BUFFER_BYTES) {
      clients.delete(client);
      removed = true;
      client.destroy();
      continue;
    }
    client.write(frame);
  }
  return removed;
}

export class SseChannel {
  private readonly clients = new Set<http.ServerResponse>();
  private readonly onEmpty?: () => void;

  constructor(onEmpty?: () => void) {
    this.onEmpty = onEmpty;
  }

  get size(): number {
    return this.clients.size;
  }

  add(req: http.IncomingMessage, res: http.ServerResponse): void {
    const cleanup = () => {
      if (!this.clients.delete(res)) return;
      if (this.clients.size === 0) this.onEmpty?.();
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    this.clients.add(res);
  }

  private write(frame: string): void {
    if (this.clients.size === 0) return;
    if (writeToSet(this.clients, frame) && this.clients.size === 0) {
      this.onEmpty?.();
    }
  }

  broadcast(event: string, data: unknown): void {
    if (this.clients.size === 0) return;
    this.write(formatSseFrame(event, data));
  }

  writeKeepalive(): void {
    this.write(': keepalive\n\n');
  }

  close(): void {
    if (this.clients.size === 0) return;
    for (const client of this.clients) {
      if (!client.writableEnded && !client.destroyed) client.end();
    }
    this.clients.clear();
    this.onEmpty?.();
  }
}

export class KeyedSseChannel<K> {
  private readonly groups = new Map<K, Set<http.ServerResponse>>();

  totalClients(): number {
    let total = 0;
    for (const set of this.groups.values()) total += set.size;
    return total;
  }

  add(key: K, req: http.IncomingMessage, res: http.ServerResponse): void {
    let set = this.groups.get(key);
    if (!set) {
      set = new Set();
      this.groups.set(key, set);
    }
    const cleanup = () => {
      const cur = this.groups.get(key);
      if (!cur) return;
      cur.delete(res);
      if (cur.size === 0) this.groups.delete(key);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    set.add(res);
  }

  broadcast(key: K, event: string, data: unknown): void {
    const set = this.groups.get(key);
    if (!set || set.size === 0) return;
    writeToSet(set, formatSseFrame(event, data));
    if (set.size === 0) this.groups.delete(key);
  }

  writeKeepalive(): void {
    for (const [key, set] of this.groups) {
      writeToSet(set, ': keepalive\n\n');
      if (set.size === 0) this.groups.delete(key);
    }
  }

  close(): void {
    for (const set of this.groups.values()) {
      for (const client of set) {
        if (!client.writableEnded && !client.destroyed) client.end();
      }
    }
    this.groups.clear();
  }
}

export interface ThrottledCallback {
  trigger: (immediate?: boolean) => void;
  cancel: () => void;
}

export function createThrottle(intervalMillis: number, fn: () => void): ThrottledCallback {
  let lastRunMillis = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const run = () => {
    lastRunMillis = Date.now();
    fn();
  };

  return {
    trigger(immediate = false) {
      const elapsed = Date.now() - lastRunMillis;
      if (immediate || elapsed >= intervalMillis) {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        run();
      } else if (!timer) {
        timer = setTimeout(() => {
          timer = undefined;
          run();
        }, intervalMillis - elapsed);
        timer.unref?.();
      }
    },
    cancel() {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}
