import * as util from '../../static/util';

const REGISTRATION_REPO = 'pkmn/ai';
const REGISTRATION_LABEL = 'registration';
// Conditional `If-None-Match` (`304 Not Modified`) does not consume GitHub's 60 req/hr
// unauthenticated REST quota, so polling every 5 minutes keeps onboarding issues fresh for free.
const REGISTRATION_POLL_MILLIS = 5 * 60_000;
const REGISTRATION_FETCH_TIMEOUT_MILLIS = 10_000;

export interface RegistrationIssue {
  number: number;
  title: string;
  url: string;
  author: string;
  authorUrl: string;
  createdAt: number;
  updatedAt: number;
  comments: number;
}

export interface RegistrationIssuesSnapshot {
  issues: RegistrationIssue[];
  checkedAt?: number;
  error?: string;
}

export interface RegistrationMonitorOptions {
  repo?: string;
  label?: string;
  token?: string;
  pollIntervalMillis?: number;
  fetchTimeoutMillis?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

function parseIsoEpochSeconds(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const millis = Date.parse(raw);
  return Number.isFinite(millis) ? Math.floor(millis / 1000) : undefined;
}

export function parseRegistrationIssues(
  raw: unknown,
  repo = REGISTRATION_REPO
): RegistrationIssue[] {
  if (!Array.isArray(raw)) {
    throw new Error('Unexpected GitHub API response');
  }
  const issues: RegistrationIssue[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    if (item.pull_request !== undefined && item.pull_request !== null) continue;
    const num = item.number;
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    const createdAt = parseIsoEpochSeconds(item.created_at);
    const updatedAt = parseIsoEpochSeconds(item.updated_at) ?? createdAt;
    if (
      typeof num !== 'number' ||
      !Number.isSafeInteger(num) ||
      num <= 0 ||
      !title ||
      createdAt === undefined ||
      updatedAt === undefined
    ) {
      continue;
    }
    const user = item.user && typeof item.user === 'object'
      ? (item.user as Record<string, unknown>)
      : undefined;
    const author = typeof user?.login === 'string' && user.login.trim()
      ? user.login.trim()
      : 'ghost';
    const comments = typeof item.comments === 'number' &&
      Number.isFinite(item.comments) &&
      item.comments >= 0
      ? Math.floor(item.comments)
      : 0;
    issues.push({
      number: num,
      title,
      url: `https://github.com/${repo}/issues/${num}`,
      author,
      authorUrl: `https://github.com/${encodeURIComponent(author)}`,
      createdAt,
      updatedAt,
      comments,
    });
  }
  issues.sort((a, b) => b.updatedAt - a.updatedAt || b.number - a.number);
  return issues;
}

export class RegistrationIssueMonitor {
  private readonly repo: string;
  private readonly url: string;
  private readonly token: string | undefined;
  private readonly pollIntervalMillis: number;
  private readonly fetchTimeoutMillis: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly listeners: Set<() => void>;
  private issues: RegistrationIssue[];
  private checkedAt: number | undefined;
  private error: string | undefined;
  private etag: string | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private inflight: Promise<RegistrationIssuesSnapshot> | undefined;

  constructor(opts: RegistrationMonitorOptions = {}) {
    this.repo = opts.repo ?? REGISTRATION_REPO;
    const label = opts.label ?? REGISTRATION_LABEL;
    this.url =
      `https://api.github.com/repos/${this.repo}/issues` +
      `?labels=${encodeURIComponent(label)}&state=open&sort=updated&direction=desc&per_page=100`;
    this.token = (opts.token ?? process.env.GITHUB_TOKEN)?.trim() || undefined;
    this.pollIntervalMillis = opts.pollIntervalMillis ?? REGISTRATION_POLL_MILLIS;
    this.fetchTimeoutMillis = opts.fetchTimeoutMillis ?? REGISTRATION_FETCH_TIMEOUT_MILLIS;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.listeners = new Set();
    this.issues = [];
    this.checkedAt = undefined;
    this.error = undefined;
    this.etag = undefined;
    this.timer = undefined;
    this.inflight = undefined;
  }

  start(): void {
    if (this.timer) return;
    this.poll().catch(() => {});
    this.timer = setInterval(() => {
      this.poll().catch(() => {});
    }, this.pollIntervalMillis);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  onUpdate(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): RegistrationIssuesSnapshot {
    return {
      issues: this.issues.map(i => ({...i})),
      ...(this.checkedAt !== undefined ? {checkedAt: this.checkedAt} : {}),
      ...(this.error !== undefined ? {error: this.error} : {}),
    };
  }

  poll(): Promise<RegistrationIssuesSnapshot> {
    if (this.inflight) return this.inflight;
    const run = this.doPoll().finally(() => {
      if (this.inflight === run) this.inflight = undefined;
    });
    this.inflight = run;
    return run;
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (err) {
        console.error('Registration issue listener failed:', err);
      }
    }
  }

  private async doPoll(): Promise<RegistrationIssuesSnapshot> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'pkmn.ai',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (this.etag) headers['If-None-Match'] = this.etag;

    try {
      const res = await this.fetchImpl(this.url, {
        headers,
        signal: AbortSignal.timeout(this.fetchTimeoutMillis),
      });
      const checkedAt = this.now();
      if (res.status === 304) {
        this.checkedAt = checkedAt;
        this.error = undefined;
      } else if (!res.ok) {
        const rateLimited =
          (res.status === 403 || res.status === 429) &&
          res.headers.get('x-ratelimit-remaining') === '0';
        this.checkedAt = checkedAt;
        this.error = rateLimited
          ? 'GitHub API rate limit exceeded'
          : `GitHub API returned HTTP ${res.status}`;
      } else {
        const data = await util.parseJsonResponse<unknown>(res, 'GitHub API');
        const parsed = parseRegistrationIssues(data, this.repo);
        const etag = res.headers.get('etag')?.trim();
        if (etag) this.etag = etag;
        this.issues = parsed;
        this.checkedAt = checkedAt;
        this.error = undefined;
      }
    } catch (err) {
      this.checkedAt = this.now();
      this.error = util.isConnectivityError(err)
        ? 'GitHub unreachable'
        : err instanceof Error ? err.message : 'GitHub poll failed';
    }

    this.notify();
    return this.getSnapshot();
  }
}
