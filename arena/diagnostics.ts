import * as arena from '../server/arena';
import {toID} from '../static/util';

export function getHttpErrorStatus(err: unknown): number | undefined {
  const status = (err as {status?: unknown} | undefined)?.status;
  return typeof status === 'number' ? status : undefined;
}

export function isRandomTeamMode(format: string, teamMode?: string): boolean {
  return teamMode === 'random' || (teamMode === undefined && toID(format).includes('random'));
}

export function sendAlertBestEffort(
  client: {sendAlert?: (alert: arena.StaffAlertPayload) => Promise<unknown>},
  alert: arena.StaffAlertPayload
): void {
  Promise.resolve(client.sendAlert?.(alert)).catch(() => undefined);
}

// Retries a control-plane POST once with oversized replay/diagnostic blobs stripped when a proxy
// or server rejects the full payload with `413 Payload Too Large`, ensuring authoritative match
// ratings or submission statuses are never lost or deadlocked in the outbox.
export async function with413StrippedRetry<T, R>(
  send: (payload: T) => Promise<R>,
  payload: T,
  strip: (payload: T) => T | undefined
): Promise<R> {
  try {
    return await send(payload);
  } catch (err) {
    if (getHttpErrorStatus(err) === 413) {
      const stripped = strip(payload);
      if (stripped !== undefined) {
        return send(stripped);
      }
    }
    throw err;
  }
}

export async function withControlPlaneRetry<T>(
  fn: (attempt: number) => Promise<T>,
  opts?: {
    attempts?: number;
    baseDelayMillis?: number;
    isFatalStatus?: (status: number) => boolean;
  }
): Promise<T> {
  const attempts = opts?.attempts ?? 4;
  const baseDelayMillis = opts?.baseDelayMillis ?? 250;
  const isFatal = opts?.isFatalStatus ?? (s => s === 400 || s === 404 || s === 422);
  let lastErr: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      const status = getHttpErrorStatus(err);
      if (status !== undefined && isFatal(status)) throw err;
      if (attempt < attempts - 1) {
        await new Promise(r => setTimeout(r, baseDelayMillis * 2 ** attempt));
      }
    }
  }
  throw lastErr;
}
