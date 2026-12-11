import {DatabaseSync} from 'node:sqlite';

export const SNAPSHOT_BUCKET_SECONDS = 4 * 3600;

export function snapshotBucketAt(epochSeconds: number): number {
  return Math.floor(epochSeconds / SNAPSHOT_BUCKET_SECONDS) * SNAPSHOT_BUCKET_SECONDS;
}

export interface RatingSnapshotInput {
  versionId: number;
  matches: number;
  elo: number;
  se: number;
  gxe: number;
  rankCurrent?: number;
  rankMin?: number;
  rankMax?: number;
  bestRank?: number;
}

export interface LadderSnapshotHistoryRow {
  ladderId: string;
  versionId: number;
  agentId: number;
  agentSlug: string;
  agentName: string;
  version: string;
  bucketAt: number;
  matches: number;
  elo: number;
  se: number;
  gxe: number;
  rankCurrent?: number;
}

export function getRatingSnapshotsForLadder(
  db: DatabaseSync,
  ladderId: string,
  agentFilter?: number | number[]
): LadderSnapshotHistoryRow[] {
  if (agentFilter !== undefined) {
    const ids = Array.isArray(agentFilter) ? agentFilter : [agentFilter];
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(', ');
    const versions = db.prepare(`
      SELECT av.id, av.agent_id, av.version, a.slug AS agent_slug, a.name AS agent_name
      FROM agent_versions av
      JOIN agents a ON a.id = av.agent_id
      WHERE av.agent_id IN (${placeholders}) AND av.smoke_status = 'passed'
      ORDER BY av.id ASC
    `).all(...ids) as Array<{
      id: number;
      agent_id: number;
      version: string;
      agent_slug: string;
      agent_name: string;
    }>;
    if (versions.length === 0) return [];
    // Seek PK (ladder_id, version_id, bucket_at) per version instead of scanning all ladder rows.
    const stmt = db.prepare(`
      SELECT bucket_at, matches, elo, se, gxe, rank_current
      FROM rating_snapshots
      WHERE ladder_id = ? AND version_id = ?
      ORDER BY bucket_at ASC
    `);
    const out: LadderSnapshotHistoryRow[] = [];
    for (const v of versions) {
      const rows = stmt.all(ladderId, v.id) as Array<Record<string, unknown>>;
      for (const r of rows) {
        out.push({
          ladderId,
          versionId: v.id,
          agentId: v.agent_id,
          agentSlug: v.agent_slug,
          agentName: v.agent_name,
          version: v.version,
          bucketAt: r.bucket_at as number,
          matches: r.matches as number,
          elo: r.elo as number,
          se: r.se as number,
          gxe: r.gxe as number,
          rankCurrent: (r.rank_current as number | null) ?? undefined,
        });
      }
    }
    return out;
  }

  // Order by (version_id, bucket_at) to follow PK (ladder_id, version_id, bucket_at) without a temp
  // B-tree sort; callers group by agent/version before plotting chronological series.
  const rows = db.prepare(`
    SELECT
      rs.ladder_id,
      rs.version_id,
      av.agent_id,
      a.slug AS agent_slug,
      a.name AS agent_name,
      av.version,
      rs.bucket_at,
      rs.matches,
      rs.elo,
      rs.se,
      rs.gxe,
      rs.rank_current
    FROM rating_snapshots rs
    JOIN agent_versions av ON av.id = rs.version_id
    JOIN agents a ON a.id = av.agent_id
    WHERE rs.ladder_id = ?
      AND av.smoke_status = 'passed'
    ORDER BY rs.version_id ASC, rs.bucket_at ASC
  `).all(ladderId) as Array<Record<string, unknown>>;

  return rows.map(r => ({
    ladderId: r.ladder_id as string,
    versionId: r.version_id as number,
    agentId: r.agent_id as number,
    agentSlug: r.agent_slug as string,
    agentName: r.agent_name as string,
    version: r.version as string,
    bucketAt: r.bucket_at as number,
    matches: r.matches as number,
    elo: r.elo as number,
    se: r.se as number,
    gxe: r.gxe as number,
    rankCurrent: (r.rank_current as number | null) ?? undefined,
  }));
}

export function getRatingSnapshotsForLadders(
  db: DatabaseSync,
  ladderIds: readonly string[],
  agentFilter?: number | number[]
): LadderSnapshotHistoryRow[] {
  const out: LadderSnapshotHistoryRow[] = [];
  for (const ladderId of ladderIds) {
    out.push(...getRatingSnapshotsForLadder(db, ladderId, agentFilter));
  }
  return out;
}

// Overwrites each version's row for `bucketAt` (4-hour UTC window) on every post-match solve so
// historical SVG charts show early intraday curves without storing per-match snapshots.
export function upsertRatingSnapshots(
  db: DatabaseSync,
  ladderId: string,
  bucketAt: number,
  entries: RatingSnapshotInput[]
) {
  const upsert = db.prepare(`
    INSERT INTO rating_snapshots (
      ladder_id, version_id, bucket_at, matches,
      elo, se, gxe,
      rank_current, rank_min, rank_max, rank_best
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ladder_id, version_id, bucket_at) DO UPDATE SET
      matches = excluded.matches,
      elo = excluded.elo,
      se = excluded.se,
      gxe = excluded.gxe,
      rank_current = excluded.rank_current,
      rank_min = excluded.rank_min,
      rank_max = excluded.rank_max,
      rank_best = excluded.rank_best
  `);
  for (const v of entries) {
    upsert.run(
      ladderId,
      v.versionId,
      bucketAt,
      v.matches,
      v.elo,
      v.se,
      v.gxe,
      v.rankCurrent ?? null,
      v.rankMin ?? null,
      v.rankMax ?? null,
      v.bestRank ?? null
    );
  }
}
