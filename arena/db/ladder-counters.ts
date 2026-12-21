import {DatabaseSync} from 'node:sqlite';

import type {TransactionRunner} from '../../db/ops/sqlite';

export function nextMatchSequence(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  format: string
): number {
  return inTransaction(() => {
    const globalRow = db.prepare(
      'SELECT COALESCE(SUM(next_seq), 0) AS total FROM ladder_counters'
    ).get() as {total: number};
    const nextGlobal = globalRow.total + 1;

    db.prepare(`
      INSERT INTO ladder_counters (format, next_seq, last_global_match_seq)
      VALUES (?, 1, ?)
      ON CONFLICT(format) DO UPDATE SET
        next_seq = next_seq + 1,
        last_global_match_seq = excluded.last_global_match_seq
    `).run(format, nextGlobal);

    const row = db.prepare(
      'SELECT next_seq FROM ladder_counters WHERE format = ?'
    ).get(format) as {next_seq: number};
    return row.next_seq;
  });
}

export function getMatchSequence(db: DatabaseSync, format: string): number {
  const row = db.prepare(
    'SELECT next_seq FROM ladder_counters WHERE format = ?'
  ).get(format) as {next_seq: number} | undefined;
  return row?.next_seq ?? 0;
}

export function getLastGlobalMatchSequence(db: DatabaseSync, format: string): number {
  const row = db.prepare(
    'SELECT last_global_match_seq FROM ladder_counters WHERE format = ?'
  ).get(format) as {last_global_match_seq: number} | undefined;
  return row?.last_global_match_seq ?? 0;
}

export function getGlobalMatchCount(db: DatabaseSync): number {
  const row = db.prepare(
    'SELECT COALESCE(SUM(next_seq), 0) AS total FROM ladder_counters'
  ).get() as {total: number};
  return row.total;
}

export function getLadderSequenceSummary(
  db: DatabaseSync
): {globalMatchCount: number; lastMatchByLadder: Record<string, number>} {
  const rows = db.prepare(
    'SELECT format, next_seq, last_global_match_seq FROM ladder_counters'
  ).all() as Array<{format: string; next_seq: number; last_global_match_seq: number}>;
  let globalMatchCount = 0;
  const lastMatchByLadder: Record<string, number> = {};
  for (const r of rows) {
    globalMatchCount += r.next_seq;
    lastMatchByLadder[r.format] = r.last_global_match_seq;
  }
  return {globalMatchCount, lastMatchByLadder};
}
