// Hourly Pokémon Showdown human-ladder reference poller.
//
// `GET https://pokemonshowdown.com/ladder/<format>.json` excludes automated accounts
// (`users.group = 10`) server-side by default. We poll active and settling ladders hourly in
// production and persist the #1, #10, and #100 human snapshots in `ps_ladders`, freezing
// archived ladders at their final observed human references.

import {Database} from '../db';
import {
  isConnectivityError,
  parseJsonResponse,
  stripControlAndBidiChars,
  toID,
} from '../static/util';

const PS_HOST = 'pokemonshowdown.com';
const PS_LADDER_BASE = `https://${PS_HOST}/ladder/`;
export const POLL_INTERVAL_MILLIS = 60 * 60 * 1000;
export const TIMEOUT_MILLIS = 10_000;
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const REFERENCE_RANKS = [1, 10, 100] as const;
const MAX_REFERENCE_RANK = REFERENCE_RANKS[REFERENCE_RANKS.length - 1];
const REFERENCE_RANK_SET = new Set<number>(REFERENCE_RANKS);
const MAX_PS_RATING = 5000;
const MIN_PS_RATING = 1000;
const MAX_PS_RPRD = 500;

export interface LadderReference {
  rank: number;
  format: string;
  elo: number;
  rpr: number;
  rprd: number;
  gxe: number;
  username: string;
}

export interface SyncOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
}

export interface StartSyncOptions extends SyncOptions {
  enabled?: boolean;
  intervalMillis?: number;
}

export interface Handle {
  syncNow: () => Promise<number>;
  stop: () => void;
}

export function buildLadderUrl(format: string): URL | undefined {
  const id = toID(format);
  if (!id) return undefined;
  const u = new URL(`${id}.json`, PS_LADDER_BASE);
  if (
    u.protocol !== 'https:' ||
    u.port !== '' ||
    u.username ||
    u.password ||
    u.hostname !== PS_HOST
  ) {
    return undefined;
  }
  return u;
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function parseHumanEntry(
  format: string,
  rank: number,
  entry: unknown
): LadderReference | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  const row = entry as Record<string, unknown>;
  const elo = asFiniteNumber(row.elo);
  const rpr = asFiniteNumber(row.rpr);
  const rprd = asFiniteNumber(row.rprd);
  const gxe = asFiniteNumber(row.gxe);
  const rawUsername = typeof row.username === 'string'
    ? stripControlAndBidiChars(row.username).trim()
    : '';
  if (
    elo === undefined || elo < MIN_PS_RATING || elo > MAX_PS_RATING ||
    rpr === undefined || rpr < MIN_PS_RATING || rpr > MAX_PS_RATING ||
    rprd === undefined || rprd < 0 || rprd > MAX_PS_RPRD ||
    gxe === undefined || gxe < 0 || gxe > 100 ||
    !rawUsername
  ) {
    return undefined;
  }
  return {
    rank,
    format,
    elo,
    rpr,
    rprd,
    gxe,
    username: rawUsername.slice(0, 64),
  };
}

export function parseHumanReferences(
  format: string,
  payload: unknown
): LadderReference[] {
  if (!payload || typeof payload !== 'object') return [];
  const toplist = (payload as {toplist?: unknown}).toplist;
  if (!Array.isArray(toplist) || toplist.length === 0) return [];

  const id = toID(format);
  if (!id) return [];

  const refs: LadderReference[] = [];
  let validCount = 0;
  for (const entry of toplist) {
    const parsed = parseHumanEntry(id, validCount + 1, entry);
    if (!parsed) continue;
    validCount++;
    if (REFERENCE_RANK_SET.has(validCount)) {
      refs.push(parsed);
      if (validCount >= MAX_REFERENCE_RANK) break;
    }
  }
  return refs;
}

export async function fetchLadderReferences(
  format: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<LadderReference[]> {
  const url = buildLadderUrl(format);
  if (!url) return [];
  const timeout = AbortSignal.timeout(TIMEOUT_MILLIS);
  const res = await fetchImpl(url, {
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: {
      Accept: 'application/json',
      'User-Agent': 'pkmn.ai',
    },
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    if (res.status !== 404) {
      console.warn(`Pokémon Showdown ladder ${format} returned HTTP ${res.status}.`);
    }
    return [];
  }
  const body = await parseJsonResponse<unknown>(
    res,
    `Pokémon Showdown ladder ${format}`,
    MAX_RESPONSE_BYTES
  );
  return parseHumanReferences(format, body);
}

// Polls active and settling ladders from Pokémon Showdown and replaces their #1/#10/#100 human
// snapshots. Skips `upcoming` (not yet running) and `archived` (permanently frozen at last
// observed references).
export async function syncLadders(
  db: Database,
  options: SyncOptions = {}
): Promise<number> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const signal = options.signal;
  if (signal?.aborted) return 0;
  const nowSeconds = (options.now ?? (() => Math.floor(Date.now() / 1000)))();
  const ladders = db.getPlayableLadders();
  if (ladders.length === 0) return 0;

  const byFormat = new Map<string, typeof ladders>();
  for (const l of ladders) {
    const id = toID(l.format);
    if (!id) continue;
    const list = byFormat.get(id) ?? [];
    list.push(l);
    byFormat.set(id, list);
  }

  const results = await Promise.all(
    [...byFormat.entries()].map(async ([format, targets]) => {
      if (signal?.aborted) return undefined;
      try {
        const refs = await fetchLadderReferences(format, fetchImpl, signal);
        return refs.length > 0 ? {refs, targets} : undefined;
      } catch (err) {
        if (signal?.aborted) return undefined;
        if (isConnectivityError(err)) {
          console.warn(`Pokémon Showdown unreachable for ${format}; retaining cached reference.`);
        } else {
          console.warn(`Failed fetching Pokémon Showdown ladder ${format}:`, err);
        }
        return undefined;
      }
    })
  );

  if (signal?.aborted) return 0;
  let updated = 0;
  for (const item of results) {
    if (!item) continue;
    for (const l of item.targets) {
      const current = db.getLadder(l.id);
      if (!current || (current.status !== 'active' && current.status !== 'settling')) continue;
      db.replacePsLadders(
        l.id,
        item.refs.map(ref => ({...ref, fetchedAt: nowSeconds}))
      );
      updated++;
    }
  }
  return updated;
}

export function startSync(db: Database, options: StartSyncOptions = {}): Handle {
  const enabled = options.enabled ?? process.env.NODE_ENV === 'production';
  const intervalMillis = options.intervalMillis ?? POLL_INTERVAL_MILLIS;
  const stopController = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, stopController.signal])
    : stopController.signal;
  let inFlight = false;
  let stopped = false;

  const syncNow = async (): Promise<number> => {
    if (stopped || inFlight) return 0;
    inFlight = true;
    try {
      return await syncLadders(db, {...options, signal});
    } finally {
      inFlight = false;
    }
  };

  let timer: ReturnType<typeof setInterval> | undefined;
  if (enabled) {
    void syncNow().catch(err => {
      console.warn('Initial Pokémon Showdown ladder sync failed:', err);
    });
    timer = setInterval(() => {
      void syncNow().catch(err => {
        console.warn('Scheduled Pokémon Showdown ladder sync failed:', err);
      });
    }, intervalMillis);
    timer.unref();
  }

  return {
    syncNow,
    stop: () => {
      stopped = true;
      stopController.abort();
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
    },
  };
}
