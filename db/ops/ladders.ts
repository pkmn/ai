import {DatabaseSync} from 'node:sqlite';

import {getLadder} from '../ladders';

import {httpError} from './sqlite';
import type {TransactionRunner} from './tx';

export function replaceLadderTeams(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  ladderId: string,
  packedTeams: string[],
  now = Math.floor(Date.now() / 1000)
): number {
  if (packedTeams.length < 2) {
    throw httpError(
      400,
      `Harvested ladder "${ladderId}" requires at least 2 validated teams.`
    );
  }
  return inTransaction(() => {
    const ladder = getLadder(db, ladderId);
    if (!ladder) {
      throw httpError(404, `Unknown ladder "${ladderId}".`);
    }
    if (ladder.team !== 'harvested') {
      throw httpError(
        400,
        'Harvested teams can only be uploaded to harvested ladders ' +
          `("${ladder.id}" has team="${ladder.team}").`
      );
    }

    db.prepare('DELETE FROM ladder_teams WHERE ladder_id = ?').run(ladder.id);
    const insert = db.prepare(`
      INSERT INTO ladder_teams (ladder_id, team_index, packed_team, uploaded_at)
      VALUES (?, ?, ?, ?)
    `);
    for (let i = 0; i < packedTeams.length; i++) {
      insert.run(ladder.id, i + 1, packedTeams[i], now);
    }
    return packedTeams.length;
  });
}
