import {DatabaseSync} from 'node:sqlite';

import * as ratings from '../server/ratings';

export interface PairAggregateRow {
  ladderId: string;
  lowVersionId: number;
  highVersionId: number;
  ww: number;
  wt: number;
  split: number;
  tl: number;
  ll: number;
  currentStreak: number;
  lowMaxWinStreak: number;
  highMaxWinStreak: number;
  lowUnbeatenStreak: number;
  highUnbeatenStreak: number;
  lowMaxUnbeatenStreak: number;
  highMaxUnbeatenStreak: number;
  lowLos?: number;
  lowKnown: number;
  highKnown: number;
}

export interface IndexedPairKey {
  lowVersionId: number;
  highVersionId: number;
  i: number;
  j: number;
}

export function loadPairAggregates(
  db: DatabaseSync,
  ladderId: string,
  indexByVersionId: Map<number, number>
): {pairs: ratings.PairMatchCounts[]; pairKeys: IndexedPairKey[]} {
  const rawPairs = db.prepare(`
    SELECT low_version_id, high_version_id, ww, wt, split, tl, ll
    FROM pair_aggregates
    WHERE ladder_id = ?
    ORDER BY low_version_id ASC, high_version_id ASC
  `).all(ladderId) as Array<{
    low_version_id: number;
    high_version_id: number;
    ww: number;
    wt: number;
    split: number;
    tl: number;
    ll: number;
  }>;

  const pairs: ratings.PairMatchCounts[] = [];
  const pairKeys: IndexedPairKey[] = [];
  for (const p of rawPairs) {
    const i = indexByVersionId.get(p.low_version_id);
    const j = indexByVersionId.get(p.high_version_id);
    if (i === undefined || j === undefined) continue;
    pairs.push({i, j, ww: p.ww, wt: p.wt, split: p.split, tl: p.tl, ll: p.ll});
    pairKeys.push({lowVersionId: p.low_version_id, highVersionId: p.high_version_id, i, j});
  }
  return {pairs, pairKeys};
}

// Updates canonical unordered pair `(low_version_id < high_version_id)` 5-category sufficient
// statistics so `recomputeLadderRatings` never has to scan the `matches` ledger.
export function upsertPairAggregateForMatch(
  db: DatabaseSync,
  ladderId: string,
  lowVersionId: number,
  highVersionId: number,
  delta: {ww: number; wt: number; split: number; tl: number; ll: number},
  lowOutcome: ratings.TernaryMatchOutcome,
  knownDelta: {low: number; high: number} = {low: 0, high: 0}
) {
  const existingPair = db.prepare(`
    SELECT current_streak, low_max_win_streak, high_max_win_streak,
           low_unbeaten_streak, high_unbeaten_streak,
           low_max_unbeaten_streak, high_max_unbeaten_streak
    FROM pair_aggregates
    WHERE ladder_id = ? AND low_version_id = ? AND high_version_id = ?
  `).get(ladderId, lowVersionId, highVersionId) as {
    current_streak: number;
    low_max_win_streak: number;
    high_max_win_streak: number;
    low_unbeaten_streak: number;
    high_unbeaten_streak: number;
    low_max_unbeaten_streak: number;
    high_max_unbeaten_streak: number;
  } | undefined;

  const pairStreaks: ratings.PairwiseStreakState = {
    currentStreak: existingPair?.current_streak ?? 0,
    lowMaxWinStreak: existingPair?.low_max_win_streak ?? 0,
    highMaxWinStreak: existingPair?.high_max_win_streak ?? 0,
    lowUnbeatenStreak: existingPair?.low_unbeaten_streak ?? 0,
    highUnbeatenStreak: existingPair?.high_unbeaten_streak ?? 0,
    lowMaxUnbeatenStreak: existingPair?.low_max_unbeaten_streak ?? 0,
    highMaxUnbeatenStreak: existingPair?.high_max_unbeaten_streak ?? 0,
  };
  ratings.applyPairwiseStreakUpdate(pairStreaks, lowOutcome);

  db.prepare(`
    INSERT INTO pair_aggregates (
      ladder_id, low_version_id, high_version_id, ww, wt, split, tl, ll,
      current_streak, low_max_win_streak, high_max_win_streak,
      low_unbeaten_streak, high_unbeaten_streak,
      low_max_unbeaten_streak, high_max_unbeaten_streak,
      low_known, high_known
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ladder_id, low_version_id, high_version_id) DO UPDATE SET
      ww = pair_aggregates.ww + excluded.ww,
      wt = pair_aggregates.wt + excluded.wt,
      split = pair_aggregates.split + excluded.split,
      tl = pair_aggregates.tl + excluded.tl,
      ll = pair_aggregates.ll + excluded.ll,
      current_streak = excluded.current_streak,
      low_max_win_streak = excluded.low_max_win_streak,
      high_max_win_streak = excluded.high_max_win_streak,
      low_unbeaten_streak = excluded.low_unbeaten_streak,
      high_unbeaten_streak = excluded.high_unbeaten_streak,
      low_max_unbeaten_streak = excluded.low_max_unbeaten_streak,
      high_max_unbeaten_streak = excluded.high_max_unbeaten_streak,
      low_known = pair_aggregates.low_known + excluded.low_known,
      high_known = pair_aggregates.high_known + excluded.high_known
  `).run(
    ladderId,
    lowVersionId,
    highVersionId,
    delta.ww,
    delta.wt,
    delta.split,
    delta.tl,
    delta.ll,
    pairStreaks.currentStreak,
    pairStreaks.lowMaxWinStreak,
    pairStreaks.highMaxWinStreak,
    pairStreaks.lowUnbeatenStreak,
    pairStreaks.highUnbeatenStreak,
    pairStreaks.lowMaxUnbeatenStreak,
    pairStreaks.highMaxUnbeatenStreak,
    knownDelta.low,
    knownDelta.high
  );
}

export function updatePairAggregateLos(
  db: DatabaseSync,
  ladderId: string,
  pairKeys: IndexedPairKey[],
  posterior: {theta: Float64Array; covariance: Float64Array}
) {
  const {theta, covariance} = posterior;
  const M = theta.length;
  const updatePairLos = db.prepare(`
    UPDATE pair_aggregates
    SET low_los = ?
    WHERE ladder_id = ? AND low_version_id = ? AND high_version_id = ?
  `);
  for (const pk of pairKeys) {
    const lowLos = ratings.computeLOS(theta, covariance, M, pk.i, pk.j);
    updatePairLos.run(lowLos, ladderId, pk.lowVersionId, pk.highVersionId);
  }
}

const PAIR_AGGREGATE_COLS = `
  ladder_id,
  low_version_id,
  high_version_id,
  ww,
  wt,
  split,
  tl,
  ll,
  current_streak,
  low_max_win_streak,
  high_max_win_streak,
  low_unbeaten_streak,
  high_unbeaten_streak,
  low_max_unbeaten_streak,
  high_max_unbeaten_streak,
  low_los,
  low_known,
  high_known
`;

function mapPairAggregateRow(r: Record<string, unknown>): PairAggregateRow {
  return {
    ladderId: r.ladder_id as string,
    lowVersionId: r.low_version_id as number,
    highVersionId: r.high_version_id as number,
    ww: r.ww as number,
    wt: r.wt as number,
    split: r.split as number,
    tl: r.tl as number,
    ll: r.ll as number,
    currentStreak: r.current_streak as number,
    lowMaxWinStreak: r.low_max_win_streak as number,
    highMaxWinStreak: r.high_max_win_streak as number,
    lowUnbeatenStreak: r.low_unbeaten_streak as number,
    highUnbeatenStreak: r.high_unbeaten_streak as number,
    lowMaxUnbeatenStreak: r.low_max_unbeaten_streak as number,
    highMaxUnbeatenStreak: r.high_max_unbeaten_streak as number,
    lowLos: (r.low_los as number | null) ?? undefined,
    lowKnown: r.low_known as number,
    highKnown: r.high_known as number,
  };
}

export function getPairAggregatesForLadder(
  db: DatabaseSync,
  ladderId: string
): PairAggregateRow[] {
  const rows = db.prepare(`
    SELECT ${PAIR_AGGREGATE_COLS}
    FROM pair_aggregates
    WHERE ladder_id = ?
    ORDER BY low_version_id ASC, high_version_id ASC
  `).all(ladderId) as Array<Record<string, unknown>>;

  return rows.map(mapPairAggregateRow);
}

// Seeks PK (ladder_id, low_version_id, high_version_id) and idx_pair_aggregates_high_version per
// version so profile pages stay O(N_opponents) instead of scanning all O(N^2) pairs on a ladder.
export function getPairAggregatesForAgentOnLadder(
  db: DatabaseSync,
  ladderId: string,
  agentId: number
): PairAggregateRow[] {
  const versions = db.prepare(
    'SELECT id FROM agent_versions WHERE agent_id = ? ORDER BY id ASC'
  ).all(agentId) as Array<{id: number}>;
  if (versions.length === 0) return [];

  const lowStmt = db.prepare(`
    SELECT ${PAIR_AGGREGATE_COLS}
    FROM pair_aggregates
    WHERE ladder_id = ? AND low_version_id = ?
  `);
  const highStmt = db.prepare(`
    SELECT ${PAIR_AGGREGATE_COLS}
    FROM pair_aggregates
    WHERE ladder_id = ? AND high_version_id = ?
  `);

  const byKey = new Map<string, PairAggregateRow>();
  for (const v of versions) {
    for (const r of lowStmt.all(ladderId, v.id) as Array<Record<string, unknown>>) {
      const row = mapPairAggregateRow(r);
      byKey.set(`${row.lowVersionId}:${row.highVersionId}`, row);
    }
    for (const r of highStmt.all(ladderId, v.id) as Array<Record<string, unknown>>) {
      const row = mapPairAggregateRow(r);
      byKey.set(`${row.lowVersionId}:${row.highVersionId}`, row);
    }
  }
  return [...byKey.values()].sort(
    (a, b) => a.lowVersionId - b.lowVersionId || a.highVersionId - b.highVersionId
  );
}
