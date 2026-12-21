import * as crypto from 'crypto';

import type * as db from '../../db';

import {
  DiagnosticLivePayload,
  HeartbeatPayload,
  HeartbeatResponse,
  LadderArchiveResponse,
  LadderTeamsResponse,
  MatchCompletePayload,
  MatchCompleteResponse,
  PendingSubmissionsResponse,
  StaffAlertPayload,
  SubmissionStatusPayload,
  SubmissionStatusResponse,
  TournamentBroadcastPayload,
  TournamentGameCompletePayload,
  TournamentGameCompleteResponse,
  TournamentStateResponse,
} from './types';

export interface ClientOptions {
  serverUrl: string;
  arenaSecret: string;
}

function validateControlPlaneServerUrl(rawUrl: string): string {
  const trimmed = rawUrl.replace(/\/+$/, '');
  const parsed = new URL(trimmed);
  if (parsed.protocol === 'https:') return trimmed;
  if (parsed.protocol !== 'http:') {
    throw new Error(`Unsupported control-plane URL scheme "${parsed.protocol}"`);
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback =
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]';
  if (!isLoopback && process.env.ARENA_DEV !== '1') {
    throw new Error(
      `Refusing cleartext HTTP control-plane URL "${trimmed}" (use https:// or loopback tunnel)`
    );
  }
  return trimmed;
}

const CLIENT_TIMEOUT_MILLIS = 30_000;
const UPLOAD_TIMEOUT_MILLIS = 300_000;

// Outbound worker control-plane HTTP client used by the Mac Mini Arena coordinator (and `--server`
// mock scenarios) to communicate with `/api/arena/*` using `Bearer $ARENA_SECRET`.
export interface ActiveRosterEntry {
  agentId: number;
  agentName: string;
  teams: string[];
  teamUses?: number[];
}

export interface PlayableLadderSnapshot {
  id: string;
  slot: string;
  format: string;
  version?: string;
  team: db.TeamMode;
  status: db.LadderStatus;
  min: number;
  matchmakingWeight?: number;
  agentWeightEpoch?: number;
  entries: Array<{
    versionId: number;
    agentId: number;
    agentSlug: string;
    agentName: string;
    version: string;
    elo: number;
    se: number;
    matches: number;
    rankedAt?: number;
    role: db.EntryRole;
    matchmakingWeight?: number;
  }>;
  pairAggregates: Array<{
    lowVersionId: number;
    highVersionId: number;
    ww: number;
    wt: number;
    split: number;
    tl: number;
    ll: number;
    lowKnown?: number;
    highKnown?: number;
  }>;
  roster?: ActiveRosterEntry[];
  poolExposure?: db.PoolRosterExposureSnapshot;
}

export interface ActivatedArtifact {
  versionId: number;
  agentId: number;
  agentSlug: string;
  agentName: string;
  version: string;
  package: db.PackageFormat;
  url: string;
  sha256: string;
  authToken?: string;
}

export interface PlayableLaddersResponse {
  ladders: PlayableLadderSnapshot[];
  unpublishedPoolsLadders?: string[];
  archivedPoolsLadders?: string[];
  quarantinedVersionIds?: number[];
  activatedVersionIds?: number[];
  stagedVersionIds?: number[];
  knownVersionIds?: number[];
  smokeCadence?: db.SmokeCadence;
  globalMatchCount?: number;
  ladderWeightEpoch?: number;
}

export type HeartbeatObserver = (
  rttMillis: number,
  ok: boolean,
  error?: string,
  hasSystem?: boolean
) => void;

export class Client {
  readonly serverUrl: string;
  private readonly arenaSecret: string;
  private heartbeatObserver: HeartbeatObserver | undefined;

  constructor(options: ClientOptions) {
    this.serverUrl = validateControlPlaneServerUrl(options.serverUrl);
    this.arenaSecret = options.arenaSecret;
    this.heartbeatObserver = undefined;
  }

  setHeartbeatObserver(cb?: HeartbeatObserver): void {
    this.heartbeatObserver = cb;
  }

  private async requestJson<T>(
    method: 'GET' | 'POST' | 'PUT',
    endpoint: string,
    body?: unknown
  ): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.arenaSecret}`,
    };
    let serialized: string | undefined;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      serialized = JSON.stringify(body);
    }
    const res = await fetch(`${this.serverUrl}${endpoint}`, {
      method,
      headers,
      body: serialized,
      signal: AbortSignal.timeout(CLIENT_TIMEOUT_MILLIS),
    });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? (JSON.parse(text) as unknown) : {};
    } catch {
      parsed = {error: text};
    }
    if (!res.ok) {
      const errMsg = parsed && typeof parsed === 'object' && 'error' in parsed
        ? String(parsed.error)
        : text;
      throw Object.assign(
        new Error(`${method} ${endpoint} failed (${res.status}): ${errMsg}`),
        {status: res.status}
      );
    }
    return parsed as T;
  }

  private async uploadArchive<T>(
    endpoint: string,
    archive: Uint8Array,
    sha256?: string,
    contentType = 'application/octet-stream'
  ): Promise<T> {
    const digest = sha256 ?? crypto.createHash('sha256').update(archive).digest('hex');
    const bodyView = Buffer.isBuffer(archive)
      ? archive
      : Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
    const res = await fetch(`${this.serverUrl}${endpoint}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${this.arenaSecret}`,
        'content-type': contentType,
        'x-content-sha256': digest,
      },
      body: bodyView as unknown as BodyInit,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MILLIS),
    });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? (JSON.parse(text) as unknown) : {};
    } catch {
      parsed = {error: text};
    }
    if (!res.ok) {
      const errMsg = parsed && typeof parsed === 'object' && 'error' in parsed
        ? String(parsed.error)
        : text;
      throw Object.assign(
        new Error(`PUT ${endpoint} failed (${res.status}): ${errMsg}`),
        {status: res.status}
      );
    }
    return parsed as T;
  }

  getPendingSubmissions(opts?: {
    target?: 'ladder' | 'tournament';
    tournamentId?: string;
  }): Promise<PendingSubmissionsResponse> {
    const params = new URLSearchParams();
    if (opts?.target) params.set('target', opts.target);
    if (opts?.tournamentId) params.set('tournament', opts.tournamentId);
    const qs = params.toString();
    return this.requestJson<PendingSubmissionsResponse>(
      'GET',
      `/api/arena/pending-submissions${qs ? `?${qs}` : ''}`
    );
  }

  getPlayableLadders(): Promise<PlayableLaddersResponse> {
    return this.requestJson('GET', '/api/arena/ladders');
  }

  getActivatedArtifact(versionId: number): Promise<ActivatedArtifact> {
    return this.requestJson<ActivatedArtifact>(
      'GET',
      `/api/arena/artifacts/${encodeURIComponent(String(versionId))}`
    );
  }

  markArtifactArchived(versionId: number): Promise<{ok: true}> {
    return this.requestJson<{ok: true}>(
      'POST',
      `/api/arena/artifacts/${encodeURIComponent(String(versionId))}/archived`
    );
  }

  reportSubmissionStatus(payload: SubmissionStatusPayload): Promise<SubmissionStatusResponse> {
    return this.requestJson<SubmissionStatusResponse>(
      'POST',
      '/api/arena/submission-status',
      payload
    );
  }

  async sendHeartbeat(payload: HeartbeatPayload): Promise<HeartbeatResponse> {
    const start = Date.now();
    const hasSystem = Boolean(payload.system);
    try {
      const res = await this.requestJson<HeartbeatResponse>(
        'POST',
        '/api/arena/heartbeat',
        payload
      );
      this.heartbeatObserver?.(Date.now() - start, true, undefined, hasSystem);
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.heartbeatObserver?.(Date.now() - start, false, msg, hasSystem);
      throw err;
    }
  }

  sendDiagnosticLive(payload: DiagnosticLivePayload): Promise<{ok: true}> {
    return this.requestJson<{ok: true}>('POST', '/api/arena/diagnostic-live', payload);
  }

  sendAlert(payload: StaffAlertPayload): Promise<{ok: true}> {
    return this.requestJson<{ok: true}>('POST', '/api/arena/alert', payload);
  }

  completeMatch(payload: MatchCompletePayload): Promise<MatchCompleteResponse> {
    return this.requestJson<MatchCompleteResponse>('POST', '/api/arena/match-complete', payload);
  }

  uploadLadderArchive(
    ladderId: string,
    archive: Uint8Array,
    sha256?: string
  ): Promise<LadderArchiveResponse> {
    return this.uploadArchive<LadderArchiveResponse>(
      `/api/arena/ladders/${encodeURIComponent(ladderId)}/archive`,
      archive,
      sha256
    );
  }

  async getLadderTeams(
    ladderId: string,
    ifNoneMatch?: string
  ): Promise<LadderTeamsResponse & {notModified?: boolean}> {
    const endpoint = `/api/arena/ladders/${encodeURIComponent(ladderId)}/teams`;
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.arenaSecret}`,
      accept: 'application/json',
    };
    if (ifNoneMatch) headers['if-none-match'] = ifNoneMatch;
    const res = await fetch(`${this.serverUrl}${endpoint}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(CLIENT_TIMEOUT_MILLIS),
    });
    if (res.status === 304) {
      await res.body?.cancel().catch(() => {});
      return {ladderId, format: '', count: 0, sha256: '', teams: [], notModified: true};
    }
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? (JSON.parse(text) as unknown) : {};
    } catch {
      parsed = {error: text};
    }
    if (!res.ok) {
      const errMsg = parsed && typeof parsed === 'object' && 'error' in parsed
        ? String(parsed.error)
        : text;
      throw Object.assign(
        new Error(`GET ${endpoint} failed (${res.status}): ${errMsg}`),
        {status: res.status}
      );
    }
    return parsed as LadderTeamsResponse;
  }

  getTournamentState(tournamentId: string): Promise<TournamentStateResponse> {
    return this.requestJson<TournamentStateResponse>(
      'GET',
      `/api/arena/tournaments/${encodeURIComponent(tournamentId)}/state`
    );
  }

  sendTournamentBroadcast(
    tournamentId: string,
    payload: TournamentBroadcastPayload
  ): Promise<{ok: true; updatedAt: number}> {
    return this.requestJson<{ok: true; updatedAt: number}>(
      'POST',
      `/api/arena/tournaments/${encodeURIComponent(tournamentId)}/broadcast`,
      payload
    );
  }

  completeTournamentGame(
    tournamentId: string,
    payload: TournamentGameCompletePayload
  ): Promise<TournamentGameCompleteResponse> {
    return this.requestJson<TournamentGameCompleteResponse>(
      'POST',
      `/api/arena/tournaments/${encodeURIComponent(tournamentId)}/game-complete`,
      payload
    );
  }
}
