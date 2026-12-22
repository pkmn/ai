import {DatabaseSync} from 'node:sqlite';

import {getAgentLadders, normalizeLadderSlot} from '../agent-ladders';
import {AgentRow, getAgentById, getAgentBySlug} from '../agents';
import {LadderSlot} from '../ladders';

import type {TransactionRunner} from './sqlite';

export interface SetAgentLaddersResult {
  agent: AgentRow;
  slots: LadderSlot[];
}

function resolveAgent(db: DatabaseSync, agentSlugOrId: string | number): AgentRow {
  const agent = typeof agentSlugOrId === 'number'
    ? getAgentById(db, agentSlugOrId)
    : getAgentBySlug(db, agentSlugOrId);
  if (!agent) {
    throw new Error(`Agent "${String(agentSlugOrId)}" not found`);
  }
  if (agent.status === 'disabled') {
    throw new Error(`Agent "${agent.slug}" is disabled`);
  }
  return agent;
}

// Replaces an agent's qualified ladder slots without retiring existing active entries (revoking a
// slot only blocks future submissions to that ladder). Syncs `agents.status` so downstream readers
// (Discord @Arena Competitor role, profile pages, submission gating) stay consistent.
export function setAgentLadders(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  agentSlugOrId: string | number,
  slots: Iterable<LadderSlot>,
  now = Math.floor(Date.now() / 1000)
): SetAgentLaddersResult {
  const unique = new Set<LadderSlot>();
  for (const raw of slots) {
    unique.add(normalizeLadderSlot(raw));
  }

  return inTransaction(() => {
    const agent = resolveAgent(db, agentSlugOrId);
    const existing = new Set(getAgentLadders(db, agent.id));

    const delStmt = db.prepare(
      'DELETE FROM agent_ladders WHERE agent_id = ? AND slot = ?'
    );
    const insStmt = db.prepare(
      'INSERT OR IGNORE INTO agent_ladders (agent_id, slot, updated_at) VALUES (?, ?, ?)'
    );

    for (const prev of existing) {
      if (!unique.has(prev)) delStmt.run(agent.id, prev);
    }
    for (const next of unique) {
      if (!existing.has(next)) insStmt.run(agent.id, next, now);
    }

    const nextStatus = unique.size > 0 ? 'qualified' : 'pending';
    db.prepare('UPDATE agents SET status = ?, updated_at = ? WHERE id = ?')
      .run(nextStatus, now, agent.id);

    return {
      agent: getAgentById(db, agent.id)!,
      slots: getAgentLadders(db, agent.id),
    };
  });
}

export function setAgentLadder(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  agentSlugOrId: string | number,
  slot: LadderSlot,
  qualified: boolean,
  now = Math.floor(Date.now() / 1000)
): SetAgentLaddersResult {
  const cleanSlot = normalizeLadderSlot(slot);
  return inTransaction(() => {
    const agent = resolveAgent(db, agentSlugOrId);
    const current = new Set(getAgentLadders(db, agent.id));
    if (qualified) {
      current.add(cleanSlot);
    } else {
      current.delete(cleanSlot);
    }
    return setAgentLadders(db, inTransaction, agent.id, current, now);
  });
}
