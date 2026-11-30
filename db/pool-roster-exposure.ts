import * as crypto from 'crypto';
import {DatabaseSync} from 'node:sqlite';

import {getPlayableRosterForLadder, incrementActiveTeamUses} from './agent-ladder-teams';
import {LadderStatus} from './ladders';

export interface PoolRosterExposureRow {
  ladderId: string;
  versionId: number;
  rosterAgentId: number;
  expectedUses: number;
  actualUses: number;
}

export interface PoolRosterExposureSnapshot {
  // Per-active-version exposure deficits (`expected_uses - actual_uses`) keyed by
  // `versionId -> rosterAgentId -> deficit`.
  byVersion: Record<number, Record<number, number>>;
  // Ladder-wide roster deficits (`SUM(expected_uses - actual_uses) / 2`) keyed by `rosterAgentId`.
  byRoster: Record<number, number>;
}

export interface RecordPoolsMatchExposureInput {
  ladderId: string;
  ladderStatus: LadderStatus;
  p1VersionId: number;
  p1AgentId: number;
  p2VersionId: number;
  p2AgentId: number;
  p1TeamLabel?: string;
  p2TeamLabel?: string;
}

export function parsePoolLabel(label: string | undefined): {
  knownTo?: 'P1' | 'P2';
  hash?: string;
} {
  if (!label) return {};
  if (label === 'P1' || label === 'P2') return {knownTo: label};
  if (label.startsWith('P1:')) return {knownTo: 'P1', hash: label.slice(3) || undefined};
  if (label.startsWith('P2:')) return {knownTo: 'P2', hash: label.slice(3) || undefined};
  return {hash: label};
}

function hashPackedTeam(packed: string): string {
  return crypto.createHash('sha256').update(packed).digest('hex').slice(0, 12);
}

// Updates materialized L3 (`agent_ladder_teams.uses`) and L2 (`pool_roster_exposure`) statistics
// inside `recordCompletedMatch`'s transaction for a completed `team = 'pools'` match.
export function recordPoolsMatchExposure(
  db: DatabaseSync,
  input: RecordPoolsMatchExposureInput
) {
  const {
    ladderId,
    ladderStatus,
    p1VersionId,
    p1AgentId,
    p2VersionId,
    p2AgentId,
    p1TeamLabel,
    p2TeamLabel,
  } = input;
  if (!p1TeamLabel && !p2TeamLabel) return;

  const roster = getPlayableRosterForLadder(db, ladderId, ladderStatus);
  if (!roster.length) return;

  const byHash = new Map<string, Array<{agentId: number; teamIndex: number}>>();
  for (const r of roster) {
    for (const t of r.teams) {
      const hash = hashPackedTeam(t.packed.trim());
      let list = byHash.get(hash);
      if (!list) {
        list = [];
        byHash.set(hash, list);
      }
      list.push({agentId: r.agentId, teamIndex: t.index});
    }
  }

  const playedRosterIds = new Set<number>();
  const matchedTeams: Array<{agentId: number; teamIndex: number}> = [];
  const seenTeamKeys = new Set<string>();

  for (const rawLabel of [p1TeamLabel, p2TeamLabel]) {
    if (!rawLabel) continue;
    const {knownTo, hash} = parsePoolLabel(rawLabel);
    const candidates = hash ? byHash.get(hash) : undefined;
    let picked: {agentId: number; teamIndex: number} | undefined;
    if (knownTo === 'P1') {
      playedRosterIds.add(p1AgentId);
      picked = candidates?.find(c => c.agentId === p1AgentId) ?? candidates?.[0];
    } else if (knownTo === 'P2') {
      playedRosterIds.add(p2AgentId);
      picked = candidates?.find(c => c.agentId === p2AgentId) ?? candidates?.[0];
    } else {
      picked =
        candidates?.find(c => c.agentId !== p1AgentId && c.agentId !== p2AgentId) ??
        candidates?.[0];
      if (picked) playedRosterIds.add(picked.agentId);
    }
    if (picked) {
      const key = `${picked.agentId}:${picked.teamIndex}`;
      if (!seenTeamKeys.has(key)) {
        seenTeamKeys.add(key);
        matchedTeams.push(picked);
      }
    }
  }

  incrementActiveTeamUses(db, ladderId, matchedTeams);

  if (playedRosterIds.size === 0) return;
  const sameAgent = p1AgentId === p2AgentId;
  const totalRosters = roster.length;
  if (sameAgent ? totalRosters < 3 : totalRosters < 2) return;

  const upsert = db.prepare(`
    INSERT INTO pool_roster_exposure (
      ladder_id, version_id, roster_agent_id, expected_uses, actual_uses
    )
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(ladder_id, version_id, roster_agent_id) DO UPDATE SET
      expected_uses = pool_roster_exposure.expected_uses + excluded.expected_uses,
      actual_uses = pool_roster_exposure.actual_uses + excluded.actual_uses
  `);

  const versions = p1VersionId === p2VersionId ? [p1VersionId] : [p1VersionId, p2VersionId];
  for (const r of roster) {
    const expectedDelta = sameAgent
      ? (r.agentId === p1AgentId ? 0 : 2 / (totalRosters - 1))
      : 2 / totalRosters;
    const actualDelta = playedRosterIds.has(r.agentId) ? 1 : 0;
    for (const versionId of versions) {
      upsert.run(ladderId, versionId, r.agentId, expectedDelta, actualDelta);
    }
  }
}

export function getPoolRosterExposureForLadder(
  db: DatabaseSync,
  ladderId: string,
  activeVersionIds: readonly number[]
): PoolRosterExposureSnapshot {
  const byVersion: Record<number, Record<number, number>> = {};
  if (activeVersionIds.length > 0) {
    const placeholders = activeVersionIds.map(() => '?').join(', ');
    const rows = db.prepare(`
      SELECT version_id, roster_agent_id, expected_uses - actual_uses AS deficit
      FROM pool_roster_exposure
      WHERE ladder_id = ?
        AND version_id IN (${placeholders})
    `).all(ladderId, ...activeVersionIds) as Array<{
      version_id: number;
      roster_agent_id: number;
      deficit: number;
    }>;
    for (const r of rows) {
      let map = byVersion[r.version_id];
      if (!map) {
        map = {};
        byVersion[r.version_id] = map;
      }
      map[r.roster_agent_id] = r.deficit;
    }
  }

  // Because every completed match increments both competing versions by identical
  // `(expectedDelta, actualDelta)`, `SUM(expected_uses - actual_uses) / 2` across all versions
  // (including retired ones) equals the exact ladder-wide `(global_expected - global_actual)`.
  const globalRows = db.prepare(`
    SELECT roster_agent_id, SUM(expected_uses - actual_uses) / 2.0 AS deficit
    FROM pool_roster_exposure
    WHERE ladder_id = ?
    GROUP BY roster_agent_id
  `).all(ladderId) as Array<{roster_agent_id: number; deficit: number}>;
  const byRoster: Record<number, number> = {};
  for (const r of globalRows) {
    byRoster[r.roster_agent_id] = r.deficit;
  }

  return {byVersion, byRoster};
}

export function getPoolRosterExposureRows(
  db: DatabaseSync,
  ladderId: string
): PoolRosterExposureRow[] {
  const rows = db.prepare(`
    SELECT ladder_id, version_id, roster_agent_id, expected_uses, actual_uses
    FROM pool_roster_exposure
    WHERE ladder_id = ?
    ORDER BY version_id ASC, roster_agent_id ASC
  `).all(ladderId) as Array<{
    ladder_id: string;
    version_id: number;
    roster_agent_id: number;
    expected_uses: number;
    actual_uses: number;
  }>;
  return rows.map(r => ({
    ladderId: r.ladder_id,
    versionId: r.version_id,
    rosterAgentId: r.roster_agent_id,
    expectedUses: r.expected_uses,
    actualUses: r.actual_uses,
  }));
}
