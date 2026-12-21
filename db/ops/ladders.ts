import {DatabaseSync} from 'node:sqlite';

import {getLadder} from '../ladders';

import type {TransactionRunner} from './tx';

export function replaceLadderTeams(
  db: DatabaseSync,
  inTransaction: TransactionRunner,
  ladderId: string,
  packedTeams: string[],
  now = Math.floor(Date.now() / 1000)
): number {
  if (packedTeams.length < 2) {
    throw Object.assign(
      new Error(`Harvested ladder "${ladderId}" requires at least 2 validated teams.`),
      {status: 400}
    );
  }
  return inTransaction(() => {
    const ladder = getLadder(db, ladderId);
    if (!ladder) {
      throw Object.assign(new Error(`Unknown ladder "${ladderId}".`), {status: 404});
    }
    if (ladder.team !== 'harvested') {
      throw Object.assign(
        new Error(
          'Harvested teams can only be uploaded to harvested ladders ' +
          `("${ladder.id}" has team="${ladder.team}").`
        ),
        {status: 400}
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
