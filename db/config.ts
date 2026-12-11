import {DatabaseSync} from 'node:sqlite';

export const SMOKE_TESTS_PER_CYCLE = 1;
export const SMOKE_TEST_CYCLE_INTERVAL = 1;

export interface SmokeCadence {
  maxPerCycle: number;
  everyCycles: number;
}

interface RawConfigRow {
  smoke_tests_per_cycle: number;
  smoke_test_cycle_interval: number;
  pinned_ladder_id: string | null;
}

export function getSmokeCadence(db: DatabaseSync): SmokeCadence {
  const row = db.prepare(
    'SELECT smoke_tests_per_cycle, smoke_test_cycle_interval FROM config WHERE id = 1'
  ).get() as Pick<RawConfigRow, 'smoke_tests_per_cycle' | 'smoke_test_cycle_interval'> | undefined;
  if (!row) {
    return {
      maxPerCycle: SMOKE_TESTS_PER_CYCLE,
      everyCycles: SMOKE_TEST_CYCLE_INTERVAL,
    };
  }
  return {
    maxPerCycle: row.smoke_tests_per_cycle,
    everyCycles: row.smoke_test_cycle_interval,
  };
}

export function setSmokeCadence(
  db: DatabaseSync,
  cadence: SmokeCadence,
  now = Math.floor(Date.now() / 1000)
): SmokeCadence {
  if (!Number.isInteger(cadence.maxPerCycle) || cadence.maxPerCycle < 0) {
    throw new Error('maxPerCycle must be a non-negative integer.');
  }
  if (!Number.isInteger(cadence.everyCycles) || cadence.everyCycles < 1) {
    throw new Error('everyCycles must be a positive integer.');
  }
  db.prepare(`
    INSERT INTO config (id, smoke_tests_per_cycle, smoke_test_cycle_interval, updated_at)
    VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      smoke_tests_per_cycle = excluded.smoke_tests_per_cycle,
      smoke_test_cycle_interval = excluded.smoke_test_cycle_interval,
      updated_at = excluded.updated_at
  `).run(cadence.maxPerCycle, cadence.everyCycles, now);
  return {
    maxPerCycle: cadence.maxPerCycle,
    everyCycles: cadence.everyCycles,
  };
}

export function getPinnedLadderId(db: DatabaseSync): string | undefined {
  const row = db.prepare(
    'SELECT pinned_ladder_id FROM config WHERE id = 1'
  ).get() as Pick<RawConfigRow, 'pinned_ladder_id'> | undefined;
  const id = row?.pinned_ladder_id?.trim();
  return id || undefined;
}

export function setPinnedLadderId(
  db: DatabaseSync,
  ladderId: string | undefined,
  now = Math.floor(Date.now() / 1000)
): string | undefined {
  const clean = ladderId?.trim() || undefined;
  if (clean !== undefined) {
    const ladder = db.prepare(
      'SELECT id, status FROM ladders WHERE id = ?'
    ).get(clean) as {id: string; status: string} | undefined;
    if (!ladder) {
      throw Object.assign(new Error(`Ladder "${clean}" not found.`), {status: 404});
    }
    if (ladder.status !== 'active' && ladder.status !== 'settling') {
      throw Object.assign(
        new Error(
          `Only active or settling ladders can be pinned (ladder "${ladder.id}" is ` +
          `${ladder.status}).`
        ),
        {status: 400}
      );
    }
  }
  db.prepare(`
    INSERT INTO config (
      id, smoke_tests_per_cycle, smoke_test_cycle_interval, pinned_ladder_id, updated_at
    )
    VALUES (1, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      pinned_ladder_id = excluded.pinned_ladder_id,
      updated_at = excluded.updated_at
  `).run(SMOKE_TESTS_PER_CYCLE, SMOKE_TEST_CYCLE_INTERVAL, clean ?? null, now);
  return clean;
}

export function clearPinnedLadderIfMatches(
  db: DatabaseSync,
  ladderId: string,
  now = Math.floor(Date.now() / 1000)
): void {
  db.prepare(
    'UPDATE config SET pinned_ladder_id = NULL, updated_at = ? ' +
    'WHERE id = 1 AND pinned_ladder_id = ?'
  ).run(now, ladderId);
}
