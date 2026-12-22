import {DatabaseSync} from 'node:sqlite';

import {recomputeTournamentStandings} from '../tournament-entrants';
import {TournamentRow, TournamentStatus, getTournament} from '../tournaments';

import type {TransactionRunner} from './sqlite';

export function setTournamentStatus(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  id: string,
  status: TournamentStatus,
  now = Math.floor(Date.now() / 1000)
): TournamentRow {
  return inTransaction(() => {
    const existing = getTournament(db, id);
    if (!existing) {
      throw new Error(`Unknown tournament "${id}"`);
    }
    const completedAt = status === 'completed' ? (existing.completedAt ?? now) : null;
    db.prepare('UPDATE tournaments SET status = ?, completed_at = ? WHERE id = ?')
      .run(status, completedAt, id);
    if (status === 'completed') {
      const completedGames = db.prepare(
        `SELECT COUNT(*) AS count FROM tournament_matches
         WHERE tournament_id = ? AND status = 'completed'`
      ).get(id) as {count: number};
      // Only recompute from `tournament_matches` when match rows exist so manual fixture tests that
      // seed pre-aggregated `tournament_entrants` rows without match rows keep their seeded scores.
      if (completedGames.count > 0) {
        recomputeTournamentStandings(db, inTransaction, id, true);
      }
      // Scrub retained private registry tokens once a tournament completes (unless another
      // non-completed tournament still references the same version).
      const activeTourneys = new Set(
        (db.prepare("SELECT id FROM tournaments WHERE status != 'completed'").all() as
          Array<{id: string}>).map(r => r.id)
      );
      const tokenRows = db.prepare(`
        SELECT id, tournaments_json
        FROM agent_versions
        WHERE auth_token_encoding IS NOT NULL
          AND ladders_json = '[]'
          AND tournaments_json != '[]'
      `).all() as Array<{id: number; tournaments_json: string}>;
      const clearToken = db.prepare(
        'UPDATE agent_versions SET auth_token_encoding = NULL WHERE id = ?'
      );
      for (const row of tokenRows) {
        const tids = JSON.parse(row.tournaments_json) as string[];
        if (tids.includes(id) && !tids.some(tid => activeTourneys.has(tid))) {
          clearToken.run(row.id);
        }
      }
    } else if (existing.status === 'completed') {
      db.prepare('UPDATE tournament_entrants SET final_rank = NULL WHERE tournament_id = ?')
        .run(id);
    }
    return getTournament(db, id)!;
  });
}
